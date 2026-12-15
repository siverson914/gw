/**
 * gw — Grove Workspace: parallel, isolated agent work-sessions across many git repos,
 * with a safe one-shot land and a deploy-readiness check.
 *
 * Subcommands, all driven by the `gw()` shell function in gw.sh (which does the
 * things a child process can't: cd the shell and launch the interactive agent). This
 * script does ALL the git/gh/gate work and writes ONE directive line to the file
 * named by $GW_OUT for the shell to act on.
 *
 *   gw install          wire the `gw` shell function into your rc (~/.bashrc or
 *                       ~/.zshrc), idempotently — the one first-run step a child
 *                       process can't do for you. Run once as `npm run gw install`.
 *   gw doctor           preflight: git/gh/node/tsx/Claude/Codex/Grok + whether the shell is
 *                       wired up + whether you're in a workspace. Run this first.
 *   gw init             scaffold a workspace: detect sibling repos (or clone the
 *                       ones named with --repo), write gw.config.json, install the
 *                       Claude commands and Codex skills.
 *   gw start [prompt]   put EVERY repo on a fresh `gw/<name>` branch off origin/<base>,
 *                       then the shell cd's into <root>/.worktrees/<id> and launches
 *                       the configured agent — so every repo sits side-by-side and you
 *                       edit any of them in one session. On a TTY the prompt box carries
 *                       a Run-with row under it (write prompt -> pick agent/model -> Go),
 *                       opening on the last selection used.
 *                       Resuming (an explicit session-id, or
 *                       a bare `gw start` from inside a session worktree) re-enters that
 *                       session and CONTINUES the prior agent conversation by default
 *                       (--no-continue for a clean one; --new forces a brand-new session).
 *                       Agents/scripts: --prompt <text> --name <slug> --json creates a NEW
 *                       session with no cd and no launch, printing a JSON record.
 *                       --herdr (inside Herdr) opens the session in a new Herdr tab
 *                       and launches the agent there; the caller's pane keeps focus.
 *   gw done   [--pr]    for EVERY repo you actually changed: merge origin/<base> in
 *                       (so the gate sees the integrated result, not the stale branch;
 *                       --no-sync opts out) -> gate -> squash-merge to <base> + push
 *                       (default), or push a branch + open a PR (--pr). Untouched repos
 *                       are skipped. All gates run before any merge, so one red gate
 *                       lands nothing. Only one gate runs at a time per workspace (a
 *                       lock serializes concurrent `gw done`s so their suites don't
 *                       starve shared test resources); --no-lock opts out, and
 *                       "gateLock": "repo" in gw.config.json makes it one gate at a
 *                       time per REPO instead.
 *   gw abort            discard every repo's branch work; <base> is never touched.
 *   gw status [--json]  one-glance check of EVERY repo + worktree: branch,
 *                       uncommitted/untracked, ahead/behind upstream.
 *   gw ready [--json]   the "done-done" check: verifies NO session still holds unlanded
 *                       work, fast-forwards each canonical checkout to origin/<base>
 *                       (--ff-only), prints a READY / NOT-ready verdict. Exit 0 = safe
 *                       to deploy.
 *   gw prune            remove fully-landed, idle sessions (nothing a /done would land).
 *   gw relink [id|--all] re-sync a session's node_modules farm with the canonical install
 *                       (done/start/status also do it), so deps landed elsewhere show up.
 *                       --older-than <dur>, --dry-run, --yes.
 *   gw setup            (re)install Claude commands + Codex skills, refresh the gw guidance
 *                       block in the workspace's CLAUDE.md/AGENTS.md, and check tools/repos.
 *
 * Config (gw.config.json at the workspace root) defines the repos, per-repo gates,
 * base branch, launcher, namer, brand color, and optional session gate / warn dirs.
 * See config.ts. GW_ROOT overrides discovery; GW_BASE overrides the integration
 * branch (tests run against a disposable branch); GW_OUT names the directive file.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  setWorkspace,
  run, git, gitOut, slugify, smartSlug, allocateId, parseId,
  ensureSession, removeSession, listSessions, resolveSessionFromCwd,
  assertIsolatedSession, isSessionWorktree, type RepoKey, type RunResult,
  sessionDir, sessionRepoDir, withRepoLandLock, withGateLock, stagedLinkPaths,
  landTmpRoot, landTmpDir, sweepLandTmp, activityLabel, toolchainArgv,
  relinkSession, matchingFiles, type RelinkReport,
} from './lib/worktrees.js';
import { promptBox } from './lib/prompt-box.js';
import {
  loadWorkspace, hexAnsi, CONFIG_NAME,
  DEFAULT_LAUNCHER, DEFAULT_NAMER, DEFAULT_BRAND,
  type Workspace, type RawConfig, type RepoCfg, type AgentCfg,
} from './config.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url)); // .../gw/src
const GW_HOME = path.resolve(SCRIPT_DIR, '..');                  // the gw install root

// ── built-in agent options ───────────────────────────────────────────────────
// config.ts's DEFAULT_AGENTS (launcher/resume/model presets) is the one table
// for what `gw start`'s Run-with picker offers. This is its thin companion:
// what gw's OWN tooling (doctor/setup) needs to know per agent — the binary to
// probe for, and, for tools that install gw's landing workflow as a SKILL.md
// rather than a Claude-style slash command, where that skill root lives.
// Claude gets slash commands (installed separately in cmdSetup, below); Codex
// and Antigravity get skills. Adding a built-in agent option = one entry here
// (+ one in DEFAULT_AGENTS for its launch/resume/model presets). gw stays
// standalone — no cross-repo imports, just a plain local array.
interface AgentTool { key: string; binary: string; doctorNote: string; skillsRoot?: () => string; }
const AGENT_TABLE: AgentTool[] = [
  { key: 'claude', binary: 'claude', doctorNote: 'Claude Code agent option' },
  {
    key: 'codex', binary: 'codex', doctorNote: 'Codex agent option',
    skillsRoot: () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'skills'),
  },
  { key: 'grok', binary: 'grok', doctorNote: 'Grok agent option' },
  {
    key: 'agy', binary: 'agy', doctorNote: 'Antigravity CLI agent option',
    // agy reads global skills from ~/.gemini/config/skills/<name>/SKILL.md
    // (its "customization root" — see agy's own agy-customizations skill docs).
    skillsRoot: () => path.join(os.homedir(), '.gemini', 'config', 'skills'),
  },
];

// ── workspace binding ── set once at startup (after loadWorkspace), so the rest of
// this file reads paths/repos from module locals exactly like the original did.
let WS: Workspace;
let REPO_ROOT: string;
let REPOS: Record<string, RepoCfg>;
let REPO_KEYS: string[];
let WORKTREES_DIR: string;
let ORANGE = hexAnsi(DEFAULT_BRAND);

function bind(w: Workspace): void {
  // GW_BASE overrides every repo's integration branch (tests run the whole loop
  // against a disposable sandbox branch). Per-repo bases otherwise come from config.
  if (process.env.GW_BASE) { w.base = process.env.GW_BASE; for (const k of w.repoKeys) w.repos[k].base = process.env.GW_BASE; }
  WS = w; REPO_ROOT = w.root; REPOS = w.repos; REPO_KEYS = w.repoKeys;
  WORKTREES_DIR = path.join(w.root, '.worktrees');
  ORANGE = hexAnsi(w.brandColor);
  setWorkspace(w);
}

function log(s: string): void { process.stderr.write(`gw: ${s}\n`); }
function die(msg: string): never {
  process.stderr.write(`gw: ${msg}\n`);
  if (landing) { const id = landing; landing = null; fireHook('fail', { id, error: msg }); }
  process.exit(1);
}

// ── hooks ── every executable in the hooks dir runs on a session event, so a tool
// watching sessions (the Gipity Control agent) hears at once instead of polling:
//   start  a new session was created (before its agent launches)
//   land   `gw done` landed every changed repo and removed the session
//   fail   `gw done` stopped (a gate failed, a repo didn't land, ...)
//   abort  `gw abort` discarded the session
// Each runs as `<hook> <event>` with one JSON object on stdin, at most 5 s, and can
// never change what gw does: a missing, slow or failing hook is logged and ignored.
// The dir is per machine, not per workspace: GW_HOOKS_DIR, else ~/.local/share/gw/hooks.
let landing: string | null = null; // the session `gw done` is landing, for a `fail` hook
function hooksDir(): string { return process.env.GW_HOOKS_DIR || path.join(os.homedir(), '.local', 'share', 'gw', 'hooks'); }
function fireHook(event: 'start' | 'land' | 'fail' | 'abort', data: Record<string, unknown>): void {
  let names: string[];
  try { names = fs.readdirSync(hooksDir()).sort(); } catch { return; }
  const input = JSON.stringify({ event, at: new Date().toISOString(), workspace: path.basename(REPO_ROOT ?? ''), root: REPO_ROOT ?? null, ...data });
  for (const name of names) {
    const file = path.join(hooksDir(), name);
    try { const st = fs.statSync(file); if (!st.isFile() || !(st.mode & 0o111)) continue; } catch { continue; }
    const r = spawnSync(file, [event], { input, timeout: 5000, stdio: ['pipe', 'ignore', 'pipe'], encoding: 'utf8' });
    if (r.error || r.status !== 0) log(`hook ${name} (${event}) failed: ${r.error ? r.error.message : `exit ${r.status}`}${r.stderr ? `: ${r.stderr.trim().slice(0, 200)}` : ''}`);
  }
}

// ── pretty output ── color only on a real TTY, so piped/CI output stays clean.
const TTY = process.stderr.isTTY;
const orange = (s: string): string => (TTY ? `${ORANGE}${s}\x1b[0m` : s);
const GW_BANNER = [
  '  ██████╗ ██╗    ██╗',
  ' ██╔════╝ ██║    ██║',
  ' ██║  ███╗██║ █╗ ██║',
  ' ██║   ██║██║███╗██║',
  ' ╚██████╔╝╚███╔███╔╝',
  '  ╚═════╝  ╚══╝╚══╝ ',
].join('\n');
function banner(): void { if (TTY) process.stderr.write(`\n${orange(GW_BANNER)}\n\n`); }

// The ONE machine-readable line the shell wrapper reads (from $GW_OUT, never stdout —
// so git/gh noise can't be mistaken for a directive). For CD_AND_LAUNCH the launcher
// argv (b64) and prompt (b64) ride along so the shell can cd + exec the agent.
function emit(kind: 'CD' | 'CD_AND_LAUNCH' | 'NONE', dir = '', b64prompt = '', b64launcher = ''): void {
  const out = process.env.GW_OUT;
  if (out) fs.writeFileSync(out, [kind, dir, b64prompt, b64launcher].join('\t') + '\n');
}
const b64 = (s: string): string => Buffer.from(s, 'utf-8').toString('base64');

// Prepend a short preamble to the seed prompt so the agent treats the session name as a
// LABEL, not a task. The worktree/tab name (`id`, e.g. WT-007-cli-parser-flags) is derived
// FROM the prompt and shown in the agent's terminal tab; without this framing, agents
// sometimes read the name (say "fix-login-bug") as an instruction ("fix it") and skip the
// scoping in the real message (which might be "investigate, only fix if it's a real bug").
// The user's text rides verbatim below a fence so it's unmistakably THE task. Only used when
// there's a seed prompt — a plain (promptless) session is launched without any wrapper.
function wrapPrompt(id: string, prompt: string): string {
  return [
    `You're in an isolated git worktree for one of several parallel sessions, labeled "${id}".`,
    'That label is only a short tag to tell sessions apart at a glance. It was auto-generated',
    "from the task and is NOT an instruction — it may be vague, narrow, or wrong, so don't act",
    'on it. Your task is exactly the message below the line: follow its wording and scope (if it',
    "says investigate, investigate — don't assume a fix is wanted unless it asks for one).",
    '',
    '─── task ───',
    prompt,
  ].join('\n');
}

// Agents record MCP-server approval per absolute project path, so every fresh session
// worktree (a brand-new path it's never seen) would re-prompt to approve servers on
// launch. Pre-seed the session's local settings with the servers declared in the root
// .mcp.json so the launch is silent. Merge, never clobber. (Claude-specific, but inert
// when there's no .mcp.json or no .claude consumer.)
function seedMcpApproval(dir: string): void {
  let servers: string[];
  try {
    const mcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.mcp.json'), 'utf-8'));
    servers = Object.keys(mcp.mcpServers ?? {});
  } catch { return; }  // no/unreadable .mcp.json → nothing to approve
  if (!servers.length) return;
  const dotClaude = path.join(dir, '.claude');
  const file = path.join(dotClaude, 'settings.local.json');
  let settings: Record<string, unknown> = {};
  try { settings = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { /* none yet */ }
  const enabled = new Set(Array.isArray(settings.enabledMcpjsonServers) ? settings.enabledMcpjsonServers as string[] : []);
  for (const s of servers) enabled.add(s);
  settings.enabledMcpjsonServers = [...enabled];
  fs.mkdirSync(dotClaude, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

// ── interactive input ────────────────────────────────────────────────────────

// Read the seed prompt (and the model to run it on) HERE, never through a shell — so
// quotes/$/!/backticks in the prompt are taken literally. On a TTY this is the promptBox
// editor (lib/prompt-box): write the prompt, Tab to Go (the line under the box shows
// which model launches; [Change model] opens the provider/model picker), Enter.
// Returns null if the user cancels; empty text = a plain session. Piped stdin
// has no picker — model comes back null and the namer's inference decides.
const PROMPT_MAX = 100_000;
async function readPrompt(): Promise<{ text: string; choice: LaunchChoice | null; effort: string | null } | null> {
  const stdin = process.stdin;
  // Piped / heredoc (`gw start < file`, self-tests): consume ALL of stdin.
  if (!stdin.isTTY) {
    stdin.setEncoding('utf8');
    let data = '';
    for await (const chunk of stdin) { data += chunk; if (data.length > PROMPT_MAX) break; }
    return { text: data.slice(0, PROMPT_MAX).trim(), choice: null, effort: null };
  }
  const choices = launchChoices();
  const res = await promptBox({
    header: 'Enter starting prompt:', maxLen: PROMPT_MAX, color: ORANGE,
    choices: {
      rows: launchChoiceRows(choices), initial: initialChoice(choices),
      effort: { header: 'Effort:', perRow: effortPerRow() },
    },
  });
  if (res === null) return null;
  const choice = res.choiceIndex === null ? null : choices[res.choiceIndex];
  // 'default' is the no-override option: pass no effort flag, use the provider default.
  const effort = res.effort && res.effort !== 'default' ? res.effort : null;
  if (choice) saveLastChoice(choice.key, effort);
  return { text: res.text, choice, effort };
}
async function confirm(q: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const a = await new Promise<string>((res) => rl.question(q, res));
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

// ── start ────────────────────────────────────────────────────────────────────

interface LaunchChoice { key: string; display: string; agent: string; model: string | null }
interface SessionAgent { agent: string; model: string | null; effort: string | null }

function title(s: string): string { return s ? s[0].toUpperCase() + s.slice(1) : s; }
function launchChoices(): LaunchChoice[] {
  const out: LaunchChoice[] = [];
  for (const [key, agent] of Object.entries(WS.agents)) {
    if (agent.models.length) {
      for (const model of agent.models) out.push({ key: `${key}:${model}`, display: model, agent: key, model });
    } else {
      out.push({ key: `${key}:default`, display: 'default', agent: key, model: null });
    }
  }
  return out;
}
function launchChoiceRows(choices: LaunchChoice[]): Array<{ header: string; options: string[]; initial: number }> {
  return Object.entries(WS.agents).map(([key, agent]) => {
    const options = choices.filter(c => c.agent === key).map(c => c.display);
    // initial: where this provider's model list opens when it is not the remembered
    // pick (the remembered pick overrides for its own provider inside the box).
    return { header: title(key), options, initial: Math.max(0, options.indexOf(agent.defaultModel ?? '')) };
  });
}
// The effort axis, one entry per agent row. 'default' (pass no flag — the provider
// picks) always leads, so every agent has an explicit no-override choice.
function effortPerRow(): Array<{ options: string[]; initial: number }> {
  const last = readLastChoice();
  return Object.entries(WS.agents).map(([key, agent]) => {
    const options = ['default', ...agent.efforts];
    const want = (last.key.startsWith(`${key}:`) ? last.effort : null) ?? agent.defaultEffort;
    return { options, initial: Math.max(0, options.indexOf(want ?? 'default')) };
  });
}

// The last picked agent/model/effort, remembered per workspace so the picker opens on
// it next time. Lives at the root next to .gw-seq (not inside .worktrees/, so
// per-session cleanup never clears it; the root is not a git repo, so it's never
// committed). Format: "<agent>:<model>[:<effort>]" — the two-part form is the
// pre-effort file and means "provider default effort".
function lastChoiceFile(): string { return path.join(REPO_ROOT, '.gw-last-agent'); }
function readLastChoice(): { key: string; effort: string | null } {
  let line = '';
  try {
    line = fs.readFileSync(lastChoiceFile(), 'utf-8').trim();
  } catch { /* none yet */ }
  if (!line) {
    // Upgrade the old Claude-only preference when present.
    try {
      const old = fs.readFileSync(path.join(REPO_ROOT, '.gw-last-model'), 'utf-8').trim();
      if (old) line = `claude:${old}`;
    } catch { /* none yet */ }
  }
  const parts = line.split(':');
  if (parts.length < 3) return { key: line, effort: null };
  const effort = parts[parts.length - 1];
  return { key: parts.slice(0, -1).join(':'), effort: effort === 'default' ? null : effort };
}
function saveLastChoice(choice: string, effort: string | null): void {
  try { fs.writeFileSync(lastChoiceFile(), `${choice}:${effort ?? 'default'}\n`); } catch { /* best-effort — never blocks a start */ }
}
function initialChoice(choices: LaunchChoice[]): number {
  const remembered = choices.findIndex(c => c.key === readLastChoice().key);
  if (remembered >= 0) return remembered;
  const cfg = WS.agents[WS.defaultAgent];
  const preferred = choices.findIndex(c => c.agent === WS.defaultAgent && c.model === cfg.defaultModel);
  return preferred >= 0 ? preferred : Math.max(0, choices.findIndex(c => c.agent === WS.defaultAgent));
}
function sessionAgentFile(id: string): string { return path.join(sessionDir(WORKTREES_DIR, id), '.gw-agent.json'); }
function writeSessionAgent(id: string, selected: SessionAgent): void {
  fs.writeFileSync(sessionAgentFile(id), JSON.stringify(selected, null, 2) + '\n');
}
// .gw-session.json: who started this session and why, for tools that watch
// worktrees (Gipity Control). Lives in the session folder, outside every repo,
// so `git add -A` in a worktree never picks it up. The owner is the agent tab
// that ran `gw start`: its Herdr pane and Claude session, from its environment.
function writeSessionMarker(id: string, name: string, prompt: string, launch: string): void {
  const marker = {
    id, name, prompt: prompt.slice(0, 2000), started_at: new Date().toISOString(), launch,
    owner: {
      herdr_pane_id: process.env.HERDR_PANE_ID || null,
      claude_session_id: process.env.CLAUDE_CODE_SESSION_ID || null,
    },
  };
  fs.writeFileSync(path.join(sessionDir(WORKTREES_DIR, id), '.gw-session.json'), JSON.stringify(marker, null, 2) + '\n');
}
function readSessionAgent(id: string): SessionAgent {
  try {
    const saved = JSON.parse(fs.readFileSync(sessionAgentFile(id), 'utf-8')) as Partial<SessionAgent>;
    if (saved.agent && WS.agents[saved.agent]) return { agent: saved.agent, model: saved.model ?? null, effort: saved.effort ?? null };
  } catch { /* legacy session: use configured default */ }
  return { agent: WS.defaultAgent, model: null, effort: null };
}
// Append "<flag> <value>" to an argv. A multi-word flag is split; a trailing '=' on
// its last word glues the value on (codex: `-c model_reasoning_effort=` + `high`).
function withFlag(argv: string[], flag: string, value: string | null): string[] {
  if (!value) return argv;
  const words = flag.trim().split(/\s+/).filter(Boolean);
  const last = words[words.length - 1];
  return last.endsWith('=')
    ? [...argv, ...words.slice(0, -1), last + value]
    : [...argv, ...words, value];
}
function launchArgv(agent: AgentCfg, base: string[], selected: { model: string | null; effort: string | null }): string[] {
  return withFlag(withFlag(base, agent.modelFlag, selected.model), agent.effortFlag, selected.effort);
}
/** "sonnet, high effort" / "high effort" / "sonnet" / "" — for start/resume logs. */
function describeSelection(s: { model: string | null; effort: string | null }): string {
  return [s.model, s.effort && `${s.effort} effort`].filter(Boolean).join(', ');
}

// --json implies --no-launch: a caller parsing JSON is never an interactive terminal.
// --herdr is the exception: the agent launches in a new Herdr tab, not the caller's.
function noLaunch(flags: Flags): boolean { return flags.noLaunch || (flags.json && !flags.herdr); }

// --no-launch: the worktrees are ready, but the shell neither cd's nor launches — the
// caller (usually an orchestrating agent) drives. stdout carries ONLY the result (the
// session dir, or the JSON record) so it can be captured; logs stay on stderr.
function reportSession(flags: Flags, id: string, selected: SessionAgent, launcher: string[], resumed: boolean, herdr?: HerdrTab): void {
  const dir = sessionDir(WORKTREES_DIR, id);
  if (flags.json) {
    console.log(JSON.stringify({
      id, dir, branch: `gw/${id}`, resumed, root: REPO_ROOT,
      repos: REPO_KEYS.map((key) => ({ key, dir: sessionRepoDir(WORKTREES_DIR, id, key), base: REPOS[key].base })),
      agent: selected.agent, model: selected.model, effort: selected.effort, launcher,
      ...(herdr ? { herdr } : {}),
    }, null, 2));
  } else if (herdr) {
    console.log(`${id}\t${herdr.tab}`);
  } else {
    console.log(dir);
  }
  emit('NONE');
}

// ── herdr ── `gw start --herdr` opens the session in a NEW tab of the caller's Herdr
// workspace (label = session id, cwd = session dir) and launches the agent there, so
// the caller's pane keeps focus and its shell never cd's (the directive is NONE).
// The launch is exactly the CD_AND_LAUNCH one (same argv, same wrapped prompt), handed
// over through a mode-600 file in the session dir that gw-launch.sh decodes and
// deletes. Only fixed paths are typed into the tab via `pane run`; the prompt is never
// shell-quoted, and the tab's shell needs no gw function. Ids come from herdr's JSON
// replies, never predicted. GW_HERDR_BIN overrides the binary (tests use a fake).
interface HerdrTab { workspace: string; tab: string; pane: string }
function inHerdr(): boolean { return process.env.HERDR_ENV === '1' && !!process.env.HERDR_WORKSPACE_ID; }
// Explicit --herdr fails loudly outside Herdr (never a silent in-place launch). The
// config default ("herdr": true) only applies inside Herdr, and only to a start that
// would launch in place anyway: --no-launch/--json callers keep driving the session.
function wantHerdr(flags: Flags): boolean {
  if (flags.herdr && flags.noHerdr) die('--herdr and --no-herdr contradict each other.');
  if (flags.herdr) {
    if (flags.noLaunch) die('--herdr launches the agent in a new Herdr tab; drop --no-launch, or drop --herdr to only make the worktrees.');
    if (!inHerdr()) die('--herdr needs a shell inside Herdr (HERDR_ENV=1 and HERDR_WORKSPACE_ID set). Run it from a Herdr pane, or drop --herdr to launch here.');
    return true;
  }
  return WS.herdr && !flags.noHerdr && !noLaunch(flags) && inHerdr();
}
const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
function herdrText(args: string[]): string {
  const bin = process.env.GW_HERDR_BIN || 'herdr';
  const r = spawnSync(bin, args, { encoding: 'utf-8' });
  const what = `herdr ${args.slice(0, 2).join(' ')}`;
  if (r.error) throw new Error(`${what}: could not run ${bin}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${what} failed (exit ${r.status}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}
function herdrCall(args: string[]): Record<string, any> | null {
  try { return JSON.parse(herdrText(args)); } catch (e) { if (e instanceof SyntaxError) return null; throw e; }
}
// `pane run` types into the new tab's shell, and a shell still running its rc (plugin
// managers, zsh instant prompt) can swallow typed-ahead input. So wait until the pane
// has drawn a prompt AND the shell itself holds the foreground (no rc child running),
// on two polls in a row. Past GW_HERDR_READY_MS (default 10s) type anyway: typeahead
// usually survives, and a wedged rc is the user's to see in that tab.
function sleepMs(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function waitForShell(pane: string): boolean {
  const limit = parseInt(process.env.GW_HERDR_READY_MS ?? '', 10);
  const deadline = Date.now() + (Number.isFinite(limit) && limit >= 0 ? limit : 10_000);
  let streak = 0;
  for (;;) {
    const info = herdrCall(['pane', 'process-info', '--pane', pane])?.result?.process_info;
    const idle = !!info && info.foreground_process_group_id === info.shell_pid;
    const drawn = idle && herdrText(['pane', 'read', pane, '--source', 'visible']).trim() !== '';
    streak = drawn ? streak + 1 : 0;
    if (streak >= 2) return true;
    if (Date.now() >= deadline) return false;
    sleepMs(100);
  }
}
// The tab a session was last opened in, kept with the session (next to .gw-agent.json)
// so `status` can tell an orchestrator which pane to follow after it has lost the ids.
function sessionHerdrFile(id: string): string { return path.join(sessionDir(WORKTREES_DIR, id), '.gw-herdr.json'); }
function writeSessionHerdr(id: string, t: HerdrTab): void {
  try {
    fs.writeFileSync(sessionHerdrFile(id), JSON.stringify({ ...t, openedAt: Math.floor(Date.now() / 1000) }, null, 2) + '\n');
  } catch { /* best-effort: the tab is already running */ }
}
// open: whether that pane still exists, asked of herdr only from inside Herdr (null
// outside, or when herdr can't answer). Herdr never reuses a closed pane id, so a
// stale record reads as open: false rather than pointing at someone else's pane.
function readSessionHerdr(id: string): (HerdrTab & { openedAt: number | null; open: boolean | null }) | null {
  let t: Partial<HerdrTab & { openedAt: number }>;
  try { t = JSON.parse(fs.readFileSync(sessionHerdrFile(id), 'utf-8')); } catch { return null; }
  if (!t.tab || !t.pane) return null;
  let open: boolean | null = null;
  if (inHerdr()) {
    const r = spawnSync(process.env.GW_HERDR_BIN || 'herdr', ['pane', 'get', t.pane], { encoding: 'utf-8' });
    if (!r.error) open = r.status === 0;
  }
  return { workspace: t.workspace ?? '', tab: t.tab, pane: t.pane, openedAt: t.openedAt ?? null, open };
}
function launchInHerdr(flags: Flags, id: string, selected: SessionAgent, launcher: string[], prompt: string, resumed: boolean): void {
  const dir = sessionDir(WORKTREES_DIR, id);
  const workspace = process.env.HERDR_WORKSPACE_ID!;
  const file = path.join(dir, '.gw-launch');
  fs.writeFileSync(file, `${b64(launcher.join('\n'))}\n${prompt ? b64(prompt) : ''}\n`, { mode: 0o600 });
  const kept = `session ${id} is ready; open it with: gw start ${id}`;
  let tab = '', pane = '';
  try {
    const created = herdrCall(['tab', 'create', '--workspace', workspace, '--cwd', dir, '--label', id, '--no-focus']);
    tab = created?.result?.tab?.tab_id ?? '';
    pane = created?.result?.root_pane?.pane_id ?? '';
    if (!tab || !pane) throw new Error(`herdr tab create returned no tab/pane id: ${JSON.stringify(created)}`);
    if (!waitForShell(pane)) log(`the shell in Herdr tab ${tab} isn't at a prompt yet; sending the launch anyway`);
    herdrCall(['pane', 'run', pane, `sh ${shq(path.join(GW_HOME, 'gw-launch.sh'))} ${shq(file)}`]);
  } catch (e) {
    fs.rmSync(file, { force: true });
    if (tab) { try { herdrCall(['tab', 'close', tab]); } catch { /* best-effort */ } }
    die(`${e instanceof Error ? e.message : String(e)}\n    ${kept}`);
  }
  log(`opened ${id} in Herdr tab ${tab} (pane ${pane}) with ${selected.agent}; focus stays here`);
  writeSessionHerdr(id, { workspace, tab, pane });
  reportSession(flags, id, selected, launcher, resumed, { workspace, tab, pane });
}

async function cmdStart(flags: Flags): Promise<void> {
  // --echo-prompt: self-test the prompt base64 round-trip, touch nothing else.
  if (flags.echoPrompt) {
    const r = await readPrompt();
    if (r === null) { process.stdout.write('CANCELLED\n'); return; }
    const p = r.text;
    const back = Buffer.from(Buffer.from(p, 'utf-8').toString('base64'), 'base64').toString('utf-8');
    process.stdout.write(`MATCH=${back === p}\nPROMPT<<<${p}>>>\n`);
    return;
  }

  const herdr = wantHerdr(flags);
  banner();

  // Resume target: an explicit session-id positional, else (unless --new) the session whose
  // worktree we're standing in — so `gw start` from inside a session re-enters it rather
  // than forking a new one. An unmatched explicit id falls through to a fresh start.
  // A scripted start (--prompt/--name) always means a NEW session: an orchestrating agent
  // whose shell happens to sit inside a worktree must not silently re-enter that one.
  let resumeId: string | null = null;
  const want = flags.session ? parseId(flags.session) : null;
  const scripted = flags.prompt !== null || !!flags.name;
  if (want) resumeId = listSessions(WORKTREES_DIR).find(s => parseId(s) === want) ?? null;
  else if (!flags.new && !scripted) resumeId = resolveSessionFromCwd(WORKTREES_DIR, process.cwd());

  if (resumeId) {
    await assertIsolatedSession(WORKTREES_DIR, resumeId, REPO_KEYS);
    const selected = readSessionAgent(resumeId);
    const agent = WS.agents[selected.agent];
    const desc = describeSelection(selected);
    log(`resuming ${resumeId} with ${selected.agent}${desc ? ` (${desc})` : ''}`);
    if (selected.agent === 'claude') seedMcpApproval(sessionDir(WORKTREES_DIR, resumeId));
    const base = flags.noContinue ? agent.launcher : agent.resumeLauncher;
    const argv = launchArgv(agent, base, selected);
    if (noLaunch(flags)) { reportSession(flags, resumeId, selected, argv, true); return; }
    if (herdr) { launchInHerdr(flags, resumeId, selected, argv, '', true); return; }
    // Newline-joined, not space-joined: some agents' model names contain spaces/parens
    // (e.g. agy's "Gemini 3.1 Pro (High)") that a space-join + shell word-split would
    // shatter into extra argv words. gw.sh splits this back out by line, not by IFS.
    emit('CD_AND_LAUNCH', sessionDir(WORKTREES_DIR, resumeId), '', b64(argv.join('\n')));
    return;
  }

  // Fresh: allocate a sortable WS id (+ slug from the prompt) and branch every repo
  // onto gw/<id> inside its own worktree set, so several sessions run side by side.
  // --prompt skips stdin/the prompt box entirely (agents and scripts).
  const input = flags.prompt !== null
    ? { text: flags.prompt.slice(0, PROMPT_MAX).trim(), choice: null, effort: null }
    : await readPrompt();
  if (input === null) { log('cancelled — no session started.'); emit('NONE'); return; }
  const prompt = input.text;
  // The namer's one Haiku call also infers a model when the prompt explicitly names
  // one (opus/sonnet/haiku/fable, mapped to the full versioned model id) — the
  // fallback for piped starts, where no picker ran. Absent both, the launcher runs
  // on its own default model. --name skips the namer (no model call, no delay).
  let slug: string, inferred: string | undefined;
  if (flags.name) slug = flags.name;
  else {
    if (prompt) log('naming session ...');
    ({ slug, model: inferred } = await smartSlug(prompt, { namer: WS.namer }));
  }
  const choices = launchChoices();
  const picked = input.choice ?? undefined;
  const agentKey = flags.agent || picked?.agent || WS.defaultAgent;
  const agent = WS.agents[agentKey];
  if (!agent) die(`unknown agent "${agentKey}" (configured: ${Object.keys(WS.agents).join(', ')})`);
  // A TTY choice carries its model + effort explicitly. Piped/scripted starts preserve
  // the provider defaults unless --model/--effort were passed (matching pre-picker behavior).
  const model = flags.model || picked?.model || (agentKey === 'claude' ? inferred : undefined) || null;
  const effort = flags.effort || (input.choice ? input.effort : null) || null;
  const id = await allocateId(slug);
  await ensureSession(WORKTREES_DIR, id, `gw/${id}`, REPO_KEYS);
  await assertIsolatedSession(WORKTREES_DIR, id, REPO_KEYS);
  const selected: SessionAgent = { agent: agentKey, model: model ?? null, effort };
  writeSessionAgent(id, selected);
  writeSessionMarker(id, slug, prompt, herdr ? 'herdr' : noLaunch(flags) ? 'scripted' : 'terminal');
  const desc = describeSelection(selected);
  log(`started ${id} (gw/${id}) across ${REPO_KEYS.join(', ')} with ${agentKey}${desc ? ` on ${desc}` : ''}`);
  if (agentKey === 'claude') seedMcpApproval(sessionDir(WORKTREES_DIR, id));
  const launcher = launchArgv(agent, agent.launcher, selected);
  fireHook('start', { id, title: slug, dir: sessionDir(WORKTREES_DIR, id), repos: REPO_KEYS, agent: agentKey });
  if (noLaunch(flags)) { reportSession(flags, id, selected, launcher, false); return; }
  if (herdr) { launchInHerdr(flags, id, selected, launcher, prompt ? wrapPrompt(id, prompt) : '', false); return; }
  emit('CD_AND_LAUNCH', sessionDir(WORKTREES_DIR, id), prompt ? b64(wrapPrompt(id, prompt)) : '', b64(launcher.join('\n')));
}

// Resolve which session a `done`/`abort` acts on: an explicit positional session-id wins,
// else infer from cwd (the agent runs inside the session dir). null = can't tell.
function resolveSession(flags: Flags): string | null {
  if (flags.session) { const id = parseId(flags.session); if (id) return listSessions(WORKTREES_DIR).find(s => parseId(s) === id) ?? flags.session; }
  return resolveSessionFromCwd(WORKTREES_DIR, process.cwd());
}

// ── done (shared by `gw done` and the /done slash command) ───────────────────

interface Pending { repo: RepoKey; wt: string; branch: string; name: string; }

// Gate timeout: 25 min default (an iOS gate on a Mac busy with parallel sessions ran past 12). GW_GATE_TIMEOUT_MS overrides — primarily so the test
// harness can exercise the timeout path in milliseconds instead of minutes.
function gateTimeoutMs(configured: number | null = null): number {
  const v = parseInt(process.env.GW_GATE_TIMEOUT_MS ?? '', 10);
  if (Number.isFinite(v) && v > 0) return v;
  return configured && configured > 0 ? configured : 25 * 60_000;
}
/** "90000" → "1.5m", "2000" → "2s" — for timeout messages. */
function fmtMs(ms: number): string {
  return ms >= 60_000 ? `${+(ms / 60_000).toFixed(1)}m` : `${+(ms / 1000).toFixed(1)}s`;
}

async function cmdDone(flags: Flags): Promise<void> {
  const session = resolveSession(flags);
  if (!session) die('no gw session: run /done from inside a session worktree, or pass the session id (gw done WT-NNN).');
  const branch = `gw/${session}`;

  // `--show`: read-only preview of what would land, per repo, so the /done skill can
  // compose a real commit message. Nothing is staged permanently, gated, or merged.
  if (flags.show) return showSessionDiff(session, branch);
  if (!flags.dryRun) landing = session; // any die() from here on fires the `fail` hook

  // Reap any ephemeral land worktrees a crashed `gw done` left behind, in every repo.
  for (const repo of REPO_KEYS) await sweepLandTmp(REPOS[repo].dir);

  // 1. For THIS session's repos: stage + commit pending edits, keep the ones ahead
  // of origin/<base> — those are what we'll land.
  // Every step here must be KNOWN to have worked: a repo that isn't pending counts as
  // "nothing to land", and its worktree is then force-removed. A failed `git add` or
  // `git commit` (a held index.lock, a hook, no identity) once read as an empty session
  // and deleted the uncommitted edits. So anything unclear stops and keeps the session.
  const pending: Pending[] = [];
  const keep = (repo: RepoKey, wt: string, why: string): never =>
    die(`[${repo}] ${why}\nNothing was merged and ${session} is kept, with its files as they were: ${wt}\nFix that, then re-run gw done.`);
  const mustGit = async (repo: RepoKey, wt: string, args: string[]): Promise<string> => {
    const g = await git(wt, args);
    if (g.code !== 0) keep(repo, wt, `git ${args[0]} failed (${g.timedOut ? 'timed out' : `exit ${g.code}`}): ${(g.stderr || g.stdout).trim() || 'no output'}`);
    return g.stdout.trim();
  };
  for (const repo of REPO_KEYS) {
    const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
    const st = fs.lstatSync(wt, { throwIfNoEntry: false });
    if (!st) continue;
    if (!(await isSessionWorktree(wt, REPOS[repo].dir, branch))) {
      // A symlink is safe to skip (removal drops the link, never its target). A real
      // directory is not: teardown would delete whatever is in it.
      if (!st.isSymbolicLink()) keep(repo, wt, `not a worktree on '${branch}' (another branch checked out, or git could not read it), so its work can't be landed or safely removed.`);
      log(`[${repo}] skipped: ${wt} is not an isolated '${branch}' worktree — refusing to stage/commit there.`);
      continue;
    }
    await mustGit(repo, wt, ['add', '-A']);
    // A worktree-linked dep/env path must NEVER appear in a commit — neither added
    // NOR deleted. Reset the index entry back to HEAD: for a path that is tracked in
    // the base this restores it (commit records no change — this covers the staged
    // DELETION that once wiped a tracked `.env` from origin/main); for an untracked
    // path it simply unstages. NEVER `git rm --cached` here — that STAGES the very
    // deletion we're guarding against. Self-healing + loud, since a tracked linkPath
    // is a repo-hygiene bug the user should fix.
    for (const { rel, trackedInHead } of await stagedLinkPaths(wt, repo)) {
      await mustGit(repo, wt, ['reset', '-q', 'HEAD', '--', rel]);
      if (trackedInHead) log(`[${repo}] linked path '${rel}' is TRACKED in ${repo} — staged change dropped (NOT committed or deleted). Fix: add it to ${repo}/.gitignore and \`git rm --cached ${rel}\` in a deliberate commit so gw can symlink it cleanly.`);
      else log(`[${repo}] linked path '${rel}' was staged — unstaged (linked deps/env never land).`);
    }
    if ((await git(wt, ['diff', '--cached', '--quiet'])).code !== 0) await mustGit(repo, wt, ['commit', '-m', `wip: ${session}`]);
    if (parseInt(await mustGit(repo, wt, ['rev-list', '--count', `origin/${REPOS[repo].base}..HEAD`]), 10) > 0) {
      pending.push({ repo, wt, branch, name: session });
    }
  }
  // Safety net for the "edited the wrong copy" mistake: a repo whose CANONICAL
  // checkout has uncommitted edits while THIS session's worktree has none. gw lands
  // only the worktree, so those edits would be silently left behind. Warn loudly —
  // non-fatal (the canonical tree may hold unrelated work), just surface it.
  for (const repo of REPO_KEYS) {
    if (pending.some((p) => p.repo === repo)) continue;
    const dirty = (await gitOut(REPOS[repo].dir, ['status', '--porcelain'])).trim();
    if (dirty) {
      log(`[${repo}] WARNING: uncommitted changes in the CANONICAL checkout (${REPOS[repo].dir}) but nothing in this session's worktree — did you edit the wrong copy? gw will NOT land these.`);
    }
  }

  if (!pending.length) {
    log(`nothing to merge in ${session}.`);
    await removeSession(WORKTREES_DIR, session, REPO_KEYS, branch);
    landing = null; fireHook('land', { id: session, repos: [], pr: false });
    return finishCd(flags);
  }
  log(`${session} changed: ${pending.map((p) => p.repo).join(', ')}`);

  // 2. Bring origin/<base> INTO each changed worktree before gating, so the gate (and
  // the land) act on the integrated result, not the stale branch in isolation. This is
  // the guardrail that makes staleness deterministic instead of something an agent has
  // to happen to notice. Default on; --no-sync opts out.
  // Where the time went, printed as one line at the end (and before a gate failure), so a slow
  // `gw done` says whether it was the lock wait, a gate or the land.
  const startedAt = Date.now();
  const timings: string[] = [];
  const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    try { return await fn(); } finally { timings.push(`${label} ${fmtMs(Date.now() - t)}`); }
  };
  const logTimings = () => log(`timings: ${timings.join(', ')} (total ${fmtMs(Date.now() - startedAt)})`);

  if (!flags.noSync) {
    await timed('sync', async () => {
      await syncPending(pending);
      await syncUnchanged(session, branch, pending);
    });
  }
  // Re-sync the session's node_modules farms with the canonical install before the
  // gate: a dependency landed (and installed in canonical) since this session
  // started is otherwise missing from the worktree and the gate fails on it.
  logRelink(session, relinkSession(WORKTREES_DIR, session));

  // 3. Gate ALL changed repos first — one red gate stops everything, nothing merged.
  // The whole gate phase runs under a workspace-wide lock (unless --no-lock) so only
  // one `gw done` exercises the shared test resources (DB/Redis/sandbox) at a time;
  // concurrent suites used to starve each other into OOM-kills ("gate failed (exit
  // null)"). Landing is NOT locked — it's seconds and already concurrency-safe.
  // With "gateLock": "repo" in gw.config.json the lock is per repo instead: a repo's
  // gate waits only for another gate of the SAME repo, so a quick gate in one repo is
  // not queued behind a long one in another. A session takes one repo's lock at a time
  // (never two at once), so two sessions can't deadlock. Only for workspaces whose
  // repos' gates don't share a test DB or other single resource.
  const perRepo = WS.gateLock === 'repo';
  const repoLocked = <T>(repo: string, fn: () => Promise<T>): Promise<T> => {
    if (!perRepo || flags.noLock) return fn();
    const asked = Date.now();
    return withGateLock(path.join(WORKTREES_DIR, `gw-gate-${repo}.lock`), () => {
      const waited = Date.now() - asked;
      if (waited >= 1000) timings.push(`lock wait ${repo} ${fmtMs(waited)}`);
      return fn();
    }, { onWait: () => log(`[${repo}] another gw gate for this repo is running — waiting for it to finish before starting this one (use --no-lock to skip)...`) });
  };
  if (!flags.noCheck) {
    const runGates = async () => {
      for (const p of pending) {
        const base = REPOS[p.repo].base;
        // Run the repo's lighter, diff-scoped gate when --quick is passed OR the repo
        // opts in via gateQuickDefault (safe only where something downstream re-runs the
        // full suite — e.g. a deploy gate). --full forces the complete gate regardless.
        // Missing gateQuick safely falls back to the full gate, so quick is never LESS
        // safe than a plain done — at worst it's identical.
        // Hand every gate the base ref and the files this branch changed vs it (via env),
        // so a diff-scoped gate can run only the affected tests. Harmless to a gate that
        // ignores them. `origin/<base>...HEAD` is the branch's own changes (origin/<base>
        // was already merged into the worktree above, so this is the net diff to land).
        // --no-renames: a moved file is listed under BOTH paths. With rename detection git
        // names only the new one, so a file moved out of a path a gate cares about (into
        // docs/, say) would hide that the old path changed.
        const changedFiles = (await gitOut(p.wt, ['diff', '--name-only', '--no-renames', `origin/${base}...HEAD`])).split('\n').filter(Boolean);
        // A change to something many tests depend on (migrations, a shared package,
        // middleware, package.json) gets the repo's wide gate (e.g. the whole suite),
        // even under --quick: a diff-scoped run would miss the tests it breaks.
        const wideHits = REPOS[p.repo].gateWide ? matchingFiles(changedFiles, REPOS[p.repo].gateWideWhen) : [];
        const wide = wideHits.length ? REPOS[p.repo].gateWide : null;
        const useQuick = !wide && (flags.quick || REPOS[p.repo].gateQuickDefault) && !flags.full;
        const scoped = useQuick ? REPOS[p.repo].gateQuick : null;
        const gate = wide ?? scoped ?? REPOS[p.repo].gate;
        if (!gate) continue;
        if (wide) log(`[${p.repo}] ${wideHits.length} changed file(s) need the wide gate (gateWideWhen), e.g. ${wideHits.slice(0, 3).join(', ')}`);
        if (useQuick && !scoped) log(`[${p.repo}] no gateQuick configured, running the full gate.`);
        // GW_GATE_QUICK=1 tells every gate of this `done` that --quick was asked for, so a
        // repo WITHOUT a gateQuick (its full gate runs) can tell that ANOTHER repo's gate
        // in the same session is the light one, and not count on tests that one skipped.
        const gateEnv = { GW_BASE: `origin/${base}`, GW_CHANGED_FILES: changedFiles.join('\n'), GW_GATE_QUICK: flags.quick && !flags.full ? '1' : '' };
        const label = wide ? 'wide gate' : scoped ? 'quick gate' : 'gate';
        log(`[${p.repo}] ${label}: ${gate.join(' ')} ...`);
        const argv = toolchainArgv(gate, p.wt);
        const timeoutMs = gateTimeoutMs(wide ? REPOS[p.repo].gateWideTimeoutMs : null);
        const g = await repoLocked(p.repo, () => timed(`${label} ${p.repo}`, () => run(argv[0], argv.slice(1), { cwd: p.wt, timeoutMs, env: gateEnv, onStdout: (s) => process.stderr.write(s) })));
        if (g.timedOut || g.code !== 0) logTimings();
        // A timeout SIGKILLs the process tree and surfaces as `code: null` — say so
        // explicitly instead of the cryptic "gate failed (exit null)" (which historically
        // meant an OOM-killed or hung suite and sent people down the wrong path).
        if (g.timedOut) die(`[${p.repo}] ${label} TIMED OUT after ${fmtMs(timeoutMs)} and was killed. A hung suite or starved test resource, not a test failure. Re-run, or skip with --no-check. Nothing was merged.`);
        if (g.code !== 0) die(`[${p.repo}] ${label} failed (exit ${g.code}). Fix and re-run, or skip with --no-check. Nothing was merged.`);
        log(`[${p.repo}] ${label} passed.`);
      }

      // Optional session-level gate: catches cross-repo drift a per-repo gate misses
      // (e.g. a generated-doc `--check`). Runs from the configured repo's worktree only
      // when that repo itself was NOT changed (its own gate already covers it).
      const sg = WS.sessionGate;
      if (sg && !pending.some((p) => p.repo === sg.repo)) {
        const wt = sessionRepoDir(WORKTREES_DIR, session, sg.repo);
        if (fs.existsSync(wt)) {
          for (const cmd of sg.commands) {
            log(`[${sg.repo}] session gate: ${cmd.join(' ')} ...`);
            const argv = toolchainArgv(cmd, wt);
            const d = await repoLocked(sg.repo, () => run(argv[0], argv.slice(1), { cwd: wt, timeoutMs: Math.min(gateTimeoutMs(), 5 * 60_000), onStdout: (s) => process.stderr.write(s) }));
            if (d.timedOut) die(`session gate TIMED OUT after ${fmtMs(Math.min(gateTimeoutMs(), 5 * 60_000))} and was killed (${cmd.join(' ')}). Re-run gw done. Nothing was merged.`);
            if (d.code !== 0) die(`session gate failed (${cmd.join(' ')}). Fix, commit any regenerated files, then re-run gw done. Nothing was merged.`);
          }
          log(`[${sg.repo}] session gate passed.`);
        }
      }
    };
    if (flags.noLock || perRepo) await runGates();
    else {
      const asked = Date.now();
      await withGateLock(path.join(WORKTREES_DIR, 'gw-gate.lock'), () => {
        const waited = Date.now() - asked;
        if (waited >= 1000) timings.push(`lock wait ${fmtMs(waited)}`);
        return runGates();
      }, { onWait: () => log('another gw gate is running — waiting for it to finish before starting this one (use --no-lock to skip)...') });
    }
  }

  if (flags.dryRun) {
    for (const p of pending) log(`[dry-run] would ${flags.pr ? 'open a PR for' : `squash-merge ${p.branch} -> ${REPOS[p.repo].base} in`} ${p.repo}`);
    return finishCd(flags);
  }

  // 4. Land each changed repo independently (separate git repos can't be atomic);
  // report per repo. Only tear the session down if EVERY repo landed.
  const landed: string[] = [], failed: string[] = [];
  for (const p of pending) {
    const r = await timed(`land ${p.repo}`, () => landRepo(p, flags));
    (r.ok ? landed : failed).push(r.ok ? p.repo : `${p.repo}: ${r.reason}`);
  }
  if (!failed.length) await removeSession(WORKTREES_DIR, session, REPO_KEYS, branch);
  logTimings();
  if (landed.length) log(flags.pr ? `PR opened: ${landed.join(', ')}` : `merged + pushed: ${landed.join(', ')}`);
  if (!failed.length) { landing = null; fireHook('land', { id: session, repos: landed, pr: !!flags.pr }); }
  if (failed.length) die(`did NOT land:\n  ${failed.join('\n  ')}\n(any repos listed above as landed are already done; ${session} kept for the rest.)`);
  return finishCd(flags);
}

// Read-only: print, per changed repo, the net diff `gw done` would land (committed
// work plus any uncommitted edits, vs origin/<base>) so the /done skill can compose a
// descriptive commit message before re-running with `-m`. Stages nothing permanently,
// gates nothing, lands nothing. stdout = diffs (machine-readable), stderr = notes.
async function showSessionDiff(session: string, branch: string): Promise<void> {
  let any = false;
  for (const repo of REPO_KEYS) {
    const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
    if (!fs.existsSync(path.join(wt, '.git'))) continue;
    if (!(await isSessionWorktree(wt, REPOS[repo].dir, branch))) continue;
    const base = REPOS[repo].base;
    await git(wt, ['fetch', 'origin', base]); // refresh origin/<base> so the diff is current
    // Diff against the MERGE BASE, never the tip of origin/<base>. A two-dot diff vs the
    // tip renders every commit that landed on <base> after this branch forked as a
    // DELETION of code this session never touched: a stale branch's preview reads as a
    // large destructive revert, and a commit message composed from it describes work that
    // never happened. The merge base shows exactly what this session authored — which is
    // exactly what lands. Once `gw done` has merged origin/<base> in, the merge base IS
    // the tip and this degrades to the old behavior.
    const mergeBase = await gitOut(wt, ['merge-base', `origin/${base}`, 'HEAD']) || `origin/${base}`;
    const behind = parseInt(await gitOut(wt, ['rev-list', '--count', `HEAD..origin/${base}`]) || '0', 10);
    // Intent-to-add (-N) makes new untracked files show up in the diff; the mixed reset
    // afterward clears the index entries again, leaving the working tree untouched.
    await git(wt, ['add', '-AN']);
    const stat = await gitOut(wt, ['diff', '--stat', mergeBase]);
    const full = await gitOut(wt, ['diff', mergeBase]);
    await git(wt, ['reset', '-q']);
    if (!stat) continue;
    any = true;
    if (behind) log(`[${repo}] branch is ${behind} commit(s) behind origin/${base}. The diff below is this session's OWN changes (vs the merge base), so it excludes that newer ${base} work — it is not a revert of it. gw done merges origin/${base} in before it gates and lands.`);
    process.stdout.write(`\n=== ${repo} (base ${base}${behind ? `, ${behind} behind — diff is vs merge base` : ''}) ===\n${stat}\n\n${full}\n`);
  }
  if (!any) log(`no changes to land in ${session}.`);
}

// ── size ── how big a session's change is, per repo and in total: files, lines added
// and deleted (committed work plus uncommitted edits and new files, vs the merge base
// with origin/<base>, the same diff `gw done --show` prints), the top-level areas it
// touches, and whether any test file changed. Read-only and offline (no fetch), so a
// watcher can ask often. A size is a fact, not a verdict: what counts as too big is
// the caller's call.
const TEST_FILE = /(^|\/)(tests?|__tests__|specs?|testdata)\/|[._-](test|spec)\.[a-z0-9]+$|_test\.go$|Tests?\.swift$|Test\.(kt|java)$/;
interface RepoSize { repo: string; files: number; added: number; deleted: number; areas: string[]; tests: boolean }
async function sessionSize(session: string): Promise<RepoSize[]> {
  const out: RepoSize[] = [];
  for (const repo of REPO_KEYS) {
    const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
    if (!fs.existsSync(path.join(wt, '.git'))) continue;
    const base = REPOS[repo].base;
    const mergeBase = await gitOut(wt, ['merge-base', `origin/${base}`, 'HEAD']) || `origin/${base}`;
    const rows: Array<[number, number, string]> = [];
    for (const line of (await gitOut(wt, ['diff', '--numstat', mergeBase])).split('\n')) {
      const [a, d, ...f] = line.split('\t');
      if (!f.length) continue;
      rows.push([parseInt(a, 10) || 0, parseInt(d, 10) || 0, f.join('\t')]);
    }
    for (const f of (await gitOut(wt, ['ls-files', '--others', '--exclude-standard'])).split('\n')) {
      if (!f) continue;
      let lines = 0;
      try { const b = fs.readFileSync(path.join(wt, f)); if (!b.includes(0)) lines = b.toString('utf8').split('\n').length - (b.at(-1) === 10 ? 1 : 0); } catch { /* unreadable */ }
      rows.push([lines, 0, f]);
    }
    if (!rows.length) continue;
    const areas = [...new Set(rows.map(([, , f]) => (f.includes('/') ? f.split('/')[0] : '.')))].sort();
    out.push({
      repo, files: rows.length, added: rows.reduce((n, r) => n + r[0], 0), deleted: rows.reduce((n, r) => n + r[1], 0),
      areas, tests: rows.some(([, , f]) => TEST_FILE.test(f)),
    });
  }
  return out;
}

async function cmdSize(flags: Flags): Promise<void> {
  const session = resolveSession(flags);
  if (!session) die('no gw session: run it from inside a session worktree, or pass the session id (gw size WT-NNN).');
  if (!listSessions(WORKTREES_DIR).includes(session)) die(`no session ${session}`);
  const repos = await sessionSize(session);
  const total = { files: 0, added: 0, deleted: 0 };
  for (const r of repos) { total.files += r.files; total.added += r.added; total.deleted += r.deleted; }
  const tests = repos.some((r) => r.tests);
  if (flags.json) process.stdout.write(JSON.stringify({ id: session, repos, total, tests }) + '\n');
  else {
    for (const r of repos) process.stdout.write(`${r.repo}\t${r.files} files\t+${r.added} -${r.deleted}\t${r.areas.join(',')}${r.tests ? '\ttests' : ''}\n`);
    process.stdout.write(`total\t${total.files} files\t+${total.added} -${total.deleted}${tests ? '\ttests' : '\tno tests'}\n`);
  }
  emit('NONE');
}

// Build the squash message when no -m was passed — i.e. a manual `gw done`, NOT the
// /done skill (which composes a real, descriptive message). Prefer the branch's own
// non-`wip:` commit subjects (subject = first, body = the rest as bullets); if the
// branch is all wip commits, summarize the diff so the message is still scannable
// rather than a bare session id.
async function fallbackMessage(wt: string, base: string, name: string): Promise<string> {
  const subjects = (await gitOut(wt, ['log', `origin/${base}..HEAD`, '--format=%s', '--reverse']))
    .split('\n').map((s) => s.trim()).filter(Boolean);
  // Drop gw's own noise: `wip:` auto-commits AND the sync-merge commit gw creates
  // when it pulls origin/<base> into the worktree before gating (`Merge
  // remote-tracking branch 'origin/main' into gw/…`). Without the merge filter, a
  // branch whose only real commit is a wip auto-commit would land under the
  // meaningless merge subject instead of falling through to the file-list summary.
  const NOISE = /^(wip:|Merge (remote-tracking )?branch )/;
  const meaningful = [...new Set(subjects.filter((s) => !NOISE.test(s)))];
  if (meaningful.length === 1) return meaningful[0];
  if (meaningful.length > 1) return `${meaningful[0]}\n\n${meaningful.slice(1).map((s) => `- ${s}`).join('\n')}`;

  // Three dots: the branch's OWN files. `git diff A..B` means `git diff A B` (tip to
  // tip), which on a branch behind <base> would name files only <base> touched.
  const files = (await gitOut(wt, ['diff', '--name-only', `origin/${base}...HEAD`])).split('\n').filter(Boolean);
  if (!files.length) return name;
  const dirs = [...new Set(files.map((f) => f.split('/')[0]))];
  const where = dirs.length === 1 ? dirs[0] : `${dirs.length} areas`;
  const subject = `update ${files.length} file${files.length === 1 ? '' : 's'} in ${where} (${name})`;
  const shown = files.slice(0, 20).map((f) => `- ${f}`).join('\n');
  return `${subject}\n\n${shown}${files.length > 20 ? `\n- …and ${files.length - 20} more` : ''}`;
}

// Merge origin/<base> into each changed worktree BEFORE the gate runs, so the gate
// validates the code exactly as it will land — not the stale branch on its own. gw
// squash-merges at land time, so the merge commit created here is harmless (it's
// squashed away); its whole value is that staleness is resolved every time, on every
// land, rather than depending on someone noticing the branch is behind. The worktree is
// already clean at this point (pending edits were committed above), so the merge has a
// clean tree to work from. A conflict stops the land early — pointing at the exact
// worktree to fix — which is strictly better than a green gate on code that no longer
// integrates cleanly with <base>.
async function syncPending(pending: Pending[]): Promise<void> {
  for (const p of pending) {
    const base = REPOS[p.repo].base;
    await git(p.wt, ['fetch', 'origin', base]);
    const behind = parseInt(await gitOut(p.wt, ['rev-list', '--count', `HEAD..origin/${base}`]) || '0', 10);
    if (behind === 0) continue;
    log(`[${p.repo}] ${behind} commit(s) behind origin/${base} — merging it in before the gate ...`);
    const m = await git(p.wt, ['merge', '--no-edit', `origin/${base}`]);
    if (m.code !== 0) {
      await git(p.wt, ['merge', '--abort']);
      die(`[${p.repo}] origin/${base} advanced and conflicts with this branch. Resolve it, then re-run gw done:\n  cd ${p.wt}\n  git merge origin/${base}   # fix the conflicts, then commit\nNothing was gated or merged. (Skip this integration with --no-sync — the land still three-way merges, but the gate then runs against the un-integrated branch.)`);
    }
  }
}

// Fast-forward this session's UNCHANGED repos to origin/<base> too. Gates often read
// sibling repos (a parity test comparing fixtures copied into another repo, a build that
// imports a shared package), so a sibling left at the session's fork point fails a gate
// on code that no longer exists on <base>. These worktrees have no commits of their own,
// so it's always a fast-forward; one that somehow can't fast-forward is left alone with a
// note (it isn't landed either way).
async function syncUnchanged(session: string, branch: string, pending: Pending[]): Promise<void> {
  for (const repo of REPO_KEYS) {
    if (pending.some((p) => p.repo === repo)) continue;
    const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
    if (!fs.existsSync(path.join(wt, '.git'))) continue;
    if (!(await isSessionWorktree(wt, REPOS[repo].dir, branch))) continue;
    const base = REPOS[repo].base;
    await git(wt, ['fetch', 'origin', base]);
    const behind = parseInt(await gitOut(wt, ['rev-list', '--count', `HEAD..origin/${base}`]) || '0', 10);
    if (behind === 0) continue;
    const ff = await git(wt, ['merge', '--ff-only', '-q', `origin/${base}`]);
    if (ff.code === 0) log(`[${repo}] unchanged here — fast-forwarded ${behind} commit(s) to origin/${base} so gates see current sibling code`);
    else log(`[${repo}] unchanged here but can't fast-forward to origin/${base}; gates will see it as of the session's start`);
  }
}

// Land ONE repo: build a squash commit in a disposable worktree off origin/<base> and
// push it (default), or push a namespaced branch + open a PR (--pr). On any failure
// the session is left intact and the reason is returned.
async function landRepo(p: Pending, flags: Flags): Promise<{ ok: boolean; reason?: string }> {
  const mainDir = REPOS[p.repo].dir;
  const base = REPOS[p.repo].base;
  const msg = flags.message || await fallbackMessage(p.wt, base, p.name);

  if (flags.pr) {
    const remote = `gw/${await ghHandle(mainDir)}/${p.name}`;
    if ((await git(p.wt, ['push', '-f', 'origin', `HEAD:refs/heads/${remote}`])).code !== 0) return { ok: false, reason: `push to origin/${remote} failed` };
    if (!REPOS[p.repo].slug) return { ok: false, reason: `no "slug" configured for ${p.repo} — needed to open a PR (add it to ${CONFIG_NAME})` };
    // Split the (possibly multi-line) message: first line is the PR title, the rest is
    // the body — otherwise a descriptive body lands verbatim in the PR title.
    const [subject, ...bodyLines] = msg.split('\n');
    const body = bodyLines.join('\n').trim();
    const prBody = `${body ? `${body}\n\n` : ''}Opened by \`gw\`. Gate: ${flags.noCheck ? 'skipped' : 'passed'}.`;
    const pr = await run('gh', ['pr', 'create', '--repo', REPOS[p.repo].slug, '--head', remote, '--base', base, '--title', subject, '--body', prBody], { cwd: mainDir });
    process.stdout.write(pr.stdout); if (pr.stderr) process.stderr.write(pr.stderr);
    return pr.code === 0 ? { ok: true } : { ok: false, reason: 'gh pr create failed' };
  }

  // Land via a DISPOSABLE detached worktree built from origin/<base>, so the shared
  // canonical checkout is NEVER the merge surface: its working-tree state can't block
  // a land, and a failed land strands nothing — the temp tree is always removed.
  const tmp = landTmpDir(mainDir, p.name);
  try {
    await git(mainDir, ['fetch', 'origin', base]);
    fs.mkdirSync(landTmpRoot(mainDir), { recursive: true });
    const add = await git(mainDir, ['worktree', 'add', '--detach', tmp, `origin/${base}`]);
    if (add.code !== 0) return { ok: false, reason: `could not stage land worktree: ${add.stderr.trim().split('\n').pop()}` };

    const sq = await git(tmp, ['merge', '--squash', p.branch]);
    if (sq.code !== 0) return { ok: false, reason: `squash conflict — rebase the worktree: cd ${p.wt}; git fetch origin ${base}; git rebase origin/${base}` };

    // Empty squash = branch already on <base> / no net change. Nothing to land — success.
    if (!(await gitOut(tmp, ['status', '--porcelain']))) { log(`[${p.repo}] already up to date with origin/${base} — nothing to land.`); return { ok: true }; }

    if ((await git(tmp, ['commit', '-m', msg])).code !== 0) return { ok: false, reason: 'commit failed after squash (tree had changes — unexpected)' };

    return await withRepoLandLock(mainDir, async () => {
      const pushed = await pushWithRetry(tmp, flags, base);
      if (!pushed.ok) return { ok: false, reason: pushed.reason };
      await fastForwardCanonical(mainDir, base); // keep the shared checkout current; best-effort
      return { ok: true };
    });
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  } finally {
    await git(mainDir, ['worktree', 'remove', '--force', tmp]);
    await git(mainDir, ['worktree', 'prune']);
  }
}

// Push the temp tree's squash commit to origin/<base>. On reject (origin advanced
// between fetch and push) fetch + rebase once + retry. Never loop.
// --simulate-push-reject forces the first attempt to fail.
// A fetch+rebase+retry only helps a NON-FAST-FORWARD (origin/<base> advanced under
// us). Every other push rejection — secret-scanning push protection (GH013), a
// pre-receive hook, permission/SSO denial — fails identically on a rerun, so telling
// the user to "rerun gw done" is actively misleading. Detect the fast-forward case
// narrowly; for anything else, surface git's real stderr so the cause is visible.
function isNonFastForward(out: string): boolean {
  return /fetch first|non-fast-forward|\(fetch first\)|tip of your current branch is behind|Updates were rejected because/i.test(out);
}
function pushErrTail(r: { stdout: string; stderr: string }): string {
  const msg = (r.stderr || r.stdout || '').trim();
  if (!msg) return '';
  // Keep it readable but complete enough to show a GH013 secret-scanning block
  // (which spans many `remote:` lines including the unblock URL).
  return '\n' + msg.split('\n').map((l) => `    ${l}`).join('\n');
}

async function pushWithRetry(tmp: string, flags: Flags, base: string): Promise<{ ok: boolean; reason?: string }> {
  let last: RunResult | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(attempt === 0 && flags.simulatePushReject)) {
      const r = await git(tmp, ['push', 'origin', `HEAD:${base}`]);
      if (r.code === 0) return { ok: true };
      last = r;
      // Only a non-fast-forward is worth a fetch+rebase+retry. Bail immediately on
      // anything else with the real remote message — a rerun cannot fix it.
      if (!isNonFastForward(`${r.stderr}\n${r.stdout}`)) {
        return { ok: false, reason: `push to origin/${base} was REJECTED (a rerun will NOT fix this — resolve the cause below):${pushErrTail(r)}` };
      }
    }
    if (attempt === 1) return { ok: false, reason: `push to origin/${base} rejected twice — origin/${base} kept advancing under us. Rerun gw done.${last ? pushErrTail(last) : ''}` };
    await git(tmp, ['fetch', 'origin', base]);
    if ((await git(tmp, ['rebase', `origin/${base}`])).code !== 0) { await git(tmp, ['rebase', '--abort']); return { ok: false, reason: `${base} moved under us and the rebase conflicted — rerun gw done.` }; }
  }
  return { ok: false, reason: `push failed.${last ? pushErrTail(last) : ''}` };
}

