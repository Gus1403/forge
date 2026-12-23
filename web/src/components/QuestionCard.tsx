// The question card (contract §5, like the Codex app's question panel): the question on one line with its level, why it
// is where it is, the answers it offers as numbered rows (the recommended one marked), its own answer box ("O escribe tu
// respuesta…" with the microphone, Skip and Send), and "Más contexto" folding the recommendation and the context. The
// same card shows in Para ti one by one, pinned above a thread's composer and beside its terminal.
//
// An answer from the card is held by the server for a few seconds (contract §2): the card says "Enviado" in place with
// Deshacer, a toast says the same, and Undo gives the card back exactly as it was (the same picks, the same words).
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { kept as keptText } from '../kept';
import { Check, ChevronDown, CircleHelp, ExternalLink, FileText, Mic, Pencil, RotateCcw, Square, Star } from 'lucide-react';
import { api, ApiError } from '../api';
import { cx, saidOn } from '../format';
import { m } from '../messages';
import { docs, hide, isMine, refreshBoard, useNow, type ToastAction } from '../store';
import type { PendingAnswer, Question, QuestionMessage, QuestionOption } from '../types';
import { clock, useDictation, useDictationReady } from '../chat/dictation';
import { LevelBadge, Reason } from './Priority';
import { noAnswer, quiet } from './actions';
import { alreadyAnswered, answerable, type Acts, type Subject } from './TeToca';

export type Toast = (text: string, action?: ToastAction) => void;

/** How long the server holds an answer when it does not say (contract §2). */
// Answers are delivered at once (owner decision 2026-12-03: "perfectly instant"); no hold, no Undo.
const HOLD_MS = 0;

// ---------- answers held for their Undo window (one store for every card that shows the question) ----------
interface Held {
  optionIds: string[];
  text: string;
  /** When the server delivers it (ms); until the server answered, our own estimate. */
  deliverAt: number;
}
const heldAnswers = new Map<string, Held>();
const heldListeners = new Set<() => void>();
let heldVersion = 0;
function setHeld(id: string, h: Held | null) {
  if (h) heldAnswers.set(id, h);
  else heldAnswers.delete(id);
  heldVersion++;
  for (const fn of heldListeners) fn();
}
function useHeldVersion() {
  return useSyncExternalStore(
    (fn) => {
      heldListeners.add(fn);
      return () => heldListeners.delete(fn);
    },
    () => heldVersion,
  );
}

/** He answered it in this page and it is on its way: its leaving is his doing. */
export const answeredHere = (id: string) => heldAnswers.has(id);
/** The question's answer on its way, ours (this tab) or the server's (another device, a reload). */
function heldOf(q: Question): Held | null {
  if (q.answerUncertain) return null;
  const mine = heldAnswers.get(q.id);
  if (mine && isMine(q.id)) return mine;
  const p = q.pendingAnswer;
  // only a hold still inside its window can be undone; one without `deliverAt` (a Sí/No or page answer) or past it is
  // on its way (the server retries a session that could not take it yet): `answerPending` shows that
  const at = p?.deliverAt ? Date.parse(p.deliverAt) : NaN;
  if (!p || !Number.isFinite(at) || at <= Date.now()) return null;
  return { optionIds: p.optionIds ?? [], text: p.text ?? '', deliverAt: at };
}

/** The reply's `pendingAnswer`, on the question or alone (contract §2: "the response returns it"). */
function pendingFrom(out: unknown): PendingAnswer | null {
  if (!out || typeof out !== 'object') return null;
  const o = out as { pendingAnswer?: PendingAnswer | null; question?: { pendingAnswer?: PendingAnswer | null } };
  return o.pendingAnswer ?? o.question?.pendingAnswer ?? null;
}

/** An answer's label as this page says it: a message question's two answers in this page's language. */
export function optionLabel(q: Pick<Question, 'message'>, o: QuestionOption): string {
  if (!q.message) return o.label;
  return o.id === 'o1' ? m.forge.msg.send : o.id === 'o2' ? m.forge.msg.dontSend : o.label;
}

