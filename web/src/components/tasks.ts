// The board pushes its bounded task sample with state events. The open thread's conversation stream is fresher.
import { useEffect, useSyncExternalStore } from 'react';
import type { Task } from '../chat/types';
import type { Card } from '../types';

const byCard = new Map<string, Task[]>();
const listeners = new Map<string, Set<() => void>>();
/** Every card's tasks changed at least once: for the status sentence of the open thread and the hover preview. */
export const taskStore = {
  set(cardId: string, tasks: Task[]) {
    const before = byCard.get(cardId);
    // nothing known and nothing found read the same for every reader: a first empty answer renders no row again
    if (!before && !tasks.length) return;
    if (before && JSON.stringify(before) === JSON.stringify(tasks)) return;
    byCard.set(cardId, tasks);
    for (const fn of listeners.get(cardId) ?? []) fn();
  },
  get: (cardId: string) => byCard.get(cardId),
};
export function useCardTasks(cardId: string): Task[] | undefined {
  return useSyncExternalStore(
    (fn) => {
      let set = listeners.get(cardId);
      if (!set) listeners.set(cardId, (set = new Set()));
      set.add(fn);
      return () => set!.delete(fn);
    },
    () => byCard.get(cardId),
  );
}

/** Finished tasks stay under their thread this long, so a run that just ended still shows its check. */
const RECENT_MS = 15 * 60000;
const SHOWN = 8;
/** What a row nests under it: every running task, then the ones that finished in the last minutes, oldest first. */
export function shownTasks(tasks: Task[] | undefined, now = Date.now()): Task[] {
  if (!tasks?.length) return EMPTY;
  const recent = tasks.filter((t) => {
    if (t.status === 'running') return true;
    const start = Date.parse(t.startedAt ?? '');
    return Number.isFinite(start) && start + (t.elapsedMs ?? 0) > now - RECENT_MS;
  });
  if (!recent.length) return EMPTY;
  return recent.sort((a, b) => Date.parse(a.startedAt ?? '') - Date.parse(b.startedAt ?? '') || a.id.localeCompare(b.id)).slice(-SHOWN);
}
const EMPTY: Task[] = [];
export const runningOf = (tasks: Task[] | undefined) => tasks?.filter((t) => t.status === 'running') ?? EMPTY;

/** The same update is used for every tab; it cannot fan out HTTP requests by card count. */
export function syncTaskSamples(cards: Card[], skip: string | null) {
  for (const card of cards) if (card.id !== skip) {
    if (card.tasks) taskStore.set(card.id, card.tasks);
    else if (!card.session) taskStore.set(card.id, []);
  }
}
export function useTaskPoller(cards: Card[], skip: string | null, on: boolean) {
  useEffect(() => { if (on) syncTaskSamples(cards, skip); }, [cards, skip, on]);
}
