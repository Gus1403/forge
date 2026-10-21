import { useCallback, useEffect, useRef } from 'react';
import { ArrowRight } from 'lucide-react';
import { api, ApiError } from '../api';
import { m } from '../messages';
import { go, href } from '../store';
import type { InboxItem } from '../types';

const ids = (inbox: InboxItem[]) => inbox.filter((i) => i.cardId && !i.old).map((i) => i.cardId!);

/**
 * Iteration 10: going card by card through Para ti from an open card. "Siguiente" (and J) asks the server for the next
 * card after this one (GET /api/next); K goes back one. At the end it says so and returns to the list.
 */
export function useCardNav(cardId: string | undefined, inbox: InboxItem[], backHref: string, toast: (t: string) => void) {
  // Para ti as it was while this card was in it: opening a card can take it out (it was seen), and a server that no
  // longer finds it still knows what came after it here.
  const order = useRef<string[]>([]);
  const now = ids(inbox);
  if (cardId && now.includes(cardId)) order.current = now;
  else if (!order.current.length) order.current = now;
  const live = useRef({ now, cardId, backHref });
  live.current = { now, cardId, backHref };

  const next = useCallback(async () => {
    const { cardId: from, backHref: back } = live.current;
    if (!from) return;
    // A card opened from a board column may never have been in Para ti. Closing or deleting it returns to that board.
    if (!live.current.now.includes(from) && !order.current.includes(from)) {
      go(back);
      return;
    }
    let to: string | null = null;
    try {
      to = (await api.next(from)).cardId;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      const current = live.current.now;
      const seen = order.current;
      to = seen.slice(seen.indexOf(from) + 1).find((id) => current.includes(id)) ?? null;
    }
    if (live.current.cardId !== from) return;
    if (to && to !== from) go(href.card(to));
    else {
      toast(m.nextNone);
      go(back);
    }
  }, [toast]);

  const prev = useCallback(() => {
    const { cardId: from, now: current } = live.current;
    if (!from) return;
    const seen = order.current;
    const before = current.includes(from) ? current.slice(0, current.indexOf(from)) : seen.slice(0, Math.max(0, seen.indexOf(from))).filter((id) => current.includes(id));
    const to = before.at(-1);
    if (to) go(href.card(to));
  }, []);

  // J and K from anywhere on the open card that is not a text field or the terminal.
  useEffect(() => {
    if (!cardId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const k = e.key.toLowerCase();
      if (k !== 'j' && k !== 'k') return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.('input, textarea, select, [contenteditable], .xterm, [role="dialog"], [role="alertdialog"]')) return;
      e.preventDefault();
      if (k === 'j') void next();
      else prev();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cardId, next, prev]);

  return { next, prev };
}

/** The header's Siguiente. On the phone only its arrow. */
export function NextButton({ onClick, phone }: { onClick: () => void; phone: boolean }) {
  return (
    <button type="button" className={`btn sm nextb${phone ? ' ico' : ''}`} title={m.nextHint} aria-label={phone ? m.next : undefined} aria-keyshortcuts="J" onClick={onClick}>
      {!phone && m.next}
      <ArrowRight size={16} />
    </button>
  );
}
