/**
 * gw end-to-end suite. Every test drives the REAL CLI against a disposable
 * fixture workspace (local bare origins, real worktrees, real pushes).
 *
 * Several tests pin invariants that exist because they were once violated —
 * the scar tissue encoded in gw.ts comments:
 *   - a TRACKED linkPath must never land as a deletion (the .env wipe)
 *   - a session path resolving to a real checkout must never be staged/removed
 *     through (the stray-symlink near-disaster)
 *   - a gate timeout must be reported as a TIMEOUT, not "exit null"
 *   - abort must never silently discard unlanded work in --in-claude mode
 */
import { test, after } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeFixture, type Fixture, cloneWorkspace, gw, git, sh, startSession, cleanupFixtures, writeConfig, GW_TS } from './fixture.js';
import { parseId, slugify, machineTag, toolchainArgv, findOnPath } from '../src/lib/worktrees.js';
import { conflicts, covers } from '../src/lib/turns.js';

after(cleanupFixtures);

// ── units (in-process; no fixture) ───────────────────────────────────────────

test('parseId accepts WT- and legacy WS- ids, rejects noise', () => {
  assert.equal(parseId('WT-123-some-slug'), 'WT-123');
  assert.equal(parseId('WS-042-old-session'), 'WS-042'); // legacy prefix stays resolvable
  assert.equal(parseId('WS-042'), 'WS-042');             // and is NOT normalized to WT-
  assert.equal(parseId('WT-12'), null);                  // needs >= 3 digits
  assert.equal(parseId('feature-branch'), null);
});

test('slugify drops filler words and truncates at word boundaries', () => {
  assert.equal(slugify('I want to add the new dashboard page'), 'add-new-dashboard-page');
  assert.equal(slugify(''), '');
});

test('slash-command templates never bake a workspace path (one install serves every workspace)', () => {
  const dir = path.join(import.meta.dirname, '..', 'commands');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.md'))) {
    const body = fs.readFileSync(path.join(dir, f), 'utf-8');
    assert.ok(!body.includes('__GW_ROOT__'), `${f} bakes the workspace root`);
    for (const line of body.split('\n').filter((l) => l.includes('__GW_TS__'))) {
      assert.match(line, /env -u GW_ROOT /, `${f}: gw must discover the workspace, not inherit GW_ROOT`);
    }
  }
});

test('post-land fallback cd resolves the workspace root from a worktree path', () => {
  const out = execFileSync('bash', ['-c', 'PWD=/home/me/work/Acme/.worktrees/WT-007-x/server; echo "${PWD%%/.worktrees/*}"']).toString().trim();
  assert.equal(out, '/home/me/work/Acme');
});

// ── session lifecycle ────────────────────────────────────────────────────────

test('start provisions an isolated worktree per repo and allocates WT-001', async () => {
  const fx = makeFixture();
  const id = await startSession(fx);
  assert.equal(id, 'WT-001');
  for (const k of fx.repoKeys) {
    const wt = fx.wt(id, k);
    assert.ok(fs.statSync(path.join(wt, '.git')).isFile(), `${k}: .git must be a FILE (linked worktree)`);
    assert.equal(git(wt, ['rev-parse', '--abbrev-ref', 'HEAD']), `gw/${id}`);
  }
  assert.equal(fs.readFileSync(path.join(fx.root, '.gw-seq'), 'utf8').trim(), '1');
});

test('start can launch Codex and resume the same agent for that worktree', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const started = await gw(fx, ['start', '--agent', 'codex'], { stdin: 'add a codex path\n' });
  assert.equal(started.code, 0, started.stderr);
  const id = path.basename(started.directive[1]);
  assert.match(Buffer.from(started.directive[3], 'base64').toString('utf8'), /^codex\n--ask-for-approval\nnever\n--sandbox\ndanger-full-access$/);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(fx.sessionDir(id), '.gw-agent.json'), 'utf8')),
    { agent: 'codex', model: null, effort: null },
  );

  const resumed = await gw(fx, ['start', id]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(Buffer.from(resumed.directive[3], 'base64').toString('utf8'), 'codex\nresume\n--last\n--ask-for-approval\nnever\n--sandbox\ndanger-full-access');

  const clean = await gw(fx, ['start', id, '--no-continue']);
  assert.equal(clean.code, 0, clean.stderr);
  assert.equal(Buffer.from(clean.directive[3], 'base64').toString('utf8'), 'codex\n--ask-for-approval\nnever\n--sandbox\ndanger-full-access');
});

test('a model name containing spaces/parens (agy) survives the launcher argv intact', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const started = await gw(fx, ['start', '--agent', 'agy', '--model', 'Gemini 3.1 Pro (High)'], { stdin: 'add an agy path\n' });
  assert.equal(started.code, 0, started.stderr);
  const id = path.basename(started.directive[1]);
  assert.equal(
    Buffer.from(started.directive[3], 'base64').toString('utf8'),
    'agy\n--dangerously-skip-permissions\n--model\nGemini 3.1 Pro (High)',
  );

  const resumed = await gw(fx, ['start', id]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(
    Buffer.from(resumed.directive[3], 'base64').toString('utf8'),
    'agy\n--dangerously-skip-permissions\n--continue\n--model\nGemini 3.1 Pro (High)',
  );
});

test('start can launch Grok with model + effort axes and resume the same selection', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const started = await gw(fx, ['start', '--agent', 'grok', '--model', 'grok-4.5', '--effort', 'medium'], { stdin: 'add a grok path\n' });
  assert.equal(started.code, 0, started.stderr);
  const id = path.basename(started.directive[1]);
  assert.equal(
    Buffer.from(started.directive[3], 'base64').toString('utf8'),
    'grok\n--permission-mode\nauto\n--model\ngrok-4.5\n--reasoning-effort\nmedium',
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(fx.sessionDir(id), '.gw-agent.json'), 'utf8')),
    { agent: 'grok', model: 'grok-4.5', effort: 'medium' },
  );

  const resumed = await gw(fx, ['start', id]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(
    Buffer.from(resumed.directive[3], 'base64').toString('utf8'),
    'grok\n--permission-mode\nauto\n--continue\n--model\ngrok-4.5\n--reasoning-effort\nmedium',
  );
});

test('--effort with a config-key effort flag (codex) glues the value onto the override', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const started = await gw(fx, ['start', '--agent', 'codex', '--effort', 'xhigh'], { stdin: 'tune effort\n' });
  assert.equal(started.code, 0, started.stderr);
  const id = path.basename(started.directive[1]);
  assert.equal(
    Buffer.from(started.directive[3], 'base64').toString('utf8'),
    'codex\n--ask-for-approval\nnever\n--sandbox\ndanger-full-access\n-c\nmodel_reasoning_effort=xhigh',
  );

  const resumed = await gw(fx, ['start', id]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(
    Buffer.from(resumed.directive[3], 'base64').toString('utf8'),
    'codex\nresume\n--last\n--ask-for-approval\nnever\n--sandbox\ndanger-full-access\n-c\nmodel_reasoning_effort=xhigh',
  );
});

test('legacy sessions without agent metadata resume with the configured default agent', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await startSession(fx);
  fs.rmSync(path.join(fx.sessionDir(id), '.gw-agent.json'));
  const resumed = await gw(fx, ['start', id]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(Buffer.from(resumed.directive[3], 'base64').toString('utf8'), /^claude\n[\s\S]*--continue/);
});

test('done with no changes reports nothing to merge and removes the session', async () => {
  const fx = makeFixture();
  const id = await startSession(fx);
  const r = await gw(fx, ['done', id, '-m', 'unused']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /nothing to merge/);
  assert.ok(!fs.existsSync(fx.sessionDir(id)), 'session dir should be gone');
});

test('done keeps the session and its edits when git add, commit or the branch check fails', async () => {
  const fx = makeFixture();
  const id = await startSession(fx);
  const wt = fx.wt(id, 'a');
  const file = path.join(wt, 'work.txt');
  fs.writeFileSync(file, 'precious\n');
  const kept = async (why: RegExp) => {
    const r = await gw(fx, ['done', id, '-m', 'feat: work']);
    assert.notEqual(r.code, 0, 'must not report success');
    assert.match(r.stderr, why);
    assert.doesNotMatch(r.stderr, /nothing to merge/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'precious\n', 'the edits must survive');
  };

  // add fails: another git process holds the index.
  const lock = git(wt, ['rev-parse', '--path-format=absolute', '--git-path', 'index.lock']);
  fs.writeFileSync(lock, '');
  await kept(/\[a\] git add failed[\s\S]*index\.lock/);
  fs.rmSync(lock);

  // commit fails: a hook refuses.
  const hook = git(wt, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-commit']);
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho no thanks >&2\nexit 1\n', { mode: 0o755 });
  await kept(/\[a\] git commit failed[\s\S]*no thanks/);
  fs.rmSync(hook);

  // Another branch is checked out: the work is real, but not on gw/<id>.
  git(wt, ['checkout', '-q', '-b', 'elsewhere']);
  await kept(/\[a\] not a worktree on 'gw\//);
  git(wt, ['checkout', '-q', `gw/${id}`]);

  // Once nothing is in the way, the same command lands it.
  const r = await gw(fx, ['done', id, '-m', 'feat: work']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /merged \+ pushed: a/);
  assert.match(git(fx.origin('a'), ['ls-tree', '-r', '--name-only', 'main']), /work\.txt/);
});

test('done lands a change: squash on origin/main with -m message, other repo untouched, canonical fast-forwarded', async () => {
  const fx = makeFixture();
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'feature.txt'), 'hello\n');
  const r = await gw(fx, ['done', id, '-m', 'feat: add feature\n\n- adds feature.txt']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /merged \+ pushed: a/);
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'feat: add feature');
  assert.match(git(fx.origin('a'), ['log', '-1', '--format=%b', 'main']), /adds feature\.txt/);
  assert.match(git(fx.origin('a'), ['ls-tree', '-r', '--name-only', 'main']), /feature\.txt/);
  assert.equal(git(fx.origin('b'), ['rev-list', '--count', 'main']), '1', 'untouched repo must not gain commits');
  assert.equal(git(fx.co('a'), ['rev-parse', 'main']), git(fx.origin('a'), ['rev-parse', 'main']), 'canonical should be fast-forwarded');
  assert.ok(!fs.existsSync(fx.sessionDir(id)));
});

test('done is recoverable: push race (simulated reject) is retried and lands', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'raced.txt'), 'x\n');
  const r = await gw(fx, ['done', id, '--simulate-push-reject', '-m', 'feat: raced']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'feat: raced');
});

// A gate that lands someone else's commit on origin while it runs (`times` times), as a
// land from another session or machine would.
function racingGate(fx: Fixture, times: number): string[] {
  const other = path.join(fx.root, 'other-a');
  sh('git', ['clone', '-q', fx.origin('a'), other]);
  git(other, ['config', 'user.email', 'o@example.com']); git(other, ['config', 'user.name', 'other']);
  const count = path.join(fx.root, 'gate-runs');
  return ['bash', '-c', `n=$(( $(cat ${count} 2>/dev/null || echo 0) + 1 )); echo $n > ${count}; if [ $n -le ${times} ]; then cd ${other} && git pull -q --no-rebase origin main && echo $n > other-$n.txt && git add -A && git commit -q -m other-$n && git push -q origin HEAD:main; fi`];
}

test('done never pushes a tree its gate did not run on: origin moved during the gate, so it merges and gates again', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  writeConfig(fx.root, { a: { gate: racingGate(fx, 1) } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'mine.txt'), 'x\n');
  const r = await gw(fx, ['done', id, '-m', 'feat: mine']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /origin moved after the gate.*round 2 of 3/);
  assert.equal(fs.readFileSync(path.join(fx.root, 'gate-runs'), 'utf8').trim(), '2', 'gated again on the new origin');
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'feat: mine');
  const files = git(fx.origin('a'), ['ls-tree', '-r', '--name-only', 'main']).split('\n');
  assert.ok(files.includes('other-1.txt') && files.includes('mine.txt'), files.join(' '));
  const lands = fs.readFileSync(path.join(fx.root, '.gw', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event === 'land');
  assert.equal(lands.length, 1);
  assert.ok(!fs.existsSync(fx.sessionDir(id)));
});

test('done stops after 3 rounds when origin moves during every gate, pushes nothing, keeps the session', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  writeConfig(fx.root, { a: { gate: racingGate(fx, 99) } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'mine.txt'), 'x\n');
  const r = await gw(fx, ['done', id, '-m', 'feat: mine']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /moved after the gate in each of 3 rounds; nothing untested was pushed/);
  assert.equal(fs.readFileSync(path.join(fx.root, 'gate-runs'), 'utf8').trim(), '3');
  assert.doesNotMatch(git(fx.origin('a'), ['log', '--format=%s', 'main']), /feat: mine/);
  assert.ok(fs.existsSync(fx.sessionDir(id)));
  // --no-check asks for a land no gate vouches for: it lands on whatever origin is.
  const n = await gw(fx, ['done', id, '--no-check', '-m', 'feat: mine']);
  assert.equal(n.code, 0, n.stderr);
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'feat: mine');
});

// ── gates ────────────────────────────────────────────────────────────────────

test('one red gate lands NOTHING and keeps the session', async () => {
  const fx = makeFixture({ repos: { a: { gate: ['bash', '-c', 'exit 0'] }, b: { gate: ['bash', '-c', 'exit 1'] } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'ok.txt'), 'x\n');
  fs.writeFileSync(path.join(fx.wt(id, 'b'), 'bad.txt'), 'x\n');
  const r = await gw(fx, ['done', id, '-m', 'nope']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /\[b\] gate failed \(exit 1\)/);
  assert.equal(git(fx.origin('a'), ['rev-list', '--count', 'main']), '1', 'a must not land when b is red');
  assert.equal(git(fx.origin('b'), ['rev-list', '--count', 'main']), '1');
  assert.ok(fs.existsSync(fx.sessionDir(id)), 'session must be kept for recovery');
});

test('a hung gate is reported as a TIMEOUT, not "exit null"', async () => {
  const fx = makeFixture({ repos: { a: { gate: ['bash', '-c', 'sleep 30'] } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'slow.txt'), 'x\n');
  const r = await gw(fx, ['done', id, '-m', 'nope'], { env: { GW_GATE_TIMEOUT_MS: '700' } });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /TIMED OUT after 0\.7s/);
  assert.doesNotMatch(r.stderr, /exit null/);
  assert.ok(fs.existsSync(fx.sessionDir(id)));
});

test('toolchainArgv wraps a gate in `mise exec -C <worktree>` only when mise exists', () => {
  const env = { PATH: '/home/u/.local/share/mise/installs/node/latest/bin:/usr/bin:/home/u/.local/share/mise/shims:/opt/x', __MISE_SHIM: '1', __MISE_DIFF: 'x', MISE_ENV: 'keep' };
  assert.deepStrictEqual(toolchainArgv(['just', 'test-fast'], '/w/platform', '/usr/bin/mise', env),
    ['env', '-u', '__MISE_DIFF', '-u', '__MISE_SHIM', 'PATH=/usr/bin:/opt/x', '/usr/bin/mise', 'exec', '-C', '/w/platform', '--', 'just', 'test-fast']);
  assert.deepStrictEqual(toolchainArgv(['just', 'test-fast'], '/w/platform', null), ['just', 'test-fast']);
});

// The real bug: gw launched from the workspace root runs under the GLOBAL node, and a
// gate in a worktree pinned by .nvmrc must still get the pinned major. Needs mise with
// idiomatic .nvmrc support and a second node major installed; without that there is
// nothing to distinguish, so the test says so and skips.
test('a gate runs under the node major pinned by its worktree .nvmrc, not gw\'s own', async (t) => {
  const mise = findOnPath('mise');
  if (!mise) return t.skip('mise not installed');
  const own = process.versions.node.split('.')[0];
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-nvmrc-'));
  const pinned = ['24', '22', '26'].find((v) => {
    if (v === own) return false;
    fs.writeFileSync(path.join(probe, '.nvmrc'), `${v}\n`);
    try { return execFileSync(mise, ['exec', '-C', probe, '--', 'node', '-v'], { encoding: 'utf8' }).startsWith(`v${v}.`); } catch { return false; }
  });
  fs.rmSync(probe, { recursive: true, force: true });
  if (!pinned) return t.skip(`mise resolves no node major other than ${own} from .nvmrc here`);
  const fx = makeFixture({ repos: { a: { gate: ['bash', '-c', `node -v | grep -q '^v${pinned}\\.' || { node -v; exit 7; }`] } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), '.nvmrc'), `${pinned}\n`);
  const r = await gw(fx, ['done', id, '-m', 'pin node']);
  assert.strictEqual(r.code, 0, r.stderr);
});

test('quick tier: gateQuickDefault runs gateQuick with GW_CHANGED_FILES; --full forces the full gate', async () => {
  const mk = (name: string) => ['bash', '-c', `touch "$GW_MARK_DIR/${name}"`];
  const fx = makeFixture({
    repos: {
      a: {
        gate: mk('full'),
        gateQuick: ['bash', '-c', 'touch "$GW_MARK_DIR/quick" && printf %s "$GW_CHANGED_FILES" > "$GW_MARK_DIR/changed"'],
        gateQuickDefault: true,
      },
    },
  });
  const env = { GW_MARK_DIR: fx.root };

  const id1 = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id1, 'a'), 'newfile.txt'), 'x\n');
  const r1 = await gw(fx, ['done', id1, '-m', 'feat: one'], { env });
  assert.equal(r1.code, 0, r1.stderr);
  assert.ok(fs.existsSync(path.join(fx.root, 'quick')), 'quick gate should run by default');
  // One line says where the time went: sync, the gate and the land, with a total.
  assert.match(r1.stderr, /gw: timings: sync [\d.]+m?s, quick gate a [\d.]+m?s, land a [\d.]+m?s \(total [\d.]+m?s\)/);
  assert.ok(!fs.existsSync(path.join(fx.root, 'full')), 'full gate should NOT run');
  assert.match(fs.readFileSync(path.join(fx.root, 'changed'), 'utf8'), /newfile\.txt/);

  const id2 = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id2, 'a'), 'other.txt'), 'x\n');
  const r2 = await gw(fx, ['done', id2, '--full', '-m', 'feat: two'], { env });
  assert.equal(r2.code, 0, r2.stderr);
  assert.ok(fs.existsSync(path.join(fx.root, 'full')), '--full must force the full gate');
});

