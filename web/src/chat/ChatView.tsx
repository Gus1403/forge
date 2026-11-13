// Iteration 9: a session's conversation in its open card, where the terminal was (the look of the maqueta, branch
// chat a0a7bbf, with nothing simulated). Built from the server's normalized events (./types.ts) through
// ./feed.ts; what the owner writes is typed into the session's pane exactly like the terminal does.
import { createContext, Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Spinner } from '../components/Glyph';
import { createPortal } from 'react-dom';
import { attach, Composer, draft, nextKey, type Attachment, type SendOpts } from './Composer';
import { useThreads } from './mention';
import { useSaveNote } from '../components/saveNote';
import { Activity as ActivityIcon, ArrowDown, ArrowUp, Bell, Bot, Brain, Check, ChevronDown, ChevronRight, CircleAlert, Clock, Copy, FileText, Globe, Moon, Pencil, Search, SquareTerminal, Upload, Wrench, X } from 'lucide-react';
import { api, ApiError } from '../api';
import { agentLabel, chatTime, cx, modelName } from '../format';
import { m } from '../messages';
import type { AgentOption, Card } from '../types';
import { askSwitch, modelMenuAsked, useModelMenuAsk, useSwitching } from '../components/harness';
import { takeFirstBubble } from '../components/newSession';
import { type UploadProgress } from '../components/UploadBar';
import { supported, unsupported, type Feed } from './feed';
import { CLAUDE_MODELS, ComposerControls, EFFORTS, fmtElapsed, PromptCard, TaskDrawer, TasksPanel, taskName, taskTitle, useExpand } from './Controls';
import { docs, useDoc, useDocSlot } from '../store';
import { taskStore } from '../components/tasks';
import { ChildDrawer } from './Child';
import { pickerArg, slashOf } from './slash';
import type { AskQuestion, ChatEvent, ControlOp, ControlResult, ConversationStatus, Hunk, ScreenKind, Task } from './types';
import { highlight, langOfFile, Markdown } from './Markdown';
import { Partials, StreamText, usePartialIds, usePartialText, usePartialThinking, wordCount } from './stream';

const t = m.chat;
const WINDOW = 70;
/** What "Siguiente sin leer" stops at: what the session said or asked, not its tool rows. */
const UNREAD_STOPS = new Set<ChatEvent['k']>(['text', 'question', 'agent', 'error']);
/** Round 4: where the owner left each thread he scrolled up in, in this browser session (the first block he saw and its
 * height). Opening it again puts him there; at the end, or after a reload, it opens at the end. */
const readPlaces = new Map<string, { id: string; offset: number }>();

// ---------- blocks ----------

type Ev<K extends ChatEvent['k']> = Extract<ChatEvent, { k: K }>;
type ActEv = Ev<'tool'> | Ev<'thinking'> | Ev<'notice'>;
type Block =
  | { t: 'act'; key: string; evs: ActEv[]; u: boolean }
  | { t: 'meta'; key: string; ms: number; copy: string; bare?: boolean }
  | { t: 'steps'; key: string; blocks: Block[]; ms: number; n: number; errors: number }
  | { t: 'divider'; key: string }
  /** Increment 5: the thread switched agents here (a boundary between two native transcripts). */
  | { t: 'switch'; key: string; ev: Ev<'notice'> }
  | { t: 'one'; key: string; ev: Exclude<ChatEvent, ActEv | Ev<'turn'>>; u: boolean };

/** Events → what is drawn: runs of tools and thinking collapse into one row; `at` maps each event id to its block. */
function buildBlocks(events: ChatEvent[], unreadId: string | null): { blocks: Block[]; at: Map<string, number> } {
  const out: Block[] = [];
  const at = new Map<string, number>();
  let act: Extract<Block, { t: 'act' }> | null = null;
  let replyText: string[] = [];
  let unread = false;
  for (const ev of events) {
    if (ev.id === unreadId) {
      act = null;
      unread = true;
      out.push({ t: 'divider', key: 'divider' });
    }
    if (ev.k === 'notice' && ev.from && ev.to) {
      act = null;
      out.push({ t: 'switch', key: ev.id, ev });
      at.set(ev.id, out.length - 1);
      continue;
    }
    if (ev.k === 'tool' || ev.k === 'thinking' || ev.k === 'notice') {
      if (!act) {
        act = { t: 'act', key: `g:${ev.id}`, evs: [], u: unread };
        out.push(act);
      }
      act.evs.push(ev);
      at.set(ev.id, out.length - 1);
      continue;
    }
    act = null;
    if (ev.k === 'turn') {
      const last = out[out.length - 1];
      at.set(ev.id, Math.max(0, out.length - 1));
      if (last?.t === 'one' && last.ev.k === 'text' && ev.ms >= 1000) out.push({ t: 'meta', key: ev.id, ms: ev.ms, copy: replyText.join('\n\n') });
      replyText = [];
      continue;
    }
    if (ev.k === 'user') replyText = [];
    if (ev.k === 'text') replyText.push(ev.md);
    out.push({ t: 'one', key: ev.id, ev, u: unread });
    at.set(ev.id, out.length - 1);
  }
  return { blocks: out, at };
}
const firstId = (b: Block | undefined): string | null => (!b ? null : b.t === 'act' ? b.evs[0].id : b.t === 'one' || b.t === 'switch' ? b.ev.id : b.t === 'steps' ? firstId(b.blocks[0]) : null);

const evsOf = (b: Block): ChatEvent[] => (b.t === 'act' ? b.evs : b.t === 'one' || b.t === 'switch' ? [b.ev] : b.t === 'steps' ? b.blocks.flatMap(evsOf) : []);
/**
 * Forge: a finished turn reads as the owner's message, one line "Trabajó 6 min · 14 pasos" that opens to every step
 * (drawn exactly as before), and the session's last words. The turn still running, a turn with the unread divider and
 * a turn with nothing between the message and the answer stay as they are.
 */
function groupTurns(blocks: Block[], working: boolean, live: Set<string> = new Set(), metas?: Map<string, { ms: number; copy: string }>, keep?: Set<string>): Block[] {
  const out: Block[] = [];
  let i = 0;
  const isUser = (b: Block) => b.t === 'one' && b.ev.k === 'user';
  while (i < blocks.length) {
    if (!isUser(blocks[i])) {
      out.push(blocks[i++]);
      continue;
    }
    let end = i + 1;
    // a switch of agents ends the turn before it (each side of it folds on its own)
    while (end < blocks.length && !isUser(blocks[end]) && blocks[end].t !== 'switch') end++;
    const turn = blocks.slice(i + 1, end);
    const last = end === blocks.length;
    // a turn he watched run in this view stays as he saw it (nothing folds or moves under him); its duration and copy
    // button are its own footer line
    if (live.has(blocks[i].key)) {
      const meta = turn.find((b) => b.t === 'meta') as Extract<Block, { t: 'meta' }> | undefined;
      if (meta) metas?.set(blocks[i].key, { ms: meta.ms, copy: meta.copy });
      out.push(blocks[i], ...turn.filter((b) => b.t !== 'meta'));
      i = end;
      continue;
    }
    // a turn already shown open in this view stays open: folding it later would pull what follows up under him
    if (keep?.has(blocks[i].key)) {
      out.push(blocks[i], ...turn);
      i = end;
      continue;
    }
    // the final answer: the turn's last text (a meta row after it carries its copy button)
    let answer = turn.length - 1;
    while (answer >= 0 && turn[answer].t === 'meta') answer--;
    const finished = !last || (!working && turn.some((b) => b.t === 'meta'));
    const answered = answer >= 0 && turn[answer].t === 'one' && (turn[answer] as Extract<Block, { t: 'one' }>).ev.k === 'text';
    // "Hasta aquí leíste" among the steps goes before their line, so what is new still starts at it
    const before = answered ? turn.slice(0, answer) : turn.filter((b) => b.t !== 'meta');
    const divider = before.find((b) => b.t === 'divider');
    const middle = before.filter((b) => b.t !== 'divider');
    const steps = middle.filter((b) => b.t === 'act' || (b.t === 'one' && b.ev.k !== 'question'));
    if (!finished || steps.length < 1 || steps.length !== middle.length) {
      if (!finished) keep?.add(blocks[i].key);
      out.push(blocks[i], ...turn);
      i = end;
      continue;
    }
    const evs = middle.flatMap(evsOf);
    const n = evs.filter((e) => e.k !== 'thinking' && e.k !== 'turn').length;
    const errors = evs.filter((e) => e.k === 'error' || (e.k === 'tool' && (e.error || e.status === 'failed'))).length;
    const meta = turn.find((b) => b.t === 'meta') as Extract<Block, { t: 'meta' }> | undefined;
    const user = blocks[i] as Extract<Block, { t: 'one' }>;
    const startAt = Date.parse(user.ev.at ?? '');
    const lastEv = evs[evs.length - 1];
    const endAt = Date.parse(lastEv?.at ?? '') + ((lastEv as { ms?: number } | undefined)?.ms ?? 0);
    const ms = meta?.ms ?? (Number.isFinite(startAt) && Number.isFinite(endAt) && endAt > startAt ? endAt - startAt : 0);
    out.push(blocks[i], ...(divider ? [divider] : []), { t: 'steps', key: `s:${middle[0].key}`, blocks: middle, ms, n: Math.max(n, 1), errors });
    for (const b of answered ? turn.slice(answer) : turn.filter((x) => x.t === 'meta')) out.push(b.t === 'meta' ? { ...b, bare: true } : b);
    i = end;
  }
  return out;
}
/** Older pages start at a human turn, so a block's key stays the same when they are put before it. */
const keyOf = (b: Block | undefined) => b?.key ?? null;
/** The first block whose bottom is below `top` (the scroller's top edge): binary search, the blocks are in order. */
function firstInView(el: HTMLElement, top: number): HTMLElement | null {
  const nodes = el.querySelectorAll<HTMLElement>('.cbk[data-id]');
  let lo = 0;
  let hi = nodes.length - 1;
  let found: HTMLElement | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (nodes[mid].getBoundingClientRect().bottom > top) {
      found = nodes[mid];
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return found;
}

// What deep rows need from the view: the card, the background task of a tool call, the screen, answering keys.
interface Ctx {
  cardId: string;
  /** false inside a task drawer: its events are not the main transcript's, so the expand route does not know them. */
  expand: boolean;
  taskOf: (toolEventId: string) => Task | undefined;
  openTask: (task: Task) => void;
  screen: ScreenKind | null;
  answer: (option: number) => void;
  onTerminal: () => void;
  /** Live text: the partial text a protocol session is writing, and which text events arrived while he looked. */
  partials: Partials | null;
  fresh: (eventId: string) => boolean;
  /** Words of a text already on screen before this block shows it (streamed under another id): its reveal goes on from there. */
  shownBefore: (eventId: string) => number;
  /** The background tasks are not read yet: a subagent in a live turn keeps the room of its "Ver progreso". */
  tasksPending?: boolean;
}
const ChatCtx = createContext<Ctx>({ cardId: '', expand: true, taskOf: () => undefined, openTask: () => {}, screen: null, answer: () => {}, onTerminal: () => {}, partials: null, fresh: () => false, shownBefore: () => 0 });

/** A message of the session: revealed word by word while it is written or when it just arrived; else as it is. */
function TextBlock({ ev }: { ev: Ev<'text'> }) {
  const ctx = useContext(ChatCtx);
  const partial = usePartialText(ctx.partials, ev.id);
  // decided once, when the block appears: a message already there when the thread opened shows at once
  const [animate] = useState(() => partial !== null || ctx.fresh(ev.id) || ctx.shownBefore(ev.id) > 0);
  // text written before this view watched (a reconnection's first frames) shows at once; a block taking over a streamed
  // one goes on from where that one was
  const [from] = useState(() => (partial !== null && ctx.partials?.wasBefore(ev.id) ? wordCount(partial) : ctx.shownBefore(ev.id)));
  return <StreamText text={partial ?? ev.md} streaming={partial !== null} animate={animate} from={from} className="md ctext" />;
}

/** "Ver progreso": the background task a tool call started (its output, or a subagent's or Codex agent's steps). */
function Progress({ eventId }: { eventId: string }) {
  const ctx = useContext(ChatCtx);
  const task = ctx.taskOf(eventId);
  if (!task) return null;
  const child = task.kind === 'agent' || task.kind === 'lane';
  return (
    <button className="cprog" onClick={() => ctx.openTask(task)} data-task={task.id}>
      {task.status === 'running' ? <Spinner size={13} /> : <ActivityIcon size={13} aria-hidden="true" />}
      {child && task.status !== 'running' ? t.viewSteps : t.viewProgress}
    </button>
  );
}

// ---------- formatting ----------

export function dur(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 1) return '';
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return s % 60 ? `${min} min ${s % 60} s` : `${min} min`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
}

