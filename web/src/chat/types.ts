// Iteration 9: the conversation's events as the server sends them (docs/ref-api.md, "Iteration 9: Claude
// conversation"; built by shared/transcript.mjs and made public by server/src/conversation.ts). Since the steps contract
// (2026-11-30) a tool carries what it did, redacted and capped: its command (`cmd`), its output (`out`), a web search's
// query and result links, a fetched URL; lifecycle notices injected into the session are their own `event` kind.

export interface Hunk {
  oldStart: number;
  newStart: number;
  /** ' ' context, '-' removed, '+' added, each prefixed to its line */
  lines: string[];
}

interface Base {
  id: string;
  at?: string;
}

export type ToolKind = 'bash' | 'read' | 'search' | 'web' | 'wait' | 'mcp' | 'other' | 'edit';
export type ToolStatus = 'running' | 'done' | 'failed';

export interface AskQuestion {
  q: string;
  header: string;
  multi: boolean;
  options: { label: string; description: string }[];
}

export type ChatEvent =
  | (Base & { k: 'user'; text: string; images?: number; /** Contract §4: what he attached, in message order. */ attachments?: SentAttachment[]; from?: string; /** Round 4: text he pasted, one entry per block (docs/ref-api.md). */ pasted?: { text: string; lines: number }[] })
  | (Base & { k: 'text'; md: string; phase?: string })
  | (Base & { k: 'thinking'; ms?: number; text?: string })
  | (Base & { k: 'tool'; kind: ToolKind; name: string; label: string; path?: string; summary?: string; status?: ToolStatus; error?: boolean; ms?: number; bg?: boolean; cmd?: string; out?: string; /** WebSearch: its query and, once in, its result links. */ query?: string; results?: { title: string; url: string }[]; /** WebFetch: the page it read. */ url?: string })
  | (Base & { k: 'edit'; tool: string; path: string; file: string; add: number; del: number; hunks: Hunk[]; cut?: boolean; created?: boolean; rewrote?: boolean; error?: boolean; summary?: string; status?: ToolStatus; ms?: number; out?: string })
  | (Base & { k: 'question'; questions: AskQuestion[]; answers?: Record<string, string> })
  | (Base & { k: 'agent'; description: string; subagent: string; model?: string; prompt?: string; result?: string; status: ToolStatus; background?: boolean; ms?: number; summary?: string })
  | (Base & { k: 'compact'; trigger: 'auto' | 'manual'; tokens?: number; summary?: string })
  | (Base & { k: 'notice'; text: string; error?: boolean; /** Increment 5: the thread switched agents here. */ from?: string; to?: string; model?: string; /** The 10 points, 4: the owner stopped the turn from Forge (`by: 'owner'`). */ kind?: 'stopped' | 'switched'; by?: string; /** Owner 2026-11-13: a switch that stopped a running turn. */ interrupted?: boolean })
  | (Base & { k: 'command'; text: string })
  /** A lifecycle notice injected into the session (`[CUSTOMER-EVENT] …`): never the owner's words. `body` is one line,
   * `text` the whole notice. */
  | (Base & { k: 'event'; tag: string; who?: string; body: string; text: string })
  | (Base & { k: 'error'; text: string })
  | (Base & { k: 'turn'; ms: number });

/** GET /api/cards/:id/conversation */
export interface ConversationPage {
  events: ChatEvent[];
  /** Opaque cursor for the page before this one; null when the conversation starts here. */
  before: string | null;
  /** The in-progress assistant text read from the pane, or null. */
  live: string | null;
  /** The thread is still starting: its conversation is not bound yet (ask again). */
  pending?: boolean;
}

/** `event: conversation` on GET /api/events?conversation=<card> */
export interface ConversationFrame {
  cardId: string;
  events: ChatEvent[];
  live: string | null;
  /** The stream's first frame (and the one after a reset): the current version of the newest turns, merged by id. */
  resync?: boolean;
}

// ---------- parity contract (parity/report.md §3; the server lane builds these, the mock engine mirrors them) ----------

/** What the pane shows right now. Buttons that type into a menu exist only when this confirms the prompt. */
export type ScreenKind = 'composer' | 'menu' | 'permission' | 'question' | 'planApproval' | 'running' | 'unknown';

/** A message a switch between Claude and Codex could not hand over: the server gives it back and never sends it by itself. */
export interface HeldLine {
  id: string;
  text: string;
  state: 'not_sent' | 'uncertain';
  at: string;
  /** The session that wrote it; absent when he did. */
  from?: string;
  /** The names of its files. */
  files?: string[];
}

