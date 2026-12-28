/**
 * Shared worktree management for `gw` (Grove Workspace). gw runs many units of work
 * in parallel, each in its OWN namespaced worktree set across every configured repo,
 * identified by a sortable auto-numbered id (`WT-NNN`, optionally with a `-<slug>`
 * suffix). This module owns: the work-unit numberer, worktree create/remove,
 * cwd→session resolution, and the locks that make concurrent landing/numbering safe.
 *
 * The repo identity map, base branch, and workspace root come from the loaded
 * `gw.config.json` (see config.ts) via setWorkspace() — call it once at startup
 * before anything else here.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Workspace } from '../config.js';
import { DEFAULT_NAMER } from '../config.js';

export type RepoKey = string;

// The active workspace, installed by gw.ts at startup. Every path/repo lookup below
// reads from it, so a copy of this code running inside a worktree still resolves the
// real root (gw.sh exports GW_ROOT; config discovery walks up to gw.config.json).
let ws: Workspace;
export function setWorkspace(w: Workspace): void { ws = w; }
export function workspace(): Workspace { return ws; }

// ── process / git helpers ────────────────────────────────────────────────────

export interface RunResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; }

// Own process group so a timeout kills the whole tree (gate commands spawn
// grandchildren). Default cwd = process.cwd() (callers pass cwd explicitly).
export function run(cmd: string, args: string[], o: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; onStdout?: (s: string) => void } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: o.env ? { ...process.env, ...o.env } : undefined });
    let stdout = '', stderr = '', timedOut = false, settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (r: RunResult) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); resolve(r); };
    const killTree = (sig: NodeJS.Signals) => { if (child.pid) { try { process.kill(-child.pid, sig); return; } catch { /* gone */ } } try { child.kill(sig); } catch { /* dead */ } };
    timer = o.timeoutMs ? setTimeout(() => {
      timedOut = true;
      killTree('SIGKILL');
      // One that left the group (setsid) lives on and may hold the pipes: the limit still holds.
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); child.unref(); finish({ code: null, stdout, stderr, timedOut }); }, 1000).unref();
    }, o.timeoutMs) : null;
    child.stdout.on('data', (d) => { const s = d.toString('utf-8'); stdout += s; o.onStdout?.(s); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf-8'); });
    child.on('close', (code) => finish({ code, stdout, stderr, timedOut }));
    child.on('error', (err) => finish({ code: 1, stdout, stderr: stderr + String(err), timedOut }));
  });
}

/** Wrap a gate command so it runs under the toolchain pinned in its OWN worktree.
 *  gw's process (and so every child it spawns) inherits whatever PATH launched gw,
 *  e.g. mise's global Node 26 from the workspace root, so a repo's `.nvmrc` (24) was
 *  silently ignored and native addons built for 24 failed to load. With mise on PATH,
 *  `mise exec -C <cwd> --` re-resolves node/just/etc. from the worktree's own version
 *  files. Without mise, the command runs unchanged. */
// A gate runs under its worktree's own toolchain (.nvmrc, mise.toml) through
// `mise exec`. Two things inherited from the caller used to defeat that, so a gate
// pinned to node 24 silently ran on the system node:
//  - __MISE_* state from an activated shell or a shim (__MISE_SHIM=1 makes a nested
//    `mise exec` skip the toolchain outright);
//  - mise's own entries already on PATH: `mise exec` puts the pinned versions where
//    its old entries were, and when /usr/bin comes before those (Omarchy) the system
//    node wins. Dropping them lets `mise exec` put the toolchain first; it adds the
//    global tools (just, aws, ...) back itself.
export function toolchainArgv(cmd: string[], cwd: string, mise: string | null = findOnPath('mise'),
  env: NodeJS.ProcessEnv = process.env): string[] {
  if (!mise) return cmd;
  const own = (d: string) => /\/mise\/(installs|shims)(\/|$)/.test(d);
  const pathVar = (env.PATH ?? '').split(path.delimiter).filter((d) => d && !own(d)).join(path.delimiter);
  const unset = Object.keys(env).filter((k) => k.startsWith('__MISE_')).sort().flatMap((k) => ['-u', k]);
  return ['env', ...unset, `PATH=${pathVar}`, mise, 'exec', '-C', cwd, '--', ...cmd];
}

export function findOnPath(bin: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, bin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* not here */ }
  }
  return null;
}

export function git(cwd: string, args: string[], timeoutMs = 60_000): Promise<RunResult> {
  return run('git', ['-C', cwd, ...args], { timeoutMs });
}
export async function gitOut(cwd: string, args: string[]): Promise<string> { return (await git(cwd, args)).stdout.trim(); }

// ── naming + work-unit ids ───────────────────────────────────────────────────

const SLUG_STOPWORDS = new Set('a an and or the of to for in on at with by from as is are be can i we you me my our your it this that these those just really please simply want some simple fun cool nice'.split(' '));
// Lowercase, every non-[a-z0-9] → dash, filler words dropped, truncated at a WORD
// boundary to <=max chars. "I want to add the new dashboard page" → "add-new-dashboard-page".
export function slugify(s: string, max = 40): string {
  const words = s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const kept = words.filter(w => !SLUG_STOPWORDS.has(w));
  const pool = kept.length ? kept : words; // never strip away the entire name
  let out = '';
  for (const w of pool) { const next = out ? `${out}-${w}` : w; if (next.length > max) break; out = next; }
  return (out || (pool[0] ?? '').slice(0, max)).replace(/^-+|-+$/g, '');
}

// ── human-facing timestamps (gw ready/prune) ─────────────────────────────────

