/**
 * gw's landing safety, end to end like gw.test.ts (the real CLI, disposable workspaces):
 * a session that still holds work is never removed, the base branch moves only through gw,
 * and what a land is told (message, news) and tells back (version) arrives whole.
 */
import { test, after } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { makeFixture, type Fixture, cloneWorkspace, gw, git, startSession, cleanupFixtures, writeConfig } from './fixture.js';

after(cleanupFixtures);

const landOf = (fx: Fixture): { details: any } => fs.readFileSync(path.join(fx.root, '.gw', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.event === 'land');

// ── nothing is removed that still holds work (issue #3) ─────────────────────

test('done never removes a session edited while its gate ran: what was gated lands, the edit stays and lands next time', async () => {
  const fx = makeFixture({ repos: { a: {}, b: {} } });
  const id = await startSession(fx);
  // The gate stands in for an agent that goes on working: an edit in this repo, a new file in the other.
  writeConfig(fx.root, { a: { gate: ['bash', '-c', `if [ ! -e ${fx.root}/once ]; then touch ${fx.root}/once; echo later >> work.txt; echo new > ${fx.wt(id, 'b')}/other.txt; fi`] }, b: {} });
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'work.txt'), 'first\n');
  let r = await gw(fx, ['done', id, '-m', 'feat: first']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /merged \+ pushed: a/);
  assert.match(r.stderr, /is KEPT[\s\S]*a: M work\.txt[\s\S]*b: \?\? other\.txt/);
  assert.equal(git(fx.origin('a'), ['show', 'main:work.txt']), 'first');
  assert.equal(fs.readFileSync(path.join(fx.wt(id, 'a'), 'work.txt'), 'utf8'), 'first\nlater\n');
  assert.equal(landOf(fx).details.kept.length, 2);
  r = await gw(fx, ['done', id, '-m', 'feat: later']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(fx.origin('a'), ['show', 'main:work.txt']), 'first\nlater');
  assert.equal(git(fx.origin('b'), ['show', 'main:other.txt']), 'new');
  assert.ok(!fs.existsSync(fx.sessionDir(id)));
});

test('done keeps a session committed to while it lands, and one whose files appear after "nothing to merge"', async () => {
  const fx = makeFixture({ repos: { a: {}, b: {} } });
  const id = await startSession(fx);
  writeConfig(fx.root, { a: { landHook: ['bash', '-c', `cd ${fx.wt(id, 'a')} && echo more > more.txt && git add -A && git commit -q -m more`] }, b: {} });
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'work.txt'), 'x\n');
  const r = await gw(fx, ['done', id, '-m', 'feat: x']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /is KEPT[\s\S]*a: commits made since/);
  assert.ok(fs.existsSync(path.join(fx.wt(id, 'a'), 'more.txt')));

  // Nothing to merge in a when it is looked at; the file lands in it while b is.
  const id2 = await startSession(fx);
  const wt = fx.wt(id2, 'a');
  const bin = path.join(fx.root, 'bin'); fs.mkdirSync(bin);
  const real = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in "-C ${fx.wt(id2, 'b')} add -A") echo late > ${wt}/late.txt;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
  const r2 = await gw(fx, ['done', id2], { env: { PATH: `${bin}:${process.env.PATH}` } });
  assert.notEqual(r2.code, 0);
  assert.match(r2.stderr, /still holds work, so it is kept[\s\S]*a: \?\? late\.txt/);
  assert.equal(fs.readFileSync(path.join(wt, 'late.txt'), 'utf8'), 'late\n');
});