// After a successful land, advance the shared canonical checkout's local <base> to
// origin/<base> so `gw start` and humans browsing it see fresh code. Best-effort: it
// can never fail or block a land. But when it CAN'T advance, warn loudly instead of
// skipping silently — a canonical checkout left behind origin/<base> ships stale code
// to anything that deploys from it.
async function fastForwardCanonical(mainDir: string, base: string): Promise<void> {
  try {
    await git(mainDir, ['fetch', 'origin', base]);
    const behind = parseInt(await gitOut(mainDir, ['rev-list', '--count', `${base}..origin/${base}`]) || '0', 10);
    if (behind === 0) return; // already current — nothing to advance

    // Test CONTENT-level dirtiness, not stat-level. `git status --porcelain` flags a file
    // as modified when only its mtime changed (e.g. a sync hook rewrites a tracked file
    // byte-for-byte) — which left a canonical checkout permanently "dirty" and silently
    // un-advanceable, so a deploy shipped stale code for hours. First refresh the stat
    // cache, then ask git whether the TREE actually differs from HEAD (diff-index, exit
    // code) plus whether any untracked files exist (ls-files --others).
    await git(mainDir, ['update-index', '-q', '--refresh']); // best-effort: drop stale mtime entries
    const onBase = (await gitOut(mainDir, ['symbolic-ref', '--short', 'HEAD'])) === base;
    const dirty = (await git(mainDir, ['diff-index', '--quiet', 'HEAD'])).code !== 0
      || !!(await gitOut(mainDir, ['ls-files', '--others', '--exclude-standard']));
    if (onBase && !dirty && (await git(mainDir, ['merge', '--ff-only', `origin/${base}`])).code === 0) return;

    const why = !onBase ? `HEAD is on a different branch (not ${base})`
      : dirty ? `${base} has real uncommitted changes`
      : `local ${base} has diverged from origin/${base}`;
    log(`WARNING: canonical checkout ${mainDir} left ${behind} commit(s) behind origin/${base} — ${why}. Deploys from here ship STALE code; reconcile with \`git -C ${mainDir} pull --rebase\`.`);
  } catch { /* best-effort; never block a land */ }
}