/** Compact local datetime for console output. */
export function fmtStamp(tsSec: number): string {
  const d = new Date(tsSec * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Short relative age: minutes under an hour, whole hours under 2 days, whole
 *  days beyond. The 48h hours→days cutover is the at-a-glance staleness cue. */
export function fmtAge(tsSec: number, nowSec: number): string {
  const sec = Math.max(0, nowSec - tsSec);
  const hours = sec / 3600;
  if (hours < 1) return `${Math.max(1, Math.round(sec / 60))}m`;
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** Session lifetime label: " — started 2026-07-01 09:12 (2d), last active
 *  2026-07-03 08:05 (1h)". Start and last-active are DIFFERENT signals (branch
 *  creation vs newest edit/commit) — showing only one hid the other: a session
 *  with uncommitted-but-never-committed work used to report its creation time as
 *  "last active". When the two coincide (nothing touched since creation) the
 *  label collapses to "started … , untouched since". Empty string when no
 *  timestamp is available, so callers can append it unconditionally. */
export function activityLabel(startSec: number | null, lastSec: number | null, nowSec: number): string {
  if (startSec === null && lastSec === null) return '';
  if (startSec === null) return ` — last active ${fmtStamp(lastSec!)} (${fmtAge(lastSec!, nowSec)})`;
  if (lastSec === null || lastSec - startSec < 60) return ` — started ${fmtStamp(startSec)} (${fmtAge(startSec, nowSec)}), untouched since`;
  return ` — started ${fmtStamp(startSec)} (${fmtAge(startSec, nowSec)}), last active ${fmtStamp(lastSec)} (${fmtAge(lastSec, nowSec)})`;
}

// LLM-assisted session title: ask the configured `namer` command (default
// `claude --model claude-haiku-5-5` — already a hard gw dependency since gw launches the agent
// in every session) for a 2-4 word area-first label of the prompt, then slugify it
// (slugify dashes any spaces/slashes, so the label stays a safe dir/tab basename). One-shot,
// a few seconds. Any failure — binary missing, timeout, non-zero exit, prose/refusal
// instead of a title — falls back to slugify(prompt), so naming can never block or
// break a session start. Only the first 1000 chars are sent, in case the prompt is a
// giant pasted log.
// Models the namer is allowed to infer from the prompt. The namer emits short
// alias tokens (@opus etc.), which map here to full versioned model ids so the
// launched session always shows exactly which model is running. The allowlist
// also keeps an inferred value a safe, complete argv token — never arbitrary
// flags. Anything the namer emits outside this set is ignored.
const NAMER_MODELS = new Map([
  ['fable', 'claude-fable-5-2'],
  ['opus', 'claude-opus-5-5'],
  ['sonnet', 'claude-sonnet-5-5'],
  ['haiku', 'claude-haiku-5-5'],
]);

export async function smartSlug(prompt: string, opts: { timeoutMs?: number; exec?: typeof run; namer?: string[] } = {}): Promise<{ slug: string; model?: string }> {
  const { timeoutMs = 20_000, exec = run, namer = DEFAULT_NAMER.split(/\s+/) } = opts;
  const text = prompt.trim().slice(0, 1000);
  if (!text || !namer.length) return { slug: slugify(prompt) };
  const ask = [
    'Below is the starting prompt of a dev session (possibly truncated). It needs a short label',
    'so its git worktree can be told apart from many parallel sessions at a glance.',
    'Reply with ONLY a 2-4 word lowercase label. Lead with the area or component being worked on',
    '(e.g. cli, ui, auth, gw, docs, db, api), then 1-3 words naming the specific task within it.',
    'Name the real feature/bug/area — never generic filler like "fix", "update", "task", "change".',
    'No quotes, no punctuation, no slashes, no explanation.',
    'Examples: "cli parser flags", "auth login redirect", "docs worktree naming".',
    'If — AND ONLY IF — the prompt explicitly asks to run on a specific Claude model, add one final',
    'token after the label: @opus, @sonnet, or @haiku. If no model is named, add no @ token at all.',
    '',
    '---',
    text,
  ].join('\n');
  try {
    const r = await exec(namer[0], [...namer.slice(1), '-p', ask], { timeoutMs });
    const out = r.stdout.trim();
    if (r.code === 0 && out && !out.includes('\n')) {
      // Split off an optional trailing @model token, then validate what's left as a
      // title. Only an allowlisted alias is accepted; a bare `@word` (e.g. `@fix`) or
      // anything else stays in the title and slugify() drops the `@`.
      const words = out.split(/\s+/).filter(Boolean);
      let model: string | undefined;
      const last = words[words.length - 1];
      const mapped = last?.startsWith('@') ? NAMER_MODELS.get(last.slice(1).toLowerCase()) : undefined;
      if (mapped) {
        model = mapped;
        words.pop();
      }
      // Accept only what looks like an actual title: one line, 1-6 words (after the
      // @model token is stripped). Anything else (multi-line prose, an apology) is
      // junk — use the fallback. A clean single-word title is fine.
      if (words.length >= 1 && words.length <= 6) {
        const s = slugify(words.join(' '));
        if (s) return { slug: s, model };
      }
    }
  } catch { /* fall through to the plain slug */ }
  return { slug: slugify(prompt) };
}

const ID_PREFIX = 'WT';   // current prefix for NEW ids ("work tree")
const ID_WIDTH = 3;       // zero-pad new ids to 3 (grows to 4+ naturally past 999)
// The number is claimed on the git remote, so every machine that holds the
// workspace shares one counter (each used to keep its own and hand out the same
// WT-071). <root>/.gw-seq stays as this machine's floor and as the fallback: it
// sits at the workspace root (not inside .worktrees/, so per-session cleanup
// never resets it; the root is not a git repo, so it's never committed).
function seqFile(): string { return path.join(ws.root, '.gw-seq'); }
export const ID_REF_PREFIX = 'refs/gw/ids/';

// Accept BOTH the current `WT-` and the legacy `WS-` prefix so sessions created before
// the rename stay resolvable/landable; preserve whichever prefix actually matched (do
// NOT normalize WS→WT, or an old worktree/branch would no longer be found by its id).
export function parseId(name: string): string | null {
  const m = name.match(/^(WS|WT)-(\d{3,})/);
  return m ? `${m[1]}-${m[2]}` : null;
}

/** How a session's number was got: `origin` claimed on the remote (unique
 *  across machines), `offline` the remote could not be reached, so the id
 *  carries this machine's name and can never clash. */
export interface IdClaim { id: string; n: number; via: 'origin' | 'offline'; reason?: string; tries?: number; }

/** This machine's short name for an offline id: the hostname's first label, slugified. */
export function machineTag(host = os.hostname()): string {
  return slugify(host.split('.')[0], 16) || 'host';
}

// Git on the remote must never wait on a password prompt or a dead network.
const REMOTE_MS = 20_000;
function remoteGit(cwd: string, args: string[]): Promise<RunResult> {
  return run('git', ['-C', cwd, ...args], { timeoutMs: REMOTE_MS, env: { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=10' } });
}

/** The numbers already claimed on the remote; null when it can't be read. */
async function remoteIds(repoDir: string): Promise<{ max: number; taken: Set<number> } | null> {
  const r = await remoteGit(repoDir, ['ls-remote', 'origin', `${ID_REF_PREFIX}*`]);
  if (r.code !== 0) return null;
  const taken = new Set<number>();
  for (const line of r.stdout.split('\n')) {
    const ref = line.trim().split(/\s+/)[1];
    if (ref?.startsWith(ID_REF_PREFIX)) { const n = parseInt(ref.slice(ID_REF_PREFIX.length), 10); if (n > 0) taken.add(n); }
  }
  return { max: Math.max(0, ...taken), taken };
}

/** Allocate the next `WT-NNN` id, appending `-<slug>` when a slug is given.
 *  The number N is claimed by creating refs/gw/ids/<N> on origin of the
 *  workspace's first repo with a create-only push, which fails if another
 *  machine got there first; then the next free number is tried. N starts at
 *  max(local .gw-seq, highest claimed on origin) + 1. With no reachable origin
 *  the id is WT-NNN-<machine>, from the local counter. A local lock keeps two
 *  starts on one machine from racing on .gw-seq. */
export async function claimId(slug?: string): Promise<IdClaim> {
  const file = seqFile();
  return withLock(file + '.lock', async () => {
    let local = 0;
    try { local = parseInt(fs.readFileSync(file, 'utf-8').trim(), 10) || 0; } catch { /* first run */ }
    const repo = ws.repos[ws.repoKeys[0]];
    const fmt = (n: number, tag = '') => {
      const id = `${ID_PREFIX}-${String(n).padStart(ID_WIDTH, '0')}${tag ? `-${tag}` : ''}`;
      const s = slug ? slugify(slug) : '';
      return s ? `${id}-${s}` : id;
    };
    const offline = (reason: string): IdClaim => {
      const n = local + 1;
      fs.writeFileSync(file, String(n) + '\n');
      return { id: fmt(n, machineTag()), n, via: 'offline', reason };
    };
    if (!repo) return offline('no repo');
    let seen = await remoteIds(repo.dir);
    if (!seen) return offline('origin could not be reached');
    // Each claim is its own commit (the base's tree, on top of the base): two
    // machines pushing the same commit to the same ref would both "succeed",
    // as git calls the second push up to date. It is tiny: only the commit
    // object travels. The parent must be here, so it is the base as last fetched.
    const parent = (await gitOut(repo.dir, ['rev-parse', '--verify', '-q', `origin/${repo.base}`])) || (await gitOut(repo.dir, ['rev-parse', '--verify', '-q', 'HEAD']));
    if (!parent) return offline(`origin has no ${repo.base} yet`);
    const who = { GIT_AUTHOR_NAME: 'gw', GIT_AUTHOR_EMAIL: 'gw@localhost', GIT_COMMITTER_NAME: 'gw', GIT_COMMITTER_EMAIL: 'gw@localhost' };
    const claimCommit = async (n: number) => (await run('git', ['-C', repo.dir, 'commit-tree', `${parent}^{tree}`, '-p', parent, '-m',
      `gw: WT-${String(n).padStart(ID_WIDTH, '0')} claimed by ${os.hostname()} (pid ${process.pid}, ${new Date().toISOString()}, ${Math.random().toString(36).slice(2, 10)})`], { env: who })).stdout.trim();
    let n = Math.max(local, seen.max) + 1;
    for (let tries = 1; tries <= 25; tries++) {
      while (seen.taken.has(n)) n++;
      const ref = `${ID_REF_PREFIX}${n}`;
      // --force-with-lease=<ref>: (an empty expected value) makes the push
      // create-only: it is rejected if the ref already exists on origin.
      const sha = await claimCommit(n);
      if (!sha) return offline('could not make the claim commit');
      const r = await remoteGit(repo.dir, ['push', '--quiet', '--no-verify', `--force-with-lease=${ref}:`, 'origin', `${sha}:${ref}`]);
      if (r.code === 0) {
        fs.writeFileSync(file, String(Math.max(local, n)) + '\n');
        return { id: fmt(n), n, via: 'origin', tries };
      }
      const again = await remoteIds(repo.dir);
      if (!again) return offline(`origin went away while claiming ${n}: ${r.stderr.trim().split('\n').pop() ?? ''}`);
      if (!again.taken.has(n)) return offline(`origin refused ${ref}: ${r.stderr.trim().split('\n').pop() ?? ''}`);
      seen = again;
      n = Math.max(n, seen.max) + 1;
    }
    return offline('no free number after 25 tries');
  });
}


// ── locks (atomic mkdir; pid + mtime for stale-steal) ────────────────────────

/** Run `fn` holding an exclusive lock at `lockDir`. mkdir is atomic, so it's a
 *  cross-process mutex. A lock older than `staleMs` (default 10 min) is assumed
 *  dead and stolen. Always released in `finally`. */
export async function withLock<T>(lockDir: string, fn: () => T | Promise<T>, staleMs = 10 * 60_000): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      let age = 0;
      try { age = Date.now() - fs.statSync(lockDir).mtimeMs; } catch { /* vanished — retry */ }
      if (age > staleMs) { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* race */ } continue; }
      if (attempt >= 600) throw new Error(`could not acquire lock ${lockDir} after 60s (held by another process)`);
      await sleep(100);
    }
  }
  try { fs.writeFileSync(path.join(lockDir, 'pid'), String(process.pid)); } catch { /* best-effort */ }
  try { return await fn(); }
  finally { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* already gone */ } }
}

