/**
 * The workspace's history: one JSON line per event in <root>/.gw/events.jsonl.
 *
 * gw keeps no other history: a landed session's worktrees are removed and .gw-seq is
 * only a counter. This log is what `gw log` reads and what a watching tool (the Gipity
 * Control agent) forwards, so it records what happened, when, on which machine:
 *
 *   start   a session was created                  title, repos, agent, model, dir
 *   gate    one gate ran in `gw done`              repo, gate, cmd, ok, exit, timed_out, duration_ms
 *                                                  (gate "stamp": a stamp stood in; tree, machine, stamped_at)
 *   turn    a turn on this machine (gw run, gate)  action (waited|held|released), turn, mode, uses, cmd, ...
 *   land    `gw done` landed the session           repos (names), landed [{repo, sha, commits, files, added, deleted}],
 *                                                  pr, gate (passed|stamped|skipped), duration_ms,
 *                                                  stamps [{repo, tree, machine, at, cmd}] when a stamp stood in,
 *                                                  version: the last line the landHook printed,
 *                                                  kept: what the session still holds, when it was not removed
 *   fail    `gw done` stopped                      error
 *   abort   `gw abort` discarded the session       unlanded
 *   submit  `gw submit`: gate green, ready to land heads {repo: sha}, bases {repo: origin sha}, checks, note
 *   ask     `gw ask`: the builder has a question   question, heads
 *   giveup  `gw fail`: the builder cannot finish   reason, heads
 *   answer  `gw answer`: the lead answered         text, delivered (herdr|no)
 *   review  `gw review`: a review pass ended       verdict (pass|fail), text
 * The last five move a task through its states (lib/tasks.ts).
 *
 * Every line: { v, uid, at, machine, workspace, session, event, details }. Append-only:
 * each event is one append of one line, so concurrent gw processes never interleave a
 * line. Small: past MAX_BYTES the file moves to events.1.jsonl (one old file kept) and a
 * new one starts, so the log never grows past twice that.
 *
 * Writing never fails a gw command: a log that can't be written is logged and skipped.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

export const EVENT_KINDS = ['start', 'gate', 'turn', 'land', 'fail', 'abort', 'submit', 'ask', 'giveup', 'answer', 'review'] as const;
export type EventKind = typeof EVENT_KINDS[number];

export interface GwEvent {
  v: 1;
  uid: string;              // unique per event, so a reader that sees one twice can tell
  at: string;               // ISO time
  machine: string;          // os.hostname()
  workspace: string;        // the workspace folder's name
  session: string | null;   // the gw session id (WT-033-...), when the event has one
  event: EventKind;
  details: Record<string, unknown>;
}

const MAX_BYTES = 4 * 1024 * 1024;

export function eventsDir(root: string): string { return path.join(root, '.gw'); }
export function eventsFile(root: string): string { return path.join(eventsDir(root), 'events.jsonl'); }
function oldFile(root: string): string { return path.join(eventsDir(root), 'events.1.jsonl'); }

export function makeEvent(root: string, event: EventKind, session: string | null, details: Record<string, unknown>): GwEvent {
  return {
    v: 1, uid: randomBytes(8).toString('hex'), at: new Date().toISOString(),
    machine: os.hostname(), workspace: path.basename(root), session, event, details,
  };
}

/** Append one event. Returns false (never throws) when it could not be written. */
export function appendEvent(root: string, e: GwEvent): boolean {
  try {
    fs.mkdirSync(eventsDir(root), { recursive: true });
    const file = eventsFile(root);
    try {
      if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, oldFile(root));
    } catch { /* no log yet */ }
    fs.appendFileSync(file, JSON.stringify(e) + '\n');
    return true;
  } catch {
    return false;
  }
}

