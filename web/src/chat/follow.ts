import { useRef, type RefObject } from 'react';

/** Coming down this close to an end that keeps growing is coming back to it: a smooth wheel or a fling lands a few
 * lines short of the end the text has meanwhile moved (the distance chat views commonly use). */
const BACK_AT_END_PX = 70;

/**
 * Following the end of a view that grows (the conversation, a task's live output, a subagent's steps) is the owner's
 * intent, never a distance re-read on every scroll (owner 2026-11-18: "if I scroll up, I should be able to stay looking
 * at that specific position, even if tokens are being streamed"). At the end and untouched it follows; the moment he
 * goes up by any amount (a wheel or trackpad, a finger dragging the text down, the keys that scroll up, the scrollbar)
 * it stops; it follows again only when he brings the view back to the end himself, or a caller says so (Ir a lo
 * último, a send). Our own scrolls go through `setTop`, so they never read as his.
 */
export function useFollowEnd(ref: RefObject<HTMLElement | null>) {
  const follow = useRef(true);
  const last = useRef(0);
  const touchY = useRef<number | null>(null);
  const gap = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight;
  // (a view that cannot go further up does not stop following: nothing would move)
  const away = () => {
    const el = ref.current;
    if (el && el.scrollTop > 0) follow.current = false;
  };
  return {
    follow,
    setTop: (el: HTMLElement, top: number) => {
      el.scrollTop = top;
      last.current = el.scrollTop;
    },
    /** From the view's scroll event: up and away from the end is his (layout only moves it up by clamping it to the
     * end); coming back down to the end follows again. */
    scrolled: (el: HTMLElement) => {
      if (!el.clientHeight) return;
      const top = el.scrollTop;
      if (top < last.current - 0.5 && gap(el) > 1) follow.current = false;
      else if (top > last.current && gap(el) <= BACK_AT_END_PX) follow.current = true;
      last.current = top;
    },
    /** His hand going up stops following at once, before the browser scrolls (and before the next growth could pin
     * the view back to the end). */
    handlers: {
      onWheel: (e: React.WheelEvent) => {
        if (e.deltaY < 0) away();
      },
      onTouchStart: (e: React.TouchEvent) => {
        touchY.current = e.touches[0]?.clientY ?? null;
      },
      onTouchMove: (e: React.TouchEvent) => {
        const y = e.touches[0]?.clientY;
        if (touchY.current !== null && y !== undefined && y > touchY.current + 4) away();
      },
      // a touch that did not leave the end (a tap, a jitter) keeps following
      onTouchEnd: () => {
        const el = ref.current;
        touchY.current = null;
        if (el && el.clientHeight && gap(el) <= 1) follow.current = true;
      },
      onKeyDown: (e: React.KeyboardEvent) => {
        const t = e.target as HTMLElement;
        if (e.defaultPrevented || t.closest('input, textarea, select, [contenteditable="true"]')) return;
        if (e.key === 'PageUp' || e.key === 'Home' || e.key === 'ArrowUp' || (e.key === ' ' && e.shiftKey)) away();
      },
    },
  };
}
