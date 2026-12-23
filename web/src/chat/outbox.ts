// What he sent and the session has not taken yet, one record per message (docs/ref-api.md, "Retrying a send"). Each
// keeps its own key, words and files until the server says that key was delivered, or he discards it, also across a
// reload and while another thread is open: sent again it is the same message, so it never arrives twice, and what he
// writes meanwhile is another message, never joined to it. What the conversation shows never settles one.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../api';
import { holdReload } from '../fresh';
import { records, thisTab } from '../kept';
import type { Attachment } from './Composer';

export interface Outgoing {
  key: string;
  text: string;
  /** The names of its files, to show them. */
  files: string[];
  /** Their upload ids, once uploaded: a retry sends the same ones. */
  uploads?: string[];
  /** When its key was first sent, and the tab that sends it. */
  at: number;
  by?: string;
  /** A try may have arrived, or may still arrive, and the server cannot tell of it: it went with another key, its key is
   * lost, or another tab was sending it and says nothing (it can be frozen). */
  older?: true;
  /** The server has lost the keys of that time: sent again it could arrive twice. */
  forgot?: true;
  /** Absent while it is on its way. */
  held?: Held;
}
/** Why it is not taken, as he reads it, and what its button does: send it again, ask the server again, send it as a new
 * message, in place of what the terminal's box holds, or for the first time (words that were not a message: an answer to a
 * question that had one already). `maybe`: it may have arrived. */
export interface Held {
  say: string;
  act: 'retry' | 'check' | 'new' | 'replace' | 'send' | null;
  maybe: boolean;
}

/** Every message has its own place in the storage all tabs share: what one tab writes never undoes another's. */
const PREFIX = 'forge.send.';
const slot = (cardId: string, key = '') => `${PREFIX}${cardId}/${key}`;
const lists = new Map<string, Outgoing[]>();
const listeners = new Set<() => void>();
const NONE: Outgoing[] = [];

function parse(raw: string | null): Outgoing | null {
  try {
    const x = JSON.parse(raw ?? '') as Outgoing | null;
    return typeof x?.key === 'string' && typeof x.text === 'string' && Array.isArray(x.files) ? x : null;
  } catch {
    return null;
  }
}
const stored = (cardId: string): Outgoing[] =>
  records
    .all(slot(cardId))
    .flatMap((raw) => parse(raw) ?? [])
    .sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1));
function read(cardId: string): Outgoing[] {
  const now = lists.get(cardId);
  if (now) return now;
  const list = stored(cardId);
  lists.set(cardId, list.length ? list : NONE);
  return lists.get(cardId)!;
}
/** What the other tabs did with them by now (the storage is up to date before a tab hears of it). One this page is
 * sending is its own until it knows how that ended. */
function sync(cardId: string): Outgoing[] {
  const was = read(cardId);
  const now = stored(cardId);
  const next = [...was.flatMap((x) => (sendingNow.has(x.key) || onlyHere.has(x.key) ? x : (now.find((y) => y.key === x.key) ?? []))), ...now.filter((y) => !was.some((x) => x.key === y.key))].map((y) => was.find((x) => JSON.stringify(x) === JSON.stringify(y)) ?? y);
  if (next.length !== was.length || next.some((x, i) => x !== was[i])) show(cardId, next);
  return read(cardId);
}
/** Whether it is still as this page shows it: another tab may have sent it, or let go of it, a moment ago. */
export const unchanged = (cardId: string, x: Outgoing) => sync(cardId).includes(x);
/** A reload would lose the files: a new build waits for them, whatever thread is open. */
const holdFiles = () => holdReload('outbox', [...lists.values()].some((l) => l.some((x) => inHand.has(x.key))));
function show(cardId: string, list: Outgoing[]) {
  lists.set(cardId, list);
  holdFiles();
  for (const fn of listeners) fn();
}
/** The ones no storage takes: this page alone has them. */
const onlyHere = new Set<string>();
const keep = (cardId: string, x: Outgoing) => void (records.set(slot(cardId, x.key), JSON.stringify(x)) ? onlyHere.delete(x.key) : onlyHere.add(x.key));

