// Forge: one thread in the main area. Its header is its name with its glyph (round 4): one chip only for a delivery or
// result, else a stored page; Conversación / Terminal; its menu, from its title on a desk and a ⋯ on a phone. Then
// the session's own view (SessionView), and the card's open question pinned above the composer with Sí / No (what is
// written in the composer then answers it). Opening a thread is what "seen" means.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, CircleHelp, ExternalLink, FileText, Gauge, X } from 'lucide-react';
import { api, ApiError, linkHref } from '../api';
import { linkAttrs, linkLabel } from '../links';
import { agentLabel, backAt, cardName, cx, openQuestions, sideJob, statusOf, statusReason, waitLine, type ThreadStatus } from '../format';
import { m } from '../messages';
import { docs, href, isHiddenQuestion, openedFromInbox, rename, stored, useHiddenVersion, useNow, useRenaming } from '../store';
import type { AgentOption, Board, Card, KeyName, Question } from '../types';
import { useConvTab } from '../chat/Conversation';
import { QuestionCard, type Toast } from './QuestionCard';
import { answerable, makeActs, resultOf, SayBox, subjectFromCard, Thinking, Thread as Entries, type Acts, type Subject } from './TeToca';
import { CardMenu } from './CardMenu';
import { CrossFade, Glyph } from './Glyph';
import { RenameBox } from './Sidebar';
import { RoutineLine } from './RoutineLine';
import { hasSessionView, noSessionText, SessionView, showsConversation, WhyLine } from './SessionView';
import { TerminalView } from './TerminalView';
import { UploadBar, uploadError, type UploadProgress } from './UploadBar';
import { askSwitch, useSwitching } from './harness';
import { forgetPatch, leftUnread, useMoves, withPatch } from './actions';
import { hostOf } from '../hosts';
import { HostLabel, MovedNotice, movingText } from './Hosts';
import { useMoving } from './move';

interface Props {
  card: Card;
  cards: Card[];
  agents: AgentOption[];
  boards: Board[];
  phone: boolean;
  touch: boolean;
  toast: Toast;
  upsert: (card: Card) => void;
  /** The server's conversation feature (state.features.conversation; absent counts as on). */
  conversations?: boolean;
}


