import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api, events, setUnauthorizedHandler } from './api';
import type { Card, InboxItem, Options, State } from './types';
import { cannotStart, cardName, cardSlug, isOpen, openQuestions } from './format';

export type Phase = 'loading' | 'ready' | 'unauthorized' | 'error';

const OFFLINE_AFTER_MS = 10000;
const SILENCE_MS = 45000;

/**
 * Each card's key in its URL: its readable slug when no other card has the same slug or that slug as
 * its id (ids win when a link is resolved), else its id.
 */
export function cardKeys(cards: Card[]): Map<string, string> {
  const ids = new Set(cards.map((c) => c.id));
  const slugs = cards.map(cardSlug);
  const count = new Map<string, number>();
  for (const s of slugs) if (s) count.set(s, (count.get(s) ?? 0) + 1);
  return new Map(cards.map((c, i) => [c.id, slugs[i] && count.get(slugs[i]) === 1 && (slugs[i] === c.id || !ids.has(slugs[i])) ? slugs[i] : c.id]));
}
// The keys of the cards on screen; useForja refreshes it before anything renders a link.
let keys = new Map<string, string>();

/** A stopped session that nothing can start (`cannotStart`) neither wakes nor takes a message: no surface offers either,
 * and its one line is said in his language, not the server's. */
const unreachable = (c: Card): Card => (cannotStart(c) ? { ...c, canWake: false, canMessage: false, ...(c.line && c.line === c.sessionConflict ? { line: '' } : {}) } : c);

/** Keeps the previous object for every card that did not change (address included), so memoized tiles skip the event. */
// What the configured add-on shows (docs/ref-addons.md): owner label and tag, event tag labels. Refreshed with
// every state, read by components that render outside the state's props.
let addon: State['addon'] = undefined;
export const addonView = () => addon;

function share(prev: State | null, raw: State): State {
  if (raw.addon) addon = raw.addon;
  const next = { ...raw, cards: raw.cards.map(unreachable) };
  if (!prev) return next;
  const old = new Map(prev.cards.map((c) => [c.id, c]));
  const before = cardKeys(prev.cards);
  const after = cardKeys(next.cards);
  const cards = next.cards.map((c) => {
    const o = old.get(c.id);
    return o && o.updatedAt === c.updatedAt && before.get(c.id) === after.get(c.id) && JSON.stringify(o) === JSON.stringify(c) ? o : c;
  });
  return { ...next, cards };
}

/**
 * Live board state: initial fetch, SSE with reconnect + refetch. The server places every card. A tab hidden for a while
 * lets go of its stream (useAwake) and reads the whole state again when it is shown, unless this page is the one that
 * notifies (pageNotifies): then it keeps listening.
 */
export function useForja() {
  const [state, setState] = useState<State | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [offline, setOffline] = useState(false);
  const [options, setOptions] = useState<Options | null>(null);
  const awake = useAwake();
  const pushNow = usePushState();
  const listen = awake || pageNotifies(pushNow);
  const unauthorized = useRef(false);

  useEffect(() => {
    if (!listen || unauthorized.current) return;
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
      unauthorized.current = true;
      closed = true;
      stream?.abort();
      window.clearTimeout(retryTimer);
      window.clearTimeout(offlineTimer);
      window.clearTimeout(watchdog);
      setOffline(false);
      setPhase('unauthorized');
    });
    void connect();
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
  }, [listen]);

  useEffect(() => {
    let closed = false;
    api.options().then((o) => !closed && setOptions(o)).catch(() => {});
    return () => {
      closed = true;
    };
  }, []);

  const upsert = useCallback((raw: Card) => {
    const card = unreachable(raw);
    setState((s) => {
      if (!s) return s;
      const i = s.cards.findIndex((c) => c.id === card.id);
      const cards = i < 0 ? [...s.cards, card] : s.cards.map((c) => (c.id === card.id ? card : c));
      return { ...s, cards };
    });
  }, []);

  const setInbox = useCallback((order: Pick<State, 'inbox' | 'inboxQuestionOrder'>) => setState((s) => (s ? { ...s, ...order } : s)), []);

  const cards = state?.cards ?? EMPTY;
  // Before the children render: every href.card below reads it.
  useMemo(() => {
    keys = cardKeys(cards);
  }, [cards]);

  const reloadOptions = useCallback(() => api.options().then(setOptions), []);

  // Before the children render, too: what they hide
  useMemo(() => {
    uncertain = new Set([...(state?.cards ?? []), ...(state?.inbox ?? [])].flatMap((x) => (x.questions ?? []).filter((q) => q.answerUncertain).map((q) => q.id)));
    askedBy = new Map((state?.cards ?? []).flatMap((c) => (c.questions ?? []).map((q) => [q.id, c.id] as const)));
    if (state) boardSays(state);
  }, [state]);
  useEffect(() => {
    refreshBoard = () =>
      api.state().then(
        (next) => {
          // (a slow reply, from before what the board already shows, brings nothing back)
          setState((prev) => (prev && Date.parse(next.now) < Date.parse(prev.now) ? prev : share(prev, next)));
          return next;
        },
        () => null,
      );
  }, []);

  const version = useHiddenVersion();
  // `version` changes whenever the owner acts on a row, so the list leaves out what he just did
  const inbox = useMemo(() => visibleInbox(state?.inbox ?? [], version), [state, version]);

  return { state, cards, inbox, phase, offline, options, reloadOptions, upsert, setInbox };
}
const EMPTY: Card[] = [];
/** Reads the board now, without waiting for its next change; null when it could not. */
export let refreshBoard: () => Promise<State | null> = async () => null;
/** The card that asks an open question. */
let askedBy = new Map<string, string>();
export const cardOfQuestion = (id: string): string | null => askedBy.get(id) ?? null;