/** The ones this page is sending now; one on its way that is not here was cut by a reload. */
export const sendingNow = new Set<string>();
/** The files themselves, while this page lives (after a reload only their upload ids are left). */
export const inHand = new Map<string, Attachment[]>();

export const newKey = (): string => crypto.randomUUID?.() ?? [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

export const outbox = {
  get: read,
  /** Adds it, or replaces the one with its key. */
  put(cardId: string, x: Outgoing) {
    const list = read(cardId);
    keep(cardId, x);
    show(cardId, list.some((y) => y.key === x.key) ? list.map((y) => (y.key === x.key ? x : y)) : [...list, x]);
  },
  drop(cardId: string, ...keys: string[]) {
    for (const key of keys) inHand.delete(key);
    const gone = read(cardId).filter((y) => keys.includes(y.key));
    for (const y of gone) records.set(slot(cardId, y.key), '');
    if (gone.length) show(cardId, read(cardId).filter((y) => !gone.includes(y)));
  },
  /** A try that failed leaves it to him again, unless another tab finished it meanwhile (sent it, or let go of it) or is
   * the one that sends it now: then it says how that ends. */
  back(cardId: string, x: Outgoing, held: Held): boolean {
    const now = parse(records.get(slot(cardId, x.key)));
    const there = onlyHere.has(x.key) || (!!now && now.by === x.by);
    if (there) outbox.put(cardId, { ...x, held });
    else sync(cardId);
    return there;
  },
  /** Its thread was deleted: its files no longer hold a new build. The words stay, for when he restores it. */
  letFilesGo(cardId: string) {
    for (const y of read(cardId)) inHand.delete(y.key);
    holdFiles();
  },
};

// What another tab did with one shows here too.
window.addEventListener('storage', (e) => {
  if (e.key === null) {
    lists.clear();
    for (const fn of listeners) fn();
  } else if (e.key.startsWith(PREFIX)) {
    const at = e.key.lastIndexOf('/');
    away.delete(e.key.slice(at + 1));
    const cardId = e.key.slice(PREFIX.length, at);
    if (lists.has(cardId)) sync(cardId);
  }
});

// One on its way, or whose files are only in a page's memory, belongs to that page while it lives: the others are asked,
// and when none answers it was closed or reloaded.
const ANSWER_MS = 400;
const ASK_AGAIN_MS = 3000;
const away = new Map<string, boolean>();
const claimed = new Set<string>();
const others = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('forge.send');
others?.addEventListener('message', (e: MessageEvent<{ whose?: string; mine?: string }>) => {
  const { whose, mine } = e.data;
  if (whose && (sendingNow.has(whose) || inHand.has(whose))) others.postMessage({ mine: whose });
  if (mine) claimed.add(mine);
});
function itsPageIsGone(cardId: string, key: string): boolean {
  if (!others) return true;
  if (!away.has(key)) {
    away.set(key, false);
    claimed.delete(key);
    others.postMessage({ whose: key });
    const again = () => lists.has(cardId) && show(cardId, [...read(cardId)]);
    window.setTimeout(() => {
      if (!claimed.has(key)) return void (away.set(key, true), again());
      window.setTimeout(() => void (away.delete(key), again()), ASK_AGAIN_MS);
    }, ANSWER_MS);
  }
  return away.get(key)!;
}
/** Its files never went up and are not in this page. */
const noFiles = (x: Outgoing) => x.files.length > 0 && !x.uploads && !inHand.has(x.key);
/** Its files are in another page that is open: it is that page's to send. */
export const elsewhere = (cardId: string, x: Outgoing) => !!x.held?.act && noFiles(x) && !itsPageIsGone(cardId, x.key);

/** One on its way that a reload of this tab cut. Of another tab's nobody can say that it stopped: it may only be frozen. */
export const cutHere = (x: Outgoing) => !x.held && x.by === thisTab();
/** The ones whose files went with the page that had them. */
export const bare = (cardId: string) => read(cardId).filter((x) => !sendingNow.has(x.key) && (!x.held || x.held.act) && noFiles(x) && itsPageIsGone(cardId, x.key));
export function useOutbox(cardId: string): Outgoing[] {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => read(cardId),
  );
}

