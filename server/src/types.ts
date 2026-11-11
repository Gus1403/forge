export type Need = 'ask' | 'stuck' | null;
export type AgentState = 'busy' | 'idle' | 'waiting' | 'gone' | null;
export type Turn = 'working' | 'you' | 'rest';
export type Why = 'question' | 'replied' | 'finished' | 'stopped' | 'closed' | 'customer' | 'failed' | 'missed' | 'done' | 'note' | null;
export interface Question { id: string; text: string; recommendation?: string; context?: string; askedAt: string; page?: { url?: string; state: 'tablero' | 'live' | 'expired' | 'unknown'; drafts?: boolean }; old: boolean; via: 'board' | 'whatsapp'; answerable: boolean; answerPending?: boolean }
/** An open question of a card whose `requestedBy` is this card, with the asking card's id (docs/ref-api.md, Card.waiting). */
export type WaitingQuestion = Question & { cardId: string };
export interface StoredQuestion { id: string; cardId: string | null; session: string; label?: string; text: string; recommendation?: string; context?: string; askedAt: string; url?: string; storedPage?: boolean; pageId?: string; pageKey?: string; pageDrafts?: boolean; savedAnswers?: unknown; republishRequestedAt?: string; pageUnrecoverable?: boolean; via: 'board' | 'whatsapp'; notifyId?: string; notifyAttempts?: number; notifyLastAttemptAt?: string; notifyError?: string; externalId?: string; legacyId?: string; for?: string; pendingAnswer?: { text: string; at: string; via: 'board' | 'page' | 'whatsapp' | 'relay'; relayedBy?: string; deliveredText?: string; routed?: { questionId: string; ok: boolean; reason?: string }[]; attempts?: number; nextAt?: string }; closedAt?: string; closeReason?: string }
export interface StoredWalkPage { id: string; erpId: string; sourceUrl?: string; savedAnswers: unknown; nativeSubmit?: boolean; copiedAt: string; deletedAt?: string }
export interface ThreadEntry { from: 'owner' | 'session'; text: string; at: string }
export interface HistoryEntry { date: string; status: 'ok' | 'needs' | 'failed' | 'missed'; summary: string; result: string; startedAt: string | null; endedAt: string }
export interface InboxItem { id: string; cardId: string | null; title: string; priority: 'customer' | 'decision' | 'notice'; why: Why; line: string; questions: Question[]; thread: ThreadEntry[]; awaitingReply: boolean; since: string; url?: string; old?: boolean }
export interface ExternalAsk { id: string; session: string; label: string; text: string; recommendation?: string; context?: string; since: string; url?: string }
export interface CustomerStatus { name: string; lastFrom: 'customer' | 'us'; lastAt: string; lastText: string; waitingSince?: string }
export interface Card {
  id: string; kind: 'session' | 'note' | 'routine'; session: string | null; board: string; column: number;
  conversation: boolean;
  sessionId?: string; sessionCreated?: string;
  title: string; work: string; touches: string[]; crosses: string[]; requestedBy: string | null; startedBy?: string;
  agent: string | null; model: string | null; account: string | null; agentState: AgentState;
  workActive?: boolean;
  need: Need; needReason: string; questions: Question[]; questionsOpen: number; waiting?: WaitingQuestion[]; thread: ThreadEntry[]; awaitingReply: boolean; cadence?: string; resultUrl?: string;
  summary: string; contextPct: number | null; lastRunAt?: string | null;
  runningSince?: string | null; lastStatus?: 'ok' | 'needs' | 'failed' | 'missed' | null; lastSummary?: string; dueAt?: string;
  delivery: { reason: string; result?: string; at: string; for?: string[] } | null; closedAt: string | null;
  pending?: { noteId: string; title: string; at: string; by: string }[]; closeReason?: string;
  /** Iteration 11: why the waker counts this card as atorada (`closed`, `asleep`, `gone`, `idle`), else null. */
  stuck?: string | null;
  customer: CustomerStatus | null;
  links: { title: string; url: string; at: string }[]; history?: HistoryEntry[];
  republishRequestedWalks?: string[];
  activityAt: string | null; size: { cols: number; rows: number } | null; updatedAt: string;
  turn: Turn; dot: boolean; why: Why; line: string; since: string | null; lastSaid: string; asleep: boolean; canWake: boolean; canMessage: boolean; seenAt: string | null;
  workedAt?: string | null; createdBy?: string; createdAt?: string; brief?: string; givenTo?: string; repliedAt?: string; replyWorkSeen?: boolean; replyBaselineHash?: string; replyKey?: string; replyBaselineKey?: string; replyEchoText?: string;
}
export interface State { boards: { id: string; name: string; columns: string[]; groups: string[]; customers?: boolean; routines?: boolean }[]; cards: Card[]; inbox: InboxItem[]; others: { session: string }[]; tool: { name: string }; features: { conversation: boolean }; stuck: number; sleepy: number; now: string }
export type StoredCard = Partial<Card> & { id: string; kind: Card['kind']; updatedAt: string; lastSeenAt?: string; lastStartedAt?: string; goneSince?: string; sleptAt?: string; wokeAt?: string; resumeId?: string; resumeHome?: string; resumeCwd?: string; pendingBriefs?: Record<string, string>; question?: { id: string; text: string; recommendation?: string; askedAt: string } | null; laterQuestions?: { id: string; text: string; recommendation?: string; askedAt: string }[] };
