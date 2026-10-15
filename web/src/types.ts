// Mirrors docs/ref-api.md. Change the contract first, then this file.
export type AgentKind = string;
export type Need = 'ask' | 'stuck' | null;
export type AgentState = 'busy' | 'idle' | 'waiting' | 'gone' | null;

export interface Board {
  id: string;
  name: string;
  columns: string[];
  routines?: boolean;
  /** Column where a new session card starts (server config); 0 when absent. */
  defaultColumn?: number;
  /** Iteration 6: where a delivered card waits for the owner, and where closed cards go (hidden behind a toggle). */
  reviewColumn?: number;
  closedColumn?: number;
  /** "chat": columns computed by the server from the customer's chat; cards cannot be moved by hand. */
  derived?: 'chat';
}

export interface Question {
  id: string;
  text: string;
  recommendation?: string;
  askedAt: string;
}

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
  stalledMinutes?: number | null;
  contextPct?: number | null;
  need: Need;
  needReason: string;
  question: Question | null;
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
  quiet?: Quiet | null;
  customer?: Customer | null;
  links?: CardLink[];
  /** Routines: one entry per day, newest first. */
  history?: HistoryEntry[];
  activityAt: string | null;
  size: { cols: number; rows: number } | null;
  updatedAt: string;
}

export interface Delivery {
  reason: string;
  result?: string | null;
  at: string;
}

export interface Quiet {
  since: string;
  reason: 'idle' | 'gone';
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

export type InboxKind = 'question' | 'external' | 'routine' | 'review' | 'quiet';

export interface InboxItem {
  id: string;
  kind: InboxKind;
  cardId: string | null;
  title: string;
  text: string;
  recommendation?: string;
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