/** How long the server remembers a key it delivered (docs/ref-api.md); after that the same message could arrive twice. */
const REMEMBERED_MS = 24 * 3600_000;
export const forgotten = (x: Pick<Outgoing, 'at'>, now = Date.now()) => !(now - x.at < REMEMBERED_MS);

/** A message he sends for the first time. */
export function firstTry(cardId: string, said: Pick<Outgoing, 'text' | 'files'>, its: Attachment[] = []): Outgoing {
  const x: Outgoing = { ...said, key: newKey(), at: Date.now(), by: thisTab() };
  if (its.length) inHand.set(x.key, its);
  sendingNow.add(x.key);
  outbox.put(cardId, x);
  return x;
}
/** Words of his that nothing took and that are not in the thread's box: they wait there, on their own line, to be sent. */
export function leaveUnsent(cardId: string, text: string, say: string) {
  outbox.put(cardId, { key: newKey(), text, files: [], at: Date.now(), held: { say, act: 'send', maybe: false } });
}
/** One that came back goes again: with its key, unless the server gave that to another version. */
export function nextTry(cardId: string, was: Outgoing): Outgoing {
  const { held, ...rest } = was;
  const x: Outgoing = { ...rest, by: thisTab(), ...(held?.act === 'new' ? { key: newKey(), at: Date.now(), older: true } : {}) };
  if (x.key !== was.key) {
    const its = inHand.get(was.key);
    outbox.drop(cardId, was.key);
    if (its) inHand.set(x.key, its);
  }
  sendingNow.add(x.key);
  outbox.put(cardId, x);
  return x;
}

/** It goes out now. When the server no longer has its key, from here on it remembers this try, and cannot tell of the one
 * before. */
export function goesOut(cardId: string, x: Outgoing, was: Outgoing) {
  if (!x.forgot && !forgotten(x)) return;
  delete x.forgot;
  outbox.put(cardId, Object.assign(x, { at: Date.now() }, was.held?.maybe && { older: true as const }));
}

// ---------- did it arrive? the server says it, by its key ----------
/** `held`: delivered, and a switch between agents gave it back: it is one of the thread's held lines. `forgotten`: the
 * server does not have its key, and has not kept every key since it was sent. null: no answer (an older server, or the
 * thread's host, has no such route). */
export type Word = 'delivered' | 'held' | 'sending' | 'uncertain' | 'refused' | 'unknown' | 'forgotten' | null;
export interface SendState { state: string; held?: boolean; /** The server has kept every key since then. */ keysSince?: string }
/** This device's clock and the server's can differ this much. */
export const CLOCKS_MS = 5 * 60_000;
export function wordOf(x: Outgoing, { state, held, keysSince }: SendState): Word {
  if (state === 'delivered') return held ? 'held' : state;
  if (state === 'unknown') return Date.parse(keysSince ?? '') + CLOCKS_MS < x.at ? state : 'forgotten';
  return state === 'sending' || state === 'uncertain' || state === 'refused' ? state : null;
}
const asking = new Map<string, Promise<Word>>();
const SOON_MS = 1000;
const RARELY_MS = 60_000;
/** When each one was last asked about, and how long to wait before the next time. */
const clocks = new Map<string, { asked: number; pause: number }>();
/** One request at a time for each message: one asked meanwhile waits, and asks again (the answer on its way is from before). */
export function ask(cardId: string, x: Outgoing): Promise<Word> {
  const { key } = x;
  const next = (asking.get(key) ?? Promise.resolve(null)).then(() =>
    api.sent(cardId, key).then(
      (answer) => wordOf(x, answer),
      () => null,
    ),
  );
  asking.set(key, next);
  void next.then(() => {
    clocks.set(key, { asked: Date.now(), pause: Math.min(Math.max(SOON_MS, (clocks.get(key)?.pause ?? 0) * 2), RARELY_MS) });
    if (asking.get(key) === next) asking.delete(key);
  });
  return next;
}
/** The server knows of no try of it that could have arrived. */
const never = (x: Outgoing, w: Word) => (w === 'unknown' || w === 'refused') && !x.older;
/** Whether a try that failed leaves a doubt that only the server can settle. */
export const inDoubt = (was: Outgoing, a: Failure) => a.reason === 'delivery uncertain' || lost(a) || !!was.held?.maybe;
/** How a try ended; `posted`: it went out (not its files, nor the call that wakes the session). */
export interface Failure { status: number; reason: string; posted: boolean }
const lost = (a: Failure) => a.posted && (!a.status || a.status >= 500);
/** How a try that failed leaves its message, with the server's word: `uncertain`, `reused` (its key belongs to another
 * version), `lost` without an answer, `earlier` when only a try before it may have arrived; null: it did not arrive. */
