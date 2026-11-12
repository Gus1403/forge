// Increment 5: one thread, Claude or Codex (docs/ref-api.md "Increment 5: harness switch"). The owner picks the other
// agent and a model in the composer's model menu (or in the thread's ⋯, or "Continuar con …" at a usage limit); a
// small confirm asks once, then POST /harness switches the same thread, which keeps its whole conversation. While it
// runs the thread says "Cambiando a …" and its composer waits; a refusal says why in plain words and changes nothing.
import { useSyncExternalStore } from 'react';
import { api, ApiError } from '../api';
import { modelName } from '../format';
import { m } from '../messages';
import type { Card } from '../types';

export interface SwitchTarget {
  agent: string;
  label: string;
  model: string;
}
interface Ask extends SwitchTarget {
  card: Card;
  /** Where the focus goes back when the confirm is cancelled. */
  back?: HTMLElement | null;
}

let ask: Ask | null = null;
/** Threads switching now (card id → the target), until the server answers. */
const running = new Map<string, SwitchTarget>();
/** Threads whose model menu was asked for (the ⋯ entry) and not opened yet: the thread may open after the ask. */
const menuAsks = new Set<string>();
let version = 0;
const listeners = new Set<() => void>();
const bump = () => {
  version++;
  for (const fn of listeners) fn();
};
const useVersion = () =>
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => version,
  );

/** "Codex · GPT-6 Sol". */
export const targetName = (t: { label: string; model: string }) => `${t.label} · ${modelName(t.model)}`;

/** What the server's reason means, in the owner's words (an unknown one is the plain failure). */
export function switchReason(reason: string | undefined): string {
  const known: Record<string, string> = {
    'agent working': m.forge.harness.reasons.working,
    'dialog open': m.forge.harness.reasons.dialog,
    'draft in composer': m.forge.harness.reasons.draft,
    'screen blocked': m.forge.harness.reasons.blocked,
    'switch in progress': m.forge.harness.reasons.inProgress,
    'no account home': m.forge.harness.reasons.noAccount,
    'no pane': m.forge.harness.reasons.noPane,
    'not a session': m.forge.harness.reasons.noPane,
  };
  return (reason && known[reason]) || m.forge.harness.reasons.failed;
}

/** Asks once before switching (the confirm is drawn by SwitchConfirm). */
export function askSwitch(card: Card, target: SwitchTarget, back?: HTMLElement | null) {
  ask = { card, ...target, back };
  bump();
}
export function useSwitchAsk(): Ask | null {
  useVersion();
  return ask;
}
export function cancelSwitch() {
  const back = ask?.back;
  ask = null;
  bump();
  back?.focus();
}

/** The target a thread is switching to right now, or null. */
export function useSwitching(cardId: string): SwitchTarget | null {
  useVersion();
  return running.get(cardId) ?? null;
}

/** POST /harness for the confirmed ask; the card the server answers replaces the shown one. */
export async function confirmSwitch(toast: (text: string) => void, upsert: (c: Card) => void): Promise<void> {
  const a = ask;
  if (!a) return;
  ask = null;
  running.set(a.card.id, { agent: a.agent, label: a.label, model: a.model });
  bump();
  try {
    const out = await api.harness(a.card.id, a.agent, a.model);
    if (out && typeof out === 'object' && 'id' in out) upsert(out);
    toast(m.forge.harness.done(targetName(a)));
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) toast(switchReason(err instanceof ApiError ? err.reason : undefined));
  } finally {
    running.delete(a.card.id);
    bump();
  }
}

/** The ⋯ entry: open this thread's model menu in its composer (now, or when the thread opens). */
export function openModelMenu(cardId: string) {
  menuAsks.add(cardId);
  bump();
}
/** True once when the model menu was asked for this thread; reading it takes the ask. */
export function useModelMenuAsk(cardId: string): () => boolean {
  useVersion();
  return () => menuAsks.delete(cardId);
}
export const modelMenuAsked = (cardId: string) => menuAsks.has(cardId);
