// Iteration 10: dragging a card to another column or place, with the mouse (after a few pixels) or a finger (after a
// long press, so a swipe still scrolls). Pointer events only: no HTML drag and drop, which phones do not have.
import { useCallback, useEffect, useRef, useState } from 'react';

/** Where the card would land: a column (its index on the board) and the card it would go before (null = last). */
export interface DragOver {
  col: number;
  before: string | null;
}
export interface DragState {
  id: string;
  over: DragOver | null;
}

const LONG_PRESS_MS = 420;
const SLOP_MOUSE = 6;
const SLOP_TOUCH = 10;
const EDGE = 56;

interface Gesture {
  id: string;
  tile: HTMLElement;
  pointerId: number;
  touch: boolean;
  x0: number;
  y0: number;
  x: number;
  y: number;
  started: boolean;
  timer: number;
  ghost: HTMLElement | null;
  left: number;
  top: number;
  over: DragOver | null;
  frame: number;
  cleanup: () => void;
}

/**
 * `onDrop` gets the card and where it was dropped. Drop targets carry `data-drop="<column index>"`; the tiles inside
 * them carry `data-tile="<card id>"`. Escape or a cancelled touch puts the card back.
 */
export function useCardDrag(onDrop: (id: string, over: DragOver) => void) {
  const [drag, setDrag] = useState<DragState | null>(null);
  const g = useRef<Gesture | null>(null);
  const justDragged = useRef(false);
  const dropRef = useRef(onDrop);
  dropRef.current = onDrop;

  // A finger that started a drag must not also scroll the page. Registered once (non-passive) so it is in place before
  // the first touchmove of the gesture.
  useEffect(() => {
    const block = (e: TouchEvent) => {
      if (g.current?.started) e.preventDefault();
    };
    document.addEventListener('touchmove', block, { passive: false });
    return () => document.removeEventListener('touchmove', block);
  }, []);
  useEffect(() => () => g.current?.cleanup(), []);

  const hit = useCallback((s: Gesture) => {
    const el = document.elementFromPoint(s.x, s.y)?.closest<HTMLElement>('[data-drop]');
    let over: DragOver | null = null;
    if (el) {
      const tiles = [...el.querySelectorAll<HTMLElement>('[data-tile]')].filter((t) => t.dataset.tile !== s.id);
      const next = tiles.find((t) => {
        const r = t.getBoundingClientRect();
        return r.top + r.height / 2 > s.y;
      });
      over = { col: Number(el.dataset.drop), before: next?.dataset.tile ?? null };
    }
    if (over?.col !== s.over?.col || over?.before !== s.over?.before) {
      s.over = over;
      setDrag({ id: s.id, over });
    }
  }, []);

  const place = useCallback(
    (s: Gesture) => {
      if (s.ghost) s.ghost.style.transform = `translate(${s.x - s.x0}px, ${s.y - s.y0}px) rotate(1.5deg)`;
      hit(s);
    },
    [hit],
  );

  // Near an edge of what scrolls, keep scrolling while the card is held there.
  const scroll = useCallback(
    (s: Gesture) => {
      const at = document.elementFromPoint(s.x, s.y) as HTMLElement | null;
      const speed = (d: number) => (d < EDGE ? Math.ceil(((EDGE - d) / EDGE) * 14) : 0);
      let moved = false;
      const row = document.querySelector<HTMLElement>('.boardview:not([hidden]) .cols');
      if (row && row.scrollWidth > row.clientWidth) {
        const r = row.getBoundingClientRect();
        const dx = speed(s.x - r.left) ? -speed(s.x - r.left) : speed(r.right - s.x);
        if (dx) {
          row.scrollLeft += dx;
          moved = true;
        }
      }
      const box = at?.closest<HTMLElement>('.stack') ?? document.querySelector<HTMLElement>('.boardview:not([hidden]) .scroll');
      if (box && box.scrollHeight > box.clientHeight) {
        const r = box.getBoundingClientRect();
        const dy = speed(s.y - r.top) ? -speed(s.y - r.top) : speed(r.bottom - s.y);
        if (dy) {
          box.scrollTop += dy;
          moved = true;
        }
      }
      if (moved) hit(s);
      s.frame = requestAnimationFrame(() => scroll(s));
    },
    [hit],
  );

  const begin = useCallback(
    (s: Gesture) => {
      s.started = true;
      const r = s.tile.getBoundingClientRect();
      const ghost = s.tile.cloneNode(true) as HTMLElement;
      ghost.classList.add('ghost');
      ghost.removeAttribute('data-tile');
      ghost.setAttribute('aria-hidden', 'true');
      Object.assign(ghost.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px` });
      document.body.appendChild(ghost);
      s.ghost = ghost;
      document.body.classList.add('carddrag');
      if (s.touch) navigator.vibrate?.(8);
      setDrag({ id: s.id, over: null });
      place(s);
      s.frame = requestAnimationFrame(() => scroll(s));
    },
    [place, scroll],
  );

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, id: string) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || g.current) return;
      if ((e.target as HTMLElement).closest('.cmenu, .cmpop, .cdlgbg')) return;
      const tile = e.currentTarget;
      const touch = e.pointerType !== 'mouse';
      const s: Gesture = { id, tile, pointerId: e.pointerId, touch, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, started: false, timer: 0, ghost: null, left: 0, top: 0, over: null, frame: 0, cleanup: () => {} };
      const finish = (drop: boolean) => {
        s.cleanup();
        if (!s.started) return;
        justDragged.current = true;
        window.setTimeout(() => (justDragged.current = false), 0);
        setDrag(null);
        if (drop && s.over) dropRef.current(s.id, s.over);
      };
      const move = (ev: PointerEvent) => {
        if (ev.pointerId !== s.pointerId) return;
        s.x = ev.clientX;
        s.y = ev.clientY;
        if (s.started) return place(s);
        const d = Math.hypot(s.x - s.x0, s.y - s.y0);
        if (touch ? d > SLOP_TOUCH : d > SLOP_MOUSE) {
          if (touch) finish(false);
          else begin(s);
        }
      };
      const up = (ev: PointerEvent) => ev.pointerId === s.pointerId && finish(true);
      const cancel = (ev: PointerEvent) => ev.pointerId === s.pointerId && finish(false);
      const key = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape' || !s.started) return;
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      };
      s.cleanup = () => {
        window.clearTimeout(s.timer);
        cancelAnimationFrame(s.frame);
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', cancel);
        window.removeEventListener('keydown', key, true);
        s.ghost?.remove();
        document.body.classList.remove('carddrag');
        if (g.current === s) g.current = null;
      };
      g.current = s;
      if (touch) s.timer = window.setTimeout(() => begin(s), LONG_PRESS_MS);
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', cancel);
      window.addEventListener('keydown', key, true);
    },
    [begin, place],
  );

  /** Props for a tile: start a drag, and keep the click that ends one from opening the card. */
  const bind = useCallback(
    (id: string) => ({
      'data-tile': id,
      onPointerDown: (e: React.PointerEvent<HTMLElement>) => onPointerDown(e, id),
      onClickCapture: (e: React.MouseEvent) => {
        if (!justDragged.current) return;
        e.preventDefault();
        e.stopPropagation();
      },
      // a long press must not open the phone's link menu, and a link must not start the browser's own drag
      onContextMenu: (e: React.MouseEvent) => {
        if (g.current?.touch) e.preventDefault();
      },
      onDragStart: (e: React.DragEvent) => e.preventDefault(),
    }),
    [onPointerDown],
  );

  return { drag, bind };
}
