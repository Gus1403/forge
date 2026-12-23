// Iteration 9: one card's conversation, live. The stream opens first (the server starts watching the transcript
// before it answers), then the newest page is read and merged by event id, so nothing written in between is lost
// or shown twice. Every reconnection reads the newest page again the same way; older pages come on demand.
import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api, ApiError, conversationEvents } from '../api';
import { useAwake } from '../store';
import type { ChatEvent, ConversationPage, ConversationStatus, Task, TaskChunk, TasksPayload } from './types';
import { Partials, wordCount } from './stream';

/** Human turns in the first page: a huge session opens on its newest part at once. */
export const FIRST_TURNS = 20;
/** Human turns per older page. */
export const OLDER_TURNS = 40;
const SILENCE_MS = 45000;

export type FeedStatus = 'loading' | 'ready' | 'unavailable' | 'failed';

export interface Feed {
  events: ChatEvent[];
  live: string | null;
  phase: FeedStatus;
  /** Parity contract: what the terminal shows around the conversation; null until (or unless) the server says. */
  status: ConversationStatus | null;
  /** Background shells, monitors and agents (every running one, then the newest finished page); null when the server
   * does not list them. */
  tasks: Task[] | null;
  /** The next page of finished tasks, or null. */
  tasksNext: number | null;
  /** The page's counts: tasks running now and finished in all (null before the first page). */
  taskCounts: { running: number; finished: number } | null;
  /** A watched task's output pushed by the stream (the drawer also reads it by page). */
  onTask: (fn: ((chunk: TaskChunk) => void) | null) => void;
  /** The task whose detail is open: the stream is reopened with it so its chunks are pushed (`&task=`). */
  watchTask: (taskId: string | null) => void;
  /** The stream is down and being reopened (what is on screen stays). */
  reconnecting: boolean;
  /** An older page exists. */
  hasOlder: boolean;
  loadingOlder: boolean;
  loadOlder: () => Promise<void>;
  retry: () => void;
  /** Protocol sessions: the text each event is writing now (only its own block re-renders as it grows). */
  partials: Partials;
  /** Text events whose words were streamed under another id, with how many words that stream had: the reveal goes on
   * from there instead of starting again. */
  streamed: Map<string, number>;
  /** A final text's id → the id its words streamed under: its block keeps that key, so the same element stays. */
  streamKeys: Map<string, string>;
  /** Reads the newest page again and merges it (what the server adds to its pages but not to its stream: the owner's
   * `stopped` notice after Detener). */
  refresh: () => void;
  refreshStatus: () => void;
}

// Routes of the parity contract a server answered 404 to: asked once per page load, then left alone.
const missing = new Set<string>();
export const supported = (route: string) => !missing.has(route);
export function unsupported(route: string, err: unknown) {
  if (err instanceof ApiError && err.status === 404) missing.add(route);
}

/** New or updated events into the list: an id already there is replaced in place, a new one goes at the end. */
export function upsert(list: ChatEvent[], incoming: ChatEvent[]): ChatEvent[] {
  if (!incoming.length) return list;
  let out = list.slice();
  let at = new Map(out.map((e, i) => [e.id, i]));
  for (const ev of incoming) {
    const i = at.get(ev.id);
    if (i !== undefined) {
      out[i] = ev;
      continue;
    }
    // his message starts a turn: one that arrives after what the session already answered to it (a second device, a
    // stream that delivered it late) goes back to its place in time, so the answer stays in its own turn instead of
    // joining the turn before. Everything else lands at the end, in the order it came.
    const when = ev.k === 'user' ? Date.parse(ev.at ?? '') : NaN;
    let to = out.length;
    if (Number.isFinite(when)) while (to > 0 && Date.parse(out[to - 1].at ?? '') > when) to--;
    if (to === out.length) {
      at.set(ev.id, out.length);
      out.push(ev);
    } else {
      out = [...out.slice(0, to), ev, ...out.slice(to)];
      at = new Map(out.map((e, k) => [e.id, k]));
    }
  }
  return out;
}

/**
 * The newest page into what is on screen. The page is the truth for the range it covers; what is before it stays,
 * and what arrived by the stream after it was read stays too. `fresher` holds ids the stream updated after the page
 * was asked for: their streamed version wins over the page's. A page that shares nothing with the list (a long
 * disconnection) replaces it: older pages are read again on scroll, so nothing is skipped.
 */