// ---------- what the owner just acted on ----------
// A question the owner answered (or a row he cleared) leaves at once; it comes back only if the action failed. Rows are
// keyed with `since`, so a new turn of the same card is never hidden by an old action. One store for Para ti and the open card.
// Once the board has shown a question answered or gone, the board says how it is: open again after that, it was taken back
// or reopened (here or on another device), and what he did before hides it no more, however late that ends.
const mine = new Map<string, { hidden: boolean; left: boolean }>();
let openNow = new Set<string>();
function boardSays(state: State) {
  openNow = new Set([...state.cards, ...state.inbox].flatMap((x) => (x.questions ?? []).filter((q) => !q.answerPending).map((q) => q.id)));
  for (const [id, q] of mine) {
    if (!openNow.has(id)) q.left = true;
    else if (q.left) mine.delete(id);
  }
}
const hiddenItems = new Set<string>();
let hiddenVersion = 0;
const hiddenListeners = new Set<() => void>();
function bump() {
  hiddenVersion++;
  for (const fn of hiddenListeners) fn();
}
export const hide = {
  /** He is answering it: it shows as it is until `answered`. */
  answering: (id: string) => void mine.set(id, { hidden: false, left: !openNow.has(id) }),
  /** His answer is in: it leaves, unless it was open again before he heard of it. */
  answered: (id: string) => {
    const q = mine.get(id);
    if (q) q.hidden = true;
    bump();
  },
  question: (id: string, on: boolean) => {
    if (on) mine.set(id, { hidden: true, left: mine.get(id)?.left ?? !openNow.has(id) });
    else mine.delete(id);
    bump();
  },
  /** What he did changed the list in another way: it shows at once. */
  changed: bump,
  item: (item: InboxItem, on: boolean) => {
    if (on) hiddenItems.add(inboxKey(item));
    else hiddenItems.delete(inboxKey(item));
    bump();
  },
};
/** The ones he answered and the server cannot say arrived: they show, whatever he did with them before. */
let uncertain = new Set<string>();
export const isHiddenQuestion = (id: string) => !!mine.get(id)?.hidden && !uncertain.has(id);
/** What he did here with that question still stands: the board has not shown it open again since. */
export const isMine = (id: string) => mine.has(id);
export function useHiddenVersion(): number {
  return useSyncExternalStore(
    (fn) => {
      hiddenListeners.add(fn);
      return () => hiddenListeners.delete(fn);
    },
    () => hiddenVersion,
  );
}
/** The inbox without what the owner just acted on: answered questions leave their row; a row left with nothing to do leaves. */
function visibleInbox(items: InboxItem[], _version: number): InboxItem[] {
  const out: InboxItem[] = [];
  for (const item of items) {
    if (hiddenItems.has(inboxKey(item))) continue;
    const questions = item.questions.filter((q) => !isHiddenQuestion(q.id));
    const emptied = item.questions.length > 0 && questions.length === 0;
    // `replied` with its questions answered is an answer on its way to the session, not a notice
    if (emptied && (item.why === 'replied' || (!item.awaitingReply && item.why === 'question'))) continue;
    out.push(questions.length === item.questions.length ? item : { ...item, questions, ...(emptied ? { answered: true as const } : {}) });
  }
  return out;
}

