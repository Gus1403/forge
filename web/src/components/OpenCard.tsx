import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronUp, ExternalLink, Maximize2, Monitor, Pencil, TriangleAlert } from 'lucide-react';
import { api, ApiError } from '../api';
import { absolute, agentLine, cx, dueLocal, hasLiveSession, humanTitle, isStalled, modelTag, routineTone, safeUrl, stateWord } from '../format';
import { m } from '../messages';
import { go, href, stored, useNow } from '../store';
import type { AgentOption, Board, Card, KeyName } from '../types';
import { Ago } from './Ago';
import { Composer } from './Composer';
import { RoutineLine } from './RoutineLine';
import { TerminalView } from './TerminalView';

interface Props {
  card: Card | undefined;
  cards: Card[];
  boards: Board[];
  agents: AgentOption[];
  phone: boolean;
  /** A desktop window too narrow for the side panel next to a terminal: it folds into the summary row. */
  compact: boolean;
  touch: boolean;
  backHref: string;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  onMove: (id: string, column: number) => void;
}

const FIT = 'forja.term.fit';
const FIT_HINT = 'forja.term.fit.hint';

export function OpenCard({ card: c, cards, boards, agents, phone, compact, touch, backHref, toast, upsert, onMove }: Props) {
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

  const hasTerminal = !!c && c.kind !== 'note' && !!c.session;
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
  const board = boards.find((b) => b.id === c.board);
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

  const resultUrl = safeUrl(c.resultUrl);
  // With a terminal: the terminal and its composer on the left, everything attached to the session
  // on the right (most urgent first). In a narrow window and on the phone the right side folds
  // into one row under the composer.
  const wide = !phone && !compact;
  const asking = !!c.question || answered !== null;
  const question = asking ? <QuestionBox card={c} answered={answered} toast={toast} upsert={upsert} onAnswered={onAnswered} /> : null;
  const details = <Panel card={c} cards={cards} board={board} agents={agents} patch={patch} onMove={onMove} />;
  const attached = (
    <>
      {question}
      {(routineTone(c) || resultUrl) && (
        <div className="sec res">
          <div className="lab">{m.result}</div>
          <RoutineLine card={c} />
          {resultUrl && (
            <a className="btn sm result" href={resultUrl} target="_blank" rel="noreferrer">
              {m.todayResult}
              <ExternalLink size={14} />
            </a>
          )}
          {/* a routine that lives in this session: what it is, next to how its last run went */}
          {routineTone(c) && (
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
      )}
      <div className="sec quiet">{details}</div>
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

  return (
    <div className="open" ref={rootRef}>
      <Header backHref={backHref} title={c.title} human={humanTitle(c)} need={routineTone(c) ? (`r-${routineTone(c)}` as const) : c.need} tag={phone ? '' : tag} onAsk={hasTerminal && c.question ? toQuestion : undefined}>
        {hasTerminal && (
          <button className={cx('fitb', !phone && compact && 'ico')} title={fit ? m.fitOff : m.fitOn} aria-label={fit ? m.fitOff : m.fitOn} onClick={toggleFit}>
            {fit ? <Monitor size={17} /> : <Maximize2 size={17} />}
            {!phone && !compact && <span>{fit ? m.fitOff : m.fitOn}</span>}
          </button>
        )}
      </Header>
      <div className={cx('ob', hasTerminal && wide && 'side', !phone && compact && hasTerminal && 'stack')}>
        <div className={cx('om', hasTerminal && 'live')}>
          {!hasTerminal && question}
          {hasTerminal ? (
            <>
              <TerminalView key={`${c.sessionId ?? ''}:${fit ? 1 : 0}`} cardId={c.id} title={c.title} touch={touch} fitHeight={!phone} fit={fit} fontSize={phone ? 13 : 14} claimRef={claimRef} hint={hint} onHintOk={() => setHintOff(true)} />
              <div className="dock">
                {phone && (
                  <div className="keys" role="group" aria-label={m.terminalKeys}>
                    {m.keys.map(([label, key, name]) => (
                      <button key={key} aria-label={name} onClick={() => void sendKey(key)}>
                        {label}
                      </button>
                    ))}
                  </div>
                )}
                <Composer cardId={c.id} title={humanTitle(c) || c.title} touch={touch} toast={toast} onFocus={() => claimRef.current?.()} />
              </div>
            </>
          ) : c.kind === 'note' ? (
            <div className="note">
              <span className="tag">{m.notStarted}</span>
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
                {board && (
                  <>
                    <dt>{m.status}</dt>
                    <dd>{board.columns[c.column]}</dd>
                  </>
                )}
                {routineTone(c) ? (
                  <Due dueAt={c.dueAt} />
                ) : (
                  <>
                    <dt>{m.routineLast}</dt>
                    <dd>{c.lastRunAt ? <Ago at={c.lastRunAt} /> : m.routineNever}</dd>
                  </>
                )}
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
              <p className="muted">{c.agentState === 'gone' ? m.sessionEnded : m.noSession}</p>
              {c.needReason && <p className={cx('small', c.need && `why-${c.need}`)}>{c.needReason}</p>}
            </div>
          )}
        </div>
        {!hasTerminal ? (
          <aside className="oi">{details}</aside>
        ) : wide ? (
          <aside className="oi rich">{attached}</aside>
        ) : (
          <div className={cx('odet', c.question && 'asks')}>
            {/* the answer just given stays for a moment where the question was */}
            {!c.question && answered !== null && !openDetails && question}
            {c.question ? (
              <AskRow card={c} open={openDetails} onToggle={() => setOpenDetails((d) => !d)} toast={toast} upsert={upsert} onAnswered={onAnswered} />
            ) : (
              <button className="osum" aria-expanded={openDetails} onClick={() => setOpenDetails((d) => !d)}>
                <span className="l">
                  <Summary card={c} tag={tag} />
                </span>
                <span className="more">{m.details}</span>
                {openDetails ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </button>
            )}
            {openDetails && <aside className="oi rich">{attached}</aside>}
          </div>
        )}
      </div>
    </div>
  );
}

/** "Trabajando · hace 2 min · Opus 5.5": the whole side panel in one line. */
function Summary({ card: c, tag }: { card: Card; tag: string }) {
  const word = stateWord(c);
  const parts: React.ReactNode[] = [];
  if (isStalled(c)) parts.push(<span className="stalled">{m.stalled(c.stalledMinutes!)}</span>);
  else {
    if (word) parts.push(word);
    if (hasLiveSession(c) && c.activityAt) parts.push(<Ago at={c.activityAt} />);
  }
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

function Header({ backHref, title, human, need, tag, onAsk, children }: { backHref: string; title: string; human?: string; need?: Card['need'] | `r-${string}`; tag?: string; onAsk?: () => void; children?: React.ReactNode }) {
  return (
    <div className="oh">
      <a className="back" href={backHref} title={m.back} aria-label={m.back}>
        <ChevronLeft size={20} />
      </a>
      {title && <span className={cx('dot', need)} />}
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
  board: Board | undefined;
  agents: AgentOption[];
  patch: (body: Parameters<typeof api.patchCard>[1]) => Promise<void>;
  onMove: (id: string, column: number) => void;
}

function Panel({ card: c, cards, board, agents, patch, onMove }: PanelProps) {
  const line = agentLine(c, agents);
  const requester = c.requestedBy ? cards.find((x) => x.id === c.requestedBy) : undefined;
  const pct = typeof c.contextPct === 'number' ? Math.max(0, Math.min(100, Math.round(c.contextPct))) : null;
  const status = c.need ? c.needReason || m.need[c.need] : isStalled(c) ? m.stalled(c.stalledMinutes!) : '';
  return (
    <>
      {status && (
        <>
          <div className="lab">{m.status}</div>
          <div className={cx('v', c.need ? `why-${c.need}` : 'why-stalled')}>{status}</div>
        </>
      )}
      {c.kind !== 'note' && (
        <>
          <div className="lab">{m.worksOn}</div>
          <div className="v">
            <Editable value={c.work} label={m.worksOn} placeholder={m.worksOnEmpty} onSave={(work) => patch({ work })} />
            {!c.work && c.summary && <div className="last">{m.lastTask(c.summary)}</div>}
          </div>
        </>
      )}
      {board && (
        <>
          <div className="lab">{m.stage}</div>
          <div className="v">
            <select className="sel" value={c.column} aria-label={m.stage} onChange={(e) => onMove(c.id, Number(e.target.value))}>
              {board.columns.map((name, i) => (
                <option key={i} value={i}>
                  {name}
                </option>
              ))}
            </select>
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
              const inner = (
                <>
                  <TriangleAlert size={11} />
                  {t}
                </>
              );
              return other ? (
                <a key={t} className="tag x" href={href.card(other.id)}>
                  {inner}
                </a>
              ) : (
                <span key={t} className="tag x">
                  {inner}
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