test('gateLock "repo": gates of different repos run side by side, each holding its own repo resource', async () => {
  // a's gate passes only once b's gate has run, so it fails if b's gate had to wait for it.
  const fx = makeFixture({
    repos: {
      a: { gate: ['bash', '-c', 'grep -q \'"gate:[^"/]*/a"\' "$GW_TURNS_DIR/$GW_TURN.json" || exit 3; touch "$GW_MARK_DIR/a-in"; for i in $(seq 150); do [ -e "$GW_MARK_DIR/b-ran" ] && exit 0; sleep 0.2; done; exit 1'] },
      b: { gate: ['bash', '-c', 'grep -q \'"gate:[^"/]*/b"\' "$GW_TURNS_DIR/$GW_TURN.json" || exit 3; grep -q \'"mode": "shared"\' "$GW_TURNS_DIR/$GW_TURN.json" || exit 4; touch "$GW_MARK_DIR/b-ran"'] },
    },
  });
  const cfgPath = path.join(fx.root, 'gw.config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')), gateLock: 'repo' }, null, 2));
  const env = { GW_MARK_DIR: fx.root };
  const idA = await startSession(fx), idB = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(idA, 'a'), 'one.txt'), 'x\n');
  fs.writeFileSync(path.join(fx.wt(idB, 'b'), 'two.txt'), 'x\n');
  const doneA = gw(fx, ['done', idA, '-m', 'feat: a'], { env });
  for (let i = 0; i < 300 && !fs.existsSync(path.join(fx.root, 'a-in')); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.existsSync(path.join(fx.root, 'a-in')), "a's gate should have started");
  const rB = await gw(fx, ['done', idB, '-m', 'feat: b'], { env });
  assert.equal(rB.code, 0, rB.stderr);
  const rA = await doneA;
  assert.equal(rA.code, 0, rA.stderr);
  assert.deepStrictEqual(fs.readdirSync(path.join(fx.root, '.turns')).filter((n) => n.endsWith('.json')), [], 'every turn is given up');
});

test('gateLock "repo": two gates of the SAME repo never overlap', async () => {
  const fx = makeFixture({
    repos: { a: { gate: ['bash', '-c', '[ -e "$GW_MARK_DIR/in" ] && touch "$GW_MARK_DIR/overlap"; touch "$GW_MARK_DIR/in"; echo x >> "$GW_MARK_DIR/runs"; sleep 1.5; rm "$GW_MARK_DIR/in"'] } },
  });
  const cfgPath = path.join(fx.root, 'gw.config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')), gateLock: 'repo' }, null, 2));
  const env = { GW_MARK_DIR: fx.root };
  const id1 = await startSession(fx), id2 = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id1, 'a'), 'one.txt'), 'x\n');
  fs.writeFileSync(path.join(fx.wt(id2, 'a'), 'two.txt'), 'x\n');
  const [r1, r2] = await Promise.all([gw(fx, ['done', id1, '-m', 'feat: one'], { env }), gw(fx, ['done', id2, '-m', 'feat: two'], { env })]);
  assert.equal(r1.code, 0, r1.stderr);
  assert.equal(r2.code, 0, r2.stderr);
  // The second gate ran before the first land pushed, so that land gates once more on top of it.
  const runs = fs.readFileSync(path.join(fx.root, 'runs'), 'utf8').trim().split('\n').length;
  assert.ok(runs === 2 || runs === 3, `both gates ran (${runs})`);
  assert.ok(!fs.existsSync(path.join(fx.root, 'overlap')), 'the second gate must wait for the first');
  const files = git(fx.origin('a'), ['ls-tree', '-r', '--name-only', 'main']).split('\n');
  assert.ok(files.includes('one.txt') && files.includes('two.txt'));
});

test('gates are told the changed files with both paths of a moved file, and whether --quick was asked for', async () => {
  const fx = makeFixture({ repos: { a: { gate: ['bash', '-c', 'printf "%s\\n" "$GW_CHANGED_FILES" > "$GW_MARK_DIR/files"; printf "%s" "$GW_GATE_QUICK" > "$GW_MARK_DIR/quick"'] } } });
  const env = { GW_MARK_DIR: fx.root };
  const id0 = await startSession(fx);
  fs.mkdirSync(path.join(fx.wt(id0, 'a'), 'src'));
  fs.writeFileSync(path.join(fx.wt(id0, 'a'), 'src', 'code.c'), 'int a_long_enough_file_for_git_to_call_it_a_rename;\nint b;\nint c;\n');
  assert.equal((await gw(fx, ['done', id0, '-m', 'feat: code'], { env })).code, 0);
  assert.equal(fs.readFileSync(path.join(fx.root, 'quick'), 'utf8'), '');
  const id = await startSession(fx);
  fs.mkdirSync(path.join(fx.wt(id, 'a'), 'docs'));
  fs.renameSync(path.join(fx.wt(id, 'a'), 'src', 'code.c'), path.join(fx.wt(id, 'a'), 'docs', 'code.md'));
  const r = await gw(fx, ['done', id, '--quick', '-m', 'chore: move'], { env });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(path.join(fx.root, 'files'), 'utf8').trim().split('\n').sort(), ['docs/code.md', 'src/code.c']);
  assert.equal(fs.readFileSync(path.join(fx.root, 'quick'), 'utf8'), '1');
});

// ── stamps ───────────────────────────────────────────────────────────────────

/** A repo `a` whose gate and stampRecheck leave a mark in fx.root, accepting stamps of `true`. */
function stampFixture() {
  const mark = (name: string) => ['bash', '-c', `touch "$GW_MARK_DIR/${name}"`];
  const fx = makeFixture({ repos: { a: { gate: mark('gate'), stamps: ['true'], stampRecheck: mark('recheck') } } });
  const env = { GW_MARK_DIR: fx.root };
  const marks = () => ['gate', 'recheck'].filter((m) => fs.existsSync(path.join(fx.root, m)));
  const events = () => fs.readFileSync(path.join(fx.root, '.gw', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { fx, env, marks, events };
}
const dropLocalStamps = (dir: string) => {
  for (const ref of git(dir, ['for-each-ref', '--format=%(refname)', 'refs/gw/stamps/']).split('\n').filter(Boolean)) git(dir, ['update-ref', '-d', ref]);
};

test('stamp gate: a passing stamp on the exact tree, read back from origin, lands without re-running the gate', async () => {
  const { fx, env, marks, events } = stampFixture();
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'feature.txt'), 'x\n'); // uncommitted: the stamp is of the files on disk
  const s = await gw(fx, ['run', '--stamp', '--', 'true'], { cwd: fx.wt(id, 'a') });
  assert.equal(s.code, 0, s.stderr);
  assert.match(s.stderr, /stamped pass on tree [0-9a-f]{12} \(pushed to origin\)/);
  // Another machine made it: only origin has it.
  const tree = git(fx.origin('a'), ['for-each-ref', '--format=%(refname:lstrip=3)', 'refs/gw/stamps/']);
  assert.match(tree, /^[0-9a-f]{40}$/);
  dropLocalStamps(fx.co('a'));
  const d = await gw(fx, ['done', id, '-m', 'feat: x'], { env });
  assert.equal(d.code, 0, d.stderr);
  assert.deepStrictEqual(marks(), [], 'the gate must not run');
  assert.match(d.stderr, /\[a\] stamped: true passed on .* on this exact tree/);
  assert.match(d.stderr, /merged \+ pushed: a/);
  const land = events().find((e) => e.event === 'land');
  assert.strictEqual(land.details.gate, 'stamped');
  assert.deepStrictEqual(land.details.stamps.map((x: { repo: string; tree: string; machine: string; cmd: string }) => [x.repo, x.tree, x.machine, x.cmd]), [['a', tree, os.hostname(), 'true']]);
  assert.ok(!events().some((e) => e.event === 'turn' && String(e.details.cmd).startsWith('gate')), 'a fully stamped land takes no turn');
  assert.strictEqual(git(fx.origin('a'), ['rev-parse', 'main^{tree}']), tree, 'what landed is exactly the stamped tree');
});

// ── landHook ─────────────────────────────────────────────────────────────────

/** A hook that writes version.txt as origin/<base>'s commit count + 1, and logs each run. */
const versionHook = ['bash', '-c', 'echo "$GW_SESSION $GW_BASE" >> "$GW_MARK_DIR/hook"; echo $(( $(git rev-list --count "$GW_BASE") + 1 )) > version.txt'];

test('landHook: its files go into the land commit, and a stamp of the branch still stands in for the gate', async () => {
  const mark = (name: string) => ['bash', '-c', `touch "$GW_MARK_DIR/${name}"`];
  const fx = makeFixture({ repos: { a: { gate: mark('gate'), stamps: ['true'], landHook: versionHook } } });
  const env = { GW_MARK_DIR: fx.root };
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'feature.txt'), 'x\n');
  assert.equal((await gw(fx, ['run', '--stamp', '--', 'true'], { cwd: fx.wt(id, 'a') })).code, 0);
  const d = await gw(fx, ['done', id, '-m', 'feat: x'], { env });
  assert.equal(d.code, 0, d.stderr);
  assert.ok(!fs.existsSync(path.join(fx.root, 'gate')), 'the stamp must stand in for the gate');
  assert.match(d.stderr, /\[a\] landHook: bash/);
  assert.equal(git(fx.origin('a'), ['rev-list', '--count', 'main']), '2', 'one land commit, with the hook files in it');
  assert.equal(git(fx.origin('a'), ['show', 'main:version.txt']), '2');
  assert.match(git(fx.origin('a'), ['ls-tree', '-r', '--name-only', 'main']), /feature\.txt/);
  assert.equal(fs.readFileSync(path.join(fx.root, 'hook'), 'utf8'), `${id} origin/main\n`);
});

test('landHook failing pushes nothing and keeps the session', async () => {
  const fx = makeFixture({ repos: { a: { landHook: ['bash', '-c', 'echo broke >&2; exit 4'] } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'feature.txt'), 'x\n');
  const d = await gw(fx, ['done', id, '-m', 'feat: x']);
  assert.notEqual(d.code, 0);
  assert.match(d.stderr, /landHook failed \(exit 4\)/);
  assert.equal(git(fx.origin('a'), ['rev-list', '--count', 'main']), '1');
  assert.ok(fs.existsSync(fx.sessionDir(id)));
});

test('landHook: a lost push race builds the land again on the new base and runs the hook again', async () => {
  // The first run also lands another commit on origin/main, as a land from another
  // machine would, so the first push loses the race for real.
  const racer = 'if [ ! -e "$GW_MARK_DIR/raced" ]; then touch "$GW_MARK_DIR/raced"; c=$(git -c user.name=o -c user.email=o@x commit-tree "$GW_BASE^{tree}" -p "$GW_BASE" -m other); git push -q origin "$c:refs/heads/main"; fi; ';
  const fx = makeFixture({ repos: { a: { landHook: ['bash', '-c', racer + versionHook[2]] } } });
  const env = { GW_MARK_DIR: fx.root };
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'raced.txt'), 'x\n');
  const d = await gw(fx, ['done', id, '-m', 'feat: raced'], { env });
  assert.equal(d.code, 0, d.stderr);
  assert.equal(fs.readFileSync(path.join(fx.root, 'hook'), 'utf8').trim().split('\n').length, 2);
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'feat: raced');
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main~1']), 'other');
  assert.equal(git(fx.origin('a'), ['show', 'main:version.txt']), '3', 'the version is worked out on the new base');
});

// ── quickCheck ───────────────────────────────────────────────────────────────

const landOf = (fx: Fixture) => readEventsOf(fx).find((e) => e.event === 'land');
const readEventsOf = (fx: Fixture): Array<{ event: string; details: any }> =>
  fs.readFileSync(path.join(fx.root, '.gw', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('quickCheck: runs on the merged result with the landHook files, --no-check too, and the land says so', async () => {
  // Passes only when it sees both sides of the merge and the hook's file.
  const check = ['bash', '-c', 'test -e feature.txt && test -e other.txt && test -e version.txt && echo "$GW_SESSION $GW_BASE $(echo $GW_CHANGED_FILES)" >> "$GW_MARK_DIR/check"'];
  const fx = makeFixture({ repos: { a: { gate: ['bash', '-c', 'touch "$GW_MARK_DIR/gate"'], landHook: versionHook, quickCheck: check } } });
  const env = { GW_MARK_DIR: fx.root };
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'feature.txt'), 'x\n');
  fs.writeFileSync(path.join(fx.co('a'), 'other.txt'), 'main moved\n');
  git(fx.co('a'), ['add', '-A']); git(fx.co('a'), ['commit', '-q', '-m', 'other']); git(fx.co('a'), ['push', '-q', 'origin', 'main']);
  const d = await gw(fx, ['done', id, '--no-check', '-m', 'feat: x'], { env });
  assert.equal(d.code, 0, d.stderr);
  assert.ok(!fs.existsSync(path.join(fx.root, 'gate')), '--no-check still skips the gate');
  assert.equal(fs.readFileSync(path.join(fx.root, 'check'), 'utf8'), `${id} origin/main feature.txt version.txt\n`);
  assert.equal(landOf(fx)!.details.gate, 'quick');
  assert.equal(landOf(fx)!.details.landed[0].quick_check, 'passed');
});

