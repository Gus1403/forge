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
   * and how many just like it the session's queue held then. */
  after?: string | null;
  before: number;
  /** When its key was first sent. */
  at: number;
  /** An older version of it went with another key and may have arrived. */
  older?: true;
  /** Absent while it is on its way. */
  held?: Held;
  /** It asks nothing more of him (the session took it, or he let go of one that may have arrived), but the conversation
   * does not show it yet: when it does, it must not pass for another one just like it. */
  done?: true;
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
    if (Array.isArray(v) && v.length) list = v.filter((x) => !(x?.done && forgotten(x)) && typeof x?.key === 'string' && typeof x.text === 'string' && Array.isArray(x.files));
  } catch {
    /* not ours */
  }
  lists.set(cardId, list);
  return list;
}
/** A reload would lose the files: a new build waits for them, whatever thread is open. */
const holdFiles = () => holdReload('outbox', [...lists.values()].some((l) => l.some((x) => inHand.has(x.key))));
function write(cardId: string, list: Outgoing[]) {
  lists.set(cardId, list);
  kept.set(slot(cardId), list.length ? JSON.stringify(list) : '');
  holdFiles();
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
  drop(cardId: string, ...keys: string[]) {
    for (const key of keys) inHand.delete(key);
    if (read(cardId).some((y) => keys.includes(y.key))) write(cardId, read(cardId).filter((y) => !keys.includes(y.key)));
  },
  /** Nothing of it is left to do; the conversation may still show it. */
  settle(cardId: string, key: string) {
    inHand.delete(key);
    write(cardId, read(cardId).map((y) => (y.key === key ? { ...y, held: undefined, done: true as const } : y)));
  },
  /** Its thread was deleted: its files no longer hold a new build. The words stay, for when he restores it. */
  letFilesGo(cardId: string) {
    for (const y of read(cardId)) inHand.delete(y.key);
    holdFiles();
  },
};
/** What the conversation shows since he sent it, and the messages like it among that. */
function after(x: Outgoing, events: ChatEvent[]): ChatEvent[] {
  const at = x.after === null ? 0 : events.findIndex((e) => e.id === x.after) + 1;
  if (x.after === undefined || (x.after !== null && !at)) return [];
  return events.slice(at);
}
const since = (x: Outgoing, events: ChatEvent[]) => after(x, events).filter((e) => e.k === 'user' && same(x, e));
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

const PICTURE = /\.(png|jpe?g|gif|webp)$/i;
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
    return !missing.length || (missing.every((n) => PICTURE.test(n)) && pictures === missing.length);
  };
  const lines = apart(all, names);
  return (lines.rest === words(x.text) && there(lines.left)) || (words(all) === words(x.text) && there(names));
}
const alikeNames = (a: string[], b: string[]) => {
  const rest = b.map(saved);
  const odd = a.map(saved).filter((n) => {
    const at = rest.indexOf(n);
    if (at >= 0) rest.splice(at, 1);
    return at < 0;
  });
  return odd.length === rest.length && [...odd, ...rest].every((n) => PICTURE.test(n));
};
/** The conversation could show either as the other: the same words, and the same files or as many pictures (an agent
 * keeps no name for those). */
const alike = (x: Pick<Outgoing, 'text' | 'files'>, y: Pick<Outgoing, 'text' | 'files'>) => words(x.text) === words(y.text) && alikeNames(x.files, y.files);
/** How many of these waiting messages could be taken for it later. */
const before = (x: Pick<Outgoing, 'text' | 'files'>, queued: string[]) => queued.filter((q) => apart(q, x.files.map(saved)).rest === words(x.text)).length;
/** The ones the conversation shows. Of several just alike, whichever it shows, none is known to be there until it shows
 * enough for all of them that may be (on their way, unconfirmed, or taken and not seen yet): keeping one more is safe,
 * sent again it is the same message. */
function showing(list: Outgoing[], events: ChatEvent[], queued: string[]): Outgoing[] {
  return list.filter((x) => {
    if (x.held && !x.held.maybe) return false;
    const twins = list.filter((y) => !(y.held && !y.held.maybe) && alike(x, y));
    // (the queue shows only words, never a picture, and one read from it is for a moment in both places: it counts only
    // for one alone, with nothing in the conversation that it could be)
    const said = (text: string) => words(text).includes(words(x.text));
    const alone = !x.before && list.filter((y) => words(y.text) === words(x.text)).length === 1 && !after(x, events).some((e) => e.k === 'user' && said(e.text));
    // (any of them counts: one can show its picture's name, which is not this one's)
    const seen = after(x, events).filter((e) => e.k === 'user' && twins.some((y) => same(y, e))).length + (alone && x.after !== undefined ? queued.filter((q) => same(x, { text: q })).length : 0);
    return seen >= x.before + twins.length;
  });
}