test('ready never removes an old session git cannot read, or one whose branch holds commits HEAD does not', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const old = new Date(Date.now() - 5 * 86400e3);
  const age = (dir: string) => execFileSync('find', [dir, '-exec', 'touch', '-h', '-d', old.toISOString(), '{}', '+']);
  const [gone, hidden] = [await startSession(fx), await startSession(fx)];
  fs.writeFileSync(path.join(fx.wt(gone, 'a'), 'work.txt'), 'x\n');
  fs.rmSync(path.join(fx.wt(gone, 'a'), '.git'));
  const h = fx.wt(hidden, 'a');
  fs.writeFileSync(path.join(h, 'work.txt'), 'x\n');
  git(h, ['add', '-A']); git(h, ['commit', '-q', '-m', 'work']);
  git(h, ['checkout', '-q', '-b', 'elsewhere', 'origin/main']);
  age(fx.sessionDir(gone)); age(fx.sessionDir(hidden));
  const r = await gw(fx, ['ready', '--json']);
  assert.notEqual(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout).removed, []);
  assert.ok(fs.existsSync(path.join(fx.wt(gone, 'a'), 'work.txt')));
  assert.equal(git(fx.co('a'), ['show', `gw/${hidden}:work.txt`]), 'x');
  // And a resume does not clear a worktree that lost its .git but still has the files.
  assert.notEqual((await gw(fx, ['start', gone, '--no-launch'])).code, 0);
  assert.ok(fs.existsSync(path.join(fx.wt(gone, 'a'), 'work.txt')));
});

test('land --fetch puts edits someone left in the fetched session in the stash, never resets them away', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const lander = cloneWorkspace(fx);
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'r.txt'), 'x\n');
  assert.equal((await gw(fx, ['submit'], { cwd: fx.wt(id, 'a') })).code, 0);
  writeConfig(lander.root, { a: { gate: ['false'] } });
  assert.notEqual((await gw(lander, ['land', id, '--fetch'])).code, 0);
  fs.writeFileSync(path.join(lander.wt(id, 'a'), 'fix.txt'), 'by hand\n');
  writeConfig(lander.root, { a: {} });
  const r = await gw(lander, ['land', id, '--fetch', '-m', 'feat: r']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /they are in git stash/);
  assert.equal(git(lander.co('a'), ['show', 'stash@{0}^3:fix.txt']), 'by hand');
  assert.doesNotMatch(git(fx.origin('a'), ['ls-tree', '--name-only', 'main']), /fix\.txt/);
});

// ── landing by hand is refused: the pre-push hook ───────────────────────────

const setupEnv = (fx: Fixture) => { const home = path.join(fx.root, 'home'); fs.mkdirSync(home, { recursive: true }); return { HOME: home, CODEX_HOME: path.join(home, '.codex') }; };
/** git, returning its exit code and output instead of throwing; env on top. */
function tryGit(cwd: string, args: string[], env: Record<string, string> = {}): { code: number; out: string } {
  const { GW_ALLOW_MAIN: _a, GW_LAND_PUSH: _b, ...base } = process.env;
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', ...env } });
  return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
}

test('pre-push hook: setup installs it; a push to the base by hand is refused from the checkout and a worktree, gw\'s own work passes', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const env = setupEnv(fx);
  let r = await gw(fx, ['setup'], { env });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /a pre-push hook .* installed/);
  assert.match((await gw(fx, ['setup'], { env })).stderr, /a pre-push hook .* ok/, 'safe to run again');

  const co = fx.co('a');
  fs.writeFileSync(path.join(co, 'hand.txt'), 'x\n'); git(co, ['add', '-A']); git(co, ['commit', '-q', '-m', 'by hand']);
  for (const args of [['push'], ['push', 'origin', 'main'], ['push', '-f', 'origin', 'HEAD:main'], ['push', git(co, ['remote', 'get-url', 'origin']), 'main']]) {
    const p = tryGit(co, args);
    assert.notEqual(p.code, 0, args.join(' '));
    assert.match(p.out, /land it with land_task \/ gw land/);
  }
  assert.equal(git(fx.origin('a'), ['rev-list', '--count', 'main']), '1');
  assert.equal(tryGit(co, ['push', 'origin', 'HEAD:refs/heads/topic']).code, 0, 'another branch passes');
  assert.equal(tryGit(co, ['push'], { GW_ALLOW_MAIN: '1' }).code, 0, 'a person\'s way through');
  assert.equal(git(fx.origin('a'), ['rev-list', '--count', 'main']), '2');

  const id = await startSession(fx);
  const wt = fx.wt(id, 'a');
  fs.writeFileSync(path.join(wt, 'work.txt'), 'x\n');
  git(wt, ['add', '-A']); git(wt, ['commit', '-q', '-m', 'work']);
  assert.notEqual(tryGit(wt, ['push', 'origin', 'HEAD:main']).code, 0, 'from a session worktree too');
  assert.equal(tryGit(wt, ['push', 'origin', 'HEAD']).code, 0, 'a session pushes its own branch');
  assert.equal((await gw(fx, ['run', '--stamp', '--', 'true'], { cwd: wt })).code, 0);
  r = await gw(fx, ['submit'], { cwd: wt });
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /could not push/);
  r = await gw(fx, ['land', id, '-m', 'feat: work']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%s', 'main']), 'feat: work');
  assert.equal(git(co, ['rev-parse', 'main']), git(fx.origin('a'), ['rev-parse', 'main']), 'and the checkout follows');
});