/** Land-step mutex for ONE repo's shared canonical checkout. Two concurrent
 *  `gw done`s landing the same repo would corrupt its index/HEAD; this serializes
 *  them. */
export function withRepoLandLock<T>(repoDir: string, fn: () => T | Promise<T>): Promise<T> {
  return withLock(path.join(repoDir, '.git', 'gw-land.lock'), fn);
}


// ── ephemeral land worktrees ─────────────────────────────────────────────────
// A land builds its squash commit in a DISPOSABLE detached worktree off
// origin/<base>, never in the shared canonical checkout — so that checkout's
// working-tree state can't block a land and a failed land strands nothing.

/** Parent dir for a repo's ephemeral land worktrees. Under `.git/` so they're off
 *  the workspace tree (invisible to `gw status`) and reapable by one prefix. */
export function landTmpRoot(repoDir: string): string { return path.join(repoDir, '.git', 'gw-land-tmp'); }

/** A unique land-worktree path (session + pid + random) so concurrent lands of the
 *  same repo never collide. */
export function landTmpDir(repoDir: string, sessionId: string): string {
  return path.join(landTmpRoot(repoDir), `${sessionId}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
}

/** Reap land worktrees a crashed `gw done` left behind: any older than `staleMs`
 *  (default 10 min — matches the land-lock steal window, so a fresh concurrent land
 *  is never reaped), then prune the registry. */
export async function sweepLandTmp(repoDir: string, staleMs = 10 * 60_000): Promise<void> {
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(landTmpRoot(repoDir), { withFileTypes: true }); } catch { /* none yet */ }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const full = path.join(landTmpRoot(repoDir), e.name);
    let age = Infinity;
    try { age = Date.now() - fs.statSync(full).mtimeMs; } catch { /* vanished — let prune handle it */ }
    if (age > staleMs) await git(repoDir, ['worktree', 'remove', '--force', full]);
  }
  await git(repoDir, ['worktree', 'prune']);
}

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

// ── session worktrees ────────────────────────────────────────────────────────

export function sessionDir(worktreesRoot: string, sessionId: string): string { return path.join(worktreesRoot, sessionId); }
export function sessionRepoDir(worktreesRoot: string, sessionId: string, repo: RepoKey): string { return path.join(worktreesRoot, sessionId, repo); }

async function fetchBase(dir: string, base: string): Promise<boolean> {
  if ((await git(dir, ['fetch', 'origin', base])).code === 0) return true;
  return (await git(dir, ['fetch', 'origin', base])).code === 0; // one retry — credential helper blips
}

// ── session-worktree validation ──────────────────────────────────────────────
// Isolation is the whole point of a session: edits must hit a throwaway `gw/<id>`
// worktree, never the canonical checkout. The failure that motivated these guards:
// a session path that RESOLVED to the workspace root (a stray symlink) was silently
// adopted as "already provisioned", so a session ran directly on the canonical
// checkout with no branch and no isolation. We refuse that loudly instead.

/** True if `p/.git` exists at all — a linked worktree OR a canonical checkout. */
function hasGitDir(p: string): boolean {
  try { fs.statSync(path.join(p, '.git')); return true; } catch { return false; }
}

/** True ONLY if `wt` is an isolated linked worktree of `canonicalDir` on `branch`.
 *  Decisive signal: a linked worktree's `.git` is a FILE (`gitdir: …/worktrees/<n>`),
 *  while a canonical checkout's `.git` is a DIRECTORY — so a directory here means the
 *  path resolved to a real checkout (classically a symlink to the workspace root) and
 *  must never be treated as a session. We also require it to sit on `branch` and to
 *  share `canonicalDir`'s object store (so it's a worktree OF this repo). */
export async function isSessionWorktree(wt: string, canonicalDir: string, branch: string): Promise<boolean> {
  let st: fs.Stats;
  try { st = fs.statSync(path.join(wt, '.git')); } catch { return false; }
  if (!st.isFile()) return false;                                          // dir `.git` → canonical checkout, not isolated
  if (await gitOut(wt, ['rev-parse', '--abbrev-ref', 'HEAD']) !== branch) return false;
  try { // best-effort object-store match (FILE+branch already strong). `.native` returns the on-disk case, so a cwd typed as ~/github/shreddy still matches on macOS
    let common = await gitOut(wt, ['rev-parse', '--git-common-dir']);
    if (!common) return true;
    if (!path.isAbsolute(common)) common = path.resolve(wt, common);
    if (fs.realpathSync.native(common) !== fs.realpathSync.native(path.join(canonicalDir, '.git'))) return false;
  } catch { /* tolerate */ }
  return true;
}

/** Throw unless EVERY repo in `repos` has an isolated `gw/<sessionId>` worktree under
 *  the session dir. Callers use this to refuse launching/landing a session that would
 *  provide no isolation (e.g. a session dir resolving to the canonical checkout). */
export async function assertIsolatedSession(worktreesRoot: string, sessionId: string, repos: RepoKey[] = ws.repoKeys): Promise<void> {
  const bad: string[] = [];
  for (const repo of repos) {
    const wt = sessionRepoDir(worktreesRoot, sessionId, repo);
    if (!(await isSessionWorktree(wt, ws.repos[repo].dir, `gw/${sessionId}`))) bad.push(repo);
  }
  if (bad.length) {
    throw new Error(
      `session ${sessionId} is not isolated: ${bad.join(', ')} ${bad.length > 1 ? 'are' : 'is'} not a 'gw/${sessionId}' worktree ` +
      `(the session path likely resolves to a real checkout — e.g. a stray symlink to the workspace root). ` +
      `Refusing to proceed so edits can't hit the canonical checkout. If its folder is missing, \`gw start ${sessionId} --no-launch\` puts it back with its commits. Otherwise look at what is there first; \`gw abort ${sessionId}\` throws the session away.`,
    );
  }
}

