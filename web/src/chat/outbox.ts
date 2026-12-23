// What he sent and the session has not taken yet, one record per message (docs/ref-api.md, "Retrying a send"). Each
// keeps its own key, words and files until the server takes it or the conversation shows it, also across a reload and
// while another thread is open: sent again it is the same message, so it never arrives twice, and what he writes
// meanwhile is another message, never joined to it.
import { useSyncExternalStore } from 'react';
import { holdReload } from '../fresh';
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
  /** When its key was first sent. */
  at: number;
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

const slot = (cardId: string) => `forge.send.${cardId}`;
const lists = new Map<string, Outgoing[]>();
const listeners = new Set<() => void>();
const NONE: Outgoing[] = [];

function read(cardId: string): Outgoing[] {
  const now = lists.get(cardId);
  if (now) return now;
  let list = NONE;
  try {
    const v = JSON.parse(kept.get(slot(cardId)) || '[]') as Outgoing[];
    if (Array.isArray(v) && v.length) list = v.filter((x) => typeof x?.key === 'string' && typeof x.text === 'string' && Array.isArray(x.files));
  } catch {
    /* not ours */
  }
  lists.set(cardId, list);
  return list;
}
function write(cardId: string, list: Outgoing[]) {
  lists.set(cardId, list);
  kept.set(slot(cardId), list.length ? JSON.stringify(list) : '');
  // (a reload would lose the files: a new build waits for them, whatever thread is open)
  holdReload('outbox', [...lists.values()].some((l) => l.some((x) => inHand.has(x.key))));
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
/** The session took it: an earlier one just like it, still unconfirmed, is not the one the conversation will show. */
export function taken(cardId: string, x: Outgoing) {
  const list = read(cardId);
  const at = list.findIndex((y) => y.key === x.key);
  const twin = (y: Outgoing) => words(y.text) === words(x.text) && y.files.length === x.files.length;
  if (list.slice(0, at).some(twin)) write(cardId, list.map((y, i) => (i < at && twin(y) ? { ...y, before: y.before + 1 } : y)));
  outbox.drop(cardId, x.key);
}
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

type Said = Pick<Extract<ChatEvent, { k: 'user' }>, 'text' | 'images' | 'attachments' | 'pasted'>;
const words = (s: string) => s.replace(/\s+/g, ' ').trim();
/** A file's name as the server keeps it (server/src/uploads.ts, `safeName`). */
const saved = (name: string) => name.split(/[\\/]/).at(-1)!.replace(/[^\p{L}\p{N}._-]/gu, '-').replace(/^\.+/, '').slice(0, 120);
/** The words of a message whose files came in it as lines with their names, and the files that did not. */
function apart(text: string, names: string[]): { rest: string; left: string[] } {
  const left = [...names];
  const rest = text.split('\n').filter((line) => {
    const at = left.indexOf(line.trim().replace(/^Attached file:\s*/i, ''));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
  return { rest: words(rest.join('\n')), left };
}
/** The very same message as the session has it: exactly his words, with exactly his files. */
function same(x: Pick<Outgoing, 'text' | 'files'>, e: Said): boolean {
  const all = [e.text, ...(e.pasted ?? []).map((p) => p.text)].join('\n');
  const shown = e.attachments ?? [];
  if (!x.files.length) return words(all) === words(x.text) && !shown.length && !e.images;
  const names = x.files.map(saved);
  // (an agent that takes a picture in keeps no name for it: "image")
  const named = shown.map((a) => a.name).filter((n) => n !== 'image');
  if (named.some((n) => !names.includes(n))) return false;
  const pictures = e.images ?? shown.length - named.length;
  const there = (left: string[]) => {
    const loose = [...named];
    const missing = left.filter((n) => {
      const at = loose.indexOf(n);
      if (at >= 0) loose.splice(at, 1);
      return at < 0;
    });
    return !missing.length || (missing.every((n) => /\.(png|jpe?g|gif|webp)$/i.test(n)) && pictures === missing.length);
  };
  const lines = apart(all, names);
  return (lines.rest === words(x.text) && there(lines.left)) || (words(all) === words(x.text) && there(names));
}
/** How many of these waiting messages could be taken for it later (the queue does not say which pictures they carry). */
export const like = (x: Pick<Outgoing, 'text' | 'files'>, queued: string[]) => queued.filter((q) => apart(q, x.files.map(saved)).rest === words(x.text)).length;
/** The conversation shows it: more messages like it since he sent it (read, or waiting in the queue) than were on
 * their way before. */
export function landed(x: Outgoing, events: ChatEvent[], queued: string[]): boolean {
  if (x.after === undefined) return false;
  const from = x.after === null ? 0 : events.findIndex((e) => e.id === x.after) + 1;
  if (x.after !== null && !from) return false;
  return events.slice(from).filter((e) => e.k === 'user' && same(x, e)).length + queued.filter((q) => same(x, { text: q })).length > x.before;
}
