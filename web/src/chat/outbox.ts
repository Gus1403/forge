// What he sent and the session has not taken yet, one record per message (docs/ref-api.md, "Retrying a send"). Each
// keeps its own key, words and files until the server takes it or the conversation shows it, also across a reload and
// while another thread is open: sent again it is the same message, so it never arrives twice, and what he writes
// meanwhile is another message, never joined to it.
import { useSyncExternalStore } from 'react';
import { holdReload } from '../fresh';
import { queuedText, redact } from '../../../shared/transcript.mjs';
import { records } from '../kept';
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
function stored(cardId: string): Outgoing[] {
  const list = records.all(slot(cardId)).flatMap((raw) => parse(raw) ?? []);
  for (const x of list) if (x.done && forgotten(x)) records.set(slot(cardId, x.key), '');
  return list.filter((x) => !(x.done && forgotten(x))).sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1));
}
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
  /** Nothing of it is left to do; the conversation may still show it. */
  settle(cardId: string, key: string) {
    inHand.delete(key);
    const x = read(cardId).find((y) => y.key === key);
    if (x) outbox.put(cardId, { ...x, held: undefined, done: true });
  },
  /** A try that failed leaves it to him again, unless another tab finished it meanwhile (sent it, or let go of it). */
  back(cardId: string, x: Outgoing, held: Held): boolean {
    const now = onlyHere.has(x.key) ? x : parse(records.get(slot(cardId, x.key)));
    if (now && !now.done) outbox.put(cardId, { ...x, held });
    else sync(cardId);
    return !!now && !now.done;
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
const heard = new Set<string>();
const others = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('forge.send');
others?.addEventListener('message', (e: MessageEvent<{ whose?: string; mine?: string }>) => {
  const { whose, mine } = e.data;
  if (whose && (sendingNow.has(whose) || inHand.has(whose))) others.postMessage({ mine: whose });
  if (mine) heard.add(mine);
});
function itsPageIsGone(cardId: string, key: string): boolean {
  if (!others) return true;
  if (!away.has(key)) {
    away.set(key, false);
    heard.delete(key);
    others.postMessage({ whose: key });
    const again = () => lists.has(cardId) && show(cardId, [...read(cardId)]);
    window.setTimeout(() => {
      if (!heard.has(key)) return void (away.set(key, true), again());
      window.setTimeout(() => void (away.delete(key), again()), ASK_AGAIN_MS);
    }, ANSWER_MS);
  }
  return away.get(key)!;
}
/** Its files never went up and are not in this page. */
const noFiles = (x: Outgoing) => x.files.length > 0 && !x.uploads && !inHand.has(x.key);
/** Its files are in another page that is open: it is that page's to send. */
export const elsewhere = (cardId: string, x: Outgoing) => !!x.held?.act && noFiles(x) && !itsPageIsGone(cardId, x.key);

/** What the conversation shows since he sent it, and the messages like it among that. */
function after(x: Outgoing, events: ChatEvent[]): ChatEvent[] {
  const at = x.after === null ? 0 : events.findIndex((e) => e.id === x.after) + 1;
  if (x.after === undefined || (x.after !== null && !at)) return [];
  return events.slice(at);
}
const since = (x: Outgoing, events: ChatEvent[]) => after(x, events).filter((e) => isSaid(e) && same(x, e));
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
type Said = Pick<Extract<ChatEvent, { k: 'user' }>, 'text' | 'images' | 'attachments' | 'pasted'> & { k?: 'user' | 'event' };
/** What the conversation shows as said to the session: a message, or one that starts with a tag ("[NOTE] …"), which the
 * server keeps as an event. */
const isSaid = (e: ChatEvent): e is Extract<ChatEvent, { k: 'user' | 'event' }> => e.k === 'user' || e.k === 'event';
export const isTagged = (text: string) => /^\s*\[[A-Z][A-Z0-9-]{1,30}\]/.test(text);
/** Of an event the server keeps this much, and changes nothing in it. */
const EVENT_CHARS = 4000;
/** His words as the agents write them: Claude Code writes four spaces for a tab (recorded with 2.1.354) and Codex changes
 * nothing (0.179.0); line breaks and indentation stay in both, so the same words on other lines are another message. */
const written = (text: string) => [text, text.replace(/\t/g, '    ')];
/** And as the server cleans every message (shared/transcript.mjs; one longer than it keeps can end in a space). */
const cleaned = (text: string) => queuedText(text).trim();
/** A file's name as the server keeps it (server/src/uploads.ts, `safeName`). */
const saved = (name: string) => name.split(/[\\/]/).at(-1)!.replace(/[^\p{L}\p{N}._-]/gu, '-').replace(/^\.+/, '').slice(0, 120);
const PICTURE_MARK = /\[Image #\d+\]/g;
/** The files a message carries, among `names`: only what the conversation lists as a file of it counts, never its words.
 * An agent that takes a picture in keeps no name for it ("image"). `marks`: how many "[Image #1]" he wrote himself; the
 * server counts those as pictures, so then only the ones it lists are. */
function carries(names: string[], e: Said, marks: number): boolean {
  if (marks > (e.images ?? 0)) return false;
  const listed = (e.attachments ?? []).map((a) => a.name);
  const left = [...names];
  for (const n of listed) {
    if (n === 'image') continue;
    const at = left.indexOf(n);
    if (at < 0) return false;
    left.splice(at, 1);
  }
  const pictures = listed.filter((n) => n === 'image').length;
  const nameless = marks ? pictures : (e.images ?? pictures);
  return left.length ? left.length === nameless && left.every((n) => PICTURE.test(n)) : nameless <= names.filter((n) => PICTURE.test(n)).length;
}
/** A message's text in two: the lines Forge wrote before the words for its files (a terminal), and the rest without the
 * ones it wrote after them ("Attached file: …", a worker). A line counts only for a file the message really carries. */
function withoutFiles(text: string, listed: string[]): { names: string[]; rest: string } {
  const lines = text.split('\n');
  const left = [...listed];
  const isFile = (name: string | undefined) => {
    const at = left.indexOf(name ?? '');
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  };
  const names: string[] = [];
  while (lines.length && isFile(lines[0])) names.push(lines.shift()!);
  while (lines.length && isFile(/^Attached file: (.+)$/.exec(lines.at(-1)!)?.[1])) lines.pop();
  return { names, rest: lines.join('\n').trim() };
}
/** The very same message as the session has it: exactly his words, with exactly his files. */
function same(x: Pick<Outgoing, 'text' | 'files'>, e: Said): boolean {
  if (e.k === 'event') return !x.files.length && written(x.text).some((his) => redact(his.trim().slice(0, EVENT_CHARS)) === e.text);
  if (!carries(x.files.map(saved), e, x.text.match(PICTURE_MARK)?.length ?? 0)) return false;
  const { names, rest } = withoutFiles(e.text, (e.attachments ?? []).map((a) => a.name).filter((n) => n !== 'image'));
  return written(x.text).some((his) => {
    // (a long paste the agent kept apart: his words without it are the rest)
    for (const p of e.pasted ?? []) {
      const at = his.indexOf(p.text);
      if (at < 0) return false;
      his = `${his.slice(0, at)} ${his.slice(at + p.text.length)}`;
    }
    // (the server cuts a long one counting the names before the words)
    return his.trim() === rest || cleaned([...names, his].join('\n')) === [...names, rest].join('\n').trim();
  });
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
/** The conversation could show either as the other: words it shows the same way, and the same files or as many pictures
 * (an agent keeps no name for those). */
const alike = (x: Pick<Outgoing, 'text' | 'files'>, y: Pick<Outgoing, 'text' | 'files'>) => cleaned(written(x.text)[1]) === cleaned(written(y.text)[1]) && alikeNames(x.files, y.files);
// The queue has only words, so whatever could be the message counts there against it, and never as the proof of a file.
const words = (s: string) => s.replace(/\s+/g, ' ').trim();
const couldBe = (x: Pick<Outgoing, 'text' | 'files'>, q: string) => {
  const names = x.files.map(saved);
  return words(q.split('\n').filter((line) => !names.includes(line.trim().replace(/^Attached file:\s*/i, ''))).join('\n')) === words(x.text) || words(q) === words(x.text);
};
/** How many of these waiting messages could be taken for it later. */
const before = (x: Pick<Outgoing, 'text' | 'files'>, queued: string[]) => queued.filter((q) => couldBe(x, q)).length;
/** The ones the conversation shows. Of several just alike, whichever it shows, none is known to be there until it shows
 * enough for all of them that may be (on their way, unconfirmed, or taken and not seen yet): keeping one more is safe,
 * sent again it is the same message. */
function showing(list: Outgoing[], events: ChatEvent[], queued: string[]): Outgoing[] {
  return list.filter((x) => {
    if (x.held && !x.held.maybe) return false;
    const twins = list.filter((y) => !(y.held && !y.held.maybe) && alike(x, y));
    // (the queue shows only words, never that a file is with them, and one read from it is for a moment in both places: it
    // counts only for words that nothing else he sent could be, with nothing in the conversation that they could be)
    const said = (text: string) => words(text).includes(words(x.text));
    const alone = !x.before && !x.files.length && x.after !== undefined && !after(x, events).some((e) => isSaid(e) && said(e.text));
    const waits = (q: string) => alone && same(x, { text: q }) && list.filter((y) => couldBe(y, q)).length === 1;
    // (any of them counts: one can show its picture's name, which is not this one's)
    const seen = after(x, events).filter((e) => isSaid(e) && twins.some((y) => same(y, e))).length + queued.filter(waits).length;
    return seen >= x.before + twins.length;
  });
}

/** The conversation as the page has it now (`events` null: not read yet), and the words its queue shows. */
export interface Seen {
  events: ChatEvent[] | null;
  queued: string[];
}
const from = (x: Pick<Outgoing, 'text' | 'files'>, seen: Seen) => ({
  ...(seen.events ? { after: seen.events.filter(isSaid).at(-1)?.id ?? null } : {}),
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
/** Words of his that nothing took and that are not in the thread's box: they wait there, on their own line, to be sent. */
export function leaveUnsent(cardId: string, text: string, say: string) {
  outbox.put(cardId, { key: newKey(), text, files: [], before: 0, at: Date.now(), held: { say, act: 'send', maybe: false } });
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
 * left on their way, and `bare`, the ones whose files went with the page that had them. */
export function settleShown(cardId: string, seen: Seen): { there: Outgoing[]; cut: Outgoing[]; bare: Outgoing[] } {
  const { events, queued } = seen;
  if (!events) return { there: [], cut: [], bare: [] };
  const list = sync(cardId);
  const still = (x: Outgoing) => !sendingNow.has(x.key);
  const there = showing(list, events, []).filter(still);
  // (one only its queue shows leaves its line, and waits for the conversation to show it too)
  const waits = showing(list, events, queued).filter((x) => still(x) && !x.done && !there.includes(x));
  if (there.length) outbox.drop(cardId, ...there.map((x) => x.key));
  for (const x of waits) outbox.settle(cardId, x.key);
  there.push(...waits);
  const rest = list.filter((x) => !there.includes(x) && still(x));
  return {
    there,
    cut: rest.filter((x) => !x.held && !x.done && itsPageIsGone(cardId, x.key)),
    bare: rest.filter((x) => x.held?.act && noFiles(x) && itsPageIsGone(cardId, x.key)),
  };
}
