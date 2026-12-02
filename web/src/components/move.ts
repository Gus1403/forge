// Moving a thread to another machine (docs/ref-api.md "Multiple hosts"): asked once, then POST /move, which answers when
// it is over. Meanwhile the step is read from the board itself (the thread went to sleep, its copy exists on the other
// machine): nothing here is a timer that pretends. If the answer is lost (a proxy cut a long copy) the board says how it
// ended. "Mover todo" is one POST for a whole machine, with one row per thread.
import { useSyncExternalStore } from 'react';
import { api, ApiError } from '../api';
import { draft } from '../chat/Composer';
import { cardName, isArchived } from '../format';
import { withPatch } from './actions';
import { hostLabel, hostOf } from '../hosts';
import { m } from '../messages';
import { go, href, type ToastAction } from '../store';
import type { Board, Card, Host, MoveAllRow } from '../types';

type Toast = (text: string, action?: ToastAction) => void;
export const STEPS = ['sleeping', 'copying', 'waking'] as const;
export type Step = (typeof STEPS)[number];

export interface Move {
  id: string;
  name: string;
  from: string;
  to: string;
  newId: string;
  step: Step;
  state: 'running' | 'done' | 'failed';
  /** Why it did not move, in the owner's words. */
  why: string;
  /** The answer was cut: the board says how it ended. */
  lost: boolean;
  /** It was already asleep when it was asked. */
  wasDown: boolean;
  sawDown: boolean;
  /** The dialog shows it (else it goes on in the background and its thread's header says so). */
  shown: boolean;
}
export interface MoveAsk {
  card: Card;
  to: Host;
  back?: HTMLElement | null;
}
export interface BulkRow {
  id: string;
  name: string;
  state: 'waiting' | 'moving' | 'moved' | 'stayed';
  step: Step | null;
  newId: string | null;
  /** It was not asked to move: "Mover todo" leaves archived threads where they are. */
  archived: boolean;
  why: string;
  /** The server's own words, for the technical reader. */
  detail: string;
}
interface Bulk {
  from: string;
  to: string;
  start: { id: string; name: string; wasDown: boolean; archived: boolean }[];
  state: 'running' | 'lost' | 'done';
  results: Map<string, MoveAllRow>;
}

let ask: MoveAsk | null = null;
const moves = new Map<string, Move>();
const bulks = new Map<string, Bulk>();
let cards: Card[] = [];
let version = 0;
const listeners = new Set<() => void>();
const bump = () => {
  version++;
  for (const fn of listeners) fn();
};
export const useMoveVersion = () =>
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => version,
  );

/** What the server refuses a move for, as the board already shows it (`sleepForMove`); null: it can move now. */
export function notIdle(c: Card): 'working' | 'background' | 'question' | null {
  if ((c.activity && c.activity.state !== 'none' && c.activity.state !== 'background') || c.workActive || c.agentState === 'busy') return 'working';
  if ((c.questionsOpen ?? 0) > 0 || c.agentState === 'waiting') return 'question';
  if (c.activity?.state === 'background' || c.background > 0) return 'background';
  return null;
}
/** A session that can go to another machine. */
export const movable = (c: Card) => c.kind === 'session' && !c.movedTo;
const down = (c: Card) => !c.session || !!c.asleep;

/** The server's reason in the owner's words. */
function whyOf(reason: string, c: Card | undefined): string {
  const w = m.forge.hosts.why;
  if (reason === 'archived') return w.archived;
  if (reason === 'agent working') return w[(c && notIdle(c)) ?? 'working'];
  if (reason === 'target path exists with different content') return w.path;
  if (/^native (session|transcript) unavailable$/.test(reason)) return w.saved;
  if (reason === 'already on host') return w.already;
  if (reason === 'session exists') return w.exists;
  if (reason === 'invalid host' || /^(fetch failed|host returned)/.test(reason)) return w.host;
  return w.other;
}
/** A refusal carries the server's reason; without one (a cut connection, a proxy's own page) how it ended is unknown. */
const answerLost = (err: unknown) => !(err instanceof ApiError) || !err.reason;

// ---------- one thread ----------
export function askMove(next: MoveAsk | null) {
  const back = next ? null : ask?.back;
  ask = next;
  bump();
  back?.focus();
}
export function useMoveAsk(): MoveAsk | null {
  useMoveVersion();
  return ask;
}
export function useShownMove(): Move | null {
  useMoveVersion();
  return [...moves.values()].find((x) => x.shown) ?? null;
}
/** Closing the dialog: a running move goes on in the background, a finished one is forgotten. */
export function closeMove(id: string) {
  const mv = moves.get(id);
  if (!mv) return;
  if (mv.state === 'running') mv.shown = false;
  else moves.delete(id);
  bump();
}

