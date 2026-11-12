import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUp, Check, ChevronDown, ExternalLink, FileText, FileX2, LoaderCircle, Maximize2, Minimize2, Square, X } from 'lucide-react';
import { api, ApiError, linkHref, UPLOAD_MAX, type PageRouted, type PageUpload } from '../api';
import { linkAttrs } from '../links';
import { writeClipboard } from '../clipboard';
import { cx, framable, pageName, relative, since, whyText } from '../format';
import { m } from '../messages';
import { hide, href, isHiddenQuestion, useHiddenVersion, useNow } from '../store';
import type { Card, GiveOption, InboxItem, Question, QuestionPage, ThreadEntry, Turn, Why } from '../types';

/**
 * What the owner must do about one session, the same in Para ti and in the open card
 * (docs/ref-api.md, "Iteration 8"): its questions, its last state, the conversation with it.
 */
export interface Subject {
  /** The card; null for an outside question whose session has no card. */
  cardId: string | null;
  /** The inbox row, when it comes from Para ti (cleared with Visto; a cardless question answers through it). */
  item?: InboxItem;
  /** How the owner calls the session ("Escribirle a <name>…"). */
  name: string;
  questions: Question[];
  thread: ThreadEntry[];
  awaitingReply: boolean;
  why: Why | null;
  line: string;
  since: string | null;
  url?: string;
  turn?: Turn;
  dot: boolean;
  kind: Card['kind'] | 'outside';
  canWake?: boolean;
  /** The server can deliver a message to it (the card's `canMessage`): otherwise no text box and no message actions. */
  canMessage?: boolean;
  old?: boolean;
}

const fresh = (qs: Question[]) => qs.filter((q) => !q.old);

export function subjectFromItem(item: InboxItem, card: Card | undefined, name: string): Subject {
  const questions = item.questions.filter((q) => !isHiddenQuestion(q.id));
  const waitingOnly = item.awaitingReply && !questions.length && item.why !== 'replied' && item.why !== 'customer';
  return {
    cardId: item.cardId,
    item,
    name,
    questions,
    thread: item.thread,
    awaitingReply: item.awaitingReply,
    why: item.why,
    line: item.line,
    since: item.since,
    // the row's link is a delivery or a routine result, also beside open questions; a question's page (maybe expired)
    // goes through its preview only
    url: card ? resultOf(card) : item.why === 'finished' || item.why === 'done' ? item.url : undefined,
    turn: card?.turn,
    dot: !item.old && !waitingOnly,
    kind: card?.kind ?? 'outside',
    canWake: card?.canWake,
    canMessage: !!card?.canMessage,
    old: item.old,
  };
}

/**
 * The delivery is still the news: newer than the session's last seen work (the server's `finished` rule, which an open
 * question outranks without making the delivery old).
 */
export function currentDelivery(c: Card): boolean {
  if (!c.delivery || c.closedAt) return false;
  if (c.why === 'finished') return true;
  const worked = Date.parse(c.workedAt ?? c.activityAt ?? '');
  return Number.isNaN(worked) || Date.parse(c.delivery.at) >= worked;
}

/** What the card finished with ("Ver resultado", "Abrir entrega"), with or without open questions: a routine's result of
 * today, or a session's current delivery. */
export function resultOf(c: Card): string | undefined {
  if (c.kind === 'routine') return c.resultUrl || undefined;
  return currentDelivery(c) ? c.delivery?.result || undefined : undefined;
}

/** `openedWithDot`: the card was the owner's turn when he opened it; opening it was the Visto, it still says what happened. */
export function subjectFromCard(card: Card, name: string, openedWithDot = false): Subject {
  return {
    cardId: card.id,
    name,
    questions: (card.questions ?? []).filter((q) => !isHiddenQuestion(q.id)),
    thread: card.thread ?? [],
    awaitingReply: !!card.awaitingReply,
    why: card.why ?? null,
    line: card.line ?? '',
    since: card.since ?? null,
    url: resultOf(card),
    turn: card.turn,
    dot: !!card.dot || (openedWithDot && card.turn !== 'working'),
    kind: card.kind,
    canWake: card.canWake,
    canMessage: !!card.canMessage,
  };
}

// ---------- actions ----------
/** The server marks each question answerable when delivery to its session is available. */
export const answerable = (s: Subject, q?: Question) => q ? q.answerable : s.questions.some(question => question.answerable);

export interface Acts {
  answer: (s: Subject, q: Question, text: string, affirm?: boolean) => Promise<boolean>;
  dismiss: (s: Subject, q: Question) => Promise<boolean>;
  message: (s: Subject, text: string, done?: string) => Promise<boolean>;
  seen: (s: Subject) => Promise<boolean>;
  /** A stored page's own answer, relayed by the board (the page runs sandboxed and cannot call the API); its `routes`
   * answer other sessions' questions in the same call, and `routed` says which went through. */
  page: (q: Question, text: string, done?: string, routes?: unknown[], uploads?: PageUpload[]) => Promise<{ ok: boolean; routed?: PageRouted[] }>;
  /** The files a stored page attached to its answer, uploaded one after another on its question's routes; `onSent`
   * gets the bytes sent across all of them. A failure says why (a toast and `error`) and drops what went up. */
  pageFiles: (q: Question, files: PageFile[], onSent: (sent: number) => void, signal: AbortSignal) => Promise<{ uploads: PageUpload[] } | { error: string }>;
  /** A migrated walk page's autosave: stored as a draft, the question stays open and nothing is said. */
  draft: (q: Question, text: string) => Promise<boolean>;
  /** What such a page saved so far, as the text to send; null (after saying why) when there is nothing to send, or
   * when its last change could not be saved (`unsaved`). */
  saved: (q: Question, unsaved?: boolean) => Promise<string | null>;
}

