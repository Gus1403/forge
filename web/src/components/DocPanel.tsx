// Forge: the right panel. Closed by default, it opens only for a document: a question's stored page, the card's files
// and links, the approved work it still owes, the notes other sessions left, a routine's history, or one background
// task's steps (drawn by the thread's own conversation into this panel's body). Esc or its close button closes it; on
// the phone it takes the whole screen with a back arrow, and the focus returns to what opened it.
import { useEffect, useRef } from 'react';
import { ChevronLeft, ExternalLink, FileCode2, FileText, Globe, Image, X } from 'lucide-react';
import { linkHref } from '../api';
import { boardRoute, linkAttrs } from '../links';
import { cardName, cx, dayLabel, dueLocal } from '../format';
import { m } from '../messages';
import { docs, useDoc, useNow } from '../store';
import type { Card, InboxItem, Question } from '../types';
import { Ago } from './Ago';
import { RoutineLine } from './RoutineLine';
import { PagePreview, subjectFromCard, subjectFromItem, type Acts, type Subject } from './TeToca';

interface Props {
  cards: Card[];
  inbox: InboxItem[];
  acts: Acts;
  phone: boolean;
}

export function DocPanel({ cards, inbox, acts, phone }: Props) {
  const doc = useDoc();
  const closer = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!doc) return;
    closer.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // a menu, a dialog or the palette closes first
      if (document.querySelector('.cmpop, .cdlg, .pal, .cpop')) return;
      e.preventDefault();
      docs.close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [!!doc]);
  if (!doc) return null;
  // a task's own drawer brings its header (kind, name, state, close): the panel only gives it the place
  if (doc.kind === 'task')
    return (
      <aside className="dp d-task" aria-label={doc.title} data-doc="task">
        <div className="dslot" ref={docs.setSlot} />
      </aside>
    );
  const card = doc.cardId ? cards.find((c) => c.id === doc.cardId) : undefined;
  let body: React.ReactNode = null;
  if (doc.kind === 'page') body = <PageDoc questionId={doc.questionId} cards={cards} inbox={inbox} acts={acts} />;
  else if (!card) body = <p className="muted small">{m.cardMissing}</p>;
  else if (doc.kind === 'links') body = <LinksBox card={card} />;
  else if (doc.kind === 'pending') body = <PendingBox card={card} />;
  else if (doc.kind === 'notes') body = <LinesBox card={card} />;
  else body = <HistoryBox card={card} />;
  // on the phone the panel is the whole screen: Tab and Shift+Tab stay inside it (leaving either end lands on the other)
  const inside = (el: HTMLElement | null) => [...(el?.closest('.dp')?.querySelectorAll<HTMLElement>('button, a[href], iframe, textarea, input') ?? [])];
  return (
    <aside className={cx('dp', `d-${doc.kind}`)} aria-label={doc.title} data-doc={doc.kind} role={phone ? 'dialog' : undefined} aria-modal={phone ? true : undefined}>
      {phone && <span className="trap" tabIndex={0} onFocus={(e) => inside(e.currentTarget).at(-1)?.focus()} />}
      <div className="dh">
        {phone && (
          <button ref={closer} className="ib" onClick={docs.close} title={m.back} aria-label={m.back}>
            <ChevronLeft size={20} />
          </button>
        )}
        <b>{doc.title}</b>
        {card && <span className="dn">{cardName(card)}</span>}
        <span className="sp" />
        {!phone && (
          <button ref={closer} className="ib" onClick={docs.close} title={m.forge.closePanel} aria-label={m.forge.closePanel}>
            <X size={16} />
          </button>
        )}
      </div>
      <div className={cx('db', doc.kind === 'page' && 'pagebody')}>{body}</div>
      {phone && <span className="trap" tabIndex={0} onFocus={(e) => inside(e.currentTarget)[0]?.focus()} />}
    </aside>
  );
}

/** A question's stored page, answerable in place (the same sandboxed frame and relay as everywhere). */
function PageDoc({ questionId, cards, inbox, acts }: { questionId: string; cards: Card[]; inbox: InboxItem[]; acts: Acts }) {
  // the question as its card shows it, else as Para ti lists it (an outside question has no card)
  let q: Question | undefined;
  let subject: Subject | undefined;
  for (const c of cards) {
    const own = c.questions?.find((x) => x.id === questionId);
    if (own) {
      q = own;
      subject = subjectFromCard(c, cardName(c));
      break;
    }
  }
  if (!q)
    for (const item of inbox) {
      const found = item.questions.find((x) => x.id === questionId);
      if (found) {
        q = found;
        const card = item.cardId ? cards.find((c) => c.id === item.cardId) : undefined;
        subject = subjectFromItem(item, card, card ? cardName(card) : item.title);
        break;
      }
    }
  // answered meanwhile: the question left; the panel says so (its page stays readable in its own tab)
  const kept = useRef<{ q: Question; subject: Subject } | null>(null);
  if (q && subject) kept.current = { q, subject };
  const shown = kept.current;
  if (!shown?.q.page) return <p className="muted small">{m.pageGone}</p>;
  return <PagePreview q={shown.q} page={shown.q.page} subject={shown.subject} acts={acts} />;
}