/** Every event in the log, oldest first. Lines that don't parse are skipped. */
export function readEvents(root: string): GwEvent[] {
  const out: GwEvent[] = [];
  for (const f of [oldFile(root), eventsFile(root)]) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as GwEvent;
        if (e && typeof e.at === 'string' && typeof e.event === 'string') out.push(e);
      } catch { /* a torn or foreign line */ }
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** "24h", "2d", "30m", "1w", or a date/time Date.parse understands. null if neither. */
export function parseSince(s: string, now = Date.now()): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(m|h|d|w)$/i.exec(s.trim());
  if (m) {
    const unit = { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[m[2].toLowerCase() as 'm' | 'h' | 'd' | 'w'];
    return now - parseFloat(m[1]) * unit;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/** A session id or its short form (WT-033) matches the event's session. */
export function sessionMatches(e: GwEvent, want: string): boolean {
  if (!e.session) return false;
  return e.session === want || e.session.startsWith(`${want}-`);
}

// ── the readable line `gw log` prints ───────────────────────────────────────

const pad2 = (n: number): string => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Dec 16 9:40 pm" in local time. */
export function clock(iso: string): string {
  const d = new Date(iso);
  const h = d.getHours() % 12 || 12;
  return `${MONTHS[d.getMonth()]} ${d.getDate()} ${h}:${pad2(d.getMinutes())} ${d.getHours() < 12 ? 'am' : 'pm'}`;
}

export function dur(ms: unknown): string {
  const n = typeof ms === 'number' ? ms : 0;
  if (n >= 3600e3) return `${Math.floor(n / 3600e3)}h${pad2(Math.floor((n % 3600e3) / 60e3))}m`;
  if (n >= 60e3) return `${Math.floor(n / 60e3)}m${pad2(Math.floor((n % 60e3) / 1000))}s`;
  return `${(n / 1000).toFixed(1)}s`;
}

/** What happened, in a few words. */
/** How a land was gated, for its line: skipped, or the stamps that stood in. */
function gateNote(d: Record<string, unknown>): string {
  if (d.gate === 'skipped') return ' (gate skipped)';
  const stamps = Array.isArray(d.stamps) ? d.stamps as Array<{ machine?: string; at?: string }> : [];
  if (!stamps.length) return '';
  return ` (${d.gate === 'stamped' ? 'gate' : 'partly'} stamped: ${stamps.map((x) => `${x.machine ?? '?'} at ${x.at ? clock(x.at) : '?'}`).join(', ')})`;
}

export function describeEvent(e: GwEvent): string {
  const d = e.details ?? {};
  const s = (k: string): string => (typeof d[k] === 'string' ? d[k] as string : '');
  switch (e.event) {
    case 'start':
      return `started${s('title') ? ` "${s('title')}"` : ''}${Array.isArray(d.repos) ? ` in ${(d.repos as string[]).join(', ')}` : ''}${s('agent') ? ` with ${s('agent')}` : ''}`;
    case 'gate': {
      const what = `${s('repo')} ${s('gate') || 'gate'}`;
      if (d.gate === 'stamp') return `${s('repo')} stamped: ${s('cmd')} passed on ${s('machine')} at ${clock(s('stamped_at'))}`;
      if (d.ok) return `${what} passed in ${dur(d.duration_ms)}`;
      return `${what} ${d.timed_out ? 'TIMED OUT' : `FAILED (exit ${d.exit ?? '?'})`} after ${dur(d.duration_ms)}: ${s('cmd')}`;
    }
    case 'turn': {
      const what = `${[s('mode'), ...((d.uses as string[]) ?? [])].filter(Boolean).join(', ')}${s('cmd') ? `: ${s('cmd').slice(0, 60)}` : ''}`;
      if (d.action === 'waited') return `turn waiting (${what}) behind ${((d.behind as string[]) ?? []).length} turn(s)`;
      if (d.action === 'held') return `turn #${d.turn} held${(d.waited_ms as number) >= 1000 ? ` after waiting ${dur(d.waited_ms)}` : ''} (${what})`;
      return `turn #${d.turn} released after ${dur(d.held_ms)}${d.exit !== undefined && d.exit !== 0 ? ` (exit ${d.exit})` : ''}`;
    }
    case 'land': {
      const facts = (d.landed as Array<{ repo: string; sha?: string | null; added?: number; deleted?: number }>) ?? [];
      const names = (d.repos as string[]) ?? [];
      if (!names.length && !facts.length) return 'done: nothing to land';
      const repos = facts.length ? facts : names.map((repo) => ({ repo }) as { repo: string; sha?: string | null; added?: number; deleted?: number });
      const parts = repos.map((r) => `${r.repo}${r.sha ? ` ${r.sha.slice(0, 7)}` : ''}${r.added !== undefined ? ` +${r.added} -${r.deleted ?? 0}` : ''}`);
      return `${d.pr ? 'PR opened' : 'landed'}${s('version') ? ` ${s('version')}` : ''}: ${parts.join(', ')}${d.duration_ms ? ` in ${dur(d.duration_ms)}` : ''}${gateNote(d)}`;
    }
    case 'fail':
      return `done FAILED: ${s('error').split('\n')[0]}`;
    case 'abort':
      return 'aborted';
    case 'submit':
      if (Array.isArray(d.repos) && !d.repos.length) return `submitted, no changes: ${s('note')}`;
      return `submitted: ${d.gate === 'stamped' ? 'stamped' : 'gate green'}${Array.isArray(d.checks) && d.checks.length ? `, ${d.checks.length} check(s) passed` : ''}${s('note') ? `: ${s('note')}` : ''}`;
    case 'ask':
      return `asked: ${s('question')}`;
    case 'giveup':
      return `gave up: ${s('reason')}`;
    case 'answer':
      return `answered${d.delivered === 'herdr' ? '' : ' (not delivered)'}: ${s('text')}`;
    case 'review':
      return `review ${d.verdict === 'pass' ? 'passed' : 'failed'}${s('text') ? `: ${s('text')}` : ''}`;
    default:
      return e.event;
  }
}

export function logLine(e: GwEvent): string {
  const sess = e.session ? (e.session.match(/^(?:WT|WS)-\d+/)?.[0] ?? e.session) : '-';
  return `${clock(e.at).padEnd(15)} ${e.machine.padEnd(12)} ${sess.padEnd(8)} ${e.event.padEnd(6)} ${describeEvent(e)}`;
}
