import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpToLine, ChevronLeft, ChevronRight, MoreHorizontal } from 'lucide-react';
import { cx, dropRefusal, groupOfCard } from '../format';
import { m } from '../messages';
import type { Board, Card, Group } from '../types';
import { askWorking, deleteCard, endCard, moveCard, reopenCard, useWorkingAsk } from './actions';

/** The menu keeps this far from the screen's edges, and this far from its button. */
const EDGE = 8;
const GAP = 4;

interface Props {
  card: Card;
  board: Board | undefined;
  /** The first card of its column (for "Al principio"). */
  first: string | null;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  /** After Cerrar or Borrar went through (the open card goes on to the next one). */
  onDone?: (what: 'end' | 'delete') => void;
  className?: string;
}

/**
 * Iteration 10: the card's ⋯ menu. Cerrar (asks first only while it works), Borrar (always asks, and says it stops a
 * session that works), Reabrir an archived card, and Mover a… (the keyboard's way to do what dragging does).
 */
export function CardMenu({ card: c, board, first, toast, upsert, onDone, className }: Props) {
  const [open, setOpen] = useState(false);
  const [sub, setSub] = useState(false);
  const [confirm, setConfirm] = useState<'end' | 'delete' | null>(null);
  const [at, setAt] = useState<{ top: number; right: number; maxHeight: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  // the name on the tile
  const name = c.customer?.name || c.title;
  const group = groupOfCard(c, board);
  const archived = group === 'archived' || !!c.closedAt;
  const groups = board?.groups ?? [];
  const canEnd = !archived && c.kind === 'session' && !!board && !board.customers && !board.routines && groups.includes('archived');
  const canDelete = c.kind === 'note' || c.kind === 'session' && !!board && !board.customers && !board.routines && groups.includes('archived');
  const canReopen = archived && c.kind === 'session';
  const targets = board ? board.columns.map((label, i) => ({ label, group: groups[i] })).filter((t) => t.group && t.group !== group) : [];

  // The menu sits on top of everything (a column scrolls and would cut it): fixed, under its button, or above it when
  // there is more room there; always inside the screen with 8 px to spare, and scrolling when taller than the screen.
  const placeMenu = () => {
    const r = btn.current?.getBoundingClientRect();
    if (!r) return false;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const el = pop.current;
    const maxHeight = vh - 2 * EDGE;
    // its whole height (content and border), even while a smaller max-height cuts it
    const h = Math.min(maxHeight, el ? el.scrollHeight + el.offsetHeight - el.clientHeight : 0);
    const w = el?.offsetWidth ?? 0;
    const below = vh - EDGE - (r.bottom + GAP);
    const above = r.top - GAP - EDGE;
    const top = h <= below || below >= above ? r.bottom + GAP : r.top - GAP - h;
    setAt({ top: Math.max(EDGE, Math.min(top, vh - EDGE - h)), right: Math.max(EDGE, Math.min(vw - r.right, vw - EDGE - w)), maxHeight });
    return r.bottom > 0 && r.top < vh;
  };
  useLayoutEffect(() => {
    if (!open) return setAt(null);
    placeMenu();
  }, [open, sub]);
  // the first item takes the focus once the menu is in place (a hidden element cannot)
  useEffect(() => {
    if (open && at) pop.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    // only when the menu opens or changes page, not when it follows a scroll
  }, [open, sub, !!at]);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e.type === 'pointerdown' && (pop.current?.contains(e.target as Node) || btn.current?.contains(e.target as Node))) return;
      setOpen(false);
    };
    // the page or a column scrolled: the menu follows its button, and closes once the button is out of sight
    const follow = () => {
      if (!placeMenu()) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        btn.current?.focus();
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const items = [...(pop.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
      const i = items.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    };
    document.addEventListener('pointerdown', close);
    window.addEventListener('resize', close);
    document.addEventListener('scroll', follow, true);
    window.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', close);
      window.removeEventListener('resize', close);
      document.removeEventListener('scroll', follow, true);
      window.removeEventListener('keydown', key, true);
    };
  }, [open]);

  const shut = () => {
    setOpen(false);
    setSub(false);
  };
  const end = async (force: boolean) => {
    if (await endCard(c, board, toast, force, () => onDone?.('end'))) onDone?.('end');
  };
  // Borrar stops a working session only after its own question (like Cerrar); one that started working meanwhile asks then
  const askDeleteWorking = () => askWorking({ card: c, action: 'delete', done: () => onDone?.('delete'), back: btn.current });
  const doDelete = async () => {
    const out = await deleteCard(c, toast, false);
    if (out === 'working') askDeleteWorking();
    else if (out) onDone?.('delete');
  };
  const moveTo = (to: Group, before: string | null) => {
    shut();
    if (!board) return;
    // Archivadas is Cerrar: a working session asks first, like the menu's own Cerrar
    if (to === 'archived' && c.kind === 'session' && c.workActive && !dropRefusal(c, board, to)) return setConfirm('end');
    void moveCard(c, board, to, before, toast, false, () => onDone?.('end')).then((ok) => ok && to === 'archived' && onDone?.('end'));
  };

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={cx('cmenu', open && 'on', className)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={m.cardMenu(name)}
        aria-label={m.cardMenu(name)}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setSub(false);
          setOpen((o) => !o);
        }}
      >
        <MoreHorizontal size={16} />
      </button>
      {open && (
        <div ref={pop} className="cmpop" role="menu" aria-label={m.cardMenu(name)} style={at ? { top: at.top, right: at.right, maxHeight: at.maxHeight } : { visibility: 'hidden' }}>
          {sub ? (
            <>
              <button role="menuitem" className="mback" onClick={() => setSub(false)}>
                <ChevronLeft size={15} aria-hidden="true" />
                {m.moveTo}
              </button>
              {first && first !== c.id && (
                <button role="menuitem" onClick={() => group && moveTo(group, first)}>
                  <ArrowUpToLine size={15} aria-hidden="true" />
                  {m.moveTop}
                </button>
              )}
              {targets.map((t) => (
                <button key={t.group} role="menuitem" data-group={t.group} aria-disabled={board && dropRefusal(c, board, t.group) ? 'true' : undefined} onClick={() => moveTo(t.group, null)}>
                  <span className="mi" aria-hidden="true" />
                  {t.label}
                </button>
              ))}
            </>
          ) : (
            <>
              {targets.length > 0 && (
                <button role="menuitem" onClick={() => setSub(true)}>
                  {m.moveTo}
                  <ChevronRight size={15} className="mr" aria-hidden="true" />
                </button>
              )}
              {canReopen && (
                <button
                  role="menuitem"
                  onClick={() => {
                    shut();
                    void reopenCard(c, toast, upsert);
                  }}
                >
                  {m.reopen}
                </button>
              )}
              {canEnd && (
                <button
                  role="menuitem"
                  onClick={() => {
                    shut();
                    if (c.workActive) setConfirm('end');
                    else void end(false);
                  }}
                >
                  {m.endCard}
                </button>
              )}
              {canDelete && (
                <button
                  role="menuitem"
                  className="danger"
                  onClick={() => {
                    shut();
                    if (c.kind === 'session' && c.workActive) askDeleteWorking();
                    else setConfirm('delete');
                  }}
                >
                  {m.deleteCard}
                </button>
              )}
            </>
          )}
        </div>
      )}
      {confirm && (
        <Confirm
          title={confirm === 'delete' ? m.confirmDelete(name) : m.confirmEnd(name)}
          body={confirm === 'delete' ? m.confirmDeleteBody : m.confirmEndBody}
          action={confirm === 'delete' ? m.deleteCard : m.endCard}
          danger={confirm === 'delete'}
          onCancel={() => {
            setConfirm(null);
            btn.current?.focus();
          }}
          onConfirm={() => {
            setConfirm(null);
            if (confirm === 'delete') void doDelete();
            else void end(true);
          }}
        />
      )}
    </>
  );
}