test('quickCheck failing pushes nothing, keeps the session and shows the end of its output; a reason lands it anyway', async () => {
  const fx = makeFixture({ repos: { a: { quickCheck: ['bash', '-c', 'for i in $(seq 40); do echo "line $i"; done; echo "rules.py: too long" >&2; exit 3'] } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'feature.txt'), 'x\n');
  const d = await gw(fx, ['done', id, '--no-check', '-m', 'feat: x']);
  assert.notEqual(d.code, 0);
  assert.match(d.stderr, /quick check failed \(exit 3\) on the merged result/);
  const end = d.stderr.slice(d.stderr.indexOf('did NOT land'));
  assert.match(end, /line 40[\s\S]*rules\.py: too long/);
  assert.doesNotMatch(end, /line 20\n/);
  assert.equal(git(fx.origin('a'), ['rev-list', '--count', 'main']), '1');
  assert.ok(fs.existsSync(fx.sessionDir(id)));
  for (const bad of [[], [''], ['--no-check']]) {
    const r = await gw(fx, ['done', id, '--skip-quick-check', ...bad]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /needs its reason/);
  }
  const s = await gw(fx, ['done', id, '--no-check', '--skip-quick-check', 'rules.py crashes on\n empty files', '-m', 'feat: x']);
  assert.equal(s.code, 0, s.stderr);
  assert.match(git(fx.origin('a'), ['log', '-1', '--format=%B', 'main']), /Quick-Check-Skipped: rules\.py crashes on empty files/);
  assert.equal(landOf(fx)!.details.gate, 'skipped');
  assert.equal(landOf(fx)!.details.quick_check_skipped, 'rules.py crashes on empty files');
});

test('quickCheck has a hard limit, and at the limit the land is refused', async () => {
  const fx = makeFixture({ repos: { a: { quickCheck: ['bash', '-c', 'sleep 60'] } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'feature.txt'), 'x\n');
  const d = await gw(fx, ['done', id, '-m', 'feat: x'], { env: { GW_QUICK_CHECK_MS: '500' } });
  assert.notEqual(d.code, 0);
  assert.match(d.stderr, /quick check TIMED OUT/);
  assert.equal(git(fx.origin('a'), ['rev-list', '--count', 'main']), '1');
});

test('quickCheck: the limit holds for a child that left the group with the output open', async () => {
  const fx = makeFixture({ repos: { a: { quickCheck: ['bash', '-c', 'setsid sleep 25 & sleep 60'] } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'feature.txt'), 'x\n');
  const t0 = Date.now();
  const d = await gw(fx, ['done', id, '-m', 'feat: x'], { env: { GW_QUICK_CHECK_MS: '500' } });
  assert.notEqual(d.code, 0);
  assert.match(d.stderr, /quick check TIMED OUT/);
  assert.ok(Date.now() - t0 < 15000, `took ${Date.now() - t0} ms`);
});

test('quickCheck: a change with a very long list of files is checked as everything', async () => {
  const fx = makeFixture({ repos: { a: { quickCheck: ['bash', '-c', 'test "$GW_CHANGED_FILES" = .'] } } });
  const id = await startSession(fx);
  const dir = path.join(fx.wt(id, 'a'), 'd'.repeat(200));
  fs.mkdirSync(dir);
  for (let i = 0; i < 600; i++) fs.writeFileSync(path.join(dir, `f${i}`), '');
  const d = await gw(fx, ['done', id, '--no-check', '-m', 'feat: x']);
  assert.equal(d.code, 0, d.stderr);
});

test('gw run: a long command is cut between words, never inside a token', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const secret = 'ghp_' + 'a1B2c3'.repeat(6);
  await gw(fx, ['run', '--', 'echo', 'x'.repeat(270), secret]);
  const log = fs.readFileSync(path.join(fx.root, '.gw', 'events.jsonl'), 'utf8');
  assert.match(log, /xxx \.\.\."/);
  assert.ok(!log.includes('ghp_'), 'part of a token was logged');
});

test('quickCheck: files the check leaves behind never land, not after a lost push race either', async () => {
  const fx = makeFixture({ repos: { a: { landHook: ['bash', '-c', 'echo 1 > version.txt'], quickCheck: ['bash', '-c', 'mkdir -p cache/x && echo c > cache/x/f && echo l > check.log'] } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'feature.txt'), 'x\n');
  const d = await gw(fx, ['done', id, '--simulate-push-reject', '-m', 'feat: x']);
  assert.equal(d.code, 0, d.stderr);
  const files = git(fx.origin('a'), ['ls-tree', '-r', '--name-only', 'main']).split('\n');
  assert.ok(files.includes('feature.txt') && files.includes('version.txt'), files.join());
  assert.ok(!files.some((f) => /cache|check\.log/.test(f)), files.join());
});

test('quickCheck: a lost push race checks the new merge again, and one that breaks together does not land', async () => {
  // Each side is fine alone; together (both files) the check fails.
  const racer = 'if [ ! -e "$GW_MARK_DIR/raced" ]; then touch "$GW_MARK_DIR/raced"; b=$(echo x | git hash-object -w --stdin); t=$( (git ls-tree "$GW_BASE"; printf "100644 blob %s\\ttheirs.txt\\n" "$b") | git mktree); c=$(git -c user.name=o -c user.email=o@x commit-tree "$t" -p "$GW_BASE" -m theirs); git push -q origin "$c:refs/heads/main"; fi; ';
  const fx = makeFixture({ repos: { a: { quickCheck: ['bash', '-c', racer + 'echo ran >> "$GW_MARK_DIR/check"; ! { test -e mine.txt && test -e theirs.txt; }'] } } });
  const env = { GW_MARK_DIR: fx.root };
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'mine.txt'), 'x\n');
  const d = await gw(fx, ['done', id, '--no-check', '-m', 'feat: x'], { env });
  assert.notEqual(d.code, 0);
  assert.match(d.stderr, /quick check failed/);
  assert.equal(fs.readFileSync(path.join(fx.root, 'check'), 'utf8'), 'ran\nran\n');
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'theirs', 'only the other land is there');
});

test('stamp gate: a stamp written with plain git (the README recipe, no gw) counts the same', async () => {
  const { fx, env, marks, events } = stampFixture();
  const id = await startSession(fx);
  const wt = fx.wt(id, 'a');
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'x\n');
  const readme = fs.readFileSync(path.join(path.dirname(GW_TS), '..', 'README.md'), 'utf8');
  const recipe = readme.match(/Any tool can write one with git alone[^`]*```sh\n([\s\S]*?)```/)![1].replace('./frag check fast', 'true');
  sh('bash', ['-c', recipe], wt);
  dropLocalStamps(fx.co('a'));
  const d = await gw(fx, ['done', id, '-m', 'feat: x'], { env });
  assert.equal(d.code, 0, d.stderr);
  assert.deepStrictEqual(marks(), []);
  assert.strictEqual(events().find((e) => e.event === 'land').details.gate, 'stamped');
});

test('stamp gate: when merging main changes a stamped tree, stampRecheck runs instead of the gate', async () => {
  const { fx, env, marks, events } = stampFixture();
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'feature.txt'), 'x\n');
  assert.equal((await gw(fx, ['run', '--stamp', '--', 'true'], { cwd: fx.wt(id, 'a') })).code, 0);
  fs.writeFileSync(path.join(fx.co('a'), 'other.txt'), 'main moved\n');
  git(fx.co('a'), ['add', '-A']); git(fx.co('a'), ['commit', '-q', '-m', 'other']); git(fx.co('a'), ['push', '-q', 'origin', 'main']);
  const d = await gw(fx, ['done', id, '-m', 'feat: x'], { env });
  assert.equal(d.code, 0, d.stderr);
  assert.deepStrictEqual(marks(), ['recheck']);
  assert.match(d.stderr, /merging origin\/main changed the tree: running stampRecheck/);
  assert.strictEqual(events().find((e) => e.event === 'land').details.gate, 'passed');
});

test('stamp gate: a failing stamp, a stamp of another command, or files changed during the run never skip the gate', async () => {
  const { fx, env, marks } = stampFixture();
  const id = await startSession(fx);
  const wt = fx.wt(id, 'a');
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'x\n');
  // Files changed while it ran: no stamp at all.
  const c = await gw(fx, ['run', '--stamp', '--', 'bash', '-c', 'echo more >> feature.txt'], { cwd: wt });
  assert.equal(c.code, 0, c.stderr);
  assert.match(c.stderr, /no stamp: files changed while the command ran/);
  assert.strictEqual(git(fx.origin('a'), ['for-each-ref', 'refs/gw/stamps/']), '');
  // Another command passed on this tree: not one the config accepts.
  assert.equal((await gw(fx, ['run', '--stamp', '--', 'bash', '-c', 'exit 0'], { cwd: wt })).code, 0);
  let d = await gw(fx, ['done', id, '--dry-run', '-m', 'feat: x'], { env });
  assert.equal(d.code, 0, d.stderr);
  assert.match(d.stderr, /a stamp for this tree exists but doesn't count \(pass, bash -c exit 0\)/);
  assert.deepStrictEqual(marks(), ['gate']);
  fs.rmSync(path.join(fx.root, 'gate'));
  // The accepted command failed on this tree (the newer stamp replaces the pass).
  writeConfig(fx.root, { a: { gate: ['bash', '-c', 'touch "$GW_MARK_DIR/gate"'], stamps: ['false'] } });
  const f = await gw(fx, ['run', '--stamp', '--', 'false'], { cwd: wt });
  assert.equal(f.code, 1);
  assert.match(f.stderr, /stamped fail/);
  d = await gw(fx, ['done', id, '-m', 'feat: x'], { env });
  assert.equal(d.code, 0, d.stderr);
  assert.match(d.stderr, /doesn't count \(fail, false\)/);
  assert.deepStrictEqual(marks(), ['gate']);
});

/** Canonical `a` with a gitignored node_modules: two third-party packages and a
 *  workspace-scope package linked relatively, like an npm workspace install. */
function nmFixture() {
  const fx = makeFixture({ repos: { a: { linkPaths: ['node_modules'], nmScope: '@sc' }, b: {} } });
  const co = fx.co('a');
  fs.writeFileSync(path.join(co, '.gitignore'), 'node_modules\n');
  fs.mkdirSync(path.join(co, 'pkgs', 'self'), { recursive: true });
  fs.writeFileSync(path.join(co, 'pkgs', 'self', 'index.js'), 'export {};\n');
  git(co, ['add', '-A']); git(co, ['commit', '-q', '-m', 'ignore nm']); git(co, ['push', '-q']);
  const nm = path.join(co, 'node_modules');
  for (const p of ['left-pad', 'old-dep']) fs.mkdirSync(path.join(nm, p), { recursive: true });
  fs.mkdirSync(path.join(nm, '@sc'), { recursive: true });
  fs.symlinkSync('../../pkgs/self', path.join(nm, '@sc', 'self'));
  fs.writeFileSync(path.join(nm, '.package-lock.json'), '{"v":1}\n');
  return { fx, nm };
}

test('status <id> relinks: a session sees deps canonical installed after it started; dropped ones and dangling links go; scope links stay', async () => {
  const { fx, nm } = nmFixture();
  const id = await startSession(fx);
  const farm = path.join(fx.wt(id, 'a'), 'node_modules');
  assert.ok(!fs.lstatSync(farm).isSymbolicLink(), 'a scoped node_modules is a per-worktree farm');
  assert.equal(fs.readlinkSync(path.join(farm, '@sc', 'self')), '../../pkgs/self', 'scope link keeps its relative target');
  assert.ok(fs.existsSync(path.join(farm, 'old-dep')));

  // Another session's dependency lands and canonical reinstalls: new-dep hoisted, old-dep gone.
  fs.mkdirSync(path.join(nm, 'new-dep'));
  fs.rmSync(path.join(nm, 'old-dep'), { recursive: true });
  const r = await gw(fx, ['status', id]);  // a session named: relinked in full
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.readlinkSync(path.join(farm, 'new-dep')), path.join(nm, 'new-dep'));
  assert.ok(fs.existsSync(path.join(farm, 'left-pad')), 'unchanged deps stay linked');
  assert.throws(() => fs.lstatSync(path.join(farm, 'old-dep')), 'dangling link removed');
  assert.equal(fs.readlinkSync(path.join(farm, '@sc', 'self')), '../../pkgs/self');
  assert.match(r.stderr, /relinked to canonical \(\+1 -1\), new: new-dep/);

  // A real dir where a link belongs (an npm install in the worktree) is reported, never deleted.
  fs.mkdirSync(path.join(farm, 'stray'));
  const r2 = await gw(fx, ['status', id]);
  assert.equal(r2.code, 0, r2.stderr);
  assert.match(r2.stderr, /WARNING real files where gw links belong \(stray\)/);
  assert.ok(fs.existsSync(path.join(farm, 'stray')));
  fs.rmSync(path.join(farm, 'stray'), { recursive: true });

  // status relinks only when the canonical install changed (npm rewrites .package-lock.json).
  fs.mkdirSync(path.join(nm, 'later-dep'));
  const quiet = await gw(fx, ['status']);
  assert.ok(!fs.existsSync(path.join(farm, 'later-dep')), 'unchanged install stamp: status leaves the farm alone');
  assert.equal(quiet.code, 0, quiet.stderr);
  fs.writeFileSync(path.join(nm, '.package-lock.json'), '{"v":2,"more":true}\n');
  assert.equal((await gw(fx, ['status'])).code, 0);
  assert.ok(fs.existsSync(path.join(farm, 'later-dep')), 'changed install stamp: status relinked');
});

test('done relinks the session farm before the gate, so the gate sees a dep landed elsewhere', async () => {
  const { fx, nm } = nmFixture();
  // The gate fails unless the dep canonical installed after the session started is visible.
  writeConfig(fx.root, { a: { linkPaths: ['node_modules'], nmScope: '@sc', gate: ['bash', '-c', 'test -e node_modules/fresh-dep'] }, b: {} });
  const id = await startSession(fx);
  fs.mkdirSync(path.join(nm, 'fresh-dep'));
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'x.txt'), 'x\n');
  const r = await gw(fx, ['done', id, '-m', 'feat: x']);
  assert.equal(r.code, 0, r.stderr);
});

test('write guard blocks npm install/ci inside a session worktree, allows --package-lock-only and canonical installs', async () => {
  const fx = makeFixture();
  const id = await startSession(fx);
  const bash = (cwd: string, command: string) => guard({ cwd, tool_name: 'Bash', tool_input: { command } });
  const wt = fx.wt(id, 'a');
  for (const c of ['npm install', 'npm i left-pad', 'npm ci', 'npm --prefix server install', 'cd x && npm uninstall y']) {
    const r = bash(wt, c);
    assert.equal(r.code, 2, c);
    assert.match(r.stderr, /inside a gw session worktree is blocked/);
  }
  assert.equal(bash(fx.root, `cd .worktrees/${id}/a && npm install`).code, 2, 'a cd into a worktree from the root counts');
  assert.equal(bash(wt, 'npm install --package-lock-only --ignore-scripts left-pad').code, 0);
  for (const c of ['npm test', 'npm run test:install', 'pnpm install', 'npx tsc']) assert.equal(bash(wt, c).code, 0, c);
  assert.equal(bash(fx.co('a'), 'npm install').code, 0, 'canonical checkout installs pass');
});

// ── the scar-tissue invariants ───────────────────────────────────────────────

test('a TRACKED linkPath is never landed as a deletion (the .env wipe)', async () => {
  const fx = makeFixture({ repos: { a: { trackedEnv: true, linkPaths: ['.env'] } } });
  const id = await startSession(fx);
  // Simulate the disaster preconditions: the linkPath vanishes from the worktree
  // (deleted / replaced by a dangling symlink) while other work is real.
  fs.rmSync(path.join(fx.wt(id, 'a'), '.env'));
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'README.md'), '# changed\n');
  const r = await gw(fx, ['done', id, '-m', 'docs: update readme']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /linked path '\.env' is TRACKED/);
  assert.match(git(fx.origin('a'), ['ls-tree', '-r', '--name-only', 'main']), /\.env/, '.env must survive on origin/main');
  assert.equal(git(fx.origin('a'), ['show', 'main:.env']), 'SECRET=1');
  assert.equal(git(fx.origin('a'), ['show', 'main:README.md']), '# changed', 'the real change still lands');
});

test('a session path that resolves to a real checkout is never staged or destroyed through', async () => {
  const fx = makeFixture();
  const id = await startSession(fx);
  // Replace the session's repo-a worktree with a symlink to the CANONICAL checkout.
  fs.rmSync(fx.wt(id, 'a'), { recursive: true, force: true });
  fs.symlinkSync(fx.co('a'), fx.wt(id, 'a'));
  const canonicalHead = git(fx.co('a'), ['rev-parse', 'HEAD']);

  const r = await gw(fx, ['done', id, '-m', 'unused']);
  assert.match(r.stderr, /\[a\] skipped: .* not an isolated/, 'must refuse to stage into the canonical checkout');
  // b had no changes -> session removed; that removal must not follow the symlink.
  assert.ok(fs.existsSync(path.join(fx.co('a'), '.git')), 'canonical .git must survive');
  assert.equal(git(fx.co('a'), ['rev-parse', 'HEAD']), canonicalHead);
  assert.equal(git(fx.co('a'), ['show', 'HEAD:README.md']), '# a');
});

test('done --show on a STALE branch previews only this session\'s work, never a revert of newer base commits', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'mine.txt'), 'mine\n'); // this session's work

  // Someone else lands on origin/main AFTER this branch forked. A two-dot diff vs the
  // tip of origin/main would render their commit backwards, as deletions — an agent
  // reading that preview writes a commit message describing a revert that never happened.
  fs.writeFileSync(path.join(fx.co('a'), 'theirs.txt'), 'theirs\n');
  git(fx.co('a'), ['add', '-A']);
  git(fx.co('a'), ['commit', '-q', '-m', 'feat: theirs']);
  git(fx.co('a'), ['push', '-q', 'origin', 'main']);

  const r = await gw(fx, ['done', id, '--show']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /mine\.txt/, "the session's own file must appear");
  assert.doesNotMatch(r.stdout, /theirs\.txt/, "a newer base commit must NEVER appear in the preview");
  assert.doesNotMatch(r.stdout, /^-theirs$/m, 'and must never render as a deletion');
  assert.match(r.stderr, /1 commit\(s\) behind origin\/main/, 'staleness must be surfaced, not silent');
  assert.ok(fs.existsSync(fx.sessionDir(id)), '--show must land nothing');
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'feat: theirs', '--show must push nothing');
});

test('done fast-forwards the session\'s UNCHANGED sibling repos before the gate', async () => {
  // The gate of the changed repo reads its sibling (like a fixture-parity test). The
  // sibling moved on origin after the session started; gating against the stale copy
  // failed lands for code that no longer existed on main.
  const fx = makeFixture({ repos: { a: { gate: ['bash', '-c', 'test -f ../b/sibling-new.txt'] }, b: {} } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'mine.txt'), 'mine\n');
  fs.writeFileSync(path.join(fx.co('b'), 'sibling-new.txt'), 'new\n');
  git(fx.co('b'), ['add', '-A']);
  git(fx.co('b'), ['commit', '-q', '-m', 'feat: sibling moved']);
  git(fx.co('b'), ['push', '-q', 'origin', 'main']);

  const r = await gw(fx, ['done', id, '-m', 'feat: mine']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /\[b\] unchanged here — fast-forwarded 1 commit/);
  assert.match(r.stderr, /merged \+ pushed: a/);
  assert.doesNotMatch(r.stderr, /merged \+ pushed: .*b/, 'the unchanged sibling must not be landed');
});

// ── abort safety ─────────────────────────────────────────────────────────────

test('abort --in-claude refuses unlanded work without --yes, discards with it', async () => {
  const fx = makeFixture();
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'precious.txt'), 'do not lose\n');

  const refuse = await gw(fx, ['abort', id, '--in-claude']);
  assert.notEqual(refuse.code, 0);
  assert.match(refuse.stderr, /UNLANDED work/);
  assert.match(refuse.stderr, /refusing to discard/);
  assert.ok(fs.existsSync(fx.sessionDir(id)), 'session must survive the refusal');

  const discard = await gw(fx, ['abort', id, '--in-claude', '--yes']);
  assert.equal(discard.code, 0, discard.stderr);
  assert.match(discard.stderr, /discarded/);
  assert.ok(!fs.existsSync(fx.sessionDir(id)));
  assert.equal(git(fx.co('a'), ['branch', '--list', `gw/${id}`]), '', 'branch must be deleted');
});

test('abort with NOTHING unlanded proceeds in --in-claude without --yes; interactive "n" keeps', async () => {
  const fx = makeFixture();
  const id1 = await startSession(fx);
  const clean = await gw(fx, ['abort', id1, '--in-claude']);
  assert.equal(clean.code, 0, clean.stderr);
  assert.match(clean.stderr, /discarded/);

  const id2 = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id2, 'a'), 'keep.txt'), 'x\n');
  const kept = await gw(fx, ['abort', id2], { stdin: 'n\n' });
  assert.equal(kept.code, 0, kept.stderr);
  assert.match(kept.stderr, /UNLANDED work/, 'summary must be shown before the prompt');
  assert.match(kept.stderr, /kept\./);
  assert.ok(fs.existsSync(fx.sessionDir(id2)));
});

// ── ready ────────────────────────────────────────────────────────────────────

test('ready fails while work is unlanded and passes after it lands', async () => {
  const fx = makeFixture();
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'wip.txt'), 'x\n');

  const notReady = await gw(fx, ['ready']);
  assert.equal(notReady.code, 1);
  assert.match(notReady.stdout, /NOT ready/);
  assert.match(notReady.stdout, /has unlanded work/);

  const land = await gw(fx, ['done', id, '-m', 'feat: wip']);
  assert.equal(land.code, 0, land.stderr);

  const ready = await gw(fx, ['ready']);
  assert.equal(ready.code, 0, `${ready.stdout}\n${ready.stderr}`);
  assert.match(ready.stdout, /READY/);
});

// ── agent orchestration: scripted starts + JSON reports ──────────────────────

test('start --prompt --name --json makes a session without cd/launch and prints one JSON record', async () => {
  const fx = makeFixture();
  const r = await gw(fx, ['start', '--prompt', 'add the widget api', '--name', 'widget api', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.directive[0], 'NONE', 'a --json start must not ask the shell to cd or launch');
  const info = JSON.parse(r.stdout); // stdout is ONLY the record
  assert.equal(info.id, 'WT-001-widget-api', '--name is used verbatim (slugified), no namer');
  assert.equal(info.dir, fx.sessionDir(info.id));
  assert.equal(info.branch, `gw/${info.id}`);
  assert.equal(info.resumed, false);
  assert.deepEqual(info.repos.map((x: { key: string }) => x.key), fx.repoKeys);
  for (const repo of info.repos) {
    assert.equal(repo.dir, fx.wt(info.id, repo.key));
    assert.equal(git(repo.dir, ['rev-parse', '--abbrev-ref', 'HEAD']), `gw/${info.id}`);
  }
  assert.equal(info.agent, 'claude');
  assert.ok(Array.isArray(info.launcher) && info.launcher[0] === 'claude');
  const marker = JSON.parse(fs.readFileSync(path.join(fx.sessionDir(info.id), '.gw-session.json'), 'utf8'));
  assert.equal(marker.id, info.id);
  assert.equal(marker.prompt, 'add the widget api');
  assert.equal(marker.launch, 'scripted');
  assert.ok(!Number.isNaN(Date.parse(marker.started_at)));
  assert.ok('herdr_pane_id' in marker.owner && 'claude_session_id' in marker.owner);
  for (const repo of info.repos) assert.equal(git(repo.dir, ['status', '--porcelain']), '', 'the marker must sit outside every repo');
});

test('start --no-launch prints just the session dir; a scripted start inside a worktree makes a NEW session', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const first = await gw(fx, ['start', '--prompt', 'first', '--name', 'first', '--no-launch']);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.directive[0], 'NONE');
  const dir = first.stdout.trim();
  assert.equal(dir, fx.sessionDir('WT-001-first'));

  // An orchestrating agent whose shell sits inside WT-001 must not re-enter it.
  const second = await gw(fx, ['start', '--prompt', 'second', '--name', 'second', '--json'], { cwd: fx.wt('WT-001-first', 'a') });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).id, 'WT-002-second');

  // An explicit id with --json reports the existing session instead of launching it.
  const resumed = await gw(fx, ['start', 'WT-001', '--json']);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(resumed.directive[0], 'NONE');
  const info = JSON.parse(resumed.stdout);
  assert.equal(info.id, 'WT-001-first');
  assert.equal(info.resumed, true);
});

test('status --json and ready --json report unlanded work; done by id from the root lands it', async () => {
  const fx = makeFixture();
  const id = JSON.parse((await gw(fx, ['start', '--prompt', 'x', '--name', 'orch', '--json'])).stdout).id;
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'new.txt'), 'hello\n');

  const st = await gw(fx, ['status', '--json']);
  assert.equal(st.code, 0, st.stderr);
  const status = JSON.parse(st.stdout);
  assert.equal(status.root, fx.root);
  const s = status.sessions.find((x: { id: string }) => x.id === id);
  assert.ok(s, 'session listed');
  assert.equal(s.hasUnlandedWork, true);
  const a = s.repos.find((x: { key: string }) => x.key === 'a');
  assert.equal(a.untracked, 1);
  assert.equal(s.repos.find((x: { key: string }) => x.key === 'b').untracked, 0);

  const notReady = await gw(fx, ['ready', '--json']);
  assert.equal(notReady.code, 1, 'unlanded work blocks ready');
  const nr = JSON.parse(notReady.stdout);
  assert.equal(nr.ready, false);
  assert.ok(nr.sessions.some((x: { id: string; blocking: boolean }) => x.id === id && x.blocking));
  assert.ok(nr.problems.length >= 1);

  // Land it from the workspace root (not from inside the session), as an orchestrator would.
  const done = await gw(fx, ['done', id, '--in-agent', '-m', 'feat(a): add new.txt']);
  assert.equal(done.code, 0, done.stderr);
  assert.equal(done.directive[0], 'NONE');
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'feat(a): add new.txt');

  const ready = await gw(fx, ['ready', '--json']);
  assert.equal(ready.code, 0, ready.stdout + ready.stderr);
  const rr = JSON.parse(ready.stdout);
  assert.equal(rr.ready, true);
  assert.deepEqual(rr.sessions, []);
  assert.ok(rr.repos.every((x: { blocking: boolean }) => !x.blocking));
});

test('gw.sh: a non-TTY start never moves the caller shell, and GW_HOME is exported at source time', () => {
  const fx = makeFixture({ repos: { a: {} } });
  const gwSh = path.join(import.meta.dirname, '..', 'gw.sh');
  const script = `source "${gwSh}"; echo "HOME=$GW_HOME"; gw start --prompt t --name shell >/dev/null 2>&1; echo "RC=$?"; echo "PWD=$(pwd -P)"`;
  // GW_BASE and GW_CHANGED_FILES leak in when this suite runs as gw's own gate (see fixture.ts gw()).
  const { GW_HOME: _h, GW_BASE: _b, GW_CHANGED_FILES: _c, ...env } = process.env;
  const out = execFileSync('bash', ['--norc', '-c', script], {
    cwd: fx.root, encoding: 'utf8', input: '',
    env: { ...env, GW_ROOT: fx.root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  assert.match(out, new RegExp(`HOME=${path.resolve(import.meta.dirname, '..').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`));
  assert.match(out, /RC=0\n/);
  assert.equal(out.match(/PWD=(.*)/)![1], fs.realpathSync(fx.root));
  assert.ok(fs.existsSync(fx.wt('WT-001-shell', 'a')), 'the session was still created');
});

// zsh's `pwd -P` succeeds on a deleted cwd, so the old guard never fired there and
// node died with `uv_cwd ENOENT` before gw.ts ran.
for (const sh of ['zsh', 'bash']) {
  test(`gw.sh (${sh}): a deleted cwd is left for the workspace root before node starts`, (t) => {
    try { execFileSync(sh, ['-c', 'true']); } catch { t.skip(`${sh} not installed`); return; }
    const fx = makeFixture({ repos: { a: {} } });
    const gwSh = path.join(import.meta.dirname, '..', 'gw.sh');
    const dead = path.join(fx.root, '.worktrees', 'WT-009-gone');
    fs.mkdirSync(dead, { recursive: true });
    const script = `source "${gwSh}"; cd "${dead}" && rmdir "${dead}" && gw ready >/dev/null 2>&1; echo "RC=$?"; echo "PWD=$(pwd -P)"`;
    const { GW_ROOT: _r, GW_BASE: _b, GW_CHANGED_FILES: _c, GW_HOME: _h, ...env } = process.env; // the caller's GW_HOME would pick another gw
    const out = execFileSync(sh, sh === 'zsh' ? ['-f', '-c', script] : ['--norc', '-c', script], {
      cwd: fx.root, encoding: 'utf8', input: '',
      env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    assert.match(out, /RC=0\n/);
    assert.equal(out.match(/PWD=(.*)/)![1], fs.realpathSync(fx.root));
  });
}

test('setup maintains ONE gw guidance block in the workspace CLAUDE.md/AGENTS.md without touching the rest', async () => {
  const fx = makeFixture();
  const home = fs.mkdtempSync(path.join(fx.root, 'home-'));
  fs.writeFileSync(path.join(fx.root, 'CLAUDE.md'), '# My project\n\nHand-written notes.\n');

  const first = await gw(fx, ['setup'], { env: { HOME: home, CODEX_HOME: path.join(home, '.codex') } });
  assert.equal(first.code, 0, first.stderr);
  const claude = fs.readFileSync(path.join(fx.root, 'CLAUDE.md'), 'utf8');
  assert.ok(claude.startsWith('# My project\n\nHand-written notes.\n'), 'existing content kept');
  assert.match(claude, /<!-- gw:begin[^\n]*-->\n## gw \(Grove Workspace\)/);
  assert.match(claude, /canonical checkouts \(`a\/`, `b\/`\) are READ-ONLY/);
  assert.match(claude, /\/gw-sessions/);
  const agents = fs.readFileSync(path.join(fx.root, 'AGENTS.md'), 'utf8');
  assert.ok(agents.startsWith('<!-- gw:begin'), 'AGENTS.md created with just the block');
  assert.ok(fs.existsSync(path.join(home, '.claude', 'commands', 'gw-sessions.md')));

  // Edit inside the block is replaced; a second run is idempotent (one block, same bytes).
  fs.writeFileSync(path.join(fx.root, 'CLAUDE.md'), claude.replace('Rule #1', 'STALE') + '\nTrailing notes.\n');
  const second = await gw(fx, ['setup'], { env: { HOME: home, CODEX_HOME: path.join(home, '.codex') } });
  assert.equal(second.code, 0, second.stderr);
  const after2 = fs.readFileSync(path.join(fx.root, 'CLAUDE.md'), 'utf8');
  assert.equal(after2.match(/gw:begin/g)!.length, 1);
  assert.ok(!after2.includes('STALE') && after2.includes('Rule #1'));
  assert.ok(after2.endsWith('\nTrailing notes.\n'), 'content after the block kept');
  await gw(fx, ['setup'], { env: { HOME: home, CODEX_HOME: path.join(home, '.codex') } });
  assert.equal(fs.readFileSync(path.join(fx.root, 'CLAUDE.md'), 'utf8'), after2);
});

// ── herdr: start --herdr opens the session in a new Herdr tab ────────────────
// A fake `herdr` (GW_HERDR_BIN) records each call and answers with herdr-shaped JSON,
// so the whole plan (tab create args, the command typed into the pane) is checked
// without a live Herdr. The recorded pane command is then run for real against a fake
// agent, proving the prompt reaches the agent's argv intact.

function fakeHerdr(root: string): { bin: string; calls: () => string[][] } {
  const log = path.join(root, 'herdr-calls.jsonl');
  const bin = path.join(root, 'fake-herdr');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
// FAKE_BUSY_POLLS: the shell reports an rc child in the foreground for that many polls.
const polls = fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('\\n').filter((l) => l.includes('process-info')).length;
const busy = polls <= Number(process.env.FAKE_BUSY_POLLS || 0);
if (args[1] === 'process-info') {
  console.log(JSON.stringify({ result: { process_info: { shell_pid: 10, foreground_process_group_id: busy ? 11 : 10 } } }));
} else if (args[1] === 'read') {
  console.log(busy ? '' : '~/x $ ');
} else if (args[1] === 'get' && process.env.FAKE_CLOSED) {
  console.error('{"error":"pane not found"}'); process.exit(1);
} else if (args[0] === 'tab' && args[1] === 'create') {
  console.log(JSON.stringify({ id: 'cli:tab:create', result: { tab: { tab_id: 'wT:t42' }, root_pane: { pane_id: 'wT:p7' } } }));
} else console.log(JSON.stringify({ id: 'cli:' + args.slice(0, 2).join(':'), result: {} }));
`, { mode: 0o755 });
  return { bin, calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}
const HERDR_ENV = (bin: string) => ({ GW_HERDR_BIN: bin, HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'wT' });

test('start --herdr outside Herdr fails loudly before making any session', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const r = await gw(fx, ['start', '--herdr', '--prompt', 'x', '--name', 'x'], { env: { HERDR_ENV: '', HERDR_WORKSPACE_ID: '' } });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /--herdr needs a shell inside Herdr/);
  assert.ok(!fs.existsSync(path.join(fx.root, '.worktrees', 'WT-001-x')), 'no session on a refused --herdr');
  const both = await gw(fx, ['start', '--herdr', '--no-launch', '--prompt', 'x', '--name', 'x'], { env: { HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'wT' } });
  assert.notEqual(both.code, 0);
  assert.match(both.stderr, /drop --no-launch/);
});

test('start --herdr opens a tab at the session dir and hands the exact launch + prompt to it', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const herdr = fakeHerdr(fx.root);
  // A fake agent that records its argv, so we see exactly what the tab would launch.
  const argvOut = path.join(fx.root, 'agent-argv.json');
  const agentBin = path.join(fx.root, 'fake-agent');
  fs.writeFileSync(agentBin, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(argvOut)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n`, { mode: 0o755 });
  const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'gw.config.json'), 'utf8'));
  cfg.agents = { fake: { launcher: `${agentBin} --mode auto`, models: ['Big Model (High)'] } };
  fs.writeFileSync(path.join(fx.root, 'gw.config.json'), JSON.stringify(cfg));

  const prompt = `line one\nit's "quoted" with $HOME, \`ticks\` and $(whoami)\n--- trailing rule`;
  const r = await gw(fx, ['start', '--herdr', '--agent', 'fake', '--model', 'Big Model (High)', '--prompt', prompt, '--name', 'hd', '--json'], { env: HERDR_ENV(herdr.bin) });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.directive[0], 'NONE', 'the caller shell must not cd or launch');
  const info = JSON.parse(r.stdout);
  assert.equal(info.id, 'WT-001-hd');
  assert.deepEqual(info.herdr, { workspace: 'wT', tab: 'wT:t42', pane: 'wT:p7' });

  const calls = herdr.calls();
  assert.deepEqual(calls[0], ['tab', 'create', '--workspace', 'wT', '--cwd', fx.sessionDir(info.id), '--label', info.id, '--no-focus']);
  const runCall = calls.find((c) => c[1] === 'run')!;
  assert.deepEqual(runCall.slice(0, 3), ['pane', 'run', 'wT:p7']);
  const cmd = runCall[3];
  assert.match(cmd, /^sh '.*\/gw-launch\.sh' '.*\/\.gw-launch'$/);
  assert.ok(!cmd.includes('quoted'), 'the prompt is never typed into the pane');
  const launchFile = path.join(fx.sessionDir(info.id), '.gw-launch');
  assert.equal(fs.statSync(launchFile).mode & 0o777, 0o600);

  // Run what the tab's shell would run, with no gw function around.
  execFileSync('bash', ['--norc', '-c', cmd], { cwd: fx.sessionDir(info.id), env: { PATH: process.env.PATH } });
  const got = JSON.parse(fs.readFileSync(argvOut, 'utf8'));
  assert.deepEqual(got.argv.slice(0, 5), ['--mode', 'auto', '--model', 'Big Model (High)', '--']);
  assert.equal(got.argv.length, 6, 'the prompt is ONE argv word');
  assert.ok(got.argv[5].endsWith(`─── task ───\n${prompt}`), 'same wrapped prompt as an in-place launch, byte for byte');
  assert.ok(!fs.existsSync(launchFile), 'the launch file is consumed so it can never replay');

  // Resume in a tab: same session, resume launcher, no prompt; plain output is "<id>\t<tab>".
  const resumed = await gw(fx, ['start', info.id, '--herdr'], { env: HERDR_ENV(herdr.bin) });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(resumed.stdout.trim(), `${info.id}\twT:t42`);
  assert.equal(fs.readFileSync(path.join(fx.sessionDir(info.id), '.gw-launch'), 'utf8').split('\n')[1], '', 'a resume carries no prompt');
});

test('"herdr": true in config makes tabs the default inside Herdr only; --no-herdr and --json opt out', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const herdr = fakeHerdr(fx.root);
  const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'gw.config.json'), 'utf8'));
  fs.writeFileSync(path.join(fx.root, 'gw.config.json'), JSON.stringify({ ...cfg, herdr: true }));

  const inTab = await gw(fx, ['start', '--prompt', 'x', '--name', 'one'], { env: HERDR_ENV(herdr.bin) });
  assert.equal(inTab.code, 0, inTab.stderr);
  assert.equal(inTab.directive[0], 'NONE');
  assert.equal(inTab.stdout.trim(), 'WT-001-one\twT:t42');

  const here = await gw(fx, ['start', '--no-herdr', '--prompt', 'x', '--name', 'two'], { env: HERDR_ENV(herdr.bin) });
  assert.equal(here.directive[0], 'CD_AND_LAUNCH', '--no-herdr launches in place');
  const outside = await gw(fx, ['start', '--prompt', 'x', '--name', 'three'], { env: { GW_HERDR_BIN: herdr.bin, HERDR_ENV: '', HERDR_WORKSPACE_ID: '' } });
  assert.equal(outside.directive[0], 'CD_AND_LAUNCH', 'the config default is ignored outside Herdr');
  const json = await gw(fx, ['start', '--prompt', 'x', '--name', 'four', '--json'], { env: HERDR_ENV(herdr.bin) });
  assert.equal(JSON.parse(json.stdout).herdr, undefined, 'a --json orchestrator keeps driving; no tab');
  assert.equal(herdr.calls().filter((c) => c[1] === 'create').length, 1, 'only the first start opened a tab');
});

