/**
 * The squash commit's message when `gw done`/`gw land` gets no -m: the session's own
 * summary, in conventional-commit style. The summary is, first found:
 *
 *   1. the newest `gw submit --note` of the session (this machine's event log)
 *   2. --summary, what the caller knows of it (Udubu passes the builder's own note
 *      from any machine, else the first line of the builder's final report)
 *   3. the session's title (its `start` event)
 *   4. the session id
 *
 * The first line becomes the subject; any further lines of a note are the body. The
 * trailer (Gw-Session) is added by the commit itself, and nothing else is: no
 * attribution of any kind.
 */
import type { GwEvent } from './events.js';

const TYPED = /^(feat|fix|docs|test|tests|refactor|perf|build|ci|chore|style|revert)(\([^)]*\))?!?:\s*/i;
const SUBJECT_MAX = 100;

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The session's summary text (subject and optional body), before styling. */
export function sessionSummary(events: GwEvent[], session: string, given = ''): string {
  let note = '';
  let title = '';
  for (const e of events) {
    if (e.session !== session) continue;
    if (e.event === 'submit' && str(e.details?.note)) note = str(e.details.note);
    if (e.event === 'start' && str(e.details?.title)) title = str(e.details.title);
  }
  return note || given.trim() || title || session;
}

/** The conventional-commit type a plain summary reads as. */
function typeOf(s: string): string {
  const w = s.toLowerCase();
  if (/^(fix|fixe[sd]|fixing|repair|correct|stop|prevent|handle)\b/.test(w) || /\b(bug|crash|broken|regression)\b/.test(w)) return 'fix';
  if (/^(docs?|document|documented|readme)\b/.test(w)) return 'docs';
  if (/^(tests?|testing)\b/.test(w)) return 'test';
  if (/^(refactor|simplif|clean|tidy|remove[sd]?|drop|delete|rename|move[sd]?)/.test(w)) return 'refactor';
  if (/^(bump|update deps|upgrade)\b/.test(w)) return 'chore';
  return 'feat';
}

/** A summary as a conventional commit message: "type: subject" plus any body. */
export function conventional(summary: string): string {
  const lines = summary.replace(/\r/g, '').split('\n');
  let subject = (lines.shift() ?? '').trim().replace(/^[-*]\s+/, '').replace(/[.:;,\s]+$/, '');
  let body = lines.join('\n').trim();
  if (!subject) return body;
  const whole = subject;
  if (!TYPED.test(subject)) {
    const type = typeOf(subject);
    // Lower-case a leading capital of an ordinary word, not an acronym or a name (API, WT-12, iOS).
    if (/^[A-Z][a-z]/.test(subject)) subject = subject[0].toLowerCase() + subject.slice(1);
    subject = `${type}: ${subject}`;
  }
  if (subject.length > SUBJECT_MAX) {
    const cut = subject.slice(0, SUBJECT_MAX);
    subject = cut.slice(0, cut.lastIndexOf(' ') > 40 ? cut.lastIndexOf(' ') : SUBJECT_MAX).replace(/[.:;,\s]+$/, '');
    body = body ? `${whole}\n\n${body}` : whole; // the cut line, whole, opens the body
  }
  return body ? `${subject}\n\n${body}` : subject;
}
