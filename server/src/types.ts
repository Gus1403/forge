export type Need = 'ask' | 'stuck' | null;
export type AgentState = 'busy' | 'idle' | 'waiting' | 'gone' | null;
export interface Question { id: string; text: string; recommendation?: string; askedAt: string }
export interface HistoryEntry { date: string; status: 'ok' | 'needs' | 'failed' | 'missed'; summary: string; result: string; startedAt: string | null; endedAt: string }
export interface InboxItem { id: string; kind: 'question' | 'external' | 'routine' | 'review' | 'quiet'; cardId: string | null; title: string; text: string; recommendation?: string; since: string; url?: string; old?: boolean }
export interface ExternalAsk { id: string; session: string; label: string; text: string; recommendation?: string; context?: string; since: string; url?: string }
export interface CustomerStatus { name: string; lastFrom: 'customer' | 'us'; lastAt: string; lastText: string }
export interface Card {
  id: string; kind: 'session' | 'note' | 'routine'; session: string | null; board: string; column: number;
  sessionId?: string; sessionCreated?: string;
  title: string; work: string; touches: string[]; crosses: string[]; requestedBy: string | null;
  agent: string | null; model: string | null; account: string | null; agentState: AgentState;
  need: Need; needReason: string; question: Question | null; laterQuestions?: Question[]; cadence?: string; resultUrl?: string;
  summary: string; stalledMinutes: number | null; contextPct: number | null; lastRunAt?: string | null;
  runningSince?: string | null; lastStatus?: 'ok' | 'needs' | 'failed' | 'missed' | null; lastSummary?: string; dueAt?: string;
  delivery: { reason: string; result?: string; at: string } | null; closedAt: string | null;
  quiet: { since: string; reason: 'idle' | 'gone' } | null; customer: CustomerStatus | null;
  links: { title: string; url: string; at: string }[]; history?: HistoryEntry[];
  activityAt: string | null; size: { cols: number; rows: number } | null; updatedAt: string;
}
export interface State { boards: { id: string; name: string; columns: string[]; defaultColumn?: number; reviewColumn?: number; closedColumn?: number; derived?: 'chat'; routines?: boolean }[]; cards: Card[]; inbox: InboxItem[]; others: { session: string }[]; tool: { name: string }; now: string }
export type StoredCard = Partial<Card> & { id: string; kind: Card['kind']; updatedAt: string; lastSeenAt?: string; lastStartedAt?: string; goneSince?: string };
