import type { Activity } from './types.js';

export type ActivityTask = { id?: string; label: string; startedAt: string | null; kind: 'shell' | 'monitor' | 'agent' | 'lane'; status: string; quietMs?: number | null; alive?: boolean; cpuPct?: number; cpuWindowMs?: number; belowSince?: number | null; endedAt?: string | null; outputPath?: string | null; outputUpdatedAt?: string; processId?: number; processIds?: number[]; waitTarget?: string | null };

export function taskRecentlyWrote(task: ActivityTask, now: number) {
  return !!task.outputPath && task.quietMs !== null && task.quietMs !== undefined && task.quietMs < 120000
    || !!task.outputUpdatedAt && Math.max(0, now - Date.parse(task.outputUpdatedAt)) < 120000;
}

/** The presentation state is separate from turn placement; callers supply only verified task inventory rows. */
export function classifyActivity(inTurn: boolean, tasks: ActivityTask[], _previous?: Activity['job'], now = Date.now()): Activity {
  if (inTurn) return { state: 'turn' };
  const live = tasks.filter(task => task.status === 'running' && task.alive !== false && task.startedAt && task.label && !/^Background shell$/i.test(task.label));
  const delegated = live.filter(task => task.kind === 'agent' || task.kind === 'lane');
  const active = live.filter(task => task.kind !== 'agent' && task.kind !== 'lane' && (taskRecentlyWrote(task, now) || now - Date.parse(task.startedAt!) >= 10000 && (task.cpuWindowMs ?? 0) >= 10000 && (task.cpuPct ?? 0) >= 1));
  const chosen = delegated.length ? [...delegated].sort((a, b) => Date.parse(b.startedAt!) - Date.parse(a.startedAt!))[0]
    : active.length ? [...active].sort((a, b) => (b.cpuPct ?? 0) - (a.cpuPct ?? 0) || Date.parse(a.startedAt!) - Date.parse(b.startedAt!))[0]
    : [...live].sort((a, b) => Date.parse(a.startedAt!) - Date.parse(b.startedAt!))[0];
  if (chosen) return { state: delegated.length ? 'agents' : active.length ? 'command' : 'background', job: { label: chosen.label, since: chosen.startedAt!, kind: chosen.kind, alive: true, quietMs: chosen.quietMs ?? null, cpuPct: Math.round(chosen.cpuPct ?? 0) }, ...(delegated.length ? { count: delegated.length } : {}) };
  return { state: 'none' };
}
