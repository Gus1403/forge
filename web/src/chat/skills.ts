// The composer's "/" menu lists the session's real skills (owner 2026-11-13, like the Codex app): read from
// `GET /api/cards/:id/conversation/skills` when the thread opens and again each time the menu opens (the last list
// shows meanwhile; a failure keeps it, or leaves only the built-in commands). Typed anywhere after a space or at the
// start ("/" then letters, digits, "_", ":" or "-" up to the caret; on a Codex card "$" too), so a URL or a path
// never opens it. Every skill shows mid-sentence too: the model runs a "/name" anywhere in the message (proved on both
// transports), so `leadingOnly` does not hide one.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { api } from '../api';
import { supported, unsupported } from './feed';
import type { Skill } from './types';

const lists = new Map<string, Skill[]>();
const loading = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
const EMPTY: Skill[] = [];

function load(cardId: string) {
  if (loading.has(cardId) || !supported('skills')) return;
  const run = api
    .conversationSkills(cardId)
    .then((r) => {
      lists.set(cardId, Array.isArray(r?.skills) ? r.skills : []);
      for (const fn of listeners) fn();
    })
    .catch((err) => {
      // the last list stays; without one only the built-in commands show (a server without the route: never again)
      unsupported('skills', err);
    })
    .finally(() => loading.delete(cardId));
  loading.set(cardId, run);
}

/** The card's skills (empty until read, or when it has none); `refresh` reads them again in the background. */
export function useSkills(cardId: string | null): { skills: Skill[]; refresh: () => void } {
  const skills = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => (cardId ? (lists.get(cardId) ?? EMPTY) : EMPTY),
  );
  useEffect(() => {
    if (cardId) load(cardId);
  }, [cardId]);
  const refresh = useCallback(() => {
    if (cardId) load(cardId);
  }, [cardId]);
  return { skills, refresh };
}

/** The "/token" being typed at the caret: where its "/" is, what follows it, and whether it opens the message. */
export function skillToken(text: string, caret: number, marks = '/'): { start: number; end: number; query: string; leading: boolean } | null {
  const before = text.slice(0, caret);
  const hit = new RegExp(`(^|\\s)[${marks.replace(/[\]\\^-]/g, '\\$&')}]([\\w:-]*)$`, 'u').exec(before);
  if (!hit) return null;
  const start = caret - hit[2].length - 1;
  // the rest of the word after the caret belongs to the token (it is replaced with it)
  const tail = /^[\w:-]*/u.exec(text.slice(caret))?.[0].length ?? 0;
  return { start, end: caret + tail, query: hit[2].toLowerCase(), leading: !text.slice(0, start).trim() };
}

export const skillLabel = (s: Skill) => s.title || s.name;

/**
 * The skills that match, best first: the name starts with it, then a word of the name does, then the name contains
 * it, then the description does; alphabetical inside each. Nothing typed: all of them, alphabetical.
 */
export function rankSkills(skills: Skill[], query: string): Skill[] {
  const shown = skills;
  const byName = (a: Skill, b: Skill) => skillLabel(a).localeCompare(skillLabel(b), undefined, { sensitivity: 'base' });
  if (!query) return [...shown].sort(byName);
  const tiers: Skill[][] = [[], [], [], []];
  for (const s of shown) {
    const names = [s.name.toLowerCase(), skillLabel(s).toLowerCase()];
    if (names.some((n) => n.startsWith(query))) tiers[0].push(s);
    else if (names.some((n) => n.split(/[\s:_-]+/).some((w) => w.startsWith(query)))) tiers[1].push(s);
    else if (names.some((n) => n.includes(query))) tiers[2].push(s);
    else if (s.description.toLowerCase().includes(query)) tiers[3].push(s);
  }
  return tiers.flatMap((t) => t.sort(byName));
}

/** The label with the typed letters marked (the first place they appear together). */
export function markMatch(label: string, query: string): { before: string; hit: string; after: string } | null {
  if (!query) return null;
  const at = label.toLowerCase().indexOf(query);
  return at < 0 ? null : { before: label.slice(0, at), hit: label.slice(at, at + query.length), after: label.slice(at + query.length) };
}
