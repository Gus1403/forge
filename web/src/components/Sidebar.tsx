// Forge: the left side. The brand with a new session, Para ti with its count, "Buscar o ir a…", the threads in their
// folders (Fijados, then one per board), and the owner's button that opens Configuración. Fijados is in the owner's
// order; each folder in Prioridad lists what works, what finished unread and what needs the owner, then the most recent
// resting threads, and in Manual his order (iteración 16). Rows are dragged to order them (a long press on a touch
// screen), Alt+↑/↓ moves a focused row. A row moves by itself only when its state changes (a FLIP animation), never while
// the pointer is over the list; rows are memoized, so a state frame re-renders only the rows whose card changed.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Archive, Bot, CalendarClock, Check, ChevronRight, CircleAlert, Cpu, Folder, FolderOpen, Inbox, MoreHorizontal, Pin, PinOff, Radio, Search, Settings, SquarePen, SquareTerminal } from 'lucide-react';
import { cardName, compareThreads, cx, isArchived, openQuestions, relative, shortAgo, STATUS_RANK, statusOf, statusReason, type ThreadStatus } from '../format';
import { m } from '../messages';
import { docs, folderAskDone, go, href, IS_MAC, isHiddenQuestion, rename, stored, useFolderAsk, useHiddenVersion, useNow, useRenaming, useSidebarClosed, type ToastAction } from '../store';
import type { Board, Card, DeletedThread, ListMode, Lists, State } from '../types';
import type { Task } from '../chat/types';
import { taskTitle } from '../chat/Controls';
import { Splitter } from './Splitter';
import { CardMenu, focusThread, lifecycle, openMenuAt } from './CardMenu';
import { CrossFade, Glyph, Logo, Spinner } from './Glyph';
import { actedNow, archiveCard, broughtBack, deletedThreads, isArchiving, isGone, patchCard, restoreCard, spent, useMoves, withPatch } from './actions';
import { shownTasks, useCardTasks, useTaskPoller } from './tasks';
import { holdFolders, placesOf, useListHold, useStillTasks, type Row } from './listHold';
import { openPalette } from './Palette';
import { useAutomationSync } from './Automations';
import { needingYou, useAutomations } from '../automations';
import { dropThread, listShown, modeOverride, moveThread, noteFolderModes, orderOverride, rowPlaces, setFolderMode, settleOverrides, useListOverrides } from './listOrder';

interface Props {
  state: State;
  cards: Card[];
  waiting: number;
  selected: string | null;
  /** Para ti, Automatizaciones or Configuración is what the main area shows (their row is marked). */
  current: 'inbox' | 'automations' | 'config' | 'new' | null;
  phone: boolean;
  touch: boolean;
  owner: { name: string; warn: boolean };
  toast: (text: string, action?: ToastAction) => void;
  upsert: (card: Card) => void;
}

/** The order the list shows its rows in, for ↑/↓ outside text fields (App reads it). */
export let visibleIds: string[] = [];