/** The longest page answer or draft the server takes (docs/ref-api.md §4). */
export const PAGE_TEXT_MAX = 65536;
/** A file a page attached to its answer (docs/ref-api.md §4, Attachments): at most 20, a label of at most 120. */
export interface PageFile { file: Blob; label?: string }
const PAGE_FILES_MAX = 20;
const PAGE_LABEL_MAX = 120;
const fileName = (file: Blob) => (file instanceof File && file.name ? file.name : 'archivo');

const quiet401 = (err: unknown) => err instanceof ApiError && err.status === 401;
/** The session's terminal holds text nobody sent: the server refuses rather than add to it (409 'draft in composer'). */
const draftRefused = (err: unknown) => err instanceof ApiError && err.status === 409 && err.reason === 'draft in composer';

/** Every action leaves the screen at once and comes back only if the server refused it. */
export function makeActs(toast: (t: string) => void, upsert: (c: Card) => void): Acts {
  return {
    answer: async (s, q, text, affirm = false) => {
      hide.question(q.id, true);
      try {
        if (s.cardId) {
          const out = await api.answer(s.cardId, q.id, text, affirm);
          if (out && typeof out === 'object' && 'id' in out) upsert(out);
        } else await api.answerQuestion(q.id, text);
        toast(m.answered(text));
        return true;
      } catch (err) {
        hide.question(q.id, false);
        if (!quiet401(err)) toast(draftRefused(err) ? m.draftInTerminal : m.answerFailed);
        return false;
      }
    },
    dismiss: async (_s, q) => {
      hide.question(q.id, true);
      try {
        await api.dismissQuestion(q.id);
        toast(m.dismissed);
        return true;
      } catch (err) {
        hide.question(q.id, false);
        if (!quiet401(err)) toast(m.actionFailed);
        return false;
      }
    },
    message: async (s, text, done) => {
      if (!s.cardId) return false;
      try {
        await api.message(s.cardId, text);
        if (done) toast(done);
        return true;
      } catch (err) {
        if (!quiet401(err)) toast(draftRefused(err) ? m.draftInTerminal : m.messageFailed);
        return false;
      }
    },
    // the question leaves the screen only after the page heard back (PageFrame), so its frame is still there to tell it
    page: async (q, text, done, routes, uploads) => {
      try {
        const { routed } = await api.answerPage(q.id, text, routes, uploads);
        toast(done ?? m.answered(text));
        return { ok: true, routed };
      } catch (err) {
        if (!quiet401(err)) toast(draftRefused(err) ? m.draftInTerminal : m.answerFailed);
        // the files that went up for this answer are not sent: the page keeps its own and may send again
        for (const u of uploads ?? []) void api.cancelPageUpload(q.id, u.uploadId).catch(() => {});
        return { ok: false };
      }
    },
    pageFiles: async (q, files, onSent, signal) => {
      const uploads: PageUpload[] = [];
      let before = 0;
      let current = files[0]?.file;
      try {
        for (const { file, label } of files) {
          current = file;
          const { uploadId } = await api.pageUpload(q.id, file, { signal, onProgress: (sent) => onSent(before + sent) });
          before += file.size;
          onSent(before);
          uploads.push(label ? { uploadId, label } : { uploadId });
        }
        return { uploads };
      } catch (err) {
        // the failed one is already dropped by the upload; the ones before it are dropped here, the rest never start
        for (const u of uploads) void api.cancelPageUpload(q.id, u.uploadId).catch(() => {});
        const status = err instanceof ApiError ? err.status : 0;
        const name = current ? fileName(current) : 'archivo';
        const error = status === 404 ? m.pageGone : status === 413 ? m.pageFileBig(name) : status === 507 ? m.uploadNoSpace : m.pageFileFailed(name);
        if (!quiet401(err) && !signal.aborted) toast(error);
        return { error };
      }
    },
    draft: async (q, text) => {
      try {
        await api.pageDraft(q.id, text);
        return true;
      } catch {
        return false;
      }
    },
    saved: async (q, unsaved) => {
      if (unsaved) {
        toast(m.pageNotSaved);
        return null;
      }
      try {
        const saved = await api.pageSaved(q.id);
        const text = typeof saved === 'string' ? saved : saved == null ? '' : JSON.stringify(saved);
        if (!text.trim() || text === '{}' || text === '[]') toast(m.pageAnswerEmpty);
        else if (text.length > PAGE_TEXT_MAX) toast(m.pageAnswerLong);
        else return text;
      } catch (err) {
        if (!quiet401(err)) toast(draftRefused(err) ? m.draftInTerminal : m.answerFailed);
      }
      return null;
    },
    seen: async (s) => {
      if (!s.cardId) return false;
      if (s.item) hide.item(s.item, true);
      try {
        await api.seen(s.cardId);
        return true;
      } catch (err) {
        if (s.item) hide.item(s.item, false);
        if (!quiet401(err)) toast(m.actionFailed);
        return false;
      }
    },
  };
}

// ---------- the block ----------
interface TeTocaProps {
  subject: Subject;
  acts: Acts;
  touch: boolean;
  phone: boolean;
  /** The open card already shows the last screen with its own Despertar, and opening it is Visto. */
  inCard?: boolean;
  /** The open card's delivery actions (Archivar). */
  extra?: React.ReactNode;
  /** Iteration 9: the card shows its Conversación, whose composer is the one text box (no "Escribirle a…" here). */
  noSay?: boolean;
  /** Iteration 10, the open card: Visto goes on to the next card of Para ti. */
  onVisto?: () => void;
  /** The open card: what the cards it asked for ask the owner, one group per asking card, answered as that card's. */
  waiting?: { subject: Subject; questions: Question[] }[];
  /** Iteration 13: the question chosen in Decisiones, shown in view and marked. */
  focus?: string | null;
}

