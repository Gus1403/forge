import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';
import { api, ApiError, linkHref } from '../api';
import { cx, relative, since } from '../format';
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
 * Para ti (docs/ref-api.md, "Iteration 6"): everything that waits for the owner, as a list in fixed
 * groups, the one waiting longest first. A row leaves the moment it is acted on and comes back only
 * when the action failed.
 */
export function InboxList({ inbox, cards, touch, hide, toast, upsert }: Props) {
  const [oldOpen, setOldOpen] = useState(false);
  const asks = inbox.filter((i) => (i.kind === 'question' || i.kind === 'external') && !i.old);
  const groups: [string, string, InboxItem[]][] = [
    ['asks', m.group.asks, asks],
    ['review', m.group.review, inbox.filter((i) => i.kind === 'review' && !i.old)],
    ['routine', m.group.routine, inbox.filter((i) => i.kind === 'routine' && !i.old)],
    ['quiet', m.group.quiet, inbox.filter((i) => i.kind === 'quiet' && !i.old)],
  ];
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

  const any = groups.some(([, , items]) => items.length > 0);
  return (
    <div className="inbox">
      {!any && <p className="empty">{m.inboxEmpty}</p>}
      {groups.map(([key, label, items]) =>
        items.length ? (
          <section key={key} className={cx('ig', `g-${key}`)} aria-label={label}>
            <h3>
              {label}
              <span>{items.length}</span>
            </h3>
            {rows(items)}
          </section>
        ) : null,
      )}
      {old.length > 0 && (
        <section className="ig g-old" aria-label={m.oldGroup(old.length)}>
          <div className="oldh">
            <button className="tg" aria-expanded={oldOpen} onClick={() => setOldOpen((o) => !o)}>
              {oldOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              {m.oldGroup(old.length)}
            </button>
            <button className="btn sm quiet" onClick={() => void act(old, () => api.dismissMany(old.map((i) => i.id)))}>
              {m.dismissAll}
            </button>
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
  const [box, setBox] = useState<'answer' | 'missing' | null>(null);
  const cardId = item.cardId;
  const question = item.kind === 'question' ? card?.question : null;
  const url = item.url ? linkHref(cardId ?? '', item.url) : null;
  const one = [item];
  // a quiet card says how long it has been quiet, in words, from the card itself
  const text = item.kind === 'quiet' && card?.quiet ? (card.quiet.reason === 'gone' ? m.quietGone : m.quietSince(relative(card.quiet.since, now))) : readable(item.text, item.title);
  // "answer on the page" only repeats what the Abrir página button already says
  const recommendation = item.url && /p[aá]gina/i.test(item.recommendation ?? '') ? '' : readable(item.recommendation ?? '', item.title);
  // who asks, when the row's title does not already say it
  const owner = card ? card.customer?.name || card.title : '';
  const from = owner && owner !== item.title ? owner : '';
  // a page to read and answer there, not a yes/no question
  const page = (item.kind === 'external' || item.kind === 'question') && item.url ? linkHref(cardId ?? '', item.url) : null;

  const answer = (text: string, affirm = false, typed = false) => {
    const opts = { done: m.answered(text), failed: m.answerFailed, typed };
    if (item.kind === 'external') return act(one, () => api.answerExternal(item.id, text), opts);
    if (!cardId || !question) return Promise.resolve(false);
    return act(one, () => api.answer(cardId, question.id, text, affirm), opts);
  };

  let actions: React.ReactNode = null;
  if (page) {
    actions = (
      <>
        <a className="btn sm p" href={page} target="_blank" rel="noreferrer">
          {m.openPage}
          <ExternalLink size={13} />
        </a>
        {(item.kind === 'external' || question) && (
          <button className={cx('btn sm', box === 'answer' && 'on')} aria-expanded={box === 'answer'} onClick={() => setBox(box === 'answer' ? null : 'answer')}>
            {m.answer}
          </button>
        )}
        {item.kind === 'external' && (
          <button className="btn sm quiet end" onClick={() => void act(one, () => api.dismiss(item.id))}>
            {m.dismiss}
          </button>
        )}
      </>
    );
  } else if (item.kind === 'external' || question) {
    actions = (
      <>
        <button className="btn sm yn" onClick={() => void answer(m.yes, true)}>
          {m.yes}
        </button>
        <button className="btn sm yn" onClick={() => void answer(m.no)}>
          {m.no}
        </button>
        <button className={cx('btn sm', box === 'answer' && 'on')} aria-expanded={box === 'answer'} onClick={() => setBox(box === 'answer' ? null : 'answer')}>
          {m.answer}
        </button>
        {item.kind === 'external' && (
          <button className="btn sm quiet end" onClick={() => void act(one, () => api.dismiss(item.id))}>
            {m.dismiss}
          </button>
        )}
      </>
    );
  } else if (item.kind === 'review' && cardId) {
    actions = (
      <>
        {url && (
          <a className="btn sm p" href={url} target="_blank" rel="noreferrer">
            {m.openDelivery}
            <ExternalLink size={13} />
          </a>
        )}
        <button className="btn sm" onClick={() => void act(one, () => api.close(cardId))}>
          {m.close}
        </button>
        <button className={cx('btn sm', box === 'missing' && 'on')} aria-expanded={box === 'missing'} onClick={() => setBox(box === 'missing' ? null : 'missing')}>
          {m.missing}
        </button>
      </>
    );
  } else if (item.kind === 'quiet' && cardId) {
    actions = (
      <>
        {/* a program that closed cannot be asked anything */}
        {card?.quiet?.reason !== 'gone' && (
          <button className="btn sm" onClick={() => void act(one, () => api.nudge(cardId), { done: m.nudged })}>
            {m.nudge}
          </button>
        )}
        <button className="btn sm" onClick={() => void act(one, () => api.close(cardId))}>
          {m.archive}
        </button>
      </>
    );
  } else if (url || cardId) {
    // a routine's decision, or a question that has no answer box: open what it points to
    actions = url ? (
      <a className="btn sm" href={url} target="_blank" rel="noreferrer">
        {m.open}
        <ExternalLink size={13} />
      </a>
    ) : (
      <a className="btn sm" href={href.card(cardId!)}>
        {m.open}
      </a>
    );
  }

  const head = (
    <>
      <span className="who">{item.title}</span>
      {from && <span className="from">{m.from(from)}</span>}
    </>
  );

  return (
    <li className={cx('ir', `k-${item.kind}`)} data-id={item.id}>
      <div className="ib">
        <span className="it">
          <span className="dot" />
          {/* the title opens the card; the text below opens up when it was cut */}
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
        <Clamped text={text} recommendation={recommendation ? m.suggests(recommendation) : ''} />
      </div>
      {actions && <div className="ia">{actions}</div>}
      {box && (
        <InlineBox
          touch={touch}
          placeholder={box === 'answer' ? m.answerPlaceholder : m.missingPlaceholder}
          onCancel={() => setBox(null)}
          onSend={async (text) => {
            return box === 'answer' ? answer(text, false, true) : act(one, () => api.missing(cardId!, text), { done: m.missingSent, typed: true });
          }}
        />
      )}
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
