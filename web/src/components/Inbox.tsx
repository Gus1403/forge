import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';
import { api, ApiError, linkHref } from '../api';
import { cardName, cx, since, whyText } from '../format';
import { m } from '../messages';
import { href, inboxKey, useNow } from '../store';
import type { Card, InboxItem } from '../types';

interface Props {
  inbox: InboxItem[];
  cards: Card[];
  touch: boolean;
  hide: (items: InboxItem[], hide: boolean) => void;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
}

/** `typed`: the owner wrote a text; the row stays (with the text) until the server took it. */
type Act = (items: InboxItem[], action: () => Promise<unknown>, opts?: { done?: string; failed?: string; typed?: boolean }) => Promise<boolean>;

/**
 * Para ti (docs/ref-api.md, "Iteration 7"): one row per card whose turn it is, plus the asks that
 * live outside Forja, the one waiting longest first. Questions are answered here; every other row
 * opens its card. A row leaves the moment it is acted on and comes back only when the action failed.
 */
export function InboxList({ inbox, cards, touch, hide, toast, upsert }: Props) {
  const [oldOpen, setOldOpen] = useState(false);
  const fresh = inbox.filter((i) => !i.old);
  const old = inbox.filter((i) => i.old);
  const byId = new Map(cards.map((c) => [c.id, c]));

  const act: Act = async (items, action, { done, failed = m.actionFailed, typed = false } = {}) => {
    if (!typed) hide(items, true);
    try {
      const out = await action();
      if (typed) hide(items, true);
      if (out && typeof out === 'object' && 'id' in out && 'board' in out) upsert(out as Card);
      if (done) toast(done);
      return true;
    } catch (err) {
      if (!typed) hide(items, false);
      if (!(err instanceof ApiError && err.status === 401)) toast(failed);
      return false;
    }
  };

  const rows = (items: InboxItem[]) => (
    <ul className="il">
      {items.map((item) => (
        <Row key={inboxKey(item)} item={item} card={item.cardId ? byId.get(item.cardId) : undefined} touch={touch} act={act} />
      ))}
    </ul>
  );

  return (
    <div className="inbox">
      {fresh.length === 0 && <p className="empty">{m.inboxEmpty}</p>}
      {fresh.length > 0 && rows(fresh)}
      {old.length > 0 && (
        <section className="ig g-old" aria-label={m.oldGroup(old.length)}>
          <div className="oldh">
            <button className="tg" aria-expanded={oldOpen} onClick={() => setOldOpen((o) => !o)}>
              {oldOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              {m.oldGroup(old.length)}
            </button>
            {old.every((i) => i.kind === 'external') && (
              <button className="btn sm quiet" onClick={() => void act(old, () => api.dismissMany(old.map((i) => i.id)))}>
                {m.dismissAll}
              </button>
            )}
          </div>
          {oldOpen && rows(old)}
        </section>
      )}
    </div>
  );
}

interface RowProps {
  item: InboxItem;
  card: Card | undefined;
  touch: boolean;
  act: Act;
}

function Row({ item, card, touch, act }: RowProps) {
  const now = useNow();
  const [box, setBox] = useState(false);
  const cardId = item.cardId;
  const external = item.kind === 'external';
  // A card question is answered with its id; an external ask through its own endpoint.
  const questionId = item.questionId ?? (item.why === 'question' ? card?.question?.id : undefined);
  const asks = external || (item.why === 'question' && !!cardId && !!questionId);
  const why = whyText(item.why, readable(item.line, item.title), item.since, now);
  // "answer on the page" only repeats what the Abrir página button already says
  const recommendation = item.url && /p[aá]gina/i.test(item.recommendation ?? '') ? '' : readable(item.recommendation ?? '', item.title);
  // who asks, when the row's title does not already say it
  const owner = card ? cardName(card) : '';
  // A card row is already titled with the card's name; only an outside question names the card it belongs to.
  const from = item.kind === 'external' && owner && owner !== item.title ? owner : '';
  const page = item.url ? linkHref(cardId ?? '', item.url) : null;
  const one = [item];

  const answer = (text: string, affirm = false, typed = false) => {
    const opts = { done: m.answered(text), failed: m.answerFailed, typed };
    if (external) return act(one, () => api.answerExternal(item.id, text), opts);
    if (!cardId || !questionId) return Promise.resolve(false);
    return act(one, () => api.answer(cardId, questionId, text, affirm), opts);
  };

  const head = (
    <>
      <span className="who">{item.title}</span>
      {from && <span className="from">{m.from(from)}</span>}
    </>
  );
  const title = (
    <span className="it">
      {!item.old && <span className="sig bdot" aria-hidden="true" />}
      {cardId ? (
        <a className="ih" href={href.card(cardId)}>
          {head}
        </a>
      ) : (
        <span className="ih">{head}</span>
      )}
      <time className="when" dateTime={item.since}>
        {since(item.since, now)}
      </time>
    </span>
  );

  // Not a question: the whole row opens the card.
  if (!asks) {
    return (
      <li className={cx('ir', 'open-row', item.old && 'old')} data-id={item.id}>
        <a className="rowlink" href={cardId ? href.card(cardId) : (page ?? '#/inbox')} {...(!cardId && page ? { target: '_blank', rel: 'noreferrer' } : {})}>
          <span className="it">
            {!item.old && <span className="sig bdot" aria-hidden="true" />}
            <span className="ih">{head}</span>
            <time className="when" dateTime={item.since}>
              {since(item.since, now)}
            </time>
            <ChevronRight className="go" size={16} aria-hidden="true" />
          </span>
          {why.text && <span className="ix">{why.text}</span>}
          {why.quote && <span className="irc">«{why.quote}»</span>}
        </a>
      </li>
    );
  }

  return (
    <li className={cx('ir', 'k-ask', item.old && 'old')} data-id={item.id}>
      <div className="ib">
        {title}
        <Clamped text={why.text} recommendation={recommendation ? m.suggests(recommendation) : ''} />
      </div>
      <div className="ia">
        {page ? (
          <a className="btn sm p" href={page} target="_blank" rel="noreferrer">
            {m.openPage}
            <ExternalLink size={13} />
          </a>
        ) : (
          <>
            <button className="btn sm yn" onClick={() => void answer(m.yes, true)}>
              {m.yes}
            </button>
            <button className="btn sm yn" onClick={() => void answer(m.no)}>
              {m.no}
            </button>
          </>
        )}
        <button className={cx('btn sm', box && 'on')} aria-expanded={box} onClick={() => setBox(!box)}>
          {m.answer}
        </button>
        {external && (
          <button className="btn sm quiet end" onClick={() => void act(one, () => api.dismiss(item.id))}>
            {m.dismiss}
          </button>
        )}
      </div>
      {box && <InlineBox touch={touch} placeholder={m.answerPlaceholder} onCancel={() => setBox(false)} onSend={(text) => answer(text, false, true)} />}
    </li>
  );
}

/** The only place the owner types outside the terminal: Enter sends on a desktop, the button on a phone. */
export function InlineBox({ touch, placeholder, onSend, onCancel }: { touch: boolean; placeholder: string; onSend: (text: string) => Promise<boolean>; onCancel: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, 160)}px`;
  }, [text]);
  useLayoutEffect(() => ref.current?.focus(), []);
  const send = async () => {
    const v = text.trim();
    if (!v || busy) return;
    setBusy(true);
    const ok = await onSend(v);
    if (!ok) setBusy(false);
  };
  return (
    <form
      className="ie"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <textarea
        ref={ref}
        rows={1}
        value={text}
        placeholder={placeholder}
        aria-label={placeholder}
        readOnly={busy}
        enterKeyHint="send"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          } else if (e.key === 'Enter' && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div className="iea">
        <button type="button" className="btn sm quiet" onClick={onCancel}>
          {m.cancel}
        </button>
        <button type="submit" className="btn sm p" disabled={busy || !text.trim()}>
          {m.send}
        </button>
      </div>
    </form>
  );
}

/** Text that a session wrote for a person: links live behind the buttons, and a leading "title:" repeats the row title. */
function readable(text: string, title: string): string {
  let out = text.replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim();
  if (title && out.toLowerCase().startsWith(`${title.toLowerCase()}:`)) out = out.slice(title.length + 1).trim();
  return out.replace(/^[:\s·-]+|[:\s·-]+$/g, '');
}

/** Two lines each at most; a click on the text shows all of it when something was cut. */
function Clamped({ text, recommendation }: { text: string; recommendation: string }) {
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setCut([...el.children].some((child) => child.scrollHeight > child.clientHeight + 1));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, recommendation, open]);
  if (!text && !recommendation) return null;
  const toggle = cut || open;
  return (
    <div
      ref={ref}
      className={cx('ixs', open && 'open', toggle && 'more')}
      role={toggle ? 'button' : undefined}
      tabIndex={toggle ? 0 : undefined}
      aria-expanded={toggle ? open : undefined}
      title={toggle ? (open ? m.showLess : m.showMore) : undefined}
      onClick={toggle ? () => setOpen((o) => !o) : undefined}
      onKeyDown={
        toggle
          ? (e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              setOpen((o) => !o);
            }
          : undefined
      }
    >
      {text && <span className="ix">{text}</span>}
      {recommendation && <span className="irc">{recommendation}</span>}
      {toggle && <span className="mm">{open ? m.showLess : m.showMore}</span>}
    </div>
  );
}
