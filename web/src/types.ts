// Mirrors docs/ref-api.md. Change the contract first, then this file.
export type AgentKind = string;
export type Need = 'ask' | 'stuck' | null;
export type AgentState = 'busy' | 'idle' | 'waiting' | 'gone' | null;

/** Iteration 7: what each column holds. Every column is derived by the server; nobody moves cards. Iteration 11: no
 * `todo` (Por hacer): an approved note is started when it is written. */
export type Group = 'you' | 'working' | 'rest' | 'archived';

export interface Board {
  id: string;
  name: string;
  columns: string[];
  /** Parallel to `columns`. */
  groups?: Group[];
  /** What new session names on this board start with ("" for none). */
  namePrefix?: string;
  /** The customer board (replaces iteration 6's `derived: "chat"`). */
  customers?: boolean;
  routines?: boolean;
}

/** Iteration 7: whose turn it is. Only three signals on a card: spinner (working), blue dot (`dot`), nothing. */
export type Turn = 'working' | 'you' | 'rest';
export type Why = 'question' | 'replied' | 'finished' | 'stopped' | 'closed' | 'customer' | 'failed' | 'missed' | 'done' | 'note';

/** Iteration 8: a decision page attached to a question. `tablero` = stored by the board under /pages/<questionId>. */
export interface QuestionPage {
  url?: string;
  state: 'tablero' | 'live' | 'expired' | 'unknown';
  /** A migrated walk page: it autosaves drafts and the board shows its own "Enviar respuestas". */
  drafts?: boolean;
}

/** Iteration 8: every open question to the owner, whatever asked it (one store: Forge). */
/**
 * Iteration 13: who waits for a question's answer and since when. `rank` orders Decisiones: 0 a customer, 1 the card that
 * gave the work, 2 the asking session stopped on it, 3 the asking session still working.
 */
export interface QuestionWaits {
  who: 'customer' | 'card' | 'session';
  name: string;
  since: string;
  blocked: boolean;
  rank: 0 | 1 | 2 | 3;
}

/** Para ti's computed importance (docs/ref-api.md, "Para ti computed priority"): its level and why, as a code. */
export type Level = 'urgent' | 'important' | 'later';
export interface ComputedPriority {
  level: Level;
  reason: { code: string; params: Record<string, string | number> };
}

/** One answer the owner can pick on the card (contract §1): 2–4 per question, ids `o1`…`o4`. */
export interface QuestionOption {
  id: string;
  label: string;
  consequence?: string;
  recommended?: boolean;
}

/** An answer held for its Undo window (contract §2): delivered once at `deliverAt` unless undone before. The server also
 * shows an answer on its way from the older routes (Sí/No, a page) here, with no `deliverAt`: that one has no Undo. */
export interface PendingAnswer {
  optionIds?: string[];
  text?: string;
  /** His own version of a message question's text. */
  message?: string[];
  at: string;
  deliverAt?: string;
}

export interface Question {
  id: string;
  /** Iteration 13: the question's own short name (`forge ask --label`), its title in Decisiones. */
  label?: string;
  text: string;
  recommendation?: string;
  context?: string;
  waits?: QuestionWaits;
  askedAt: string;
  /** Absent on an older server. */
  priority?: ComputedPriority;
  page?: QuestionPage;
  /** Asked more than 7 days ago: shown under Antiguas, no dot. */
  old: boolean;
  via: string;
  answerable: boolean;
  /** Answered; Forge delivers it as soon as the session can take it (docs/ref-api.md, owner answers). */
  answerPending?: boolean;
  /** Nothing proves that answer reached the session (docs/ref-api.md): it is open until the server confirms it, he sends
   * it again or he undoes it. `answerPending` is true too. */
  answerUncertain?: boolean;
  /** Contract §1: the answers the card offers; `multi` lets the owner pick several. */
  options?: QuestionOption[];
  multi?: boolean;
  optionsBy?: 'session' | 'backfill' | 'owner';
  /** Contract §2: answered from the card and still inside its Undo window. */
  pendingAnswer?: PendingAnswer | null;
  /** A question about sending a message (docs/ref-api.md, "Message questions"): who gets it, the channel, when, the exact
   * text (one bubble or several), the last message each way and its files. Its two answers are `o1` Enviar, `o2` No enviar. */
  message?: QuestionMessage;
}

export interface QuestionMessage {
  to: string;
  channel: string;
  sendAt?: string;
  bubbles: string[];
  theirs?: { text: string; at?: string };
  ours?: { text: string; at?: string };
  attachments?: string[];
}

/** An open question of a card that this card asked for, with the asking card's id (docs/ref-api.md, Card.waiting). */
export type WaitingQuestion = Question & { cardId: string };