const CLOSED_KEY = 'forge.folders.closed';
const readClosed = (): Set<string> => {
  try {
    return new Set(JSON.parse(stored.get(CLOSED_KEY) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
};

interface FolderView {
  id: string;
  /** The list it is for the server: `pinned` or the board's id. */
  list: string;
  label: string;
  mode: ListMode | 'pinned';
  rows: Row[];
  /** Every thread that belongs to it now. */
  items: { card: Card; status: ThreadStatus; archived: boolean }[];
  restHidden: number;
  archived: Row[];
  /** What he deleted from it and can still restore, newest first. */
  deleted: DeletedThread[];
  /** Every live row in its order (the ones behind "Mostrar N más" too). */
  all: string[];
  working: number;
  /** Sessions with an open question of their own; what only finished keeps its dot and is not counted. */
  yours: number;
}

/** A list's rows in the owner's order (ids he has not placed keep Forge's order after his). */
const byOwner = <T extends { card: Card }>(rows: T[], ids: string[]) => {
  const at = new Map(ids.map((id, i) => [id, i]));
  return rows.map((x, i) => ({ x, i })).sort((a, b) => (at.get(a.x.card.id) ?? 1e9 + a.i) - (at.get(b.x.card.id) ?? 1e9 + b.i)).map((y) => y.x);
};

/** Fijados first (pinned and not archived), then one folder per board; a pinned thread is not repeated in its folder. */
function buildFolders(cards: Card[], boards: Board[], selected: string | null, more: Set<string>, lists: Lists | undefined, dragging: boolean): FolderView[] {
  const boardOf = (c: Card) => boards.find((b) => b.id === c.board) ?? boards[0];
  // the 10 points, 8: automations live on their own screen; an automation's session thread shows in the list only while
  // it needs him or has an unread result, in its own small section at the top
  const isAuto = (c: Card) => c.kind === 'routine' || !!boardOf(c)?.routines;
  const all = cards.filter((c) => !isGone(c.id) && c.kind !== 'note').map((raw) => {
    const card = withPatch(raw);
    const archived = isArchived(card, boardOf(card)) || isArchiving(card.id);
    return { card, archived, status: archived ? ('rest' as ThreadStatus) : statusOf(card, isHiddenQuestion) };
  });
  const order = (list: typeof all) => list.slice().sort((a, b) => compareThreads(a.card, b.card, a.status, b.status));
  const folders: { id: string; list: string; label: string; mode: ListMode | 'pinned'; items: typeof all }[] = [
    { id: 'pin', list: 'pinned', label: m.forge.pinned, mode: 'pinned', items: all.filter((x) => x.card.pinned && !x.archived) },
    ...boards.filter((b) => !b.routines).map((b) => ({ id: b.id, list: b.id, label: b.customers ? m.forge.customersFolder : b.name, mode: modeOverride(b.id) ?? lists?.folders[b.id]?.mode ?? ('priority' as ListMode), items: all.filter((x) => boardOf(x.card)?.id === b.id && !isAuto(x.card) && !(x.card.pinned && !x.archived)) })),
  ];
  const deleted = deletedThreads();
  return folders
    .filter((f) => f.id !== 'pin' || f.items.length || dragging)
    .map((f) => {
      const owned = f.mode !== 'priority';
      const ids = orderOverride(f.list) ?? (f.mode === 'pinned' ? lists?.pinned : lists?.folders[f.list]?.ids) ?? [];
      // the owner's order (Fijados, a folder in Manual) never moves by itself
      const live = owned ? byOwner(order(f.items.filter((x) => !x.archived)), ids) : order(f.items.filter((x) => !x.archived));
      const active = owned ? [] : live.filter((x) => STATUS_RANK[x.status] < 3);
      const rest = owned ? live : live.filter((x) => STATUS_RANK[x.status] >= 3);
      const cap = more.has(f.id) || f.mode === 'pinned' ? Infinity : owned ? 12 : Math.max(5, 12 - active.length);
      const shown = rest.slice(0, cap);
      // the open thread always shows, wherever it sits, and so does one he just brought back
      const sel = rest.slice(shown.length).filter((x) => x.card.id === selected || broughtBack.has(x.card.id));
      const archived = f.items.filter((x) => x.archived).sort((a, b) => (Date.parse(b.card.closedAt ?? b.card.since ?? '') || 0) - (Date.parse(a.card.closedAt ?? a.card.since ?? '') || 0));
      const rows = [...active, ...shown, ...sel];
      return {
        id: f.id,
        list: f.list,
        label: f.label,
        mode: f.mode,
        items: f.items,
        rows: rows.map(({ card, status }) => ({ card, status })),
        restHidden: rest.length - shown.length - sel.length,
        archived: archived.map(({ card, status }) => ({ card, status })),
        deleted: f.id === 'pin' ? [] : deleted.filter((x) => (boards.find((b) => b.id === x.board) ?? boards[0])?.id === f.id),
        all: live.map((x) => x.card.id),
        working: live.filter((x) => x.status === 'work').length,
        yours: live.filter((x) => openQuestions(x.card, isHiddenQuestion).length > 0).length,
      };
    });
}

/** Where a drop goes: a list and a place in it, and where the line that shows it is drawn. */
interface Target {
  list: string;
  before?: string;
  after?: string;
  position?: 'top';
  /** The line's top, in the list's scrolled coordinates, and the folder's left and width. */
  y: number;
}
const HOLD_MS = 380;
const EDGE = 36;

/**
 * Drag a row to order it (iteración 16): with a mouse once it moved a few pixels, on a touch screen after a long press
 * (a scroll before it is a scroll). A line shows where it goes; the list scrolls near its edges; Esc cancels.
 * The places are Fijados and the row's own folder.
 */
function useRowDrag(list: React.RefObject<HTMLDivElement | null>, byId: Map<string, Card>, onDrop: (c: Card, t: Target) => void) {
  const [drag, setDrag] = useState<{ id: string; x: number; y: number; target: Target | null } | null>(null);
  const live = useRef<{ id: string; x: number; y: number; target: Target | null } | null>(null);
  live.current = drag;
  // the latest cards and drop, read when a drag starts: `begin` stays the same function, so rows do not re-render
  const cardsRef = useRef(byId);
  cardsRef.current = byId;
  const dropRef = useRef(onDrop);
  dropRef.current = onDrop;
  const begin = useCallback(
    (e: React.PointerEvent, id: string) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest('button, input, .acts')) return;
      const el = list.current;
      const card = cardsRef.current.get(id);
      if (!el || !card || card.closedAt) return;
      const touch = e.pointerType !== 'mouse';
      const start = { x: e.clientX, y: e.clientY };
      let started = false;
      let timer: number | undefined;
      let raf = 0;
      let at = { x: e.clientX, y: e.clientY };
      const lists = new Set(['pin', card.board]);
      const targetAt = (y: number): Target | null => {
        const box = el.getBoundingClientRect();
        for (const fold of el.querySelectorAll<HTMLElement>('.fold[data-folder]')) {
          const f = fold.dataset.folder!;
          const r = fold.getBoundingClientRect();
          if (y < r.top || y > r.bottom || !lists.has(f)) continue;
          const rows = [...fold.querySelectorAll<HTMLElement>(':scope > .row[data-id]:not(.arch):not(.left)')];
          const listId = f === 'pin' ? 'pinned' : f;
          const top = (n: HTMLElement) => n.getBoundingClientRect().top - box.top + el.scrollTop;
          if (!rows.length) {
            const zone = fold.querySelector<HTMLElement>('.dropzone') ?? fold;
            return { list: listId, position: 'top', y: top(zone) + zone.offsetHeight / 2 };
          }
          for (const row of rows) {
            const rr = row.getBoundingClientRect();
            if (y < rr.top + rr.height / 2) return { list: listId, before: row.dataset.id!, y: top(row) };
          }
          const last = rows[rows.length - 1];
          return { list: listId, after: last.dataset.id!, y: top(last) + last.offsetHeight };
        }
        return null;
      };
      const show = () => {
        const t = targetAt(at.y);
        const next = { id, x: at.x, y: at.y, target: t };
        live.current = next;
        setDrag(next);
      };
      // near the list's top or bottom edge it scrolls, faster closer to the edge
      const scroll = () => {
        const box = el.getBoundingClientRect();
        const d = at.y < box.top + EDGE ? at.y - (box.top + EDGE) : at.y > box.bottom - EDGE ? at.y - (box.bottom - EDGE) : 0;
        if (d) {
          el.scrollTop += Math.max(-18, Math.min(18, d / 2));
          show();
        }
        raf = requestAnimationFrame(scroll);
      };
      const startDrag = () => {
        started = true;
        document.body.classList.add('dragging-row');
        show();
        raf = requestAnimationFrame(scroll);
      };
      const noScroll = (ev: TouchEvent) => started && ev.preventDefault();
      const move = (ev: PointerEvent) => {
        at = { x: ev.clientX, y: ev.clientY };
        if (!started) {
          const far = Math.hypot(at.x - start.x, at.y - start.y);
          // a touch that moves before the long press is a scroll; a mouse starts dragging after a few pixels
          if (touch && far > 8) return stop(false);
          if (!touch && far > 5) startDrag();
          return;
        }
        ev.preventDefault();
        show();
      };
      const stop = (drop: boolean) => {
        window.clearTimeout(timer);
        cancelAnimationFrame(raf);
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', cancel);
        window.removeEventListener('keydown', key, true);
        window.removeEventListener('touchmove', noScroll);
        document.body.classList.remove('dragging-row');
        const t = live.current?.target ?? null;
        if (started) {
          // the click that ends a drag does not open the thread
          const eat = (ev: MouseEvent) => {
            ev.preventDefault();
            ev.stopPropagation();
          };
          window.addEventListener('click', eat, { capture: true, once: true });
          window.setTimeout(() => window.removeEventListener('click', eat, true), 0);
        }
        live.current = null;
        setDrag(null);
        if (started && drop && t) dropRef.current(card, t);
      };
      const up = () => stop(true);
      const cancel = () => stop(false);
      const key = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape') return;
        ev.preventDefault();
        ev.stopPropagation();
        stop(false);
      };
      window.addEventListener('pointermove', move, { passive: false });
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', cancel);
      window.addEventListener('keydown', key, true);
      window.addEventListener('touchmove', noScroll, { passive: false });
      if (touch) timer = window.setTimeout(() => {
        navigator.vibrate?.(10);
        startDrag();
      }, HOLD_MS);
    },
    [list],
  );
  return { drag, begin };
}

