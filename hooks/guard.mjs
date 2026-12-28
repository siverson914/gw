#!/usr/bin/env node
/**
 * gw write guard: a Claude Code PreToolUse hook (installed by `gw setup`) that
 * refuses Write/Edit/MultiEdit/NotebookEdit on a file inside a CANONICAL repo
 * checkout of a gw workspace. gw only lands what's in a session worktree, so an
 * edit to the canonical copy is silently never landed (or clobbered by the next
 * fast-forward). Plain JS with no dependencies: it runs on every edit, so it
 * must start fast and can't rely on tsx.
 *
 * Allowed: files outside any configured repo, anything under .worktrees/, and
 * git-ignored files in a canonical checkout (server/.env and friends are linked
 * INTO worktrees, so the canonical copy is the one to edit). GW_ALLOW_MAIN=1
 * bypasses it for a deliberate one-off.
 *
 * It also refuses a Bash `npm install` / `npm ci` (and the other npm commands
 * that rewrite node_modules) run inside a session worktree. A worktree's
 * node_modules are links into the canonical checkout's, so npm there replaces the
 * links with real dirs and can gut the canonical install every session shares.
 * `npm install --package-lock-only` (edits only package-lock.json) is allowed.
 * Install in the canonical checkout instead, then `gw status` (it relinks every session whose install changed).
 *
 * And it refuses landing by hand: a Bash `git commit` or `git merge` on the base branch
 * of a canonical checkout, and a `git push` to the base branch from anywhere in the
 * workspace (--no-verify included, which would skip the pre-push hook). gw's own lands
 * run inside gw, so they never pass here. `git merge --ff-only`, `--abort` and
 * `git pull --ff-only` are how a checkout is brought up to date, and pass. It reads the
 * command's words and, whenever it can't be sure (a branch switched in the same command,
 * quotes that don't close, a variable), lets it run: a push hidden in a script gets by
 * too, and the git hook (hooks/pre-push) is what stops that one.
 *
 * Contract: JSON on stdin ({ cwd, tool_name, tool_input: { file_path |
 * notebook_path | command } }); exit 2 + stderr blocks the tool call and shows
 * the reason to the agent.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const CONFIG_NAME = 'gw.config.json';

function findWorkspace(start) {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, CONFIG_NAME))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

function within(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isIgnored(repoDir, file) {
  try { execFileSync('git', ['-C', repoDir, 'check-ignore', '-q', file], { stdio: 'ignore' }); return true; } catch { return false; }
}

// npm subcommands (and aliases) that write node_modules.
const NPM_WRITES = /(?:^|[\s;&|()])npm\s+(?:[-\w=]+\s+)*?(install|i|in|ins|inst|insta|instal|isnt|isntall|add|ci|clean-install|install-clean|ic|install-test|it|uninstall|un|unlink|remove|rm|r|update|up|upgrade|udpate|dedupe|ddp|prune|rebuild|rb|link|ln)(?=\s|$|[;&|)])/;

/** The block message for an npm install inside a session worktree, or null. */
function npmInWorktree(command, cwd) {
  const m = NPM_WRITES.exec(command);
  if (!m) return null;
  if (/--package-lock-only\b/.test(command)) return null;
  const root = findWorkspace(cwd);
  const inSession = (root && within(cwd, path.join(root, '.worktrees'))) || /(?:^|[\s/'"=])\.worktrees\/[^/\s]+\//.test(command);
  if (!inSession) return null;
  return `gw: \`npm ${m[1]}\` inside a gw session worktree is blocked: the worktree's node_modules are links into the canonical checkout, and npm would replace them and can wreck the install every session shares. Add a dependency with \`npm install --package-lock-only --ignore-scripts <pkg>\` here (it only edits package.json/package-lock.json), install for real in the canonical checkout after it lands, then run \`gw status\` (it relinks every session whose install changed).\n`;
}

const HEREDOC = /^<<(-?)\s*(?:'([^']*)'|"([^"]*)"|\\?([^\s;|&<>()]+))/;
/** Past the bodies of the here-documents `docs` (emptied), from the newline at `i`: the index of the last newline read. */
function skipDocs(text, i, docs) {
  while (docs.length) {
    const { tag, dash } = docs.shift();
    for (;;) {
      const e = text.indexOf('\n', i + 1);
      const line = text.slice(i + 1, e < 0 ? text.length : e);
      i = e < 0 ? text.length : e;
      if (e < 0 || (dash ? line.replace(/^\t+/, '') : line) === tag) break;
    }
  }
  return i;
}
/** The index of the quote that ends the one at `i` (after a $ too: $'...'), or -1. */
function endSingle(text, i) {
  if (text[i - 1] !== '$') return text.indexOf("'", i + 1);
  for (i++; i < text.length; i++) { if (text[i] === '\\') i++; else if (text[i] === "'") return i; }
  return -1;
}
/** The index of the `"` that ends the one at `i`, past any $(...) and `...` in it, or -1. */
function endDouble(text, i) {
  for (i++; i < text.length; i++) {
    const c = text[i];
    if (c === '"') return i;
    if (c === '\\') i++;
    else if (c === '`') { for (i++; i < text.length && text[i] !== '`'; i++) if (text[i] === '\\') i++; }
    else if (c === '$' && text[i + 1] === '(') { i = endParen(text, i + 1); if (i < 0) return -1; }
  }
  return -1;
}
/** The index of the `)` that ends the `(` at `i`, or -1 when that can't be told. */
function endParen(text, i) {
  const docs = [];
  for (let depth = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === "'") { i = endSingle(text, i); if (i < 0) return -1; }
    else if (c === '"') { i = endDouble(text, i); if (i < 0) return -1; }
    else if (c === '(') depth++;
    else if (c === ')') { if (--depth === 0) return i; }
    else if (c === '#' && /\s/.test(text[i - 1])) { while (i + 1 < text.length && text[i + 1] !== '\n') i++; }
    else if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const m = HEREDOC.exec(text.slice(i, i + 200));
      if (m) { docs.push({ tag: m[2] ?? m[3] ?? m[4], dash: !!m[1] }); i += m[0].length - 1; }
    } else if (c === '\n') i = skipDocs(text, i, docs);
    else if (c === 'c' && /^case\s/.test(text.slice(i, i + 5)) && /[\s(;]/.test(text[i - 1])) return -1; // its patterns have a lone )
  }
  return -1;
}