/** Iteration 8: what the owner and the session said to each other about its questions. */
export interface ThreadEntry {
  from: 'owner' | 'session';
  text: string;
  at: string;
}

/** A deleted thread the server still keeps (GET /api/deleted); `purgeAt` is when it can no longer be restored. */
export interface DeletedThread {
  id: string;
  name: string;
  board: string;
  agent: AgentKind | null;
  deletedAt: string;
  purgeAt: string;
  wasArchived: boolean;
  conversationKept: boolean;
}

export interface Card {
  /** Protocol sessions (docs/ref-api.md): absent means `terminal`. */
  transport?: 'terminal' | 'protocol';
  id: string;
  /** Multiple hosts (docs/ref-api.md): where it runs; absent on an older server (then it is the primary, `local`). */
  host?: string;
  /** It moved: the archived card it left behind points at the one that continues it on the other host. */
  movedTo?: { host: string; id: string };
  pinned: boolean;
  name: string | null;
  workingSince: string | null;
  kind: 'session' | 'note' | 'routine';
  session: string | null;
  /** Iteration 9: the card opens on its Conversación (the server's general switch and the card's own are both on). */
  conversation?: boolean;
  sessionId?: string;
  sessionCreated?: string;
  board: string;
  column: number;
  title: string;
  work: string;
  /** One line for when `work` is empty: the title the agent gave its terminal, else the last prompt the owner sent; "" if unknown. */
  summary?: string;
  touches: string[];
  crosses: string[];
  requestedBy: string | null;
  agent: AgentKind | null;
  model: string | null;
  effort?: string | null;
  /** Increment 5: current harness choices and pane-observed limit wall. */
  harness?: {
    canSwitch: boolean;
    reason?: string;
    targets: { agent: string; label: string; models: string[] }[];
    /** Owner 2026-11-13: a switch under way (it survives a reload): to which agent and model, and where it is. */
    switching?: { to: string; model: string | null; phase: string | null; startedAt: string } | null;
  };
  limit?: { agent: string; resetsAt?: string } | null;
  segments?: { agent: string; home: string; id: string; startedAt: string; endedAt: string; model?: string }[];
  account: string | null;
  agentState: AgentState;
  workActive?: boolean;
  background: number;
  /** Task inventory pushed with state events; the open thread has a fresher conversation stream. */
  tasks?: import('./chat/types').Task[];
  /** Minutes without output while the agent says it is busy; not a `need`. */
  contextPct?: number | null;
  need: Need;
  needReason: string;
  /** Iteration 8: all open questions of the card, newest first (replaces `question`). */
  questions: Question[];
  /** Open questions of a card that is working: it stays in Trabajando and says "1 pregunta para ti". */
  questionsOpen?: number;
  /** What the cards it asked for ask the owner (one level); shown only in the open card, never in Para ti. */
  waiting?: WaitingQuestion[];
  /** Iteration 8: the last 3 messages since the oldest open question (or the last 3 overall). */
  thread: ThreadEntry[];
  /** Iteration 8: the owner wrote and the session has not answered yet ("Pensando…"). */
  awaitingReply: boolean;
  /** Iteration 8, notes: the session the note was given to (the note is archived). */
  givenTo?: string;
  cadence?: string;
  resultUrl?: string;
  /** Linked local files that cannot be opened, and why; absent when every file opens (Forge keeps a copy of each). */
  fileProblems?: Record<string, 'gone' | 'folder' | 'too large' | 'not viewable' | 'secret'>;
  lastRunAt?: string | null;
  /** Iteration 4 (daily routines); all absent on an older server. */
  runningSince?: string | null;
  waitingSince?: string | null;
  lastStatus?: 'ok' | 'needs' | 'failed' | 'missed' | null;
  lastSummary?: string;
  /** "HH:MM" in UTC: when the run normally starts. */
  dueAt?: string;
  /** Iteration 6: the work the session handed over for review. */
  delivery?: Delivery | null;
  closedAt?: string | null;
  /** Iteration 11: the notes this card received and has not delivered yet, newest last. */
  pending?: PendingWork[];
  /** Iteration 11: the server's reason this card is atorada (`closed`, `asleep`, `gone`, `idle`), else null; owner
   * 2026-11-13: also `{code, label, since}`, with the new codes `job-died`, `job-finished-idle` and `silent`. */
  /** Iteration 11, notes: why a note was closed without a message. */
  closeReason?: string;
  customer?: Customer | null;
  links?: CardLink[];
  /** Routines: one entry per day, newest first. */
  history?: HistoryEntry[];
  /** Iteration 7, derived by the server. */
  turn?: Turn;
  /** The 10 points (docs/ref-api.md "Activity"): what the session is doing now, the only thing the list's marks draw
   * from (`turn` keeps placing the card). Absent on an older server: the web reads `turn` then. */
  activity?: Activity;
  /** Who named the thread: its first words, the server once after its first answer (`auto`), or the owner. */
  nameSource?: 'first-words' | 'auto' | 'owner';
  dot?: boolean;
  /** The dot is the owner's own "Marcar como no leída" (until he opens it): it notifies nobody. */
  markedUnread?: boolean;
  why?: Why | null;
  /** The one line under the title; the prefix words ("Terminó: ") are the web's. */
  line?: string;
  /** When the current turn started. */
  since?: string | null;
  lastSaid?: string;
  /** A customer card whose session process is not running (an icon only). */
  asleep?: boolean;
  /** False only when its agent's conversation file is known to be missing: nothing can bring it back. */
  conversationKept?: boolean;
  /** Restored while another tmux session uses its name: it cannot be started until that one is renamed. */
  sessionConflict?: string;
  /** No running session, and the board knows how to start it again (POST /wake). */
  canWake?: boolean;
  /** Something receives a message written to it (POST /message): without it the board offers no text box. */
  canMessage?: boolean;
  seenAt?: string | null;
  /** Notes: who wrote it (a session name or "owner"), when, and the full text a new session receives. */
  createdBy?: string;
  createdAt?: string;
  brief?: string;
  activityAt: string | null;
  /** The last moment the board saw the session working (the server's measure for a delivery that is still news). */
  workedAt?: string | null;
  size: { cols: number; rows: number } | null;
  updatedAt: string;
  /** Iteration 13: one-line notes other sessions left on this card (`forge card line --to`), oldest first, the last 20. */
  lines?: { by: string; text: string; at: string }[];
}

