// Forge: the draggable divider between two panes (owner 2026-11-13, like the Codex app). One primitive for the left
// sidebar's right edge and every right-hand panel's left edge (a page, En segundo plano, a task's output): the 1 px
// border with an invisible 8 px hit area, a CSS variable on the shell set in a frame (no render per pixel), limits
// that keep the conversation at least 360 px wide, the width remembered per device and per panel kind, clamped again
// when the window changes. Desk only: the phone's panels are full-screen sheets.
import { useEffect, useLayoutEffect, useRef } from 'react';
import { m } from '../messages';
import { stored } from '../store';

/** The narrowest the conversation may get, and the narrowest a pane may get. */
const MAIN_MIN = 360;
const LIMITS = { side: { min: 200, cap: 480 }, doc: { min: 320, cap: Infinity } } as const;
const STEP = 16;
const BIG_STEP = 64;
/** Tells what waits for a resize to settle (the terminal) that the drag ended. */
export const RESIZE_END = 'forge-resize-end';

type Pane = 'side' | 'doc';

const cssVar = (pane: Pane) => (pane === 'side' ? '--side-w' : '--doc-w');
const keyOf = (pane: Pane, kind: string) => (pane === 'side' ? 'forge.width.side' : `forge.width.doc.${kind}`);

export function Splitter({ pane, kind = '' }: { pane: Pane; kind?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const frame = useRef(0);

  // the pane this divider resizes and the shell that holds the variable
  const parts = () => {
    const el = ref.current;
    const shell = el?.closest<HTMLElement>('.shell') ?? null;
    const own = el?.parentElement ?? null;
    return { shell, own };
  };
  /** The widths this pane may take now: the conversation keeps its minimum beside the other pane. */
  const range = () => {
    const { shell } = parts();
    const lim = LIMITS[pane];
    if (!shell) return { min: lim.min, max: lim.min };
    const other = shell.querySelector<HTMLElement>(pane === 'side' ? ':scope > .dp' : ':scope > .side');
    // a closed sidebar takes no room (its width is still sliding to 0 for 150 ms)
    const otherW = !other || (pane === 'doc' && shell.classList.contains('noside')) ? 0 : other.getBoundingClientRect().width;
    const max = Math.max(lim.min, Math.min(lim.cap, shell.clientWidth - otherW - MAIN_MIN));
    return { min: lim.min, max };
  };
  const width = () => parts().own?.getBoundingClientRect().width ?? 0;
  const show = (w: number | null) => {
    const { shell } = parts();
    const el = ref.current;
    if (!shell || !el) return;
    if (w == null) shell.style.removeProperty(cssVar(pane));
    else shell.style.setProperty(cssVar(pane), `${Math.round(w)}px`);
    const { min, max } = range();
    el.setAttribute('aria-valuemin', String(min));
    el.setAttribute('aria-valuemax', String(Math.round(max)));
    el.setAttribute('aria-valuenow', String(Math.round(w ?? width())));
  };
  const clamp = (w: number) => {
    const { min, max } = range();
    return Math.min(max, Math.max(min, w));
  };
  /** The remembered width (clamped to what fits now), else the default; a default that does not fit is clamped too. */
  const apply = () => {
    const saved = Number(stored.get(keyOf(pane, kind)));
    if (saved > 0) return show(clamp(saved));
    show(null);
    const now = width();
    if (now && clamp(now) !== now) show(clamp(now));
  };
  const save = (w: number | null) => stored.set(keyOf(pane, kind), w == null ? null : String(Math.round(w)));
  const reset = () => {
    save(null);
    apply();
    window.dispatchEvent(new Event(RESIZE_END));
  };

  useLayoutEffect(() => {
    apply();
    const onWindow = () => apply();
    window.addEventListener('resize', onWindow);
    return () => {
      window.removeEventListener('resize', onWindow);
      cancelAnimationFrame(frame.current);
    };
  }, [pane, kind]);

  // a drag: the pointer is captured by the handle, frames and the terminal never take it, no text gets selected
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = width();
    const sign = pane === 'side' ? 1 : -1;
    let last = startW;
    document.documentElement.classList.add('resizing');
    el.classList.add('on');
    const move = (ev: PointerEvent) => {
      const next = clamp(startW + sign * (ev.clientX - startX));
      if (next === last) return;
      last = next;
      cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(() => show(next));
    };
    const up = (ev: PointerEvent) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      if (el.hasPointerCapture(ev.pointerId)) el.releasePointerCapture(ev.pointerId);
      cancelAnimationFrame(frame.current);
      if (last !== startW) {
        show(last);
        save(last);
      }
      document.documentElement.classList.remove('resizing');
      el.classList.remove('on');
      window.dispatchEvent(new Event(RESIZE_END));
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const { min, max } = range();
    const step = e.shiftKey ? BIG_STEP : STEP;
    // the arrows move the divider: on a right-hand panel ← makes the panel wider
    const toward = pane === 'side' ? 1 : -1;
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = width() - toward * step;
    else if (e.key === 'ArrowRight') next = width() + toward * step;
    else if (e.key === 'Home') next = pane === 'side' ? min : max;
    else if (e.key === 'End') next = pane === 'side' ? max : min;
    else if (e.key === 'Enter') {
      e.preventDefault();
      reset();
      return;
    } else return;
    e.preventDefault();
    const w = clamp(next);
    show(w);
    save(w);
    window.dispatchEvent(new Event(RESIZE_END));
  };

  useEffect(() => () => document.documentElement.classList.remove('resizing'), []);

  return (
    <div
      ref={ref}
      className={`sdiv sdiv-${pane}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={pane === 'side' ? m.forge.resizeSidebar : m.forge.resizePanel}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onDoubleClick={reset}
      onKeyDown={onKeyDown}
    />
  );
}
