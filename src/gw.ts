/**
 * gw — Grove Workspace: parallel, isolated agent work-sessions across many git repos,
 * with a safe one-shot land, a deploy-readiness check, and one queue per machine for
 * work that must not overlap.
 *
 * The commands. The `gw()` shell function in gw.sh does what a child process can't
 * (cd the shell, launch the interactive agent); this script does all the git, gate and
 * queue work and writes ONE directive line to the file named by $GW_OUT.
 *
 *   gw setup    make gw work here, safe to re-run: check the tools, wire the shell rc,
 *               make the workspace if there is none (asks first), install the slash
 *               commands, skills, guidance block and write guard. --check only reports.
 *               --all refreshes every workspace gw has used here (after moving gw).
 *   gw start    put EVERY repo on a fresh `gw/<name>` branch off origin/<base> under
 *               <root>/.worktrees/<id>/ and launch the agent there (or resume one).
 *               Agents/scripts: --prompt --name --json (no cd, no launch), or --herdr.
 *   gw done     for every repo actually changed: merge origin/<base> in, gate (in a
 *               shared turn on this machine), squash-merge to <base> and push, or --pr.
 *               All gates run before any merge, so one red gate lands nothing.
 *   gw abort    discard a session; <base> is never touched.
 *   gw status   every session (repos, size, Herdr tab) and this machine's turns.
 *   gw submit   (the agent in a session) gate and check, then record a submit: finished.
 *   gw ask / gw fail   (the agent) stop with a question / because it cannot finish.
 *   gw answer / gw review / gw wait   (the lead) answer, judge a submit, block until a
 *               task changes state (lib/tasks.ts; docs/spec-task-flow.md).
 *   gw land     the same as gw done; reuses a still-current submit's gate.
 *   gw preflight (also gw ready) safe to deploy? Nothing unlanded, every checkout exactly origin/<base>
 *               (fast-forwarded where it can be). Removes sessions idle 2 days with
 *               nothing to land.
 *   gw run      wait for a turn on this machine (--alone / --shared, --use <resource>),
 *               run the command, give the turn up when it ends (lib/turns.ts).
 *   gw log      the workspace's history: starts, gates, turns, lands, failures and
 *               aborts, from <root>/.gw/events.jsonl (lib/events.ts).
 *
 * Config (gw.config.json at the workspace root) defines the repos, per-repo gates,
 * base branch, launcher, namer, brand color, and optional session gate / warn dirs.
 * See config.ts. GW_ROOT overrides discovery; GW_BASE overrides the integration
 * branch (tests run against a disposable branch); GW_OUT names the directive file;
 * GW_TURNS_DIR the machine's queue (default ~/.local/share/gw/turns).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  setWorkspace,
  run, git, gitOut, slugify, smartSlug, claimId, parseId,
  ensureSession, removeSession, listSessions, resolveSessionFromCwd,
  assertIsolatedSession, isSessionWorktree, type RepoKey, type RunResult,
  sessionDir, sessionRepoDir, withRepoLandLock, stagedLinkPaths,
  landTmpRoot, landTmpDir, sweepLandTmp, activityLabel, toolchainArgv,
  relinkSession, uncommitted, type RelinkReport,
  branchWork, hiddenEdits, strayFiles, strayNote,
} from './lib/worktrees.js';
import { installPrePush } from './lib/prepush.js';
import { missingDepsHint } from './lib/deps.js';
import { promptBox } from './lib/prompt-box.js';
import { acquire, release, recordJob, listTurns, turnLine, whereIs, type Held, type TurnMode, type TurnRequest, type TurnView } from './lib/turns.js';
import { conventional, sessionSummary } from './lib/message.js';
import { makeEvent, appendEvent, eventsFile, readEvents, parseSince, sessionMatches, logLine, clock, type EventKind, type GwEvent } from './lib/events.js';
import { readStamp, stampAccepted, workTree, writeStamp, type Stamp } from './lib/stamps.js';
import { foldTask, STAGE, NEXT, STATE_EVENTS, type Task, type TaskState } from './lib/tasks.js';
import {
  loadWorkspace, hexAnsi, CONFIG_NAME,
  DEFAULT_LAUNCHER, DEFAULT_NAMER, DEFAULT_BRAND,
  type Workspace, type RawConfig, type RepoCfg, type AgentCfg,
} from './config.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url)); // .../gw/src
const GW_HOME = path.resolve(SCRIPT_DIR, '..');                  // the gw install root
// gw's own version (package.json). Bumped when a tool that reads gw (the Control agent)
// needs something new from it; `gw --version` and `gw status --json` report it.
const GW_VERSION: string = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(GW_HOME, 'package.json'), 'utf-8')).version ?? '0.0.0'; } catch { return '0.0.0'; }
})();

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
  rememberWorkspace(w.root);
}

// ── known workspaces ── every workspace gw has worked in on this machine, so
// `gw setup --all` can refresh them all (the write guard and the guidance block carry
// gw's install path, which goes stale when gw moves). Recorded on every bind, written
// only when the root is new; a root whose gw.config.json is gone is dropped by --all.
function workspacesFile(): string {
  return process.env.GW_WORKSPACES_FILE || path.join(os.homedir(), '.local', 'share', 'gw', 'workspaces.json');
}
function knownWorkspaces(): string[] {
  try {
    const v = JSON.parse(fs.readFileSync(workspacesFile(), 'utf-8'));
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}
function saveWorkspaces(roots: string[]): void {
  const file = workspacesFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify([...new Set(roots)].sort(), null, 2) + '\n');
  fs.renameSync(tmp, file);
}
function rememberWorkspace(root: string): void {
  const abs = path.resolve(root);
  const known = knownWorkspaces();
  if (known.includes(abs)) return;
  try { saveWorkspaces([...known, abs]); } catch (e) { log(`!! could not record workspace ${abs} in ${workspacesFile()}: ${e instanceof Error ? e.message : String(e)}`); }
}

function log(s: string): void { process.stderr.write(`gw: ${s}\n`); }
function die(msg: string): never {
  process.stderr.write(`gw: ${msg}\n`);
  // A turn held when gw stops here is given up by its process ending: say so first.
  for (const done of [...openTurns].reverse()) done({ failed: true });
  openTurns.clear();
  if (landing) { const id = landing; record('fail', id, { error: msg.slice(0, 2000) }); landing = null; }
  process.exit(1);
}

// ── events and hooks ── every event is appended to the workspace's log
// (<root>/.gw/events.jsonl, lib/events.ts: what `gw log` reads) and handed to every
// executable in the hooks dir, so a tool watching sessions (the Gipity Control agent)
// hears at once instead of polling:
//   start  a new session was created (before its agent launches)
//   gate   one gate of `gw done` passed or failed, with its duration
//   turn   a turn on this machine (gw run, a gate) waited, was held, was released
//   land   `gw done` landed every changed repo and removed the session
//   fail   `gw done` stopped (a gate failed, a repo didn't land, ...)
//   abort  `gw abort` discarded the session
// Each hook runs as `<hook> <event>` with one JSON object on stdin, at most 5 s, and
// can never change what gw does: a missing, slow or failing hook is logged and ignored.
// The dir is per machine, not per workspace: GW_HOOKS_DIR, else ~/.local/share/gw/hooks.
let landing: string | null = null; // the session `gw done` is landing, for a `fail` event
let fetchedLand = false; // that land is of a branch fetched from origin (gw land --fetch)
const openTurns = new Set<(extra?: Record<string, unknown>) => void>(); // logged turns held now, released by die()
function hooksDir(): string { return process.env.GW_HOOKS_DIR || path.join(os.homedir(), '.local', 'share', 'gw', 'hooks'); }
/** Log one event in the workspace at `root` and tell the hooks. Never fails a command. */
function record(event: EventKind, session: string | null, details: Record<string, unknown>, root: string | null = REPO_ROOT ?? null): void {
  if (!root) return;
  // A fetched land's events say so: what went wrong goes back to the builder who pushed it.
  if (fetchedLand && session === landing) details = { ...details, fetched: true };
  const e = makeEvent(root, event, session, details);
  if (!appendEvent(root, e)) log(`could not write the event log ${eventsFile(root)}`);
  fireHook(e, root);
}
// The hook's JSON: the event record (uid, at, machine, workspace, session, event,
// details), plus root, plus the details again at the top level and the session as
// `id`, as hooks before the event log got them.
function fireHook(e: GwEvent, root: string): void {
  let names: string[];
  try { names = fs.readdirSync(hooksDir()).sort(); } catch { return; }
  const input = JSON.stringify({ ...e.details, ...e, root, id: e.session });
  for (const name of names) {
    const file = path.join(hooksDir(), name);
    try { const st = fs.statSync(file); if (!st.isFile() || !(st.mode & 0o111)) continue; } catch { continue; }
    const r = spawnSync(file, [e.event], { input, timeout: 5000, stdio: ['pipe', 'ignore', 'pipe'], encoding: 'utf8' });
    if (r.error || r.status !== 0) log(`hook ${name} (${e.event}) failed: ${r.error ? r.error.message : `exit ${r.status}`}${r.stderr ? `: ${r.stderr.trim().slice(0, 200)}` : ''}`);
  }
}

// A command as the queue and the history show it. The cut falls between words: half a
// token would pass a check for secrets that the whole one does not.
function shortCmd(s: string): string {
  return s.length <= 300 ? s : `${s.slice(0, 296).replace(/\S*$/, '').trimEnd()} ...`;
}
// Linux refuses to start a program with one variable over 128 KB. A change that big is
// everything: '.', which test runners and linters take as the whole repo, never an empty
// list, which would read as nothing changed.
function changedFilesEnv(files: string): string { return Buffer.byteLength(files) > 100_000 ? '.' : files; }

