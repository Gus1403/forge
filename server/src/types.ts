export type HeldMessage = { sendKey?: string; id: string; text: string; files?: string[]; state: 'not_sent' | 'uncertain'; at: string;
  attempt?: { id?: string; home?: string; kind: string; at: number; until?: number; token?: string; used?: string[] } };
import type { StuckMark } from './stuck.js';

export type Need = 'ask' | 'stuck' | null;
export type AgentState = 'busy' | 'idle' | 'waiting' | 'gone' | null;
export type Turn = 'working' | 'you' | 'rest';
export type Activity = { state: 'turn' | 'agents' | 'command' | 'background' | 'none'; job?: { label: string; since: string; kind: 'shell' | 'monitor' | 'agent' | 'lane'; alive: boolean; quietMs: number | null; cpuPct: number }; count?: number };
export type NameSource = 'first-words' | 'auto' | 'owner';
export type Why = 'question' | 'replied' | 'finished' | 'stopped' | 'closed' | 'customer' | 'failed' | 'missed' | 'done' | 'note' | null;
/** Iteration 13: who waits for an open question's answer and since when; `rank` orders Decisiones (0 a customer, 1 another
 * card that gave the work, 2 the asking session stopped on it, 3 the asking session still working). */
export interface QuestionWaits { who: 'customer' | 'card' | 'session'; name: string; since: string; blocked: boolean; rank: 0 | 1 | 2 | 3 }
export type QuestionFacts = { due?: string; amount?: { value: number; currency: string }; impact?: 'customer' | 'money' | 'production' | 'internal' };
export type ComputedPriority = { level: 'urgent' | 'important' | 'later'; reason: { code: string; params: Record<string, string | number> } };
export type QuestionOption = { id: string; label: string; consequence?: string; recommended?: boolean };
/** A question about sending a message: who gets it, on what channel, when, the exact text (one bubble or several), the
 * last message from them and our last one, and the files that go with it. The owner sends it as is, edits it, or not. */
export type QuestionMessage = { to: string; channel: string; sendAt?: string; bubbles: string[]; theirs?: { text: string; at?: string }; ours?: { text: string; at?: string }; attachments?: string[] };
export type PendingQuestionAnswer = { optionIds?: string[]; text?: string; message?: string[]; at: string; deliverAt?: string; sent?: boolean; uncertain?: boolean; via: string; relayedBy?: string; deliveredText?: string; routed?: { questionId: string; ok: boolean; reason?: string }[]; attempts?: number; nextAt?: string };
export interface Question extends QuestionFacts { id: string; label?: string; text: string; recommendation?: string; context?: string; options?: QuestionOption[]; multi?: boolean; optionsBy?: 'session' | 'backfill' | 'owner'; message?: QuestionMessage; pendingAnswer?: PendingQuestionAnswer; waits?: QuestionWaits; askedAt: string; page?: { url?: string; state: 'tablero' | 'live' | 'expired' | 'unknown'; drafts?: boolean }; old: boolean; via: string; answerable: boolean; answerPending?: boolean; answerUncertain?: boolean; priority: ComputedPriority; recheckedAt?: string }
/** An open question of a card whose `requestedBy` is this card, with the asking card's id (docs/ref-api.md, Card.waiting). */
export type WaitingQuestion = Question & { cardId: string };
export interface StoredQuestion extends QuestionFacts {
  answerAttempt?: { at: number; session: string; target?: import('./send-recovery.js').Attempt } | null;
  id: string; cardId: string | null; session: string; label?: string; text: string; recommendation?: string; context?: string; options?: QuestionOption[]; multi?: boolean; optionsBy?: 'session' | 'backfill' | 'owner'; message?: QuestionMessage; askedAt: string; factsBy?: string; factsAt?: string; recheckedAt?: string; recheckOutcome?: 'session_closed' | 'answered' | 'reasked' | 'no_action'; url?: string; storedPage?: boolean; pageId?: string; pageKey?: string; pageDrafts?: boolean; savedAnswers?: unknown; republishRequestedAt?: string; pageUnrecoverable?: boolean; via: string; notifyId?: string; notifyAfter?: string; notifyAttempts?: number; notifyLastAttemptAt?: string; notifyError?: string; externalId?: string; legacyId?: string; for?: string; formatMissing?: string[]; reopenedAt?: string; pendingAnswer?: PendingQuestionAnswer; closedAt?: string; closeReason?: string; closedBy?: QuestionCloser }

