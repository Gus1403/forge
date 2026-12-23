// Iteration 9: a session's conversation in its open card, where the terminal was (the look of the maqueta, branch
// chat a0a7bbf, with nothing simulated). Built from the server's normalized events (./types.ts) through
// ./feed.ts; what the owner writes is typed into the session's pane exactly like the terminal does.
import { createContext, Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Spinner } from '../components/Glyph';
import { createPortal, flushSync } from 'react-dom';
import { UnsentLine, useHeldLines } from './HeldLines';
import { ask, bare, elsewhere, firstTry, forgotten, goesOut, inDoubt, inHand, nextTry, outbox, outcome, sendingNow, unchanged, useAsked, useOutbox, type Held, type Outgoing } from './outbox';
import { attach, Composer, draft, type Attachment, type SendOpts } from './Composer';
import { useThreads } from './mention';
import { useFileDrop } from './drop';
import { useSaveNote } from '../components/saveNote';
import { Activity as ActivityIcon, ArrowDown, ArrowUp, Bell, Brain, Check, ChevronDown, ChevronRight, CircleAlert, Clock, Copy, FileText, Globe, Moon, Pencil, Search, SquareTerminal, Wrench, X } from 'lucide-react';
import { SentFiles } from './Attachments';
import { api, ApiError } from '../api';
import { agentLabel, cannotStart, chatTime, cx, modelName, waitLine } from '../format';
import { m } from '../messages';
import type { AgentOption, Card } from '../types';
import { movingText } from '../components/Hosts';
import { useMoving } from '../components/move';
import { askSwitch, modelMenuAsked, OLD_STATE_REASONS, useModelMenuAsk } from '../components/harness';
import { takeFirstBubble } from '../components/newSession';
import { type UploadProgress } from '../components/UploadBar';
import { supported, unsupported, type Feed } from './feed';
import { useFollowEnd } from './follow';
import { BackgroundPanel, TaskDot, CLAUDE_MODELS, ComposerControls, EFFORTS, fmtElapsed, PromptCard, TaskDrawer, taskName, taskTitle, useExpand, useTicking } from './Controls';
import { addonView, docs, useDoc, useDocSlot, useNow } from '../store';
import { taskStore } from '../components/tasks';
import { ChildDrawer } from './Child';
import { pickerArg, slashOf } from './slash';
import type { AskQuestion, ChatEvent, ControlOp, ControlResult, ConversationStatus, Hunk, ScreenKind, Task, ToolStatus, WakeState } from './types';
import { highlight, langOfFile } from './Markdown';
import { writeClipboard } from '../clipboard';
import { Partials, StreamText, usePartialIds, usePartialText, usePartialThinking, wordCount } from './stream';

const t = m.chat;
const WINDOW = 70;
/** What "Siguiente sin leer" stops at: what the session said or asked, not its tool rows. */
const UNREAD_STOPS = new Set<ChatEvent['k']>(['text', 'question', 'agent', 'error', 'event']);
/** Round 4: where the owner left each thread he scrolled up in, in this browser session (the first block he saw and its
 * height). Opening it again puts him there; at the end, or after a reload, it opens at the end. */
const readPlaces = new Map<string, { id: string; offset: number }>();

// ---------- blocks ----------

type Ev<K extends ChatEvent['k']> = Extract<ChatEvent, { k: K }>;
type ActEv = Ev<'tool'> | Ev<'thinking'> | Ev<'notice'>;
type Block =
  | { t: 'act'; key: string; evs: ActEv[]; u: boolean }
  /** A `turn` event: the turn ended here (it draws nothing; its duration goes to the turn's head). */
  | { t: 'end'; key: string; ms: number | null; at: string | null }
  /** The 10 points, 4: the owner stopped the turn from Forge (it draws nothing; the turn's head says "Lo detuviste"). */
  | { t: 'stop'; key: string; ev: Ev<'notice'> }
  | { t: 'divider'; key: string }
  /** Increment 5: the thread switched agents here (a boundary between two native transcripts). */
  | { t: 'switch'; key: string; ev: Ev<'notice'> }
  /** The 10 points, 6: subagents started together, one line ("A, B y C empezaron a trabajar"). */
  | { t: 'agents'; key: string; evs: Ev<'agent'>[]; u: boolean }
  | { t: 'one'; key: string; ev: Exclude<ChatEvent, ActEv | Ev<'turn'> | Ev<'agent'>>; u: boolean };

const isStop = (ev: ChatEvent) => ev.k === 'notice' && ev.kind === 'stopped';
/** "Interrumpido": an Esc from the terminal (or Enviar ya) ended the turn there. */
const isInterrupt = (ev: ChatEvent) => ev.k === 'notice' && !ev.kind && /^Interrumpido$/.test(ev.text);

/** Events → what is drawn: runs of tools and thinking collapse into one row; `at` maps each event id to its block. */
function buildBlocks(events: ChatEvent[], unreadId: string | null, keys?: Map<string, string>): { blocks: Block[]; at: Map<string, number> } {
  const out: Block[] = [];
  const at = new Map<string, number>();
  let act: Extract<Block, { t: 'act' }> | null = null;
  let agents: Extract<Block, { t: 'agents' }> | null = null;
  let unread = false;
  for (const ev of events) {
    if (ev.id === unreadId) {
      act = null;
      agents = null;
      unread = true;
      out.push({ t: 'divider', key: 'divider' });
    }
    if (ev.k === 'notice' && ev.from && ev.to) {
      act = null;
      agents = null;
      out.push({ t: 'switch', key: ev.id, ev });
      at.set(ev.id, out.length - 1);
      continue;
    }
    if (isStop(ev)) {
      act = null;
      agents = null;
      out.push({ t: 'stop', key: ev.id, ev: ev as Ev<'notice'> });
      at.set(ev.id, out.length - 1);
      continue;
    }
    if (ev.k === 'tool' || ev.k === 'thinking' || ev.k === 'notice') {
      agents = null;
      if (!act) {
        act = { t: 'act', key: `g:${ev.id}`, evs: [], u: unread };
        out.push(act);
      }
      act.evs.push(ev);
      at.set(ev.id, out.length - 1);
      continue;
    }
    act = null;
    if (ev.k === 'agent') {
      if (!agents) {
        agents = { t: 'agents', key: `ag:${ev.id}`, evs: [], u: unread };
        out.push(agents);
      }
      agents.evs.push(ev);
      at.set(ev.id, out.length - 1);
      continue;
    }
    agents = null;
    if (ev.k === 'turn') {
      out.push({ t: 'end', key: ev.id, ms: typeof ev.ms === 'number' ? ev.ms : null, at: ev.at ?? null });
      at.set(ev.id, out.length - 1);
      continue;
    }
    // a final text whose words streamed under another id keeps that block (the same element stays on screen)
    out.push({ t: 'one', key: (ev.k === 'text' && keys?.get(ev.id)) || ev.id, ev, u: unread });
    at.set(ev.id, out.length - 1);
  }
  return { blocks: out, at };
}
const firstId = (b: Block | undefined): string | null => (!b ? null : b.t === 'act' || b.t === 'agents' ? b.evs[0].id : b.t === 'one' || b.t === 'switch' ? b.ev.id : null);

const evsOf = (b: Block): ChatEvent[] => (b.t === 'act' || b.t === 'agents' ? b.evs : b.t === 'one' || b.t === 'switch' ? [b.ev] : []);
/** What starts a turn: his message, or a lifecycle notice injected into the session (it reacts to it the same way). */
const isUserBlock = (b: Block) => b.t === 'one' && (b.ev.k === 'user' || b.ev.k === 'event');
/** A step of the turn (folded with it): tool calls, notices and edits. */
const isStepBlock = (b: Block) => b.t === 'act' || (b.t === 'one' && b.ev.k === 'edit');

/**
 * One human turn: his message (or an agent switch, or nothing for a turn the session started by itself after a
 * background notice) and everything that follows until the next turn. A message he sent while it worked is part of the
 * turn it was read in: it follows a step (the CLI reads its queue between steps) with no end of the turn in between.
 */
interface Turn {
  key: string;
  start: Block | null;
  body: Block[];
  ended: boolean;
  stopped: boolean;
  /** The transcript's own duration of the turn, when it says. */
  ms: number | null;
}
function splitTurns(blocks: Block[], starts: Set<string> = new Set()): Turn[] {
  const turns: Turn[] = [];
  let cur: Turn = { key: '', start: null, body: [], ended: false, stopped: false, ms: null };
  const lastContent = (t: Turn) => {
    for (let i = t.body.length - 1; i >= 0; i--) if (t.body[i].t !== 'divider') return t.body[i];
    return null;
  };
  const begin = (start: Block | null, key: string) => {
    if (cur.start || cur.body.length) turns.push(cur);
    cur = { key, start, body: [], ended: false, stopped: false, ms: null };
  };
  for (const b of blocks) {
    if (b.t === 'switch') {
      begin(b, b.key);
      continue;
    }
    if (isUserBlock(b)) {
      const prev = lastContent(cur);
      // (a message this view saw arrive while nothing ran started its own turn, whatever came before it)
      const midTurn = !starts.has(b.key) && !!cur.start && !cur.ended && !!prev && (isStepBlock(prev) || prev.t === 'agents');
      if (!midTurn) {
        begin(b, b.key);
        continue;
      }
    } else if (cur.ended && b.t !== 'divider' && b.t !== 'end' && b.t !== 'stop') {
      // the session went on by itself after its turn ended (a background task's notice): a turn of its own
      begin(null, `a:${b.key}`);
    }
    if (b.t === 'end' && b.ms != null) {
      // the turn's own duration says where it started: a message of his that came after a turn that left no end of its
      // own (a crash, a lost marker) started this one, and what came before it is a turn of its own
      const begun = Date.parse(b.at ?? '') - b.ms;
      const off = (x: Block | null) => (x && atOf(x) ? Math.abs(Date.parse(atOf(x)!) - begun) : Infinity);
      let best = -1;
      cur.body.forEach((x, j) => {
        if (isUserBlock(x) && off(x) + 2000 < Math.min(off(cur.start), best >= 0 ? off(cur.body[best]) : Infinity)) best = j;
      });
      if (best >= 0 && Number.isFinite(begun)) {
        const head = cur.body[best];
        turns.push({ ...cur, body: cur.body.slice(0, best), ended: true });
        cur = { key: head.key, start: head, body: cur.body.slice(best + 1), ended: false, stopped: false, ms: null };
      }
    }
    cur.body.push(b);
    if (b.t === 'end') {
      cur.ended = true;
      cur.ms = b.ms;
    } else if (b.t === 'stop') {
      cur.ended = true;
      cur.stopped = true;
    } else if (b.t === 'act' && b.evs.some(isInterrupt)) cur.ended = true;
  }
  if (cur.start || cur.body.length) turns.push(cur);
  return turns;
}

/** What the conversation draws, in order: each of these is one `.cbk` element, keyed, so a turn that ends folds by
 * removing its intermediate rows around the ones that stay (the head and the final answer never remount). */
type Row =
  /** `live`: a block of the turn that runs now (its running steps spin). */
  | { t: 'block'; key: string; b: Block; mid?: boolean; live?: boolean }
  | { t: 'head'; key: string; turn: TurnInfo }
  | { t: 'foot'; key: string; turn: TurnInfo }
  | { t: 'pend'; key: string; p: Bubble }
  /** The 10 points, 4: a turn he stopped whose background command still runs: "Sigue corriendo: <label> · 2 min". */
  | { t: 'alive'; key: string; tasks: Task[] };
