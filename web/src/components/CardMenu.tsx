import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArrowDown, ArrowRightLeft, ArrowUp, ArrowUpToLine, Copy, FileText, History, ListChecks, MonitorUp, MoreHorizontal, Pencil, Pin, PinOff, RotateCcw, SquareTerminal, Sunrise, Trash2 } from 'lucide-react';
import { agentLine, cardName, cx, isArchived } from '../format';
import { m } from '../messages';
import { docs, go, href, rename, type ToastAction } from '../store';
import { writeClipboard } from '../clipboard';
import { api, linkHref } from '../api';
import { setConvTab } from '../chat/Conversation';
import { nextModel } from '../chat/Controls';
import type { ConversationStatus } from '../chat/types';
import type { AgentOption, Board, Card } from '../types';
import { askWorking, deleteCard, endCard, patchCard, reopenCard, useWorkingAsk, wakeCard } from './actions';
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
  return {
    archived,
    canEnd: !archived && program,
    canDelete: program,
    // (a thread that moved continues on the other machine: bringing back the copy it left here would split it in two)
    canReopen: archived && c.kind === 'session' && !c.movedTo,
    canWake: !!c.canWake && !c.session && !c.movedTo,
    hasTerminal: !!c.session || !!c.canWake,
  };
}

interface Props {
  card: Card;
  board: Board | undefined;
  toast: (text: string, action?: ToastAction) => void;
  upsert: (card: Card) => void;
  /** After Archivar or Borrar went through. */
  onDone?: (what: 'end' | 'delete') => void;
  /** The thread's header menu also lists the technical facts (agent, model, account, context, what it touches). */
  facts?: { agents: AgentOption[]; cards: Card[] };
  /** Where Renombrar edits the name: the row the menu hangs from, or the thread's title. */
  where: 'row' | 'head';
  className?: string;
  /** The 10 points, 7: a right-click on the row opens this same menu at the pointer. */
  openAt?: { x: number; y: number; n: number } | null;
}

/**
 * Forge: a thread's ⋯ menu (its row and its header). Fijar, Renombrar, Archivar or Reabrir, Despertar, Ver terminal,
 * Copiar nombre técnico and Borrar (always asks; says it stops a session that works).
 */