/** Who closed a question (iteration 13): the owner (Ya no aplica, Cerrar or Borrar the card), its session, an agent outside
 * tmux, the daily staleness check, or the board itself. */
export type QuestionCloser = 'owner' | 'session' | 'outside' | 'check' | 'system';
/** Iteration 13, "Cerradas sin ti": a question closed without the owner's answer in the last 14 days. */
export interface ClosedQuestion { id: string; cardId: string | null; name: string; title: string; text: string; askedAt: string; closedAt: string; reason: string; by: 'session' | 'outside' | 'check'; reopenable: boolean }
export interface StoredWalkPage { id: string; erpId: string; sourceUrl?: string; savedAnswers: unknown; nativeSubmit?: boolean; copiedAt: string; deletedAt?: string }
/** Iteration 13: a line another session (or an agent outside tmux) left on a card: who, what, when. */
export interface CardLine { by: string; text: string; at: string }
export interface HarnessSegment { agent: string; home: string; id: string; startedAt: string; endedAt: string; model?: string; interrupted?: boolean; replayedUserIds?: string[] }
export interface ThreadEntry { from: 'owner' | 'session'; text: string; at: string }
export interface HistoryEntry { date: string; status: 'ok' | 'needs' | 'failed' | 'missed'; summary: string; result: string; startedAt: string | null; endedAt: string }
export interface InboxItem { id: string; cardId: string | null; title: string; priority: 'customer' | 'decision' | 'notice'; computedPriority: ComputedPriority; group: { key: string; label: string }; placed?: true; why: Why; line: string; questions: Question[]; thread: ThreadEntry[]; awaitingReply: boolean; since: string; url?: string; old?: boolean }
export interface ExternalAsk { id: string; session: string; label: string; text: string; recommendation?: string; context?: string; since: string; url?: string }
export interface CustomerStatus { name: string; lastFrom: 'customer' | 'us'; lastAt: string; lastText: string; waitingSince?: string }
export interface DeletedCard {
  id: string; name: string; board: string; agent: string | null;
  deletedAt: string; purgeAt: string; wasArchived: boolean; conversationKept: boolean;
}
export interface Card {
  heldCount?: number;
  conversationKept: boolean;
  id: string; kind: 'session' | 'note' | 'routine'; session: string | null; board: string; column: number;
  host?: string;
  movedTo?: { host: string; id: string };
  transport?: 'terminal' | 'protocol';
  pinned: boolean; name: string | null; nameSource: NameSource; workingSince: string | null;
  activity: Activity;
  conversation: boolean;
  sessionId?: string; sessionCreated?: string;
  title: string; work: string; touches: string[]; crosses: string[]; requestedBy: string | null; startedBy?: string;
  agent: string | null; model: string | null; effort?: string | null; account: string | null; agentState: AgentState;
  permissionMode?: 'bypassPermissions' | 'default' | 'plan' | 'acceptEdits';
  segments?: HarnessSegment[];
  harness?: { canSwitch: boolean; reason?: string; targets: { agent: string; label: string; models: string[] }[] };
  applied?: 'now' | 'next-turn' | 'on-wake';
  limit?: { agent: string; resetsAt?: string } | null;
  workActive?: boolean;
  background: number;
  /** Bounded task inventory from the board's latest sample; pushed with state events. */
  tasks?: { id: string; kind: 'shell' | 'monitor' | 'agent' | 'lane'; toolEventId: string | null; label: string; status: 'running' | 'done' | 'failed' | 'stopped' | 'ended'; startedAt: string | null; endedAt?: string | null; durationMs?: number | null; elapsedMs: number | null; outputBytes: number | null; childId: string | null }[];
  need: Need; needReason: string; questions: Question[]; questionsOpen: number; waiting?: WaitingQuestion[]; thread: ThreadEntry[]; awaitingReply: boolean; cadence?: string; resultUrl?: string;
  /** Linked local files that cannot be shown, and why (`gone`, `folder`, `too large`, `not viewable`, `secret`). Never stored. */
  fileProblems?: Record<string, 'gone' | 'folder' | 'too large' | 'not viewable' | 'secret'>;
  summary: string; contextPct: number | null; lastRunAt?: string | null;
  runningSince?: string | null; waitingSince?: string | null; lastStatus?: 'ok' | 'needs' | 'failed' | 'missed' | null; lastSummary?: string; dueAt?: string;
  delivery: { reason: string; result?: string; at: string; for?: string[] } | null; closedAt: string | null;
  pending?: { noteId: string; title: string; at: string; by: string }[]; closeReason?: string;
  /** Verified stuck reason, including pending work and task liveness. */
  stuck?: StuckMark | null;
  customer: CustomerStatus | null;
  links: { title: string; url: string; at: string }[]; history?: HistoryEntry[];
  /** Iteration 13: one-line notes other sessions left on this card (`forge card line --to`), oldest first, the last 20. */
  lines?: CardLine[];
  republishRequestedWalks?: string[];
  activityAt: string | null; size: { cols: number; rows: number } | null; updatedAt: string;
  sessionConflict?: string;
  turn: Turn; dot: boolean; markedUnread?: boolean; why: Why; line: string; since: string | null; lastSaid: string; asleep: boolean; canWake: boolean; canMessage: boolean; seenAt: string | null;
  workedAt?: string | null; createdBy?: string; createdAt?: string; brief?: string; givenTo?: string; repliedAt?: string; replyWorkSeen?: boolean; replyBaselineHash?: string; replyKey?: string; replyBaselineKey?: string; replyEchoText?: string;
}
export interface ActivityCounts { turn: number; agents: number; command: number; background: number }
export interface State { boards: { id: string; name: string; columns: string[]; groups: string[]; namePrefix: string; customers?: boolean; routines?: boolean }[]; addon?: { ownerLabel: string; ownerTag: string; tagLabels: Record<string, string>; folders: { id: string; label: string; prefixes: string[] }[]; namingPrefixes: string[]; questionChannel: string | null; questionDescription: string | null }; cards: Card[]; inbox: InboxItem[]; /** Decision ids in priority order, across cards. */ inboxQuestionOrder: string[]; others: { session: string }[]; tool: { name: string }; features: { conversation: boolean }; stuck: number; sleepy: number; now: string; lists?: ListsView; activityCounts?: ActivityCounts; activityCountsByBoard?: Record<string, ActivityCounts> }