/**
 * Link a worktree's node_modules from the canonical checkout. A plain repo gets a
 * single symlink (fast — shares every dep). But when node_modules holds a workspace
 * scope (e.g. `@acme/*`) whose packages are symlinks back into the repo, a blanket
 * symlink makes those resolve to the CANONICAL checkout's `packages/` — so a worktree
 * edit to a local package is invisible to its own typecheck/tests and the `gw done`
 * gate. In that case build a REAL node_modules: symlink every third-party entry to the
 * canonical copy, but recreate the workspace scope preserving each package's ORIGINAL
 * (relative) link target, so it resolves to THIS worktree's packages.
 */
export function linkNodeModules(srcNm: string, dstNm: string, scope?: string): void {
  if (!scope || !fs.existsSync(path.join(srcNm, scope))) { fs.symlinkSync(srcNm, dstNm); return; }
  fs.mkdirSync(dstNm, { recursive: true });
  for (const entry of fs.readdirSync(srcNm)) {
    const dst = path.join(dstNm, entry);
    if (fs.existsSync(dst)) continue;
    if (entry !== scope) { fs.symlinkSync(path.join(srcNm, entry), dst); continue; }
    // Recreate the workspace scope so its packages resolve under THIS worktree.
    const srcScope = path.join(srcNm, entry);
    fs.mkdirSync(dst, { recursive: true });
    for (const pkg of fs.readdirSync(srcScope)) {
      const link = path.join(dst, pkg);
      if (fs.existsSync(link)) continue;
      // A relative workspace link (e.g. ../../packages/shared) recreated here resolves
      // to this worktree; a real dir (non-symlink) falls back to the canonical path.
      let target: string;
      try { target = fs.readlinkSync(path.join(srcScope, pkg)); }
      catch { target = path.join(srcScope, pkg); }
      fs.symlinkSync(target, link);
    }
  }
  fs.writeFileSync(path.join(dstNm, FARM_STAMP), canonicalInstallStamp(srcNm));
}

