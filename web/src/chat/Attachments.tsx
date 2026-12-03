// What he sent with a message (contract §4): its images as thumbnails (up to 4, then "+N" on the last one), its files
// as chips with their name, and one that is gone as "Imagen ya no disponible". A thumbnail opens the viewer: the whole
// screen, zoom, previous and next, download, Esc or a click outside closes it; on a phone pinch zooms and a swipe down
// closes it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Download, FileText, ImageOff, X, ZoomIn, ZoomOut } from 'lucide-react';
import { cx } from '../format';
import { m } from '../messages';
import type { SentAttachment } from './types';

const SHOWN = 4;
const t = () => m.chat.attachments;

export function SentFiles({ list }: { list: SentAttachment[] }) {
  const [open, setOpen] = useState<number | null>(null);
  const images = list.filter((a) => a.kind === 'image');
  const files = list.filter((a) => a.kind !== 'image');
  // the viewer steps through the images that are still there
  const gallery = images.filter((a) => a.available && a.url);
  const shown = images.slice(0, SHOWN);
  const more = images.length - shown.length;
  return (
    <div className="cuatt">
      {shown.length > 0 && (
        <div className={cx('cuimgs', shown.length === 1 && 'one')} data-count={images.length}>
          {shown.map((a, i) => {
            const last = i === shown.length - 1 && more > 0;
            if (!a.available || !a.url)
              return (
                <div key={i} className="cuth gone" role="img" aria-label={`${a.name}: ${t().gone}`} title={a.name}>
                  <ImageOff size={18} aria-hidden="true" />
                  <span>{t().gone}</span>
                </div>
              );
            return (
              <button key={i} type="button" className="cuth" aria-label={t().open(a.name)} title={a.name} onClick={() => setOpen(gallery.indexOf(a))}>
                <img src={a.thumbUrl || a.url} alt={a.name} loading="lazy" decoding="async" draggable={false} />
                {last && <span className="cumore">{t().more(more)}</span>}
              </button>
            );
          })}
        </div>
      )}
      {files.length > 0 && (
        <div className="cufiles">
          {files.map((a, i) =>
            a.available && a.url ? (
              <a key={i} className="cufile" href={a.url} target="_blank" rel="noopener noreferrer" title={a.name}>
                <FileText size={15} aria-hidden="true" />
                <span>{a.name}</span>
              </a>
            ) : (
              <span key={i} className="cufile gone" title={a.name}>
                <FileText size={15} aria-hidden="true" />
                <span>{a.name}</span>
                <em>{t().fileGone}</em>
              </span>
            ),
          )}
        </div>
      )}
      {open !== null && gallery.length > 0 && <Viewer list={gallery} start={Math.max(0, open)} onClose={() => setOpen(null)} />}
    </div>
  );
}

const ZOOMS = [1, 1.5, 2, 3, 4];

