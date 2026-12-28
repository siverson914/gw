/**
 * Machine turns: one queue per machine for work that must not overlap.
 *
 * A turn is asked for as
 *   - alone:  nothing else that queues runs beside it (a frame-time measurement), or
 *   - shared: it may run beside other shared turns (builds, gates),
 * plus any named resources it needs to itself (`card`, `gate:<workspace>`).
 * Two turns conflict when either is alone, or both name the same resource.
 *
 * The rule: a turn starts the moment no RUNNING turn conflicts with it and no turn
 * that queued EARLIER and conflicts with it is still waiting. So a turn never waits
 * on one it doesn't conflict with, and a waiting alone turn is never starved by
 * shared ones that keep arriving after it.
 *
 * Each turn is one JSON file in the turns dir (per machine, like the hooks dir:
 * GW_TURNS_DIR, else ~/.local/share/gw/turns). It is alive while its gw process
 * lives, or, once the job started, while the job's process group lives (so a job
 * outlives a SIGKILLed gw and still holds its turn). Each pid is stored with its
 * start time, so a reused pid never holds the queue. A dead turn is removed by the
 * next process that takes one: no timers, no heartbeats, no stale-after-N-minutes.
 *
 * Every read-modify-write of the dir happens under one short mutex (`.mutex`), so
 * two turns can't both decide they may start.
 *
 * A job inside a turn gets GW_TURN=<id>. A `gw run` (or a gate) inside it that asks
 * for no more than its turn already holds runs at once in that turn; one that asks
 * for more is refused, never left waiting on its own parent.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

export type TurnMode = 'alone' | 'shared';
export interface TurnRequest { mode: TurnMode; uses: string[]; why: string; cmd: string }

/** The version of the turn files. Others read them too (the Udubu agent, which must not
 *  start a gw every few seconds): raise it when a field changes its meaning or goes, and
 *  they ask `gw status --json` instead until they know the new one. */
export const TURN_VERSION = 1;

export interface Turn {
  v?: number;            // TURN_VERSION (absent in files from before 0.7.0: 1)
  id: string;            // the queue number, as a string ("17")
  seq: number;
  mode: TurnMode;
  uses: string[];
  why: string;
  cmd: string;
  cwd: string;
  workspace: string | null;  // the gw workspace root the cwd is in, if any
  session: string | null;    // the gw session (WT-NNN-...) the cwd is in, if any
  herdrPane: string | null;
  tmuxPane: string | null;
  claudeSession: string | null;
  pid: number;               // the gw process holding the turn
  pidStart: string | null;
  jobPid: number | null;     // the job, once started (leader of its own process group when detached)
  jobStart: string | null;
  jobGroup: boolean;         // the job has its own process group (jobPid)
  queuedAt: string;
  startedAt: string | null;
}

export interface TurnView extends Turn { state: 'running' | 'waiting'; waitingFor: string[] }

export function turnsDir(): string {
  return process.env.GW_TURNS_DIR || path.join(os.homedir(), '.local', 'share', 'gw', 'turns');
}

// ── process identity ─────────────────────────────────────────────────────────

/** When the process started, as an opaque string, or null when it is gone (or the
 *  platform can't say). Linux: field 22 of /proc/<pid>/stat. Elsewhere: `ps`. */
export function procStart(pid: number): string | null {
  if (!pid) return null;
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return rest[19] ?? null; // field 22 overall; rest starts at field 3
    } catch { return null; }
  }
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
  const s = (r.stdout || '').trim();
  return r.status === 0 && s ? s : null;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}
function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}
/** The same process that was recorded: alive, and (when we know it) started then. */
function sameProc(pid: number | null, start: string | null): boolean {
  if (!pid || !pidAlive(pid)) return false;
  if (start === null) return true;
  return procStart(pid) === start;
}

export function turnAlive(t: Turn): boolean {
  if (sameProc(t.pid, t.pidStart)) return true;
  if (t.jobPid && sameProc(t.jobPid, t.jobStart)) return true;
  // The job's leader exited but its group lives on (a backgrounded child): still held.
  // Only trusted while the recorded gw process is gone AND the group exists; the kernel
  // never hands a pid out as a new group leader while that group still has members.
  if (t.jobPid && t.jobGroup && t.startedAt && groupAlive(t.jobPid)) return true;
  return false;
}

// ── the dir ──────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

/** One short cross-process mutex over the whole dir (atomic mkdir). Held for a few
 *  file reads and writes only. One left by a process that died mid-way is cleared
 *  after 10 s (nothing holds it for more than milliseconds). */
