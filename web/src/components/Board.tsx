import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Bell, ChevronDown, ChevronRight, Plus, Share, TriangleAlert, X } from 'lucide-react';
import { agentTag, cx } from '../format';
import { m } from '../messages';
import { href, notifications, push, stored, usePushState } from '../store';
import type { AgentOption, Board, Card, State } from '../types';

interface Props {
  hidden: boolean;
  state: State;
  cards: Card[];
  needing: Card[];
  board: Board;
  agents: AgentOption[];
  phone: boolean;
  onMove: (id: string, column: number) => void;
}

export function BoardView({ hidden, state, cards, needing, board, agents, phone, onMove }: Props) {
  const mine = cards.filter((c) => c.board === board.id);
  const [pcol, setPcol] = useState(-1);
  const [over, setOver] = useState<number | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  useEffect(() => setPcol(-1), [board.id]);

  const orchestrator = cards.find((c) => /orchestrator|orquestador/i.test(c.title));
  const isDefault = state.boards[0]?.id === board.id;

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
  // Empty columns stay narrow; a crowded one gets more room and lays its cards side by side.
  const tracks = columns.map((inCol) => (inCol.length ? `minmax(0,${Math.min(4, Math.ceil(inCol.length / 6))}fr)` : 'minmax(0,150px)')).join(' ');

  return (
    <div className="boardview" hidden={hidden}>
      <div className="tb">
        <div className="logo">
          <span className="mk">{state.tool.name.charAt(0).toUpperCase()}</span>
          {!phone && state.tool.name}
        </div>
        <nav className="tabs" aria-label={m.boards}>
          {state.boards.map((b) => (
            <a key={b.id} href={href.board(b.id)} className={cx(b.id === board.id && 'on')} aria-current={b.id === board.id ? 'page' : undefined}>
              {phone ? b.name.split(' ')[0] : b.name}
              <span className="c">{cards.filter((c) => c.board === b.id).length}</span>
            </a>
          ))}
        </nav>
        <span className="sp" />
        {!phone && orchestrator && (
          <a className="btn sm" href={href.card(orchestrator.id)}>
            {m.orchestrator}
          </a>
        )}
        <BellButton count={needing.length} />
        {!phone && (
          <a className="btn p sm" href={href.create()}>
            <Plus size={16} />
            {m.newSession}
          </a>
        )}
      </div>

      <div className="need">
        <span className="t">{m.needTitle(needing.length)}</span>
        {needing.length === 0 && <span className="t none">{m.needNone}</span>}
        {needing.map((c) => (
          <a key={c.id} className={cx('nchip', `st-${c.need}`)} href={href.card(c.id)}>
            <span className="dot" />
            {c.title} · {m.need[c.need!].toLowerCase()}
          </a>
        ))}
      </div>

      {phone && (
        <div className="pcols" role="group" aria-label={m.columns}>
          <button className={cx(pcol < 0 && 'on')} aria-pressed={pcol < 0} onClick={() => setPcol(-1)}>
            {m.all} {mine.length}
          </button>
          {board.columns.map((name, i) => (
            <button key={i} className={cx(pcol === i && 'on')} aria-pressed={pcol === i} onClick={() => setPcol(i)}>
              {name} {mine.filter((c) => c.column === i).length}
            </button>
          ))}
        </div>
      )}

      <div className="scroll">
        {mine.length === 0 ? (
          <p className="empty">{m.emptyBoard}</p>
        ) : phone ? (
          <div className="plist">
            {(pcol < 0 ? mine : mine.filter((c) => c.column === pcol))
              .slice()
              .sort((a, b) => Number(!!b.need) - Number(!!a.need))
              .map((c) => (
                <CardTile key={c.id} card={c} agents={agents} />
              ))}
            {pcol >= 0 && !mine.some((c) => c.column === pcol) && <p className="empty small">{m.emptyColumn}</p>}
          </div>
        ) : (
          <div className="cols" style={{ gridTemplateColumns: tracks }}>
            {board.columns.map((name, i) => {
              const inCol = columns[i];
              return (
                <section
                  key={i}
                  className={cx('col', !inCol.length && 'none', over === i && 'over')}
                  data-col={i}
                  aria-label={name}
                  onDragOver={(e) => {
                    if (!dragging) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (over !== i) setOver(i);
                  }}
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
                    <span>{inCol.length}</span>
                  </h4>
                  {inCol.length > 0 && (
                    <div className="stack">
                      {inCol.map((c) => (
                        <CardTile key={c.id} card={c} agents={agents} dragging={dragging === c.id} onDragStart={onDragStart} onDragEnd={onDragEnd} />
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
        {isDefault && state.others.length > 0 && <Others sessions={state.others.map((o) => o.session)} />}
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
  dragging?: boolean;
  onDragStart?: (e: React.DragEvent, id: string) => void;
  onDragEnd?: () => void;
}

/** Memoized: the store keeps the same card object until its content changes (store.share). */
const CardTile = memo(function CardTile({ card: c, agents, dragging, onDragStart, onDragEnd }: TileProps) {
  // Render counter for verify.mjs (only counts when the check asks for it).
  const perf = (window as { __forjaPerf?: { tiles: number } }).__forjaPerf;
  if (perf) perf.tiles++;
  const state = c.need
    ? m.need[c.need]
    : c.kind === 'note'
      ? ''
      : c.agentState === 'gone'
        ? m.gone
        : c.agentState === 'idle'
          ? m.idle
          : '';
  const tag = agentTag(c, agents);
  // A routine nobody started has no agent, account or state: no empty row under its title.
  const hasFooter = c.kind === 'note' || !!tag || !!c.account || !!c.cadence || !!state;
  return (
    <a
      className={cx('card', c.need && `st-${c.need}`, dragging && 'dragging')}
      href={href.card(c.id)}
      data-id={c.id}
      draggable={!!onDragStart}
      onDragStart={onDragStart && ((e) => onDragStart(e, c.id))}
      onDragEnd={onDragEnd}
    >
      <div className="nm2">
        <span className="dot" />
        {c.title}
      </div>
      {c.work && <div className="w">{c.work}</div>}
      {hasFooter && (
      <div className="ft">
        {c.kind === 'note' ? (
          <span className="tag">{m.notStarted}</span>
        ) : (
          <>
            {tag && <span className="tag">{tag}</span>}
            {c.account && <span className="tag">{c.account}</span>}
          </>
        )}
        {c.cadence && <span className="tag">{c.cadence}</span>}
        {state && <span className={cx('stl', !c.need && 'quiet')}>{state}</span>}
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
