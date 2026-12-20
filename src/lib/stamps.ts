/**
 * Stamps: a record, kept in git, that a check passed (or failed) on one exact tree.
 *
 * A stamp is a commit object whose TREE is the tree that was checked, with no parent,
 * and whose message is one JSON line:
 *   {"v":1,"tree":"<sha>","result":"pass"|"fail","machine":"gb10","at":"<ISO time>","cmd":"./frag check fast","duration_ms":123}
 * It lives at refs/gw/stamps/<tree> in the repo and is pushed to origin, so a stamp made
 * on one machine is read by a land on another with nothing but git (no ssh between them).
 * The latest stamp for a tree wins (a pushed stamp replaces the older one).
 *
 * The gate accepts a stamp only if the ref name, the commit's tree and the JSON's tree
 * all equal the tree being landed, the result is "pass", and the command is one the
 * repo's config lists in "stamps". A branch name never enters into it.
 *
 * Any tool can write one with plain git (README "Stamps"); `gw run --stamp` is gw's.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { git, gitOut, run } from './worktrees.js';

const gitEnv = (dir: string, args: string[], env: NodeJS.ProcessEnv) => run('git', ['-C', dir, ...args], { env, timeoutMs: 120_000 });

export interface Stamp { tree: string; result: 'pass' | 'fail'; machine: string; at: string; cmd: string; duration_ms?: number }

export const stampRef = (tree: string) => `refs/gw/stamps/${tree}`;
const IDENTITY = { GIT_AUTHOR_NAME: 'gw stamp', GIT_AUTHOR_EMAIL: 'gw@localhost', GIT_COMMITTER_NAME: 'gw stamp', GIT_COMMITTER_EMAIL: 'gw@localhost' };

/** The tree of the working directory exactly as it is on disk: HEAD plus every tracked
 *  change and every untracked, unignored file (what `git add -A` and a commit would
 *  record). Built in a copy of the index, so the real index is never touched. Paths in
 *  `exclude` (a repo's linkPaths) are left as HEAD has them, as `gw done` does. */
export async function workTree(dir: string, exclude: string[] = []): Promise<string> {
  const index = path.resolve(dir, await gitOut(dir, ['rev-parse', '--git-path', 'index']));
  const tmp = path.join(os.tmpdir(), `gw-stamp-index-${process.pid}-${Date.now()}`);
  try {
    if (fs.existsSync(index)) fs.copyFileSync(index, tmp);
    const env = { GIT_INDEX_FILE: tmp };
    const add = await gitEnv(dir, ['add', '-A'], env);
    if (add.code !== 0) throw new Error(`git add -A failed: ${add.stderr.trim()}`);
    if (exclude.length) await gitEnv(dir, ['reset', '-q', 'HEAD', '--', ...exclude], env);
    const w = await gitEnv(dir, ['write-tree'], env);
    if (w.code !== 0) throw new Error(`git write-tree failed: ${w.stderr.trim()}`);
    return w.stdout.trim();
  } finally { fs.rmSync(tmp, { force: true }); }
}

/** Write a stamp for `tree` in the repo at `dir` and push it to origin. Returns whether
 *  the push worked (the local stamp stands either way). */
export async function writeStamp(dir: string, s: Stamp): Promise<boolean> {
  const msg = JSON.stringify({ v: 1, ...s });
  const c = await gitEnv(dir, ['commit-tree', s.tree, '-m', msg], IDENTITY);
  if (c.code !== 0) throw new Error(`git commit-tree failed: ${c.stderr.trim()}`);
  const u = await git(dir, ['update-ref', stampRef(s.tree), c.stdout.trim()]);
  if (u.code !== 0) throw new Error(`git update-ref failed: ${u.stderr.trim()}`);
  return (await git(dir, ['push', '-q', 'origin', `+${stampRef(s.tree)}`])).code === 0;
}

/** The stamp for `tree`: fetched from origin when there is one there, else the local
 *  ref. null when there is none or it doesn't hold together (wrong tree, bad JSON). */
export async function readStamp(dir: string, tree: string): Promise<Stamp | null> {
  const ref = stampRef(tree);
  await git(dir, ['fetch', '-q', 'origin', `+${ref}:${ref}`]); // none on origin: keep any local one
  const commit = (await git(dir, ['rev-parse', '-q', '--verify', `${ref}^{commit}`])).stdout.trim();
  if (!commit) return null;
  if ((await gitOut(dir, ['rev-parse', `${commit}^{tree}`])) !== tree) return null;
  try {
    const s = JSON.parse(await gitOut(dir, ['log', '-1', '--format=%B', commit]));
    if (s.tree !== tree || (s.result !== 'pass' && s.result !== 'fail') || typeof s.cmd !== 'string') return null;
    return { tree, result: s.result, machine: String(s.machine ?? ''), at: String(s.at ?? ''), cmd: s.cmd, duration_ms: typeof s.duration_ms === 'number' ? s.duration_ms : undefined };
  } catch { return null; }
}

/** Whether a stamp stands in for the gate: it passed, and ran one of the commands the
 *  repo's config accepts (compared with whitespace collapsed). */
export function stampAccepted(s: Stamp | null, accepted: string[]): boolean {
  const norm = (c: string) => c.trim().split(/\s+/).join(' ');
  return !!s && s.result === 'pass' && accepted.map(norm).includes(norm(s.cmd));
}