const NOTICE_WHY = new Set<Why>(['replied', 'finished', 'stopped', 'closed', 'done', 'failed', 'missed', 'customer']);

/** "Te toca" with what to do, "Trabajando" or "Nada pendiente"; then the questions or the last state, then the conversation. */
export function TeToca({ subject: s, acts, touch, phone, inCard, extra, noSay, onVisto, waiting = [], focus }: TeTocaProps) {
  useHiddenVersion();
  const now = useNow();
  const questions = s.questions.filter((q) => !isHiddenQuestion(q.id));
  const open = fresh(questions);
  const old = questions.filter((q) => q.old);
  const [oldOpen, setOldOpen] = useState(open.length === 0);
  // a chosen question among the old ones opens them
  const focusOld = !!focus && old.some((q) => q.id === focus);
  useEffect(() => {
    if (focusOld) setOldOpen(true);
  }, [focusOld]);
  const asked = waiting.map((w) => ({ ...w, questions: w.questions.filter((q) => !isHiddenQuestion(q.id)) })).filter((w) => w.questions.length);
  const askedCount = asked.reduce((n, w) => n + w.questions.length, 0);
  const yours = open.length > 0 || askedCount > 0 || s.dot || (s.kind === 'outside' && questions.length > 0);
  const state = yours ? 'you' : s.turn === 'working' || s.awaitingReply ? 'working' : 'rest';
  const said = whyText(s.why, s.line, s.since, now);
  const notice = !open.length && s.why && NOTICE_WHY.has(s.why) && s.why !== 'question' ? said : null;
  const canTalk = !!s.cardId && s.kind !== 'note';
  const open_ = s.url && s.cardId ? linkHref(s.cardId, s.url) : null;
  const result = open_ && (
    <a className="btn sm p" {...linkAttrs(open_)}>
      {s.kind === 'routine' ? m.viewResult : m.openDelivery}
      <ExternalLink size={13} />
    </a>
  );
  const showVisto = (!inCard || !!onVisto) && s.dot && !open.length && s.why !== 'customer' && s.kind !== 'note';

  const list = (qs: Question[], from: number, subject = s) => (
    <ol className="tq">
      {qs.map((q, i) => (
        <QuestionCard key={q.id} n={from + i + 1} q={q} subject={subject} acts={acts} touch={touch} phone={phone} focused={q.id === focus} />
      ))}
    </ol>
  );

  return (
    <div className={cx('tt', `t-${state}`)}>
      {/* old questions are still open: their own heading (Antiguas) says so, never "Nada pendiente" above them */}
      {!(state === 'rest' && old.length > 0) && (
        <div className="ttl">
          {state === 'working' && <span className="sig spin1" aria-hidden="true" />}
          <span>{state === 'you' ? m.teToca : state === 'working' ? m.working : m.nothing}</span>
        </div>
      )}
      {state === 'working' && !open.length && !notice && !s.thread.length && <p className="ttw">{m.workingLong}</p>}
      {/* a result stays in view while the session also asks something */}
      {!notice && result && <div className="ttr">{result}</div>}
      {open.length > 0 && list(open, 0)}
      {/* the questions of the cards this one asked for stay theirs: answered as the asking card's */}
      {asked.map((w, i) => (
        <div key={w.subject.cardId} className="tqw">
          <p className="tqh">{m.waitingFrom(w.subject.name)}</p>
          {list(w.questions, open.length + asked.slice(0, i).reduce((n, x) => n + x.questions.length, 0), w.subject)}
        </div>
      ))}
      {notice && (
        <div className="ttn">
          <p className="w">
            <b>{s.why ? m.why[s.why] : ''}</b>
            {s.since && <span className="at"> · {relative(s.since, now)}</span>}
          </p>
          {/* a reply already reads in the conversation below */}
          {(notice.quote || s.line) && s.why !== 'missed' && !(s.why === 'replied' && s.thread.some((e) => e.from === 'session' && e.text === s.line)) && <p className="said">{notice.quote || s.line}</p>}
          {(showVisto || result || (!inCard && s.why === 'closed' && s.canWake) || extra) && (
            <div className="acts">
              {result}
              {!inCard && s.why === 'closed' && s.canWake && s.cardId && (
                <a className="btn sm" href={href.card(s.cardId)}>
                  {m.wake}
                </a>
              )}
              {showVisto && (
                <button className="btn sm" onClick={() => void acts.seen(s).then((ok) => ok && onVisto?.())}>
                  {m.seenBtn}
                </button>
              )}
              {extra}
            </div>
          )}
        </div>
      )}
      {old.length > 0 && (
        <div className="tqold">
          <button className="tg" aria-expanded={oldOpen} onClick={() => setOldOpen((o) => !o)}>
            <ChevronDown size={15} className={cx('chev', !oldOpen && 'shut')} aria-hidden="true" />
            {m.oldQuestions(old.length)}
          </button>
          {oldOpen && list(old, open.length + askedCount)}
        </div>
      )}
      {canTalk && <Conversation subject={s} acts={acts} touch={touch} noSay={noSay || !s.canMessage} />}
    </div>
  );
}