// A turn on this machine with its events: `waited` the first time it has to wait,
// `held` once it starts, `released` when it is given up. A nested turn (its parent
// already covers it) is no new turn and records nothing. `root` is the workspace the
// work belongs to (null: outside any, nothing is logged).
async function acquireLogged(req: TurnRequest, root: string | null, session: string | null, onWait?: (blocking: string[]) => void): Promise<{ held: Held; done: (extra?: Record<string, unknown>) => void }> {
  const what = { mode: req.mode, uses: req.uses, cmd: req.cmd, ...(req.why ? { why: req.why } : {}) };
  let waited = false;
  const held = await acquire(req, (blocking) => {
    if (!waited) { waited = true; record('turn', session, { action: 'waited', ...what, behind: blocking }, root); }
    onWait?.(blocking);
  });
  if (held.nested) return { held, done: () => {} };
  record('turn', session, { action: 'held', turn: held.turn.id, ...what, waited_ms: held.waitedMs }, root);
  const t0 = Date.now();
  const done = (extra: Record<string, unknown> = {}): void => {
    if (!openTurns.delete(done)) return; // released once
    record('turn', session, { action: 'released', turn: held.turn.id, cmd: req.cmd, held_ms: Date.now() - t0, ...extra }, root);
  };
  openTurns.add(done);
  return { held, done };
}
async function withLoggedTurn<T>(req: TurnRequest, session: string | null, fn: (held: Held) => Promise<T>, onWait?: (blocking: string[]) => void): Promise<T> {
  const { held, done } = await acquireLogged(req, REPO_ROOT ?? null, session, onWait);
  try { return await fn(held); } finally { if (!held.nested) { release(held.turn); done(); } }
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
// It also says how a task ends (docs/spec-task-flow.md): every stop ends with gw submit,
// gw ask or gw fail, and the lead lands. The acceptance criteria and checks given to
// `gw start --accept/--accept-cmd` follow. The user's text rides verbatim, last, below a
// fence, so it's unmistakably THE task. Only used when there's a seed prompt: a plain
// (promptless) session is launched without any wrapper.
function wrapPrompt(id: string, prompt: string, accept: string[] = [], checks: string[] = []): string {
  const lines = [
    `You're in an isolated git worktree for one of several parallel sessions, labeled "${id}".`,
    'That label is only a short tag to tell sessions apart at a glance. It was auto-generated',
    "from the task and is NOT an instruction: it may be vague, narrow, or wrong, so don't act",
    'on it. Your task is exactly the message below the task line: follow its wording and scope',
    "(if it says investigate, investigate; don't assume a fix is wanted unless it asks for one).",
    '',
    'End every stop with exactly one of these, run in your shell:',
    '  gw submit --note "<what changed, one line>"',
    '                        finished: it commits, runs the gate and the checks below; if it fails, fix and run it',
    '                        again. The note becomes the commit message when your work lands',
    '  gw ask "<question>"   you need a decision before you can go on',
    '  gw fail "<reason>"    you cannot finish',
    'Then stop and wait. Do not land, merge or push: the lead does that.',
  ];
  if (accept.length || checks.length) {
    lines.push('', '─── done when ───', ...accept.map((a) => `- ${a}`), ...checks.map((c) => `- \`${c}\` passes (gw submit runs it)`));
  }
  lines.push('', '─── task ───', prompt);
  return lines.join('\n');
}

// The session folder's own Claude settings (<session>/.claude/settings.local.json),
// merged, never clobbered, on every start and resume. Claude Code reads project settings
// from the folder it starts in and NOT from its parents (checked 2026-12-20: a hook in the
// workspace's .claude never ran for an agent started in .worktrees/<id>/), so the write
// guard setup puts at the workspace root never reached a session agent. It goes here too.
// Also: agents record MCP-server approval per absolute project path, so every fresh
// session (a path never seen) would re-prompt; the servers in the root .mcp.json are
// pre-approved here so the launch is silent.
function seedSessionSettings(dir: string): void {
  const file = path.join(dir, '.claude', 'settings.local.json');
  let settings: Record<string, unknown> = {};
  try { settings = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (e) {
    if (fs.existsSync(file)) { log(`!! ${file} is not valid JSON; left as it is (no write guard in this session): ${e instanceof Error ? e.message : String(e)}`); return; }
  }
  let servers: string[] = [];
  try { servers = Object.keys(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.mcp.json'), 'utf-8')).mcpServers ?? {}); } catch { /* none */ }
  if (servers.length) {
    const enabled = new Set(Array.isArray(settings.enabledMcpjsonServers) ? settings.enabledMcpjsonServers as string[] : []);
    for (const s of servers) enabled.add(s);
    settings.enabledMcpjsonServers = [...enabled];
  }
  addGuard(settings);
  fs.mkdirSync(path.dirname(file), { recursive: true });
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
function writeSessionMarker(id: string, name: string, prompt: string, launch: string, accept: string[] = [], checks: string[] = []): void {
  const marker = {
    id, name, prompt: prompt.slice(0, 2000), started_at: new Date().toISOString(), launch, accept, checks,
    owner: {
      herdr_pane_id: process.env.HERDR_PANE_ID || null,
      claude_session_id: process.env.CLAUDE_CODE_SESSION_ID || null,
    },
  };
  fs.writeFileSync(path.join(sessionDir(WORKTREES_DIR, id), '.gw-session.json'), JSON.stringify(marker, null, 2) + '\n');
}
// The task's acceptance criteria (text) and checks (commands gw submit runs).
function readAcceptance(id: string): { accept: string[]; checks: string[] } {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(sessionDir(WORKTREES_DIR, id), '.gw-session.json'), 'utf-8'));
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    return { accept: list(m.accept), checks: list(m.checks) };
  } catch { return { accept: [], checks: [] }; }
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
// --permission-mode <mode>: replaces the mode the launcher sets (claude's and grok's
// launchers carry --permission-mode), or adds it for claude. Another agent has no such
// flag: refused, never passed through. For this launch only; a resume uses the config's.
function withPermissionMode(argv: string[], agentKey: string, mode: string): string[] {
  if (!mode) return argv;
  if (!/^[A-Za-z]{1,32}$/.test(mode)) die(`--permission-mode takes a mode name (auto, acceptEdits, plan, default...), got "${mode}".`);
  const i = argv.indexOf('--permission-mode');
  if (i >= 0 && i + 1 < argv.length) return [...argv.slice(0, i + 1), mode, ...argv.slice(i + 2)];
  if (agentKey !== 'claude') die(`--permission-mode is for claude; agent "${agentKey}" has no permission mode flag.`);
  return [argv[0], '--permission-mode', mode, ...argv.slice(1)];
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
    // A worktree folder someone deleted comes back, on the commits its branch still holds.
    const missing = REPO_KEYS.filter((k) => !fs.lstatSync(sessionRepoDir(WORKTREES_DIR, resumeId, k), { throwIfNoEntry: false }));
    if (missing.length) await ensureSession(WORKTREES_DIR, resumeId, `gw/${resumeId}`, missing);
    await assertIsolatedSession(WORKTREES_DIR, resumeId, REPO_KEYS);
    const selected = readSessionAgent(resumeId);
    const agent = WS.agents[selected.agent];
    const desc = describeSelection(selected);
    log(`resuming ${resumeId} with ${selected.agent}${desc ? ` (${desc})` : ''}`);
    if (selected.agent === 'claude') seedSessionSettings(sessionDir(WORKTREES_DIR, resumeId));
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
  withPermissionMode(agent.launcher, agentKey, flags.permissionMode); // refuse a bad mode before any worktree exists
  // A TTY choice carries its model + effort explicitly. Piped/scripted starts preserve
  // the provider defaults unless --model/--effort were passed (matching pre-picker behavior).
  const model = flags.model || picked?.model || (agentKey === 'claude' ? inferred : undefined) || null;
  const effort = flags.effort || (input.choice ? input.effort : null) || null;
  const claim = await claimId(slug);
  const id = claim.id;
  if (claim.via === 'offline') log(`${claim.reason}: this session is ${id}, named for this machine so it can't clash with another's ${id.split('-').slice(0, 2).join('-')}`);
  await ensureSession(WORKTREES_DIR, id, `gw/${id}`, REPO_KEYS);
  await assertIsolatedSession(WORKTREES_DIR, id, REPO_KEYS);
  const selected: SessionAgent = { agent: agentKey, model: model ?? null, effort };
  writeSessionAgent(id, selected);
  writeSessionMarker(id, slug, prompt, herdr ? 'herdr' : noLaunch(flags) ? 'scripted' : 'terminal', flags.accept, flags.acceptCmds);
  const desc = describeSelection(selected);
  log(`started ${id} (gw/${id}) across ${REPO_KEYS.join(', ')} with ${agentKey}${desc ? ` on ${desc}` : ''}`);
  if (agentKey === 'claude') seedSessionSettings(sessionDir(WORKTREES_DIR, id));
  const launcher = withPermissionMode(launchArgv(agent, agent.launcher, selected), agentKey, flags.permissionMode);
  record('start', id, { ...(flags.accept.length || flags.acceptCmds.length ? { accept: flags.accept, checks: flags.acceptCmds } : {}), title: slug, number: claim.n, claimed: claim.via, ...(claim.reason ? { claim_note: claim.reason } : {}), dir: sessionDir(WORKTREES_DIR, id), repos: REPO_KEYS, agent: agentKey, model: model ?? null, launch: herdr ? 'herdr' : noLaunch(flags) ? 'scripted' : 'terminal' });
  if (noLaunch(flags)) { reportSession(flags, id, selected, launcher, false); return; }
  const seed = prompt ? wrapPrompt(id, prompt, flags.accept, flags.acceptCmds) : '';
  if (herdr) { launchInHerdr(flags, id, selected, launcher, seed, false); return; }
  emit('CD_AND_LAUNCH', sessionDir(WORKTREES_DIR, id), seed ? b64(seed) : '', b64(launcher.join('\n')));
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
/** The end of a failed gate's stderr, which is otherwise not shown. */
function showErr(stderr: string): void {
  if (stderr.trim()) process.stderr.write(stderr.trim().split('\n').slice(-40).join('\n') + '\n');
}
function gateTimeoutMs(configured: number | null = null): number {
  const v = parseInt(process.env.GW_GATE_TIMEOUT_MS ?? '', 10);
  if (Number.isFinite(v) && v > 0) return v;
  return configured && configured > 0 ? configured : 25 * 60_000;
}
/** "90000" → "1.5m", "2000" → "2s" — for timeout messages. */
function fmtMs(ms: number): string {
  return ms >= 60_000 ? `${+(ms / 60_000).toFixed(1)}m` : `${+(ms / 1000).toFixed(1)}s`;
}

// `gw land` (and `gw done`, the same): gate and land. `gw submit`: the same steps up to
// and including the gates, then record a `submit` event instead of landing: the heads it
// gated, origin/<base> per repo, the checks. A land that finds that submit still current
// (same heads, nothing uncommitted, origin/<base> unmoved) lands without gating again.
//
// What is pushed is what the gate ran on: when origin/<base> moved after the sync, the
// squash (or the rebase after a rejected push) holds a tree no gate saw. Then nothing of
// that repo is pushed, and the whole land runs again (merge origin/<base> in, stamp or
// gate, land), LAND_ROUNDS times at most. A repo that already landed in an earlier round
// has nothing left to squash and is skipped.
const LAND_ROUNDS = 3;
async function cmdDone(flags: Flags, mode: 'land' | 'submit' = 'land', round = 1): Promise<void> {
  const session = resolveSession(flags);
  if (!session) die(`no gw session: run ${mode === 'submit' ? 'gw submit' : '/done'} from inside a session worktree, or pass the session id (gw ${mode} WT-NNN).`);
  const branch = `gw/${session}`;

  // `--show`: read-only preview of what would land, per repo, so the /done skill can
  // compose a real commit message. Nothing is staged permanently, gated, or merged.
  if (flags.show) return showSessionDiff(session, branch);
  if (!flags.dryRun && mode === 'land') landing = session; // any die() from here on fires the `fail` hook
  if (flags.fetch) {
    if (mode !== 'land') die('--fetch is for gw land: it lands a branch another machine pushed.');
    await fetchSession(session);
  }

  // Reap any ephemeral land worktrees a crashed `gw done` left behind, in every repo.
  for (const repo of REPO_KEYS) await sweepLandTmp(REPOS[repo].dir);
  await refreshPushHooks();

  // 1. For THIS session's repos: stage + commit pending edits, keep the ones ahead
  // of origin/<base> — those are what we'll land.
  // Every step here must be KNOWN to have worked: a repo that isn't pending counts as
  // "nothing to land", and its worktree is then force-removed. A failed `git add` or
  // `git commit` (a held index.lock, a hook, no identity) once read as an empty session
  // and deleted the uncommitted edits. So anything unclear stops and keeps the session.
  const headsBefore = await sessionHeads(session);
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
    if (!st) {
      const { held } = await branchWork(REPOS[repo].dir, branch, REPOS[repo].base);
      if (held) keep(repo, wt, `its worktree folder is missing, but ${held}. gw start ${session} --no-launch puts the folder back with them.`);
      continue;
    }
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
    // A git repo made inside the worktree is recorded as a bare commit id: the files would
    // not land, and their only copy would go with the worktree.
    const nested = await nestedRepos(wt, `origin/${REPOS[repo].base}`);
    if (nested === null) keep(repo, wt, 'git could not list what is staged.');
    if (nested?.length) {
      await git(wt, ['reset', '-q', 'HEAD', '--', ...nested]);
      keep(repo, wt, `${nested.join(', ')}: a git repo of its own inside this one, so its files would not land. Move it out of the worktree, or delete its .git to land the files (after git rm --cached, if it was committed), or add it with git submodule add.`);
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

  // A task may end with nothing to land (an investigation, a question answered): its
  // result is then the note, and it must have one.
  if (!pending.length && mode === 'submit') {
    if (!flags.note.trim()) die(`${session} has no changes against origin/<base>. If the work was to find something out, submit the answer: gw submit --note "<what you found>". If you expected changes, check that you edited the files under ${sessionDir(WORKTREES_DIR, session)}.`);
    if (!flags.dryRun) record('submit', session, { heads: await sessionHeads(session), bases: {}, repos: [], checks: [], accept: readAcceptance(session).accept, note: flags.note, gate: 'none' });
    log(`${session} submitted with no changes; its note is the result. Stop here: the lead closes it (gw land ${session}).`);
    emit('NONE');
    return;
  }
  if (!pending.length) {
    // Looked at again right before the removal: an agent may still be writing.
    let held = await newSince(session, branch, headsBefore);
    if (!held.length) held = await removeSession(WORKTREES_DIR, session, REPO_KEYS, branch);
    if (held.length) die(`nothing was merged in ${session}, but it still holds work, so it is kept:\n  ${held.join('\n  ')}\nRun gw done again, or gw abort ${session} to throw it away.`);
    log(`nothing to merge in ${session}.`);
    landing = null; record('land', session, { repos: [], landed: [], pr: false });
    if (flags.json) console.log(JSON.stringify({ session, repos: [], landed: [], pr: false }));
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

  // A retry round is there because origin moved: it always merges and gates again.
  const reuse = mode === 'land' && !flags.noCheck && round === 1 ? await currentSubmit(session, pending) : null;
  if (reuse) log(`reusing the gate gw submit ran at ${clock(reuse.submitAt!)}: nothing has changed since`);
  // The tree each repo's branch head holds before origin/<base> is merged in: a stamp
  // made on the branch is for this tree (see the stamp gate below).
  const branchTrees: Record<string, string> = {};
  for (const p of pending) branchTrees[p.repo] = await gitOut(p.wt, ['rev-parse', 'HEAD^{tree}']);
  if (!flags.noSync && !reuse) {
    await timed('sync', async () => {
      await syncPending(pending);
      await syncUnchanged(session, branch, pending);
    });
  }
  // Re-sync the session's node_modules farms with the canonical install before the
  // gate: a dependency landed (and installed in canonical) since this session
  // started is otherwise missing from the worktree and the gate fails on it.
  if (!reuse) logRelink(session, relinkSession(WORKTREES_DIR, session));

  // The stamp gate (README "Stamps"). A repo whose config lists "stamps" skips its gate
  // when a passing stamp of an accepted command matches the exact tree being landed
  // (after the merge with origin/<base>). When only the branch's own tree was stamped
  // and the merge changed it, the repo runs its "stampRecheck" (or its gate) instead.
  const stamped = new Map<RepoKey, Stamp>();
  const recheck = new Set<RepoKey>();
  if (!flags.noCheck && !reuse) {
    for (const p of pending) {
      const accepted = REPOS[p.repo].stamps;
      if (!accepted.length) continue;
      const tree = await gitOut(p.wt, ['rev-parse', 'HEAD^{tree}']);
      const s = await readStamp(p.wt, tree);
      if (s && stampAccepted(s, accepted)) {
        stamped.set(p.repo, s);
        log(`[${p.repo}] stamped: ${s.cmd} passed on ${s.machine} at ${clock(s.at)} on this exact tree. Gate not re-run.`);
        record('gate', session, { repo: p.repo, gate: 'stamp', cmd: s.cmd, ok: true, exit: 0, timed_out: false, duration_ms: 0, tree, machine: s.machine, stamped_at: s.at });
        continue;
      }
      if (s) log(`[${p.repo}] a stamp for this tree exists but doesn't count (${s.result}, ${s.cmd}); running the gate.`);
      else if (tree !== branchTrees[p.repo] && stampAccepted(await readStamp(p.wt, branchTrees[p.repo]), accepted)) {
        recheck.add(p.repo);
        log(`[${p.repo}] the branch was stamped, but merging origin/${REPOS[p.repo].base} changed the tree: ${REPOS[p.repo].stampRecheck ? 'running stampRecheck' : 'running the gate'}.`);
      } else log(`[${p.repo}] no stamp for this tree; running the gate.`);
    }
  }

  // 3. Gate ALL changed repos first — one red gate stops everything, nothing merged.
  // Gates take a turn in this machine's queue (lib/turns.ts): a shared turn, so they
  // overlap other builds and gates but never run beside an --alone job (a timing run),
  // holding the workspace's gate resource so only one gate of this workspace runs at a
  // time (concurrent suites used to starve a shared test DB into OOM-kills, "gate failed
  // (exit null)"). Landing takes no turn: it's seconds and already concurrency-safe.
  // "gateLock": "repo" holds one resource per repo instead (a repo's gate waits only for
  // another gate of the SAME repo; a session holds one repo's at a time, so two sessions
  // can't deadlock), and "none" holds no gate resource at all: only the shared turn.
  // A land whose every repo is stamped, with no session gate or check to run, takes no turn.
  const perRepo = WS.gateLock === 'repo';
  const wsName = path.basename(REPO_ROOT);
  const gatedHeads = await sessionHeads(session); // what the gates (and stamps) vouch for
  const turnFor = <T>(uses: string[], label: string, fn: () => Promise<T>): Promise<T> =>
    withLoggedTurn({ mode: 'shared', uses, why: `gw done ${session}`, cmd: `gate ${label}` }, session, (h) => {
      if (h.waitedMs >= 1000) timings.push(`turn wait ${label} ${fmtMs(h.waitedMs)}`);
      return fn();
    }, (blocking) => log(`[${label}] gate waiting for its turn on this machine, behind:\n    ${blocking.join('\n    ')}`));
  const repoLocked = <T>(repo: string, fn: () => Promise<T>): Promise<T> => perRepo ? turnFor([`gate:${wsName}/${repo}`], repo, fn) : fn();
  const checkResults: Array<{ cmd: string; ok: boolean; duration_ms: number }> = [];
  const sg = WS.sessionGate;
  const sessionGateDue = !!sg && !pending.some((p) => p.repo === sg.repo) && fs.existsSync(sessionRepoDir(WORKTREES_DIR, session, sg.repo));
  const toGate = pending.filter((p) => !stamped.has(p.repo) && (REPOS[p.repo].gate || REPOS[p.repo].gateQuick || (recheck.has(p.repo) && REPOS[p.repo].stampRecheck)));
  const gatesDue = toGate.length > 0 || sessionGateDue || readAcceptance(session).checks.length > 0;
  if (!flags.noCheck && !reuse && gatesDue) {
    const runGates = async () => {
      for (const p of toGate) {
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
        const diff = await git(p.wt, ['diff', '--name-only', '--no-renames', `origin/${base}...HEAD`]);
        if (diff.code !== 0) die(`[${p.repo}] git could not list the changed files, so the gate would not know what to test: ${diff.stderr.trim()}`);
        const changedFiles = diff.stdout.split('\n').filter(Boolean);
        const recheckCmd = recheck.has(p.repo) ? REPOS[p.repo].stampRecheck : null;
        const useQuick = !recheckCmd && (flags.quick || REPOS[p.repo].gateQuickDefault) && !flags.full;
        const scoped = useQuick ? REPOS[p.repo].gateQuick : null;
        const gate = recheckCmd ?? scoped ?? REPOS[p.repo].gate;
        if (!gate) continue;
        if (useQuick && !scoped) log(`[${p.repo}] no gateQuick configured, running the full gate.`);
        // GW_GATE_QUICK=1 tells every gate of this `done` that --quick was asked for, so a
        // repo WITHOUT a gateQuick (its full gate runs) can tell that ANOTHER repo's gate
        // in the same session is the light one, and not count on tests that one skipped.
        const gateEnv = { GW_BASE: `origin/${base}`, GW_CHANGED_FILES: changedFilesEnv(changedFiles.join('\n')), GW_GATE_QUICK: flags.quick && !flags.full ? '1' : '' };
        const label = recheckCmd ? 'stamp recheck' : scoped ? 'quick gate' : 'gate';
        log(`[${p.repo}] ${label}: ${gate.join(' ')} ...`);
        const argv = toolchainArgv(gate, p.wt);
        const timeoutMs = gateTimeoutMs();
        let ranMs = 0;
        const g = await repoLocked(p.repo, () => timed(`${label} ${p.repo}`, async () => {
          const t0 = Date.now();
          try { return await run(argv[0], argv.slice(1), { cwd: p.wt, timeoutMs, env: gateEnv, onStdout: (s) => process.stderr.write(s) }); } finally { ranMs = Date.now() - t0; }
        }));
        record('gate', session, { repo: p.repo, gate: label, cmd: gate.join(' '), ok: !g.timedOut && g.code === 0, exit: g.code, timed_out: g.timedOut, duration_ms: ranMs });
        if (g.timedOut || g.code !== 0) { logTimings(); showErr(g.stderr); }
        // A timeout SIGKILLs the process tree and surfaces as `code: null` — say so
        // explicitly instead of the cryptic "gate failed (exit null)" (which historically
        // meant an OOM-killed or hung suite and sent people down the wrong path).
        if (g.timedOut) die(`[${p.repo}] ${label} TIMED OUT after ${fmtMs(timeoutMs)} and was killed. A hung suite or starved test resource, not a test failure. Re-run, or skip with --no-check. Nothing was merged.`);
        if (g.code !== 0) die(`[${p.repo}] ${label} failed (exit ${g.code}). ${missingDepsHint(REPOS[p.repo], gate, g) ?? 'Fix and re-run, or skip with --no-check.'} Nothing was merged.`);
        log(`[${p.repo}] ${label} passed.`);
      }

      // Optional session-level gate: catches cross-repo drift a per-repo gate misses
      // (e.g. a generated-doc `--check`). Runs from the configured repo's worktree only
      // when that repo itself was NOT changed (its own gate already covers it).
      if (sg && sessionGateDue) {
        const wt = sessionRepoDir(WORKTREES_DIR, session, sg.repo);
        for (const cmd of sg.commands) {
          log(`[${sg.repo}] session gate: ${cmd.join(' ')} ...`);
          const argv = toolchainArgv(cmd, wt);
          const t0 = Date.now();
          const d = await repoLocked(sg.repo, () => run(argv[0], argv.slice(1), { cwd: wt, timeoutMs: Math.min(gateTimeoutMs(), 5 * 60_000), onStdout: (s) => process.stderr.write(s) }));
          record('gate', session, { repo: sg.repo, gate: 'session gate', cmd: cmd.join(' '), ok: !d.timedOut && d.code === 0, exit: d.code, timed_out: d.timedOut, duration_ms: Date.now() - t0 });
          if (d.timedOut) die(`session gate TIMED OUT after ${fmtMs(Math.min(gateTimeoutMs(), 5 * 60_000))} and was killed (${cmd.join(' ')}). Re-run gw done. Nothing was merged.`);
          if (d.code !== 0) showErr(d.stderr);
          if (d.code !== 0) die(`session gate failed (${cmd.join(' ')}). ${missingDepsHint(REPOS[sg.repo], cmd, d) ?? 'Fix, commit any regenerated files, then re-run gw done.'} Nothing was merged.`);
        }
        log(`[${sg.repo}] session gate passed.`);
      }

      // The task's own checks (gw start --accept-cmd), run from the session folder, so a
      // check can reach every repo. Each must pass, like a gate.
      for (const cmd of readAcceptance(session).checks) {
        log(`check: ${cmd} ...`);
        const t0 = Date.now();
        const c = await run('bash', ['-c', cmd], { cwd: sessionDir(WORKTREES_DIR, session), timeoutMs: gateTimeoutMs(), onStdout: (s) => process.stderr.write(s) });
        const ok = !c.timedOut && c.code === 0;
        checkResults.push({ cmd, ok, duration_ms: Date.now() - t0 });
        record('gate', session, { repo: '', gate: 'check', cmd, ok, exit: c.code, timed_out: c.timedOut, duration_ms: Date.now() - t0 });
        if (!ok) die(`check ${c.timedOut ? 'TIMED OUT' : `failed (exit ${c.code})`}: ${cmd}\nNothing was ${mode === 'submit' ? 'submitted' : 'merged'}.`);
        log('check passed.');
      }
    };
    if (perRepo) await runGates();
    else await turnFor(WS.gateLock === 'none' ? [] : [`gate:${wsName}`], wsName, runGates);
    // An agent that went on committing or editing while the gate ran (or a gate that
    // rewrote files) leaves something here the gate did not test.
    const now = await sessionHeads(session);
    const movedHeads = REPO_KEYS.filter((k) => gatedHeads[k] !== now[k]);
    const verb = mode === 'submit' ? 'submitted' : 'merged';
    if (movedHeads.length) die(`[${movedHeads.join(', ')}] new commits were made while the gate ran, so it did not test them. Run it again. Nothing was ${verb}.`);
    if (mode === 'submit' && await sessionChanged(session)) die(`files changed while the gate ran (by the gate itself, or an edit), so it did not test what is here now: see git status. Commit or ignore them, then run gw submit again. Nothing was submitted.`);
  }

  // What the gate was, for the submit and land events: skipped (--no-check), stamped
  // (every gated repo stood on a stamp, nothing re-ran) or passed; and the stamps used.
  const gateWas = flags.noCheck ? 'skipped' : stamped.size && !toGate.length ? 'stamped' : 'passed';
  const stamps = [...stamped].map(([repo, s]) => ({ repo, tree: s.tree, machine: s.machine, at: s.at, cmd: s.cmd }));

  if (mode === 'submit' && !flags.dryRun) {
    const bases: Record<string, string> = {};
    // The base the gate ran on: the newest origin/<base> the worktree holds. Not
    // origin/<base> now, which another land on this machine may have fetched further
    // while the gate ran (a land would then reuse a gate that never saw it).
    for (const p of pending) bases[p.repo] = await gitOut(p.wt, ['merge-base', 'HEAD', `origin/${REPOS[p.repo].base}`]);
    const acc = readAcceptance(session);
    record('submit', session, {
      heads: gatedHeads, bases, repos: pending.map((p) => p.repo), checks: checkResults,
      accept: acc.accept, note: flags.note, gate: gateWas, ...(stamps.length ? { stamps } : {}), duration_ms: Date.now() - startedAt,
    });
    await pushBranch(session, pending);
    logTimings();
    log(`${session} submitted${flags.noCheck ? ' (gate skipped)' : gateWas === 'stamped' ? ': stamped' : ': gate green'} at ${pending.map((p) => p.repo).join(', ')}. Stop here: the lead lands it (gw land ${session}).`);
    emit('NONE');
    return;
  }
  if (flags.dryRun) {
    for (const p of pending) log(`[dry-run] would ${flags.pr ? 'open a PR for' : `squash-merge ${p.branch} -> ${REPOS[p.repo].base} in`} ${p.repo}`);
    return finishCd(flags);
  }

  // 4. Land each changed repo independently (separate git repos can't be atomic);
  // report per repo. Only tear the session down if EVERY repo landed.
  const landed: string[] = [], failed: string[] = [], moved: string[] = [];
  const facts: LandFacts[] = [];
  // --no-check and --no-sync ask for a land no gate vouches for; a PR is gated again by review.
  const strict = !flags.noCheck && !flags.noSync && !flags.pr;
  for (const p of pending) {
    const r = await timed(`land ${p.repo}`, () => landRepo(p, flags, strict));
    if (r.moved) moved.push(p.repo);
    else (r.ok ? landed : failed).push(r.ok ? p.repo : `${p.repo}: ${r.reason}`);
    if (r.ok && r.facts) facts.push(r.facts);
  }
  if (moved.length) {
    const what = `[${moved.join(', ')}] origin moved after the gate, so the result is not what it tested`;
    if (!failed.length && round < LAND_ROUNDS) {
      logTimings();
      if (landed.length) log(`merged + pushed: ${landed.join(', ')}`);
      log(`${what}: merging it in and checking again (round ${round + 1} of ${LAND_ROUNDS}) ...`);
      return cmdDone(flags, mode, round + 1);
    }
    failed.push(...moved.map((r) => `${r}: origin/${REPOS[r].base} moved after the gate in each of ${LAND_ROUNDS} rounds; nothing untested was pushed. Run it again.`));
  }
  // What landed is what the branch held when the gate ran. An edit or a commit made since
  // (while the gate or the land ran) is not in it, and removing the session would lose it.
  let kept = failed.length ? [] : await newSince(session, branch, gatedHeads);
  if (!failed.length && !kept.length) kept = await removeSession(WORKTREES_DIR, session, REPO_KEYS, branch, { landed: gatedHeads });
  if (kept.length && !flags.pr) for (const f of facts) if (f.sha) await onTopOfLand(session, f.repo, gatedHeads[f.repo], f.sha);
  logTimings();
  if (landed.length) log(flags.pr ? `PR opened: ${landed.join(', ')}` : `merged + pushed: ${landed.join(', ')}`);
  const version = facts.map((f) => f.version).find(Boolean);
  if (version) log(`version: ${version}`);
  if (kept.length) log(`WARNING: ${session} is KEPT: it still holds work that did NOT land:\n  ${kept.join('\n  ')}\nRun gw done again to land them, or gw abort ${session} to throw them away.`);
  if (!failed.length) {
    landing = null;
    // With --no-check every landed repo's quickCheck may still have passed: "quick".
    const quick = flags.noCheck && facts.length > 0 && facts.every((f) => f.quick_check === 'passed');
    const landEvent = { repos: landed, landed: facts, pr: !!flags.pr, ...(version ? { version } : {}), ...(kept.length ? { kept } : {}), gate: quick ? 'quick' : gateWas, ...(flags.skipQuickCheck ? { quick_check_skipped: flags.skipQuickCheck } : {}), ...(stamps.length ? { stamps } : {}), duration_ms: Date.now() - startedAt };
    record('land', session, landEvent);
    if (flags.json) console.log(JSON.stringify({ session, ...landEvent }));
  }
  if (failed.length) die(`did NOT land:\n  ${failed.join('\n  ')}\n(any repos listed above as landed are already done; ${session} kept for the rest.)`);
  if (!flags.pr) await dropPushedBranch(session);
  if (!flags.pr && landed.length && WS.postLand) await postLand(session, landed);
  return finishCd(flags);
}

// ── landing a branch another machine pushed (gw land --fetch) ──
// A builder on one machine runs gw submit, which pushes gw/<id>. The project's land
// machine runs `gw land <id> --fetch`: it makes (or, for one it made before, resets) a
// session here from origin's gw/<id>, then lands it as usual: merge origin/<base> in,
// stamp gate or gate, squash-merge, push, postLand. Only git connects the machines.
// The `.gw-fetched` marker says the session holds nothing but what origin has, so a
// retry may reset it to the builder's newer push.

async function fetchSession(session: string): Promise<void> {
  if (!parseId(session)) die(`--fetch needs the session's folder name (WT-123-slug), not "${session}".`);
  const branch = `gw/${session}`;
  const dir = sessionDir(WORKTREES_DIR, session);
  const marker = path.join(dir, '.gw-fetched');
  if (fs.existsSync(dir) && !fs.existsSync(marker)) die(`${session} is a session of this machine, not a fetched one: land it without --fetch.`);
  const found: Record<string, string> = {};
  for (const repo of REPO_KEYS) {
    const f = await git(REPOS[repo].dir, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    if (f.code === 0) found[repo] = await gitOut(REPOS[repo].dir, ['rev-parse', `refs/remotes/origin/${branch}`]);
  }
  if (!Object.keys(found).length) die(`${branch} is not on origin in any repo: the builder runs gw submit, which pushes it. Nothing was merged.`);
  try { await ensureSession(WORKTREES_DIR, session, branch, REPO_KEYS); } catch (e) { die(e instanceof Error ? e.message : String(e)); }
  await assertIsolatedSession(WORKTREES_DIR, session, REPO_KEYS);
  // The commits earlier fetches put here; anything else on the branch was made here.
  const known = ((() => { try { return fs.readFileSync(marker, 'utf-8'); } catch { return ''; } })().match(/\b[0-9a-f]{40,64}\b/g) ?? []);
  fs.writeFileSync(marker, `fetched from origin ${branch}\n${Object.values(found).join('\n')}\n`);
  for (const repo of REPO_KEYS) {
    const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
    await git(wt, ['merge', '--abort']); // a conflict an earlier try left
    // Edits someone made here (or a gate left) are put aside, not reset away.
    if (fs.existsSync(path.join(wt, '.git')) && (await uncommitted(wt, REPOS[repo].linkPaths)).length) {
      const s = await git(wt, ['stash', 'push', '-q', '-u', '-m', `gw: left in ${session} before a fetch`, '--', '.', ...REPOS[repo].linkPaths.map((l) => `:(exclude)${l}`)]);
      if (s.code !== 0) die(`[${repo}] ${wt} holds uncommitted changes and git could not stash them, so nothing was fetched over them: ${s.stderr.trim()}`);
      log(`[${repo}] ${wt} held uncommitted changes; they are in git stash (git -C ${REPOS[repo].dir} stash list).`);
    }
    const to = found[repo] ?? `origin/${REPOS[repo].base}`;
    const hidden = await hiddenEdits(wt, REPOS[repo].linkPaths);
    if (hidden.length) die(`[${repo}] ${wt} holds edits a fetch could overwrite, so nothing was fetched over them: ${hidden.join(', ')}`);
    const own = await git(wt, ['rev-list', '--count', 'HEAD', '--not', to, `origin/${REPOS[repo].base}`, ...known]);
    if (own.code !== 0 || own.stdout.trim() !== '0') {
      const head = await gitOut(wt, ['rev-parse', 'HEAD']);
      const ref = `refs/gw/kept/${session}/${head.slice(0, 12)}`;
      if (!head || (await git(wt, ['update-ref', ref, head])).code !== 0) die(`[${repo}] ${wt} holds commits made here, and git could not save them under ${ref}, so nothing was fetched over them.`);
      log(`[${repo}] ${session} held commits made on this machine; they are not in what lands, and are kept as ${ref} (git -C ${REPOS[repo].dir} log ${ref}).`);
    }
    const r = await git(wt, ['reset', '-q', '--hard', to]);
    if (r.code !== 0) die(`[${repo}] could not set ${wt} to ${to}: ${r.stderr.trim()}`);
    if (found[repo]) log(`[${repo}] fetched ${branch} at ${found[repo]}`);
  }
  fetchedLand = true;
}

/** gw submit pushes the session's branch, so the project's land machine can fetch it. */
async function pushBranch(session: string, pending: Pending[]): Promise<void> {
  for (const p of pending) {
    const r = await git(p.wt, ['push', '-q', '-f', 'origin', `HEAD:refs/heads/gw/${session}`]);
    if (r.code !== 0) log(`[${p.repo}] could not push gw/${session} (a land on another machine needs it; gw submit again to retry): ${r.stderr.trim().split('\n').pop()}`);
  }
}

/** After a land, the pushed gw/<id> branch (gw submit's) has done its job. */
async function dropPushedBranch(session: string): Promise<void> {
  const ref = `refs/remotes/origin/gw/${session}`;
  for (const repo of REPO_KEYS) {
    const dir = REPOS[repo].dir;
    if ((await git(dir, ['rev-parse', '--verify', '-q', ref])).code !== 0) continue;
    const r = await git(dir, ['push', '-q', 'origin', '--delete', `gw/${session}`]);
    if (r.code !== 0) await git(dir, ['update-ref', '-d', ref]); // already gone on origin
  }
}

/** The workspace's postLand (a release, a deploy), after a land that pushed. The land
 *  stands either way; a failure exits non-zero with a line that says so. */
async function postLand(session: string, landed: string[]): Promise<void> {
  const cmd = WS.postLand;
  log(`postLand: ${cmd} ...`);
  const t0 = Date.now();
  const r = await run('bash', ['-lc', cmd], { cwd: REPO_ROOT, timeoutMs: gateTimeoutMs(), env: { GW_SESSION: session, GW_LANDED: landed.join(' ') }, onStdout: (s) => process.stderr.write(s) });
  if (r.stderr.trim()) process.stderr.write(r.stderr.trim().split('\n').slice(-40).join('\n') + '\n');
  if (r.timedOut || r.code !== 0) die(`landed ${session}, but postLand ${r.timedOut ? 'TIMED OUT' : `failed (exit ${r.code})`} after ${fmtMs(Date.now() - t0)}: ${cmd}`);
  log(`postLand passed in ${fmtMs(Date.now() - t0)}.`);
}

// ── tasks: states, and the builder's and lead's verbs (docs/spec-task-flow.md) ──

/** Each repo worktree's HEAD in this session. */
async function sessionHeads(session: string): Promise<Record<string, string>> {
  const heads: Record<string, string> = {};
  for (const repo of REPO_KEYS) {
    const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
    if (fs.existsSync(path.join(wt, '.git'))) heads[repo] = await gitOut(wt, ['rev-parse', 'HEAD']);
  }
  return heads;
}
/** Put a kept session's branch on top of the land it was squashed into, so its next land
 *  carries only what is new instead of conflicting with its own earlier lines. The files in
 *  the worktree keep their edits; when git can't do that cleanly, nothing is changed. */
async function onTopOfLand(session: string, repo: RepoKey, gated: string, landedSha: string): Promise<void> {
  const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
  const tree = await git(wt, ['merge-tree', '--write-tree', `--merge-base=${gated}`, 'HEAD', landedSha]);
  if (tree.code !== 0) return;
  const c = await git(wt, ['commit-tree', tree.stdout.trim(), '-p', 'HEAD', '-p', landedSha, '-m', `wip: ${session}, on top of what landed`]);
  if (c.code === 0) await git(wt, ['reset', '-q', '--keep', c.stdout.trim()]);
}
/** What the session's worktrees hold beyond `heads`, the commits that landed: uncommitted
 *  or new files, later commits, another branch checked out. Empty: safe to remove. */
async function newSince(session: string, branch: string, heads: Record<string, string>): Promise<string[]> {
  const out: string[] = [];
  for (const repo of REPO_KEYS) {
    const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
    const st = fs.lstatSync(wt, { throwIfNoEntry: false });
    if (!st) { const w = await branchWork(REPOS[repo].dir, branch, REPOS[repo].base, heads[repo]); if (w.held) out.push(`${repo}: ${w.held}`); }
    if (!st || st.isSymbolicLink()) continue; // removal drops a link, never its target
    if (!(await isSessionWorktree(wt, REPOS[repo].dir, branch))) { out.push(`${repo}: not on '${branch}' any more: ${wt}`); continue; }
    const files = [...await uncommitted(wt, REPOS[repo].linkPaths), ...await hiddenEdits(wt, REPOS[repo].linkPaths)];
    if (files.length) out.push(`${repo}: ${files.slice(0, 5).map((f) => f.trim()).join(', ')}${files.length > 5 ? `, and ${files.length - 5} more` : ''}`);
    const head = await gitOut(wt, ['rev-parse', 'HEAD']);
    if (!head) out.push(`${repo}: git could not read its HEAD`);
    else if (head !== heads[repo]) out.push(`${repo}: commits made since`);
  }
  const stray = strayFiles(WORKTREES_DIR, session, REPO_KEYS);
  if (stray.length) out.push(strayNote(stray));
  return out;
}
/** Paths staged or committed since `base` as a bare commit id (a git repo inside this one)
 *  that no .gitmodules entry explains. Null when git can't say. */
async function nestedRepos(wt: string, base: string): Promise<string[] | null> {
  const from = await git(wt, ['merge-base', base, 'HEAD']);
  const d = from.code === 0 ? await git(wt, ['diff', '--cached', '--raw', '--no-renames', '--ignore-submodules=none', '-z', from.stdout.trim()]) : from;
  if (d.code !== 0) return null;
  const f = d.stdout.split('\0');
  const links: string[] = [];
  for (let i = 0; i + 1 < f.length; i += 2) if (/^:(?!160000)\d+ 160000 /.test(f[i])) links.push(f[i + 1]);
  if (!links.length) return [];
  const known = (await gitOut(wt, ['config', '-f', '.gitmodules', '--get-regexp', '\\.path$'])).split('\n').map((l) => l.slice(l.indexOf(' ') + 1));
  return links.filter((l) => !known.includes(l));
}
/** Whether any worktree of the session has changes `git add -A` would pick up (the
 *  linked deps and env, which never land, aside). */
async function sessionChanged(session: string): Promise<boolean> {
  for (const repo of REPO_KEYS) {
    const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
    if (!fs.existsSync(path.join(wt, '.git'))) continue;
    if ((await uncommitted(wt, REPOS[repo].linkPaths)).length) return true;
  }
  return false;
}
/** A task's state: folded from the log, and a submit that no longer matches the
 *  worktrees (new commits, uncommitted changes) is back to working. */
async function taskOf(session: string, events: GwEvent[] = readEvents(REPO_ROOT)): Promise<Task> {
  const t = foldTask(session, events);
  if ((t.state === 'submitted' || t.state === 'ready') && fs.existsSync(sessionDir(WORKTREES_DIR, session))) {
    const heads = await sessionHeads(session);
    const moved = Object.entries(heads).some(([repo, sha]) => t.heads[repo] !== undefined && t.heads[repo] !== sha);
    if (moved || (await sessionChanged(session))) {
      return { ...t, state: 'working', text: 'changed since gw submit', heads: {}, bases: {}, submitAt: null, gated: false };
    }
  }
  return t;
}
/** The submit a land may reuse: current, gated, covering every repo to land, and
 *  origin/<base> where it was. null otherwise (the land gates again). */
async function currentSubmit(session: string, pending: Pending[]): Promise<Task | null> {
  const t = await taskOf(session);
  if ((t.state !== 'submitted' && t.state !== 'ready') || !t.gated) return null;
  for (const p of pending) {
    const base = REPOS[p.repo].base;
    if (!t.heads[p.repo] || t.heads[p.repo] !== await gitOut(p.wt, ['rev-parse', 'HEAD'])) return null;
    if ((await git(p.wt, ['fetch', 'origin', base])).code !== 0) return null; // can't tell whether it moved
    if (t.bases[p.repo] !== await gitOut(p.wt, ['rev-parse', `origin/${base}`])) return null;
    // And the gated head holds it: else the land's squash is a tree the gate never saw.
    if ((await git(p.wt, ['merge-base', '--is-ancestor', `origin/${base}`, 'HEAD'])).code !== 0) return null;
  }
  return t;
}

/** The session a builder's verb is about, and its text: a leading id names the session
 *  (from the root); otherwise the session is the one the cwd is in. */
function sessionAndText(flags: Flags, verb: string): { session: string; text: string } {
  const words = [...flags.positionals];
  let session: string | null = null;
  // Only a bare id counts: a question may well start with one ("WT-040 is broken too?").
  const first = words[0] && !/\s/.test(words[0]) ? parseId(words[0]) : null;
  if (first) {
    const hit = listSessions(WORKTREES_DIR).find((s) => parseId(s) === first);
    if (hit) { session = hit; words.shift(); }
  }
  session ??= resolveSessionFromCwd(WORKTREES_DIR, process.cwd());
  if (!session) die(`no gw session: run gw ${verb} inside a session worktree, or pass the session id first.`);
  const text = words.join(' ').trim();
  return { session, text };
}

// `gw ask "<question>"` and `gw fail "<reason>"`: the builder stops with a question,
// or because it cannot finish. Both need the text; both record the heads they saw.
async function cmdOutcome(flags: Flags, kind: 'ask' | 'giveup'): Promise<void> {
  const verb = kind === 'ask' ? 'ask' : 'fail';
  const { session, text } = sessionAndText(flags, verb);
  if (!text) die(`gw ${verb} needs ${kind === 'ask' ? 'the question' : 'the reason'}: gw ${verb} "<text>"`);
  const t = await taskOf(session);
  if (t.state === 'landed' || t.state === 'closed') die(`${session} is ${t.state}.`);
  record(kind, session, { [kind === 'ask' ? 'question' : 'reason']: text, heads: await sessionHeads(session) });
  log(kind === 'ask' ? `${session} asked. Stop now; the answer comes as your next prompt.` : `${session} marked failed. Stop now; the lead decides what happens next.`);
  emit('NONE');
}

// Hand text to a session's agent as its next prompt, through its Herdr pane. 'no' when
// there is no pane, or herdr could not take it: the caller then passes it on itself.
function deliver(session: string, text: string): 'herdr' | 'no' {
  const t = readSessionHerdr(session);
  if (!t) return 'no';
  const r = spawnSync(process.env.GW_HERDR_BIN || 'herdr', ['agent', 'prompt', t.pane, text], { encoding: 'utf-8' });
  return !r.error && r.status === 0 ? 'herdr' : 'no';
}

// `gw answer <id> "<text>"`: the lead answers a question (or re-briefs a failed or
// stalled task). The text goes to the agent as its next prompt; the task is working.
async function cmdAnswer(flags: Flags): Promise<void> {
  const { session, text } = sessionAndText(flags, 'answer');
  if (!text) die('gw answer needs the text: gw answer <WT-id> "<text>"');
  const t = await taskOf(session);
  if (t.state === 'landed' || t.state === 'closed') die(`${session} is ${t.state}.`);
  const delivered = flags.noDeliver ? 'no' : deliver(session, text);
  record('answer', session, { text, delivered, was: t.state });
  log(delivered === 'herdr' ? `answer sent to ${session}'s agent.` : `answer recorded for ${session}; no Herdr pane took it, so pass it to the agent yourself.`);
  emit('NONE');
}

// `gw review <id> pass|fail ["<why>"]`: a review pass on a submitted task. pass: ready
// to land. fail: back to working, and the findings go to the agent like an answer.
async function cmdReview(flags: Flags): Promise<void> {
  const { session, text: rest } = sessionAndText(flags, 'review');
  const [verdict, ...why] = rest.split(' ');
  if (verdict !== 'pass' && verdict !== 'fail') die('gw review <WT-id> pass|fail ["<why>"]');
  const text = why.join(' ').trim();
  if (verdict === 'fail' && !text) die('a failed review needs the findings: gw review <WT-id> fail "<what to fix>"');
  const t = await taskOf(session);
  if (t.state !== 'submitted' && t.state !== 'ready') die(`${session} is ${t.state}${t.text ? ` (${t.text})` : ''}: only a submitted task is reviewed.`);
  const delivered = verdict === 'fail' && !flags.noDeliver ? deliver(session, `Review found problems; fix them, then gw submit again:\n${text}`) : 'no';
  record('review', session, { verdict, text, ...(verdict === 'fail' ? { delivered } : {}) });
  log(verdict === 'pass' ? `${session} is ready to land (gw land ${session}).` : `${session} is back to working${delivered === 'herdr' ? '; the findings were sent to its agent' : '; pass the findings to its agent yourself'}.`);
  emit('NONE');
}

/** "30m", "2h", "90s", "1500ms" in ms; null when it isn't one. */
function parseDuration(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/i.exec(s.trim());
  if (!m) return null;
  return parseFloat(m[1]) * { ms: 1, s: 1e3, m: 60e3, h: 3600e3 }[m[2].toLowerCase() as 'ms' | 's' | 'm' | 'h'];
}

// The agent in a session's Herdr pane: working, idle, done, blocked, unknown; 'gone'
// when its pane no longer exists; null when there is no pane or herdr can't say.
function paneAgent(session: string): string | null {
  const t = readSessionHerdr(session);
  if (!t) return null;
  const bin = process.env.GW_HERDR_BIN || 'herdr';
  const r = spawnSync(bin, ['agent', 'get', t.pane], { encoding: 'utf-8' });
  if (r.error) return null;
  if (r.status === 0) {
    try { return JSON.parse(r.stdout)?.result?.agent?.agent_status ?? null; } catch { return null; }
  }
  const p = spawnSync(bin, ['pane', 'get', t.pane], { encoding: 'utf-8' });
  return !p.error && p.status !== 0 ? 'gone' : null;
}

const WAIT_MAX_MS = 4 * 3600e3;
// `gw wait [WT-id...] [--timeout 30m] [--after <time>] [--json]`: block until a watched
// task changes state (a submit, ask, fail, answer, review, land or abort after --after,
// default now), or its agent stops with no outcome (its Herdr pane idle twice in a row,
// blocked, or gone), or the timeout. Never waits for ever. Watches every open session
// when none is named.
async function cmdWait(flags: Flags): Promise<void> {
  const all = listSessions(WORKTREES_DIR);
  const ids = flags.positionals.length
    ? flags.positionals.map((w) => all.find((s) => s === w || parseId(s) === parseId(w)) ?? die(`no session ${w}`))
    : all;
  const timeoutMs = flags.timeout ? parseDuration(flags.timeout) : 30 * 60e3;
  if (timeoutMs === null || timeoutMs <= 0) die(`--timeout takes a duration (90s, 30m, 2h), got "${flags.timeout}".`);
  const limit = Math.min(timeoutMs, WAIT_MAX_MS);
  const after = flags.after ? Date.parse(flags.after) : Date.now();
  if (!Number.isFinite(after)) die(`--after takes a time (as gw wait --json prints it), got "${flags.after}".`);
  const pollMs = parseInt(process.env.GW_WAIT_POLL_MS ?? '', 10) || 1000;
  const paneMs = parseInt(process.env.GW_WAIT_PANE_MS ?? '', 10) || 10_000;
  const deadline = Date.now() + limit;
  const idleSeen = new Map<string, number>();
  let nextPane = Date.now() + paneMs;
  type Woke = { id: string; state: TaskState; stage: string; next: string; text: string; reason: string; at: string | null };
  const view = (t: Task, reason: string): Woke => ({ id: t.id, state: t.state, stage: STAGE[t.state], next: NEXT[t.state], text: t.text, reason, at: t.at });
  const finish = (woke: string, tasks: Woke[]): void => {
    const at = new Date().toISOString();
    if (flags.json) console.log(JSON.stringify({ woke, at, tasks }, null, 2));
    else if (!tasks.length) console.log(`no change in ${fmtMs(limit)} (timeout)`);
    else for (const t of tasks) console.log(`${t.id}  ${t.state}${t.text ? `: ${t.text}` : ''}  (${t.reason}; next: ${t.next || '-'})`);
    emit('NONE');
  };
  if (!ids.length) { log('no open sessions to wait for.'); return finish('none', []); }
  for (;;) {
    const events = readEvents(REPO_ROOT);
    const fresh = events.filter((e) => e.session && ids.includes(e.session) && STATE_EVENTS.has(e.event) && Date.parse(e.at) > after);
    if (fresh.length) {
      const woke: Woke[] = [];
      for (const id of [...new Set(fresh.map((e) => e.session!))]) {
        const last = fresh.filter((e) => e.session === id).pop()!;
        woke.push(view(await taskOf(id, events), last.event));
      }
      return finish('event', woke);
    }
    if (Date.now() >= nextPane) {
      nextPane = Date.now() + paneMs;
      const stalled: Woke[] = [];
      for (const id of ids) {
        if (!fs.existsSync(sessionDir(WORKTREES_DIR, id))) continue;
        const t = await taskOf(id, events);
        if (t.state !== 'working') { idleSeen.delete(id); continue; }
        const a = paneAgent(id);
        if (a === 'gone') stalled.push(view({ ...t, state: 'stalled' }, 'its Herdr pane is gone'));
        else if (a === 'blocked') stalled.push(view({ ...t, state: 'blocked' }, 'its agent is waiting on a permission prompt'));
        else if (a === 'idle' || a === 'done') {
          const n = (idleSeen.get(id) ?? 0) + 1;
          idleSeen.set(id, n);
          if (n >= 2) stalled.push(view({ ...t, state: 'stalled' }, 'its agent stopped without gw submit, ask or fail'));
        } else idleSeen.delete(id);
      }
      if (stalled.length) return finish('pane', stalled);
    }
    if (Date.now() >= deadline) return finish('timeout', []);
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }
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
// What a land did in one repo, for the `land` event: the commit it pushed, how many
// of the session's own commits it squashed, and its size.
interface LandFacts { repo: string; sha: string | null; commits: number; files: number; added: number; deleted: number; quick_check?: string; version?: string }
// strict: push only the tree the gate ran on (the worktree's HEAD after the sync), and
// return `moved` when origin/<base> no longer allows that.
/** How long a repo's quickCheck may take: it stands between a finished land and its push. */
const QUICK_CHECK_MS = parseInt(process.env.GW_QUICK_CHECK_MS ?? '', 10) || 60_000;

/** Run the repo's quickCheck on the commit in the land checkout. Null when it passed, or
 *  why the land stops, with the end of what the check said. */
async function quickCheck(p: Pending, tmp: string, cmd: string[]): Promise<string | null> {
  log(`[${p.repo}] quick check: ${cmd.join(' ')} ...`);
  const base = `origin/${REPOS[p.repo].base}`;
  const changed = await gitOut(tmp, ['diff', '--name-only', '--no-renames', 'HEAD~1', 'HEAD']);
  const argv = toolchainArgv(cmd, tmp);
  const t0 = Date.now();
  let said = '';
  const r = await run(argv[0], argv.slice(1), { cwd: tmp, timeoutMs: QUICK_CHECK_MS, env: { GW_SESSION: p.name, GW_BASE: base, GW_CHANGED_FILES: changedFilesEnv(changed) }, onStdout: (s) => { said += s; process.stderr.write(s); } });
  const ok = !r.timedOut && r.code === 0;
  record('gate', p.name, { repo: p.repo, gate: 'quick check', cmd: cmd.join(' '), ok, exit: r.code, timed_out: r.timedOut, duration_ms: Date.now() - t0 });
  if (ok) { log(`[${p.repo}] quick check passed.`); return null; }
  const tail = `${said || r.stdout}\n${r.stderr}`.trim().split('\n').slice(-20).map((l) => `    ${l}`).join('\n');
  return `quick check ${r.timedOut ? `TIMED OUT after ${fmtMs(QUICK_CHECK_MS)}` : `failed (exit ${r.code})`} on the merged result: ${cmd.join(' ')}. Nothing was pushed.\n${tail}\n` +
    `  If the check itself is broken: --skip-quick-check "why" lands without it and writes the reason into the commit.`;
}

async function landRepo(p: Pending, flags: Flags, strict: boolean): Promise<{ ok: boolean; moved?: boolean; reason?: string; facts?: LandFacts }> {
  const mainDir = REPOS[p.repo].dir;
  const base = REPOS[p.repo].base;
  // No -m: the session's own summary (lib/message.ts), never a list of files.
  const msg = flags.message || conventional(sessionSummary(readEvents(REPO_ROOT), p.name, flags.summary));

  if (flags.pr) {
    const remote = `gw/${await ghHandle(mainDir)}/${p.name}`;
    if (!REPOS[p.repo].slug) return { ok: false, reason: `no "slug" configured for ${p.repo} — needed to open a PR (add it to ${CONFIG_NAME})` };
    // The PR's branch is ONE commit with the composed message: GitHub's squash button takes
    // its default from it, and the session's own `wip:` commits ended up on <base> that way.
    const from = await gitOut(p.wt, ['merge-base', `origin/${base}`, 'HEAD']);
    const one = await git(p.wt, ['commit-tree', 'HEAD^{tree}', '-p', from, '-m', `${msg.trimEnd()}\n\nGw-Session: ${p.name}`]);
    if (!from || one.code !== 0) return { ok: false, reason: `could not make the PR's commit: ${one.stderr.trim()}` };
    const pushed = await git(p.wt, ['push', '-f', 'origin', `${one.stdout.trim()}:refs/heads/${remote}`]);
    if (pushed.code !== 0) return { ok: false, reason: `push to origin/${remote} failed:${pushErrTail(pushed)}` };
    // Split the (possibly multi-line) message: first line is the PR title, the rest is
    // the body — otherwise a descriptive body lands verbatim in the PR title.
    const [subject, ...bodyLines] = msg.split('\n');
    const body = bodyLines.join('\n').trim();
    const prBody = `${body ? `${body}\n\n` : ''}Opened by \`gw\`. Gate: ${flags.noCheck ? 'skipped' : 'passed'}.\n\nGw-Session: ${p.name}`;
    // A session kept after an earlier --pr has one open already; the push above updated it.
    const list = await run('gh', ['pr', 'list', '--repo', REPOS[p.repo].slug, '--head', remote, '--state', 'open', '--json', 'number,url'], { cwd: mainDir });
    const open = ((): { number: number; url: string } | undefined => { try { return JSON.parse(list.stdout)[0]; } catch { return undefined; } })();
    let pr: RunResult;
    if (open) {
      pr = await run('gh', ['pr', 'edit', String(open.number), '--repo', REPOS[p.repo].slug, '--title', subject, '--body', prBody], { cwd: mainDir });
      log(`[${p.repo}] updated the open PR: ${open.url}${pr.code === 0 ? '' : ' (its commit is new; its title and text could not be changed)'}`);
      pr = { ...pr, code: 0 };
    } else pr = await run('gh', ['pr', 'create', '--repo', REPOS[p.repo].slug, '--head', remote, '--base', base, '--title', subject, '--body', prBody], { cwd: mainDir });
    process.stdout.write(pr.stdout); if (pr.stderr) process.stderr.write(pr.stderr);
    const commits = parseInt(await gitOut(p.wt, ['rev-list', '--count', '--no-merges', `origin/${base}..HEAD`]) || '0', 10);
    return pr.code === 0 ? { ok: true, facts: { repo: p.repo, sha: null, commits, files: 0, added: 0, deleted: 0 } } : { ok: false, reason: 'gh pr create failed' };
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

    // Squash the branch onto origin/<base>, run the repo's landHook, commit. Built as one
    // step so a push that loses the race rebuilds on the new origin/<base> (the hook's
    // files, a version number say, are then worked out again rather than rebased).
    // strict: the squash (before the landHook adds its files) must be the tree the gate
    // ran on, the worktree's HEAD after the sync; `moved` when origin/<base> moved since.
    const gated = await gitOut(p.wt, ['rev-parse', 'HEAD^{tree}']);
    let version = '';
    const build = async (): Promise<{ ok: boolean; empty?: boolean; moved?: boolean; reason?: string }> => {
      const sq = await git(tmp, ['merge', '--squash', p.branch]);
      if (sq.code !== 0) return { ok: false, reason: `squash conflict — rebase the worktree: cd ${p.wt}; git fetch origin ${base}; git rebase origin/${base}` };
      // Empty squash = branch already on <base> / no net change. Nothing to land — success.
      // A git that fails or times out also prints nothing: that is a failed land.
      const st = await git(tmp, ['status', '--porcelain']);
      if (st.code !== 0) return { ok: false, reason: `git status failed in the land checkout (${st.timedOut ? 'timed out' : `exit ${st.code}`}): ${st.stderr.trim()}` };
      if (!st.stdout.trim()) return { ok: true, empty: true };
      if (strict) {
        const tree = await git(tmp, ['write-tree']);
        if (!gated || tree.code !== 0) return { ok: false, reason: `git could not say which tree would land: ${tree.stderr.trim()}` };
        if (tree.stdout.trim() !== gated) return { ok: false, moved: true };
      }
      const hook = REPOS[p.repo].landHook;
      if (hook) {
        log(`[${p.repo}] landHook: ${hook.join(' ')} ...`);
        const argv = toolchainArgv(hook, tmp);
        const h = await run(argv[0], argv.slice(1), { cwd: tmp, timeoutMs: 5 * 60_000, env: { GW_SESSION: p.name, GW_BASE: `origin/${base}`, GW_BRANCH: p.branch, GW_NEWS: flags.news }, onStdout: (s) => process.stderr.write(s) });
        if (h.timedOut || h.code !== 0) {
          if (h.stderr.trim()) process.stderr.write(h.stderr.trim().split('\n').slice(-20).join('\n') + '\n');
          return { ok: false, reason: `landHook ${h.timedOut ? 'TIMED OUT' : `failed (exit ${h.code})`}: ${hook.join(' ')}. Nothing was pushed.` };
        }
        // Its last line is the version this land made; a rebuild after a lost race makes a new one.
        version = (h.stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '').slice(0, 200);
        if ((await git(tmp, ['add', '-A'])).code !== 0) return { ok: false, reason: 'git add after the landHook failed' };
      }
      // The squash commit names its session in a trailer (and nothing else: no other
      // attribution), so `git log` on <base> leads back to the session and its events.
      const check = REPOS[p.repo].quickCheck;
      const skipped = check && flags.skipQuickCheck ? ['--trailer', `Quick-Check-Skipped: ${flags.skipQuickCheck}`] : [];
      if ((await git(tmp, ['commit', '--cleanup=whitespace', '-m', msg, '--trailer', `Gw-Session: ${p.name}`, ...skipped])).code !== 0) return { ok: false, reason: 'commit failed after squash (the tree had changes, which was not expected)' };
      if (check && !skipped.length) {
        const why = await quickCheck(p, tmp, check);
        if (why) return { ok: false, reason: why };
      }
      return { ok: true };
    };
    const built = await build();
    if (!built.ok) return { ok: false, moved: built.moved, reason: built.reason };
    if (built.empty) { log(`[${p.repo}] already up to date with origin/${base} — nothing to land.`); return { ok: true }; }
    const commits = parseInt(await gitOut(mainDir, ['rev-list', '--count', '--no-merges', `origin/${base}..${p.branch}`]) || '0', 10);
    const rebuild = REPOS[p.repo].landHook || REPOS[p.repo].quickCheck ? async (): Promise<string | null> => {
      if ((await git(tmp, ['reset', '-q', '--hard', `origin/${base}`])).code !== 0) return `could not reset the land checkout to origin/${base}`;
      // What the landHook or quickCheck left untracked would go into the next commit.
      if ((await git(tmp, ['clean', '-ffdq'])).code !== 0) return 'could not clean the land checkout';
      const b = await build();
      return b.moved ? MOVED : !b.ok ? b.reason ?? 'rebuild failed' : b.empty ? `origin/${base} already has this change` : null;
    } : undefined;
    // After a rebase (no landHook and no quickCheck, so HEAD's tree is the squash): still what the gate ran on?
    const isGated = async (): Promise<boolean> => !strict || (await gitOut(tmp, ['rev-parse', 'HEAD^{tree}'])) === gated;

    return await withRepoLandLock(mainDir, async () => {
      const pushed = await pushWithRetry(tmp, flags, base, isGated, rebuild);
      if (!pushed.ok) return { ok: false, moved: pushed.moved, reason: pushed.reason };
      await fastForwardCanonical(mainDir, base); // keep the shared checkout current; best-effort
      const sha = (await gitOut(tmp, ['rev-parse', 'HEAD'])) || null;
      const st = (await gitOut(tmp, ['diff', '--shortstat', 'HEAD~1', 'HEAD']));
      const num = (re: RegExp): number => parseInt(re.exec(st)?.[1] ?? '0', 10);
      return { ok: true, facts: { repo: p.repo, sha, commits, files: num(/(\d+) files? changed/), added: num(/(\d+) insertions?/), deleted: num(/(\d+) deletions?/),
        ...(version ? { version } : {}),
        ...(REPOS[p.repo].quickCheck ? { quick_check: flags.skipQuickCheck ? 'skipped' : 'passed' } : {}) } };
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

// `still`: whether the rebased result may be pushed (it is the tree the gate ran on).
// `rebuild`, when given (a repo with a landHook or a quickCheck), replaces the rebase on a retry: it builds
// the land commit again on the new origin/<base> and returns a reason on failure, or MOVED
// when the new squash is not what the gate ran on.
const MOVED = '\0moved';
async function pushWithRetry(tmp: string, flags: Flags, base: string, still: () => Promise<boolean>, rebuild?: () => Promise<string | null>): Promise<{ ok: boolean; moved?: boolean; reason?: string }> {
  let last: RunResult | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(attempt === 0 && flags.simulatePushReject)) {
      // GW_LAND_PUSH: gw's pre-push hook (hooks/pre-push) lets this push to <base> through.
      const r = await run('git', ['-C', tmp, 'push', 'origin', `HEAD:${base}`], { timeoutMs: 60_000, env: { GW_LAND_PUSH: '1' } });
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
    if (rebuild) {
      const why = await rebuild();
      if (why === MOVED) return { ok: false, moved: true };
      if (why) return { ok: false, reason: `${base} moved under us and building the land again failed: ${why}` };
      continue;
    }
    if ((await git(tmp, ['rebase', `origin/${base}`])).code !== 0) { await git(tmp, ['rebase', '--abort']); return { ok: false, reason: `${base} moved under us and the rebase conflicted — rerun gw done.` }; }
    if (!(await still())) return { ok: false, moved: true };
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
      log(`[${repo}] ${session} ${rel}: WARNING real files where gw links belong (${report.foreign.slice(0, 5).join(', ')}${report.foreign.length > 5 ? ', ...' : ''}). Something ran npm install in this worktree. Delete them (gw done relinks the farm before its gate); install deps in the canonical checkout only.`);
    }
  }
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
      const held = await removeSession(WORKTREES_DIR, session, REPO_KEYS, `gw/${session}`);
      if (held.length) die(`${session} is kept: it holds work after all:\n  ${held.join('\n  ')}`);
      log(`discarded ${session}`);
      record('abort', session, { unlanded });
      return finishCd(flags);
    } else if (!(await confirm(`discard session ${session} (all repos${unlanded.length ? ', INCLUDING the unlanded work above' : ''})? [y/N] `))) { log('kept.'); return; }
  }
  await removeSession(WORKTREES_DIR, session, REPO_KEYS, `gw/${session}`, { discard: true });
  log(`discarded ${session}`);
  record('abort', session, { unlanded });
  return finishCd(flags);
}

// ── shell wiring (used by setup) ──────────────────────────────────────────────

// The exact line a shell rc needs so the `gw` function exists in every new shell.
// Always an ABSOLUTE path to THIS checkout's gw.sh — never a hardcoded ~/gw — so gw
// works no matter where it was cloned.
function sourceLine(): string { return `source ${path.join(GW_HOME, 'gw.sh')}`; }

// rc files (that exist) already sourcing THIS gw.sh — so install is idempotent and
// doctor can report whether the shell is wired up. Accepts either the literal
// absolute path (what `gw setup` writes) or a `source "$GW_HOME/gw.sh"` line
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

/** Bring pre-push hooks an older gw installed up to date; never adds one (gw setup does). */
async function refreshPushHooks(): Promise<void> {
  for (const k of REPO_KEYS) {
    const r = await installPrePush(GW_HOME, REPOS[k].dir, REPOS[k].base, true);
    if (r.state === 'updated') log(`[${k}] pre-push hook brought up to date`);
  }
}
/** The git pre-push hook in every canonical checkout (lib/prepush.ts). */
async function installPushHooks(): Promise<void> {
  for (const k of REPO_KEYS) {
    if (!fs.existsSync(path.join(REPOS[k].dir, '.git'))) continue;
    const r = await installPrePush(GW_HOME, REPOS[k].dir, REPOS[k].base);
    log(`${r.state === 'failed' || r.state === 'manual' ? '!!' : 'ok'}  ${k} pre-push hook (only gw lands on ${REPOS[k].base}) ${r.state}: ${r.note}`);
  }
}

// Install the write guard (hooks/guard.mjs) as a PreToolUse hook in the workspace's
// .claude/settings.json, merged in place: other hooks and settings are kept, and an
// existing gw guard entry is refreshed rather than duplicated. That covers Claude sessions
// started at the workspace root; seedSessionSettings puts the same entry in each session.
const GUARD_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit|Bash'; // Bash: npm install inside a worktree
/** Put gw's guard entry in a Claude settings object (replacing an older one). Whether it changed. */
function addGuard(settings: Record<string, unknown>): boolean {
  type HookEntry = { matcher?: string; hooks?: Array<{ type: string; command: string }> };
  const hooks = (settings.hooks ??= {}) as Record<string, HookEntry[]>;
  const pre = hooks.PreToolUse ?? [];
  const command = `node "${path.join(GW_HOME, 'hooks', 'guard.mjs')}"`;
  const isGuard = (e: HookEntry) => e.hooks?.some((h) => h.command.includes('guard.mjs'));
  const next = [...pre.filter((e) => !isGuard(e)), { matcher: GUARD_MATCHER, hooks: [{ type: 'command', command }] }];
  hooks.PreToolUse = next;
  return JSON.stringify(pre) !== JSON.stringify(next);
}
function installClaudeGuard(): void {
  const file = path.join(REPO_ROOT, '.claude', 'settings.json');
  let settings: Record<string, unknown> = {};
  try { settings = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (e) {
    if (fs.existsSync(file)) { log(`!! ${file} is not valid JSON; write guard NOT installed: ${e instanceof Error ? e.message : String(e)}`); return; }
  }
  if (!addGuard(settings)) { log(`ok  write guard already installed in ${file}`); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  log(`installed write guard (canonical checkouts read-only) -> ${file}`);
}

// The landing workflows gw installs as Claude slash commands and Codex/agy skills, and
// the ones it used to install: setup removes those so a retired name stops working.
const COMMANDS = ['done.md', 'df.md', 'abort.md', 'ready.md', 'gw-sessions.md'];
const RETIRED_COMMANDS = ['donedone'];

function installCommands(): void {
  const srcDir = path.join(GW_HOME, 'commands');
  const dstDir = path.join(os.homedir(), '.claude', 'commands');
  const skillRoots = AGENT_TABLE.filter((a) => a.skillsRoot).map((a) => a.skillsRoot!());
  fs.mkdirSync(dstDir, { recursive: true });
  // Bake this machine's gw paths into the installed slash commands so /done works from
  // ANY repo's worktree (which has no gw checkout of its own — it must call gw by path).
  // The workspace is NOT baked in: the commands unset GW_ROOT and let gw discover the
  // workspace from the worktree they run in, so one install serves every workspace.
  const gwTs = fileURLToPath(import.meta.url);
  for (const f of COMMANDS) {
    const src = path.join(srcDir, f);
    if (!fs.existsSync(src)) { log(`MISSING command source ${src}`); continue; }
    const body = fs.readFileSync(src, 'utf-8').replaceAll('__GW_TS__', gwTs).replaceAll('__GW_TSX__', tsxCmd());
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
  // Only files gw wrote (they call gw.ts by path) are removed; a user's own is kept.
  for (const short of RETIRED_COMMANDS) {
    const targets = [path.join(dstDir, `${short}.md`), ...skillRoots.map((r) => path.join(r, `gw-${short}`, 'SKILL.md'))];
    for (const t of targets) {
      let body = '';
      try { body = fs.readFileSync(t, 'utf-8'); } catch { continue; }
      if (!body.includes('gw.ts')) continue;
      fs.rmSync(path.basename(t) === 'SKILL.md' ? path.dirname(t) : t, { recursive: true, force: true });
      log(`removed retired ${t}`);
    }
  }
}

// The tools gw uses, reported ok / !! . Returns whether a REQUIRED one is missing.
async function checkTools(): Promise<boolean> {
  const tick = (ok: boolean) => (ok ? 'ok ' : '!! ');
  let missingRequired = false;
  const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
  if (nodeMajor < 18) missingRequired = true;
  log(`${tick(nodeMajor >= 18)}node ${process.versions.node}${nodeMajor >= 18 ? '' : ': gw needs node >= 18'}`);
  // gw.sh prefers the local tsx; npx is a slow fallback. A missing local tsx means
  // `npm install` wasn't run here.
  const tsxOk = fs.existsSync(path.join(GW_HOME, 'node_modules', '.bin', 'tsx'));
  if (!tsxOk) missingRequired = true;
  log(`${tick(tsxOk)}tsx (local)${tsxOk ? '' : `: run 'npm install' in ${GW_HOME}`}`);
  const tools: Array<[string, boolean, string]> = [
    ['git', true, 'required for everything'],
    ['gh', false, 'only for --pr and `gw setup --repo`'],
    ...AGENT_TABLE.map((a): [string, boolean, string] => [a.binary, false, a.doctorNote]),
  ];
  for (const [bin, required, note] of tools) {
    const found = (await run('bash', ['-lc', `command -v ${bin}`])).code === 0;
    if (required && !found) missingRequired = true;
    log(`${tick(found || !required)}${pad(bin, 8)}${found ? '' : ` missing: ${note}`}`);
  }
  // gw.sh exports GW_HOME when sourced; agent shells that rebuild `gw` from a snapshot
  // (Claude Code) depend on it. Unset here = an old gw.sh was sourced, or a stale shell.
  log(process.env.GW_HOME
    ? `ok GW_HOME=${process.env.GW_HOME}`
    : `.. GW_HOME not exported: agent shells (e.g. Claude Code) may fail to find gw; open a new shell (and restart the agent)`);
  // Herdr is optional: only `gw start --herdr` (or "herdr": true) needs it.
  if (inHerdr()) {
    const herdrOk = (await run('bash', ['-lc', 'command -v herdr'])).code === 0;
    log(`${tick(herdrOk)}herdr: inside workspace ${process.env.HERDR_WORKSPACE_ID}${herdrOk ? '; gw start --herdr available' : ', but the herdr CLI is not on PATH'}`);
  } else {
    log('.. herdr: not inside Herdr (gw start --herdr needs a Herdr pane)');
  }
  return missingRequired;
}

// Wire `gw` into the shell rc, once. Returns what it did, for the log.
function wireShell(rcFlag: string): void {
  const line = sourceLine();
  const rc = rcFlag ? path.resolve(rcFlag) : defaultRc();
  const already = rcFilesSourcing();
  if (already.length && (!rcFlag || already.includes(rc))) { log(`ok shell: gw.sh sourced from ${already.join(', ')}`); return; }
  try {
    fs.appendFileSync(rc, `\n# gw (Grove Workspace)\n${line}\n`);
    log(`shell: added to ${rc}:  ${line}  (open a new shell, or: source ${rc})`);
  } catch (e) {
    log(`!! could not write ${rc}: ${e instanceof Error ? e.message : String(e)}\n    add this line to your shell rc by hand:\n  ${line}`);
  }
}

// Make a workspace in `root`: clone any --repo, detect the repos beside each other,
// write gw.config.json. Returns false (and says why) when there is nothing to make.
async function scaffoldWorkspace(root: string, flags: Flags): Promise<boolean> {
  for (const spec of flags.repoFlags) {
    const name = spec.split('/').pop() || spec;
    const dest = path.join(root, name);
    if (fs.existsSync(dest)) { log(`${name} already present, skipping clone`); continue; }
    log(`cloning ${spec} -> ${name} ...`);
    const c = await run('gh', ['repo', 'clone', spec, dest], { onStdout: (s) => process.stderr.write(s) });
    if (c.code !== 0) die(`clone failed for ${spec}: ${c.stderr.trim().split('\n').pop()}`);
  }
  const entries = fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== '.worktrees' && !e.name.startsWith('.'))
    .filter((e) => fs.existsSync(path.join(root, e.name, '.git')))
    .map((e) => path.join(root, e.name))
    .sort();
  if (!entries.length) { log(`.. no ${CONFIG_NAME} here and no git repos under ${root}: this is not a workspace. Run gw setup in the folder that holds your repos (or pass --repo owner/name) to make one.`); return false; }
  // Making a workspace is the one thing setup does that a person may not expect, so
  // it asks first (an agent passes --yes, or --repo, which says it outright).
  const names = entries.map((e) => path.basename(e)).join(', ');
  if (!flags.yes && !flags.repoFlags.length) {
    if (!process.stdin.isTTY) { log(`.. no ${CONFIG_NAME} here. To make a gw workspace of ${names}, re-run: gw setup --yes`); return false; }
    if (!(await confirm(`make a gw workspace in ${root} with ${names}? [y/N] `))) { log('no workspace made.'); return false; }
  }
  const repos = [];
  for (const dir of entries) { const r = await detectRepo(root, dir); repos.push(r); log(`detected ${r.key} (${r.slug || 'no remote'}, base ${r.base}, gate ${r.gate ? r.gate.join(' ') : 'none'})`); }
  // No `agents` override: loadWorkspace() merges every DEFAULT_AGENTS entry in as the
  // baseline, so a scaffolded copy would only go stale. `agents.<key>` customizes one later.
  const config: RawConfig = { base: 'main', launcher: DEFAULT_LAUNCHER, namer: DEFAULT_NAMER, defaultAgent: 'claude', brandColor: DEFAULT_BRAND, repos };
  fs.writeFileSync(path.join(root, CONFIG_NAME), JSON.stringify(config, null, 2) + '\n');
  log(`wrote ${path.join(root, CONFIG_NAME)} (gates are best guesses: check them)`);
  return true;
}

// `gw setup`: everything that makes gw work on this machine and in this workspace,
// safe to run again any time: checks the tools, wires the shell rc, makes the
// workspace if there is none (asking first), installs the slash commands and skills,
// the guidance block and the write guard. --check only reports and changes nothing.
async function cmdSetup(flags: Flags): Promise<void> {
  const missing = await checkTools();
  const root = process.env.GW_ROOT ? path.resolve(process.env.GW_ROOT) : process.cwd();
  let w: Workspace | null = null;
  try { w = loadWorkspace(root); } catch { /* none here */ }
  if (flags.check) {
    const sourced = rcFilesSourcing();
    log(sourced.length ? `ok shell: gw.sh sourced from ${sourced.join(', ')}` : `!! shell: gw.sh not sourced in any rc; gw setup adds: ${sourceLine()}`);
    log(w ? `ok workspace: ${w.root} (${w.repoKeys.length} repo(s): ${w.repoKeys.join(', ')})` : `.. workspace: no ${CONFIG_NAME} here`);
    if (missing) die('setup --check: missing required tools above.');
    emit('NONE');
    return;
  }
  if (missing) die('setup: missing required tools above; install them and re-run.');
  wireShell(flags.rc);
  installCommands();
  if (flags.all) { await setupAll(); emit('NONE'); return; }
  if (!w || flags.force) {
    const at = w?.root ?? root;
    if (!(await scaffoldWorkspace(at, flags))) { emit('NONE'); return; }
    w = loadWorkspace(at);
  }
  bind(w);
  installAgentGuidance();
  installClaudeGuard();
  await installPushHooks();
  for (const k of REPO_KEYS) log(`${fs.existsSync(path.join(REPOS[k].dir, '.git')) ? 'ok' : '!!'}  ${k} repo at ${REPOS[k].dir}`);
  log(`ok workspace: ${REPO_ROOT}. Next: gw start`);
  emit('NONE');
}

// `gw setup --all`: refresh the per-workspace pieces (guidance block, write guard,
// pre-push hooks) in // every workspace gw knows on this machine. Run it after moving gw. A recorded root
// with no gw.config.json any more is dropped from the list; one that fails to load is
// reported and kept.
async function setupAll(): Promise<void> {
  const known = knownWorkspaces();
  if (!known.length) { log(`no known workspaces yet (${workspacesFile()}); run gw setup in each workspace once`); return; }
  const keep: string[] = [];
  let failed = 0;
  delete process.env.GW_ROOT; // each recorded root, not the workspace this shell is in
  for (const root of known) {
    if (!fs.existsSync(path.join(root, CONFIG_NAME))) { log(`dropped ${root}: no ${CONFIG_NAME} there any more`); continue; }
    keep.push(root);
    try { bind(loadWorkspace(root)); } catch (e) { failed++; log(`!! ${root}: ${e instanceof Error ? e.message : String(e)}`); continue; }
    installAgentGuidance();
    installClaudeGuard();
    await installPushHooks();
  }
  saveWorkspaces(keep);
  if (failed) die(`setup --all: ${failed} workspace(s) failed to load (above)`);
  log(`ok ${keep.length} workspace(s) refreshed`);
}
async function ghHandle(dir: string): Promise<string> {
  const email = await gitOut(dir, ['config', 'user.email']);
  if (email.includes('@')) return slugify(email.split('@')[0]) || 'dev';
  return slugify(await gitOut(dir, ['config', 'user.name'])) || 'dev';
}

// ── run: take a turn on this machine ────────────────────────────────────────

const RUN_USAGE = 'usage: gw run [--alone|--shared] [--use <name>]... [--why <text>] [--stamp] -- <command> [args...]';
const RESOURCE = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,79}$/;

// `gw run [--alone|--shared] [--use <name>] [--why <text>] -- <cmd>`: wait for a turn in
// this machine's queue (lib/turns.ts), run the command, give the turn up when it ends.
// The job runs in its own process group when stdin is not a terminal (an agent's or a
// script's job), so the turn stays held while any of it runs, even if gw itself is
// killed; from a terminal it stays in the foreground group so it can read the keyboard.
// Exit code: the command's (128+n for a signal), 127 when it could not be started.
async function cmdRun(argv: string[]): Promise<void> {
  const dd = argv.indexOf('--');
  if (dd < 0 || dd === argv.length - 1) die(`${RUN_USAGE}\n(the command goes after --)`);
  const opts = argv.slice(0, dd), cmd = argv.slice(dd + 1);
  let mode: TurnMode | null = null;
  const uses: string[] = [];
  let why = '';
  let stamp = false;
  for (let i = 0; i < opts.length; i++) {
    const a = opts[i];
    if (a === '--stamp') stamp = true;
    else if (a === '--alone' || a === '--shared') {
      const m: TurnMode = a === '--alone' ? 'alone' : 'shared';
      if (mode && mode !== m) die('--alone and --shared contradict each other.');
      mode = m;
    } else if (a === '--use') {
      const v = opts[++i] ?? '';
      if (!RESOURCE.test(v)) die(`--use needs a resource name (letters, digits, : . _ / -), got "${v}".\n${RUN_USAGE}`);
      uses.push(v);
    } else if (a === '--why') why = opts[++i] ?? '';
    else if (a === '-h' || a === '--help') { console.log(HELP); return; }
    else die(`unknown flag for gw run: ${a}\n${RUN_USAGE}`);
  }
  const want = mode ?? 'shared';
  // Its events go to the log of the workspace it runs in (none outside one).
  const where = whereIs(process.cwd());
  // --stamp: the tree the command is about to check, as it is on disk (README "Stamps").
  const stampAt = stamp ? await stampTarget(where.workspace) : null;
  const { held, done } = await acquireLogged({ mode: want, uses, why: why.slice(0, 200), cmd: shortCmd(cmd.join(' ')) }, where.workspace, where.session, (blocking) =>
    log(`waiting for a turn on this machine (${[want, ...uses].join(', ')}), behind:\n    ${blocking.join('\n    ')}`));
  if (held.waitedMs >= 1000) log(`turn #${held.turn.id} started after ${fmtMs(held.waitedMs)}`);
  const ownGroup = !process.stdin.isTTY;
  const runStart = Date.now();
  const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', detached: ownGroup, env: { ...process.env, GW_TURN: held.turn.id } });
  // Pass signals on: to the job's own group, or (in a terminal's foreground group,
  // where Ctrl-C already reached the job) only the ones the terminal didn't send.
  // gw itself stays up so it gives the turn up only once the job has ended.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => {
      if (!ownGroup && sig === 'SIGINT') return;
      try { if (ownGroup && child.pid) process.kill(-child.pid, sig); else child.kill(sig); } catch { /* already gone */ }
    });
  }
  const code = await new Promise<number>((resolve) => {
    child.on('spawn', () => { if (!held.nested && child.pid) recordJob(held.turn, child.pid, ownGroup); });
    child.on('error', (e) => { log(`could not run ${cmd[0]}: ${e.message}`); resolve(127); });
    child.on('exit', (c, sig) => resolve(c ?? (sig ? 128 + (os.constants.signals[sig] ?? 0) : 1)));
  });
  if (!held.nested) { release(held.turn); done({ exit: code }); }
  if (stampAt) await stampAfter(stampAt, cmd.join(' '), code, Date.now() - runStart);
  emit('NONE');
  process.exit(code);
}

/** The repo `gw run --stamp` stamps (the one the cwd is in), its tree before the run,
 *  and the paths it leaves out (its linkPaths, which never land). */
async function stampTarget(workspace: string | null): Promise<{ dir: string; tree: string; exclude: string[] }> {
  const top = await git(process.cwd(), ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) die('gw run --stamp: not inside a git repo, so there is no tree to stamp.');
  const dir = top.stdout.trim();
  let exclude: string[] = [];
  try { if (workspace) exclude = loadWorkspace(workspace).repos[path.basename(dir)]?.linkPaths ?? []; } catch { /* no config: nothing left out */ }
  return { dir, tree: await workTree(dir, exclude), exclude };
}
/** After the run: stamp the tree with the result, unless the files changed meanwhile
 *  (then what was checked is no longer what is there, and no stamp is written). */
async function stampAfter(t: { dir: string; tree: string; exclude: string[] }, cmd: string, code: number, durationMs: number): Promise<void> {
  try {
    if ((await workTree(t.dir, t.exclude)) !== t.tree) { log('no stamp: files changed while the command ran, so the result is not for one tree.'); return; }
    const result = code === 0 ? 'pass' : 'fail';
    const pushed = await writeStamp(t.dir, { tree: t.tree, result, machine: os.hostname(), at: new Date().toISOString(), cmd, duration_ms: durationMs });
    log(`stamped ${result} on tree ${t.tree.slice(0, 12)}${pushed ? ' (pushed to origin)' : ' (local only: the push to origin failed)'}`);
  } catch (e) { log(`no stamp: ${e instanceof Error ? e.message : String(e)}`); }
}

// ── log: the workspace's history ─────────────────────────────────────────────

// `gw log [--since <time>] [--session <id>] [--json]`: what happened in this workspace,
// from its event log (lib/events.ts), newest last. --since takes 30m, 24h, 7d, 2w or a
// date; --session a session id or its short form (WT-033). --json prints the events as
// one JSON array, exactly as logged.
function cmdLog(flags: Flags): void {
  let events = readEvents(REPO_ROOT);
  if (flags.since) {
    const t = parseSince(flags.since);
    if (t === null) die(`--since takes a duration (30m, 24h, 7d, 2w) or a date, got "${flags.since}".`);
    events = events.filter((e) => Date.parse(e.at) >= t);
  }
  if (flags.sessionFilter) events = events.filter((e) => sessionMatches(e, flags.sessionFilter));
  if (flags.json) console.log(JSON.stringify(events, null, 2));
  else if (!events.length) log(`no events${flags.since || flags.sessionFilter ? ' match' : ' yet'} in ${eventsFile(REPO_ROOT)}`);
  else for (const e of events) console.log(logLine(e));
  emit('NONE');
}

// ── status: one glance at every repo + worktree ──────────────────────────────

interface WtStatus { dir: string; branch: string; uncommitted: number; untracked: number; ahead: number; behind: number; hasUpstream: boolean; }

async function worktreeStatus(wt: string): Promise<WtStatus> {
  const porcelain = (await gitOut(wt, ['status', '--porcelain', '--untracked-files=normal'])).split('\n').filter(Boolean);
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

// The size block `status` carries per session: per repo and in total.
async function sizeOf(session: string): Promise<{ repos: RepoSize[]; total: { files: number; added: number; deleted: number }; tests: boolean }> {
  const repos = await sessionSize(session);
  const total = { files: 0, added: 0, deleted: 0 };
  for (const r of repos) { total.files += r.files; total.added += r.added; total.deleted += r.deleted; }
  return { repos, total, tests: repos.some((r) => r.tests) };
}

function printTurns(turns: TurnView[]): void {
  console.log('\nThis machine:');
  if (!turns.length) { console.log('  no turns running or waiting'); return; }
  for (const t of turns) console.log(`  ${turnLine(t)}`);
}

// `gw status [WT-id] [--json]`: every session (or the one named) with its repos, size
// and Herdr tab, and this machine's queue of turns. Outside a workspace: the queue only.
async function cmdStatus(flags: Flags, inWorkspace: boolean): Promise<void> {
  const turns = await listTurns();
  if (!inWorkspace) {
    if (flags.session) die(`no ${CONFIG_NAME} here, so no session ${flags.session}: run it inside the workspace.`);
    if (flags.json) console.log(JSON.stringify({ gw: { version: GW_VERSION }, root: null, turns, sessions: [] }, null, 2));
    else printTurns(turns);
    emit('NONE');
    return;
  }
  const all = listSessions(WORKTREES_DIR);
  if (flags.session && !all.includes(flags.session)) die(`no session ${flags.session}`);
  const sessions = flags.session ? [flags.session] : all;
  // Cheap: only farms whose canonical install changed since they were linked. A session
  // asked for by name is relinked in full.
  for (const id of sessions) logRelink(id, relinkSession(WORKTREES_DIR, id, REPO_KEYS, { onlyStale: !flags.session }));
  const events = readEvents(REPO_ROOT);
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
      const task = await taskOf(id, events);
      out.push({
        id, dir: sessionDir(WORKTREES_DIR, id), branch: `gw/${id}`, ...readSessionAgent(id), herdr: readSessionHerdr(id),
        task: { state: task.state, stage: STAGE[task.state], next: NEXT[task.state], text: task.text, at: task.at, submittedAt: task.submitAt }, ...readAcceptance(id),
        hasUnlandedWork: unlanded.length > 0, unlanded, startedAt: act.start, lastActivityAt: act.last,
        idleSeconds: act.last === null ? null : nowSec - act.last, repos, size: await sizeOf(id),
      });
    }
    console.log(JSON.stringify({ gw: { version: GW_VERSION }, root: REPO_ROOT, turns, sessions: out }, null, 2));
    emit('NONE');
    return;
  }
  if (!sessions.length) console.log('\nNo active gw sessions. `gw start` to begin one.');
  let dirty = 0;
  for (const session of sessions) {
    const herdr = readSessionHerdr(session);
    const size = await sizeOf(session);
    const sizeNote = size.total.files ? `  ${size.total.files} file(s), +${size.total.added} -${size.total.deleted}${size.tests ? ', tests' : ''}` : '';
    const task = await taskOf(session, events);
    console.log(`\n${session}${sizeNote}${herdr ? `  (herdr tab ${herdr.tab}, pane ${herdr.pane}${herdr.open === false ? ', closed' : ''})` : ''}  [${task.state}${task.text ? `: ${task.text.split('\n')[0].slice(0, 80)}` : ''}]`);
    for (const repo of REPO_KEYS) {
      const wt = sessionRepoDir(WORKTREES_DIR, session, repo);
      if (!fs.existsSync(path.join(wt, '.git'))) continue;
      const s = await worktreeStatus(wt);
      if (s.uncommitted || s.ahead) dirty++;
      const notes: string[] = [];
      if (s.uncommitted) notes.push(`${s.uncommitted} uncommitted`);
      if (s.untracked) notes.push(`${s.untracked} untracked`);
      if (s.ahead) notes.push(`${s.ahead} unpushed`);
      const r = size.repos.find((x) => x.repo === repo);
      if (r) notes.push(`${r.files} file(s) +${r.added} -${r.deleted} in ${r.areas.join(',')}`);
      console.log(`  ${s.uncommitted === 0 && s.ahead === 0 ? 'ok ' : '!! '}${pad(repo, 12)} ${pad(s.branch, 26)} ${notes.join(', ') || 'clean'}`);
    }
  }
  if (sessions.length) {
    console.log(dirty === 0
      ? '\nAll sessions clean (committed or empty). (untracked-only entries are fine.)'
      : `\n${dirty} worktree(s) have uncommitted or unpushed work: see the !! lines above.`);
  }
  printTurns(turns);
  emit('NONE');
}

// ── ready: safe to deploy? ─────────────────────────────────────────────────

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
    const st = fs.lstatSync(wt, { throwIfNoEntry: false });
    if (!st || !fs.existsSync(path.join(wt, '.git'))) {
      const { held } = await branchWork(REPOS[repo].dir, `gw/${session}`, REPOS[repo].base);
      if (held) unlanded.push(`${repo}: ${held}, and its worktree is missing (gw start ${session} --no-launch puts it back)`);
    }
    if (!st) continue;
    if (!fs.existsSync(path.join(wt, '.git'))) {
      // Not a worktree any more, but whatever it holds would go with the session.
      if (st.isDirectory() && fs.readdirSync(wt).some((f) => !REPOS[repo].linkPaths.includes(f))) unlanded.push(`${repo}: files in ${wt}, which is no longer a git worktree`);
      continue;
    }
    const s = await worktreeStatus(wt);
    // The session's branch as well as HEAD: removal deletes that branch, whatever is checked out.
    const own = (await git(wt, ['rev-parse', '--verify', '-q', `refs/heads/gw/${session}`])).code === 0 ? [`refs/heads/gw/${session}`] : [];
    const count = await git(wt, ['rev-list', '--count', 'HEAD', ...own, '--not', `origin/${REPOS[repo].base}`]);
    const ahead = parseInt(count.stdout.trim() || '0', 10);
    const notes: string[] = [];
    // Unknown must never read as "nothing here": this decides what may be removed.
    const status = await git(wt, ['status', '--porcelain']);
    if (status.code !== 0) notes.push(`git status failed (${status.stderr.trim().split('\n').pop()})`);
    if (count.code !== 0) notes.push(`git could not count its commits (${count.stderr.trim().split('\n').pop()})`);
    if (s.uncommitted) notes.push(`${s.uncommitted} uncommitted`);
    if (s.untracked) notes.push(`${s.untracked} untracked`);
    if (ahead) notes.push(`${ahead} unlanded commit(s)`);
    notes.push(...await hiddenEdits(wt, REPOS[repo].linkPaths));
    if (notes.length) unlanded.push(`${repo}: ${notes.join(', ')}`);
  }
  const stray = strayFiles(WORKTREES_DIR, session, REPO_KEYS);
  if (stray.length) unlanded.push(strayNote(stray));
  return unlanded;
}

/** Whether `ready` may remove a session with nothing to land: idle for READY_PRUNE_SEC
 *  (2 days), its Herdr tab not known to be open, and not the folder gw runs in. */
const READY_PRUNE_SEC = 2 * 86400;
async function removableIdle(session: string, last: number | null, nowSec: number): Promise<boolean> {
  if (last !== null && nowSec - last < READY_PRUNE_SEC) return false;
  if (readSessionHerdr(session)?.open === true) return false;
  let dir = sessionDir(WORKTREES_DIR, session);
  try { dir = fs.realpathSync(dir); } catch { /* gone */ }
  const cwd = (() => { try { return fs.realpathSync(process.cwd()); } catch { return ''; } })();
  if (cwd === dir || cwd.startsWith(dir + path.sep)) return false;
  return true;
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
    removed: [] as string[],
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
    } else if (await removableIdle(session, act.last, nowSec)) {
      const held = await removeSession(WORKTREES_DIR, session, REPO_KEYS, `gw/${session}`);
      if (held.length) {
        say(`!! ${session}: kept, it holds work: ${held.join('; ')}`);
        problems.push(`${session} has unlanded work: ${held.join('; ')}`);
        continue;
      }
      report.removed.push(session);
      say(`ok ${session}: nothing to land and idle${age}: removed`);
    } else {
      say(`ok ${session}: open but unchanged${age}; not blocking. gw abort ${session} to tidy up`);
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
    say('\nNOT ready:');
    for (const p of problems) say(`  - ${p}`);
    emit('NONE');
    process.exit(1);
  }
  say(`\nREADY — nothing unlanded; ${REPO_KEYS.join(', ')} are exactly origin/<base>.`);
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

// ── flags + dispatch ─────────────────────────────────────────────────────────

interface Flags {
  dryRun: boolean; noCheck: boolean; check: boolean; noSync: boolean; quick: boolean; full: boolean; pr: boolean; inClaude: boolean; yes: boolean;
  echoPrompt: boolean; simulatePushReject: boolean; force: boolean;
  noContinue: boolean; new: boolean; show: boolean; help: boolean; noLaunch: boolean; json: boolean; all: boolean;
  herdr: boolean; noHerdr: boolean; noDeliver: boolean;
  accept: string[]; acceptCmds: string[]; positionals: string[]; timeout: string; after: string; note: string;
  prompt: string | null; name: string; since: string; sessionFilter: string; version: boolean;
  message: string; summary: string; news: string; skipQuickCheck: string; session: string; repoFlags: string[]; rc: string; agent: string; model: string; effort: string;
  permissionMode: string; fetch: boolean; unknown: string[];
}
function parseFlags(argv: string[]): Flags {
  const f: Flags = {
    dryRun: false, noCheck: false, check: false, noSync: false, quick: false, full: false, pr: false, inClaude: false, yes: false,
    echoPrompt: false, simulatePushReject: false, force: false,
    noContinue: false, new: false, show: false, help: false, noLaunch: false, json: false, all: false,
    herdr: false, noHerdr: false, noDeliver: false,
    accept: [], acceptCmds: [], positionals: [], timeout: '', after: '', note: '',
    prompt: null, name: '', since: '', sessionFilter: '', version: false,
    message: '', summary: '', news: '', skipQuickCheck: '', session: '', repoFlags: [], rc: '', agent: '', model: '', effort: '', permissionMode: '', fetch: false, unknown: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') f.dryRun = true;
    else if (a === '--no-check') f.noCheck = true;
    else if (a === '--check') f.check = true;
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
    else if (a === '--all') f.all = true;
    else if (a === '--herdr') f.herdr = true;
    else if (a === '--no-herdr') f.noHerdr = true;
    else if (a === '--no-deliver') f.noDeliver = true;
    else if (a === '--accept') f.accept.push(argv[++i] ?? '');
    else if (a === '--accept-cmd') f.acceptCmds.push(argv[++i] ?? '');
    else if (a === '--timeout') f.timeout = argv[++i] ?? '';
    else if (a === '--after') f.after = argv[++i] ?? '';
    else if (a === '--note') f.note = argv[++i] ?? '';
    else if (a === '--prompt') f.prompt = argv[++i] ?? '';
    else if (a === '--name') f.name = argv[++i] ?? '';
    else if (a === '--since') f.since = argv[++i] ?? '';
    else if (a === '--session') f.sessionFilter = argv[++i] ?? '';
    else if (a === '--version' || a === '-V') f.version = true;
    else if (a === '--echo-prompt') f.echoPrompt = true;
    else if (a === '--simulate-push-reject') f.simulatePushReject = true;
    else if (a === '--rc') f.rc = argv[++i] ?? '';
    else if (a === '--repo') f.repoFlags.push(argv[++i] ?? '');
    else if (a === '--agent') f.agent = argv[++i] ?? '';
    else if (a === '--model') f.model = argv[++i] ?? '';
    else if (a === '--effort') f.effort = argv[++i] ?? '';
    else if (a === '--permission-mode') f.permissionMode = argv[++i] ?? '';
    else if (a === '--fetch') f.fetch = true;
    else if (a === '-m' || a === '--message') f.message = argv[++i] ?? '';
    else if (a === '--summary') f.summary = argv[++i] ?? '';
    else if (a === '--news') {
      f.news = argv[++i] ?? '';
      if (Buffer.byteLength(f.news) > 100_000) die('--news is over 100 KB: it is handed to the landHook in its environment.'); // Linux: 128 KB a string
    }
    else if (a === '--skip-quick-check') {
      f.skipQuickCheck = (argv[++i] ?? '').replace(/\s+/g, ' ').trim();
      if (!f.skipQuickCheck || f.skipQuickCheck.startsWith('-')) die('--skip-quick-check needs its reason in words: it is written into the commit.');
    }
    else if (a === '-h' || a === '--help') f.help = true;
    else if (!a.startsWith('-')) { f.positionals.push(a); if (!f.session) f.session = a; } // positional: session-id for start(resume)/done/abort, ids and text for the task verbs
    else if (a.startsWith('-')) f.unknown.push(a); // unrecognized flag — rejected, never silently ignored
  }
  return f;
}

const HELP = `gw — Grove Workspace

  gw setup [--check] [--yes] [--force]        make gw work here: check the tools, wire the
           [--repo owner/name ...] [--rc f]   shell rc, make the workspace if there is none
                                              (asks first; --yes for scripts, --repo clones
                                              repos into it, --force remakes the config),
                                              install the slash commands, skills, guidance
                                              block, write guard and git pre-push hook
                                              (only gw's lands push to the base branch; a
                                              person who means it: GW_ALLOW_MAIN=1 git
                                              push). Safe to re-run.
                                              --check only reports and changes nothing.
  gw setup --all                              refresh the guidance block, guard and hook in
                                              every workspace gw has used on this machine
                                              (run it after moving gw).
  gw start [WT-id] [--no-continue] [--new]    branch every repo, choose + launch an agent
           [--agent claude|codex|grok]
           [--model id] [--effort level]
           [--permission-mode mode]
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
  gw done [--pr] [--no-check] [--no-sync]     merge origin/<base> in, gate, then
          [--quick|--full] [-m msg]           squash-merge each changed repo
          [--summary text] [--news text]      (without -m the message is the session's
                                              own summary in conventional style: its
                                              gw submit note, else --summary, else its
                                              title; the gate takes a shared turn on this
                                              machine, holding the workspace's gate, or
                                              its repo's with "gateLock": "repo";
                                              --no-sync skips the pre-gate merge;
                                              --quick runs each repo's lighter,
                                              diff-scoped gateQuick; --full forces
                                              the full gate even where a repo
                                              defaults to quick via gateQuickDefault.
                                              A repo's "quickCheck" runs on the merged
                                              result of every land, --no-check too;
                                              --skip-quick-check "why" passes a broken
                                              one and writes why into the commit.
                                              --news is handed whole to the landHook as
                                              GW_NEWS; the last line that hook prints is
                                              the land's version. --json prints the land's
                                              record. A session with edits newer than its
                                              gate is kept, never removed.
                                              A repo with "stamps" skips its gate when
                                              a passing stamp matches the exact tree
                                              to land, see gw run --stamp. If origin/<base>
                                              moves after the gate, it is merged in and
                                              gated again: 3 rounds at most)
  gw done --show                              preview per-repo diff to be landed (read-only)
  gw abort [WT-id] [--yes]                    discard a session's work (shows what's
                                              unlanded first; refuses unlanded work
                                              in agent mode without --yes)
  gw status [WT-id] [--json]                  every session (or one): repos, size, tab;
                                              and this machine's turns. Works anywhere
                                              (outside a workspace: the turns only)
  gw submit [--note text]                     (the agent in a session) commit, gate, run
                                              the task's checks, record it as finished;
                                              never lands. With nothing changed, --note
                                              is the result
  gw ask "<question>" | gw fail "<reason>"    (the agent) stop with a question, or because
                                              it cannot finish
  gw answer <WT-id> "<text>" [--no-deliver]   (the lead) answer; sent to the agent's pane
  gw review <WT-id> pass|fail ["<why>"]       judge a submitted task
  gw wait [WT-id...] [--timeout 30m]          block until a task changes state, or its
          [--after time] [--json]             agent stalls, or the timeout (max 4h)
  gw land [WT-id] ...                         gw done; reuses a current submit's gate
  gw land <WT-id> --fetch                     land a session another machine pushed
                                              (gw submit pushes gw/<id>): fetch it into
                                              a session here, then land it as above.
                                              "postLand" in config runs after any land
  gw start ... --accept "<text>"              acceptance criteria for the task's prompt;
               --accept-cmd "<command>"       checks gw submit runs (both repeatable)
  gw preflight [--json] (or gw ready)         safe to deploy? Nothing unlanded, every
                                              checkout exactly origin/<base>. Removes
                                              sessions with nothing to land, idle 2 days
  gw run [--alone|--shared] [--use name]...   wait for a turn on this machine, run the
         [--why text] [--stamp]               command, give the turn up when it ends.
         -- <command> [args]
                                              --alone: nothing else queued runs beside it
                                              (timing runs); --shared (default): beside
                                              other shared turns (builds). --use name:
                                              also needs that resource to itself (card).
                                              --stamp: record the result on the repo's
                                              tree (refs/gw/stamps/<tree>, pushed to
                                              origin) so gw done can skip a re-run.
  gw log [--since 24h|7d|date]                the workspace's history, newest last:
         [--session WT-id] [--json]           sessions started, gates passed and failed,
                                              turns waited for and held, lands, failures,
                                              aborts (from <root>/.gw/events.jsonl)
  gw --version                                print gw's version

Config: ${CONFIG_NAME} at the workspace root (GW_ROOT overrides discovery).`;

const [, , sub, ...rest] = process.argv;
(async () => {
  // `gw run`'s own flags end at `--`; everything after is the job's, never parsed here.
  if (sub === 'run') return cmdRun(rest);
  const flags = parseFlags(rest);
  if (sub === undefined || sub === '--help' || sub === '-h' || sub === 'help') { console.log(HELP); return; }
  if (sub === '--version' || sub === '-V' || flags.version) { console.log(GW_VERSION); return; }
  // `gw <sub> --help` prints usage and does NOTHING ELSE — never falls through to the
  // command (a stray `gw start --help` used to create a whole session). Unknown flags are
  // a hard error rather than being silently ignored on a session-mutating command.
  if (flags.help) { console.log(HELP); return; }
  if (flags.unknown.length) die(`unknown flag${flags.unknown.length > 1 ? 's' : ''}: ${flags.unknown.join(', ')}\n\n${HELP}`);
  if (sub === 'setup') return cmdSetup(flags);         // no workspace needed: may make one
  if (sub === 'status') {                              // outside a workspace: the turns only
    let w: Workspace | null = null;
    try { w = loadWorkspace(); } catch { /* none */ }
    if (w) bind(w);
    return cmdStatus(flags, !!w);
  }

  bind(loadWorkspace());
  switch (sub) {
    case 'start': return cmdStart(flags);
    case 'land': case 'done': return cmdDone(flags, 'land');
    case 'submit': return cmdDone(flags, 'submit');
    case 'ask': return cmdOutcome(flags, 'ask');
    case 'fail': return cmdOutcome(flags, 'giveup');
    case 'answer': return cmdAnswer(flags);
    case 'review': return cmdReview(flags);
    case 'wait': return cmdWait(flags);
    case 'abort': return cmdAbort(flags);
    case 'preflight': case 'ready': return cmdReady(flags); // ready: the old name, still what Control's agent runs
    case 'log': return cmdLog(flags);
    default: die(`unknown subcommand "${sub}". use: setup | start | submit | ask | fail | answer | review | wait | land | done | abort | status | preflight | run | log`);
  }
})().catch((e) => die(e instanceof Error ? e.message : String(e)));