/** What was chosen, in words: the options' labels joined by "; ", then " — " and his own words. */
export function choiceText(q: Pick<Question, 'options' | 'message'>, optionIds: string[], text: string, mine = false): string {
  if (q.message && mine && optionIds.includes('o1')) return [m.forge.msg.sentMine, text.trim()].filter(Boolean).join(' — ');
  const labels = optionIds.map((id) => { const o = q.options?.find((x) => x.id === id); return o ? optionLabel(q, o) : id; });
  return [labels.join('; '), text.trim()].filter(Boolean).join(' — ');
}

const timers = new Map<string, number>();
/** At its delivery the question leaves this page (the server closes it); an Undo before that cancels this. */
function armDelivery(id: string, deliverAt: number) {
  window.clearTimeout(timers.get(id));
  if (!isMine(id)) hide.answering(id);
  timers.set(
    id,
    window.setTimeout(() => {
      timers.delete(id);
      if (isMine(id)) drafts.delete(id);
      hide.answered(id);
      setHeld(id, null);
    }, Math.max(0, deliverAt - Date.now()) + 150),
  );
}

/**
 * Sends an answer from a card: the card says "Enviado" at once, the toast offers Deshacer until the server delivers it.
 * An older server that answers at once (no `pendingAnswer`) just takes the question away. False when it was refused.
 */
export async function sendFromCard(q: Question, cardId: string | null, picked: string[], words: string, toast: Toast, message?: string[]): Promise<boolean> {
  const text = words.trim();
  if (!picked.length && !text) return false;
  const what = choiceText(q, picked, text, !!message);
  hide.answering(q.id);
  setHeld(q.id, { optionIds: picked, text, deliverAt: Date.now() + HOLD_MS });
  try {
    // his own version of a message question's text goes as he wrote it, byte for byte (never trimmed)
    const out = await api.answerCard(q.id, { ...(picked.length ? { optionIds: picked } : {}), ...(text ? { text } : {}), ...(message ? { message } : {}) });
    const p = pendingFrom(out);
    const delivered = !p || !(p.deliverAt && Date.parse(p.deliverAt) > Date.now());
    if (delivered) {
      drafts.delete(q.id);
      setHeld(q.id, null);
      hide.answered(q.id);
      toast(m.answered(what));
      return true;
    }
    const at = p.deliverAt ? Date.parse(p.deliverAt) : NaN;
    const deliverAt = Number.isFinite(at) ? at : Date.now() + HOLD_MS;
    setHeld(q.id, { optionIds: p.optionIds ?? picked, text: p.text ?? text, deliverAt });
    armDelivery(q.id, deliverAt);
    toast(m.forge.card.sentChoice(what));
    return true;
  } catch (err) {
    setHeld(q.id, null);
    // (a slow refusal comes when it had left already: it is back, with what he chose)
    if (!message) drafts.set(q.id, { picked, text: words });
    hide.question(q.id, false);
    // (his words exactly as he wrote them; with an answer picked, its name first)
    if (await alreadyAnswered(err, q, cardId, message ? message.join('\n\n') : picked.length ? what : words, toast)) drafts.delete(q.id);
    else if (!(err instanceof ApiError && err.status === 401)) toast(m.answerFailed);
    return false;
  }
}

