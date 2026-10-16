import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, ChevronDown, ChevronRight, ExternalLink, PackageCheck, Plus, RotateCcw, Search, Share, TriangleAlert, X } from 'lucide-react';
import { api, ApiError, linkHref } from '../api';
import { chatTime, cx, hasLiveSession, humanTitle, isStalled, matchCard, modelTag, relative, routineTone, sortCards, stateWord } from '../format';
import { m } from '../messages';
import { href, notifications, push, stored, useNow, usePushState } from '../store';
import type { AgentOption, Board, Card, State } from '../types';
import { Ago } from './Ago';
import { RoutineLine } from './RoutineLine';

interface Props {
  hidden: boolean;
  state: State;
  cards: Card[];
  /** Para ti count (also on the bell). */
  waiting: number;
  board: Board;
  /** Show Para ti (the children) instead of the board. */
  inbox: boolean;
  agents: AgentOption[];
  phone: boolean;
  onMove: (id: string, column: number) => void;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  children: React.ReactNode;
}

export function BoardView({ hidden, state, cards, waiting, board, inbox, agents, phone, onMove, toast, upsert, children }: Props) {
  const [pcol, setPcol] = useState(-1);
  const [over, setOver] = useState<number | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => setPcol(-1), [board.id]);

  const now = Date.parse(state.now) || Date.now();
  // Closed cards stay in state; the board shows them only behind the "Cerradas" toggle.
  const closedCol = board.closedColumn;
  const onBoard = useMemo(() => cards.filter((c) => c.board === board.id), [cards, board.id]);
  const all = useMemo(() => onBoard.filter((c) => c.column !== closedCol), [onBoard, closedCol]);
  const closed = useMemo(() => (closedCol === undefined ? [] : onBoard.filter((c) => c.column === closedCol).sort((a, b) => Date.parse(b.closedAt ?? b.updatedAt) - Date.parse(a.closedAt ?? a.updatedAt))), [onBoard, closedCol]);
  const q = query.trim();
  const mine = useMemo(() => sortCards(q ? all.filter((c) => matchCard(c, q)) : all, now), [all, q, now]);
  // the columns the board shows, by their index in the board config
  const shown = board.columns.map((_, i) => i).filter((i) => i !== closedCol);
  const counts = board.columns.map((_, i) => mine.filter((c) => c.column === i).length);
  // A column that emptied (or was filtered out) cannot stay selected: its pill is gone.
  const col = pcol >= 0 && counts[pcol] ? pcol : -1;
  // Columns computed from the customers' chats: nobody moves those cards by hand.
  const fixed = !!board.derived;

  const orchestrator = cards.find((c) => /orchestrator|orquestador/i.test(c.title));
  const isDefault = state.boards[0]?.id === board.id;
  const openCount = (b: Board) => cards.filter((c) => c.board === b.id && c.column !== b.closedColumn).length;

  // "/" jumps to the search from anywhere on the board that is not a text field.
  useEffect(() => {
    if (hidden || inbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.('input, textarea, select, [contenteditable]')) return;
      e.preventDefault();
      setSearching(true);
      requestAnimationFrame(() => searchRef.current?.focus());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hidden, inbox]);
  const closeSearch = () => {
    setQuery('');
    setSearching(false);
  };

  // Stable handlers: a memoized tile must not re-render because its column did.
  const onDragStart = useCallback((e: React.DragEvent, id: string) => {
    e.dataTransfer.setData('text/plain', id);
    e.dataTransfer.effectAllowed = 'move';
    setDragging(id);
  }, []);
  const onDragEnd = useCallback(() => {
    setDragging(null);
    setOver(null);
  }, []);

  const columns = board.columns.map((_, i) => mine.filter((c) => c.column === i));
  // An empty column is a slim rail; a crowded one gets more room and lays its cards side by side.
  // Sized from the whole board so the columns do not jump while a search narrows them. A rail opens
  // over its neighbours while a card is dragged over it, so nothing on the board moves under the card.
  const sizes = board.columns.map((_, i) => all.filter((c) => c.column === i).length);
  const tracks = shown.map((i) => (sizes[i] ? `minmax(0,${Math.min(4, Math.ceil(sizes[i] / 6))}fr)` : '40px')).join(' ');
  // An open rail is 110 px wider than its track: it grows to the right when a column with cards or
  // three more rails (50 px each with the gap) are there to take it, else to the left.
  const roomRight = (i: number) => {
    const after = shown.slice(shown.indexOf(i) + 1);
    return after.some((j) => sizes[j] > 0) || after.length >= 3;
  };
  const from = dragging ? all.find((c) => c.id === dragging)?.column : undefined;

  const search = (
    <div className="search">
      <Search size={16} aria-hidden="true" />
      <input
        ref={searchRef}
        type="text"
        inputMode="search"
        enterKeyHint="search"
        value={query}
        placeholder={m.search}
        aria-label={m.searchLabel}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          if (query) setQuery('');
          else {
            setSearching(false);
            e.currentTarget.blur();
          }
        }}
      />
      {query || phone ? (
        <button
          type="button"
          title={query ? m.searchClear : m.searchClose}
          aria-label={query ? m.searchClear : m.searchClose}
          onClick={() => {
            if (query) {
              setQuery('');
              searchRef.current?.focus();
            } else closeSearch();
          }}
        >
          <X size={16} />
        </button>
      ) : (
        <kbd aria-hidden="true">/</kbd>
      )}
    </div>
  );

  // On the phone the tabs get their own row: four of them do not fit next to the logo and the bell.
  const tabs = (
    <nav className={cx('tabs', phone && 'prow')} aria-label={m.boards}>
      <a href={href.inbox} className={cx('fy', inbox && 'on')} aria-current={inbox ? 'page' : undefined}>
        {m.inbox}
        {waiting > 0 && <span className="c n">{waiting}</span>}
      </a>
      {state.boards.map((b) => {
        const on = !inbox && b.id === board.id;
        return (
          <a key={b.id} href={href.board(b.id)} className={cx(on && 'on')} aria-current={on ? 'page' : undefined}>
            {phone ? b.name.split(' ')[0] : b.name}
            {!phone && <span className="c">{openCount(b)}</span>}
          </a>
        );
      })}
    </nav>
  );

  return (
    <div className="boardview" hidden={hidden}>
      <div className="tb">
        {phone && searching && !inbox ? (
          search
        ) : (
          <div className="logo">
            <span className="mk">{state.tool.name.charAt(0).toUpperCase()}</span>
            {state.tool.name}
          </div>
        )}
        {!phone && tabs}
        {!(phone && searching && !inbox) && <span className="sp" />}
        {!phone && !inbox && search}
        {phone && !searching && !inbox && (
          <button
            className="icb"
            title={m.searchLabel}
            aria-label={m.searchLabel}
            onClick={() => {
              setSearching(true);
              requestAnimationFrame(() => searchRef.current?.focus());
            }}
          >
            <Search size={18} />
          </button>
        )}
        {!phone && orchestrator && (
          <a className="btn sm" href={href.card(orchestrator.id)} title={m.orchestratorHint}>
            {m.orchestrator}
          </a>
        )}
        <BellButton count={waiting} />
        {!phone && (
          <a className="btn p sm" href={href.create()}>
            <Plus size={16} />
            {m.newSession}
          </a>
        )}
      </div>
      {phone && tabs}

      {!inbox && phone && all.length > 0 && (
        <div className="pcols" role="group" aria-label={m.columns}>
          <button className={cx(col < 0 && 'on')} aria-pressed={col < 0} onClick={() => setPcol(-1)}>
            {m.all} {mine.length}
          </button>
          {board.columns.map((name, i) =>
            counts[i] && i !== closedCol ? (
              <button key={i} className={cx(col === i && 'on')} aria-pressed={col === i} onClick={() => setPcol(i)}>
                {name} {counts[i]}
              </button>
            ) : null,
          )}
        </div>
      )}

      <div className="scroll">
        {inbox ? (
          children
        ) : all.length === 0 && closed.length === 0 ? (
          <p className="empty">{m.emptyBoard}</p>
        ) : all.length === 0 ? null : phone ? (
          <div className="plist">
            {(col < 0 ? (fixed ? shown.flatMap((i) => columns[i]) : mine) : columns[col]).map((c) => (
              <CardTile key={c.id} card={c} agents={agents} reviewCol={board.reviewColumn} />
            ))}
            {q && mine.length === 0 && <p className="empty small">{m.searchNone(q)}</p>}
          </div>
        ) : (
          <>
            {q && mine.length === 0 && <p className="empty small found">{m.searchNone(q)}</p>}
            <div className={cx('cols', dragging && 'drag')} style={{ gridTemplateColumns: tracks }}>
              {shown.map((i) => {
                const name = board.columns[i];
                const inCol = columns[i];
                const open = sizes[i] === 0 && over === i && from !== i;
                const rail = sizes[i] === 0 && !open;
                // entering counts too: a card held still over a rail must open it
                const enter = (e: React.DragEvent) => {
                  if (!dragging) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (over !== i) setOver(i);
                };
                return (
                  <section
                    key={i}
                    className={cx('col', sizes[i] === 0 && 'none', rail && 'rail', open && (roomRight(i) ? 'open to-r' : 'open to-l'), from === i && 'src', over === i && from !== i && 'over')}
                    data-col={i}
                    aria-label={name}
                    onDragEnter={enter}
                    onDragOver={enter}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((o) => (o === i ? null : o));
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const id = e.dataTransfer.getData('text/plain') || dragging;
                      setOver(null);
                      setDragging(null);
                      if (id) onMove(id, i);
                    }}
                  >
                    <h4>
                      {name}
                      {!rail && <span>{inCol.length}</span>}
                    </h4>
                    {rail ? null : inCol.length > 0 ? (
                      <div className="stack">
                        {inCol.map((c) => (
                          <CardTile key={c.id} card={c} agents={agents} reviewCol={board.reviewColumn} dragging={dragging === c.id} onDragStart={fixed ? undefined : onDragStart} onDragEnd={fixed ? undefined : onDragEnd} />
                        ))}
                      </div>
                    ) : (
                      // while a search is on, a column with cards is not empty, only filtered
                      sizes[i] === 0 && <p className="vac">{m.emptyColumn}</p>
                    )}
                  </section>
                );
              })}
            </div>
          </>
        )}
        {!inbox && closed.length > 0 && !q && <Closed cards={closed} agents={agents} toast={toast} upsert={upsert} />}
        {!inbox && isDefault && state.others.length > 0 && !q && <Others sessions={state.others.map((o) => o.session)} />}
        {phone && <div className="fabroom" />}
      </div>

      {phone && (
        <a className="fab" href={href.create()} aria-label={m.newSession} title={m.newSession}>
          <Plus size={22} />
        </a>
      )}
    </div>
  );
}