export function mergeNewest(list: ChatEvent[], page: ChatEvent[], fresher: Map<string, ChatEvent> = new Map()): { events: ChatEvent[]; replaced: boolean } {
  const pageIds = new Set(page.map((e) => e.id));
  const take = (e: ChatEvent) => fresher.get(e.id) ?? e;
  let first = -1;
  let last = -1;
  list.forEach((e, i) => {
    if (!pageIds.has(e.id)) return;
    if (first < 0) first = i;
    last = i;
  });
  if (first < 0 && list.length && page.length) return { events: page.map(take), replaced: true };
  const head = first < 0 ? [] : list.slice(0, first).filter((e) => !pageIds.has(e.id));
  const tail = (first < 0 ? list : list.slice(last + 1)).filter((e) => !pageIds.has(e.id));
  return { events: [...head, ...page.map(take), ...tail], replaced: false };
}

const notAStep = (e: ChatEvent) => e.k === 'tool' && e.kind === 'other' && /^(?:userMessage|agentMessage|reasoning)$/i.test(e.name ?? '');

/** An older page before the list: only events not already there. */
export function prependOlder(list: ChatEvent[], older: ChatEvent[]): ChatEvent[] {
  const have = new Set(list.map((e) => e.id));
  const add = older.filter((e) => !have.has(e.id));
  return add.length ? [...add, ...list] : list;
}

/** A status read before a pushed one can answer after it: the one observed later wins. */
const newer = (next: ConversationStatus) => (prev: ConversationStatus | null) => (prev && Date.parse(prev.observedAt) > Date.parse(next.observedAt) ? prev : next);

/** `readable`: the card says it has a conversation; until then nothing is asked (the server would answer 409) and the
 * view waits with its composer ready; it connects the moment the card says so. */
