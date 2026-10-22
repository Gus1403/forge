import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ExternalLink, FileCode2, FileText, Globe, Image, LoaderCircle, Maximize2, Monitor, Moon, PackageCheck, Pencil, RotateCcw } from 'lucide-react';
import { api, ApiError, linkHref } from '../api';
import { boardRoute, linkAttrs, type Link } from '../links';
import { absolute, agentLine, cardName, cx, dayLabel, dueLocal, humanTitle, modelTag, relative, signalOf, whyText, type Signal } from '../format';
import { m } from '../messages';
import { UploadBar, uploadError, type UploadProgress } from './UploadBar';
import { go, href, stored, useNow } from '../store';
import type { AgentOption, Board, Card, CardLink, InboxItem, KeyName, State } from '../types';
import { Ago } from './Ago';
import { SignalMark } from './Board';
import { GiveControl, makeActs, subjectFromCard, TeToca } from './TeToca';
import { RoutineLine } from './RoutineLine';
import { TerminalView } from './TerminalView';
import { CardMenu, Confirm } from './CardMenu';
import { NextButton, useCardNav } from './CardNav';
// Iteration 9: in the same bundle on purpose. A separate chunk imports the entry chunk by name, so a tab that outlived
// a deploy (or a renamed entry) would load the app twice or fail to load the chunk and go blank.
import Conversation from '../chat/Conversation';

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
  /** Iteration 9: what the server says it has on (absent on a server that does not say). */
  features?: State['features'];
  /** Iteration 10: Para ti (Siguiente walks it) and the boards (the ⋯ menu's columns). */
  inbox: InboxItem[];
  boards: Board[];
}

const FIT = 'forja.term.fit';
const FIT_HINT = 'forja.term.fit.hint';

