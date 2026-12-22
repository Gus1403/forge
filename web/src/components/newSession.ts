// Round 4: a new session is an empty conversation. What the owner writes starts it at once: the address becomes the
// new thread, his message is its first bubble and its row spins in its folder while the server opens the session
// (POST /api/sessions, the same route as before). Its technical name comes from his first words, its readable name is
// those words; if the server refuses, his text goes back to the empty conversation with the reason.
// Files he attached go in that first message, as a thread's composer sends them: each is saved first (POST /api/uploads,
// with its bar in the opening thread and a cancel), then their ids go with the start. If it does not start, the text
// and the files go back to the empty conversation.
import { useSyncExternalStore } from 'react';
import { api, ApiError } from '../api';
import type { Attachment } from '../chat/Composer';
import { uploadError, type UploadProgress } from './UploadBar';
import { normalizeName, proposeName } from '../format';
import { m } from '../messages';
import { go, href } from '../store';
import type { Board, Card } from '../types';
import { newKey } from '../chat/sendKey';
import { ownerNamed } from './actions';
import { refreshHosts } from '../hosts';

interface Queued {
  text: string;
  files: Attachment[];
}
interface Starting {
  card: Card;
  text: string;
  /** The first message's files (their thumbnails in its bubble). */
  files: Attachment[];
  /** What he wrote (and attached) while it was still opening, sent once it is open. */
  queued: Queued[];
  /** Stops the first message's uploads: the start does not happen, and what he wrote goes back. */
  stop: AbortController;
}
export interface BubbleFile {
  name: string;
  url?: string;
}
const starting = new Map<string, Starting>();
/** The first message a new thread shows until its transcript has it (ChatView takes it once). */
const firstBubbles = new Map<string, { text: string; files: BubbleFile[] }>();
/** A start that did not happen: the text and the files come back to the empty conversation, with why (no reason when
 * he cancelled it himself). */
let refused: { text: string; files: Attachment[]; error: string | null; board: string; seq: number } | null = null;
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
  const first = firstBubbles.get(id);
  firstBubbles.delete(id);
  return first ?? null;
};
export const refusedStart = () => refused;
/** The files of the start that did not happen, once (the empty conversation puts them back in its composer). */
export const takeRefusedFiles = (): Attachment[] => {
  const files = refused?.files ?? [];
  if (refused) refused.files = [];
  return files;
};
export const clearRefused = () => {
  refused = null;
  bump();
};
export function queueOnStarting(id: string, text: string, files: Attachment[] = []) {
  const s = starting.get(id);
  if (!s) return false;
  s.queued.push({ text, files });
  bump();
  return true;
}
/** Cancel on the opening thread's upload bar. */
export const cancelStarting = (id: string) => starting.get(id)?.stop.abort();

/** The first message's file on its way, per opening thread (its own store: a bar that moves redraws only the bar). */
const progress = new Map<string, UploadProgress>();
const progressListeners = new Set<() => void>();
const setProgress = (id: string, p: UploadProgress | null) => {
  if (p) progress.set(id, p);
  else progress.delete(id);
  for (const fn of progressListeners) fn();
};
export function useStartingUpload(id: string): UploadProgress | null {
  return useSyncExternalStore(
    (fn) => {
      progressListeners.add(fn);
      return () => progressListeners.delete(fn);
    },
    () => progress.get(id) ?? null,
  );
}

/** The agent, model and account he chose last for a new session (this browser session): they stay chosen. */
/** `host`: the machine he picked for the next one; empty until he picks (then the server's last one used). */
let choice: { agent: string; model: string; account: string; host: string } = { agent: '', model: '', account: 'auto', host: '' };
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

/** "Revisa el parser de archivos grandes" → "Revisa el parser" (his own first words, at most four). */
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
  files: Attachment[];
  agent: string;
  model: string;
  account: string;
  board: Board;
  /** Every card id there is now (the technical name must be new). */
  taken: Set<string>;
  upsert: (c: Card) => void;
  toast: (text: string) => void;
  /** The machine it runs on (only with more than one). */
  host?: string;
  /** Texto en vivo (beta): a protocol session (docs/ref-api.md "Protocol sessions"). */
  transport?: 'protocol';
}