test('start --herdr: a failed pane run closes the new tab and keeps the session', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const herdr = fakeHerdr(fx.root);
  const src = fs.readFileSync(herdr.bin, 'utf8').replace("} else console.log", "} else if (args[1] === 'run') { console.error('{\"error\":\"pane gone\"}'); process.exit(1); } else console.log");
  fs.writeFileSync(herdr.bin, src);
  const r = await gw(fx, ['start', '--herdr', '--prompt', 'x', '--name', 'bad'], { env: HERDR_ENV(herdr.bin) });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /pane gone/);
  assert.match(r.stderr, /gw start WT-001-bad/);
  assert.deepEqual(herdr.calls().at(-1), ['tab', 'close', 'wT:t42']);
  assert.ok(fs.existsSync(fx.wt('WT-001-bad', 'a')), 'the session survives');
  assert.ok(!fs.existsSync(path.join(fx.sessionDir('WT-001-bad'), '.gw-launch')));
});

test('start --herdr waits for the new shell to reach its prompt before typing, and gives up after the timeout', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const herdr = fakeHerdr(fx.root);
  // The shell's rc keeps a child in the foreground for 3 polls, then a prompt shows.
  const r = await gw(fx, ['start', '--herdr', '--prompt', 'x', '--name', 'slow'], { env: { ...HERDR_ENV(herdr.bin), FAKE_BUSY_POLLS: '3' } });
  assert.equal(r.code, 0, r.stderr);
  const kinds = herdr.calls().map((c) => c[1]);
  const run = kinds.indexOf('run');
  assert.equal(kinds.slice(0, run).filter((k) => k === 'process-info').length, 5, '3 busy polls, then 2 ready ones in a row');
  assert.doesNotMatch(r.stderr, /isn't at a prompt/);

  // A shell that never settles: type anyway after GW_HERDR_READY_MS, and say so.
  const stuck = await gw(fx, ['start', '--herdr', '--prompt', 'x', '--name', 'stuck'], { env: { ...HERDR_ENV(herdr.bin), FAKE_BUSY_POLLS: '1000', GW_HERDR_READY_MS: '300' } });
  assert.equal(stuck.code, 0, stuck.stderr);
  assert.match(stuck.stderr, /isn't at a prompt yet; sending the launch anyway/);
  assert.equal(herdr.calls().filter((c) => c[1] === 'run').length, 2);
});

test('status records the Herdr tab a session was opened in, and whether its pane is still open', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const herdr = fakeHerdr(fx.root);
  await gw(fx, ['start', '--prompt', 'x', '--name', 'plain', '--json']);
  const r = await gw(fx, ['start', '--herdr', '--prompt', 'x', '--name', 'tabbed'], { env: HERDR_ENV(herdr.bin) });
  assert.equal(r.code, 0, r.stderr);

  const status = async (env: Record<string, string>) => {
    const s = await gw(fx, ['status', '--json'], { env });
    assert.equal(s.code, 0, s.stderr);
    return Object.fromEntries(JSON.parse(s.stdout).sessions.map((x: { id: string; herdr: unknown }) => [x.id, x.herdr]));
  };
  const live = await status(HERDR_ENV(herdr.bin));
  assert.equal(live['WT-001-plain'], null);
  const rec = live['WT-002-tabbed'] as { tab: string; pane: string; workspace: string; openedAt: number; open: boolean };
  assert.deepEqual({ ...rec, openedAt: 0 }, { workspace: 'wT', tab: 'wT:t42', pane: 'wT:p7', openedAt: 0, open: true });
  assert.ok(rec.openedAt > 0);
  assert.equal((await status({ ...HERDR_ENV(herdr.bin), FAKE_CLOSED: '1' }))['WT-002-tabbed'].open, false);
  assert.equal((await status({ HERDR_ENV: '', HERDR_WORKSPACE_ID: '' }))['WT-002-tabbed'].open, null, 'outside Herdr it cannot tell');

  const human = await gw(fx, ['status'], { env: { ...HERDR_ENV(herdr.bin), FAKE_CLOSED: '1' } });
  assert.match(human.stdout, /WT-002-tabbed {2}\(herdr tab wT:t42, pane wT:p7, closed\)/);
});

