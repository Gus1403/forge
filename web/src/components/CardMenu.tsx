import { Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArrowRightLeft, ArrowUpToLine, ChevronDown, ChevronRight, CircleDot, Copy, FileText, History, Info, ListChecks, MonitorUp, MoreHorizontal, Pencil, Pin, PinOff, RotateCcw, SquareTerminal, Sunrise, Trash2 } from 'lucide-react';
import { agentLine, cannotStart, cardName, cx, isArchived, openQuestions } from '../format';
import { m } from '../messages';
import { docs, go, href, isHiddenQuestion, rename, type ToastAction } from '../store';
import { writeClipboard } from '../clipboard';
import { api, linkHref } from '../api';
import { setConvTab } from '../chat/Conversation';
import { nextModel } from '../chat/Controls';
import type { ConversationStatus } from '../chat/types';
import type { AgentOption, Board, Card } from '../types';
import { archiveCard, askThread, deleteCard, endCard, isGone, markUnread, patchCard, reopenCard, useThreadAsk, wakeCard, withPatch } from './actions';
import { cancelSwitch, confirmSwitch, openModelMenu, targetName, useSwitchAsk } from './harness';
import { moveThread, rowPlaces } from './listOrder';
import { hostLabel, hostOf, refreshHosts, useHosts } from '../hosts';
import { askMove, movable, notIdle, useMoving } from './move';


/** The menu keeps this far from the screen's edges, and this far from its button. */
const EDGE = 8;
const GAP = 4;

/** What a thread's owner can do to it; the same rules for the row's buttons and every menu. */
export function lifecycle(c: Card, board: Board | undefined) {
  const archived = isArchived(c, board);
  const program = c.kind === 'session' && !!board && !board.customers && !board.routines;
  // (what nothing can start is not offered to start; the menu says why)
  const blocked = cannotStart(c);
  return {
    blocked,
    archived,
    canEnd: !archived && program,
    canDelete: program,
    // (a thread that moved continues on the other machine: bringing back the copy it left here would split it in two)
    canReopen: archived && c.kind === 'session' && !c.movedTo && !blocked,
    canWake: !!c.canWake && !c.session && !c.movedTo,
    hasTerminal: !!c.session || !!c.canWake,
  };
}

interface MenuAt {
  id: string;
  /** Where Renombrar edits the name, and where the focus goes back: the thread's row or its header. */
  where: 'row' | 'head';
  /** What it opened from: ⋯ (its right edge), the title (its left edge) or the pointer. */
  from: 'button' | 'title' | 'point';
  rect: { top: number; bottom: number; left: number; right: number };
  /** Which opening this is. */
  n: number;
}
/**
 * The open menu belongs to a thread, not to its row: the list moves by itself (its order, its folders, a pin from
 * another device, the fresh list over the saved one) and may even draw the row anew. The menu is drawn once, from App,
 * and stays where he opened it, on its thread, until he closes it or the thread is gone.
 */
let menuAt: MenuAt | null = null;
let opened = 0;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
function setMenu(next: Omit<MenuAt, 'n'> | null) {
  if (!next && !menuAt) return;
  menuAt = next && { ...next, n: ++opened };
  for (const fn of listeners) fn();
}
const boxOf = (el: Element) => {
  const { top, bottom, left, right } = el.getBoundingClientRect();
  return { top, bottom, left, right };
};
/** The 10 points, 7: a right-click on a row opens its menu at the pointer. */
export const openMenuAt = (id: string, x: number, y: number) => setMenu({ id, where: 'row', from: 'point', rect: { top: y, bottom: y, left: x, right: x } });

const buttonOf = (id: string, where: 'row' | 'head') => document.querySelector<HTMLElement>(`.cmenu[data-menu="${CSS.escape(id)}"][data-where="${where}"]`);
/** Gives the focus back to the thread's own button, wherever its row is now (a row shows its buttons while it has the
 * focus, so its name takes it first). */
export function focusThread(id: string, where: 'row' | 'head', act?: string) {
  const btn = buttonOf(id, where);
  const row = btn?.closest('.row');
  row?.querySelector<HTMLElement>('a.t')?.focus({ preventScroll: true });
  ((act && row?.querySelector<HTMLElement>(`[data-act="${act}"]`)) || btn)?.focus({ preventScroll: true });
}

