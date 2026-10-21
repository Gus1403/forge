import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, ChevronDown, ChevronLeft, ChevronRight, Moon, Plus, Search, Share, X } from 'lucide-react';
import { cx, dropRefusal, groupOfCard, isArchived, matchCard, signalOf, tileAge, tileLine, type Signal } from '../format';
import { m } from '../messages';
import { href, notifications, push, stored, usePushState } from '../store';
import type { Board, Card, State } from '../types';
import { Ago } from './Ago';
import { moveCard, placeCards, useMoves } from './actions';
import { CardMenu, Confirm } from './CardMenu';
import { useCardDrag, type DragOver } from './drag';

interface Props {
  hidden: boolean;
  state: State;
  cards: Card[];
  /** Para ti count (also on the bell). */
  waiting: number;
  board: Board;
  /** Show Para ti (the children) instead of the board. */
  inbox: boolean;
  phone: boolean;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  children: React.ReactNode;
}

/**
 * A board (docs/ref-api.md, "Iteration 10"): the server places every card and orders each column; the owner can drag a
 * card to another column (that column's action) or another place in its column. The archived column stays folded
 * until it is opened (dropping a card on it closes the card).
 */
export function BoardView({ hidden, state, cards, waiting, board, inbox, phone, toast, upsert, children }: Props) {
  const [pcol, setPcol] = useState(-1);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  // a working session dropped on Archivadas: asks first
  const [confirmEnd, setConfirmEnd] = useState<{ card: Card; before: string | null } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setPcol(-1);
    setArchivedOpen(false);
  }, [board.id]);
  useMoves();

  const onBoard = useMemo(() => cards.filter((c) => c.board === board.id), [cards, board.id]);
  const q = query.trim();
  const mine = useMemo(() => (q ? onBoard.filter((c) => matchCard(c, q)) : onBoard), [onBoard, q]);
  const groups = board.groups ?? [];
  const archivedCol = groups.indexOf('archived');
  const columns = placeCards(mine, board);
  // Sized from the whole board so the counts do not jump while a search narrows them.
  const sizes = placeCards(onBoard, board).map((col) => col.length);
  const live = board.columns.map((_, i) => i).filter((i) => i !== archivedCol);
  const archived = archivedCol >= 0 ? columns[archivedCol] : [];
  const anyLive = live.some((i) => sizes[i] > 0);
  // A column that emptied (or was filtered out) cannot stay selected: its pill is gone.
  const col = pcol >= 0 && columns[pcol]?.length ? pcol : -1;

  const orchestrator = cards.find((c) => /orchestrator|orquestador/i.test(c.title));
  const isDefault = state.boards[0]?.id === board.id;
  const openCount = (b: Board) => cards.filter((c) => c.board === b.id && !isArchived(c, b)).length;

  const onDrop = useCallback(
    (id: string, over: DragOver) => {
      const card = onBoard.find((c) => c.id === id);
      const to = groups[over.col];
      if (!card || !to) return;
      const from = groupOfCard(card, board);
      // dropped where it already was: nothing to do
      if (to === from) {
        const here = placeCards(onBoard, board)[over.col] ?? [];
        const at = here.findIndex((c) => c.id === id);
        if ((here[at + 1]?.id ?? null) === over.before) return;
      }
      if (to === 'archived' && card.kind === 'session' && card.turn === 'working' && !dropRefusal(card, board, to)) return setConfirmEnd({ card, before: over.before });
      void moveCard(card, board, to, over.before, toast);
    },
    [onBoard, groups, board, toast],
  );
  const { drag, bind } = useCardDrag(onDrop);
  const dragged = drag ? onBoard.find((c) => c.id === drag.id) : undefined;
  // what the column under the card says: it takes it, or why not
  const verdict = (i: number) => (!dragged || drag?.over?.col !== i ? null : dropRefusal(dragged, board, groups[i]) ? 'nodrop' : 'droptarget');
  const dropMark = (i: number, c: Card, list: Card[]) => {
    if (!drag?.over || drag.over.col !== i || verdict(i) !== 'droptarget' || c.id === drag.id) return undefined;
    if (drag.over.before === c.id) return 'dropbefore';
    return !drag.over.before && list.filter((x) => x.id !== drag.id).at(-1)?.id === c.id ? 'dropafter' : undefined;
  };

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

  // the same board object while its columns do not change, so a state event re-renders only the tiles that changed
  const boardKey = JSON.stringify(board);
  const stable = useMemo(() => board, [boardKey]);
  const firsts = placeCards(onBoard, board).map((list) => list[0]?.id ?? null);
  const tiles = (i: number, list: Card[]) =>
    list.map((c) => <CardTile key={c.id} card={c} board={stable} first={firsts[i]} toast={toast} upsert={upsert} dragging={drag?.id === c.id} mark={dropMark(i, c, list)} bind={bind} />);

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

  const archivedToggle = (
    <button className="tg arch" aria-expanded={archivedOpen} onClick={() => setArchivedOpen((o) => !o)}>
      {m.archived(archived.length)}
      {archivedOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
    </button>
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

      {!inbox && phone && anyLive && (
        <div className="pcols" role="group" aria-label={m.columns}>
          <button className={cx(col < 0 && 'on')} aria-pressed={col < 0} onClick={() => setPcol(-1)}>
            {m.all} {live.reduce((n, i) => n + columns[i].length, 0)}
          </button>
          {live.map((i) =>
            columns[i].length ? (
              <button key={i} className={cx(col === i && 'on')} aria-pressed={col === i} onClick={() => setPcol(i)}>
                {board.columns[i]} {columns[i].length}
              </button>
            ) : null,
          )}
        </div>
      )}

      <div className={cx('scroll', !inbox && !phone && onBoard.length > 0 && 'cscroll-board')}>
        {inbox ? (
          children
        ) : onBoard.length === 0 ? (
          <p className="empty">{m.emptyBoard}</p>
        ) : phone ? (
          // stacked: one section per column, in the board's order; the archived ones folded at the end. While a card is
          // held, every column shows so it can be dropped in an empty one too.
          <div className="plist">
            {(col < 0 || drag ? live : [col]).map((i) =>
              columns[i].length || drag ? (
                <section key={i} className={cx('psec', verdict(i))} data-drop={i} aria-label={board.columns[i]}>
                  {(col < 0 || drag) && (
                    <h4>
                      {board.columns[i]}
                      <span>{columns[i].length}</span>
                    </h4>
                  )}
                  {columns[i].length ? tiles(i, columns[i]) : <div className="pdrop" />}
                </section>
              ) : null,
            )}
            {q && mine.length === 0 && <p className="empty small">{m.searchNone(q)}</p>}
            {(col < 0 || drag) && archivedCol >= 0 && (archived.length > 0 || drag) && (
              <section className={cx('psec parch', verdict(archivedCol))} data-drop={archivedCol} aria-label={m.archived(archived.length)}>
                {archivedToggle}
                {archivedOpen && tiles(archivedCol, archived)}
                {drag && !archivedOpen && <div className="pdrop" />}
              </section>
            )}
          </div>
        ) : (
          <>
            {q && mine.length === 0 && <p className="empty small found">{m.searchNone(q)}</p>}
            <div className="cols">
              {board.columns.map((name, i) => {
                const inCol = columns[i];
                if (i === archivedCol) {
                  const open = archivedOpen && sizes[i] > 0;
                  return (
                    <section key={i} className={cx('col', 'archcol', !open && 'rail', verdict(i))} data-col={i} data-drop={i} aria-label={name}>
                      {open ? (
                        <>
                          <h4>
                            <button className="colbtn" aria-expanded="true" title={m.archivedHide} onClick={() => setArchivedOpen(false)}>
                              {name}
                              <span>{inCol.length}</span>
                              <ChevronLeft size={14} aria-hidden="true" />
                            </button>
                          </h4>
                          <div className="stack">{tiles(i, inCol)}</div>
                        </>
                      ) : (
                        <button className="railbtn" aria-expanded="false" disabled={!sizes[i]} title={`${name} (${sizes[i]})`} onClick={() => setArchivedOpen(true)}>
                          <ChevronRight size={14} aria-hidden="true" />
                          <span>{`${name} (${sizes[i]})`}</span>
                        </button>
                      )}
                    </section>
                  );
                }
                return (
                  <section key={i} className={cx('col', !sizes[i] && 'none', verdict(i))} data-col={i} data-drop={i} aria-label={name}>
                    <h4>
                      {name}
                      {sizes[i] > 0 && <span>{inCol.length}</span>}
                    </h4>
                    <div className="stack">{tiles(i, inCol)}</div>
                  </section>
                );
              })}
            </div>
          </>
        )}
        {!inbox && isDefault && state.others.length > 0 && !q && <Others sessions={state.others.map((o) => o.session)} />}
        {phone && <div className="fabroom" />}
      </div>

      {phone && (
        <a className="fab" href={href.create()} aria-label={m.newSession} title={m.newSession}>
          <Plus size={22} />
        </a>
      )}
      {confirmEnd && (
        <Confirm
          title={m.confirmEnd(confirmEnd.card.title)}
          body={m.confirmEndBody}
          action={m.endCard}
          onCancel={() => setConfirmEnd(null)}
          onConfirm={() => {
            const { card, before } = confirmEnd;
            setConfirmEnd(null);
            void moveCard(card, board, 'archived', before, toast, true);
          }}
        />
      )}
    </div>
  );
}