export function Thread({ card: c, cards, agents, boards, phone, touch, toast, upsert, conversations = true }: Props) {
  useHiddenVersion();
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
    // (one he marked unread while it was open stays unread until he opens it again)
    if (opened) {
      leftUnread.delete(c.id);
      forgetPatch(c.id, 'dot', 'markedUnread');
    }
    if (opened || (news && !leftUnread.has(c.id))) void api.seen(c.id).catch(() => undefined);
  }, [c.id, dot, c.since]);

  const [tab, setTab] = useConvTab(c.id);
  const conv = showsConversation(c, conversations);
  const live = !!c.session;
  // a protocol session (docs/ref-api.md "Protocol sessions") has no terminal to type into: its read-only log instead
  const protocol = c.transport === 'protocol';
  const view = hasSessionView(c);
  const termShown = live && (!conv || tab === 'term');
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
    <TerminalView key={c.sessionId ?? ''} hidden={hidden} cardId={c.id} title={c.title} touch={touch} fontSize={phone ? 13 : 14} claimRef={claimRef} onFiles={upload} overlay={uploading && <UploadBar progress={uploading} onCancel={cancelUpload} />} toast={toast} />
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
  // the question card has its own answer box (contract §5): the composer always writes to the session, so a message
  // never answers the question and the question stays open and pinned. Skip on the only question folds the card.
  const [folded, setFolded] = useState<string | null>(null);
  // his own rename shows at once and stays (never a cross-fade, never the old name in between): the pending patch
  useMoves();
  const named = withPatch(c);
  const name = cardName(named);
  // the 10 points, 5: S, N and Esc answer it on a desk while the Conversación shows (its keys on the buttons)
  const keys = !touch && (!conv || tab === 'chat');
  const pinned = cur ? (
    <Pinned
      item={cur}
      index={Math.min(pinAt, queue.length - 1)}
      total={queue.length}
      acts={acts}
      toast={toast}
      touch={touch}
      folded={folded === cur.q.id}
      onFold={(on) => setFolded(on ? cur.q.id : null)}
      onNext={() => setPinAt((i) => (i + 1) % queue.length)}
      keys={keys}
    />
  ) : null;
  // the same questions on the Terminal tab (owner 2026-11-13: "why can't I see on the right the questions the session
  // has?"): a card beside the terminal when THIS PANE is wide, under it below that, above the key row on a phone. The
  // pane, not the window (owner 2026-11-14): with the page panel open (or the sidebar) a wide window still leaves a
  // narrow pane, and a column there only took the terminal's width
  const bodyRef = useRef<HTMLDivElement>(null);
  const wide = usePaneWide(bodyRef, SIDE_CARD_MIN) && !phone;
  const fromInbox = useRef<boolean | null>(null);
  if (fromInbox.current === null) fromInbox.current = openedFromInbox.delete(c.id);
  const newer = queue.some((x) => !seenAtOpen.current || Date.parse(x.q.askedAt) > Date.parse(seenAtOpen.current));
  const termQ =
    conv && tab === 'term' && cur ? (
      <TermQuestion
        cardId={c.id}
        item={cur}
        index={Math.min(pinAt, queue.length - 1)}
        total={queue.length}
        acts={acts}
        toast={toast}
        touch={touch}
        side={wide}
        openByDefault={!phone && (fromInbox.current || newer)}
        onPrev={() => setPinAt((i) => (Math.min(i, queue.length - 1) - 1 + queue.length) % queue.length)}
        onNext={() => setPinAt((i) => (Math.min(i, queue.length - 1) + 1) % queue.length)}
      />
    ) : null;

  // Increment 5: while it switches agents the thread says so (the only words beside its name)
  const switching = useSwitching(c.id, c);
  // moving to another machine: the same words beside its name, with the step it is in
  const moving = useMoving(c.id);
  const status = switching || moving ? 'work' : statusOf(named, isHiddenQuestion);
  const wall = c.movedTo ? <MovedNotice card={c} /> : <LimitWall card={c} agents={agents} />;
  const board = boards.find((b) => b.id === c.board);
  const renaming = useRenaming(c.id, 'head');
  const result = resultOf(c);
  const resultLink = result ? linkHref(c, result) : null;
  // Forge round 4: the header is the name; one chip only for a delivery or result, else for a stored page
  const pageQ = !resultLink ? openQuestions(c, isHiddenQuestion).find((q) => q.page) : undefined;

  return (
    <div className={cx('thread', termShown && 'on-term')} data-card={c.id}>
      <div className="oh thead" data-id={c.id}>
        {phone && (
          <a className="ib back" href={href.home} title={m.back} aria-label={m.back}>
            <ChevronLeft size={20} />
          </a>
        )}
        <HeadMark card={named} status={status} touch={touch} toast={toast} />
        <div className="tt">
          {renaming ? (
            <RenameBox card={c} toast={toast} upsert={upsert} className="h1" />
          ) : phone || c.kind === 'note' ? (
            <CrossFade as="h1" title={name} text={name} fade={named.nameSource === 'auto'} onDoubleClick={() => rename.start(c.id, 'head')} />
          ) : (
            <CardMenu card={named} board={board} toast={toast} upsert={upsert} facts={{ agents, cards }} where="head" title={<CrossFade as="h1" title={name} text={name} fade={named.nameSource === 'auto'} />} />
          )}
        </div>
        {/* (while it moves, the words beside it already name the machines) */}
        {c.kind !== 'note' && !moving && <HostLabel host={hostOf(c)} />}
        {moving ? (
          <span className="sw hst" role="status" data-step={moving.step} title={movingText(moving)}>
            {movingText(moving)}
          </span>
        ) : switching ? (
          // (it gives way to the name on a narrow screen, like the other status words beside it)
          <span className="sw hst" role="status" data-phase={switching.phase ?? undefined} title={[m.forge.harness.switching(switching.label), switching.phase ? m.forge.harness.phases[switching.phase] : ''].filter(Boolean).join(' · ')}>
            {[m.forge.harness.switching(switching.label), switching.phase ? m.forge.harness.phases[switching.phase] : ''].filter(Boolean).join(' · ')}
          </span>
        ) : (
          (status === 'wait' || (status === 'work' && !!sideJob(c))) && <WaitHead card={c} />
        )}
        {resultLink ? (
          <a className="chipb p" data-chip="result" {...linkAttrs(resultLink)}>
            {linkLabel(resultLink, m.forge.resultChip)}
            {!resultLink.problem && <ExternalLink size={13} aria-hidden="true" />}
          </a>
        ) : (
          pageQ && (
            <button className="chipb" data-chip="page" onClick={() => docs.open({ kind: 'page', cardId: c.id, questionId: pageQ.id, title: m.pageFor })}>
              <FileText size={14} aria-hidden="true" />
              {m.forge.pageChip}
            </button>
          )
        )}
        {conv && view && (
          <div className="tabs" role="tablist" aria-label={m.chat.views}>
            <button role="tab" aria-selected={tab === 'chat'} className={cx(tab === 'chat' && 'on')} onClick={() => setTab('chat')}>
              {m.chat.tabChat}
            </button>
            <button role="tab" aria-selected={tab === 'term'} className={cx(tab === 'term' && 'on')} onClick={() => setTab('term')} data-tab={protocol ? 'log' : 'terminal'}>
              {protocol ? m.chat.tabLog : m.chat.tabTerminal}
            </button>
          </div>
        )}
        {phone && <CardMenu card={named} board={board} toast={toast} upsert={upsert} facts={{ agents, cards }} where="head" />}
      </div>
      <div ref={bodyRef} className={cx('tbody', termQ && wide && 'qside')}>
        {view ? (
          <>
            <SessionView
              card={c}
              conv={conv}
              terminal={terminal}
              touch={touch}
              seenAtOpen={seenAtOpen.current ?? null}
              models={agents.find((a) => a.id === c.agent)?.models ?? []}
              toast={toast}
              upsert={upsert}
              bottom={
                conv && (c.limit || c.movedTo || pinned) ? (
                  <>
                    {wall}
                    {pinned}
                  </>
                ) : undefined
              }
              agents={agents}
            />
            {termQ}
            {phone && termShown && !protocol && (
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
            c.limit || c.movedTo || pinned ? (
              <>
                {wall}
                {pinned}
              </>
            ) : null
          }
          acts={acts}
          touch={touch}
        />
      )}
    </div>
  );
}