/** A thread's ⋯ (its row's, or its header's on a phone), or its title on a desk: they open its one menu. */
export function CardMenu({ card: c, where, title }: {
  card: Card;
  where: 'row' | 'head';
  /** The thread's title on a desk: the whole of it, and a small chevron beside it, opens the menu (instead of ⋯). */
  title?: React.ReactNode;
}) {
  const open = useSyncExternalStore(subscribe, () => menuAt?.id === c.id && menuAt.where === where);
  const toggle = (e: React.MouseEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu(open ? null : { id: c.id, where, from: title ? 'title' : 'button', rect: boxOf(e.currentTarget.closest('.ttm') ?? e.currentTarget) });
  };
  const button = (
    <button type="button" className={cx('ib cmenu', open && 'on')} data-menu={c.id} data-where={where} aria-haspopup="menu" aria-expanded={open} title={m.forge.more} aria-label={m.forge.moreOf(cardName(c))} onClick={toggle} onDoubleClick={(e) => e.stopPropagation()}>
      {title ? <ChevronDown size={14} /> : <MoreHorizontal size={16} />}
    </button>
  );
  if (!title) return button;
  // a click on the title is a click on its button; a double click renames
  return (
    <div className={cx('ttm', open && 'on')} onClick={toggle} onDoubleClick={() => (setMenu(null), rename.start(c.id, 'head'))}>
      {title}
      {button}
    </div>
  );
}

interface HostProps {
  cards: Card[];
  boards: Board[];
  agents: AgentOption[];
  toast: (text: string, action?: ToastAction) => void;
  upsert: (card: Card) => void;
}
/** The open menu, drawn from App. */
export function ThreadMenu(p: HostProps) {
  const at = useSyncExternalStore(subscribe, () => menuAt);
  const raw = at && !isGone(at.id) ? p.cards.find((x) => x.id === at.id) : undefined;
  const lost = !!at && !raw;
  useEffect(() => {
    if (lost) setMenu(null);
  }, [lost]);
  return at && raw ? <MenuPop key={at.n} {...p} at={at} card={withPatch(raw)} /> : null;
}

/**
 * Forge: a thread's one menu, the same from its row's ⋯, a right-click on the row, its title on a desk and the ⋯ of its
 * header on a phone. Detalles opens the technical facts in place; Borrar always asks once.
 */