const FARM_STAMP = '.gw-farm-stamp';

/** `fs.existsSync` without following the final symlink, so a DANGLING link counts. */
function lexists(p: string): boolean {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

export interface RelinkReport { added: string[]; removed: string[]; foreign: string[] }

/**
 * Bring an existing per-worktree node_modules farm (see linkNodeModules) back in
 * line with the canonical node_modules it mirrors. The farm is a snapshot taken at
 * session start: a dependency another session lands (and the canonical checkout
 * then installs, hoisted to its root) is invisible to an open worktree until its
 * farm gains the new link. Converges, never deletes real files:
 *   - adds a link for every canonical entry the farm lacks;
 *   - removes farm links that dangle or no longer point at the canonical entry of
 *     the same name (a package the canonical install dropped);
 *   - keeps the worktree's own workspace-scope links (e.g. @acme/server ->
 *     ../../server, which must resolve to THIS worktree), adding any new scope
 *     packages and dropping dangling ones;
 *   - leaves any real (non-symlink) entry alone and reports it as `foreign`:
 *     that is what an `npm install` run inside the worktree leaves behind.
 * A plain-symlink node_modules (no scope farm) always tracks canonical; nothing to do.
 */
export function relinkNodeModules(srcNm: string, dstNm: string, scope?: string): RelinkReport {
  const r: RelinkReport = { added: [], removed: [], foreign: [] };
  if (!fs.existsSync(srcNm)) return r;
  if (!lexists(dstNm)) { linkNodeModules(srcNm, dstNm, scope); r.added.push('(node_modules)'); return r; }
  const st = fs.lstatSync(dstNm);
  if (st.isSymbolicLink()) return r;
  if (!scope || !fs.existsSync(path.join(srcNm, scope))) { r.foreign.push('(node_modules is a real directory, expected a link)'); return r; }
  for (const entry of fs.readdirSync(dstNm)) {
    if (entry === FARM_STAMP) continue;
    const dst = path.join(dstNm, entry);
    if (entry === scope) {
      if (!fs.lstatSync(dst).isDirectory()) { r.foreign.push(entry); continue; }
      // Drop only scope links canonical no longer has; a scope package that is still
      // in canonical keeps the worktree's own link even if it dangles right now.
      for (const pkg of fs.readdirSync(dst)) {
        const link = path.join(dst, pkg);
        if (fs.lstatSync(link).isSymbolicLink() && !fs.existsSync(link) && !lexists(path.join(srcNm, entry, pkg))) {
          fs.unlinkSync(link); r.removed.push(`${entry}/${pkg}`);
        }
      }
      continue;
    }
    if (!fs.lstatSync(dst).isSymbolicLink()) { r.foreign.push(entry); continue; }
    const want = path.join(srcNm, entry);
    if (fs.readlinkSync(dst) !== want || !lexists(want)) { fs.unlinkSync(dst); r.removed.push(entry); }
  }
  for (const entry of fs.readdirSync(srcNm)) {
    const dst = path.join(dstNm, entry);
    if (entry === scope) {
      fs.mkdirSync(dst, { recursive: true });
      const srcScope = path.join(srcNm, entry);
      for (const pkg of fs.readdirSync(srcScope)) {
        const link = path.join(dst, pkg);
        if (lexists(link)) continue;
        let target: string;
        try { target = fs.readlinkSync(path.join(srcScope, pkg)); } catch { target = path.join(srcScope, pkg); }
        fs.symlinkSync(target, link);
        r.added.push(`${entry}/${pkg}`);
      }
      continue;
    }
    if (lexists(dst)) continue;
    fs.symlinkSync(path.join(srcNm, entry), dst);
    r.added.push(entry);
  }
  // Stamp what the farm now mirrors, so farmIsStale() can tell when the canonical
  // install changes again (npm rewrites node_modules/.package-lock.json every install).
  fs.writeFileSync(path.join(dstNm, FARM_STAMP), canonicalInstallStamp(srcNm));
  return r;
}

/** Identifies one canonical install: mtime + size of npm's hidden lockfile. */
function canonicalInstallStamp(srcNm: string): string {
  try { const st = fs.statSync(path.join(srcNm, '.package-lock.json')); return `${st.mtimeMs}:${st.size}\n`; }
  catch { return 'none\n'; }
}

/** True when a farm was built from a different canonical install than the current one. */
export function farmIsStale(srcNm: string, dstNm: string): boolean {
  try {
    if (fs.lstatSync(dstNm).isSymbolicLink()) return false;
    return fs.readFileSync(path.join(dstNm, FARM_STAMP), 'utf-8') !== canonicalInstallStamp(srcNm);
  } catch { return lexists(dstNm); }
}

/** Relink every node_modules linkPath of a session's repos. `onlyStale` skips farms
 *  whose canonical install hasn't changed since they were last linked. */
export function relinkSession(worktreesRoot: string, sessionId: string, repos: RepoKey[] = ws.repoKeys, opts: { onlyStale?: boolean } = {}): Array<{ repo: RepoKey; rel: string; report: RelinkReport }> {
  const out: Array<{ repo: RepoKey; rel: string; report: RelinkReport }> = [];
  for (const repo of repos) {
    const cfg = ws.repos[repo];
    const wt = sessionRepoDir(worktreesRoot, sessionId, repo);
    if (!fs.existsSync(path.join(wt, '.git'))) continue;
    for (const rel of cfg.linkPaths) {
      if (path.basename(rel) !== 'node_modules') continue;
      const src = path.join(cfg.dir, rel), dst = path.join(wt, rel);
      if (opts.onlyStale && !farmIsStale(src, dst)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      out.push({ repo, rel, report: relinkNodeModules(src, dst, cfg.nmScope) });
    }
  }
  return out;
}

/** Link a repo's gitignored deps/env (linkPaths) from its checkout into the worktree `wt`. */
function linkDeps(cfg: Workspace['repos'][string], wt: string): void {
  // ALWAYS (re)link gitignored deps/env (converge, don't just skip), so a
  // half-provisioned worktree (crashed mid-create) or a hand-deleted symlink is
  // restored on the next call instead of silently leaving the gate without deps.
  for (const rel of cfg.linkPaths) {
    const src = path.join(cfg.dir, rel), dst = path.join(wt, rel);
    // An existing node_modules farm is re-synced against canonical on re-entry,
    // so deps another session landed (and canonical installed) show up here too.
    if (path.basename(rel) === 'node_modules' && lexists(dst) && fs.existsSync(src)) {
      relinkNodeModules(src, dst, cfg.nmScope);
      continue;
    }
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      try {
        if (path.basename(rel) === 'node_modules') linkNodeModules(src, dst, cfg.nmScope);
        else fs.symlinkSync(src, dst);
      } catch { /* race / already there */ }
    }
  }
}

/** Create (or re-enter) a session's worktree set: for each repo, a worktree at
 *  `<worktreesRoot>/<sessionId>/<repo>` on `branch`, with gitignored deps/env
 *  symlinked in so gates can run. Idempotent: an existing isolated worktree is left
 *  as-is. Throws on any git failure (fail loud — no half-made sessions). */
export async function ensureSession(worktreesRoot: string, sessionId: string, branch: string, repos: RepoKey[] = ws.repoKeys): Promise<string> {
  const dir = sessionDir(worktreesRoot, sessionId);
  fs.mkdirSync(worktreesRoot, { recursive: true });
  for (const repo of repos) {
    const cfg = ws.repos[repo];
    const wt = sessionRepoDir(worktreesRoot, sessionId, repo);
    // Re-enter only a GENUINE `gw/<id>` worktree — not merely "a `.git` exists here".
    if (!(await isSessionWorktree(wt, cfg.dir, branch))) {
      // Something is here but it isn't our isolated worktree. If it's ANY git checkout
      // (the canonical repo via a symlink, or a worktree on the wrong branch), REFUSE —
      // never delete it; it may be real work. Only clear a non-git leftover, and unlink
      // a symlink rather than recursing through it (a symlink could point at the root).
      if (fs.existsSync(wt)) {
        if (hasGitDir(wt)) {
          throw new Error(`refusing to use ${repo} worktree at ${wt}: not an isolated '${branch}' worktree (it resolves to a real checkout — likely a stray symlink to the workspace root). Move or remove it, then retry.`);
        }
        if (fs.lstatSync(wt).isSymbolicLink()) fs.unlinkSync(wt);
        else {
          // A worktree that lost its .git file still holds whatever was being worked on.
          const f = firstFile(wt, cfg.linkPaths.map((l) => path.join(wt, l)));
          if (f) throw new Error(`refusing to replace ${wt}: it is not a git worktree but holds files (${path.relative(wt, f)}, ...). Move what you need out of it, then retry.`);
        }
        if (fs.existsSync(wt)) fs.rmSync(wt, { recursive: true, force: true });
      }
      await git(cfg.dir, ['worktree', 'prune']);
      // Offline, a session still starts from the last origin/<base> this
      // checkout fetched; `gw done` merges the real one in before it lands.
      if (!(await fetchBase(cfg.dir, cfg.base))) {
        if ((await git(cfg.dir, ['rev-parse', '--verify', '-q', `origin/${cfg.base}`])).code !== 0) throw new Error(`fetch origin ${cfg.base} failed in ${repo}`);
        process.stderr.write(`gw: fetch origin ${cfg.base} failed in ${repo}; starting from the origin/${cfg.base} last fetched\n`);
      }
      // The folder is gone but its branch still holds commits: check that branch out again.
      // -B would point it at origin/<base> and drop them.
      const held = (await branchWork(cfg.dir, branch, cfg.base)).held;
      if (held) process.stderr.write(`gw: ${repo}: ${held}; putting its worktree back on them\n`);
      const add = await git(cfg.dir, held ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '-B', branch, wt, `origin/${cfg.base}`]);
      if (add.code !== 0) throw new Error(`worktree add failed in ${repo}: ${add.stderr.trim().slice(0, 200)}`);
      if (!(await isSessionWorktree(wt, cfg.dir, branch))) {
        throw new Error(`provisioned ${repo} worktree at ${wt} did not come up as an isolated '${branch}' worktree`);
      }
    }
    linkDeps(cfg, wt);
    // Real copies for docker-build inputs (see copyPaths).
    for (const rel of cfg.copyPaths) {
      const src = path.join(cfg.dir, rel), dst = path.join(wt, rel);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        try { fs.copyFileSync(src, dst); } catch { /* race / already there */ }
      }
    }
  }
  // When the workspace builds docker images from a session worktree, a .dockerignore
  // keeps the symlinked deps + git metadata out of the build context (otherwise the
  // context tars a dangling node_modules symlink and bakes it into the image). Opt-in
  // via `"docker": true` in gw.config.json.
  if (ws.docker) {
    const dockerignore = path.join(dir, '.dockerignore');
    if (!fs.existsSync(dockerignore)) {
      const lines = ['# generated by gw (ensureSession): keep linked deps/env out of docker build contexts', '.git/', '**/.git'];
      for (const repo of repos) {
        for (const rel of ws.repos[repo].linkPaths) lines.push(`${repo}/${rel}`);
      }
      fs.writeFileSync(dockerignore, lines.join('\n') + '\n');
    }
  }
  return dir;
}

