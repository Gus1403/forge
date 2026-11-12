// Forge: the left side. The brand with a new session, Para ti with its count, "Buscar o ir a…", the threads in their
// folders (Fijados, then one per board), and the owner's button that opens Configuración. Each folder lists what
// works, what finished unread and what needs the owner, then the most recent resting threads, with "Mostrar N más" and
// "Archivados · N". A row moves only when its state changes (a FLIP animation), never while the pointer is over the
// list; rows are memoized, so a state frame re-renders only the rows whose card changed.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Archive, Bot, Check, ChevronDown, ChevronRight, CircleAlert, Cpu, Inbox, Pin, PinOff, Radio, Search, Settings, SquarePen, SquareTerminal } from 'lucide-react';
import { agentLabel, cardName, compareThreads, modelName, cx, isArchived, shortAgo, statusOf, statusSentence, STATUS_RANK, type ThreadStatus } from '../format';
import { m } from '../messages';
import { docs, go, href, isHiddenQuestion, rename, stored, useHiddenVersion, useNow, useRenaming } from '../store';
import type { AgentOption, Board, Card, State } from '../types';
import type { Task } from '../chat/types';
import { taskName } from '../chat/Controls';
import { CardMenu, lifecycle } from './CardMenu';
import { Glyph, Logo, Spinner } from './Glyph';
import { endCard, isArchiving, isGone, patchCard, useMoves, withPatch } from './actions';
import { runningOf, shownTasks, useCardTasks, useTaskPoller } from './tasks';
import { openPalette } from './Palette';

interface Props {
  state: State;
  cards: Card[];
  waiting: number;
  selected: string | null;
  /** Para ti or Configuración is what the main area shows (their row is marked). */
  current: 'inbox' | 'config' | null;
  phone: boolean;
  touch: boolean;
  owner: { name: string; warn: boolean };
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  /** The fleet's agents, for the preview's "Codex · GPT-6 Sol". */
  agents: AgentOption[];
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
  label: string;
  rows: { card: Card; status: ThreadStatus }[];
  restHidden: number;
  archived: { card: Card; status: ThreadStatus }[];
  working: number;
  yours: number;
}

/** Fijados first (pinned and not archived), then one folder per board; a pinned thread is not repeated in its folder. */
function buildFolders(cards: Card[], boards: Board[], selected: string | null, more: Set<string>, frozen: Map<string, number> | null): FolderView[] {
  const boardOf = (c: Card) => boards.find((b) => b.id === c.board) ?? boards[0];
  const all = cards.filter((c) => !isGone(c.id) && c.kind !== 'note').map((raw) => {
    const card = withPatch(raw);
    const archived = isArchived(card, boardOf(card)) || isArchiving(card.id);
    return { card, archived, status: archived ? ('rest' as ThreadStatus) : statusOf(card, isHiddenQuestion) };
  });
  const order = (list: typeof all) => list.slice().sort((a, b) => compareThreads(a.card, b.card, a.status, b.status));
  // while the pointer is over the list nothing moves: rows keep their last place, new ones go after them
  const hold = <T extends { card: Card }>(rows: T[]) => {
    if (!frozen) return rows;
    const at = (x: T) => frozen.get(x.card.id) ?? Number.MAX_SAFE_INTEGER;
    return rows.map((x, i) => ({ x, i })).sort((a, b) => at(a.x) - at(b.x) || a.i - b.i).map((y) => y.x);
  };
  const folders: { id: string; label: string; items: typeof all }[] = [
    { id: 'pin', label: m.forge.pinned, items: all.filter((x) => x.card.pinned && !x.archived) },
    ...boards.map((b) => ({ id: b.id, label: b.customers ? m.forge.customersFolder : b.name, items: all.filter((x) => boardOf(x.card)?.id === b.id && !(x.card.pinned && !x.archived)) })),
  ];
  return folders
    .filter((f) => f.id !== 'pin' || f.items.length)
    .map((f) => {
      const live = order(f.items.filter((x) => !x.archived));
      const active = live.filter((x) => STATUS_RANK[x.status] < 3);
      const rest = live.filter((x) => STATUS_RANK[x.status] >= 3);
      const cap = more.has(f.id) ? Infinity : Math.max(5, 12 - active.length);
      const shown = rest.slice(0, cap);
      // the open thread always shows, wherever it sits
      const sel = rest.slice(shown.length).find((x) => x.card.id === selected);
      const archived = f.items.filter((x) => x.archived).sort((a, b) => (Date.parse(b.card.closedAt ?? b.card.since ?? '') || 0) - (Date.parse(a.card.closedAt ?? a.card.since ?? '') || 0));
      return {
        id: f.id,
        label: f.label,
        rows: hold([...active, ...shown, ...(sel ? [sel] : [])]).map(({ card, status }) => ({ card, status })),
        restHidden: rest.length - shown.length - (sel ? 1 : 0),
        archived: archived.map(({ card, status }) => ({ card, status })),
        working: live.filter((x) => x.status === 'work').length,
        yours: live.filter((x) => x.status === 'ask' || x.status === 'done').length,
      };
    });
}