/** The full-screen viewer of a message's images. */
function Viewer({ list, start, onClose }: { list: SentAttachment[]; start: number; onClose: () => void }) {
  const [at, setAt] = useState(start);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [drag, setDrag] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const a = list[at];
  const many = list.length > 1;
  const go = useCallback(
    (by: 1 | -1) => {
      if (!many) return;
      setAt((i) => (i + by + list.length) % list.length);
      setZoom(1);
      setPan({ x: 0, y: 0 });
    },
    [many, list.length],
  );
  const zoomBy = useCallback((by: 1 | -1) => {
    setZoom((z) => {
      const i = ZOOMS.findIndex((x) => x >= z - 0.01);
      const next = ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, (i < 0 ? 0 : i) + by))];
      if (next === 1) setPan({ x: 0, y: 0 });
      return next;
    });
  }, []);
  // the focus goes in and comes back where it was; the page under it does not scroll
  useEffect(() => {
    const was = document.activeElement as HTMLElement | null;
    box.current?.focus();
    const body = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = body;
      was?.focus?.({ preventScroll: true });
    };
  }, []);
  // its keys before anything else on the page (a pinned question's Esc, the composer's typing)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key;
      const mine = k === 'Escape' || k === 'ArrowLeft' || k === 'ArrowRight' || k === '+' || k === '=' || k === '-';
      if (!mine) return;
      e.preventDefault();
      e.stopPropagation();
      if (k === 'Escape') onClose();
      else if (k === 'ArrowLeft') go(-1);
      else if (k === 'ArrowRight') go(1);
      else zoomBy(k === '-' ? -1 : 1);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, go, zoomBy]);

  // pointers: one moves the zoomed picture, or swipes (down closes, sideways steps); two pinch
  const pts = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ x: number; y: number; px: number; py: number; dist: number; zoom: number; moved: boolean } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch {
      /* a pointer the browser no longer tracks */
    }
    const p = [...pts.current.values()];
    const dist = p.length === 2 ? Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) : 0;
    gesture.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y, dist, zoom, moved: false };
  };
  const onMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g || !pts.current.has(e.pointerId)) return;
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const p = [...pts.current.values()];
    if (p.length === 2 && g.dist) {
      const d = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
      setZoom(Math.min(4, Math.max(1, (g.zoom * d) / g.dist)));
      g.moved = true;
      return;
    }
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    if (Math.abs(dx) + Math.abs(dy) > 6) g.moved = true;
    if (zoom > 1) setPan({ x: g.px + dx, y: g.py + dy });
    else if (dy > 0 && Math.abs(dy) > Math.abs(dx)) setDrag(dy);
  };
  const onUp = (e: React.PointerEvent) => {
    const g = gesture.current;
    const many2 = pts.current.size > 1;
    pts.current.delete(e.pointerId);
    if (!g || many2 || pts.current.size) {
      if (pts.current.size === 0) gesture.current = null;
      setZoom((z) => (z < 1.05 ? 1 : z));
      return;
    }
    gesture.current = null;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    setDrag(0);
    if (zoom === 1 && dy > 90 && dy > Math.abs(dx)) return onClose();
    if (zoom === 1 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) return go(dx < 0 ? 1 : -1);
    // a click (not a drag) outside the picture closes it
    if (!g.moved && e.target === e.currentTarget) onClose();
  };
  const onCancel = (e: React.PointerEvent) => {
    pts.current.delete(e.pointerId);
    gesture.current = null;
    setDrag(0);
  };

  return createPortal(
    <div ref={box} className="aview" role="dialog" aria-modal="true" aria-label={t().viewer} tabIndex={-1} style={drag ? { background: `rgba(0, 0, 0, ${Math.max(0.35, 0.92 - drag / 400)})` } : undefined}>
      <div className="avbar">
        <span className="avn">
          {many && <b>{t().ofN(at + 1, list.length)}</b>}
          <span title={a.name}>{a.name}</span>
        </span>
        <button className="avb" aria-label={t().zoomOut} title={t().zoomOut} disabled={zoom <= 1} onClick={() => zoomBy(-1)}>
          <ZoomOut size={18} />
        </button>
        <span className="avz" aria-live="polite">{Math.round(zoom * 100)}%</span>
        <button className="avb" aria-label={t().zoomIn} title={t().zoomIn} disabled={zoom >= 4} onClick={() => zoomBy(1)}>
          <ZoomIn size={18} />
        </button>
        <a className="avb" href={a.url} download={a.name} aria-label={t().download} title={t().download}>
          <Download size={18} />
        </a>
        <button className="avb" aria-label={t().close} title={t().close} onClick={onClose}>
          <X size={20} />
        </button>
      </div>
      <div className="avstage" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onCancel} onWheel={(e) => (e.ctrlKey || e.metaKey) && zoomBy(e.deltaY < 0 ? 1 : -1)}>
        <img
          key={a.url}
          src={a.url}
          alt={a.name}
          draggable={false}
          className={cx(zoom > 1 && 'zoomed')}
          style={{ transform: `translate(${pan.x}px, ${pan.y + drag}px) scale(${zoom})` }}
          onDoubleClick={() => (zoom > 1 ? (setZoom(1), setPan({ x: 0, y: 0 })) : setZoom(2))}
        />
      </div>
      {many && (
        <>
          <button className="avb avp" aria-label={t().prev} title={t().prev} onClick={() => go(-1)}>
            <ChevronLeft size={24} />
          </button>
          <button className="avb avx" aria-label={t().next} title={t().next} onClick={() => go(1)}>
            <ChevronRight size={24} />
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}