export function OpenCard({ card: c, cards, agents, phone, compact, touch, backHref, toast, upsert, features, inbox, boards }: Props) {
  // Fit the remote window to this screen: the default on every device, remembered per device once changed.
  const [fit, setFit] = useState(() => stored.get(FIT) !== '0');
  const [hintOff, setHintOff] = useState(() => !!stored.get(FIT_HINT));
  const [openDetails, setOpenDetails] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  // Filled by the terminal in fit mode: tells the server the owner is at this screen.
  const claimRef = useRef<(() => void) | null>(null);
  // Iteration 7: opening a card is what "seen" means (its dot goes, unless a question or a customer waits).
  // Once per card: the view is keyed by the card id.
  const seenId = useRef<string | null>(null);
  const cardId = c?.id;
  // what the card said when it was opened stays in "Te toca" for this visit, though opening it cleared the dot
  const openedWithDot = useRef<boolean | null>(null);
  if (openedWithDot.current === null && c) openedWithDot.current = !!c.dot;
  // and what it had seen before this visit (the conversation's "Hasta aquí leíste")
  const seenAtOpen = useRef<string | null | undefined>(undefined);
  if (seenAtOpen.current === undefined && c) seenAtOpen.current = c.seenAt ?? null;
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
  const nav = useCardNav(cardId, inbox, backHref, toast);
  // the model the Conversación's chip shows (the next turn's): the header badge and the details show the same one
  const [chatModel, setChatModel] = useState<string | null>(null);
  // the file on its way to the session, and how to stop it (see `upload`)
  const [uploading, setUploading] = useState<UploadProgress | null>(null);
  const uploadStop = useRef(new AbortController());
  const uploadChain = useRef(Promise.resolve());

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
  const shown = chatModel && c.conversation && hasTerminal ? { ...c, model: chatModel } : c;
  const tag = modelTag(shown, agents);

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
  // A file dropped or pasted on the terminal: saved next to the session, its path typed in the pane. Files go one after
  // another; the bar over the terminal's foot shows the one going, and cancelling stops it and those waiting.
  const upload = (files: File[]) => {
    const stop = uploadStop.current;
    uploadChain.current = uploadChain.current.then(async () => {
      try {
        for (const file of files) {
          if (stop.signal.aborted) return;
          const name = file.name || 'archivo';
          setUploading({ name, sent: 0, total: file.size });
          await api.upload(c.id, file, { signal: stop.signal, onProgress: (sent, total) => setUploading({ name, sent, total }) });
          toast(m.uploaded);
          claimRef.current?.();
        }
      } catch (err) {
        if (stop.signal.aborted) return;
        const status = err instanceof ApiError ? err.status : 0;
        if (status !== 401) toast(uploadError(status));
      } finally {
        setUploading(null);
      }
    });
  };
  const cancelUpload = () => {
    uploadStop.current.abort();
    uploadStop.current = new AbortController();
  };

  const terminal = () => (
    <TerminalView key={`${c.sessionId ?? ''}:${fit ? 1 : 0}`} cardId={c.id} title={c.title} touch={touch} fitHeight={!phone} fit={fit} fontSize={phone ? 13 : 14} claimRef={claimRef} hint={hint} onHintOk={() => setHintOff(true)} onFiles={upload} overlay={uploading && <UploadBar progress={uploading} onCancel={cancelUpload} />} toast={toast} />
  );

  const resultUrl = c.resultUrl ? linkHref(c.id, c.resultUrl) : null;
  // The terminal on the left, everything attached to the session on the right (the question first).
  // In a narrow window and on the phone the right side folds into one row under the terminal.
  const wide = !phone && !compact;
  const questions = c.questions?.filter((q) => !q.old) ?? [];
  // Iteration 8: the card starts with what the owner must do ("Te toca"), the same block as in Para ti.
  // On the phone and in a narrow window it sits above the terminal; on a wide screen it heads the side panel.
  const ttTop = c.kind !== 'note' && (phone || (compact && hasTerminal));
  const delivered = deliveryState(c) === 'review';
  const board = boards.find((item) => item.id === c.board);
  const canArchiveDelivery = delivered && c.kind === 'session' && !!board && !board.customers && !board.routines && !!board.groups?.includes('archived');
  const tt =
    c.kind === 'note' ? null : (
      <TeToca
        subject={subjectFromCard(c, cardName(c), !!openedWithDot.current)}
        acts={makeActs(toast, upsert)}
        touch={touch}
        phone={phone}
        inCard
        noSay={!!c.conversation && hasTerminal}
        extra={canArchiveDelivery ? <ArchiveButton card={c} toast={toast} upsert={upsert} /> : undefined}
        onVisto={() => void nav.next()}
      />
    );
  const details = <Panel card={shown} cards={cards} agents={agents} patch={patch} toast={toast} upsert={upsert} features={features} />;
  const attached = (folded: boolean) => (
    <>
      {!ttTop && tt}
      <DeliveryBox card={c} toast={toast} upsert={upsert} />
      <LinksBox card={c} />
      {c.kind === 'routine' && <HistoryBox card={c} resultUrl={resultUrl} />}
      {folded ? <DetailsFold>{details}</DetailsFold> : <div className="sec quiet">{details}</div>}
    </>
  );
  // The header tag: bring the questions into view.
  const toQuestion = () => {
    requestAnimationFrame(() => rootRef.current?.querySelector<HTMLElement>('.tt')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  };

  return (
    <div className="open" ref={rootRef}>
      <Header backHref={backHref} title={c.customer?.name || c.title} human={c.customer ? '' : humanTitle(c)} signal={signalOf(c)} asleep={!!c.asleep} tag={phone ? '' : tag} onAsk={hasTerminal && questions.length ? toQuestion : undefined}>
        {hasTerminal && (
          <button className={cx('fitb', !phone && compact && 'ico')} title={fit ? m.fitOff : m.fitOn} aria-label={fit ? m.fitOff : m.fitOn} onClick={toggleFit}>
            {fit ? <Monitor size={17} /> : <Maximize2 size={17} />}
            {!phone && !compact && <span>{fit ? m.fitOff : m.fitOn}</span>}
          </button>
        )}
        <NextButton phone={phone} onClick={() => void nav.next()} />
        <CardMenu card={c} board={board} first={cards.find((x) => x.board === c.board && x.column === c.column)?.id ?? null} toast={toast} upsert={upsert} onDone={() => void nav.next()} />
      </Header>
      <div className={cx('ob', wide && c.kind !== 'note' && 'side', !phone && compact && hasTerminal && 'stack')}>
        <div className={cx('om', hasTerminal && 'live')}>
          {ttTop && <div className="ttop">{tt}</div>}
          {hasTerminal ? (
            <>
              {c.conversation ? (
                <Conversation card={c} terminal={terminal} touch={touch} seenAtOpen={seenAtOpen.current ?? null} models={agents.find((a) => a.id === c.agent)?.models ?? []} toast={toast} onModel={setChatModel} />
              ) : (
                terminal()
              )}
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
              {c.closedAt ? null : <GiveControl note={c} toast={toast} onDone={() => go(backHref)} />}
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
                <a className="btn p result" {...linkAttrs(resultUrl)}>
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
          <div className="odet">
            <button className="osum" aria-expanded={openDetails} onClick={() => setOpenDetails((d) => !d)}>
              <span className="l">
                <Summary card={c} tag={tag} />
              </span>
              <span className="more">{m.details}</span>
              {openDetails ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            </button>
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
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  features?: State['features'];
}

/** Details: what it works on, activity, context, what it touches, who asked, the agent. No stage: the board places the card. */
function Panel({ card: c, cards, agents, patch, toast, upsert, features }: PanelProps) {
  const line = agentLine(c, agents);
  const requester = c.requestedBy ? cards.find((x) => x.id === c.requestedBy) : undefined;
  const pct = typeof c.contextPct === 'number' ? Math.max(0, Math.min(100, Math.round(c.contextPct))) : null;
  // an agent that wrote "none" declared nothing
  const touches = c.touches.filter((t) => t && !/^(none|ninguno|-)$/i.test(t.trim()));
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
      {touches.length > 0 && (
        <>
          <div className="lab">{m.touches}</div>
          <div className="v files">
            {touches.map((t) => (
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
      <ConversationSwitch card={c} toast={toast} upsert={upsert} features={features} />
    </>
  );
}

/**
 * Iteration 9: the card's own Conversación switch (a Claude session; the server lets only the owner change it). A
 * server that says its general switch is off hides it; one that says nothing gets it, and its 409 is explained.
 */
function ConversationSwitch({ card: c, toast, upsert, features }: { card: Card; toast: (t: string) => void; upsert: (c: Card) => void; features?: State['features'] }) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  if (c.kind !== 'session' || c.agent !== 'claude' || (features?.conversation === false && !c.conversation)) return null;
  const on = !!c.conversation;
  const flip = async () => {
    setBusy(true);
    try {
      upsert(await api.setConversation(c.id, !on));
      setRefused(false);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      if (status === 401) return;
      if (status === 409) setRefused(true);
      else toast(status === 403 ? m.chat.switchForbidden : m.saveFailed);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="lab">{m.chat.switchLabel}</div>
      <div className="v convsw">
        <button role="switch" aria-checked={on} className={cx('sw', on && 'on')} disabled={busy} onClick={() => void flip()}>
          <i aria-hidden="true" />
          <span>{on ? m.chat.switchOn : m.chat.switchOff}</span>
        </button>
        {refused && <p className="small muted">{m.chat.switchUnavailable}</p>}
      </div>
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

/** The delivery when it is not the news any more: a previous one (the card went back to work) or the archived card. */
function DeliveryBox({ card: c, toast, upsert }: { card: Card; toast: (t: string) => void; upsert: (c: Card) => void }) {
  const [busy, setBusy] = useState(false);
  const state = deliveryState(c);
  if (state !== 'previous' && state !== 'closed') return null;
  const d = c.delivery;
  const open = d?.result ? linkHref(c.id, d.result) : null;
  const reopen = async () => {
    setBusy(true);
    try {
      upsert(await api.reopen(c.id));
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(m.actionFailed);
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
          <a className="btn sm" {...linkAttrs(open)}>
            {m.openDelivery}
            <ExternalLink size={13} />
          </a>
        )}
        {state === 'closed' && (
          <button className="btn sm" disabled={busy} onClick={() => void reopen()}>
            <RotateCcw size={14} />
            {m.reopen}
          </button>
        )}
      </div>
    </div>
  );
}

/** Archivar a finished delivery from the "Te toca" block. */
function ArchiveButton({ card: c, toast, upsert }: { card: Card; toast: (t: string) => void; upsert: (c: Card) => void }) {
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const archive = async (force: boolean) => {
    setBusy(true);
    try { upsert(await api.close(c, force)); }
    catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.reason === 'working' && !force) setConfirm(true);
      else if (!(err instanceof ApiError && err.status === 401)) toast(m.actionFailed);
    }
    finally { setBusy(false); }
  };
  return (
    <>
      <button
        className="btn sm"
        disabled={busy}
        onClick={() => c.workActive ? setConfirm(true) : void archive(false)}
      >
        {m.archive}
      </button>
      {confirm && <Confirm title={m.confirmEnd(cardName(c))} body={m.confirmEndBody} action={m.archive} onCancel={() => setConfirm(false)} onConfirm={() => { setConfirm(false); void archive(true); }} />}
    </>
  );
}

const absoluteDay = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '' : new Date(t).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' }).replace('.', '');
};

const LINKS_SHOWN = 5;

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

function LinksBox({ card: c }: { card: Card }) {
  const [all, setAll] = useState(false);
  const links = (c.links ?? [])
    .flatMap((l) => {
      const link = linkHref(c.id, l.url);
      return link ? [{ ...l, link }] : [];
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (!links.length) return null;
  const shown = all ? links : links.slice(0, LINKS_SHOWN);
  return (
    <div className="sec links">
      <div className="lab">{m.links}</div>
      <ul>
        {shown.map((l: CardLink & { link: Link }) => {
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
function HistoryBox({ card: c, resultUrl }: { card: Card; resultUrl: Link | null }) {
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
              <li key={h.date}>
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
