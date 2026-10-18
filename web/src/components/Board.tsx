import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, ChevronDown, ChevronLeft, ChevronRight, ExternalLink, Moon, Plus, Search, Share, X } from 'lucide-react';
import { linkHref } from '../api';
import { cardName, chatTime, cx, humanTitle, isArchived, matchCard, signalOf, sortCards, whyText, type Signal } from '../format';
import { m } from '../messages';
import { href, notifications, push, stored, useNow, usePushState } from '../store';
import type { Board, Card, State } from '../types';
import { Ago } from './Ago';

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
  children: React.ReactNode;
}

/**
 * A board (docs/ref-api.md, "Iteration 7"): the server places every card in its column; nobody
 * drags. The archived column stays folded until it is opened.
 */
export function BoardView({ hidden, state, cards, waiting, board, inbox, phone, children }: Props) {
  const [pcol, setPcol] = useState(-1);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setPcol(-1);
    setArchivedOpen(false);
  }, [board.id]);

  const onBoard = useMemo(() => cards.filter((c) => c.board === board.id), [cards, board.id]);
  const q = query.trim();
  const mine = useMemo(() => sortCards(q ? onBoard.filter((c) => matchCard(c, q)) : onBoard), [onBoard, q]);
  const archivedCol = board.groups?.indexOf('archived') ?? -1;
  // a card the owner archived sits in the archived column even while the server has not moved it yet
  const colOf = (c: Card) => (archivedCol >= 0 && isArchived(c, board) ? archivedCol : c.column);
  const columns = board.columns.map((_, i) => mine.filter((c) => colOf(c) === i));
  // Sized from the whole board so the columns do not jump while a search narrows them.
  const sizes = board.columns.map((_, i) => onBoard.filter((c) => colOf(c) === i).length);
  const live = board.columns.map((_, i) => i).filter((i) => i !== archivedCol);
  const archived = archivedCol >= 0 ? columns[archivedCol] : [];
  const anyLive = live.some((i) => sizes[i] > 0);
  // A column that emptied (or was filtered out) cannot stay selected: its pill is gone.
  const col = pcol >= 0 && columns[pcol]?.length ? pcol : -1;
  // Who wrote a note: the card of that session when there is one ("Tratos al día"), else its name.
  const names = useMemo(() => {
    const out = new Map<string, string>();
    for (const c of cards) {
      const name = cardName(c);
      out.set(c.id, name);
      if (c.session) out.set(c.session, name);
    }
    return out;
  }, [cards]);
  const noteFrom = (c: Card) => (c.kind !== 'note' || !c.createdBy ? '' : c.createdBy === 'owner' ? m.noteFromOwner : m.noteFrom(names.get(c.createdBy) ?? c.createdBy));

  const orchestrator = cards.find((c) => /orchestrator|orquestador/i.test(c.title));
  const isDefault = state.boards[0]?.id === board.id;
  const openCount = (b: Board) => cards.filter((c) => c.board === b.id && !isArchived(c, b)).length;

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

  // An empty column is a slim rail; a crowded one gets more room and lays its cards side by side.
  // The archived column is a rail until it is opened.
  const track = (i: number) => {
    if (i === archivedCol ? !archivedOpen || !sizes[i] : !sizes[i]) return '40px';
    return `minmax(0,${Math.min(4, Math.ceil(sizes[i] / 6))}fr)`;
  };
  const tracks = board.columns.map((_, i) => track(i)).join(' ');
  const tile = (c: Card) => <CardTile key={c.id} card={c} from={noteFrom(c)} />;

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

      <div className="scroll">
        {inbox ? (
          children
        ) : onBoard.length === 0 ? (
          <p className="empty">{m.emptyBoard}</p>
        ) : phone ? (
          // stacked: one section per column, in the board's order; the archived ones folded at the end
          <div className="plist">
            {(col < 0 ? live : [col]).map((i) =>
              columns[i].length ? (
                <section key={i} className="psec" aria-label={board.columns[i]}>
                  {col < 0 && (
                    <h4>
                      {board.columns[i]}
                      <span>{columns[i].length}</span>
                    </h4>
                  )}
                  {columns[i].map(tile)}
                </section>
              ) : null,
            )}
            {q && mine.length === 0 && <p className="empty small">{m.searchNone(q)}</p>}
            {col < 0 && archived.length > 0 && (
              <section className="psec parch" aria-label={m.archived(archived.length)}>
                {archivedToggle}
                {archivedOpen && archived.map(tile)}
              </section>
            )}
          </div>
        ) : (
          <>
            {q && mine.length === 0 && <p className="empty small found">{m.searchNone(q)}</p>}
            <div className="cols" style={{ gridTemplateColumns: tracks }}>
              {board.columns.map((name, i) => {
                const inCol = columns[i];
                if (i === archivedCol) {
                  const open = archivedOpen && sizes[i] > 0;
                  return (
                    <section key={i} className={cx('col', 'archcol', !open && 'rail none')} data-col={i} aria-label={name}>
                      {open ? (
                        <>
                          <h4>
                            <button className="colbtn" aria-expanded="true" title={m.archivedHide} onClick={() => setArchivedOpen(false)}>
                              {name}
                              <span>{inCol.length}</span>
                              <ChevronLeft size={14} aria-hidden="true" />
                            </button>
                          </h4>
                          <div className="stack">{inCol.map(tile)}</div>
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
                const rail = sizes[i] === 0;
                return (
                  <section key={i} className={cx('col', rail && 'none rail')} data-col={i} aria-label={name}>
                    <h4>
                      {name}
                      {!rail && <span>{inCol.length}</span>}
                    </h4>
                    {!rail && inCol.length > 0 && <div className="stack">{inCol.map(tile)}</div>}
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
  /** Notes: who wrote it, already in words ("De Tratos al día"). */
  from: string;
}

/** Memoized: the store keeps the same card object until its content changes (store.share). */
const CardTile = memo(function CardTile({ card: c, from }: TileProps) {
  const now = useNow();
  // Render counter for verify.mjs (only counts when the check asks for it).
  const perf = (window as { __forjaPerf?: { tiles: number } }).__forjaPerf;
  if (perf) perf.tiles++;
  const signal = signalOf(c);
  // A session is known by what it works on; its tmux name becomes the quiet label above.
  const human = c.customer ? '' : humanTitle(c);
  const main = c.customer?.name || human || c.title;
  const why = whyText(c.why, c.line, c.since, now);
  // working with nothing new to say: the title already says what it works on
  const text = why.text && why.text !== main ? why.text : '';
  const chat = c.customer && !c.why;
  const resultUrl = c.kind === 'routine' && c.resultUrl ? linkHref(c.id, c.resultUrl) : null;
  // A quiet time where it helps: not while it works (the spinner says it), not twice for a customer.
  const when = c.kind === 'note' ? c.createdAt : signal === 'working' || c.why === 'customer' || chat ? null : (c.since ?? c.activityAt);
  return (
    <a className={cx('card', signal && `s-${signal}`)} href={href.card(c.id)} data-id={c.id} data-signal={signal ?? 'none'}>
      {human && (
        <div className="sub" title={c.title}>
          {c.title}
        </div>
      )}
      <div className="top">
        <span className="nm">{main}</span>
        {c.asleep && <Moon className="asleep" size={13} role="img" aria-label={m.signal.asleep} />}
        <SignalMark signal={signal} />
      </div>
      {signal === 'working' && !!c.questionsOpen && <div className="qopen">{m.questionsOpen(c.questionsOpen)}</div>}
      {/* a resting customer's line is its last text, which the chat line already shows with who and when */}
      {text && !(chat && c.customer?.lastText && text.includes(c.customer.lastText)) && <div className="why">{text}</div>}
      {why.quote && <div className="quote">«{why.quote}»</div>}
      {chat && <ChatLine card={c} />}
      {(from || when || resultUrl) && (
        <div className="ft">
          {(from || when) && (
            <span className="meta">
              {from}
              {from && when && ' · '}
              <Ago at={when} />
            </span>
          )}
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
    </a>
  );
});

/** "Cliente · 10:42 · «¿Tienen envío?»", in this screen's time zone. */
function ChatLine({ card }: { card: Card }) {
  const now = useNow();
  const cu = card.customer;
  if (!cu?.lastAt) return null;
  return (
    <div className="why chat">
      {m.customerFrom[cu.lastFrom] ?? m.customerFrom.us}
      {` · ${chatTime(cu.lastAt, now)}`}
      {cu.lastText && ` · «${cu.lastText}»`}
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
