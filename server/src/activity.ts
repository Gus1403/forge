import type { Activity } from './types.js';

export type ActivityTask = { label: string; startedAt: string | null; kind: 'shell' | 'monitor' | 'agent' | 'lane'; status: string; quietMs?: number | null; alive?: boolean };

/** The presentation state is separate from turn placement; callers supply only verified task inventory rows. */
export function classifyActivity(inTurn: boolean, tasks: ActivityTask[], previous?: Activity['job']): Activity {
  if (inTurn) return { state: 'turn' };
  const live = tasks.filter(task => task.status === 'running' && task.alive !== false && task.startedAt && task.label && !/^Background shell$/i.test(task.label));
  const delegated = live.filter(task => task.kind === 'agent' || task.kind === 'lane');
  const chosen = delegated.length ? [...delegated].sort((a, b) => Date.parse(b.startedAt!) - Date.parse(a.startedAt!))[0]
    : [...live].sort((a, b) => Date.parse(a.startedAt!) - Date.parse(b.startedAt!))[0];
  if (chosen) return { state: delegated.length ? 'agents' : 'background', job: { label: chosen.label, since: chosen.startedAt!, kind: chosen.kind, alive: true, quietMs: chosen.quietMs ?? null }, ...(delegated.length ? { count: delegated.length } : {}) };
  if (previous && tasks.some(task => task.startedAt === previous.since && task.label === previous.label && (task.status === 'ended' || task.alive === false))) return { state: 'background', job: { ...previous, alive: false } };
  return { state: 'none' };
}
