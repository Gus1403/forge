export type Need = 'ask' | 'stuck' | 'done' | null;
export type AgentState = 'busy' | 'idle' | 'waiting' | 'gone' | null;
export interface Question { id: string; text: string; recommendation?: string; askedAt: string }
export interface Card {
  id: string; kind: 'session' | 'note' | 'routine'; session: string | null; board: string; column: number;
  sessionId?: string; sessionCreated?: string;
  title: string; work: string; touches: string[]; crosses: string[]; requestedBy: string | null;
  agent: string | null; model: string | null; account: string | null; agentState: AgentState;
  need: Need; needReason: string; question: Question | null; cadence?: string; resultUrl?: string;
  summary: string; stalledMinutes: number | null; contextPct: number | null; lastRunAt?: string | null;
  runningSince?: string | null; lastStatus?: 'ok' | 'needs' | 'failed' | 'missed' | null; lastSummary?: string; dueAt?: string;
  activityAt: string | null; size: { cols: number; rows: number } | null; updatedAt: string;
}
export interface State { boards: { id: string; name: string; columns: string[]; defaultColumn?: number; routines?: boolean }[]; cards: Card[]; others: { session: string }[]; tool: { name: string }; now: string }
export type StoredCard = Partial<Card> & { id: string; kind: Card['kind']; updatedAt: string; lastSeenAt?: string; lastStartedAt?: string };