interface TileProps {
  card: Card;
  agents: AgentOption[];
  /** The board's review column: a card there says what it delivered. */
  reviewCol?: number;
  dragging?: boolean;
  onDragStart?: (e: React.DragEvent, id: string) => void;
  onDragEnd?: () => void;
}

/** Memoized: the store keeps the same card object until its content changes (store.share). */
const CardTile = memo(function CardTile({ card: c, agents, reviewCol, dragging, onDragStart, onDragEnd }: TileProps) {
  // Render counter for verify.mjs (only counts when the check asks for it).
  const perf = (window as { __forjaPerf?: { tiles: number } }).__forjaPerf;
  if (perf) perf.tiles++;
  // A customer is known by name; what matters is who wrote last and when.
  if (c.customer) {
    return (
      <a className={cx('card', 'cust', c.need && `st-${c.need}`)} href={href.card(c.id)} data-id={c.id}>
        <div className="nm2">
          <span className="dot" />
          {c.customer.name || c.title}
        </div>
        <ChatLine card={c} />
        {c.need && <div className="why">{c.question?.text || c.needReason || m.need[c.need]}</div>}
      </a>
    );
  }
  // A session is known by what it works on; its tmux name becomes the quiet label above.
  const human = humanTitle(c);
  const body = human || c.work;
  const tag = c.kind === 'note' ? '' : modelTag(c, agents);
  const word = c.kind === 'note' ? '' : stateWord(c);
  const live = hasLiveSession(c);
  // One quiet line: what it is doing and since when. A routine nobody started says when it last ran.
  const meta = isStalled(c) ? (
    <span className="meta stalled">{m.stalled(c.stalledMinutes!)}</span>
  ) : live && (word || c.activityAt) ? (
    <span className="meta">
      {word}
      {word && c.activityAt && ' · '}
      <Ago at={c.activityAt} />
    </span>
  ) : c.kind === 'routine' && c.lastRunAt ? (
    <span className="meta">
      {m.lastRun} <Ago at={c.lastRunAt} />
    </span>
  ) : word ? (
    <span className="meta">{word}</span>
  ) : null;
  // A routine that reports its runs is its own kind of card: name, how the last run went, the result.
  const routine = routineTone(c);
  const resultUrl = routine && c.resultUrl ? linkHref(c.id, c.resultUrl) : null;
  const hasFooter = routine ? !!c.cadence || !!resultUrl : c.kind === 'note' || !!meta || !!tag || !!c.cadence;
  // A routine that is a session (iteration 5) also says what that session is doing right now.
  const bound = !!routine && live;
  return (
    <a
      className={cx('card', c.need && `st-${c.need}`, c.quiet && !c.need && 'quiet', dragging && 'dragging')}
      href={href.card(c.id)}
      data-id={c.id}
      draggable={!!onDragStart}
      onDragStart={onDragStart && ((e) => onDragStart(e, c.id))}
      onDragEnd={onDragEnd}
    >
      <div className={cx('nm2', human && 'sub')}>
        <span className={cx('dot', routine && `r-${routine}`)} />
        {human ? <span title={c.title}>{c.title}</span> : c.title}
      </div>
      {routine ? <RoutineLine card={c} /> : body && <div className={cx('w', human && 'main', !c.work && 'sum')}>{body}</div>}
      {!routine && c.need && <div className="why">{c.needReason || m.need[c.need]}</div>}
      {c.quiet && !c.need && <QuietLine card={c} />}
      {c.delivery && reviewCol !== undefined && c.column === reviewCol && (
        <div className="dl">
          <PackageCheck size={13} aria-hidden="true" />
          <span>{c.delivery.reason}</span>
        </div>
      )}
      {hasFooter && (
        <div className="ft">
          {c.kind === 'note' && <span className="tag">{m.notStarted}</span>}
          {!routine && meta}
          {c.cadence && <span className="tag">{c.cadence}</span>}
          {!routine && tag && <span className="tag mdl">{tag}</span>}
          {resultUrl && (
            // the card itself is a link: this one opens the result without opening the card
            <span
              className="rlink"
              role="link"
              tabIndex={0}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                window.open(resultUrl, '_blank', 'noopener,noreferrer');
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                e.stopPropagation();
                window.open(resultUrl, '_blank', 'noopener,noreferrer');
              }}
            >
              {m.viewResult}
              <ExternalLink size={12} />
            </span>
          )}
        </div>
      )}
      {bound && (
        <div className="ft now">
          {meta}
          {tag && <span className="tag mdl">{tag}</span>}
        </div>
      )}
      {c.crosses.length > 0 && (
        <div className="ft">
          <span className="tag x">
            <TriangleAlert size={11} />
            {m.crossesWith(c.crosses.join(', '))}
          </span>
        </div>
      )}
    </a>
  );
});

