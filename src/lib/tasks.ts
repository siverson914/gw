/**
 * A task's state, folded from the event log (docs/spec-task-flow.md). A task is one
 * gw session; nothing stores its state but <root>/.gw/events.jsonl, so every reader
 * (gw status, gw wait, Control) gets the same answer from the same lines.
 *
 *   start            -> working
 *   submit           -> submitted   (gate green at the recorded heads)
 *   review pass      -> ready       review fail -> working (the findings are its text)
 *   ask              -> asking      giveup (gw fail) -> failed
 *   answer           -> working
 *   land             -> landed      abort -> closed
 *
 * Whether a submit is still current (the worktrees still hold the heads it gated,
 * nothing uncommitted) needs git, so gw.ts checks that and turns a stale submitted or
 * ready back into working. `stalled` and `blocked` come from the agent's pane (gw wait)
 * and, later, from hooks; the log alone never says them.
 */
import type { GwEvent } from './events.js';

export const TASK_STATES = ['started', 'working', 'asking', 'blocked', 'stalled', 'failed', 'submitted', 'ready', 'landed', 'closed'] as const;
export type TaskState = typeof TASK_STATES[number];

/** Control's path stage for each state, so both name a task's place the same way. */
export const STAGE: Record<TaskState, string> = {
  started: 'working', working: 'working',
  asking: 'waiting', blocked: 'waiting', stalled: 'waiting', failed: 'waiting',
  submitted: 'review', ready: 'ready', landed: 'landed', closed: 'closed',
};

/** Who moves a task on from each state. */
export const NEXT: Record<TaskState, string> = {
  started: 'gw', working: 'agent', asking: 'lead', blocked: 'lead', stalled: 'lead', failed: 'lead',
  submitted: 'reviewer', ready: 'lead', landed: 'deployer', closed: '',
};

export interface Task {
  id: string;
  state: TaskState;
  text: string;                    // the question, the reason, the review's findings, ...
  at: string | null;               // when the state was entered
  heads: Record<string, string>;   // the submit's heads, per repo (submitted/ready only)
  bases: Record<string, string>;   // origin/<base> per repo when the submit gated
  submitAt: string | null;
  gated: boolean;                  // the submit's gate ran and passed (not --no-check)
}

/** Events that change a task's state: the ones gw wait wakes on. */
export const STATE_EVENTS = new Set(['start', 'submit', 'review', 'ask', 'giveup', 'answer', 'land', 'abort']);

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const rec = (v: unknown): Record<string, string> =>
  v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, s]) => typeof s === 'string')) as Record<string, string> : {};

/** The state of task `id` after `events` (oldest first). A session with no events yet
 *  (made before the event log) is working. */
export function foldTask(id: string, events: GwEvent[]): Task {
  const t: Task = { id, state: 'working', text: '', at: null, heads: {}, bases: {}, submitAt: null, gated: false };
  for (const e of events) {
    if (e.session !== id) continue;
    const d = e.details ?? {};
    const to = (state: TaskState, text = ''): void => { t.state = state; t.text = text; t.at = e.at; };
    switch (e.event) {
      case 'start': to('working'); break;
      case 'submit': to('submitted', str(d.note)); t.heads = rec(d.heads); t.bases = rec(d.bases); t.submitAt = e.at; t.gated = d.gate === 'passed' || d.gate === 'stamped'; break;
      case 'review': if (d.verdict === 'pass') to('ready', str(d.text)); else to('working', str(d.text)); break;
      case 'ask': to('asking', str(d.question)); break;
      case 'giveup': to('failed', str(d.reason)); break;
      case 'answer': to('working', str(d.text)); break;
      case 'land': to('landed'); break;
      case 'abort': to('closed'); break;
      default: continue;
    }
    if (t.state !== 'submitted' && t.state !== 'ready') { t.heads = {}; t.bases = {}; t.submitAt = null; t.gated = false; }
  }
  return t;
}
