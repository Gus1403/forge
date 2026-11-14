// Forge: Para ti. One decision at a time (who asks, the question, the recommendation, the context, its page), answered
// with S / N, skipped with →, or all of them in "Todas"; answering shows the next. Under the decisions, what today's
// inbox also holds for the owner (a delivery to look at, a customer waiting, a routine's result) keeps its place.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronDown, ChevronRight, ExternalLink, FileText, RotateCcw, TriangleAlert } from 'lucide-react';
import { api, ApiError, linkHref } from '../api';
import { linkAttrs } from '../links';
import { cardName, cx, since, stuckLine, stuckMark, whyText } from '../format';
import { m } from '../messages';
import { automationOf, useAutomations } from '../automations';
import { docs, hide, href, inboxKey, openedFromInbox, useNow } from '../store';
import type { Board, Card, ClosedQuestion, InboxItem, Question } from '../types';
import { answerable, InlineBox, makeActs, resultOf, subjectFromItem, WaitsLine, type Acts } from './TeToca';
import { Glyph } from './Glyph';

interface Props {
  inbox: InboxItem[];
  cards: Card[];
  boards: Board[];
  /** Iteration 11: `State.stuck`, the atoradas the server counts. */
  stuck: number;
  touch: boolean;
  /** `#/inbox/<item id>`: open on that item's first decision. */
  item: string | null;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
}

/** A row of Decisiones: one question with its item, or an item with no stored question (a prompt in its pane). */
interface DecisionRowItem {
  item: InboxItem;
  q: Question | null;
  /** The item's first row in the list: it stands for the item when no question was chosen. */
  first: boolean;
}

/**
 * Iteration 13: Decisiones one row per question, the most blocked first (a customer, the card that gave the work, a
 * session stopped on it, one still working: `waits.rank`), then the one waiting longest.
 */
export function decisionRows(items: InboxItem[]): DecisionRowItem[] {
  const rows: (DecisionRowItem & { rank: number; at: number; id: string })[] = [];
  for (const item of items) {
    if (!item.questions.length) rows.push({ item, q: null, first: true, rank: 2, at: Date.parse(item.since), id: item.id });
    // an answer still being sent ranks last, as the server's order (Siguiente) leaves it out
    for (const q of item.questions) rows.push({ item, q, first: false, rank: q.answerPending ? 9 : (q.waits?.rank ?? 2), at: Date.parse(q.askedAt), id: q.id });
  }
  rows.sort((a, b) => a.rank - b.rank || a.at - b.at || a.id.localeCompare(b.id));
  const seen = new Set<string>();
  return rows.map(({ item, q }) => {
    const first = !seen.has(item.id);
    seen.add(item.id);
    return { item, q, first };
  });
}

/** The name the owner knows a row's session by. */
export function itemName(item: InboxItem, card: Card | undefined): string {
  return card ? cardName(card) : item.title;
}


const typing = (el: EventTarget | null) => el instanceof Element && !!el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, [role="dialog"], [role="menu"], iframe');

export function ParaTi({ inbox, cards, boards, stuck, touch, item, toast, upsert }: Props) {
  const acts = useMemo(() => makeActs(toast, upsert), [toast, upsert]);
  const byId = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  const fresh = inbox.filter((i) => !i.old);
  const old = inbox.filter((i) => i.old);
  const rows = decisionRows(fresh.filter((i) => i.priority === 'decision'));
  const notices = fresh.filter((i) => i.priority !== 'decision' && !i.questions.length);
  const [mode, setMode] = useState<'one' | 'all'>('one');
  const [at, setAt] = useState(0);
  // a link to one item (a notice, a push) opens on its first decision, once it is in the list (it may arrive with the
  // next state frame)
  const itemAt = item ? rows.findIndex((r) => r.item.id === item) : -1;
  const shownItem = useRef<string | null>(null);
  useEffect(() => {
    if (!item || itemAt < 0 || shownItem.current === item) return;
    shownItem.current = item;
    setAt(itemAt);
    setMode('one');
  }, [item, itemAt]);
  const index = rows.length ? Math.min(at, rows.length - 1) : 0;
  const row = rows[index];
  const card = row?.item.cardId ? byId.get(row.item.cardId) : undefined;
  const subject = row ? subjectFromItem(row.item, card, itemName(row.item, card)) : null;
  const skip = useCallback(() => setAt((i) => (rows.length ? (Math.min(i, rows.length - 1) + 1) % rows.length : 0)), [rows.length]);
  const backOne = useCallback(() => setAt((i) => (rows.length ? (Math.min(i, rows.length - 1) - 1 + rows.length) % rows.length : 0)), [rows.length]);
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
          {row && subject && mode === 'one' && (
            <Decision key={q?.id ?? row.item.id} row={row} card={card} folder={folder(card)} index={index} total={rows.length} acts={acts} touch={touch} yesNo={yesNo} onSkip={skip} />
          )}
          {rows.length > 0 && mode === 'all' && (
            <ul className="ptl" aria-label={m.forge.allTab}>
              {rows.map((r, i) => {
                const c = r.item.cardId ? byId.get(r.item.cardId) : undefined;
                const title = r.q ? (r.q.label && r.q.label !== r.q.text ? r.q.label : r.q.text) : whyText(r.item.why, r.item.line, r.item.since, Date.now()).text;
                return (
                  <li key={`${inboxKey(r.item)}:${r.q?.id ?? ''}`}>
                    <button
                      className="it"
                      data-id={r.item.id}
                      data-q={r.q?.id}
                      onClick={() => {
                        setAt(i);
                        setMode('one');
                      }}
                    >
                      <Glyph status="ask" />
                      <span className="itb">
                        <small>{itemName(r.item, c)}</small>
                        <span>{title}</span>
                      </span>
                      <ItemAgo at={r.q?.askedAt ?? r.item.since} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {notices.length > 0 && (
            <section className="ntcs" aria-label={m.forge.notices}>
              <h3>{m.forge.notices}</h3>
              <ul>
                {notices.map((i) => (
                  <Notice key={inboxKey(i)} item={i} card={i.cardId ? byId.get(i.cardId) : undefined} acts={acts} />
                ))}
              </ul>
            </section>
          )}
          {mode === 'all' && old.length > 0 && <OldItems items={old} byId={byId} acts={acts} toast={toast} />}
          {mode === 'all' && <ClosedWithoutYou open={fresh} toast={toast} />}
        </div>
      </div>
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
function Notice({ item, card, acts }: { item: InboxItem; card: Card | undefined; acts: Acts }) {
  const now = useNow();
  useAutomations();
  const name = itemName(item, card);
  const s = subjectFromItem(item, card, name);
  const said = whyText(item.why, item.line, item.since, now);
  const result = card ? resultOf(card) : item.url;
  const link = result && item.cardId ? linkHref(item.cardId, result) : null;
  return (
    <li className="ntc" data-id={item.id}>
      <span className="g">{s.dot ? <span className="fdot" /> : null}</span>
      <div className="nb">
        <div className="nh">
          {card ? <a href={href.card(card.id)}>{name}</a> : <span>{name}</span>}
          <time dateTime={item.since}>{since(item.since, now)}</time>
        </div>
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

