// What the owner does to a thread (docs/ref-api.md, iteración 10 "end", "delete", "reopen"; iteración 15 "pinned",
// "name"; thread life: "unread", "restore", GET /api/deleted). Every action shows at once (optimistic) and goes back,
// saying why, only if the server refused it.
import { useSyncExternalStore } from 'react';
import { api, ApiError } from '../api';
import { outbox } from '../chat/outbox';
import { cannotStart, cardName } from '../format';
import { m } from '../messages';
import { go, href, type ToastAction } from '../store';
import type { Card, DeletedThread, State } from '../types';

type Toast = (text: string, action?: ToastAction) => void;
type Upsert = (card: Card) => void;

/** How long what he did still shows after the server took it: a state frame read just before it cannot undo it. */
const HOLD_MS = 5000;
const DAY = 86400000;
const KEPT_DAYS = 30;

/** Threads he just put somewhere else himself, and when: each goes there at once, also while the list is held still, and
 * once (`spent`). What happens to it after that waits like everything else. */
const ACT_MS = 2000;
const acted = new Map<string, number>();
export const act = (id: string) => void acted.set(id, Date.now());
const justActed = (id: string) => Date.now() - (acted.get(id) ?? 0) < ACT_MS;
export const actedNow = () => [...acted.keys()].filter(justActed);
export const spent = (id: string) => void acted.delete(id);

/** Threads the owner just archived (shown archived at once) or deleted (gone at once). */
const archiving = new Set<string>();
const gone = new Set<string>();
/** Pin, name and unread mark the owner just set, by card and field; `n` says which action set it. */
type Patch = { pinned?: boolean; name?: string | null; dot?: true; markedUnread?: true };
const patched = new Map<string, Map<keyof Patch, { value: unknown; n: number }>>();
let actions = 0;
let version = 0;
const listeners = new Set<() => void>();
function bump() {
  version++;
  for (const fn of listeners) fn();
}
/** Re-renders on every optimistic change. */
export function useMoves(): number {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => version,
  );
}
export const isGone = (id: string) => gone.has(id);
export const isArchiving = (id: string) => archiving.has(id);
/** The card with what the owner just changed on it (pinned, name, unread) until the server catches up. */
export function withPatch(c: Card): Card {
  const fields = patched.get(c.id);
  if (!fields) return c;
  const news = [...fields].filter(([k, f]) => f.value !== c[k]);
  if (!news.length) return c;
  // (a name he gives is his: it changes at once, never with the cross-fade of a name the server gave)
  return { ...c, ...Object.fromEntries(news.map(([k, f]) => [k, f.value])), ...(fields.has('name') ? { nameSource: 'owner' as const } : {}) };
}
function show(id: string, patch: Patch): number {
  const n = ++actions;
  if ('pinned' in patch) act(id);
  const fields = patched.get(id) ?? new Map<keyof Patch, { value: unknown; n: number }>();
  for (const [k, value] of Object.entries(patch)) fields.set(k as keyof Patch, { value, n });
  patched.set(id, fields);
  bump();
  return n;
}
/** Drops what action `n` showed (a later one on the same field stays). */
function unshow(id: string, n: number) {
  const fields = patched.get(id);
  if (!fields) return;
  for (const [k, f] of fields) if (f.n === n) fields.delete(k);
  if (!fields.size) patched.delete(id);
  bump();
}
/** Something else decides that field now (a drag that pins or unpins, opening an unread thread). */
export function forgetPatch(id: string, ...fields: (keyof Patch)[]) {
  const shown = patched.get(id);
  if (shown && fields.filter((k) => shown.delete(k)).length) bump();
}

export const quiet = (err: unknown) => err instanceof ApiError && err.status === 401;
/** The server stopped a live thread and could not save it yet: it is done, and the state shows it. */
const NOT_SAVED = 'stopped, but not saved yet';
/** No answer came (the connection dropped, or what is in between gave up; 520 to 524 are Cloudflare's), or one that does
 * not say how it ends: the server may have done it. */
export const noAnswer = (err: unknown) => !(err instanceof ApiError) || (err.status === 503 && err.reason === NOT_SAVED) || [0, 502, 504, 520, 521, 522, 523, 524].includes(err.status);
/** How long the next states may take to show it. */
const CONFIRM_MS = 6000;
const nextState = new Set<() => void>();
/**
 * An action that got no answer: whether the state shows it (`shows`, with its card as it is now). It is read at once and
 * with every change until then, so one the server was still doing counts too. False: a refusal, or nothing shows it.
 */
