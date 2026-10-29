import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { api } from '../api';
import { cardName, cx, since, whyText } from '../format';
import { m } from '../messages';
import { go, hide, href, inboxKey, stored, useNow } from '../store';
import type { Card, InboxItem, Priority, Question } from '../types';
import { SignalMark } from './Board';
import { answerable, makeActs, SayBox, subjectFromItem, TeToca, Thinking, Thread, type Acts, type Subject } from './TeToca';
import { TerminalView } from './TerminalView';

interface Props {
  inbox: InboxItem[];
  cards: Card[];
  /** Iteration 11: `State.stuck`, the atoradas the server counts. */
  stuck: number;
  touch: boolean;
  phone: boolean;
  /** List and detail side by side; otherwise a row opens its detail as a page of its own. */
  wide: boolean;
  /** The selected row (`#/inbox/<id>`). */
  selected: string | null;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
}

const ORDER: Priority[] = ['customer', 'decision', 'notice'];
/** Iteration 10: the sections follow the server's Para ti order (the one "Siguiente" walks); ORDER only fills in. */
const sectionOrder = (items: InboxItem[]): Priority[] => [...new Set([...items.map((i) => i.priority), ...ORDER])];
const ROW_QUESTIONS = 3;

/** The name the owner knows a row's session by. */
export function itemName(item: InboxItem, card: Card | undefined): string {
  return card ? cardName(card) : item.title;
}

/**
 * Para ti (docs/ref-api.md, "Iteration 8"): one row per session, in three groups by urgency, each row
 * with its questions answerable in place (Sí / No), the last lines of the conversation and a box to
 * write to the session. The selected row's detail (questions in full, pages, its terminal) sits on
 * the right on a wide screen and on its own page elsewhere.
 */
