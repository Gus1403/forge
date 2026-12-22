import { taskRecentlyWrote, type ActivityTask } from './activity.js';
import type { Activity, Card } from './types.js';

export type StuckCode = 'closed' | 'asleep' | 'gone' | 'idle' | 'job-died' | 'job-finished-idle';
/** `nudgedAt`: when Forge or the owner last told the session; `showAt`: when the warning shows if nothing moved by then. */
export type StuckMark = { code: StuckCode; label: string; since: string; text?: string; nudgedAt?: string; nudgedBy?: 'auto' | 'owner'; showAt?: string };

export const STUCK_CODES: readonly StuckCode[] = ['closed', 'asleep', 'gone', 'idle', 'job-died', 'job-finished-idle'];
export const JOB_STUCK: ReadonlySet<string> = new Set(['job-died', 'job-finished-idle']);
/** Whether a card's warning shows now: a job mark waits until its `showAt` (the session was told and may still move). */
export const stuckShown = (card: Pick<Card, 'stuck'>, now: number) => !!card.stuck && (!card.stuck.showAt || Date.parse(card.stuck.showAt) <= now);
/** What Forge tells a session about its job, when no add-on words it: the same words as the owner's button. */
export const nudgeLine = (code: 'job-died' | 'job-finished-idle', label: string) => code === 'job-died'
  ? `[FORGE] Your job “${label}” died before finishing. Check what happened and continue.`
  : `[FORGE] Your job “${label}” finished. Check its result and continue.`;

/** A command hint only qualifies after the matching lane is independently verified alive in the task inventory. */
export function waitTargetFromCommand(command: string): string | null {
  const polling = /\b(?:until|while|watch)\b/.test(command);
  if (polling && /\bsystemctl\b/.test(command)) return /\bcx-[A-Za-z0-9][A-Za-z0-9_-]*\b/.exec(command)?.[0] || null;
  const pid = /\bwait\s+(\d+)\b/.exec(command)?.[1] || (polling ? /\bkill\s+-0\s+(\d+)\b/.exec(command)?.[1] : null);
  return pid ? `pid:${pid}` : null;
}

export const jobDisappeared = (task: ActivityTask) => task.status === 'ended' || task.status === 'running' && task.alive === false;

/** Derive the card warning from task and conversation facts: a job that died, or finished with the session idle. A job
 * that is only quiet is waiting, never stuck. The caller owns any intervention. */
export function stuckFromTasks(card: Card, tasks: ActivityTask[], previous: Activity['job'] | undefined, lastTurnAt: string | undefined, now: number, diedAt?: string, seenRunning: ActivityTask[] = []): StuckMark | null {
  if (card.activity.state === 'turn' || card.closedAt || card.asleep || card.agentState === 'gone' || card.delivery && !card.pending?.length) return null;
  const reactedAfter = (at: number) => [lastTurnAt, card.repliedAt, card.delivery?.at, ...card.questions.map(q => q.askedAt), ...card.thread.filter(row => row.from === 'session').map(row => row.at)].some(value => !!value && Date.parse(value) > at);
  const live = tasks.filter(task => task.status === 'running' && task.alive !== false);
  const active = live.some(task => task.kind === 'agent' || task.kind === 'lane' || taskRecentlyWrote(task, now) || (task.cpuWindowMs ?? 0) >= 10000 && (task.cpuPct ?? 0) >= 1);
  const seen = (task: ActivityTask) => seenRunning.find(item => item.id === task.id && item.startedAt === task.startedAt);
  const primary = (task: ActivityTask) => !!previous && task.label === previous.label && task.startedAt === previous.since;
  const wasRunning = (task: ActivityTask) => !!seen(task) || primary(task);
  for (const task of tasks) {
    if (!jobDisappeared(task) || !wasRunning(task)) continue;
    const since = task.endedAt || (primary(task) && diedAt) || seen(task)?.endedAt || new Date(now).toISOString();
    if (!reactedAfter(Date.parse(since))) return { code: 'job-died', label: task.label, since };
  }
  const finished = tasks.filter(task => wasRunning(task) && ['done', 'failed', 'stopped'].includes(task.status) && task.endedAt).sort((a, b) => Date.parse(a.endedAt!) - Date.parse(b.endedAt!))[0];
  const reported = !!finished && card.kind === 'routine' && !!card.history?.some(row => Date.parse(row.endedAt) >= Date.parse(finished.endedAt!) && !!row.summary);
  if (finished && !reported && !active && now - Date.parse(finished.endedAt!) >= 300000 && !reactedAfter(Date.parse(finished.endedAt!))) return { code: 'job-finished-idle', label: finished.label, since: new Date(Date.parse(finished.endedAt!) + 300000).toISOString() };
  return null;
}

export function legacyStuck(code: 'closed' | 'asleep' | 'gone' | 'idle' | null, card: Card): StuckMark | null {
  return code ? { code, label: card.pending?.at(-1)?.title || card.title, since: card.pending?.at(-1)?.at || card.updatedAt } : null;
}