export async function wasDone(err: unknown, id: string, shows: (card: Card | undefined, state: State) => boolean, upsert?: Upsert): Promise<boolean> {
  if (!noAnswer(err)) return false;
  for (const end = Date.now() + CONFIRM_MS; ; ) {
    const state = await api.state().catch(() => null);
    const card = state?.cards.find((c) => c.id === id);
    if (state && shows(card, state)) {
      if (card) upsert?.(card);
      return true;
    }
    if (Date.now() >= end) return false;
    await new Promise<void>((done) => {
      const go = () => (window.clearTimeout(timer), nextState.delete(go), done());
      const timer = window.setTimeout(go, 1000);
      nextState.add(go);
    });
  }
}
/** Says what did not happen (`what`: "No se borró «X»") and why, in plain words; without an answer, that nobody knows. */
function refused(err: unknown, toast: Toast, what: string, name: string) {
  if (quiet(err)) return;
  const why = m.forge.notDone.why;
  if (noAnswer(err)) return toast(m.forge.notDone.unknown(name));
  const { status, reason } = err as ApiError;
  if (reason === 'has open questions') return toast(m.dropNo.questions);
  if (reason === 'cannot archive') return toast(m.dropNo.customer);
  toast(`${what}: ${reason === 'conversation gone' ? why.lost : status === 404 ? why.gone : status === 409 ? why.changed : status === 400 ? why.invalid : why.server}.`);
}

const isWorking = (err: unknown) => err instanceof ApiError && err.status === 409 && err.reason === 'working';

/** The open thread gives way to home at once; what it returns opens it again, unless he already went elsewhere. */
function leave(id: string): () => void {
  if (window.location.hash !== href.card(id)) return () => {};
  go(href.home);
  return () => window.location.hash === href.home && go(href.card(id));
}

/** Cerrar: ends the session and archives the card. A server without /end still has /close. */
async function endCall(c: Card, force: boolean) {
  try {
    return await api.end(c, force);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404 && err.reason === 'not found') return api.close(c);
    throw err;
  }
}

/** Archivar: one that works asks first (it stops the session). */
export function archiveCard(c: Card, toast: Toast, upsert: Upsert, back?: () => void) {
  if (c.workActive) askThread({ card: c, action: 'end', back });
  else void endCard(c, toast, upsert);
}

/** Archives now. A session that started working meanwhile asks the working question. */
export async function endCard(c: Card, toast: Toast, upsert: Upsert, force = false): Promise<void> {
  const back = leave(c.id);
  // (what he archives or deletes keeps its place, dimmed, while he points at the list)
  acted.delete(c.id);
  archiving.add(c.id);
  bump();
  const kept = () => void window.setTimeout(() => archiving.delete(c.id) && bump(), HOLD_MS);
  try {
    const out = await endCall(c, force);
    if (out && typeof out === 'object' && 'id' in out) upsert(out);
    toast(cannotStart({ ...c, session: null }) ? m.forge.archivedOnly : m.forge.archived);
    kept();
  } catch (err) {
    if (await wasDone(err, c.id, (x) => !!x?.closedAt, upsert)) return kept();
    archiving.delete(c.id);
    bump();
    back();
    if (!force && isWorking(err)) askThread({ card: c, action: 'end' });
    else refused(err, toast, m.forge.notDone.archive(cardName(c)), cardName(c));
  }
}

// ---------- deleted threads (docs/ref-api.md, "Thread life"): 30 days to bring one back ----------
/** What the server said last, and what he deleted here that its list may not have yet. */
let listed: DeletedThread[] = [];
const added = new Map<string, DeletedThread>();
/** Threads on their way back, shown asleep in their folder until the server's own card is there. */
const restoring = new Map<string, Card>();
/** The ones he restored in this page: they show in their folder even where "Mostrar N más" would hide them. */
export const broughtBack = new Set<string>();
let reads = 0;
const FIRST_PAUSE_MS = 1000;
const LONGEST_PAUSE_MS = 60000;
let reading = false;
let again = false;
let mayNot = false;
let pause = 0;
let retry: number | undefined;
let known: Set<string> | null = null;

/** Every deleted thread he can still bring back, newest first. */
export function deletedThreads(): DeletedThread[] {
  const now = Date.now();
  const mine = [...added.values()].filter((x) => !listed.some((y) => y.id === x.id));
  return [...mine, ...listed].filter((x) => !restoring.has(x.id) && Date.parse(x.purgeAt) > now).sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt));
}
/** One read at a time: what changes meanwhile is read once after it. When a read fails it is tried again by itself, after
 * a pause that grows each time; where he may not read it (403) it is not asked again. */