export const inboxKey = (item: InboxItem) => `${item.id}@${item.since}`;
/**
 * Para ti's one count, the same in its badge, the tab title, the app's badge and its progress: what waits for the
 * owner's answer, one per open question (or the decision itself when it has none); an answer on its way asks nothing more
 * of him. What finished and a waiting customer
 * are shown but never counted, nor are old questions (Antiguas).
 */
export const paraTiCount = (inbox: InboxItem[]): number => inbox.filter((i) => !i.old && i.priority === 'decision').reduce((n, i) => n + (i.questions.length ? i.questions.filter(isOpen).length : 1), 0);

// ---------- routing (hash) ----------
/** Forge: `home` is the list on the phone and Para ti on a desk; `#/b/<board>` (an old board link) lands there too. */
export type Route =
  | { name: 'home' }
  | { name: 'inbox'; item: string | null }
  | { name: 'card'; id: string }
  | { name: 'new'; board: string | null }
  | { name: 'page'; id: string }
  | { name: 'config'; section: string | null }
  | { name: 'automations' }
  | { name: 'automation'; id: string | null };

export function parseRoute(hash: string): Route {
  const [, a, b] = hash.replace(/^#/, '').split('/');
  if (a === 'card' && b) return { name: 'card', id: decodeURIComponent(b) };
  if (a === 'new') return { name: 'new', board: b ? decodeURIComponent(b) : null };
  if (a === 'pagina' && b) return { name: 'page', id: decodeURIComponent(b) };
  if (a === 'config') return { name: 'config', section: b ? decodeURIComponent(b) : null };
  // Automatizaciones: the list, a new one (a draft), and one automation's page
  if (a === 'automatizaciones') return b === 'nueva' ? { name: 'automation', id: null } : { name: 'automations' };
  if (a === 'automatizacion' && b) return { name: 'automation', id: decodeURIComponent(b) };
  // "#/inbox" is Para ti; "#/inbox/<item id>" opens it on that item's first decision
  if (a === 'inbox') return { name: 'inbox', item: b ? decodeURIComponent(b) : null };
  return { name: 'home' };
}

export const href = {
  home: '#/',
  inbox: '#/inbox',
  item: (id: string) => `#/inbox/${encodeURIComponent(id)}`,
  /** By the card's readable key (cardKeys); `#/card/<id>` links already sent keep opening (openCardOf). */
  card: (id: string) => `#/card/${encodeURIComponent(keys.get(id) ?? id)}`,
  /** A new session (an empty conversation), in a folder when one is named. */
  create: (board?: string) => (board ? `#/new/${encodeURIComponent(board)}` : '#/new'),
  config: (section?: string) => (section ? `#/config/${encodeURIComponent(section)}` : '#/config'),
  /** A question's stored page on the whole screen, answerable through Forge (its own tab). */
  page: (questionId: string) => `/#/pagina/${encodeURIComponent(questionId)}`,
  automations: '#/automatizaciones',
  newAutomation: '#/automatizaciones/nueva',
  automation: (id: string) => `#/automatizacion/${encodeURIComponent(id)}`,
};

/**
 * The card a `#/card/<key>` route names: an id first (links in WhatsApp notices and push
 * notifications), then a readable key, then the card this route already showed (its name changed).
 */
export function openCardOf(cards: Card[], key: string, shown: string | null): Card | undefined {
  const now = cardKeys(cards);
  return cards.find((c) => c.id === key) ?? cards.find((c) => now.get(c.id) === key) ?? (shown ? cards.find((c) => c.id === shown) : undefined);
}

export function go(hash: string) {
  window.location.hash = hash;
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parseRoute(window.location.hash));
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

// ---------- hidden tabs ----------
// The server keeps a few event streams and terminals for all the open tabs together (docs/ref-api.md): a tab hidden
// for longer than this lets go of its own and takes them again the moment it is shown. A tab opened hidden waits.
export const HIDDEN_GRACE_MS = 30000;
let awake = typeof document === 'undefined' || !document.hidden;
let sleepTimer: number | undefined;
const awakeListeners = new Set<() => void>();
function setAwake(next: boolean) {
  if (next === awake) return;
  awake = next;
  for (const fn of awakeListeners) fn();
}
if (typeof window !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    window.clearTimeout(sleepTimer);
    if (!document.hidden) setAwake(true);
    else sleepTimer = window.setTimeout(() => setAwake(false), HIDDEN_GRACE_MS);
  });
}
/** False while the tab has been hidden for longer than HIDDEN_GRACE_MS: its streams and its terminal stay closed. */
export const isAwake = () => awake;
export function onAwakeChange(fn: () => void): () => void {
  awakeListeners.add(fn);
  return () => awakeListeners.delete(fn);
}
export function useAwake(): boolean {
  return useSyncExternalStore(onAwakeChange, isAwake);
}