// After done/abort, cd the shell back to the workspace root — unless we're inside the
// agent (--in-claude), where we can't cd the agent's shell. In that case, if the
// removal just deleted the worktree that IS the agent's cwd, warn it explicitly:
// otherwise its NEXT Bash call dies with `uv_cwd ENOENT` from the now-deleted dir
// (the same failure the gw.sh wrapper guards against for the user's own shell).
function finishCd(flags: Flags): void {
  if (!flags.inClaude) { emit('CD', REPO_ROOT); return; }
  emit('NONE');
  let cwdGone = false;
  try { if (!fs.existsSync(process.cwd())) cwdGone = true; } catch { cwdGone = true; }
  if (cwdGone) log(`this session's worktree is gone — run \`cd ${REPO_ROOT}\` before any further commands (the shell is now in a deleted directory).`);
}

// ── abort ────────────────────────────────────────────────────────────────────

// One line per farm that changed; a loud warning for real files an `npm install`
// inside the worktree left where gw's links should be.
function logRelink(session: string, results: Array<{ repo: RepoKey; rel: string; report: RelinkReport }>): void {
  for (const { repo, rel, report } of results) {
    if (report.added.length || report.removed.length) {
      log(`[${repo}] ${session} ${rel}: relinked to canonical (+${report.added.length} -${report.removed.length})${report.added.length ? `, new: ${report.added.slice(0, 5).join(', ')}${report.added.length > 5 ? ', ...' : ''}` : ''}`);
    }
    if (report.foreign.length) {
      log(`[${repo}] ${session} ${rel}: WARNING real files where gw links belong (${report.foreign.slice(0, 5).join(', ')}${report.foreign.length > 5 ? ', ...' : ''}). Something ran npm install in this worktree. Delete them and run \`gw relink ${session}\`; install deps in the canonical checkout only.`);
    }
  }
}

