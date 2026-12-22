// What he sent and the session has not taken yet, one record per message (docs/ref-api.md, "Retrying a send"). Each
// keeps its own key, words and files until the server takes it or the conversation shows it, also across a reload and
// while another thread is open: sent again it is the same message, so it never arrives twice, and what he writes
// meanwhile is another message, never joined to it.
import { useSyncExternalStore } from 'react';
import { kept } from '../kept';
import type { ChatEvent } from './types';
import type { Attachment } from './Composer';

export interface Outgoing {
  key: string;
  text: string;
  /** The names of its files, to show them. */
  files: string[];
  /** Their upload ids, once uploaded: a retry sends the same ones. */
  uploads?: string[];
  /** His last message in the transcript when he first sent it (`null`: none; absent: the transcript was not read yet),
   * and how many with the same words were on their way then. */
  after?: string | null;
  before: number;
  /** Absent while it is on its way. */
  held?: Held;
}
/** Why it is not taken, as he reads it, and what its button does: send it again, ask the server again, send it as a new
 * message, or in place of what the terminal's box holds. `maybe`: it may have arrived. */
export interface Held {
  say: string;
  act: 'retry' | 'check' | 'new' | 'replace' | null;
  maybe: boolean;
}

const at = (cardId: string) => `forge.send.${cardId}`;
const lists = new Map<string, Outgoing[]>();
const listeners = new Set<() => void>();
const NONE: Outgoing[] = [];

function read(cardId: string): Outgoing[] {
  const now = lists.get(cardId);
  if (now) return now;
  let list = NONE;
  try {
    const v = JSON.parse(kept.get(at(cardId)) || '[]') as Outgoing[];
    if (Array.isArray(v) && v.length) list = v.filter((x) => typeof x?.key === 'string' && typeof x.text === 'string' && Array.isArray(x.files));
  } catch {
    /* not ours */
  }
  lists.set(cardId, list);
  return list;
}
function write(cardId: string, list: Outgoing[]) {
  lists.set(cardId, list);
  kept.set(at(cardId), list.length ? JSON.stringify(list) : '');
  for (const fn of listeners) fn();
}

/** The ones this page is sending now; one on its way that is not here was cut by a reload. */
export const sendingNow = new Set<string>();
/** The files themselves, while this page lives (after a reload only their upload ids are left). */
export const inHand = new Map<string, Attachment[]>();

export const newKey = (): string => crypto.randomUUID?.() ?? [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

export const outbox = {
  get: read,
  /** Adds it, or replaces the one with its key (`was`: the key it had, when it goes on as a new message). */
  put(cardId: string, x: Outgoing, was = x.key) {
    const list = read(cardId);
    write(cardId, list.some((y) => y.key === was) ? list.map((y) => (y.key === was ? x : y)) : [...list, x]);
  },
  drop(cardId: string, key: string) {
    inHand.delete(key);
    if (read(cardId).some((y) => y.key === key)) write(cardId, read(cardId).filter((y) => y.key !== key));
  },
};
export function useOutbox(cardId: string): Outgoing[] {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => read(cardId),
  );
}

const words = (s: string) => s.replace(/\s+/g, ' ').trim();
/** The same message as the session has it (its files' paths may come with its words). */
const same = (x: Pick<Outgoing, 'text' | 'files'>, text: string) => words(text) === words(x.text) || (x.files.length > 0 && words(text).includes(words(x.text)));
/** How many with its words the session holds in its queue. */
export const queuedLike = (x: Pick<Outgoing, 'text' | 'files'>, queued: string[]) => queued.filter((q) => same(x, q)).length;
/** The conversation shows it: more messages like it since he sent it (read, or waiting in the queue) than were on
 * their way before. */
export function landed(x: Outgoing, events: ChatEvent[], queued: string[]): boolean {
  if (x.after === undefined) return false;
  const from = x.after === null ? 0 : events.findIndex((e) => e.id === x.after) + 1;
  if (x.after !== null && !from) return false;
  return events.slice(from).filter((e) => e.k === 'user' && same(x, e.text)).length + queuedLike(x, queued) > x.before;
}