function linkIcon(url: string) {
  if (boardRoute(url)) return FileText;
  const ext = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(url)?.[1]?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return Image;
  if (['pdf', 'md', 'txt'].includes(ext)) return FileText;
  if (ext === 'html' && url.startsWith('/')) return FileCode2;
  return Globe;
}

/** Where a link lives, in a word: the site, or the kind of file. */
function linkWhere(url: string): string {
  if (boardRoute(url)) return m.linkPage;
  if (url.startsWith('/')) return (/\.([a-z0-9]+)$/i.exec(url)?.[1] ?? '').toUpperCase();
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** The card's files and links, newest first; each opens where it lives (Forge's pages here, the rest in a new tab). */
function LinksBox({ card: c }: { card: Card }) {
  const links = (c.links ?? [])
    .flatMap((l) => {
      const link = linkHref(c.id, l.url);
      return link ? [{ ...l, link }] : [];
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return (
    <div className="sec links">
      <ul>
        {links.map((l) => {
          const Icon = linkIcon(l.url);
          const where = linkWhere(l.url);
          return (
            <li key={l.url}>
              <a {...linkAttrs(l.link)} title={l.title}>
                <Icon size={16} aria-hidden="true" />
                <span className="t">{l.title || where}</span>
                <span className="s">
                  {where}
                  {where && l.at && ' · '}
                  <Ago at={l.at} />
                </span>
                {l.link.newTab && <ExternalLink size={13} className="x" aria-hidden="true" />}
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Iteration 11: the notes this card received and has not delivered yet (who gave each, when). */
function PendingBox({ card: c }: { card: Card }) {
  const pending = c.pending ?? [];
  return (
    <div className="sec pend">
      <ul>
        {[...pending].reverse().map((p) => (
          <li key={p.noteId}>
            <span className="t">{p.title}</span>
            <span className="s">
              {m.noteFrom(p.by)} · <Ago at={p.at} />
            </span>
          </li>
        ))}
      </ul>
      <p className="hint">{m.forge.pendingHint}</p>
    </div>
  );
}

/** Iteration 13: the lines other sessions left on this card (`forja card line --to`), newest first: who, when, what. */
function LinesBox({ card: c }: { card: Card }) {
  const lines = c.lines ?? [];
  return (
    <div className="sec lines">
      <ul>
        {[...lines].reverse().map((l, i) => (
          <li key={`${l.at}-${i}`}>
            <span className="t">{l.text}</span>
            <span className="s">
              {l.by} · <Ago at={l.at} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** One row per day the routine ran (or should have): the day, how it went, what it said, its result. */
function HistoryBox({ card: c }: { card: Card }) {
  const now = useNow();
  const history = c.history ?? [];
  const resultUrl = c.resultUrl ? linkHref(c.id, c.resultUrl) : null;
  const due = dueLocal(c.dueAt, now);
  return (
    <div className="sec res hist">
      {(c.runningSince || !history.length) && <RoutineLine card={c} />}
      {!history.length && <p className="muted small">{m.historyEmpty}</p>}
      {!history.length && resultUrl && (
        <a className="btn sm result" {...linkAttrs(resultUrl)}>
          {m.todayResult}
          <ExternalLink size={14} />
        </a>
      )}
      {history.length > 0 && (
        <ul>
          {history.map((h) => {
            const url = h.result ? linkHref(c.id, h.result) : null;
            const word = m.historyStatus[h.status] || '';
            const text = h.status === 'ok' ? h.summary || word : [word, h.summary].filter(Boolean).join(' · ');
            return (
              <li key={h.date} data-status={h.status}>
                <span className="d">{dayLabel(h.date, now)}</span>
                <span className="t">{text}</span>
                {url && (
                  <a {...linkAttrs(url)} aria-label={m.viewResult} title={m.viewResult}>
                    <ExternalLink size={14} />
                  </a>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {(c.cadence || due) && (
        <dl className="facts">
          {c.cadence && (
            <>
              <dt>{m.cadence}</dt>
              <dd>{c.cadence}</dd>
            </>
          )}
          {due && (
            <>
              <dt>{m.expectedAt}</dt>
              <dd>{due}</dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
}