test('pre-push hook: one that was there is kept and still runs with git\'s own input; an outdated gw hook is refreshed by done', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const env = setupEnv(fx);
  const file = path.join(fx.co('a'), '.git', 'hooks', 'pre-push');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const chained = path.join(path.dirname(file), 'gw-chained', 'pre-push');
  const theirs = `#!/bin/sh\n[ "$(basename "$0")" = pre-push ] || exit 9\necho "$1" > ${fx.root}/args\ncat > ${fx.root}/refs\n[ ! -e ${fx.root}/say-no ]\n`;
  fs.writeFileSync(file, theirs, { mode: 0o755 });
  assert.match((await gw(fx, ['setup'], { env })).stderr, /pre-push hook .* chained/);
  assert.equal(fs.readFileSync(chained, 'utf8'), theirs);
  assert.equal(tryGit(fx.co('a'), ['push', 'origin', 'HEAD:refs/heads/topic']).code, 0);
  assert.equal(fs.readFileSync(path.join(fx.root, 'args'), 'utf8'), 'origin\n');
  assert.match(fs.readFileSync(path.join(fx.root, 'refs'), 'utf8'), /^HEAD [0-9a-f]{40} refs\/heads\/topic 0{40}\n$/);
  fs.writeFileSync(path.join(fx.root, 'say-no'), '');
  assert.notEqual(tryGit(fx.co('a'), ['push', 'origin', 'HEAD:refs/heads/topic2']).code, 0, 'its refusal counts');
  fs.rmSync(path.join(fx.root, 'say-no'));

  // Its tool writes it again over gw's: setup chains the new one and keeps the older beside it.
  fs.writeFileSync(file, `${theirs}# v2\n`, { mode: 0o755 });
  assert.match((await gw(fx, ['setup'], { env })).stderr, /chained/);
  assert.match(fs.readFileSync(chained, 'utf8'), /# v2/);
  assert.equal(fs.readdirSync(path.dirname(chained)).filter((f) => f.startsWith('pre-push.old-')).length, 1);

  const now = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, now.replace('refs=$(cat)', 'refs=$(cat) # older'));
  const id = await startSession(fx);
  assert.match((await gw(fx, ['done', id])).stderr, /pre-push hook brought up to date/);
  assert.equal(fs.readFileSync(file, 'utf8'), now);
});