/** One question, in full: what it asks, the recommendation, the context, its page, and the answers. */
function QuestionCard({ n, q, subject, acts, touch, phone, focused }: { n: number; q: Question; subject: Subject; acts: Acts; touch: boolean; phone: boolean; focused?: boolean }) {
  const [box, setBox] = useState(false);
  const page = q.page;
  // a page question is answered on its page (or with words), not with a bare Sí / No
  const onPage = !!page;
  return (
    <li className={cx('qc', q.old && 'old', focused && 'focus')} data-q={q.id}>
      <div className="qch">
        <span className="qn" aria-hidden="true">
          {n}
        </span>
        <div className="qht">
          {q.label && q.label !== q.text && <p className="ql">{q.label}</p>}
          <p className={cx('qq', q.text.length > 140 && 'long', q.label && q.label !== q.text && 'sub')}>{q.text}</p>
        </div>
      </div>
      {q.waits && <WaitsLine q={q} />}
      {q.recommendation && (
        <p className="qr">
          <b>{m.recommends}</b> {q.recommendation}
        </p>
      )}
      {q.context && <Context text={q.context} />}
      {page && <PagePreview q={q} page={page} subject={subject} acts={acts} phone={phone} />}
      {q.answerPending ? (
        <p className="small muted">{m.answerSending}</p>
      ) : (
      <div className="qca">
        {!onPage && answerable(subject, q) && (
          <>
            <button className="btn sm yn" onClick={() => void acts.answer(subject, q, m.yes, true)}>
              {m.yes}
            </button>
            <button className="btn sm yn" onClick={() => void acts.answer(subject, q, m.no)}>
              {m.no}
            </button>
          </>
        )}
        {answerable(subject, q) && (
          <button className={cx('btn sm', box && 'on')} aria-expanded={box} onClick={() => setBox(!box)}>
            {m.answer}
          </button>
        )}
        <button className="btn sm quiet end" onClick={() => void acts.dismiss(subject, q)}>
          {m.notApplicable}
        </button>
      </div>
      )}
      {box && <InlineBox touch={touch} placeholder={m.answerPlaceholder} onCancel={() => setBox(false)} onSend={(text) => acts.answer(subject, q, text)} />}
    </li>
  );
}

/**
 * Iteration 13: who waits for the answer and since when ("Espera tu respuesta desde hace 3 h"); `who` puts the asking
 * card's name first where the row does not already say it.
 */
export function WaitsLine({ q, who }: { q: Question; who?: string }) {
  const now = useNow();
  const w = q.waits;
  if (!w) return null;
  const when = since(w.since, now);
  const text = w.who === 'customer' ? m.waits.customer(when) : w.who === 'card' ? m.waits.card(w.name, when) : w.blocked ? m.waits.session(when) : m.waits.working(when);
  return (
    <p className={cx('qw', w.blocked && 'blocked')}>
      {who && <span className="by">{who} · </span>}
      {text}
    </p>
  );
}

export function Context({ text }: { text: string }) {
  const long = text.length > 220;
  const [open, setOpen] = useState(!long);
  return (
    <div className="qx">
      {open && <p>{text}</p>}
      {long && (
        <button className="linkb more" onClick={() => setOpen((o) => !o)}>
          {open ? m.contextLess : m.contextMore}
        </button>
      )}
    </div>
  );
}

// ---------- pages inside the board ----------
interface PageProps {
  q: Question;
  page: QuestionPage;
  subject: Subject;
  acts: Acts;
  phone: boolean;
}

/**
 * A decision page: framed when it comes from the board itself (normal, large, open in a tab);
 * expired with the way to ask for it again; a page from elsewhere opens in its own tab.
 */
