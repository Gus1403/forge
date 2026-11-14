// Round 4: a new session is an empty conversation. What the owner writes starts it at once: the address becomes the
// new thread, his message is its first bubble and its row spins in its folder while the server opens the session
// (POST /api/sessions, the same route as before). Its technical name comes from his first words, its readable name is
// those words; if the server refuses, his text goes back to the empty conversation with the reason.
import { useSyncExternalStore } from 'react';
import { api, ApiError } from '../api';
import { normalizeName, proposeName } from '../format';
import { m } from '../messages';
import { go, href } from '../store';
import type { Board, Card } from '../types';
import { ownerNamed } from './actions';

interface Starting {
  card: Card;
  text: string;
  /** What he wrote while it was still opening, sent once it is open. */
  queued: string[];
}
const starting = new Map<string, Starting>();
/** The first message a new thread shows until its transcript has it (ChatView takes it once). */
const firstBubbles = new Map<string, string>();
/** A start the server refused: the text comes back to the empty conversation, with why. */
let refused: { text: string; error: string; board: string; seq: number } | null = null;
let version = 0;
const listeners = new Set<() => void>();
const bump = () => {
  version++;
  for (const fn of listeners) fn();
};
export function useStarting(): number {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => version,
  );
}
export const startingCards = (): Card[] => [...starting.values()].map((s) => s.card);
export const startingOf = (id: string) => starting.get(id) ?? null;
export const takeFirstBubble = (id: string) => {
  const text = firstBubbles.get(id);
  firstBubbles.delete(id);
  return text ?? null;
};
export const refusedStart = () => refused;
export const clearRefused = () => {
  refused = null;
  bump();
};
export function queueOnStarting(id: string, text: string) {
  const s = starting.get(id);
  if (!s) return false;
  s.queued.push(text);
  bump();
  return true;
}

/** The agent, model and account he chose last for a new session (this browser session): they stay chosen. */
let choice: { agent: string; model: string; account: string } = { agent: '', model: '', account: 'auto' };
export const newChoice = () => choice;
export const setNewChoice = (next: Partial<typeof choice>) => {
  choice = { ...choice, ...next };
};

/** The folder he was looking at (the board of the last thread he opened), for a new session's default. */
let lastBoard: string | null = null;
export const noteLastBoard = (board: string | null) => {
  if (board) lastBoard = board;
};
export const lastFolder = () => lastBoard;

/** "Revisa el cálculo del IVA de octubre" → "Revisa el cálculo del IVA" (his own first words, at most four). */
export function readableName(text: string): string {
  const all = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const words = all.slice(0, 4).map((w) => w.replace(/[.,;:!?¿¡…]+$/u, ''));
  // it does not end on a short joining word: one or two lowercase letters ("de", "a", "si"), or three at the cut when
  // his text goes on ("del" IVA…); "IVA", "e2e" and the last word of what he wrote stay
  const cut = words.length;
  while (words.length > 1) {
    const last = words[words.length - 1];
    if (/^\p{Ll}{1,2}$/u.test(last) || (words.length === cut && all.length > cut && /^\p{Ll}{3}$/u.test(last))) words.pop();
    else break;
  }
  return words.join(' ').slice(0, 80);
}

interface Start {
  text: string;
  files: File[];
  agent: string;
  model: string;
  account: string;
  board: Board;
  /** Every card id there is now (the technical name must be new). */
  taken: Set<string>;
  upsert: (c: Card) => void;
  toast: (text: string) => void;
  /** Texto en vivo (beta): a protocol session (docs/ref-api.md "Protocol sessions"). */
  transport?: 'protocol';
}

/** A synthetic card the list and the thread show while the server opens the real one. */
function shellCard(id: string, s: Start, name: string): Card {
  const now = new Date().toISOString();
  return {
    id, pinned: false, name, workingSince: now, kind: 'session', session: null, conversation: false, board: s.board.id, column: 0, title: id, work: s.text, touches: [], crosses: [], requestedBy: null,
    agent: s.agent, model: s.model, account: null, agentState: 'busy', background: 0, need: null, needReason: '', questions: [], thread: [], awaitingReply: false, turn: 'working', since: now,
    activityAt: now, size: null, updatedAt: now,
  };
}

export async function startSession(s: Start): Promise<void> {
  const prefix = s.board.customers ? 'customer-' : 'prog-';
  const base = proposeName(s.text, prefix) || `${prefix}${normalizeName(m.forge.start.fallbackName)}`;
  let id = base;
  for (let n = 2; s.taken.has(id) || starting.has(id); n++) id = `${base}-${n}`;
  const name = readableName(s.text) || m.forge.start.fallbackName;
  starting.set(id, { card: shellCard(id, s, name), text: s.text, queued: [] });
  firstBubbles.set(id, s.text);
  refused = null;
  bump();
  go(href.card(id));
  let card: Card;
  try {
    try {
      card = await api.createSession({ name: id, task: s.text, agent: s.agent, model: s.model, account: s.account, board: s.board.id, ...(s.transport ? { transport: s.transport } : {}) });
    } catch (err) {
      // the name was taken meanwhile: the next free one, once
      if (!(err instanceof ApiError && err.status === 409)) throw err;
      const again = `${id}-${Math.floor(Math.random() * 90 + 10)}`;
      card = await api.createSession({ name: again, task: s.text, agent: s.agent, model: s.model, account: s.account, board: s.board.id, ...(s.transport ? { transport: s.transport } : {}) });
      firstBubbles.set(again, s.text);
      firstBubbles.delete(id);
    }
  } catch (err) {
    starting.delete(id);
    firstBubbles.delete(id);
    if (err instanceof ApiError && err.status === 401) return bump();
    refused = { text: s.text, error: m.forge.start.failed, board: s.board.id, seq: Date.now() };
    bump();
    go(href.create(s.board.id));
    return;
  }
  s.upsert(card);
  const left = starting.get(id);
  starting.delete(id);
  bump();
  if (card.id !== id) go(href.card(card.id));
  try {
    // the first words as its provisional title (P04/P05): only while he has not named it himself, and as provisional,
    // so the automatic name still replaces it after the first answer
    // (a server without `provisional` refuses it: then no provisional title, the automatic one still comes; what he
    // attached or wrote meanwhile goes on regardless)
    if (!ownerNamed.has(card.id)) {
      const named = await api.patchCard(card.id, { name, provisional: true }).catch(() => null);
      if (named && !ownerNamed.has(card.id)) s.upsert(named);
    }
    // files he attached, then what he wrote while it opened, go in as the thread's next messages
    if (s.files.length) {
      const ids: string[] = [];
      for (const f of s.files) ids.push((await api.upload(card.id, f, { composeOnly: true })).uploadId);
      await api.compose(card.id, '', ids);
    }
    for (const text of left?.queued ?? []) await api.compose(card.id, text, []);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) s.toast(m.forge.start.followFailed);
  }
}
