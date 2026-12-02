// Forge: Para ti. One decision at a time (who asks, the question, the recommendation, the context, its page), answered
// with S / N, skipped with →, or all of them in "Todas"; answering shows the next. Everything is in the server's order:
// urgent, important, today's notices (a delivery to look at, a routine's result), later, with what the owner moved where
// he put it: question by question one by one, item by item in Todas (docs/ref-api.md, "Para ti computed priority").
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, ArrowUpToLine, Check, ChevronDown, ChevronRight, ExternalLink, FileText, Pin, RotateCcw, TriangleAlert } from 'lucide-react';
import { api, ApiError, linkHref } from '../api';
import { linkAttrs } from '../links';
import { cardName, cx, since, stuckLine, stuckMark, whyText } from '../format';
import { m } from '../messages';
import { automationOf, useAutomations } from '../automations';
import { docs, hide, href, inboxKey, openedFromInbox, useNow } from '../store';
import type { Board, Card, ClosedQuestion, ComputedPriority, InboxItem, Question, State } from '../types';
import { answerable, InlineBox, makeActs, resultOf, subjectFromItem, WaitsLine, type Acts } from './TeToca';
import { Glyph } from './Glyph';
import { decisionRows, isNotice, oneByOne, placeInbox, rowKey, unitsOf, useUnitDrag, type DecisionRowItem, type Drop, type Unit } from './paraTiOrder';
import { LevelBadge, PriorityLine, Reason } from './Priority';

interface Props {
  inbox: InboxItem[];
  /** `State.inboxQuestionOrder`: Una a una's order, across items. */
  questionOrder?: string[];
  cards: Card[];
  boards: Board[];
  /** Iteration 11: `State.stuck`, the atoradas the server counts. */
  stuck: number;
  touch: boolean;
  /** `#/inbox/<item id>`: open on that item's first decision. */
  item: string | null;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  /** The inbox as the server answered a move. */
  setInbox: (order: Pick<State, 'inbox' | 'inboxQuestionOrder'>) => void;
}

/** The name the owner knows a row's session by. */
export function itemName(item: InboxItem, card: Card | undefined): string {
  return card ? cardName(card) : item.title;
}


const typing = (el: EventTarget | null) => el instanceof Element && !!el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, [role="dialog"], [role="menu"], iframe');

