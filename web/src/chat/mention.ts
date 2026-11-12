// "@" in the composer: the threads to mention (name, folder, glyph), matched loosely, and how a chosen one is sent:
// `@<display name> (<technical id>)`, so the agent that reads it can find that exact thread.
import { createContext, useContext } from 'react';
import { cardName, isArchived, normalizeName } from '../format';
import { m } from '../messages';
import type { Board, Card } from '../types';

export const ThreadsContext = createContext<{ cards: Card[]; boards: Board[] }>({ cards: [], boards: [] });
export const useThreads = () => useContext(ThreadsContext);

export interface Mention {
  /** What the box shows after the "@". */
  name: string;
  id: string;
}

const plain = (s: string) => normalizeName(s).replace(/-/g, ' ');
/** How well `query` names `text`: a prefix, then a word's start, then every letter in order; 0 when it does not. */
function score(text: string, query: string): number {
  if (!query) return 1;
  const t = plain(text);
  if (t.startsWith(query)) return 100 - Math.min(40, t.length - query.length);
  if (t.split(' ').some((w) => w.startsWith(query))) return 70;
  if (t.includes(query)) return 50;
  let at = 0;
  for (const ch of query) {
    if (ch === ' ') continue;
    at = t.indexOf(ch, at);
    if (at < 0) return 0;
    at++;
  }
  return 20;
}

export function mentionCandidates(cards: Card[], boards: Board[], query: string, self: string): { card: Card; folder: string }[] {
  const q = plain(query);
  const folderOf = (c: Card) => {
    const b = boards.find((x) => x.id === c.board);
    return b?.customers ? m.forge.customersFolder : (b?.name ?? '');
  };
  return cards
    .filter((c) => c.id !== self && c.kind !== 'note' && !isArchived(c, boards.find((b) => b.id === c.board)))
    .map((c) => ({ card: c, folder: folderOf(c), s: Math.max(score(cardName(c), q), score(c.id, q) - 5, score(folderOf(c), q) - 30) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || Date.parse(b.card.activityAt ?? '') - Date.parse(a.card.activityAt ?? ''))
    .slice(0, 8)
    .map(({ card, folder }) => ({ card, folder }));
}

/** The "@query" that ends at the caret, if the caret is in one (a word that starts with @ after a space or the start). */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const hit = /(^|\s)@([^\s@]{0,40})$/u.exec(before);
  return hit ? { start: caret - hit[2].length - 1, query: hit[2] } : null;
}

/** What is sent: every chosen "@name" still in the text becomes "@name (id)", once each. */
export function expandMentions(text: string, mentions: Mention[]): string {
  let out = text;
  for (const x of mentions) {
    const token = `@${x.name}`;
    const at = out.indexOf(token);
    if (at < 0) continue;
    const after = out.slice(at + token.length);
    if (after.startsWith(` (${x.id})`)) continue;
    out = `${out.slice(0, at)}${token} (${x.id})${after}`;
  }
  return out;
}
