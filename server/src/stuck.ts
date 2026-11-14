import type { ActivityTask } from './activity.js';
import type { Activity, Card } from './types.js';

export type StuckCode = 'closed' | 'asleep' | 'gone' | 'idle' | 'job-died' | 'job-finished-idle' | 'silent';
export type StuckMark = { code: StuckCode; label: string; since: string; text?: string };

/** A command hint only qualifies after the matching lane is independently verified alive in the task inventory. */
export function waitTargetFromCommand(command: string): string | null {
  const polling = /\b(?:until|while|watch)\b/.test(command);
  if (polling && /\bsystemctl\b/.test(command)) return /\bcx-[A-Za-z0-9][A-Za-z0-9_-]*\b/.exec(command)?.[0] || null;
  const pid = /\bwait\s+(\d+)\b/.exec(command)?.[1] || (polling ? /\bkill\s+-0\s+(\d+)\b/.exec(command)?.[1] : null);
  return pid ? `pid:${pid}` : null;
}

/** Derive the card warning from task and conversation facts; the caller owns no interventions. */
export function stuckFromTasks(card: Card, tasks: ActivityTask[], previous: Activity['job'] | undefined, lastTurnAt: string | undefined, now: number, diedAt?: string, seenRunning: ActivityTask[] = []): StuckMark | null {
  if (card.activity.state === 'turn') return null;
  const reactedAfter = (at: number) => [lastTurnAt, card.repliedAt, card.delivery?.at, ...card.questions.map(q => q.askedAt), ...card.thread.filter(row => row.from === 'session').map(row => row.at)].some(value => !!value && Date.parse(value) > at);
  const live = tasks.filter(task => task.status === 'running' && task.alive !== false);
  const active = live.some(task => task.kind === 'agent' || task.kind === 'lane' || (task.outputPath && task.quietMs !== null && task.quietMs !== undefined && task.quietMs < 120000) || (task.cpuWindowMs ?? 0) >= 10000 && (task.cpuPct ?? 0) >= 1);
  const wasRunning = (task: ActivityTask) => seenRunning.some(seen => seen.id === task.id && seen.startedAt === task.startedAt) || !!previous && task.label === previous.label && task.startedAt === previous.since;
  const died = tasks.find(task => wasRunning(task) && (task.status === 'ended' || task.status === 'running' && task.alive === false));
  if (died && !reactedAfter(Date.parse(diedAt || died.endedAt || new Date(now).toISOString()))) return { code: 'job-died', label: died.label, since: diedAt || died.endedAt || new Date(now).toISOString() };
  const silent = live.filter(task => task.kind !== 'agent' && task.kind !== 'lane' && !(task.waitTarget && live.some(target => target !== task && (target.kind === 'lane' && target.id === task.waitTarget || task.waitTarget?.startsWith('pid:') && target.processIds?.includes(Number(task.waitTarget.slice(4))) && (target.kind === 'agent' || target.kind === 'lane' || (target.cpuPct ?? 0) >= 1 || !!target.outputPath && (target.quietMs ?? Infinity) < 120000)))) && (task.quietMs ?? 0) >= 1800000 && task.belowSince !== null && task.belowSince !== undefined && now - task.belowSince >= 1800000).sort((a, b) => (b.quietMs || 0) - (a.quietMs || 0))[0];
  if (silent) return { code: 'silent', label: silent.label, since: new Date(Math.max(now - (silent.quietMs || 0) + 1800000, silent.belowSince! + 1800000)).toISOString() };
  const finished = tasks.filter(task => wasRunning(task) && ['done', 'failed', 'stopped'].includes(task.status) && task.endedAt).sort((a, b) => Date.parse(a.endedAt!) - Date.parse(b.endedAt!))[0];
  const reported = !!finished && card.kind === 'routine' && !!card.history?.some(row => Date.parse(row.endedAt) >= Date.parse(finished.endedAt!) && !!row.summary);
  if (finished && !card.asleep && !reported && !active && now - Date.parse(finished.endedAt!) >= 300000 && !reactedAfter(Date.parse(finished.endedAt!))) return { code: 'job-finished-idle', label: finished.label, since: new Date(Date.parse(finished.endedAt!) + 300000).toISOString() };
  return null;
}

export function legacyStuck(code: 'closed' | 'asleep' | 'gone' | 'idle' | null, card: Card): StuckMark | null {
  return code ? { code, label: card.pending?.at(-1)?.title || card.title, since: card.pending?.at(-1)?.at || card.updatedAt } : null;
}
