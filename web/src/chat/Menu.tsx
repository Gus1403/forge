// The composer's menus (model and effort, permissions, "+", a new session's folder and model): one primitive. On a desk
// it is a popover above the pill that opened it; on a phone a bottom sheet with a grabber over a scrim, closed by a tap
// outside, a swipe down or Esc. The arrow keys, Home and End move between its items; the checked one has the focus
// when it opens (a slider inside keeps its own arrows).
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMedia } from '../store';

const PHONE = '(max-width: 819px)';
const items = (root: HTMLElement | null) => [...(root?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled), [role="slider"]:not([aria-disabled="true"])') ?? [])];

export function Menu({ label, onClose, children, className, anchor }: { label: string; onClose: () => void; children: React.ReactNode; className?: string; /** The pill's wrapper: a press on it toggles instead of closing first. */ anchor?: React.RefObject<HTMLElement | null> }) {
  const phone = useMedia(PHONE);
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [drag, setDrag] = useState(0);
  const start = useRef<number | null>(null);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchor?.current?.contains(t)) return;
      // a tap on the sheet's scrim closes it on its own click (below)
      if (phone && (t as HTMLElement).classList?.contains('csheet-bg')) return;
      close.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close.current();
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [anchor, phone]);
  useEffect(() => {
    const list = items(ref.current);
    (list.find((b) => b.getAttribute('aria-checked') === 'true') ?? list[0])?.focus({ preventScroll: true });
  }, []);
  const move = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).getAttribute('role') === 'slider' && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const list = items(ref.current);
    if (!list.length || !['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const at = list.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : e.key === 'ArrowDown' || e.key === 'ArrowRight' ? (at + 1) % list.length : (at - 1 + list.length) % list.length;
    list[next].focus();
  };
  const body = (
    <div
      ref={ref}
      className={['cpop', phone && 'sheet', className].filter(Boolean).join(' ')}
      role="menu"
      aria-label={label}
      onKeyDown={move}
      style={drag ? { transform: `translateY(${drag}px)`, transition: 'none' } : undefined}
      onPointerDown={(e) => {
        // a swipe down from the sheet's top part (its grabber and headings) closes it
        if (!phone || e.pointerType === 'mouse') return;
        const top = ref.current?.getBoundingClientRect().top ?? 0;
        if (e.clientY - top > 72 && ref.current && ref.current.scrollTop > 0) return;
        start.current = e.clientY;
      }}
      onPointerMove={(e) => {
        if (start.current === null) return;
        setDrag(Math.max(0, e.clientY - start.current));
      }}
      onPointerUp={() => {
        if (start.current === null) return;
        start.current = null;
        if (drag > 70) close.current();
        else setDrag(0);
      }}
      onPointerCancel={() => {
        start.current = null;
        setDrag(0);
      }}
    >
      {phone && <span className="cgrab" aria-hidden="true" />}
      {children}
    </div>
  );
  if (!phone) return body;
  return createPortal(
    <div className="csheet-bg" onClick={(e) => e.target === e.currentTarget && close.current()}>
      {body}
    </div>,
    document.querySelector('.app') ?? document.body,
  );
}
