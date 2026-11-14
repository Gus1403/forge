import type { Process } from './agents.js';
import type { ActivityTask } from './activity.js';
import { readlink } from 'node:fs/promises';

type Sample = { at: number; total: number };
type Window = { samples: Sample[]; prior: Map<string, number>; total: number; belowSince: number | null; seenAt: number };

/** CPU accounting for verified task trees. Linux /proc tick accounting uses USER_HZ=100 on this host. */
export class ActivitySampler {
  private windows = new Map<string, Window>();
  private snapshot: Process[] | null = null;
  private byParent = new Map<number, number[]>();
  private byPid = new Map<number, Process>();
  observe(key: string, task: ActivityTask, all: Process[], outputOwners: Map<string, number[]>, at: number): ActivityTask {
    if (this.snapshot !== all) {
      this.snapshot = all;
      this.byParent = new Map(); this.byPid = new Map();
      for (const proc of all) {
        this.byPid.set(proc.pid, proc);
        const children = this.byParent.get(proc.ppid) || [];
        children.push(proc.pid); this.byParent.set(proc.ppid, children);
      }
    }
    const roots = task.processId ? [task.processId] : task.outputPath ? outputOwners.get(task.outputPath) || [] : [];
    const tree = new Set<number>(), pending = roots.slice();
    while (pending.length) { const pid = pending.pop()!; if (tree.has(pid)) continue; tree.add(pid); pending.push(...(this.byParent.get(pid) || [])); }
    let window = this.windows.get(key);
    if (!window) { window = { samples: [], prior: new Map(), total: 0, belowSince: null, seenAt: at }; this.windows.set(key, window); }
    const next = new Map<string, number>();
    for (const pid of tree) {
      const proc = this.byPid.get(pid);
      if (!proc || !Number.isFinite(proc.cpuTicks) || !Number.isFinite(proc.startedTicks)) continue;
      const identity = `${pid}:${proc.startedTicks}`;
      const ticks = proc.cpuTicks!;
      const previous = window.prior.get(identity);
      if (previous !== undefined && ticks >= previous) window.total += ticks - previous;
      next.set(identity, ticks);
    }
    window.prior = next; window.seenAt = at;
    window.samples.push({ at, total: window.total });
    while (window.samples.length > 2 && window.samples[1].at < at - 120000) window.samples.shift();
    const first = window.samples[0], elapsed = at - Math.max(first.at, Date.parse(task.startedAt || '') || first.at);
    const pct = elapsed >= 10000 ? (window.total - first.total) * 1000 / elapsed : 0;
    if (pct >= 1) window.belowSince = null;
    else window.belowSince ??= at;
    for (const [other, value] of this.windows) if (at - value.seenAt > 3600000) this.windows.delete(other);
    return { ...task, processIds: [...tree], cpuPct: pct, cpuWindowMs: elapsed, belowSince: window.belowSince };
  }
}

/** One descriptor pass for the refresh snapshot, shared by all cards. */
export async function taskOutputOwners(all: Process[]) {
  const owners = new Map<string, number[]>();
  for (let at = 0; at < all.length; at += 128) await Promise.all(all.slice(at, at + 128).map(async proc => {
    const paths = await Promise.all(['1', '2'].map(fd => readlink(`/proc/${proc.pid}/fd/${fd}`).catch(() => '')));
    for (const path of new Set(paths)) if (path.endsWith('.output')) owners.set(path, [...(owners.get(path) || []), proc.pid]);
  }));
  return owners;
}