/** What a worktree holds that no commit has: `git status` entries (new files one by one),
 *  the linked deps and env aside, which are links and never land. When git can't say, that
 *  is itself an entry: unknown must never read as clean, since callers delete on clean. */
export async function uncommitted(wt: string, links: string[]): Promise<string[]> {
  const r = await git(wt, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']);
  if (r.code !== 0) return [`git status failed: ${(r.stderr || r.stdout).trim().split('\n').pop() || `exit ${r.code}`}`];
  return r.stdout.split('\0').filter(Boolean)
    .filter((e) => { const p = e.slice(3); return !links.some((l) => p === l || p.startsWith(`${l}/`)); });
}

/** A regular file somewhere under `dir` (links aren't followed), `skip` aside; null if none. */
function firstFile(dir: string, skip: string[]): string | null {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (skip.includes(p)) continue;
    if (e.isFile()) return p;
    if (e.isDirectory()) { const f = firstFile(p, skip); if (f) return f; }
  }
  return null;
}

/** What the session branch in the checkout `dir` holds that origin/<base> does not, worktree
 *  or no worktree. `landed`: a tip known to have landed (squashed, so git can't tell).
 *  held null: the branch is absent, or safe to delete. Unknown counts as held. */
export async function branchWork(dir: string, branch: string, base: string, landed?: string): Promise<{ tip: string; held: string | null }> {
  const r = await git(dir, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]);
  const tip = r.stdout.trim();
  if (r.code === 1 && !r.stderr.trim()) return { tip: '', held: null };
  if (r.code !== 0 || !tip) return { tip, held: `git could not read branch ${branch} (${r.stderr.trim().split('\n').pop() || 'no answer'})` };
  if (tip === landed) return { tip, held: null };
  const n = await git(dir, ['rev-list', '--count', tip, '--not', `refs/remotes/origin/${base}`]);
  if (n.code !== 0) return { tip, held: `git could not count the commits on branch ${branch} (${n.stderr.trim().split('\n').pop() || 'no answer'})` };
  const count = parseInt(n.stdout.trim(), 10);
  return { tip, held: count === 0 ? null : `branch ${branch} holds ${count} commit(s) that are not on origin/${base}` };
}