export function ParaTi({ inbox, cards, stuck, touch, phone, wide, selected, toast, upsert }: Props) {
  const [oldOpen, setOldOpen] = useState(false);
  const byId = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  const acts = useMemo(() => makeActs(toast, upsert), [toast, upsert]);
  const fresh = inbox.filter((i) => !i.old);
  const old = inbox.filter((i) => i.old);
  // a wide screen always shows one detail: the chosen row, else the first one
  const current = wide ? (inbox.find((i) => i.id === selected) ?? fresh[0] ?? null) : null;

  const row = (item: InboxItem) => {
    const card = item.cardId ? byId.get(item.cardId) : undefined;
    return (
      <SessionRow
        key={inboxKey(item)}
        item={item}
        card={card}
        selected={current?.id === item.id}
        acts={acts}
        touch={touch}
        phone={phone}
      />
    );
  };

  const list = (
    <div className="ptl">
      {stuck > 0 && <Stuck count={stuck} cards={cards} />}
      {fresh.length === 0 && <p className="empty">{m.inboxEmpty}</p>}
      {sectionOrder(fresh).map((p) => {
        const items = fresh.filter((i) => i.priority === p);
        if (!items.length) return null;
        return (
          <section key={p} className={cx('ps', `p-${p}`)} aria-label={m.sections[p]}>
            <h3>
              {m.sections[p]}
              <span>{items.length}</span>
            </h3>
            <ul className="srl">{items.map(row)}</ul>
          </section>
        );
      })}
      {old.length > 0 && (
        <section className="ps g-old" aria-label={m.oldGroup(old.length)}>
          <div className="oldh">
            <button className="tg" aria-expanded={oldOpen} onClick={() => setOldOpen((o) => !o)}>
              {oldOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              {m.oldGroup(old.length)}
            </button>
            {old.every((i) => !i.cardId) && (
              <button
                className="btn sm quiet"
                onClick={async () => {
                  const outside = old.filter((i) => !i.cardId);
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
          {oldOpen && <ul className="srl">{old.map(row)}</ul>}
        </section>
      )}
    </div>
  );

  if (!wide) return <div className="pt">{list}</div>;
  return (
    <div className="pt split">
      {list}
      <div className="ptd">
        {current ? (
          <Detail key={current.id} item={current} card={current.cardId ? byId.get(current.cardId) : undefined} acts={acts} touch={touch} phone={false} toast={toast} />
        ) : (
          <p className="empty">{fresh.length ? m.pickOne : m.inboxEmpty}</p>
        )}
      </div>
    </div>
  );
}

/**
 * Iteration 11: "Atorados: N", one line at the top of Para ti only while the server counts any; opened, the cards the
 * server marks atoradas (`card.stuck`), each with the approved work it still owes, opening its card.
 */
function Stuck({ count, cards }: { count: number; cards: Card[] }) {
  const [open, setOpen] = useState(false);
  const list = open ? cards.filter((c) => c.stuck) : [];
  return (
    <section className="ps g-stuck" aria-label={m.stuck(count)}>
      <button className="tg" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        {m.stuck(count)}
      </button>
      {open && (
        <ul className="stl">
          {list.map((c) => (
            <li key={c.id} data-id={c.id}>
              <a href={href.card(c.id)}>
                <span className="t">{cardName(c)}</span>
                <span className="s">{(c.pending ?? []).map((p) => p.title).join(' · ')}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

interface RowProps {
  item: InboxItem;
  card: Card | undefined;
  selected: boolean;
  acts: Acts;
  touch: boolean;
  phone: boolean;
}

/** One session: its questions with Sí / No, the conversation's last lines, and what to do next. */
function SessionRow({ item, card, selected, acts, touch, phone }: RowProps) {
  const now = useNow();
  const [say, setSay] = useState(false);
  const name = itemName(item, card);
  const s = subjectFromItem(item, card, name);
  const questions = s.questions;
  const shown = questions.slice(0, ROW_QUESTIONS);
  const more = questions.length - shown.length;
  const said = whyText(item.why, item.line, item.since, now);
  const select = () => go(href.item(item.id));
  const canTalk = !!item.cardId && !!card?.canMessage;
  const notice = !questions.length;
  // a row whose turn is the owner's says so with the dot; one only waiting for the session's reply does not
  const dot = s.dot;

  return (
    <li
      className={cx('sr', selected && 'cur', item.old && 'old')}
      data-id={item.id}
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest('button, a, input, textarea, form, [role="listbox"]')) select();
      }}
    >
      <div className="srh">
        {dot ? <span className="sig bdot" aria-hidden="true" /> : <span className="sig nodot" aria-hidden="true" />}
        <a className="who" href={href.item(item.id)} aria-current={selected ? 'true' : undefined} title={name}>
          {name}
        </a>
        <time className="when" dateTime={item.since}>
          {since(item.since, now)}
        </time>
        <a className="go" href={href.item(item.id)} aria-label={`${m.open}: ${name}`} title={m.open}>
          <ChevronRight size={16} />
        </a>
      </div>
      {notice ? (
        <div className="srb">
          {said.text && !(item.why === 'replied' && s.thread.some((e) => e.from === 'session' && e.text === item.line)) && <p className="srl1">{said.text}</p>}
          {said.quote && <p className="srq">«{said.quote}»</p>}
        </div>
      ) : null}
      {shown.length > 0 && (
        <ol className="rqs">
          {shown.map((q, i) => (
            <RowQuestion key={q.id} n={i + 1} q={q} subject={s} acts={acts} onSelect={select} />
          ))}
        </ol>
      )}
      {more > 0 && (
        <a className="rqmore" href={href.item(item.id)}>
          {m.moreQuestions(more)}
        </a>
      )}
      {s.thread.length > 0 && <Thread entries={s.thread} compact />}
      {s.awaitingReply && <Thinking />}
      {!item.old && (
        <div className="sra">
          {canTalk && !phone && (!notice || say || item.why === 'replied' || item.why === 'customer') ? (
            <SayBox name={name} touch={touch} autoFocus={say} onSend={(text) => acts.message(s, text)} />
          ) : null}
          {notice && (s.dot || item.why === 'replied') && item.why !== 'customer' && (
            <div className="srbtns">
              <button className="btn sm" onClick={() => void acts.seen(s)}>
                {m.seenBtn}
              </button>
              {canTalk && !phone && !say && item.why !== 'replied' && (
                <button className="btn sm quiet" onClick={() => setSay(true)}>
                  {m.write}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** A question in a row: what it asks, the recommendation in one line, Sí / No (a page opens the detail). */
function RowQuestion({ n, q, subject, acts, onSelect }: { n: number; q: Question; subject: Subject; acts: Acts; onSelect: () => void }) {
  const page = q.page;
  return (
    <li className="rq" data-q={q.id}>
      <span className="qn" aria-hidden="true">
        {n}
      </span>
      <div className="rqt">
        <p className="t">{q.text}</p>
        {q.recommendation && (
          <p className="r">
            {m.recommends} {q.recommendation}
          </p>
        )}
      </div>
      <div className="rqa">
        {q.answerPending ? (
          <p className="small muted">{m.answerSending}</p>
        ) : page || !answerable(subject, q) ? (
          <button className="btn sm" onClick={onSelect}>
            {page ? m.viewPage : m.open}
          </button>
        ) : (
          <>
            <button className="btn sm yn" onClick={() => void acts.answer(subject, q, m.yes, true)}>
              {m.yes}
            </button>
            <button className="btn sm yn" onClick={() => void acts.answer(subject, q, m.no)}>
              {m.no}
            </button>
          </>
        )}
      </div>
    </li>
  );
}

interface DetailProps {
  item: InboxItem;
  card: Card | undefined;
  acts: Acts;
  touch: boolean;
  phone: boolean;
  toast: (text: string) => void;
  /** On its own page: where back goes. */
  back?: string;
}

const FIT = 'forja.term.fit';

/** The selected session: "Te toca" with every question in full and its pages, or its live terminal. */
export function Detail({ item, card, acts, touch, phone, toast, back }: DetailProps) {
  const [tab, setTab] = useState<'q' | 'c'>('q');
  const name = itemName(item, card);
  const s = subjectFromItem(item, card, name);
  const talk = !!card;
  const n = s.questions.length;
  return (
    <section className="dt" aria-label={name}>
      <div className="oh dth">
        {back && (
          <a className="back" href={back} title={m.back} aria-label={m.back}>
            <ChevronLeft size={20} />
          </a>
        )}
        <SignalMark signal={s.dot ? 'dot' : card?.turn === 'working' ? 'working' : null} />
        {card && card.title !== name ? (
          <span className="ti duo">
            <span className="h">{name}</span>
            <span className="s">{card.title}</span>
          </span>
        ) : (
          <span className="ti">{name}</span>
        )}
        <span className="sp" />
        {card && (
          <a className="btn sm" href={href.card(card.id)}>
            {m.openCard}
          </a>
        )}
      </div>
      {talk && (
        <div className="dtt" role="tablist">
          <button role="tab" aria-selected={tab === 'q'} className={cx(tab === 'q' && 'on')} onClick={() => setTab('q')}>
            {n ? m.tabQuestion(n) : m.teToca}
          </button>
          <button role="tab" aria-selected={tab === 'c'} className={cx(tab === 'c' && 'on')} onClick={() => setTab('c')}>
            {m.tabConversation}
          </button>
        </div>
      )}
      {tab === 'c' && card ? (
        <div className="dtb conv">
          {card.session ? (
            <div className="om live">
              <TerminalView key={card.sessionId ?? card.id} cardId={card.id} title={card.title} touch={touch} fitHeight={!phone} fit={stored.get(FIT) !== '0'} fontSize={phone ? 13 : 14} toast={toast} />
            </div>
          ) : (
            <p className="empty small">{m.closedTab}</p>
          )}
        </div>
      ) : (
        <div className="dtb">
          <TeToca subject={s} acts={acts} touch={touch} phone={phone} />
        </div>
      )}
    </section>
  );
}

/** A row's detail on its own page (phone and narrow windows). */
export function DetailPage({ id, inbox, cards, touch, phone, toast, upsert }: { id: string; inbox: InboxItem[]; cards: Card[]; touch: boolean; phone: boolean; toast: (t: string) => void; upsert: (c: Card) => void }) {
  const acts = useMemo(() => makeActs(toast, upsert), [toast, upsert]);
  const item = inbox.find((i) => i.id === id);
  // answered and gone: back to the list
  useEffect(() => {
    if (!item) go(href.inbox);
  }, [item]);
  if (!item) return null;
  const card = item.cardId ? cards.find((c) => c.id === item.cardId) : undefined;
  return (
    <div className="open dpage">
      <Detail key={item.id} item={item} card={card} acts={acts} touch={touch} phone={phone} toast={toast} back={href.inbox} />
    </div>
  );
}
