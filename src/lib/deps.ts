/**
 * Why a gate could not run: a tool that isn't there, usually because the canonical
 * checkout's node_modules (which every worktree links) is missing or half installed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Packages the lockfile in `dir` lists that `dir`'s node_modules lacks (optional and
 *  platform-only ones aside), or null when there is no npm lockfile to go by. */
export function missingPackages(dir: string): string[] | null {
  let packages: Record<string, { optional?: boolean; devOptional?: boolean; peer?: boolean; link?: boolean; os?: string[]; cpu?: string[] }>;
  try { packages = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf-8')).packages ?? {}; } catch { return null; }
  return Object.entries(packages)
    .filter(([p, i]) => p.startsWith('node_modules/') && !i.optional && !i.devOptional && !i.peer && !i.os && !i.cpu)
    .filter(([p]) => !fs.existsSync(path.join(dir, p)))
    .map(([p]) => p.slice(p.lastIndexOf('node_modules/') + 'node_modules/'.length));
}

const NOT_FOUND = [/(?:^|[\s:])([\w@./+-]+): (?:command )?not found/m, /spawn (\S+) ENOENT/, /could not find [`'"]?([\w@./+-]+)[`'"]?/i, /Cannot find (?:module|package) '([^']+)'/];

/** What to say instead of a bare exit code, or null when nothing points at a missing tool. */
export function missingDepsHint(repo: { dir: string; linkPaths: string[] }, gate: string[], r: { code: number | null; stdout: string; stderr: string }): string | null {
  const said = `${r.stderr}\n${r.stdout.slice(-20_000)}`;
  const tool = NOT_FOUND.map((re) => re.exec(said)?.[1]).find(Boolean);
  const absent = r.code === 127 || /ENOENT/.test(r.stderr);
  if (!absent && !tool) return null;
  // Each node_modules this repo links: its folder is where npm install belongs.
  const dirs = [...new Set(['.', ...repo.linkPaths.filter((l) => path.basename(l) === 'node_modules').map((l) => path.dirname(l))])].map((d) => path.join(repo.dir, d));
  for (const dir of dirs) {
    const gone = missingPackages(dir);
    if (!gone?.length) continue;
    const what = fs.existsSync(path.join(dir, 'node_modules')) ? `is missing ${gone.length} package(s) its lockfile lists (${gone.slice(0, 5).join(', ')}${gone.length > 5 ? ', ...' : ''})` : 'does not exist';
    return `${tool ? `${tool} was not found: ` : ''}${path.join(dir, 'node_modules')} ${what}. Run npm install in ${dir} (the canonical checkout, which every session links), then run this again.`;
  }
  if (!absent) return null; // a missing import with everything installed: the code's own failure
  return `${tool ? `${tool} was not found` : `A command of the gate was not found (${gate.join(' ')})`}: install it, or put it on PATH for this repo. If it comes with the repo's dependencies, install them in ${repo.dir}. Then run this again.`;
}
