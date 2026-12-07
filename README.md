# gw — Grove Workspace

**Give each task its own set of git worktrees — one per repo, branched together — so a coding agent can make one coherent change across several repos and land it everywhere with a single, can't-lose-work command.**

![node](https://img.shields.io/badge/node-%E2%89%A518-3c873a) ![license](https://img.shields.io/badge/license-MIT-blue) ![status](https://img.shields.io/badge/agents-Claude%20%2B%20Codex%20%2B%20Grok-f26522)

Coding agents are excellent inside one repo. Real changes span three — API + web + worker. The moment a task crosses repos you're back to juggling branches, keeping three checkouts in lockstep, and hoping you didn't land two of the three. `gw` removes that: every unit of work gets a parallel mirror of your workspace, with **every repo on a fresh branch off `origin/<base>`**. The agent edits across all of them in one session; `gw done` gates, squash-merges, and pushes only the repos that actually changed — atomically per repo, idempotent, and built so a failure can't strand your work.

```
gw install  →   wire the gw command into your shell (one time, idempotent)
gw init     →   detect repos, write config, install Claude commands + Codex skills
gw start    →   type a task; pick Claude, Codex, or Grok; launch it in generic git worktrees
/done       →   Claude: gate + squash-merge + push — only changed repos
$gw-done    →   Codex: the same shared landing workflow
gw ready    →   "is anything unlanded? safe to deploy?" — one verdict
```

Your live checkouts are **only ever merged into, never edited in place** — so several sessions run side by side without colliding.

---

## 60-second start

```bash
git clone https://github.com/siverson914/gw    # clone anywhere
cd gw && npm install
npm run gw install                              # appends `source <this-clone>/gw.sh` to your rc
exec $SHELL                                     # reload — then `gw doctor` to verify
```

`gw install` writes the **absolute path of this clone** into your `~/.bashrc` or `~/.zshrc` (idempotent; `--rc <file>` to target one, `--print` to just show the line). If that rc is a symlink from a shared dotfiles repo and a per-machine `~/.zshrc.local` / `~/.bashrc.local` exists, it writes there instead, so the machine-specific path never lands in shared dotfiles. `gw doctor` checks tools + shell wiring and tells you what's missing.

Point it at the directory that holds your repos as siblings:

```
~/Github/MyProject/
  server/   web/   cli/
```

```bash
cd ~/Github/MyProject
gw init          # autodetects repos, remotes, bases, deps & gates → gw.config.json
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
- **A real land workflow.** `done` runs each repo's gate, squash-merges to its base, and pushes — **all gates first, so one red gate lands nothing.** It lands in a throwaway worktree off `origin/<base>`, so a dirty checkout can't block it and a failed land strands nothing. It's idempotent: re-run and it picks up exactly what's left.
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

Run `gw done` directly (no agent) and it still builds a structured message from the branch's own commits rather than just the session id. Pass `-m` to override.

## Commands

| Command | What it does |
|---|---|
| `gw install [--rc <file>] [--print]` | Append `source <clone>/gw.sh` to your shell rc so the `gw` command exists in every shell. Idempotent; uses this clone's absolute path. Run once as `npm run gw install`. |
| `gw doctor` | Preflight: required tools, optional `claude`, `codex`, and `grok` launchers, shell wiring, and workspace discovery. |
| `gw init [--repo owner/name …] [--force]` | Detect sibling repos, write `gw.config.json`, and install Claude slash commands plus Codex skills. |
| `gw start [WT-id] [--no-continue] [--new]` | Branch every repo, open the prompt box with **Run with** rows (agent + model) and an **Effort** row (reasoning effort for the selected agent; `default` = provider default), and launch the selection. The choice is saved with the session, so resume uses the same agent, model, and effort. `--agent`/`--model`/`--effort` are available for scripts. |
| `gw done [--pr] [--no-check] [--quick\|--full] [-m msg]` | For every changed repo: commit, gate, squash-merge to its base, push. Untouched repos skipped; one red gate lands nothing. `--pr` opens a PR per repo instead. `--quick` runs each repo's lighter, diff-scoped `gateQuick` (falling back to the full `gate`, so never *less* safe); `--full` forces the full gate even where a repo sets `gateQuickDefault`. Without `-m`, the message is composed from the branch's own commits (the `/done` skill writes a richer one). |
| `gw done --show` | Read-only: print the net per-repo diff that would land (the session's own work, vs the merge base with `origin/<base>` — never other people's newer commits, inverted), staging/gating/merging nothing. Used by `/done` to compose the commit message before landing. |
| `gw start --herdr [--no-herdr]` | Inside [Herdr](https://herdr.dev): open the session in a new tab of the current Herdr workspace (label = session id, cwd = session dir) and launch the agent there with the same agent, model, effort, resume flags, and prompt as a normal start. Your pane keeps focus and your shell doesn't move. Prints the session id and tab id, tab-separated (with `--json`, the usual record plus `herdr: {workspace, tab, pane}`). Outside Herdr it fails rather than launching in place. `"herdr": true` in `gw.config.json` makes it the default inside Herdr; `--no-herdr` launches in place anyway. |
| `gw start --prompt "…" --name slug --json` | Scripted start for agents: no prompt box, no namer, no `cd`, no launch — prints `{id, dir, branch, repos[], agent, …}`. `--no-launch` alone prints just the dir. See [Driving gw from an agent](#driving-gw-from-an-agent). |
| `gw status [--json]` | One-glance cross-repo + worktree view: branch, uncommitted/untracked, ahead/behind. `--json` adds per-session unlanded work, idle time, and, for sessions opened with `--herdr`, the Herdr tab and pane and whether that pane is still open. |
| `gw ready [--json]` | The **done-done** check: no session holds unlanded work, every checkout sits exactly on `origin/<base>`. Exit 0 = a deploy ships exactly what landed. |
| `gw size [WT-id] [--json]` | How big a session's change is, per repo and in total: files, lines added and deleted (committed and uncommitted, new files included, vs the merge base), the top-level areas touched, and whether any test file changed. Read-only and offline. A fact, not a verdict: the caller decides what is too big. |
| `gw abort [WT-id] [--yes]` | Discard a session's branch work in every repo. Base branches are never touched. Agent wrappers use `--in-agent`, which refuses to discard unlanded work unless `--yes` is passed, so an agent can never silently destroy real work. |
| `gw prune [--older-than 2d] [--dry-run]` | Remove fully-landed, idle sessions. |
| `gw relink [WT-id\|--all]` | Re-sync a session's (or every session's) node_modules links with the canonical install, keeping its own workspace-scope links. Run after `npm install` in a canonical checkout; `done`, re-entering `start`, and `status` (when the canonical install changed) do it automatically. |
| `gw setup` | (Re)install Claude commands and Codex skills, refresh the gw guidance block in the workspace's `CLAUDE.md`/`AGENTS.md`, then sanity-check tools/repos. Run once per machine: the commands find the workspace from the worktree they run in, so one install serves every gw workspace on that machine. |
| `/done` or `$gw-done` | Agent-facing wrappers around the same `gw done` engine. Claude also gets `/abort`, `/donedone`, and `/gw-sessions`; Codex gets `$gw-abort`, `$gw-donedone`, and `$gw-sessions`. |

Legacy `WS-` session ids created before the `WT-` rename are still resolvable and landable.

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
- **Catches the "wrong copy" mistake.** If a repo's canonical checkout has uncommitted edits while its session worktree is clean, `gw done` warns loudly, so those edits won't silently get left behind. `gw setup` also installs a Claude Code `PreToolUse` write guard (`hooks/guard.mjs`, in the workspace's `.claude/settings.json`) that *blocks* Write/Edit on a canonical checkout and points at the same file in the open session; git-ignored files (like a linked `.env`) are allowed, and `GW_ALLOW_MAIN=1` bypasses it. The same hook blocks a Bash `npm install`/`npm ci` (and other node_modules-writing npm commands) inside a session worktree, whose node_modules are links into the canonical install; `npm install --package-lock-only` is allowed.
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
gw done WT-012-retry-fix --in-agent -m "fix(api): …"             # land by id, from the workspace root
gw abort WT-013 --in-agent                                       # refuses unlanded work without --yes
gw ready --json                                                  # {"ready": true, …}, exit 0 = safe to deploy
```

Agents learn this without being told: `gw init`/`gw setup` keep a short **gw guidance block** in the workspace root's `CLAUDE.md` and `AGENTS.md`, from [`templates/workspace-agents.md`](templates/workspace-agents.md). It explains what a session is, the "canonical checkouts are read-only" rule, and which of `/done`, `/abort`, `/gw-sessions`, `/donedone` to use when. The block sits between `<!-- gw:begin -->` / `<!-- gw:end -->` markers. Re-running `gw setup` refreshes it and leaves the rest of the file alone. Agents working on gw itself should read [`AGENTS.md`](AGENTS.md).

The installed command calls `src/gw.ts` by path rather than the `gw` shell function. `--prompt`/`--name` always create a **new** session, even from inside a worktree. `--json` output goes to stdout alone, and logs go to stderr.

To hand a session to a fresh, visible agent instead of working it yourself, run the start from inside Herdr with `--herdr`:

```bash
gw start --herdr --agent claude --prompt "$(cat brief.md)" --name retry-fix --json
# → {"id":"WT-012-retry-fix", …, "herdr":{"workspace":"w1","tab":"w1:t5","pane":"w1:p9"}}
```

The agent starts in a new, unfocused Herdr tab named after the session. The prompt goes over through a mode-600 file in the session dir (`.gw-launch`, removed once read), not typed into the pane, so multi-line text, quotes and `$` arrive intact. The only thing typed into the tab is `sh <gw>/gw-launch.sh <file>`, so the tab's shell doesn't need the `gw` function. gw types it only once the new shell has drawn its prompt and nothing from its rc is still running (it gives up waiting after 10s and sends it anyway, with a warning). `/gw-sessions` teaches agents this flow, including following the tab's agent with `herdr agent wait`/`read` on the returned pane id. Land or discard it later by id, as above. `herdr: true` in config never applies to `--json` or `--no-launch` starts, so orchestration scripts keep driving their own sessions unless they ask for a tab.

Without a terminal, the `gw` shell function never `cd`s or launches. It creates the worktrees and prints where they are, so an agent's persistent shell isn't moved into a new worktree. When sourced, `gw.sh` also exports `GW_HOME`. That keeps `gw` working in shells that rebuild functions from a snapshot, such as Claude Code's Bash tool. (`gw doctor` checks this. If it's missing, open a new shell and restart the agent.)