const span = (evs: ActEv[]) => {
  const a = Date.parse(evs[0].at ?? '');
  const lastEv = evs[evs.length - 1];
  const b = Date.parse(lastEv.at ?? '') + ((lastEv as { ms?: number }).ms ?? 0);
  return Number.isFinite(a) && Number.isFinite(b) && b > a ? b - a : evs.reduce((s, e) => s + ((e as { ms?: number }).ms ?? 0), 0);
};

function actSummary(evs: ActEv[]): { text: string; errors: number; onlyThinking: boolean } {
  const n = { bash: 0, read: 0, search: 0, web: 0, wait: 0, tool: 0, notice: 0, think: 0, thinkMs: 0 };
  let errors = 0;
  for (const e of evs) {
    if (e.k === 'thinking') {
      n.think++;
      n.thinkMs += e.ms ?? 0;
    } else if (e.k === 'notice') {
      n.notice++;
      if (e.error) errors++;
    } else {
      if (e.error || e.status === 'failed') errors++;
      if (e.kind === 'bash') n.bash++;
      else if (e.kind === 'read') n.read++;
      else if (e.kind === 'search') n.search++;
      else if (e.kind === 'web') n.web++;
      else if (e.kind === 'wait') n.wait++;
      else n.tool++;
    }
  }
  const parts: string[] = [];
  if (n.bash) parts.push(t.ran(n.bash));
  if (n.read) parts.push(t.read(n.read));
  if (n.search) parts.push(t.searched(n.search));
  if (n.web) parts.push(t.web(n.web));
  if (n.tool) parts.push(t.used(n.tool));
  if (n.wait) parts.push(t.waited);
  if (n.notice) parts.push(t.notices(n.notice));
  const onlyThinking = !parts.length;
  if (onlyThinking) return { text: t.thought(dur(n.thinkMs)), errors, onlyThinking };
  const d = dur(span(evs));
  return { text: [parts.slice(0, 3).join(' · '), d].filter(Boolean).join(' · '), errors, onlyThinking };
}

const KIND_ICON = { bash: SquareTerminal, read: FileText, search: Search, web: Globe, wait: Clock, mcp: Wrench, other: Wrench, edit: Pencil } as const;

// ---------- pieces ----------

function UserBubble({ ev }: { ev: Ev<'user'> }) {
  return (
    <div className={cx('cu', ev.from && 'from')}>
      {ev.from && <div className="cuf">{t.fromSession(ev.from)}</div>}
      <div className="cub">
        {ev.text && <div className="cut">{ev.text}</div>}
        {ev.pasted?.map((p, i) => <Pasted key={i} text={p.text} lines={p.lines} />)}
        {!!ev.images && <div className="cuimg">{t.images(ev.images)}</div>}
      </div>
    </div>
  );
}

/** Text the owner pasted into his message: a quiet line "Texto pegado · N líneas" that opens to the text itself. */
function Pasted({ text, lines }: { text: string; lines: number }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={cx('cpaste', open && 'open')}>
      <button className="cph" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <FileText size={13} aria-hidden="true" />
        <span>{t.pasted(lines)}</span>
        {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
      </button>
      {open && <pre className="cpt">{text}</pre>}
    </div>
  );
}

