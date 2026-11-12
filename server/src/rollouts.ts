import { readdir, readlink, realpath, stat } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';

const valid = (id: string) => /^[a-f0-9-]{36}$/i.test(id);
const inside = (path: string, root: string) => { const rel = relative(root, path); return rel !== '' && rel !== '..' && !rel.startsWith('../'); };
const knownPaths = new Map<string, string>();

/** The rollout this process actually has open wins over a saved id (resume and compaction can replace it). */
export async function codexRollout(home: string, pid?: number, knownId?: string): Promise<{ path: string; id: string } | null> {
  const root = await realpath(join(home, 'sessions')).catch(() => null);
  if (!root) return null;
  if (pid) {
    for (const fd of await readdir(`/proc/${pid}/fd`).catch(() => [])) {
      const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '');
      const id = /\/rollout-[^/]*-([a-f0-9-]{36})\.jsonl$/i.exec(target)?.[1];
      if (!id || !valid(id)) continue;
      const path = await realpath(target).catch(() => null);
      if (path && inside(path, root) && (await stat(path).catch(() => null))?.isFile()) return { path, id };
    }
  }
  if (!knownId || !valid(knownId)) return null;
  const key = `${root}\0${knownId}`;
  const cached = knownPaths.get(key);
  if (cached) {
    const path = await realpath(cached).catch(() => null);
    if (path && inside(path, root) && (await stat(path).catch(() => null))?.isFile()) return { path, id: knownId };
    knownPaths.delete(key);
  }
  // The native layout is sessions/year/month/day. No transcript contents are needed to find a sleeping thread.
  for (const year of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    for (const month of await readdir(join(root, year.name), { withFileTypes: true }).catch(() => [])) {
      if (!month.isDirectory() || !/^\d{2}$/.test(month.name)) continue;
      for (const day of await readdir(join(root, year.name, month.name), { withFileTypes: true }).catch(() => [])) {
        if (!day.isDirectory() || !/^\d{2}$/.test(day.name)) continue;
        const dir = join(root, year.name, month.name, day.name);
        for (const name of await readdir(dir).catch(() => [])) if (name.endsWith(`-${knownId}.jsonl`) && name.startsWith('rollout-')) {
          const path = await realpath(join(dir, name)).catch(() => null);
          if (path && inside(path, root) && basename(path) === name && (await stat(path).catch(() => null))?.isFile()) {
            knownPaths.set(key, path);
            if (knownPaths.size > 1024) knownPaths.delete(knownPaths.keys().next().value!);
            return { path, id: knownId };
          }
        }
      }
    }
  }
  return null;
}