export function useConversationFeed(cardId: string, readable = true): Feed {
  const [events, setEvents] = useState<ChatEvent[]>([]);
  const [live, setLive] = useState<string | null>(null);
  const [phase, setPhase] = useState<FeedStatus>('loading');
  const [status, setStatus] = useState<ConversationStatus | null>(null);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [tasksNext, setTasksNext] = useState<number | null>(null);
  const [taskCounts, setTaskCounts] = useState<{ running: number; finished: number } | null>(null);
  const takeTasks = useCallback((t: TasksPayload) => {
    setTasks(t.tasks);
    setTasksNext(t.nextPage ?? null);
    const running = t.tasks.filter((x) => x.status === 'running').length;
    setTaskCounts({ running: t.running ?? running, finished: t.finishedTotal ?? t.tasks.length - running });
  }, []);
  const taskListener = useRef<((chunk: TaskChunk) => void) | null>(null);
  const partials = useRef(new Partials()).current;
  // A protocol session may stream a text under one id and send its final event under another (the real Claude journal
  // numbers the stream's block and the message's content differently, and may also close the turn with the streamed id).
  // The final takes the streamed block over: the partial ends, the final is drawn whole, and the same text arriving
  // again under the other id is the same message, not a second one.
  const streamed = useRef(new Map<string, number>()).current;
  const aliases = useRef(new Map<string, string>()).current;
  const fromStream = useRef(new Map<string, string>()).current;
  const streamKeys = useRef(new Map<string, string>()).current;
  const takeOver = useCallback(
    (incoming: ChatEvent[], ending: string[]): ChatEvent[] => {
      const norm = (x: string) => x.replace(/\s+/g, ' ').trim();
      const have = new Set(list.current.map((e) => e.id));
      const out: ChatEvent[] = [];
      for (const e of incoming) {
        if (e.k !== 'text' || have.has(e.id)) {
          out.push(e);
          continue;
        }
        const said = norm(e.md ?? '');
        if (aliases.has(e.id)) continue;
        // the same words already final under the id they streamed with
        const twin = [...fromStream].find(([id, text]) => id !== e.id && have.has(id) && text === said);
        if (said && twin) {
          aliases.set(e.id, twin[0]);
          continue;
        }
        if (partials.text(e.id) !== null) fromStream.set(e.id, said);
        else
          for (const id of partials.ids()) {
            const so = norm(partials.text(id) ?? '');
            if (id === e.id || !so || !said.startsWith(so)) continue;
            aliases.set(id, e.id);
            streamKeys.set(e.id, id);
            streamed.set(e.id, wordCount(partials.text(id) ?? ''));
            fromStream.set(e.id, said);
            // (ended once the final is on screen, below: never a frame with neither)
            ending.push(id);
          }
        out.push(e);
      }
      return out;
    },
    [partials, streamed, aliases, fromStream, streamKeys],
  );
  const [reconnecting, setReconnecting] = useState(false);
  const [before, setBefore] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [watched, setWatched] = useState<string | null>(null);
  // the first page was merged once: a later (re)connection keeps the older pages already loaded and their cursor
  const opened = useRef(false);
  const list = useRef<ChatEvent[]>([]);
  const cursor = useRef<string | null>(null);
  const olderBusy = useRef(false);
  // bumps on every (re)connection: an older page asked for under a previous one is dropped
  const generation = useRef(0);
  // a tab hidden for a while closes the stream; shown again, it reconnects and reads the newest page like any reconnection
  const awake = useAwake();
  const refreshNow = useRef<(() => void) | null>(null);

  const commit = useCallback((all: ChatEvent[]) => {
    // a Codex protocol session's own message items (its prompt, its answer, its reasoning) are not steps: the server
    // sends them as generic tool rows today, and each one pushed the thread up by a row while it worked (acceptance N04)
    const next = all.some(notAStep) ? all.filter((e) => !notAStep(e)) : all;
    if (next === list.current) return;
    list.current = next;
    setEvents(next);
  }, []);

  useEffect(() => {
    if (!readable) {
      setPhase('unavailable');
      return;
    }
    if (!awake) return;
    let closed = false;
    let stream: AbortController | null = null;
    let retryTimer: number | undefined;
    let watchdog: number | undefined;
    let tries = 0;
    let lastAlive = 0;

    const alive = () => {
      lastAlive = Date.now();
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => stream?.abort(), SILENCE_MS);
    };
    const connect = async () => {
      if (closed) return;
      window.clearTimeout(retryTimer);
      stream?.abort();
      const mine = (stream = new AbortController());
      const gen = ++generation.current;
      // ids the stream updated after the page below was asked for
      let fresher: Map<string, ChatEvent> | null = null;
      try {
        // the newest page, merged into what is on screen; frames that arrive meanwhile keep their version
        const readNewest = (fromScratch: boolean) => {
          fresher = new Map();
          const asked = fresher;
          void api.conversation(cardId, null, FIRST_TURNS, mine.signal).then(
            (page: ConversationPage) => {
              if (closed || stream !== mine || fresher !== asked) return;
              // still starting: said, and asked again (the same as a conversation that is not ready yet)
              if (page.pending) {
                if (!opened.current) setPhase('unavailable');
                mine.abort();
                return;
              }
              const merged = mergeNewest(list.current, page.events, asked);
              fresher = null;
              commit(merged.events);
              if (merged.replaced || !opened.current || fromScratch) {
                cursor.current = page.before;
                setBefore(page.before);
              }
              opened.current = true;
              tries = 0;
              setLive(page.live);
              setPhase('ready');
              setReconnecting(false);
            },
            (err) => {
              if (closed || stream !== mine) return;
              // not ready yet (the board has not bound the session's transcript): said, and asked again
              if (err instanceof ApiError && err.status === 409 && !opened.current) setPhase('unavailable');
              mine.abort();
            },
          );
        };
        refreshNow.current = () => {
          if (!closed && stream === mine) readNewest(false);
        };
        await conversationEvents(cardId, mine.signal, {
          open: () => {
            // a reconnection's first delta carries the whole partial text so far
            partials.clear();
            partials.opened();
            readNewest(false);
            // the status line and the background tasks, when this server has them
            if (supported('status'))
              api.conversationStatus(cardId, mine.signal).then(
                (s) => !closed && stream === mine && setStatus(newer(s)),
                (err) => unsupported('status', err),
              );
            if (supported('tasks'))
              api.conversationTasks(cardId, mine.signal).then(
                (t) => { if (!closed && stream === mine) takeTasks(t); },
                (err) => unsupported('tasks', err),
              );
          },
          // every frame, the first (`resync`) included, merges by id: the resync one is the current version of the
          // newest turns, so it replaces what is shown of them and appends what is new
          frame: (frame) => {
            if (closed || stream !== mine) return;
            const ending: string[] = [];
            const events = takeOver(frame.events, ending);
            if (fresher) for (const ev of events) fresher.set(ev.id, ev);
            for (const e of frame.events) if (partials.has(e.id)) ending.push(e.id);
            // the final event replaces its partial in the same block: drawn first, then the partial ends (a partial
            // store's change renders at once, and alone it would take the block away for one frame)
            const apply = () => {
              commit(upsert(list.current, events));
              setLive(frame.live);
            };
            if (ending.length) flushSync(apply);
            else apply();
            partials.finish(ending);
          },
          delta: (d) => !closed && stream === mine && partials.apply(d),
          // the session moved to another transcript (/clear, /resume) or the cursor fell out of the server's window:
          // what is shown no longer matches; drop it (older pages and their cursor too) and read the newest page again
          reset: () => {
            if (closed || stream !== mine) return;
            commit([]);
            partials.clear();
            cursor.current = null;
            setBefore(null);
            setLive(null);
            readNewest(true);
          },
          status: (s) => !closed && stream === mine && setStatus(newer(s)),
          tasks: (t) => { if (!closed && stream === mine) takeTasks(t); },
          task: (chunk) => taskListener.current?.(chunk),
          alive,
        }, watched);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return;
        if (err instanceof ApiError && err.status === 404) {
          if (!closed) setPhase('failed');
          return;
        }
        // 409: the card has no conversation yet (its switch just turned on, or the board has not bound the
        // session's transcript): said, and asked again more slowly; the switch turning off unmounts this view
        if (err instanceof ApiError && err.status === 409) {
          if (closed || stream !== mine) return;
          if (!opened.current) setPhase('unavailable');
          retryTimer = window.setTimeout(connect, Math.min(3000 * 2 ** tries++, 15000));
          return;
        }
      }
      if (closed || stream !== mine || gen !== generation.current) return;
      window.clearTimeout(watchdog);
      setReconnecting(true);
      if (!opened.current && tries >= 2) setPhase('failed');
      retryTimer = window.setTimeout(connect, Math.min(500 * 2 ** tries++, 8000));
    };
    const onVisible = () => {
      // a phone that slept may hold a stream that will never speak again
      if (!document.hidden && Date.now() - lastAlive > 25000) void connect();
    };
    const onOnline = () => void connect();
    void connect();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      closed = true;
      stream?.abort();
      window.clearTimeout(retryTimer);
      window.clearTimeout(watchdog);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [cardId, attempt, watched, commit, awake, partials, readable, takeTasks, takeOver]);

  const loadOlder = useCallback(async () => {
    const from = cursor.current;
    if (!from || olderBusy.current) return;
    olderBusy.current = true;
    setLoadingOlder(true);
    try {
      const page = await api.conversation(cardId, from, OLDER_TURNS);
      // a reset (or a replaced newest page) moved the cursor while this page was read: it belongs to what was dropped
      if (cursor.current !== from) return;
      commit(prependOlder(list.current, page.events));
      cursor.current = page.before;
      setBefore(page.before);
    } catch (err) {
      // a stale cursor (the transcript was replaced): the next connection starts from the newest page again
      if (err instanceof ApiError && err.status === 409) {
        cursor.current = null;
        setBefore(null);
      }
    } finally {
      olderBusy.current = false;
      setLoadingOlder(false);
    }
  }, [cardId, commit]);

  const retry = useCallback(() => {
    setPhase('loading');
    setAttempt((a) => a + 1);
  }, []);

  const onTask = useCallback((fn: ((chunk: TaskChunk) => void) | null) => {
    taskListener.current = fn;
  }, []);

  const watchTask = useCallback((taskId: string | null) => setWatched(taskId), []);

  const refreshStatus = useCallback(() => {
    const gen = generation.current;
    void api.conversationStatus(cardId).then((s) => { if (gen === generation.current) setStatus(newer(s)); }, () => {});
  }, [cardId]);
  const refresh = useCallback(() => refreshNow.current?.(), []);
  return { events, live, phase, status, tasks, tasksNext, taskCounts, onTask, watchTask, reconnecting, hasOlder: !!before, loadingOlder, loadOlder, retry, partials, streamed, streamKeys, refresh, refreshStatus };
}