const LOST_UNSEEN_MS = 30000;
/** The longest copy the server allows before it gives up. */
const LOST_MS = 12 * 60000;

export async function startMove(card: Card, to: Host, toast: Toast, upsert: (c: Card) => void): Promise<void> {
  if (moves.get(card.id)?.state === 'running') return;
  ask = null;
  // what it does now decides, not what it did when the question was asked
  const now = cards.find((c) => c.id === card.id) ?? card;
  const mv: Move = { id: card.id, name: cardName(withPatch(card)), from: hostOf(card), to: to.id, newId: `${card.id}-on-${to.id}`, step: down(now) ? 'copying' : 'sleeping', state: 'running', why: '', lost: false, wasDown: down(now), sawDown: false, shown: true };
  moves.set(card.id, mv);
  bump();
  try {
    const out = await api.moveCard(card.id, to.id);
    if (out?.card?.id) upsert(out.card);
    finish(mv, out?.newId ?? mv.newId, toast);
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      moves.delete(mv.id);
      return bump();
    }
    if (!answerLost(err)) return fail(mv, whyOf((err as ApiError).reason, cards.find((c) => c.id === mv.id)));
    mv.lost = true;
    lostToast = toast;
    settle(mv);
    bump();
    window.setTimeout(() => mv.state === 'running' && !mv.sawDown && !mv.wasDown && fail(mv, ''), LOST_UNSEEN_MS);
    window.setTimeout(() => mv.state === 'running' && fail(mv, ''), LOST_MS);
  }
}
let lostToast: Toast = () => undefined;

function finish(mv: Move, newId: string, toast: Toast) {
  if (mv.state !== 'running') return;
  mv.state = 'done';
  mv.newId = newId;
  // what he was writing in it goes with it
  const text = draft.get(mv.id);
  if (text && !draft.get(newId)) {
    draft.set(newId, text);
    draft.set(mv.id, '');
  }
  if (!mv.shown) {
    moves.delete(mv.id);
    toast(m.forge.hosts.done(hostLabel(mv.to)), { label: m.forge.hosts.open, run: () => go(href.card(newId)) });
  }
  follow?.(mv.id, newId);
  bump();
}
/** The thread on screen follows its move (set by the app, which knows which one is open). */
let follow: ((id: string, newId: string) => void) | null = null;
export const onMoved = (fn: typeof follow) => {
  follow = fn;
};
/** `why` empty: how it ended is unknown. A failure is always shown, also when it ran in the background. */
function fail(mv: Move, why: string) {
  if (mv.state !== 'running') return;
  mv.state = 'failed';
  mv.why = why ? m.forge.hosts.stays(why, hostLabel(mv.from)) : m.forge.hosts.unknown;
  mv.shown = true;
  bump();
}
/** Reads a running move's step from the board, and its end when the answer was lost. */
function settle(mv: Move) {
  if (mv.state !== 'running') return;
  const src = cards.find((c) => c.id === mv.id);
  const target = cards.some((c) => c.id === mv.newId);
  const asleep = !!src && down(src);
  if (asleep) mv.sawDown = true;
  const step: Step = target ? 'waking' : asleep ? 'copying' : mv.step;
  if (STEPS.indexOf(step) > STEPS.indexOf(mv.step)) mv.step = step;
  if (!mv.lost) return;
  if (src?.movedTo) finish(mv, src.movedTo.id, lostToast);
  // awake again with no copy over there: the server undid it
  else if (src && mv.sawDown && !mv.wasDown && !asleep && !target) fail(mv, m.forge.hosts.why.other);
}

/** The app hands over every board state: the steps and the lost answers are read from it. */
export function noteCards(next: Card[]) {
  cards = next;
  if (!moves.size && !bulks.size) return;
  for (const mv of moves.values()) settle(mv);
  for (const b of bulks.values()) if (b.state === 'lost' && rowsOf(b).every((r) => r.state === 'moved' || r.state === 'stayed')) b.state = 'done';
  bump();
}