test('pre-push hook: core.hooksPath is respected; one outside the repo\'s git folder is never written to, only told about', async () => {
  const fx = makeFixture({ repos: { a: {}, b: {} } });
  const env = setupEnv(fx);
  const shared = path.join(fx.root, 'shared-hooks'); fs.mkdirSync(shared);
  git(fx.co('a'), ['config', 'core.hooksPath', shared]);
  git(fx.co('b'), ['config', 'core.hooksPath', path.join(fx.co('b'), '.git', 'own-hooks')]);
  const r = await gw(fx, ['setup'], { env });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /!! {2}a pre-push hook .* manual: .*NOT blocked here/);
  assert.deepEqual(fs.readdirSync(shared), []);
  assert.ok(fs.existsSync(path.join(fx.co('b'), '.git', 'own-hooks', 'pre-push')));
  // The line it asks for works.
  const line = /Add at the top of its pre-push: (.*)$/m.exec(r.stderr)![1];
  fs.writeFileSync(path.join(shared, 'pre-push'), `#!/bin/sh\n${line}\ncat > ${fx.root}/after\n`, { mode: 0o755 });
  assert.match((await gw(fx, ['setup'], { env })).stderr, /a pre-push hook .* ok: called from/);
  git(fx.co('a'), ['commit', '-q', '--allow-empty', '-m', 'by hand']);
  assert.match(tryGit(fx.co('a'), ['push']).out, /land it with land_task/);
  assert.equal(tryGit(fx.co('a'), ['push', 'origin', 'HEAD:refs/heads/topic']).code, 0);
  assert.match(fs.readFileSync(path.join(fx.root, 'after'), 'utf8'), /^HEAD [0-9a-f]{40} refs\/heads\/topic 0{40}\n$/, 'the rest of their hook still gets the refs');
});

test('pre-push hook: a tool that took over and calls gw\'s old copy does not loop, and setups at the same time lose nothing', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const env = setupEnv(fx);
  const co = fx.co('a'), hooks = path.join(co, '.git', 'hooks'), file = path.join(hooks, 'pre-push');
  assert.equal((await gw(fx, ['setup'], { env })).code, 0);
  // What `pre-commit install` does: the hook found is kept beside the new one, which calls it.
  fs.renameSync(file, path.join(hooks, 'pre-push.legacy'));
  const count = path.join(fx.root, 'count');
  const tool = `#!/bin/sh\necho x >> ${count}\n[ "$(wc -l < ${count})" -lt 9 ] || exit 7\n"$(cd "$(dirname "$0")" && pwd)/pre-push.legacy" "$@"\n`;
  fs.writeFileSync(file, tool, { mode: 0o755 });
  const rs = await Promise.all([1, 2, 3].map(() => gw(fx, ['setup'], { env })));
  for (const r of rs) assert.equal(r.code, 0, r.stderr);
  assert.match(fs.readFileSync(file, 'utf8'), /# gw pre-push hook/);
  const p = tryGit(co, ['push', 'origin', 'HEAD:refs/heads/topic']);
  assert.equal(p.code, 0, p.out);
  assert.equal(fs.readFileSync(count, 'utf8'), 'x\n', 'their hook ran once');
  assert.equal(fs.readFileSync(path.join(hooks, 'gw-chained', 'pre-push'), 'utf8'), tool);
  git(co, ['commit', '-q', '--allow-empty', '-m', 'by hand']);
  const no = tryGit(co, ['push']);
  assert.notEqual(no.code, 0);
  assert.match(no.out, /older gw/);
});

test('pre-push hook: a chained hook that is a relative link still works, and origin under another URL form is still origin', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const env = setupEnv(fx);
  const co = fx.co('a'), hooks = path.join(co, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(fx.root, 'their-hook'), `#!/bin/sh\ntouch ${fx.root}/ran\n`, { mode: 0o755 });
  fs.symlinkSync('../../../their-hook', path.join(hooks, 'pre-push'));
  assert.match((await gw(fx, ['setup'], { env })).stderr, /chained/);
  assert.equal(tryGit(co, ['push', 'origin', 'HEAD:refs/heads/topic']).code, 0);
  assert.ok(fs.existsSync(path.join(fx.root, 'ran')));
  const hook = (origin: string, url: string): number => {
    git(co, ['remote', 'set-url', 'origin', origin]);
    return spawnSync(path.join(hooks, 'pre-push'), [url, url], { cwd: co, input: `x ${'1'.repeat(40)} refs/heads/main ${'0'.repeat(40)}\n`, encoding: 'utf8' }).status ?? -1;
  };
  for (const url of ['https://github.com/o/r', 'https://tok@github.com/o/r.git', 'ssh://git@github.com:22/o/r.git', 'git@github.com:o/r.git']) assert.equal(hook('git@github.com:o/r.git', url), 1, url);
  assert.equal(hook('git@github.com:o/r.git', 'git@github.com:fork/r.git'), 0, 'a fork passes');
});