/** Takes the held answer back: the card is open again exactly as it was. Too late: it was delivered. */
export async function undoFromCard(q: Question, toast: Toast): Promise<boolean> {
  const kept = heldOf(q);
  window.clearTimeout(timers.get(q.id));
  timers.delete(q.id);
  try {
    await api.undoAnswer(q.id);
    // what was chosen goes back to the card that shows it (a card that only had the server's hold reads it here)
    if (kept) restored.set(q.id, { picked: kept.optionIds, text: kept.text });
    setHeld(q.id, null);
    hide.question(q.id, false);
    toast(m.forge.card.undone);
    return true;
  } catch (err) {
    setHeld(q.id, null);
    hide.question(q.id, true);
    if (!(err instanceof ApiError && err.status === 401)) toast(m.forge.card.undoLate);
    return false;
  }
}
/** One whose answer may not have arrived: the same answer again (the server closes it if it had it all along). */
async function sendAgain(q: Question, toast: Toast): Promise<void> {
  const p = q.pendingAnswer;
  try {
    await api.answerCard(q.id, { ...(p?.optionIds?.length ? { optionIds: p.optionIds } : {}), ...(p?.text ? { text: p.text } : {}), ...(p?.message?.length ? { message: p.message } : {}) });
  } catch (err) {
    // (without an answer, or with it closed or on its way meanwhile, the board says how it is)
    if (!noAnswer(err) && !quiet(err) && (err as ApiError).status !== 409) toast(m.answerFailed);
  }
  await refreshBoard();
  hide.changed();
}
/** Or his answer back, to decide again. */
async function takeBack(q: Question, toast: Toast): Promise<void> {
  const p = q.pendingAnswer;
  // (ready before the board opens it again, which can be before the reply)
  restored.set(q.id, { picked: p?.optionIds ?? [], text: p?.text ?? '' });
  if (p?.message?.length) versions.set(q.id, p.message);
  try {
    await api.undoAnswer(q.id);
    setHeld(q.id, null);
    hide.question(q.id, false);
    toast(m.forge.card.undone);
  } catch (err) {
    restored.delete(q.id);
    if (err instanceof ApiError && err.status === 409) toast(m.forge.card.undoLate);
    else if (!noAnswer(err) && !quiet(err)) toast(m.actionFailed);
  }
  await refreshBoard();
  hide.changed();
}
/** What an Undo gives back to a card that did not keep it itself (another card, a reload in the window). */
const restored = new Map<string, { picked: string[]; text: string }>();
/** What he chose on a card and has not sent, by question: in memory, and kept (src/kept.ts) so a reload or a restart of
 * the browser or the app keeps it, the same as a thread's draft. */
type AnswerDraft = { picked: string[]; text: string };
const answerKey = (id: string) => `forja.answer.${id}`;
const kept = new Map<string, AnswerDraft>();
const drafts = {
  get(id: string): AnswerDraft | undefined {
    const now = kept.get(id);
    if (now) return now;
    try {
      const value = JSON.parse(keptText.get(answerKey(id)) || 'null') as AnswerDraft | null;
      return value && Array.isArray(value.picked) && typeof value.text === 'string' ? value : undefined;
    } catch { return undefined; }
  },
  set(id: string, value: AnswerDraft) {
    kept.set(id, value);
    keptText.set(answerKey(id), JSON.stringify(value));
  },
  delete(id: string) {
    kept.delete(id);
    keptText.set(answerKey(id), '');
  },
};
/** His edits of a message question's text, by question, while he looks elsewhere: in memory, and kept (src/kept.ts) so a
 * reload or a restart keeps them (like an answer's draft). */
const versionKey = (id: string) => `forja.version.${id}`;
const keptVersions = new Map<string, string[]>();
const versions = {
  get(id: string): string[] | undefined {
    const now = keptVersions.get(id);
    if (now) return now;
    try {
      const value = JSON.parse(keptText.get(versionKey(id)) || 'null') as unknown;
      return Array.isArray(value) && value.every((b) => typeof b === 'string') ? (value as string[]) : undefined;
    } catch { return undefined; }
  },
  set(id: string, value: string[]) {
    keptVersions.set(id, value);
    keptText.set(versionKey(id), JSON.stringify(value));
  },
  delete(id: string) {
    keptVersions.delete(id);
    keptText.set(versionKey(id), '');
  },
};

// ---------- keys ----------
/** A key the card may take: no menu, dialog or panel open, and the focus on no text field. */
const freeForKeys = (e: KeyboardEvent) => {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return false;
  if (document.querySelector('.cmpop, .cdlg, .pal, .cpop, .cslash, .sortm, .dp, .aview')) return false;
  const el = e.target instanceof Element ? e.target : null;
  return !el?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, [role="dialog"], [role="menu"], [role="listbox"]');
};

// ---------- the card ----------
interface Props {
  q: Question;
  subject: Subject;
  acts: Acts;
  toast: Toast;
  /** 1–9 pick and Enter sends (a desk, the card in view). */
  keys: boolean;
  touch: boolean;
  /** Sí / No (the server marks the question answerable and it has no options and no page). */
  yesNo: boolean;
  /** Its keys shown on Sí / No / Ya no aplica (a desk). */
  keyHints?: boolean;
  /** Skip: the next decision (Para ti), the next question or folding the card (a thread). */
  onSkip?: () => void;
  /** The question as a heading (Para ti) or a line (a thread). */
  heading?: 'h2' | 'p';
  /** More buttons beside the page (Para ti: the result, "Responder en el hilo"). */
  extra?: React.ReactNode;
  /** A line under the reason (who waits since when). */
  waits?: React.ReactNode;
  /** The context starts open (a thread's terminal card has room for it folded only). */
  contextOpen?: boolean;
  /** Esc is "Ya no aplica" here (shown on its button). */
  escHint?: boolean;
}