/** Edited files `git status` never shows: marked skip-worktree or assume-unchanged. */
export async function hiddenEdits(wt: string, links: string[]): Promise<string[]> {
  const r = await git(wt, ['ls-files', '-v', '-z']);
  if (r.code !== 0) return [`git ls-files failed: ${r.stderr.trim().split('\n').pop() || `exit ${r.code}`}`];
  const files = r.stdout.split('\0').filter((e) => /^[a-zS] /.test(e)).map((e) => e.slice(2))
    .filter((f) => !links.some((l) => f === l || f.startsWith(`${l}/`)))
    .filter((f) => fs.lstatSync(path.join(wt, f), { throwIfNoEntry: false })?.isFile()); // absent: a sparse checkout
  const out: string[] = [];
  for (const f of files) {
    const [was, now] = [await git(wt, ['rev-parse', `:0:${f}`]), await git(wt, ['hash-object', `--path=${f}`, '--', path.join(wt, f)])];
    if (was.code !== 0 || now.code !== 0 || was.stdout !== now.stdout) out.push(`${f} (edited, but hidden from git: git update-index --no-skip-worktree --no-assume-unchanged ${f})`);
  }
  return out;
}

// What gw and agents' tools put in a session's own folder, beside its repos.
const TOOL_FILES = new Set(['.claude', '.codex', '.agents', '.agent', '.gemini', '.cursor', '.opencode', '.vscode', '.idea', '.dockerignore', '.DS_Store']);
const oursInSession = (name: string): boolean => name.startsWith('.gw-') || TOOL_FILES.has(name);
/** Files in the session's folder that are in no repo and that neither gw nor a tool made
 *  (an agent's findings.md, say). They can't land, and would go with the folder. */
export function strayFiles(worktreesRoot: string, sessionId: string, repos: RepoKey[] = ws.repoKeys): string[] {
  const dir = sessionDir(worktreesRoot, sessionId);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  const mine = new Set(repos.map((r) => r.split('/')[0]));
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (mine.has(e.name) || oursInSession(e.name)) continue;
    const f = e.isFile() ? path.join(dir, e.name) : e.isDirectory() ? firstFile(path.join(dir, e.name), []) : null;
    if (f) out.push(path.relative(dir, f));
  }
  return out;
}
export const strayNote = (files: string[]): string => `the session's own folder: ${files.slice(0, 5).join(', ')}${files.length > 5 ? `, and ${files.length - 5} more` : ''} (outside every repo, so it can't land: move it into a repo's worktree, or somewhere else)`;

/** `git worktree remove`, without --force: git itself refuses when a file changed or appeared,
 *  at the last moment there is. gw's own links are taken out first. Null, or why it stays. */
