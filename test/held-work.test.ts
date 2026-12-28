/**
 * Every way a session's work could be deleted without a word: a missing worktree folder,
 * a fetch over local commits, files outside the repos, a nested repo, edits git hides, a
 * git that fails, an edit made in the last moment. End to end, like safe-land.test.ts.
 */
import { test, after } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeFixture, type Fixture, cloneWorkspace, gw, git, startSession, cleanupFixtures, writeConfig } from './fixture.js';

after(cleanupFixtures);

const REAL_GIT = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
/** A git on PATH that first runs `sh` (a case on "$*"), then the real one. */
function wrapGit(fx: Fixture, sh: string): Record<string, string> {
  const bin = path.join(fx.root, 'bin'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${sh}\nexec ${REAL_GIT} "$@"\n`, { mode: 0o755 });
  return { PATH: `${bin}:${process.env.PATH}` };
}
const write = (dir: string, f: string, text = 'x\n') => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); };
const commit = (wt: string, f: string) => { write(wt, f); git(wt, ['add', '-A']); git(wt, ['commit', '-q', '-m', f]); };
const age = (dir: string) => execFileSync('find', [dir, '-exec', 'touch', '-h', '-d', new Date(Date.now() - 5 * 86400e3).toISOString(), '{}', '+']);

test('a missing worktree folder: its branch\'s commits stop done, abort and ready, and start puts them back', async () => {
  const fx = makeFixture({ repos: { a: {}, b: {} } });
  const id = await startSession(fx);
  commit(fx.wt(id, 'a'), 'work.txt');
  write(fx.wt(id, 'b'), 'b.txt');
  fs.rmSync(fx.wt(id, 'a'), { recursive: true });
  const there = () => git(fx.co('a'), ['show', `gw/${id}:work.txt`]);

  let r = await gw(fx, ['done', id, '-m', 'feat: x']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /folder is missing.*1 commit/);
  assert.equal(there(), 'x');
  assert.equal(git(fx.origin('b'), ['rev-list', '--count', 'main']), '1', 'the other repo waits');
  r = await gw(fx, ['abort', id, '--in-agent']);
  assert.notEqual(r.code, 0);
  assert.equal(there(), 'x');
  fs.rmSync(path.join(fx.wt(id, 'b'), 'b.txt'));
  age(fx.sessionDir(id));
  r = await gw(fx, ['ready', '--json']);
  assert.deepEqual(JSON.parse(r.stdout).removed, []);
  assert.equal(there(), 'x');

  r = await gw(fx, ['start', id, '--no-launch']);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(fx.wt(id, 'a'), 'work.txt')));
  r = await gw(fx, ['done', id, '-m', 'feat: x']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(fx.origin('a'), ['show', 'main:work.txt']), 'x');
  assert.ok(!fs.existsSync(fx.sessionDir(id)));
  assert.equal(git(fx.co('a'), ['branch', '--list', 'gw/*']), '');
});

test('a missing worktree folder with nothing on its branch stops nothing, and abort --yes discards what it held', async () => {
  const fx = makeFixture({ repos: { a: {}, b: {} } });
  const id = await startSession(fx);
  write(fx.wt(id, 'b'), 'b.txt');
  fs.rmSync(fx.wt(id, 'a'), { recursive: true });
  const r = await gw(fx, ['done', id, '-m', 'feat: x']);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!fs.existsSync(fx.sessionDir(id)));
  const id2 = await startSession(fx);
  commit(fx.wt(id2, 'a'), 'work.txt');
  fs.rmSync(fx.wt(id2, 'a'), { recursive: true });
  assert.equal((await gw(fx, ['abort', id2, '--in-agent', '--yes'])).code, 0);
  assert.equal(git(fx.co('a'), ['branch', '--list', 'gw/*']), '');
});

test('land --fetch keeps commits made in the fetched session under a named ref, and says so', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const lander = cloneWorkspace(fx);
  const id = await startSession(fx);
  write(fx.wt(id, 'a'), 'r.txt');
  assert.equal((await gw(fx, ['submit'], { cwd: fx.wt(id, 'a') })).code, 0);
  writeConfig(lander.root, { a: { gate: ['false'] } });
  let r = await gw(lander, ['land', id, '--fetch']);
  assert.notEqual(r.code, 0);
  assert.doesNotMatch(r.stderr, /refs\/gw\/kept/, 'nothing of its own yet');
  commit(lander.wt(id, 'a'), 'fix.txt');
  writeConfig(lander.root, { a: {} });
  r = await gw(lander, ['land', id, '--fetch', '-m', 'feat: r']);
  assert.equal(r.code, 0, r.stderr);
  const ref = /refs\/gw\/kept\/\S+[0-9a-f]/.exec(r.stderr)?.[0];
  assert.ok(ref, r.stderr);
  assert.equal(git(lander.co('a'), ['show', `${ref}:fix.txt`]), 'x');
  assert.doesNotMatch(git(fx.origin('a'), ['ls-tree', '--name-only', 'main']), /fix\.txt/);
});

test('files in the session folder outside every repo keep the session; what gw and agents\' tools put there does not', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await startSession(fx);
  const dir = fx.sessionDir(id);
  write(dir, 'findings.md'); write(dir, 'notes/deep/one.txt');
  let r = await gw(fx, ['abort', id, '--in-agent']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /findings\.md/);
  r = await gw(fx, ['done', id]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /findings\.md/);
  write(fx.wt(id, 'a'), 'work.txt');
  r = await gw(fx, ['done', id, '-m', 'feat: x']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /is KEPT[\s\S]*findings\.md/);
  assert.ok(fs.existsSync(path.join(dir, 'findings.md')) && fs.existsSync(path.join(dir, 'notes/deep/one.txt')));
  fs.rmSync(path.join(dir, 'findings.md')); fs.rmSync(path.join(dir, 'notes/deep/one.txt'));
  write(dir, '.claude/settings.local.json', '{}'); write(dir, '.codex/x'); write(dir, '.gw-herdr.json', '{}');
  r = await gw(fx, ['done', id]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!fs.existsSync(dir), 'empty folders and tools\' files go with it');
});

test('a git repo made inside a worktree is refused, staged or committed, and its files land once its .git is gone', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await startSession(fx);
  const wt = fx.wt(id, 'a');
  const inner = path.join(wt, 'inner'); fs.mkdirSync(inner);
  git(inner, ['init', '-q', '-b', 'main']); git(inner, ['config', 'user.email', 't@x']); git(inner, ['config', 'user.name', 't']);
  commit(inner, 'only.txt');
  for (const how of ['staged by gw', 'committed']) {
    const r = await gw(fx, ['done', id, '-m', 'feat: x']);
    assert.notEqual(r.code, 0, how);
    assert.match(r.stderr, /inner.*git repo/);
    assert.ok(fs.existsSync(path.join(inner, 'only.txt')));
    if (how !== 'committed') { git(wt, ['add', '-A']); git(wt, ['commit', '-q', '-m', 'link']); }
  }
  assert.equal(git(fx.origin('a'), ['rev-list', '--count', 'main']), '1');
  git(wt, ['rm', '-q', '--cached', 'inner']);
  fs.rmSync(path.join(inner, '.git'), { recursive: true });
  const r = await gw(fx, ['done', id, '-m', 'feat: x']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(fx.origin('a'), ['show', 'main:inner/only.txt']), 'x');
});

test('edits to a file marked skip-worktree or assume-unchanged keep the session, and are named', async () => {
  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    const fx = makeFixture({ repos: { a: {} } });
    const id = await startSession(fx);
    const wt = fx.wt(id, 'a');
    git(wt, ['update-index', flag, 'README.md']);
    assert.equal((await gw(fx, ['submit', '--note', 'nothing'], { cwd: wt })).code, 0, 'the mark alone is no work');
    write(wt, 'README.md', 'mine\n');
    for (const args of [['abort', id, '--in-agent'], ['done', id]]) {
      const r = await gw(fx, args);
      assert.notEqual(r.code, 0, `${flag} ${args[0]}`);
      assert.match(r.stderr, /README\.md/);
    }
    assert.equal(fs.readFileSync(path.join(wt, 'README.md'), 'utf8'), 'mine\n');
    write(wt, 'README.md', '# a\n');
    assert.equal((await gw(fx, ['done', id])).code, 0, flag);
    assert.ok(!fs.existsSync(fx.sessionDir(id)));
  }
});

test('a git status that fails while landing is a failed land, never "nothing to land"', async () => {
  const fx = makeFixture({ repos: { a: {} } });
  const id = await startSession(fx);
  write(fx.wt(id, 'a'), 'work.txt');
  const env = wrapGit(fx, 'case "$*" in *gw-land-tmp*" status --porcelain") exit 1;; esac');
  const r = await gw(fx, ['done', id, '-m', 'feat: x'], { env });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /git status/);
  assert.ok(fs.existsSync(path.join(fx.wt(id, 'a'), 'work.txt')));
});

test('a file written as the worktree is being removed is still there: git checks last', async () => {
  const fx = makeFixture({ repos: { a: { linkPaths: ['deps'] } } });
  write(fx.co('a'), 'deps/x'); // linked, and not git-ignored: gw's own link must not count as work
  const id = await startSession(fx);
  const wt = fx.wt(id, 'a');
  assert.ok(fs.lstatSync(path.join(wt, 'deps')).isSymbolicLink());
  write(wt, 'work.txt');
  const env = wrapGit(fx, `case "$*" in *"worktree remove"*"/.worktrees/"*) [ -e ${fx.root}/once ] || { : > ${fx.root}/once; echo late > ${wt}/late.txt; };; esac`);
  let r = await gw(fx, ['done', id, '-m', 'feat: x'], { env });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /is KEPT[\s\S]*late\.txt/);
  assert.equal(fs.readFileSync(path.join(wt, 'late.txt'), 'utf8'), 'late\n');
  assert.ok(fs.lstatSync(path.join(wt, 'deps')).isSymbolicLink(), 'a kept session keeps its links');
  r = await gw(fx, ['done', id, '-m', 'feat: late'], { env });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(fx.origin('a'), ['show', 'main:late.txt']), 'late');
  assert.ok(!fs.existsSync(fx.sessionDir(id)));
});

test('done --pr again updates the open PR instead of failing to create a second one', async () => {
  const fx = makeFixture({ repos: { a: { gate: ['bash', '-c', '[ -e later.txt ] || echo x > later.txt'] } } });
  const cfg = JSON.parse(fs.readFileSync(path.join(fx.root, 'gw.config.json'), 'utf8'));
  cfg.repos[0].slug = 'o/a';
  fs.writeFileSync(path.join(fx.root, 'gw.config.json'), JSON.stringify(cfg));
  const bin = path.join(fx.root, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/bash
case "$1 $2" in
  "pr list") [ -e ${fx.root}/open ] && echo '[{"number":7,"url":"https://example.test/7"}]' || echo '[]';;
  "pr create") [ -e ${fx.root}/open ] && { echo "a pull request already exists" >&2; exit 1; }; touch ${fx.root}/open;;
  "pr edit") printf '%s\\0' "$@" > ${fx.root}/edit;;
  api*) echo tester;;
esac
`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const id = await startSession(fx);
  write(fx.wt(id, 'a'), 'one.txt');
  let r = await gw(fx, ['done', id, '--pr', '-m', 'feat: one'], { env });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /is KEPT/);
  r = await gw(fx, ['done', id, '--pr', '-m', 'feat: both'], { env });
  assert.equal(r.code, 0, r.stderr);
  const args = fs.readFileSync(path.join(fx.root, 'edit'), 'utf8').split('\0');
  assert.equal(args[2], '7');
  assert.equal(args[args.indexOf('--title') + 1], 'feat: both');
  assert.ok(!fs.existsSync(fx.sessionDir(id)));
});

test('a real submodule lands, and a worktree with one checked out is still removed', async () => {
  const fx = makeFixture({ repos: { a: {}, b: {} } });
  const id = await startSession(fx);
  const wt = fx.wt(id, 'a');
  git(wt, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', fx.origin('b'), 'sub']);
  const r = await gw(fx, ['done', id, '-m', 'feat: sub']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(git(fx.origin('a'), ['ls-tree', 'main', 'sub']), /^160000/);
  assert.doesNotMatch(r.stderr, /KEPT/);
  assert.ok(!fs.existsSync(fx.sessionDir(id)));
});