// `gw relink [<id>|--all]`: rebuild node_modules farms against the canonical install.
// Run after `npm install` in a canonical checkout so open sessions see new deps.
async function cmdRelink(flags: Flags): Promise<void> {
  const sessions = flags.all ? listSessions(WORKTREES_DIR) : [resolveSession(flags)].filter((s): s is string => !!s);
  if (!sessions.length) die('no gw session: run inside a session worktree, pass its id (gw relink WT-NNN), or use --all.');
  for (const id of sessions) {
    const results = relinkSession(WORKTREES_DIR, id);
    logRelink(id, results);
    if (results.every((r) => !r.report.added.length && !r.report.removed.length && !r.report.foreign.length)) log(`${id}: node_modules already match canonical.`);
  }
  emit('NONE');
}

async function cmdAbort(flags: Flags): Promise<void> {
  const session = resolveSession(flags);
  if (!session) { log('no gw session here — run from inside a session, or pass the session id (gw abort WT-NNN).'); return finishCd(flags); }
  // Show exactly what would be discarded BEFORE any decision, so neither a human nor
  // an agent throws away work sight-unseen.
  const unlanded = await sessionUnlanded(session);
  if (unlanded.length) log(`${session} has UNLANDED work:\n  ${unlanded.join('\n  ')}`);
  if (!flags.yes) {
    if (flags.inClaude) {
      // An agent can't answer an interactive prompt — historically we just proceeded,
      // which let /abort silently destroy real work. Now: discarding NOTHING is safe to
      // do unprompted; discarding unlanded work requires an explicit --yes (the /abort
      // skill confirms with the user, then re-runs with --yes).
      if (unlanded.length) {
        die(`refusing to discard ${session}: it has unlanded work (above) and no --yes was given.\nIf the user really wants it gone, re-run: gw abort ${session} --yes\nTo keep the work instead, land it with /done.`);
      }
    } else if (!(await confirm(`discard session ${session} (all repos${unlanded.length ? ', INCLUDING the unlanded work above' : ''})? [y/N] `))) { log('kept.'); return; }
  }
  await removeSession(WORKTREES_DIR, session, REPO_KEYS, `gw/${session}`);
  log(`discarded ${session}`);
  fireHook('abort', { id: session });
  return finishCd(flags);
}

