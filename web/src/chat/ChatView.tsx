// Iteration 9: a session's conversation in its open card, where the terminal was (the look of the maqueta, branch
// chat a0a7bbf, with nothing simulated). Built from the server's normalized events (./types.ts) through
// ./feed.ts; what the owner writes is typed into the session's pane exactly like the terminal does.
import { createContext, Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity as ActivityIcon, ArrowDown, ArrowUp, Plus, Bell, Bot, Brain, Check, ChevronDown, ChevronRight, CircleAlert, Clock, Copy, FileText, Globe, LoaderCircle, Moon, Paperclip, Pencil, Search, SquareTerminal, Upload, Wrench, X } from 'lucide-react';
import { api, ApiError } from '../api';
import { agentLabel, chatTime, cx, modelName } from '../format';
import { m } from '../messages';
import type { AgentOption, Card } from '../types';
import { askSwitch, modelMenuAsked, useModelMenuAsk, useSwitching } from '../components/harness';
import { takeFirstBubble } from '../components/newSession';
import { pastedName } from '../paste';
import { UploadBar, type UploadProgress } from '../components/UploadBar';
import { supported, unsupported, type Feed } from './feed';
import { CLAUDE_MODELS, ComposerControls, EFFORTS, PromptCard, SlashMenu, TaskDrawer, TasksPanel, taskName, useExpand, WorkingLine } from './Controls';
import { docs, useDoc, useDocSlot } from '../store';
import { taskStore } from '../components/tasks';
import { ChildDrawer } from './Child';
import { matchSlash, pickerArg, slashOf, type Slash } from './slash';
import type { AskQuestion, ChatEvent, ControlOp, Hunk, ScreenKind, Task } from './types';
import { highlight, langOfFile, Markdown } from './Markdown';

const t = m.chat;
const WINDOW = 70;
/** What "Siguiente sin leer" stops at: what the session said or asked, not its tool rows. */
/** Round 4: `replaceDraft` empties the terminal's box first, only on the owner's own click. */
interface SendOpts {
  replaceDraft?: boolean;
}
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
function groupTurns(blocks: Block[], working: boolean): Block[] {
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
}
const ChatCtx = createContext<Ctx>({ cardId: '', expand: true, taskOf: () => undefined, openTask: () => {}, screen: null, answer: () => {}, onTerminal: () => {} });