async function withMutex<T>(dir: string, fn: () => T): Promise<T> {
  const lock = path.join(dir, '.mutex');
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmSync(lock, { recursive: true, force: true }); } catch { /* gone */ }
      await sleep(20);
    }
  }
  try { return fn(); } finally { try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* gone */ } }
}

function turnFile(dir: string, id: string): string { return path.join(dir, `${id}.json`); }
function writeTurn(dir: string, t: Turn): void {
  const tmp = path.join(dir, `.${t.id}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(t, null, 2) + '\n');
  fs.renameSync(tmp, turnFile(dir, t.id));
}
function readTurn(dir: string, id: string): Turn | null {
  try { return JSON.parse(fs.readFileSync(turnFile(dir, id), 'utf8')) as Turn; } catch { return null; }
}
/** Every live turn, oldest first. `sweep` removes dead ones on the way: only under the mutex. */
function liveTurns(dir: string, sweep = true): Turn[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: Turn[] = [];
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    const t = readTurn(dir, n.slice(0, -5));
    if (!t) continue;
    if (turnAlive(t)) out.push(t);
    else if (sweep) { try { fs.rmSync(turnFile(dir, t.id), { force: true }); } catch { /* raced */ } }
  }
  return out.sort((a, b) => a.seq - b.seq);
}

export function conflicts(a: { mode: TurnMode; uses: string[] }, b: { mode: TurnMode; uses: string[] }): boolean {
  if (a.mode === 'alone' || b.mode === 'alone') return true;
  return a.uses.some((u) => b.uses.includes(u));
}

/** What `t` waits for: running turns that conflict with it, then earlier waiting ones. */
function blockers(t: Turn, all: Turn[]): Turn[] {
  return all.filter((o) => o.id !== t.id && conflicts(t, o) && (o.startedAt !== null || o.seq < t.seq));
}

/** Whether a turn already held covers a new request, so it can run inside it. */
export function covers(held: { mode: TurnMode; uses: string[] }, want: { mode: TurnMode; uses: string[] }): boolean {
  if (held.mode === 'alone') return true;
  return want.mode === 'shared' && want.uses.every((u) => held.uses.includes(u));
}

// ── where the caller is ──────────────────────────────────────────────────────

/** The gw workspace root and session a folder is in, if any. */
export function whereIs(cwd: string): { workspace: string | null; session: string | null } {
  const m = cwd.match(/^(.*)\/\.worktrees\/((?:WT|WS)-\d{3,}[^/]*)(?:\/|$)/);
  if (m) return { workspace: m[1], session: m[2] };
  for (let d = cwd; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'gw.config.json'))) return { workspace: d, session: null };
    if (path.dirname(d) === d) return { workspace: null, session: null };
  }
}

// ── taking a turn ────────────────────────────────────────────────────────────

export interface Held { turn: Turn; nested: boolean; waitedMs: number }

/** The turn named by GW_TURN, if it is still alive. */
export function currentTurn(): Turn | null {
  const id = process.env.GW_TURN;
  if (!id || !/^\d+$/.test(id)) return null;
  const t = readTurn(turnsDir(), id);
  return t && turnAlive(t) ? t : null;
}

function describe(t: Turn): string {
  const who = t.session ?? (t.workspace ? path.basename(t.workspace) : t.cwd);
  const what = [t.mode, ...t.uses].join(', ');
  return `#${t.id} ${who}: ${t.cmd.slice(0, 60)} (${what}${t.why ? `; ${t.why}` : ''})`;
}

/** Wait for a turn and mark it started. `onWait` is told, each time the set of turns
 *  it waits for changes, what they are. Returns a nested pseudo-turn (no new file)
 *  when the caller's own turn (GW_TURN) already covers the request; throws when it
 *  is inside a turn that does not. */
export async function acquire(req: TurnRequest, onWait?: (blocking: string[]) => void): Promise<Held> {
  const parent = currentTurn();
  if (parent) {
    if (covers(parent, req)) return { turn: parent, nested: true, waitedMs: 0 };
    throw new Error(`this runs inside turn ${describe(parent)}, which does not cover ${[req.mode, ...req.uses].join(', ')}. ` +
      `Waiting would mean waiting on itself. Ask for it in the outer gw run (for example --alone, or --use ${req.uses[0] ?? '<name>'}).`);
  }
  const dir = turnsDir();
  fs.mkdirSync(dir, { recursive: true });
  const cwd = process.cwd();
  const where = whereIs(cwd);
  const turn = await withMutex(dir, () => {
    const seqFile = path.join(dir, '.seq');
    let n = 0;
    try { n = parseInt(fs.readFileSync(seqFile, 'utf8').trim(), 10) || 0; } catch { /* first */ }
    n += 1;
    fs.writeFileSync(seqFile, `${n}\n`);
    const t: Turn = {
      v: TURN_VERSION, id: String(n), seq: n, mode: req.mode, uses: [...new Set(req.uses)].sort(), why: req.why, cmd: req.cmd,
      cwd, workspace: where.workspace, session: where.session,
      herdrPane: process.env.HERDR_PANE_ID || null, tmuxPane: process.env.TMUX_PANE || null,
      claudeSession: process.env.CLAUDE_CODE_SESSION_ID || null,
      pid: process.pid, pidStart: procStart(process.pid), jobPid: null, jobStart: null, jobGroup: false,
      queuedAt: new Date().toISOString(), startedAt: null,
    };
    writeTurn(dir, t);
    return t;
  });
  const asked = Date.now();
  let last = '';
  try {
    for (;;) {
      const started = await withMutex(dir, () => {
        const all = liveTurns(dir);
        const me = all.find((t) => t.id === turn.id);
        if (!me) { writeTurn(dir, turn); return null; } // removed by someone who misjudged it: put it back
        const b = blockers(me, all);
        if (!b.length) { me.startedAt = new Date().toISOString(); writeTurn(dir, me); return me; }
        const key = b.map((o) => o.id).join(',');
        if (key !== last) { last = key; onWait?.(b.map(describe)); }
        return null;
      });
      if (started) { process.env.GW_TURN = started.id; return { turn: started, nested: false, waitedMs: Date.now() - asked }; }
      await sleep(200);
    }
  } catch (e) { release(turn); throw e; }
}

/** Record the job's pid so the turn stays held while the job lives, even past gw. */
export function recordJob(t: Turn, jobPid: number, ownGroup: boolean): void {
  const dir = turnsDir();
  t.jobPid = jobPid; t.jobStart = procStart(jobPid); t.jobGroup = ownGroup;
  try { writeTurn(dir, t); } catch { /* the turn is still held by our own pid */ }
}

export function release(t: Turn): void {
  try { fs.rmSync(turnFile(turnsDir(), t.id), { force: true }); } catch { /* gone */ }
  if (process.env.GW_TURN === t.id) delete process.env.GW_TURN;
}

/** Hold a turn around an in-process step (a gate). */
export async function withTurn<T>(req: TurnRequest, fn: (held: Held) => Promise<T>, onWait?: (blocking: string[]) => void): Promise<T> {
  const held = await acquire(req, onWait);
  try { return await fn(held); } finally { if (!held.nested) release(held.turn); }
}

// ── reading the queue ────────────────────────────────────────────────────────

/** This machine's queue: running turns, then waiting ones in order, each waiting one
 *  with the turns it waits for. Changes nothing in the folder, not even the lock: each
 *  file is written by rename, so it is whole, and whoever watches the folder must not
 *  take a look at the queue for a change in it (the Udubu agent once ran gw status, saw
 *  its lock come and go, and ran it again, for ever). Dead turns are left out here and
 *  removed by the next process that takes a turn. */
export async function listTurns(): Promise<TurnView[]> {
  const dir = turnsDir();
  if (!fs.existsSync(dir)) return [];
  const all = liveTurns(dir, false);
  const view = (t: Turn): TurnView => ({ ...t, state: t.startedAt ? 'running' : 'waiting', waitingFor: t.startedAt ? [] : blockers(t, all).map((o) => o.id) });
  return [...all.filter((t) => t.startedAt), ...all.filter((t) => !t.startedAt)].map(view);
}

export function turnLine(t: TurnView, now = Date.now()): string {
  const since = Math.round((now - Date.parse(t.startedAt ?? t.queuedAt)) / 1000);
  const age = since >= 3600 ? `${Math.floor(since / 3600)}h${Math.floor((since % 3600) / 60)}m` : since >= 60 ? `${Math.floor(since / 60)}m${since % 60}s` : `${since}s`;
  const head = t.state === 'running' ? `running ${age}` : `waiting ${age} for #${t.waitingFor.join(', #')}`;
  return `${head.padEnd(22)} ${describe(t)}`;
}
