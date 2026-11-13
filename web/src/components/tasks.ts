// Forge: each thread's background work (subagents, Codex agents, commands, monitors) for the list, read from the
// existing conversation tasks route. The open thread's own stream keeps its card current; the list asks for the others
// that work or have background shells, a few at a time, every few seconds. A row reads only its own card's tasks.
import { useEffect, useSyncExternalStore } from 'react';
import { api } from '../api';
import { supported, unsupported } from '../chat/feed';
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

const POLL_MS = 10000;
const PARALLEL = 3;
/** Each ask costs the server a read of the thread's transcript (~300 ms measured live), and one open list asked about
 * 70 times a minute. A thread with background work or a task known to run is asked every BUSY_MS; one that only works,
 * every QUIET_MS. A thread never asked is asked on the next pass. */
const BUSY_MS = 30000;
const QUIET_MS = 120000;
const askedAt = new Map<string, number>();
const due = (c: Card, now: number) => now - (askedAt.get(c.id) ?? 0) >= ((c.background ?? 0) > 0 || runningOf(byCard.get(c.id)).length > 0 ? BUSY_MS : QUIET_MS);
/** When each card was first seen with its conversation (this session identity): a session that just started has no
 * transcript to read yet and the route answers 409, so it is asked only once it has had its conversation for a pass.
 * What already had it when the page opened is asked at once. */
const conversationSince = new Map<string, { since: number; session: string }>();
let opened = false;
function settled(c: Card, now: number): boolean {
  const identity = `${c.sessionId ?? ''}:${c.sessionCreated ?? ''}`;
  const seen = conversationSince.get(c.id);
  if (!seen || seen.session !== identity) {
    conversationSince.set(c.id, { since: now, session: identity });
    return false;
  }
  return now - seen.since >= POLL_MS;
}
/** The cards worth asking about: a live conversation that works, or one with background shells or running tasks. */
const wanted = (c: Card) => !!c.conversation && !!c.session && !c.closedAt && (c.turn === 'working' || (c.background ?? 0) > 0 || runningOf(byCard.get(c.id)).length > 0);

/** Keeps the list's tasks current; `skip` is the open thread (its stream already does). */
export function useTaskPoller(cards: Card[], skip: string | null, on: boolean) {
  // first: the loop below reads the newest cards from here, not the ones it started with
  useEffect(() => {
    current.cards = cards;
    current.skip = skip;
  });
  useEffect(() => {
    if (!on) return;
    let off = false;
    let timer: number | undefined;
    const pass = async () => {
      if (off || document.hidden || !supported('tasks')) return;
      const now = Date.now();
      for (const c of current.cards) {
        if (!c.conversation) conversationSince.delete(c.id);
        else if (!opened) conversationSince.set(c.id, { since: -Infinity, session: `${c.sessionId ?? ''}:${c.sessionCreated ?? ''}` });
      }
      if (current.cards.length) opened = true;
      const todo = current.cards.filter((c) => c.id !== current.skip && wanted(c) && settled(c, now) && due(c, now));
      let at = 0;
      const worker = async () => {
        while (!off && at < todo.length) {
          const c = todo[at++];
          // the newest state may have taken its conversation away meanwhile (a session that ended or switched)
          const now = current.cards.find((x) => x.id === c.id);
          if (!now || !wanted(now) || now.id === current.skip) continue;
          askedAt.set(c.id, Date.now());
          try {
            taskStore.set(c.id, (await api.conversationTasks(c.id)).tasks);
          } catch (err) {
            unsupported('tasks', err);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length) }, worker));
    };
    const loop = async () => {
      await pass();
      if (!off) timer = window.setTimeout(loop, POLL_MS);
    };
    void loop();
    return () => {
      off = true;
      window.clearTimeout(timer);
    };
  }, [on]);
}
const current: { cards: Card[]; skip: string | null } = { cards: [], skip: null };
