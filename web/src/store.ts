import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api, ApiError, events, setUnauthorizedHandler } from './api';
import { m } from './messages';
import type { Card, InboxItem, Options, State } from './types';

export type Phase = 'loading' | 'ready' | 'unauthorized' | 'error';

const OFFLINE_AFTER_MS = 10000;
const SILENCE_MS = 45000;

/** Keeps the previous object for every card that did not change, so memoized tiles skip the event. */
function share(prev: State | null, next: State): State {
  if (!prev) return next;
  const old = new Map(prev.cards.map((c) => [c.id, c]));
  const cards = next.cards.map((c) => {
    const o = old.get(c.id);
    return o && o.updatedAt === c.updatedAt && JSON.stringify(o) === JSON.stringify(c) ? o : c;
  });
  return { ...next, cards };
}

/** Live board state: initial fetch, SSE with reconnect + refetch, optimistic column moves. */
export function useForja(toast: (text: string) => void) {
  const [state, setState] = useState<State | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [offline, setOffline] = useState(false);
  const [options, setOptions] = useState<Options | null>(null);
  const [moves, setMoves] = useState<Record<string, number>>({});

  useEffect(() => {
    let closed = false;
    let stream: AbortController | null = null;
    let retry = 0;
    let lastAlive = 0;
    let retryTimer: number | undefined;
    let offlineTimer: number | undefined;
    let watchdog: number | undefined;

    const down = () => {
      if (offlineTimer === undefined) offlineTimer = window.setTimeout(() => setOffline(true), OFFLINE_AFTER_MS);
    };
    const alive = () => {
      lastAlive = Date.now();
      window.clearTimeout(offlineTimer);
      offlineTimer = undefined;
      retry = 0;
      setOffline(false);
      // The server sends a heartbeat every 20 s: a longer silence means the stream is dead.
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => stream?.abort(), SILENCE_MS);
    };
    const connect = async () => {
      if (closed) return;
      window.clearTimeout(retryTimer);
      stream?.abort();
      const mine = (stream = new AbortController());
      try {
        // Every (re)connection starts from a full state so nothing missed while down is lost.
        const fresh = await api.state();
        if (closed || stream !== mine) return;
        setState((prev) => share(prev, fresh));
        setPhase('ready');
        await events(mine.signal, (next) => setState((prev) => share(prev, next)), alive);
      } catch {
        /* handled below: any way out of the stream is a reconnect */
      }
      if (closed || stream !== mine) return;
      window.clearTimeout(watchdog);
      setPhase((p) => (p === 'loading' ? 'error' : p));
      down();
      retryTimer = window.setTimeout(connect, Math.min(1000 * 2 ** retry++, 10000));
    };
    const onOnline = () => void connect();
    const onOffline = () => stream?.abort();
    const onVisible = () => {
      // A phone that slept may hold a stream that will never speak again.
      if (!document.hidden && Date.now() - lastAlive > 25000) void connect();
    };

    setUnauthorizedHandler(() => {
      closed = true;
      stream?.abort();
      window.clearTimeout(retryTimer);
      window.clearTimeout(offlineTimer);
      window.clearTimeout(watchdog);
      setOffline(false);
      setPhase('unauthorized');
    });
    void connect();
    api.options().then((o) => !closed && setOptions(o)).catch(() => {});
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      closed = true;
      stream?.abort();
      window.clearTimeout(retryTimer);
      window.clearTimeout(offlineTimer);
      window.clearTimeout(watchdog);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisible);
      setUnauthorizedHandler(() => {});
    };
  }, []);

  const upsert = useCallback((card: Card) => {
    setState((s) => {
      if (!s) return s;
      const i = s.cards.findIndex((c) => c.id === card.id);
      const cards = i < 0 ? [...s.cards, card] : s.cards.map((c) => (c.id === card.id ? card : c));
      return { ...s, cards };
    });
  }, []);

  const stateRef = useRef(state);
  stateRef.current = state;

  const moveCard = useCallback(
    async (id: string, column: number) => {
      const s = stateRef.current;
      const card = s?.cards.find((c) => c.id === id);
      if (!s || !card || card.column === column) return;
      const columnName = s.boards.find((b) => b.id === card.board)?.columns[column] ?? '';
      const clear = () =>
        setMoves((mv) => {
          const { [id]: _gone, ...rest } = mv;
          return rest;
        });
      setMoves((mv) => ({ ...mv, [id]: column }));
      try {
        upsert(await api.patchCard(id, { column }));
        clear();
        toast(m.movedTo(card.title, columnName));
      } catch (err) {
        clear();
        if (!(err instanceof ApiError && err.status === 401)) toast(m.moveFailed);
      }
    },
    [toast, upsert],
  );

  // A move in flight wins over whatever the stream says until the server answers.
  const cards = useMemo(() => {
    const list = state?.cards ?? [];
    if (!Object.keys(moves).length) return list;
    return list.map((c) => (c.id in moves ? { ...c, column: moves[c.id] } : c));
  }, [state, moves]);

  const reloadOptions = useCallback(() => api.options().then(setOptions), []);

  // Para ti: a row the owner just acted on leaves at once; it comes back only if the action failed.
  // Keyed with `since`, so a new question from the same card is never hidden by an old answer.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const hideInbox = useCallback((items: InboxItem[], hide: boolean) => {
    setHidden((prev) => {
      const next = new Set(prev);
      for (const item of items) {
        if (hide) next.add(inboxKey(item));
        else next.delete(inboxKey(item));
      }
      return next;
    });
  }, []);
  const inbox = useMemo(() => (state?.inbox ?? []).filter((item) => !hidden.has(inboxKey(item))), [state, hidden]);

  return { state, cards, inbox, hideInbox, phase, offline, options, reloadOptions, upsert, moveCard };
}