/** `turn`: the agent is in a turn now; `background`: no turn, but a verified-live background job it owns (`job`, the
 * oldest; `alive: false` when the one it waited on is gone without a result); `none`: neither. */
/** Owner 2026-11-13 (final): `turn` (its turn runs), `agents` (its turn is over but its own subagents or lanes work),
 * `command` (a command of its own runs in the foreground of its work) are WORKING; `background` (only shells or
 * monitors alive) is WAITING; `none`, nothing. `job` is what it works or waits on; `count`, how many agents. */
export interface Activity {
  state: 'turn' | 'agents' | 'command' | 'background' | 'none';
  job?: { label: string; since: string; kind: 'shell' | 'monitor' | 'agent' | 'lane'; alive: boolean; quietMs: number | null; cpuPct?: number | null };
  count?: number;
}

export interface AccountWindow { kind: string; usedPercent: number | null; resetsAt: string | null }
export interface AccountView { id: string; label: string; email: string | null; active: boolean; usable: boolean; error: string | null; limitObserved: boolean; limitResetsAt: string | null; windows: AccountWindow[]; loginExpiresAt: string | null }
export interface AccountsView { observedAt: string | null; providers: { id: 'claude' | 'codex'; activeAccountId: string | null; accounts: AccountView[] }[]; autoResumes: number }
export interface HealthView { state: { checkedAt: string | null; mismatches24h: number }; terminal: { opens7d: number }; /** Owner 2026-11-13: what got stuck today and the last 7 days. */ stuck?: { today: { entered: number; cleared: number; nudges: number; autoNudges?: number; autoCleared?: number; medianDetectMs: number | null }; last7: { day: string; entered: number; nudges: number }[] }; /** Dictation (docs/ref-api.md): the microphone shows only while it is configured. */ dictation?: { configured: boolean; requests7d: number; seconds7d: number } }

/** Iteration 11: approved work a card still owes (a note given to it): who gave it (`by`) and when. */
export interface PendingWork {
  noteId: string;
  title: string;
  at: string;
  by: string;
}

export interface Delivery {
  reason: string;
  result?: string | null;
  at: string;
}

export interface Customer {
  name: string;
  lastFrom: 'customer' | 'us';
  lastAt: string;
  lastText: string;
}

export interface CardLink {
  title: string;
  url: string;
  at: string;
}

export interface HistoryEntry {
  /** Local day, "YYYY-MM-DD". */
  date: string;
  status: 'ok' | 'needs' | 'failed' | 'missed';
  summary: string;
  result?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
}

/** Iteration 8: Para ti orders by urgency: customers waiting, then decisions, then notices. */
export type Priority = 'customer' | 'decision' | 'notice';

/** Iteration 8: one item per card (and one per outside question with no card), grouped by session. */
/** Iteration 13, "Cerradas sin ti": a question closed without the owner's answer in the last 14 days. */
export interface ClosedQuestion {
  id: string;
  cardId: string | null;
  /** The card's customer or title, else the session name. */
  name: string;
  title: string;
  text: string;
  askedAt: string;
  closedAt: string;
  reason: string;
  by: 'session' | 'outside' | 'check';
  reopenable: boolean;
}