/** Borrar of a session that works: "it stops now", then the DELETE with force (asked once for the whole board). */
export function WorkingConfirm({ toast }: { toast: (text: string) => void }) {
  const ask = useWorkingAsk();
  if (!ask) return null;
  const name = ask.card.customer?.name || ask.card.title;
  const del = ask.action === 'delete';
  const confirmed = () => {
    if (del) return deleteCard(ask.card, toast, true);
    if (ask.board && ask.before !== undefined) return moveCard(ask.card, ask.board, 'archived', ask.before, toast, true);
    return endCard(ask.card, ask.board, toast, true);
  };
  return (
    <Confirm
      title={del ? m.confirmDelete(name) : m.confirmEnd(name)}
      body={del ? m.confirmDeleteWorkingBody : m.confirmEndBody}
      action={del ? m.deleteCard : m.endCard}
      danger={del}
      onCancel={() => {
        askWorking(null);
        ask.back?.focus();
      }}
      onConfirm={() => {
        askWorking(null);
        void confirmed().then((ok) => ok && ask.done?.());
      }}
    />
  );
}

/** A short question before something that cannot be taken back. Escape or a click outside cancels. */
export function Confirm({ title, body, action, danger, onCancel, onConfirm }: { title: string; body: string; action: string; danger?: boolean; onCancel: () => void; onConfirm: () => void }) {
  const ok = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    ok.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [onCancel]);
  return (
    <div
      className="cdlgbg"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="cdlg" role="alertdialog" aria-modal="true" aria-labelledby="cdlg-t" aria-describedby="cdlg-b">
        <h2 id="cdlg-t">{title}</h2>
        <p id="cdlg-b">{body}</p>
        <div className="acts">
          <button className="btn" onClick={onCancel}>
            {m.cancel}
          </button>
          <button ref={ok} className={cx('btn', danger ? 'danger' : 'p')} onClick={onConfirm}>
            {action}
          </button>
        </div>
      </div>
    </div>
  );
}