// ── write guard: canonical checkouts are read-only for agents ────────────────
const GUARD = path.join(import.meta.dirname, '..', 'hooks', 'guard.mjs');
function guard(input: object, env: NodeJS.ProcessEnv = {}): { code: number; stderr: string } {
  const { GW_ALLOW_MAIN: _a, ...base } = process.env;
  try {
    execFileSync('node', [GUARD], { input: JSON.stringify(input), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...base, ...env } });
    return { code: 0, stderr: '' };
  } catch (e) {
    const err = e as { status: number; stderr: string };
    return { code: err.status, stderr: err.stderr };
  }
}

test('write guard blocks canonical edits, allows worktrees, ignored files, outside paths and the bypass', async () => {
  const fx = makeFixture();
  fs.writeFileSync(path.join(fx.co('a'), '.gitignore'), '.env\n');
  const id = await startSession(fx);
  const edit = (file_path: string) => ({ cwd: fx.root, tool_name: 'Edit', tool_input: { file_path } });

  const blocked = guard(edit(path.join(fx.co('a'), 'src', 'x.ts')));
  assert.equal(blocked.code, 2);
  assert.match(blocked.stderr, /canonical a checkout, which is read-only/);
  assert.ok(blocked.stderr.includes(path.join(fx.wt(id, 'a'), 'src', 'x.ts')), 'points at the same file in the open session');

  assert.equal(guard({ cwd: fx.co('a'), tool_input: { file_path: 'README.md' } }).code, 2, 'relative paths resolve against cwd');
  assert.equal(guard({ cwd: fx.root, tool_input: { notebook_path: path.join(fx.co('b'), 'n.ipynb') } }).code, 2, 'NotebookEdit too');
  assert.equal(guard(edit(path.join(fx.wt(id, 'a'), 'src', 'x.ts'))).code, 0, 'session worktree edits pass');
  assert.equal(guard(edit(path.join(fx.co('a'), '.env'))).code, 0, 'git-ignored files in a canonical checkout pass');
  assert.equal(guard(edit(path.join(fx.root, 'notes.md'))).code, 0, 'workspace-root files pass');
  assert.equal(guard(edit(path.join(os.tmpdir(), 'elsewhere.txt'))).code, 0, 'files outside any workspace pass');
  assert.equal(guard(edit(path.join(fx.co('a'), 'src', 'x.ts')), { GW_ALLOW_MAIN: '1' }).code, 0, 'GW_ALLOW_MAIN=1 bypasses');
  assert.equal(guard({ tool_input: {} }).code, 0, 'no path: nothing to guard');
});

test('setup installs the write guard into .claude/settings.json once, keeping other hooks', async () => {
  const fx = makeFixture();
  const home = fs.mkdtempSync(path.join(fx.root, 'home-'));
  const settingsFile = path.join(fx.root, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const other = { matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'echo other' }] };
  fs.writeFileSync(settingsFile, JSON.stringify({ hooks: { PreToolUse: [other], Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }] }, permissions: { allow: ['Bash(ls)'] } }));

  const env = { HOME: home, CODEX_HOME: path.join(home, '.codex') };
  for (let i = 0; i < 2; i++) assert.equal((await gw(fx, ['setup'], { env })).code, 0);
  const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  const guards = s.hooks.PreToolUse.filter((e: { hooks: Array<{ command: string }> }) => e.hooks.some((h) => h.command.includes('guard.mjs')));
  assert.equal(guards.length, 1, 'exactly one guard entry after two runs');
  assert.equal(guards[0].matcher, 'Write|Edit|MultiEdit|NotebookEdit|Bash');
  assert.ok(guards[0].hooks[0].command.includes(GUARD));
  assert.deepStrictEqual(s.hooks.PreToolUse[0], other, 'existing PreToolUse hook kept');
  assert.equal(s.hooks.Stop[0].hooks[0].command, 'echo stop');
  assert.deepStrictEqual(s.permissions, { allow: ['Bash(ls)'] });
});

// Claude Code reads project settings from the folder it starts in, never its parents, so
// the workspace's guard never ran for an agent started in .worktrees/<id>/.
test('start puts the write guard in the session folder\'s own Claude settings, beside the MCP approvals, and resume keeps one', async () => {
  const fx = makeFixture();
  fs.writeFileSync(path.join(fx.root, '.mcp.json'), JSON.stringify({ mcpServers: { docs: {} } }));
  const r = await gw(fx, ['start', '--prompt', 'x', '--name', 'guarded', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const id = JSON.parse(r.stdout).id;
  const file = path.join(fx.sessionDir(id), '.claude', 'settings.local.json');
  const own = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] };
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  s.hooks.PreToolUse.unshift(own);
  fs.writeFileSync(file, JSON.stringify(s));
  assert.equal((await gw(fx, ['start', id, '--no-launch'])).code, 0);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  const guards = after.hooks.PreToolUse.filter((e: { hooks: Array<{ command: string }> }) => e.hooks.some((h) => h.command.includes('guard.mjs')));
  assert.equal(guards.length, 1, 'one guard after a resume');
  assert.equal(guards[0].matcher, 'Write|Edit|MultiEdit|NotebookEdit|Bash');
  assert.ok(guards[0].hooks[0].command.includes(GUARD));
  assert.deepStrictEqual(after.hooks.PreToolUse[0], own, 'a hook of the session\'s own is kept');
  assert.deepStrictEqual(after.enabledMcpjsonServers, ['docs']);
  for (const repo of fx.repoKeys) assert.equal(git(fx.wt(id, repo), ['status', '--porcelain']), '', 'the settings sit outside every repo');
});

// ── hooks ────────────────────────────────────────────────────────────────────