export function PagePreview({ q, page, subject, acts, phone }: PageProps) {
  const [size, setSize] = useState<'normal' | 'large'>('normal');
  const [sheet, setSheet] = useState(false);
  const [asked, setAsked] = useState(false);
  const [sending, setSending] = useState(false);
  const name = pageName(q);
  const big = size === 'large' || sheet;
  const trigger = useRef<HTMLButtonElement>(null);
  const closer = useRef<HTMLButtonElement>(null);
  const sheetBox = useRef<HTMLDivElement>(null);
  // the phone sheet is modal: focus goes to its close button and comes back to "Ver página" when it closes
  useEffect(() => {
    if (!sheet) return;
    closer.current?.focus();
    const back = trigger.current;
    return () => back?.focus();
  }, [sheet]);
  const inSheet = () => [...(sheetBox.current?.querySelectorAll<HTMLElement>('button, a[href], iframe') ?? [])];
  useEffect(() => {
    if (!big) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setSize('normal');
      setSheet(false);
    };
    // capture: it runs before the app's own Escape (back to the list), which then sees defaultPrevented
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [big]);

  if (page.state === 'expired') {
    return (
      <div className="pgx">
        <FileX2 size={18} aria-hidden="true" />
        <div className="t">
          <b>{m.pageExpired}</b>
          <span>{m.pageExpiredHint}</span>
        </div>
        {subject.cardId && subject.canMessage && (
          <button
            className="btn sm"
            disabled={asked}
            onClick={async () => {
              setAsked(true);
              if (!(await acts.message(subject, m.pageRepublishText(name), m.pageRepublishSent))) setAsked(false);
            }}
          >
            {m.pageRepublish}
          </button>
        )}
      </div>
    );
  }
  if (!page.url) return null;
  if (!framable(page.url)) {
    return (
      <div className="pgx">
        <FileText size={18} aria-hidden="true" />
        <div className="t">
          <b>{m.pageCannot}</b>
          <span>{m.pageCannotHint}</span>
        </div>
        <a className="btn sm p" href={page.url} target="_blank" rel="noreferrer">
          {m.open}
          <ExternalLink size={13} />
        </a>
      </div>
    );
  }
  const bar = (
    <div className="pgbar">
      <FileText size={15} aria-hidden="true" />
      <span className="n">{m.pageFor}</span>
      <span className="sp" />
      {!phone && (
        <>
          <button className={cx('pgb', size === 'normal' && 'on')} aria-pressed={size === 'normal'} title={m.pageNormal} aria-label={m.pageNormal} onClick={() => setSize('normal')}>
            <Square size={14} />
          </button>
          <button className={cx('pgb', size === 'large' && 'on')} aria-pressed={size === 'large'} title={m.pageLarge} aria-label={m.pageLarge} onClick={() => setSize('large')}>
            <Maximize2 size={15} />
          </button>
        </>
      )}
      {phone && sheet && (
        <button className="pgb" title={size === 'large' ? m.pageNormal : m.pageLarge} aria-label={size === 'large' ? m.pageNormal : m.pageLarge} onClick={() => setSize((x) => (x === 'large' ? 'normal' : 'large'))}>
          {size === 'large' ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
      )}
      <a className="pgb" href={href.page(q.id)} target="_blank" rel="noreferrer" title={m.pageTab} aria-label={m.pageTab}>
        <ExternalLink size={15} />
      </a>
      {(phone ? sheet : size === 'large') && (
        <button
          ref={closer}
          className="pgb"
          title={m.pageClose}
          aria-label={m.pageClose}
          onClick={() => {
            setSize('normal');
            setSheet(false);
          }}
        >
          <X size={16} />
        </button>
      )}
    </div>
  );
  const frame = (
    <>
      <PageFrame q={q} url={page.url} title={`${m.pageFor}: ${name}`} acts={acts} />
      {page.drafts && <SendSaved q={q} acts={acts} busy={sending} onStatus={(st) => setSending(st === 'sending')} />}
    </>
  );
  if (phone) {
    return (
      <>
        <button ref={trigger} className="pgcard" onClick={() => setSheet(true)}>
          <FileText size={18} aria-hidden="true" />
          <span className="t">
            <b>{m.pageFor}</b>
            <span>{name}</span>
          </span>
          <span className="go">{m.viewPage}</span>
        </button>
        {sheet && (
          <div className="sheetwrap" role="dialog" aria-modal="true" aria-label={m.pageFor} onClick={(e) => e.target === e.currentTarget && setSheet(false)}>
            {/* Tab and Shift+Tab stay inside: leaving either end (even from inside the page) lands on the other end */}
            <span className="trap" tabIndex={0} onFocus={() => inSheet().at(-1)?.focus()} />
            <div ref={sheetBox} className={cx('pg', 'sheet', size === 'large' && 'max')}>
              {bar}
              {frame}
            </div>
            <span className="trap" tabIndex={0} onFocus={() => inSheet()[0]?.focus()} />
          </div>
        )}
      </>
    );
  }
  return (
    <div className={cx('pg', size === 'large' && 'large')} data-size={size}>
      {bar}
      {frame}
    </div>
  );
}

const SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals allow-downloads';
/** The page's own navigator.clipboard.writeText: `*` because a sandboxed frame's origin is opaque and matches no named one. */
const PAGE_ALLOW = 'clipboard-write *';
/** The longest text a page may ask the board to copy. */
const PAGE_COPY_MAX = 200000;
/** Per question: settles once its frame has no draft in flight or waiting ("Enviar respuestas" reads after it). */
const draftsSettled = new Map<string, Promise<void>>();
/** Per question: its page frame (to ask it to save now) and whether its newest draft failed to save. */
const pageFrames = new Map<string, Window>();
const draftFailed = new Map<string, boolean>();

/**
 * Asks a migrated walk page to save its pending autosave now (`forja-page-flush`; old ERP pages wait ~3 s after a
 * change). The draft it posts is handled before its `forja-page-flushed` reply, so after this draftsSettled covers it.
 */
function flushPage(id: string): Promise<void> {
  const win = pageFrames.get(id);
  if (!win) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      window.removeEventListener('message', heard);
      window.clearTimeout(timer);
      resolve();
    };
    const heard = (e: MessageEvent) => e.source === win && (e.data as { type?: unknown } | null)?.type === 'forja-page-flushed' && finish();
    const timer = window.setTimeout(finish, 1500);
    window.addEventListener('message', heard);
    win.postMessage({ type: 'forja-page-flush' }, '*');
  });
}

/**
 * A stored page in a sandboxed frame (opaque origin, never allow-same-origin): it cannot read the board or call its API.
 * It answers with `parent.postMessage({type: 'forja-page-answer', text, routes?, files?}, '*')`; only this frame is
 * heard, the board uploads its `files` ({file, label?}, in order, telling it `{type: 'forja-page-progress', sent,
 * total}` at most five times a second), posts the answer (with those uploads and its routes to other sessions'
 * questions) itself and tells the page `{type: 'forja-page-answered', ok, routed?, error?}` (docs/ref-api.md §4).
 * A migrated walk page also autosaves `{type: 'forja-page-draft', text}`: the board stores it as a draft and tells it
 * `{type: 'forja-page-drafted', ok, error?}`; the question stays open (its answer is the board's "Enviar respuestas").
 * Copying: the server puts a copy script in every page (server/src/page-copy.mjs); when the page's own clipboard call and
 * execCommand both fail it posts `{type: 'forja-page-copy', text, id}` and the board answers `{type: 'forja-page-copied', ok, id}`.
 */