/** Where a thread that moves now is going and its step, or null. */
export function useMoving(id: string): { label: string; step: Step } | null {
  useMoveVersion();
  const mv = moves.get(id);
  if (mv?.state === 'running') return { label: hostLabel(mv.to), step: mv.step };
  for (const b of bulks.values()) {
    if (b.state === 'done') continue;
    const row = b.start.find((r) => r.id === id) && rowsOf(b).find((r) => r.id === id);
    if (row && row.state === 'moving') return { label: hostLabel(b.to), step: row.step ?? 'copying' };
  }
  return null;
}

// ---------- a whole machine ----------
/** What "Mover todo" would move from a machine now (the server's own rule, `POST /api/hosts/:id/move-all`: every session
 * card of that machine that has not moved and is not archived), in the order it takes them; the archived ones stay. */
export function bulkOf(from: string, list: Card[], boards: Board[]): { go: Card[]; stay: Card[]; archived: Card[] } {
  const all = list.filter((c) => movable(c) && hostOf(c) === from);
  const filed = (c: Card) => isArchived(c, boards.find((b) => b.id === c.board));
  const open = all.filter((c) => !filed(c));
  return { go: open.filter((c) => !notIdle(c)), stay: open.filter((c) => notIdle(c)), archived: all.filter(filed) };
}
export async function startBulk(from: string, to: Host, list: Card[], boards: Board[], toast: Toast): Promise<void> {
  if (bulks.get(from)?.state === 'running') return;
  const { go: movers, stay, archived } = bulkOf(from, list, boards);
  const ids = new Set([...movers, ...stay].map((c) => c.id));
  const row = (c: Card, filed: boolean) => ({ id: c.id, name: cardName(c), wasDown: down(c), archived: filed });
  const b: Bulk = { from, to: to.id, start: [...list.filter((c) => ids.has(c.id)).map((c) => row(c, false)), ...archived.map((c) => row(c, true))], state: 'running', results: new Map() };
  bulks.set(from, b);
  bump();
  try {
    const out = await api.moveAll(from, to.id);
    b.results = new Map((out?.results ?? []).map((r) => [r.id, r]));
    // a thread that arrived after the list was made
    for (const r of b.results.values()) if (!b.start.some((x) => x.id === r.id)) b.start.push({ id: r.id, name: nameOf(r.id), wasDown: false, archived: !!r.skipped });
    b.state = 'done';
  } catch (err) {
    if (answerLost(err) && !(err instanceof ApiError && err.status === 401)) b.state = 'lost';
    else {
      bulks.delete(from);
      if (!(err instanceof ApiError && err.status === 401)) toast(m.forge.hosts.allFailed);
    }
  }
  bump();
}
const nameOf = (id: string) => {
  const c = cards.find((x) => x.id === id);
  return c ? cardName(c) : id;
};
function rowsOf(b: Bulk): BulkRow[] {
  const rows = b.start.map(({ id, name, wasDown, archived: before }): BulkRow | null => {
    const src = cards.find((c) => c.id === id);
    // also one he archives while the others move
    const archived = before || (!!src?.closedAt && !src.movedTo);
    const newId = `${id}-on-${b.to}`;
    const r = b.results.get(id);
    const row: BulkRow = { id, name, state: 'waiting', step: null, newId: null, archived: r ? !!r.skipped : archived, why: '', detail: '' };
    if (r?.ok || src?.movedTo) return { ...row, state: 'moved', newId: r?.result?.newId ?? src?.movedTo?.id ?? newId };
    if (r) return { ...row, state: 'stayed', why: whyOf(r.error ?? '', src), detail: r.error ?? '' };
    if (archived) return { ...row, state: 'stayed', why: m.forge.hosts.why.archived };
    // the server left it out
    if (b.state === 'done') return null;
    if (cards.some((c) => c.id === newId)) return { ...row, state: 'moving', step: 'waking' };
    if (src && !wasDown && down(src)) return { ...row, state: 'moving', step: 'copying' };
    const busy = src && notIdle(src);
    return busy ? { ...row, state: 'stayed', why: m.forge.hosts.why[busy] } : row;
  });
  return rows.filter((r): r is BulkRow => !!r);
}
/** A machine's running or finished "Mover todo", row by row. */
export function useBulk(from: string): { to: string; state: Bulk['state']; rows: BulkRow[] } | null {
  useMoveVersion();
  const b = bulks.get(from);
  return b ? { to: b.to, state: b.state, rows: rowsOf(b) } : null;
}
export function clearBulk(from: string) {
  bulks.delete(from);
  bump();
}
