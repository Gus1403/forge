// Iteration 10: what the owner does to a card from the board (docs/ref-api.md, "move", "order", "end", "delete").
// Every action shows at once (optimistic) and comes back only if the server refused it.
import { useSyncExternalStore } from 'react';
import { api, ApiError } from '../api';
import { dropRefusal, groupOfCard, type DropNo } from '../format';
import { m } from '../messages';
import type { Board, Card, Group } from '../types';

type Toast = (text: string) => void;

/** Where a card shows while the server has not answered: its column (group) and the card it goes before. */
interface Pending {
  board: string;
  group: Group;
  before: string | null;
}
const pending = new Map<string, Pending>();
const gone = new Set<string>();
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

/**
 * The board's columns with what the owner just did applied: a moved card already in its new column and place, a
 * deleted one already gone. `cards` keep the server's order (it is the display order per column).
 */
export function placeCards(cards: Card[], board: Board): Card[][] {
  const groups = board.groups ?? [];
  const colOf = (c: Card) => {
    const g = groupOfCard(c, board);
    return g ? groups.indexOf(g) : c.column;
  };
  const columns = board.columns.map((_, i) => cards.filter((c) => !gone.has(c.id) && !pending.has(c.id) && colOf(c) === i));
  for (const c of cards) {
    const p = pending.get(c.id);
    if (!p || gone.has(c.id) || p.board !== board.id) continue;
    const col = columns[groups.indexOf(p.group)];
    if (!col) continue;
    const at = p.before ? col.findIndex((x) => x.id === p.before) : -1;
    col.splice(at < 0 ? col.length : at, 0, c);
  }
  return columns;
}

const quiet = (err: unknown) => err instanceof ApiError && err.status === 401;
/** The server's short reason, in the owner's words. */
const REASONS: Record<string, DropNo> = {
  'has open questions': 'questions',
  'only the session decides it is working': 'working',
  'cannot archive': 'customer',
};
function refused(err: unknown, toast: Toast) {
  if (quiet(err)) return;
  const no = err instanceof ApiError && err.status === 409 ? REASONS[err.reason] : undefined;
  toast(no ? m.dropNo[no] : m.actionFailed);
}

const isWorking = (err: unknown) => err instanceof ApiError && err.status === 409 && err.reason === 'working';

/** `quiet`: a refusal the caller answers itself (no toast). */
async function run(id: string, place: Pending | null, call: () => Promise<unknown>, toast: Toast, done?: string, quiet?: (err: unknown) => boolean): Promise<boolean> {
  if (place) {
    pending.set(id, place);
    bump();
  }
  try {
    await call();
    if (done) toast(done);
    // the server sends the new board before it answers; a moment later the optimistic place is no longer needed
    if (place) window.setTimeout(() => pending.get(id) === place && pending.delete(id) && bump(), 800);
    return true;
  } catch (err) {
    if (place && pending.get(id) === place) {
      pending.delete(id);
      bump();
    }
    if (!quiet?.(err)) refused(err, toast);
    return false;
  }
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

/**
 * Drops a card in a column (group), before another card of it (null = last). The same column reorders; another one
 * does that column's action. Refused moves only say why. `force`: the owner confirmed closing a working session.
 */
export function moveCard(c: Card, board: Board, to: Group, before: string | null, toast: Toast, force = false, done?: () => void): Promise<boolean> {
  const no = dropRefusal(c, board, to);
  if (no) {
    toast(m.dropNo[no]);
    return Promise.resolve(false);
  }
  const place = { board: board.id, group: to, before: before === c.id ? null : before };
  if (to === groupOfCard(c, board)) return run(c.id, place, () => api.order(c.id, place.before), toast);
  if (to === 'archived' && c.kind === 'session' && force) return run(c.id, place, () => endCall(c, true), toast, m.ended);
  // a session that started working meanwhile: the server refuses, the board asks the working question
  const working = (err: unknown) => to === 'archived' && isWorking(err) && (askWorking({ card: c, action: 'end', board, before: place.before, done }), true);
  return run(c.id, place, () => api.move(c, to as 'rest' | 'archived' | 'working', place.before), toast, undefined, working);
}

/** Cerrar from the ⋯ menu. A session that started working meanwhile asks the working question (`done` after it). */
export function endCard(c: Card, board: Board | undefined, toast: Toast, force = false, done?: () => void): Promise<boolean> {
  const place = board?.groups?.includes('archived') ? { board: board.id, group: 'archived' as Group, before: null } : null;
  const working = (err: unknown) => !force && isWorking(err) && (askWorking({ card: c, action: 'end', board, done }), true);
  return run(c.id, place, () => endCall(c, force), toast, m.ended, working);
}

/**
 * Borrar: the card leaves the board for good (its transcript stays on disk). `force` only after the owner confirmed
 * stopping a working session; without it a session that works answers 409 `working` and this returns 'working' (no
 * toast), so the menu can ask that question instead.
 */
export async function deleteCard(c: Card, toast: Toast, force = false): Promise<boolean | 'working'> {
  gone.add(c.id);
  bump();
  try {
    await api.remove(c, force);
    toast(m.deleted);
    window.setTimeout(() => gone.delete(c.id) && bump(), 800);
    return true;
  } catch (err) {
    gone.delete(c.id);
    bump();
    if (!force && isWorking(err)) return 'working';
    refused(err, toast);
    return false;
  }
}

/**
 * Borrar or Cerrar of a session that works asks its own question (it stops the session). The board asks it once, from
 * App (WorkingConfirm), so it is still asked when the card's tile left the board optimistically and came back on 409.
 */
export interface WorkingAsk {
  card: Card;
  action: 'delete' | 'end';
  /** Cerrar: the board it is archived on, and where in Archivadas when it was dropped there. */
  board?: Board;
  before?: string | null;
  /** After the card was removed (the open card goes on to the next one). */
  done?: () => void;
  /** Where the focus goes back on Cancelar. */
  back?: HTMLElement | null;
}
let workingAsk: WorkingAsk | null = null;
export function askWorking(ask: WorkingAsk | null) {
  workingAsk = ask;
  bump();
}
export function useWorkingAsk(): WorkingAsk | null {
  useMoves();
  return workingAsk;
}

/** Reabrir an archived card: the server resumes its session. */
export async function reopenCard(c: Card, toast: Toast, upsert: (c: Card) => void): Promise<boolean> {
  try {
    const out = await api.reopen(c.id);
    if (out && typeof out === 'object' && 'id' in out) upsert(out);
    return true;
  } catch (err) {
    refused(err, toast);
    return false;
  }
}