export function ParaTi({ inbox, questionOrder, cards, boards, stuck, touch, item, toast, upsert, setInbox }: Props) {
  const acts = useMemo(() => makeActs(toast, upsert), [toast, upsert]);
  const byId = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  const fresh = inbox.filter((i) => !i.old);
  const old = inbox.filter((i) => i.old);
  const rows = oneByOne(decisionRows(fresh), questionOrder);
  const notices = fresh.filter(isNotice);
  // one by one, what the server put before the first decision (a customer waiting now) stays above it
  const firstDecision = fresh.findIndex((i) => i.priority === 'decision');
  const ahead = firstDecision < 0 ? [] : fresh.slice(0, firstDecision).filter(isNotice);
  const below = notices.filter((i) => !ahead.includes(i));
  const [mode, setMode] = useState<'one' | 'all'>('one');
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  // The decision shown is followed by its id: the order is the server's and changes on its own, and the question under
  // the owner's finger (S / N) must not. Once it is gone, the next one takes its place.
  const [shown, setShown] = useState<{ key: string | null; at: number; moved?: boolean }>({ key: null, at: 0 });
  // a link to one item (a notice, a push) opens on its first decision, once it is in the list (it may arrive with the
  // next state frame)
  const itemAt = item ? rows.findIndex((r) => r.item.id === item) : -1;
  const shownItem = useRef<string | null>(null);
  useEffect(() => {
    if (!item || itemAt < 0 || shownItem.current === item) return;
    shownItem.current = item;
    setShown({ key: rowKey(rows[itemAt]), at: itemAt, moved: true });
    setMode('one');
  }, [item, itemAt, rows]);
  const found = shown.key === null ? -1 : rows.findIndex((r) => rowKey(r) === shown.key);
  const index = found >= 0 ? found : rows.length ? Math.min(shown.at, rows.length - 1) : 0;
  const row = rows[index];
  const key = row ? rowKey(row) : null;
  const list = useRef(rows);
  list.current = rows;
  // (what a link chose in this same commit stays: only a choice that is not in the list is replaced)
  useEffect(() => {
    setShown((s) => {
      const i = s.key === null ? -1 : list.current.findIndex((r) => rowKey(r) === s.key);
      if (i >= 0) return i === s.at ? s : { ...s, at: i };
      return s.key === key && s.at === index ? s : { ...s, key, at: index };
    });
  }, [key, index, shown.key]);
  // back at the window without having moved: the most important one again
  useEffect(() => {
    const onFocus = () => setShown((s) => (s.moved ? s : { key: null, at: 0 }));
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
  const card = row?.item.cardId ? byId.get(row.item.cardId) : undefined;
  const subject = row ? subjectFromItem(row.item, card, itemName(row.item, card)) : null;
  // ← goes back to the decision it was skipped from, wherever the order has it now
  const trail = useRef<string[]>([]);
  const step = (by: 1 | -1) => {
    if (!rows.length) return;
    let to = -1;
    while (by < 0 && to < 0 && trail.current.length) {
      const last = trail.current.pop();
      to = rows.findIndex((r) => rowKey(r) === last);
    }
    if (to < 0) to = (index + by + rows.length) % rows.length;
    if (by > 0 && key) trail.current.push(key);
    setShown({ key: rowKey(rows[to]), at: to, moved: true });
  };
  const steps = useRef(step);
  steps.current = step;
  const skip = useCallback(() => steps.current(1), []);
  const backOne = useCallback(() => steps.current(-1), []);
  const q = row?.q ?? null;
  const yesNo = !!q && !!subject && !q.page && !q.answerPending && answerable(subject, q);
  // S, N and → on the decision shown (never while typing, in a menu, a dialog or the terminal)
  useEffect(() => {
    if (mode !== 'one' || !row) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || document.querySelector('.pal, .cdlg, .cmpop')) return;
      const k = e.key.toLowerCase();
      const yes = m.yesKey.toLowerCase();
      if ((k === yes || k === m.noKey.toLowerCase()) && yesNo && q && subject) {
        e.preventDefault();
        void acts.answer(subject, q, k === yes ? m.yes : m.no, k === yes);
      } else if (e.key === 'ArrowRight' && rows.length > 1) {
        e.preventDefault();
        skip();
      } else if (e.key === 'ArrowLeft' && rows.length > 1) {
        e.preventDefault();
        backOne();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, row, yesNo, q, subject, acts, skip, backOne, rows.length]);
  const folder = (c: Card | undefined) => {
    const b = c ? boards.find((x) => x.id === c.board) : undefined;
    return b ? (b.customers ? m.forge.customersFolder : b.name) : '';
  };

  return (
    <div className="ptv">
      <div className="oh">
        <div className="tt">
          <h1>{m.forge.paraTi}</h1>
          {/* the badge counts both: the decisions (shown one by one, "1 de N") and the notices under them */}
          <div className="st">{[rows.length ? m.forge.decisionsN(rows.length) : '', notices.length ? m.forge.noticesN(notices.length) : ''].filter(Boolean).join(' · ') || m.inboxEmpty}</div>
        </div>
        {rows.length > 0 && (
          <div className="tabs" role="tablist" aria-label={m.forge.paraTi}>
            <button role="tab" aria-selected={mode === 'one'} className={cx(mode === 'one' && 'on')} onClick={() => setMode('one')}>
              {m.forge.oneByOne}
            </button>
            <button role="tab" aria-selected={mode === 'all'} className={cx(mode === 'all' && 'on')} onClick={() => setMode('all')}>
              {m.forge.allTab}
            </button>
          </div>
        )}
      </div>
      <div className="ptb">
        <div className="pt">
          {stuck > 0 && <Stuck count={stuck} cards={cards} toast={toast} />}
          {!rows.length && !notices.length && <p className="empty">{m.forge.nothingForYou}</p>}
          {mode === 'one' && <Notices items={ahead} byId={byId} acts={acts} />}
          {row && subject && mode === 'one' && (
            <Decision key={q?.id ?? row.item.id} row={row} card={card} folder={folder(card)} index={index} total={rows.length} acts={acts} touch={touch} yesNo={yesNo} onSkip={skip} />
          )}
          {rows.length > 0 && mode === 'all' && (
            <All
              items={fresh}
              byId={byId}
              acts={acts}
              touch={touch}
              toast={toast}
              setInbox={setInbox}
              open={open}
              setOpen={setOpen}
              onOpen={(r) => {
                setShown({ key: rowKey(r), at: 0, moved: true });
                setMode('one');
              }}
            />
          )}
          {(mode === 'one' || !rows.length) && <Notices items={below} byId={byId} acts={acts} head />}
          {mode === 'all' && old.length > 0 && <OldItems items={old} byId={byId} acts={acts} toast={toast} />}
          {mode === 'all' && <ClosedWithoutYou open={fresh} toast={toast} />}
        </div>
      </div>
    </div>
  );
}

/** Today's notices together; `head` names them (what is ahead of the decisions speaks for itself). */
function Notices({ items, byId, acts, head = false }: { items: InboxItem[]; byId: Map<string, Card>; acts: Acts; head?: boolean }) {
  if (!items.length) return null;
  return (
    <section className={cx('ntcs', !head && 'ahead')} aria-label={m.forge.notices}>
      {head && <h3>{m.forge.notices}</h3>}
      <ul>
        {items.map((i) => (
          <Notice key={inboxKey(i)} item={i} card={i.cardId ? byId.get(i.cardId) : undefined} acts={acts} />
        ))}
      </ul>
    </section>
  );
}

/**
 * Todas: everything in the server's order, notices among the decisions. Each row says how important it is and why;
 * questions of the same customer (or card) in a row fold into one. A row moves by dragging it (a desk), with Alt+↑ / ↓
 * on it, or with "Subir arriba"; what the owner put somewhere says so and can go back to the automatic order.
 */
function All({ items, byId, acts, touch, toast, setInbox, open, setOpen, onOpen }: { items: InboxItem[]; byId: Map<string, Card>; acts: Acts; touch: boolean; toast: (t: string) => void; setInbox: Props['setInbox']; /** The groups opened, kept while he looks at one question and comes back. */ open: Set<string>; setOpen: React.Dispatch<React.SetStateAction<Set<string>>>; onOpen: (r: DecisionRowItem) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const units = unitsOf(items);
  const move = async (u: Unit, to: { before?: string; after?: string; position?: 'top' | 'bottom' | 'auto' }, done?: string) => {
    if (busy) return;
    setBusy(u.key);
    const ok = await placeInbox({ ids: u.ids, ...to }, items.map((i) => i.id), setInbox, toast);
    setBusy(null);
    if (ok && done) toast(done);
  };
  const beside = (u: Unit, other: Unit, before: boolean) => move(u, before ? { before: other.ids[0] } : { after: other.ids[other.ids.length - 1] });
  const { drag, begin } = useUnitDrag(list, (key: string, to: Drop) => {
    const i = units.findIndex((u) => u.key === key);
    const other = units.findIndex((u) => u.key === to.key);
    if (i < 0 || other < 0) return;
    // its own place: nothing to move
    if (to.before ? other === i + 1 : other === i - 1) return;
    // the first place is the top, the last the bottom: it stays there whatever is asked later
    if (to.before && other === 0) void move(units[i], { position: 'top' });
    else if (!to.before && other === units.length - 1) void move(units[i], { position: 'bottom' });
    else void beside(units[i], units[other], to.before);
  });
  const onKey = (e: React.KeyboardEvent, i: number) => {
    if (!e.altKey || e.metaKey || e.ctrlKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    e.stopPropagation();
    const up = e.key === 'ArrowUp';
    const to = up ? i - 1 : i + 1;
    if (!units[to]) return;
    const u = units[i];
    // the row that moved keeps the focus
    const at = (e.target as HTMLElement).closest('[data-unit]') ? u.key : null;
    const refocus = () => at && list.current?.querySelector<HTMLElement>(`[data-unit="${CSS.escape(at)}"] .it, [data-unit="${CSS.escape(at)}"] a`)?.focus();
    void (up ? (to === 0 ? move(u, { position: 'top' }) : beside(u, units[to], true)) : beside(u, units[to], false)).then(() => requestAnimationFrame(refocus));
  };
  const dragged = drag ? units.find((u) => u.key === drag.key) : undefined;
  const tools = (u: Unit, i: number) => (
    <div className={cx('ita', u.placed && i > 0 && 'two')}>
      {u.placed && (
        <button className="linkb" data-act="auto" disabled={busy === u.key} title={m.forge.prio.toAutoHint} aria-label={m.forge.prio.toAutoHint} onClick={() => void move(u, { position: 'auto' }, m.forge.prio.movedAuto)}>
          {m.forge.prio.toAuto}
        </button>
      )}
      {i > 0 && (
        <button className="linkb" data-act="top" disabled={busy === u.key} onClick={() => void move(u, { position: 'top' }, m.forge.prio.movedTop)}>
          <ArrowUpToLine size={14} aria-hidden="true" />
          {m.forge.prio.toTop}
        </button>
      )}
    </div>
  );
  const row = (u: Unit, i: number) => {
    const props = {
      'data-unit': u.key,
      className: cx('un', u.placed && 'placed', drag?.key === u.key && 'dragged', busy === u.key && 'busy'),
      title: touch ? undefined : m.forge.prio.dragHint,
      onPointerDown: (e: React.PointerEvent) => begin(e, u.key),
      onKeyDown: (e: React.KeyboardEvent) => onKey(e, i),
    };
    if (u.notice) return <Notice key={u.key} item={u.notice} card={u.notice.cardId ? byId.get(u.notice.cardId) : undefined} acts={acts} unit={props} tools={tools(u, i)} placed={u.placed} />;
    if (u.rows.length > 1) {
      const shown = open.has(u.key);
      const top = u.rows[0];
      const p = top.q?.priority ?? top.item.computedPriority;
      return (
        <li key={u.key} {...props} data-group={u.rows[0].item.group?.key}>
          <div className="unh">
            <button
              className="it grp"
              aria-expanded={shown}
              onClick={() =>
                setOpen((x) => {
                  const y = new Set(x);
                  if (!y.delete(u.key)) y.add(u.key);
                  return y;
                })
              }
            >
              {shown ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
              <span className="itb">
                <small>
                  {p && <LevelBadge p={p} />}
                  <span className="n">{m.forge.prio.questionsN(u.rows.length)}</span>
                </small>
                <span>{u.label}</span>
                <Why p={p} q={top.q} placed={u.placed} />
              </span>
              <ItemAgo at={top.q?.askedAt ?? top.item.since} />
            </button>
            {tools(u, i)}
          </div>
          {shown && (
            <ul className="ik">
              {u.rows.map((r) => (
                <li key={`${inboxKey(r.item)}:${r.q?.id ?? ''}`}>
                  <Row r={r} card={r.item.cardId ? byId.get(r.item.cardId) : undefined} onOpen={onOpen} under={u.label} />
                  <RowAnswer r={r} card={r.item.cardId ? byId.get(r.item.cardId) : undefined} acts={acts} />
                </li>
              ))}
            </ul>
          )}
        </li>
      );
    }
    return (
      <li key={u.key} {...props}>
        <div className="unh">
          <Row r={u.rows[0]} card={u.rows[0].item.cardId ? byId.get(u.rows[0].item.cardId) : undefined} onOpen={onOpen} placed={u.placed} />
          {tools(u, i)}
        </div>
      </li>
    );
  };
  // one list per run of decisions or of notices, in order
  const runs: { notices: boolean; from: number; units: Unit[] }[] = [];
  units.forEach((u, i) => {
    const last = runs[runs.length - 1];
    if (last && last.notices === !!u.notice) last.units.push(u);
    else runs.push({ notices: !!u.notice, from: i, units: [u] });
  });
  return (
    <div className={cx('all', drag && 'dragging')} ref={list}>
      {runs.map((run) =>
        run.notices ? (
          <section key={run.units[0].key} className="ntcs in" aria-label={m.forge.notices}>
            <ul>{run.units.map((u, k) => row(u, run.from + k))}</ul>
          </section>
        ) : (
          <ul key={run.units[0].key} className="ptl" aria-label={m.forge.allTab}>
            {run.units.map((u, k) => row(u, run.from + k))}
          </ul>
        ),
      )}
      {drag?.to && <div className="dropline" style={{ top: drag.to.y }} aria-hidden="true" />}
      {drag && dragged && (
        <div className="dghost" style={{ left: drag.x + 12, top: drag.y - 14 }} aria-hidden="true">
          {dragged.rows.length === 1 ? titleOf(dragged.rows[0]) : dragged.label}
        </div>
      )}
    </div>
  );
}

/** Why a row is here, and whether the owner put it here. */
function Why({ p, q, placed }: { p: ComputedPriority | undefined; q: Question | null; placed?: boolean }) {
  return (
    <i className="wy">
      {p && <Reason p={p} q={q} />}
      {placed && <PlacedMark />}
    </i>
  );
}
const PlacedMark = () => (
  <em className="plc">
    <Pin size={12} aria-hidden="true" />
    {m.forge.prio.placed}
  </em>
);

const titleOf = ({ item, q }: DecisionRowItem) => (q ? (q.label && q.label !== q.text ? q.label : q.text) : whyText(item.why, item.line, item.since, Date.now()).text);

/** One decision in Todas: how important, whose, what it asks and why it is here; it opens one by one. */
function Row({ r, card, onOpen, placed, under }: { r: DecisionRowItem; card: Card | undefined; onOpen: (r: DecisionRowItem) => void; placed?: boolean; /** The group it is in: its name is said once. */ under?: string }) {
  const name = itemName(r.item, card);
  const p = r.q ? r.q.priority : r.item.computedPriority;
  return (
    <button className="it" data-id={r.item.id} data-q={r.q?.id} onClick={() => onOpen(r)}>
      <Glyph status="ask" />
      <span className="itb">
        <small>
          {p && <LevelBadge p={p} />}
          {name !== under && <span className="n">{name}</span>}
        </small>
        <span>{titleOf(r)}</span>
        <Why p={p} q={r.q} placed={placed} />
      </span>
      <ItemAgo at={r.q?.askedAt ?? r.item.since} />
    </button>
  );
}

/** A question inside an opened group is answered or dropped where it is, by its own id. */
function RowAnswer({ r: { item, q }, card, acts }: { r: DecisionRowItem; card: Card | undefined; acts: Acts }) {
  if (!q) return null;
  const s = subjectFromItem(item, card, itemName(item, card));
  if (q.answerPending) return <p className="small muted ikb">{m.answerSending}</p>;
  return (
    <div className="btns ikb">
      {!q.page && answerable(s, q) && (
        <>
          <button className="b sm p yn" onClick={() => void acts.answer(s, q, m.yes, true)}>
            {m.yes}
          </button>
          <button className="b sm yn" onClick={() => void acts.answer(s, q, m.no)}>
            {m.no}
          </button>
        </>
      )}
      {q.page && (
        <button className="b sm p" data-page={q.id} onClick={() => docs.open({ kind: 'page', cardId: item.cardId, questionId: q.id, title: m.pageFor })}>
          <FileText size={14} aria-hidden="true" />
          {m.viewPage}
        </button>
      )}
      <button className="b sm quiet" onClick={() => void acts.dismiss(s, q)}>
        {m.notApplicable}
      </button>
    </div>
  );
}

function ItemAgo({ at }: { at: string }) {
  const now = useNow();
  return (
    <time className="when" dateTime={at}>
      {since(at, now)}
    </time>
  );
}

/** The decision shown: who asks (a link to its thread), the question, who waits, the recommendation, the context. */
function Decision({ row, card, folder, index, total, acts, touch, yesNo, onSkip }: { row: DecisionRowItem; card: Card | undefined; folder: string; index: number; total: number; acts: Acts; touch: boolean; yesNo: boolean; onSkip: () => void }) {
  const [box, setBox] = useState(false);
  const now = useNow();
  const name = itemName(row.item, card);
  const s = subjectFromItem(row.item, card, name);
  const q = row.q;
  const labelled = !!q?.label && q.label !== q.text;
  // what the card finished with stays in view beside its question (a routine's result, a session's delivery)
  const result = card ? resultOf(card) : undefined;
  const resultLink = result && card ? linkHref(card.id, result) : null;
  return (
    <div className="dec" data-id={row.item.id} data-q={q?.id}>
      <div className="prog">
        <span>{m.forge.ofN(index + 1, total)}</span>
        <div className="bar" aria-hidden="true">
          <i style={{ width: `${((index + 1) / total) * 100}%` }} />
        </div>
      </div>
      <div className="from">
        <Glyph status="ask" />
        {card ? <a href={href.card(card.id)}>{name}</a> : <span className="who">{name}</span>}
        {folder && <span className="fd">{folder}</span>}
      </div>
      {q ? (
        <>
          <PriorityLine q={q} />
          {labelled && <p className="ql">{q.label}</p>}
          <h2>{q.text}</h2>
          {q.waits && <WaitsLine q={q} />}
          {q.recommendation && (
            <div className="box rec">
              <b>{m.forge.recommendation}</b>
              {q.recommendation}
            </div>
          )}
          {q.context && (
            <div className="box ctx">
              <b>{m.forge.context}</b>
              {q.context}
            </div>
          )}
        </>
      ) : (
        <h2>{whyText(row.item.why, row.item.line, row.item.since, now).text}</h2>
      )}
      {q?.answerPending ? (
        <p className="small muted">{m.answerSending}</p>
      ) : (
        <div className="btns">
          {yesNo && q && (
            <>
              <button className="b p yn" aria-keyshortcuts="S" onClick={() => void acts.answer(s, q, m.yes, true)}>
                {m.yes} <kbd>{m.yesKey}</kbd>
              </button>
              <button className="b yn" aria-keyshortcuts="N" onClick={() => void acts.answer(s, q, m.no)}>
                {m.no} <kbd>{m.noKey}</kbd>
              </button>
            </>
          )}
          {q?.page && (
            <button className="b p" data-page={q.id} onClick={() => docs.open({ kind: 'page', cardId: row.item.cardId, questionId: q.id, title: m.pageFor })}>
              <FileText size={14} aria-hidden="true" />
              {m.viewPage}
            </button>
          )}
          {resultLink && (
            <a className="b" data-result="" {...linkAttrs(resultLink)}>
              {card?.kind === 'routine' ? m.viewResult : m.openDelivery}
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          )}
          {card ? (
            <a className="b" href={href.card(card.id)} onClick={() => openedFromInbox.add(card.id)}>
              {m.forge.answerInThread}
            </a>
          ) : (
            q &&
            answerable(s, q) && (
              <button className={cx('b', box && 'on')} aria-expanded={box} onClick={() => setBox((x) => !x)}>
                {m.answer}
              </button>
            )
          )}
          {q && (
            <button className="b quiet" onClick={() => void acts.dismiss(s, q)}>
              {m.notApplicable}
            </button>
          )}
          {total > 1 && (
            <button className="skip" aria-keyshortcuts="ArrowRight" onClick={onSkip}>
              {m.forge.skip}
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      {box && q && <InlineBox touch={touch} placeholder={m.answerPlaceholder} onCancel={() => setBox(false)} onSend={(text) => acts.answer(s, q, text)} />}
    </div>
  );
}

/** A delivery, a waiting customer or a routine's result in today's inbox: what it says, and what to do with it. */
function Notice({ item, card, acts, unit, tools, placed }: { item: InboxItem; card: Card | undefined; acts: Acts; /** In Todas it is a row like the others: it moves. */ unit?: React.LiHTMLAttributes<HTMLLIElement>; tools?: React.ReactNode; placed?: boolean }) {
  const now = useNow();
  useAutomations();
  const name = itemName(item, card);
  const s = subjectFromItem(item, card, name);
  const said = whyText(item.why, item.line, item.since, now);
  const result = card ? resultOf(card) : item.url;
  const link = result && item.cardId ? linkHref(item.cardId, result) : null;
  return (
    <li {...unit} className={cx('ntc', unit?.className)} data-id={item.id}>
      <span className="g">{s.dot ? <span className="fdot" /> : null}</span>
      <div className="nb">
        <div className="nh">
          {card ? <a href={href.card(card.id)}>{name}</a> : <span>{name}</span>}
          {placed && <PlacedMark />}
          <time dateTime={item.since}>{since(item.since, now)}</time>
        </div>
        {/* a waiting customer is as important as a decision; a delivery or a result only waits to be seen */}
        {item.priority === 'customer' && <PriorityLine q={{ priority: item.computedPriority }} />}
        {said.text && <p>{said.text}</p>}
        {said.quote && <p className="q">{m.quote(said.quote)}</p>}
        <div className="btns">
          {link && (
            <a className="b sm p" {...linkAttrs(link)}>
              {card?.kind === 'routine' ? m.viewResult : m.openDelivery}
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          )}
          {card && (
            // an automation's result or need opens its page (Historial, Instrucciones); any other card its thread
            <a className="b sm" href={automationOf(card) ? href.automation(automationOf(card)!.id) : href.card(card.id)}>
              {m.open}
            </a>
          )}
          {s.dot && item.why !== 'customer' && card && (
            <button className="b sm" onClick={() => void acts.seen(s)}>
              {m.seenBtn}
            </button>
          )}
        </div>
        {tools}
      </div>
    </li>
  );
}

/** Antiguas: questions asked more than 7 days ago, folded; each can be dropped, the outside ones all together. */
function OldItems({ items, byId, acts, toast }: { items: InboxItem[]; byId: Map<string, Card>; acts: Acts; toast: (t: string) => void }) {
  const [open, setOpen] = useState(false);
  const outside = items.filter((i) => !i.cardId);
  return (
    <section className="ps g-old" aria-label={m.oldGroup(items.length)}>
      <div className="oldh">
        <button className="tg" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          {m.oldGroup(items.length)}
        </button>
        {outside.length === items.length && (
          <button
            className="b sm quiet"
            onClick={async () => {
              for (const i of outside) hide.item(i, true);
              try {
                await api.dismissMany(outside.map((i) => i.id));
              } catch {
                for (const i of outside) hide.item(i, false);
                toast(m.actionFailed);
              }
            }}
          >
            {m.dismissAll}
          </button>
        )}
      </div>
      {open && (
        <ul className="ptl">
          {items.map((i) => {
            const c = i.cardId ? byId.get(i.cardId) : undefined;
            const s = subjectFromItem(i, c, itemName(i, c));
            const q = s.questions[0];
            return (
              <li key={inboxKey(i)} className="old" data-id={i.id}>
                <div className="it">
                  <span className="itb">
                    <small>{c ? <a href={href.card(c.id)}>{itemName(i, c)}</a> : itemName(i, c)}</small>
                    <span>{q?.text ?? i.line}</span>
                  </span>
                  <ItemAgo at={i.since} />
                  {q && (
                    <button className="b sm quiet" onClick={() => void acts.dismiss(s, q)}>
                      {m.notApplicable}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * Iteration 11: "Atorados: N", one line at the top of Para ti only while the server counts any; opened, the cards the
 * server marks atoradas (`card.stuck`), each with the approved work it still owes, opening its card.
 */
function Stuck({ count, cards, toast }: { count: number; cards: Card[]; toast: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const now = useNow();
  // owner 2026-11-13: "Avisada" the moment he clicks; the row leaves when the server clears the mark
  const [nudged, setNudged] = useState<Set<string>>(() => new Set());
  const [ending, setEnding] = useState<Set<string>>(() => new Set());
  const list = open ? cards.filter((c) => c.stuck) : [];
  const nudge = async (c: Card) => {
    const s = stuckMark(c);
    if (!s) return;
    const quietMin = Math.max(1, Math.round((now - Date.parse(s.since ?? '')) / 60000) || 0);
    setNudged((x) => new Set(x).add(c.id));
    try {
      await api.nudge(c.id, m.nudgeText[s.code](s.label ?? '', quietMin), s.code);
    } catch (err) {
      setNudged((x) => {
        const y = new Set(x);
        y.delete(c.id);
        return y;
      });
      if (!(err instanceof ApiError && err.status === 401)) toast(m.messageFailed);
    }
  };
  const end = async (c: Card) => {
    const s = stuckMark(c);
    if (!s) return;
    setEnding((x) => new Set(x).add(c.id));
    try {
      const tasks = await api.conversationTasks(c.id);
      const task = (tasks?.tasks ?? []).find((t) => t.status === 'running' && t.label === s.label);
      if (task) await api.stopTask(c.id, task.id);
      toast(task ? m.chat.ended : m.chat.alreadyEnded);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(err instanceof ApiError && err.status === 409 ? m.chat.alreadyEnded : m.actionFailed);
    } finally {
      setEnding((x) => {
        const y = new Set(x);
        y.delete(c.id);
        return y;
      });
    }
  };
  return (
    <section className="ps g-stuck" aria-label={m.stuck(count)}>
      <button className="tg" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        {m.stuck(count)}
      </button>
      {open && (
        <ul className="stl">
          {list.map((c) => {
            const s = stuckMark(c);
            if (!s)
              return (
                <li key={c.id} data-id={c.id}>
                  <a href={href.card(c.id)}>
                    <span className="t">{cardName(c)}</span>
                    <span className="s">{(c.pending ?? []).map((p) => p.title).join(' · ')}</span>
                  </a>
                </li>
              );
            const done = nudged.has(c.id);
            return (
              <li key={c.id} data-id={c.id} data-code={s.code} className="stm">
                <div className="stx">
                  <span className="t">{cardName(c)}</span>
                  <span className="s">
                    <TriangleAlert size={13} className="fwarn" aria-hidden="true" />
                    {stuckLine(c, now)}
                  </span>
                </div>
                <div className="sta">
                  {done ? (
                    <span className="ok" data-state="nudged">
                      <Check size={14} aria-hidden="true" />
                      {m.nudged}
                    </span>
                  ) : (
                    <button className="b p sm" data-act="nudge" onClick={() => void nudge(c)}>
                      {m.nudge}
                    </button>
                  )}
                  {s.code === 'silent' && (
                    <button className="b sm" data-act="end-job" disabled={ending.has(c.id)} onClick={() => void end(c)}>
                      {ending.has(c.id) ? m.chat.ending : m.chat.endIt}
                    </button>
                  )}
                  <a className="b sm" href={href.card(c.id)} data-act="open">
                    {m.open}
                  </a>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * Iteration 13, "Cerradas sin ti": what was closed without the owner's answer in the last 14 days (by its session, by
 * another session or by the daily check), each with why, and Reabrir to put it back to the same session. Folded; read
 * again whenever the open questions change.
 */
function ClosedWithoutYou({ open, toast }: { open: InboxItem[]; toast: (text: string) => void }) {
  const now = useNow();
  const [items, setItems] = useState<ClosedQuestion[]>([]);
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const openKey = open.flatMap((i) => i.questions.map((q) => q.id)).sort().join(',');
  const load = useCallback(() => {
    api.closedQuestions().then((r) => setItems(r.items), () => {});
  }, []);
  useEffect(() => load(), [load, openKey]);
  if (!items.length) return null;
  const reopen = async (c: ClosedQuestion) => {
    setBusy(c.id);
    try {
      await api.reopenQuestion(c.id);
      setItems((list) => list.filter((x) => x.id !== c.id));
      toast(m.questionReopened);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(m.actionFailed);
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="ps g-closed" aria-label={m.closedGroup(items.length)}>
      <div className="oldh">
        <button className="tg" aria-expanded={shown} onClick={() => setShown((o) => !o)}>
          {shown ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          {m.closedGroup(items.length)}
        </button>
      </div>
      {shown && (
        <ul className="srl">
          {items.map((c) => (
            <li key={c.id} className="sr cl" data-q={c.id}>
              <div className="srh">
                <span className="sig nodot" aria-hidden="true" />
                {c.cardId ? (
                  <a className="who" href={href.card(c.cardId)} title={c.title}>
                    {c.title}
                  </a>
                ) : (
                  <span className="who">{c.title}</span>
                )}
                <time className="when" dateTime={c.closedAt}>
                  {since(c.closedAt, now)}
                </time>
              </div>
              <div className="drb">
                <p className="qw">
                  <span className="by">{c.name} · </span>
                  {m.closedBy[c.by]}
                </p>
                {c.title !== c.text && <p className="drq">{c.text}</p>}
                {c.reason && (
                  <p className="clr">
                    <b>{m.closedWhy}</b> {c.reason}
                  </p>
                )}
                {c.reopenable && (
                  <div className="rqa dra">
                    <button className="b sm" disabled={busy === c.id} onClick={() => void reopen(c)}>
                      <RotateCcw size={13} aria-hidden="true" />
                      {m.reopen}
                    </button>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