async function readDeleted() {
  if (mayNot) return;
  if (reading || retry) return void (again = true);
  reading = true;
  again = false;
  const n = reads;
  const items = await api.deleted().then((r) => r.items, (err) => void (mayNot = err instanceof ApiError && err.status === 403));
  reading = false;
  if (!items) {
    pause = Math.min(pause * 2 || FIRST_PAUSE_MS, LONGEST_PAUSE_MS);
    if (!mayNot) retry = window.setTimeout(() => ((retry = undefined), void readDeleted()), pause);
    return;
  }
  pause = 0;
  // (an answer from before the last restore says nothing new)
  if (n === reads) {
    listed = items;
    // (the files that waited to be sent to them would hold a new build for good)
    for (const x of items) if (!restoring.has(x.id)) outbox.letFilesGo(x.id);
    for (const x of items) added.delete(x.id);
    bump();
  } else again = true;
  if (again) void readDeleted();
}
/** Each state's cards: one that left, or a deleted one that is back (from any device), reads the deleted list again. */
export function noteThreads(cards: Card[]) {
  const now = new Set(cards.map((c) => c.id));
  const left = !known || [...known].some((id) => !now.has(id));
  known = now;
  for (const go of [...nextState]) go();
  if (left || listed.some((x) => now.has(x.id) && !gone.has(x.id))) void readDeleted();
}
/** The cards with the threads on their way back among them. */
export function withRestoring(cards: Card[]): Card[] {
  const back = [...restoring.values()].filter((r) => !cards.some((c) => c.id === r.id));
  return back.length ? [...cards, ...back] : cards;
}
/** A deleted thread as it comes back: at rest and asleep, or archived if it was. */
function asleep(x: DeletedThread, was?: Card): Card {
  const blank: Card = { id: x.id, pinned: false, name: x.name, workingSince: null, kind: 'session', session: null, board: x.board, column: 0, title: x.id, work: '', touches: [], crosses: [], requestedBy: null, agent: x.agent, model: null, account: null, agentState: 'gone', background: 0, need: null, needReason: '', questions: [], thread: [], awaitingReply: false, activityAt: null, size: null, updatedAt: x.deletedAt };
  return { ...(was ?? blank), session: null, sessionId: undefined, agentState: 'gone', workActive: false, activity: { state: 'none' }, turn: 'rest', why: null, line: '', dot: false, asleep: true, canWake: false, questions: [], waiting: [], closedAt: x.wasArchived ? (was?.closedAt ?? x.deletedAt) : null, conversationKept: x.conversationKept };
}

/**
 * Borrar, after its one question (which says it stops the session, so `force` always goes): the thread leaves the
 * lists, the server keeps it 30 days, and the toast offers Restaurar.
 */
export async function deleteCard(c: Card, toast: Toast, upsert: Upsert): Promise<void> {
  const back = leave(c.id);
  acted.delete(c.id);
  const at = Date.now();
  const item: DeletedThread = { id: c.id, name: cardName(c), board: c.board, agent: c.agent, deletedAt: new Date(at).toISOString(), purgeAt: new Date(at + KEPT_DAYS * DAY).toISOString(), wasArchived: !!c.closedAt, conversationKept: c.conversationKept !== false };
  gone.add(c.id);
  added.set(c.id, item);
  bump();
  const kept = () => {
    outbox.letFilesGo(c.id);
    window.setTimeout(() => gone.delete(c.id) && bump(), HOLD_MS);
    void readDeleted();
  };
  try {
    await api.remove(c, true);
    toast(m.deleted, { label: m.forge.restore, run: () => void restoreCard(item, toast, upsert, c) });
    kept();
  } catch (err) {
    if (await wasDone(err, c.id, (x) => !x)) return kept();
    gone.delete(c.id);
    added.delete(c.id);
    bump();
    back();
    refused(err, toast, m.forge.notDone.remove(cardName(c)), cardName(c));
  }
}

/** Restaurar: back in its folder at once, asleep (the agent is not started). `was`: its card, when it was deleted here. */
export async function restoreCard(x: DeletedThread, toast: Toast, upsert: Upsert, was?: Card): Promise<void> {
  if (restoring.has(x.id)) return;
  act(x.id);
  broughtBack.add(x.id);
  const hidden = gone.delete(x.id);
  restoring.set(x.id, asleep(x, was));
  reads++;
  bump();
  const kept = () => {
    listed = listed.filter((y) => y.id !== x.id);
    added.delete(x.id);
    window.setTimeout(() => restoring.delete(x.id) && bump(), HOLD_MS);
  };
  try {
    const out = await api.restore(x.id);
    if (out && typeof out === 'object' && 'id' in out) upsert(out);
    // (it is back either way; when another session has its name, it says what to do about it)
    toast((out && cannotStart(out)) || m.forge.restored);
    kept();
  } catch (err) {
    if (await wasDone(err, x.id, (c) => !!c, upsert)) kept();
    else {
      restoring.delete(x.id);
      broughtBack.delete(x.id);
      if (hidden) gone.add(x.id);
      if (err instanceof ApiError && err.status === 404) added.delete(x.id);
      bump();
      refused(err, toast, m.forge.notDone.restore(x.name), x.name);
    }
  }
  void readDeleted();
}