export const inboxKey = (item: InboxItem) => `${item.id}@${item.since}`;
/** What the "Para ti" tab and the bell count: everything except old items and quiet cards. */
export const inboxCount = (inbox: InboxItem[]) => inbox.filter((i) => !i.old && i.kind !== 'quiet').length;

// ---------- routing (hash) ----------
export type Route = { name: 'inbox' } | { name: 'board'; board: string } | { name: 'card'; id: string } | { name: 'new'; note: string | null };

function parse(hash: string): Route {
  const [, a, b] = hash.replace(/^#/, '').split('/');
  if (a === 'card' && b) return { name: 'card', id: decodeURIComponent(b) };
  if (a === 'new') return { name: 'new', note: b ? decodeURIComponent(b) : null };
  if (a === 'b' && b) return { name: 'board', board: decodeURIComponent(b) };
  // "/" and "#/inbox" land on Para ti
  return { name: 'inbox' };
}

export const href = {
  inbox: '#/inbox',
  board: (id: string | null) => (id ? `#/b/${encodeURIComponent(id)}` : '#/inbox'),
  card: (id: string) => `#/card/${encodeURIComponent(id)}`,
  create: (note?: string | null) => (note ? `#/new/${encodeURIComponent(note)}` : '#/new'),
};

export function go(hash: string) {
  window.location.hash = hash;
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parse(window.location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

// ---------- clock ----------
// One timer for every relative time on screen: the texts that show it re-render, nothing else does.
let clock = Date.now();
const clockListeners = new Set<() => void>();
function tick() {
  clock = Date.now();
  for (const fn of clockListeners) fn();
}
if (typeof window !== 'undefined') {
  window.setInterval(tick, 30000);
  document.addEventListener('visibilitychange', () => !document.hidden && tick());
}
/** Current time, refreshed every 30 s and when the page becomes visible again. */
export function useNow(): number {
  return useSyncExternalStore(
    (fn) => {
      clockListeners.add(fn);
      return () => clockListeners.delete(fn);
    },
    () => clock,
  );
}

// ---------- small hooks ----------
export function useMedia(query: string): boolean {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatch(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return match;
}

export function useToast() {
  const [toast, setToast] = useState<{ text: string; n: number } | null>(null);
  const timer = useRef<number>();
  const show = useCallback((text: string) => {
    window.clearTimeout(timer.current);
    setToast((t) => ({ text, n: (t?.n ?? 0) + 1 }));
    timer.current = window.setTimeout(() => setToast(null), 2800);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return { toast, show };
}

/**
 * Follows the visible viewport so the composer stays above the phone keyboard:
 * --app-h is the visible height, --app-top how far the browser scrolled the page under the
 * keyboard, --full-h the height without a keyboard (the terminal keeps its size from it).
 */
export function useVisibleHeight() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return; // CSS falls back to 100dvh
    const root = document.documentElement.style;
    let full = 0;
    let width = 0;
    const set = () => {
      if (!(vv.height > 0) || vv.scale > 1.01) return; // pinch zoom is not a keyboard
      const h = Math.round(vv.height);
      const w = Math.round(vv.width);
      if (w !== width) full = 0; // rotated
      width = w;
      full = Math.max(full, h);
      root.setProperty('--app-h', `${h}px`);
      root.setProperty('--app-top', `${Math.max(0, Math.round(vv.offsetTop || 0))}px`);
      root.setProperty('--full-h', `${full}px`);
    };
    set();
    vv.addEventListener('resize', set);
    vv.addEventListener('scroll', set);
    return () => {
      vv.removeEventListener('resize', set);
      vv.removeEventListener('scroll', set);
    };
  }, []);
}

// ---------- notifications ----------
const hasNotification = () => typeof window !== 'undefined' && 'Notification' in window;
let worker: Promise<ServiceWorkerRegistration | null> | null = null;

/**
 * Phones only show notifications that come from a service worker (public/sw.js). Called once at
 * startup; where service workers do not exist the page falls back to `new Notification`.
 */
export function registerWorker() {
  const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
  if (!sw || worker) return;
  worker = sw
    .register('/sw.js', { scope: '/' })
    .then(() => sw.ready)
    .catch(() => null);
  // The worker asks the open page to show the card whose notification was tapped.
  sw.addEventListener('message', (e) => {
    const data = e.data as { type?: string; cardId?: unknown } | null;
    if (data?.type === 'open-card' && typeof data.cardId === 'string') go(href.card(data.cardId));
  });
  // Permission already granted: make sure the server still has this device's subscription.
  if (push.supported() && Notification.permission === 'granted' && !stored.get(PUSH_OFF)) {
    setPush('pending');
    void subscribePush().then(
      () => setPush('on'),
      () => setPush('failed'),
    );
  }
}

/** localStorage is a convenience here: private windows and blocked site data must not break the page. */
export const stored = {
  get: (key: string): string | null => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (key: string, value: string | null) => {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      /* not remembered */
    }
  },
};

const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () =>
  (navigator as Navigator & { standalone?: boolean }).standalone === true || window.matchMedia?.('(display-mode: standalone)').matches === true;

export const notifications = {
  permission: (): NotificationPermission | 'unsupported' => (hasNotification() ? Notification.permission : 'unsupported'),
  request: async (): Promise<NotificationPermission | 'unsupported'> => {
    if (!hasNotification()) return 'unsupported';
    try {
      return await Notification.requestPermission();
    } catch {
      return Notification.permission;
    }
  },
  /** iPhone and iPad only notify from a page added to the home screen. */
  needsHomeScreen: (): boolean => isIOS() && !isStandalone(),
  /** Where a blocked permission is undone: the system settings for an installed iPhone app, the site settings elsewhere. */
  installedIOS: (): boolean => isIOS() && isStandalone(),
  show: async (card: Card) => {
    const body = card.question?.text || card.needReason || (card.need ? m.need[card.need] : '');
    const reg = worker ? await worker : null;
    if (reg) {
      try {
        await reg.showNotification(card.title, { body, tag: card.id, data: { cardId: card.id } });
        return;
      } catch {
        /* fall through to the in-page notification */
      }
    }
    try {
      const n = new Notification(card.title, { body, tag: card.id });
      n.onclick = () => {
        window.focus();
        go(href.card(card.id));
        n.close();
      };
    } catch {
      /* this browser only notifies from a service worker and has none */
    }
  },
};

// ---------- push (docs/ref-api.md, "Push notifications") ----------
/** pending: syncing with the server · on: this device is subscribed · off: not subscribed · failed: the browser refused. */
export type PushState = 'pending' | 'on' | 'off' | 'failed';
const PUSH_OFF = 'forja.push.off';
let pushState: PushState = 'off';
const pushListeners = new Set<() => void>();
function setPush(next: PushState) {
  pushState = next;
  for (const fn of pushListeners) fn();
}
const base64url = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function keyBytes(key: string) {
  const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Subscribes this device (or reuses its subscription) and hands it to the server, which is idempotent. */
async function subscribePush() {
  const reg = worker ? await worker : null;
  if (!reg?.pushManager) throw new Error('no push manager');
  const { publicKey } = await api.pushKey();
  const wanted = publicKey.replace(/=+$/, '');
  let sub = await reg.pushManager.getSubscription();
  const current = sub?.options?.applicationServerKey;
  if (sub && current && base64url(current) !== wanted) {
    // The server has a new key: pushes signed with it would never reach the old subscription.
    const { endpoint } = sub;
    await sub.unsubscribe();
    void api.pushUnsubscribe(endpoint).catch(() => undefined);
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(wanted) });
  await api.pushSubscribe(sub.toJSON());
}

export const push = {
  supported: (): boolean => hasNotification() && typeof navigator !== 'undefined' && !!navigator.serviceWorker && 'PushManager' in window,
  /** Asks for permission and, where the browser can receive pushes, subscribes and sends the first one. */
  enable: async (): Promise<NotificationPermission | 'unsupported'> => {
    const permission = await notifications.request();
    if (permission !== 'granted' || !push.supported()) return permission;
    stored.set(PUSH_OFF, null);
    setPush('pending');
    try {
      await subscribePush();
      setPush('on');
      void api.pushTest().catch(() => undefined);
    } catch {
      setPush('failed');
    }
    return permission;
  },
  disable: async () => {
    stored.set(PUSH_OFF, '1');
    setPush('off');
    try {
      const sub = await (worker ? await worker : null)?.pushManager.getSubscription();
      if (!sub) return;
      await sub.unsubscribe();
      await api.pushUnsubscribe(sub.endpoint);
    } catch {
      /* the server drops a dead subscription on its next push */
    }
  },
  test: () => api.pushTest(),
};

export function usePushState(): PushState {
  return useSyncExternalStore(
    (fn) => {
      pushListeners.add(fn);
      return () => pushListeners.delete(fn);
    },
    () => pushState,
  );
}

/**
 * Notifies when a card starts needing the owner (null -> ask/stuck) while the tab is hidden. Only
 * where the server cannot push to this browser: with push, the service worker shows the server's
 * notification and a second one from the page would be a duplicate.
 */
export function useNeedNotifications(cards: Card[], ready: boolean) {
  const prev = useRef<Map<string, Card['need']> | null>(null);
  useEffect(() => {
    if (!ready) return;
    const before = prev.current;
    prev.current = new Map(cards.map((c) => [c.id, c.need]));
    if (!before || !document.hidden || notifications.permission() !== 'granted') return;
    if (push.supported() && pushState !== 'failed') return;
    for (const c of cards) {
      if ((c.need === 'ask' || c.need === 'stuck') && before.has(c.id) && before.get(c.id) === null) void notifications.show(c);
    }
  }, [cards, ready]);
}