/** GET /api/cards/:id/conversation/status and `event: conversation-status`. Every unknown value is null. */
export interface ConversationStatus {
  cardId: string;
  sessionId: string | null;
  agent: string | null;
  model: { configured: string | null; actual: string | null } | null;
  effort: string | null;
  context: { usedTokens: number | null; sizeTokens: number | null; usedPercent: number | null } | null;
  usage: { fiveHourPercent: number | null; sevenDayPercent: number | null } | null;
  /** default | acceptEdits | plan | bypassPermissions | auto (as the CLI names them), or null. */
  permissionMode: string | null;
  phase: string | null;
  working: { verb: string | null; elapsedMs: number | null; tokens: number | null } | null;
  branch: string | null;
  cwd: string | null;
  queuedCount: number | null;
  /** The texts the CLI holds in its queue now, oldest first; null when unknown. (Requested of the server, 2026-11-13.) */
  queued?: string[] | null;
  /** Oldest first; absent when there are none. Never in `queued`. */
  held?: HeldLine[];
  screen: { kind: ScreenKind; nonce: string | null } | null;
  observedAt: string;
}

/** `lane`: a Codex agent (`cx-*` unit) this session launched; its id is the unit name. */
export type TaskKind = 'shell' | 'monitor' | 'agent' | 'lane';
/** `ended`: finished with an unknown result; `unknown` is the task detail's own reading while it cannot tell. */
export type TaskStatus = 'running' | 'done' | 'failed' | 'stopped' | 'ended' | 'unknown';

export interface Task {
  id: string;
  kind: TaskKind;
  toolEventId: string | null;
  label: string;
  status: TaskStatus;
  startedAt: string | null;
  /** When it finished, and how long it ran (fixed once finished); null when the server cannot establish them. */
  endedAt?: string | null;
  durationMs?: number | null;
  /** Grows only while it runs; otherwise equals durationMs. */
  elapsedMs: number | null;
  outputBytes: number | null;
  childId: string | null;
}

/** GET /api/cards/:id/conversation/tasks and `event: conversation-tasks`. */
export interface TasksPayload {
  cardId?: string;
  /** Every running task, then one page (50) of finished ones, newest first. */
  tasks: Task[];
  /** Verified live tasks (the pill's number). */
  running?: number;
  /** Finished tasks in all; the next page's number, or null. */
  finishedTotal?: number;
  nextPage?: number | null;
  observedAt: string;
}

/** GET /api/cards/:id/conversation/tasks/:taskId?after=&before=&limitEvents=&limitBytes= and `event: conversation-task`. */
export interface TaskChunk {
  cardId?: string;
  taskId: string;
  source: 'taskFile' | 'childRollout' | 'laneRollout' | 'pane';
  /** New output text (shells, monitors): whole lines, redacted, of the task's last run only. */
  chunk?: string;
  /** Earlier runs of the same output file left out. */
  truncatedRuns?: number;
  /** A subagent's or Codex agent's own steps, normalized like the conversation (childRollout, laneRollout), with
   * stable ids: a later page replaces an event by id. */
  events?: ChatEvent[];
  /** What it was asked (its first prompt), or null. */
  header?: string | null;
  /** Its final answer once finished, or null. */
  result?: string | null;
  /** Opaque cursor for the page of older events, and whether there is one. */
  before?: string | null;
  hasMore?: boolean;
  /** File cursor: pass it (without `before`) to get only events created or updated since. */
  after: string | null;
  eof: boolean;
  truncated: boolean;
  status: TaskStatus;
  observedAt: string;
}

/** GET /api/cards/:id/conversation/:eventId/expand */
export interface Expanded {
  id: string;
  kind: string;
  command?: string;
  output?: string;
  diff?: string;
  truncated: boolean;
  sourceAt?: string;
}

/** answer / permission: guarded menu choices (requested from the server lane; the web falls back to checked keys). */
export type ControlOp = 'model' | 'effort' | 'permissionMode' | 'interrupt' | 'answer' | 'permission';

/** POST /api/cards/:id/conversation/control. `accepted` means the keys were delivered, not that the setting changed. */
export interface ControlResult {
  accepted?: boolean;
  /** A protocol worker's own acknowledgement (it took the command). */
  ok?: boolean;
  observed?: { model?: string | null; effort?: string | null; permissionMode?: string | null; screenKind?: ScreenKind | null };
  pending?: boolean;
  /** Owner 2026-11-13: a model or effort change while it works takes effect now or from its next turn. */
  applied?: 'now' | 'next-turn';
}

/** docs/ref-api.md: one skill the session can run, as the "/" menu lists it. `insert` is the exact text placed in the
 * box for that agent ("/yolo", "$yolo"); the web never builds it. `leadingOnly`: offered only at the very start. */
export interface Skill {
  name: string;
  title: string;
  description: string;
  scope: 'personal' | 'project' | 'plugin';
  origin: string | null;
  insert: string;
  leadingOnly?: boolean;
}
export interface SkillsPayload {
  skills: Skill[];
  commands: unknown[];
}

/** A thread's own wake (Despertar, or opening it asleep): its progress, why it failed, and the retry. */
export interface WakeState { waking: boolean; error: string; retry: () => void }

/** A file or image sent with one of his messages (contract §4); `available: false` has no URL. */
export interface SentAttachment {
  kind: 'image' | 'file';
  name: string;
  url?: string;
  thumbUrl?: string;
  available: boolean;
}