// ── install / doctor: first-run shell wiring + environment check ──────────────

// The exact line a shell rc needs so the `gw` function exists in every new shell.
// Always an ABSOLUTE path to THIS checkout's gw.sh — never a hardcoded ~/gw — so gw
// works no matter where it was cloned.
function sourceLine(): string { return `source ${path.join(GW_HOME, 'gw.sh')}`; }

// rc files (that exist) already sourcing THIS gw.sh — so install is idempotent and
// doctor can report whether the shell is wired up. Accepts either the literal
// absolute path (what `gw install` writes) or a `source "$GW_HOME/gw.sh"` line
// paired with an `export GW_HOME=` set to this checkout — the setup gw.sh itself
// now prefers, since GW_HOME survives a shell-snapshot re-source that breaks
// self-location (see the GW_HOME guard in gw.sh).
// Shared rc files plus the per-machine ones dotfiles setups source from them
// (a dotfiles-managed ~/.zshrc usually ends with `source ~/.zshrc.local`).
const RC_FILES = ['.bashrc', '.zshrc', '.bash_profile', '.profile', '.zprofile', '.zshenv',
  '.zshrc.local', '.bashrc.local', '.shell_local'];

function rcFilesSourcing(): string[] {
  const marker = path.join(GW_HOME, 'gw.sh');
  const escaped = GW_HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const varSource = /source\s+"?\$\{?GW_HOME\}?\/gw\.sh"?/;
  const varExport = new RegExp(`export\\s+GW_HOME=["']?${escaped}["']?`);
  const out: string[] = [];
  for (const name of RC_FILES) {
    const p = path.join(os.homedir(), name);
    try {
      const content = fs.readFileSync(p, 'utf-8');
      if (content.includes(marker) || (varSource.test(content) && varExport.test(content))) out.push(p);
    } catch { /* absent */ }
  }
  return out;
}