export function outcome(x: Outgoing, was: Outgoing, a: Failure, w: Word): 'delivered' | 'held' | 'uncertain' | 'reused' | 'lost' | 'earlier' | null {
  if (a.reason === 'key reused') return 'reused';
  if (w === 'delivered' || w === 'held') return w;
  if (!inDoubt(was, a) || never(x, w)) return null;
  return a.reason === 'delivery uncertain' ? 'uncertain' : lost(a) ? 'lost' : 'earlier';
}
/** What the server's word changes in one that waited, or that a reload cut on its way: it goes, it was `not` sent, `maybe`,
 * or nothing. (Sent again, or let go of, since he asked: it says nothing of that.) */
export function heard(cardId: string, x: Outgoing, w: Word): 'delivered' | 'held' | 'not' | 'maybe' | null {
  if (!unchanged(cardId, x)) return null;
  if (w === 'delivered' || w === 'held') return outbox.drop(cardId, x.key), w;
  // (a refusal is of the last try the server saw: another tab can have a new one on its way)
  if (never(x, w)) return x.held ? (x.held.maybe ? 'not' : null) : cutHere(x) ? 'not' : 'maybe';
  // (from now on, sending it again could deliver it twice)
  if (w === 'forgotten' && x.held?.maybe) return x.forgot ? null : 'maybe';
  return !x.held || (!x.held.maybe && (w === 'uncertain' || w === 'sending')) ? 'maybe' : null;
}
/** One to ask about: it waits with a key the server may know, or a reload cut it on its way. */
export const toAsk = (cardId: string, x: Outgoing) =>
  !sendingNow.has(x.key) && !noFiles(x) && (x.held ? x.held.maybe ? x.held.act !== 'new' : !!x.held.act && x.held.act !== 'send' : itsPageIsGone(cardId, x.key));

/** Asks about them when the thread opens, when its conversation has `news`, when the connection comes back, and then less
 * and less often. One that was delivered goes, and `hear` hears of it too. */
export function useAsked(cardId: string, news: string, hear: (x: Outgoing, is: NonNullable<ReturnType<typeof heard>>, w: Word) => void) {
  const mail = useOutbox(cardId);
  const [turn, setTurn] = useState(0);
  const latest = useRef(hear);
  latest.current = hear;
  useEffect(() => {
    const soon = () => {
      for (const x of read(cardId)) if (clocks.has(x.key)) clocks.get(x.key)!.pause = SOON_MS;
      setTurn((n) => n + 1);
    };
    soon();
    window.addEventListener('online', soon);
    return () => window.removeEventListener('online', soon);
  }, [cardId, news]);
  useEffect(() => {
    let wait = Infinity;
    for (const x of mail) {
      if (!toAsk(cardId, x) || asking.has(x.key)) continue;
      const { asked, pause } = clocks.get(x.key) ?? { asked: 0, pause: 0 };
      const left = asked + pause - Date.now();
      if (left > 0) {
        wait = Math.min(wait, left);
        continue;
      }
      void ask(cardId, x).then((w) => {
        const is = heard(cardId, x, w);
        if (is) latest.current(x, is, w);
        setTurn((n) => n + 1);
      });
    }
    if (wait === Infinity) return;
    const timer = window.setTimeout(() => setTurn((n) => n + 1), wait);
    return () => window.clearTimeout(timer);
  }, [cardId, mail, turn]);
}