test('hooks: start, land, fail and abort (and every other event) run every executable hook with the event as JSON', async () => {
  const fx = makeFixture({ repos: { a: {}, b: { gate: ['bash', '-c', 'test ! -f fail-me'] } } });
  const dir = path.join(fx.root, 'hooks');
  fs.mkdirSync(dir);
  const log = path.join(fx.root, 'hook.log');
  fs.writeFileSync(path.join(dir, 'record'), `#!/bin/sh\n{ printf '%s ' "$1"; cat; echo; } >> '${log}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'broken'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'README'), 'not executable, skipped\n');
  const env = { GW_HOOKS_DIR: dir };
  const all = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => {
    const i = l.indexOf(' ');
    return { arg: l.slice(0, i), ...JSON.parse(l.slice(i + 1)) };
  });
  // The session's lifecycle; gate and turn events come in between (checked below).
  const events = () => all().filter((x) => !['gate', 'turn'].includes(x.event));

  const s = await gw(fx, ['start', '--prompt', 'add retry', '--name', 'retry', '--json'], { env });
  assert.strictEqual(s.code, 0, s.stderr);
  assert.match(s.stderr, /hook broken \(start\) failed: exit 3/); // logged, never fatal
  const id = JSON.parse(s.stdout).id;
  let e = events();
  assert.strictEqual(e.length, 1);
  assert.deepStrictEqual([e[0].arg, e[0].event, e[0].id, e[0].title, e[0].agent, e[0].workspace], ['start', 'start', id, 'retry', 'claude', path.basename(fx.root)]);
  assert.deepStrictEqual(e[0].repos, ['a', 'b']);
  assert.strictEqual(e[0].dir, path.join(fx.root, '.worktrees', id));

  fs.writeFileSync(path.join(fx.wt(id, 'b'), 'fail-me'), 'x\n');
  const f = await gw(fx, ['done', id, '-m', 'retry'], { env });
  assert.notStrictEqual(f.code, 0);
  e = events();
  assert.strictEqual(e[1].event, 'fail');
  assert.strictEqual(e[1].id, id);
  assert.match(e[1].error, /\[b\] gate failed/);

  fs.rmSync(path.join(fx.wt(id, 'b'), 'fail-me'));
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'retry.txt'), 'x\n');
  const d = await gw(fx, ['done', id, '-m', 'retry'], { env });
  assert.strictEqual(d.code, 0, d.stderr);
  e = events();
  assert.strictEqual(e.length, 3);
  // b counts too: the failed attempt committed (and the fix removed) fail-me there.
  assert.deepStrictEqual([e[2].event, e[2].id, e[2].repos], ['land', id, ['a', 'b']]);

  const id2 = JSON.parse((await gw(fx, ['start', '--prompt', 'x', '--name', 'gone', '--json'], { env })).stdout).id;
  const a = await gw(fx, ['abort', id2, '--in-claude', '--yes'], { env });
  assert.strictEqual(a.code, 0, a.stderr);
  e = events();
  assert.deepStrictEqual(e.slice(3).map((x) => [x.event, x.id]), [['start', id2], ['abort', id2]]);
  // Gates and their turns reach the hooks too, each with its arg and the event record.
  const gates = all().filter((x) => x.event === 'gate');
  assert.deepStrictEqual(gates.map((x) => [x.arg, x.repo, x.ok]), [['gate', 'b', false], ['gate', 'b', true]]);
  assert.ok(gates.every((x) => x.session === id && x.details.repo === 'b' && typeof x.uid === 'string' && x.root === fx.root));
  assert.deepStrictEqual([...new Set(all().filter((x) => x.event === 'turn').map((x) => x.action))].sort(), ['held', 'released']);
});

test('ids: one counter per project on origin; concurrent starts on two machines never share a number', async () => {
  const fx = makeFixture();
  const other = cloneWorkspace(fx); // a second machine: its own root and .gw-seq
  const start = (w: typeof fx, name: string) => gw(w, ['start', '--prompt', name, '--name', name, '--json']);
  const first = await start(fx, 'one');
  assert.equal(first.code, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).id, 'WT-001-one');
  // The other machine has never started a session, yet goes on from origin's count.
  const next = await start(other, 'two');
  assert.equal(JSON.parse(next.stdout).id, 'WT-002-two');
  const runs = await Promise.all([1, 2, 3, 4].flatMap((i) => [start(fx, `a${i}`), start(other, `b${i}`)]));
  for (const r of runs) assert.equal(r.code, 0, r.stderr);
  const nums = runs.map((r) => Number(parseId(JSON.parse(r.stdout).id)!.slice(3))).sort((x, y) => x - y);
  assert.deepEqual(nums, [3, 4, 5, 6, 7, 8, 9, 10], 'eight starts, eight different numbers');
  const refs = sh('git', ['ls-remote', fx.origin(fx.repoKeys[0]), 'refs/gw/ids/*']).trim().split('\n').map((l) => Number(l.split('refs/gw/ids/')[1])).sort((x, y) => x - y);
  assert.deepEqual(refs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'each number is a ref on origin');
  // A machine whose own counter is ahead starts from it; the other follows origin.
  fs.writeFileSync(path.join(other.root, '.gw-seq'), '20\n');
  assert.equal(JSON.parse((await start(other, 'ahead')).stdout).id, 'WT-021-ahead');
  assert.equal(JSON.parse((await start(fx, 'behind')).stdout).id, 'WT-022-behind');
  const ev = fs.readFileSync(path.join(fx.root, '.gw', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.equal(ev.details.claimed, 'origin');
  assert.equal(ev.details.number, 22);
});

test('ids: with origin out of reach, the id carries the machine name and the fallback is logged', async () => {
  const fx = makeFixture();
  const other = cloneWorkspace(fx);
  git(other.co(other.repoKeys[0]), ['remote', 'set-url', 'origin', path.join(other.root, 'no-such-origin.git')]);
  assert.equal(JSON.parse((await gw(fx, ['start', '--prompt', 'x', '--name', 'x', '--json'])).stdout).id, 'WT-001-x');
  const r = await gw(other, ['start', '--prompt', 'off', '--name', 'off', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const id = JSON.parse(r.stdout).id;
  assert.equal(id, `WT-001-${machineTag()}-off`, 'the local number, named for this machine');
  assert.equal(parseId(id), 'WT-001');
  assert.match(r.stderr, /origin could not be reached: this session is WT-001-/);
  assert.ok(fs.existsSync(other.wt(id, 'a')), 'the session was still made');
  const ev = JSON.parse(fs.readFileSync(path.join(other.root, '.gw', 'events.jsonl'), 'utf8').trim().split('\n').at(-1)!);
  assert.equal(ev.details.claimed, 'offline');
  assert.match(ev.details.claim_note, /could not be reached/);
  assert.equal(machineTag('Duck-Linux.local'), 'duck-linux');
});

test('events: every start, gate, turn, land, fail and abort is one line in <root>/.gw/events.jsonl; the squash names its session', async () => {
  const fx = makeFixture({ repos: { a: {}, b: { gate: ['bash', '-c', 'test ! -f fail-me'] } } });
  const file = path.join(fx.root, '.gw', 'events.jsonl');
  const read = () => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const id = JSON.parse((await gw(fx, ['start', '--prompt', 'add retry', '--name', 'retry', '--json'])).stdout).id;
  fs.writeFileSync(path.join(fx.wt(id, 'b'), 'fail-me'), 'x\n');
  assert.notStrictEqual((await gw(fx, ['done', id, '-m', 'feat: retry'])).code, 0);
  fs.rmSync(path.join(fx.wt(id, 'b'), 'fail-me'));
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'retry.txt'), 'one\ntwo\n');
  const d = await gw(fx, ['done', id, '-m', 'feat: retry']);
  assert.strictEqual(d.code, 0, d.stderr);
  const id2 = JSON.parse((await gw(fx, ['start', '--prompt', 'x', '--name', 'gone', '--json'])).stdout).id;
  assert.strictEqual((await gw(fx, ['abort', id2, '--in-claude', '--yes'])).code, 0);

  const ev = read();
  for (const e of ev) {
    assert.deepStrictEqual(Object.keys(e).sort(), ['at', 'details', 'event', 'machine', 'session', 'uid', 'v', 'workspace']);
    assert.strictEqual(e.machine, os.hostname());
    assert.strictEqual(e.workspace, path.basename(fx.root));
  }
  assert.strictEqual(new Set(ev.map((e) => e.uid)).size, ev.length, 'every event has its own uid');
  const kinds = ev.map((e) => (e.event === 'turn' ? `turn:${e.details.action}` : e.event === 'gate' ? `gate:${e.details.ok}` : e.event));
  assert.deepStrictEqual(kinds, ['start', 'turn:held', 'gate:false', 'turn:released', 'fail', 'turn:held', 'gate:true', 'turn:released', 'land', 'start', 'abort']);
  const failGate = ev.find((e) => e.event === 'gate' && !e.details.ok);
  assert.deepStrictEqual([failGate.session, failGate.details.repo, failGate.details.gate, failGate.details.exit, failGate.details.timed_out], [id, 'b', 'gate', 1, false]);
  assert.match(failGate.details.cmd, /test ! -f fail-me/);
  assert.strictEqual(typeof failGate.details.duration_ms, 'number');
  assert.match(ev.find((e) => e.event === 'fail').details.error, /\[b\] gate failed/);
  const land = ev.find((e) => e.event === 'land');
  assert.deepStrictEqual(land.details.repos, ['a', 'b']);
  const a = land.details.landed.find((r: { repo: string }) => r.repo === 'a');
  assert.strictEqual(a.sha, git(fx.origin('a'), ['rev-parse', 'main']));
  assert.deepStrictEqual([a.files, a.added, a.deleted], [1, 2, 0]);
  assert.ok(a.commits >= 1);
  assert.strictEqual(land.details.gate, 'passed');

  // The squash commit carries its session as a trailer, and no other attribution.
  const body = git(fx.origin('a'), ['log', '-1', '--format=%B', 'main']);
  assert.match(body, new RegExp(`^feat: retry\\n\\nGw-Session: ${id}$`));
  assert.strictEqual(git(fx.origin('a'), ['log', '-1', '--format=%(trailers:key=Gw-Session,valueonly)', 'main']).trim(), id);

  // gw log: readable, newest last; filtered by session and by time; --json is the log.
  const l = await gw(fx, ['log']);
  assert.strictEqual(l.code, 0, l.stderr);
  const lines = l.stdout.trim().split('\n');
  assert.strictEqual(lines.length, ev.length);
  assert.match(lines[0], /start\s+started "retry" in a, b with claude/);
  assert.match(lines.find((x) => / gate /.test(x) && /FAILED/.test(x))!, /b gate FAILED \(exit 1\) after [\d.]+s: bash -c test ! -f fail-me/);
  assert.match(lines.find((x) => / land /.test(x))!, new RegExp(`landed: a ${a.sha.slice(0, 7)} \\+2 -0`));
  assert.match(lines[lines.length - 1], /abort\s+aborted/);
  assert.match(lines[0], /^[A-Z][a-z]{2} \d{1,2} \d{1,2}:\d\d [ap]m /, 'a 12-hour clock');
  const short = id.match(/^WT-\d+/)![0];
  const bySession = JSON.parse((await gw(fx, ['log', '--session', short, '--json'])).stdout);
  assert.ok(bySession.length > 0 && bySession.every((e: { session: string }) => e.session === id));
  assert.deepStrictEqual(JSON.parse((await gw(fx, ['log', '--json'])).stdout), ev);
  assert.strictEqual(JSON.parse((await gw(fx, ['log', '--since', '1h', '--json'])).stdout).length, ev.length);
  assert.strictEqual(JSON.parse((await gw(fx, ['log', '--since', '2099-01-01', '--json'])).stdout).length, 0);
  const bad = await gw(fx, ['log', '--since', 'soon']);
  assert.notStrictEqual(bad.code, 0);
  assert.match(bad.stderr, /--since takes a duration/);
});

test('events: gw run in a workspace logs its turn waited, held and released; outside one nothing is logged', async () => {
  const fx = makeFixture();
  const file = path.join(fx.root, '.gw', 'events.jsonl');
  const read = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const alone = gw(fx, ['run', '--alone', '--why', 'timing', '--', 'sleep', '1']);
  await until(() => read().some((e) => e.details.action === 'held'));
  const r = await gw(fx, ['run', '--', 'bash', '-c', 'exit 3']);
  assert.strictEqual(r.code, 3);
  assert.strictEqual((await alone).code, 0);
  const ev = read().filter((e) => e.event === 'turn');
  const actions = ev.map((e) => `${e.details.cmd}:${e.details.action}`);
  assert.deepStrictEqual(actions.filter((x) => x.startsWith('bash')), ['bash -c exit 3:waited', 'bash -c exit 3:held', 'bash -c exit 3:released']);
  const waited = ev.find((e) => e.details.action === 'waited');
  assert.match(waited.details.behind[0], /sleep 1 \(alone; timing\)/);
  const held = ev.find((e) => e.details.cmd === 'bash -c exit 3' && e.details.action === 'held');
  assert.ok(held.details.waited_ms >= 300, String(held.details.waited_ms));
  assert.strictEqual(ev.find((e) => e.details.cmd === 'bash -c exit 3' && e.details.action === 'released').details.exit, 3);
  assert.ok(ev.every((e) => e.session === null));

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-out-'));
  try {
    const before = read().length;
    assert.strictEqual((await gw(fx, ['run', '--', 'true'], { cwd: outside, env: { GW_ROOT: '' } })).code, 0);
    assert.strictEqual(read().length, before);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

test('gw --version prints the version, and status --json reports it', async () => {
  const fx = makeFixture();
  const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(GW_TS), '..', 'package.json'), 'utf8'));
  const v = await gw(fx, ['--version']);
  assert.strictEqual(v.stdout.trim(), pkg.version);
  assert.strictEqual(JSON.parse((await gw(fx, ['status', '--json'])).stdout).gw.version, pkg.version);
});

test('status carries each session\'s size: files, lines, areas and tests per repo, committed and uncommitted, new files included', async () => {
  const fx = makeFixture({ repos: { a: {}, b: {}, c: {} } });
  const id = JSON.parse((await gw(fx, ['start', '--prompt', 'x', '--name', 'big', '--json'])).stdout).id;
  const a = fx.wt(id, 'a');
  fs.mkdirSync(path.join(a, 'src'));
  fs.writeFileSync(path.join(a, 'src', 'one.ts'), 'a\nb\nc\n');
  sh('git', ['add', '-A'], a);
  sh('git', ['commit', '-qm', 'one'], a);
  fs.writeFileSync(path.join(a, 'notes.md'), 'x\ny\n');                  // new, untracked
  fs.mkdirSync(path.join(fx.wt(id, 'b'), 'test'));
  fs.writeFileSync(path.join(fx.wt(id, 'b'), 'test', 'retry.test.ts'), 'it\n');
  const r = await gw(fx, ['status', id, '--json']);
  assert.strictEqual(r.code, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.strictEqual(got.sessions.length, 1);
  assert.strictEqual(got.sessions[0].id, id);
  const size = got.sessions[0].size;
  assert.deepStrictEqual(size.repos, [
    { repo: 'a', files: 2, added: 5, deleted: 0, areas: ['.', 'src'], tests: false },
    { repo: 'b', files: 1, added: 1, deleted: 0, areas: ['test'], tests: true },
  ]);
  assert.deepStrictEqual(size.total, { files: 3, added: 6, deleted: 0 });
  assert.strictEqual(size.tests, true);
  const plain = await gw(fx, ['status', id]);
  assert.match(plain.stdout, new RegExp(`^${id}  3 file\\(s\\), \\+6 -0, tests`, 'm'));
  assert.notStrictEqual((await gw(fx, ['status', 'WT-999'])).code, 0);
});

// ── machine turns (gw run, and the gate's turn) ──────────────────────────────

test('turns: alone conflicts with everything; shared only over a resource; a held turn covers no more than it holds', () => {
  const alone = { mode: 'alone' as const, uses: [] }, shared = { mode: 'shared' as const, uses: [] }, card = { mode: 'shared' as const, uses: ['card'] };
  assert.ok(conflicts(alone, shared) && conflicts(shared, alone) && conflicts(alone, alone));
  assert.ok(!conflicts(shared, shared) && !conflicts(shared, card));
  assert.ok(conflicts(card, card));
  assert.ok(covers(alone, card) && covers(alone, alone) && covers(card, shared) && covers(card, card));
  assert.ok(!covers(shared, alone) && !covers(shared, card));
});

const until = async (cond: () => boolean, ms = 20_000): Promise<void> => {
  for (const end = Date.now() + ms; !cond(); ) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 50)); }
};
const lines = (f: string): string[] => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
const turnFiles = (fx: { root: string }): string[] => { try { return fs.readdirSync(path.join(fx.root, '.turns')).filter((n) => n.endsWith('.json')); } catch { return []; } };
// A job that logs when it starts and ends, `secs` apart.
const job = (log: string, name: string, secs: number): string[] => ['bash', '-c', `echo "${name} in" >> "${log}"; sleep ${secs}; echo "${name} out" >> "${log}"`];

test('gw run: shared turns overlap; an alone turn waits for them, and a shared one queued after it waits for it', async () => {
  const fx = makeFixture();
  const log = path.join(fx.root, 'log');
  const s1 = gw(fx, ['run', '--shared', '--', ...job(log, 's1', 2)]);
  const s2 = gw(fx, ['run', '--', ...job(log, 's2', 2)]);                           // shared is the default
  await until(() => lines(log).filter((l) => l.endsWith(' in')).length === 2);       // both run at once
  const a = gw(fx, ['run', '--alone', '--why', 'frame times', '--', ...job(log, 'a', 1)]);
  await until(() => turnFiles(fx).length === 3);
  const s3 = gw(fx, ['run', '--shared', '--', ...job(log, 's3', 0.2)]);
  await until(() => turnFiles(fx).length === 4);
  const st = JSON.parse((await gw(fx, ['status', '--json'])).stdout);
  const byCmd = (c: string) => st.turns.find((t: { cmd: string }) => t.cmd.includes(`echo "${c} in"`));
  assert.strictEqual(byCmd('a').state, 'waiting');
  assert.strictEqual(byCmd('a').why, 'frame times');
  assert.strictEqual(byCmd('a').waitingFor.length, 2, 'the alone turn waits for both shared ones');
  assert.deepStrictEqual(byCmd('s3').waitingFor, [byCmd('a').id], 'the later shared turn waits for the alone one only');
  for (const r of await Promise.all([s1, s2, a, s3])) assert.strictEqual(r.code, 0, r.stderr);
  const l = lines(log);
  assert.ok(l.indexOf('a in') > l.indexOf('s1 out') && l.indexOf('a in') > l.indexOf('s2 out'), l.join(','));
  assert.ok(l.indexOf('s3 in') > l.indexOf('a out'), `s3 must not jump the alone turn: ${l.join(',')}`);
  assert.deepStrictEqual(turnFiles(fx), [], 'every turn is given up');
});

test('gw run: a resource is held by one turn at a time; exit codes pass through; the command goes after --', async () => {
  const fx = makeFixture();
  const log = path.join(fx.root, 'log');
  const [c1, c2] = await Promise.all([gw(fx, ['run', '--use', 'card', '--', ...job(log, 'c1', 1)]), gw(fx, ['run', '--use', 'card', '--', ...job(log, 'c2', 1)])]);
  assert.strictEqual(c1.code, 0, c1.stderr); assert.strictEqual(c2.code, 0, c2.stderr);
  const l = lines(log);
  assert.ok(l[1].endsWith(' out') && l[2].endsWith(' in'), `card turns never overlap: ${l.join(',')}`);
  assert.strictEqual((await gw(fx, ['run', '--', 'bash', '-c', 'exit 7'])).code, 7);
  const bad = await gw(fx, ['run', '--alone', 'make']);
  assert.notStrictEqual(bad.code, 0);
  assert.match(bad.stderr, /the command goes after --/);
  assert.match((await gw(fx, ['run', '--alone', '--shared', '--', 'true'])).stderr, /contradict/);
});

test('gw run inside a turn runs at once when its turn covers it, and is refused (never left waiting on itself) when not', async () => {
  const fx = makeFixture();
  const inner = (args: string) => `env -u GW_ROOT ${path.join(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx')} ${GW_TS} run ${args}`;
  const ok = await gw(fx, ['run', '--shared', '--use', 'card', '--', 'bash', '-c', `${inner('--use card -- true')} && ${inner('-- true')}`]);
  assert.strictEqual(ok.code, 0, ok.stderr);
  const refused = await gw(fx, ['run', '--shared', '--', 'bash', '-c', inner('--alone -- true')]);
  assert.notStrictEqual(refused.code, 0);
  assert.match(refused.stderr, /runs inside turn #\d+ .* does not cover alone/);
});

test('looking at the queue changes nothing in its folder, so whoever watches it is not woken', async () => {
  const fx = makeFixture({});
  const dir = path.join(fx.root, 'watched-turns');
  fs.mkdirSync(dir);
  const env = { GW_TURNS_DIR: dir };
  const dead = sh('bash', ['-c', 'echo $$']);
  fs.writeFileSync(path.join(dir, '1.json'), JSON.stringify({ id: '1', seq: 1, mode: 'alone', uses: [], why: '', cmd: 'x', cwd: '/', workspace: null, session: null, pid: Number(dead), pidStart: '1', jobPid: null, jobStart: null, jobGroup: false, queuedAt: new Date().toISOString(), startedAt: null }));
  const seen = () => `${fs.statSync(dir).mtimeMs} ${fs.readdirSync(dir).join()}`;
  const before = seen();
  const changes: string[] = [];
  const w = fs.watch(dir, (_e, f) => { changes.push(String(f)); });
  const st = await gw(fx, ['status', '--json'], { env });
  w.close();
  assert.equal(st.code, 0, st.stderr);
  assert.deepStrictEqual(JSON.parse(st.stdout).turns, [], 'a dead turn is not listed');
  assert.equal(seen(), before);
  assert.deepStrictEqual(changes, []);
  // The next turn taken clears the dead one away, and its own file carries the version.
  const r = await gw(fx, ['run', '--', 'bash', '-c', 'cp "$GW_TURNS_DIR/$GW_TURN.json" "$GW_TURNS_DIR/copy"'], { env });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'copy'), 'utf8')).v, 1);
  assert.ok(!fs.existsSync(path.join(dir, '1.json')));
});