export function Sidebar({ state, cards, waiting, selected, current, phone, touch, owner, toast, upsert }: Props) {
  // closed on a desk (the toggle): out of the tab order and the reading order while it slides away
  const closed2 = useSidebarClosed() && !phone;
  useHiddenVersion();
  const autos = useAutomations();
  useAutomationSync(cards);
  // one badge, the size of the screen's "Te necesitan" group: the automations with an open question
  const need = needingYou(autos.list, cards, isHiddenQuestion);
  useMoves();
  useListOverrides();
  const [closed, setClosed] = useState(readClosed);
  const [more, setMore] = useState<Set<string>>(() => new Set());
  const [archOpen, setArchOpen] = useState<Set<string>>(() => new Set());
  const [delOpen, setDelOpen] = useState<Set<string>>(() => new Set());
  const [kids, setKids] = useState<Set<string>>(() => new Set());
  const slides = useRef<Animation[]>([]);
  const { held, handlers } = useListHold(slides);
  const still = useRef<FolderView[]>([]);
  const stillMore = useRef(more);
  const stillOrder = useRef(new Map<string, { ids?: string[]; mode?: ListMode }>());
  const list = useRef<HTMLDivElement>(null);
  // the same board objects while the boards do not change, so a state frame re-renders only the rows that changed
  const boardsKey = JSON.stringify(state.boards);
  const boards = useMemo(() => state.boards, [boardsKey]);
  const boardById = useMemo(() => new Map(boards.map((b) => [b.id, b])), [boards]);
  const byId = useMemo(() => new Map(cards.map((c) => [c.id, withPatch(c)])), [cards]);
  const onDrop = useCallback(
    (c: Card, t: Target) => {
      const { y: _y, ...place } = t;
      // a drop where it already is changes nothing
      const at = rowPlaces.get(c.id);
      if (at && at.list === place.list && (place.before === c.id || place.after === c.id || place.before === at.next || place.after === at.prev)) return;
      void dropThread(c, place, toast, upsert);
    },
    [toast, upsert],
  );
  const { drag, begin } = useRowDrag(list, byId, onDrop);
  // With nothing pinned, a drag shows an empty Fijados above the folders. The list must not jump under the pointer:
  // the zone opens above the view (scrolled by its height, with room at the bottom for it) and the pointer reaches
  // it by dragging up to the edge, which scrolls; when the drag ends the list goes back to where it was.
  const dragging = !!drag;
  const pinRoom = useRef(0);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    if (dragging) {
      const zone = el.querySelector<HTMLElement>('.fold.nopins[data-folder="pin"]');
      if (!zone) return;
      // what it pushed the folders down by: from its top to the next folder's top (margins collapse in between)
      const next = zone.nextElementSibling as HTMLElement | null;
      const h = next ? next.getBoundingClientRect().top - zone.getBoundingClientRect().top : zone.getBoundingClientRect().height;
      pinRoom.current = h;
      // room at the bottom for that scroll, also when the list is shorter than its box (scrollHeight is never less
      // than the box, so the content's end is read from the last folder)
      const pad = parseFloat(getComputedStyle(el).paddingBottom || '0');
      const folds = el.querySelectorAll<HTMLElement>(':scope > .fold');
      const end = folds.length ? folds[folds.length - 1].getBoundingClientRect().bottom - el.getBoundingClientRect().top + el.scrollTop + pad : el.scrollHeight;
      const short = el.scrollTop + h + el.clientHeight - end;
      if (short > 0) el.style.paddingBottom = `${pad + short}px`;
      el.scrollTop += h;
    } else if (pinRoom.current) {
      el.scrollTop = Math.max(0, el.scrollTop - pinRoom.current);
      el.style.paddingBottom = '';
      pinRoom.current = 0;
    }
  }, [dragging]);
  const now = buildFolders(cards, boards, selected, more, state.lists, dragging);
  // what he did moves the list once: the threads he acted on, and the folders whose order, or how many they show, he just
  // chose (what comes after, the server's answer too, waits like the rest)
  const acts = actedNow();
  const chosen = new Map(now.map((f) => [f.list, { ids: orderOverride(f.list), mode: modeOverride(f.list) }]));
  const chose = (list: string) => {
    const [was, is] = [stillOrder.current.get(list), chosen.get(list)];
    return (!!is?.ids && is.ids !== was?.ids) || (!!is?.mode && is.mode !== was?.mode);
  };
  const was = placesOf(still.current, acts);
  const folders = holdFolders(now, held && still.current.length ? still.current : null, {
    selected,
    dragging,
    acted: (id) => acts.includes(id),
    mine: (f) => chose(f.list) || more.has(f.id) !== stillMore.current.has(f.id),
  });
  const is = placesOf(folders, acts);
  for (const id of acts) if (is.get(id) !== was.get(id)) spent(id);
  stillOrder.current = chosen;
  still.current = folders.filter((f) => f.id !== 'pin' || f.rows.length || !dragging);
  stillMore.current = more;
  const shown = folders.flatMap((f) => (closed.has(f.id) ? [] : [...f.rows, ...(archOpen.has(f.id) ? f.archived : [])]));
  visibleIds = shown.filter((r) => !r.left).map((r) => r.card.id);
  // where each row is, for the ⋯ menu's Mover …, Alt+↑/↓ and the drop: its list, its neighbours, that list's order
  rowPlaces.clear();
  listShown.clear();
  noteFolderModes(state.lists?.folders);
  for (const f of now) {
    listShown.set(f.list, f.all);
    f.all.forEach((id, i) => rowPlaces.set(id, { list: f.list, mode: f.mode, prev: f.all[i - 1] ?? null, next: f.all[i + 1] ?? null, index: i }));
  }
  useTaskPoller(cards, selected, true);
  // the server's next order (a new state frame) replaces what showed while it answered
  useEffect(() => settleOverrides(), [state.lists]);

  const flip = (set: Set<string>, id: string) => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };
  const toggleFolder = (id: string) =>
    setClosed((s) => {
      const next = flip(s, id);
      stored.set(CLOSED_KEY, JSON.stringify([...next]));
      return next;
    });
  const toggleKids = useCallback((id: string) => setKids((s) => flip(s, id)), []);
  // ⌘K chose a folder: open it and bring it to the top of the list, once (after it is drawn open: closed, the list may
  // be too short to scroll at all)
  const ask = useFolderAsk();
  const scrollTo = useRef<string | null>(null);
  useEffect(() => {
    if (!ask) return;
    folderAskDone();
    scrollTo.current = ask.id;
    setClosed((s) => {
      if (!s.has(ask.id)) return new Set(s);
      const next = new Set(s);
      next.delete(ask.id);
      stored.set(CLOSED_KEY, JSON.stringify([...next]));
      return next;
    });
  }, [ask]);
  useLayoutEffect(() => {
    const id = scrollTo.current;
    if (!id || closed.has(id)) return;
    scrollTo.current = null;
    list.current?.querySelector(`.fold[data-folder="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'start' });
  }, [closed]);

  // FLIP: a row that changed place slides from where it was. Positions are read once per commit (one layout), then
  // the animations are started; nothing moves while the order is the same or the owner asked for less motion.
  const tops = useRef(new Map<string, number>());
  const sig = useRef('');
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const rows = [...el.querySelectorAll<HTMLElement>('.row[data-id]')];
    const now = new Map(rows.map((r) => [r.dataset.id!, r.offsetTop]));
    const order = rows.map((r) => r.dataset.id).join('|');
    if (order !== sig.current && sig.current && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      slides.current = slides.current.filter((a) => a.playState === 'running');
      for (const r of rows) {
        const was = tops.current.get(r.dataset.id!);
        const d = was === undefined ? 0 : was - now.get(r.dataset.id!)!;
        if (Math.abs(d) > 1 && Math.abs(d) < 900) slides.current.push(r.animate([{ transform: `translateY(${d}px)` }, { transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2,.7,.3,1)' }));
      }
    }
    sig.current = order;
    tops.current = now;
  });

  // Alt+↑ / Alt+↓ on a focused row moves it one place in its list (the focus stays on it)
  const onKey = (e: React.KeyboardEvent) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    const id = (e.target as HTMLElement).closest<HTMLElement>('.row[data-id]:not(.arch)')?.dataset.id;
    const c = id ? byId.get(id) : undefined;
    if (!c) return;
    e.preventDefault();
    e.stopPropagation();
    moveThread(c, e.key === 'ArrowUp' ? 'up' : 'down', toast, upsert);
  };

  const tool = state.tool.name || m.forge.brand;
  const dragged = drag ? byId.get(drag.id) : undefined;

  return (
    <aside className="side" id="forge-sidebar" aria-label={m.forge.sidebar} {...(closed2 ? { inert: '' as unknown as boolean } : {})}>
      {!phone && <Splitter pane="side" />}
      <div className="brand">
        <Logo />
        <b>{tool}</b>
        <span className="sp" />
        {phone && (
          <button className="ib" title={m.forge.search} aria-label={m.forge.search} onClick={openPalette}>
            <Search size={17} />
          </button>
        )}
      </div>
      {/* (the phone reaches Para ti from its bar at the bottom; Automatizaciones from here, at the top of the list) */}
      <nav className="nav" aria-label={m.forge.sidebar}>
        {/* owner 2026-11-13, like the Codex app: a new chat is the first entry (the header keeps the mark and, on a desk,
            the sidebar toggle at its right) */}
        <a className={cx('navrow', current === 'new' && 'on')} href={href.create()} aria-current={current === 'new' ? 'page' : undefined} data-nav="new">
          <SquarePen size={15} aria-hidden="true" />
          {m.forge.newChat}
          {!phone && <kbd>{IS_MAC ? '⌘N' : 'Ctrl+N'}</kbd>}
        </a>
        {!phone && (
          <a className={cx('navrow', current === 'inbox' && 'on')} href={href.inbox} aria-current={current === 'inbox' ? 'page' : undefined} data-nav="inbox">
            <Inbox size={15} aria-hidden="true" />
            {m.forge.paraTi}
            {waiting > 0 && <span className="cnt">{waiting}</span>}
          </a>
        )}
        <a className={cx('navrow', current === 'automations' && 'on')} href={href.automations} aria-current={current === 'automations' ? 'page' : undefined} data-nav="automations">
          <CalendarClock size={15} aria-hidden="true" />
          {m.auto.title}
          {need.length > 0 && (
            <span className="cnt" title={m.auto.needN(need.length)} aria-label={m.auto.needN(need.length)}>
              {need.length}
            </span>
          )}
        </a>
        {!phone && (
          <button className="navrow" onClick={openPalette} data-nav="search">
            <Search size={15} aria-hidden="true" />
            {m.forge.search}
            <kbd>{m.forge.searchKey}</kbd>
          </button>
        )}
      </nav>
      <div
        className={cx('list', drag && 'dragging')}
        ref={list}
        data-hold={held ? '1' : undefined}
        {...handlers}
        onKeyDown={onKey}
      >
        {folders.map((f) => {
          const isClosed = closed.has(f.id) && !(drag && f.id === 'pin');
          const working = f.working;
          return (
            <section key={f.id} className={cx('fold', drag && f.id === 'pin' && !f.rows.length && 'nopins')} data-folder={f.id} data-mode={f.mode} aria-label={f.label}>
              <div className="sech">
                <button className={cx('sec', isClosed && 'closed')} aria-expanded={!isClosed} onClick={() => toggleFolder(f.id)}>
                  {/* the 10 points, 7: each folder's own icon (Fijados a pin), open or closed */}
                  {f.id === 'pin' ? <Pin size={14} className="fic" aria-hidden="true" /> : isClosed ? <Folder size={14} className="fic" aria-hidden="true" /> : <FolderOpen size={14} className="fic" aria-hidden="true" />}
                  <span className="sl">{f.label}</span>
                  <span className="n">
                    {working > 0 && (
                      <span className="nw" title={m.forge.folderWorking(working)} aria-label={m.forge.folderWorking(working)} onClick={touch ? (e) => { e.stopPropagation(); toast(m.forge.folderWorking(working)); } : undefined}>
                        <Spinner size={11} />
                        {working}
                      </span>
                    )}
                    {f.yours > 0 && (
                      <span className="ny" title={m.forge.folderYours(f.yours)} aria-label={m.forge.folderYours(f.yours)} onClick={touch ? (e) => { e.stopPropagation(); toast(m.forge.folderYours(f.yours)); } : undefined}>
                        <i />
                        {f.yours}
                      </span>
                    )}
                  </span>
                </button>
                {f.mode !== 'pinned' && <FolderTools folder={f.list} label={f.label} mode={f.mode} closed={isClosed} onToggle={() => toggleFolder(f.id)} canCreate toast={toast} />}
              </div>
              {!isClosed && (
                <>
                  {drag && f.id === 'pin' && !f.rows.length && <div className="dropzone">{m.forge.order.dropToPin}</div>}
                  {f.rows.map(({ card, status, left }) => (
                    <ThreadRow
                      key={card.id}
                      left={left}
                      card={card}
                      status={status}
                      board={boardById.get(card.board)}
                      selected={card.id === selected}
                      kidsOpen={kids.has(card.id)}
                      onKids={toggleKids}
                      touch={touch}
                      toast={toast}
                      upsert={upsert}
                      onDragStart={begin}
                      dragging={drag?.id === card.id}
                    />
                  ))}
                  {f.restHidden > 0 && (
                    <button className="more" onClick={() => setMore((s) => flip(s, f.id))}>
                      {m.forge.showMore(f.restHidden)}
                    </button>
                  )}
                  {more.has(f.id) && f.restHidden <= 0 && f.rows.length > 12 && (
                    <button className="more" onClick={() => setMore((s) => flip(s, f.id))}>
                      {m.forge.showLess}
                    </button>
                  )}
                  {f.archived.length > 0 && (
                    <button className="more" aria-expanded={archOpen.has(f.id)} data-archived={f.id} onClick={() => setArchOpen((s) => flip(s, f.id))}>
                      {archOpen.has(f.id) ? m.forge.archivedHide : m.forge.archivedN(f.archived.length)}
                    </button>
                  )}
                  {archOpen.has(f.id) &&
                    f.archived.map(({ card, status, left }) => (
                      <ThreadRow key={card.id} left={left} card={card} status={status} board={boardById.get(card.board)} selected={card.id === selected} kidsOpen={false} onKids={toggleKids} touch={touch} toast={toast} upsert={upsert} archived />
                    ))}
                  {f.deleted.length > 0 && (
                    <button className="more" aria-expanded={delOpen.has(f.id)} data-deleted={f.id} onClick={() => setDelOpen((s) => flip(s, f.id))}>
                      {delOpen.has(f.id) ? m.forge.deletedHide : m.forge.deletedN(f.deleted.length)}
                    </button>
                  )}
                  {delOpen.has(f.id) && f.deleted.map((x) => <DeletedRow key={x.id} item={x} toast={toast} upsert={upsert} />)}
                </>
              )}
            </section>
          );
        })}
        {drag?.target && <div className="dropline" style={{ top: drag.target.y }} aria-hidden="true" />}
      </div>
      {drag && dragged && (
        <div className="dghost" style={{ left: drag.x + 12, top: drag.y - 14 }} aria-hidden="true">
          {cardName(dragged)}
        </div>
      )}
      {!phone && (
        <div className="foot">
          <a className={cx('navrow owner', current === 'config' && 'on')} href={href.config()} aria-current={current === 'config' ? 'page' : undefined} data-nav="config" title={m.forge.owner}>
            <span className={cx('av', owner.warn && 'warn')} aria-hidden="true">
              {owner.name.charAt(0).toUpperCase()}
            </span>
            <span className="on">{owner.name}</span>
            <span className="sp" />
            <Settings size={15} className="gear" aria-hidden="true" />
          </a>
        </div>
      )}
    </aside>
  );
}

/**
 * A folder's two tools at the right of its header (on hover, always on a touch screen): ⋯, its menu (the sort mode,
 * Prioridad or Manual, and Contraer / Expandir), and a new session in this folder ("¿Qué hacemos en Programas?").
 */
function FolderTools({ folder, label, mode, closed, onToggle, canCreate, toast }: { folder: string; label: string; mode: ListMode; closed: boolean; onToggle: () => void; canCreate: boolean; toast: (text: string, action?: ToastAction) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      box.current?.querySelector<HTMLElement>('.sortb')?.focus();
    };
    document.addEventListener('pointerdown', away, true);
    window.addEventListener('keydown', key, true);
    box.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus();
    return () => {
      document.removeEventListener('pointerdown', away, true);
      window.removeEventListener('keydown', key, true);
    };
  }, [open]);
  const t = m.forge.order;
  const st = m.forge.start;
  return (
    <div className="sortw" ref={box}>
      <button className={cx('ib sortb', mode === 'manual' && 'manual', open && 'on')} aria-haspopup="menu" aria-expanded={open} title={st.folderMenu(label)} aria-label={st.folderMenu(label)} onClick={() => setOpen((o) => !o)}>
        <MoreHorizontal size={13} aria-hidden="true" />
      </button>
      {canCreate && (
        <a className="ib newf" href={href.create(folder)} title={st.newIn(label)} aria-label={st.newIn(label)}>
          <SquarePen size={12} aria-hidden="true" />
        </a>
      )}
      {open && (
        <div className="sortm" role="menu" aria-label={st.folderMenu(label)}>
          <div className="mh">{t.sortOf(label)}</div>
          {(['priority', 'manual'] as const).map((k) => (
            <button
              key={k}
              role="menuitemradio"
              aria-checked={mode === k}
              data-mode={k}
              onClick={() => {
                setOpen(false);
                if (k !== mode) void setFolderMode(folder, k, toast);
              }}
            >
              <span className="ml">
                {t.modes[k]}
                <small>{k === 'priority' ? t.priorityHint : t.manualHint}</small>
              </span>
              {mode === k && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
          <hr />
          <button
            role="menuitem"
            data-act="fold"
            onClick={() => {
              setOpen(false);
              onToggle();
            }}
          >
            <span className="ml">{closed ? st.expand : st.collapse}</span>
          </button>
        </div>
      )}
    </div>
  );
}

interface RowProps {
  card: Card;
  status: ThreadStatus;
  board: Board | undefined;
  selected: boolean;
  kidsOpen: boolean;
  onKids: (id: string) => void;
  touch: boolean;
  toast: (text: string, action?: ToastAction) => void;
  upsert: (card: Card) => void;
  /** Pointer down on the row: it may become a drag (archived rows are not dragged). */
  onDragStart?: (e: React.PointerEvent, id: string) => void;
  dragging?: boolean;
  archived?: boolean;
  /** It is no longer here: it keeps its place, dimmed, until the pointer leaves the list. */
  left?: boolean;
}

/** One thread: its name, one glyph (or its time at rest), and on hover Fijar, Archivar and ⋯. Memoized by its card. */
const ThreadRow = memo(function ThreadRow({ card: c, status, board, selected, kidsOpen, onKids, touch, toast, upsert, onDragStart, dragging, archived, left: moved }: RowProps) {
  // Render counter for verify.mjs (only counts when the check asks for it).
  const perf = (window as { __forjaPerf?: { tiles: number } }).__forjaPerf;
  if (perf) perf.tiles++;
  const tasks = useCardTasks(c.id);
  // (held with the list, too: a task that ends or starts does not push the rows below)
  const kids = useStillTasks(useMemo(() => (c.conversation ? shownTasks(tasks) : []), [tasks, c.conversation]), kidsOpen);
  const renaming = useRenaming(c.id, 'row');
  // (the one whose name he is writing keeps its box: making it inert would take the cursor away and save half a name)
  const left = moved && !renaming;
  const name = cardName(c);
  const life = lifecycle(c, board);
  // the 10 points, 7: a right-click opens the row's ⋯ menu at the pointer (a desk; a long press on touch is the drag)
  const strong = status === 'work' || status === 'ask' || status === 'done';
  return (
    <>
      <div
        className={cx('row', selected && 'sel', strong && 'strong', archived && 'arch', dragging && 'dragged', left && 'left')}
        {...(left ? { inert: '' as unknown as boolean } : {})}
        data-id={c.id}
        data-place={c.id}
        data-status={status}
        onPointerDown={!archived && !renaming && onDragStart ? (e) => onDragStart(e, c.id) : undefined}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button, input')) return;
          e.preventDefault();
          rename.start(c.id, 'row');
        }}
        onContextMenu={
          !touch && !renaming
            ? (e) => {
                e.preventDefault();
                openMenuAt(c.id, e.clientX, e.clientY);
              }
            : undefined
        }
      >
        {kids.length > 0 ? (
          <button className={cx('tw has', kidsOpen && 'open')} aria-expanded={kidsOpen} aria-label={kidsOpen ? m.forge.collapse(name) : m.forge.expand(name)} onClick={() => onKids(c.id)}>
            <ChevronRight size={11} aria-hidden="true" />
          </button>
        ) : (
          <span className="tw" />
        )}
        {renaming ? (
          <RenameBox card={c} where="row" toast={toast} upsert={upsert} />
        ) : (
          <a
            className="t"
            href={href.card(c.id)}
            aria-current={selected ? 'page' : undefined}
            draggable={false}
            title={name}
            // owner 2026-12-07: every mark says why; pointing anywhere on the row shows it beside the name
            onPointerEnter={(e) => (e.currentTarget.title = [name, statusReason(c, status, Date.now(), isHiddenQuestion)].filter(Boolean).join(' · '))}
          >
            {/* the name truncates in its own box: the link's ::after (the whole row's hit area) stays out of it */}
            <CrossFade className="tn" text={name} fade={c.nameSource === 'auto'} />
            {/* the 10 points, 5: what needs him says so beside the name (its ? ring stays) */}
            {status === 'ask' && <span className="need">{m.forge.glyph.ask}</span>}
          </a>
        )}
        {!touch && !renaming && (
          <span className="acts">
            <button className="ib" title={c.pinned ? m.forge.unpin : m.forge.pin} aria-label={c.pinned ? m.forge.unpin : m.forge.pin} data-act="pin" onClick={() => void patchCard(c, { pinned: !c.pinned }, toast, upsert, c.pinned ? m.forge.unpinned : m.forge.pinned1)}>
              {c.pinned ? <PinOff size={13} /> : <Pin size={13} />}
            </button>
            {life.canEnd && (
              <button className="ib" title={m.forge.archive} aria-label={m.forge.archive} data-act="archive" onClick={() => archiveCard(c, toast, upsert, () => focusThread(c.id, 'row', 'archive'))}>
                <Archive size={13} />
              </button>
            )}
            <CardMenu card={c} where="row" />
          </span>
        )}
        {!renaming && <RowMark card={c} status={status} touch={touch} toast={toast} />}
      </div>
      {kids.length > 0 && kidsOpen && <KidRows cardId={c.id} kids={kids} />}
    </>
  );
});

/** A deleted thread under its folder: when he deleted it, how long it can still come back, and Restaurar. */
function DeletedRow({ item: x, toast, upsert }: { item: DeletedThread; toast: (text: string, action?: ToastAction) => void; upsert: (card: Card) => void }) {
  const now = useNow();
  // (a thread nobody named comes with its technical name)
  const name = cardName({ id: x.id, title: x.name, name: null });
  // (this clock ticks now and then: it may still be before the delete)
  const days = Math.max(1, Math.ceil((Date.parse(x.purgeAt) - Math.max(now, Date.parse(x.deletedAt))) / 86400000 - 0.001));
  return (
    <div className="drow" data-deleted-id={x.id} data-place={`deleted ${x.id}`}>
      <span className="dt">
        <span className="dn" title={name}>
          {name}
        </span>
        <small>
          {[m.forge.deletedAgo(relative(x.deletedAt, now)), m.forge.daysLeft(days)].join(' · ')}
          {!x.conversationKept && <span> {m.forge.conversationLost}</span>}
        </small>
      </span>
      <button className="b sm" aria-label={m.forge.restoreOf(name)} onClick={() => void restoreCard({ ...x, name }, toast, upsert)}>
        {m.forge.restore}
      </button>
    </div>
  );
}

/** The row's glyph (or its time at rest), saying why in words: the title on hover, a toast on a tap (owner 2026-12-07). */
function RowMark({ card: c, status, touch, toast }: { card: Card; status: ThreadStatus; touch: boolean; toast: (text: string) => void }) {
  const now = useNow();
  const reason = statusReason(c, status, now, isHiddenQuestion);
  const tell = touch && reason
    ? (e: { preventDefault: () => void; stopPropagation: () => void }) => {
        e.preventDefault();
        e.stopPropagation();
        toast(reason);
      }
    : undefined;
  if (status === 'rest')
    return (
      <span className={cx('ago', tell && 'tap')} title={reason || undefined} data-reason={reason || undefined} onClick={tell}>
        {shortAgo(c.closedAt ?? c.since ?? c.customer?.lastAt ?? c.activityAt, now)}
      </span>
    );
  return (
    <span className={cx('g', tell && 'tap')} title={reason} data-reason={reason} onClick={tell}>
      <Glyph status={status} label={reason} />
    </span>
  );
}

const KIND_ICON = { agent: Bot, lane: Cpu, shell: SquareTerminal, monitor: Radio } as const;

/** The thread's background work nested under it, each with its own spinner or check; a click opens its steps. */
function KidRows({ cardId, kids }: { cardId: string; kids: Task[] }) {
  return (
    <div className="kid" role="group">
      {kids.map((k) => {
        const Icon = KIND_ICON[k.kind] ?? SquareTerminal;
        // a task nothing names ("Background shell") is not a row
        const title = taskTitle(k);
        if (!title) return null;
        return (
          <button
            key={k.id}
            className="row krow"
            data-task={k.id}
            data-kind={k.kind}
            onClick={() => {
              go(href.card(cardId));
              docs.open({ kind: 'task', cardId, taskId: k.id, title: `${m.chat.taskKind[k.kind] ?? k.kind} · ${title}` });
            }}
          >
            <Icon size={13} aria-hidden="true" />
            <span className="t">{title}</span>
            <span className="g">{k.status === 'running' ? <Spinner size={13} label={m.chat.taskStatus.running} /> : k.status === 'failed' ? <CircleAlert size={13} className="kfail" aria-label={m.chat.taskStatus.failed} /> : <Check size={13} className="kdone" aria-label={m.chat.taskStatus[k.status]} />}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Renaming in place (double click, or Renombrar in a menu): Enter or leaving saves, Esc cancels, empty clears it. */
export function RenameBox({ card: c, where, toast, upsert, className }: { card: Card; where: 'row' | 'head'; toast: (t: string) => void; upsert: (c: Card) => void; className?: string }) {
  // (the list moves by itself: a row drawn anew in another place goes on with what he was typing)
  const [typed] = useState(rename.typed);
  const [value, setValue] = useState(() => typed?.text ?? cardName(c));
  const box = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.focus({ preventScroll: !!typed });
    if (typed) el.setSelectionRange(typed.from, typed.to);
    else el.select();
  }, []);
  const keep = (el: HTMLInputElement) => rename.keep(c.id, where, { text: el.value, from: el.selectionStart, to: el.selectionEnd });
  const save = () => {
    if (done.current || !box.current?.isConnected) return;
    done.current = true;
    rename.stop();
    const next = value.trim();
    if (next === cardName(c)) return;
    void patchCard(c, { name: next || null }, toast, upsert, m.forge.renamed);
  };
  return (
    <input
      ref={box}
      className={cx('rename', className)}
      value={value}
      maxLength={80}
      aria-label={m.forge.renameLabel}
      onChange={(e) => {
        setValue(e.target.value);
        keep(e.target);
      }}
      onSelect={(e) => keep(e.currentTarget)}
      onBlur={save}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          save();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          done.current = true;
          rename.stop();
        }
      }}
    />
  );
}