export function Sidebar({ state, cards, waiting, selected, current, phone, touch, owner, toast, upsert, agents }: Props) {
  useHiddenVersion();
  useMoves();
  const [closed, setClosed] = useState(readClosed);
  const [more, setMore] = useState<Set<string>>(() => new Set());
  const [archOpen, setArchOpen] = useState<Set<string>>(() => new Set());
  const [kids, setKids] = useState<Set<string>>(() => new Set());
  const [hovering, setHovering] = useState(false);
  const frozen = useRef<Map<string, number>>(new Map());
  const list = useRef<HTMLDivElement>(null);
  // the same board objects while the boards do not change, so a state frame re-renders only the rows that changed
  const boardsKey = JSON.stringify(state.boards);
  const boards = useMemo(() => state.boards, [boardsKey]);
  const boardById = useMemo(() => new Map(boards.map((b) => [b.id, b])), [boards]);
  const folders = buildFolders(cards, boards, selected, more, hovering && !touch ? frozen.current : null);
  const shown = folders.flatMap((f) => (closed.has(f.id) ? [] : [...f.rows, ...(archOpen.has(f.id) ? f.archived : [])]));
  visibleIds = shown.map((r) => r.card.id);
  if (!hovering) frozen.current = new Map(visibleIds.map((id, i) => [id, i]));
  useTaskPoller(cards, selected, true);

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
      for (const r of rows) {
        const was = tops.current.get(r.dataset.id!);
        const d = was === undefined ? 0 : was - now.get(r.dataset.id!)!;
        if (Math.abs(d) > 1 && Math.abs(d) < 900) r.animate([{ transform: `translateY(${d}px)` }, { transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2,.7,.3,1)' });
      }
    }
    sig.current = order;
    tops.current = now;
  });

  const preview = useHoverPreview(list, !touch && !phone);
  const tool = state.tool.name || m.forge.brand;

  return (
    <aside className="side" aria-label={m.forge.sidebar}>
      <div className="brand">
        <Logo />
        <b>{tool}</b>
        <span className="sp" />
        {phone && (
          <button className="ib" title={m.forge.search} aria-label={m.forge.search} onClick={openPalette}>
            <Search size={17} />
          </button>
        )}
        <a className="ib" href={href.create()} title={m.forge.newSession} aria-label={m.forge.newSession}>
          <SquarePen size={16} />
        </a>
      </div>
      {!phone && (
        <nav className="nav" aria-label={m.forge.sidebar}>
          <a className={cx('navrow', current === 'inbox' && 'on')} href={href.inbox} aria-current={current === 'inbox' ? 'page' : undefined} data-nav="inbox">
            <Inbox size={16} aria-hidden="true" />
            {m.forge.paraTi}
            {waiting > 0 && <span className="cnt">{waiting}</span>}
          </a>
          <button className="navrow" onClick={openPalette} data-nav="search">
            <Search size={16} aria-hidden="true" />
            {m.forge.search}
            <kbd>{m.forge.searchKey}</kbd>
          </button>
        </nav>
      )}
      <div
        className="list"
        ref={list}
        data-hold={hovering ? '1' : undefined}
        onPointerEnter={(e) => e.pointerType === 'mouse' && setHovering(true)}
        onPointerLeave={() => {
          setHovering(false);
          preview.hide();
        }}
      >
        {folders.map((f) => {
          const isClosed = closed.has(f.id);
          return (
            <section key={f.id} className="fold" data-folder={f.id} aria-label={f.label}>
              <button className={cx('sec', isClosed && 'closed')} aria-expanded={!isClosed} onClick={() => toggleFolder(f.id)}>
                <ChevronDown size={12} className="chev" aria-hidden="true" />
                <span className="sl">{f.label}</span>
                <span className="n">
                  {f.working > 0 && (
                    <span className="nw" title={m.forge.folderWorking(f.working)} aria-label={m.forge.folderWorking(f.working)}>
                      <Spinner size={11} />
                      {f.working}
                    </span>
                  )}
                  {f.yours > 0 && (
                    <span className="ny" title={m.forge.folderYours(f.yours)} aria-label={m.forge.folderYours(f.yours)}>
                      <i />
                      {f.yours}
                    </span>
                  )}
                </span>
              </button>
              {!isClosed && (
                <>
                  {f.rows.map(({ card, status }) => (
                    <ThreadRow key={card.id} card={card} status={status} board={boardById.get(card.board)} selected={card.id === selected} kidsOpen={kids.has(card.id)} onKids={toggleKids} touch={touch} toast={toast} upsert={upsert} />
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
                    f.archived.map(({ card, status }) => (
                      <ThreadRow key={card.id} card={card} status={status} board={boardById.get(card.board)} selected={card.id === selected} kidsOpen={false} onKids={toggleKids} touch={touch} toast={toast} upsert={upsert} archived />
                    ))}
                </>
              )}
            </section>
          );
        })}
        {state.others.length > 0 && <Others sessions={state.others.map((o) => o.session)} />}
      </div>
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
      {preview.node(cards, agents)}
    </aside>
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
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  archived?: boolean;
}

/** One thread: its name, one glyph (or its time at rest), and on hover Fijar, Archivar and ⋯. Memoized by its card. */
const ThreadRow = memo(function ThreadRow({ card: c, status, board, selected, kidsOpen, onKids, touch, toast, upsert, archived }: RowProps) {
  // Render counter for verify.mjs (only counts when the check asks for it).
  const perf = (window as { __forjaPerf?: { tiles: number } }).__forjaPerf;
  if (perf) perf.tiles++;
  const tasks = useCardTasks(c.id);
  const kids = useMemo(() => (c.conversation ? shownTasks(tasks) : []), [tasks, c.conversation]);
  const renaming = useRenaming(c.id, 'row');
  const name = cardName(c);
  const life = lifecycle(c, board);
  const running = kids.filter((t) => t.status === 'running').length;
  const strong = status === 'work' || status === 'ask' || status === 'done';
  return (
    <>
      <div
        className={cx('row', selected && 'sel', strong && 'strong', archived && 'arch')}
        data-id={c.id}
        data-status={status}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button, input')) return;
          e.preventDefault();
          rename.start(c.id, 'row');
        }}
      >
        {kids.length > 0 ? (
          <button className={cx('tw has', kidsOpen && 'open')} aria-expanded={kidsOpen} aria-label={kidsOpen ? m.forge.collapse(name) : m.forge.expand(name)} onClick={() => onKids(c.id)}>
            <ChevronRight size={11} aria-hidden="true" />
          </button>
        ) : (
          <span className="tw" />
        )}
        {renaming ? (
          <RenameBox card={c} toast={toast} upsert={upsert} />
        ) : (
          <a className="t" href={href.card(c.id)} aria-current={selected ? 'page' : undefined} draggable={false}>
            {/* the name truncates in its own box: the link's ::after (the whole row's hit area) stays out of it */}
            <span className="tn">{name}</span>
          </a>
        )}
        {!touch && !renaming && (
          <span className="acts">
            <button className="ib" title={c.pinned ? m.forge.unpin : m.forge.pin} aria-label={c.pinned ? m.forge.unpin : m.forge.pin} data-act="pin" onClick={() => void patchCard(c, { pinned: !c.pinned }, toast, upsert, c.pinned ? m.forge.unpinned : m.forge.pinned1)}>
              {c.pinned ? <PinOff size={13} /> : <Pin size={13} />}
            </button>
            {life.canEnd && (
              <button className="ib" title={m.forge.archive} aria-label={m.forge.archive} data-act="archive" onClick={() => (c.workActive ? document.querySelector<HTMLElement>(`.row[data-id="${CSS.escape(c.id)}"] .cmenu`)?.click() : void endCard(c, toast))}>
                <Archive size={13} />
              </button>
            )}
            <CardMenu card={c} board={board} toast={toast} upsert={upsert} where="row" />
          </span>
        )}
        {!renaming && (status === 'rest' ? <RowAgo card={c} /> : <span className="g">{<Glyph status={status} />}</span>)}
      </div>
      {kids.length > 0 && kidsOpen && <KidRows cardId={c.id} kids={kids} />}
      {kids.length >= 2 && !kidsOpen && running > 0 && <Cells kids={kids} />}
    </>
  );
});

