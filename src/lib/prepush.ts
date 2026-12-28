/**
 * The git pre-push hook (hooks/pre-push) in each canonical checkout: it refuses a push to
 * the base branch that gw's own land did not make. Session worktrees share the checkout's
 * hooks folder, so it covers them too.
 *
 * It never overwrites anyone's hook. One already in the repo's own hooks folder is moved
 * to gw-chained/pre-push beside it, unchanged, and gw's runs it after its own check (the
 * name stays pre-push, and its folder links to the others, for a hook that looks). A
 * core.hooksPath outside the repo's git folder (a tracked folder, or one shared by every
 * repo of the user) is not gw's to write in: there gw only says which line to add.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { git, gitOut, withLock } from './worktrees.js';

export interface HookReport { state: 'installed' | 'updated' | 'ok' | 'chained' | 'manual' | 'failed'; note: string }

const MARK = '# gw pre-push hook';
const read = (f: string): string | null => { try { return fs.readFileSync(f, 'utf-8'); } catch { return null; } };
const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** Install or refresh the hook of the checkout `dir`. `refreshOnly`: only bring a hook gw
 *  already installed up to date (what gw done does), never add one. */
export async function installPrePush(gwHome: string, dir: string, base: string, refreshOnly = false): Promise<HookReport> {
  const source = path.join(gwHome, 'hooks', 'pre-push');
  const want = read(source);
  if (want === null) return { state: 'failed', note: `${source} is missing` };
  const common = await gitOut(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const hooks = await gitOut(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  if (!common || !hooks) return { state: 'failed', note: `git could not say where the hooks of ${dir} are` };
  const setBase = async (): Promise<boolean> =>
    (await gitOut(dir, ['config', '--local', '--get', 'gw.base'])) === base || (await git(dir, ['config', '--local', 'gw.base', base])).code === 0;

  const rel = path.relative(real(common), real(hooks));
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    const theirs = read(path.join(hooks, 'pre-push')) ?? '';
    const calls = theirs.includes('gw/hooks/pre-push') || theirs.includes(source);
    if (calls && !(await setBase())) return { state: 'failed', note: `could not set gw.base in ${dir}` };
    return calls ? { state: 'ok', note: `called from ${path.join(hooks, 'pre-push')}` }
      : { state: 'manual', note: `core.hooksPath is ${hooks}, which gw does not write in, so pushes to ${base} are NOT blocked here. Add at the top of its pre-push: t=$(mktemp); cat > "$t"; "${source}" "$@" < "$t" || { rm -f "$t"; exit 1; }; exec < "$t"; rm -f "$t"` };
  }

  const file = path.join(hooks, 'pre-push');
  if (refreshOnly && !read(file)?.includes(MARK)) return { state: 'ok', note: 'not installed' };
  if (!(await setBase())) return { state: 'failed', note: `could not set gw.base in ${dir}` };
  if (read(file) === want) return { state: 'ok', note: file };
  // Two setups at once: the second must see what the first left, or it would chain gw's own hook.
  try { return await withLock(path.join(real(common), 'gw-hook.lock'), () => write(hooks, file, want)); }
  catch (e) { return { state: 'failed', note: e instanceof Error ? e.message : String(e) }; }
}

function write(hooks: string, file: string, want: string): HookReport {
  const dir = path.join(hooks, 'gw-chained');
  const chained = path.join(dir, 'pre-push');
  const cur = read(file);
  if (cur === want) return { state: 'ok', note: file };
  const ours = cur !== null && cur.includes(MARK);
  fs.mkdirSync(hooks, { recursive: true });
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  const move = !ours && !!st;
  if (move) {
    fs.mkdirSync(dir, { recursive: true });
    // A tool put its own hook back over gw's: it is the newer one, the older is kept too.
    if (fs.lstatSync(chained, { throwIfNoEntry: false })) fs.renameSync(chained, `${chained}.old-${Date.now()}`);
    if (st.isSymbolicLink()) { fs.symlinkSync(path.resolve(hooks, fs.readlinkSync(file)), chained); fs.unlinkSync(file); }
    else fs.renameSync(file, chained);
    // What it may look for beside itself (pre-commit's pre-push.legacy, husky's folder).
    for (const f of fs.readdirSync(hooks)) {
      if (f === 'gw-chained' || f.endsWith('.sample') || fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false })) continue;
      fs.symlinkSync(path.join('..', f), path.join(dir, f));
    }
  }
  const tmp = `${file}.gw-${process.pid}`;
  fs.writeFileSync(tmp, want, { mode: 0o755 });
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, file);
  if (move) return { state: 'chained', note: `${file}; the hook that was there still runs, from ${chained}` };
  return { state: ours ? 'updated' : 'installed', note: file };
}