export interface InboxItem {
  /** Set here: he just answered all it asked, and the server has not said yet what is left of it. */
  answered?: true;
  id: string;
  cardId: string | null;
  title: string;
  priority: Priority;
  why: Why | null;
  line: string;
  questions: Question[];
  thread: ThreadEntry[];
  awaitingReply: boolean;
  since: string;
  url?: string;
  /** Only old questions: Antiguas (collapsed, no dot, not counted). */
  old?: boolean;
  /** Its first open question's importance; absent on an older server. */
  computedPriority?: ComputedPriority;
  /** Items in a row with the same key fold into one (a customer, a card). */
  group?: { key: string; label: string };
  /** The owner put it where it is. */
  placed?: boolean;
}

/** Where items go in Para ti (POST /api/inbox/place); `auto` gives them back to the computed order. */
export interface InboxPlace {
  ids: string[];
  before?: string;
  after?: string;
  position?: 'top' | 'bottom' | 'auto';
}

/** A session a note can be given to (GET /api/cards/:noteId/give-options), the note's creator first. */
export interface GiveOption {
  cardId: string;
  title: string;
  session: string;
  activityAt: string | null;
  /** The session that wrote the note: the only one preselected. */
  creator: boolean;
}

export interface State {
  boards: Board[];
  addon?: { ownerLabel: string; ownerTag: string; tagLabels: Record<string, string>; folders: { id: string; label: string; prefixes: string[] }[]; namingPrefixes: string[]; questionChannel: string | null; questionDescription: string | null };
  cards: Card[];
  /** Everything that waits for the owner, in the order it shows (the server sorts it). */
  inbox: InboxItem[];
  /** Una a una: every open decision across items, by question id (an item's id when it has no stored question). */
  inboxQuestionOrder?: string[];
  others: { session: string }[];
  /** `publicUrl`: the board's public address (config `publicUrl`), when the server sends it; its links are board routes. */
  tool: { name: string; publicUrl?: string };
  now: string;
  /** Iteration 9 (requested from the server, absent today): which optional features the server has on. */
  features?: { conversation?: boolean };
  /** Iteration 11: how many cards are atoradas now (approved work pending, nothing moving); absent on an older server. */
  stuck?: number;
  /** Iteration 12: the sessions the last sleeper pass would put to sleep (a counter). */
  sleepy?: number;
  /** Iteración 16: the owner's order of the list: Fijados top to bottom, and each folder's sort mode (Manual lists its rows). */
  lists?: Lists;
  /** The 10 points, 9: cards in a turn, and cards that only wait on their own background job. */
  activityCounts?: { turn: number; background: number };
}

export type ListMode = 'priority' | 'manual';
export interface Lists {
  pinned: string[];
  folders: Record<string, { mode: ListMode; ids: string[] }>;
}
/** Where a thread goes in the list (POST /api/cards/:id/place). */
export interface Place {
  list?: string;
  before?: string;
  after?: string;
  position?: 'top' | 'bottom';
  shown?: string[];
}

/** A machine threads can run on (`GET /api/hosts`); the primary is `local`. */
export interface Host {
  id: string;
  label: string;
  online: boolean;
}
export interface HostsView {
  hosts: Host[];
  /** The owner's last successfully used host. */
  default: string;
}
export interface MoveResult { id: string; from: string; to: string; newId: string; card: Card }
/** One thread of `POST /api/hosts/:id/move-all`; `skipped` with error `archived`: it was not asked to move. */
export interface MoveAllRow { id: string; ok: boolean; skipped?: boolean; result?: MoveResult; error?: string }

export interface AgentOption {
  id: string;
  label: string;
  models: string[];
  accounts: { id: string; label: string }[];
}

export interface Options {
  agents: AgentOption[];
  boards: { id: string; name: string }[];
  /** The transports POST /api/sessions accepts (docs/ref-api.md "Protocol sessions"); absent on an older server. */
  transports?: ('terminal' | 'protocol')[];
}

export type KeyName = 'Escape' | 'Up' | 'Down' | 'Left' | 'Right' | 'Enter' | 'Tab' | 'C-c' | 'BSpace';

/** Owner 2026-11-13: `GET /api/cards/:id/switch/preflight`: what switching now would stop. */
export interface SwitchPreflight {
  state: 'idle' | 'turn' | 'dialog' | 'asleep';
  interrupts: boolean;
  jobs: { label: string; kind: string; survives: boolean }[];
  queued: number;
}