## Hooks: telling another tool what happened

Every executable file in `~/.local/share/gw/hooks/` (or `$GW_HOOKS_DIR`) runs on each session event, as `<hook> <event>` with one JSON object on stdin:

| Event | When | JSON (besides `event`, `at`, `workspace`, `root`) |
|---|---|---|
| `start` | a new session was created, before its agent launches | `id`, `title`, `dir`, `repos`, `agent` |
| `land` | `gw done` landed every changed repo and removed the session | `id`, `repos`, `pr` |
| `fail` | `gw done` stopped: a gate failed, a repo didn't land, ... | `id`, `error` |
| `abort` | `gw abort` discarded the session | `id` |

A hook gets 5 seconds and can't change what gw does: one that is missing, slow or fails is logged and ignored. The folder is per machine, not per workspace, so a tool installs its hook once (the Gipity Control agent does). Tests point `GW_HOOKS_DIR` at an empty folder.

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
  "gateLock": "workspace",                         // one gate at a time per "workspace" (default) or per "repo" (see below)
  "warnDirs": [],                                  // published-but-not-gw-managed dirs `ready` warns about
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
      "gateWide": ["npm", "run", "test:all"],      // optional broader gate for risky changes (see gateWideWhen)
      "gateWideWhen": ["db/migrations/**", "packages/shared/**"], // changed-file globs that select gateWide
      "gateWideTimeoutMs": 5400000,                // timeout for gateWide (default: the 25 min gate timeout)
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
- **`gateLock`**: by default only one gate runs at a time in the whole workspace, so concurrent suites can't starve a shared test DB. Set `"repo"` when the repos' gates don't share such a resource: a gate then waits only for another gate of the *same* repo, so a short gate in one repo isn't queued behind a long one in another. `--no-lock` skips either lock.
- **`gateQuick`**: an optional lighter, diff-scoped gate used under `gw done --quick`; without it, `--quick` runs the full `gate` (never *less* safe). Every gate — full or quick — is handed `GW_BASE` (the base ref) and `GW_CHANGED_FILES` (newline-separated paths changed on the branch), so a quick gate can run just the affected tests (e.g. `jest --changedSince=$GW_BASE`). A moved file is listed under both its old and its new path. `GW_GATE_QUICK` is `1` when `--quick` was asked for, so a repo with no `gateQuick` of its own can tell that another repo's gate in the same `done` is the light one.
- **`gateQuickDefault`**: set `true` to run `gateQuick` on *every* land without `--quick` (pass `--full` to force the complete gate anyway). Only safe where something downstream re-runs the full suite — e.g. a deploy that gates on tests. A repo that ships straight from a land with no later full run should leave this off so its full `gate` stays the pre-ship line.
- **`gateWide`** / **`gateWideWhen`**: when any changed file matches a `gateWideWhen` glob (`*` within a path segment, `**` any depth), gw runs `gateWide` instead of `gate`/`gateQuick`, even under `--quick` or `gateQuickDefault`. Use it for changes a diff-scoped run can't localize: migrations, a shared package, middleware. Keep the list to the truly risky paths: the wide gate holds the workspace gate lock for its whole run. `gateWideTimeoutMs` gives it a realistic timeout (a whole suite outlasts the 25 min default); `GW_GATE_TIMEOUT_MS` still overrides every gate.
- **`nmScope`**: set only for npm/yarn **workspace** monorepos where `node_modules/<scope>/*` symlinks back into the repo; gw rebuilds those links per-worktree so a worktree's edits to a local package are seen by its own tests. That farm is a snapshot, so gw re-syncs it with the canonical install (`gw relink`) on `gw done` before the gate, on re-entering a session, and from `gw status` whenever the canonical `node_modules/.package-lock.json` changed. Never run `npm install` inside a worktree (the write guard blocks it for Claude): install in the canonical checkout, then `gw relink --all`.

## Testing

`npm test` runs an end-to-end suite (`test/gw.test.ts`) that drives the **real CLI** against disposable fixture workspaces — local bare repos as origins, real worktrees, real pushes; nothing mocked. It pins the safety invariants (one red gate lands nothing; a tracked linkPath never lands as a deletion; a symlinked session path is never staged or destroyed through; abort can't silently discard unlanded work; gate timeouts are reported as timeouts). `GW_GATE_TIMEOUT_MS` exists so the timeout path is testable in milliseconds. Add a test whenever a new failure mode is discovered — that's the suite's whole job.

## Requirements

`git`, `gh` (for `--pr` and `init --repo`), `node` ≥ 18, and `tsx` (installed via `npm install`). Install `claude`, `codex`, or both depending on the menu choices you intend to use. The default namer uses Claude when available and safely falls back to a prompt-derived slug otherwise.

## License

MIT