export function PageFrame({ q, url, title, acts, onStatus, readOnly = false }: { q: Question; url: string; title: string; acts: Acts; onStatus?: (status: 'sending' | 'ok' | 'failed') => void; readOnly?: boolean }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const latest = useRef({ q, acts, onStatus, readOnly });
  latest.current = { q, acts, onStatus, readOnly };
  useEffect(() => {
    let busy = false;
    // leaving the page stops its files on their way up (the upload drops what the server kept)
    const gone = new AbortController();
    // one draft in flight per frame; a newer one waits and replaces any older waiting one (each is the whole page), and
    // every draft message still hears back once, with the result of the save that carried its content
    let drafting = false;
    let queued: { text: string; source: Window; replies: number } | null = null;
    const drafted = (source: Window, ok: boolean, replies: number) => {
      for (let i = 0; i < replies; i++) source.postMessage({ type: 'forja-page-drafted', ok, ...(ok ? {} : { error: m.pageDraftFailed }) }, '*');
    };
    let settle = () => {};
    const saveDraft = async (text: string, source: Window, replies: number) => {
      const { q: question, acts: now } = latest.current;
      if (!drafting) draftsSettled.set(question.id, new Promise((resolve) => (settle = resolve)));
      drafting = true;
      const ok = await now.draft(question, text);
      draftFailed.set(question.id, !ok);
      drafted(source, ok, replies);
      const next = queued;
      queued = null;
      if (next) return void saveDraft(next.text, next.source, next.replies);
      drafting = false;
      settle();
    };
    const onMessage = async (e: MessageEvent) => {
      const own = ref.current?.contentWindow;
      if (!own || e.source !== own) return;
      const data = e.data as { type?: unknown; text?: unknown; id?: unknown; routes?: unknown; files?: unknown } | null;
      if (!data || typeof data !== 'object' || (data.type !== 'forja-page-answer' && data.type !== 'forja-page-draft' && data.type !== 'forja-page-copy')) return;
      const source = e.source as Window;
      if (data.type === 'forja-page-copy') {
        // the page's own clipboard call failed (its copy script asks the board): the board copies the text as it is
        const id = typeof data.id === 'string' ? data.id : null;
        const copied = (ok: boolean) => source.postMessage({ type: 'forja-page-copied', ok, id }, '*');
        if (typeof data.text !== 'string' || !data.text || data.text.length > PAGE_COPY_MAX) return copied(false);
        return void writeClipboard(data.text).then(copied);
      }
      if (latest.current.readOnly) {
        if (data.type === 'forja-page-draft') source.postMessage({ type: 'forja-page-drafted', ok: false, error: m.pageGone }, '*');
        else source.postMessage({ type: 'forja-page-answered', ok: false, error: m.pageGone }, '*');
        return;
      }
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      if (data.type === 'forja-page-draft') {
        const refuse = (error: string) => source.postMessage({ type: 'forja-page-drafted', ok: false, error }, '*');
        if (!text) return refuse(m.pageAnswerEmpty);
        if (text.length > PAGE_TEXT_MAX) return refuse(m.pageAnswerLong);
        if (!drafting) return void saveDraft(text, source, 1);
        queued = { text, source, replies: (queued?.replies ?? 0) + 1 };
        return;
      }
      const reply = (ok: boolean, error?: string, routed?: PageRouted[]) => source.postMessage({ type: 'forja-page-answered', ok, ...(routed ? { routed } : {}), ...(error ? { error } : {}) }, '*');
      if (!text) return reply(false, m.pageAnswerEmpty);
      if (text.length > PAGE_TEXT_MAX) return reply(false, m.pageAnswerLong);
      const files = readPageFiles(data.files);
      if (typeof files === 'string') return reply(false, files);
      if (busy) return;
      busy = true;
      const { q: question, acts: now, onStatus: status } = latest.current;
      status?.('sending');
      let uploads: PageUpload[] | undefined;
      if (files.length) {
        const progress = pageProgress(source, files.reduce((sum, f) => sum + f.file.size, 0));
        const up = await now.pageFiles(question, files, progress.sent, gone.signal);
        await progress.done('uploads' in up);
        if ('error' in up) {
          busy = false;
          if (gone.signal.aborted) return;
          reply(false, up.error);
          return status?.('failed');
        }
        uploads = up.uploads;
      }
      // the server checks each route's shape and question; the board only passes them on
      const { ok, routed } = await now.page(question, text, undefined, Array.isArray(data.routes) ? data.routes : undefined, uploads);
      busy = false;
      reply(ok, ok ? undefined : m.answerFailed, routed);
      status?.(ok ? 'ok' : 'failed');
      if (ok) hide.question(question.id, true);
    };
    window.addEventListener('message', onMessage);
    const id = latest.current.q.id;
    const own = ref.current?.contentWindow;
    if (own) pageFrames.set(id, own);
    return () => {
      gone.abort();
      window.removeEventListener('message', onMessage);
      if (own && pageFrames.get(id) === own) pageFrames.delete(id);
    };
  }, []);
  return <iframe ref={ref} className="pgf" src={url} title={title} sandbox={SANDBOX} allow={PAGE_ALLOW} />;
}

/** The page's `files` as the contract has them, or why they are refused (then nothing is uploaded). */
function readPageFiles(files: unknown): PageFile[] | string {
  if (files === undefined) return [];
  if (!Array.isArray(files)) return m.pageFileBad;
  if (files.length > PAGE_FILES_MAX) return m.pageFilesMany;
  const out: PageFile[] = [];
  for (const x of files as unknown[]) {
    const { file, label } = (x && typeof x === 'object' ? x : {}) as { file?: unknown; label?: unknown };
    if (!(file instanceof Blob) || (label !== undefined && (typeof label !== 'string' || label.length > PAGE_LABEL_MAX))) return m.pageFileBad;
    if (file.size > UPLOAD_MAX) return m.pageFileBig(fileName(file));
    out.push(label ? { file, label } : { file });
  }
  return out;
}