/** The conversation as the page has it now (`events` null: not read yet), and the words its queue shows. */
export interface Seen {
  events: ChatEvent[] | null;
  queued: string[];
}
const from = (x: Pick<Outgoing, 'text' | 'files'>, seen: Seen) => ({
  ...(seen.events ? { after: seen.events.filter((e) => e.k === 'user').at(-1)?.id ?? null } : {}),
  before: before(x, seen.queued),
});
/** A message he sends for the first time. */
export function firstTry(cardId: string, said: Pick<Outgoing, 'text' | 'files'>, seen: Seen, its: Attachment[] = []): Outgoing {
  const x: Outgoing = { ...said, key: newKey(), at: Date.now(), ...from(said, seen) };
  if (its.length) inHand.set(x.key, its);
  sendingNow.add(x.key);
  outbox.put(cardId, x);
  return x;
}
/** One that came back goes again: with its key, unless the server gave that to another version. What the conversation
 * shows for it counts from its first try that may have arrived; one that did not arrive starts now, or it would take
 * for its own what others like it sent meanwhile. */
export function nextTry(cardId: string, was: Outgoing, seen: Seen): Outgoing {
  const asNew = was.held?.act === 'new';
  const { held, after, ...rest } = was;
  const x: Outgoing = held?.maybe && !asNew ? { ...was, held: undefined } : { ...rest, ...(asNew ? { key: newKey(), at: Date.now(), older: true as const } : {}), ...from(was, seen) };
  const its = inHand.get(was.key);
  if (asNew) {
    // (what went with the old key can still show up)
    outbox.settle(cardId, was.key);
    if (its) inHand.set(x.key, its);
  }
  sendingNow.add(x.key);
  outbox.put(cardId, x);
  return x;
}
/** Sent again and taken: the conversation has one that may be it already (the server had taken an earlier try), and none
 * like it waits in the queue. */
export const mayBeThere = (x: Outgoing, events: ChatEvent[], queued: string[]) => !before(x, queued) && since(x, events).length > x.before;
/** How a try that failed leaves its message: `uncertain` and `reused` as the server says it, `lost` without an answer,
 * `earlier` when it says nothing about a try before it that may have arrived; null: it did not arrive. */
export function doubt(was: Outgoing, a: { status: number; reason: string; posted: boolean; ruledOut: boolean; late: boolean }): 'uncertain' | 'reused' | 'lost' | 'earlier' | null {
  if (a.reason === 'delivery uncertain') return 'uncertain';
  if (a.reason === 'key reused') return 'reused';
  if (a.posted && (!a.status || a.status >= 500)) return 'lost';
  // only the server's own refusal, which comes after it looked for the key, says an earlier try did not arrive (sent as
  // new, it says so only of its new key)
  return was.held?.maybe && (a.late || was.older || was.held.act === 'new' || !(a.ruledOut || (a.posted && a.status === 409 && a.reason))) ? 'earlier' : null;
}
/** Settles what the conversation shows by now: `there`, the ones it shows (their lines go), and `cut`, the ones a reload
 * left on their way. */
export function settleShown(cardId: string, seen: Seen): { there: Outgoing[]; cut: Outgoing[] } {
  const { events, queued } = seen;
  if (!events) return { there: [], cut: [] };
  const list = read(cardId);
  const still = (x: Outgoing) => !sendingNow.has(x.key);
  const there = showing(list, events, []).filter(still);
  // (one only its queue shows leaves its line, and waits for the conversation to show it too)
  const waits = showing(list, events, queued).filter((x) => still(x) && !x.done && !there.includes(x));
  if (there.length) outbox.drop(cardId, ...there.map((x) => x.key));
  for (const x of waits) outbox.settle(cardId, x.key);
  there.push(...waits);
  return { there, cut: list.filter((x) => !there.includes(x) && still(x) && !x.held && !x.done) };
}