/** A synthetic card the list and the thread show while the server opens the real one. */
function shellCard(id: string, s: Start, name: string): Card {
  const now = new Date().toISOString();
  return {
    id, pinned: false, name, workingSince: now, kind: 'session', session: null, conversation: false, board: s.board.id, column: 0, title: id, work: s.text, touches: [], crosses: [], requestedBy: null,
    agent: s.agent, model: s.model, account: null, agentState: 'busy', background: 0, need: null, needReason: '', questions: [], thread: [], awaitingReply: false, turn: 'working', since: now,
    activityAt: now, size: null, updatedAt: now, ...(s.host ? { host: s.host } : {}),
  };
}

export async function startSession(s: Start): Promise<void> {
  const prefix = s.board.namePrefix ?? '';
  const base = proposeName(s.text, prefix) || `${prefix}${normalizeName(m.forge.start.fallbackName)}`;
  let id = base;
  for (let n = 2; s.taken.has(id) || starting.has(id); n++) id = `${base}-${n}`;
  const name = readableName(s.text) || m.forge.start.fallbackName;
  const stop = new AbortController();
  const entry: Starting = { card: shellCard(id, s, name), text: s.text, files: s.files, queued: [], stop };
  starting.set(id, entry);
  const bubble = { text: s.text, files: s.files.map((a) => ({ name: a.file.name, url: a.url })) };
  firstBubbles.set(id, bubble);
  refused = null;
  bump();
  go(href.card(id));
  let card: Card;
  let uploading = true;
  try {
    // the files first, one after another, with the bar in the opening thread; their ids go with the start
    const uploadIds: string[] = [];
    try {
      for (const a of s.files) {
        const fileName = a.file.name || 'archivo';
        setProgress(id, { name: fileName, sent: 0, total: a.file.size });
        uploadIds.push((await api.newUpload(a.file, { signal: stop.signal, onProgress: (sent, total) => setProgress(id, { name: fileName, sent, total }) })).uploadId);
      }
    } finally {
      setProgress(id, null);
    }
    uploading = false;
    const body = { task: s.text, agent: s.agent, model: s.model, account: s.account, board: s.board.id, ...(s.transport ? { transport: s.transport } : {}), ...(uploadIds.length ? { uploadIds } : {}), ...(s.host ? { host: s.host } : {}) };
    try {
      card = await api.createSession({ name: id, ...body });
    } catch (err) {
      // the name was taken meanwhile: the next free one, once
      if (!(err instanceof ApiError && err.status === 409 && err.reason !== 'stale upload')) throw err;
      const again = `${id}-${Math.floor(Math.random() * 90 + 10)}`;
      card = await api.createSession({ name: again, ...body });
      firstBubbles.set(again, bubble);
      firstBubbles.delete(id);
    }
  } catch (err) {
    starting.delete(id);
    firstBubbles.delete(id);
    // his message, what he queued while it opened and every file go back to the empty conversation
    const status = err instanceof ApiError ? err.status : 0;
    const reason = err instanceof ApiError ? err.reason : '';
    const error = stop.signal.aborted || status === 401 ? null : uploading ? uploadError(status) : reason === 'no account home' || reason === 'agent startup blocked: not logged in' ? m.forge.start.notLoggedIn : m.forge.start.failed;
    const text = [s.text, ...entry.queued.map((q) => q.text)].filter(Boolean).join('\n');
    refused = { text, files: [...s.files, ...entry.queued.flatMap((q) => q.files)], error, board: s.board.id, seq: Date.now() };
    bump();
    go(href.create(s.board.id));
    return;
  }
  s.upsert(card);
  // the server remembers the machine now; the next new chat starts from that
  if (s.host) {
    if (choice.host === s.host) choice.host = '';
    void refreshHosts();
  }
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
    // what he wrote (and attached) while it opened goes in as the thread's next messages, each like a thread's send
    for (const q of left?.queued ?? []) {
      const ids: string[] = [];
      for (const a of q.files) ids.push((await api.upload(card.id, a.file, { composeOnly: true })).uploadId);
      await api.compose(card.id, q.text, ids, newKey());
    }
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) s.toast(m.forge.start.followFailed);
  }
}