/** Iteración 16: the owner's order of the thread list. `pinned` is Fijados top to bottom; a folder (board id) in
 * `manual` lists every live row in the owner's order, in `priority` its `ids` is empty (the client sorts it). */
export interface ListsView { pinned: string[]; folders: Record<string, { mode: 'priority' | 'manual'; ids: string[] }> }
export interface AccountWindow { kind: string; usedPercent: number | null; resetsAt: string | null }
export interface AccountView { id: string; label: string; email: string | null; active: boolean; usable: boolean; error: string | null; limitObserved: boolean; limitResetsAt: string | null; windows: AccountWindow[]; loginExpiresAt: string | null }
export interface AccountsView { observedAt: string | null; providers: { id: 'claude' | 'codex'; activeAccountId: string | null; accounts: AccountView[] }[]; autoResumes: number }
export interface HealthView { state: { checkedAt: string | null; mismatches24h: number }; terminal: { opens7d: number }; stuck: { today: { entered: number; cleared: number; nudges: number; autoNudges: number; autoCleared: number; medianDetectMs: number | null }; last7: { day: string; entered: number; nudges: number }[] } }
export type StoredCard = Partial<Card> & { deletedAt?: string; restoredAt?: string; unreadReason?: 'manual' | 'result'; id: string; kind: Card['kind']; updatedAt: string; lastSeenAt?: string; lastStartedAt?: string; goneSince?: string; sleptAt?: string; wokeAt?: string; reopenedAt?: string; resumeId?: string; resumeHome?: string; resumeCwd?: string; namingAttempted?: boolean; activityJob?: Activity['job']; lastTurnAt?: string; jobDiedAt?: string; noteAt?: string; stoppedNotices?: { id: string; k: 'notice'; kind: 'stopped'; by: 'owner'; at: string; text: string }[]; stoppedLatched?: boolean; pendingBriefs?: Record<string, string>; held?: HeldMessage[]; heldThrough?: number; pendingHarnessSetting?: { model?: string; effort?: string; permissionMode?: string }; pendingWakeSwitch?: { agent: string; model: string; effort?: string; transport: 'terminal' | 'protocol' }; question?: { id: string; text: string; recommendation?: string; askedAt: string } | null; laterQuestions?: { id: string; text: string; recommendation?: string; askedAt: string }[] };
