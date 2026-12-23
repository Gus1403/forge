// The list never moves under his pointer (or his finger, from touch to tap): Archivar stops a session, and a row that
// slides away would put another thread's button there. While it is held, every row, folder and line keeps its place: a
// thread that left it (another folder, pinned, archived or deleted, from any device) stays there dimmed and cannot be
// pressed, and a new one waits. Marks and names keep changing in place. What he just moved himself moves at once, and
// only then: the server's answer, or its refusal, moves nothing under him. And whatever does come under a still pointer
// takes no press until it has been there for half a second.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Card, DeletedThread, InboxItem } from '../types';
import type { ThreadStatus } from '../format';
import type { Task } from '../chat/types';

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

/** Each list that keeps still under his pointer: the threads, and Para ti. */
interface Hold {
  on: boolean;
  listeners: Set<() => void>;
}
const threads: Hold = { on: false, listeners: new Set() };
const paraTi: Hold = { on: false, listeners: new Set() };
function setHeld(hold: Hold, on: boolean) {
  if (hold.on === on) return;
  hold.on = on;
  for (const fn of hold.listeners) fn();
}
/** `of`: only what must keep still asks (a row that never changes its height is not drawn again for this). */
const useHeld = (hold: Hold, of = true) =>
  useSyncExternalStore(
    (fn) => {
      hold.listeners.add(fn);
      return () => hold.listeners.delete(fn);
    },
    () => of && hold.on,
  );

/** What a press is for: its thread (`data-place`, whichever of its buttons are drawn), or the control itself. */
const thing = (el: Element | null): string | Element | null => el?.closest<HTMLElement>('[data-place]')?.dataset.place ?? el?.closest('button, a, input, textarea') ?? null;
/** A press counts for what has been under him this long: less, and it was for what was there before. */
const SETTLED_MS = 500;
/** After his wheel, how long the list may go on scrolling by itself. */
const WHEEL_MS = 600;

/** Whether the list is held now, and what its element listens to for it. `slides`: the rows still sliding to their place. */
export const useListHold = (slides: { current: Animation[] }) => useHold(threads, slides);
/** `own` changes with everything he does there. */
export const useParaTiHold = (own: string) => useHold(paraTi, undefined, own);
function useHold(hold: Hold, slides?: { current: Animation[] }, own?: string) {
  const on = useHeld(hold);
  const seen = useRef(0);
  const lift = useRef(0);
  useEffect(() => {
    if (!on) return;
    const timer = window.setInterval(() => seen.current && Date.now() - seen.current > RESTING_MS && ((rested.current = true), setHeld(hold, false)), 1000);
    return () => window.clearInterval(timer);
  }, [on]);
  useEffect(() => () => (window.clearTimeout(lift.current), setHeld(hold, false)), [hold]);
  // where his pointer is, what is drawn there, and since when (0: he went to it himself)
  const aim = useRef<{ x: number; y: number; at: string | Element | null; since: number } | null>(null);
  const wheel = useRef(0);
  const pressed = useRef(0);
  // (what comes because he left it there is not what he pointed at, however long it has been: he has to move to it)
  const rested = useRef(false);
  const point = (x: number, y: number) => void (aim.current = { x, y, at: thing(document.elementFromPoint(x, y)), since: 0 });
  /** After each redraw: whether something else is under him now. */
  const look = () => {
    const a = aim.current;
    const at = a && thing(document.elementFromPoint(a.x, a.y));
    if (a && at !== a.at) Object.assign(a, { at, since: rested.current ? Infinity : Date.now() });
  };
  // (a key of his, or what he did, brings what comes next: that is no longer the rest's)
  const awake = () => void (rested.current = false);
  useLayoutEffect(awake, [own]);
  useEffect(() => {
    window.addEventListener('keydown', awake, true);
    return () => window.removeEventListener('keydown', awake, true);
  }, []);
  useLayoutEffect(look);
  /** He is there: he moved, or pressed. */
  const here = () => {
    seen.current = Date.now();
    rested.current = false;
    setHeld(hold, true);
  };
  const mouse = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    // (the browser says a pointer "moved" when what is under it did: only he moves it)
    if (aim.current?.x === e.clientX && aim.current.y === e.clientY) return look();
    here();
    // the rows still on their way arrive now: nothing slides under him
    for (const a of slides?.current.splice(0) ?? []) if (a.playState === 'running') a.finish();
    point(e.clientX, e.clientY);
  };
  const leave = () => {
    aim.current = null;
    setHeld(hold, false);
  };
  // the browser does not say that he left when what he was over is gone (a drop, an answer): it only says what he is over
  // now. `inside`: the last one the list heard of, its menus drawn elsewhere too
  const inside = useRef<Event | null>(null);
  useEffect(() => {
    const over = (e: PointerEvent) => void (e.pointerType === 'mouse' && aim.current && inside.current !== e && leave());
    window.addEventListener('pointerover', over);
    return () => window.removeEventListener('pointerover', over);
  }, []);
  /** A press (at `when`) on what had just come under him does nothing (true). */
  const guard = (e: React.MouseEvent, when = Date.now()) => {
    look();
    if (!aim.current || when - aim.current.since >= SETTLED_MS) return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };
  return {
    held: on,
    handlers: {
      onPointerEnter: mouse,
      onPointerMove: mouse,
      onPointerOver: (e: React.PointerEvent) => void (inside.current = e.nativeEvent),
      onPointerLeave: (e: React.PointerEvent) => void (e.pointerType === 'mouse' && leave()),
      onWheel: () => void (wheel.current = Date.now()),
      onScroll: () => (aim.current && Date.now() - wheel.current < WHEEL_MS ? point(aim.current.x, aim.current.y) : look()),
      onPointerDownCapture: (e: React.PointerEvent) => {
        pressed.current = Date.now();
        if (e.pointerType === 'mouse') {
          // (after a long rest his first press is blind; it also says that he is there, so the next one counts)
          if (guard(e) && aim.current?.since === Infinity) aim.current.since = pressed.current;
          return here();
        }
        point(e.clientX, e.clientY);
        seen.current = 0;
        window.clearTimeout(lift.current);
        setHeld(hold, true);
        const end = (ms: number) => () => {
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', scrolls);
          lift.current = window.setTimeout(() => setHeld(hold, false), ms);
        };
        const up = end(TAP_MS);
        // (the touch became a scroll: there is no tap to keep)
        const scrolls = end(0);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', scrolls);
      },
      // (the menu key's is where the focus is, not where the mouse rests)
      onContextMenuCapture: (e: React.MouseEvent) => void (aim.current && Math.hypot(e.clientX - aim.current.x, e.clientY - aim.current.y) < 2 && guard(e)),
      onDoubleClickCapture: (e: React.MouseEvent) => void guard(e, pressed.current),
      // (a key's press has no pointer)
      onClickCapture: (e: React.MouseEvent) => void (e.detail && guard(e, pressed.current)),
    },
  };
}