/** "Ver progreso": the background task a tool call started (its output, or a subagent's or Codex agent's steps). */
function Progress({ eventId }: { eventId: string }) {
  const ctx = useContext(ChatCtx);
  const task = ctx.taskOf(eventId);
  if (!task) return null;
  const child = task.kind === 'agent' || task.kind === 'lane';
  return (
    <button className="cprog" onClick={() => ctx.openTask(task)} data-task={task.id}>
      {task.status === 'running' ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <ActivityIcon size={13} aria-hidden="true" />}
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
        {running ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <Icon size={15} aria-hidden="true" />}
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
        {running ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Icon size={14} aria-hidden="true" />}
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

function AgentBlock({ ev, open, toggle }: { ev: Ev<'agent'>; open: boolean; toggle: () => void }) {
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
              <LoaderCircle size={13} className="spin" aria-hidden="true" />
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
      <div className="cgx">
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

const BlockView = memo(function BlockView({ b, open, toggle, pendingQ, live, onTerminal }: { b: Block; open: Set<string>; toggle: (k: string) => void; pendingQ: string | null; live: boolean; onTerminal: () => void }) {
  if (b.t === 'divider')
    return (
      <div className="cdiv" id="unread">
        <span>{t.readHere}</span>
      </div>
    );
  if (b.t === 'meta') return <Meta ms={b.ms} copy={b.copy} bare={b.bare} />;
  if (b.t === 'switch') return <SwitchLine ev={b.ev} />;
  if (b.t === 'steps') return <TurnSteps b={b} open={open} toggle={toggle} pendingQ={pendingQ} onTerminal={onTerminal} />;
  if (b.t === 'act') return <Activity b={b} open={open} toggle={toggle} live={live} />;
  const ev = b.ev;
  switch (ev.k) {
    case 'user':
      return <UserBubble ev={ev} />;
    case 'text':
      return <Markdown text={ev.md} className="md ctext" />;
    case 'edit':
      return <EditRow ev={ev} open={open.has(ev.id)} toggle={() => toggle(ev.id)} />;
    case 'agent':
      return <AgentBlock ev={ev} open={open.has(ev.id)} toggle={() => toggle(ev.id)} />;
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
        <ChevronRight size={14} className="chev" aria-hidden="true" />
        <span>{[d ? t.worked(d) : t.worked(''), t.steps(b.n)].join(' · ')}</span>
        {b.errors > 0 && <span className="caerr">{t.withError(b.errors)}</span>}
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

// ---------- composer ----------

export interface Attachment {
  key: string;
  file: File;
  /** An image's thumbnail (object URL). */
  url?: string;
}
let attachSeq = 0;
const attach = (file: File): Attachment => ({ key: `f${++attachSeq}`, file, url: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined });
const named = (list: File[]) => {
  const at = new Date();
  return list.map((f, i) => pastedName(f, i, at));
};

/** What is written and not sent, per card, for this browser session: in memory, and in sessionStorage so a reload keeps
 * it too (a private window or blocked site data keeps it in memory only). A send clears it. */
const drafts = new Map<string, string>();
const draftKey = (cardId: string) => `forja.draft.${cardId}`;
export const draft = {
  get: (cardId: string): string => {
    const now = drafts.get(cardId);
    if (now !== undefined) return now;
    try {
      return sessionStorage.getItem(draftKey(cardId)) ?? '';
    } catch {
      return '';
    }
  },
  set: (cardId: string, text: string) => {
    drafts.set(cardId, text);
    try {
      if (text) sessionStorage.setItem(draftKey(cardId), text);
      else sessionStorage.removeItem(draftKey(cardId));
    } catch {
      /* kept in memory only */
    }
  },
};

/** Where the keys belong to what has the focus: a text field (the terminal's included), a menu or a dialog. */
const ownsKeys = (el: EventTarget | null) => el instanceof Element && !!el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, [role="dialog"], [role="menu"], [role="listbox"], [aria-modal="true"]');
// Option on a Mac and AltGr elsewhere type characters (accents, @), they are not shortcuts
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** A key that types text: one character (or a dead key, the first half of an accent), with no shortcut modifier. */
function typesText(e: KeyboardEvent): boolean {
  if (e.isComposing || e.key === 'Process' || e.metaKey) return false;
  const altGr = e.getModifierState?.('AltGraph');
  if (!altGr && (e.ctrlKey || (e.altKey && !MAC))) return false;
  return [...e.key].length === 1 || e.key === 'Dead';
}

export function Composer({ cardId, name, files, setFiles, disabled, blocked, onTerminal, queue, working, controls, above, placeholder, slashes, onSend, onPicker, restore, active, touch, uploading, onCancelUpload, sendRef, plus }: { cardId: string; active: boolean; touch: boolean; uploading: UploadProgress | null; onCancelUpload: () => void; name: string; files: Attachment[]; setFiles: (fn: (f: Attachment[]) => Attachment[]) => void; disabled: boolean; blocked: string | null; onTerminal: () => void; queue: boolean; working?: React.ReactNode; controls?: React.ReactNode; above?: React.ReactNode; placeholder?: string; slashes: boolean; onSend: (text: string, opts?: SendOpts) => boolean; onPicker: () => void; restore: { text: string; seq: number } | null; sendRef?: React.MutableRefObject<((opts: SendOpts) => void) | null>; /** Round 4 (a new session): a "+" menu with Adjuntar and these items, in place of the paperclip. */ plus?: { label: string; act: string; run: (text: string) => void }[] }) {
  const [text, setText] = useState(() => draft.get(cardId));
  useEffect(() => draft.set(cardId, text), [cardId, text]);
  // a send that failed gives its text back (ahead of anything typed since)
  useEffect(() => {
    if (restore) setText((now) => (now.trim() ? `${restore.text}\n${now}` : restore.text));
  }, [restore]);
  const [pick, setPick] = useState(0);
  const [slashOff, setSlashOff] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  /** The focus in the box with the caret at the end of what it holds. */
  const focusEnd = useCallback(() => {
    const el = box.current;
    if (!el || el.disabled) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  // The conversation shown (the card opened on it, or back from the terminal): the box has the focus, except on a
  // touch screen (it would pop the keyboard) or while another text field or a menu has it
  useEffect(() => {
    if (active && !touch && !blocked && !ownsKeys(document.activeElement)) focusEnd();
  }, [active, touch, blocked, focusEnd]);
  // Like Slack: what is typed anywhere on the page goes here. The focus moves on the keydown, so the browser puts
  // the key's own text (the first one, an accent, everything typed fast) in the box. Text fields, the terminal,
  // menus and dialogs keep their keys; Esc, arrows, Tab and shortcuts are not text. Space stays a button's own.
  // A paste goes here too: Cmd/Ctrl+V moves the focus first (the box's own paste then runs), and a paste that
  // still lands on the page (the Edit menu) is put in by hand, its files through the same naming.
  useEffect(() => {
    if (!active || blocked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || ownsKeys(e.target)) return;
      const paste = (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'v';
      if (paste || (typesText(e) && (e.key !== ' ' || e.target === document.body))) focusEnd();
    };
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || ownsKeys(e.target) || !e.clipboardData) return;
      const pasted = Array.from(e.clipboardData.files);
      const words = pasted.length ? '' : e.clipboardData.getData('text/plain');
      if (!pasted.length && !words) return;
      e.preventDefault();
      if (pasted.length) setFiles((f) => [...f, ...named(pasted).map(attach)]);
      else setText((now) => now + words);
      requestAnimationFrame(focusEnd);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('paste', onPaste);
    };
  }, [active, blocked, setFiles, focusEnd]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);
  const slash = slashOff || !slashes ? [] : matchSlash(text);
  const add = (list: File[]) => !blocked && list.length && setFiles((f) => [...f, ...list.map(attach)]);
  const remove = (a: Attachment) => {
    if (a.url) URL.revokeObjectURL(a.url);
    setFiles((f) => f.filter((x) => x !== a));
  };
  const send = (opts?: SendOpts) => {
    if (disabled || blocked || (!text.trim() && !files.length)) return;
    if (!onSend(text.trim(), opts)) return;
    setText('');
    // sent with the button: the focus comes back to the box (Enter never left it)
    if (!touch) box.current?.focus();
  };
  if (sendRef) sendRef.current = send;
  const choose = (s: Slash) => {
    if (s.picker) {
      setText('');
      onPicker();
      return;
    }
    setText(s.arg ? `${s.cmd} ` : s.cmd);
    setSlashOff(!s.arg);
    box.current?.focus();
  };
  return (
    <div className="cc">
      {above}
      {uploading && <UploadBar progress={uploading} onCancel={onCancelUpload} />}
      {blocked && (
        <div className="cblock" role="note">
          <span>{blocked}</span>
          <button className="btn quiet sm" onClick={onTerminal}>
            <SquareTerminal size={14} />
            {t.permTerminal}
          </button>
        </div>
      )}
      <div className={cx('ccb', blocked && 'off')}>
        {slash.length > 0 && <SlashMenu items={slash} index={Math.min(pick, slash.length - 1)} onPick={choose} onHover={setPick} />}
        {files.length > 0 && (
          <div className="ccth">
            {files.map((a) => (
              <span key={a.key} className={cx('th', !a.url && 'doc')} title={a.file.name}>
                {a.url ? (
                  <img src={a.url} alt={a.file.name} />
                ) : (
                  <span className="dn">
                    <FileText size={15} aria-hidden="true" />
                    <span>{a.file.name}</span>
                  </span>
                )}
                <button aria-label={t.removeFile(a.file.name)} onClick={() => remove(a)}>
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={box}
          rows={1}
          value={text}
          disabled={!!blocked || disabled}
          placeholder={queue ? t.placeholderQueue : placeholder ?? t.placeholder(name)}
          aria-label={t.placeholder(name)}
          enterKeyHint="send"
          onChange={(e) => {
            setText(e.target.value);
            setPick(0);
            if (!e.target.value.startsWith('/')) setSlashOff(false);
          }}
          onPaste={(e) => {
            const pasted = Array.from(e.clipboardData?.files ?? []);
            if (!pasted.length || blocked) return;
            e.preventDefault();
            add(named(pasted));
          }}
          onKeyDown={(e) => {
            if (slash.length) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setPick((i) => (Math.min(i, slash.length - 1) + (e.key === 'ArrowDown' ? 1 : slash.length - 1)) % slash.length);
                return;
              }
              if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && slash[Math.min(pick, slash.length - 1)].cmd !== text)) {
                e.preventDefault();
                choose(slash[Math.min(pick, slash.length - 1)]);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setSlashOff(true);
                return;
              }
            }
            // like Slack: Esc with something written leaves the box and keeps it; the next Esc closes the card
            if (e.key === 'Escape' && text.trim() && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.currentTarget.blur();
              return;
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className={cx('ccf', !!working && 'busy')}>
          {plus && <PlusMenu items={plus} text={text} onAttach={() => picker.current?.click()} disabled={!!blocked} />}
          {controls ?? <span className="cch">{t.composerHint}</span>}
          {working}
          <span className="sp" />
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            aria-hidden="true"
            tabIndex={-1}
            onChange={(e) => {
              const list = Array.from(e.target.files ?? []);
              e.target.value = '';
              add(list);
            }}
          />
          {!plus && (
            <button className="cci" aria-label={t.attach} title={t.attach} disabled={!!blocked} onClick={() => picker.current?.click()}>
              <Paperclip size={18} />
            </button>
          )}
          <button className="ccs" aria-label={queue ? t.sendQueue : m.send} title={queue ? t.sendQueue : m.send} disabled={disabled || !!blocked || (!text.trim() && !files.length)} onClick={() => send()}>
            <ArrowUp size={18} />
          </button>
        </div>
      </div>
    </div>
  );
}

/** Round 4: "+" in a new session's composer: attach files or images, and the other things this text can become. */
function PlusMenu({ items, text, onAttach, disabled }: { items: { label: string; act: string; run: (text: string) => void }[]; text: string; onAttach: () => void; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="cchip-w">
      <button className="cci plus" aria-haspopup="menu" aria-expanded={open} aria-label={t.plus} title={t.plus} disabled={disabled} onClick={() => setOpen((o) => !o)}>
        <Plus size={18} />
      </button>
      {open && (
        <PlusPopover onClose={() => setOpen(false)}>
          <button role="menuitem" data-act="attach" onClick={() => (setOpen(false), onAttach())}>
            <span>{t.attachFiles}</span>
            <Paperclip size={14} aria-hidden="true" />
          </button>
          {items.map((it) => (
            <button key={it.act} role="menuitem" data-act={it.act} onClick={() => (setOpen(false), it.run(text))}>
              <span>{it.label}</span>
            </button>
          ))}
        </PlusPopover>
      )}
    </span>
  );
}
function PlusPopover({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && !(e.target as HTMLElement).closest('.plus') && onClose();
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (e.preventDefault(), e.stopPropagation(), onClose());
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [onClose]);
  return (
    <div ref={ref} className="cpop" role="menu">
      {children}
    </div>
  );
}

// ---------- the view ----------

interface Pending {
  key: string;
  text: string;
  files: { name: string; url?: string }[];
  /** queued: typed while the session works; the CLI holds it until its turn ends. */
  state: 'sending' | 'sent' | 'queued';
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

export function ChatView({ card, feed, models, agents, active, touch, seenAtOpen, onTerminal, toast, bottom, answerWith, placeholder }: { card: Card; feed: Feed; models: string[]; agents: AgentOption[]; active: boolean; touch: boolean; seenAtOpen: string | null; onTerminal: () => void; toast: (text: string) => void; bottom?: React.ReactNode; answerWith?: ((text: string) => Promise<boolean>) | null; placeholder?: string }) {
  const { events, live, phase: status, status: line, tasks, tasksNext } = feed;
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
  const [nav, setNav] = useState({ next: false, end: false, above: 0 });
  const [files, setFiles] = useState<Attachment[]>([]);
  // round 4: a session he just started shows his first message until its transcript has it
  const [pending, setPending] = useState<Pending[]>(() => {
    const first = takeFirstBubble(card.id);
    return first ? [{ key: 'first', text: first, files: [], state: 'sent', users: 0 }] : [];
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
  const elapsed = useElapsed(line?.working?.elapsedMs != null ? { ms: line.working.elapsedMs, at: line.observedAt } : null, card.since, working);

  // "Escribiendo…": the pane's in-progress text, until the block it becomes is in the transcript
  const textCount = useMemo(() => events.reduce((n, e) => n + (e.k === 'text' ? 1 : 0), 0), [events]);
  const liveAtText = useRef<{ count: number; live: string | null }>({ count: textCount, live: null });
  if (liveAtText.current.count !== textCount) liveAtText.current = { count: textCount, live };
  const writing = live && live !== liveAtText.current.live ? live : null;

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

  const { blocks } = useMemo(() => {
    const built = buildBlocks(events, unreadId);
    return { blocks: groupTurns(built.blocks, working) };
  }, [events, unreadId, working]);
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
    setNav((p) => (p.next === next && p.end === bottom > 400 && p.above === above ? p : { next, end: bottom > 400, above }));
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
    if (r.bottom) el.scrollTop = el.scrollHeight;
    else {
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
        for (const f of p.files) if (f.url) URL.revokeObjectURL(f.url);
        return false;
      }
      return true;
    });
    if (keep.length !== pending.length) setPending(keep);
  }, [userCount, pending]);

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
  const modelChoices = claude ? [...CLAUDE_MODELS] : models;
  // A sleeping session (no running pane) shows its saved conversation; what is written to it wakes it first (the same
  // wake a board message uses, one per card however many sends ask) and then goes in exactly like to a live one.
  // (a pane whose program exited counts too: writing resumes it there)
  const asleep = !card.session || card.agentState === 'gone';
  const canWrite = !asleep || !!card.canWake;
  const [waking, setWaking] = useState(false);
  const wakeCall = useRef<Promise<unknown> | null>(null);
  const [stripMenu, setStripMenu] = useState<'model' | 'mode' | null>(null);
  // Increment 5: the thread's ⋯ "Cambiar a …" opens this menu; while a switch runs the composer waits
  const switching = useSwitching(card.id);
  const takeMenuAsk = useModelMenuAsk(card.id);
  const asked = modelMenuAsked(card.id);
  useEffect(() => {
    if (asked && takeMenuAsk()) setStripMenu('model');
  }, [asked, takeMenuAsk]);
  /** Files first (each saved next to the session), then their paths, the text and Enter in one guarded send. */
  const send = (text: string, opts?: SendOpts): boolean => {
    if (!canWrite || dialog) return false;
    // `/model <x>` and `/effort <x>` would save x as the default of every new session of this Claude home: they go
    // through the control route (this session only), or the picker opens when the value is not one it offers
    const asControl = claude ? pickerArg(text) : null;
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
    const key = `p${++attachSeq}`;
    setFiles([]);
    setUnreadId(null);
    atBottom.current = true;
    const queued = working;
    const command = claude ? slashOf(text) : null;
    setPending((p) => [...p, { key, text, files: sending.map((a) => ({ name: a.file.name, url: a.url })), state: 'sending', users: userCount }]);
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
        await api.compose(card.id, text, ids, !!opts?.replaceDraft);
        setTermDraft(null);
        // a command that answers in a terminal dialog leaves no transcript message: it shows where it answers
        if (command?.pane) {
          setPending((p) => p.filter((x) => x.key !== key));
          onTerminal();
          return;
        }
        setPending((p) => p.map((x) => (x.key === key ? { ...x, state: queued ? 'queued' : 'sent' } : x)));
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
        toast(status === 413 ? m.uploadTooBig : status === 507 ? m.uploadNoSpace : status === 409 ? (dialogRef.current ? t.blockedMenu : t.sendRefused) : t.sendFailed);
      }
    })();
    return true;
  };

  /** One change through the guarded control route (it refuses on a changed screen); the report's plain keys and
   * slash commands on a server without it. `accepted` only means typed: the status line confirms. */
  const control = async (op: ControlOp, value?: string) => {
    // the CLI takes /model and Shift+Tab from its input box only; a running turn is stopped first
    if (op !== 'interrupt' && line && screen !== 'composer') {
      toast(t.controlWhenIdle);
      return;
    }
    const done = op === 'interrupt' ? t.interrupted : op === 'model' ? t.modelSent(modelName(value ?? '')) : op === 'effort' ? t.effortSent(value ?? '') : t.modeSent(value ?? '');
    if (claude && supported('control')) {
      try {
        const r = await api.control(card.id, { op, value, expectedSessionId: line?.sessionId ?? null, expectedScreenNonce: line?.screen?.nonce ?? null });
        toast(r.accepted ? done : t.controlRefused);
        return;
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 0;
        if (status === 401) return;
        if (status === 409) {
          toast(t.controlStale);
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
      else {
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
        if (!r.accepted) toast(t.controlRefused);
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
  const ctx: Ctx = {
    cardId: card.id,
    expand: true,
    taskOf: (id) => tasks?.find((x) => x.toolEventId === id) ?? laneOf(id),
    openTask: (task) => {
      setTasksOpen(false);
      known.current = task;
      docs.open({ kind: 'task', cardId: card.id, taskId: task.id, title: `${t.taskKind[task.kind] ?? task.kind} · ${taskName(task)}` });
    },
    screen,
    answer: (option) => void choose('answer', String(option), [...Array<'Down'>(Math.max(0, option)).fill('Down'), 'Enter'], 'question'),
    onTerminal,
  };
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

  // loading: a quiet outline of a conversation, never a word in an empty pane
  if (status === 'loading' && !events.length)
    return (
      <div className="chatv empty cskel" role="status" aria-label={t.loading}>
        <i className="u" />
        <i />
        <i className="s" />
        <i className="u" />
        <i />
      </div>
    );
  if ((status === 'failed' || status === 'unavailable') && !events.length)
    return (
      <div className="chatv empty">
        <p>{status === 'unavailable' ? t.unavailable : t.failed}</p>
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
    );

  const name = card.work || card.summary || card.title;
  const waitingSent = pending.some((p) => p.state === 'sent') && !writing;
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
            {!events.length && !pending.length && <p className="cnone">{t.empty}</p>}
            {shown.map((b, i) => (
              <div key={b.key} className={cx('cbk', `k-${b.t === 'one' ? b.ev.k : b.t}`)} data-u={b.t === 'one' && b.u && UNREAD_STOPS.has(b.ev.k) ? '1' : undefined} data-id={firstId(b) ?? undefined}>
                <BlockView b={b} open={open} toggle={toggle} pendingQ={pendingQ} live={first + i === liveBlock} onTerminal={onTerminal} />
              </div>
            ))}
            {pending.map((p) => (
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
                  <div className="cus">{p.state === 'sending' ? t.sending : p.state === 'queued' ? t.queuedMsg : t.sentToSession}</div>
                </div>
              </div>
            ))}
            {writing && (
              <div className="cbk">
                <div className="cw" aria-live="polite">
                  <div className="cwk">{t.writing}</div>
                  <div className="cwt">
                    {writing}
                    <i className="caret" />
                  </div>
                </div>
              </div>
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
            {(working || waitingSent) && !writing && (
              <div className="cthink" role="status">
                <span className="dots">
                  <i />
                  <i />
                  <i />
                </span>
                {working && line?.working?.verb ? `${line.working.verb.replace(/[.…]+$/, '')}…` : t.thinking}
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
        <div className="cnav">
          {nav.end && (
            <button className="cnb round" aria-label={t.toEnd} title={t.toEnd} onClick={toEnd}>
              <ArrowDown size={16} />
            </button>
          )}
          <span className="sp" />
          {feed.reconnecting && <span className="cnb pill">{m.reconnecting}</span>}
          {nav.next && (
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
          {waking ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <Moon size={13} aria-hidden="true" />}
          {waking ? m.waking : !canWrite ? t.endedLine : card.closedAt ? t.archivedLine : t.asleepLine}
        </p>
      )}
      <Composer
        cardId={card.id}
        name={name}
        files={files}
        setFiles={setFiles}
        disabled={!canWrite || !!switching}
        blocked={dialog ? (screen === 'question' || screen === 'permission' ? t.blockedQuestion : t.blockedMenu) : null}
        onTerminal={onTerminal}
        queue={working}
        working={working ? <WorkingLine status={line} elapsed={elapsed} onStop={() => void control('interrupt')} /> : undefined}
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
            agentLabel={agentLabel(card.agent, agents)}
            harness={card.harness}
            onSwitch={(target) => askSwitch(card, target, document.querySelector<HTMLElement>(`.chatv [data-slot="model"]`))}
            menu={stripMenu}
            onMenu={setStripMenu}
          />
        }
        above={
          <>
            {tasksOpen && tasks && <TasksPanel cardId={card.id} tasks={tasks} nextPage={tasksNext} onOpen={ctx.openTask} onClose={() => setTasksOpen(false)} />}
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
        }
        placeholder={placeholder}
        slashes={claude}
        onSend={send}
        sendRef={sendRef}
        onPicker={() => setStripMenu('model')}
        restore={restore}
        active={active}
        touch={touch}
        uploading={uploading}
        onCancelUpload={cancelUploads}
      />
      {drawer &&
        slot &&
        createPortal(
          drawer.kind !== 'agent' && drawer.kind !== 'lane' ? (
            <TaskDrawer key={drawer.id} cardId={card.id} task={drawer} onClose={docs.close} onTerminal={onTerminal} subscribe={feed.onTask} watch={feed.watchTask} />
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
