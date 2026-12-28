# gw — guide for agents working on this repo

## What gw is for

`gw` (Grove Workspace) gives each coding task its own **set of git worktrees, one per repo, all on one branch** (`gw/<WT-id>`), so an agent can make one coherent change across several repos. It then lands that change everywhere with a single safe command. A "workspace" is a directory holding sibling repos plus a `gw.config.json`. Sessions live under `<workspace>/.worktrees/<WT-id>/<repo>/`.

The lifecycle:

```
gw start   → branch every repo off origin/<base> into .worktrees/<id>/, launch an agent there
(work)     → edit across repos inside the session
gw done    → commit → merge origin/<base> in → run every changed repo's gate → squash-merge → push → remove worktrees
gw abort   → discard the session (base branches never touched)
gw ready   → "is anything unlanded, and does every checkout match origin?" (exit 0 = safe to deploy)
gw status  → every session, and this machine's turns
gw setup   → make gw work here (shell, workspace, commands, skills); safe to re-run
gw run     → wait for a turn on this machine (--alone / --shared, --use <resource>), run, give it up
gw log     → the workspace's history (starts, gates, turns, lands, failures, aborts) from <root>/.gw/events.jsonl
```

Eight commands: the seven agreed with Steve on 2026-12-15, and `log`, which he asked for on 2026-12-16. A new need goes into one of them as a flag before it becomes a ninth.

It has two audiences:
- **A human in a terminal.** `gw start` opens a prompt box, then cd's into the session and launches Claude, Codex, Grok, or agy.
- **An agent.** Inside a session it uses `/done` / `/abort`. From outside it manages sessions with `/gw-sessions`: `start --prompt … --name … --json`, `status --json`, `done <id> --in-agent`, `ready --json`. Inside Herdr it can also hand a session to its own agent in a new tab with `start --herdr`. See README → "Driving gw from an agent".

## Layout

| Path | Role |
|---|---|
| `gw.sh` | The `gw` shell function. It exists only because a child process can't `cd` your shell or hand it the terminal. It runs `src/gw.ts`, reads **one directive line** from the file `$GW_OUT` names (`CD` / `CD_AND_LAUNCH` / `NONE` + dir + base64 prompt + base64 launcher argv), and acts on it. It exports `GW_HOME` when sourced, which is required for shells rebuilt from a snapshot, such as Claude Code's Bash tool. |
| `gw-launch.sh` | Used only by `gw start --herdr`. The new Herdr tab runs `sh gw-launch.sh <session>/.gw-launch`, which decodes the staged launcher argv and prompt, deletes the file, and `exec`s the agent. This keeps the prompt out of `herdr pane run` and needs no `gw` function in the tab's shell. |
| `src/gw.ts` | Every subcommand: flag parsing, setup/start/done/abort/status/ready/run/log. |
| `src/lib/worktrees.ts` | git plumbing: session ids (`claimId`, claimed on origin as `refs/gw/ids/<N>`; `parseId`), worktree creation and removal, isolation checks, short locks, namer (`smartSlug`). |
| `src/lib/turns.ts` | The machine queue behind `gw run` and the gate: one JSON file per turn in `~/.local/share/gw/turns/`, the conflict rule, liveness by pid and start time, nesting through `GW_TURN`. |
| `src/lib/events.ts` | The workspace's event log (`<root>/.gw/events.jsonl`): the event shape, append (one line per event, rotated past 4 MB), read, and the readable line `gw log` prints. `record()` in gw.ts writes an event and runs the hooks with it. |
| `src/lib/stamps.ts` | Stamps (README "Stamps"): the tree of the files on disk, writing a stamp to `refs/gw/stamps/<tree>` and pushing it, reading one back from origin, and whether it counts. |
| `src/lib/prompt-box.ts` | The TTY prompt editor and agent/model/effort picker. |
| `src/config.ts` | Loads `gw.config.json` and holds the built-in agent presets (`DEFAULT_AGENTS`). |
| `commands/*.md` | Agent instructions. `gw setup` installs them to `~/.claude/commands/`, and as Codex/agy `SKILL.md`s, replacing `__GW_TSX__` / `__GW_TS__` with this machine's paths. They must never contain a workspace path, and must call gw as `env -u GW_ROOT … gw.ts` (a test enforces this). |
| `templates/workspace-agents.md` | The block `gw setup` keeps up to date between `<!-- gw:begin -->` / `<!-- gw:end -->` markers in a workspace's `CLAUDE.md` and `AGENTS.md`. |
| `test/gw.test.ts`, `test/safe-land.test.ts`, `test/fixture.ts` | End-to-end suite: the real CLI against throwaway workspaces with local bare-repo "origins". Nothing is mocked. |
| `scripts/model-check.ts` | Daily check (systemd timer `gw-model-check`) that alerts when a provider starts or stops serving a model. It never edits `DEFAULT_AGENTS`; update them by hand and log it in `docs/model-log.md`. |
| `docs/` | Postmortems. Read `postmortem-stale-deploy.md` before touching the post-land fast-forward. |