/** The one signal a card carries: a calm spinner while it works, the blue dot while it is the owner's turn, nothing at rest. */
export function SignalMark({ signal }: { signal: Signal }) {
  if (signal === 'working') return <span className="sig spin1" role="img" aria-label={m.signal.working} title={m.signal.working} />;
  if (signal === 'dot') return <span className="sig bdot" role="img" aria-label={m.signal.dot} title={m.signal.dot} />;
  return null;
}

interface TileProps {
  card: Card;
  board: Board;
  /** The first card of its column (the menu's "Al principio"). */
  first: string | null;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  dragging: boolean;
  /** Where a held card would land: before this one, or after it (the column's last). */
  mark?: 'dropbefore' | 'dropafter';
  bind: ReturnType<typeof useCardDrag>['bind'];
}

/**
 * Iteration 10: a card says three things: its name, one line of what it needs from the owner (or what it works on),
 * and how long ago. The spinner, the dot and "1 pregunta para ti" stay. Memoized: the store keeps the same card
 * object until its content changes (store.share).
 */
const CardTile = memo(function CardTile({ card: c, board, first, toast, upsert, dragging, mark, bind }: TileProps) {
  // Render counter for verify.mjs (only counts when the check asks for it).
  const perf = (window as { __forjaPerf?: { tiles: number } }).__forjaPerf;
  if (perf) perf.tiles++;
  const signal = signalOf(c);
  const name = c.customer?.name || c.title;
  const line = tileLine(c);
  const when = tileAge(c);
  return (
    <div className={cx('tile', dragging && 'dragging', mark)} {...bind(c.id)}>
      <a className={cx('card', signal && `s-${signal}`)} href={href.card(c.id)} data-id={c.id} data-signal={signal ?? 'none'}>
        <div className="top">
          <span className="nm">{name}</span>
          {c.asleep && <Moon className="asleep" size={13} role="img" aria-label={m.signal.asleep} />}
          <SignalMark signal={signal} />
        </div>
        {signal === 'working' && !!c.questionsOpen && <div className="qopen">{m.questionsOpen(c.questionsOpen)}</div>}
        {line && line !== name && <div className="why">{line}</div>}
        {when && (
          <div className="ft">
            <span className="meta">
              <Ago at={when} />
            </span>
          </div>
        )}
      </a>
      <CardMenu card={c} board={board} first={first} toast={toast} upsert={upsert} />
    </div>
  );
});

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