/** A message of his that is not in the transcript yet: on its way (`sending`/`sent`), or waiting in the session's
 * queue until it reads it at its next step (`queued`). */
interface Bubble {
  key: string;
  text: string;
  files: { name: string; url?: string }[];
  state: 'sending' | 'sent' | 'queued';
  /** "Enviar ya" on it (the newest one waiting while the turn runs). */
  sendNow?: boolean;
}
interface TurnInfo {
  key: string;
  running: boolean;
  stopped: boolean;
  startedAt: string | null;
  ms: number | null;
  /** Folded: its intermediate part is behind the head. */
  open: boolean;
  canOpen: boolean;
  /** A step of the running turn runs now (its own row spins, so the status line says nothing). */
  busy: boolean;
  /** The final answer's text (Copiar), or "" when it has none. */
  copy: string;
  /** Its head is drawn (a turn with only an answer, never watched running, has none). */
  headed: boolean;
  /** Its newest block is its text (being written): no "Pensando" under it. */
  textLast: boolean;
}
function atOf(b: Block): string | null {
  return b.t === 'act' || b.t === 'agents' ? (b.evs[0].at ?? null) : b.t === 'one' || b.t === 'switch' || b.t === 'stop' ? (b.ev.at ?? null) : b.t === 'end' ? b.at : null;
}
/** How long a turn the transcript gave no duration for took: from its start to its last event's end. */
function spanOf(startedAt: string | null, body: Block[]): number | null {
  const a = Date.parse(startedAt ?? '');
  let b = NaN;
  for (const x of body) for (const e of evsOf(x)) {
    const end = Date.parse(e.at ?? '') + ((e as { ms?: number }).ms ?? 0);
    if (Number.isFinite(end) && !(end <= b)) b = end;
  }
  return Number.isFinite(a) && Number.isFinite(b) && b > a ? b - a : null;
}

/**
 * The turns as rows. A running turn (the newest, while the session works): his message, the head, then every block in
 * transcript order as it comes (its text, each step as its own row, his messages read mid-turn: the steps contract,
 * owner 2026-11-30, like the Codex app), then the status line ("Pensando", or the line the terminal writes), then what
 * he sent that waits in its queue. A finished turn: his
 * message, the head that folds everything intermediate ("Trabajó 25 s ›"), the final answer and its Copiar row; with no
 * final answer (or stopped) the intermediate part shows open, so there is never an empty answer. A turn with only its
 * answer has no head unless it ran in this view.
 */
function layoutRows(turns: Turn[], o: { working: boolean; open: Set<string>; live: Set<string>; queued: Bubble[]; sending: Bubble[]; sentAt: string | null; alive?: (ids: Set<string>) => Task[] }): Row[] {
  const rows: Row[] = [];
  const last = turns.length - 1;
  turns.forEach((turn, i) => {
    const running = i === last && o.working && !o.sending.length;
    if (running && turn.key) o.live.add(turn.key);
    if (turn.start) rows.push({ t: 'block', key: turn.start.key, b: turn.start });
    const body = turn.body.filter((b) => b.t !== 'end' && b.t !== 'stop');
    // what precedes the first turn an older page holds: as it is
    if (!turn.key) {
      for (const b of body) rows.push({ t: 'block', key: b.key, b });
      return;
    }
    const startedAt = turn.start ? atOf(turn.start) : (body.map(atOf).find(Boolean) ?? null);
    const content = body.filter((b) => b.t !== 'divider');
    const lastContent = content[content.length - 1];
    const textLast = lastContent?.t === 'one' && lastContent.ev.k === 'text';
    if (running) {
      const busy = body.some((b) => (b.t === 'act' ? b.evs.some((e) => e.k === 'tool' && e.status === 'running') : b.t === 'one' && b.ev.k === 'edit' && b.ev.status === 'running'));
      const info: TurnInfo = { key: turn.key, running: true, stopped: false, startedAt, ms: null, open: true, canOpen: false, busy, copy: '', headed: true, textLast };
      rows.push({ t: 'head', key: `h:${turn.key}`, turn: info });
      for (const b of body) rows.push({ t: 'block', key: b.key, b, live: true });
      // the status line ends the turn, like the Codex app's: it only grows downwards, nothing above it moves
      rows.push({ t: 'foot', key: `f:${turn.key}`, turn: info });
      for (const q of o.queued) rows.push({ t: 'pend', key: q.key, p: q });
      return;
    }
    // the final answer: the turn's last words, when nothing came after them (a stopped turn has none)
    const final = !turn.stopped && textLast ? (lastContent as Extract<Block, { t: 'one' }>) : null;
    const middle = final ? body.filter((b) => b !== final) : body;
    const hasMiddle = middle.some((b) => b.t !== 'divider');
    const headed = hasMiddle || turn.stopped || o.live.has(turn.key);
    const isOpen = hasMiddle && !final !== o.open.has(`turn:${turn.key}`);
    const info: TurnInfo = { key: turn.key, running: false, stopped: turn.stopped, startedAt, ms: turn.ms ?? spanOf(startedAt, body), open: isOpen, canOpen: hasMiddle, busy: false, copy: final?.ev.k === 'text' ? final.ev.md : '', headed, textLast };
    if (headed) {
      // "Hasta aquí leíste" inside what folds goes before the head, so what is new still starts at it
      if (!isOpen && middle.some((b) => b.t === 'divider')) rows.push({ t: 'block', key: 'divider', b: { t: 'divider', key: 'divider' } });
      rows.push({ t: 'head', key: `h:${turn.key}`, turn: info });
      if (isOpen) for (const b of middle) rows.push({ t: 'block', key: b.key, b, mid: true });
    } else for (const b of middle) rows.push({ t: 'block', key: b.key, b });
    if (final) {
      rows.push({ t: 'block', key: final.key, b: final });
      rows.push({ t: 'foot', key: `f:${turn.key}`, turn: info });
    }
    // stopped: a background command of this turn that is still alive says so, with Terminarlo
    if (turn.stopped && o.alive) {
      const alive = o.alive(new Set(turn.body.flatMap(evsOf).map((e) => e.id)));
      if (alive.length) rows.push({ t: 'alive', key: `al:${turn.key}`, tasks: alive });
    }
    if (i === last) for (const q of o.queued) rows.push({ t: 'pend', key: q.key, p: q });
  });
  if (!turns.length) for (const q of o.queued) rows.push({ t: 'pend', key: q.key, p: q });
  // his message on its way; the turn it starts shows only once the server took it (it may still be refused)
  for (const p of o.sending) rows.push({ t: 'pend', key: p.key, p });
  if (o.sending.some((p) => p.state === 'sent')) {
    const info: TurnInfo = { key: 'ahead', running: true, stopped: false, startedAt: o.sentAt, ms: null, open: true, canOpen: false, busy: false, copy: '', headed: true, textLast: false };
    rows.push({ t: 'head', key: 'h:ahead', turn: info }, { t: 'foot', key: 'f:ahead', turn: info });
  }
  return rows;
}
const rowId = (r: Row | undefined) => (r?.t === 'block' ? firstId(r.b) : null);

/** Older pages start at a human turn, so a block's key stays the same when they are put before it. */
const keyOf = (b: { key: string } | undefined) => b?.key ?? null;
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
  /** The 10 points, 6: the background panel, on its list or on one task of it. */
  openBackground?: (taskId?: string | null) => void;
  /** Text grew (before the paint): at the end, the view keeps the end in view in the same frame. */
  follow?: () => void;
}
const ChatCtx = createContext<Ctx>({ cardId: '', expand: true, taskOf: () => undefined, openTask: () => {}, screen: null, answer: () => {}, onTerminal: () => {}, partials: null, fresh: () => false, shownBefore: () => 0 });

/** A message of the session: revealed word by word while it is written or when it just arrived; else as it is. */
function TextBlock({ ev }: { ev: Ev<'text'> }) {
  const ctx = useContext(ChatCtx);
  const partial = usePartialText(ctx.partials, ev.id);
  // decided once, when the block appears: a message already there when the thread opened shows at once
  // (asked every time: a text revealed once shows at once when it is drawn again, a folded turn opened)
  const [animate] = useState(() => [ctx.fresh(ev.id), partial !== null, ctx.shownBefore(ev.id) > 0].some(Boolean));
  // text written before this view watched (a reconnection's first frames) shows at once; a block taking over a streamed
  // one goes on from where that one was
  const [from] = useState(() => (partial !== null && ctx.partials?.wasBefore(ev.id) ? wordCount(partial) : ctx.shownBefore(ev.id)));
  return <StreamText text={partial ?? ev.md} streaming={partial !== null} animate={animate} from={from} className="md ctext" onGrow={ctx.follow} />;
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
  const u = m.dur;
  if (s < 60) return u.s(s);
  const min = Math.floor(s / 60);
  if (min < 60) return s % 60 ? `${u.min(min)} ${u.s(s % 60)}` : u.min(min);
  const h = Math.floor(min / 60);
  return min % 60 ? `${u.h(h)} ${u.min(min % 60)}` : u.h(h);
}

const KIND_ICON = { bash: SquareTerminal, read: FileText, search: Search, web: Globe, wait: Clock, mcp: Wrench, other: Wrench, edit: Pencil } as const;

/** A protocol session names some items only by their type (`commandExecution`): their icon and words, or what they ran. */
const PROTOCOL: [RegExp, keyof typeof KIND_ICON][] = [[/^(commandExecution|exec|Bash)$/i, 'bash'], [/^(fileChange|apply_patch)$/i, 'edit'], [/^webSearch$/i, 'web']];
function stepLook(ev: Ev<'tool'>): { Icon: typeof Wrench; label: string } {
  let kind: keyof typeof KIND_ICON = ev.kind;
  let label = ev.label || ev.name;
  if (ev.kind === 'other')
    for (const [re, k] of PROTOCOL)
      if (re.test(ev.name)) {
        kind = k;
        if (label === ev.name) label = ev.cmd || ev.query || t.protocolStep[k] || label;
      }
  return { Icon: KIND_ICON[kind] ?? Wrench, label };
}