function Activity({ b, open, toggle, live }: { b: Extract<Block, { t: 'act' }>; open: Set<string>; toggle: (k: string) => void; live: boolean }) {
  const s = actSummary(b.evs);
  const isOpen = open.has(b.key);
  const running = live && b.evs.some((e) => e.k === 'tool' && e.status === 'running');
  const thinkText = s.onlyThinking ? b.evs.map((e) => (e.k === 'thinking' ? e.text : '')).filter(Boolean).join('\n\n') : '';
  const Icon = s.onlyThinking ? Brain : b.evs.every((e) => e.k !== 'tool' || e.kind === 'wait') && b.evs.some((e) => e.k === 'notice') ? Bell : SquareTerminal;
  return (
    <div className={cx('ca', isOpen && 'open')}>
      <button className="cah" aria-expanded={isOpen} onClick={() => toggle(b.key)}>
        {running ? <Spinner size={15} /> : <Icon size={15} aria-hidden="true" />}
        <span className="cat">{s.text}</span>
        {s.errors > 0 && <span className="caerr">{t.withError(s.errors)}</span>}
        {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {isOpen &&
        (s.onlyThinking ? (
          <div className="cathink">{thinkText || t.thoughtHidden}</div>
        ) : (
          <ul className="cal">
            {b.evs.map((e) => (
              <ActItem key={e.id} ev={e} live={live} open={open.has(e.id)} toggle={() => toggle(e.id)} />
            ))}
          </ul>
        ))}
    </div>
  );
}

function ActItem({ ev, open, toggle, live }: { ev: ActEv; open: boolean; toggle: () => void; live: boolean }) {
  if (ev.k === 'thinking') {
    return (
      <li className="cai think">
        <button className="caib" aria-expanded={open} onClick={toggle} disabled={!ev.text}>
          <Brain size={14} aria-hidden="true" />
          <span className="l">{t.thought(dur(ev.ms))}</span>
        </button>
        {open && ev.text && <div className="cathink">{ev.text}</div>}
      </li>
    );
  }
  if (ev.k === 'notice') {
    return (
      <li className={cx('cai', ev.error && 'err')}>
        <div className="caib static">
          <Bell size={14} aria-hidden="true" />
          <span className="l">{ev.text}</span>
        </div>
      </li>
    );
  }
  return <ToolItem ev={ev} open={open} toggle={toggle} live={live} />;
}

function ToolItem({ ev, open, toggle, live }: { ev: Ev<'tool'>; open: boolean; toggle: () => void; live: boolean }) {
  const ctx = useContext(ChatCtx);
  const Icon = KIND_ICON[ev.kind] ?? Wrench;
  const failed = ev.error || ev.status === 'failed';
  const running = live && ev.status === 'running';
  // The public feed carries the command's description, its file and the first line of its output; opening the row
  // reads the full (capped, redacted) command and output from the expand route.
  const full = useExpand(ctx.cardId, ev.id, open && ctx.expand);
  const cmd = full?.command || ev.cmd;
  const out = full?.output || ev.out || ev.summary;
  const has = true;
  return (
    <li className={cx('cai', failed && 'err')} data-status={ev.status}>
      <button className="caib" aria-expanded={open} onClick={toggle} disabled={!has}>
        {running ? <Spinner size={14} /> : <Icon size={14} aria-hidden="true" />}
        <span className="l">{ev.label || ev.name}</span>
        {ev.bg && <span className="bgk">{t.background}</span>}
        {failed && <CircleAlert size={13} className="x" aria-label={t.failedTool} />}
        <span className="d">{running ? t.running : dur(ev.ms)}</span>
      </button>
      {open && has && (
        <div className="caio">
          {cmd && (ev.kind === 'bash' ? <pre className="cmd" dangerouslySetInnerHTML={{ __html: highlight(cmd, 'bash') }} /> : <pre className="cmd">{cmd}</pre>)}
          {!cmd && ev.path && <pre className="cmd">{ev.path}</pre>}
          {!cmd && !ev.path && <pre className="cmd">{ev.label || ev.name}</pre>}
          {out ? <pre className="out">{out}</pre> : full === undefined && ctx.expand && supported('expand') ? <p className="cenone">{m.loading}</p> : <p className="cenone">{running ? t.noOutputYet : t.noOutput}</p>}
          {full?.truncated && <p className="cenone">{t.outputCut}</p>}
          <Progress eventId={ev.id} />
        </div>
      )}
    </li>
  );
}

function Diff({ hunks, created, file }: { hunks: Hunk[]; created?: boolean; file: string }) {
  const lang = langOfFile(file);
  return (
    <div className="dfw">
      <table className="df">
        <tbody>
          {hunks.map((h, hi) => {
            let o = h.oldStart;
            let n = h.newStart;
            return (
              <Fragment key={hi}>
                {!created && (
                  <tr className="dfh">
                    <td colSpan={3}>{`@@ −${h.oldStart} +${h.newStart} @@`}</td>
                  </tr>
                )}
                {h.lines.map((l, li) => {
                  const sign = l[0];
                  const kind = sign === '+' ? 'a' : sign === '-' ? 'r' : 'c';
                  const on = kind === 'a' ? '' : String(o++);
                  const nn = kind === 'r' ? '' : String(n++);
                  return (
                    <tr key={li} className={kind}>
                      {!created && <td className="ln">{on}</td>}
                      <td className="ln">{nn}</td>
                      <td className="tx">
                        <span className="sg">{kind === 'a' ? '+' : kind === 'r' ? '−' : ' '}</span>
                        {lang ? <span dangerouslySetInnerHTML={{ __html: highlight(l.slice(1) || ' ', lang) }} /> : l.slice(1) || ' '}
                      </td>
                    </tr>
                  );
                })}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function EditRow({ ev, open, toggle }: { ev: Ev<'edit'>; open: boolean; toggle: () => void }) {
  const label = ev.created ? t.created(ev.file) : ev.rewrote ? t.rewrote(ev.file) : t.edited(ev.file);
  const failed = ev.error || ev.status === 'failed';
  const note = ev.out || ev.summary;
  const has = ev.hunks.length > 0 || !!note;
  return (
    <div className={cx('ce', open && 'open')}>
      <button className="cah" aria-expanded={open} onClick={toggle} title={ev.path}>
        <Pencil size={15} aria-hidden="true" />
        <span className="cat">{label}</span>
        {ev.add > 0 && <span className="pa">+{ev.add}</span>}
        {ev.del > 0 && <span className="pr">−{ev.del}</span>}
        {failed && <CircleAlert size={13} className="x" aria-label={t.failedTool} />}
        {has && (open ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}
      </button>
      {open && (
        <div className="cebody">
          <div className="cepath">{ev.path}</div>
          {ev.hunks.length ? <Diff hunks={ev.hunks} created={ev.created} file={ev.file} /> : <p className="cenone">{note || t.noDiff}</p>}
          {ev.cut && <p className="cenone">{t.diffCut}</p>}
        </div>
      )}
    </div>
  );
}

function AgentBlock({ ev, open, toggle, reserve }: { ev: Ev<'agent'>; open: boolean; toggle: () => void; reserve?: boolean }) {
  const { tasksPending } = useContext(ChatCtx);
  return (
    <div className={cx('cg', open && 'open')}>
      <button className="cgh" aria-expanded={open} onClick={toggle}>
        <span className="cgi">
          <Bot size={15} aria-hidden="true" />
        </span>
        <span className="cgt">
          <span className="k">{ev.background ? t.agentBackground : t.agent}</span>
          <span className="n">{ev.description}</span>
        </span>
        <span className={cx('cgs', ev.status)}>
          {ev.status === 'running' ? (
            <>
              <Spinner size={13} />
              {t.agentRunning}
            </>
          ) : ev.status === 'failed' ? (
            t.agentFailed
          ) : (
            t.agentDone(dur(ev.ms))
          )}
        </span>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      <div className={cx('cgx', reserve && tasksPending && 'reserve')}>
        <Progress eventId={ev.id} />
      </div>
      {open && (
        <div className="cgb">
          {ev.prompt && (
            <>
              <div className="lab">{t.brief}</div>
              <pre className="cgp">{ev.prompt}</pre>
            </>
          )}
          {ev.result ? (
            <>
              <div className="lab">{t.result}</div>
              <Markdown text={ev.result} className="md small" />
            </>
          ) : (
            <p className="cenone">{ev.status === 'running' ? t.agentNoResultYet : t.agentNoResult}</p>
          )}
        </div>
      )}
    </div>
  );
}

/** A question the agent asked (AskUserQuestion). Answering from here is step 4; until then the terminal answers. */
function QuestionCard({ ev, pending, onTerminal }: { ev: Ev<'question'>; pending: boolean; onTerminal: () => void }) {
  const ctx = useContext(ChatCtx);
  const answers = ev.answers;
  // buttons type into the pane's menu, so only when the screen shows this question (one question, one choice)
  const answerable = pending && ctx.screen === 'question' && ev.questions.length === 1 && !ev.questions[0].multi;
  return (
    <div className={cx('cq', pending && 'live')}>
      {ev.questions.map((q: AskQuestion, qi) => {
        const chosen = answers?.[q.q];
        return (
          <div key={qi} className="cqq">
            {q.header && <span className="cqk">{q.header}</span>}
            <p className="cqt">{q.q}</p>
            <div className="cqo">
              {q.options.map((o) => {
                const on = !!chosen && chosen.split(', ').includes(o.label);
                return (
                  <button key={o.label} className={cx('cqb', on && 'on')} disabled={!answerable} onClick={() => ctx.answer(q.options.indexOf(o))}>
                    <span className="l">
                      {on && <Check size={14} aria-hidden="true" />}
                      {o.label}
                    </span>
                    {o.description && <span className="s">{o.description}</span>}
                  </button>
                );
              })}
            </div>
            {chosen && !q.options.some((o) => chosen.split(', ').includes(o.label)) && (
              <p className="cqa">
                {t.answered}: «{chosen}»
              </p>
            )}
            {!pending && !answers && <p className="cqa">{t.answeredInChat}</p>}
          </div>
        );
      })}
      {pending && (
        <div className="cpa">
          <button className={cx('btn sm', answerable && 'quiet')} onClick={onTerminal}>
            <SquareTerminal size={14} />
            {answerable ? t.otherInTerminal : t.answerInTerminal}
          </button>
        </div>
      )}
    </div>
  );
}

const BlockView = memo(function BlockView({ b, open, toggle, pendingQ, live, onTerminal, running }: { b: Block; open: Set<string>; toggle: (k: string) => void; pendingQ: string | null; live: boolean; onTerminal: () => void; /** In the turn that runs now: each step on its own line as it starts. */ running?: boolean }) {
  if (b.t === 'divider')
    return (
      <div className="cdiv" id="unread">
        <span>{t.readHere}</span>
      </div>
    );
  if (b.t === 'meta') return <Meta ms={b.ms} copy={b.copy} bare={b.bare} />;
  if (b.t === 'switch') return <SwitchLine ev={b.ev} />;
  if (b.t === 'steps') return <TurnSteps b={b} open={open} toggle={toggle} pendingQ={pendingQ} onTerminal={onTerminal} />;
  if (b.t === 'act' && running) {
    const steps = b.evs.filter((e) => e.k !== 'thinking');
    if (!steps.length) return null;
    return (
      <ul className="cal live">
        {steps.map((e) => (
          <ActItem key={e.id} ev={e} live open={open.has(e.id)} toggle={() => toggle(e.id)} />
        ))}
      </ul>
    );
  }
  if (b.t === 'act') return <Activity b={b} open={open} toggle={toggle} live={live} />;
  const ev = b.ev;
  switch (ev.k) {
    case 'user':
      return <UserBubble ev={ev} />;
    case 'text':
      return <TextBlock ev={ev} />;
    case 'edit':
      return <EditRow ev={ev} open={open.has(ev.id)} toggle={() => toggle(ev.id)} />;
    case 'agent':
      return <AgentBlock ev={ev} open={open.has(ev.id)} toggle={() => toggle(ev.id)} reserve={running} />;
    case 'question':
      return <QuestionCard ev={ev} pending={pendingQ === ev.id} onTerminal={onTerminal} />;
    case 'compact':
      return (
        <div className="cx">
          <span>{ev.tokens ? t.compactedTokens(Math.round(ev.tokens / 1000)) : t.compacted}</span>
        </div>
      );
    case 'command':
      return (
        <div className="cmdl">
          <span>{ev.text}</span>
        </div>
      );
    case 'error':
      return (
        <div className="cerr" role="note">
          <CircleAlert size={15} aria-hidden="true" />
          <span>{ev.text}</span>
        </div>
      );
    default:
      return null;
  }
});

/** Increment 5: "Cambió de Claude Code a Codex · GPT-6 Sol · 14:02", from the boundary's facts (not its text). */
function SwitchLine({ ev }: { ev: Ev<'notice'> }) {
  const agents = useContext(AgentsContext);
  const time = ev.at ? chatTime(ev.at, Date.now()) : '';
  const text = [m.forge.harness.changed(agentLabel(ev.from ?? null, agents), agentLabel(ev.to ?? null, agents)), modelName(ev.model ?? null), time].filter(Boolean).join(' · ');
  return (
    <div className="cx cswitch" role="separator" aria-label={text}>
      <span>{text}</span>
    </div>
  );
}
/** The fleet's agents (their labels), for what the conversation names. */
const AgentsContext = createContext<AgentOption[]>([]);

/** A finished turn's steps in one line ("Trabajó 6 min · 14 pasos"); opened, each step as the conversation draws it. */
function TurnSteps({ b, open, toggle, pendingQ, onTerminal }: { b: Extract<Block, { t: 'steps' }>; open: Set<string>; toggle: (k: string) => void; pendingQ: string | null; onTerminal: () => void }) {
  const isOpen = open.has(b.key);
  const d = dur(b.ms);
  return (
    <div className={cx('csteps', isOpen && 'open')}>
      <button className="cstb" aria-expanded={isOpen} onClick={() => toggle(b.key)}>
        <span>{[d ? t.worked(d) : t.worked(''), t.steps(b.n)].join(' · ')}</span>
        {b.errors > 0 && <span className="caerr">{t.withError(b.errors)}</span>}
        <ChevronRight size={13} className="chev" aria-hidden="true" />
      </button>
      {isOpen && (
        <div className="cstl">
          {b.blocks.map((x) => (
            <div key={x.key} className={cx('cbk', `k-${x.t === 'one' ? x.ev.k : x.t}`)} data-id={firstId(x) ?? undefined}>
              <BlockView b={x} open={open} toggle={toggle} pendingQ={pendingQ} live={false} onTerminal={onTerminal} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Meta({ ms, copy, bare }: { ms: number; copy: string; bare?: boolean }) {
  const [done, setDone] = useState(false);
  if (bare && !copy) return null;
  return (
    <div className="cmeta">
      {!bare && <span>{t.worked(dur(ms))}</span>}
      {copy && (
        <button
          className="cmc"
          aria-label={t.copyReply}
          title={t.copyReply}
          onClick={() =>
            void navigator.clipboard?.writeText(copy).then(
              () => {
                setDone(true);
                setTimeout(() => setDone(false), 1400);
              },
              () => undefined,
            )
          }
        >
          {done ? <Check size={13} /> : <Copy size={13} />}
        </button>
      )}
    </div>
  );
}

// ---------- the view ----------

interface Pending {
  key: string;
  text: string;
  files: { name: string; url?: string }[];
  state: 'sending' | 'sent';
  /** When he sent it: the turn it starts counts from here until the transcript has it. */
  sentAt?: string;
  /** Sent while the session worked: it shows in the box's queue row, not as a bubble, until the transcript has it. */
  queued: boolean;
  /** User events on screen when it was sent: the first new one is this message in the transcript. */
  users: number;
}

const hasFiles = (dt: DataTransfer | null) => !!dt && Array.from(dt.types).includes('Files');

/** ms since the current turn started, ticking every second while it works: the status line's own count when the
 * server read it (moved forward from when it was read), else since the card started working. */
function useElapsed(base: { ms: number; at: string } | null, since: string | null | undefined, on: boolean): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [on]);
  if (!on) return null;
  const read = base ? Date.parse(base.at) : NaN;
  if (base && Number.isFinite(read)) return Math.max(0, base.ms + now - read);
  const at = since ? Date.parse(since) : NaN;
  return Number.isFinite(at) ? Math.max(0, now - at) : null;
}

/**
 * A turn he watches run, drawn like a terminal (the owner's report 2026-11-13: nothing may jump): what is on screen only
 * ever grows at the end. Its head is one line, "Trabajando · 41 s" over a hairline, that becomes "Trabajó 2 min 14 s ·
 * 9 pasos" in place when the turn ends; its foot is one fixed-height line at the bottom that says what it does now
 * ("Pensando", or the line the terminal is writing) and becomes the turn's copy button in place. Neither is ever
 * removed while the turn runs, and the turn does not fold while he looks at it.
 */
function TurnHead({ running, status, startedAt, ms, steps }: { running: boolean; status: ConversationStatus | null; startedAt: string | null | undefined; ms: number | null; steps: number }) {
  const elapsed = useElapsed(status?.working?.elapsedMs != null ? { ms: status.working.elapsedMs, at: status.observedAt } : null, startedAt, running);
  // the time it ran, kept when it stops (the transcript's own duration wins once it has it)
  const last = useRef<number | null>(null);
  if (running && elapsed != null) last.current = elapsed;
  const done = ms ?? last.current;
  return (
    <div className="cbk k-work" data-running={running ? '1' : '0'}>
      <div className="cwork" role="status">
        {running ? <Spinner size={14} /> : <Check size={14} aria-hidden="true" />}
        <span>{running ? t.working(elapsed != null && elapsed >= 1000 ? fmtElapsed(elapsed) : '') : [t.worked(dur(done ?? undefined)), t.steps(Math.max(1, steps))].join(' · ')}</span>
      </div>
    </div>
  );
}
function TurnFoot({ running, label, quiet, copy }: { running: boolean; label: string | null; quiet: boolean; copy: string | null }) {
  return (
    <div className="cbk k-foot" data-running={running ? '1' : '0'}>
      <div className="cturnf" role="status" aria-live="polite">
        {running ? (
          label ? (
            <span className="lbl" title={label}>
              {label}
            </span>
          ) : quiet ? null : (
            <span className="cthink">
              <span className="shim">{t.thinkingShort}</span>
            </span>
          )
        ) : (
          copy && <Meta ms={0} copy={copy} bare />
        )}
      </div>
    </div>
  );
}
/** The line the terminal is writing now, as one short line (its last line with words; the bullet the CLI draws left out). */
const liveLine = (text: string | null) => {
  if (!text) return null;
  const lines = text.split('\n').map((l) => l.replace(/^[\s●⏺⎿·*✻>$]+/u, '').trim()).filter(Boolean);
  return lines.at(-1)?.slice(0, 200) ?? null;
};

export function ChatView({ card, feed, models, agents, active, touch, seenAtOpen, onTerminal, toast, bottom, answerWith, placeholder }: { card: Card; feed: Feed; models: string[]; agents: AgentOption[]; active: boolean; touch: boolean; seenAtOpen: string | null; onTerminal: () => void; toast: (text: string) => void; bottom?: React.ReactNode; answerWith?: ((text: string) => Promise<boolean>) | null; placeholder?: string }) {
  const { events, live, phase: status, status: line, tasks, tasksNext, taskCounts } = feed;
  const [tasksOpen, setTasksOpen] = useState(false);
  // Forge: a task's steps open in the document panel; this view draws them there (it holds the stream they come by)
  const doc = useDoc();
  const slot = useDocSlot();
  const known = useRef<Task | null>(null);
  const drawerId = doc?.kind === 'task' && doc.cardId === card.id ? doc.taskId : null;
  const found = drawerId ? (tasks?.find((x) => x.id === drawerId) ?? taskStore.get(card.id)?.find((x) => x.id === drawerId) ?? (known.current?.id === drawerId ? known.current : null)) : null;
  if (found) known.current = found;
  const drawer = drawerId ? found : null;
  // the list's rows read this card's tasks from the same store
  useEffect(() => {
    if (tasks) taskStore.set(card.id, tasks);
  }, [card.id, tasks]);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [unreadId, setUnreadId] = useState<string | null>(null);
  const [nav, setNav] = useState({ next: false, end: false, above: 0, news: false, fresh: 0 });
  const newsRef = useRef(false);
  // messages (his, from any device, and the session's) that arrived while he read above: their count and the first one
  const newSince = useRef<{ count: number; first: string | null }>({ count: 0, first: null });
  const [files, setFiles] = useState<Attachment[]>([]);
  // round 4: a session he just started shows his first message until its transcript has it
  const [pending, setPending] = useState<Pending[]>(() => {
    const first = takeFirstBubble(card.id);
    return first ? [{ key: 'first', text: first, files: [], state: 'sent', users: 0, queued: false }] : [];
  });
  const [dropping, setDropping] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const prevHeight = useRef<number | null>(null);
  const placed = useRef(false);
  const wantOlder = useRef(false);
  const lastSeenEnd = useRef<string | null>(null);

  // the screen says it when the server reads it (only a live status line or "esc to interrupt" is running); a server
  // without the status route leaves the board's own reading of the card
  const screen = line?.screen?.kind ?? null;
  const working = line ? screen === 'running' : card.turn === 'working' || card.agentState === 'busy';
  // a dialog on screen: what is typed would answer it (Enter picks an option), so the composer waits
  const dialog = screen === 'question' || screen === 'permission' || screen === 'planApproval' || screen === 'menu';

  // "Escribiendo…": the pane's in-progress text, until the block it becomes is in the transcript
  const textCount = useMemo(() => events.reduce((n, e) => n + (e.k === 'text' ? 1 : 0), 0), [events]);
  const liveAtText = useRef<{ count: number; live: string | null }>({ count: textCount, live: null });
  if (liveAtText.current.count !== textCount) liveAtText.current = { count: textCount, live };
  const writing = live && live !== liveAtText.current.live ? live : null;
  // the pane's live text was on screen: the message it becomes shows at once (it was already read word by word)
  const writingAt = useRef(0);
  if (writing) writingAt.current = Date.now();

  // Unread starts after the owner's last message, when what follows is newer than his last visit.
  const firstUnread = (): string | null => {
    let from = -1;
    for (let i = events.length - 1; i >= 0; i--)
      if (events[i].k === 'user') {
        from = i + 1 < events.length ? i + 1 : -1;
        break;
      }
    const seen = seenAtOpen ? Date.parse(seenAtOpen) : NaN;
    if (from >= 0 && Number.isFinite(seen)) while (from < events.length && Date.parse(events[from].at ?? '') <= seen) from++;
    return from >= 0 && from < events.length ? events[from].id : null;
  };
  const unreadDecided = useRef(false);

  // a protocol session's text still being written is a block of its own at the end, with the id its final event will
  // have: that event takes the same block, so nothing remounts
  const partialIds = usePartialIds(feed.partials);
  const thinkingNow = usePartialThinking(feed.partials);
  // his message is on its way (not in the transcript yet): the turn that runs is that one, after his bubble
  const ahead = pending.some((p) => !p.queued && (p.state === 'sending' || p.state === 'sent'));
  // the turns he watched run in this view (by their first block's key): they stay as he saw them
  const liveTurns = useRef(new Set<string>());
  // the turns shown open (not folded) in this view: they never fold while he looks
  const keptOpen = useRef(new Set<string>());
  const [liveVersion, setLiveVersion] = useState(0);
  const { blocks, metas } = useMemo(() => {
    const have = new Set(events.map((e) => e.id));
    const extra = partialIds.filter((id) => !have.has(id)).map((id): ChatEvent => ({ id, k: 'text', md: '' }));
    const built = buildBlocks(extra.length ? [...events, ...extra] : events, unreadId);
    if (working && !ahead) {
      for (let i = built.blocks.length - 1; i >= 0; i--) {
        const b = built.blocks[i];
        if ((b.t === 'one' && b.ev.k === 'user') || b.t === 'switch') {
          liveTurns.current.add(b.key);
          break;
        }
      }
    }
    const metas = new Map<string, { ms: number; copy: string }>();
    return { blocks: groupTurns(built.blocks, working && !ahead, liveTurns.current, metas, keptOpen.current), metas };
  }, [events, unreadId, working, partialIds, ahead, liveVersion]);
  // each block's live turn (the key of the block that starts it), and where each live turn ends
  const turnOf = useMemo(() => {
    const of: (string | null)[] = [];
    const lastOf = new Map<string, number>();
    let cur: string | null = null;
    blocks.forEach((b, i) => {
      if ((b.t === 'one' && b.ev.k === 'user') || b.t === 'switch' || b.t === 'steps') cur = liveTurns.current.has(b.key) ? b.key : null;
      of.push(cur);
      if (cur) lastOf.set(cur, i);
    });
    return { of, lastOf };
  }, [blocks]);
  // the newest live turn: it runs while the session works, or until anything of its answer arrives after his message
  const lastLive = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i--) if (turnOf.of[i] && blocks[i].key === turnOf.of[i]) return i;
    return -1;
  }, [blocks, turnOf]);
  // text events that arrive while he looks are revealed word by word; what was there when the thread opened (and older
  // pages) shows at once
  const seenIds = useRef<Set<string> | null>(null);
  const freshIds = useRef(new Set<string>());
  const lastKnown = useRef<string | null>(null);
  if (seenIds.current && events.length) {
    const from = lastKnown.current ? events.findIndex((e) => e.id === lastKnown.current) : -1;
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (seenIds.current.has(e.id)) continue;
      seenIds.current.add(e.id);
      if (from >= 0 && i > from && e.k === 'text' && Date.now() - writingAt.current > 3000) freshIds.current.add(e.id);
    }
    lastKnown.current = events.at(-1)?.id ?? lastKnown.current;
  }
  // the window opens on the newest blocks (and the unread divider) and grows upwards while scrolling up; once placed,
  // an anchor (the first event shown) keeps it where it is while new blocks arrive at the end
  const dividerAt = blocks.findIndex((b) => b.t === 'divider');
  const initialFirst = Math.max(0, Math.min(blocks.length - WINDOW, dividerAt >= 0 ? dividerAt - 6 : Infinity));
  const anchorAt = anchor === null ? -1 : blocks.findIndex((b) => b.key === anchor);
  const first = anchorAt >= 0 ? anchorAt : initialFirst;
  const shown = blocks.slice(first);
  // the last block that can still be running: tools before the newest text are history
  const liveBlock = working ? blocks.length - 1 : -1;

  // the newest question with no recorded answer, while the screen shows it or the card waits for the owner
  const pendingQ = useMemo(() => {
    if (!(screen === 'question' || card.agentState === 'waiting' || card.need === 'ask' || card.turn === 'you')) return null;
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.k === 'question') return e.answers ? null : e.id;
      if (e.k === 'user') return null;
    }
    return null;
  }, [events, screen, card.agentState, card.need, card.turn]);

  const toggle = useCallback((k: string) => {
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
  }, []);

  // Where the owner is reading, taken while the view is on screen: the first block in view and how far it sits from
  // the top, or the end. A view behind the Terminal tab is `display: none`, which drops its scroll offset (it reads 0
  // there), so this is what brings him back to the same place.
  const reading = useRef<{ id: string | null; offset: number; top: number; bottom: boolean } | null>(null);
  const placeBack = useRef<{ id: string; offset: number } | null>(null);
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el || !el.clientHeight || placeBack.current) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    atBottom.current = bottom < 80;
    const view = el.getBoundingClientRect();
    const firstShown = firstInView(el, view.top);
    reading.current = { id: firstShown?.dataset.id ?? null, offset: firstShown ? firstShown.getBoundingClientRect().top - view.top : 0, top: el.scrollTop, bottom: atBottom.current };
    // where he left this thread, for the next time it opens in this browser session (at the end: nothing to keep)
    if (atBottom.current || !firstShown?.dataset.id) readPlaces.delete(card.id);
    else readPlaces.set(card.id, { id: firstShown.dataset.id, offset: reading.current.offset });
    const unread = [...el.querySelectorAll<HTMLElement>('[data-u="1"]')];
    const next = unread.some((n) => n.getBoundingClientRect().top > view.bottom - 24);
    const div = el.querySelector<HTMLElement>('#unread');
    const above = div && div.getBoundingClientRect().bottom < view.top ? unread.filter((n) => n.getBoundingClientRect().bottom < view.top).length : 0;
    if (atBottom.current) {
      newsRef.current = false;
      newSince.current = { count: 0, first: null };
    }
    const news = newsRef.current;
    const fresh = newSince.current.count;
    setNav((p) => (p.next === next && p.end === bottom > 400 && p.above === above && p.news === news && p.fresh === fresh ? p : { next, end: bottom > 400, above, news, fresh }));
  }, [card.id]);

  // first paint (round 4): at the end, always, unless the owner scrolled up in this thread earlier in this browser
  // session and left it there: then exactly that place. "Hasta aquí leíste" stays where it is, and "N nuevos ↑" leads to
  // it when it is above the screen.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || status !== 'ready' || placed.current || !active) return;
    if (!unreadDecided.current) {
      unreadDecided.current = true;
      const id = firstUnread();
      // the divider is drawn first; this effect runs again with it
      if (id) return setUnreadId(id);
    }
    placed.current = true;
    seenIds.current = new Set(events.map((e) => e.id));
    lastKnown.current = events.at(-1)?.id ?? null;
    lastSeenEnd.current = events.at(-1)?.id ?? null;
    const saved = readPlaces.get(card.id);
    const at = saved ? blocks.findIndex((b) => firstId(b) === saved.id) : -1;
    if (saved && at >= 0) {
      placeBack.current = saved;
      setAnchor(keyOf(blocks[Math.max(0, Math.min(at - 6, initialFirst))]));
      return;
    }
    setAnchor(keyOf(blocks[initialFirst]));
    el.scrollTop = el.scrollHeight;
    measure();
  }, [status, events, active, blocks, initialFirst, measure]);
  // the place it is restored to is drawn in the window: put that block at the height it had
  useLayoutEffect(() => {
    const el = scroller.current;
    const r = placeBack.current;
    if (!el || !r) return;
    const node = el.querySelector<HTMLElement>(`.cbk[data-id="${CSS.escape(r.id)}"]`);
    if (!node) return;
    placeBack.current = null;
    el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - r.offset;
    measure();
  });

  // older blocks shown: keep what is on screen where it is
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && prevHeight.current != null) {
      el.scrollTop += el.scrollHeight - prevHeight.current;
      prevHeight.current = null;
    }
  }, [first, blocks.length]);

  const reveal = useCallback(
    (from: number) => {
      const el = scroller.current;
      if (!el || from <= 0) return;
      prevHeight.current = el.scrollHeight;
      setAnchor(keyOf(blocks[Math.max(0, from - WINDOW)]));
    },
    [blocks],
  );
  // an older page arrived while the owner waits at the top: show it right away
  useEffect(() => {
    if (wantOlder.current && first > 0 && !feed.loadingOlder) {
      wantOlder.current = false;
      reveal(first);
    }
  }, [first, feed.loadingOlder, reveal]);

  // back from the Terminal tab: the same block at the same height, or the end (with what arrived meanwhile) when he was
  // there. Before the effect below, which follows the end and measures: it must not take the hidden view's 0 first.
  const wasActive = useRef(active);
  useLayoutEffect(() => {
    const el = scroller.current;
    const back = active && !wasActive.current;
    wasActive.current = active;
    const r = reading.current;
    if (!el || !back || !r || !placed.current) return;
    atBottom.current = r.bottom;
    if (r.bottom) {
      el.scrollTop = el.scrollHeight;
      // shown again, the view lays out what arrived while it was hidden over the next frames (text revealed while hidden
      // has no size until shown): it keeps following the end until that settles, unless he scrolls away
      const until = performance.now() + 600;
      const follow = () => {
        if (!atBottom.current || !el.clientHeight) return;
        el.scrollTop = el.scrollHeight;
        if (performance.now() < until) requestAnimationFrame(follow);
      };
      requestAnimationFrame(follow);
    } else {
      const node = r.id ? el.querySelector<HTMLElement>(`.cbk[data-id="${CSS.escape(r.id)}"]`) : null;
      el.scrollTop = node ? el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top - r.offset : r.top;
    }
  }, [active]);

  // at the end, the end stays in view while what is drawn grows (a table, an image, the live line), not only when an
  // event arrives
  useEffect(() => {
    const el = scroller.current;
    const body = el?.firstElementChild;
    if (!el || !body) return;
    const ro = new ResizeObserver(() => {
      if (placed.current && !placeBack.current && atBottom.current && el.clientHeight) el.scrollTop = el.scrollHeight;
    });
    ro.observe(body);
    // the composer grows (a waiting message, chips, more lines): the end stays in view too
    ro.observe(el);
    return () => ro.disconnect();
  }, [status]);

  // something new at the end: follow it when the owner is at the end, else it starts the unread part
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !placed.current) return;
    const end = events.at(-1)?.id ?? null;
    if (end !== lastSeenEnd.current) {
      const before = lastSeenEnd.current;
      lastSeenEnd.current = end;
      // read above: "Ir a lo último" offers the end, and "N nuevos" counts the messages that arrived since
      if (!atBottom.current && before) {
        newsRef.current = true;
        const at = events.findIndex((e) => e.id === before);
        const said = (at >= 0 ? events.slice(at + 1) : []).filter((e) => e.k === 'user' || e.k === 'text');
        newSince.current = { count: newSince.current.count + said.length, first: newSince.current.first ?? said[0]?.id ?? null };
      }
      if (!atBottom.current && !unreadId && before) {
        const i = events.findIndex((e) => e.id === before);
        const next = events.slice(i + 1).find((e) => e.k !== 'user');
        if (i >= 0 && next) setUnreadId(next.id);
      }
    }
    if (atBottom.current && active) el.scrollTop = el.scrollHeight;
    measure();
  }, [events, writing, pending, working, active, unreadId, measure]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    if (el.scrollTop < 400 && prevHeight.current == null) {
      if (first > 0) reveal(first);
      else if (feed.hasOlder && !feed.loadingOlder) {
        wantOlder.current = true;
        void feed.loadOlder();
      }
    }
    measure();
  };

  const nextUnread = () => {
    const el = scroller.current;
    if (!el) return;
    const view = el.getBoundingClientRect();
    const target = [...el.querySelectorAll<HTMLElement>('[data-u="1"]')].find((n) => n.getBoundingClientRect().top > view.bottom - 24);
    if (target) el.scrollTo({ top: el.scrollTop + target.getBoundingClientRect().top - view.top - 16, behavior: 'smooth' });
  };
  const toEnd = () => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
  // "N nuevos": to the first message that arrived while he read above
  const toFirstNew = () => {
    const el = scroller.current;
    const id = newSince.current.first;
    const node = el && id ? el.querySelector<HTMLElement>(`.cbk[data-id="${CSS.escape(id)}"]`) : null;
    if (!el || !node) return toEnd();
    el.scrollTo({ top: el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top - 16, behavior: 'smooth' });
  };
  const toDivider = () => {
    const el = scroller.current;
    const div = el?.querySelector<HTMLElement>('#unread');
    if (el && div) el.scrollTo({ top: div.offsetTop - 12, behavior: 'smooth' });
  };

  // a sent message waits as a bubble until the transcript has it (the first user event after it)
  const userCount = useMemo(() => events.reduce((n, e) => n + (e.k === 'user' ? 1 : 0), 0), [events]);
  useEffect(() => {
    let arrived = userCount;
    const keep = pending.filter((p) => {
      if (p.state !== 'sending' && arrived > p.users) {
        arrived--;
        // his message landed: the turn it starts is drawn live from here on (it already showed under his bubble)
        const mine = !p.queued && [...events].reverse().find((e) => e.k === 'user');
        if (mine && !liveTurns.current.has(mine.id)) {
          liveTurns.current.add(mine.id);
          setLiveVersion((v) => v + 1);
        }
        for (const f of p.files) if (f.url) URL.revokeObjectURL(f.url);
        return false;
      }
      return true;
    });
    if (keep.length !== pending.length) setPending(keep);
  }, [userCount, pending, events]);

  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  const [restore, setRestore] = useState<{ text: string; seq: number } | null>(null);
  // round 4: the text the terminal's box already held when a send was refused (his message stays in the composer)
  const [termDraft, setTermDraft] = useState<string | null>(null);
  const sendRef = useRef<((opts: SendOpts) => void) | null>(null);
  // the file on its way (each send's files go one after another), and how to stop every send still uploading
  const [uploading, setUploading] = useState<UploadProgress | null>(null);
  const uploadStops = useRef(new Set<AbortController>());
  const cancelUploads = () => {
    for (const stop of uploadStops.current) stop.abort();
  };
  // the model and effort picker, the permission mode, the "/" menu and the guarded controls are Claude Code's; a Codex
  // conversation writes the same way and stops with Escape
  const claude = card.agent === 'claude' || !card.agent;
  // a protocol session (docs/ref-api.md "Protocol sessions"): text and files go through its worker, model, effort and
  // interrupt through the control route for either agent; no "/" commands, no permission mode
  const protocol = card.transport === 'protocol';
  const modelChoices = claude ? [...CLAUDE_MODELS] : models;
  // A sleeping session (no running pane) shows its saved conversation; what is written to it wakes it first (the same
  // wake a board message uses, one per card however many sends ask) and then goes in exactly like to a live one.
  // (a pane whose program exited counts too: writing resumes it there)
  const asleep = !card.session || card.agentState === 'gone';
  const canWrite = !asleep || !!card.canWake;
  const [waking, setWaking] = useState(false);
  const wakeCall = useRef<Promise<unknown> | null>(null);
  const [stripMenu, setStripMenu] = useState<'model' | 'mode' | null>(null);
  // "+" → Guardar como nota: what is written becomes a note, given to a session or started in one of its own
  const threads = useThreads();
  const note = useSaveNote({
    start: () => ({ agent: card.agent ?? 'claude', model: card.model ?? '', account: 'auto', board: threads.boards.find((b) => b.id === card.board) ?? null }),
    cards: threads.cards,
    toast,
    onTaken: () => {
      draft.set(card.id, '');
      setRestore(null);
      setComposerKey((k) => k + 1);
    },
  });
  const [composerKey, setComposerKey] = useState(0);
  // Increment 5: the thread's ⋯ "Cambiar a …" opens this menu; while a switch runs the composer waits
  const switching = useSwitching(card.id);
  const takeMenuAsk = useModelMenuAsk(card.id);
  const asked = modelMenuAsked(card.id);
  useEffect(() => {
    if (asked && takeMenuAsk()) setStripMenu('model');
  }, [asked, takeMenuAsk]);
  /** What the composer sends: through the control route, as the pinned question's answer, or delivered now (while the
   * session works too: the CLI or the worker queues it and reads it at its next step). */
  const send = (text: string, opts?: SendOpts): boolean => {
    if (!canWrite || dialog) return false;
    // `/model <x>` and `/effort <x>` would save x as the default of every new session of this Claude home: they go
    // through the control route (this session only), or the picker opens when the value is not one it offers
    const asControl = claude && !protocol ? pickerArg(text) : null;
    if (asControl) {
      const value = asControl.op === 'effort' ? EFFORTS.find((e) => e === asControl.value.toLowerCase()) : modelChoices.find((id) => id === asControl.value || modelName(id).toLowerCase() === asControl.value.toLowerCase() || modelName(id).toLowerCase().split(' ')[0] === asControl.value.toLowerCase());
      if (value) void control(asControl.op, value);
      else setStripMenu('model');
      return true;
    }
    // Forge: with a question pinned above, words without files answer it (the server delivers the answer)
    if (answerWith && !files.length && text && !slashOf(text)) {
      void answerWith(text).then((ok) => {
        if (!ok) setRestore({ text, seq: Date.now() });
      });
      return true;
    }
    const sending = files;
    setFiles([]);
    deliver(text, sending, opts);
    return true;
  };
  /** Files first (each saved next to the session), then their paths, the text and Enter in one guarded send; a protocol
   * session takes the text through its worker. */
  const deliver = (text: string, sending: Attachment[], opts?: SendOpts) => {
    const key = nextKey('m');
    setUnreadId(null);
    atBottom.current = true;
    const queued = working;
    const command = claude && !protocol ? slashOf(text) : null;
    setPending((p) => [...p, { key, text, files: sending.map((a) => ({ name: a.file.name, url: a.url })), state: 'sending', users: userCount, queued, sentAt: new Date().toISOString() }]);
    // the files go with a bar over the composer; cancelling gives the text and the files back, like a refused send
    const stop = new AbortController();
    uploadStops.current.add(stop);
    const wake = asleep;
    let wakeFailed = false;
    void (async () => {
      try {
        if (wake) {
          setWaking(true);
          try {
            wakeCall.current ??= api.wake(card.id, true).finally(() => {
              wakeCall.current = null;
            });
            await wakeCall.current;
          } catch (err) {
            wakeFailed = true;
            throw err;
          } finally {
            setWaking(false);
          }
        }
        // the files are saved without typing anything; their paths, the text and Enter go in one guarded step that the
        // server refuses while the pane shows a dialog
        const ids: string[] = [];
        try {
          for (const a of sending) {
            const name = a.file.name || 'archivo';
            setUploading({ name, sent: 0, total: a.file.size });
            ids.push((await api.upload(card.id, a.file, { composeOnly: true, signal: stop.signal, onProgress: (sent, total) => setUploading({ name, sent, total }) })).uploadId);
          }
        } finally {
          uploadStops.current.delete(stop);
          if (sending.length) setUploading(null);
        }
        // a protocol session takes the same guarded send: its worker resolves the upload ids (docs/ref-api.md)
        await api.compose(card.id, text, ids, !!opts?.replaceDraft);
        setTermDraft(null);
        // a command that answers in a terminal dialog leaves no transcript message: it shows where it answers
        if (command?.pane) {
          setPending((p) => p.filter((x) => x.key !== key));
          onTerminal();
          return;
        }
        setPending((p) => p.map((x) => (x.key === key ? { ...x, state: 'sent' } : x)));
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 0;
        setPending((p) => p.filter((x) => x.key !== key));
        // nothing was typed into the pane (the server refuses before the Enter): the text and the files go back into
        // the composer, ahead of anything written since, so the message can be sent again
        setFiles((f) => [...sending, ...f]);
        setRestore({ text, seq: Date.now() });
        if (status === 401 || stop.signal.aborted) return;
        if (wakeFailed) return toast(status === 404 ? m.wakeCannot : t.wakeFailed);
        // the terminal's box already holds text: say what it is, and let him send his own in its place
        if (status === 409 && err instanceof ApiError && err.reason === 'draft in composer' && !dialogRef.current) return setTermDraft(err.draft ?? '');
        toast(status === 413 ? m.uploadTooBig : status === 507 ? m.uploadNoSpace : status === 409 ? (dialogRef.current ? t.blockedMenu : protocol ? t.sendRefusedLog : t.sendRefused) : protocol ? t.sendFailedLog : t.sendFailed);
      }
    })();
  };

  // a control took effect: the terminal route answers `accepted`, a protocol worker `ok`. A protocol thread has no
  // terminal, so what went wrong points to its Registro
  const took = (r: ControlResult) => r.accepted === true || r.ok === true;
  const refused = protocol ? t.controlRefusedLog : t.controlRefused;
  const stale = protocol ? t.controlStaleLog : t.controlStale;
  /** One change through the guarded control route (it refuses on a changed screen); the report's plain keys and
   * slash commands on a server without it. `accepted` only means typed: the status line confirms. */
  /** `sendNow`: Enviar ya, which interrupts so the queued message is read now: it says so, never "Detenido". */
  const control = async (op: ControlOp, value?: string, sendNow = false) => {
    // the CLI takes /model and Shift+Tab from its input box only; a running turn is stopped first
    if (op !== 'interrupt' && line && screen !== 'composer') {
      toast(t.controlWhenIdle);
      return;
    }
    const done = op === 'interrupt' ? (sendNow ? t.sentNow : t.interrupted) : op === 'model' ? t.modelSent(modelName(value ?? '')) : op === 'effort' ? t.effortSent(value ?? '') : t.modeSent(value ?? '');
    if ((claude || protocol) && supported('control')) {
      try {
        // the control goes on the screen as it is now: the stream's last status can be a beat behind (a model change just
        // closed the CLI's picker; a new turn just started, or the one Detener was shown for just ended), so it is read
        // again first. A setting needs the input box; Detener needs a turn that runs.
        let at = line;
        if (line && supported('status')) {
          const fresh = await api.conversationStatus(card.id).catch(() => null);
          if (fresh) {
            if (fresh.sessionId !== line.sessionId) return toast(stale);
            // (a turn that already ended reads the queued message by itself: nothing to say for Enviar ya)
            if (op === 'interrupt' && fresh.screen?.kind !== 'running') return sendNow ? undefined : toast(t.nothingToStop);
            if (op !== 'interrupt' && fresh.screen?.kind !== 'composer') return toast(t.controlWhenIdle);
            at = fresh;
          }
        }
        const r = await api.control(card.id, { op, value, expectedSessionId: at?.sessionId ?? null, expectedScreenNonce: at?.screen?.nonce ?? null });
        toast(took(r) ? done : refused);
        return;
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 0;
        if (status === 401) return;
        if (status === 409) {
          toast(stale);
          return;
        }
        unsupported('control', err);
        if (status !== 404) {
          toast(t.controlFailed);
          return;
        }
      }
    }
    try {
      // a Codex session, or a server without the control route: only Escape is a plain key; /model <x> or /effort <x> would change the
      // home's default for every new session, so model, effort and mode are changed in the terminal
      if (op === 'interrupt') await api.key(card.id, 'Escape');
      else if (protocol) {
        toast(t.controlFailed);
        return;
      } else {
        toast(t.useTerminal);
        onTerminal();
        return;
      }
      toast(done);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(t.controlFailed);
    }
  };
  /** Keys into the menu the pane shows, after checking it still shows the same one. */
  const menuKeys = async (keys: ('Down' | 'Enter' | 'Escape')[], want: ScreenKind) => {
    try {
      const now = supported('status') ? await api.conversationStatus(card.id) : null;
      if (!now || now.screen?.kind !== want || now.screen?.nonce !== line?.screen?.nonce || now.sessionId !== line?.sessionId) {
        toast(t.screenChanged);
        onTerminal();
        return;
      }
      for (const k of keys) await api.key(card.id, k);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(t.controlFailed);
    }
  };
  /**
   * A choice in the menu the pane shows: the server's guarded `answer` / `permission` op when it has it, else the
   * same keys checked against the screen here. A server without the op refuses it like a blocked screen (409), so a
   * refusal while the screen is still exactly the one the choice was made on means "no such op": keys then.
   */
  const choose = async (op: 'answer' | 'permission', value: string, keys: ('Down' | 'Enter' | 'Escape')[], want: ScreenKind) => {
    if (supported(`control-${op}`)) {
      try {
        const r = await api.control(card.id, { op, value, expectedSessionId: line?.sessionId ?? null, expectedScreenNonce: line?.screen?.nonce ?? null });
        if (!took(r)) toast(refused);
        return;
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 0;
        if (status === 401) return;
        if (status === 409) {
          const now = supported('status') ? await api.conversationStatus(card.id).catch(() => null) : null;
          if (!now || now.screen?.kind !== want || now.screen?.nonce !== line?.screen?.nonce || now.sessionId !== line?.sessionId) {
            toast(t.screenChanged);
            onTerminal();
            return;
          }
        } else if (status !== 400 && status !== 404) {
          toast(t.controlFailed);
          return;
        }
        unsupported(`control-${op}`, new ApiError(404));
      }
    }
    await menuKeys(keys, want);
  };
  /** The Codex agent a command launched: the server lists it with no tool event, by its unit name, which the command's
   * own output names when systemd started it. */
  const laneOf = (eventId: string): Task | undefined => {
    const lanes = tasks?.filter((x) => x.kind === 'lane');
    if (!lanes?.length) return undefined;
    const ev = events.find((e) => e.id === eventId);
    if (ev?.k !== 'tool' || ev.kind !== 'bash') return undefined;
    const said = `${ev.out ?? ''}\n${ev.summary ?? ''}`;
    // unit names are [A-Za-z0-9_-] (the server validates them): a whole-word match, ".service" or not
    return lanes.find((x) => new RegExp(`(^|[^\\w-])${x.id}(\\.service)?([^\\w-]|$)`).test(said));
  };
  // the rows read these through context: one stable value per change of what they show (not per tick of the view)
  const latest = useRef({ choose, onTerminal, laneOf });
  latest.current = { choose, onTerminal, laneOf };
  const ctx = useMemo<Ctx>(
    () => ({
      cardId: card.id,
      expand: true,
      taskOf: (id) => tasks?.find((x) => x.toolEventId === id) ?? latest.current.laneOf(id),
      openTask: (task) => {
        setTasksOpen(false);
        known.current = task;
        docs.open({ kind: 'task', cardId: card.id, taskId: task.id, title: `${t.taskKind[task.kind] ?? task.kind} · ${taskName(task)}` });
      },
      screen,
      answer: (option) => void latest.current.choose('answer', String(option), [...Array<'Down'>(Math.max(0, option)).fill('Down'), 'Enter'], 'question'),
      onTerminal: () => latest.current.onTerminal(),
      partials: feed.partials,
      fresh: (id) => freshIds.current.has(id),
      shownBefore: (id) => feed.streamed.get(id) ?? 0,
      tasksPending: tasks === null && supported('tasks'),
    }),
    // events: a Codex agent's row finds its unit in the command's own output
    [card.id, tasks, screen, feed.partials, events],
  );
  // what the permission prompt is about: the newest tool call still waiting for its result
  const asking = (() => {
    if (screen !== 'permission' && screen !== 'menu' && screen !== 'planApproval') return null;
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if ((e.k === 'tool' || e.k === 'edit') && e.status === 'running') return e.k === 'tool' ? e.label || e.name : t.edited(e.file);
      if (e.k === 'user' || e.k === 'text') break;
    }
    return null;
  })();

  // nothing to show yet (loading, or the session has not written its transcript): the same view, its composer ready,
  // and in place of the messages a quiet outline while it loads, or one line that says why with the terminal a tap away
  const emptyState =
    events.length || pending.length ? null : status === 'loading' ? (
      <div className="cskel" role="status" aria-label={t.loading}>
        <i className="u" />
        <i />
        <i className="s" />
        <i className="u" />
        <i />
      </div>
    ) : status === 'failed' || status === 'unavailable' ? (
      <div className="cempty">
        <p>{status === 'unavailable' ? (card.session ? t.notYet : t.unavailable) : t.failed}</p>
        <div className="cpa">
          {status === 'failed' && (
            <button className="btn sm" onClick={feed.retry}>
              {m.retry}
            </button>
          )}
          <button className="btn sm" onClick={onTerminal}>
            <SquareTerminal size={14} />
            {t.tabTerminal}
          </button>
        </div>
      </div>
    ) : (
      <p className="cnone">{t.empty}</p>
    );

  const name = card.work || card.summary || card.title;
  // what he sent while it works: one row in the box until the transcript has each message as his bubble. What the CLI
  // itself says it holds (status.queued) is shown too, so the row and Enviar ya survive a reload and reach a second
  // device; a text this page sent is not listed twice
  const inQueue = useMemo(() => {
    const mine = pending.filter((p) => p.queued).map((p) => p.text);
    const left = [...mine];
    const theirs = (line?.queued ?? []).filter((text) => {
      const i = left.findIndex((x) => x.trim() === text.trim());
      if (i < 0) return true;
      left.splice(i, 1);
      return false;
    });
    return [...mine, ...theirs];
  }, [pending, line?.queued]);
  // the running turn's last block is the session's text (being written or just written): no "Pensando" under it
  const lastBlock = blocks[blocks.length - 1];
  const textLast = lastBlock?.t === 'one' && lastBlock.ev.k === 'text';
  // what the terminal is writing now: one short line in the turn's foot, never a block of its own
  const label = liveLine(writing);
  /** The head or foot of the live turn that starts at block `i`. */
  const turnState = (i: number) => {
    const key = blocks[i].key;
    const end = turnOf.lastOf.get(key) ?? i;
    const running = i === lastLive && !ahead && (working || end === i);
    const evs = blocks.slice(i + 1, end + 1).flatMap(evsOf);
    const steps = evs.filter((e) => e.k === 'tool' || e.k === 'edit' || e.k === 'agent' || e.k === 'notice').length;
    const anchor = blocks[i];
    const startedAt = anchor.t === 'one' ? anchor.ev.at : anchor.t === 'switch' ? anchor.ev.at : null;
    return { key, end, running, steps, startedAt, meta: metas.get(key) ?? null };
  };
  const sentAt = pending.find((p) => !p.queued)?.sentAt ?? null;
  return (
    <AgentsContext.Provider value={agents}>
    <ChatCtx.Provider value={ctx}>
    <div
      className="chatv"
      onDragEnter={(e) => {
        if (!hasFiles(e.dataTransfer)) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragOver={(e) => {
        if (!hasFiles(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (!dropping) setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e.dataTransfer)) return;
        e.preventDefault();
        setDropping(false);
        const list = Array.from(e.dataTransfer.files);
        if (list.length && !dialog) setFiles((f) => [...f, ...list.map(attach)]);
      }}
    >
      <div className="cmain">
        <div className="cscroll" ref={scroller} onScroll={onScroll} aria-busy={feed.loadingOlder}>
          <div className="ccol">
            {(first > 0 || feed.hasOlder) && <div className="cmore">{feed.loadingOlder || first > 0 ? m.loading : t.olderOnScroll}</div>}
            {emptyState}
            {shown.map((b, j) => {
              const i = first + j;
              const turn = turnOf.of[i];
              const head = turn && b.key === turn ? turnState(i) : null;
              // the foot of a turn that ended before the last block stays where it is; the newest one is drawn after the list
              // (below), so it is the same element however many blocks the turn appends
              const foot = turn && turnOf.lastOf.get(turn) === i && i !== blocks.length - 1 ? turnState(blocks.findIndex((x) => x.key === turn)) : null;
              return (
                <Fragment key={b.key}>
                  <div className={cx('cbk', `k-${b.t === 'one' ? b.ev.k : b.t}`, !!turn && b.key !== turn && 'run')} data-u={b.t === 'one' && b.u && UNREAD_STOPS.has(b.ev.k) ? '1' : undefined} data-id={firstId(b) ?? undefined}>
                    <BlockView b={b} open={open} toggle={toggle} pendingQ={pendingQ} live={i === liveBlock} onTerminal={onTerminal} running={!!turn && b.key !== turn} />
                  </div>
                  {head && <TurnHead key={`h:${head.key}`} running={head.running} status={head.running ? line : null} startedAt={head.startedAt} ms={head.meta?.ms ?? null} steps={head.steps} />}
                  {foot && <TurnFoot key={`f:${foot.key}`} running={foot.running} label={foot.running ? label : null} quiet={false} copy={foot.meta?.copy ?? null} />}
                </Fragment>
              );
            })}
            {(() => {
              const turn = turnOf.of[blocks.length - 1];
              if (!turn || first > blocks.length - 1) return null;
              const foot = turnState(blocks.findIndex((x) => x.key === turn));
              return <TurnFoot key={`f:${foot.key}`} running={foot.running} label={foot.running ? label : null} quiet={foot.running && textLast && !thinkingNow} copy={foot.meta?.copy ?? null} />;
            })()}
            {pending.filter((p) => !p.queued).map((p) => (
              <div key={p.key} className="cbk k-user pend" data-state={p.state}>
                <div className="cu">
                  <div className="cub">
                    {p.files.some((f) => f.url) && (
                      <div className="cuth">
                        {p.files.map((f) => f.url && <img key={f.url} src={f.url} alt={f.name} />)}
                      </div>
                    )}
                    {p.text && <div className="cut">{p.text}</div>}
                    {p.files.some((f) => !f.url) && <div className="cuimg">{p.files.filter((f) => !f.url).map((f) => f.name).join(' · ')}</div>}
                  </div>
                  <div className="cus">{p.state === 'sending' ? t.sending : t.sentToSession}</div>
                </div>
              </div>
            ))}
            {ahead && (
              <>
                <TurnHead key="h:ahead" running status={working ? line : null} startedAt={sentAt} ms={null} steps={0} />
                <TurnFoot key="f:ahead" running label={label} quiet={false} copy={null} />
              </>
            )}
            {(screen === 'permission' || screen === 'menu' || screen === 'planApproval') && !(screen === 'menu' && pendingQ) && (
              <div className="cbk">
                <PromptCard
                  kind={screen}
                  label={asking}
                  onYes={screen === 'permission' ? () => void choose('permission', 'yes', ['Enter'], 'permission') : undefined}
                  onNo={screen === 'permission' ? () => void choose('permission', 'no', ['Escape'], 'permission') : undefined}
                  onTerminal={onTerminal}
                />
              </div>
            )}
          </div>
        </div>
        {nav.above > 0 && (
          <button className="cnew" data-above={nav.above} onClick={toDivider}>
            {t.newAbove(nav.above)}
            <ArrowUp size={14} aria-hidden="true" />
          </button>
        )}
        {nav.fresh > 0 ? (
          <button className="cjump cnewb" data-new={nav.fresh} onClick={toFirstNew}>
            <ArrowDown size={14} aria-hidden="true" />
            {t.newAbove(nav.fresh)}
          </button>
        ) : (
          (nav.end || nav.news) && (
            <button className="cjump" onClick={toEnd}>
              <ArrowDown size={14} aria-hidden="true" />
              {t.jumpEnd}
            </button>
          )
        )}
        <div className="cnav">
          <span className="sp" />
          {feed.reconnecting && <span className="cnb pill">{m.reconnecting}</span>}
          {/* "N nuevos" already leads to what is new: one pill, not two side by side */}
          {nav.next && !nav.fresh && (
            <button className="cnb" onClick={nextUnread}>
              {t.nextUnread}
              <ChevronRight size={15} />
            </button>
          )}
        </div>
      </div>
      {/* read out when the pane starts waiting in a dialog (the card itself shows above) */}
      <div className="csr-only" role="status" aria-live="assertive">
        {screen === 'permission' ? t.permTitle : screen === 'planApproval' ? t.planTitle : screen === 'question' ? t.blockedQuestion : screen === 'menu' ? t.menuTitle : ''}
      </div>
      {asleep && (
        <p className="csleep" role="status">
          {waking ? <Spinner size={13} /> : <Moon size={13} aria-hidden="true" />}
          {waking ? m.waking : !canWrite ? t.endedLine : card.closedAt ? t.archivedLine : t.asleepLine}
        </p>
      )}
      <Composer
        key={composerKey}
        cardId={card.id}
        name={name}
        files={files}
        setFiles={setFiles}
        disabled={!canWrite || !!switching}
        blocked={dialog ? (screen === 'question' || screen === 'permission' ? t.blockedQuestion : t.blockedMenu) : null}
        onTerminal={onTerminal}
        working={working}
        onStop={() => void control('interrupt')}
        queued={inQueue}
        onSendNow={() => void control('interrupt', undefined, true)}
        controls={
          <ComposerControls
            status={line}
            fallback={{ model: card.model, contextPct: typeof card.contextPct === 'number' ? card.contextPct : null }}
            models={modelChoices}
            tasks={tasks}
            tasksOpen={tasksOpen}
            onTasks={() => setTasksOpen((o) => !o)}
            onControl={(op, value) => void control(op, value)}
            busy={working}
            claude={claude}
            protocol={protocol}
            agentLabel={agentLabel(card.agent, agents)}
            harness={card.harness}
            onSwitch={(target) => askSwitch(card, target, document.querySelector<HTMLElement>(`.chatv [data-slot="model"]`))}
            menu={stripMenu}
            onMenu={setStripMenu}
            ownQueued={inQueue.length}
            tasksRunning={taskCounts?.running}
            tasksFinished={taskCounts?.finished}
          />
        }
        over={tasksOpen && tasks ? <TasksPanel cardId={card.id} tasks={tasks} nextPage={tasksNext} finished={taskCounts?.finished ?? 0} onOpen={ctx.openTask} onClose={() => setTasksOpen(false)} /> : null}
        above={
          bottom || termDraft !== null ? (
            <>
              {bottom}
              {termDraft !== null && (
                <div className="cdraft" role="alert">
                  <p>{t.termDraft(termDraft.length > 80 ? `${termDraft.slice(0, 80)}…` : termDraft)}</p>
                  <div className="btns">
                    <button className="b p" data-act="replace-draft" onClick={() => sendRef.current?.({ replaceDraft: true })}>
                      {t.termDraftReplace}
                    </button>
                    <button className="b quiet" onClick={onTerminal}>
                      {t.termDraftLook}
                    </button>
                    <span className="sp" />
                    <button className="ib" aria-label={m.close} title={m.close} onClick={() => setTermDraft(null)}>
                      <X size={14} />
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : null
        }
        placeholder={placeholder}
        slashes={claude && !protocol}
        onSend={send}
        sendRef={sendRef}
        onPicker={() => setStripMenu('model')}
        restore={restore}
        active={active}
        touch={touch}
        uploading={uploading}
        onCancelUpload={cancelUploads}
        plus={[{ label: t.saveNote, act: 'note', run: (text: string) => void note.save(text) }]}
      />
      {note.dialog}
      {drawer &&
        slot &&
        createPortal(
          drawer.kind !== 'agent' && drawer.kind !== 'lane' ? (
            <TaskDrawer key={drawer.id} cardId={card.id} task={drawer} title={taskTitle(drawer)} onClose={docs.close} onTerminal={onTerminal} subscribe={feed.onTask} watch={feed.watchTask} />
          ) : (
            <ChildDrawer key={drawer.id} cardId={card.id} task={drawer} prompt={(() => { const started = drawer.toolEventId ? events.find((e) => e.id === drawer.toolEventId) : undefined; return started?.k === 'agent' ? started.prompt : null; })()} onClose={docs.close} onTerminal={onTerminal} subscribe={feed.onTask} watch={feed.watchTask} renderSteps={(evs, running) => <Steps events={evs} running={running} ctx={ctx} />} />
          ),
          slot,
        )}
      {dropping && (
        <div className="cdrop" aria-hidden="true">
          <Upload size={22} />
          {m.dropHere}
        </div>
      )}
    </div>
    </ChatCtx.Provider>
    </AgentsContext.Provider>
  );
}

/** A subagent's or Codex agent's own steps, drawn with the Conversación's blocks (in the task drawer): its groups of
 * tool calls start open so each step shows, a group that is only thinking starts closed; a click flips one. */
function Steps({ events, running, ctx }: { events: ChatEvent[]; running: boolean; ctx: Ctx }) {
  const [flipped, setFlipped] = useState<Set<string>>(() => new Set());
  const toggle = useCallback((k: string) => setFlipped((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; }), []);
  const { blocks } = useMemo(() => buildBlocks(events, null), [events]);
  const open = useMemo(() => {
    const out = new Set<string>();
    for (const b of blocks) if (b.t === 'act' && b.evs.some((e) => e.k !== 'thinking') !== flipped.has(b.key)) out.add(b.key);
    for (const k of flipped) if (!k.startsWith('g:')) out.add(k);
    return out;
  }, [blocks, flipped]);
  // its rows are not the main transcript's: no expand route, no "Ver progreso" of the main session's tasks
  const inner = useMemo<Ctx>(() => ({ ...ctx, expand: false, taskOf: () => undefined }), [ctx]);
  return (
    <ChatCtx.Provider value={inner}>
      {blocks.map((b, i) => (
        <div key={b.key} className={cx('cbk', `k-${b.t === 'one' ? b.ev.k : b.t}`)} data-id={firstId(b) ?? undefined}>
          <BlockView b={b} open={open} toggle={toggle} pendingQ={null} live={running && i === blocks.length - 1} onTerminal={ctx.onTerminal} />
        </div>
      ))}
    </ChatCtx.Provider>
  );
}