test('a turn outlives a killed gw while its job runs, and is given up when the job ends', async () => {
  const fx = makeFixture();
  const holder = gw(fx, ['run', '--use', 'card', '--', 'bash', '-c', `touch "${fx.root}/in"; sleep 2; touch "${fx.root}/out"`]);
  await until(() => fs.existsSync(path.join(fx.root, 'in')));
  const t = JSON.parse(fs.readFileSync(path.join(fx.root, '.turns', turnFiles(fx)[0]), 'utf8'));
  process.kill(t.pid, 'SIGKILL');                                                      // gw dies; the job runs on
  await holder;
  const next = await gw(fx, ['run', '--use', 'card', '--', 'bash', '-c', `test -e "${fx.root}/out"`]);
  assert.strictEqual(next.code, 0, `the next card turn started before the orphaned job ended: ${next.stderr}`);
  assert.deepStrictEqual(turnFiles(fx), []);
});

test('a gate waits for an --alone turn on the machine before it starts (a land never spoils a timing run)', async () => {
  const fx = makeFixture({ repos: { a: { gate: ['bash', '-c', 'test -e "$GW_MARK_DIR/alone-out"'] } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'x.txt'), 'x\n');
  const alone = gw(fx, ['run', '--alone', '--', 'bash', '-c', `touch "${fx.root}/alone-in"; sleep 2; touch "${fx.root}/alone-out"`]);
  await until(() => fs.existsSync(path.join(fx.root, 'alone-in')));
  const r = await gw(fx, ['done', id, '-m', 'feat: x'], { env: { GW_MARK_DIR: fx.root } });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.match(r.stderr, /gate waiting for its turn on this machine, behind:/);
  assert.match(r.stderr, /turn wait/);
  assert.strictEqual((await alone).code, 0);
});

test('status outside a workspace shows the machine\'s turns only', async () => {
  const fx = makeFixture();
  const away = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-away-'));
  try {
    const holder = gw(fx, ['run', '--alone', '--why', 'bench', '--', 'bash', '-c', `touch "${fx.root}/in"; sleep 1`]);
    await until(() => fs.existsSync(path.join(fx.root, 'in')));
    const r = await gw(fx, ['status', '--json'], { cwd: away, env: { GW_ROOT: away } });
    assert.strictEqual(r.code, 0, r.stderr);
    const got = JSON.parse(r.stdout);
    assert.strictEqual(got.root, null);
    assert.strictEqual(got.turns.length, 1);
    assert.strictEqual(got.turns[0].mode, 'alone');
    assert.strictEqual(got.turns[0].state, 'running');
    assert.strictEqual(got.turns[0].why, 'bench');
    const plain = await gw(fx, ['status'], { cwd: away, env: { GW_ROOT: away } });
    assert.match(plain.stdout, /This machine:\n  running \S+\s+#\d+ .*alone; bench/);
    await holder;
  } finally { fs.rmSync(away, { recursive: true, force: true }); }
});

// ── ready tidies up; setup is the one setup verb ─────────────────────────────

test('ready removes a session with nothing to land once it has been idle 2 days, and keeps a recent one', async () => {
  const fx = makeFixture();
  const old = JSON.parse((await gw(fx, ['start', '--prompt', 'x', '--name', 'old', '--json'], { env: { GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' } })).stdout).id;
  const fresh = JSON.parse((await gw(fx, ['start', '--prompt', 'x', '--name', 'fresh', '--json'])).stdout).id;
  const r = await gw(fx, ['ready', '--json']);
  assert.strictEqual(r.code, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.deepStrictEqual(got.removed, [old]);
  assert.ok(!fs.existsSync(fx.sessionDir(old)), 'the idle one is gone');
  assert.ok(fs.existsSync(fx.sessionDir(fresh)), 'the recent one stays');
});

test('setup: --check changes nothing; outside a workspace it asks before making one (--yes for scripts); it wires the shell once and drops retired commands', async () => {
  const fx = makeFixture();
  const home = fs.mkdtempSync(path.join(fx.root, 'home-'));
  const env = { HOME: home, CODEX_HOME: path.join(home, '.codex'), SHELL: '/bin/bash' };
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-ws-'));   // outside the fixture's workspace
  sh('git', ['init', '-q', '-b', 'main', path.join(ws, 'app')]);
  const cfg = path.join(ws, 'gw.config.json');

  const check = await gw(fx, ['setup', '--check'], { cwd: ws, env: { ...env, GW_ROOT: ws } });
  assert.strictEqual(check.code, 0, check.stderr);
  assert.ok(!fs.existsSync(cfg) && !fs.existsSync(path.join(home, '.bashrc')) && !fs.existsSync(path.join(home, '.claude')), '--check writes nothing');

  fs.mkdirSync(path.join(home, '.claude', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'commands', 'donedone.md'), 'old: run gw.ts ready\n');
  fs.writeFileSync(path.join(home, '.claude', 'commands', 'mine.md'), 'my own command\n');
  const asked = await gw(fx, ['setup'], { cwd: ws, env: { ...env, GW_ROOT: ws } });
  assert.strictEqual(asked.code, 0, asked.stderr);
  assert.ok(!fs.existsSync(cfg), 'no workspace made without a yes');
  assert.match(asked.stderr, /re-run: gw setup --yes/);
  assert.ok(fs.existsSync(path.join(home, '.claude', 'commands', 'ready.md')));
  assert.ok(!fs.existsSync(path.join(home, '.claude', 'commands', 'donedone.md')), 'a retired gw command is removed');
  assert.ok(fs.existsSync(path.join(home, '.claude', 'commands', 'mine.md')), 'other commands are kept');
  assert.match(fs.readFileSync(path.join(home, '.bashrc'), 'utf8'), /source .*gw\.sh/);

  const made = await gw(fx, ['setup', '--yes'], { cwd: ws, env: { ...env, GW_ROOT: ws } });
  assert.strictEqual(made.code, 0, made.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(cfg, 'utf8')).repos[0].key, 'app');
  assert.ok(fs.existsSync(path.join(ws, 'CLAUDE.md')));
  assert.strictEqual(fs.readFileSync(path.join(home, '.bashrc'), 'utf8').match(/gw\.sh/g)!.length, 1, 'the shell is wired once');
  fs.rmSync(ws, { recursive: true, force: true });
});

// ── tasks: submit, ask, fail, answer, review, wait, land (docs/spec-task-flow.md) ──

const taskOf = async (fx: ReturnType<typeof makeFixture>, id: string) => {
  const r = await gw(fx, ['status', id, '--json']);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout).sessions[0].task as { state: string; stage: string; next: string; text: string };
};
const scripted = async (fx: ReturnType<typeof makeFixture>, name: string, extra: string[] = []) => {
  const r = await gw(fx, ['start', '--prompt', `do ${name}`, '--name', name, '--json', ...extra]);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout).id as string;
};

test('start seeds how a task ends and its acceptance criteria into the prompt, the task text last', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const r = await gw(fx, ['start', '--prompt', 'add the widget', '--name', 'widget', '--accept', 'the widget is blue', '--accept-cmd', 'test -f a/widget.txt']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.directive[0], 'CD_AND_LAUNCH');
  const prompt = Buffer.from(r.directive[2], 'base64').toString('utf8');
  assert.match(prompt, /gw submit --note "<what changed, one line>"\n +finished/);
  assert.match(prompt, /gw ask "<question>"/);
  assert.match(prompt, /gw fail "<reason>"/);
  assert.match(prompt, /─── done when ───\n- the widget is blue\n- `test -f a\/widget\.txt` passes/);
  assert.ok(prompt.endsWith('─── task ───\nadd the widget'));
  assert.ok(!prompt.includes('\u2014'), 'no em dashes in what gw tells an agent');
  const marker = JSON.parse(fs.readFileSync(path.join(fx.sessionDir('WT-001-widget'), '.gw-session.json'), 'utf8'));
  assert.deepEqual([marker.accept, marker.checks], [['the widget is blue'], ['test -f a/widget.txt']]);
});

test('submit gates and runs the checks without landing; land reuses that gate while nothing changed, and gates again once something did', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const count = path.join(fx.root, 'gate-runs');
  writeConfig(fx.root, { a: { gate: ['bash', '-c', `echo run >> ${count}`] } });
  const id = await scripted(fx, 'widget', ['--accept-cmd', 'test -f a/widget.txt']);
  assert.equal((await taskOf(fx, id)).state, 'working');

  // A failing check: not submitted.
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'other.txt'), 'x\n');
  let r = await gw(fx, ['submit'], { cwd: fx.wt(id, 'a') });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /check failed \(exit 1\): test -f a\/widget\.txt/);
  assert.equal((await taskOf(fx, id)).state, 'working');

  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'widget.txt'), 'x\n');
  r = await gw(fx, ['submit', '--note', 'widget done'], { cwd: fx.wt(id, 'a') });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /submitted: gate green/);
  assert.equal(git(fx.origin('a'), ['rev-list', '--count', 'main']), '1', 'submit never lands');
  assert.deepEqual(await taskOf(fx, id).then((t) => [t.state, t.stage, t.next, t.text]), ['submitted', 'review', 'reviewer', 'widget done']);
  const runs = () => fs.readFileSync(count, 'utf8').split('\n').filter(Boolean).length;
  assert.equal(runs(), 2);

  // A change after the submit: back to working, and land gates again.
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'late.txt'), 'x\n');
  assert.deepEqual([(await taskOf(fx, id)).state, (await taskOf(fx, id)).text], ['working', 'changed since gw submit']);
  r = await gw(fx, ['submit'], { cwd: fx.wt(id, 'a') });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(runs(), 3);

  // Unchanged since the submit: land does not gate again.
  r = await gw(fx, ['land', id, '-m', 'feat: widget']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /reusing the gate gw submit ran/);
  assert.match(r.stderr, /merged \+ pushed: a/);
  assert.equal(runs(), 3);
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'feat: widget');
  const kinds = fs.readFileSync(path.join(fx.root, '.gw', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).event);
  assert.deepEqual(kinds.filter((k: string) => ['start', 'submit', 'land'].includes(k)), ['start', 'submit', 'submit', 'land']);
});

test('submit with nothing changed needs a note, which is then the result; the land closes the session', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await scripted(fx, 'look-into-it');
  let r = await gw(fx, ['submit'], { cwd: fx.wt(id, 'a') });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /gw submit --note "<what you found>"/);
  r = await gw(fx, ['submit', '--note', 'the cache is fine; the slowness is DNS'], { cwd: fx.wt(id, 'a') });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(await taskOf(fx, id).then((t) => [t.state, t.text]), ['submitted', 'the cache is fine; the slowness is DNS']);
  assert.match((await gw(fx, ['log', '--session', id])).stdout, /submitted, no changes: the cache is fine/);
  r = await gw(fx, ['land', id]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!fs.existsSync(fx.sessionDir(id)));
  assert.equal(git(fx.origin('a'), ['rev-list', '--count', 'main']), '1');
});

test('submit refuses when the agent commits while the gate runs: the gate did not test that', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await scripted(fx, 'busy');
  const wt = fx.wt(id, 'a');
  writeConfig(fx.root, { a: { gate: ['bash', '-c', `cd ${wt} && echo late > late.txt && git add late.txt && git -c user.email=x@x -c user.name=x commit -q -m late`] } });
  fs.writeFileSync(path.join(wt, 'mine.txt'), 'x\n');
  const r = await gw(fx, ['submit'], { cwd: wt });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /\[a\] new commits were made while the gate ran.*Nothing was submitted/);
  assert.equal((await taskOf(fx, id)).state, 'working');
});

test('a question that starts with a session id is all question: only a bare first word names the session', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await scripted(fx, 'asker');
  const r = await gw(fx, ['ask', `${parseId(id)} is broken too?`], { cwd: fx.wt(id, 'a') });
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await taskOf(fx, id)).text, `${parseId(id)} is broken too?`);
});

test('land gates again when origin/<base> moved after the submit', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const count = path.join(fx.root, 'gate-runs');
  writeConfig(fx.root, { a: { gate: ['bash', '-c', `echo run >> ${count}`] } });
  const id = await scripted(fx, 'moved');
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'mine.txt'), 'x\n');
  assert.equal((await gw(fx, ['submit', id])).code, 0);
  fs.writeFileSync(path.join(fx.co('a'), 'theirs.txt'), 'x\n');
  git(fx.co('a'), ['add', '-A']); git(fx.co('a'), ['commit', '-q', '-m', 'theirs']); git(fx.co('a'), ['push', '-q', 'origin', 'main']);
  const r = await gw(fx, ['land', id, '-m', 'feat: mine']);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /reusing the gate/);
  assert.equal(fs.readFileSync(count, 'utf8').split('\n').filter(Boolean).length, 2);
});

test('land gates again when origin/<base> moved, and was fetched here, while the submit gate ran', async () => {
  // Another land on this machine fetches the new origin/main during the submit's gate,
  // so origin/main after the gate is not what the gate tested. The land must not reuse it.
  const fx = makeFixture({ repos: { a: {} } });
  const count = path.join(fx.root, 'gate-runs');
  const other = path.join(fx.root, 'other');
  git(fx.root, ['clone', '-q', fx.origin('a'), other]);
  const racer = `if [ ! -s ${count} ]; then cd ${other} && echo x > theirs.txt && git add -A && git -c user.email=x@x -c user.name=x commit -q -m theirs && git push -q origin HEAD:main && cd - >/dev/null && git fetch -q origin main; fi; echo run >> ${count}`;
  writeConfig(fx.root, { a: { gate: ['bash', '-c', racer] } });
  const id = await scripted(fx, 'raced-submit');
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'mine.txt'), 'x\n');
  assert.equal((await gw(fx, ['submit', id])).code, 0);
  const r = await gw(fx, ['land', id, '-m', 'feat: mine']);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /reusing the gate/);
  assert.match(r.stderr, /merged \+ pushed: a/);
  assert.equal(fs.readFileSync(count, 'utf8').split('\n').filter(Boolean).length, 2);
  const files = git(fx.origin('a'), ['ls-tree', '-r', '--name-only', 'main']);
  assert.match(files, /theirs\.txt/);
  assert.match(files, /mine\.txt/);
});