function MenuPop({ at: anchor, card: c, cards, boards, agents, toast, upsert }: HostProps & { at: MenuAt; card: Card }) {
  const { where } = anchor;
  const board = boards.find((b) => b.id === c.board);
  const [current, setCurrent] = useState<ConversationStatus | null>(null);
  const [details, setDetails] = useState(false);
  const [at, setAt] = useState<{ top: number; right: number; maxHeight: number } | null>(null);
  const pop = useRef<HTMLDivElement>(null);
  const name = cardName(c);
  // What it offers is what he opened: nothing appears, goes or changes its meaning under his pointer while the thread
  // changes (it is pinned elsewhere, it finishes); each action still goes to the thread as it is now.
  const [seen] = useState(c);
  const [place] = useState(() => (isArchived(c, board) ? undefined : rowPlaces.get(c.id)));
  const [life] = useState(() => lifecycle(c, board));
  // "Mover a …": the other machines a thread can go to (none with one machine, archived, or already moved)
  const hosts = useHosts();
  const moving = useMoving(c.id);
  const targets = life.archived || !movable(seen) ? [] : hosts.filter((h) => h.id !== hostOf(seen));
  const busy = notIdle(c);
  useEffect(() => {
    if (hosts.length) void refreshHosts();
  }, [hosts.length]);
  useEffect(() => {
    if (!c.conversation) { setCurrent(null); return; }
    let active = true;
    const read = () => void api.conversationStatus(c.id).then(value => { if (active) setCurrent(value); }).catch(() => {});
    read();
    const timer = window.setInterval(read, 1000);
    return () => { active = false; window.clearInterval(timer); };
  }, [c.id, c.conversation]);

  // The menu sits on top of everything (the list scrolls and would cut it): fixed, under what opened it, or above it
  // when there is more room there; always inside the screen with 8 px to spare, and scrolling when taller than it.
  const placeMenu = () => {
    // (the header stays put, so a resized window finds it again; a row may be anywhere by now)
    const head = where === 'head' ? buttonOf(c.id, where) : null;
    const r = head ? boxOf(head.closest('.ttm') ?? head) : anchor.rect;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const el = pop.current;
    const maxHeight = vh - 2 * EDGE;
    const h = Math.min(maxHeight, el ? el.scrollHeight + el.offsetHeight - el.clientHeight : 0);
    const w = el?.offsetWidth ?? 0;
    const below = vh - EDGE - (r.bottom + GAP);
    const above = r.top - GAP - EDGE;
    const top = h <= below || below >= above ? r.bottom + GAP : r.top - GAP - h;
    // at a pointer the menu opens to its right, like a desktop context menu (to its left near the screen's edge)
    // (under a title it starts where the title does)
    const right = anchor.from === 'point' ? (r.left + w + EDGE <= vw ? vw - r.left - w : vw - r.left) : anchor.from === 'title' ? vw - r.left - w : vw - r.right;
    setAt({ top: Math.max(EDGE, Math.min(top, vh - EDGE - h)), right: Math.max(EDGE, Math.min(right, vw - EDGE - w)), maxHeight });
  };
  useLayoutEffect(placeMenu, [details, current?.model?.configured, current?.effort]);
  // the first item takes the focus once the menu is in place (a hidden element cannot)
  useEffect(() => {
    if (at) pop.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [!!at]);
  useEffect(() => {
    const close = (e: Event) => {
      const own = buttonOf(c.id, where);
      if (pop.current?.contains(e.target as Node) || (own?.closest('.ttm') ?? own)?.contains(e.target as Node)) return;
      setMenu(null);
    };
    // the header's menu goes with its thread's screen
    const left = () => {
      if (where === 'head' && window.location.hash !== href.card(c.id)) setMenu(null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        focusThread(c.id, where);
        setMenu(null);
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const items = [...(pop.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
      const i = items.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      e.stopPropagation();
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    };
    document.addEventListener('pointerdown', close);
    window.addEventListener('resize', placeMenu);
    window.addEventListener('hashchange', left);
    window.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', close);
      window.removeEventListener('resize', placeMenu);
      window.removeEventListener('hashchange', left);
      window.removeEventListener('keydown', key, true);
    };
  }, []);

  // chosen with the keyboard, the focus goes back to where the menu was opened (a dialog or the name box takes it on)
  const run = (fn: () => void) => (e: React.MouseEvent) => {
    if (e.detail === 0) focusThread(c.id, where);
    setMenu(null);
    fn();
  };
  const terminal = () => {
    go(href.card(c.id));
    if (c.conversation) setConvTab(c.id, 'term');
    else void api.terminalOpen(c.id).catch(() => undefined);
  };
  const requester = c.requestedBy ? cards.find((x) => x.id === c.requestedBy) : undefined;
  // its files and links
  const links = (seen.links ?? []).filter((l) => linkHref(seen, l.url)).length;
  const openDoc = (kind: 'links' | 'pending' | 'history', title: string) => {
    go(href.card(c.id));
    docs.open({ kind, cardId: c.id, title });
  };
  const touches = c.touches.filter((t) => t && !/^(none|ninguno|-)$/i.test(t.trim()));
  const pct = typeof c.contextPct === 'number' ? Math.max(0, Math.min(100, Math.round(c.contextPct))) : null;
  const shownCurrent = current?.cardId === c.id ? current : null;
  const line = agentLine({ ...c, model: nextModel(shownCurrent, c.model) }, agents);
  const effort = shownCurrent?.effort ?? c.effort;

  const item = (act: string, Icon: typeof Pin, label: React.ReactNode, fn: () => void, extra?: React.ButtonHTMLAttributes<HTMLButtonElement> & { 'data-host'?: string }) => (
    <button key={extra?.['data-host'] ?? act} role="menuitem" data-act={act} onClick={run(fn)} {...extra} aria-disabled={extra?.disabled || undefined}>
      <Icon size={14} aria-hidden="true" />
      {label}
    </button>
  );
  const factsBody = (
    <div key="facts" className="mfacts" aria-label={m.forge.details}>
      {line && <p>{line}</p>}
      {hosts.length > 0 && c.kind !== 'note' && <p data-fact="host">{`${m.forge.hosts.machine}: ${hostLabel(hostOf(c))}`}</p>}
      {effort && <p>{`${m.chat.effortLabel}: ${m.chat.effort[effort] ?? effort}`}</p>}
      {pct !== null && <p>{`${m.context}: ${m.contextUsed(pct)}`}</p>}
      {touches.length > 0 && <p>{`${m.touches}: ${touches.join(', ')}`}</p>}
      {c.crosses.length > 0 && (
        <p>
          {`${m.crosses}: `}
          {c.crosses.map((t, i) => {
            const other = cards.find((x) => x.title === t);
            return (
              <span key={t}>
                {i > 0 && ', '}
                {other ? (
                  <a href={href.card(other.id)} onClick={() => setMenu(null)}>
                    {t}
                  </a>
                ) : (
                  t
                )}
              </span>
            );
          })}
        </p>
      )}
      {c.requestedBy && (
        <p>
          {`${m.requestedBy}: `}
          {requester ? (
            <a href={href.card(requester.id)} onClick={() => setMenu(null)}>
              {cardName(requester)}
            </a>
          ) : (
            c.requestedBy
          )}
        </p>
      )}
    </div>
  );
  // the menu's groups, a line between them; what does not apply to this thread is not there
  const groups: React.ReactNode[][] = [
    [
      item('pin', seen.pinned ? PinOff : Pin, seen.pinned ? m.forge.unpin : m.forge.pin, () => void patchCard(c, { pinned: !seen.pinned }, toast, upsert, seen.pinned ? m.forge.unpinned : m.forge.pinned1)),
      item('rename', Pencil, m.forge.rename, () => rename.start(c.id, where)),
      !seen.dot && !life.archived && item('unread', CircleDot, m.forge.markUnread, () => void markUnread(c, toast)),
    ],
    // (one place up or down is Alt+↑ / Alt+↓ on the row, or dragging it)
    [place && item('top', ArrowUpToLine, m.forge.order.moveTop, () => moveThread(c, 'top', toast, upsert), { disabled: place.index === 0 })],
    [
      // Increment 5: "Cambiar a …" opens the thread's composer model menu (the thread opens first)
      ...(seen.conversation && !life.blocked ? (seen.harness?.targets ?? []) : []).map((tg) => (
        <Fragment key={tg.agent}>
          {item('switch', ArrowRightLeft, <span className="ml">{m.forge.harness.switchToMenu(tg.label)}</span>, () => {
            go(href.card(c.id));
            setConvTab(c.id, 'chat');
            openModelMenu(c.id);
          })}
        </Fragment>
      )),
      // Multiple hosts: one line per other machine; a thread that cannot move now says why
      ...(life.blocked ? [] : targets).map((h) => {
        const why = moving ? m.forge.hosts.moving(moving.label) : busy ? m.forge.hosts.why[busy] : !h.online || hosts.some((x) => x.id === hostOf(c) && !x.online) ? m.forge.hosts.offline : '';
        const label = (
          <span className="ml">
            {m.forge.hosts.moveTo(h.label)}
            {why && <small>{why}</small>}
          </span>
        );
        return item('move-host', MonitorUp, label, () => askMove({ card: c, to: h, back: () => focusThread(c.id, where) }), { disabled: !!why, 'data-host': h.id });
      }),
    ],
    // what the thread header no longer shows: its files and links, the approved work it owes, a routine's history
    [
      links > 0 && item('links', FileText, <>{m.forge.linksMenu}<span className="r">{links}</span></>, () => openDoc('links', m.forge.linksTitle)),
      !!seen.pending?.length && item('pending', ListChecks, <>{m.forge.pendingMenu}<span className="r">{seen.pending.length}</span></>, () => openDoc('pending', m.forge.pendingTitle(c.pending?.length ?? 0))),
      c.kind === 'routine' && item('history', History, m.forge.historyMenu, () => openDoc('history', m.forge.historyTitle)),
    ],
    [
      life.canWake && !life.archived && item('wake', Sunrise, m.forge.wake, () => void wakeCard(c, toast, upsert)),
      life.hasTerminal && item('terminal', SquareTerminal, m.forge.viewTerminal, terminal),
      item('copy', Copy, <>{m.forge.copyId}<span className="r">{c.title}</span></>, () => void writeClipboard(c.title).then((ok) => toast(ok ? m.forge.copiedId(c.title) : m.actionFailed))),
      item('details', Info, <>{m.forge.details}<ChevronRight size={14} className={cx('chev', details && 'open')} aria-hidden="true" /></>, () => {}, { 'aria-expanded': details, onClick: () => setDetails((d) => !d) }),
      details && factsBody,
    ],
    [
      !!life.blocked && (
        <p key="blocked" className="mnote">
          {life.blocked}
        </p>
      ),
      life.canEnd && item('archive', Archive, m.forge.archive, () => archiveCard(c, toast, upsert, () => focusThread(c.id, where))),
      // (its conversation went meanwhile: nothing can open it; its place stays, so nothing else comes under his pointer)
      life.canReopen && (cannotStart(c) ? <button key="reopen" className="mgone" disabled aria-hidden="true" /> : item('reopen', RotateCcw, m.forge.reopen, () => void reopenCard(c, toast, upsert))),
      life.canDelete && item('delete', Trash2, m.forge.remove, () => askThread({ card: c, action: 'delete', back: () => focusThread(c.id, where) }), { className: 'danger' }),
    ],
  ];

  return (
    <div ref={pop} className="cmpop" role="menu" data-menu={c.id} aria-label={m.forge.moreOf(name)} style={at ? { top: at.top, right: at.right, maxHeight: at.maxHeight } : { visibility: 'hidden' }}>
      {groups
        .map((g) => g.filter(Boolean))
        .filter((g) => g.length)
        .map((g, i) => (
          <Fragment key={i}>
            {i > 0 && <hr />}
            {g}
          </Fragment>
        ))}
    </div>
  );
}

/**
 * Borrar's one question, working or not, and Archivar's for a session that works. Borrar says what does not come back
 * with a restore: its open questions close for good, its approved work waits with it.
 */
export function ThreadConfirm({ cards, toast, upsert }: { cards: Card[]; toast: (text: string, action?: ToastAction) => void; upsert: (card: Card) => void }) {
  const ask = useThreadAsk();
  // the thread as it is now; the question goes when the thread is gone (deleted from another device)
  const c = ask && !isGone(ask.card.id) ? cards.find((x) => x.id === ask.card.id) : undefined;
  const lost = !!ask && !c;
  useEffect(() => {
    if (lost) askThread(null);
  }, [lost]);
  if (!ask || !c) return null;
  const name = cardName(c);
  const del = ask.action === 'delete';
  const asks = openQuestions(c, isHiddenQuestion).length;
  const owes = c.pending?.length ?? 0;
  return (
    <Confirm
      title={del ? m.confirmDelete(name) : m.confirmArchive(name)}
      body={del ? m.confirmDeleteBody : m.confirmEndBody}
      more={del ? [asks > 0 && m.deleteLoses(asks), owes > 0 && m.deleteKeeps(owes)].filter((x) => x !== false) : undefined}
      action={del ? m.deleteCard : m.forge.archive}
      danger={del}
      onCancel={() => {
        askThread(null);
        ask.back?.();
      }}
      onConfirm={() => {
        askThread(null);
        if (del) void deleteCard(c, toast, upsert);
        else void endCard(c, toast, upsert, true);
      }}
    />
  );
}

/** Increment 5: asks once before a thread switches agents ("Cambiar este hilo a Codex · GPT-6 Sol"). */
export function SwitchConfirm({ toast, upsert }: { toast: (text: string) => void; upsert: (card: Card) => void }) {
  const ask = useSwitchAsk();
  if (!ask) return null;
  return <Confirm title={m.forge.harness.confirmTitle(targetName(ask))} body={ask.body ?? m.forge.harness.confirmBody} action={m.forge.harness.confirmAction} onCancel={cancelSwitch} onConfirm={() => void confirmSwitch(toast, upsert)} />;
}

/** A short question before something that stops or removes. Escape or a click outside cancels. */
export function Confirm({ title, body, more, action, danger, onCancel, onConfirm }: { title: string; body: string; /** What else is lost or kept, one line each. */ more?: string[]; action: string; danger?: boolean; onCancel: () => void; onConfirm: () => void }) {
  const ok = useRef<HTMLButtonElement>(null);
  const no = useRef<HTMLButtonElement>(null);
  useEffect(() => ok.current?.focus(), []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // Tab stays between its two buttons
      if (e.key === 'Tab') {
        e.preventDefault();
        (document.activeElement === ok.current ? no : ok).current?.focus();
        return;
      }
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [onCancel]);
  return createPortal(
    <div
      className="cdlgbg"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="cdlg" role="alertdialog" aria-modal="true" aria-labelledby="cdlg-t" aria-describedby="cdlg-b">
        <h2 id="cdlg-t">{title}</h2>
        <div id="cdlg-b">
          <p>{body}</p>
          {more?.map((x) => <p key={x} className="mo">{x}</p>)}
        </div>
        <div className="acts">
          <button ref={no} className="btn" onClick={onCancel}>
            {m.cancel}
          </button>
          <button ref={ok} className={cx('btn', danger ? 'danger' : 'p')} onClick={onConfirm}>
            {action}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
