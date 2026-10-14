// Mirrors docs/ref-api.md. Change the contract first, then this file.
export type AgentKind = string;
export type Need = 'ask' | 'stuck' | 'done' | null;
export type AgentState = 'busy' | 'idle' | 'waiting' | 'gone' | null;

export interface Board {
  id: string;
  name: string;
  columns: string[];
  routines?: boolean;
  /** Column where a new session card starts (server config); 0 when absent. */
  defaultColumn?: number;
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
  activityAt: string | null;
  size: { cols: number; rows: number } | null;
  updatedAt: string;
}

export interface State {
  boards: Board[];
  cards: Card[];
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
