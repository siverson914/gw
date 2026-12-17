# Spec: how a task flows, and the verbs that move it

**Status:** phase 1 built (gw 0.3.0); phases 2 to 4 proposed. **Date:** 2026-12-16. Written against gw 0096b0a and Control 8b8765f.
Replaces the `gw report` / `gw wait` draft that came from the Frag lead.

## Why

On 2026-12-16 a builder in a Herdr tab finished at 3:42 pm and its lead did not notice for about
85 minutes. Control's agent already knew: its global Claude Code hooks recorded the Stop. Herdr
knew too. The lead used neither and read the screen with a script that matched the wrong text.

The gaps are not in what is known, but in how it is used:

1. Nothing tells **why** a session stopped. Finished, asking and giving up all look like a Stop.
2. A lead has no way to **block until something happens**, so it writes its own watcher.
3. `gw done` does the builder's half (gate) and the lead's half (merge and push) in one verb, so
   builders are told by CLAUDE.md text to run no gw at all. A rule in prose is not enforced.
4. gw's write guard is installed only in the workspace's `.claude/settings.json`. Builders start in
   `.worktrees/<id>/`, which has no `.claude` of its own, so the guard may never reach them.

## Principle

**Facts come from hooks and git, never from the agent's description of itself.** The agent is
asked for exactly one thing hooks cannot know: the outcome of its work, and only through a verb
that gw checks.

| What | Source | Deterministic? |
|---|---|---|
| working | hooks: SessionStart, UserPromptSubmit, PreToolUse | yes |
| blocked on a permission | hook: PermissionRequest | yes |
| stopped | hook: Stop | yes |
| gone | hook: SessionEnd, or the Herdr pane is gone | yes |
| finished | `gw submit`: clean tree, gate green, at a recorded HEAD | yes (checked) |
| asking | `gw ask "<question>"` | the question is the agent's; that it asked is a fact |
| failed | `gw fail "<reason>"` | the same |
| progress | hook: PostToolUse on the task list (n of m done) | yes, optional |

## The states a task goes through

A task is one gw session: one brief, one branch per changed repo. Its state is folded from
`.gw/events.jsonl`; nothing else stores it. The names on the right are Control's path stages, so
gw and Control use one vocabulary and Control stops inferring stages on its own.

| gw state | Means | Control stage | Who moves it next |
|---|---|---|---|
| `started` | session made, agent not running yet | working | gw (launch) |
| `working` | the agent is doing the work | working | agent |
| `asking` | stopped with a question | waiting | lead (or you, with no lead) |
| `blocked` | a permission prompt is open | waiting | lead or you |
| `stalled` | stopped with no outcome, or quiet past the limit | waiting | lead |
| `failed` | the agent says it cannot finish | waiting | lead: re-brief or abort |
| `submitted` | gate green at a recorded HEAD, tree clean | review | review bot |
| `ready` | review converged (or the project has no review pass) | ready | lead or bot |
| `landed` | squash-merged and pushed on every changed repo | landed | whoever deploys |
| `live` | prod reports a commit that contains it | live | nobody |
| `closed` | landed and the tab closed, or aborted | closed | |

## Verbs, and the transitions they make

| Verb | Run by | From | To | Checks and side effects |
|---|---|---|---|---|
| `gw start [--prompt] [--herdr]` | lead, person | | `started` (`working` once launched) | as now; writes the session's hooks (below) |
| `gw submit` | builder | `working` | `submitted` | commits pending work, merges origin/base in, runs the gate. Red gate: stays `working`, the failure is an event. Records each repo's HEAD and the gate result |
| `gw ask "<question>"` | builder | `working` | `asking` | the question goes in the event; ends the turn |
| `gw fail "<reason>"` | builder | `working` | `failed` | the reason goes in the event |
| `gw answer <id> "<text>"` | lead | `asking`, `failed`, `stalled` | `working` | delivers the text as the next prompt (Herdr pane, or Control's prompt), recorded as an event |
| `gw review <id> pass\|fail "<why>"` | review bot | `submitted` | `ready`, or `working` with the findings sent as an answer | Control's review passes become events here |
| `gw land [<id>]` | lead, bot | `ready` (or `submitted` with no review) | `landed` | reuses the submit's gate result when HEAD and origin/base have not moved; otherwise re-gates. One land at a time per workspace (a turn) |
| `gw done` | person working alone | `working` | `landed` | `submit` then `land`, as today's `done` |
| `gw abort <id>` | lead, person | any before `landed` | `closed` | as now |
| `gw wait [<id>...] --json [--timeout 30m]` | lead, bot | | | blocks until any watched task changes state, or the timeout. Returns id, state, text, and whether the submit is still current |
| `gw status`, `gw log`, `gw run` | anyone | | | as now; `status` shows each task's state |
| `gw preflight` | deployer | | | today's `gw ready`, renamed so "ready" means one thing (`ready` stays as an alias: Control's agent runs it) |

