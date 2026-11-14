// What the owner does to a thread (docs/ref-api.md, iteración 10 "end", "delete", "reopen"; iteración 15 "pinned",
// "name"). Every action shows at once (optimistic) and comes back only if the server refused it.
import { useSyncExternalStore } from 'react';
import { api, ApiError } from '../api';
import { m } from '../messages';
import type { Card } from '../types';

type Toast = (text: string) => void;

/** Threads the owner just archived (shown archived at once) or deleted (gone at once) while the server answers. */
const archiving = new Set<string>();
const gone = new Set<string>();
/** Pinned and names the owner just set, until the server's next state says the same. */
const patched = new Map<string, { pinned?: boolean; name?: string | null }>();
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
/** The card with what the owner just changed on it (pinned, name) until the server catches up. */
export function withPatch(c: Card): Card {
  const p = patched.get(c.id);
  if (!p) return c;
  if ((p.pinned === undefined || p.pinned === c.pinned) && (p.name === undefined || p.name === c.name)) return c;
  // (a name he gives is his: it changes at once, never with the cross-fade of a name the server gave)
  return { ...c, ...p, ...(p.name !== undefined ? { nameSource: 'owner' as const } : {}) };
}

const quiet = (err: unknown) => err instanceof ApiError && err.status === 401;
/** The server's short reason, in the owner's words. */
const REASONS: Record<string, string> = {
  'has open questions': m.dropNo.questions,
  'cannot archive': m.dropNo.customer,
};
function refused(err: unknown, toast: Toast) {
  if (quiet(err)) return;
  const no = err instanceof ApiError && err.status === 409 ? REASONS[err.reason] : undefined;
  toast(no ?? m.actionFailed);
}

const isWorking = (err: unknown) => err instanceof ApiError && err.status === 409 && err.reason === 'working';

/** Cerrar: ends the session and archives the card. A server without /end still has /close. */
async function endCall(c: Card, force: boolean) {
  try {
    return await api.end(c, force);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404 && err.reason === 'not found') return api.close(c);
    throw err;
  }
}

/** Archivar (the server's Cerrar). A session that started working meanwhile asks the working question (`done` after it). */
export async function endCard(c: Card, toast: Toast, force = false, done?: () => void): Promise<boolean> {
  archiving.add(c.id);
  bump();
  try {
    await endCall(c, force);
    toast(m.forge.archived);
    window.setTimeout(() => archiving.delete(c.id) && bump(), 800);
    return true;
  } catch (err) {
    archiving.delete(c.id);
    bump();
    if (!force && isWorking(err)) askWorking({ card: c, action: 'end', done });
    else refused(err, toast);
    return false;
  }
}

/**
 * Borrar: the card leaves Forge for good (its transcript stays on disk). `force` only after the owner confirmed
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

/** Fijar / Quitar de fijados and the owner's own name (`null` clears it): shown at once, back on a refusal. */
/** The cards the owner named in this tab (P04: a new session's provisional title never overwrites his name). */
export const ownerNamed = new Set<string>();
export async function patchCard(c: Card, patch: { pinned?: boolean; name?: string | null }, toast: Toast, upsert: (c: Card) => void, done?: string): Promise<boolean> {
  if ('name' in patch) ownerNamed.add(c.id);
  patched.set(c.id, { ...patched.get(c.id), ...patch });
  bump();
  try {
    const out = await api.patchCard(c.id, patch);
    if (out && typeof out === 'object' && 'id' in out) upsert(out);
    if (done) toast(done);
    return true;
  } catch (err) {
    if (!quiet(err)) toast(err instanceof ApiError && err.status === 400 ? m.saveFailed : m.actionFailed);
    return false;
  } finally {
    patched.delete(c.id);
    bump();
  }
}

/**
 * Borrar or Archivar of a session that works asks its own question (it stops the session). Forge asks it once, from
 * App (WorkingConfirm), so it is still asked when the row left the list optimistically and came back on 409.
 */
export interface WorkingAsk {
  card: Card;
  action: 'delete' | 'end';
  /** After the card was removed or archived. */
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
    toast(m.reopened);
    return true;
  } catch (err) {
    refused(err, toast);
    return false;
  }
}

/** Despertar from a menu: the board starts the session again with its saved conversation. */
export async function wakeCard(c: Card, toast: Toast, upsert: (c: Card) => void): Promise<boolean> {
  try {
    const out = await api.wake(c.id);
    if (out && typeof out === 'object' && 'id' in out) upsert(out);
    toast(m.forge.waking);
    return true;
  } catch (err) {
    if (quiet(err)) return false;
    const status = err instanceof ApiError ? err.status : 0;
    toast(status === 409 ? m.wakeRunning : status === 404 ? m.wakeCannot : m.actionFailed);
    return false;
  }
}