## Working on it

```bash
npm install
npm run typecheck      # tsc --noEmit
npm test               # full e2e suite, ~1 min
npm run gw -- <sub>    # run the CLI without the shell function (set GW_ROOT to a workspace)
```

- Add a test for every new flag and every newly discovered failure mode. That's the suite's job.
- stdout is reserved for command results (`--json` records, `--show` diffs, `status`/`ready` lines). Logs go to stderr via `log()`. Never print incidental output to stdout, or you break `--json` consumers.
- Every command must call `emit(...)` (usually `emit('NONE')`) or leave `$GW_OUT` empty. `gw.sh` treats an empty directive as a no-op.
- Unknown flags are a hard error. Add new flags to `Flags`, `parseFlags`, `HELP`, and the README command table.
- Changes land by committing straight to `main` and pushing. After changing `commands/` or `templates/`, run `gw setup` from a workspace so the installed copies update.

## Invariants — don't break these

These exist because each was violated once:
- **All gates run before any merge.** One red gate lands nothing.
- **Landing happens in a throwaway worktree off `origin/<base>`.** A dirty canonical checkout never blocks a land, and a failed land strands nothing. `done` is idempotent: re-running finishes what's left.
- **`done` removes a worktree only when it knows there is nothing in it to lose.** A failed `git add`, `git commit` or branch check stops and keeps the session; it must never read as "nothing to merge" (that deleted uncommitted edits once).
- **gw only stages, commits, or removes inside a real `gw/<id>` linked worktree** (`assertIsolatedSession`). It never works through a symlink into a canonical checkout.
- **`linkPaths` are never committed or deleted.** A tracked one would otherwise land as a deletion (the `.env` wipe).
- **`abort --in-agent` refuses to discard unlanded work without `--yes`.** Agents must ask the user first.
- **Canonical checkouts only ever move with `--ff-only`,** and gw warns loudly when one is left behind origin.
- **A turn is held exactly while its work runs.** Never a timer or a heartbeat: liveness is the gw pid or the job's process group, each checked against its start time. A nested request that its turn doesn't cover is refused, never queued behind its own parent.
- **Only a tree the gate ran on is pushed** (`--no-check`, `--no-sync` aside). When `origin/<base>` moved after the gate, gw merges and gates again; it never rebases past its gate.
- **The write guard is in every session folder's own `.claude/settings.local.json`.** Claude Code reads project settings only from the folder it starts in, never a parent, so the workspace's copy never reaches a session agent.
- **Every event goes to the log and to the hooks, and neither can fail a command.** A new kind of event is added to `EVENT_KINDS`, the README's event table and `describeEvent`.
- **A stamp counts only for the exact tree being landed.** The ref name, the stamp commit's tree and its JSON tree must all match the tree after the merge with origin/<base>, the result must be pass, and the command one the repo lists in `stamps`. Never a branch name or a commit id.
- **A squash commit carries exactly one trailer, `Gw-Session: <id>`,** and no other attribution.
- **A session number is claimed on origin before it is used** (a create-only push of `refs/gw/ids/<N>`, each claim its own commit), so two machines never hand out the same id. Offline, the id carries the machine's name instead; it never falls back to a bare local number.
- **The prompt is never `eval`'d.** It travels base64-encoded as one argv word. The launcher argv is newline-joined, because model names can contain spaces.
- **A scripted start (`--prompt`/`--name`) always creates a new session.** A non-TTY `gw.sh` never `cd`s or launches.
