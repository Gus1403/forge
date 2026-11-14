// Increment 5: one thread, Claude or Codex (docs/ref-api.md "Increment 5: harness switch"). The owner picks the other
// agent and a model in the composer's model menu (or in the thread's ⋯, or "Continuar con …" at a usage limit); a
// small confirm asks once, then POST /harness switches the same thread, which keeps its whole conversation. While it
// runs the thread says "Cambiando a …" and its composer waits; a refusal says why in plain words and changes nothing.
import { useSyncExternalStore } from 'react';
import { api, ApiError } from '../api';
import { agentLabel, modelName } from '../format';
import { m } from '../messages';
import { supported, unsupported } from '../chat/feed';
import type { AgentOption, Card } from '../types';

export interface SwitchTarget {
  agent: string;
  label: string;
  model: string;
}
interface Ask extends SwitchTarget {
  card: Card;
  /** What switching now stops (from the preflight), when it stops something. */
  body?: string;
  /** Where the focus goes back when the confirm is cancelled. */
  back?: HTMLElement | null;
}

let ask: Ask | null = null;
/** The agents the server offers (their labels: "Claude Code", "Codex"), set by the app from /api/options. */
let agentOptions: AgentOption[] = [];
export const setAgentOptions = (list: AgentOption[]) => {
  agentOptions = list;
};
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

/** What an older server answers when it refuses a switch for the session's state (the server that switches in any state
 * no longer says these). */
export const OLD_STATE_REASONS = new Set(['agent working', 'draft in composer', 'screen blocked', 'no pane', 'not open']);
/** Owner 2026-11-13: a switch is never refused in the UI. An older server that still refuses one for the session's state
 * says so plainly ("El servidor aún no admite cambiar en este estado"); anything else is the plain failure. */
function switchFailed(reason: string | undefined): string {
  if (reason && OLD_STATE_REASONS.has(reason)) return m.serverNotYet;
  return m.forge.harness.failed;
}

/** Owner 2026-11-13: a thread switches at any time (idle, working, a dialog open, asleep, closed): never disabled; the
 * preflight says what the switch would stop and the confirm says it. */

/** Asks once before switching (the confirm is drawn by SwitchConfirm), saying what stops when something would. */
export async function askSwitch(card: Card, target: SwitchTarget, back?: HTMLElement | null) {
  let body: string | undefined;
  // a server without the preflight (404) is asked once; after that the plain confirm, like before it existed
  if (supported('preflight')) try {
    const pre = await api.switchPreflight(card.id, target.agent, target.model);
    if (pre?.interrupts) {
      const ends = (pre.jobs ?? []).filter((j) => !j.survives).map((j) => j.label);
      body = [m.forge.harness.interrupts(target.label), ends.length ? m.forge.harness.ends(ends.join(', ')) : ''].filter(Boolean).join(' ');
    }
  } catch (err) {
    unsupported('preflight', err);
  }
  ask = { card, ...target, back, body };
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

/** The target a thread is switching to right now (asked here, or the server's operation state, which survives a
 * reload), or null. */
export function useSwitching(cardId: string, card?: Card | null): (SwitchTarget & { phase?: string | null }) | null {
  useVersion();
  const own = running.get(cardId);
  if (own) return own;
  const op = card?.harness?.switching;
  if (!op) return null;
  const tg = card?.harness?.targets.find((x) => x.agent === op.to);
  return { agent: op.to, label: tg?.label ?? agentLabel(op.to, agentOptions), model: op.model ?? '', phase: op.phase };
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
    // the header stops saying "Cambiando a …" before the failure is said
    running.delete(a.card.id);
    bump();
    if (err instanceof ApiError && err.status === 401) return;
    // 502: the target failed at one step and the server rolled back: say the step and where the thread stays
    if (err instanceof ApiError && err.status === 502 && err.reason) toast(m.forge.harness.failedStep(err.reason, agentLabel(a.card.agent, agentOptions)));
    else toast(switchFailed(err instanceof ApiError ? err.reason : undefined));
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
