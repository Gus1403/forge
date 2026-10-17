// Mirrors docs/ref-api.md. Change the contract first, then this file.
export type AgentKind = string;
export type Need = 'ask' | 'stuck' | null;
export type AgentState = 'busy' | 'idle' | 'waiting' | 'gone' | null;

/** Iteration 7: what each column holds. Every column is derived by the server; nobody moves cards. */
export type Group = 'you' | 'working' | 'rest' | 'todo' | 'archived';

export interface Board {
  id: string;
  name: string;
  columns: string[];
  /** Parallel to `columns`. */
  groups?: Group[];
  /** The customer board (replaces iteration 6's `derived: "chat"`). */
  customers?: boolean;
  routines?: boolean;
}

/** Iteration 7: whose turn it is. Only three signals on a card: spinner (working), blue dot (`dot`), nothing. */
export type Turn = 'working' | 'you' | 'rest';
export type Why = 'question' | 'replied' | 'finished' | 'stopped' | 'closed' | 'customer' | 'failed' | 'missed' | 'done' | 'note';

export interface Question {
  id: string;
  text: string;
  recommendation?: string;
  context?: string;
  askedAt: string;
  page?: { url: string; state: 'tablero' | 'live' | 'expired' | 'unknown' };
  old: boolean;
  via: 'board' | 'whatsapp';
}

export interface ThreadEntry { from: 'owner' | 'session'; text: string; at: string }

export interface Card {
  id: string;
  kind: 'session' | 'note' | 'routine';
  session: string | null;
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
  account: string | null;
  agentState: AgentState;
  /** Minutes without output while the agent says it is busy; not a `need`. */
  contextPct?: number | null;
  need: Need;
  needReason: string;
  questions: Question[];
  thread: ThreadEntry[];
  awaitingReply: boolean;
  cadence?: string;
  resultUrl?: string;
  lastRunAt?: string | null;
  /** Iteration 4 (daily routines); all absent on an older server. */
  runningSince?: string | null;
  lastStatus?: 'ok' | 'needs' | 'failed' | 'missed' | null;
  lastSummary?: string;
  /** "HH:MM" in UTC: when the run normally starts. */
  dueAt?: string;
  /** Iteration 6: the work the session handed over for review. */
  delivery?: Delivery | null;
  closedAt?: string | null;
  customer?: Customer | null;
  links?: CardLink[];
  /** Routines: one entry per day, newest first. */
  history?: HistoryEntry[];
  /** Iteration 7, derived by the server. */
  turn?: Turn;
  dot?: boolean;
  why?: Why | null;
  /** The one line under the title; the prefix words ("Terminó: ") are the web's. */
  line?: string;
  /** When the current turn started. */
  since?: string | null;
  lastSaid?: string;
  /** A customer card whose session process is not running (an icon only). */
  asleep?: boolean;
  /** No running session, and the board knows how to start it again (POST /wake). */
  canWake?: boolean;
  seenAt?: string | null;
  /** Notes: who wrote it (a session name or "owner"), when, and the full text a new session receives. */
  createdBy?: string;
  createdAt?: string;
  brief?: string;
  givenTo?: string;
  activityAt: string | null;
  size: { cols: number; rows: number } | null;
  updatedAt: string;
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

/** Iteration 8: one item per card, with all its questions. */
export interface InboxItem {
  id: string;
  cardId: string | null;
  title: string;
  priority: 'customer' | 'decision' | 'notice';
  why: Why | null;
  line: string;
  questions: Question[];
  thread: ThreadEntry[];
  awaitingReply: boolean;
  since: string;
  url?: string;
  old?: boolean;
}

export interface State {
  boards: Board[];
  cards: Card[];
  /** Everything that waits for the owner, the one waiting longest first. */
  inbox: InboxItem[];
  others: { session: string }[];
  tool: { name: string };
  now: string;
}

export interface AgentOption {
  id: string;
  label: string;
  models: string[];
  accounts: { id: string; label: string }[];
}

export interface Options {
  agents: AgentOption[];
  boards: { id: string; name: string }[];
}

export type KeyName = 'Escape' | 'Up' | 'Down' | 'Left' | 'Right' | 'Enter' | 'Tab' | 'C-c' | 'BSpace';