/** The background work an open row lists: while the list is held none comes or goes (it would push the rows below). */
export function useStillTasks(tasks: Task[], open: boolean): Task[] {
  const on = useHeld(threads, open);
  const [last] = useState({ tasks, open });
  if (!on || last.open !== open) {
    last.tasks = tasks;
    last.open = open;
    return tasks;
  }
  return last.tasks.map((k) => tasks.find((x) => x.id === k.id) ?? k);
}

/** The folders as they show: as they are now, or while the list is held in the places of `was` (what showed last). */
export function holdFolders<F extends Placed>(now: F[], was: F[] | null, o: { selected: string | null; dragging: boolean; acted: (id: string) => boolean; mine: (f: F) => boolean }): F[] {
  if (!was) return now;
  const where = new Map<string, { folder: string; archived: boolean; row: Row }>();
  for (const f of now) for (const { card, status, archived } of f.items) where.set(card.id, { folder: f.id, archived, row: { card, status } });
  const is = (id: string, folder: string, archived: boolean) => where.get(id)?.folder === folder && where.get(id)?.archived === archived;
  const drawn = new Set(was.flatMap((f) => [...f.rows, ...f.archived]).map((r) => r.card.id));
  // what he moved himself, or just opened, goes where it is now
  const free = (id: string) => o.acted(id) || (where.has(id) && id === o.selected && !drawn.has(id));
  const join = (rows: Row[], fresh: Row[], folder: string, archived: boolean): Row[] => {
    const out: Row[] = rows.filter((r) => !free(r.card.id) || is(r.card.id, folder, archived)).map((r) => ({ ...(where.get(r.card.id)?.row ?? r), left: !is(r.card.id, folder, archived) || undefined }));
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
    return { ...f, rows, restHidden: old.restHidden, archived: join(old.archived, f.archived, f.id, true), deleted: old.deleted.filter((x) => !o.acted(x.id)) };
  });
  // a folder that was not there comes with what he puts in it (Fijados, with his first pin or while he drags)
  now.forEach((f, i) => {
    if (was.some((x) => x.id === f.id)) return;
    const rows = join([], f.rows, f.id, false);
    if (rows.length || (o.dragging && f.id === 'pin')) folders.splice(i, 0, { ...f, rows });
  });
  return folders;
}
/** Where each of these threads shows, to know which ones went to another place. */
export function placesOf(folders: Placed[], ids: string[]): Map<string, string> {
  const at = new Map<string, string>();
  for (const f of folders) for (const [part, rows] of [['row', f.rows], ['archived', f.archived]] as const) rows.forEach((r, i) => ids.includes(r.card.id) && at.set(r.card.id, `${f.id} ${part} ${i}`));
  return at;
}

/** Para ti as it showed last (`was`), with what each question says now. One that left (answered on another device, closed
 * by its session) keeps its place and is `gone`; a new one waits. */
export function holdInbox(was: InboxItem[], now: InboxItem[]): { inbox: InboxItem[]; gone: Set<string> } {
  const items = new Map(now.map((i) => [i.id, i]));
  const questions = new Map(now.flatMap((i) => i.questions.map((q) => [q.id, q] as const)));
  const gone = new Set<string>();
  const inbox = was.flatMap((old) => {
    // (what is left of one he just answered is his doing)
    if (old.answered) return items.get(old.id) ?? [];
    if (!items.has(old.id)) gone.add(old.id);
    for (const q of old.questions) if (!questions.has(q.id)) gone.add(q.id);
    // (what gives it its place stays too)
    return { ...(items.get(old.id) ?? old), priority: old.priority, old: old.old, group: old.group, questions: old.questions.map((q) => questions.get(q.id) ?? q) };
  });
  return { inbox, gone };
}