/** The thread's glyph, saying why in words: the title on hover, a toast on a tap (owner 2026-12-07). */
function HeadMark({ card: c, status, touch, toast }: { card: Card; status: ThreadStatus; touch: boolean; toast: Toast }) {
  const now = useNow();
  const reason = statusReason(c, status, now, isHiddenQuestion);
  return (
    <span className="hg" title={reason || undefined} data-reason={reason || undefined} onClick={touch && reason ? () => toast(reason) : undefined}>
      <Glyph status={status} label={reason} />
    </span>
  );
}

/** Beside the name, what it works or waits on besides a turn: its agents, its command, its background job (owner
 * 2026-11-13); the glyph before the name says which (the ring, or the clock). */
function WaitHead({ card: c }: { card: Card }) {
  const now = useNow();
  const text = waitLine(c, now);
  return (
    <span className="sw hst" role="status" title={text}>
      {text}
    </span>
  );
}

/** A thread without a conversation: the pinned question, the last words exchanged about it, and a box to write. */
function Bottom({ card: c, pinned, acts, touch }: { card: Card; pinned: React.ReactNode; acts: Acts; touch: boolean }) {
  const s = subjectFromCard(c, cardName(c));
  // (what moved is written to where it continues)
  const canMessage = c.canMessage && !c.movedTo;
  if (!pinned && !canMessage && !s.thread.length && !s.awaitingReply) return null;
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
        {canMessage && <SayBox name={s.name} touch={touch} onSend={(text) => acts.message(s, text)} />}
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
  const switching = useSwitching(c.id, c);
  const lim = c.limit;
  if (!lim) return null;
  const target = c.harness?.targets[0];
  const when = lim.resetsAt ? backAt(lim.resetsAt, now) : '';
  const can = !switching;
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
  const resultUrl = c.resultUrl ? linkHref(c, c.resultUrl) : null;
  return (
    <div className="note routine">
      <h2>{cardName(c)}</h2>
      <RoutineLine card={c} />
      {c.work && <p>{c.work}</p>}
      {resultUrl ? (
        <a className="btn p result" {...linkAttrs(resultUrl)}>
          {linkLabel(resultUrl, m.todayResult)}
          {!resultUrl.problem && <ExternalLink size={15} />}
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

/** The pane width from which the question card goes beside the terminal (340 px + its margin) and leaves the terminal
 * at least ~740 px; below it the card sits under the terminal and the terminal keeps the whole width. */
const SIDE_CARD_MIN = 1100;
/** Whether an element is at least `min` px wide, followed as its width changes (window, sidebar, panel, divider). */
function usePaneWide(ref: React.RefObject<HTMLElement | null>, min: number): boolean {
  const [wide, setWide] = useState(false);
  // measured before the first paint: the card never jumps from under the terminal to its side
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const on = () => setWide(el.clientWidth >= min);
    on();
    const ro = new ResizeObserver(on);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, min]);
  return wide;
}

/**
 * The thread's open questions on its Terminal tab: one card attached to the terminal's side (wide desk) or its foot,
 * collapsible to one line ("1 pregunta abierta · <title>", remembered per thread). Sí / No, Ya no aplica and a one-line
 * answer all go through the answer route (`POST /answer`), never as keys typed into the pane.
 */
function TermQuestion({ cardId, item, index, total, acts, toast, touch, side, openByDefault, onPrev, onNext }: { cardId: string; item: PinItem; index: number; total: number; acts: Acts; toast: Toast; touch: boolean; side: boolean; openByDefault: boolean; onPrev: () => void; onNext: () => void }) {
  const { q, subject } = item;
  const key = `forja.termq.${cardId}`;
  const [open, setOpen] = useState(() => {
    const kept = stored.get(key);
    return kept === 'open' ? true : kept === 'shut' ? false : openByDefault;
  });
  const toggle = () => {
    setOpen(!open);
    stored.set(key, open ? 'shut' : 'open');
  };
  const yesNo = !q.page && !q.options?.length && !q.answerPending && !q.pendingAnswer && answerable(subject, q);
  const title = q.label && q.label !== q.text ? q.label : q.text;
  return (
    <aside className={cx('tq', side ? 'beside' : 'dock', open ? 'open' : 'shut', q.old && 'old')} data-q={q.id} role="region" aria-label={item.label}>
      <div className="tqh">
        <button className="tqt" aria-expanded={open} title={open ? m.forge.hideQuestion : m.forge.showQuestion} onClick={toggle}>
          <CircleHelp size={15} aria-hidden="true" />
          <span className="l">{open ? item.label : m.forge.openQuestions(total, title)}</span>
          <ChevronDown size={15} className={cx('chev', !open && 'shut')} aria-hidden="true" />
        </button>
        {open && total > 1 && (
          <span className="tqn">
            <button className="cmc" aria-label={m.forge.prevQuestion} onClick={onPrev}>
              <ChevronLeft size={15} />
            </button>
            <span>{m.forge.ofN(index + 1, total)}</span>
            <button className="cmc" aria-label={m.forge.nextQuestion} onClick={onNext}>
              <ChevronRight size={15} />
            </button>
          </span>
        )}
      </div>
      {open && (
        <div className="tqb">
          {/* (the terminal owns the keys here: no number keys) */}
          <QuestionCard key={q.id} q={q} subject={subject} acts={acts} toast={toast} keys={false} touch={touch} yesNo={yesNo} onSkip={total > 1 ? onNext : undefined} />
        </div>
      )}
    </aside>
  );
}

/** The question pinned above the composer: what it asks, the recommendation, Sí / No (a page opens in the panel). */
/** A key that answers the pinned question may be taken here: no menu, dialog or panel open, and the focus is on no
 * text field: a focused composer always keeps its keys, so a message that starts with S or N is never an answer. */
const freeForKeys = (e: KeyboardEvent) => {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return false;
  if (document.querySelector('.cmpop, .cdlg, .pal, .cpop, .cslash, .dp, .sortm')) return false;
  const el = e.target instanceof Element ? e.target : null;
  return !el?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, [role="dialog"], [role="menu"], [role="listbox"]');
};

function Pinned({ item, index, total, acts, toast, touch, folded, onFold, onNext, keys }: { item: PinItem; index: number; total: number; acts: Acts; toast: Toast; touch: boolean; /** Skipped: one line until he opens it again. */ folded: boolean; onFold: (folded: boolean) => void; onNext: () => void; /** S, N, 1–9 and Esc answer it (a desk, the Conversación shown). */ keys: boolean }) {
  const { q, subject } = item;
  const yesNo = !q.page && !q.options?.length && !q.answerPending && !q.pendingAnswer && answerable(subject, q);
  const live = keys && !folded;
  // (before the composer's own "typed anywhere goes to the box": the capture phase)
  useEffect(() => {
    if (!live || q.answerPending || q.pendingAnswer) return;
    const onKey = (e: KeyboardEvent) => {
      if (!freeForKeys(e)) return;
      const k = e.key.toLowerCase();
      const yes = m.yesKey.toLowerCase();
      if ((k === yes || k === m.noKey.toLowerCase()) && yesNo) {
        e.preventDefault();
        e.stopPropagation();
        void acts.answer(subject, q, k === yes ? m.yes : m.no, k === yes);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        void acts.dismiss(subject, q);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [live, yesNo, q, subject, acts]);
  const title = q.label && q.label !== q.text ? q.label : q.text;
  if (folded)
    return (
      <div className={cx('qp', 'folded', q.old && 'old')} data-q={q.id} role="region" aria-label={item.label}>
        <button className="qpf" aria-expanded={false} title={m.forge.card.unfold} onClick={() => onFold(false)}>
          <CircleHelp size={15} aria-hidden="true" />
          <span className="l">{m.forge.openQuestions(total, title)}</span>
          <ChevronDown size={15} className="chev shut" aria-hidden="true" />
        </button>
      </div>
    );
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
        <button className="cmc qpx" aria-label={m.forge.card.fold} title={m.forge.card.fold} onClick={() => onFold(true)}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      <QuestionCard key={q.id} q={q} subject={subject} acts={acts} toast={toast} keys={live} touch={touch} yesNo={yesNo} keyHints={keys} escHint={keys} onSkip={total > 1 ? onNext : () => onFold(true)} />
    </div>
  );
}