/** A web link the server parsed out of a tool's result: only http(s) is a link. */
const webHref = (url: string | undefined) => (url && /^https?:\/\//i.test(url) ? url : undefined);
const hostOf = (url: string) => {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
};

// ---------- steps (the steps contract, owner 2026-11-30: every step in order, like the Codex app) ----------

/** A run of tool calls, thinking and notices as rows: each one its own row, in order; consecutive reads and searches
 * are one "Explorado" row (Codex's "Explored") that lists them. */
type Step = { t: 'ev'; ev: ActEv } | { t: 'explore'; key: string; evs: Ev<'tool'>[] };
const isExplore = (e: ActEv): e is Ev<'tool'> => e.k === 'tool' && (e.kind === 'read' || e.kind === 'search');
function stepsOf(evs: ActEv[]): Step[] {
  const out: Step[] = [];
  for (const e of evs) {
    const last = out[out.length - 1];
    if (!isExplore(e)) out.push({ t: 'ev', ev: e });
    else if (last?.t === 'explore') last.evs.push(e);
    else out.push({ t: 'explore', key: `x:${e.id}`, evs: [e] });
  }
  return out;
}

/** A step's state at the row's end: the ring while it runs (only in the turn that runs now), a check once done, the
 * warning when it failed. */
function StatusMark({ status, failed, live }: { status?: ToolStatus; failed: boolean; live: boolean }) {
  if (failed) return <CircleAlert size={13} className="x" aria-label={t.failedTool} />;
  if (status === 'running') return live ? <Spinner size={13} label={t.running} /> : null;
  return <Check size={13} className="ok" aria-label={t.stepDone} />;
}

function StepList({ b, open, toggle, live }: { b: Extract<Block, { t: 'act' }>; open: Set<string>; toggle: (k: string) => void; live: boolean }) {
  return (
    <ul className="cal steps">
      {stepsOf(b.evs).map((s) =>
        s.t === 'explore' ? (
          <ExploreItem key={s.key} evs={s.evs} shut={open.has(`shut:${s.key}`)} toggleShut={() => toggle(`shut:${s.key}`)} open={open} toggle={toggle} live={live} />
        ) : (
          <ActItem key={s.ev.id} ev={s.ev} live={live} open={open.has(s.ev.id)} toggle={() => toggle(s.ev.id)} />
        ),
      )}
    </ul>
  );
}

/** "Explorado · 2 archivos, 1 búsqueda": its reads and searches listed under it (open by default; a click folds it). */
function ExploreItem({ evs, shut, toggleShut, open, toggle, live }: { evs: Ev<'tool'>[]; shut: boolean; toggleShut: () => void; open: Set<string>; toggle: (k: string) => void; live: boolean }) {
  const files = evs.filter((e) => e.kind === 'read').length;
  const what = [files ? t.nFiles(files) : '', evs.length - files ? t.nSearches(evs.length - files) : ''].filter(Boolean).join(', ');
  const running = evs.some((e) => e.status === 'running');
  const failed = evs.some((e) => e.error || e.status === 'failed');
  const ms = evs.reduce((n, e) => n + (e.ms ?? 0), 0);
  return (
    <li className={cx('cai cexp', !shut && 'open')} data-kind="explore" data-status={running ? 'running' : failed ? 'failed' : 'done'}>
      <button className="caib" aria-expanded={!shut} onClick={toggleShut}>
        <Search size={14} aria-hidden="true" />
        <span className="l">{running && live ? t.exploring(what) : t.explored(what)}</span>
        <span className="d">{running ? '' : dur(ms)}</span>
        <StatusMark status={running ? 'running' : 'done'} failed={failed && !running} live={live} />
      </button>
      {!shut && (
        <ul className="cal">
          {evs.map((e) => (
            <ToolItem key={e.id} ev={e} open={open.has(e.id)} toggle={() => toggle(e.id)} live={live} />
          ))}
        </ul>
      )}
    </li>
  );
}

function ActItem({ ev, open, toggle, live }: { ev: ActEv; open: boolean; toggle: () => void; live: boolean }) {
  if (ev.k === 'thinking') {
    return (
      <li className="cai think" data-kind="thinking">
        <button className="caib" aria-expanded={ev.text ? open : undefined} onClick={toggle} disabled={!ev.text}>
          <Brain size={14} aria-hidden="true" />
          <span className="l">{t.thought(dur(ev.ms))}</span>
        </button>
        {open && ev.text && <div className="cathink">{ev.text}</div>}
      </li>
    );
  }
  if (ev.k === 'notice') {
    return (
      <li className={cx('cai', ev.error && 'err')} data-kind="notice">
        <div className="caib static">
          <Bell size={14} aria-hidden="true" />
          <span className="l">{ev.text}</span>
        </div>
      </li>
    );
  }
  return <ToolItem ev={ev} open={open} toggle={toggle} live={live} />;
}

/** One step: its icon, what it did, how long, its state; opened, what it ran and what came back (a web search: its
 * query and result links; a fetched page: its address and the start of the page). */
function ToolItem({ ev, open, toggle, live }: { ev: Ev<'tool'>; open: boolean; toggle: () => void; live: boolean }) {
  const ctx = useContext(ChatCtx);
  const { Icon, label } = stepLook(ev);
  const failed = !!ev.error || ev.status === 'failed';
  const running = ev.status === 'running';
  const search = ev.kind === 'web' && (ev.query != null || ev.results != null);
  const page = ev.kind === 'web' && !search ? webHref(ev.url) : undefined;
  // the event carries the command and its output (capped, redacted); opening the row reads the longer version from
  // the expand route where the server has one
  const full = useExpand(ctx.cardId, ev.id, open && ctx.expand && !search);
  const cmd = full?.command || ev.cmd;
  const out = full?.output || ev.out || ev.summary;
  const loading = full === undefined && ctx.expand && supported('expand') && !search;
  return (
    <li className={cx('cai', failed && 'err')} data-kind={ev.kind} data-status={ev.status}>
      <button className="caib" aria-expanded={open} onClick={toggle}>
        <Icon size={14} aria-hidden="true" />
        <span className="l">{label}</span>
        {ev.bg && <span className="bgk">{t.background}</span>}
        <span className="d">{running ? '' : dur(ev.ms)}</span>
        <StatusMark status={ev.status} failed={failed} live={live} />
      </button>
      {open && (
        <div className="caio">
          {search ? (
            <>
              <pre className="cmd">{ev.query ?? ev.label}</pre>
              {ev.results?.length ? (
                <ul className="clinks">
                  {ev.results.map((r, i) => (
                    <li key={`${i}:${r.url}`}>
                      <a href={webHref(r.url)} target="_blank" rel="noreferrer noopener">
                        <span className="tt">{r.title || r.url}</span>
                        <span className="u">{hostOf(r.url)}</span>
                      </a>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="cenone">{running && live ? t.noResults : t.noOutput}</p>
              )}
            </>
          ) : (
            <>
              {page ? (
                <a className="curl" href={page} target="_blank" rel="noreferrer noopener">
                  {page}
                </a>
              ) : cmd ? (
                ev.kind === 'bash' ? <pre className="cmd" dangerouslySetInnerHTML={{ __html: highlight(cmd, 'bash') }} /> : <pre className="cmd">{cmd}</pre>
              ) : (
                <pre className="cmd">{ev.path || label}</pre>
              )}
              {out ? <pre className="out">{out}</pre> : loading ? <p className="cenone">{m.loading}</p> : <p className="cenone">{running && live ? t.noOutputYet : t.noOutput}</p>}
              {full?.truncated && <p className="cenone">{t.outputCut}</p>}
            </>
          )}
          <Progress eventId={ev.id} />
        </div>
      )}
    </li>
  );
}

// ---------- pieces ----------

/** A message normalized as the owner's own words keeps its source tag in stored text; hide that tag in the bubble. */
const relayedText = (text: string) => text.replace(/^\s*\[[A-Z][A-Z0-9-]{1,30}\]\s*/, '');

function UserBubble({ ev }: { ev: Ev<'user'> }) {
  const relayed = ev.from === 'owner';
  const text = relayed ? relayedText(ev.text) : ev.text;
  return (
    <div className={cx('cu', ev.from && !relayed && 'from', relayed && 'relayed')}>
      {ev.from && <div className="cuf">{relayed ? t.relayed : t.fromSession(ev.from)}</div>}
      {/* what he attached, seen again after sending (contract §4); an older server only counts the images */}
      {!!ev.attachments?.length && <SentFiles list={ev.attachments} />}
      {(text || !!ev.pasted?.length || (!!ev.images && !ev.attachments?.length)) && (
        <div className="cub">
          {text && <div className="cut">{text}</div>}
          {ev.pasted?.map((p, i) => <Pasted key={i} text={p.text} lines={p.lines} />)}
          {!!ev.images && !ev.attachments?.length && <div className="cuimg">{t.images(ev.images)}</div>}
        </div>
      )}
    </div>
  );
}

/**
 * A lifecycle notice injected into the session (`[CUSTOMER-EVENT] …`, the steps contract §2): a compact card on the
 * session's side, never his bubble: its tag as a small label, who and what on one line, the time; "Mostrar todo" opens
 * the whole notice.
 */
function EventCard({ ev }: { ev: Ev<'event'> }) {
  const [open, setOpen] = useState(false);
  const label = addonView()?.tagLabels[ev.tag] ?? t.eventTag[ev.tag] ?? ev.tag.toLowerCase().replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
  const line = [ev.who, ev.body].filter(Boolean).join(' · ');
  const time = ev.at ? chatTime(ev.at, Date.now()) : '';
  const more = !!ev.text && ev.text.trim() !== ev.body.trim();
  return (
    <div className={cx('cev', open && 'open')} data-tag={ev.tag}>
      <div className="cevh">
        <span className="cevk">{label}</span>
        <span className="cevl">{line}</span>
        {time && <span className="cevt">{time}</span>}
      </div>
      {more && (
        <button className="lnk cevm" data-act="event-all" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? t.eventLess : t.eventAll}
        </button>
      )}
      {open && <pre className="cevx">{ev.text}</pre>}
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

function EditRow({ ev, open, toggle, live }: { ev: Ev<'edit'>; open: boolean; toggle: () => void; live: boolean }) {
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
        {live && ev.status === 'running' && <Spinner size={13} label={t.running} />}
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

/** "A, B y C" / "A, B, and C", in the chosen language */
const listWords = (words: string[]) => new Intl.ListFormat(m.locale, { type: 'conjunction' }).format(words);
/**
 * The 10 points, 6: subagents started together are one line in the turn, "Revisar diseño, Probar pagos y Buscar tests
 * empezaron a trabajar" ("terminaron" once all did), with each one's mark; it opens En segundo plano.
 */
function AgentsLine({ evs }: { evs: Ev<'agent'>[] }) {
  const ctx = useContext(ChatCtx);
  const running = evs.some((e) => e.status === 'running');
  const names = listWords(evs.map((e) => e.description || e.subagent));
  const verb = evs.length === 1 ? (running ? t.agentsStartedOne : t.agentsDoneOne) : running ? t.agentsStarted : t.agentsDone;
  const one = evs.length === 1 ? ctx.taskOf(evs[0].id) : undefined;
  return (
    <button className="cag" data-agents={evs.length} onClick={() => ctx.openBackground?.(one?.id ?? null)}>
      <span className="dots" aria-hidden="true">
        {evs.map((e) => (
          <TaskDot key={e.id} status={e.status} size={13} />
        ))}
      </span>
      <span className="l">
        {names} {verb}
      </span>
    </button>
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
  if (b.t === 'end' || b.t === 'stop') return null;
  if (b.t === 'switch') return <SwitchLine ev={b.ev} />;
  if (b.t === 'act') return <StepList b={b} open={open} toggle={toggle} live={live} />;
  if (b.t === 'agents') return <AgentsLine evs={b.evs} />;
  const ev = b.ev;
  switch (ev.k) {
    case 'user':
      return <UserBubble ev={ev} />;
    case 'event':
      return <EventCard ev={ev} />;
    case 'text':
      return <TextBlock ev={ev} />;
    case 'edit':
      return <EditRow ev={ev} open={open.has(ev.id)} toggle={() => toggle(ev.id)} live={live} />;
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
  const text = [m.forge.harness.changed(agentLabel(ev.from ?? null, agents), agentLabel(ev.to ?? null, agents)), modelName(ev.model ?? null), ev.interrupted ? m.forge.harness.interruptedTurn : '', time].filter(Boolean).join(' · ');
  return (
    <div className="cx cswitch" role="separator" aria-label={text}>
      <span>{text}</span>
    </div>
  );
}
/** The fleet's agents (their labels), for what the conversation names. */
const AgentsContext = createContext<AgentOption[]>([]);

/** The quiet row under an answer: Copiar (its markdown), with how long the turn took when no head says it. */
function CopyRow({ ms, copy }: { ms: number | null; copy: string }) {
  const [done, setDone] = useState(false);
  const d = ms != null && ms >= 1000 ? dur(ms) : '';
  if (!copy && !d) return null;
  return (
    <div className="cmeta">
      {d && <span>{t.worked(d)}</span>}
      {copy && (
        <button
          className="cmc"
          data-act="copy-reply"
          aria-label={t.copyReply}
          title={t.copyReply}
          onClick={() =>
            void writeClipboard(copy).then((ok) => {
              if (!ok) return;
              setDone(true);
              setTimeout(() => setDone(false), 1400);
            })
          }
        >
          {done ? <Check size={14} /> : <Copy size={14} />}
        </button>
      )}
    </div>
  );
}

/** The message that is in the box when a thread opens: the one whose words it holds or, with the box empty, the last
 * that came back. (A reload takes the files from the page: such a message waits on its own line and goes from its
 * uploads; without them nothing of it went out, and its words stay in the box.) */
function openingBox(cardId: string): string | null {
  const words = draft.get(cardId).trim();
  const x = outbox.get(cardId).filter((y) => y.held && (words ? y.text === words : !y.files.length || inHand.has(y.key))).at(-1);
  if (!x) return null;
  if (x.files.length && !inHand.has(x.key)) {
    if (x.uploads) draft.set(cardId, '');
    return null;
  }
  draft.set(cardId, x.text);
  return x.key;
}

/** A message named in one line. */
const short = (text: string) => (text.length > 80 ? `${text.slice(0, 80)}…` : text);

/** His message that is not in the transcript yet: on its way ("Enviando…", "Escrito en la sesión"), or waiting in the
 * session's queue inside the running turn ("la lee en su siguiente paso", with "Enviar ya"). */
function PendBubble({ p, onSendNow }: { p: Bubble; onSendNow: () => void }) {
  return (
    <div className="cbk k-user pend" data-state={p.state}>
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
        <div className="cus">
          {p.state === 'sending' ? t.sending : p.state === 'queued' ? t.readsNext : t.sentToSession}
          {p.sendNow && (
            <button className="lnk" data-act="send-now" onClick={onSendNow}>
              {t.sendNow}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** "Sigue corriendo: npm test · 2 min" and Terminarlo (one click, no confirmation); then "Terminado", or "Ya había
 * terminado" when it was not running any more. */
function AliveLine({ task, state, onEnd }: { task: Task; state: 'ending' | 'ok' | 'gone' | null; onEnd: () => void }) {
  const live = useTicking(state ? null : task);
  const label = taskTitle(task) ?? task.label;
  return (
    <div className="calive" data-task={task.id} data-state={state ?? 'running'}>
      {state === 'ok' || state === 'gone' ? <Check size={14} aria-hidden="true" /> : <Spinner size={14} />}
      <span className="l">{t.aliveLine(label, live != null && live >= 1000 ? fmtElapsed(live) : '')}</span>
      {state === 'ok' ? (
        <span className="r">{t.ended}</span>
      ) : state === 'gone' ? (
        <span className="r">{t.alreadyEnded}</span>
      ) : (
        <button className="lnk" data-act="end-task" disabled={state === 'ending'} onClick={onEnd}>
          {state === 'ending' ? t.ending : t.endIt}
        </button>
      )}
    </div>
  );
}

/** One calm line under the last turn (owner 2026-11-13): the ring and "Sus agentes trabajan …" / "Corriendo …", or the
 * clock and "Esperando a …", and Terminarlo while Forge can end it. */
function WaitBodyLine({ card, task, state, onEnd }: { card: Card; task: Task | null; state: 'ending' | 'ok' | 'gone' | null; onEnd: (task: Task) => void }) {
  const now = useNow();
  const busy = card.activity?.state === 'agents' || card.activity?.state === 'command';
  return (
    <div className="cbk k-wait" data-state={card.activity?.state}>
      <div className="calive cwait">
        {busy ? <Spinner size={14} /> : <Clock size={14} aria-hidden="true" />}
        <span className="l">{waitLine(card, now)}</span>
        {task && (state === 'ok' ? <span className="r">{t.ended}</span> : state === 'gone' ? <span className="r">{t.alreadyEnded}</span> : (
          <button className="lnk" data-act="end-task" disabled={state === 'ending'} onClick={() => onEnd(task)}>
            {state === 'ending' ? t.ending : t.endIt}
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------- the view ----------

interface Pending {
  key: string;
  text: string;
  files: { name: string; url?: string }[];
  state: 'sending' | 'sent';
  /** When the server took it: the turn it starts counts from here until the transcript has it. */
  sentAt?: string;
  /** Sent while the session worked: it shows in the box's queue row, not as a bubble, until the transcript has it. */
  queued: boolean;
  /** User events on screen when it was sent: the first new one is this message in the transcript. */
  users: number;
  /** The last thing said when it was sent; and sent again, when its first try went: that one may be there already. */
  after?: string;
  again?: number;
}
const isSaid = (e: ChatEvent) => e.k === 'user' || e.k === 'event';
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Two clocks (this device's and the session's) can differ this much. */
const CLOCKS_MS = 5 * 60_000;
/** The conversation shows a message the server has taken: its bubble would be the same one twice. This decides only what
 * is drawn; what he wrote is kept or let go of by the server's word (outbox.ts). */
function drawnAlready(p: Pending, events: ChatEvent[]): boolean {
  const from = p.again ? 0 : events.findIndex((e) => e.id === p.after) + 1;
  const his = flat(p.text).slice(0, 200);
  return events.slice(from).some((e) => (e.k === 'user' || e.k === 'event') && !(p.again && Date.parse(e.at ?? '') < p.again - CLOCKS_MS) && flat([e.text, ...((e.k === 'user' && e.pasted) || []).map((x) => x.text)].join(' ')).includes(his));
}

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
 * The 10 points, 1 and 2 (the Codex desktop app): a turn's head is one line over a hairline. While it runs,
 * "Trabajando · 41 s"; when it ends it becomes, in place, "Trabajó 2 min 14 s ›" ("Lo detuviste ›" when he stopped it),
 * which folds everything intermediate (text, steps, his messages during the turn) and opens it again in order.
 */
function TurnHead({ turn, status, toggle }: { turn: TurnInfo; status: ConversationStatus | null; toggle: (k: string) => void }) {
  const { running, startedAt, ms } = turn;
  const elapsed = useElapsed(status?.working?.elapsedMs != null ? { ms: status.working.elapsedMs, at: status.observedAt } : null, startedAt, running);
  // the time it ran, kept when it stops (the transcript's own duration wins once it has it)
  const last = useRef<number | null>(null);
  if (running && elapsed != null) last.current = elapsed;
  if (running)
    return (
      <div className="cwork" role="status">
        <Spinner size={14} />
        <span>{t.working(elapsed != null && elapsed >= 1000 ? fmtElapsed(elapsed) : '')}</span>
      </div>
    );
  const done = ms ?? last.current;
  const label = turn.stopped ? t.stoppedHead : t.worked(dur(done ?? undefined));
  if (!turn.canOpen)
    return (
      <div className="cwork" role="status">
        <span>{label}</span>
      </div>
    );
  return (
    <button className="cwork cworkb" aria-expanded={turn.open} onClick={() => toggle(`turn:${turn.key}`)}>
      <span>{label}</span>
      <ChevronRight size={14} className="chev" aria-hidden="true" />
    </button>
  );
}

/**
 * The running turn's last line: the line the terminal writes now, or "Pensando" while no step runs and no text is being
 * written (a step that runs spins in its own row). One line of fixed height, so the turn never gets shorter.
 */
function TurnFoot({ label, quiet }: { label: string | null; quiet: boolean }) {
  return (
    <div className="cturnf" role="status" aria-live="polite">
      {label ? (
        <span className="lbl" title={label}>
          <SquareTerminal size={14} aria-hidden="true" />
          <span>{label}</span>
        </span>
      ) : quiet ? null : (
        <span className="cthink">
          <span className="shim">{t.thinkingShort}</span>
        </span>
      )}
    </div>
  );
}
/** The line the terminal is writing now, as one short line (its last line with words; the bullet the CLI draws left out). */
const liveLine = (text: string | null) => {
  if (!text) return null;
  const lines = text.split('\n').map((l) => l.replace(/^[\s●⏺⎿·*✻>$]+/u, '').trim()).filter(Boolean);
  return lines.at(-1)?.slice(0, 200) ?? null;
};

export function ChatView({ card, feed, models, agents, active, touch, seenAtOpen, onTerminal, toast, bottom, answerWith, placeholder, wake: thread }: { card: Card; feed: Feed; models: string[]; agents: AgentOption[]; active: boolean; touch: boolean; seenAtOpen: string | null; onTerminal: () => void; toast: (text: string) => void; bottom?: React.ReactNode; answerWith?: ((text: string) => Promise<boolean>) | null; placeholder?: string; wake?: WakeState }) {
  const { events, live, phase: status, status: line, tasks, tasksNext, taskCounts } = feed;
  const moving = useMoving(card.id);
  // Forge: a task's steps open in the document panel; this view draws them there (it holds the stream they come by), and
  // the background panel too (the 10 points, 6: En segundo plano)
  const doc = useDoc();
  const slot = useDocSlot();
  const bgOpen = doc?.kind === 'background' && doc.cardId === card.id;
  const fromPanel = doc?.kind === 'task' && doc.cardId === card.id && !!doc.back;
  const openBackground = (taskId?: string | null) => {
    const task = taskId ? tasks?.find((x) => x.id === taskId) : undefined;
    if (task) return openTaskFrom(task, true);
    docs.open({ kind: 'background', cardId: card.id, title: t.tasksTitle });
  };
  const openTaskFrom = (task: Task, back: boolean) => {
    known.current = task;
    docs.open({ kind: 'task', cardId: card.id, taskId: task.id, title: `${t.taskKind[task.kind] ?? task.kind} · ${taskName(task)}`, back });
  };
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
  // What he sent and the session has not taken (outbox.ts). One that comes back while the box is empty goes back into it
  // (`boxed`), with its line above; one that comes back while he writes another keeps its own line, and its own button.
  const mail = useOutbox(card.id);
  const [boxed, setBoxedKey] = useState<string | null>(() => openingBox(card.id));
  const [files, setFiles] = useState<Attachment[]>(() => (boxed && inHand.get(boxed)) || []);
  // round 4: a session he just started shows his first message until its transcript has it
  const [pending, setPending] = useState<Pending[]>(() => {
    const first = takeFirstBubble(card.id);
    return first ? [{ key: 'first', text: first.text, files: first.files, state: 'sent', users: 0, queued: false }] : [];
  });
  const scroller = useRef<HTMLDivElement>(null);
  // following the end is his intent (follow.ts): our own scrolls go through setTop
  const { follow, setTop, scrolled, handlers: followHandlers } = useFollowEnd(scroller);
  const prevHeight = useRef<number | null>(null);
  const placed = useRef(false);
  const wantOlder = useRef(false);
  const lastSeenEnd = useRef<string | null>(null);

  // the screen says it when the server reads it (only a live status line or "esc to interrupt" is running); a server
  // without the status route leaves the board's own reading of the card
  const screen = line?.screen?.kind ?? null;
  // (the 10 points, 9: only a turn; a session that waits on its own background job is not working, and offers no Detener)
  const working = line ? screen === 'running' : card.activity ? card.activity.state === 'turn' : card.turn === 'working' || card.agentState === 'busy';
  // a dialog on screen: what is typed would answer it (Enter picks an option), so the composer waits
  const dialog = screen === 'question' || screen === 'permission' || screen === 'planApproval' || screen === 'menu';
  const boxedRef = useRef(boxed);
  const setBoxed = (key: string | null) => {
    boxedRef.current = key;
    setBoxedKey(key);
  };
  const boxEmpty = useRef(true);
  // about what is in the box, until he sends or closes it: the version he edited may have arrived, or its files are gone
  const [aside, setAside] = useState<string | null>(null);
  const edited = () => {
    const x = outbox.get(card.id).find((y) => y.key === boxedRef.current);
    if (!x) return;
    setBoxed(null);
    setAside(x.held?.maybe ? t.sendEdited : null);
    outbox.drop(card.id, x.key);
  };
  // files dropped anywhere on the conversation go to the composer (while a dialog waits, they are not taken)
  const drop = useFileDrop((list) => {
    if (dialog) return;
    edited();
    setFiles((f) => [...f, ...list.map(attach)]);
  });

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
  // the turns he watched run in this view (by their first block's key): their head stays when they end
  const liveTurns = useRef(new Set<string>());
  // his messages this view saw arrive while nothing ran: each started a turn of its own (read below, before the turns)
  const turnStarts = useRef(new Set<string>());
  // text events that arrive while he looks are revealed word by word; what was there when the thread opened (and older
  // pages) shows at once
  const seenIds = useRef<Set<string> | null>(null);
  const freshIds = useRef(new Set<string>());
  const lastKnown = useRef<string | null>(null);
  if (seenIds.current && events.length) {
    const from = lastKnown.current ? events.findIndex((e) => e.id === lastKnown.current) : -1;
    const seen = seenIds.current;
    const firstSeen = events.findIndex((e) => seen.has(e.id));
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (seenIds.current.has(e.id)) continue;
      seenIds.current.add(e.id);
      // (a text whose words were streamed was already read word by word: it is not revealed again)
      if (from >= 0 && i > from && e.k === 'text' && Date.now() - writingAt.current > 3000 && !feed.partials.has(e.id) && !feed.streamed.has(e.id)) freshIds.current.add(e.id);
      if (from >= 0 && i > from && (e.k === 'user' || e.k === 'event') && !working) turnStarts.current.add(e.id);
      // his message that reached this view after what answered it (another device, a late stream) went back to its place
      // in time: it starts the turn that answers it
      if ((e.k === 'user' || e.k === 'event') && firstSeen >= 0 && i > firstSeen && (from < 0 || i <= from)) turnStarts.current.add(e.id);
    }
    lastKnown.current = events.at(-1)?.id ?? lastKnown.current;
  }
  const [liveVersion, setLiveVersion] = useState(0);
  const turns = useMemo(() => {
    const have = new Set(events.map((e) => e.id));
    const extra = partialIds.filter((id) => !have.has(id)).map((id): ChatEvent => ({ id, k: 'text', md: '' }));
    return splitTurns(buildBlocks(extra.length ? [...events, ...extra] : events, unreadId, feed.streamKeys).blocks, turnStarts.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, unreadId, partialIds, liveVersion]);
  const sending = useMemo<Bubble[]>(() => pending.filter((p) => !p.queued).map((p) => ({ key: p.key, text: p.text, files: p.files, state: p.state })), [pending]);
  // The 10 points, 3: what he sent while it works shows at once as his bubble inside the running turn, marked "la lee en
  // su siguiente paso" (with "Enviar ya") until the session reads it. What the CLI itself says it holds (status.queued)
  // shows the same way, so it survives a reload and reaches a second device; a text this page sent is not listed twice,
  // nor one the transcript already has as his message in this turn (the status can say it a beat late).
  const queued = useMemo<Bubble[]>(() => {
    const mine = pending.filter((p) => p.queued);
    const left = mine.map((p) => p.text.trim());
    const last = turns[turns.length - 1];
    const read = new Set([last?.start, ...(last?.body ?? [])].flatMap((b) => (b && b.t === 'one' && (b.ev.k === 'user' || b.ev.k === 'event') ? [b.ev.text.trim()] : [])));
    const theirs = (line?.queued ?? []).filter((text) => {
      const i = left.indexOf(text.trim());
      if (i >= 0) {
        left.splice(i, 1);
        return false;
      }
      return !read.has(text.trim());
    });
    const out: Bubble[] = [
      ...mine.map((p): Bubble => ({ key: p.key, text: p.text, files: p.files, state: p.state === 'sending' ? 'sending' : 'queued' })),
      ...theirs.map((text, i): Bubble => ({ key: `q:${i}:${text.slice(0, 60)}`, text, files: [], state: 'queued' })),
    ];
    // "Enviar ya" on the newest one while the turn runs (it ends the turn so the session reads them all now)
    let at = out.length - 1;
    while (at >= 0 && out[at].state !== 'queued') at--;
    if (working && at >= 0) out[at] = { ...out[at], sendNow: true };
    return out;
  }, [pending, line?.queued, turns, working]);
  const sentAt = pending.find((p) => !p.queued && p.state === 'sent')?.sentAt ?? null;
  // The 10 points, 4: what he asked to end from a stopped turn ("Terminarlo"), and how it went; the line stays with its
  // answer after the command leaves the running list
  const [ended, setEnded] = useState<Map<string, { task: Task; state: 'ending' | 'ok' | 'gone' }>>(() => new Map());
  const alive = useCallback(
    (ids: Set<string>) => {
      const out = new Map<string, Task>();
      for (const x of tasks ?? []) if ((x.kind === 'shell' || x.kind === 'monitor') && x.status === 'running' && x.toolEventId && ids.has(x.toolEventId)) out.set(x.id, x);
      for (const [id, e] of ended) if (e.task.toolEventId && ids.has(e.task.toolEventId)) out.set(id, out.get(id) ?? e.task);
      return [...out.values()];
    },
    [tasks, ended],
  );
  const blocks = useMemo(
    () => layoutRows(turns, { working, open, live: liveTurns.current, queued, sending, sentAt, alive }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [turns, working, open, queued, sending, sentAt, liveVersion, alive],
  );
  const endTask = async (task: Task) => {
    setEnded((m0) => new Map(m0).set(task.id, { task, state: 'ending' }));
    const done = (state: 'ok' | 'gone' | null) =>
      setEnded((m0) => {
        const next = new Map(m0);
        if (state) next.set(task.id, { task, state });
        else next.delete(task.id);
        return next;
      });
    try {
      await api.stopTask(card.id, task.id);
      done('ok');
    } catch (err) {
      const code = err instanceof ApiError ? err.status : 0;
      if (code === 409 || code === 404) return done('gone');
      done(null);
      if (code !== 401) toast(t.controlFailed);
    }
  };
  // the window opens on the newest blocks (and the unread divider) and grows upwards while scrolling up; once placed,
  // an anchor (the first event shown) keeps it where it is while new blocks arrive at the end
  const dividerAt = blocks.findIndex((r) => r.t === 'block' && r.b.t === 'divider');
  const initialFirst = Math.max(0, Math.min(blocks.length - WINDOW, dividerAt >= 0 ? dividerAt - 6 : Infinity));
  const anchorAt = anchor === null ? -1 : blocks.findIndex((b) => b.key === anchor);
  const first = anchorAt >= 0 ? anchorAt : initialFirst;
  const shown = blocks.slice(first);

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
  // While it does not follow, what he reads stays where it is: the block he had first in view is put back at the place
  // it had in the content when anything above it grew or shrank (older pages, a reflow at another width, a row that
  // opened). The browser's own scroll anchoring is off on this view (chat.css): one mechanism, on Safari too, and an
  // upward scroll is then always his.
  const keepPlace = useCallback(() => {
    const el = scroller.current;
    const r = reading.current;
    if (!el || !el.clientHeight || follow.current || !placed.current || placeBack.current || !r?.id) return;
    const node = el.querySelector<HTMLElement>(`.cbk[data-id="${CSS.escape(r.id)}"]`);
    if (!node) return;
    const shift = node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - (r.offset + r.top);
    if (Math.abs(shift) >= 0.5) setTop(el, el.scrollTop + shift);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const record = useCallback(() => {
    const el = scroller.current;
    if (!el || !el.clientHeight || placeBack.current) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const view = el.getBoundingClientRect();
    const firstShown = firstInView(el, view.top);
    reading.current = { id: firstShown?.dataset.id ?? null, offset: firstShown ? firstShown.getBoundingClientRect().top - view.top : 0, top: el.scrollTop, bottom: follow.current };
    // where he left this thread, for the next time it opens in this browser session (following the end: nothing to keep)
    if (follow.current || !firstShown?.dataset.id) readPlaces.delete(card.id);
    else readPlaces.set(card.id, { id: firstShown.dataset.id, offset: reading.current.offset });
    const unread = [...el.querySelectorAll<HTMLElement>('[data-u="1"]')];
    const next = unread.some((n) => n.getBoundingClientRect().top > view.bottom - 24);
    const div = el.querySelector<HTMLElement>('#unread');
    const above = div && div.getBoundingClientRect().bottom < view.top ? unread.filter((n) => n.getBoundingClientRect().bottom < view.top).length : 0;
    if (follow.current) {
      newsRef.current = false;
      newSince.current = { count: 0, first: null };
    }
    const news = newsRef.current;
    const fresh = newSince.current.count;
    setNav((p) => (p.next === next && p.end === bottom > 400 && p.above === above && p.news === news && p.fresh === fresh ? p : { next, end: bottom > 400, above, news, fresh }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id]);
  const measure = useCallback(() => {
    keepPlace();
    record();
  }, [keepPlace, record]);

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
    const at = saved ? blocks.findIndex((b) => rowId(b) === saved.id) : -1;
    if (saved && at >= 0) {
      follow.current = false;
      placeBack.current = saved;
      setAnchor(keyOf(blocks[Math.max(0, Math.min(at - 6, initialFirst))]));
      return;
    }
    setAnchor(keyOf(blocks[initialFirst]));
    follow.current = true;
    setTop(el, el.scrollHeight);
    record();
  }, [status, events, active, blocks, initialFirst, record]);
  // the place it is restored to is drawn in the window: put that block at the height it had
  useLayoutEffect(() => {
    const el = scroller.current;
    const r = placeBack.current;
    if (!el || !r) return;
    const node = el.querySelector<HTMLElement>(`.cbk[data-id="${CSS.escape(r.id)}"]`);
    if (!node) return;
    placeBack.current = null;
    setTop(el, el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top - r.offset);
    record();
  });

  // older blocks shown: keep what is on screen where it is (by the block he reads, not by the height that changed: the
  // stream may have grown the end in the same commit)
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && prevHeight.current != null) {
      prevHeight.current = null;
      if (follow.current) setTop(el, el.scrollHeight);
      else keepPlace();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    follow.current = r.bottom;
    if (r.bottom) {
      setTop(el, el.scrollHeight);
      // shown again, the view lays out what arrived while it was hidden over the next frames (text revealed while hidden
      // has no size until shown): it keeps following the end until that settles, unless he scrolls away
      const until = performance.now() + 600;
      const pin = () => {
        if (!follow.current || !el.clientHeight) return;
        setTop(el, el.scrollHeight);
        if (performance.now() < until) requestAnimationFrame(pin);
      };
      requestAnimationFrame(pin);
    } else {
      const node = r.id ? el.querySelector<HTMLElement>(`.cbk[data-id="${CSS.escape(r.id)}"]`) : null;
      setTop(el, node ? el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top - r.offset : r.top);
      // the place he reads, as it is now (its offset from the content's top changed with the hidden view's)
      record();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // at the end, the end stays in view while what is drawn grows (a table, an image, the live line), not only when an
  // event arrives
  useEffect(() => {
    const el = scroller.current;
    const body = el?.firstElementChild;
    if (!el || !body) return;
    const ro = new ResizeObserver(() => {
      if (!placed.current || placeBack.current || !el.clientHeight) return;
      if (follow.current) setTop(el, el.scrollHeight);
      // reading above: what he reads stays where it was (a reflow at another width, a row above that grew), and the
      // end's distance is read again for Ir a lo último
      else measure();
    });
    ro.observe(body);
    // the composer grows (a waiting message, chips, more lines): the end stays in view too
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
      if (!follow.current && before) {
        newsRef.current = true;
        const at = events.findIndex((e) => e.id === before);
        const said = (at >= 0 ? events.slice(at + 1) : []).filter((e) => e.k === 'user' || e.k === 'text');
        newSince.current = { count: newSince.current.count + said.length, first: newSince.current.first ?? said[0]?.id ?? null };
      }
      if (!follow.current && !unreadId && before) {
        const i = events.findIndex((e) => e.id === before);
        const next = events.slice(i + 1).find((e) => e.k !== 'user');
        if (i >= 0 && next) setUnreadId(next.id);
      }
    }
    if (follow.current && active) setTop(el, el.scrollHeight);
    measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, writing, pending, working, active, unreadId, measure]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    if (placed.current && !placeBack.current) scrolled(el);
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
    if (target) follow.current = false;
    if (target) el.scrollTo({ top: el.scrollTop + target.getBoundingClientRect().top - view.top - 16, behavior: 'smooth' });
  };
  // Ir a lo último: back to the end, following it again
  const toEnd = () => {
    follow.current = true;
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
  };
  // "N nuevos": to the first message that arrived while he read above
  const toFirstNew = () => {
    const el = scroller.current;
    const id = newSince.current.first;
    const node = el && id ? el.querySelector<HTMLElement>(`.cbk[data-id="${CSS.escape(id)}"]`) : null;
    if (!el || !node) return toEnd();
    follow.current = false;
    el.scrollTo({ top: el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top - 16, behavior: 'smooth' });
  };
  const toDivider = () => {
    const el = scroller.current;
    const div = el?.querySelector<HTMLElement>('#unread');
    if (!el || !div) return;
    follow.current = false;
    el.scrollTo({ top: div.offsetTop - 12, behavior: 'smooth' });
  };

  // a sent message waits as a bubble until the transcript has it (the first user event after it)
  // (before it is painted: never both for a moment)
  const userCount = useMemo(() => events.reduce((n, e) => n + (e.k === 'user' ? 1 : 0), 0), [events]);
  useLayoutEffect(() => {
    let arrived = userCount;
    const keep = pending.filter((p) => {
      // (one that went while a turn ran waits in the queue until the session reads it: one like it is not it yet)
      const waits = p.queued && working;
      const inQueue = !!p.again && (waits || (line?.queued ?? []).some((q) => flat(q).includes(flat(p.text))));
      // (one that starts with a tag, "[NOTE] …", is not a user event there)
      if (p.state !== 'sending' && (p.again || /^\s*\[[A-Z]/.test(p.text)) && !inQueue && drawnAlready(p, events)) {
        for (const f of p.files) if (f.url) URL.revokeObjectURL(f.url);
        return false;
      }
      if (p.state !== 'sending' && arrived > p.users) {
        arrived--;
        // his message landed: the turn it starts is drawn live from here on (it already showed under his bubble)
        const mine = !p.queued && [...events].reverse().find((e) => e.k === 'user');
        if (mine && !liveTurns.current.has(mine.id)) {
          liveTurns.current.add(mine.id);
          turnStarts.current.add(mine.id);
          setLiveVersion((v) => v + 1);
        }
        for (const f of p.files) if (f.url) URL.revokeObjectURL(f.url);
        return false;
      }
      return true;
    });
    if (keep.length !== pending.length) setPending(keep);
  }, [userCount, pending, events, working, line?.queued]);

  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  const [restore, setRestore] = useState<{ text: string; seq: number } | null>(null);
  // round 4: the text the terminal's box already held when a send was refused (his message stays in the composer)
  const [termDraft, setTermDraft] = useState<string | null>(null);
  const sendRef = useRef<((opts?: SendOpts) => void) | null>(null);
  /** Empties the box: its text, its files and what was coming back to it. */
  const clearBox = () => {
    draft.set(card.id, '');
    setRestore(null);
    setFiles([]);
    setBoxed(null);
    setComposerKey((k) => k + 1);
  };
  /** One comes back: into the box when nothing is written there and its files are at hand, else on its own line. */
  const comesBack = (x: Outgoing, held: Held) => {
    if (!outbox.back(card.id, x, held)) return;
    const its = inHand.get(x.key) ?? [];
    if (!shownHere.current || boxedRef.current || !boxEmpty.current) return;
    if (its.length === x.files.length) {
      setBoxed(x.key);
      setFiles(its);
    } else if (!held.act && !held.maybe) {
      // its files are gone and nothing of it went out: its words are his to send with others
      outbox.drop(card.id, x.key);
      setAside(held.say);
    } else return;
    boxEmpty.current = false;
    setRestore({ text: x.text, seq: Date.now() });
  };
  const shownHere = useRef(true);
  useEffect(() => {
    shownHere.current = true;
    return () => void (shownHere.current = false);
  }, []);
  // the server took it, or another tab sent it, or let go of it: the box empties if it was there
  useEffect(() => {
    if (boxedRef.current && !outbox.get(card.id).some((x) => x.key === boxedRef.current && x.held)) clearBox();
    for (const x of bare(card.id)) {
      if (boxedRef.current || draft.get(card.id).trim() !== x.text) comesBack(x, { say: t.sendFilesGone, act: null, maybe: false });
      else {
        // (its words are in the box already)
        outbox.drop(card.id, x.key);
        setAside(t.sendFilesGone);
      }
    }
  }, [mail]);
  const saidCount = useMemo(() => events.filter(isSaid).length, [events]);
  useAsked(card.id, `${status} ${saidCount} ${line?.queued?.length ?? 0}`, (x, is, w) => {
    // (a switch gave it back: the thread's own line has it now)
    if (is === 'held') return;
    if (is === 'delivered') {
      // (until the conversation shows it, its bubble stands for it; a command leaves nothing there)
      const p: Pending = { key: x.key, text: x.text, files: x.files.map((name) => ({ name })), state: 'sent', users: userCount, queued: working, again: x.at };
      if (!(claude && !protocol && slashOf(x.text)) && !drawnAlready(p, events)) setPending((was) => [...was.filter((y) => y.key !== x.key), p]);
      return;
    }
    const held: Held = is === 'not' ? { say: t.sendNot, act: 'retry', maybe: false } : w === 'uncertain' ? { say: t.sendUncertain, act: 'check', maybe: true } : w === 'forgotten' ? { say: t.heldUncertain, act: x.held ? x.held.act && 'retry' : 'retry', maybe: true } : { say: t.sendUnknown, act: 'retry', maybe: true };
    const one: Outgoing = w === 'forgotten' ? { ...x, forgot: true } : x;
    // (one a reload cut on its way comes back now)
    if (x.held) outbox.put(card.id, { ...one, held });
    else comesBack(one, held);
  });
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
  // nothing can start it now: it is read, never written to
  const blocked = cannotStart(card);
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
  const takeMenuAsk = useModelMenuAsk(card.id);
  const asked = modelMenuAsked(card.id);
  useEffect(() => {
    if (asked && takeMenuAsk()) setStripMenu('model');
  }, [asked, takeMenuAsk]);
  /** What the composer sends: through the control route, as the pinned question's answer, or delivered now (while the
   * session works too: the CLI or the worker queues it and reads it at its next step). */
  const send = (text: string, opts?: SendOpts): boolean => {
    if (!canWrite || dialog) return false;
    setAside(null);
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
    // the one that came back, unchanged, goes again as itself; anything else is a new message
    const back = outbox.get(card.id).find((x) => x.key === boxedRef.current && x.text === text);
    if (back && warnFirst(back)) return false;
    const sending = files;
    setFiles([]);
    setBoxed(null);
    if (back) {
      again(back, opts);
      return true;
    }
    const said = { text, files: sending.map((a) => a.file.name || 'archivo') };
    const x = firstTry(card.id, said, sending);
    deliver(x, x, opts);
    return true;
  };
  /** Files first (each saved next to the session), then their paths, the text and Enter in one guarded send; a protocol
   * session takes the text through its worker. Sent again, it goes with the same key and the same uploads. */
  const again = (was: Outgoing, opts?: SendOpts) => {
    // (pressed twice, here or in another tab: it is on its way already)
    if (unchanged(card.id, was)) deliver(nextTry(card.id, was), was, opts);
  };
  const wakeUp = async () => {
    setWaking(true);
    try {
      wakeCall.current ??= api.wake(card.id, true).finally(() => {
        wakeCall.current = null;
      });
      await wakeCall.current;
    } finally {
      setWaking(false);
    }
  };
  const deliver = (x: Outgoing, was: Outgoing, opts?: SendOpts) => {
    const its = inHand.get(x.key) ?? [];
    const { text } = x;
    // (a message for the turn that runs leaves "Hasta aquí leíste" where it is: nothing on screen moves for it)
    if (!working) setUnreadId(null);
    // he sent: the view follows the end again
    follow.current = true;
    const command = claude && !protocol ? slashOf(text) : null;
    setPending((p) => [...p, { key: x.key, text, files: x.files.map((name, i) => ({ name, url: its[i]?.url })), state: 'sending', users: userCount, queued: working, after: events.filter(isSaid).at(-1)?.id, ...(was.held ? { again: x.at } : {}) }]);
    // the files go with a bar over the composer; cancelling gives the text and the files back, like a refused send
    const stop = new AbortController();
    const wake = asleep;
    let wakeFailed = false;
    let posted = false;
    /** Its upload ids: the first ones, unless `anew` (the server no longer has them). */
    const uploads = async (anew = false): Promise<string[]> => {
      if (!x.files.length || (x.uploads && !anew)) return x.uploads ?? [];
      if (its.length !== x.files.length) throw new ApiError(409, 'files gone');
      const ids: string[] = [];
      uploadStops.current.add(stop);
      try {
        for (const a of its) {
          const name = a.file.name || 'archivo';
          setUploading({ name, sent: 0, total: a.file.size });
          ids.push((await api.upload(card.id, a.file, { composeOnly: true, signal: stop.signal, onProgress: (sent, total) => setUploading({ name, sent, total }) })).uploadId);
        }
      } finally {
        uploadStops.current.delete(stop);
        setUploading(null);
      }
      x.uploads = ids;
      outbox.put(card.id, x);
      return ids;
    };
    // the server took it: from here on it is the conversation's, and its bubble stands for it until it shows there
    const arrived = () => {
      sendingNow.delete(x.key);
      outbox.drop(card.id, x.key);
      setTermDraft(null);
      // a command that answers in a terminal dialog leaves no transcript message: it shows where it answers
      if (command?.pane) {
        setPending((p) => p.filter((y) => y.key !== x.key));
        onTerminal();
        return;
      }
      setPending((p) => p.map((y) => (y.key === x.key ? { ...y, state: 'sent', sentAt: new Date().toISOString() } : y)));
    };
    void (async () => {
      try {
        if (wake) {
          try {
            await wakeUp();
          } catch (err) {
            wakeFailed = true;
            throw err;
          }
        }
        // the files are saved without typing anything; their paths, the text and Enter go in one guarded step that the
        // server refuses while the pane shows a dialog (a protocol session's worker resolves the upload ids)
        const post = async (ids: string[]) => {
          posted = true;
          goesOut(card.id, x, was);
          await api.compose(card.id, text, ids, x.key, !!opts?.replaceDraft);
        };
        const first = await uploads();
        await post(first).catch(async (err) => {
          if (!(err instanceof ApiError && err.status === 409 && err.reason === 'stale upload' && x.files.length)) throw err;
          posted = false;
          await post(await uploads(true));
        });
        arrived();
      } catch (err) {
        const { status, reason, draft: holds } = err instanceof ApiError ? err : { status: 0, reason: '', draft: undefined };
        const no = (say: string, act: Held['act'] = 'retry', maybe = false): Held => ({ say, act, maybe });
        // its answer was lost, or a try before it may have arrived: the server is asked before he is told anything
        const failure = { status, reason, posted };
        const w = reason === 'delivery uncertain' ? 'uncertain' : inDoubt(was, failure) ? await ask(card.id, x) : null;
        const unsure = outcome(x, was, failure, w);
        if (unsure === 'delivered') return arrived();
        // (a switch gave it back: the thread's own line has it now)
        if (unsure === 'held') return arrived(), setPending((p) => p.filter((y) => y.key !== x.key));
        const forgot = w === 'forgotten' && !!unsure && unsure !== 'reused';
        if (forgot) x.forgot = true;
        sendingNow.delete(x.key);
        // the terminal's box already holds text: say what it is, and let him send his own in its place
        // (only real text: an empty or unknown draft is never shown as one)
        const occupied = status === 409 && reason === 'draft in composer' && holds?.trim() && !dialogRef.current ? holds : null;
        const earlier = unsure === 'earlier' ? was.held! : null;
        const held =
          stop.signal.aborted ? (earlier ?? no(t.sendCancelled))
          : wakeFailed && reason === 'conversation gone' ? no(m.forge.conversationLost, null, !!earlier)
          : forgot && !earlier ? no(t.heldUncertain, 'retry', true)
          : unsure === 'uncertain' ? no(t.sendUncertain, 'check', true)
          : unsure === 'reused' ? no(t.sendReused, 'new', true)
          : unsure === 'lost' ? no(t.sendUnknown, 'retry', true)
          : occupied ? no(t.termDraft(short(occupied)), 'replace', !!earlier)
          : reason === 'files gone' && earlier ? no(t.filesGoneMaybe, null, true)
          : earlier ? { ...earlier, say: t.retryFailed }
          : wakeFailed ? no(status === 404 ? m.wakeCannot : t.wakeFailed)
          : reason === 'files gone' ? no(t.sendFilesGone, null)
          : reason === 'text not confirmed' ? no(t.sendUnconfirmed)
          : status === 413 ? no(m.uploadTooBig)
          : status === 507 ? no(m.uploadNoSpace)
          : posted && (!status || status >= 500) ? no(t.sendNot)
          : status === 409 ? no(dialogRef.current ? t.blockedMenu : protocol ? t.sendRefusedLog : t.sendRefused)
          : no(protocol ? t.sendFailedLog : t.sendFailed);
        // (in one step: its bubble goes and its words, its files and its line are back together)
        flushSync(() => {
          setPending((p) => p.filter((y) => y.key !== x.key));
          comesBack(x, held);
          if (occupied && boxedRef.current === x.key) setTermDraft(occupied);
        });
      }
    })();
  };
  // what a switch between agents could not hand over is his again: its line stands for the bubble this page still had
  const back = useHeldLines(card.id, line?.held, {
    ready: async () => {
      follow.current = true;
      if (asleep) await wakeUp();
    },
    refused: dialog ? t.blockedMenu : protocol ? t.sendRefusedLog : t.sendRefused,
    failed: protocol ? t.sendFailedLog : t.sendFailed,
    toast,
  });
  useEffect(() => {
    const held = line?.held ?? [];
    if (!held.length) return;
    outbox.drop(card.id, ...outbox.get(card.id).flatMap((x) => (!sendingNow.has(x.key) && held.some((h) => h.id === x.key) ? x.key : [])));
    // (one of an older server has no key of its page's: its bubble goes by its words, once each)
    setPending((p) => {
      const sent = p.filter((x) => x.state === 'sent');
      const gone = held.map((h) => sent.find((x) => x.key === h.id) ?? (h.from ? undefined : sent.find((x) => x.text.trim() === h.text.trim())));
      return p.some((x) => gone.includes(x)) ? p.filter((x) => !gone.includes(x)) : p;
    });
  }, [line?.held, mail, card.id]);
  const inBox = mail.find((x) => x.key === boxed && x.held);
  const waiting = mail.filter((x) => x.held && x.key !== boxed && !elsewhere(card.id, x));
  // one that may have arrived, once the server no longer remembers its key: sending it again could deliver it twice
  const [warned, setWarned] = useState(0);
  const now = Math.max(useNow(), warned);
  const risky = (x: Outgoing, at = now) => !!x.held?.maybe && (x.held.act === 'retry' || x.held.act === 'check') && (!!x.forgot || forgotten(x, at));
  /** The line did not say so yet (its clock ticks now and then): it does now, and this press sends nothing. */
  const warnFirst = (x: Outgoing) => {
    if (!risky(x, Date.now()) || risky(x)) return false;
    setWarned(Date.now());
    return true;
  };
  const sayOf = (x: Outgoing) => (risky(x) && forgotten(x, now) ? t.sendForgotten : x.held!.say);
  const actLabel = (x: Outgoing, act = x.held!.act) => (risky(x) ? t.sendAnyway : act === 'check' ? t.checkAgain : act === 'new' ? t.sendAsNew : act === 'replace' ? t.termDraftReplace : act === 'send' ? m.forge.card.send : t.resend);

  // a control took effect: the terminal route answers `accepted`, a protocol worker `ok`. A protocol thread has no
  // terminal, so what went wrong points to its Registro
  const took = (r: ControlResult) => r.accepted === true || r.ok === true;
  // owner 2026-11-13: a changed setting shows at once (until the status line says the same) and, when it applies later,
  // says when
  const [optimistic, setOptimistic] = useState<Partial<Record<'model' | 'effort' | 'permissionMode', string>>>({});
  const [applies, setApplies] = useState<Partial<Record<'model' | 'effort' | 'permissionMode', string>>>({});
  useEffect(() => {
    setOptimistic({});
    setApplies({});
  }, [card.id]);
  // once the status line says the same, it is the truth again
  useEffect(() => {
    if (!line) return;
    setOptimistic((o) => {
      const p = { ...o };
      if (p.model && modelName(line.model?.configured ?? '') === modelName(p.model)) delete p.model;
      if (p.effort && line.effort === p.effort) delete p.effort;
      if (p.permissionMode && line.permissionMode === p.permissionMode) delete p.permissionMode;
      return Object.keys(p).length === Object.keys(o).length ? o : p;
    });
  }, [line]);
  const refused = protocol ? t.controlRefusedLog : t.controlRefused;
  const stale = protocol ? t.controlStaleLog : t.controlStale;
  /** One change through the guarded control route (it refuses on a changed screen); the report's plain keys and
   * slash commands on a server without it. `accepted` only means typed: the status line confirms. */
  /** `sendNow`: Enviar ya, which interrupts so the queued message is read now: it says so, never "Detenido". */
  /**
   * Owner 2026-11-13: model, effort and permission mode change at ANY time, on every agent and transport (idle, working,
   * a dialog open, asleep, closed). The new value shows at once and goes back only on a real failure; the server says
   * when it applies (`now`, `next-turn`, `on-wake`), and anything but now is one quiet line. It never wakes a session.
   */
  const setting = async (op: 'model' | 'effort' | 'permissionMode', value: string) => {
    setOptimistic((o) => ({ ...o, [op]: value }));
    setApplies((a) => {
      const b = { ...a };
      delete b[op];
      return b;
    });
    const back = () =>
      setOptimistic((o) => {
        const p = { ...o };
        delete p[op];
        return p;
      });
    try {
      // the guarded route checks the session and screen it is sent for: the latest ones (the stream's line can be a
      // beat behind), in whatever state the session is
      const at = (line && supported('status') ? await api.conversationStatus(card.id).catch(() => null) : null) ?? line;
      const r = await api.control(card.id, { op, value, expectedSessionId: at?.sessionId ?? null, expectedScreenNonce: at?.screen?.nonce ?? null });
      if (!took(r)) {
        back();
        toast(refused);
        return;
      }
      if (r.applied && r.applied !== 'now') {
        setApplies((a) => ({ ...a, [op]: r.applied as string }));
        toast(t.applied[r.applied]);
      } else toast(op === 'model' ? t.modelSent(modelName(value)) : op === 'effort' ? t.effortSent(value) : t.modeSent(value));
    } catch (err) {
      back();
      if (err instanceof ApiError && err.status === 401) return;
      // an older server that still refuses a setting for the session's state says so plainly (the server that takes them
      // at any time never answers these)
      toast(err instanceof ApiError && err.status === 409 && OLD_STATE_REASONS.has(err.reason ?? '') ? m.serverNotYet : t.controlFailed);
    }
  };
  const shownLine: ConversationStatus | null = !Object.keys(optimistic).length
    ? line
    : ({
        ...(line ?? {}),
        ...(optimistic.model ? { model: { configured: optimistic.model, actual: line?.model?.actual ?? null } } : {}),
        ...(optimistic.effort ? { effort: optimistic.effort } : {}),
        ...(optimistic.permissionMode ? { permissionMode: optimistic.permissionMode } : {}),
      } as ConversationStatus);
  const control = async (op: ControlOp, value?: string, sendNow = false) => {
    if (op === 'model' || op === 'effort' || op === 'permissionMode') return setting(op, value ?? '');
    const done = sendNow ? t.sentNow : t.interrupted;
    if ((claude || protocol) && supported('control')) {
      try {
        // Detener goes on the screen as it is now: the stream's last status can be a beat behind (the turn Detener was
        // shown for just ended), so it is read again first; it needs a turn that runs
        let at = line;
        if (line && supported('status')) {
          const fresh = await api.conversationStatus(card.id).catch(() => null);
          if (fresh) {
            if (fresh.sessionId !== line.sessionId) return toast(stale);
            // (a turn that already ended reads the queued message by itself: nothing to say for Enviar ya)
            if (fresh.screen?.kind !== 'running') return sendNow ? undefined : toast(t.nothingToStop);
            at = fresh;
          }
        }
        const r = await api.control(card.id, { op, value, expectedSessionId: at?.sessionId ?? null, expectedScreenNonce: at?.screen?.nonce ?? null, ...(sendNow ? { sendNow: true } : {}) });
        toast(took(r) ? done : refused);
        // Detener: the server adds its `stopped` notice to the conversation's pages, not to the stream; the newest page is
        // read again once the turn has ended, so the turn's head says "Lo detuviste" without a reload
        if (took(r) && !sendNow) for (const ms of [1200, 4000]) window.setTimeout(feed.refresh, ms);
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
      // a Codex terminal, or a server without the control route: Escape is a plain key
      await api.key(card.id, 'Escape', sendNow);
      if (!sendNow) for (const ms of [1200, 4000]) window.setTimeout(feed.refresh, ms);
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
  const latest = useRef({ choose, onTerminal, laneOf, openBackground });
  latest.current = { choose, onTerminal, laneOf, openBackground };
  const ctx = useMemo<Ctx>(
    () => ({
      cardId: card.id,
      expand: true,
      taskOf: (id) => tasks?.find((x) => x.toolEventId === id) ?? latest.current.laneOf(id),
      openTask: (task) => {
        known.current = task;
        docs.open({ kind: 'task', cardId: card.id, taskId: task.id, title: `${t.taskKind[task.kind] ?? task.kind} · ${taskName(task)}` });
      },
      screen,
      answer: (option) => void latest.current.choose('answer', String(option), [...Array<'Down'>(Math.max(0, option)).fill('Down'), 'Enter'], 'question'),
      onTerminal: () => latest.current.onTerminal(),
      partials: feed.partials,
      // once: a text revealed word by word as it arrived shows at once when it is drawn again (a folded turn opened)
      fresh: (id) => freshIds.current.delete(id),
      shownBefore: (id) => feed.streamed.get(id) ?? 0,
      openBackground: (taskId) => latest.current.openBackground(taskId),
      follow: () => {
        const el = scroller.current;
        if (!el || !placed.current || placeBack.current || !el.clientHeight) return;
        if (follow.current) setTop(el, el.scrollHeight);
        // reading above: the text that streams below says something new arrives (Ir a lo último)
        else if (!newsRef.current) {
          newsRef.current = true;
          measure();
        }
      },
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
    events.length || pending.length ? null : blocked ? (
      <div className="cempty">
        <p>{blocked}</p>
      </div>
    ) : status === 'loading' ? (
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
  // what the terminal is writing now: one short line in the turn's foot, never a block of its own
  const label = liveLine(writing);
  return (
    <AgentsContext.Provider value={agents}>
    <ChatCtx.Provider value={ctx}>
    <div
      className="chatv"
      {...drop.handlers}
    >
      <div className="cmain">
        <div className="cscroll" ref={scroller} onScroll={onScroll} {...followHandlers} aria-busy={feed.loadingOlder}>
          <div className="ccol">
            {(first > 0 || feed.hasOlder) && <div className="cmore">{feed.loadingOlder || first > 0 ? m.loading : t.olderOnScroll}</div>}
            {emptyState}
            {shown.map((r) => {
              if (r.t === 'head')
                return (
                  <div key={r.key} className="cbk k-work" data-running={r.turn.running ? '1' : '0'} data-stopped={r.turn.stopped ? '1' : undefined}>
                    <TurnHead turn={r.turn} status={r.turn.running ? line : null} toggle={toggle} />
                  </div>
                );
              if (r.t === 'foot')
                return (
                  <div key={r.key} className={cx('cbk', r.turn.running ? 'k-foot' : 'k-copy')} data-running={r.turn.running ? '1' : '0'}>
                    {r.turn.running ? <TurnFoot label={label} quiet={r.turn.busy || (r.turn.textLast && !thinkingNow)} /> : <CopyRow ms={r.turn.headed ? null : r.turn.ms} copy={r.turn.copy} />}
                  </div>
                );
              if (r.t === 'pend') return <PendBubble key={r.key} p={r.p} onSendNow={() => void control('interrupt', undefined, true)} />;
              if (r.t === 'alive')
                return (
                  <div key={r.key} className="cbk k-alive">
                    {r.tasks.map((x) => (
                      <AliveLine key={x.id} task={x} state={ended.get(x.id)?.state ?? null} onEnd={() => void endTask(x)} />
                    ))}
                  </div>
                );
              const b = r.b;
              return (
                <div key={r.key} className={cx('cbk', `k-${b.t === 'one' ? b.ev.k : b.t}`, r.mid && 'mid')} data-u={b.t === 'one' && b.u && UNREAD_STOPS.has(b.ev.k) ? '1' : undefined} data-id={firstId(b) ?? undefined}>
                  <BlockView b={b} open={open} toggle={toggle} pendingQ={pendingQ} live={!!r.live} onTerminal={onTerminal} />
                </div>
              );
            })}
            {/* the 10 points, 9: no turn runs, but the session waits on its own background job: one calm line, never a
                spinner head or Detener (its last turn reads as ended) */}
            {!working && !!card.activity && ['agents', 'command', 'background'].includes(card.activity.state) && card.activity.job && card.activity.job.alive !== false && (
              <WaitBodyLine
                card={card}
                task={tasks?.find((x) => (x.status === 'running' || ended.has(x.id)) && x.label === card.activity?.job?.label) ?? null}
                state={(() => {
                  const x = tasks?.find((y) => y.label === card.activity?.job?.label);
                  return x ? (ended.get(x.id)?.state ?? null) : null;
                })()}
                onEnd={(task) => void endTask(task)}
              />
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
      {/* while it moves to another machine nothing is written to it here (a message would wake it half copied) */}
      {moving && (
        <p className="csleep" role="status" data-moving={moving.step}>
          <Spinner size={13} />
          {movingText(moving)}
        </p>
      )}
      {asleep && !moving && !card.movedTo && !(blocked && !events.length) && (
        <p className="csleep" role="status">
          {waking || thread?.waking ? <Spinner size={13} /> : <Moon size={13} aria-hidden="true" />}
          {waking || thread?.waking ? m.waking : thread?.error || blocked || (!canWrite ? t.endedLine : card.closedAt ? t.archivedLine : t.asleepLine)}
          {/* the thread's wake failed: its reason, and Despertar to try again (writing still wakes it too) */}
          {!waking && !thread?.waking && !!thread?.error && canWrite && (
            <button className="btn sm cwake" onClick={thread.retry}>
              {m.wake}
            </button>
          )}
        </p>
      )}
      <Composer
        key={composerKey}
        cardId={card.id}
        name={name}
        files={files}
        setFiles={setFiles}
        disabled={!canWrite || !!moving || !!card.movedTo}
        blocked={dialog ? (screen === 'question' || screen === 'permission' ? t.blockedQuestion : t.blockedMenu) : null}
        onTerminal={onTerminal}
        working={working}
        onStop={() => void control('interrupt')}
        controls={
          <ComposerControls
            status={shownLine}
            fallback={{ model: optimistic.model ?? card.model, contextPct: typeof card.contextPct === 'number' ? card.contextPct : null }}
            applies={applies}
            models={modelChoices}
            tasks={tasks}
            tasksOpen={bgOpen}
            onTasks={() => (bgOpen ? docs.close() : openBackground(null))}
            onControl={(op, value) => void control(op, value)}
            busy={working}
            claude={claude}
            protocol={protocol}
            agentLabel={agentLabel(card.agent, agents)}
            harness={card.harness}
            onSwitch={(target) => askSwitch(card, target, document.querySelector<HTMLElement>(`.chatv [data-slot="model"]`))}
            menu={stripMenu}
            onMenu={setStripMenu}
            ownQueued={queued.length}
            tasksRunning={taskCounts?.running}
            tasksFinished={taskCounts?.finished}
          />
        }
        above={
          bottom || termDraft !== null || inBox || aside || waiting.length || back.length ? (
            <>
              {bottom}
              {/* one that did not go while he wrote another: its own line, its own button */}
              {waiting.length + back.length > 0 && (
                <div className="cunsent">
                  {waiting.map((x) => (
                    <UnsentLine key={x.key} id={x.key} text={x.text} files={x.files} say={sayOf(x)} action={x.held!.act && actLabel(x)} disabled={dialog || !canWrite} onSend={() => !warnFirst(x) && again(x, x.held!.act === 'replace' ? { replaceDraft: true } : undefined)} onDiscard={() => outbox.drop(card.id, x.key)} />
                  ))}
                  {back.map((x) => (
                    <UnsentLine key={x.id} id={x.id} text={x.text} files={x.files} author={x.author} say={x.say} action={x.action} disabled={dialog || !canWrite} busy={x.busy} onSend={x.send} onDiscard={x.discard} />
                  ))}
                </div>
              )}
              {/* the one in the box: why it came back, until he sends or edits it */}
              {inBox && termDraft === null && inBox.held!.say !== t.sendCancelled && (
                <div className="cdraft cnosent" role="alert">
                  <p>{sayOf(inBox)}</p>
                  {inBox.held!.act && (
                    <button className="b" data-act="resend" disabled={dialog || !canWrite} onClick={() => sendRef.current?.(inBox.held!.act === 'replace' ? { replaceDraft: true } : undefined)}>
                      {actLabel(inBox)}
                    </button>
                  )}
                </div>
              )}
              {aside && (
                <div className="cdraft cnosent" role="alert">
                  <p>{aside}</p>
                  <button className="ib" aria-label={m.close} title={m.close} onClick={() => setAside(null)}>
                    <X size={14} />
                  </button>
                </div>
              )}
              {termDraft !== null && (
                <div className="cdraft" role="alert">
                  <p>{t.termDraft(short(termDraft))}</p>
                  <div className="btns">
                    <button className="b p" data-act="replace-draft" onClick={() => sendRef.current?.({ replaceDraft: true })}>
                      {t.termDraftReplace}
                    </button>
                    <button className="b quiet" onClick={onTerminal}>
                      {t.termDraftLook}
                    </button>
                    <span className="sp" />
                    <button className="ib" aria-label={m.close} title={m.close} onClick={() => { setTermDraft(null); edited(); }}>
                      <X size={14} />
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : null
        }
        placeholder={blocked ? t.lostBox : placeholder}
        slashes={claude && !protocol}
        // the "/" menu's skills are read once the conversation itself answers (never for a thread that has none)
        skillsCard={status === 'ready' ? card.id : null}
        skillMarks={card.agent === 'codex' ? '/$' : '/'}
        onSend={send}
        sendRef={sendRef}
        onPicker={() => setStripMenu('model')}
        restore={restore}
        onEdit={edited}
        emptyRef={boxEmpty}
        active={active}
        touch={touch}
        uploading={uploading}
        onCancelUpload={cancelUploads}
        plus={[{ label: t.saveNote, act: 'note', run: (text: string) => void note.save(text) }]}
      />
      {note.dialog}
      {bgOpen && slot && createPortal(<BackgroundPanel cardId={card.id} tasks={tasks} nextPage={tasksNext} running={taskCounts?.running ?? 0} finished={taskCounts?.finished ?? 0} onOpen={(task) => openTaskFrom(task, true)} onClose={docs.close} phone={touch && window.matchMedia('(max-width: 819px)').matches} />, slot)}
      {drawer &&
        slot &&
        createPortal(
          drawer.kind !== 'agent' && drawer.kind !== 'lane' ? (
            <TaskDrawer key={drawer.id} cardId={card.id} task={drawer} title={taskTitle(drawer)} onClose={docs.close} onBack={fromPanel ? () => openBackground(null) : undefined} onTerminal={onTerminal} subscribe={feed.onTask} watch={feed.watchTask} />
          ) : (
            <ChildDrawer key={drawer.id} cardId={card.id} task={drawer} prompt={(() => { const started = drawer.toolEventId ? events.find((e) => e.id === drawer.toolEventId) : undefined; return started?.k === 'agent' ? started.prompt : null; })()} onClose={docs.close} onBack={fromPanel ? () => openBackground(null) : undefined} onTerminal={onTerminal} subscribe={feed.onTask} watch={feed.watchTask} renderSteps={(evs, running) => <Steps events={evs} running={running} ctx={ctx} />} />
          ),
          slot,
        )}
      {drop.overlay}
    </div>
    </ChatCtx.Provider>
    </AgentsContext.Provider>
  );
}

/** A subagent's or Codex agent's own steps, drawn with the Conversación's blocks (in the task drawer): each step its
 * own row, in order; a click opens one. */
function Steps({ events, running, ctx }: { events: ChatEvent[]; running: boolean; ctx: Ctx }) {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = useCallback((k: string) => setOpen((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; }), []);
  const { blocks } = useMemo(() => buildBlocks(events, null), [events]);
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
