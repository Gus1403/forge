// Forge: one thread in the main area. Its header (the name, one status sentence, chips only when there is something:
// pending approved work, files and links, notes, the routine's history, a delivery or a result; Conversación /
// Terminal; ⋯), the session's own view (SessionView), and the card's open question pinned above the composer with Sí /
// No (what is written in the composer then answers it). Opening a thread is what "seen" means.
import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ExternalLink, FileText, Gauge, History, ListChecks, Maximize2, Monitor, StickyNote } from 'lucide-react';
import { api, ApiError, linkHref } from '../api';
import { linkAttrs } from '../links';
import { agentLabel, backAt, cardName, cx, modelName, statusOf, statusSentence } from '../format';
import { m } from '../messages';
import { docs, href, isHiddenQuestion, rename, stored, useDoc, useHiddenVersion, useNow, useRenaming } from '../store';
import type { AgentOption, Board, Card, KeyName, Question } from '../types';
import { useConvTab } from '../chat/Conversation';
import { taskName } from '../chat/Controls';
import { answerable, Context, makeActs, resultOf, SayBox, subjectFromCard, Thinking, Thread as Entries, type Acts, type Subject } from './TeToca';
import { CardMenu } from './CardMenu';
import { Glyph } from './Glyph';
import { RenameBox } from './Sidebar';
import { RoutineLine } from './RoutineLine';
import { hasSessionView, noSessionText, SessionView, WhyLine } from './SessionView';
import { TerminalView } from './TerminalView';
import { UploadBar, uploadError, type UploadProgress } from './UploadBar';
import { runningOf, useCardTasks } from './tasks';
import { askSwitch, switchReason, useSwitching } from './harness';

interface Props {
  card: Card;
  cards: Card[];
  agents: AgentOption[];
  boards: Board[];
  phone: boolean;
  touch: boolean;
  toast: (text: string) => void;
  upsert: (card: Card) => void;
  /** After Archivar or Borrar of this thread. */
  onGone: () => void;
}

const FIT = 'forja.term.fit';
const FIT_HINT = 'forja.term.fit.hint';

