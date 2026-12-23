// Iteración 16: the owner orders his threads (docs/ref-api.md). Fijados is always in his order; a folder is in
// Prioridad (Forge's rule) or Manual (his order). Dragging a row, Alt+↑/↓ on a focused row and "Mover al principio" in its ⋯ all
// end here: the order shows at once (optimistic) and the server's next state confirms it. Dragging inside a folder in
// Prioridad switches that folder to Manual, with "Deshacer".
import { useSyncExternalStore } from 'react';
import { api } from '../api';
import { m } from '../messages';
import type { Card, Lists, ListMode, Place } from '../types';
import type { ToastAction } from '../store';
import { act, forgetPatch, noAnswer, patchCard, quiet, wasDone } from './actions';

type Toast = (text: string, action?: ToastAction) => void;

/** Where each row shows now (written by the list on every render): its list, its neighbours, that list's order. */
export interface RowPlace {
  list: string;
  mode: ListMode | 'pinned';
  prev: string | null;
  next: string | null;
  index: number;
}
export const rowPlaces = new Map<string, RowPlace>();
/** Every live row of a list in the order it shows (also the rows behind "Mostrar N más"). */
export const listShown = new Map<string, string[]>();

/** The order shown while the server answers: list → ids; and folders shown in Manual already. */
const orders = new Map<string, string[]>();
const modes = new Map<string, ListMode>();
let version = 0;
const listeners = new Set<() => void>();
const bump = () => {
  version++;
  for (const fn of listeners) fn();
};
export function useListOverrides(): number {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => version,
  );
}
export const orderOverride = (list: string) => orders.get(list);
export const modeOverride = (list: string) => modes.get(list);
/** Overrides the server answered for: they stay until its next state frame shows them (no flash of the old order). */
const answered = new Set<string>();
const answeredModes = new Set<string>();
export function settleOverrides() {
  if (!answered.size && !answeredModes.size) return;
  for (const l of answered) orders.delete(l);
  for (const l of answeredModes) modes.delete(l);
  answered.clear();
  answeredModes.clear();
  bump();
}

const listOf = (c: Card) => (c.pinned ? 'pinned' : c.board);
/** The server's order of a list has the thread where he put it, among the ones both know. */
function sameOrder(lists: Lists | undefined, list: string, ids: string[], id: string): boolean {
  const now = (list === 'pinned' ? lists?.pinned : lists?.folders[list]?.ids) ?? [];
  return now.includes(id) && now.filter((x) => ids.includes(x)).join() === ids.filter((x) => now.includes(x)).join();
}
const failed = (err: unknown, toast: Toast) => void (quiet(err) || toast(noAnswer(err) ? m.forge.order.unknown : m.forge.order.failed));

/** Puts a thread at a place in a list: Fijados (pins it), or its folder (unpins it, the folder becomes Manual). */
export async function placeThread(c: Card, place: Place & { list: string }, toast: Toast, upsert: (card: Card) => void): Promise<boolean> {
  act(c.id);
  const shown = listShown.get(place.list) ?? [];
  const ids = shown.filter((id) => id !== c.id);
  const at = place.before ? ids.indexOf(place.before) : place.after ? ids.indexOf(place.after) + 1 : place.position === 'top' ? 0 : ids.length;
  ids.splice(at < 0 ? ids.length : at, 0, c.id);
  const fromList = listOf(c);
  if (fromList !== place.list) forgetPatch(c.id, 'pinned');
  const wasPriority = place.list !== 'pinned' && (rowPlaces.get(c.id)?.mode ?? 'priority') === 'priority' && fromList === place.list;
  orders.set(place.list, ids);
  if (place.list !== 'pinned') modes.set(place.list, 'manual');
  bump();
  const kept = () => {
    answered.add(place.list);
    if (place.list !== 'pinned') answeredModes.add(place.list);
    // a frame that came before this answer already showed it: then the next tick is enough
    window.setTimeout(settleOverrides, 1500);
    return true;
  };
  try {
    const out = await api.place(c.id, { ...place, shown: shown.filter((id) => id !== c.id || fromList === place.list) });
    if (out && typeof out === 'object' && 'id' in out) upsert(out);
    if (fromList !== place.list) toast(place.list === 'pinned' ? m.forge.pinned1 : m.forge.unpinned);
    else if (wasPriority) toast(m.forge.order.nowManual, { label: m.forge.order.undo, run: () => void setFolderMode(place.list, 'priority', toast) });
    return kept();
  } catch (err) {
    if (await wasDone(err, c.id, (x, state) => !!x && listOf(x) === place.list && sameOrder(state.lists, place.list, ids, c.id), upsert)) return kept();
    failed(err, toast);
    orders.delete(place.list);
    modes.delete(place.list);
    bump();
    return false;
  }
}

/** A drop in a list: in Fijados it pins the thread there; from Fijados into its folder it unpins it (in place when the
 * folder is Manual; a folder in Prioridad places it by its rule); inside a folder it orders it. */
export function dropThread(c: Card, place: Place & { list: string }, toast: Toast, upsert: (card: Card) => void) {
  const fromList = listOf(c);
  if (fromList === 'pinned' && place.list !== 'pinned' && (modeOverride(place.list) ?? folderMode(place.list)) !== 'manual') {
    return patchCard(c, { pinned: false }, toast, upsert, m.forge.unpinned);
  }
  return placeThread(c, place, toast, upsert);
}

/** One step with the keyboard (up, down), or the ⋯ menu's top of its list. */
export function moveThread(c: Card, step: 'up' | 'down' | 'top', toast: Toast, upsert: (card: Card) => void) {
  const at = rowPlaces.get(c.id);
  if (!at) return;
  if (step === 'top') {
    if (at.index > 0) void placeThread(c, { list: at.list, position: 'top' }, toast, upsert);
  } else if (step === 'up' && at.prev) void placeThread(c, { list: at.list, before: at.prev }, toast, upsert);
  else if (step === 'down' && at.next) void placeThread(c, { list: at.list, after: at.next }, toast, upsert);
}

/** Each folder's mode as the server last said (written by the list). */
const folderModes = new Map<string, ListMode>();
export const folderMode = (list: string): ListMode => folderModes.get(list) ?? 'priority';
export function noteFolderModes(next: Record<string, { mode: ListMode }> | undefined) {
  folderModes.clear();
  for (const [id, f] of Object.entries(next ?? {})) folderModes.set(id, f.mode);
}

/** Prioridad or Manual for one folder; Manual starts from the order the owner sees now. */
export async function setFolderMode(list: string, mode: ListMode, toast: Toast): Promise<boolean> {
  modes.set(list, mode);
  bump();
  const kept = () => {
    answeredModes.add(list);
    window.setTimeout(settleOverrides, 1500);
    return true;
  };
  try {
    await api.listMode(list, mode, mode === 'manual' ? listShown.get(list) : undefined);
    return kept();
  } catch (err) {
    if (await wasDone(err, '', (_, state) => state.lists?.folders[list]?.mode === mode)) return kept();
    failed(err, toast);
    modes.delete(list);
    bump();
    return false;
  }
}