function RowAgo({ card: c }: { card: Card }) {
  const now = useNow();
  return <span className="ago">{shortAgo(c.closedAt ?? c.since ?? c.customer?.lastAt ?? c.activityAt, now)}</span>;
}

const KIND_ICON = { agent: Bot, lane: Cpu, shell: SquareTerminal, monitor: Radio } as const;

/** The thread's background work nested under it, each with its own spinner or check; a click opens its steps. */
function KidRows({ cardId, kids }: { cardId: string; kids: Task[] }) {
  return (
    <div className="kid" role="group">
      {kids.map((k) => {
        const Icon = KIND_ICON[k.kind] ?? SquareTerminal;
        return (
          <button
            key={k.id}
            className="row krow"
            data-task={k.id}
            data-kind={k.kind}
            onClick={() => {
              go(href.card(cardId));
              docs.open({ kind: 'task', cardId, taskId: k.id, title: `${m.chat.taskKind[k.kind] ?? k.kind} · ${taskName(k)}` });
            }}
          >
            <Icon size={13} aria-hidden="true" />
            <span className="t">{taskName(k)}</span>
            <span className="g">{k.status === 'running' ? <Spinner size={13} label={m.chat.taskStatus.running} /> : k.status === 'failed' ? <CircleAlert size={13} className="kfail" aria-label={m.chat.taskStatus.failed} /> : <Check size={13} className="kdone" aria-label={m.chat.taskStatus[k.status]} />}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Collapsed, a thread with two or more tasks shows one thin cell per task: lit while it runs, solid once it ended. */
function Cells({ kids }: { kids: Task[] }) {
  const done = kids.filter((k) => k.status !== 'running').length;
  return (
    <div className="cells" title={m.forge.cells(done, kids.length)} aria-label={m.forge.cells(done, kids.length)} role="img">
      {kids.map((k) => (
        <i key={k.id} className={k.status === 'running' ? 'run' : 'done'} />
      ))}
    </div>
  );
}

/** Renaming in place (double click, or Renombrar in a menu): Enter or leaving saves, Esc cancels, empty clears it. */
export function RenameBox({ card: c, toast, upsert, className }: { card: Card; toast: (t: string) => void; upsert: (c: Card) => void; className?: string }) {
  const [value, setValue] = useState(() => cardName(c));
  const box = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    box.current?.focus();
    box.current?.select();
  }, []);
  const save = () => {
    if (done.current) return;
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
      onChange={(e) => setValue(e.target.value)}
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

function Others({ sessions }: { sessions: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="otras">
      <button className="more" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {m.forge.others(sessions.length)}
      </button>
      {open && (
        <p>
          {sessions.join(' · ')}
          <span className="hint"> · {m.othersHint}</span>
        </p>
      )}
    </div>
  );
}

/** After ~500 ms over a row, its name, its status in words and its last words. */
function useHoverPreview(list: React.RefObject<HTMLDivElement | null>, on: boolean) {
  const [shown, setShown] = useState<{ id: string; top: number; left: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    const el = list.current;
    if (!el || !on) return;
    let over: string | null = null;
    const move = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      const row = (e.target as HTMLElement).closest<HTMLElement>('.row[data-id]');
      const id = row?.dataset.id ?? null;
      if (id === over) return;
      over = id;
      window.clearTimeout(timer.current);
      setShown(null);
      if (!row || !id) return;
      timer.current = window.setTimeout(() => {
        if (!row.isConnected || document.querySelector('.cmpop, .rename')) return;
        const r = row.getBoundingClientRect();
        setShown({ id, top: r.top - 6, left: r.right + 10 });
      }, 500);
    };
    const hide = () => {
      over = null;
      window.clearTimeout(timer.current);
      setShown(null);
    };
    el.addEventListener('pointerover', move);
    el.addEventListener('scroll', hide, { passive: true });
    el.addEventListener('pointerdown', hide);
    return () => {
      el.removeEventListener('pointerover', move);
      el.removeEventListener('scroll', hide);
      el.removeEventListener('pointerdown', hide);
      window.clearTimeout(timer.current);
    };
  }, [list, on]);
  return {
    hide: () => {
      window.clearTimeout(timer.current);
      setShown(null);
    },
    node: (cards: Card[], agents: AgentOption[]) => {
      const c = shown ? cards.find((x) => x.id === shown.id) : undefined;
      return shown && c ? <HoverCard card={c} agents={agents} top={shown.top} left={shown.left} /> : null;
    },
  };
}

function HoverCard({ card: c, agents, top, left }: { card: Card; agents: AgentOption[]; top: number; left: number }) {
  const now = useNow();
  const tasks = useCardTasks(c.id);
  const ref = useRef<HTMLDivElement>(null);
  const [y, setY] = useState(top);
  useLayoutEffect(() => {
    const h = ref.current?.offsetHeight ?? 0;
    setY(Math.max(8, Math.min(top, window.innerHeight - h - 10)));
  }, [top]);
  const status = statusOf(c, isHiddenQuestion);
  const run = runningOf(tasks);
  const said = c.questions?.find((q) => !q.old)?.text || c.line || c.lastSaid || c.work || m.forge.noLastWords;
  return (
    <div ref={ref} className="hc" role="tooltip" style={{ top: y, left }}>
      <b>{cardName(c)}</b>
      <div className="s">
        <Glyph status={status} />
        <span>{statusSentence(c, status, { count: run.length, first: run[0] ? taskName(run[0]).toLowerCase() : null }, now)}</span>
      </div>
      {c.kind !== 'note' && c.agent && <div className="ag">{[agentLabel(c.agent, agents), modelName(c.model)].filter(Boolean).join(' · ')}</div>}
      <p>{said}</p>
    </div>
  );
}
