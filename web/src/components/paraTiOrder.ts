// Para ti in the server's order (docs/ref-api.md, "Para ti computed priority"): what the list shows as one row (a
// question, a folded group, a notice), and the owner moving a row. Nothing here ranks: a move is asked of the server,
// which answers with the new order.
import { useCallback, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { m } from '../messages';
import type { InboxItem, InboxPlace, Question, State } from '../types';

/** One decision: a question with its item, or an item with no stored question (a prompt in its pane). */
export interface DecisionRowItem {
  item: InboxItem;
  q: Question | null;
}

export const rowKey = (r: DecisionRowItem) => r.q?.id ?? r.item.id;

/** Una a una: every decision in the server's order across items (`State.inboxQuestionOrder`); one it does not name yet goes last. */
export function oneByOne(rows: DecisionRowItem[], order: string[] = []): DecisionRowItem[] {
  const at = new Map(order.map((id, i) => [id, i]));
  const place = (r: DecisionRowItem) => at.get(rowKey(r)) ?? order.length;
  return [...rows].sort((a, b) => place(a) - place(b));
}

/** Decisiones one row per question, as the server sent them. */
export const decisionRows = (items: InboxItem[]): DecisionRowItem[] =>
  items.filter((i) => i.priority === 'decision').flatMap((item): DecisionRowItem[] => (item.questions.length ? item.questions.map((q) => ({ item, q })) : [{ item, q: null }]));

/** Today's notices (a delivery, a waiting customer, a routine's result). */
export const isNotice = (i: InboxItem) => i.priority !== 'decision' && !i.questions.length;

/** One row of Todas: the items it moves together, and what it shows. */
export interface Unit {
  key: string;
  ids: string[];
  placed: boolean;
  notice?: InboxItem;
  /** More than one means a folded group. */
  rows: DecisionRowItem[];
  label: string;
}

/** Decisions in a row of the same group (a customer, a card with several questions) are one row, at the first one's place. */
export function unitsOf(items: InboxItem[]): Unit[] {
  const out: Unit[] = [];
  for (const i of items) {
    if (isNotice(i)) {
      out.push({ key: `n:${i.id}`, ids: [i.id], placed: !!i.placed, notice: i, rows: [], label: i.title });
      continue;
    }
    const rows = decisionRows([i]);
    if (!rows.length) continue;
    const last = out[out.length - 1];
    if (last && !last.notice && i.group && last.key === `g:${i.group.key}`) {
      last.ids.push(i.id);
      last.rows.push(...rows);
      last.placed ||= !!i.placed;
    } else out.push({ key: i.group ? `g:${i.group.key}` : `i:${i.id}`, ids: [i.id], placed: !!i.placed, rows, label: i.group?.label ?? i.title });
  }
  // the same group twice (something else between them): each its own row
  const seen = new Map<string, number>();
  for (const u of out) {
    const n = seen.get(u.key) ?? 0;
    seen.set(u.key, n + 1);
    if (n) u.key = `${u.key}#${n}`;
  }
  return out;
}

/** Asks the server to move these items and shows the order it answers. */
export async function placeInbox(place: InboxPlace, shown: string[], setInbox: (order: Pick<State, 'inbox' | 'inboxQuestionOrder'>) => void, toast: (text: string) => void): Promise<boolean> {
  try {
    setInbox(await api.placeInbox(place, shown));
    return true;
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) toast(m.actionFailed);
    return false;
  }
}

/** Where a dragged row would go: before or after another row, with the line that shows it. */
export interface Drop {
  key: string;
  before: boolean;
  y: number;
}
const EDGE = 48;

/**
 * Dragging a row with the mouse (a phone has "Subir arriba"): it starts after a few pixels, so a click stays a click;
 * a line shows where it goes, the list scrolls near its edges and Esc cancels.
 */
export function useUnitDrag(list: React.RefObject<HTMLElement | null>, onDrop: (key: string, to: Drop) => void) {
  const [drag, setDrag] = useState<{ key: string; x: number; y: number; to: Drop | null } | null>(null);
  const drop = useRef(onDrop);
  drop.current = onDrop;
  const begin = useCallback(
    (e: React.PointerEvent, key: string) => {
      const el = list.current;
      if (e.button !== 0 || e.pointerType !== 'mouse' || !el || (e.target as Element).closest('a, input, textarea, .ita, .ik, .btns')) return;
      const scroller = el.closest<HTMLElement>('.ptb') ?? el;
      const from = { x: e.clientX, y: e.clientY };
      let at = from;
      let started = false;
      let raf = 0;
      let to: Drop | null = null;
      const show = () => {
        const top = el.getBoundingClientRect().top;
        const units = [...el.querySelectorAll<HTMLElement>('[data-unit]')];
        const i = units.findIndex((u) => {
          const r = u.getBoundingClientRect();
          return at.y < r.top + r.height / 2;
        });
        const u = i < 0 ? units[units.length - 1] : units[i];
        const r = u?.getBoundingClientRect();
        to = u && r ? { key: u.dataset.unit!, before: i >= 0, y: (i < 0 ? r.bottom : r.top) - top } : null;
        setDrag({ key, x: at.x, y: at.y, to });
      };
      const tick = () => {
        const box = scroller.getBoundingClientRect();
        const d = at.y < box.top + EDGE ? at.y - (box.top + EDGE) : at.y > box.bottom - EDGE ? at.y - (box.bottom - EDGE) : 0;
        if (d) {
          scroller.scrollTop += Math.max(-18, Math.min(18, d / 2));
          show();
        }
        raf = requestAnimationFrame(tick);
      };
      const stop = (done: boolean) => {
        cancelAnimationFrame(raf);
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', cancel);
        window.removeEventListener('keydown', onKey, true);
        document.body.classList.remove('dragging-row');
        setDrag(null);
        if (!started) return;
        // the click that ends a drag opens nothing
        const eat = (ev: MouseEvent) => {
          ev.preventDefault();
          ev.stopPropagation();
        };
        window.addEventListener('click', eat, { capture: true, once: true });
        window.setTimeout(() => window.removeEventListener('click', eat, true), 0);
        if (done && to && to.key !== key) drop.current(key, to);
      };
      const move = (ev: PointerEvent) => {
        at = { x: ev.clientX, y: ev.clientY };
        if (!started) {
          if (Math.hypot(at.x - from.x, at.y - from.y) <= 5) return;
          started = true;
          document.body.classList.add('dragging-row');
          raf = requestAnimationFrame(tick);
        }
        ev.preventDefault();
        show();
      };
      const up = () => stop(true);
      const cancel = () => stop(false);
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape') return;
        ev.preventDefault();
        ev.stopPropagation();
        stop(false);
      };
      window.addEventListener('pointermove', move, { passive: false });
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', cancel);
      window.addEventListener('keydown', onKey, true);
    },
    [list],
  );
  return { drag, begin };
}