export function CardMenu({ card: c, board, toast, upsert, onDone, facts, where, className, openAt }: Props) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState<ConversationStatus | null>(null);
  const [confirm, setConfirm] = useState<'delete' | null>(null);
  const [at, setAt] = useState<{ top: number; right: number; maxHeight: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const name = cardName(c);
  const life = lifecycle(c, board);
  // "Mover a …": the other machines a thread can go to (none with one machine, archived, or already moved)
  const hosts = useHosts();
  const moving = useMoving(c.id);
  const targets = life.archived || !movable(c) ? [] : hosts.filter((h) => h.id !== hostOf(c));
  const busy = notIdle(c);
  useEffect(() => {
    if (open && hosts.length) void refreshHosts();
  }, [open, hosts.length]);

  // The menu sits on top of everything (the list scrolls and would cut it): fixed, under its button, or above it when
  // there is more room there; always inside the screen with 8 px to spare, and scrolling when taller than the screen.
  // where a right-click opened it (a point, not the button), until it closes
  const point = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!openAt) return;
    point.current = { x: openAt.x, y: openAt.y };
    setOpen(true);
  }, [openAt]);
  useEffect(() => {
    if (!open) point.current = null;
  }, [open]);
  useEffect(() => {
    if (!open || !c.conversation) { setCurrent(null); return; }
    let active = true;
    const read = () => void api.conversationStatus(c.id).then(value => { if (active) setCurrent(value); }).catch(() => {});
    read();
    const timer = window.setInterval(read, 1000);
    return () => { active = false; window.clearInterval(timer); };
  }, [open, c.id, c.conversation]);
  const placeMenu = () => {
    const b = btn.current?.getBoundingClientRect();
    const p = point.current;
    const r = p ? { top: p.y, bottom: p.y, right: p.x, left: p.x } : b;
    if (!r) return false;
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
    const right = p ? (p.x + w + EDGE <= vw ? vw - p.x - w : vw - p.x) : vw - r.right;
    setAt({ top: Math.max(EDGE, Math.min(top, vh - EDGE - h)), right: Math.max(EDGE, Math.min(right, vw - EDGE - w)), maxHeight });
    return p ? true : r.bottom > 0 && r.top < vh;
  };
  useLayoutEffect(() => {
    if (!open) return setAt(null);
    placeMenu();
  }, [open, current?.model?.configured, current?.effort]);
  // the first item takes the focus once the menu is in place (a hidden element cannot)
  useEffect(() => {
    if (open && at) pop.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [open, !!at]);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e.type === 'pointerdown' && (pop.current?.contains(e.target as Node) || btn.current?.contains(e.target as Node))) return;
      setOpen(false);
    };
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
      e.stopPropagation();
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

  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  const archive = () => {
    if (c.workActive) askWorking({ card: c, action: 'end', done: () => onDone?.('end'), back: btn.current });
    else void endCard(c, toast, false, () => onDone?.('end')).then((ok) => ok && onDone?.('end'));
  };
  // Borrar stops a working session only after its own question; one that started working meanwhile asks then
  const askDeleteWorking = () => askWorking({ card: c, action: 'delete', done: () => onDone?.('delete'), back: btn.current });
  const doDelete = async () => {
    const out = await deleteCard(c, toast, false);
    if (out === 'working') askDeleteWorking();
    else if (out) onDone?.('delete');
  };
  const terminal = () => {
    go(href.card(c.id));
    if (c.conversation) setConvTab(c.id, 'term');
    else void api.terminalOpen(c.id).catch(() => undefined);
  };
  const requester = facts && c.requestedBy ? facts.cards.find((x) => x.id === c.requestedBy) : undefined;
  // where the row is in its list (only threads the list shows have a place); its files and links
  const place = !life.archived ? rowPlaces.get(c.id) : undefined;
  const links = (c.links ?? []).filter((l) => linkHref(c.id, l.url)).length;
  const openDoc = (kind: 'links' | 'pending' | 'history', title: string) => {
    go(href.card(c.id));
    docs.open({ kind, cardId: c.id, title });
  };
  const touches = c.touches.filter((t) => t && !/^(none|ninguno|-)$/i.test(t.trim()));
  const pct = typeof c.contextPct === 'number' ? Math.max(0, Math.min(100, Math.round(c.contextPct))) : null;
  const shownCurrent = current?.cardId === c.id ? current : null;
  const line = facts ? agentLine({ ...c, model: nextModel(shownCurrent, c.model) }, facts.agents) : '';
  const effort = shownCurrent?.effort ?? c.effort;

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={cx('ib cmenu', open && 'on', className)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={m.forge.more}
        aria-label={m.forge.moreOf(name)}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <MoreHorizontal size={16} />
      </button>
      {open &&
        createPortal(
        <div ref={pop} className="cmpop" role="menu" aria-label={m.forge.moreOf(name)} style={at ? { top: at.top, right: at.right, maxHeight: at.maxHeight } : { visibility: 'hidden' }} onClick={(e) => e.stopPropagation()}>
          <button role="menuitem" data-act="pin" onClick={run(() => void patchCard(c, { pinned: !c.pinned }, toast, upsert, c.pinned ? m.forge.unpinned : m.forge.pinned1))}>
            {c.pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
            {c.pinned ? m.forge.unpin : m.forge.pin}
          </button>
          <button role="menuitem" data-act="rename" onClick={run(() => rename.start(c.id, where))}>
            <Pencil size={14} aria-hidden="true" />
            {m.forge.rename}
          </button>
          {life.canEnd && (
            <button role="menuitem" data-act="archive" onClick={run(archive)}>
              <Archive size={14} aria-hidden="true" />
              {m.forge.archive}
            </button>
          )}
          {life.canReopen && (
            <button role="menuitem" data-act="reopen" onClick={run(() => void reopenCard(c, toast, upsert))}>
              <RotateCcw size={14} aria-hidden="true" />
              {m.forge.reopen}
            </button>
          )}
          {life.canWake && !life.archived && (
            <button role="menuitem" data-act="wake" onClick={run(() => void wakeCard(c, toast, upsert))}>
              <Sunrise size={14} aria-hidden="true" />
              {m.forge.wake}
            </button>
          )}
          {/* Iteración 16: one place up or down in its list, or its top (also Alt+↑ / Alt+↓ on the row) */}
          {place && (
            <>
              <hr />
              <button role="menuitem" data-act="up" disabled={!place.prev} aria-disabled={!place.prev || undefined} onClick={run(() => moveThread(c, 'up', toast, upsert))}>
                <ArrowUp size={14} aria-hidden="true" />
                {m.forge.order.moveUp}
              </button>
              <button role="menuitem" data-act="down" disabled={!place.next} aria-disabled={!place.next || undefined} onClick={run(() => moveThread(c, 'down', toast, upsert))}>
                <ArrowDown size={14} aria-hidden="true" />
                {m.forge.order.moveDown}
              </button>
              <button role="menuitem" data-act="top" disabled={place.index === 0} aria-disabled={place.index === 0 || undefined} onClick={run(() => moveThread(c, 'top', toast, upsert))}>
                <ArrowUpToLine size={14} aria-hidden="true" />
                {m.forge.order.moveTop}
              </button>
            </>
          )}
          {/* what the thread header no longer shows: its files and links, the approved work it owes, a routine's history */}
          {(links > 0 || !!c.pending?.length || c.kind === 'routine') && <hr />}
          {links > 0 && (
            <button role="menuitem" data-act="links" onClick={run(() => openDoc('links', m.forge.linksTitle))}>
              <FileText size={14} aria-hidden="true" />
              {m.forge.linksMenu}
              <span className="r">{links}</span>
            </button>
          )}
          {!!c.pending?.length && (
            <button role="menuitem" data-act="pending" onClick={run(() => openDoc('pending', m.forge.pendingTitle(c.pending!.length)))}>
              <ListChecks size={14} aria-hidden="true" />
              {m.forge.pendingMenu}
              <span className="r">{c.pending.length}</span>
            </button>
          )}
          {c.kind === 'routine' && (
            <button role="menuitem" data-act="history" onClick={run(() => openDoc('history', m.forge.historyTitle))}>
              <History size={14} aria-hidden="true" />
              {m.forge.historyMenu}
            </button>
          )}
          {/* Increment 5: "Cambiar a …" opens the thread's composer model menu (the thread opens first) */}
          {c.conversation &&
            c.harness?.targets.map((tg) => (
              <button
                key={tg.agent}
                role="menuitem"
                data-act="switch"
                onClick={run(() => {
                  go(href.card(c.id));
                  setConvTab(c.id, 'chat');
                  openModelMenu(c.id);
                })}
              >
                <ArrowRightLeft size={14} aria-hidden="true" />
                <span className="ml">
                  {m.forge.harness.switchToMenu(tg.label)}
                </span>
              </button>
            ))}
          {/* Multiple hosts: one line per other machine; a thread that cannot move now says why */}
          {targets.map((h) => {
            const why = moving ? m.forge.hosts.moving(moving.label) : busy ? m.forge.hosts.why[busy] : !h.online || hosts.some((x) => x.id === hostOf(c) && !x.online) ? m.forge.hosts.offline : '';
            return (
              <button key={h.id} role="menuitem" data-act="move-host" data-host={h.id} disabled={!!why} aria-disabled={!!why || undefined} onClick={run(() => askMove({ card: c, to: h, back: btn.current }))}>
                <MonitorUp size={14} aria-hidden="true" />
                <span className="ml">
                  {m.forge.hosts.moveTo(h.label)}
                  {why && <small>{why}</small>}
                </span>
              </button>
            );
          })}
          <hr />
          {life.hasTerminal && (
            <button role="menuitem" data-act="terminal" onClick={run(terminal)}>
              <SquareTerminal size={14} aria-hidden="true" />
              {m.forge.viewTerminal}
            </button>
          )}
          <button role="menuitem" data-act="copy" onClick={run(() => void writeClipboard(c.title).then((ok) => toast(ok ? m.forge.copiedId(c.title) : m.actionFailed)))}>
            <Copy size={14} aria-hidden="true" />
            {m.forge.copyId}
            <span className="r">{c.title}</span>
          </button>
          {life.canDelete && (
            <>
              <hr />
              <button
                role="menuitem"
                data-act="delete"
                className="danger"
                onClick={run(() => {
                  if (c.workActive) askDeleteWorking();
                  else setConfirm('delete');
                })}
              >
                <Trash2 size={14} aria-hidden="true" />
                {m.forge.remove}
              </button>
            </>
          )}
          {facts && (
            <div className="mfacts" aria-label={m.forge.technical}>
              <div className="mh">{m.forge.technical}</div>
              {line && <p>{line}</p>}
              {hosts.length > 0 && c.kind !== 'note' && <p data-fact="host">{`${m.forge.hosts.machine}: ${hostLabel(hostOf(c))}`}</p>}
              {effort && <p>{`${m.chat.effortLabel}: ${m.chat.effort[effort] ?? effort}`}</p>}
              {pct !== null && <p>{`${m.context}: ${m.contextUsed(pct)}`}</p>}
              {touches.length > 0 && <p>{`${m.touches}: ${touches.join(', ')}`}</p>}
              {c.crosses.length > 0 && (
                <p>
                  {`${m.crosses}: `}
                  {c.crosses.map((t, i) => {
                    const other = facts.cards.find((x) => x.title === t);
                    return (
                      <span key={t}>
                        {i > 0 && ', '}
                        {other ? (
                          <a href={href.card(other.id)} onClick={() => setOpen(false)}>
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
                    <a href={href.card(requester.id)} onClick={() => setOpen(false)}>
                      {cardName(requester)}
                    </a>
                  ) : (
                    c.requestedBy
                  )}
                </p>
              )}
            </div>
          )}
        </div>,
          document.body,
        )}
      {confirm && (
        <Confirm
          title={m.confirmDelete(name)}
          body={m.confirmDeleteBody}
          action={m.deleteCard}
          danger
          onCancel={() => {
            setConfirm(null);
            btn.current?.focus();
          }}
          onConfirm={() => {
            setConfirm(null);
            void doDelete();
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
  const name = cardName(ask.card);
  const del = ask.action === 'delete';
  const confirmed = () => (del ? deleteCard(ask.card, toast, true) : endCard(ask.card, toast, true));
  return (
    <Confirm
      title={del ? m.confirmDelete(name) : m.confirmArchive(name)}
      body={del ? m.confirmDeleteWorkingBody : m.confirmEndBody}
      action={del ? m.deleteCard : m.forge.archive}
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

/** Increment 5: asks once before a thread switches agents ("Cambiar este hilo a Codex · GPT-6 Sol"). */
export function SwitchConfirm({ toast, upsert }: { toast: (text: string) => void; upsert: (card: Card) => void }) {
  const ask = useSwitchAsk();
  if (!ask) return null;
  return <Confirm title={m.forge.harness.confirmTitle(targetName(ask))} body={ask.body ?? m.forge.harness.confirmBody} action={m.forge.harness.confirmAction} onCancel={cancelSwitch} onConfirm={() => void confirmSwitch(toast, upsert)} />;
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
    </div>,
    document.body,
  );
}