/** Tells the page how many bytes of its files went up, at most five times a second; `done(true)` sends the full count
 * once that is allowed again, `done(false)` (a failure) stops. */
function pageProgress(page: Window, total: number) {
  let last = -Infinity;
  let shown = -1;
  let now = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const post = () => {
    timer = undefined;
    last = performance.now();
    shown = now;
    page.postMessage({ type: 'forja-page-progress', sent: now, total }, '*');
  };
  const sent = (bytes: number) => {
    now = Math.min(bytes, total);
    const wait = 200 - (performance.now() - last);
    if (wait <= 0) {
      clearTimeout(timer);
      post();
    } else timer ??= setTimeout(post, wait);
  };
  const done = async (all: boolean) => {
    clearTimeout(timer);
    timer = undefined;
    if (!all) return;
    now = total;
    if (shown === now) return;
    const wait = 200 - (performance.now() - last);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    post();
  };
  return { sent, done };
}

/**
 * "Enviar respuestas" under a migrated walk page (its own autosave only keeps drafts): sends what the page saved as the
 * question's answer, with the same sending / sent / failed states as an answer the page sends itself.
 */
function SendSaved({ q, acts, busy, onStatus }: { q: Question; acts: Acts; busy: boolean; onStatus: (status: 'sending' | 'ok' | 'failed' | null) => void }) {
  const send = async () => {
    onStatus('sending');
    // the page saves its pending change now, and that save lands before anything is read; a change that could not be
    // saved (failed, or still on its way after 15 s) is never sent as an older answer
    await flushPage(q.id);
    const settled = await Promise.race([(draftsSettled.get(q.id) ?? Promise.resolve()).then(() => true), new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), 15000))]);
    const text = await acts.saved(q, !settled || !!draftFailed.get(q.id));
    if (text === null) return onStatus(null);
    const { ok } = await acts.page(q, text, m.pageAnswered);
    onStatus(ok ? 'ok' : 'failed');
    if (ok) hide.question(q.id, true);
  };
  return (
    <div className="pgsend">
      <button className="btn p" disabled={busy} onClick={() => void send()}>
        {m.pageSend}
      </button>
    </div>
  );
}

/**
 * `#/pagina/<questionId>` ("Abrir en otra pestaña"): the question's stored page on the whole screen, in the same
 * sandboxed frame and relay, so it can still be answered. After its answer the page stays, saying so.
 */
export function PageScreen({ id, cards, inbox, acts }: { id: string; cards: Card[]; inbox: InboxItem[]; acts: Acts }) {
  const found = cards.flatMap((c) => c.questions ?? []).find((q) => q.id === id) ?? inbox.flatMap((i) => i.questions).find((q) => q.id === id);
  // the question leaves the state once answered; the page it showed stays on screen
  const seen = useRef<Question | null>(null);
  const [status, setStatus] = useState<'sending' | 'ok' | 'failed' | null>(null);
  const [detail, setDetail] = useState<{ state: 'open' | 'answered' | 'closed'; label: string | null; text: string; pageUrl: string; drafts: boolean } | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (found || status === 'ok') setDetail(null);
    else { setDetail(undefined); timer = setTimeout(() => { void fetch(`/api/pages/${encodeURIComponent(id)}`, { credentials: 'same-origin' }).then(res => res.ok ? res.json() : null).then(value => { if (live) setDetail(value); }).catch(() => { if (live) setDetail(null); }); }, 150); }
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [id, !!found, status === 'ok']);
  const answered = status === 'ok';
  if (found) seen.current = found;
  const q = found || (detail && { id, label: detail.label || undefined, text: detail.text, askedAt: '', old: false, via: 'board' as const, answerable: detail.state === 'open', page: { url: detail.pageUrl, state: 'tablero' as const, drafts: detail.drafts } }) || seen.current;
  const url = q?.page?.url;
  const closedState = detail?.state && detail.state !== 'open' ? detail.state : answered ? 'answered' : null;
  if (!q || !url || !framable(url) || (!found && !detail && status !== 'sending' && !answered)) {
    return (
      <div className="full">
        <div className="bx">
          <p>{!found && detail === undefined ? m.loading : q && url && !framable(url) ? m.pageCannotHint : m.pageGone}</p>
          <div className="acts">
            {q && url && !framable(url) && (
              <a className="btn p" href={url} target="_blank" rel="noreferrer">
                {m.open}
                <ExternalLink size={13} />
              </a>
            )}
            <a className="btn" href={href.inbox}>
              {m.pageBack}
            </a>
          </div>
        </div>
      </div>
    );
  }
  const name = pageName(q);
  return (
    <div className="pgscreen">
      <div className="pgbar">
        <a className="pgb" href={href.inbox} title={m.pageBack} aria-label={m.pageBack}>
          <ArrowLeft size={16} />
        </a>
        <FileText size={15} aria-hidden="true" />
        <span className="n">{m.pageFor}</span>
        <span className="nm">{name}</span>
        <span className="sp" />
        {closedState && (
          <span className="ok" role="status">
            <Check size={14} aria-hidden="true" />
            {answered ? m.pageAnswered : closedState === 'answered' ? m.pageReadAnswered : m.pageReadClosed}
          </span>
        )}
      </div>
      <PageFrame q={q} url={url} title={`${m.pageFor}: ${name}`} acts={acts} onStatus={setStatus} readOnly={!!closedState} />
      {q.page?.drafts && !closedState && <SendSaved q={q} acts={acts} busy={status === 'sending'} onStatus={setStatus} />}
    </div>
  );
}