// ---------- the document panel (Forge) ----------
// The right panel opens only for a document: a stored page, the card's links, the approved work it owes, the notes
// other sessions left, a routine's history, or one background task's steps. One at a time; Esc or its close closes it.
export type Doc =
  /** `back`: opened from the background panel, whose list a back arrow returns to. */
  | { kind: 'task'; cardId: string; taskId: string; title: string; back?: boolean }
  /** The 10 points, 6: the thread's background work ("En segundo plano"): En curso, then Terminados. */
  | { kind: 'background'; cardId: string; title: string }
  | { kind: 'page'; cardId: string | null; questionId: string; title: string }
  | { kind: 'links' | 'pending' | 'history'; cardId: string; title: string }
  | { kind: 'run'; cardId: null; automationId: string; n: number; title: string };
let doc: Doc | null = null;
/** Where a task's own drawer is drawn (the panel's body), registered by the panel while a task is open. */
let docSlot: HTMLElement | null = null;
/** What had the focus when the panel opened: it gets it back when the panel closes. */
let docOpener: HTMLElement | null = null;
const docListeners = new Set<() => void>();
const docChanged = () => {
  for (const fn of docListeners) fn();
};
export const docs = {
  open: (next: Doc) => {
    if (!doc) docOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    doc = next;
    docChanged();
  },
  close: () => {
    if (!doc) return;
    // the focus goes back first, while what opened the panel is certainly on screen
    const back = docOpener;
    docOpener = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
    doc = null;
    docSlot = null;
    docChanged();
  },
  get: () => doc,
  setSlot: (el: HTMLElement | null) => {
    if (docSlot === el) return;
    docSlot = el;
    docChanged();
  },
  slot: () => docSlot,
};
const subscribeDoc = (fn: () => void) => {
  docListeners.add(fn);
  return () => docListeners.delete(fn);
};
export function useDoc(): Doc | null {
  return useSyncExternalStore(subscribeDoc, () => doc);
}
export function useDocSlot(): HTMLElement | null {
  return useSyncExternalStore(subscribeDoc, () => docSlot);
}