export function QuestionCard({ q, subject, acts, toast, keys: wantKeys, touch, yesNo, keyHints = false, onSkip, heading = 'p', extra, waits, contextOpen = false, escHint = false }: Props) {
  useHeldVersion();
  const held = heldOf(q);
  // a message question answers with its own buttons under the text he can edit, not with numbered rows
  const options = q.options?.length && !q.message ? q.options : null;
  const keys = wantKeys && !q.message;
  const multi = !!q.multi && !!options;
  // what he chose stays with the question while he looks elsewhere (Skip, another decision, the card folded)
  const was = restored.get(q.id) ?? drafts.get(q.id);
  const [picked, setPicked] = useState<string[]>(() => was?.picked ?? []);
  const [text, setText] = useState(() => was?.text ?? '');
  useEffect(() => {
    if (picked.length || text) drafts.set(q.id, { picked, text });
    else drafts.delete(q.id);
  }, [q.id, picked, text]);
  const [more, setMore] = useState(contextOpen);
  // an Undo from somewhere else (the toast, another card) gives back what was chosen
  useEffect(() => {
    if (held || q.answerUncertain) return;
    const back = restored.get(q.id);
    if (!back) return;
    restored.delete(q.id);
    setPicked(back.picked);
    setText(back.text);
  }, [held, q.id, q.answerUncertain]);
  // a held answer with its timer (another device's, or after a reload) leaves when it is delivered
  const deliverAt = held?.deliverAt ?? 0;
  useEffect(() => {
    if (deliverAt && !timers.has(q.id)) armDelivery(q.id, deliverAt);
  }, [deliverAt, q.id]);
  const can = !q.answerPending && answerable(subject, q) && !held;
  const pick = useCallback(
    (id: string) => {
      if (!can) return;
      setPicked((p) => (multi ? (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]) : p.length === 1 && p[0] === id ? [] : [id]));
    },
    [can, multi],
  );
  const send = useCallback(async () => {
    if (!can) return;
    const valid = picked.filter((id) => options?.some((o) => o.id === id));
    if (!valid.length && !text.trim()) return;
    await sendFromCard(q, subject.cardId, valid, text, toast);
  }, [can, picked, text, options, q, subject.cardId, toast]);
  const sendRef = useRef(send);
  sendRef.current = send;

  // 1–9 pick, Enter sends what is picked (never while typing, in a menu or a dialog)
  useEffect(() => {
    if (!keys || !can || !options) return;
    const onKey = (e: KeyboardEvent) => {
      if (!freeForKeys(e)) return;
      const n = /^[1-9]$/.test(e.key) ? Number(e.key) : 0;
      if (n && n <= options.length) {
        e.preventDefault();
        e.stopPropagation();
        pick(options[n - 1].id);
      } else if (e.key === 'Enter' && picked.length && !(e.target instanceof Element && e.target.closest('button, a'))) {
        e.preventDefault();
        e.stopPropagation();
        void sendRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [keys, can, options, pick, picked.length]);

  const Heading = heading;
  const labelled = !!q.label && q.label !== q.text;
  // a message question shows its recommendation as "Por qué" beside the text; only the context folds
  const hasMore = !!((q.recommendation && !q.message) || q.context);
  return (
    <div className={cx('qc', held && 'held')} data-held={held ? '' : undefined}>
      {labelled && <p className="ql">{q.label}</p>}
      <div className={cx('qtop', q.priority && 'prl')}>
        <div className="qrow">
          <CircleHelp className="qi" size={17} aria-hidden="true" />
          <Heading className="qt">{q.text}</Heading>
          {q.priority && <LevelBadge p={q.priority} />}
        </div>
        {(q.priority || waits) && (
          <div className="qsub">
            {q.priority && <Reason p={q.priority} q={q} />}
            {waits}
          </div>
        )}
      </div>
      {/* (his answer is said below; the others come back with Deshacer) */}
      {options && !q.answerUncertain && (
        <div className="qopts" role={multi ? 'group' : 'radiogroup'} aria-label={q.text}>
          {multi && <p className="qmulti">{m.forge.card.pickSeveral}</p>}
          {options.map((o, i) => (
            <OptionRow key={o.id} o={o} n={i + 1} multi={multi} on={(held ? held.optionIds : picked).includes(o.id)} disabled={!can} onPick={() => pick(o.id)} />
          ))}
        </div>
      )}
      {q.message && <MessageProposal key={q.answerUncertain ? 'unsure' : 'open'} q={q} cardId={subject.cardId} message={q.message} can={can} toast={toast} />}
      {held ? (
        <Sent q={q} held={held} toast={toast} />
      ) : q.answerUncertain ? (
        <Unsure q={q} toast={toast} />
      ) : q.answerPending ? (
        <p className="small muted">{m.answerSending}</p>
      ) : (
        can && <AnswerBox text={text} setText={setText} touch={touch} ready={!!(picked.length || text.trim())} onSend={() => void send()} onSkip={onSkip} other={!!q.message} />
      )}
      <div className="btns qft">
        {yesNo && !options && !held && (
          <>
            <button className="b p yn" aria-label={m.yes} aria-keyshortcuts={keyHints ? m.yesKey : undefined} onClick={() => void acts.answer(subject, q, m.yes, true)}>
              {m.yes}
              {keyHints && <kbd>{m.yesKey}</kbd>}
            </button>
            <button className="b yn" aria-label={m.no} aria-keyshortcuts={keyHints ? m.noKey : undefined} onClick={() => void acts.answer(subject, q, m.no)}>
              {m.no}
              {keyHints && <kbd>{m.noKey}</kbd>}
            </button>
          </>
        )}
        {q.page && (
          <button className="b qpage" data-page={q.id} onClick={() => docs.open({ kind: 'page', cardId: subject.cardId, questionId: q.id, title: m.pageFor })}>
            {m.viewPage}
            <ExternalLink size={13} aria-hidden="true" />
          </button>
        )}
        {extra}
        {hasMore && (
          <button className="linkb qmore" aria-expanded={more} onClick={() => setMore((x) => !x)}>
            {m.forge.card.moreContext}
            <ChevronDown size={14} className={cx('chev', more && 'up')} aria-hidden="true" />
          </button>
        )}
        <span className="sp" />
        {!held && !q.answerUncertain && (
          <button className="b quiet" aria-label={m.notApplicable} aria-keyshortcuts={escHint ? 'Escape' : undefined} onClick={() => void acts.dismiss(subject, q)}>
            {m.notApplicable}
            {escHint && <kbd>Esc</kbd>}
          </button>
        )}
        {/* nothing to answer here (no box): Skip still goes on */}
        {onSkip && !(can && !held) && (
          <button className="skip linkb" data-place="skip" aria-keyshortcuts="ArrowRight" onClick={onSkip}>
            {m.forge.card.skip}
          </button>
        )}
      </div>
      {hasMore && (
        <div className="qmorebody" hidden={!more}>
          {q.recommendation && !q.message && (
            <div className="box rec">
              <b>{m.forge.recommendation}</b>
              {q.recommendation}
            </div>
          )}
          {q.context && (
            <div className="box ctx">
              <b>{m.forge.context}</b>
              {q.context}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function OptionRow({ o, n, multi, on, disabled, onPick }: { o: QuestionOption; n: number; multi: boolean; on: boolean; disabled: boolean; onPick: () => void }) {
  return (
    <button type="button" className={cx('qo', on && 'on', o.recommended && 'star')} role={multi ? 'checkbox' : 'radio'} aria-checked={on} data-opt={o.id} aria-disabled={disabled || undefined} aria-keyshortcuts={n <= 9 ? String(n) : undefined} onClick={() => !disabled && onPick()}>
      <span className={cx('qn', multi && 'box')} aria-hidden="true">
        {multi ? on ? <Check size={13} strokeWidth={3} /> : null : n}
      </span>
      <span className="qob">
        <span className="qol">
          <span className="qlab">{o.label}</span>
          {o.recommended && (
            <em className="qrec">
              <Star size={11} aria-hidden="true" />
              {m.forge.card.recommended}
            </em>
          )}
        </span>
        {o.consequence && <span className="qoc">{o.consequence}</span>}
      </span>
      {multi && <span className="qkey" aria-hidden="true">{n}</span>}
    </button>
  );
}

/** "Enviado: <what>" in place while the answer goes out (it is delivered at once; no countdown, no Undo). */
function Sent({ q, held }: { q: Question; held: Held; toast?: Toast }) {
  const what = choiceText(q, held.optionIds, held.text, !!versions.get(q.id));
  return (
    <div className="qsent" role="status">
      <Check size={15} aria-hidden="true" />
      <span className="qsw">{m.forge.card.sentChoice(what)}</span>
    </div>
  );
}

/** His answer may not have arrived (a dialog opened in the session as it went): what he answered, and his two ways on. It
 * goes by itself when the server confirms it. */
export function Unsure({ q, toast }: { q: Question; toast: Toast }) {
  const [busy, setBusy] = useState(false);
  const p = q.pendingAnswer;
  const run = (fn: typeof sendAgain) => () => {
    setBusy(true);
    void fn(q, toast).finally(() => setBusy(false));
  };
  return (
    <div className="qsent unsure" role="status">
      <p className="qsw">
        {choiceText(q, p?.optionIds ?? [], p?.text ?? '', !!p?.message?.length)}
        <small>{m.forge.card.unsure}</small>
      </p>
      <span className="qub">
        <button className="b sm" data-act="resend" disabled={busy} onClick={run(sendAgain)}>
          {m.forge.card.sendAgain}
        </button>
        <button className="b sm quiet" data-act="undo" disabled={busy} onClick={run(takeBack)}>
          {m.forge.card.undo}
        </button>
      </span>
    </div>
  );
}

/** The card's own box: his words, the microphone, Skip and Send. Enter sends on a desk; a new line on a phone. */
function AnswerBox({ text, setText, touch, ready, onSend, onSkip, other = false }: { text: string; setText: (t: string) => void; touch: boolean; ready: boolean; onSend: () => void; onSkip?: () => void; /** a message question: words to the session besides Enviar / No enviar */ other?: boolean }) {
  const area = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);
  const mic = useDictationReady();
  const dict = useDictation(m.forge.card.question, (said) => setText(text && !/\s$/.test(text) ? `${text} ${said}` : `${text}${said}`));
  const recording = dict.phase === 'recording';
  return (
    <div className={cx('qbox', recording && 'rec')}>
      <label className="qin">
        <Pencil size={14} className="qpen" aria-hidden="true" />
        <textarea
          ref={area}
          rows={1}
          value={text}
          placeholder={dict.phase === 'transcribing' ? m.forge.card.transcribing : other ? m.forge.msg.writeOther : m.forge.card.writeOwn}
          aria-label={other ? m.forge.msg.writeOtherLabel : m.forge.card.writeOwnLabel}
          enterKeyHint={touch ? 'enter' : 'send'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !touch) {
              e.preventDefault();
              if (ready) onSend();
            } else if (e.key === 'Escape') {
              e.stopPropagation();
              e.currentTarget.blur();
            }
          }}
        />
      </label>
      <span className="qbtn">
        {mic &&
          (recording ? (
            <button className="cci qmic on" aria-label={m.forge.card.stopRecording} title={m.forge.card.stopRecording} onClick={dict.finish}>
              <Square size={13} fill="currentColor" aria-hidden="true" />
              <span className="qclock">{clock(dict.seconds)}</span>
            </button>
          ) : (
            <button className="cci qmic" aria-label={m.chat.dictate} title={m.chat.dictate} disabled={dict.phase !== 'idle'} onClick={dict.start}>
              <Mic size={17} aria-hidden="true" />
            </button>
          ))}
        {onSkip && (
          <button className="b quiet skip qskip" data-place="skip" aria-keyshortcuts="ArrowRight" onClick={onSkip}>
            {m.forge.card.skip}
          </button>
        )}
        <button className="b p qsend" disabled={!ready} onClick={onSend}>
          {other ? m.forge.msg.reply : m.forge.card.send}
        </button>
      </span>
    </div>
  );
}

/**
 * A question about sending a message, as the chat looks: their last message on the left, ours on the right, then the
 * proposal (the exact text, each bubble editable) with its files, "Por qué" in one line, and Enviar / No enviar. Editing
 * any bubble turns Enviar into "Enviar mi versión", which sends his text exactly as he left it.
 */
function MessageProposal({ q, cardId, message, can, toast }: { q: Question; cardId: string | null; message: QuestionMessage; can: boolean; toast: Toast }) {
  const now = useNow();
  const x = m.forge.msg;
  const [bubbles, setBubbles] = useState<string[]>(() => (q.answerUncertain ? q.pendingAnswer?.message : versions.get(q.id)) ?? message.bubbles);
  const edited = bubbles.length !== message.bubbles.length || bubbles.some((b, i) => b !== message.bubbles[i]);
  const blank = bubbles.some((b) => !b.trim());
  useEffect(() => {
    if (q.answerUncertain) return;
    if (edited) versions.set(q.id, bubbles);
    else versions.delete(q.id);
  }, [q.id, bubbles, edited, q.answerUncertain]);
  const channel = x.channel[message.channel.toLowerCase()] ?? message.channel;
  const said = [message.theirs && { side: 'them' as const, ...message.theirs }, message.ours && { side: 'us' as const, ...message.ours }].filter(Boolean) as { side: 'them' | 'us'; text: string; at?: string }[];
  // the two last messages in the order they were said (theirs first when a date is missing)
  if (said.length === 2 && said[0].at && said[1].at && Date.parse(said[1].at) < Date.parse(said[0].at)) said.reverse();
  const send = (ids: string[], mine?: string[]) => {
    if (!can) return;
    void sendFromCard(q, cardId, ids, '', toast, mine).then((ok) => ok && versions.delete(q.id));
  };
  return (
    <div className="qmsg" data-msg="">
      <p className="qmh">
        <b>{x.to(message.to)}</b>
        {` · ${channel}`}
        {message.sendAt && ` · ${x.goes(message.sendAt)}`}
      </p>
      <div className="qchat">
        {said.map((b) => (
          <div key={b.side} className={cx('qbub', b.side)} data-said={b.side}>
            <small>
              {b.side === 'them' ? x.theirs(message.to) : x.ours}
              {b.at && ` · ${saidOn(b.at, now)}`}
            </small>
            <p>{b.text}</p>
          </div>
        ))}
        <p className="qprop">
          <b>{edited ? x.edited : x.proposal}</b>
          {can && !edited && <span> · {x.editable}</span>}
        </p>
        {bubbles.map((b, i) => (
          <label key={i} className={cx('qbub us new', edited && 'mine')}>
            <span className="qsr">{x.bubbleLabel(i + 1, bubbles.length)}</span>
            <Bubble value={b} disabled={!can} onChange={(v) => setBubbles((all) => all.map((old, j) => (j === i ? v : old)))} />
          </label>
        ))}
        {!!message.attachments?.length && (
          <div className="qatt">
            {message.attachments.map((name) => (
              <span key={name} className="chip" title={name}>
                <FileText size={13} aria-hidden="true" />
                <span>{name}</span>
              </span>
            ))}
          </div>
        )}
      </div>
      {q.recommendation && (
        <p className="qwhy">
          <b>{x.why}:</b> {q.recommendation}
        </p>
      )}
      {can && (
        <div className="btns qmb">
          <button className="b p" data-send={edited ? 'mine' : 'as-is'} disabled={blank} onClick={() => send(['o1'], edited ? bubbles : undefined)}>
            {edited ? x.sendMine : x.send}
          </button>
          <button className="b" data-send="no" onClick={() => send(['o2'])}>
            {x.dontSend}
          </button>
          {edited && (
            <button className="linkb qrestore" onClick={() => setBubbles(message.bubbles)}>
              <RotateCcw size={13} aria-hidden="true" />
              {x.restore}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** One editable bubble: it grows with its text and keeps every character he types (no trimming). */
function Bubble({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (v: string) => void }) {
  const area = useRef<HTMLTextAreaElement>(null);
  const fit = useCallback(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 3}px`;
  }, []);
  useLayoutEffect(fit, [value, fit]);
  // the whole text always shows: again when its width changes (a phone turned, the panel resized) or the font arrives
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    let width = el.clientWidth;
    // only a new width rewraps the text; its own height change is not a reason to measure again
    const seen = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      requestAnimationFrame(fit);
    });
    seen.observe(el);
    void document.fonts?.ready.then(fit);
    return () => seen.disconnect();
  }, [fit]);
  return <textarea ref={area} rows={1} value={value} readOnly={disabled} spellCheck onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => e.stopPropagation()} />;
}