/** "Cliente · 10:42 · «¿Tienen envío?»", in this screen's time zone. */
function ChatLine({ card }: { card: Card }) {
  const now = useNow();
  const cu = card.customer;
  if (!cu?.lastAt) return null;
  return (
    <div className={cx('w', 'chat', cu.lastFrom === 'customer' && 'them')}>
      <b>{m.customerFrom[cu.lastFrom] ?? m.customerFrom.us}</b>
      {` · ${chatTime(cu.lastAt, now)}`}
      {cu.lastText && ` · «${cu.lastText}»`}
    </div>
  );
}

function QuietLine({ card }: { card: Card }) {
  const now = useNow();
  if (!card.quiet) return null;
  return <div className="why soft">{card.quiet.reason === 'gone' ? m.quietGone : m.quietSince(relative(card.quiet.since, now))}</div>;
}

/** Cards the owner closed (or that closed themselves): folded under the board, each with Reabrir. */
function Closed({ cards, agents, toast, upsert }: { cards: Card[]; agents: AgentOption[]; toast: (text: string) => void; upsert: (card: Card) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const reopen = async (id: string) => {
    setBusy(id);
    try {
      upsert(await api.reopen(id));
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(m.actionFailed);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="cerradas">
      <button className="tg" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        {m.closedCards(cards.length)}
      </button>
      {open && (
        <ul>
          {cards.map((c) => (
            <li key={c.id} data-id={c.id}>
              <a href={href.card(c.id)} className="cb">
                <span className="t">{humanTitle(c) || c.title}</span>
                <span className="s">
                  {[c.delivery?.reason, modelTag(c, agents)].filter(Boolean).join(' · ')}
                  {c.closedAt && (
                    <>
                      {c.delivery?.reason || modelTag(c, agents) ? ' · ' : ''}
                      <Ago at={c.closedAt} />
                    </>
                  )}
                </span>
              </a>
              <button className="btn sm" disabled={busy === c.id} onClick={() => void reopen(c.id)}>
                <RotateCcw size={14} />
                {m.reopen}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Others({ sessions }: { sessions: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="otras">
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        {m.others(sessions.length)}
        <span className="hint">{m.othersHint}</span>
      </button>
      {open && <p>{sessions.join(' · ')}</p>}
    </div>
  );
}

function BellButton({ count }: { count: number }) {
  const [open, setOpen] = useState(false);
  const [perm, setPerm] = useState(notifications.permission);
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState<'sent' | 'failed' | null>(null);
  const pushState = usePushState();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  // iPhone only pushes to an installed app, so there the offer is the install hint, not a button.
  const install = notifications.needsHomeScreen();
  const canPush = push.supported();
  const on = !install && perm === 'granted' && (!canPush || pushState === 'on');
  const offer = !install && !on && (perm === 'default' || perm === 'granted');
  const enabling = busy || pushState === 'pending';
  return (
    <div className="bellwrap" ref={ref}>
      <button
        className="bell"
        title={m.notices}
        aria-label={m.notices}
        aria-expanded={open}
        onClick={() => {
          setPerm(notifications.permission());
          setTested(null);
          setOpen((o) => !o);
        }}
      >
        <Bell size={18} />
        {count > 0 && <b>{count}</b>}
      </button>
      {open && (
        <div className="pop" role="dialog" aria-label={m.notices}>
          <strong>{m.bellCount(count)}</strong>
          {install && <p>{m.bellHomeScreen}</p>}
          {offer && (
            <>
              <p>{pushState === 'failed' ? m.bellFailed : m.bellEnableHint}</p>
              <button
                className="btn p sm"
                disabled={enabling}
                onClick={async () => {
                  setBusy(true);
                  setPerm(await push.enable());
                  setBusy(false);
                }}
              >
                {enabling ? m.bellEnabling : m.bellEnable}
              </button>
            </>
          )}
          {on && <p>{m.bellOn}</p>}
          {on && canPush && (
            <>
              <button
                className="btn sm"
                onClick={() =>
                  push.test().then(
                    () => setTested('sent'),
                    () => setTested('failed'),
                  )
                }
              >
                {m.bellTest}
              </button>
              <button className="btn sm quiet" onClick={() => void push.disable()}>
                {m.bellDisable}
              </button>
              <p role="status">{tested === 'sent' ? m.bellTestSent : tested === 'failed' ? m.bellTestFailed : ''}</p>
            </>
          )}
          {!install && perm === 'denied' && <p>{notifications.installedIOS() ? m.bellBlockedInstalled : m.bellBlocked}</p>}
          {!install && perm === 'unsupported' && <p>{m.bellUnsupported}</p>}
        </div>
      )}
    </div>
  );
}

const INSTALL_DISMISSED = 'forja.install.dismissed';

/** iPhone in the browser: the app opens full screen and can notify only from the home screen. Shown until dismissed. */
export function InstallHint({ name }: { name: string }) {
  const [show, setShow] = useState(() => notifications.needsHomeScreen() && !stored.get(INSTALL_DISMISSED));
  if (!show) return null;
  return (
    <div className="install" role="note">
      <Share size={18} aria-hidden="true" />
      <p>
        {m.installTitle(name)} <span>{m.installSteps}</span>
      </p>
      <button
        title={m.installDismiss}
        aria-label={m.installDismiss}
        onClick={() => {
          stored.set(INSTALL_DISMISSED, '1');
          setShow(false);
        }}
      >
        <X size={18} />
      </button>
    </div>
  );
}
