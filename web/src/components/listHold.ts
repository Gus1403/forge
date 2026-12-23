// The list never moves under his pointer (or his finger, from touch to tap): Archivar stops a session, and a row that
// slides away would put another thread's button there. While it is held, every row, folder and line keeps its place: a
// thread that left it (another folder, pinned, archived or deleted, from any device) stays there dimmed and cannot be
// pressed, and a new one waits. Marks and names keep changing in place. What he just moved himself moves at once.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Card, DeletedThread } from '../types';
import type { ThreadStatus } from '../format';
import type { Task } from '../chat/types';
import { actedOn, sentBack } from './actions';

export interface Row {
  card: Card;
  status: ThreadStatus;
  /** Held in a place it left. */
  left?: boolean;
}
/** What of a folder has a place in the list. */
interface Placed {
  id: string;
  list: string;
  rows: Row[];
  restHidden: number;
  archived: Row[];
  deleted: DeletedThread[];
  /** Every thread of the folder, also the ones behind "Mostrar N más" (`archived`: the ones that are). */
  items: { card: Card; status: ThreadStatus; archived: boolean }[];
}

/** After this long without moving, a pointer left over the list no longer keeps it from bringing what is new. */
const RESTING_MS = 15000;
/** From lifting the finger to the click it makes. */
const TAP_MS = 400;

let held = false;
const listeners = new Set<() => void>();
function setHeld(on: boolean) {
  if (held === on) return;
  held = on;
  for (const fn of listeners) fn();
}
/** `of`: only what must keep still asks (a row that never changes its height is not drawn again for this). */
const useHeld = (of = true) =>
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => of && held,
  );

/** Whether the list is held now, and what its element listens to for it. */
export function useListHold() {
  const on = useHeld();
  const seen = useRef(0);
  const lift = useRef(0);
  useEffect(() => {
    if (!on) return;
    const timer = window.setInterval(() => seen.current && Date.now() - seen.current > RESTING_MS && setHeld(false), 1000);
    return () => window.clearInterval(timer);
  }, [on]);
  useEffect(() => () => (window.clearTimeout(lift.current), setHeld(false)), []);
  const mouse = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    seen.current = Date.now();
    setHeld(true);
  };
  const lastRow = useRef<string | undefined>(undefined);
  return {
    held: on,
    handlers: {
      onPointerEnter: mouse,
      onPointerMove: mouse,
      onPointerLeave: (e: React.PointerEvent) => e.pointerType === 'mouse' && setHeld(false),
      onPointerDown: (e: React.PointerEvent) => {
        if (e.pointerType === 'mouse') return;
        seen.current = 0;
        window.clearTimeout(lift.current);
        setHeld(true);
        const end = (ms: number) => () => {
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', scrolls);
          lift.current = window.setTimeout(() => setHeld(false), ms);
        };
        const up = end(TAP_MS);
        // (the touch became a scroll: there is no tap to keep)
        const scrolls = end(0);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', scrolls);
      },
      // the second press of a double one is not for another thread that his own first press brought there
      onClickCapture: (e: React.MouseEvent) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>('.row[data-id], .drow[data-deleted-id]');
        const row = el?.dataset.id ?? el?.dataset.deletedId;
        if (e.detail > 1 && row !== lastRow.current) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        lastRow.current = row;
      },
    },
  };
}

/** The background work an open row lists: while the list is held none comes or goes (it would push the rows below). */
export function useStillTasks(tasks: Task[], open: boolean): Task[] {
  const on = useHeld(open);
  const [last] = useState({ tasks, open });
  if (!on || last.open !== open) {
    last.tasks = tasks;
    last.open = open;
    return tasks;
  }
  return last.tasks.map((k) => tasks.find((x) => x.id === k.id) ?? k);
}

/** The folders as they show: as they are now, or while the list is held in the places of `was` (what showed last). */
export function holdFolders<F extends Placed>(now: F[], was: F[] | null, o: { selected: string | null; dragging: boolean; mine: (f: F) => boolean }): F[] {
  if (!was) return now;
  const where = new Map<string, { folder: string; archived: boolean; row: Row }>();
  for (const f of now) for (const { card, status, archived } of f.items) where.set(card.id, { folder: f.id, archived, row: { card, status } });
  const is = (id: string, folder: string, archived: boolean) => where.get(id)?.folder === folder && where.get(id)?.archived === archived;
  const drawn = new Set(was.flatMap((f) => [...f.rows, ...f.archived]).map((r) => r.card.id));
  // what he moved himself, or just opened, goes where it is now
  const free = (id: string) => (where.has(id) ? actedOn(id) || (id === o.selected && !drawn.has(id)) : sentBack(id));
  const join = (rows: Row[], fresh: Row[], folder: string, archived: boolean): Row[] => {
    const out: Row[] = rows.filter((r) => !free(r.card.id) || (is(r.card.id, folder, archived) && !sentBack(r.card.id))).map((r) => ({ ...(where.get(r.card.id)?.row ?? r), left: !is(r.card.id, folder, archived) || undefined }));
    fresh.forEach((r, i) => {
      if (!free(r.card.id) || out.some((x) => x.card.id === r.card.id)) return;
      const before = new Set(fresh.slice(0, i).map((x) => x.card.id));
      out.splice(out.reduce((at, x, n) => (before.has(x.card.id) ? n + 1 : at), 0), 0, r);
    });
    return out;
  };
  const his = new Set(now.filter((f) => o.mine(f) && was.some((x) => x.id === f.id)).flatMap((f) => [...f.rows, ...f.archived]).map((r) => r.card.id));
  const folders = was.map((old) => {
    const f = now.find((x) => x.id === old.id) ?? { ...old, items: [], working: 0, yours: 0 };
    // (its order, or how many it shows, is what he just chose)
    if (o.mine(f)) return f;
    const rows = join(old.rows, f.rows, f.id, false).filter((r) => !his.has(r.card.id));
    const deleted = old.deleted.filter((x) => !free(x.id));
    // (newest first, like the list itself)
    for (const x of f.deleted) if (sentBack(x.id)) deleted.splice(deleted.filter((y) => y.deletedAt > x.deletedAt).length, 0, x);
    return { ...f, rows, restHidden: old.restHidden, archived: join(old.archived, f.archived, f.id, true), deleted };
  });
  // a folder that was not there comes with what he puts in it (Fijados, with his first pin or while he drags)
  now.forEach((f, i) => {
    if (was.some((x) => x.id === f.id)) return;
    const rows = join([], f.rows, f.id, false);
    if (rows.length || (o.dragging && f.id === 'pin')) folders.splice(i, 0, { ...f, rows });
  });
  return folders;
}