// ---------- the conversation with the session ----------
/** "Tú: …" / "Te contestó: …", one line each where space is short. */
export function Thread({ entries, compact }: { entries: ThreadEntry[]; compact?: boolean }) {
  if (!entries.length) return null;
  return (
    <ul className={cx('thr', compact && 'c')}>
      {entries.map((e, i) => (
        <li key={`${e.at}-${i}`} className={e.from}>
          <b>{e.from === 'owner' ? m.you : m.why.replied}:</b> {e.text}
        </li>
      ))}
    </ul>
  );
}

export function Thinking() {
  return (
    <p className="think" role="status">
      <span className="sig spin1" aria-hidden="true" />
      {m.thinking}
    </p>
  );
}

function Conversation({ subject: s, acts, touch, noSay }: { subject: Subject; acts: Acts; touch: boolean; noSay?: boolean }) {
  if (noSay && !s.thread.length && !s.awaitingReply) return null;
  return (
    <div className="ttc">
      <Thread entries={s.thread} />
      {s.awaitingReply && <Thinking />}
      {!noSay && <SayBox name={s.name} touch={touch} onSend={(text) => acts.message(s, text)} />}
    </div>
  );
}

/** "Escribirle a <sesión>…": a message to the session that closes nothing. Enter sends on a desktop. */
export function SayBox({ name, touch, onSend, autoFocus }: { name: string; touch: boolean; onSend: (text: string) => Promise<boolean>; autoFocus?: boolean }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, 140)}px`;
  }, [text]);
  useLayoutEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  const send = async () => {
    const v = text.trim();
    if (!v || busy) return;
    setBusy(true);
    const ok = await onSend(v);
    setBusy(false);
    if (ok) setText('');
  };
  // a long name ("Buscador: arreglo enviado…") does not fit in the box; then it is just "la sesión"
  const label = m.writeTo(name.length <= 20 ? name : m.theSession);
  return (
    <form
      className="say"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <textarea
        ref={ref}
        rows={1}
        value={text}
        placeholder={label}
        aria-label={label}
        readOnly={busy}
        enterKeyHint="send"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <button type="submit" className="sendb" disabled={busy || !text.trim()} title={m.send} aria-label={m.send}>
        <ArrowUp size={16} />
      </button>
    </form>
  );
}

/** A typed answer: Enter sends on a desktop, the button on a phone. */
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

// ---------- notes ----------
/**
 * Iteration 11: a note the owner just wrote is started at once (docs/ref-api.md, "Iteración 11" §1): "Dársela a
 * [sesión ▾]" (the session that owns the topic), "Sesión nueva", or "Cancelar" (the caller deletes the note, so none
 * is left behind). `onDone` gets the card the note went to.
 */
export function GiveControl({ note, toast, onDone, onNewSession, onCancel }: { note: Card; toast: (t: string) => void; onDone: (cardId: string) => void; onNewSession: () => Promise<unknown>; onCancel: () => Promise<unknown> }) {
  const [options, setOptions] = useState<GiveOption[] | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'give' | 'new' | 'cancel' | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let off = false;
    api.giveOptions(note.id).then(
      (o) => !off && setOptions(o),
      () => !off && setOptions([]),
    );
    return () => {
      off = true;
    };
  }, [note.id]);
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
  // only the session that wrote the note is preselected; otherwise the owner chooses
  const chosen = options?.find((o) => o.cardId === target) ?? options?.find((o) => o.creator);
  const run = async (what: 'give' | 'new' | 'cancel', action: () => Promise<unknown>) => {
    setBusy(what);
    try {
      await action();
    } catch (err) {
      if (!quiet401(err)) toast(m.actionFailed);
    } finally {
      setBusy(null);
    }
  };
  const give = (o: GiveOption) =>
    run('give', async () => {
      await api.give(note.id, o.cardId);
      toast(m.given(o.title));
      onDone(o.cardId);
    });
  return (
    <div className="give" ref={ref}>
      <div className="split">
        <button
          className="btn p main"
          disabled={!!busy || !options?.length}
          aria-busy={busy === 'give'}
          aria-haspopup={chosen ? undefined : 'listbox'}
          onClick={() => (chosen ? void give(chosen) : setOpen(true))}
        >
          {chosen ? (
            <>
              {m.giveTo}
              <b>{chosen.title}</b>
            </>
          ) : options && !options.length ? (
            m.giveNone
          ) : (
            m.giveToChoose
          )}
        </button>
        <button className="btn p pick" disabled={!!busy || !options?.length} aria-expanded={open} aria-haspopup="listbox" title={m.giveChoose} aria-label={m.giveChoose} onClick={() => setOpen((o) => !o)}>
          <ChevronDown size={15} />
        </button>
        {open && options && (
          <ul className="menu" role="listbox" aria-label={m.giveChoose}>
            {options.map((o) => (
              <li key={o.cardId}>
                <button
                  role="option"
                  aria-selected={o.cardId === chosen?.cardId}
                  onClick={() => {
                    setTarget(o.cardId);
                    setOpen(false);
                  }}
                >
                  <span className="t">{o.title}</span>
                  {o.creator && <span className="s">{m.giveWrote}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <button className="btn" disabled={!!busy} aria-busy={busy === 'new'} onClick={() => void run('new', onNewSession)}>
        {busy === 'new' ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : null}
        {m.noteNewSession}
      </button>
      <button className="btn quiet cancel" disabled={!!busy} onClick={() => void run('cancel', onCancel)}>
        {m.cancel}
      </button>
    </div>
  );
}