// Best-guess rc for the user's login shell; overridable with --rc. gw.sh's path is
// machine-specific, so when the main rc is a symlink (a shared dotfiles repo) and a
// per-machine `<rc>.local` exists, write there instead of into the shared file.
function defaultRc(): string {
  const main = path.join(os.homedir(), (process.env.SHELL || '').includes('zsh') ? '.zshrc' : '.bashrc');
  const local = `${main}.local`;
  try {
    if (fs.lstatSync(main).isSymbolicLink() && fs.existsSync(local)) return local;
  } catch { /* main rc absent */ }
  return main;
}

// `gw install` — wire `gw` into the shell rc, idempotently. This is the ONE step a
// child process normally can't do for you, so we make it a first-class command (run it
// once as `npm run gw install` before the function exists). --print just emits the line
// (for piping/manual setups); --rc <path> targets a specific rc.
async function cmdInstall(flags: Flags): Promise<void> {
  const line = sourceLine();
  if (flags.print) { console.log(line); emit('NONE'); return; }

  const rc = flags.rc ? path.resolve(flags.rc) : defaultRc();
  const already = rcFilesSourcing();
  if (already.includes(rc)) { log(`already installed in ${rc} — nothing to do.`); emit('NONE'); return; }
  if (already.length) log(`note: gw.sh is also sourced from ${already.join(', ')}`);

  try {
    fs.appendFileSync(rc, `\n# gw — Grove Workspace\n${line}\n`);
  } catch (e) {
    log(`could not write ${rc}: ${e instanceof Error ? e.message : String(e)}`);
    log(`add this line to your shell rc by hand:\n  ${line}`);
    emit('NONE'); return;
  }
  log(`added to ${rc}:  ${line}`);
  log(`open a new shell (or: source ${rc}), then \`gw doctor\` to verify, and \`gw init\` in the dir that holds your repos.`);
  emit('NONE');
}

// `gw doctor` — preflight the environment so the next person sees ✓/✗ up front instead
// of discovering each gap mid-command. Exits non-zero only on a MISSING REQUIRED tool.
async function cmdDoctor(): Promise<void> {
  const tick = (ok: boolean) => (ok ? 'ok ' : '!! ');
  let missingRequired = false;

  const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
  const nodeOk = nodeMajor >= 18;
  if (!nodeOk) missingRequired = true;
  log(`${tick(nodeOk)}node ${process.versions.node}${nodeOk ? '' : ' — gw needs node >= 18'}`);

  // gw.sh prefers the local tsx; npx is a slow fallback. Treat a missing local tsx as
  // a required gap — it means `npm install` wasn't run here.
  const tsxOk = fs.existsSync(path.join(GW_HOME, 'node_modules', '.bin', 'tsx'));
  if (!tsxOk) missingRequired = true;
  log(`${tick(tsxOk)}tsx (local)${tsxOk ? '' : ` — run 'npm install' in ${GW_HOME}`}`);

  const tools: Array<[string, boolean, string]> = [
    ['git', true, 'required for everything'],
    ['gh', false, 'only for --pr and `gw init --repo`'],
    ...AGENT_TABLE.map((a): [string, boolean, string] => [a.binary, false, a.doctorNote]),
  ];
  for (const [bin, required, note] of tools) {
    const found = (await run('bash', ['-lc', `command -v ${bin}`])).code === 0;
    if (required && !found) missingRequired = true;
    log(`${tick(found || !required)}${pad(bin, 8)}${found ? '' : ` missing — ${note}`}`);
  }

  const sourced = rcFilesSourcing();
  log(sourced.length
    ? `ok shell: gw.sh sourced from ${sourced.join(', ')}`
    : `!! shell: gw.sh not sourced in any rc — run \`gw install\` (or add: ${sourceLine()})`);

  // gw.sh exports GW_HOME when sourced; agent shells that rebuild `gw` from a snapshot
  // (Claude Code) depend on it. Unset here = an old gw.sh was sourced, or a stale shell.
  log(process.env.GW_HOME
    ? `ok GW_HOME=${process.env.GW_HOME}`
    : `.. GW_HOME not exported — agent shells (e.g. Claude Code) may fail to find gw; open a new shell (and restart the agent)`);

  // Herdr is optional: only `gw start --herdr` (or "herdr": true) needs it.
  if (inHerdr()) {
    const herdrOk = (await run('bash', ['-lc', 'command -v herdr'])).code === 0;
    log(`${tick(herdrOk)}herdr: inside workspace ${process.env.HERDR_WORKSPACE_ID}${herdrOk ? '; gw start --herdr available' : ', but the herdr CLI is not on PATH'}`);
  } else {
    log('.. herdr: not inside Herdr (gw start --herdr needs a Herdr pane)');
  }

  // Workspace is optional — doctor runs anywhere. Report it if we're in one.
  try {
    const w = loadWorkspace();
    log(`ok workspace: ${w.root} (${w.repoKeys.length} repo(s): ${w.repoKeys.join(', ')})`);
  } catch {
    log(`.. workspace: no ${CONFIG_NAME} here — run \`gw init\` in the dir that holds your repos`);
  }

  if (missingRequired) { die('doctor: missing required tools above.'); }
  log('doctor: all required tools present.');
  emit('NONE');
}

// ── setup ────────────────────────────────────────────────────────────────────

function tsxCmd(): string {
  const tsxBin = path.join(GW_HOME, 'node_modules', '.bin', 'tsx');
  return fs.existsSync(tsxBin) ? `"${tsxBin}"` : 'npx --yes tsx';
}

// The agent-guidance block gw keeps in a workspace's CLAUDE.md (Claude) and AGENTS.md
// (Codex and others), between markers so re-running setup refreshes it in place and never
// touches the rest of the file. The workspace root is not a git repo, so this is the
// only thing that gets this guidance to agents started there.
const BLOCK_BEGIN = '<!-- gw:begin (managed by `gw setup` — edits inside are overwritten) -->';
const BLOCK_END = '<!-- gw:end -->';
function upsertAgentBlock(file: string, block: string): 'created' | 'updated' | 'unchanged' {
  const wrapped = `${BLOCK_BEGIN}\n${block.trimEnd()}\n${BLOCK_END}\n`;
  let cur: string | null = null;
  try { cur = fs.readFileSync(file, 'utf-8'); } catch { /* absent */ }
  if (cur === null) { fs.writeFileSync(file, wrapped); return 'created'; }
  const start = cur.indexOf('<!-- gw:begin'), end = cur.indexOf(BLOCK_END);
  const next = start >= 0 && end > start
    ? cur.slice(0, start) + wrapped + cur.slice(end + BLOCK_END.length).replace(/^\n/, '')
    : `${cur.trimEnd()}\n\n${wrapped}`;
  if (next === cur) return 'unchanged';
  fs.writeFileSync(file, next);
  return 'updated';
}
function installAgentGuidance(): void {
  const tpl = path.join(GW_HOME, 'templates', 'workspace-agents.md');
  if (!fs.existsSync(tpl)) { log(`MISSING template ${tpl}`); return; }
  const repos = REPO_KEYS.map((k) => `\`${path.relative(REPO_ROOT, REPOS[k].dir) || k}/\``).join(', ');
  const block = fs.readFileSync(tpl, 'utf-8').replaceAll('{{REPOS}}', repos);
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    const r = upsertAgentBlock(path.join(REPO_ROOT, name), block);
    log(`${r} gw agent guidance in ${path.join(REPO_ROOT, name)}`);
  }
}