test('ask, fail, answer and review move a task through its states; each needs its text', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await scripted(fx, 'states');
  const wt = fx.wt(id, 'a');
  assert.match((await gw(fx, ['ask'], { cwd: wt })).stderr, /needs the question/);

  assert.equal((await gw(fx, ['ask', 'Blue or green?'], { cwd: wt })).code, 0);
  assert.deepEqual(await taskOf(fx, id).then((t) => [t.state, t.stage, t.next, t.text]), ['asking', 'waiting', 'lead', 'Blue or green?']);

  const answered = await gw(fx, ['answer', id, 'Blue.']);
  assert.equal(answered.code, 0, answered.stderr);
  assert.match(answered.stderr, /pass it to the agent yourself/, 'no Herdr pane: the lead is told to deliver it');
  assert.deepEqual(await taskOf(fx, id).then((t) => [t.state, t.text]), ['working', 'Blue.']);

  assert.equal((await gw(fx, ['fail', id, 'the API is gone'])).code, 0);
  assert.deepEqual(await taskOf(fx, id).then((t) => [t.state, t.next, t.text]), ['failed', 'lead', 'the API is gone']);

  const early = await gw(fx, ['review', id, 'pass']);
  assert.notEqual(early.code, 0);
  assert.match(early.stderr, /only a submitted task is reviewed/);

  await gw(fx, ['answer', id, 'Use the v2 API.']);
  fs.writeFileSync(path.join(wt, 'done.txt'), 'x\n');
  assert.equal((await gw(fx, ['submit'], { cwd: wt })).code, 0);
  assert.match((await gw(fx, ['review', id, 'fail'])).stderr, /needs the findings/);
  assert.equal((await gw(fx, ['review', id, 'fail', 'no test for it'])).code, 0);
  assert.deepEqual(await taskOf(fx, id).then((t) => [t.state, t.text]), ['working', 'no test for it']);
  assert.equal((await gw(fx, ['submit'], { cwd: wt })).code, 0);
  assert.equal((await gw(fx, ['review', id, 'pass'])).code, 0);
  assert.deepEqual(await taskOf(fx, id).then((t) => [t.state, t.stage, t.next]), ['ready', 'ready', 'lead']);

  const log = await gw(fx, ['log', '--session', id]);
  assert.match(log.stdout, /asked: Blue or green\?/);
  assert.match(log.stdout, /gave up: the API is gone/);
  assert.match(log.stdout, /review passed/);
});

test('wait returns when a watched task changes state, at the timeout otherwise, and never for an older event', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await scripted(fx, 'waited');
  await gw(fx, ['ask', id, 'an old question']);

  const t0 = Date.now();
  const quiet = await gw(fx, ['wait', '--timeout', '600ms', '--json'], { env: { GW_WAIT_POLL_MS: '50' } });
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.deepEqual(JSON.parse(quiet.stdout).tasks, [], 'an ask from before the wait does not wake it');
  assert.equal(JSON.parse(quiet.stdout).woke, 'timeout');
  assert.ok(Date.now() - t0 < 10_000);

  const waiting = gw(fx, ['wait', id, '--timeout', '30s', '--json'], { env: { GW_WAIT_POLL_MS: '50' } });
  await new Promise((r) => setTimeout(r, 1500));
  await gw(fx, ['answer', id, 'Do it this way.']);
  const r = await waiting;
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.woke, 'event');
  assert.deepEqual(out.tasks.map((t: any) => [t.id, t.state, t.reason, t.text]), [[id, 'working', 'answer', 'Do it this way.']]);

  // --after: an event after that time, even one before the wait started, wakes it.
  const since = await gw(fx, ['wait', id, '--after', new Date(t0).toISOString(), '--timeout', '5s', '--json'], { env: { GW_WAIT_POLL_MS: '50' } });
  assert.equal(JSON.parse(since.stdout).woke, 'event');
});

test('wait sees an agent that stopped without an outcome, is blocked, or lost its pane; answer goes to the pane', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const calls = path.join(fx.root, 'herdr-calls.jsonl');
  const bin = path.join(fx.root, 'fake-herdr');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
const pane = args[2];
const status = { 'wT:p1': 'idle', 'wT:p2': 'blocked', 'wT:p3': 'working' }[pane];
if (args[0] === 'agent' && args[1] === 'get') {
  if (!status) { console.log('{"error":{"code":"agent_not_found"}}'); process.exit(1); }
  console.log(JSON.stringify({ result: { agent: { agent_status: status } } }));
} else if (args[0] === 'pane' && args[1] === 'get') { process.exit(pane === 'wT:p9' ? 1 : 0); }
else console.log('{"result":{}}');
`, { mode: 0o755 });
  const env = { GW_HERDR_BIN: bin, GW_WAIT_POLL_MS: '20', GW_WAIT_PANE_MS: '50' };
  const ids: string[] = [];
  for (const [name, pane] of [['idle', 'wT:p1'], ['blocked', 'wT:p2'], ['busy', 'wT:p3'], ['gone', 'wT:p9']]) {
    const id = await scripted(fx, name);
    fs.writeFileSync(path.join(fx.sessionDir(id), '.gw-herdr.json'), JSON.stringify({ workspace: 'wT', tab: 'wT:t1', pane }));
    ids.push(id);
  }
  const r = await gw(fx, ['wait', '--timeout', '20s', '--json'], { env });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.woke, 'pane');
  const got = Object.fromEntries(out.tasks.map((t: any) => [t.id, t.state]));
  assert.equal(got[ids[1]], 'blocked');
  assert.equal(got[ids[3]], 'stalled', 'a pane that is gone');
  assert.ok(!(ids[2] in got), 'a working agent is left alone');
  // The idle one needs two looks in a row; it may or may not have had them yet.
  if (got[ids[0]]) assert.equal(got[ids[0]], 'stalled');

  const a = await gw(fx, ['answer', ids[0], 'Carry on with the tests.'], { env });
  assert.match(a.stderr, /answer sent to/);
  const sent = fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c[1] === 'prompt');
  assert.deepEqual(sent, [['agent', 'prompt', 'wT:p1', 'Carry on with the tests.']]);
});

test('preflight is the deploy check (ready still works); land and done are one verb', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  for (const verb of ['preflight', 'ready']) {
    const r = await gw(fx, [verb, '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).ready, true);
  }
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'x.txt'), 'x\n');
  const r = await gw(fx, ['land', id, '-m', 'feat: x']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /merged \+ pushed: a/);
});

test('setup --all refreshes the write guard in every workspace gw has used, and drops one that is gone', async () => {
  const fx = makeFixture();
  const other = makeFixture();
  const gone = makeFixture();
  const home = fs.mkdtempSync(path.join(fx.root, 'home-'));
  const list = path.join(fx.root, 'workspaces.json');
  const env = { HOME: home, CODEX_HOME: path.join(home, '.codex'), GW_WORKSPACES_FILE: list };
  // Working in a workspace records it.
  for (const f of [fx, other, gone]) assert.equal((await gw(f, ['status', '--json'], { env })).code, 0);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(list, 'utf8')), [fx.root, other.root, gone.root].sort());

  // A stale guard path (gw moved) in two workspaces; the third loses its config.
  const stale = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node "/old/gw/hooks/guard.mjs"' }] }] } };
  for (const f of [fx, other]) {
    fs.mkdirSync(path.join(f.root, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(f.root, '.claude', 'settings.json'), JSON.stringify(stale));
  }
  fs.rmSync(path.join(gone.root, 'gw.config.json'));

  const r = await gw(fx, ['setup', '--all'], { cwd: home, env });
  assert.equal(r.code, 0, r.stderr);
  for (const f of [fx, other]) {
    const s = JSON.parse(fs.readFileSync(path.join(f.root, '.claude', 'settings.json'), 'utf8'));
    const cmds = s.hooks.PreToolUse.flatMap((e: { hooks: Array<{ command: string }> }) => e.hooks.map((h) => h.command));
    assert.deepStrictEqual(cmds, [`node "${GUARD}"`], `${f.root}: one guard, at gw's real path`);
    assert.match(fs.readFileSync(path.join(f.root, 'CLAUDE.md'), 'utf8'), /<!-- gw:begin /);
  }
  assert.match(r.stderr, /dropped .*: no gw\.config\.json/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(list, 'utf8')), [fx.root, other.root].sort());
});

test('start --permission-mode replaces the launcher\'s mode (claude), and is refused before any worktree for an agent without one', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const herdr = fakeHerdr(fx.root);
  const r = await gw(fx, ['start', '--herdr', '--model', 'claude-opus-5-5', '--permission-mode', 'acceptEdits', '--prompt', 'x', '--name', 'pm', '--json'], { env: HERDR_ENV(herdr.bin) });
  assert.equal(r.code, 0, r.stderr);
  const info = JSON.parse(r.stdout);
  const i = info.launcher.indexOf('--permission-mode');
  assert.ok(i > 0, JSON.stringify(info.launcher));
  assert.equal(info.launcher[i + 1], 'acceptEdits');
  assert.equal(info.launcher.filter((w: string) => w === '--permission-mode').length, 1, 'replaced, not added twice');
  assert.ok(info.launcher.includes('claude-opus-5-5'));

  const bad = await gw(fx, ['start', '--no-launch', '--agent', 'codex', '--permission-mode', 'auto', '--prompt', 'x', '--name', 'pmc'], {});
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /--permission-mode is for claude/);
  assert.ok(!fs.existsSync(path.join(fx.root, '.worktrees', 'WT-002-pmc')), 'no session on a refused mode');
});

// ── land --fetch: the project's land machine lands what a builder elsewhere pushed ──

test('land --fetch lands a branch another machine submitted, then runs postLand and drops the pushed branch', async () => {
  const fx = makeFixture({ repos: { a: {}, b: {} } });
  const lander = cloneWorkspace(fx);
  const cfg = JSON.parse(fs.readFileSync(path.join(lander.root, 'gw.config.json'), 'utf8'));
  const out = path.join(lander.root, 'released');
  cfg.postLand = `echo "$GW_SESSION $GW_LANDED" > ${out}`;
  fs.writeFileSync(path.join(lander.root, 'gw.config.json'), JSON.stringify(cfg));

  const id = await scripted(fx, 'remote');
  // Not submitted yet: nothing on origin to fetch.
  let r = await gw(lander, ['land', id, '--fetch']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /is not on origin in any repo: the builder runs gw submit/);
  assert.equal(fs.existsSync(lander.sessionDir(id)), false);

  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'remote.txt'), 'x\n');
  r = await gw(fx, ['submit'], { cwd: fx.wt(id, 'a') });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(git(fx.origin('a'), ['rev-parse', `gw/${id}`]), 'submit pushes the branch');

  r = await gw(lander, ['land', id, '--fetch', '-m', 'feat: remote']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, new RegExp(`\\[a\\] fetched gw/${id} at [0-9a-f]{40}`));
  assert.match(r.stderr, /merged \+ pushed: a/);
  assert.match(r.stderr, /postLand passed/);
  assert.equal(fs.readFileSync(out, 'utf8').trim(), `${id} a`);
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'feat: remote');
  assert.equal(execFileSync('git', ['-C', fx.origin('a'), 'branch', '--list', `gw/${id}`], { encoding: 'utf8' }).trim(), '', 'the pushed branch is gone');
  assert.equal(fs.existsSync(lander.sessionDir(id)), false);
});

test('land --fetch on a conflict keeps nothing of its own: the builder fixes and submits again, and the retry lands', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const lander = cloneWorkspace(fx);
  const id = await scripted(fx, 'clash');
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'README.md'), 'mine\n');
  assert.equal((await gw(fx, ['submit'], { cwd: fx.wt(id, 'a') })).code, 0);
  // main moves under it
  fs.writeFileSync(path.join(fx.co('a'), 'README.md'), 'theirs\n');
  git(fx.co('a'), ['commit', '-qam', 'theirs']);
  git(fx.co('a'), ['push', '-q', 'origin', 'main']);

  let r = await gw(lander, ['land', id, '--fetch']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /conflicts with this branch/);
  const fail = fs.readFileSync(path.join(lander.root, '.gw', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.event === 'fail');
  assert.equal(fail.details.fetched, true, 'a fetched land says so: Control sends it back to the builder');
  assert.ok(fs.existsSync(path.join(lander.sessionDir(id), '.gw-fetched')));

  // The builder resolves and submits again; the retry resets to the new push.
  git(fx.wt(id, 'a'), ['fetch', '-q', 'origin', 'main']);
  try { git(fx.wt(id, 'a'), ['merge', '-q', 'origin/main']); } catch { /* the conflict */ }
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'README.md'), 'both\n');
  git(fx.wt(id, 'a'), ['commit', '-qam', 'resolve']);
  assert.equal((await gw(fx, ['submit'], { cwd: fx.wt(id, 'a') })).code, 0);
  r = await gw(lander, ['land', id, '--fetch']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(fx.origin('a'), ['show', 'main:README.md']), 'both');

  // A session of the lander's own is never reset by --fetch.
  const own = await scripted(lander, 'own');
  r = await gw(lander, ['land', own, '--fetch']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /is a session of this machine, not a fetched one/);
});

test('postLand failing says the land stands and exits non-zero', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'gw.config.json'), 'utf8'));
  cfg.postLand = 'echo nope >&2; exit 3';
  fs.writeFileSync(path.join(fx.root, 'gw.config.json'), JSON.stringify(cfg));
  const id = await scripted(fx, 'rel');
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'rel.txt'), 'x\n');
  const r = await gw(fx, ['land', id]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /merged \+ pushed: a/);
  assert.match(r.stderr, new RegExp(`landed ${id}, but postLand failed \\(exit 3\\)`));
  assert.match(r.stderr, /nope/);
});

// ── the squash message without -m: the session's own summary, conventional ──

test('conventional: a plain summary gets a type, a typed one is kept, a long one is cut with the whole line in the body', async () => {
  const { conventional } = await import('../src/lib/message.js');
  assert.equal(conventional('Fixed the login redirect.'), 'fix: fixed the login redirect');
  assert.equal(conventional('Add fleet stats to the page'), 'feat: add fleet stats to the page');
  assert.equal(conventional('Remove the old timeline'), 'refactor: remove the old timeline');
  assert.equal(conventional('fix(api): keep the cursor'), 'fix(api): keep the cursor');
  assert.equal(conventional('API keys rotate nightly'), 'feat: API keys rotate nightly');
  assert.equal(conventional('Add the widget\n\nIt is blue.'), 'feat: add the widget\n\nIt is blue.');
  const long = `Add ${'very '.repeat(30)}long summary`;
  const [subject, , whole] = conventional(long).split('\n');
  assert.ok(subject.length <= 100 && subject.startsWith('feat: add very'));
  assert.equal(whole, long);
});

test('done without -m lands under the submit note, conventional, with only the Gw-Session trailer', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await scripted(fx, 'widget');
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'widget.txt'), 'x\n');
  let r = await gw(fx, ['submit', '--note', 'Add the blue widget\n\nIt sits on the home page.'], { cwd: fx.wt(id, 'a') });
  assert.equal(r.code, 0, r.stderr);
  r = await gw(fx, ['done', id, '--in-agent']);
  assert.equal(r.code, 0, r.stderr);
  const msg = git(fx.origin('a'), ['log', '-1', '--format=%B', 'main']).trim();
  assert.equal(msg, `feat: add the blue widget\n\nIt sits on the home page.\n\nGw-Session: ${id}`);
});

test('land --fetch without a note here takes --summary, else the title; never a list of files', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const lander = cloneWorkspace(fx);
  const id = await scripted(fx, 'repair');
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'r.txt'), 'x\n');
  let r = await gw(fx, ['submit'], { cwd: fx.wt(id, 'a') });
  assert.equal(r.code, 0, r.stderr);
  r = await gw(lander, ['land', id, '--fetch', '--summary', 'Repair the broken export']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'fix: repair the broken export');

  const id2 = await scripted(fx, 'second');
  fs.writeFileSync(path.join(fx.wt(id2, 'a'), 's.txt'), 'x\n');
  r = await gw(fx, ['done', id2, '--in-agent']);
  assert.equal(r.code, 0, r.stderr);
  const subject = git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']);
  assert.match(subject, /^feat: /);
  assert.doesNotMatch(subject, /update \d+ file/);
});