async function removeWorktree(cfg: Workspace['repos'][string], wt: string): Promise<string | null> {
  for (const rel of cfg.linkPaths) {
    const at = path.join(wt, rel);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    const tracked = (await gitOut(wt, ['ls-files', '--', rel])) !== '';
    if (st && (st.isSymbolicLink() || (path.basename(rel) === 'node_modules' && !tracked))) fs.rmSync(at, { recursive: true, force: true });
    // Tracked in the repo, and gw never lands a change to it: as it was.
    if (tracked && (!st || st.isSymbolicLink())) await git(wt, ['checkout', '-q', 'HEAD', '--', rel]);
  }
  let r = await git(cfg.dir, ['worktree', 'remove', wt]);
  // git never removes a worktree with a submodule checked out unless forced; it did not look then.
  if (r.code !== 0 && /submodule/i.test(r.stderr) && !(await uncommitted(wt, [])).length) r = await git(cfg.dir, ['worktree', 'remove', '--force', wt]);
  if (r.code === 0) return null;
  if (fs.existsSync(path.join(wt, '.git'))) linkDeps(cfg, wt); // it stays: with its deps
  const files = await uncommitted(wt, []);
  return files.length ? files.slice(0, 5).map((f) => f.trim()).join(', ') : r.stderr.trim().split('\n').pop() || `git worktree remove failed (exit ${r.code})`;
}

/** Tear a session down: each repo's worktree, its `branch`, then the session's folder.
 *  It deletes nothing that holds work, whatever the caller checked: a branch whose tip is
 *  neither on origin/<base> nor in `landed` (repo to commit), a worktree git calls dirty, a
 *  stray file. Returns what it kept and why; empty: the session is gone. `discard` (abort,
 *  after asking) throws all of it away. Safe when some repos were never created. */
export async function removeSession(worktreesRoot: string, sessionId: string, repos: RepoKey[], branch: string, o: { discard?: boolean; landed?: Record<string, string> } = {}): Promise<string[]> {
  const sdir = sessionDir(worktreesRoot, sessionId);
  // Never THROUGH a symlink: it could point at the workspace root. Only the link goes.
  const linked = !!fs.lstatSync(sdir, { throwIfNoEntry: false })?.isSymbolicLink();
  const work = (repo: RepoKey) => branchWork(ws.repos[repo].dir, branch, ws.repos[repo].base, o.landed?.[repo]);
  const held: string[] = [];
  if (!o.discard) {
    for (const repo of repos) { const w = await work(repo); if (w.held) held.push(`${repo}: ${w.held}`); }
    const stray = strayFiles(worktreesRoot, sessionId, repos);
    if (stray.length) held.push(strayNote(stray));
    if (held.length) return held;
  }
  for (const repo of repos) {
    const cfg = ws.repos[repo];
    const wt = sessionRepoDir(worktreesRoot, sessionId, repo);
    const st = linked ? undefined : fs.lstatSync(wt, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) fs.unlinkSync(wt);
    else if (st && o.discard) await git(cfg.dir, ['worktree', 'remove', '--force', wt]);
    else if (st && !fs.existsSync(path.join(wt, '.git'))) {
      const f = st.isDirectory() ? firstFile(wt, cfg.linkPaths.map((l) => path.join(wt, l))) : wt;
      if (f) { held.push(`${repo}: files in ${wt}, which is no longer a git worktree`); continue; }
      fs.rmSync(wt, { recursive: true, force: true });
    } else if (st) {
      const hidden = await hiddenEdits(wt, cfg.linkPaths);
      const why = hidden.length ? hidden.join(', ') : await removeWorktree(cfg, wt);
      if (why) { held.push(`${repo}: ${why}`); continue; }
    }
    await git(cfg.dir, ['worktree', 'prune']);
    const w = o.discard ? null : await work(repo); // a commit made since the look above
    if (w?.held) { held.push(`${repo}: ${w.held}`); continue; }
    await git(cfg.dir, ['branch', '-D', branch]); // best-effort; ignore if absent
  }
  if (held.length) return held;
  try {
    if (linked) fs.unlinkSync(sdir);
    else if (o.discard) fs.rmSync(sdir, { recursive: true, force: true });
    else {
      const stray = strayFiles(worktreesRoot, sessionId, []);
      if (stray.length) return [strayNote(stray)];
      fs.rmSync(sdir, { recursive: true, force: true });
    }
  } catch { /* already gone */ }
  return [];
}

/** All session ids under a worktrees root (dirs that look like a WS id), sorted —
 *  the zero-padded number sorts chronologically. */
export function listSessions(worktreesRoot: string): string[] {
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(worktreesRoot, { withFileTypes: true }); } catch { return []; }
  return entries.filter(e => e.isDirectory() && parseId(e.name)).map(e => e.name).sort();
}

/** Which session a cwd belongs to: the first path segment under `worktreesRoot`.
 *  Returns null when cwd is outside the worktrees root. Both paths are realpath'd
 *  first so a symlinked root (e.g. macOS /var → /private/var, where process.cwd()
 *  reports the real path but GW_ROOT keeps the link) still resolves. */
export function resolveSessionFromCwd(worktreesRoot: string, cwd: string): string | null {
  const real = (p: string): string => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  const rel = path.relative(real(worktreesRoot), real(cwd));
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const seg = rel.split(path.sep)[0];
  return seg && parseId(seg) ? seg : null;
}

/** Guard against the linkPath disaster: a worktree-linked dep/env path must never
 *  appear in a commit — neither ADDED (a symlink landing in git) nor DELETED (this is
 *  how a tracked `.env` got wiped from origin/main). Returns every linkPath with a
 *  STAGED change vs HEAD (add, modify, or delete — `diff --cached` sees all three;
 *  the old `ls-files --error-unmatch` probe missed staged DELETIONS, because a staged
 *  deletion removes the path from the index and the probe answered "not tracked").
 *  `trackedInHead` distinguishes the repo-hygiene bug (a linkPath committed to the
 *  repo) from a mere staged symlink, so the caller can warn appropriately. */
export async function stagedLinkPaths(repoWt: string, repo: RepoKey): Promise<Array<{ rel: string; trackedInHead: boolean }>> {
  const bad: Array<{ rel: string; trackedInHead: boolean }> = [];
  for (const rel of ws.repos[repo].linkPaths) {
    const staged = (await git(repoWt, ['diff', '--cached', '--quiet', '--', rel])).code !== 0;
    if (!staged) continue;
    const trackedInHead = !!(await gitOut(repoWt, ['ls-tree', '--name-only', 'HEAD', '--', rel]));
    bad.push({ rel, trackedInHead });
  }
  return bad;
}