/** The cards the owner named in this tab (P04: a new session's provisional title never overwrites his name). */
export const ownerNamed = new Set<string>();
/** Fijar / Quitar de fijados and the owner's own name (`null` clears it): shown at once, back on a refusal. */
export async function patchCard(c: Card, patch: { pinned?: boolean; name?: string | null }, toast: Toast, upsert: Upsert, done?: string): Promise<boolean> {
  if ('name' in patch) ownerNamed.add(c.id);
  const n = show(c.id, patch);
  const kept = () => (window.setTimeout(() => unshow(c.id, n), HOLD_MS), true);
  try {
    const out = await api.patchCard(c.id, patch);
    if (out && typeof out === 'object' && 'id' in out) upsert(out);
    if (done) toast(done);
    return kept();
  } catch (err) {
    const shows = (x: Card | undefined) => !!x && (!('pinned' in patch) || !!x.pinned === patch.pinned) && (!('name' in patch) || (patch.name ? x.name === patch.name : !x.name || x.nameSource !== 'owner'));
    if (await wasDone(err, c.id, shows, upsert)) return kept();
    unshow(c.id, n);
    const not = m.forge.notDone;
    refused(err, toast, ('name' in patch ? not.rename : patch.pinned ? not.pin : not.unpin)(cardName(c)), cardName(c));
    return false;
  }
}

/** Threads he marked unread while they were open: looking at them on is not opening them again. */
export const leftUnread = new Set<string>();
/** Marcar como no leída: its dot stays until he opens it. It asks nothing of him, so nothing counts it. */
export async function markUnread(c: Card, toast: Toast): Promise<void> {
  leftUnread.add(c.id);
  const n = show(c.id, { dot: true, markedUnread: true });
  const kept = () => void window.setTimeout(() => unshow(c.id, n), HOLD_MS);
  try {
    await api.unread(c.id);
    kept();
  } catch (err) {
    if (await wasDone(err, c.id, (x) => !!x?.markedUnread)) return kept();
    leftUnread.delete(c.id);
    unshow(c.id, n);
    refused(err, toast, m.forge.notDone.unread(cardName(c)), cardName(c));
  }
}

/**
 * The question before Borrar (always) and before Archivar a session that works. Forge asks it once, from App
 * (ThreadConfirm), so it stays when the row moves in the list, or left it optimistically and came back on 409.
 */
export interface ThreadAsk {
  card: Card;
  action: 'delete' | 'end';
  /** Gives the focus back on Cancelar. */
  back?: () => void;
}
let threadAsk: ThreadAsk | null = null;
export function askThread(ask: ThreadAsk | null) {
  threadAsk = ask;
  bump();
}
export function useThreadAsk(): ThreadAsk | null {
  useMoves();
  return threadAsk;
}

/** Reabrir an archived card: the server resumes its session. */
export async function reopenCard(c: Card, toast: Toast, upsert: Upsert): Promise<boolean> {
  const kept = (out: unknown) => {
    // (nothing showed until now: this is when it goes to its folder)
    act(c.id);
    archiving.delete(c.id);
    if (out && typeof out === 'object' && 'id' in out) upsert(out as Card);
    bump();
  };
  try {
    kept(await api.reopen(c.id));
    toast(m.reopened);
    return true;
  } catch (err) {
    if (await wasDone(err, c.id, (x) => !!x && !x.closedAt, kept)) return true;
    refused(err, toast, m.forge.notDone.reopen(cardName(c)), cardName(c));
    return false;
  }
}

/** Despertar from a menu: the board starts the session again with its saved conversation. */
export async function wakeCard(c: Card, toast: Toast, upsert: Upsert): Promise<boolean> {
  try {
    const out = await api.wake(c.id);
    if (out && typeof out === 'object' && 'id' in out) upsert(out);
    toast(m.forge.waking);
    return true;
  } catch (err) {
    if (quiet(err)) return false;
    if (noAnswer(err)) {
      const woke = await wasDone(err, c.id, (x) => !!x?.session, upsert);
      if (!woke) refused(err, toast, '', cardName(c));
      return woke;
    }
    const status = (err as ApiError).status;
    toast((err as ApiError).reason === 'conversation gone' ? m.forge.conversationLost : status === 409 ? m.wakeRunning : status === 404 ? m.wakeCannot : m.actionFailed);
    return false;
  }
}