// Install the write guard (hooks/guard.mjs) as a PreToolUse hook in the workspace's
// .claude/settings.json, merged in place: other hooks and settings are kept, and an
// existing gw guard entry is refreshed rather than duplicated. Project-level, so it
// covers every Claude session started anywhere in the workspace, worktrees included.
const GUARD_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit|Bash'; // Bash: npm install inside a worktree
function installClaudeGuard(): void {
  const file = path.join(REPO_ROOT, '.claude', 'settings.json');
  let settings: Record<string, unknown> = {};
  try { settings = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (e) {
    if (fs.existsSync(file)) { log(`!! ${file} is not valid JSON; write guard NOT installed: ${e instanceof Error ? e.message : String(e)}`); return; }
  }
  type HookEntry = { matcher?: string; hooks?: Array<{ type: string; command: string }> };
  const hooks = (settings.hooks ??= {}) as Record<string, HookEntry[]>;
  const pre = (hooks.PreToolUse ??= []);
  const command = `node "${path.join(GW_HOME, 'hooks', 'guard.mjs')}"`;
  const isGuard = (e: HookEntry) => e.hooks?.some((h) => h.command.includes('guard.mjs'));
  const kept = pre.filter((e) => !isGuard(e));
  const next = [...kept, { matcher: GUARD_MATCHER, hooks: [{ type: 'command', command }] }];
  const before = JSON.stringify(pre);
  hooks.PreToolUse = next;
  if (before === JSON.stringify(next)) { log(`ok  write guard already installed in ${file}`); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  log(`installed write guard (canonical checkouts read-only) -> ${file}`);
}

async function cmdSetup(): Promise<void> {
  const srcDir = path.join(GW_HOME, 'commands');
  const dstDir = path.join(os.homedir(), '.claude', 'commands');
  const skillRoots = AGENT_TABLE.filter((a) => a.skillsRoot).map((a) => a.skillsRoot!());
  fs.mkdirSync(dstDir, { recursive: true });
  // Bake this machine's gw paths into the installed slash commands so /done works from
  // ANY repo's worktree (which has no gw checkout of its own — it must call gw by path).
  // The workspace is NOT baked in: the commands unset GW_ROOT and let gw discover the
  // workspace from the worktree they run in, so one install serves every workspace.
  const gwTs = fileURLToPath(import.meta.url);
  for (const f of ['done.md', 'df.md', 'abort.md', 'donedone.md', 'gw-sessions.md']) {
    const src = path.join(srcDir, f);
    if (!fs.existsSync(src)) { log(`MISSING command source ${src}`); continue; }
    const body = fs.readFileSync(src, 'utf-8').replaceAll('__GW_ROOT__', REPO_ROOT).replaceAll('__GW_TS__', gwTs).replaceAll('__GW_TSX__', tsxCmd());
    fs.writeFileSync(path.join(dstDir, f), body);
    log(`installed /${f.replace('.md', '')} -> ~/.claude/commands/${f}`);

    // Codex and Antigravity (agy) both expose reusable workflows as skills, not slash
    // commands. Keep one source of truth for the landing instructions, adapting only
    // the invocation name and safety flag, and install it to both agents' skill roots.
    const short = f.replace('.md', '');
    const skillName = short.startsWith('gw-') ? short : `gw-${short}`;
    const skillBody = body
      .replace(/^---\n/, `---\nname: ${skillName}\n`)
      .replaceAll('--in-claude', '--in-agent')
      .replaceAll(`/${short}`, `$${skillName}`);
    for (const skillsRoot of skillRoots) {
      const skillDir = path.join(skillsRoot, skillName);
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillBody);
      log(`installed $${skillName} -> ${path.join(skillDir, 'SKILL.md')}`);
    }
  }
  installAgentGuidance();
  installClaudeGuard();
  for (const k of REPO_KEYS) log(`${fs.existsSync(path.join(REPOS[k].dir, '.git')) ? 'ok' : '!!'}  ${k} repo at ${REPOS[k].dir}`);
  for (const bin of ['git', 'gh', ...AGENT_TABLE.map((a) => a.binary), 'node']) log(`${(await run('bash', ['-lc', `command -v ${bin}`])).code === 0 ? 'ok' : '!!'}  ${bin}`);
  log(rcFilesSourcing().length ? `shell: gw.sh already sourced (gw doctor to verify).` : `enable the gw command:  gw install   (adds '${sourceLine()}' to your shell rc)`);
}

async function ghHandle(dir: string): Promise<string> {
  const email = await gitOut(dir, ['config', 'user.email']);
  if (email.includes('@')) return slugify(email.split('@')[0]) || 'dev';
  return slugify(await gitOut(dir, ['config', 'user.name'])) || 'dev';
}

// ── status: one glance at every repo + worktree ──────────────────────────────

interface WtStatus { dir: string; branch: string; uncommitted: number; untracked: number; ahead: number; behind: number; hasUpstream: boolean; }

async function worktreeStatus(wt: string): Promise<WtStatus> {
  const porcelain = (await gitOut(wt, ['status', '--porcelain'])).split('\n').filter(Boolean);
  const untracked = porcelain.filter(l => l.startsWith('??')).length;
  const head = await gitOut(wt, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const hasUpstream = (await git(wt, ['rev-parse', '--abbrev-ref', '@{u}'])).code === 0;
  let ahead = 0, behind = 0;
  if (hasUpstream) {
    const [b, a] = (await gitOut(wt, ['rev-list', '--left-right', '--count', '@{u}...HEAD'])).split(/\s+/).map(Number);
    behind = b || 0; ahead = a || 0;
  }
  return { dir: wt, branch: head === 'HEAD' ? '(detached)' : head, uncommitted: porcelain.length - untracked, untracked, ahead, behind, hasUpstream };
}

const pad = (s: string, n: number): string => s.length >= n ? s : s + ' '.repeat(n - s.length);

async function cmdStatus(flags: Flags): Promise<void> {
  const sessions = listSessions(WORKTREES_DIR);
  // Cheap: only farms whose canonical install changed since they were linked.
  for (const id of sessions) logRelink(id, relinkSession(WORKTREES_DIR, id, REPO_KEYS, { onlyStale: true }));
  if (flags.json) {
    const nowSec = Math.floor(Date.now() / 1000);
    const out = [];
    for (const id of sessions) {
      const repos = [];
      for (const key of REPO_KEYS) {
        const wt = sessionRepoDir(WORKTREES_DIR, id, key);
        if (!fs.existsSync(path.join(wt, '.git'))) continue;
        const s = await worktreeStatus(wt);
        const unlanded = parseInt(await gitOut(wt, ['rev-list', '--count', `origin/${REPOS[key].base}..HEAD`]) || '0', 10);
        repos.push({ key, dir: wt, branch: s.branch, uncommitted: s.uncommitted, untracked: s.untracked, unpushed: s.ahead, unlandedCommits: unlanded });
      }
      const act = await sessionActivity(id);
      const unlanded = await sessionUnlanded(id);
      out.push({
        id, dir: sessionDir(WORKTREES_DIR, id), branch: `gw/${id}`, ...readSessionAgent(id), herdr: readSessionHerdr(id),
        hasUnlandedWork: unlanded.length > 0, unlanded, startedAt: act.start, lastActivityAt: act.last,
        idleSeconds: act.last === null ? null : nowSec - act.last, repos,
      });
    }
    console.log(JSON.stringify({ root: REPO_ROOT, sessions: out }, null, 2));
    emit('NONE');
    return;
  }
  if (!sessions.length) { console.log('\nNo active gw sessions. `gw start` to begin one.'); emit('NONE'); return; }
  let dirty = 0;
  for (const session of sessions) {
    const herdr = readSessionHerdr(session);
    console.log(`\n${session}${herdr ? `  (herdr tab ${herdr.tab}, pane ${herdr.pane}${herdr.open === false ? ', closed' : ''})` : ''}`);
    for (const repo of REPO_KEYS) {
      const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
      if (!fs.existsSync(path.join(wt, '.git'))) continue;
      const s = await worktreeStatus(wt);
      if (s.uncommitted || s.ahead) dirty++;
      const notes: string[] = [];
      if (s.uncommitted) notes.push(`${s.uncommitted} uncommitted`);
      if (s.untracked) notes.push(`${s.untracked} untracked`);
      if (s.ahead) notes.push(`${s.ahead} unpushed`);
      console.log(`  ${s.uncommitted === 0 && s.ahead === 0 ? 'ok ' : '!! '}${pad(repo, 12)} ${pad(s.branch, 26)} ${notes.join(', ') || 'clean'}`);
    }
  }
  console.log(dirty === 0
    ? '\nAll sessions clean (committed or empty). (untracked-only entries are fine.)'
    : `\n${dirty} worktree(s) have uncommitted or unpushed work — see the !! lines above.`);
  emit('NONE');
}

// ── ready: the "done-done" check ─────────────────────────────────────────────

/** When a session started and when anything last happened in it, as unix timestamps
 *  (seconds), across its repo worktrees. Start = the OLDEST branch-reflog entry
 *  (branch creation). Last = the newest reflog entry OR the newest mtime of a
 *  dirty/untracked file, whichever is later — the reflog alone only moves on
 *  commits/resets, so a session with purely uncommitted edits would otherwise
 *  report its creation time as its last activity. Nulls when no repo has a
 *  readable reflog. The session branch tip COMMIT date is the wrong signal (an
 *  unchanged session points at the base commit, which can predate the session). */
async function sessionActivity(session: string): Promise<{ start: number | null; last: number | null }> {
  let start: number | null = null, last: number | null = null;
  const bump = (ts: number) => { if (last === null || ts > last) last = ts; };
  for (const repo of REPO_KEYS) {
    const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
    if (!fs.existsSync(path.join(wt, '.git'))) continue;
    const reflog = (await gitOut(wt, ['reflog', 'show', '--date=unix', `gw/${session}`])).split('\n').filter(Boolean);
    const newest = reflog[0]?.match(/@\{(\d+)\}/);
    const oldest = reflog[reflog.length - 1]?.match(/@\{(\d+)\}/);
    if (newest) bump(parseInt(newest[1], 10));
    if (oldest) { const ts = parseInt(oldest[1], 10); if (start === null || ts < start) start = ts; }
    // Uncommitted work: the newest mtime among dirty/untracked paths. -z so paths
    // with spaces parse; a rename entry carries a second (origin) path — skip it.
    const porcelain = (await gitOut(wt, ['status', '--porcelain', '-z'])).split('\0').filter(Boolean);
    for (let i = 0; i < porcelain.length; i++) {
      const entry = porcelain[i];
      if (entry.length < 4) continue;
      if (entry[0] === 'R' || entry[0] === 'C') i++; // consume the rename/copy origin path
      try { bump(Math.floor(fs.lstatSync(path.join(wt, entry.slice(3))).mtimeMs / 1000)); } catch { /* vanished mid-scan */ }
    }
  }
  return { start, last };
}

/** Per-session unlanded summary: untracked counts here (unlike `status`) because a
 *  /done would `git add -A` them. Returns the notes per repo (empty = nothing to land). */
async function sessionUnlanded(session: string): Promise<string[]> {
  const unlanded: string[] = [];
  for (const repo of REPO_KEYS) {
    const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
    if (!fs.existsSync(path.join(wt, '.git'))) continue;
    const s = await worktreeStatus(wt);
    const ahead = parseInt(await gitOut(wt, ['rev-list', '--count', `origin/${REPOS[repo].base}..HEAD`]) || '0', 10);
    const notes: string[] = [];
    if (s.uncommitted) notes.push(`${s.uncommitted} uncommitted`);
    if (s.untracked) notes.push(`${s.untracked} untracked`);
    if (ahead) notes.push(`${ahead} unlanded commit(s)`);
    if (notes.length) unlanded.push(`${repo}: ${notes.join(', ')}`);
  }
  return unlanded;
}

async function cmdReady(flags: Flags): Promise<void> {
  const problems: string[] = [];
  const nowSec = Math.floor(Date.now() / 1000);
  // --json: the same checks (including the --ff-only advance), reported as one object
  // on stdout instead of the human lines. Exit code is unchanged: 0 = ready.
  const say = (line: string): void => { if (!flags.json) console.log(line); };
  const report = {
    ready: false, root: REPO_ROOT,
    sessions: [] as Array<{ id: string; unlanded: string[]; blocking: boolean; startedAt: number | null; lastActivityAt: number | null }>,
    repos: [] as Array<{ key: string; dir: string; base: string; branch: string; notes: string[]; blocking: boolean }>,
    warnings: [] as string[], problems,
  };

  const sessions = listSessions(WORKTREES_DIR);
  for (const session of sessions) {
    const unlanded = await sessionUnlanded(session);
    const act = await sessionActivity(session);
    const age = activityLabel(act.start, act.last, nowSec);
    report.sessions.push({ id: session, unlanded, blocking: unlanded.length > 0, startedAt: act.start, lastActivityAt: act.last });
    if (unlanded.length) {
      say(`!! ${session} — ${unlanded.join('; ')}${age}`);
      problems.push(`${session} has unlanded work — finish it (gw start ${session}, then /done) or discard it (gw abort ${session}).`);
    } else {
      say(`ok ${session} — open but unchanged${age}; idle, not blocking — gw abort ${session} (or gw prune) to tidy up`);
    }
  }
  if (!sessions.length) say('ok no open gw sessions');

  // Canonical checkouts: fetch, fast-forward where safe, then require each to sit
  // exactly on origin/<base> with no uncommitted tracked changes.
  for (const repo of REPO_KEYS) {
    const dir = REPOS[repo].dir, base = REPOS[repo].base;
    await git(dir, ['fetch', 'origin', base]);
    const branch = (await gitOut(dir, ['symbolic-ref', '--short', 'HEAD'])) || '(detached)';
    const porcelain = (await gitOut(dir, ['status', '--porcelain'])).split('\n').filter(Boolean);
    const untracked = porcelain.filter((l) => l.startsWith('??')).length;
    const modified = porcelain.length - untracked;
    let [behind, ahead] = (await gitOut(dir, ['rev-list', '--left-right', '--count', `origin/${base}...HEAD`])).split(/\s+/).map(Number);
    behind = behind || 0; ahead = ahead || 0;

    let ffNote = '';
    if (branch === base && behind > 0 && ahead === 0) {
      if ((await git(dir, ['merge', '--ff-only', `origin/${base}`])).code === 0) { ffNote = `fast-forwarded ${behind} commit(s)`; behind = 0; }
    }

    const notes: string[] = [];
    if (ffNote) notes.push(ffNote);
    if (branch !== base) notes.push(`on '${branch}', not ${base}`);
    if (modified) notes.push(`${modified} uncommitted change(s)`);
    if (ahead) notes.push(`${ahead} local commit(s) not on origin/${base}`);
    if (behind) notes.push(`${behind} commit(s) behind origin/${base}`);
    if (untracked) notes.push(`${untracked} untracked (not blocking)`);
    const blocking = branch !== base || modified > 0 || ahead > 0 || behind > 0;
    report.repos.push({ key: repo, dir, base, branch, notes, blocking });
    say(`${blocking ? '!! ' : 'ok '}${pad(repo, 12)} ${notes.join(', ') || `exactly origin/${base}`}`);
    if (blocking) problems.push(`${repo} checkout (${dir}) is not origin/${base} — a deploy from it would not ship what landed.`);
  }

  // Warn dirs: published-but-not-gw-managed checkouts. Warn, never block.
  for (const wd of WS.warnDirs) {
    const dir = path.isAbsolute(wd.dir) ? wd.dir : path.join(REPO_ROOT, wd.dir);
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    const s = await worktreeStatus(dir);
    const notes: string[] = [];
    if (s.uncommitted) notes.push(`${s.uncommitted} uncommitted`);
    if (s.ahead) notes.push(`${s.ahead} unpushed`);
    if (notes.length) {
      report.warnings.push(`${wd.label} (${dir}): ${notes.join(', ')}`);
      say(`.. ${wd.label} — ${notes.join(', ')} (not gw-managed; commit/push it directly — warning only)`);
    }
  }

  report.ready = problems.length === 0;
  if (flags.json) console.log(JSON.stringify(report, null, 2));
  if (problems.length) {
    say('\nNOT done-done:');
    for (const p of problems) say(`  - ${p}`);
    emit('NONE');
    process.exit(1);
  }
  say(`\nREADY — nothing unlanded; ${REPO_KEYS.join(', ')} are exactly origin/<base>.`);
  emit('NONE');
}

// ── prune: remove fully-landed, idle sessions ────────────────────────────────

/** "2d" / "12h" / "30m" / "90s" → seconds. Bare number = seconds. NaN-safe → 0. */
function parseDuration(s: string): number {
  if (!s) return 0;
  const m = /^(\d+)\s*([smhd]?)$/i.exec(s.trim());
  if (!m) return 0;
  const n = parseInt(m[1], 10);
  return n * ({ s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase()] ?? 1);
}

async function cmdPrune(flags: Flags): Promise<void> {
  const minAge = parseDuration(flags.olderThan);
  const nowSec = Math.floor(Date.now() / 1000);
  const sessions = listSessions(WORKTREES_DIR);
  if (!sessions.length) { console.log('No gw sessions.'); emit('NONE'); return; }

  const removable: string[] = [];
  for (const session of sessions) {
    const unlanded = await sessionUnlanded(session);
    const { start, last } = await sessionActivity(session);
    const age = activityLabel(start, last, nowSec);
    if (unlanded.length) { console.log(`keep ${session} — has unlanded work: ${unlanded.join('; ')}${age}`); continue; }
    const ageSec = last === null ? Infinity : nowSec - last;
    if (ageSec < minAge) { console.log(`keep ${session} — landed/idle but too recent${age}`); continue; }
    removable.push(session);
    console.log(`${flags.dryRun ? 'would remove' : 'remove'} ${session} — landed/idle${age}`);
  }

  if (!removable.length) { console.log('\nNothing to prune.'); emit('NONE'); return; }
  if (flags.dryRun) { console.log(`\n${removable.length} session(s) would be pruned (dry run).`); emit('NONE'); return; }
  if (!flags.yes && !(await confirm(`\nprune ${removable.length} idle session(s)? [y/N] `))) { console.log('kept.'); emit('NONE'); return; }
  for (const session of removable) { await removeSession(WORKTREES_DIR, session, REPO_KEYS, `gw/${session}`); console.log(`pruned ${session}`); }
  emit('NONE');
}

// ── init: scaffold a workspace ───────────────────────────────────────────────

/** Normalize a git remote URL to "owner/repo". "" if it can't. */
function slugFromRemote(url: string): string {
  const m = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : '';
}

/** Autodetect a repo's gw config from its checkout. */
async function detectRepo(root: string, dir: string): Promise<RawConfig['repos'][number]> {
  const key = path.basename(dir);
  const slug = slugFromRemote(await gitOut(dir, ['remote', 'get-url', 'origin']));
  // base = origin's default branch, else current branch, else main.
  let base = '';
  const head = await gitOut(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD']); // refs/remotes/origin/main
  if (head) base = head.split('/').pop() || '';
  if (!base) base = (await gitOut(dir, ['symbolic-ref', '--short', 'HEAD'])) || 'main';

  const linkPaths: string[] = [];
  if (fs.existsSync(path.join(dir, 'node_modules'))) linkPaths.push('node_modules');
  if (fs.existsSync(path.join(dir, '.env'))) linkPaths.push('.env');

  // gate: prefer an npm script, else a justfile recipe, else none.
  let gate: string[] | null = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'));
    const scripts = pkg.scripts ?? {};
    const pick = ['test:fast', 'test:smoke', 'test:ci', 'test'].find((s) => scripts[s]);
    if (pick) gate = ['npm', 'run', pick];
  } catch { /* no package.json */ }
  if (!gate && fs.existsSync(path.join(dir, 'justfile'))) {
    const jf = fs.readFileSync(path.join(dir, 'justfile'), 'utf-8');
    const recipe = ['test-fast', 'test'].find((r) => new RegExp(`^${r}:`, 'm').test(jf));
    if (recipe) gate = ['just', recipe];
  }

  const out: RawConfig['repos'][number] = { key, dir: path.relative(root, dir) || '.', slug, base, linkPaths };
  if (gate) out.gate = gate;
  return out;
}

async function cmdInit(flags: Flags): Promise<void> {
  const root = process.env.GW_ROOT ? path.resolve(process.env.GW_ROOT) : process.cwd();
  const configPath = path.join(root, CONFIG_NAME);
  if (fs.existsSync(configPath) && !flags.force) die(`${configPath} already exists. Edit it, or re-run with --force to regenerate.`);

  // Clone any repos named with --repo owner/name (skips ones already present).
  for (const spec of flags.repoFlags) {
    const name = spec.split('/').pop() || spec;
    const dest = path.join(root, name);
    if (fs.existsSync(dest)) { log(`${name} already present — skipping clone`); continue; }
    log(`cloning ${spec} -> ${name} ...`);
    const c = await run('gh', ['repo', 'clone', spec, dest], { onStdout: (s) => process.stderr.write(s) });
    if (c.code !== 0) die(`clone failed for ${spec}: ${c.stderr.trim().split('\n').pop()}`);
  }

  // Discover sibling git checkouts directly under root (skip the worktrees dir).
  const entries = fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== '.worktrees' && !e.name.startsWith('.'))
    .filter((e) => fs.existsSync(path.join(root, e.name, '.git')))
    .map((e) => path.join(root, e.name))
    .sort();
  if (!entries.length) die(`no git repos found under ${root}. Clone them here first (or pass --repo owner/name), then re-run gw init.`);

  const repos = [];
  for (const dir of entries) { const r = await detectRepo(root, dir); repos.push(r); log(`detected ${r.key} (${r.slug || 'no remote'}, base ${r.base}, gate ${r.gate ? r.gate.join(' ') : 'none'})`); }

  // No `agents` override here: loadWorkspace() already merges every
  // DEFAULT_AGENTS entry (claude, codex, agy - see config.ts) in as the
  // baseline, so a scaffolded config that hand-restated one agent's presets
  // (this used to duplicate codex's models/launcher verbatim) would only
  // ever go stale relative to that one real source of truth. Nothing to
  // override by default; `gw.config.json agents.<key>` stays the documented
  // way to customize one later.
  const config: RawConfig = {
    base: 'main',
    launcher: DEFAULT_LAUNCHER,
    namer: DEFAULT_NAMER,
    defaultAgent: 'claude',
    brandColor: DEFAULT_BRAND,
    repos,
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
  log(`wrote ${configPath}`);

  // Bind the fresh config and install agent commands/skills.
  bind(loadWorkspace(root));
  await cmdSetup();

  log('');
  log('next:');
  log(`  1. review ${CONFIG_NAME} (gates are best-guesses — fix any that are wrong)`);
  log(`  2. enable the gw command:  gw install   (or add by hand: ${sourceLine()})`);
  log(`  3. open a new shell, \`gw doctor\` to verify, then \`gw start\` from ${root}`);
}

// ── flags + dispatch ─────────────────────────────────────────────────────────

interface Flags {
  dryRun: boolean; noCheck: boolean; noLock: boolean; noSync: boolean; quick: boolean; full: boolean; pr: boolean; inClaude: boolean; yes: boolean;
  echoPrompt: boolean; simulatePushReject: boolean; force: boolean; print: boolean;
  noContinue: boolean; new: boolean; show: boolean; help: boolean; noLaunch: boolean; json: boolean;
  herdr: boolean; noHerdr: boolean; all: boolean;
  prompt: string | null; name: string;
  message: string; session: string; olderThan: string; repoFlags: string[]; rc: string; agent: string; model: string; effort: string;
  unknown: string[];
}
function parseFlags(argv: string[]): Flags {
  const f: Flags = {
    dryRun: false, noCheck: false, noLock: false, noSync: false, quick: false, full: false, pr: false, inClaude: false, yes: false,
    echoPrompt: false, simulatePushReject: false, force: false, print: false,
    noContinue: false, new: false, show: false, help: false, noLaunch: false, json: false,
    herdr: false, noHerdr: false, all: false,
    prompt: null, name: '',
    message: '', session: '', olderThan: '', repoFlags: [], rc: '', agent: '', model: '', effort: '', unknown: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') f.dryRun = true;
    else if (a === '--no-check') f.noCheck = true;
    else if (a === '--no-lock') f.noLock = true;
    else if (a === '--no-sync') f.noSync = true;
    else if (a === '--quick') f.quick = true;
    else if (a === '--full') f.full = true;
    else if (a === '--pr') f.pr = true;
    else if (a === '--in-claude' || a === '--in-agent') f.inClaude = true;
    else if (a === '--yes' || a === '-y') f.yes = true;
    else if (a === '--force') f.force = true;
    else if (a === '--no-continue') f.noContinue = true;
    else if (a === '--new') f.new = true;
    else if (a === '--show') f.show = true;
    else if (a === '--no-launch') f.noLaunch = true;
    else if (a === '--json') f.json = true;
    else if (a === '--herdr') f.herdr = true;
    else if (a === '--no-herdr') f.noHerdr = true;
    else if (a === '--all') f.all = true;
    else if (a === '--prompt') f.prompt = argv[++i] ?? '';
    else if (a === '--name') f.name = argv[++i] ?? '';
    else if (a === '--echo-prompt') f.echoPrompt = true;
    else if (a === '--simulate-push-reject') f.simulatePushReject = true;
    else if (a === '--print') f.print = true;
    else if (a === '--rc') f.rc = argv[++i] ?? '';
    else if (a === '--older-than') f.olderThan = argv[++i] ?? '';
    else if (a === '--repo') f.repoFlags.push(argv[++i] ?? '');
    else if (a === '--agent') f.agent = argv[++i] ?? '';
    else if (a === '--model') f.model = argv[++i] ?? '';
    else if (a === '--effort') f.effort = argv[++i] ?? '';
    else if (a === '-m' || a === '--message') f.message = argv[++i] ?? '';
    else if (a === '-h' || a === '--help') f.help = true;
    else if (!a.startsWith('-') && !f.session) f.session = a; // positional: session-id for start(resume)/done/abort
    else if (a.startsWith('-')) f.unknown.push(a); // unrecognized flag — rejected, never silently ignored
  }
  return f;
}

const HELP = `gw — Grove Workspace

  gw install [--rc <file>] [--print]          wire the gw command into your shell rc
  gw doctor                                   check tools + shell wiring (run this first)
  gw init [--repo owner/name ...] [--force]   scaffold config + agent commands/skills
  gw start [WT-id] [--no-continue] [--new]    branch every repo, choose + launch an agent
           [--agent claude|codex|grok]
           [--model id] [--effort level]
           [--prompt text] [--name slug]
           [--no-launch] [--json]
           [--herdr|--no-herdr]
                                              (resume continues the prior conversation;
                                              --no-continue starts fresh, --new forces a
                                              new session even inside a worktree.
                                              For agents/scripts: --prompt skips stdin,
                                              --name skips the namer, --no-launch makes
                                              the worktrees without cd/launch and prints
                                              the dir, --json prints a JSON record.
                                              --herdr: inside Herdr, open the session in
                                              a new tab and launch the agent there, focus
                                              stays put; prints "<id> <tab>" or, with
                                              --json, the record plus its herdr ids.
                                              "herdr": true in config makes it the default
                                              inside Herdr; --no-herdr launches here)
  gw done [--pr] [--no-check] [--no-lock]     merge origin/<base> in, gate, then
          [--no-sync] [--quick|--full]        squash-merge each changed repo
          [-m msg]                            (one gate at a time per workspace, or
                                              per repo with "gateLock": "repo";
                                              --no-lock runs concurrently anyway;
                                              --no-sync skips the pre-gate merge;
                                              --quick runs each repo's lighter,
                                              diff-scoped gateQuick; --full forces
                                              the full gate even where a repo
                                              defaults to quick via gateQuickDefault;
                                              a changed file matching a repo's
                                              gateWideWhen runs its gateWide instead)
  gw done --show                              preview per-repo diff to be landed (read-only)
  gw abort [WT-id] [--yes]                    discard a session's work (shows what's
                                              unlanded first; refuses unlanded work
                                              in agent mode without --yes)
  gw status [--json]                          cross-repo + worktree status
  gw ready [--json]                           done-done check (safe to deploy?)
  gw size [WT-id] [--json]                    how big a session's change is: files, lines, areas, tests
  gw prune [--older-than 2d] [--dry-run]      remove landed, idle sessions
  gw relink [WT-id|--all]                     re-sync worktree node_modules links with
                                              the canonical install (run after npm
                                              install in a canonical checkout; done,
                                              start and status do it automatically)
  gw setup                                    (re)install Claude commands + Codex skills,
                                              refresh gw guidance in CLAUDE.md/AGENTS.md

Config: ${CONFIG_NAME} at the workspace root (GW_ROOT overrides discovery).`;

const [, , sub, ...rest] = process.argv;
const flags = parseFlags(rest);
(async () => {
  if (sub === undefined || sub === '--help' || sub === '-h' || sub === 'help') { console.log(HELP); return; }
  // `gw <sub> --help` prints usage and does NOTHING ELSE — never falls through to the
  // command (a stray `gw start --help` used to create a whole session). Unknown flags are
  // a hard error rather than being silently ignored on a session-mutating command.
  if (flags.help) { console.log(HELP); return; }
  if (flags.unknown.length) die(`unknown flag${flags.unknown.length > 1 ? 's' : ''}: ${flags.unknown.join(', ')}\n\n${HELP}`);
  if (sub === 'init') return cmdInit(flags);
  if (sub === 'install') return cmdInstall(flags);   // no workspace needed — wires the shell
  if (sub === 'doctor') return cmdDoctor();           // no workspace needed — checks the env

  bind(loadWorkspace());
  switch (sub) {
    case 'start': return cmdStart(flags);
    case 'done': return cmdDone(flags);
    case 'abort': return cmdAbort(flags);
    case 'status': return cmdStatus(flags);
    case 'ready': return cmdReady(flags);
    case 'size': return cmdSize(flags);
    case 'prune': return cmdPrune(flags);
    case 'relink': return cmdRelink(flags);
    case 'setup': return cmdSetup();
    default: die(`unknown subcommand "${sub}". use: install | doctor | init | start | done | abort | status | ready | size | prune | relink | setup`);
  }
})().catch((e) => die(e instanceof Error ? e.message : String(e)));