/** A shell command as a list of simple commands (arrays of words), or null when its quotes
 *  don't close. Quoted text stays one word, here-document bodies and comments are dropped;
 *  '(' and ')' come as their own entry. */
function simpleCommands(text) {
  const out = [];
  let words = [], word = null;
  const docs = [];
  const endWord = () => { if (word !== null) { words.push(word); word = null; } };
  const endCommand = () => { endWord(); if (words.length) out.push(words); words = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { if (text[i + 1] === '\n') i++; else word = (word ?? '') + (text[++i] ?? ''); continue; }
    if (c === "'") { const e = endSingle(text, i); if (e < 0) return null; word = (word ?? '') + text.slice(i + 1, e); i = e; continue; }
    if (c === '"') { const e = endDouble(text, i); if (e < 0) return null; word = (word ?? '') + text.slice(i + 1, e).replace(/\\(["\\$`\n])/g, (_, q) => (q === '\n' ? '' : q)); i = e; continue; }
    if (c === '#' && word === null) { while (i + 1 < text.length && text[i + 1] !== '\n') i++; continue; }
    if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const m = HEREDOC.exec(text.slice(i, i + 200));
      if (m) { docs.push({ tag: m[2] ?? m[3] ?? m[4], dash: !!m[1] }); i += m[0].length - 1; endWord(); continue; }
    }
    if (c === '\n') {
      endCommand();
      i = skipDocs(text, i, docs);
      continue;
    }
    if (c === '(' || c === ')') { endCommand(); out.push([c]); continue; }
    if (c === '&' && (text[i - 1] === '>' || text[i + 1] === '>')) { word = (word ?? '') + c; continue; } // 2>&1, &>file
    if (c === ';' || c === '|' || c === '&') { endCommand(); continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    word = (word ?? '') + c;
  }
  endCommand();
  return out;
}

const PREFIX_WORDS = new Set(['command', 'env', 'exec', 'nohup', 'time', 'sudo', 'then', 'do', 'else', 'if', 'while', 'until', '!', '{']);
const expandHome = (p) => p.replace(/^~(?=\/|$)/, os.homedir()).replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, os.homedir());

/** The configured repo that git, run with `where` (-C, --git-dir), works on: { base,
 *  canonical, git (its own git folder) }, or null. Asked of git, not read from the path: a
 *  repo cloned or made inside a configured one is another repo. */
function repoAt(where) {
  let own, common;
  try { [own, common] = execFileSync('git', [...where, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').map((p) => fs.realpathSync(p)); } catch { return null; }
  const root = findWorkspace(path.dirname(common));
  if (!root) return null;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(path.join(root, CONFIG_NAME), 'utf-8')); } catch { return null; }
  for (const r of cfg.repos ?? []) {
    let theirs;
    try { theirs = fs.realpathSync(path.join(path.resolve(root, r.dir ?? r.key), '.git')); } catch { continue; }
    if (theirs === common) return { base: r.base ?? cfg.base ?? 'main', canonical: own === common, git: own };
  }
  return null;
}
function branchAt(where) {
  try { return execFileSync('git', [...where, 'symbolic-ref', '--short', '-q', 'HEAD'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

const PUSH_VALUE_FLAGS = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);
/** Whether `git push <args>`, run on `branch`, pushes `base` to origin. */
function pushesBase(args, branch, base) {
  const names = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry-run' || /^-[a-z]*n[a-z]*$/.test(a)) return false;
    if (a === '--all' || a === '--branches' || a === '--mirror') return true;
    if (PUSH_VALUE_FLAGS.has(a)) { i++; continue; }
    if (/^\d*[<>]/.test(a) || a === '&>') { if (/[<>]$/.test(a)) i++; continue; } // a redirect
    if (!a.startsWith('-')) names.push(a);
  }
  const [remote, ...specs] = names;
  if (remote && remote !== 'origin') return false; // a fork; origin's own URL is caught by the git hook
  if (!specs.length) return branch === base && !args.includes('--tags');
  return specs.some((s) => {
    const spec = s.replace(/^\+/, '');
    let to = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec;
    if (to === 'HEAD' || to === '@') to = branch;
    return to.replace(/^refs\/heads\//, '') === base;
  });
}

/** The block message for a command that lands on the base branch by hand, or null. */
function landsByHand(command, cwd) {
  if (!/\bgit\b/.test(command) || !/\b(commit|merge|push)\b/.test(command)) return null;
  const say = (what, base) => `gw: ${what} is refused: ${base} only moves when gw lands a session. Land it with land_task / gw land (gw land <WT-id>, or gw done inside the session); work belongs in a session worktree (gw start). To bring this checkout up to date: git merge --ff-only origin/${base}. If a person asked for exactly this, they can run it in their own terminal, with GW_ALLOW_MAIN=1 before a push.\n`;
  let dir = cwd; // null once a cd can't be followed
  const outer = [];
  const cmds = simpleCommands(command);
  if (!cmds) return null;
  const switched = new Map(); // git folder -> the branch this command put it on ('' unknown)
  for (const cmd of cmds) {
    if (cmd.length === 1 && cmd[0] === '(') { outer.push(dir); continue; }
    if (cmd.length === 1 && cmd[0] === ')') { if (outer.length) dir = outer.pop(); continue; }
    let i = 0;
    let elsewhere = false; // GIT_DIR=... git: not followed
    while (i < cmd.length && (PREFIX_WORDS.has(cmd[i]) || /^[A-Za-z_]\w*=/.test(cmd[i]))) { if (/^GIT_(DIR|WORK_TREE)=/.test(cmd[i])) elsewhere = true; i++; }
    const to = (p) => { const e = expandHome(p); return /[$`*]/.test(e) ? null : path.isAbsolute(e) ? path.normalize(e) : dir === null ? null : path.resolve(dir, e); };
    if (cmd[i] === 'cd' || cmd[i] === 'pushd') { dir = to(cmd.slice(i + 1).find((w) => !w.startsWith('-')) ?? '~'); continue; }
    if (cmd[i] === 'gh' && cmd.includes('checkout')) return null; // switches to a branch only it knows
    if (path.basename(cmd[i] ?? '') !== 'git' || elsewhere) continue;
    let at = dir, gitDir = null;
    for (i++; i < cmd.length && cmd[i].startsWith('-'); i++) {
      if (cmd[i] === '-C') { const d = expandHome(cmd[++i] ?? ''); at = path.isAbsolute(d) ? to(d) : at === null || /[$`*]/.test(d) ? null : path.resolve(at, d); }
      else if (cmd[i] === '--git-dir') gitDir = cmd[++i] ?? '';
      else if (cmd[i].startsWith('--git-dir=')) gitDir = cmd[i].slice(10);
      else if (cmd[i] === '-c' || cmd[i] === '--work-tree') i++;
    }
    const verb = cmd[i], args = cmd.slice(i + 1);
    if (at === null || !['commit', 'merge', 'push', 'switch', 'checkout'].includes(verb)) continue;
    if (args.includes('--help') || args[0] === '-h') continue;
    if (gitDir !== null && /[$`*]/.test(gitDir)) continue;
    const where = ['-C', at, ...(gitDir === null ? [] : [`--git-dir=${expandHome(gitDir)}`])];
    const repo = repoAt(where);
    if (!repo) continue;
    // The guard reads the branch before the command runs, so one switched here is followed.
    if (verb === 'switch' || verb === 'checkout') { switched.set(repo.git, args.length === 1 && args[0] === repo.base ? repo.base : ''); continue; }
    const branch = switched.get(repo.git) ?? branchAt(where);
    if (verb === 'push') { if (pushesBase(args, branch, repo.base)) return say(`a git push to ${repo.base} by hand`, repo.base); continue; }
    if (!repo.canonical || branch !== repo.base) continue;
    if (verb === 'merge' && args.some((a) => ['--ff-only', '--abort', '--quit'].includes(a))) continue;
    if (verb === 'commit' && args.includes('--dry-run')) continue;
    return say(`git ${verb} on ${repo.base} in the canonical checkout`, repo.base);
  }
  return null;
}

function main(raw) {
  let input;
  try { input = JSON.parse(raw); } catch { return 0; }
  const command = input?.tool_input?.command;
  if (typeof command === 'string') {
    const msg = npmInWorktree(command, path.resolve(input.cwd || process.cwd()));
    if (msg) { process.stderr.write(msg); return 2; }
    const hand = process.env.GW_ALLOW_MAIN === '1' ? null : landsByHand(command, path.resolve(input.cwd || process.cwd()));
    if (hand) { process.stderr.write(hand); return 2; }
    return 0;
  }
  if (process.env.GW_ALLOW_MAIN === '1') return 0;
  const target = input?.tool_input?.file_path ?? input?.tool_input?.notebook_path;
  if (typeof target !== 'string' || !target) return 0;
  const file = path.resolve(input.cwd || process.cwd(), target);

  const root = findWorkspace(path.dirname(file));
  if (!root) return 0;
  if (within(file, path.join(root, '.worktrees'))) return 0;
  let repos;
  try { repos = JSON.parse(fs.readFileSync(path.join(root, CONFIG_NAME), 'utf-8')).repos ?? []; } catch { return 0; }

  for (const repo of repos) {
    const repoDir = path.resolve(root, repo.dir ?? repo.key);
    if (!within(file, repoDir)) continue;
    if (isIgnored(repoDir, file)) return 0;
    const rel = path.relative(repoDir, file);
    const sessions = fs.existsSync(path.join(root, '.worktrees'))
      ? fs.readdirSync(path.join(root, '.worktrees')).filter((s) => fs.existsSync(path.join(root, '.worktrees', s, repo.dir ?? repo.key)))
      : [];
    const where = sessions.length
      ? `Edit it in a session worktree instead, e.g. ${path.join(root, '.worktrees', sessions[sessions.length - 1], repo.dir ?? repo.key, rel)}`
      : 'Start a session first (gw start, or the gw-sessions skill) and edit the file under .worktrees/<id>/.';
    process.stderr.write(
      `gw: ${path.relative(root, file)} is in the canonical ${repo.key} checkout, which is read-only: gw lands only session worktrees, so this edit would never ship. ${where} (Deliberate one-off: GW_ALLOW_MAIN=1.)\n`,
    );
    return 2;
  }
  return 0;
}

let raw = '';
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => { process.exit(main(raw)); });
