import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ExternalLink, FileCode2, FileText, Globe, Image, LoaderCircle, Maximize2, Monitor, Moon, PackageCheck, Pencil, RotateCcw } from 'lucide-react';
import { api, ApiError, linkHref } from '../api';
import { absolute, agentLine, cardName, cx, dayLabel, dueLocal, humanTitle, modelTag, relative, signalOf, whyText, type Signal } from '../format';
import { m } from '../messages';
import { go, href, stored, useNow } from '../store';
import type { AgentOption, Card, CardLink, KeyName } from '../types';
import { Ago } from './Ago';
import { SignalMark } from './Board';
import { InlineBox } from './Inbox';
import { RoutineLine } from './RoutineLine';
import { TerminalView } from './TerminalView';

interface Props {
  card: Card | undefined;
  cards: Card[];
  agents: AgentOption[];
  phone: boolean;
  /** A desktop window too narrow for the side panel next to a terminal: it folds into the summary row. */
  compact: boolean;
  touch: boolean;
  backHref: string;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
}

const FIT = 'forja.term.fit';
const FIT_HINT = 'forja.term.fit.hint';

export function OpenCard({ card: c, cards, agents, phone, compact, touch, backHref, toast, upsert }: Props) {
  // Fit the remote window to this screen: the default on every device, remembered per device once changed.
  const [fit, setFit] = useState(() => stored.get(FIT) !== '0');
  const [hintOff, setHintOff] = useState(() => !!stored.get(FIT_HINT));
  const [openDetails, setOpenDetails] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const [answered, setAnswered] = useState<string | null>(null);
  const answeredTimer = useRef<number>();
  // Filled by the terminal in fit mode: tells the server the owner is at this screen.
  const claimRef = useRef<(() => void) | null>(null);
  useEffect(() => () => window.clearTimeout(answeredTimer.current), []);
  // Iteration 7: opening a card is what "seen" means (its dot goes, unless a question or a customer waits).
  // Once per card: the view is keyed by the card id.
  const seenId = useRef<string | null>(null);
  const cardId = c?.id;
  useEffect(() => {
    if (!cardId || seenId.current === cardId) return;
    seenId.current = cardId;
    void api.seen(cardId).catch(() => undefined);
  }, [cardId]);
  // Something new while the owner is looking at the card (it finished, it stopped) is seen too; a question or a waiting
  // customer keeps its dot on the server whatever this says.
  const dot = !!c?.dot;
  const since = c?.since;
  useEffect(() => {
    if (!cardId || !dot || document.visibilityState !== 'visible') return;
    void api.seen(cardId).catch(() => undefined);
  }, [cardId, dot, since]);

  const hasTerminal = !!c && c.kind !== 'note' && !!c.session;
  // Despertar was pressed: the card keeps saying so until the state stream brings its session.
  const [waking, setWaking] = useState(false);
  useEffect(() => {
    if (hasTerminal) setWaking(false);
  }, [hasTerminal]);
  // The one-time note about fit mode: on screen from the terminal's first frame (it takes rows from
  // it), remembered as seen the moment it shows.
  const hint = fit && hasTerminal && !hintOff;
  useEffect(() => {
    if (hint) stored.set(FIT_HINT, '1');
  }, [hint]);

  if (!c) {
    return (
      <div className="open">
        <Header backHref={backHref} title="" />
        <div className="full inner">
          <div className="bx plain">
            <p>{m.cardMissing}</p>
            <a className="btn" href={backHref}>
              {m.backToBoard}
            </a>
          </div>
        </div>
      </div>
    );
  }
  const tag = modelTag(c, agents);

  const sendKey = async (key: KeyName) => {
    try {
      await api.key(c.id, key);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(m.keyFailed);
    }
  };
  const patch = async (body: Parameters<typeof api.patchCard>[1]) => {
    try {
      upsert(await api.patchCard(c.id, body));
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(m.saveFailed);
      throw err;
    }
  };
  const toggleFit = () => {
    stored.set(FIT, fit ? '0' : '1');
    setFit(!fit);
    if (fit) setHintOff(true);
  };
  const onAnswered = (text: string) => {
    setAnswered(text);
    window.clearTimeout(answeredTimer.current);
    answeredTimer.current = window.setTimeout(() => setAnswered(null), 1800);
  };
  // A file dropped or pasted on the terminal: saved next to the session, its path typed in the pane.
  const upload = async (files: File[]) => {
    for (const file of files) {
      toast(m.uploading(file.name || 'archivo'));
      try {
        await api.upload(c.id, file);
        toast(m.uploaded);
        claimRef.current?.();
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 0;
        if (status === 401) return;
        toast(status === 413 ? m.uploadTooBig : status === 409 ? m.uploadGone : m.uploadFailed);
        return;
      }
    }
  };

  const resultUrl = c.resultUrl ? linkHref(c.id, c.resultUrl) : null;
  // The terminal on the left, everything attached to the session on the right (the question first).
  // In a narrow window and on the phone the right side folds into one row under the terminal.
  const wide = !phone && !compact;
  const asking = !!c.question || answered !== null;
  const question = asking ? <QuestionBox card={c} answered={answered} toast={toast} upsert={upsert} onAnswered={onAnswered} /> : null;
  const details = <Panel card={c} cards={cards} agents={agents} patch={patch} />;
  const attached = (folded: boolean) => (
    <>
      {question}
      <DeliveryBox card={c} touch={touch} toast={toast} upsert={upsert} />
      <LinksBox card={c} />
      {c.kind === 'routine' && <HistoryBox card={c} resultUrl={resultUrl} />}
      {folded ? <DetailsFold>{details}</DetailsFold> : <div className="sec quiet">{details}</div>}
    </>
  );
  // The header tag: bring the question into view and put the cursor in its answer field.
  const toQuestion = () => {
    setOpenDetails(true);
    requestAnimationFrame(() => {
      const box = rootRef.current?.querySelector<HTMLElement>('.oi .qb');
      box?.scrollIntoView({ block: 'nearest' });
      box?.querySelector<HTMLInputElement>('input')?.focus();
    });
  };
  const delivered = deliveryState(c) === 'review';

  return (
    <div className="open" ref={rootRef}>
      <Header backHref={backHref} title={c.customer?.name || c.title} human={c.customer ? '' : humanTitle(c)} signal={signalOf(c)} asleep={!!c.asleep} tag={phone ? '' : tag} onAsk={hasTerminal && c.question ? toQuestion : undefined}>
        {hasTerminal && (
          <button className={cx('fitb', !phone && compact && 'ico')} title={fit ? m.fitOff : m.fitOn} aria-label={fit ? m.fitOff : m.fitOn} onClick={toggleFit}>
            {fit ? <Monitor size={17} /> : <Maximize2 size={17} />}
            {!phone && !compact && <span>{fit ? m.fitOff : m.fitOn}</span>}
          </button>
        )}
      </Header>
      <div className={cx('ob', wide && c.kind !== 'note' && 'side', !phone && compact && hasTerminal && 'stack')}>
        <div className={cx('om', hasTerminal && 'live')}>
          {!hasTerminal && c.kind === 'note' && question}
          {hasTerminal ? (
            <>
              <TerminalView key={`${c.sessionId ?? ''}:${fit ? 1 : 0}`} cardId={c.id} title={c.title} touch={touch} fitHeight={!phone} fit={fit} fontSize={phone ? 13 : 14} claimRef={claimRef} hint={hint} onHintOk={() => setHintOff(true)} onFiles={(files) => void upload(files)} toast={toast} />
              {phone && (
                <div className="dock">
                  <div className="keys" role="group" aria-label={m.terminalKeys}>
                    {m.keys.map(([label, key, name]) => (
                      <button key={key} aria-label={name} onClick={() => void sendKey(key)}>
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : c.kind === 'note' ? (
            <div className="note">
              <span className="tag">{m.notStarted}</span>
              <NoteFrom card={c} cards={cards} />
              <h2>
                <Editable value={c.title} label={m.noteTitle} required onSave={(title) => patch({ title })} />
              </h2>
              <Editable className="body" value={c.work} label={m.noteText} placeholder={m.noteTextEmpty} multiline onSave={(work) => patch({ work })} />
              <div className="nact">
                <a className="btn p" href={href.create(c.id)}>
                  {m.startSession}
                </a>
                <button
                  className="linkb"
                  onClick={() => {
                    if (!window.confirm(m.deleteNoteConfirm)) return;
                    void api.deleteNote(c.id).then(() => go(backHref)).catch(() => toast(m.deleteNoteFailed));
                  }}
                >
                  {m.deleteNote}
                </button>
              </div>
            </div>
          ) : c.canWake || waking ? (
            <WakeView card={c} waking={waking} setWaking={setWaking} upsert={upsert} />
          ) : c.kind === 'routine' ? (
            <div className="note routine">
              <h2>{c.title}</h2>
              <RoutineLine card={c} />
              {c.work && <p>{c.work}</p>}
              <dl>
                {c.cadence && (
                  <>
                    <dt>{m.cadence}</dt>
                    <dd>{c.cadence}</dd>
                  </>
                )}
                <Due dueAt={c.dueAt} />
                <dt>{m.routineLast}</dt>
                <dd>{c.lastRunAt ? <Ago at={c.lastRunAt} /> : m.routineNever}</dd>
              </dl>
              {resultUrl ? (
                <a className="btn p result" href={resultUrl} target="_blank" rel="noreferrer">
                  {m.todayResult}
                  <ExternalLink size={15} />
                </a>
              ) : (
                <p className="muted small">{m.noResult}</p>
              )}
            </div>
          ) : (
            <div className="note">
              <p className="muted">{c.agentState === 'gone' || c.why === 'closed' ? m.sessionEnded : m.noSession}</p>
              <WhyLine card={c} />
            </div>
          )}
        </div>
        {c.kind === 'note' ? (
          <aside className="oi">{details}</aside>
        ) : wide || !hasTerminal ? (
          <aside className="oi rich">{attached(true)}</aside>
        ) : (
          <div className={cx('odet', c.question && 'asks', !c.question && delivered && 'dlv')}>
            {/* the answer just given stays for a moment where the question was */}
            {!c.question && answered !== null && !openDetails && question}
            {c.question ? (
              <AskRow card={c} open={openDetails} onToggle={() => setOpenDetails((d) => !d)} toast={toast} upsert={upsert} onAnswered={onAnswered} />
            ) : delivered && c.delivery ? (
              <DeliveryRow card={c} open={openDetails} onToggle={() => setOpenDetails((d) => !d)} />
            ) : (
              <button className="osum" aria-expanded={openDetails} onClick={() => setOpenDetails((d) => !d)}>
                <span className="l">
                  <Summary card={c} tag={tag} />
                </span>
                <span className="more">{m.details}</span>
                {openDetails ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </button>
            )}
            {openDetails && <aside className="oi rich">{attached(false)}</aside>}
          </div>
        )}
      </div>
    </div>
  );
}

/** "Terminó: listo para revisar · Opus 5.5": the whole side panel in one line. */
function Summary({ card: c, tag }: { card: Card; tag: string }) {
  const now = useNow();
  const why = whyText(c.why, c.line, c.since, now).text;
  const parts: React.ReactNode[] = [];
  if (why) parts.push(why);
  else if (c.activityAt) parts.push(<Ago at={c.activityAt} />);
  if (tag) parts.push(tag);
  return (
    <>
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && ' · '}
          {p}
        </span>
      ))}
    </>
  );
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/**
 * A card whose session is not running (iteration 7): the last screen the board saw, read-only, and
 * one way back, Despertar. The live terminal takes its place once the session is there again.
 */
function WakeView({ card: c, waking, setWaking, upsert }: { card: Card; waking: boolean; setWaking: (w: boolean) => void; upsert: (c: Card) => void }) {
  const now = useNow();
  const [screen, setScreen] = useState<{ text: string; at: string | null } | null>(null);
  const [error, setError] = useState('');
  const pre = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let off = false;
    api.screen(c.id).then(
      (s) => !off && setScreen({ text: (s?.text ?? '').replace(ANSI, '').replace(/\s+$/, ''), at: s?.at ?? null }),
      () => !off && setScreen({ text: '', at: null }),
    );
    return () => {
      off = true;
    };
  }, [c.id]);
  useLayoutEffect(() => {
    const el = pre.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [screen]);
  const wake = async () => {
    if (waking) return;
    setWaking(true);
    setError('');
    try {
      upsert(await api.wake(c.id));
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      if (status === 401) return;
      setWaking(false);
      setError(status === 409 ? m.wakeRunning : status === 404 ? m.wakeCannot : m.actionFailed);
    }
  };
  const ago = screen?.at ? relative(screen.at, now) : '';
  return (
    <div className="wake">
      <div className="wbox">
        <div className="tbar wbar">
          <p>
            {m.lastScreen}
            {ago && <span className="at"> · {m.lastScreenAt(ago)}</span>}
          </p>
        </div>
        <pre ref={pre} className="lastscreen" tabIndex={0} aria-label={m.lastScreen} aria-busy={!screen}>
          {screen ? screen.text || m.lastScreenEmpty : ''}
        </pre>
      </div>
      <div className="wact">
        <button className="btn p" disabled={waking} aria-busy={waking} onClick={() => void wake()}>
          {waking ? (
            <>
              <LoaderCircle size={16} className="spin" aria-hidden="true" />
              <span role="status">{m.waking}</span>
            </>
          ) : (
            m.wake
          )}
        </button>
        <WhyLine card={c} />
        {error && (
          <p className="werr" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

/** "De Tratos al día · hace 2 días": who wrote a note (the card of that session when there is one) and when. */
function NoteFrom({ card: c, cards }: { card: Card; cards: Card[] }) {
  if (!c.createdBy && !c.createdAt) return null;
  const by = c.createdBy ? cards.find((x) => x.session === c.createdBy || x.id === c.createdBy) : undefined;
  const who = !c.createdBy ? '' : c.createdBy === 'owner' ? m.noteFromOwner : m.noteFrom(by ? cardName(by) : c.createdBy);
  return (
    <p className="small nfrom">
      {who}
      {who && c.createdAt && ' · '}
      <Ago at={c.createdAt} />
    </p>
  );
}

/** Why the card is where it is, in one quiet line (the board's line under the title). */
function WhyLine({ card: c }: { card: Card }) {
  const now = useNow();
  const why = whyText(c.why, c.line, c.since, now);
  if (!why.text) return null;
  return (
    <p className="small whyl">
      {why.text}
      {why.quote && <span className="q"> «{why.quote}»</span>}
    </p>
  );
}

/** The hour a routine is expected, in the time zone of this screen. */
function Due({ dueAt }: { dueAt?: string }) {
  const due = dueLocal(dueAt, useNow());
  if (!due) return null;
  return (
    <>
      <dt>{m.expectedAt}</dt>
      <dd>{due}</dd>
    </>
  );
}

function Header({ backHref, title, human, signal = null, asleep, tag, onAsk, children }: { backHref: string; title: string; human?: string; signal?: Signal; asleep?: boolean; tag?: string; onAsk?: () => void; children?: React.ReactNode }) {
  return (
    <div className="oh">
      <a className="back" href={backHref} title={m.back} aria-label={m.back}>
        <ChevronLeft size={20} />
      </a>
      <SignalMark signal={signal} />
      {asleep && <Moon className="asleep" size={14} role="img" aria-label={m.signal.asleep} />}
      {human ? (
        <span className="ti duo">
          <span className="h">{human}</span>
          <span className="s">{title}</span>
        </span>
      ) : (
        <span className="ti">{title}</span>
      )}
      {onAsk && (
        <button className="asktag" onClick={onAsk}>
          {m.asksYou}
        </button>
      )}
      <span className="sp" />
      {children}
      {tag && <span className="tag">{tag}</span>}
    </div>
  );
}

interface PanelProps {
  card: Card;
  cards: Card[];
  agents: AgentOption[];
  patch: (body: Parameters<typeof api.patchCard>[1]) => Promise<void>;
}

/** Details: what it works on, activity, context, what it touches, who asked, the agent. No stage: the board places the card. */
function Panel({ card: c, cards, agents, patch }: PanelProps) {
  const line = agentLine(c, agents);
  const requester = c.requestedBy ? cards.find((x) => x.id === c.requestedBy) : undefined;
  const pct = typeof c.contextPct === 'number' ? Math.max(0, Math.min(100, Math.round(c.contextPct))) : null;
  return (
    <>
      {c.kind !== 'note' && (
        <>
          <div className="lab">{m.worksOn}</div>
          <div className="v">
            <Editable value={c.work} label={m.worksOn} placeholder={m.worksOnEmpty} onSave={(work) => patch({ work })} />
            {!c.work && c.summary && <div className="last">{m.lastTask(c.summary)}</div>}
          </div>
        </>
      )}
      {c.kind !== 'note' && c.activityAt && (
        <>
          <div className="lab">{m.lastActivity}</div>
          <div className="v" title={absolute(c.activityAt)}>
            <Ago at={c.activityAt} />
          </div>
        </>
      )}
      {pct !== null && (
        <>
          <div className="lab">{m.context}</div>
          <div className="v ctx">
            <span className={cx('bar', pct >= 80 && 'hi')} role="meter" aria-label={m.context} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
              <i style={{ width: `${pct}%` }} />
            </span>
            <span className="n">{m.contextUsed(pct)}</span>
          </div>
        </>
      )}
      {c.touches.length > 0 && (
        <>
          <div className="lab">{m.touches}</div>
          <div className="v files">
            {c.touches.map((t) => (
              <span key={t} className="tag">
                {t}
              </span>
            ))}
          </div>
        </>
      )}
      {c.crosses.length > 0 && (
        <>
          <div className="lab">{m.crosses}</div>
          <div className="v files">
            {c.crosses.map((t) => {
              const other = cards.find((x) => x.title === t);
              return other ? (
                <a key={t} className="tag" href={href.card(other.id)}>
                  {t}
                </a>
              ) : (
                <span key={t} className="tag">
                  {t}
                </span>
              );
            })}
          </div>
        </>
      )}
      {c.requestedBy && (
        <>
          <div className="lab">{m.requestedBy}</div>
          <div className="v">
            {requester ? (
              <a className="lnk" href={href.card(requester.id)}>
                {requester.title}
              </a>
            ) : (
              c.requestedBy
            )}
          </div>
        </>
      )}
      {line && (
        <>
          <div className="lab">{m.agent}</div>
          <div className="v agentline">{line}</div>
        </>
      )}
    </>
  );
}

interface EditableProps {
  value: string;
  label: string;
  placeholder?: string;
  className?: string;
  multiline?: boolean;
  required?: boolean;
  onSave: (value: string) => Promise<void>;
}

/** Text that turns into its own editor on click. Enter (or leaving the field) saves, Esc cancels. */
function Editable({ value, label, placeholder, className, multiline, required, onSave }: EditableProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const cancelled = useRef(false);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [draft, editing]);
  useEffect(() => {
    if (!editing) return;
    const el = box.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);

  const save = async () => {
    if (busy) return;
    const next = draft.trim();
    if (next === value.trim() || (required && !next)) return setEditing(false);
    setBusy(true);
    try {
      await onSave(next);
      setEditing(false);
    } catch {
      /* the caller already said why; the text stays in the editor */
    } finally {
      setBusy(false);
    }
  };

  if (!editing) {
    return (
      <button
        type="button"
        className={cx('edit', className, !value && 'ph')}
        aria-label={m.edit(label)}
        title={m.edit(label)}
        onClick={() => {
          cancelled.current = false;
          setDraft(value);
          setEditing(true);
        }}
      >
        <span>{value || placeholder}</span>
        <Pencil size={13} aria-hidden="true" />
      </button>
    );
  }
  return (
    <textarea
      ref={box}
      className={cx('editbox', className)}
      rows={1}
      value={draft}
      placeholder={placeholder}
      aria-label={label}
      readOnly={busy}
      enterKeyHint="done"
      onChange={(e) => setDraft(multiline ? e.target.value : e.target.value.replace(/\r?\n/g, ' '))}
      onBlur={() => {
        if (!cancelled.current) void save();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault(); // the app's own Esc (close the card) must not also run
          cancelled.current = true;
          setEditing(false);
        } else if (e.key === 'Enter' && !(multiline && e.shiftKey) && !e.nativeEvent.isComposing) {
          e.preventDefault();
          void save();
        }
      }}
    />
  );
}

interface QuestionProps {
  card: Card;
  answered: string | null;
  toast: (t: string) => void;
  upsert: (c: Card) => void;
  onAnswered: (text: string) => void;
}

function QuestionBox({ card: c, answered, toast, upsert, onAnswered }: QuestionProps) {
  const q = c.question;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  if (answered !== null || !q) {
    // Stays in place for a moment after the answer left, so the owner sees it was taken.
    return (
      <div className="qb sent" role="status">
        <Check size={16} aria-hidden="true" />
        {m.answered(answered ?? '')}
      </div>
    );
  }
  const answer = async (value: string, affirm = false) => {
    const v = value.trim();
    if (!v || busy) return;
    setBusy(true);
    try {
      const card = await api.answer(c.id, q.id, v, affirm);
      onAnswered(v);
      upsert(card);
    } catch (err) {
      setBusy(false);
      if (!(err instanceof ApiError && err.status === 401)) toast(m.answerFailed);
    }
  };
  return (
    <div className="qb">
      <div className="ql">{m.asksYou}</div>
      <div className="qq">{q.text}</div>
      {q.recommendation && <div className="qr">{q.recommendation}</div>}
      <form
        className="qa"
        onSubmit={(e) => {
          e.preventDefault();
          void answer(text);
        }}
      >
        <button type="button" className="btn sm" disabled={busy} onClick={() => void answer(m.yes, true)}>
          {m.yes}
        </button>
        <button type="button" className="btn sm" disabled={busy} onClick={() => void answer(m.no)}>
          {m.no}
        </button>
        <input className="inp" value={text} placeholder={m.otherAnswer} aria-label={m.otherAnswer} disabled={busy} onChange={(e) => setText(e.target.value)} />
        <button type="submit" className="btn p sm" disabled={busy || !text.trim()}>
          {m.answer}
        </button>
      </form>
    </div>
  );
}

/**
 * The folded right side while a question waits: the question itself, Sí / No where they fit, and
 * the way to the rest. With the details open the full question is right below, so the row only names it.
 */
function AskRow({ card: c, open, onToggle, toast, upsert, onAnswered }: { card: Card; open: boolean; onToggle: () => void; toast: (t: string) => void; upsert: (c: Card) => void; onAnswered: (text: string) => void }) {
  const q = c.question!;
  const [busy, setBusy] = useState(false);
  const answer = async (value: string, affirm: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      const card = await api.answer(c.id, q.id, value, affirm);
      onAnswered(value);
      upsert(card);
    } catch (err) {
      setBusy(false);
      if (!(err instanceof ApiError && err.status === 401)) toast(m.answerFailed);
    }
  };
  return (
    <div className="osum ask">
      <button className="oq" aria-expanded={open} onClick={onToggle}>
        <span className="ql">{m.asksYou}</span>
        {!open && <span className="qt">{q.text}</span>}
      </button>
      {!open && (
        <>
          <button className="btn sm yn" disabled={busy} onClick={() => void answer(m.yes, true)}>
            {m.yes}
          </button>
          <button className="btn sm yn" disabled={busy} onClick={() => void answer(m.no, false)}>
            {m.no}
          </button>
        </>
      )}
      <button className="more" aria-expanded={open} aria-label={m.details} title={m.details} onClick={onToggle}>
        <span>{m.details}</span>
        {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
      </button>
    </div>
  );
}

// ---------- iteration 6: delivery, files and links, history ----------

/**
 * Where the card's delivery stands: archived, the newest thing the session did (it finished), or a
 * previous one (the card went back to work after it).
 */
function deliveryState(c: Card): 'closed' | 'review' | 'previous' | null {
  if (c.closedAt) return 'closed';
  if (!c.delivery) return null;
  if (c.why === 'finished') return 'review';
  const at = Date.parse(c.delivery.at);
  const act = c.activityAt ? Date.parse(c.activityAt) : NaN;
  return Number.isNaN(act) || at >= act ? 'review' : 'previous';
}

interface DeliveryProps {
  card: Card;
  touch: boolean;
  toast: (t: string) => void;
  upsert: (c: Card) => void;
}

function DeliveryBox({ card: c, touch, toast, upsert }: DeliveryProps) {
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const state = deliveryState(c);
  if (!state) return null;
  const d = c.delivery;
  const open = d?.result ? linkHref(c.id, d.result) : null;
  const run = async (action: () => Promise<Card>, done?: string) => {
    setBusy(true);
    try {
      upsert(await action());
      if (done) toast(done);
      return true;
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(m.actionFailed);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={cx('sec dlv', `d-${state}`)}>
      <div className="lab">{state === 'previous' ? m.previousDelivery : m.delivery}</div>
      {state === 'closed' && c.closedAt && <div className="closed">{m.archivedOn(absoluteDay(c.closedAt))}</div>}
      {d && (
        <div className="why">
          <PackageCheck size={14} aria-hidden="true" />
          <span>{d.reason}</span>
        </div>
      )}
      {d?.at && state !== 'closed' && (
        <div className="when">
          <Ago at={d.at} />
        </div>
      )}
      <div className="acts">
        {open && (
          <a className={cx('btn sm', state === 'review' && 'p')} href={open} target="_blank" rel="noreferrer">
            {m.openDelivery}
            <ExternalLink size={13} />
          </a>
        )}
        {state === 'review' && (
          <>
            <button className="btn sm" disabled={busy} onClick={() => void run(() => api.close(c.id))}>
              {m.archive}
            </button>
            <button className={cx('btn sm', missing && 'on')} aria-expanded={missing} disabled={busy} onClick={() => setMissing((x) => !x)}>
              {m.missing}
            </button>
          </>
        )}
        {state === 'closed' && (
          <button className="btn sm" disabled={busy} onClick={() => void run(() => api.reopen(c.id))}>
            <RotateCcw size={14} />
            {m.reopen}
          </button>
        )}
      </div>
      {missing && state === 'review' && (
        <InlineBox
          touch={touch}
          placeholder={m.missingPlaceholder}
          onCancel={() => setMissing(false)}
          onSend={async (text) => {
            const ok = await run(() => api.missing(c.id, text), m.missingSent);
            if (ok) setMissing(false);
            return ok;
          }}
        />
      )}
    </div>
  );
}

const absoluteDay = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '' : new Date(t).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' }).replace('.', '');
};

/** The folded right side while a delivery waits: its reason and the way to open it. */
function DeliveryRow({ card: c, open, onToggle }: { card: Card; open: boolean; onToggle: () => void }) {
  const url = c.delivery?.result ? linkHref(c.id, c.delivery.result) : null;
  return (
    <div className="osum ask dl">
      <button className="oq" aria-expanded={open} onClick={onToggle}>
        <span className="ql">{m.delivery}</span>
        {!open && <span className="qt">{c.delivery?.reason}</span>}
      </button>
      {!open && url && (
        <a className="btn sm yn" href={url} target="_blank" rel="noreferrer">
          {m.open}
        </a>
      )}
      <button className="more" aria-expanded={open} aria-label={m.details} title={m.details} onClick={onToggle}>
        <span>{m.details}</span>
        {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
      </button>
    </div>
  );
}

const LINKS_SHOWN = 5;

function linkIcon(url: string) {
  const ext = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(url)?.[1]?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return Image;
  if (['pdf', 'md', 'txt'].includes(ext)) return FileText;
  if (ext === 'html' && url.startsWith('/')) return FileCode2;
  return Globe;
}

/** Where a link lives, in a word: the site, or the kind of file. */
function linkWhere(url: string): string {
  if (url.startsWith('/')) return (/\.([a-z0-9]+)$/i.exec(url)?.[1] ?? '').toUpperCase();
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function LinksBox({ card: c }: { card: Card }) {
  const [all, setAll] = useState(false);
  const links = (c.links ?? []).filter((l) => linkHref(c.id, l.url)).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (!links.length) return null;
  const shown = all ? links : links.slice(0, LINKS_SHOWN);
  return (
    <div className="sec links">
      <div className="lab">{m.links}</div>
      <ul>
        {shown.map((l: CardLink) => {
          const Icon = linkIcon(l.url);
          const where = linkWhere(l.url);
          return (
            <li key={l.url}>
              <a href={linkHref(c.id, l.url)!} target="_blank" rel="noreferrer" title={l.title}>
                <Icon size={16} aria-hidden="true" />
                <span className="t">{l.title || where}</span>
                <span className="s">
                  {where}
                  {where && l.at && ' · '}
                  <Ago at={l.at} />
                </span>
              </a>
            </li>
          );
        })}
      </ul>
      {links.length > LINKS_SHOWN && (
        <button className="linkb more" onClick={() => setAll((x) => !x)}>
          {all ? m.linksLess : m.linksAll(links.length)}
        </button>
      )}
    </div>
  );
}

/** One row per day the routine ran (or should have): the day, how it went, what it said, its result. */
function HistoryBox({ card: c, resultUrl }: { card: Card; resultUrl: string | null }) {
  const now = useNow();
  const history = c.history ?? [];
  return (
    <div className="sec res hist">
      <div className="lab">
        {m.history}
        {!history.length && <span className="none"> · {m.historyEmpty}</span>}
      </div>
      {(c.runningSince || !history.length) && <RoutineLine card={c} />}
      {!history.length && resultUrl && (
        <a className="btn sm result" href={resultUrl} target="_blank" rel="noreferrer">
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
              <li key={h.date}>
                <span className="d">{dayLabel(h.date, now)}</span>
                <span className="t">{text}</span>
                {url && (
                  <a href={url} target="_blank" rel="noreferrer" aria-label={m.viewResult} title={m.viewResult}>
                    <ExternalLink size={14} />
                  </a>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {(c.cadence || c.dueAt) && (
        <dl className="facts">
          {c.cadence && (
            <>
              <dt>{m.cadence}</dt>
              <dd>{c.cadence}</dd>
            </>
          )}
          <Due dueAt={c.dueAt} />
        </dl>
      )}
    </div>
  );
}

/** Stage, context, what it touches, agent: there when wanted, folded by default. */
function DetailsFold({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="sec fold">
      <button className="tg" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        {m.details}
      </button>
      {open && <div className="quiet">{children}</div>}
    </div>
  );
}