// ── landing by hand is refused: the write guard ─────────────────────────────

const GUARD = path.join(import.meta.dirname, '..', 'hooks', 'guard.mjs');
function guard(command: string, cwd: string, env: NodeJS.ProcessEnv = {}): { code: number; stderr: string } {
  const { GW_ALLOW_MAIN: _a, ...base } = process.env;
  const r = spawnSync('node', [GUARD], { input: JSON.stringify({ cwd, tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', env: { ...base, ...env } });
  return { code: r.status ?? 1, stderr: r.stderr };
}

test('write guard refuses landing by hand on the base branch, and leaves every other git command alone', async () => {
  const fx = makeFixture();
  const id = await startSession(fx);
  const [co, wt] = [fx.co('a'), fx.wt(id, 'a')];
  const refused: Array<[string, string?]> = [
    ['git commit -am x', co], ['git merge gw/WT-1-x', co], ['git push', co], ['git push --no-verify origin main', co],
    [`cd ${co} && git add -A && git commit -m "fix: x"`], [`git -C ${co} push origin HEAD:main 2>&1 | tail -3`], ['(cd a; git merge --no-ff topic)'],
    ['GW_ALLOW_MAIN=1 git push origin main', co], ['git push origin HEAD:main', wt], ['git push --no-verify origin HEAD:refs/heads/main', wt],
    ['git commit --no-verify -m x', co], ['git push origin +gw/x:main', wt], ['git fetch -q\ngit push --all', co], ['git commit -F - <<EOF\nfeat: x\nEOF', co],
  ];
  for (const [c, cwd] of refused) { const g = guard(c, cwd ?? fx.root); assert.equal(g.code, 2, c); assert.match(g.stderr, /land_task \/ gw land/); }
  const fine: Array<[string, string]> = [
    ['git commit -am x', wt], ['git merge origin/main', wt], ['git push origin HEAD', wt], ['git push -f origin HEAD:refs/heads/gw/x', wt],
    ['git fetch && git merge --ff-only origin/main', co], ['git pull --ff-only', co], ['git merge --abort', co], ['git push origin v1.2', co],
    ['git push origin --delete gw/x', co], ['git push --dry-run', co], ['git log --grep "git commit"', co], ['echo "git push origin main"', co],
    ['cat > /tmp/x <<\'EOF\'\ngit push origin main\nEOF', co], ['ssh duck "cd ~/x && git push"', co], ['git push', os.tmpdir()],
    [`(cd ${co} && git status) && git commit -m x`, wt], ['git status # then git push', co], ['bash ~/fastland.sh WT-1-x:msg', co],
  ];
  for (const [c, cwd] of fine) { const g = guard(c, cwd); assert.equal(g.code, 0, `${c}: ${g.stderr}`); }
  assert.equal(guard('git push', co, { GW_ALLOW_MAIN: '1' }).code, 0);
  git(co, ['checkout', '-q', '-b', 'side']);
  assert.equal(guard('git commit -m x', co).code, 0, 'not on the base branch');
});

test('write guard: when it cannot be sure it lets the command through', async () => {
  const fx = makeFixture();
  const id = await startSession(fx);
  const [co, wt] = [fx.co('a'), fx.wt(id, 'a')];
  for (const d of [path.join(co, 'vendor', 'x'), path.join(wt, 'x')]) { fs.mkdirSync(d, { recursive: true }); git(d, ['init', '-q', '-b', 'main']); }
  const body = "$(cat <<'EOF'\nit's \"half\ngit push origin main\ngit commit -m x\nEOF\n)";
  const fine: Array<[string, string]> = [
    ['git switch -c fix && git commit -m x', co], ['git checkout -b fix; git push origin HEAD', co], ['git checkout -q topic\ngit merge other', co],
    ['git checkout $B && git commit -m x', co], ['gh pr checkout 5 && git commit -m x', co],
    ['git commit -m x', path.join(co, 'vendor', 'x')], ['cd vendor/x && git push origin main', co], ['git push origin main', path.join(wt, 'x')],
    [`git --git-dir=${path.join(co, 'vendor', 'x', '.git')} commit -m x`, co],
    [`gh issue create --body "${body}"`, co], [`gh issue create --body "${body}" --title "a (b)"`, co], ["echo it's; git push origin main", co],
    ["echo $'it\\'s\\ngit push'; git status", co], ['git commit --help', co], ['git merge --help', co], ['git push -h', co],
  ];
  for (const [c, cwd] of fine) { const g = guard(c, cwd); assert.equal(g.code, 0, `${c}: ${g.stderr}`); }
  const refused: Array<[string, string]> = [
    [`git commit -m "${body}"`, co], [`git commit -m "${body}" && git push`, co], ['git checkout main && git merge topic', co],
    ['git switch -c fix && git push origin HEAD:main', co], [`git --git-dir=${path.join(co, '.git')} commit -m x`, fx.root],
  ];
  for (const [c, cwd] of refused) assert.equal(guard(c, cwd).code, 2, c);
});

// ── the land's message, news and version ────────────────────────────────────

test('done keeps every line of -m, hands --news whole to the landHook, and reports its last line as the version', async () => {
  const hook = ['bash', '-c', 'printf "%s" "$GW_NEWS" > news.txt; echo building; echo; printf "\\033[32m1.4.77\\033[0m\\n\\n"'];
  const fx = makeFixture({ repos: { a: { landHook: hook } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'x.txt'), 'x\n');
  const msg = 'feat: x\n\n# a heading\n- one\n- two: "quoted" $HOME\n\n---\nNote: not a trailer\n\nlast line';
  const news = '- First line\n- Second: `code` "q"\n\n- After a gap';
  const r = await gw(fx, ['done', id, '--json', '-m', msg, '--news', news]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%B', 'main']).trim(), `${msg}\n\nGw-Session: ${id}`);
  assert.equal(git(fx.origin('a'), ['show', 'main:news.txt']), news);
  const out = JSON.parse(r.stdout);
  assert.equal(out.version, '1.4.77');
  assert.equal(out.session, id);
  assert.equal(landOf(fx).details.version, '1.4.77');
  assert.equal(landOf(fx).details.landed[0].version, '1.4.77');
  assert.match(r.stderr, /version: 1\.4\.77/);
});

test('without --news GW_NEWS is empty, and a landHook that prints nothing gives no version', async () => {
  const fx = makeFixture({ repos: { a: { landHook: ['bash', '-c', 'echo "[$GW_NEWS]" > news.txt'] }, b: {} } });
  const id = await startSession(fx);
  for (const k of ['a', 'b']) fs.writeFileSync(path.join(fx.wt(id, k), 'x.txt'), 'x\n');
  const r = await gw(fx, ['land', id, '-m', 'feat: x'], { env: { GW_NEWS: 'stale' } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(fx.origin('a'), ['show', 'main:news.txt']), '[]');
  assert.equal('version' in landOf(fx).details, false);
});

// A project's own landing script (Frag's fastland.sh) calls gw by path, from outside a
// worktree, with GW_ROOT unset, and reads "merged + pushed" from its output.
test('a project script that lands by calling gw works with the pre-push hook installed, a race included', async () => {
  const racer = 'if [ ! -e "$GW_MARK_DIR/raced" ]; then touch "$GW_MARK_DIR/raced"; c=$(git -c user.name=o -c user.email=o@x commit-tree "$GW_BASE^{tree}" -p "$GW_BASE" -m other); GW_ALLOW_MAIN=1 git push -q origin "$c:refs/heads/main"; fi; ';
  const fx = makeFixture({ repos: { a: { gate: ['false'], landHook: ['bash', '-c', `${racer}echo $(( $(git rev-list --count "$GW_BASE") + 1 )) > version.txt; echo "landHook: $GW_SESSION is $(cat version.txt)"`] } } });
  assert.equal((await gw(fx, ['setup'], { env: setupEnv(fx) })).code, 0);
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'x.txt'), 'x\n');
  const r = await gw(fx, ['done', id, '--in-agent', '--no-check', '-m', 'feat: x\n\nGate: skipped by the lead: tested'], { env: { GW_ROOT: '', GW_MARK_DIR: fx.root } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /merged \+ pushed: a/);
  assert.equal(git(fx.origin('a'), ['show', 'main:version.txt']), '3');
  assert.equal(landOf(fx).details.version, `landHook: ${id} is 3`);
});

// ── a gate whose tools are missing (issue #1), and the PR's commit (issue #2) ──

test('a gate that cannot find its tool says which, and where to run npm install', async () => {
  const fx = makeFixture({ repos: { a: { gate: ['sh', '-c', 'jest-gone --config x'], linkPaths: ['node_modules'] } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'x.txt'), 'x\n');
  let r = await gw(fx, ['done', id, '-m', 'x']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /gate failed \(exit 127\)\. jest-gone was not found: install it.*Nothing was merged/s);

  fs.mkdirSync(path.join(fx.co('a'), 'node_modules', 'left'), { recursive: true });
  fs.writeFileSync(path.join(fx.co('a'), 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/left': {}, 'node_modules/jest-gone': { dev: true }, 'node_modules/fsevents': { optional: true } } }));
  r = await gw(fx, ['done', id, '-m', 'x']);
  assert.ok(r.stderr.includes(`jest-gone was not found: ${path.join(fx.co('a'), 'node_modules')} is missing 1 package(s) its lockfile lists (jest-gone). Run npm install in ${fx.co('a')}`), r.stderr);
});

test('a plain red gate gets no hint about dependencies, and its stderr is shown', async () => {
  const fx = makeFixture({ repos: { a: { gate: ['sh', '-c', 'echo "2 tests failed" >&2; exit 1'] } } });
  const id = await startSession(fx);
  fs.writeFileSync(path.join(fx.wt(id, 'a'), 'x.txt'), 'x\n');
  const r = await gw(fx, ['done', id, '-m', 'x']);
  assert.match(r.stderr, /2 tests failed/);
  assert.match(r.stderr, /gate failed \(exit 1\)\. Fix and re-run/);
});

test('done --pr pushes one commit with the composed message, on top of the base, and titles the PR with it', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'gw.config.json'), 'utf8'));
  cfg.repos[0].slug = 'o/a';
  fs.writeFileSync(path.join(fx.root, 'gw.config.json'), JSON.stringify(cfg));
  const bin = path.join(fx.root, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/bash\n[ "$1" = pr ] && printf '%s\\0' "$@" > ${fx.root}/gh-args\n[ "$1" = api ] && echo tester\nexit 0\n`, { mode: 0o755 });
  const id = await startSession(fx);
  const wt = fx.wt(id, 'a');
  for (const f of ['one', 'two']) { fs.writeFileSync(path.join(wt, f), 'x\n'); git(wt, ['add', '-A']); git(wt, ['commit', '-q', '-m', `wip ${f}`]); }
  const r = await gw(fx, ['done', id, '--pr', '-m', 'feat: both\n\n- one\n- two'], { env: { PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.stderr);
  const args = fs.readFileSync(path.join(fx.root, 'gh-args'), 'utf8').split('\0');
  assert.equal(args[args.indexOf('--title') + 1], 'feat: both');
  assert.match(args[args.indexOf('--body') + 1], /^- one\n- two\n/);
  const head = args[args.indexOf('--head') + 1];
  assert.equal(git(fx.origin('a'), ['rev-list', '--count', `main..${head}`]), '1');
  assert.equal(git(fx.origin('a'), ['log', '-1', '--format=%B', head]), `feat: both\n\n- one\n- two\n\nGw-Session: ${id}`);
  assert.deepEqual(git(fx.origin('a'), ['diff', '--name-only', 'main', head]).split('\n'), ['one', 'two']);
});
