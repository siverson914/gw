# gw — Grove Workspace

**Give each task its own set of git worktrees — one per repo, branched together — so a coding agent can make one coherent change across several repos and land it everywhere with a single, can't-lose-work command.**

![node](https://img.shields.io/badge/node-%E2%89%A518-3c873a) ![license](https://img.shields.io/badge/license-MIT-blue) ![status](https://img.shields.io/badge/agents-Claude%20%2B%20Codex%20%2B%20Grok-f26522)

Coding agents are excellent inside one repo. Real changes span three — API + web + worker. The moment a task crosses repos you're back to juggling branches, keeping three checkouts in lockstep, and hoping you didn't land two of the three. `gw` removes that: every unit of work gets a parallel mirror of your workspace, with **every repo on a fresh branch off `origin/<base>`**. The agent edits across all of them in one session; `gw done` gates, squash-merges, and pushes only the repos that actually changed — atomically per repo, idempotent, and built so a failure can't strand your work.

```
gw setup    →   wire the shell, make the workspace, install Claude commands + Codex skills
gw start    →   type a task; pick Claude, Codex, or Grok; launch it in generic git worktrees
/done       →   Claude: gate + squash-merge + push — only changed repos
$gw-done    →   Codex: the same shared landing workflow
gw ready    →   "is anything unlanded? safe to deploy?" — one verdict
gw run      →   wait for a turn on this machine, so a build never spoils a timing run
gw log      →   what happened here: sessions started, gates, turn waits, lands, failures
```

Your live checkouts are **only ever merged into, never edited in place** — so several sessions run side by side without colliding.

---

## 60-second start

```bash
git clone https://github.com/siverson914/gw    # clone anywhere
cd gw && npm install
npm run gw setup                                # checks tools, appends `source <this-clone>/gw.sh` to your rc
exec $SHELL                                     # reload
```

`gw setup` writes the **absolute path of this clone** into your `~/.bashrc` or `~/.zshrc` once (`--rc <file>` to target one). If that rc is a symlink from a shared dotfiles repo and a per-machine `~/.zshrc.local` / `~/.bashrc.local` exists, it writes there instead, so the machine-specific path never lands in shared dotfiles. `gw setup --check` reports tools, shell wiring and workspace, and changes nothing.

Point it at the directory that holds your repos as siblings:

```
~/Github/MyProject/
  server/   web/   cli/
```

```bash
cd ~/Github/MyProject
gw setup         # asks, then autodetects repos, remotes, bases, deps & gates → gw.config.json
gw start         # type your task → you're now in an isolated, multi-repo session
```

…the selected agent edits across all repos, runs tests, iterates, then:

```
/done            # Claude Code
$gw-done         # Codex (both invoke the same gw done implementation)
```

`gw status` shows where everything stands; `gw ready` tells you when it's safe to ship.

---

## Why gw

Worktree managers (grove, gwq, …) and agent-in-worktree runners stop at *"make a worktree, launch the agent."* `gw` adds the two halves they leave out:

- **One session spans many repos.** A coordinated change to API + client + worker is branched together and landed together — not three disconnected PRs you keep in lockstep by hand.
- **A real land workflow.** `done` runs each repo's gate, squash-merges to its base, and pushes — **all gates first, so one red gate lands nothing.** It lands in a throwaway worktree off `origin/<base>`, so a dirty checkout can't block it and a failed land strands nothing. It pushes only what the gate ran on: if someone else lands meanwhile, gw merges that in and gates again. It's idempotent: re-run and it picks up exactly what's left.
- **A deploy-readiness verdict.** `gw ready` answers the question you actually care about: *is anything, in any session, not yet landed — and do my checkouts match `origin`?*

## A day with gw

```text
gw start                         # "add per-clip view counts (api + web + worker)"
  → WT-007 across all three repos, agent launched in .worktrees/WT-007-per-clip-view-counts/
  …agent edits server/, web/, worker/ together, runs things, iterates…
/done
  [server]  gate: npm run test:fast … passed
  [web]     gate: npm run test:fast … passed
  [worker]  gate: pytest -q … passed
  merged + pushed: server, web, worker      # one coherent change, three repos, one step

# meanwhile a second session ran in parallel, in its own worktree set:
gw status                        # see every session + repo at a glance
gw ready                         # ✓ nothing unlanded anywhere — safe to deploy
```

Each session is named from your prompt (`WT-007-per-clip-view-counts`) and that name is set as the terminal tab title, so parallel sessions are tellable apart at a glance. Finishing a session resets the tab back to the project name.

## Commit messages that read well

`/done` composes a real squash message instead of a bare id. It shows you the net per-repo diff (`gw done --show`), then writes a Conventional-Commits message — a tight `type(scope): summary` subject that reads well in `git log --oneline`, and a body with the detail you get on open:

```
fix(server): debounce clip-count writes under burst load

- batch increments in a 250ms window instead of one write per view
- add a regression test for the burst path
Repos: server, worker
```

Run `gw done` or `gw land` without `-m` and the message is the session's own summary in conventional style (`feat: …`, `fix: …`): its newest `gw submit --note`, else `--summary <text>` (Udubu passes the builder's note from any machine, else the first line of its final report), else the session's title. Never a list of files. Pass `-m` to override.

Every squash commit ends with one trailer naming its session, and no other attribution:

```
Gw-Session: WT-071-retry-fix
```

so `git log --format='%(trailers:key=Gw-Session,valueonly)'` leads from any commit on `main` back to its session and its events in `gw log`.

## Commands

| Command | What it does |
|---|---|
| `gw setup [--check] [--yes] [--force] [--repo owner/name …] [--rc <file>]` | Everything that makes gw work, safe to re-run: checks the tools (required: node, a local tsx, git), wires `source <clone>/gw.sh` into your shell rc once, makes the workspace when there is none (detects sibling repos and writes `gw.config.json`; it asks first, `--yes` for scripts, `--repo` clones repos into it, `--force` remakes the config), installs the Claude slash commands and Codex/agy skills, the gw guidance block in the workspace's `CLAUDE.md`/`AGENTS.md`, the write guard, and a git [pre-push hook](#only-gw-moves-the-base-branch) in each repo. Bootstrap with `npm run gw setup`. `--check` only reports. |
| `gw setup --all` | Refreshes the guidance block, the write guard and the pre-push hooks in every workspace gw has used on this machine. The first two carry gw's install path, so run it after moving gw. gw records a workspace in `~/.local/share/gw/workspaces.json` (`GW_WORKSPACES_FILE` overrides) whenever it works in one, and `--all` drops a recorded one whose `gw.config.json` is gone. |
| `gw start [WT-id] [--no-continue] [--new]` | Branch every repo, open the prompt box with **Run with** rows (agent + model) and an **Effort** row (reasoning effort for the selected agent; `default` = provider default), and launch the selection. The choice is saved with the session, so resume uses the same agent, model, and effort. `--agent`/`--model`/`--effort` are available for scripts; `--permission-mode <mode>` sets claude's permission mode for this launch (replacing the launcher's). |
| `gw done [--pr] [--no-check] [--no-sync] [--quick\|--full] [--skip-quick-check "why"] [-m msg] [--news text] [--json]` | For every changed repo: commit, gate, squash-merge to its base, push. The gate takes a shared [turn on this machine](#machine-turns-gw-run), so it never starts beside an `--alone` job. Untouched repos skipped; one red gate lands nothing. If `origin/<base>` moves after the gate, so the squash would not be the tree it tested, nothing of that repo is pushed: gw merges it in and gates (or stamps) again, 3 rounds at most, then stops and keeps the session (`--no-check` and `--no-sync` land on whatever origin has; a `landHook`'s own files don't count as a change). `--pr` opens a PR per repo instead. `--quick` runs each repo's lighter, diff-scoped `gateQuick` (falling back to the full `gate`, so never *less* safe); `--full` forces the full gate even where a repo sets `gateQuickDefault`. A repo's [`quickCheck`](#config-gwconfigjson) runs on the merged result of every land, `--no-check` included; `--skip-quick-check "why"` is the way past a broken one, and the reason goes into the commit. Without `-m`, the message is the session's own summary in conventional style: its `gw submit` note, else `--summary`, else its title (the `/done` skill writes a richer one); every line of a `-m` is kept. `--news` is handed whole to the [`landHook`](#config-gwconfigjson), whose last line is the land's `version`; `--json` prints the land's record (`session`, `landed`, `version`, ...) on stdout. A session is removed only when it holds nothing newer than what was gated: edits or commits made while the gate or the land ran keep it, with a warning that lists them, and the next `gw done` lands them. With `--pr` the pushed branch is one commit with the message, so GitHub's squash button gets it too. A gate that stops because a tool is missing says which, and where to run `npm install`. |
| `gw done --show` | Read-only: print the net per-repo diff that would land (the session's own work, vs the merge base with `origin/<base>` - never other people's newer commits, inverted), staging/gating/merging nothing. Used by `/done` to compose the commit message before landing. |
| `gw start --herdr [--no-herdr]` | Inside [Herdr](https://herdr.dev): open the session in a new tab of the current Herdr workspace (label = session id, cwd = session dir) and launch the agent there with the same agent, model, effort, resume flags, and prompt as a normal start. Your pane keeps focus and your shell doesn't move. Prints the session id and tab id, tab-separated (with `--json`, the usual record plus `herdr: {workspace, tab, pane}`). Outside Herdr it fails rather than launching in place. `"herdr": true` in `gw.config.json` makes it the default inside Herdr; `--no-herdr` launches in place anyway. |
| `gw start --prompt "…" --name slug --json` | Scripted start for agents: no prompt box, no namer, no `cd`, no launch — prints `{id, dir, branch, repos[], agent, …}`. `--no-launch` alone prints just the dir. See [Driving gw from an agent](#driving-gw-from-an-agent). |
| `gw status [WT-id] [--json]` | Every session (or the one named): branch, uncommitted/untracked, ahead/behind, and its size per repo and in total (files, lines added and deleted vs the merge base, new files included, areas touched, whether a test file changed: a fact, not a verdict). Then this machine's turns. `--json` adds per-session unlanded work, idle time, `size`, and, for sessions opened with `--herdr`, the Herdr tab and pane and whether it is still open, plus `turns`. Re-links node_modules farms whose canonical install changed (a session named: all of its farms). Outside a workspace it shows the turns only. |
| `gw submit [--note text]` | Run by the agent in a session when it is finished: commit, merge `origin/<base>` in, run the gates and the task's checks, then record a `submit` (the heads it gated; a commit made while the gate ran refuses it) instead of landing, and push `gw/<id>` so another machine can land it (`gw land --fetch`). With nothing changed, `--note` is the result (an investigation, a question answered), and `gw land` then just closes the session. See [Tasks](#tasks-how-a-session-ends-and-who-lands-it). |
| `gw ask "<question>"`, `gw fail "<reason>"` | Run by the agent in a session: it stops with a question, or because it cannot finish. |
| `gw answer <WT-id> "<text>"` | The lead answers (or re-briefs): the text goes to the session's agent as its next prompt through its Herdr pane (`--no-deliver`: only record it). |
| `gw review <WT-id> pass\|fail ["<why>"]` | A review pass on a submitted task: `pass` makes it ready to land; `fail` sends the findings to its agent and puts it back to working. |
| `gw wait [WT-id…] [--timeout 30m] [--after time] [--json]` | Block until a watched task (default: every open session) changes state, or its agent stops without an outcome, is blocked, or loses its pane; or the timeout (at most 4h). |
| `gw land [WT-id] …` | The same as `gw done`, under the name the lead uses. It reuses the gate of a submit that is still current (same heads, nothing uncommitted, `origin/<base>` unmoved). |
| `gw land <WT-id> --fetch` | Land a session another machine pushed, on this one (the project's land machine). `gw submit` pushes `gw/<id>`; this fetches it into a session here (marked `.gw-fetched`; a retry resets it to the newest push, never a session of this machine's own), then lands it as above: merge `origin/<base>` in, stamp or gate, squash-merge, push, `postLand`. A conflict stops it, and its `fail` and `gate` events carry `fetched: true`, so Control sends them back to the builder. The pushed branch is deleted after any land. |
| `gw preflight [--json]` (or `gw ready`) | Safe to deploy? No session holds unlanded work, every checkout sits exactly on `origin/<base>` (fast-forwarded where it can be). Exit 0 = a deploy ships exactly what landed. It also removes sessions with nothing to land that have been idle 2 days (not one whose Herdr tab is open, nor the one it runs in), listed as `removed`. |
| `gw run [--alone\|--shared] [--use name]… [--why text] [--stamp] -- <cmd>` | Wait for a turn on this machine, run the command, give the turn up when it ends, crash included. See [Machine turns](#machine-turns-gw-run). `--stamp` records the result on the repo's tree, see [Stamps](#stamps-a-check-that-already-passed). |
| `gw log [--since 24h\|7d\|date] [--session WT-id] [--json]` | The workspace's history, newest last, from its [event log](#the-event-log-gw-log): sessions started, gates passed and failed (with how long they took), turns waited for and held, lands (repos, commits, the pushed sha), failed `done`s and aborts, each with its time and machine. `--session` takes the id or its short form (`WT-071`); `--json` prints the events as logged. |
| `gw --version` | gw's version (also in `gw status --json` as `gw.version`), so a tool that drives gw can tell when a machine's gw is too old. |
| `gw abort [WT-id] [--yes]` | Discard a session's work: its branch in every repo, and the files in its folder. Base branches are never touched. Agent wrappers use `--in-agent`, which refuses to discard unlanded work unless `--yes` is passed, so an agent can never silently destroy real work. |
| `/done` or `$gw-done` | Agent-facing wrappers around the same `gw done` engine. Claude also gets `/df` (done without the gate), `/abort`, `/ready`, and `/gw-sessions`; Codex gets `$gw-df`, `$gw-abort`, `$gw-ready`, and `$gw-sessions`. `gw setup` removes the retired `/donedone`. |

Legacy `WS-` session ids created before the `WT-` rename are still resolvable and landable.

### Session ids: one counter per project, on origin

Every machine that holds a project shares one count of session ids, so `WT-071` means one session wherever it started (the `Gw-Session` trailer depends on it). gw claims the number on origin of the workspace's first repo: `gw start` takes N = max(this machine's `<root>/.gw-seq`, the highest `refs/gw/ids/<N>` on origin) + 1 and creates `refs/gw/ids/<N>` with a create-only push (`git push --force-with-lease=refs/gw/ids/<N>: origin <commit>:refs/gw/ids/<N>`), which is refused when the ref exists. Refused, it reads the claimed numbers again and tries the next free one. Each claim points at its own tiny commit (the base's tree, with a message naming the machine), because git takes a push of the same commit to an existing ref as up to date and two machines would both get the number. Nothing on a branch changes; `git ls-remote origin 'refs/gw/ids/*'` lists every claim.

When origin can't be reached (no network, no remote), the id takes this machine's number and name, `WT-072-duck` (and `WT-072-duck-<slug>`), so it can never clash with another machine's `WT-072`. gw says so on stderr, and the `start` event carries `claimed: "offline"` and why. The worktrees then start from the `origin/<base>` last fetched; `gw done` merges the real one in before it lands.

The `gw start` picker gives each provider its own independently ordered row:

```text
Claude:  claude-fable-5-2 claude-opus-5-5 claude-sonnet-5-5   claude-haiku-5-5
Codex:   gpt-6.2-astra    gpt-6.2-sol       gpt-6-luna        gpt-6.1-terra
```

Left/right changes model within an agent and up/down switches agent rows. The
layout deliberately makes no cross-provider equivalence claim. Lists and defaults
remain configurable under `agents`.

## Safety — gw is built so you can't lose work

- **Failures never lose work.** Landing happens in a disposable worktree off `origin/<base>`: a dirty checkout can't block it, a failed land strands nothing, and `gw done` is idempotent — re-run and it finishes the rest.
- **Sessions are strictly isolated.** gw refuses to stage/commit/land in any path that isn't a genuine `gw/<id>` linked worktree, so edits can never hit a canonical checkout.
- **Nothing that holds work is removed.** `gw done`, `gw land`, `gw ready` and an agent's `gw abort` keep the session, and say what is in it, when it holds anything that did not land: edits or commits made since the gate, commits on the branch of a worktree whose folder is gone (`gw start <WT-id>` puts it back), edits to a file marked skip-worktree or assume-unchanged, or a file in the session's own folder outside every repo. git-ignored files are not work. Only `gw abort --yes`, or a yes at its question, throws work away. A git repo made inside a worktree is refused rather than landed as an empty link. `gw land --fetch` keeps commits made in the fetched session under `refs/gw/kept/<WT-id>/`.
- <a id="only-gw-moves-the-base-branch"></a>**Only gw moves the base branch.** `gw setup` puts a git pre-push hook in each canonical checkout (worktrees share it). It refuses a push to the base branch on origin that gw's own land did not make: "land it with land_task / gw land". Session branches, tags and every other ref pass. The base it guards is git config `gw.base`. A hook already there is kept as `gw-chained/pre-push` and still runs; a `core.hooksPath` outside the repo's git folder is never written to, and setup prints the line to add at the top of its hook instead. The write guard below refuses the same for agents before git runs, and also `git commit` and `git merge` on the base branch of a canonical checkout (`git merge --ff-only` and `git pull` pass). The guard only reads the command, and lets it run when it can't be sure; the git hook is the backstop. A gw older than 0.8.0 is refused by the hook too: update it. **A person who means it** runs `GW_ALLOW_MAIN=1 git push ...` in their own terminal; the guard refuses that from an agent.
- **Catches the "wrong copy" mistake.** If a repo's canonical checkout has uncommitted edits while its session worktree is clean, `gw done` warns loudly, so those edits won't silently get left behind. `gw setup` also installs a Claude Code `PreToolUse` write guard (`hooks/guard.mjs`, in the workspace's `.claude/settings.json`, and gw puts it in each session folder's own `.claude/settings.local.json` on start and resume, since Claude Code does not read a parent folder's settings) that *blocks* Write/Edit on a canonical checkout and points at the same file in the open session; git-ignored files (like a linked `.env`) are allowed, and `GW_ALLOW_MAIN=1` bypasses it. The same hook blocks a Bash `npm install`/`npm ci` (and other node_modules-writing npm commands) inside a session worktree, whose node_modules are links into the canonical install; `npm install --package-lock-only` is allowed.
- **Canonical checkouts advance — or say why they didn't.** After a land, gw fast-forwards each shared checkout to `origin/<base>` so the next `gw start` (and any deploy) sees fresh code. It tests **content-level** dirtiness (not just `git status`, which a mtime-only-touched file can trip), so a checkout doesn't get stuck behind origin; when it genuinely can't advance it warns that deploys from there would ship stale code. (See [docs/postmortem-stale-deploy.md](docs/postmortem-stale-deploy.md).)
- **`gw ready` only ever fast-forwards** (`--ff-only`) a clean checkout — it can never clobber local work.

## Worktrees are agent-independent

The directories under `.worktrees/` are ordinary linked Git worktrees. Claude and
Codex do not create or own them; `gw` creates them before launching either agent.
Both agents see the same sibling repos, `gw/<WT-id>` branches, Git history,
dependency links, and configured gates. You can close the agent and edit the
worktrees by hand without changing how the session lands.

Likewise, `/done` and `$gw-done` are thin agent-specific instruction layers. The
real implementation is `gw done`: it finds the current session, commits pending
changes, integrates the latest base, runs every changed repo's gate, squash-merges
and pushes, then removes the finished worktrees. Its behavior does not depend on
which agent authored the changes.

## Driving gw from an agent

`/done` and `/abort` are for an agent working *inside* a session. An agent can also run sessions from the *outside* — start several, do or delegate the work in each, and land or discard them, all from one conversation. The `/gw-sessions` command (`$gw-sessions` for Codex) teaches the agent this flow:

```bash
gw start --prompt "fix the retry bug" --name retry-fix --json   # → {"id":"WT-012-retry-fix","dir":…,"repos":[…]}
#   …edit files under dir by absolute path, or hand dir to a subagent…
gw status --json                                                 # per-session unlanded work, idle time
gw wait WT-012 --json --timeout 30m                              # returns when it submits, asks, fails or stalls
gw land WT-012-retry-fix --in-agent -m "fix(api): …"             # land by id, from the workspace root
gw abort WT-013 --in-agent                                       # refuses unlanded work without --yes
gw preflight --json                                              # {"ready": true, …}, exit 0 = safe to deploy
```

Agents learn this without being told: `gw setup` keeps a short **gw guidance block** in the workspace root's `CLAUDE.md` and `AGENTS.md`, from [`templates/workspace-agents.md`](templates/workspace-agents.md). It explains what a session is, the "canonical checkouts are read-only" rule, and which of `/done`, `/abort`, `/gw-sessions`, `/ready` to use when. The block sits between `<!-- gw:begin -->` / `<!-- gw:end -->` markers. Re-running `gw setup` refreshes it and leaves the rest of the file alone. Agents working on gw itself should read [`AGENTS.md`](AGENTS.md).

The installed command calls `src/gw.ts` by path rather than the `gw` shell function. `--prompt`/`--name` always create a **new** session, even from inside a worktree. `--json` output goes to stdout alone, and logs go to stderr.

To hand a session to a fresh, visible agent instead of working it yourself, run the start from inside Herdr with `--herdr`:

```bash
gw start --herdr --agent claude --prompt "$(cat brief.md)" --name retry-fix --json
# → {"id":"WT-012-retry-fix", …, "herdr":{"workspace":"w1","tab":"w1:t5","pane":"w1:p9"}}
```

The agent starts in a new, unfocused Herdr tab named after the session. The prompt goes over through a mode-600 file in the session dir (`.gw-launch`, removed once read), not typed into the pane, so multi-line text, quotes and `$` arrive intact. The only thing typed into the tab is `sh <gw>/gw-launch.sh <file>`, so the tab's shell doesn't need the `gw` function. gw types it only once the new shell has drawn its prompt and nothing from its rc is still running (it gives up waiting after 10s and sends it anyway, with a warning). `/gw-sessions` teaches agents this flow, including following the tab's agent with `herdr agent wait`/`read` on the returned pane id. Land or discard it later by id, as above. `herdr: true` in config never applies to `--json` or `--no-launch` starts, so orchestration scripts keep driving their own sessions unless they ask for a tab.

Without a terminal, the `gw` shell function never `cd`s or launches. It creates the worktrees and prints where they are, so an agent's persistent shell isn't moved into a new worktree. When sourced, `gw.sh` also exports `GW_HOME`. That keeps `gw` working in shells that rebuild functions from a snapshot, such as Claude Code's Bash tool. (`gw setup --check` checks this. If it's missing, open a new shell and restart the agent.)

## Tasks: how a session ends and who lands it

A session started with a task (`--prompt`) is a **task**, and it moves through states that gw folds from its [event log](#the-event-log-gw-log); nothing else stores them. The design is in [`docs/spec-task-flow.md`](docs/spec-task-flow.md).

| State | Means | Control stage | Next |
|---|---|---|---|
| `working` | the agent is on it | working | agent |
| `asking` | `gw ask`: it needs a decision | waiting | lead |
| `failed` | `gw fail`: it cannot finish | waiting | lead |
| `blocked`, `stalled` | its agent waits on a permission prompt, or stopped without saying (seen by `gw wait` through Herdr) | waiting | lead |
| `submitted` | `gw submit`: gate and checks green at the recorded heads | review | reviewer |
| `ready` | `gw review … pass` | ready | lead |
| `landed`, `closed` | landed, or aborted | landed, closed | |

The agent says only how it ended, through a verb gw checks: `gw submit` (it runs the gate, so "finished" is a fact), `gw ask`, `gw fail`. Every seeded prompt tells it so, with the task's acceptance criteria: `gw start --accept "<text>"` for criteria a reviewer judges, `--accept-cmd "<command>"` for checks `gw submit` runs from the session folder (each must exit 0). A change after a submit puts the task back to `working`. The lead follows with `gw wait`, answers with `gw answer`, and lands with `gw land`, which skips the gate when the submit is still current. `gw status` shows each session's state (`task` in `--json`).

## Machine turns: `gw run`

Several sessions on one machine share its cores and, often, one graphics card. Some work needs the machine to itself (a frame-time measurement), some is heavy but can share (builds, gates), some needs one device (the card). `gw run` is the one queue for that, per machine, with no fixed waits, no load-average guesses and no searching the process list:

```bash
gw run --alone --use card --why "frame times, seed 2" -- tools/bench.sh   # nothing else queued runs beside it
gw run --shared -- ./build.sh                                               # beside other shared turns (the default)
gw run --use card -- tools/screenshot.sh                                    # shared, but the card to itself
```

- **The rule.** Two turns conflict when either is `--alone`, or both `--use` the same name. A turn starts the moment no running turn conflicts with it and no earlier-queued conflicting turn is still waiting. So it never waits on work it doesn't conflict with, and an `--alone` turn is never starved by shared ones that arrive after it.
- **Release.** A turn is given up when its command ends, crash included. With no terminal (an agent's or a script's job), the command runs in its own process group and the turn stays held while any of it runs, even if `gw` itself is killed. Each pid is stored with its start time, so a reused pid never holds the queue. The next process that looks removes a dead turn: no heartbeats, no stale timers.
- **Nesting.** The command gets `GW_TURN`. A `gw run` (or a gate) inside it that asks for no more than its turn holds runs at once; one that asks for more (`--alone` inside a shared turn) is refused with a message, never left waiting on its own parent. Wrap heavy commands in a project's own scripts, so nobody has to remember to.
- **Gates.** `gw done`'s gate takes a shared turn holding `gate:<workspace>` (one gate per workspace at a time), or `gate:<workspace>/<repo>` with `"gateLock": "repo"`, or no gate resource with `"none"`. A land never starts in the middle of an `--alone` measurement.
- **Seeing it.** `gw status` lists running and waiting turns (who, what, why, for how long, waiting for which); `--json` gives them as `turns`. The queue lives in `~/.local/share/gw/turns/` (or `$GW_TURNS_DIR`): one JSON file per turn, plain to read for any tool. `v` is the version of the file's format, and reading the queue takes no lock and changes nothing (the Gipity Control agent shows it per machine). It works with no server and no network.
- **Limits.** Only work that goes through the queue is coordinated: a build started outside it can still spoil a measurement. An `--alone` turn waits for running shared turns to finish; it never stops them.

## Stamps: a check that already passed

A builder usually runs the project's check before it says it is finished. Without a record of that, `gw done` runs the same check again (minutes, and flaky on a loaded machine), or the land skips it with `--no-check` and leaves no record at all. A **stamp** is that record, kept in git, so the gate can trust it instead of re-running.

**What a stamp is.** A commit object whose tree is the exact tree that was checked, no parent, and a one-line JSON message, at the ref `refs/gw/stamps/<tree>`:

```json
{"v":1,"tree":"<tree sha>","result":"pass","machine":"gb10","at":"2026-12-20T21:40:00.000Z","cmd":"./frag check fast","duration_ms":412000}
```

It is pushed to origin, so a stamp made on one machine counts when the land runs on another, with nothing but git. Plain `git fetch` never pulls these refs; gw fetches only the one it needs. The newest stamp for a tree replaces the older one.

**Making one.** `gw run --stamp -- <check>` in the repo: it takes the tree of the files as they are on disk (committed or not, untracked files included, the repo's `linkPaths` left out), runs the check, and stamps `pass` (exit 0) or `fail`. If the files changed while the check ran, it writes no stamp. Any tool can write one with git alone, e.g. at the end of a check script:

```sh
idx=$(mktemp); cp "$(git rev-parse --git-path index)" "$idx"
tree=$(GIT_INDEX_FILE=$idx git add -A && GIT_INDEX_FILE=$idx git write-tree); rm -f "$idx"
msg=$(printf '{"v":1,"tree":"%s","result":"%s","machine":"%s","at":"%s","cmd":"%s"}' \
  "$tree" pass "$(hostname -s)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "./frag check fast")
c=$(GIT_AUTHOR_NAME=gw GIT_AUTHOR_EMAIL=gw@localhost GIT_COMMITTER_NAME=gw GIT_COMMITTER_EMAIL=gw@localhost \
  git commit-tree "$tree" -m "$msg")
git update-ref "refs/gw/stamps/$tree" "$c" && git push -q origin "+refs/gw/stamps/$tree"
```

Take the tree **before** the check runs, and write the stamp only if the tree is the same afterwards.

**How the gate uses it.** A repo opts in with `"stamps"`: the commands whose stamp counts (compared with spaces collapsed). For each changed repo, `gw done` (and `gw submit`) commits, merges `origin/<base>` in, then:
1. A passing stamp of an accepted command on the exact tree being landed: the gate is not run. The land's event says `"gate": "stamped"` with the stamp's machine and time, and `gw log` and Control show it.
2. Else, if the branch's own tree (before the merge) has such a stamp but the merge changed the tree: it runs `stampRecheck` if the repo has one, else the gate.
3. Else: the gate, as always.

Files made at land time (a version number) belong in the repo's `landHook`, not in a commit on the branch: that commit would change the tree, and the stamp would no longer count.

A failing stamp, one of another command, or one whose ref, commit tree and JSON tree don't all agree never counts. A branch name never enters into it. A land whose every repo is stamped, with no session gate or task check to run, takes no turn on the machine, so it doesn't wait behind an `--alone` job.

## The event log: `gw log`

gw keeps the workspace's history in `<root>/.gw/events.jsonl`: one JSON line per event, appended and never rewritten. Past 4 MB it moves to `events.1.jsonl` (one old file is kept), so it stays small. The root is not a git repo, so the log is never committed.

```json
{"v":1,"uid":"9f2c41d07a3be815","at":"2026-12-16T21:40:12.511Z","machine":"omarchy","workspace":"Udubu","session":"WT-071-retry-fix","event":"gate","details":{"repo":"server","gate":"gate","cmd":"npm run test:fast","ok":false,"exit":1,"timed_out":false,"duration_ms":48210}}
```

| Event | When | `details` |
|---|---|---|
| `start` | a new session was created, before its agent launches | `title`, `dir`, `repos`, `agent`, `model`, `launch` |
| `gate` | one gate of `gw done` ran (also the session gate) | `repo`, `gate` (gate, quick gate, stamp recheck, session gate, quick check, check, or stamp: a stamp stood in, with `tree`, `machine`, `stamped_at`), `cmd`, `ok`, `exit`, `timed_out`, `duration_ms` |
| `turn` | a turn on this machine (`gw run` in the workspace, or a gate) | `action`: `waited` (the first time it has to wait, with `behind`), `held` (with `turn`, `waited_ms`), `released` (with `held_ms`, and `exit` for `gw run`); plus `mode`, `uses`, `cmd`, `why` |
| `land` | `gw done` landed every changed repo and removed the session | `repos` (names), `landed`: per repo `sha`, `commits`, `files`, `added`, `deleted`; `pr`, `gate` (passed, stamped, quick: only the quickCheck ran, or skipped), `quick_check` per repo, `quick_check_skipped` (the reason), `stamps` (per stamped repo: `repo`, `tree`, `machine`, `at`, `cmd`), `duration_ms` |
| `fail` | `gw done` stopped: a gate failed, a repo didn't land, ... | `error` |
| `abort` | `gw abort` discarded the session | `unlanded` |

`session` is null for a `gw run` that is in the workspace but not in a session. A `gw run` outside any workspace logs nothing. Writing the log never fails a command.

## Hooks: telling another tool what happened

Every executable file in `~/.local/share/gw/hooks/` (or `$GW_HOOKS_DIR`) runs on **every** event in the log above, as `<hook> <event>` with one JSON object on stdin: the event record (`v`, `uid`, `at`, `machine`, `workspace`, `session`, `event`, `details`), plus `root` (the workspace folder), plus, for hooks written before the log, `id` (the session) and the details again at the top level.

A hook gets 5 seconds and can't change what gw does: one that is missing, slow or fails is logged and ignored. The folder is per machine, not per workspace, so a tool installs its hook once (the Gipity Control agent does, and forwards every event to its server). Tests point `GW_HOOKS_DIR` at an empty folder.

## How launching works (the one bit of plumbing)

A script can't change your shell's directory or hand the terminal to an interactive agent — only the shell can (this is why `nvm`, `zoxide`, `direnv` are shell functions). So `gw` is a tiny shell function (`gw.sh`) that calls the real logic in `src/gw.ts`; the script does every git/gh/gate operation, then writes one directive line ("cd here", or "cd here and launch the agent with this prompt") to a temp file the function reads and acts on. Your typed prompt rides base64-encoded so quotes/`$`/`!`/backticks survive untouched, and it's never `eval`'d.

It keeps one worktree set per session under `<root>/.worktrees/<WT-id>/<repo>` — a mirror of your real root, so every repo sits side-by-side.

## Config (`gw.config.json`)

```jsonc
{
  "base": "main",                                  // default integration branch
  "defaultAgent": "claude",                        // initially selected in the Run with menu
  "agents": {
    "claude": {
      "launcher": "claude --permission-mode auto",
      "resumeLauncher": "claude --permission-mode auto --continue",
      "models": ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
      "defaultModel": "claude-sonnet-5-5"
    },
    "codex": {
      "launcher": "codex --ask-for-approval never --sandbox danger-full-access",
      "resumeLauncher": "codex resume --last --ask-for-approval never --sandbox danger-full-access",
      "models": ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-6.1-terra"],
      "defaultModel": "gpt-6.2-sol"
    }
  },
  "namer": "claude --model claude-haiku-5-5",      // titles each session from its prompt (fallback: plain slug)
  "brandColor": "#f26522",                         // banner + prompt-box accent
  "docker": false,                                 // write .dockerignore into session dirs (linked deps stay out of build contexts)
  "herdr": false,                                  // inside Herdr, `gw start` opens each session in a new Herdr tab (as --herdr)
  "sessionGate": null,                             // optional cross-repo check (see below)
  "gateLock": "workspace",                         // the gate holds "workspace" (default), "repo" or "none" in the machine queue (see below)
  "warnDirs": [],                                  // published-but-not-gw-managed dirs `ready` warns about
  "postLand": "",                                  // run after every land that pushed (a release); see below
  "repos": [
    {
      "key": "server",                             // worktree subdir + display name
      "dir": "server",                             // relative to the workspace root (or absolute)
      "slug": "siverson914/MyServer",              // owner/repo, for `gh` (PRs)
      "base": "main",
      "linkPaths": ["node_modules", ".env"],       // gitignored deps/env symlinked into each worktree
      "copyPaths": [],                             // gitignored files a docker build needs as REAL files
      "gate": ["npm", "run", "test:fast"],         // fast pre-merge check; null = none
      "gateQuick": ["npm", "run", "test:changed"], // optional lighter gate for `gw done --quick`; null = fall back to gate
      "gateQuickDefault": true,                    // run gateQuick by default (no --quick); --full forces the full gate
      "stamps": ["npm run test:fast"],             // commands whose passing stamp on the landed tree replaces the gate
      "stampRecheck": ["npm", "run", "test:smoke"],// run instead of the gate when main's merge changed a stamped tree
      "landHook": ["./scripts/bump-version"],      // writes files (a version) into the land commit, after the gate
      "quickCheck": ["npm", "run", "lint:rules"],  // 60 seconds at most, on the merged result, right before every push
      "nmScope": "@myproject"                      // npm workspace scope needing a per-worktree node_modules farm
    }
  ]
}
```

Existing configs using top-level `launcher` and `resumeArgs` remain valid. Those
fields are treated as Claude overrides and the built-in Codex option is added
automatically. Each session saves its selection in
`.worktrees/<WT-id>/.gw-agent.json`, so resume does not switch providers.

- **`linkPaths`** are symlinked into every worktree so gates can run without re-installing deps. **They must stay gitignored** — gw will never commit *or delete* a linkPath, and warns if one is tracked (a `.env` belongs here, never in git).
- **`sessionGate`**: `{ "repo": "server", "commands": [["npx","tsx","scripts/build-docs.ts","--check"]] }` — runs from that repo's worktree to catch cross-repo drift (e.g. a generated file) a per-repo gate would miss. Skipped when that repo itself changed (its own gate covers it).
- **`gateLock`**: every gate takes a shared turn on the machine (see [Machine turns](#machine-turns-gw-run)). By default it also holds the workspace's gate, so only one gate runs at a time in the whole workspace and concurrent suites can't starve a shared test DB. Set `"repo"` when the repos' gates don't share such a resource: a gate then waits only for another gate of the *same* repo. `"none"` holds no gate resource at all.
- **`gateQuick`**: an optional lighter, diff-scoped gate used under `gw done --quick`; without it, `--quick` runs the full `gate` (never *less* safe). Every gate — full or quick — is handed `GW_BASE` (the base ref) and `GW_CHANGED_FILES` (newline-separated paths changed on the branch; `.` when the list is over 100 KB), so a quick gate can run just the affected tests (e.g. `jest --changedSince=$GW_BASE`). A moved file is listed under both its old and its new path. `GW_GATE_QUICK` is `1` when `--quick` was asked for, so a repo with no `gateQuick` of its own can tell that another repo's gate in the same `done` is the light one.
- **`gateQuickDefault`**: set `true` to run `gateQuick` on *every* land without `--quick` (pass `--full` to force the complete gate anyway). Only safe where something downstream re-runs the full suite — e.g. a deploy that gates on tests. A repo that ships straight from a land with no later full run should leave this off so its full `gate` stays the pre-ship line.
- **`postLand`**: a shell command (`bash -lc`, from the workspace root) run after every land that pushed, with `GW_SESSION` and `GW_LANDED` (the repos) set: a release, a deploy. The land stands either way; a failure prints `landed <id>, but postLand failed` and exits non-zero. `gw.config.json` is per machine, so set it only on the machine that should release.
- **`stamps`** / **`stampRecheck`**: see [Stamps](#stamps-a-check-that-already-passed). Without `stamps`, a repo always runs its gate.
- **`landHook`**: a command gw runs while it lands the repo, in its own throwaway checkout: after it squash-merges the branch onto `origin/<base>` and before it commits. Whatever files the hook writes or changes go into the same land commit. Use it for files made at land time, such as a version number, instead of committing them onto the branch first: a commit on the branch changes its tree, so a stamp of the branch would no longer count and the full gate would run. It runs after the gate, never in `gw submit` or `--pr`, with `GW_SESSION`, `GW_BASE` (`origin/<base>`), `GW_BRANCH` and `GW_NEWS` (the `--news` text, empty without it) set, and has 5 minutes. The last line it prints is recorded as the land's `version`, so end with the bare version number. The checkout has no linked `node_modules` or `.env`, so keep it to git and shell. It fails the land, with nothing pushed, if it exits non-zero. If `<base>` moves before the push, gw builds the land again on the new `<base>` and runs the hook again (no rebase), so a version it works out is never stale.
- **`quickCheck`**: a command that runs on exactly what is about to be pushed: the squash-merge on the newest `origin/<base>`, `landHook`'s files included, in gw's throwaway checkout. It runs on every land, also with `--no-check` or a stamp, so two branches that each pass alone cannot break `<base>` together unseen. It has 60 seconds and fails the land at the limit, with nothing pushed and the last 20 lines shown. The checkout has no `node_modules` or build output, so give it something that reads the source; files it writes never land. After a lost push race it runs again while this repo's other lands wait for it: a rules check, a parse, a compile check with no cache. When the check itself is broken, `--skip-quick-check "why"` lands without it and writes `Quick-Check-Skipped: why` into the commit.
- **`quietWhile`** (top level): program names, such as `["game.exe"]`. gw does nothing with it; the Udubu agent holds back on a machine while one of them runs.
- **`nmScope`**: set only for npm/yarn **workspace** monorepos where `node_modules/<scope>/*` symlinks back into the repo; gw rebuilds those links per-worktree so a worktree's edits to a local package are seen by its own tests. That farm is a snapshot, so gw re-syncs it with the canonical install (`gw relink`) on `gw done` before the gate, on re-entering a session, and from `gw status` whenever the canonical `node_modules/.package-lock.json` changed. Never run `npm install` inside a worktree (the write guard blocks it for Claude): install in the canonical checkout, then `gw relink --all`.

## Testing

`npm test` runs an end-to-end suite (`test/gw.test.ts`, `test/safe-land.test.ts`, `test/held-work.test.ts`) that drives the **real CLI** against disposable fixture workspaces: local bare repos as origins, real worktrees, real pushes; nothing mocked. It pins the safety invariants (one red gate lands nothing; a tracked linkPath never lands as a deletion; a symlinked session path is never staged or destroyed through; abort can't silently discard unlanded work; gate timeouts are reported as timeouts). `GW_GATE_TIMEOUT_MS` exists so the timeout path is testable in milliseconds. Add a test whenever a new failure mode is discovered — that's the suite's whole job.

## Requirements

`git`, `gh` (for `--pr` and `init --repo`), `node` ≥ 18, and `tsx` (installed via `npm install`). Install `claude`, `codex`, or both depending on the menu choices you intend to use. The default namer uses Claude when available and safely falls back to a prompt-derived slug otherwise.

## License

MIT
