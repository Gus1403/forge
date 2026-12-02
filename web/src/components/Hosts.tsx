// The machines threads run on, as the owner sees them: a thread's own label, the move's confirm, progress and result,
// and Configuración → Máquinas with "Mover todo a …" and one line per thread. With one machine none of it shows.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, Check, Circle, Monitor, MonitorUp, X } from 'lucide-react';
import { cardName, cx, isArchived } from '../format';
import { hostLabel, hostOf, refreshHosts, useHosts } from '../hosts';
import { m } from '../messages';
import { go, href, useNow, type ToastAction } from '../store';
import type { Board, Card, Host } from '../types';
import { withPatch } from './actions';
import { Confirm } from './CardMenu';
import { Spinner } from './Glyph';
import { askMove, bulkOf, clearBulk, closeMove, movable, startBulk, startMove, STEPS, useBulk, useMoveAsk, useShownMove, type BulkRow, type Move } from './move';

/** The thread's machine, beside its name (only when there is more than one). */
export function HostLabel({ host }: { host: string }) {
  const hosts = useHosts();
  if (!hosts.length) return null;
  const label = hostLabel(host);
  return (
    <span className="hostl" data-host={host} title={m.forge.hosts.runsOn(label)} aria-label={m.forge.hosts.runsOn(label)}>
      <Monitor size={13} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

export const movingText = (mv: { label: string; step: Move['step'] }) => `${m.forge.hosts.moving(mv.label)} · ${m.forge.hosts.phases[mv.step]}`;

/** On the archived thread a move left behind: where it continues. */
export function MovedNotice({ card: c }: { card: Card }) {
  if (!c.movedTo) return null;
  return (
    <div className="lim" role="status" data-moved={c.movedTo.id}>
      <MonitorUp size={16} aria-hidden="true" />
      <p>{m.forge.hosts.movedNotice(hostLabel(c.movedTo.host))}</p>
      <a className="b p" href={href.card(c.movedTo.id)}>
        {m.forge.hosts.open}
      </a>
    </div>
  );
}

/** Asks once, then the same dialog shows the three steps and how it ended (drawn once, by the app). */
export function MoveDialogs({ openId, toast, upsert }: { openId: string | null; toast: (text: string, action?: ToastAction) => void; upsert: (c: Card) => void }) {
  const ask = useMoveAsk();
  const mv = useShownMove();
  if (ask)
    return (
      <Confirm
        title={m.forge.hosts.confirmTitle(cardName(withPatch(ask.card)), ask.to.label)}
        body={m.forge.hosts.confirmBody(hostLabel(hostOf(ask.card)), ask.to.label)}
        action={m.forge.hosts.move}
        onCancel={() => askMove(null)}
        onConfirm={() => void startMove(ask.card, ask.to, toast, upsert)}
      />
    );
  return mv ? <MoveDialog key={mv.id} move={mv} openId={openId} /> : null;
}

function MoveDialog({ move: mv, openId }: { move: Move; openId: string | null }) {
  const h = m.forge.hosts;
  const main = useRef<HTMLButtonElement>(null);
  useEffect(() => main.current?.focus(), [mv.state]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeMove(mv.id);
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [mv.id]);
  const to = hostLabel(mv.to);
  const from = hostLabel(mv.from);
  const at = mv.state === 'done' ? STEPS.length : STEPS.indexOf(mv.step);
  const names = { sleeping: h.steps.sleeping(from), copying: h.steps.copying, waking: h.steps.waking(to) };
  const elsewhere = mv.state === 'done' && openId !== mv.newId;
  return createPortal(
    <div className="cdlgbg" onClick={(e) => e.stopPropagation()}>
      <div className="cdlg mvdlg" role="dialog" aria-modal="true" aria-labelledby="mv-t" data-move={mv.id} data-state={mv.state} data-step={mv.step}>
        <h2 id="mv-t">{mv.state === 'done' ? h.done(to) : mv.state === 'failed' ? h.failed : h.moving(to)}</h2>
        <p className="who">{mv.name}</p>
        {mv.state !== 'failed' && (
          <ol className="steps">
            {STEPS.map((s, i) => (
              <li key={s} data-step={s} data-state={i < at ? 'done' : i === at ? 'now' : 'next'} aria-current={i === at ? 'step' : undefined}>
                {i < at ? <Check size={15} aria-hidden="true" /> : i === at ? <Spinner size={15} /> : <Circle size={15} aria-hidden="true" />}
                {names[s]}
              </li>
            ))}
          </ol>
        )}
        <p role={mv.state === 'failed' ? 'alert' : 'status'}>{mv.state === 'failed' ? mv.why : mv.state === 'done' ? h.doneBody : mv.lost ? h.lost : ''}</p>
        <div className="acts">
          {mv.state === 'running' ? (
            <button ref={main} className="btn" data-act="hide" onClick={() => closeMove(mv.id)}>
              {h.hide}
            </button>
          ) : (
            <button ref={elsewhere ? undefined : main} className={cx('btn', !elsewhere && 'p')} data-act="close" onClick={() => closeMove(mv.id)}>
              {h.ok}
            </button>
          )}
          {elsewhere && (
            <button
              ref={main}
              className="btn p"
              data-act="open"
              onClick={() => {
                closeMove(mv.id);
                go(href.card(mv.newId));
              }}
            >
              {h.open}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------- Configuración → Máquinas ----------
export function Machines({ cards, boards, toast }: { cards: Card[]; boards: Board[]; toast: (text: string, action?: ToastAction) => void }) {
  const hosts = useHosts();
  const now = useNow();
  // whether each one answers right now
  useEffect(() => void refreshHosts(), [now]);
  return (
    <>
      <p className="sub">{m.forge.hosts.sub}</p>
      {hosts.map((h) => (
        <Machine key={h.id} host={h} others={hosts.filter((x) => x.id !== h.id)} cards={cards} boards={boards} toast={toast} />
      ))}
    </>
  );
}

function Machine({ host, others, cards, boards, toast }: { host: Host; others: Host[]; cards: Card[]; boards: Board[]; toast: (text: string, action?: ToastAction) => void }) {
  const h = m.forge.hosts;
  const [asking, setAsking] = useState<Host | null>(null);
  const bulk = useBulk(host.id);
  const n = cards.filter((c) => movable(c) && hostOf(c) === host.id && !isArchived(c, boards.find((b) => b.id === c.board))).length;
  const plan = asking ? bulkOf(host.id, cards, boards) : null;
  const running = !!bulk && bulk.state !== 'done';
  return (
    <section className="mach" data-machine={host.id} data-online={host.online}>
      <div className="setr">
        <Monitor size={18} className="muted" aria-hidden="true" />
        <div>
          {host.label}
          <small>{host.online ? `${h.online} · ${h.threads(n)}` : `${h.offline} · ${h.threads(n)}`}</small>
        </div>
        <span className="btns">
          {others.map((to) => (
            <button key={to.id} className="b" data-move-all={to.id} disabled={running || !n || !host.online || !to.online} onClick={() => setAsking(to)}>
              {h.moveAllTo(to.label)}
            </button>
          ))}
        </span>
      </div>
      {bulk && <BulkList from={host} bulk={bulk} />}
      {asking && plan && (
        <Confirm
          title={h.allTitle(host.label, asking.label)}
          body={[plan.go.length ? h.allBody(plan.go.length) : h.allNone, plan.stay.length ? h.allStay(plan.stay.length, host.label) : '', plan.archived.length ? h.allArchived(plan.archived.length, host.label) : ''].filter(Boolean).join(' ')}
          action={h.moveAll}
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            void startBulk(host.id, asking, cards, boards, toast);
          }}
        />
      )}
    </section>
  );
}

function BulkList({ from, bulk }: { from: Host; bulk: NonNullable<ReturnType<typeof useBulk>> }) {
  const h = m.forge.hosts;
  const to = hostLabel(bulk.to);
  const moved = bulk.rows.filter((r) => r.state === 'moved').length;
  const asked = bulk.rows.filter((r) => !r.archived).length;
  return (
    <div className="mvall" data-state={bulk.state}>
      <div className="mvh">
        <b role="status">{bulk.state === 'done' ? h.allDone(moved, asked, to) : h.allMoving(to)}</b>
        {bulk.state === 'running' ? (
          <span className="muted">
            {moved}/{asked}
          </span>
        ) : (
          <button className="ib" title={h.clear} aria-label={h.clear} data-act="clear" onClick={() => clearBulk(from.id)}>
            <X size={16} />
          </button>
        )}
      </div>
      {bulk.state === 'lost' && <p className="muted">{h.allLost}</p>}
      <ul>
        {bulk.rows.map((r) => (
          <BulkLine key={r.id} row={r} />
        ))}
      </ul>
    </div>
  );
}

function BulkLine({ row: r }: { row: BulkRow }) {
  const h = m.forge.hosts;
  return (
    <li data-row={r.id} data-state={r.state}>
      <span className="g" aria-hidden="true">
        {r.state === 'moved' ? <Check size={15} /> : r.state === 'moving' ? <Spinner size={15} /> : r.state === 'stayed' ? <X size={15} /> : <Circle size={15} />}
      </span>
      <span className="n">{r.name}</span>
      <span className="s" title={r.detail || undefined}>
        {r.state === 'stayed' ? r.why : r.state === 'moving' ? `${h.row.moving} · ${h.phases[r.step ?? 'copying']}` : h.row[r.state]}
      </span>
      {r.state === 'moved' && r.newId && (
        <a className="ib" href={href.card(r.newId)} title={h.open} aria-label={h.open}>
          <ArrowRight size={16} aria-hidden="true" />
        </a>
      )}
    </li>
  );
}