Automatic transitions, made by hooks or gw itself:

- a new commit (or any change) after `submitted` or `ready`: back to `working` (the submit is stale).
- PermissionRequest: `blocked`; the next tool use: `working`.
- Stop with no outcome for the current HEAD: sent back once (below); if it stops again: `stalled`.
- quiet past the limit (no hook event for 30 minutes while `working`): `stalled`.
- SessionEnd or the pane gone while `working`: `stalled`, reason "gone".
- prod reports a commit containing the land: `live` (Control's `just envs` check, sent to gw as an event).

## Hooks: how they reach every session

gw launches every builder, so it passes the hooks at launch with `claude --settings <file>`
(Gas Town does the same per role). The file lives in the session folder. Nothing depends on
Claude reading a parent folder's settings, and a person's own session outside gw is untouched.
Verify `--settings` merges with the user's settings rather than replacing them; if not, write
`.worktrees/<id>/.claude/settings.local.json` instead, as `seedMcpApproval` already does.

The hooks, one small script (`hooks/session.mjs`, plain JS like `guard.mjs`):

- **PreToolUse**: today's write guard, plus: in a builder session, refuse `gw land`, `gw abort`,
  `gw start` and `gw done`. This replaces the CLAUDE.md rule.
- **Stop**: if the session was started with a prompt and has no `submit`, `ask` or `fail` for its
  current HEAD, block the stop with "end with gw submit, gw ask or gw fail". Claude Code's
  `stop_hook_active` input means it sends back only once. A session a person started by hand is
  never nagged.
- **PermissionRequest, SessionEnd**: write the `blocked` and `gone` events.
- **UserPromptSubmit**: back to `working`.

Agents with no Stop hook (Codex): the two lines in `wrapPrompt`, and `stalled` from the quiet check.

## Acceptance criteria

`gw start --accept "<text>"` (criteria a reviewer judges) and `--accept-cmd "<command>"` (checks),
both repeatable, kept in the session's `.gw-session.json` and seeded into the prompt under
"done when". `gw submit` runs every check from the session folder after the gates; each must exit 0,
or nothing is submitted. A later phase can let a project name holdout checks (below).

## Built in phase 1, as specified, with these choices

- The builder's `gw fail` is logged as event `giveup`: `fail` already names a land that stopped.
- `gw land` is `gw done` under the lead's name; a person working alone keeps `/done`.
- `blocked` and `stalled` come from Herdr in phase 1 (`gw wait` asks `herdr agent get` for the
  session's pane: blocked, idle twice in a row with no outcome, or the pane gone). Hooks add them
  in phase 2 for agents outside Herdr.
- No land queue yet: lands already take each repo's land lock.

## Later: messages that wait for the agent

A lead's answer reaches the agent only through its Herdr pane today. Gas Town keeps messages for a
worker until it is ready to read them (injected at its next prompt). A per-session inbox that the
UserPromptSubmit or Stop hook reads would make `gw answer` work for agents outside Herdr and
for an agent that is mid-turn. Not planned yet.

## Borrowed from other factories

- **Gas Town** (Steve Yegge): `gt done` is a worker's single finishing verb that hands work to a
  separate merge queue (the Refinery), and a patrol (the Witness) flags stalled workers. Same
  split as `submit` / `land` / `stalled`. Also borrowed: hooks passed per role at launch, and a land
  queue. Not borrowed (yet): a Bors-style batching queue that bisects on red; worth it only when
  lands queue up.
- **StrongDM's factory**: scenarios kept where the builder cannot edit them, used like a holdout
  set, so a builder cannot make the gate pass by rewriting the test. Candidate for `submit`: a
  project may name a holdout gate that runs from origin/base's copy of the tests, not the branch's.

## Phases

1. Events and states: `submit`, `ask`, `fail`, `answer`, `wait`, `land`, the state fold in
   `gw status`, `done` as submit plus land, `ready` renamed. Fixes the 85-minute miss.
2. Hooks at launch: the guard and the Stop hook through `--settings`; the builder rule enforced.
3. Control reads states from gw's events instead of inferring stages; `review` verdicts as events;
   `live` sent back to gw.
4. Optional: holdout gate, batching land queue, progress from the task list.

## Open

- Can a Stop hook see the agent's own background commands? If not, a builder waiting on one ends
  up `stalled`, and `gw wait` says why.
- Quiet limit: 30 minutes, or per project in `gw.config.json`.
- Does `gw answer` go through Herdr directly, or through Control's prompt (which already records
  the driver as the lead)?