// ---------- renaming (Forge) ----------
// Renombrar edits the name where it was asked for: the row (a double click, its ⋯) or the thread's title (a double
// click there, the thread's ⋯).
/** `typed`: what the name box held when its row was drawn anew somewhere else, and where its cursor was. */
type Typed = { text: string; from: number | null; to: number | null };
let renaming: { id: string; where: 'row' | 'head'; typed?: Typed } | null = null;
const renameListeners = new Set<() => void>();
export const rename = {
  start: (cardId: string, where: 'row' | 'head') => {
    renaming = { id: cardId, where };
    for (const fn of renameListeners) fn();
  },
  typed: () => renaming?.typed,
  keep: (cardId: string, where: 'row' | 'head', typed: Typed) => {
    if (renaming?.id === cardId && renaming.where === where) renaming.typed = typed;
  },
  stop: () => {
    renaming = null;
    for (const fn of renameListeners) fn();
  },
};
/** True while this card's name is being edited at that place. */
export function useRenaming(cardId: string, where: 'row' | 'head'): boolean {
  return useSyncExternalStore(
    (fn) => {
      renameListeners.add(fn);
      return () => renameListeners.delete(fn);
    },
    () => renaming?.id === cardId && renaming.where === where,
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

/** A short message; with `action` it carries one button (Deshacer) and stays a little longer. */
export interface ToastAction {
  label: string;
  run: () => void;
  /** How long it stays (an Undo window); 6 s when not said. */
  ms?: number;
}
export function useToast() {
  const [toast, setToast] = useState<{ text: string; n: number; action?: ToastAction } | null>(null);
  const timer = useRef<number>();
  const show = useCallback((text: string, action?: ToastAction) => {
    window.clearTimeout(timer.current);
    setToast((t) => ({ text, n: (t?.n ?? 0) + 1, action }));
    timer.current = window.setTimeout(() => setToast(null), action ? (action.ms ?? 6000) : 2800);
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
// ---------- a folder asked for (⌘K) ----------
// The list opens that folder and scrolls to it once; on a phone the palette first goes to the list.
let folderAsk: { id: string; seq: number } | null = null;
const folderListeners = new Set<() => void>();
export function revealFolder(id: string) {
  folderAsk = { id, seq: (folderAsk?.seq ?? 0) + 1 };
  for (const fn of folderListeners) fn();
}
export function useFolderAsk() {
  return useSyncExternalStore(
    (fn) => {
      folderListeners.add(fn);
      return () => folderListeners.delete(fn);
    },
    () => folderAsk,
  );
}
/** The list took the ask: it is not repeated when the list mounts again. */
export const folderAskDone = () => {
  folderAsk = null;
};

/** Threads opened from Para ti since the last look (a thread consumes its id once, on opening). */
export const openedFromInbox = new Set<string>();

// ---------- the sidebar toggle (owner 2026-11-13, like the Codex app) ----------
const SIDEBAR_KEY = 'forge.sidebar.closed';
let sidebarClosed = (() => {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === '1';
  } catch {
    return false;
  }
})();
const sidebarListeners = new Set<() => void>();
/** The desk's sidebar is closed (this device; a reload keeps it; only the toggle changes it). */
export function useSidebarClosed(): boolean {
  return useSyncExternalStore(
    (fn) => {
      sidebarListeners.add(fn);
      return () => sidebarListeners.delete(fn);
    },
    () => sidebarClosed,
  );
}
let sidebarMoving = false;
let sidebarMoveTimer = 0;
/** The toggle's change is under way (the width slides for 150 ms only then). */
export function useSidebarMoving(): boolean {
  return useSyncExternalStore(
    (fn) => {
      sidebarListeners.add(fn);
      return () => sidebarListeners.delete(fn);
    },
    () => sidebarMoving,
  );
}
export function toggleSidebar() {
  sidebarClosed = !sidebarClosed;
  sidebarMoving = true;
  window.clearTimeout(sidebarMoveTimer);
  sidebarMoveTimer = window.setTimeout(() => {
    sidebarMoving = false;
    for (const fn of sidebarListeners) fn();
  }, 200);
  try {
    if (sidebarClosed) localStorage.setItem(SIDEBAR_KEY, '1');
    else localStorage.removeItem(SIDEBAR_KEY);
  } catch {
    /* this tab only */
  }
  for (const fn of sidebarListeners) fn();
}
/** ⇧⌘S on a Mac, Ctrl+Shift+S elsewhere, in the platform's own words. */
export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const sidebarKeys = IS_MAC ? '⇧⌘S' : 'Ctrl+Shift+S';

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
    const body = card.questions?.[0]?.text || card.line || '';
    const reg = worker ? await worker : null;
    if (reg) {
      try {
        await reg.showNotification(cardName(card), { body, tag: card.id, data: { cardId: card.id } });
        return;
      } catch {
        /* fall through to the in-page notification */
      }
    }
    try {
      const n = new Notification(cardName(card), { body, tag: card.id });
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

/** This page shows the notifications itself (permission granted, and the server cannot push to this browser). */
function pageNotifies(state: PushState): boolean {
  return notifications.permission() === 'granted' && !(push.supported() && state !== 'failed');
}

/** A dot worth a notification: not the one he put himself with Marcar como no leída (here or on another device), unless
 * the thread asks something. */
const isNews = (c: Card) => !!c.dot && (!c.markedUnread || openQuestions(c).length > 0);

/**
 * Notifies when a card gets the blue dot (the owner's turn) while the tab is hidden. Only
 * where the server cannot push to this browser: with push, the service worker shows the server's
 * notification and a second one from the page would be a duplicate.
 */
export function useNeedNotifications(cards: Card[], ready: boolean) {
  const prev = useRef<Map<string, boolean> | null>(null);
  useEffect(() => {
    if (!ready) return;
    const before = prev.current;
    prev.current = new Map(cards.map((c) => [c.id, isNews(c)]));
    if (!before || !document.hidden || !pageNotifies(pushState)) return;
    for (const c of cards) {
      if (isNews(c) && before.get(c.id) === false) void notifications.show(c);
    }
  }, [cards, ready]);
}