export function Thread({ card: c, cards, agents, boards, phone, touch, toast, upsert, onGone }: Props) {
  useHiddenVersion();
  const now = useNow();
  const acts = useRef<Acts>(makeActs(toast, upsert)).current;
  // Iteration 7: opening a thread is what "seen" means (its dot goes, unless a question or a customer waits); something
  // new while the owner looks at it is seen too.
  const seenAtOpen = useRef<string | null | undefined>(undefined);
  if (seenAtOpen.current === undefined) seenAtOpen.current = c.seenAt ?? null;
  // one /seen per open, and one more each time something new arrives while it is open (its dot comes back, or its turn
  // moves on with the dot still there); opening a thread with a dot is one request, not two
  const dot = !!c.dot;
  const posted = useRef<{ id: string; dot: boolean; since: string | null } | null>(null);
  useEffect(() => {
    const was = posted.current;
    const since = c.since ?? null;
    posted.current = { id: c.id, dot, since };
    const opened = was?.id !== c.id;
    const news = !opened && dot && (!was.dot || was.since !== since) && document.visibilityState === 'visible';
    if (opened || news) void api.seen(c.id).catch(() => undefined);
  }, [c.id, dot, c.since]);

  const [tab, setTab] = useConvTab(c.id);
  const conv = !!c.conversation;
  const live = !!c.session;
  const view = hasSessionView(c);
  const termShown = live && (!conv || tab === 'term');
  // Fit the remote window to this screen: the default on every device, remembered per device once changed.
  const [fit, setFit] = useState(() => stored.get(FIT) !== '0');
  const [hintOff, setHintOff] = useState(() => !!stored.get(FIT_HINT));
  const hint = fit && live && !hintOff;
  useEffect(() => {
    if (hint) stored.set(FIT_HINT, '1');
  }, [hint]);
  const claimRef = useRef<(() => void) | null>(null);
  const [uploading, setUploading] = useState<UploadProgress | null>(null);
  const uploadStop = useRef(new AbortController());
  const uploadChain = useRef(Promise.resolve());
  // A file dropped or pasted on the terminal: saved next to the session, its path typed in the pane, one after another.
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
  const terminal = (hidden = false) => (
    <TerminalView key={`${c.sessionId ?? ''}:${fit ? 1 : 0}`} hidden={hidden} cardId={c.id} title={c.title} touch={touch} fitHeight={!phone} fit={fit} fontSize={phone ? 13 : 14} claimRef={claimRef} hint={hint} onHintOk={() => setHintOff(true)} onFiles={upload} overlay={uploading && <UploadBar progress={uploading} onCancel={cancelUpload} />} toast={toast} />
  );
  const sendKey = async (key: KeyName) => {
    try {
      await api.key(c.id, key);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(m.keyFailed);
    }
  };

  // the open question pinned above the composer: the card's own, then what the cards it asked for ask, then old ones
  const queue = pinnedQueue(c, cards);
  const [pinAt, setPinAt] = useState(0);
  const cur = queue.length ? queue[Math.min(pinAt, queue.length - 1)] : null;
  const canAnswer = cur && !cur.q.answerPending && answerable(cur.subject, cur.q) ? (text: string) => acts.answer(cur.subject, cur.q, text) : null;
  // what is written answers the pinned question, unless the owner chose to write to the session without answering it
  // (the question stays open and pinned); a new pinned question starts again in answer mode
  const [free, setFree] = useState(false);
  const curId = cur?.q.id ?? null;
  useEffect(() => setFree(false), [curId, c.id]);
  const answerWith = free ? null : canAnswer;
  const name = cardName(c);
  const placeholder = !canAnswer ? undefined : free ? m.writeTo(name) : m.forge.answerPlaceholder;
  const pinned = cur ? <Pinned item={cur} index={Math.min(pinAt, queue.length - 1)} total={queue.length} acts={acts} composer={!!canAnswer && (conv || !!c.canMessage)} free={free} onFree={setFree} onNext={() => setPinAt((i) => (i + 1) % queue.length)} /> : null;

  const tasks = useCardTasks(c.id);
  const running = runningOf(tasks);
  // Increment 5: while it switches agents the thread says so; its header names the agent and model it runs on now
  const switching = useSwitching(c.id);
  const status = switching ? 'work' : statusOf(c, isHiddenQuestion);
  const sentence = switching ? m.forge.harness.switching(switching.label) : statusSentence(c, status, { count: running.length, first: running[0] ? taskName(running[0]).toLowerCase() : null }, now);
  const runsOn = c.kind !== 'note' && c.agent ? [agentLabel(c.agent, agents), modelName(c.model)].filter(Boolean).join(' · ') : '';
  const wall = <LimitWall card={c} agents={agents} />;
  const board = boards.find((b) => b.id === c.board);
  const renaming = useRenaming(c.id, 'head');
  const result = resultOf(c);
  const resultLink = result ? linkHref(c.id, result) : null;
  const links = (c.links ?? []).filter((l) => linkHref(c.id, l.url));
  const doc = useDoc();
  const openDoc = (kind: 'links' | 'pending' | 'notes' | 'history', title: string) => (doc?.kind === kind && doc.cardId === c.id ? docs.close() : docs.open({ kind, cardId: c.id, title }));
  const chip = (kind: 'links' | 'pending' | 'notes' | 'history', icon: React.ReactNode, text: string, title: string) => (
    <button className={cx('chipb', doc?.kind === kind && doc.cardId === c.id && 'on')} data-chip={kind} aria-expanded={doc?.kind === kind && doc.cardId === c.id} onClick={() => openDoc(kind, title)}>
      {icon}
      {text}
    </button>
  );

  return (
    <div className={cx('thread', termShown && 'on-term')} data-card={c.id}>
      <div className="oh thead" data-id={c.id}>
        {phone && (
          <a className="ib back" href={href.home} title={m.back} aria-label={m.back}>
            <ChevronLeft size={20} />
          </a>
        )}
        <div className="tt">
          {renaming ? (
            <RenameBox card={c} toast={toast} upsert={upsert} className="h1" />
          ) : (
            <h1 title={name} onDoubleClick={() => rename.start(c.id, 'head')}>
              {name}
            </h1>
          )}
          <div className="st" role="status">
            <Glyph status={status} />
            <span className="sen">{sentence}</span>
            {runsOn && <span className="ag">{runsOn}</span>}
          </div>
        </div>
        <div className="hchips">
          {!!c.pending?.length && chip('pending', <ListChecks size={14} aria-hidden="true" />, m.forge.pending(c.pending.length), m.forge.pendingTitle(c.pending.length))}
          {links.length > 0 && chip('links', <FileText size={14} aria-hidden="true" />, String(links.length), m.forge.linksTitle)}
          {!!c.lines?.length && chip('notes', <StickyNote size={14} aria-hidden="true" />, m.forge.notes(c.lines.length), m.forge.notesTitle)}
          {c.kind === 'routine' && chip('history', <History size={14} aria-hidden="true" />, m.forge.history, m.forge.historyTitle)}
          {resultLink && (
            <a className="chipb p" data-chip="result" {...linkAttrs(resultLink)}>
              {c.kind === 'routine' ? m.viewResult : m.openDelivery}
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          )}
        </div>
        {conv && view && (
          <div className="tabs" role="tablist" aria-label={m.chat.views}>
            <button role="tab" aria-selected={tab === 'chat'} className={cx(tab === 'chat' && 'on')} onClick={() => setTab('chat')}>
              {m.chat.tabChat}
            </button>
            <button role="tab" aria-selected={tab === 'term'} className={cx(tab === 'term' && 'on')} onClick={() => setTab('term')}>
              {m.chat.tabTerminal}
            </button>
          </div>
        )}
        {termShown && (
          <button
            className="ib fitb"
            title={fit ? m.fitOff : m.fitOn}
            aria-label={fit ? m.fitOff : m.fitOn}
            onClick={() => {
              stored.set(FIT, fit ? '0' : '1');
              setFit(!fit);
              if (fit) setHintOff(true);
            }}
          >
            {fit ? <Monitor size={16} /> : <Maximize2 size={16} />}
          </button>
        )}
        <CardMenu card={c} board={board} toast={toast} upsert={upsert} onDone={onGone} facts={{ agents, cards }} where="head" />
      </div>
      <div className="tbody">
        {view ? (
          <>
            <SessionView
              card={c}
              terminal={terminal}
              touch={touch}
              seenAtOpen={seenAtOpen.current ?? null}
              models={agents.find((a) => a.id === c.agent)?.models ?? []}
              toast={toast}
              upsert={upsert}
              bottom={
                conv ? (
                  <>
                    {wall}
                    {pinned}
                  </>
                ) : undefined
              }
              agents={agents}
              answerWith={conv ? answerWith : undefined}
              placeholder={conv ? placeholder : undefined}
            />
            {phone && termShown && (
              <div className="dock">
                <div className="keys" role="group" aria-label={m.terminalKeys}>
                  {m.keys.map(([label, key, kname]) => (
                    <button key={key} aria-label={kname} onClick={() => void sendKey(key)}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        ) : c.kind === 'routine' ? (
          <RoutineView card={c} />
        ) : (
          <div className="note">
            <p className="muted">{noSessionText(c)}</p>
            <WhyLine card={c} />
          </div>
        )}
      </div>
      {!conv && (
        <Bottom
          card={c}
          pinned={
            c.limit || pinned ? (
              <>
                {wall}
                {pinned}
              </>
            ) : null
          }
          acts={acts}
          touch={touch}
          answerWith={answerWith}
          placeholder={placeholder}
        />
      )}
    </div>
  );
}

/** A thread without a conversation: the pinned question, the last words exchanged about it, and a box to write. */
function Bottom({ card: c, pinned, acts, touch, answerWith, placeholder }: { card: Card; pinned: React.ReactNode; acts: Acts; touch: boolean; answerWith: ((text: string) => Promise<boolean>) | null; placeholder?: string }) {
  const s = subjectFromCard(c, cardName(c));
  if (!pinned && !c.canMessage && !s.thread.length && !s.awaitingReply) return null;
  return (
    <div className="tbot">
      <div className="cwrap">
        {pinned}
        {(s.thread.length > 0 || s.awaitingReply) && (
          <div className="ttc">
            <Entries entries={s.thread} />
            {s.awaitingReply && <Thinking />}
          </div>
        )}
        {c.canMessage && <SayBox name={s.name} touch={touch} placeholder={placeholder} onSend={(text) => (answerWith ? answerWith(text) : acts.message(s, text))} />}
      </div>
    </div>
  );
}

/**
 * Increment 5: the agent stopped at its usage limit (read from its screen, never stored quota state). One calm line and
 * "Continuar con <the other agent>" (its first model), which asks once like any switch. Nothing switches by itself.
 */
function LimitWall({ card: c, agents }: { card: Card; agents: AgentOption[] }) {
  const now = useNow();
  const switching = useSwitching(c.id);
  const lim = c.limit;
  if (!lim) return null;
  const target = c.harness?.targets[0];
  const when = lim.resetsAt ? backAt(lim.resetsAt, now) : '';
  const can = !!c.harness?.canSwitch && !switching;
  return (
    <div className="lim" role="status" data-limit={lim.agent}>
      <Gauge size={16} aria-hidden="true" />
      <p>
        {m.forge.harness.limit(agentLabel(lim.agent, agents))}
        {when && <span className="when"> · {m.forge.harness.back(when)}</span>}
      </p>
      {target && (
        <button
          className="b p"
          data-continue={target.agent}
          disabled={!can}
          title={can ? undefined : switchReason(c.harness?.reason)}
          onClick={(e) => askSwitch(c, { agent: target.agent, label: target.label, model: target.models[0] }, e.currentTarget)}
        >
          {m.forge.harness.continueWith(target.label)}
        </button>
      )}
    </div>
  );
}

/** A routine without a live session: what it is, its last run and today's result. */
function RoutineView({ card: c }: { card: Card }) {
  const resultUrl = c.resultUrl ? linkHref(c.id, c.resultUrl) : null;
  return (
    <div className="note routine">
      <h2>{cardName(c)}</h2>
      <RoutineLine card={c} />
      {c.work && <p>{c.work}</p>}
      {resultUrl ? (
        <a className="btn p result" {...linkAttrs(resultUrl)}>
          {m.todayResult}
          <ExternalLink size={15} />
        </a>
      ) : (
        <p className="muted small">{m.noResult}</p>
      )}
    </div>
  );
}

interface PinItem {
  q: Question;
  subject: Subject;
  /** "Necesita tu decisión", "Pregunta de <card> para esta tarea" or "Pregunta antigua". */
  label: string;
}

/** What waits for the owner's answer on this thread, in the order it is pinned. */
function pinnedQueue(c: Card, cards: Card[]): PinItem[] {
  if (c.closedAt) return [];
  const own = subjectFromCard(c, cardName(c));
  const open = own.questions.filter((q) => !q.old);
  const old = own.questions.filter((q) => q.old);
  const waiting = (c.waiting ?? []).filter((q) => !isHiddenQuestion(q.id)).flatMap((q) => {
    const asker = cards.find((x) => x.id === q.cardId);
    return asker ? [{ q, subject: subjectFromCard(asker, cardName(asker)), label: m.forge.askedFor(cardName(asker)) }] : [];
  });
  return [...open.map((q) => ({ q, subject: own, label: m.forge.needsYou })), ...waiting, ...old.map((q) => ({ q, subject: own, label: m.forge.oldQuestion }))];
}

/** The question pinned above the composer: what it asks, the recommendation, Sí / No (a page opens in the panel). */
function Pinned({ item, index, total, acts, composer, free, onFree, onNext }: { item: PinItem; index: number; total: number; acts: Acts; composer: boolean; free: boolean; onFree: (free: boolean) => void; onNext: () => void }) {
  const { q, subject } = item;
  const yesNo = !q.page && !q.answerPending && answerable(subject, q);
  return (
    <div className={cx('qp', q.old && 'old')} data-q={q.id} role="region" aria-label={item.label}>
      <div className="lbl">
        <span>
          {item.label}
          {total > 1 && ` · ${m.forge.ofN(index + 1, total)}`}
        </span>
        {total > 1 && (
          <button className="linkb" onClick={onNext}>
            {m.next}
          </button>
        )}
      </div>
      {q.label && q.label !== q.text && <p className="ql">{q.label}</p>}
      <p className="qt">{q.text}</p>
      {q.recommendation && (
        <p className="rec">
          <b>{m.recommends}</b> {q.recommendation}
        </p>
      )}
      {q.context && <Context text={q.context} />}
      {q.answerPending ? (
        <p className="small muted">{m.answerSending}</p>
      ) : (
        <div className="btns">
          {yesNo && (
            <>
              <button className="b p yn" onClick={() => void acts.answer(subject, q, m.yes, true)}>
                {m.yes}
              </button>
              <button className="b yn" onClick={() => void acts.answer(subject, q, m.no)}>
                {m.no}
              </button>
            </>
          )}
          {q.page && (
            <button className="b p" data-page={q.id} onClick={() => docs.open({ kind: 'page', cardId: subject.cardId, questionId: q.id, title: m.pageFor })}>
              <FileText size={14} aria-hidden="true" />
              {m.viewPage}
            </button>
          )}
          {composer && !free && <span className="or">{m.forge.orWrite}</span>}
          {composer && (
            <button className="linkb mode" data-mode={free ? 'answer' : 'message'} onClick={() => onFree(!free)}>
              {free ? m.forge.backToAnswer : m.forge.writeFree}
            </button>
          )}
          <span className="sp" />
          <button className="b quiet" onClick={() => void acts.dismiss(subject, q)}>
            {m.notApplicable}
          </button>
        </div>
      )}
    </div>
  );
}
