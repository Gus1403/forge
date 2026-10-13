import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, setUnauthorizedHandler } from './api';
import { m } from './messages';
import type { Card, Options, State } from './types';

export type Phase = 'loading' | 'ready' | 'unauthorized' | 'error';

/** Live board state: initial fetch, SSE with reconnect + refetch, optimistic column moves. */
export function useForja(toast: (text: string) => void) {
  const [state, setState] = useState<State | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [offline, setOffline] = useState(false);
  const [options, setOptions] = useState<Options | null>(null);
  const [moves, setMoves] = useState<Record<string, number>>({});

  useEffect(() => {
    let closed = false;
    let es: EventSource | null = null;
    let retry = 0;
    let retryTimer: number | undefined;
    let offlineTimer: number | undefined;

    const down = () => {
      if (offlineTimer === undefined) offlineTimer = window.setTimeout(() => setOffline(true), 10000);
    };
    const up = () => {
      window.clearTimeout(offlineTimer);
      offlineTimer = undefined;
      retry = 0;
      setOffline(false);
    };
    const again = () => {
      if (closed) return;
      retryTimer = window.setTimeout(connect, Math.min(1000 * 2 ** retry++, 10000));
    };
    const connect = async () => {
      if (closed) return;
      try {
        // Every (re)connection starts from a full state so nothing missed while down is lost.
        const fresh = await api.state();
        if (closed) return;
        setState(fresh);
        setPhase('ready');
      } catch {
        if (closed) return;
        setPhase((p) => (p === 'loading' ? 'error' : p));
        down();
        again();
        return;
      }
      es = new EventSource('/api/events');
      es.addEventListener('open', up);
      es.addEventListener('state', (ev) => {
        up();
        setState(JSON.parse((ev as MessageEvent<string>).data) as State);
      });
      es.addEventListener('error', () => {
        es?.close();
        es = null;
        down();
        again();
      });
    };

    setUnauthorizedHandler(() => {
      closed = true;
      es?.close();
      window.clearTimeout(retryTimer);
      window.clearTimeout(offlineTimer);
      setOffline(false);
      setPhase('unauthorized');
    });
    void connect();
    api.options().then((o) => !closed && setOptions(o)).catch(() => {});

    return () => {
      closed = true;
      es?.close();
      window.clearTimeout(retryTimer);
      window.clearTimeout(offlineTimer);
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

  return { state, cards, phase, offline, options, reloadOptions, upsert, moveCard };
}

// ---------- routing (hash) ----------
export type Route = { name: 'board'; board: string | null } | { name: 'card'; id: string } | { name: 'new'; note: string | null };

function parse(hash: string): Route {
  const [, a, b] = hash.replace(/^#/, '').split('/');
  if (a === 'card' && b) return { name: 'card', id: decodeURIComponent(b) };
  if (a === 'new') return { name: 'new', note: b ? decodeURIComponent(b) : null };
  return { name: 'board', board: a === 'b' && b ? decodeURIComponent(b) : null };
}

export const href = {
  board: (id: string | null) => (id ? `#/b/${encodeURIComponent(id)}` : '#/'),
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

/** Keeps --app-h equal to the visible viewport so the composer stays above the phone keyboard. */
export function useVisibleHeight() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const set = () => document.documentElement.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
    set();
    vv.addEventListener('resize', set);
    return () => vv.removeEventListener('resize', set);
  }, []);
}

// ---------- notifications ----------
export const notifications = {
  supported: () => typeof window !== 'undefined' && 'Notification' in window,
  permission: (): NotificationPermission | 'unsupported' => ('Notification' in window ? Notification.permission : 'unsupported'),
  request: async (): Promise<NotificationPermission | 'unsupported'> => {
    if (!('Notification' in window)) return 'unsupported';
    try {
      return await Notification.requestPermission();
    } catch {
      return Notification.permission;
    }
  },
};

/** Notifies when a card starts needing the owner (null -> ask/stuck) while the tab is hidden. */
export function useNeedNotifications(cards: Card[], ready: boolean) {
  const prev = useRef<Map<string, Card['need']> | null>(null);
  useEffect(() => {
    if (!ready) return;
    const before = prev.current;
    prev.current = new Map(cards.map((c) => [c.id, c.need]));
    if (!before || !document.hidden || notifications.permission() !== 'granted') return;
    for (const c of cards) {
      if ((c.need === 'ask' || c.need === 'stuck') && before.has(c.id) && before.get(c.id) === null) {
        try {
          const n = new Notification(c.title, { body: c.question?.text || c.needReason || m.need[c.need], tag: c.id });
          n.onclick = () => {
            window.focus();
            go(href.card(c.id));
            n.close();
          };
        } catch {
          /* some mobile browsers only allow notifications from a service worker */
        }
      }
    }
  }, [cards, ready]);
}
