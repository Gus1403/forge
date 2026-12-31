import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import type { Config, BoardConfig } from './config.js';
import { claudeBypassEnabled, detectAgents, pickHome, processes, type Detected, type Process } from './agents.js';
import { backgroundShells, liveChildren, openCodexTurn, ownedLaneActive, ownedUnitLive, screenWork } from './work-active.js';
import { atShell, launchAtShell, panes, paneScreen, paneText, send, tmux } from './tmux.js';
import { exitStopsTasks, ownerMoveKey } from './claude-screen.js';
import { automaticSend, ownTyped, recordedLine, ConversationParity, parseClaudeScreen, routineDraftWait } from './conversation-parity.js';
import { parseCodexScreen } from './codex-screen.js';
import { interruptedQueue, journal, protocolLastTurn, protocolLastTurnAt, protocolLastTurnStatus, protocolTasks } from './protocol/tasks.js';
import { classifyActivity } from './activity.js';
import { ActivitySampler, taskOutputOwners } from './activity-sampler.js';
import { JOB_STUCK, jobDisappeared, legacyStuck, nudgeLine, STUCK_CODES, stuckFromTasks, stuckShown, type StuckCode } from './stuck.js';
import { StuckCounter } from './stuck-counter.js';
import { Automations } from './automations.js';
import { KeptFiles, isLocalFile, secretRefusal, type FileProblem } from './kept-files.js';
import type { Pane } from './tmux.js';
import type { Activity, Card, DeletedCard, ClosedQuestion, HeldMessage, HarnessSegment, ListsView, PendingQuestionAnswer, Question, QuestionCloser, QuestionWaits, State, StoredCard, StoredQuestion, ThreadEntry, WaitingQuestion } from './types.js';
import type { AskFormat } from './ask-format.js';
import { parseQuestionOptions } from './question-options.js';
import type { ExternalAsk, CustomerStatus, InboxItem, HistoryEntry } from './types.js';
import { conversationCheck, purgeAt, resumeAgent, SESSION_CONFLICT } from './thread-life.js';
import { Store, SEND_KEY_MS, sendDigest, type BoardEdit } from './store.js';
import { HookRefusal, runHook } from './hooks.js';
import { addLink, conversationFiles, lastSentence, linkTitle as defaultLinkTitle, ownerSaid, ownerTyped, sessionId as claudeSessionId, transcriptActivity, transcriptById, transcriptFacts, codexTranscriptFacts, validManualLink } from './links.js';
import { isSubswitchHandoff, isUsageLimitError } from '../../shared/transcript.mjs';
import { currentSetting } from './session-setting.js';
import { column, place, type Facts } from './turns.js';
import { recoverSend, checkTerminalDraft, terminalAttempt, protocolAttempt, LIMIT_RETRY_MS, type Attempt } from './send-recovery.js';
import { WorkerRefusal, copyCodexRollout, liveProtocolStatus, protocolStatus, protocolRequest, wakeProtocol, protocolDir, waitProtocolStopped, protocolBinding } from './protocol/client.js';
import { handoffFile, handoffPrompt, switchProtocolToProtocol, switchProtocolToTerminal, switchTerminalToProtocol, verifyTerminalHandoff } from './protocol/switch.js';
import { codexPrompt, createSession, passAccountChoice, waitForSessionReady } from './sessions.js';
import { codexRollout } from './rollouts.js';
import { boardNamePrefix, homeBoard } from './config.js';
import { appendFile, mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { expand, homes, normalizeSessionName } from './config.js';
import { limitedResponse, walkAnswers, walkApi, walkHtml, walkLinks, walkPageId } from './page-provider.js';
import { addonDisplay, ownerLabel, ownerTag } from './addons.js';
import { withCopyShim } from './page-copy.mjs';
import { emptyCardDecision } from './empty-cleanup.js';
import { finishedCardDecision } from './finished-cleanup.js';
import { parseQuestionFacts, questionPriority } from './question-priority.js';
import { messageAnswerText, messageOptions, parseBubbles, parseQuestionMessage, sameBubbles, sendsMessage } from './question-message.js';

type DeferredContinuation = { send?: () => Promise<unknown> };
type ReserveAnswer = (target?: Attempt, check?: () => Promise<void>) => Promise<void | (() => Promise<void>)>;
type SwitchMessage = Pick<HeldMessage, 'text' | 'files'> & { deliveryId?: string };
type KeepQueue = (batch: SwitchMessage[]) => Promise<void>;
export const composedLine = ({ text, files }: SwitchMessage) => [text, ...(files || []).map(file => `Attached file: ${file}`)].join('\n');
const iso = () => new Date().toISOString();
const replyHash = (value: string) => createHash('sha256').update(value).digest('hex');
const archivedColumn = (config: Config, card: Card) => config.boards.find(item => item.id === card.board)?.groups[card.column] === 'archived';
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const normalized = (path: string) => path.trim().toLowerCase().replace(/\/+$/, '');
const NO_ACCOUNT = 'usage limit: no account available';
// The wording subswitch uses in a terminal, so every reader already treats it as housekeeping, not as the owner's words.
const ACCOUNT_MOVED = '[subswitch] The account was moved after a usage wall. Background shells, monitors, and subagents from the old process died; inspect their status and outputs before relaunching. Continue the pending or failed turn and do not repeat completed actions.';
const usageWall = (screen: string) => /(?:^|\n)\s*(?:[■∷]\s*)?(?:You've (?:hit|reached) your (?:usage )?limit|Usage limit reached|Claude usage limit reached)\b/i.test(
  screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n').filter(line => line.trim()).slice(-16).join('\n'));
const signInLost = (text: unknown) => typeof text === 'string' && /^(?:Failed to authenticate\b|OAuth token has expired\b|Invalid API key\b|Not logged in\b|Please run \/login\b)/i.test(text.trim());
function hideSecrets(value: string) { return /(?:sk-|Bearer\s|password|token=|[a-f0-9]{32,}|[A-Za-z0-9+/=_-]{48,})/i.test(value) ? '' : value; }
function cleanSummary(value: string) { return hideSecrets(value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 140)); }
function titleSummary(title: string, session: string) {
  const value = cleanSummary(title.replace(/^[\s\p{S}\u2800-\u28ff]+/u, ''));
  const generic = new Set([session.toLowerCase(), hostname().toLowerCase(), hostname().split('.')[0].toLowerCase(), 'claude code', 'claude', 'codex', 'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'nu', 'pwsh', 'powershell']);
  return generic.has(value.toLowerCase()) ? '' : value;
}
export function paneHints(text: string, agent: string | null) {
  const lines = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n');
  const status = [...lines].reverse().find(line => /ctx:\s*[\d.]+[kKmM]?\s*\/\s*[\d.]+[kKmM]?\s*\(\d+%\)/.test(line));
  const percent = status?.match(/ctx:\s*[\d.]+[kKmM]?\s*\/\s*[\d.]+[kKmM]?\s*\((\d+)%\)/)?.[1];
  let summary = '';
  if (agent === 'claude' || agent === 'codex') {
    for (let index = lines.length - 2; index >= 0; index--) {
      const match = lines[index].match(/^\s*(?:❯|›|>)(?:\s+)(.+?)\s*$/u);
      if (match && !match[1].trimStart().startsWith('[')) { summary = match[1]; break; }
    }
  }
  summary = cleanSummary(summary);
  if (/^(?:Ask Codex to do anything|Try ")/.test(summary)) summary = '';
  // The session's last message on screen (its last "●" prose block above the prompt, not a tool call or a notice),
  // read from where it ends: that is where it asks or says what comes next.
  const prompt = lines.map(line => /^\s*❯/.test(line)).lastIndexOf(true);
  const body = lines.slice(0, prompt >= 0 ? prompt : lines.length);
  const notice = /^(?:Compacted |How is Claude doing|Remote Control |Update installed|Conversation compacted|\d+ background )/;
  let start = -1;
  body.forEach((line, index) => { const text = line.match(/^\s*●\s+(.+?)\s*$/u)?.[1]; if (text && !/^[A-Z][A-Za-z]*\(/.test(text) && !notice.test(text)) start = index; });
  const block: string[] = [];
  // The message ends at the next line that starts with a symbol: a spinner or status line (· ✻ ✶ ⎿ ●), a rule.
  if (start >= 0) for (const line of body.slice(start)) { if (block.length && /^\s*[^\p{L}\p{N}\s"'“‘¿¡(\[*•|-]/u.test(line)) break; block.push(line.replace(/^\s*●\s+/, '').replace(/^ {2}/, '')); }
  const said = hideSecrets(lastSentence(block.join('\n')));
  return { summary, said, saidKey: said ? `p:${replyHash(block.join('\n') + '\n' + body.join('\n'))}` : undefined, contextPct: percent === undefined ? null : Math.min(100, Number(percent)) };
}
// A question that is only "name: link" (a page to decide on) reads as what it is, and its link becomes the page button.
// An ask is a question to the owner, so a link that is its whole content is the page to decide on.
export function pageAsk(text: string): { text: string; url?: string } {
  const page = text.trim().match(/^([^\n]{1,400}?):\s*((?:https?:\/\/\S+)|(?:\/pages\/[\w-]+))$/);
  if (!page || /https?:\/\//.test(page[1])) return { text };
  const name = page[1].trim();
  return { text: `Página para decidir: ${/\s/.test(name) ? name : name.replace(/(?<=\p{L})-(?=\p{L})/gu, ' ')}`, url: page[2] };
}
const DEFAULT_PAGE_PATTERN = '^https://example\\.org/pages/[^\\s/]+';
export function crosses(a: string[], b: string[]) { return a.some(one => b.some(two => { const x = normalized(one), y = normalized(two); return !!x && !!y && (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)); })); }
function boardFor(config: Config, name: string, customers?: Set<string>): BoardConfig {
  // The customer registry says who is a customer; the name pattern is only the fallback for a session it does not list.
  const registry = customers?.has(name) ? config.boards.find(board => board.customers) : undefined;
  return registry || config.boards.find(board => board.match?.some(pattern => new RegExp(pattern).test(name))) || config.boards.find(board => board.default) || config.boards[0];
}
// The owner names a card by its customer, what the session works on, or its title (same rule as the web's cardName).
const name = (card: Card) => (card.customer?.name || (card.kind === 'session' ? card.work || card.summary : '') || card.title || card.id).split('\n')[0].slice(0, 120);
function baseCard(id: string, kind: Card['kind'], board: BoardConfig, title: string): Card {
  return { id, kind, host: 'local', ...(kind === 'session' ? { transport: 'terminal' as const } : {}), session: kind === 'session' ? id : null, board: board.id, column: column(board, 'rest'), conversation: false, conversationKept: true, pinned: false, name: null, nameSource: 'first-words', workingSince: null, activity: { state: 'none' }, title, work: '', touches: [], crosses: [], requestedBy: null, agent: null, model: null, account: null, agentState: null, background: 0, need: null, needReason: '', questions: [], questionsOpen: 0, thread: [], awaitingReply: false, summary: '', contextPct: null, activityAt: null, size: null, lastSaid: '', updatedAt: iso(), delivery: null, closedAt: null, customer: null, links: [], turn: 'rest', dot: false, why: null, line: '', since: null, asleep: false, canWake: false, canMessage: false, seenAt: null };
}
// The persisted part of a card, compared to decide whether the store needs a write.
const STORED = ['board', 'title', 'pinned', 'name', 'nameSource', 'workingSince', 'work', 'touches', 'requestedBy', 'startedBy', 'delivery', 'closedAt', 'closeReason', 'movedTo', 'customer', 'links', 'republishRequestedWalks', 'workedAt', 'lastSaid', 'replyKey', 'seenAt', 'resumeId', 'resumeHome', 'resumeCwd', 'segments', 'need', 'needReason', 'agent', 'model', 'permissionMode', 'account', 'sessionId', 'sessionCreated', 'createdBy', 'createdAt', 'thread', 'awaitingReply', 'replyWorkSeen', 'replyBaselineHash', 'replyBaselineKey', 'replyEchoText', 'repliedAt', 'givenTo', 'pending', 'pendingBriefs', 'sleptAt', 'reopenedAt', 'lines', 'transport'] as const;
// A refresh pass awaits tmux and transcripts between reading a stored card and writing it back; meanwhile an action
// (seen, ask, answer, done, PATCH, wake) may have written. The pass writes only the fields it changed itself, onto the
// latest stored card; links it found are added to the links already there.
function mergePass(base: StoredCard | undefined, ours: StoredCard, latest: StoredCard | undefined): StoredCard {
  if (!latest || !base) return ours;
  const out: Record<string, unknown> = { ...latest };
  const a = base as Record<string, unknown>, b = ours as Record<string, unknown>;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) if (JSON.stringify(b[key]) !== JSON.stringify(a[key])) out[key] = b[key];
  out.held = latest.held; out.heldThrough = latest.heldThrough;
  // A harness switch owns these facts even when an older board pass saw the previous process.
  for (const key of ['agent', 'model', 'transport', 'segments', 'resumeId', 'session', 'sessionId', 'sessionCreated', 'name', 'nameSource'] as const) {
    if (JSON.stringify(latest[key]) !== JSON.stringify(base[key])) out[key] = latest[key];
  }
  // An automatic archive decided before the owner opened the card does not apply.
  if (!base.closedAt && ours.closedAt && latest.seenAt !== base.seenAt) out.closedAt = latest.closedAt ?? null;
  if (JSON.stringify(ours.links) !== JSON.stringify(base.links) && JSON.stringify(latest.links) !== JSON.stringify(base.links)) out.links = [...(latest.links || []), ...(ours.links || []).filter(link => !(latest.links || []).some(item => item.url === link.url))];
  if (JSON.stringify(ours.thread) !== JSON.stringify(base.thread) && JSON.stringify(latest.thread) !== JSON.stringify(base.thread)) out.thread = [...(latest.thread || []), ...(ours.thread || []).filter(entry => !(latest.thread || []).some(item => item.at === entry.at && item.from === entry.from && item.text === entry.text))].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-20);
  return Object.assign(latest, out);
}
function stored(card: Partial<StoredCard>) { return JSON.stringify(STORED.map(key => (card as Record<string, unknown>)[key] ?? null)); }
// What a new session started from a note receives: the whole note, who asked and how to finish.
export function noteBrief(card: Card) {
  const created = card.createdAt ? new Date(card.createdAt).toISOString().slice(0, 10) : '';
  const from = card.createdBy || card.requestedBy;
  return [
    `Tarea: ${card.title}`,
    card.work ? `\n${card.work}` : '',
    from ? `\nLa pidió: ${from === 'owner' ? ownerLabel() : from}${created ? ` (${created})` : ''}.` : '',
    card.links.length ? `\nEvidencia:\n${card.links.map(link => `- ${link.title}: ${link.url}`).join('\n')}` : '',
    `\nCuando termines, entrega con: forge card done --reason "<una frase>" --result <página o enlace>. Si necesitas algo de ${ownerLabel()}, pregúntalo con forge ask.`,
  ].filter(Boolean).join('\n');
}
function hook(command: string, args: string[] = [], timeout = 10000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', `exec ${command} "$@"`, 'forja-hook', ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = ''; const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on('data', data => { out += data; if (out.length > 1024 * 1024) child.kill(); });
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(new Error('hook failed')); });
  });
}
const deliveryUncertain = (error: unknown) => error instanceof Error && error.message === 'delivery uncertain';
const openForOwner = (q: Question | StoredQuestion) => !q.pendingAnswer || !!q.pendingAnswer.uncertain;

type WakerRow = {
  at: string; card: string; mode: 'log' | 'on'; reason: string; pending: string[];
  action: 'wake' | 'message' | 'messageSession' | 'escalate';
  outcome: 'logged' | 'started' | 'sent' | 'failed';
};

export class BoardService {
  hosts?: import('./hosts.js').Hosts;
  remoteCards = new Map<string, Card[]>();
  remoteStates = new Map<string, State>();
  publicState(): State {
    const cards = [...this.state.cards.map(card => ({ ...card, host: 'local' })), ...[...this.remoteCards.values()].flat()];
    // a copy: the placements that count are this board's
    const remote = [...this.remoteStates.values()].flatMap(state => state.inbox.map(({ placed: _theirs, ...item }): InboxItem => item));
    const { inbox, inboxQuestionOrder } = remote.length ? this.orderInbox([...this.state.inbox, ...remote]) : this.state;
    const empty = () => ({ turn: 0, agents: 0, command: 0, background: 0 });
    const activityCounts = empty(), activityCountsByBoard = Object.fromEntries(this.state.boards.map(board => [board.id, empty()]));
    for (const card of cards) {
      const state = card.activity?.state;
      if (!state || state === 'none') continue;
      activityCounts[state]++;
      if (activityCountsByBoard[card.board]) activityCountsByBoard[card.board][state]++;
    }
    return { ...this.state, cards, inbox, inboxQuestionOrder, activityCounts, activityCountsByBoard, stuck: cards.filter(card => stuckShown(card, this.clock().getTime())).length, sleepy: this.state.sleepy + [...this.remoteStates.values()].reduce((sum, state) => sum + state.sleepy, 0) };
  }
  setRemoteState(host: string, state: State) { this.remoteStates.set(host, state); this.setRemoteCards(host, state.cards); }
  setRemoteCards(host: string, cards: Card[]) { this.remoteCards.set(host, cards.map(card => ({ ...card, conversationKept: card.conversationKept ?? true, host }))); this.publish(); }
  readonly automations: Automations;
  state: State;
  private paneByCard = new Map<string, Pane>();
  private livePanes = new Map<string, Pane>();
  private activity = new Map<string, string>();
  private paneHints = new Map<string, { at: number; summary: string; said?: string; saidKey?: string; contextPct: number | null }>();
  private listeners = new Set<(state: State, force: boolean) => void>();
  private followers = new Map<string, string[]>();
  private answering = new Set<string>();
  private closing = new Set<string>();
  private questionEdits = new Map<string, Promise<void>>();
  private questionBusy(id: string) { return this.answering.has(id) || this.closing.has(id) || this.questionEdits.has(id); }
  private questionPoll: Promise<void> | null = null;
  private externalAsks: ExternalAsk[] = [];
  private customerStatuses: Record<string, CustomerStatus> = {};
  private customerMembers = new Set<string>();
  private hiddenSessions = new Set<string>();
  private screens = new Map<string, { text: string; at: string }>();
  private screenVersion = new Map<string, number>();
  private resume = new Map<string, { id: string; home: string; cwd: string }>();
  private conversationAgents = new Map<string, { home: string; pid: number }>();
  private screenSeen = new Map<string, { activity: number; at: number; working: boolean }>();
  private resumeLooked = new Map<string, { activity: number; at: number }>();
  private hookAt = { external: -Infinity, customer: -Infinity };
  /** The outside list was read since the last question sync: what left it was answered or closed elsewhere. */
  private externalFetched = false;
  /** A fresh page load asked for the outside list (read again once it is 10 s old instead of 60 s). */
  private externalWanted = false;
  private externalFreshening: Promise<unknown> | null = null;
  private externalConfirmAt = new Map<string, number>();
  private linkAt = new Map<string, number>();
  private pageChecks = new Map<string, { at: number; state: 'live' | 'expired' | 'unknown'; status?: number; body?: Buffer }>();
  private pageQueue: string[] = [];
  private pageRunning = 0;
  private migrating = false;
  private migrationRetry = new Map<string, number>();
  private notifying = new Set<string>();
  private noticeTimers = new Map<string, NodeJS.Timeout>();
  private notifyQueue: StoredQuestion[] = [];
  private notifyRunning = 0;
  private notifyAborts = new Map<string, AbortController>();
  private wakerRunning = false;
  private wakerHistory: WakerRow[] | null = null;
  agentIdentity(id: string) {
    const agent = this.liveAgents.get(id);
    if (agent) return { agentPid: agent.pid, agentStarted: this.processSnapshot.find(proc => proc.pid === agent.pid)?.startedTicks };
  }
  private liveAgents = new Map<string, Detected>();
  private settingSources = new Map<string, { pid: number; nativeId: string | undefined; path: string | undefined; registryMtime: number; stamp?: string; setting?: { model: string | null; effort: string | null } }>();
  private sleeperRunning = false;
  private sleepCandidates = new Set<string>();
  private sleeperAt = -Infinity;
  private sleeperHistory: { at: string; card: string; key: string }[] | null = null;
  private waking = new Map<string, Promise<unknown>>();
  private wakeStarts = new Map<string, Promise<Card>>();
  /** The live facts each card was last placed with, so an owner action (seen) can place it again without a pass. */
  private placedFacts = new Map<string, Parameters<BoardService['placeCard']>[1]>();
  private switching = new Set<string>();
  private applyingWakeSwitch = new Set<string>();
  private switchJobs = new Map<string, { target: string; model: string; effort?: string; transport: string; promise: Promise<Card> }>();
  private applyingSettings = new Set<string>();
  private switchEpoch = new Map<string, number>();
  private legacyQuestions: Set<string>;
  private refreshPromise: Promise<State> | null = null;
  private removedDuringRefresh = new Set<string>();
  private changedDuringRefresh = new Set<string>();
  private lastJobs = new Map<string, Activity['job']>();
  private activityCache = new Map<string, { files: string[]; stamp: string }>();
  private processSnapshot: Process[] = [];
  private outputOwners = new Map<string, number[]>();
  private activitySampler = new ActivitySampler();
  private stuckCounter: StuckCounter;
  private taskFacts = new Map<string, import('./activity.js').ActivityTask[]>();
  private taskListings = new Map<string, NonNullable<Card['tasks']>>();
  private taskSampleAt = new Map<string, number>();
  private seenRunningTasks = new Map<string, import('./activity.js').ActivityTask[]>();
  private turnSeen = new Set<string>();
  private emptyLogged = new Set<string>();
  /** Forge's own copies of the local files cards link to, and why a linked file cannot be shown. */
  private kept: KeptFiles;
  private fileProblems = new Map<string, FileProblem>();
  private filesPassAt = -Infinity;
  private filesPassing = false;
  constructor(public config: Config, public store: Store, private clock: () => Date = () => new Date(), private pageFetch: typeof fetch = fetch, private apiFetch: typeof fetch = fetch) {
    this.stuckCounter = new StuckCounter(store.path);
    this.kept = new KeptFiles(() => join(dirname(store.path), 'files'));
    this.config.boards = config.boards.map(board => ({ ...board, columns: board.columns.filter((_, index) => board.groups[index] !== 'todo'), groups: board.groups.filter(group => group !== 'todo') }));
    this.legacyQuestions = new Set(Object.values(store.questions).filter(q => q.via === 'board' && !q.notifyId && !q.notifyAfter && !q.notifyError && !q.notifyAttempts).map(q => q.id));
    this.state = { boards: config.boards.map(board => { const { id, name, columns, groups, routines, customers } = board; return { id, name, columns, groups, namePrefix: boardNamePrefix(board), ...(routines ? { routines } : {}), ...(customers ? { customers } : {}) }; }), addon: addonDisplay(config), cards: [], inbox: [], inboxQuestionOrder: [], others: [], tool: { name: config.toolName || 'Forge' }, features: { conversation: !!config.conversation?.enabled }, stuck: 0, sleepy: 0, now: this.clock().toISOString() };

    this.automations = new Automations(this);
  }
  reservedSession(id: string) {
    const saved = this.store.cards[id];
    return !!(saved?.deletedAt || saved?.restoredAt && saved.restoredAt === saved.sleptAt);
  }
  private flagSessionConflict(card: Card) {
    card.sessionConflict = 'A session with this name is running. Rename the other tmux session to free the name. Nothing was stopped.';
    card.line = card.sessionConflict;
    card.canWake = card.canMessage = false;
  }
  pane(id: string) { return this.store.cards[id]?.deletedAt ? undefined : this.paneByCard.get(id); }
  now() { return this.clock(); }
  card(id: string) {
    if (this.store.cards[id]?.deletedAt) return undefined;
    const visible = this.state.cards.find(card => card.id === id);
    if (visible) return visible;
    const remote = [...this.remoteCards.values()].flat().find(card => card.id === id);
    if (remote) return remote;
    const saved = this.store.cards[id];
    if (saved?.kind !== 'note') return undefined;
    const board = this.config.boards.find(item => item.id === saved.board) || this.config.boards[0];
    const note = { ...baseCard(id, 'note', board, saved.title || ''), ...saved, column: -1, why: 'note', line: saved.title || '' } as Card;
    note.brief = noteBrief(note);
    return note;
  }
  /** Every supported session card has one native conversation source. */
  hasConversation(card: Pick<Card, 'kind' | 'agent' | 'segments'>) { return !!this.config.conversation?.enabled && (card.kind === 'session' || card.kind === 'routine') && (card.agent === 'claude' || card.agent === 'codex'); }
  conversationSource(id: string) {
    if (this.store.cards[id]?.deletedAt) return null;
    const agent = this.conversationAgents.get(id);
    const saved = this.store.cards[id];
    return agent ? { home: agent.home, pid: agent.pid, id: saved?.resumeId } : saved?.resumeHome && saved.resumeId ? { home: saved.resumeHome, id: saved.resumeId } : null;
  }
  private async harnessFacts(card: Card, live = false): Promise<{ harness: NonNullable<Card['harness']>; limit: Card['limit'] }> {
    const targets = Object.entries(this.config.agents).filter(([kind, agent]) => kind !== card.agent && agent.models.length > 0).map(([agent, value]) => ({ agent, label: value.label, models: value.models }));
    const deny = (reason: string, limit: Card['limit'] = null) => ({ harness: { canSwitch: false, reason, targets }, limit });
    if (!['session', 'routine'].includes(card.kind) || !card.session) return deny('not a session');
    if (card.transport === 'protocol') return { harness: { canSwitch: true, targets }, limit: card.limit };
    const pane = this.paneByCard.get(card.id);
    if (!pane) return deny('no pane');
    if (!targets.length) return deny('no alternate agent');
    if (!live && this.switching.has(card.id)) return deny('switch in progress');
    if (card.agentState === 'gone' || pane.dead) return { harness: { canSwitch: true, targets }, limit: null };
    // The board pass reads the screen it already has (no capture per card per pass); the switch itself looks at the live pane.
    const cached = live ? null : this.screens.get(card.id)?.text;
    if (!live && cached === undefined) return { harness: { canSwitch: true, targets }, limit: null };
    const screen = live ? await paneScreen(this.config, pane.id).catch(() => '') : cached!;
    const tail = screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n').filter(line => line.trim()).slice(-16).join('\n');
    const wall = (card.agent === 'claude' || card.agent === 'codex') && usageWall(tail);
    const reset = wall ? /\b(?:resets?|try again)\s+(?:at|on)\s+(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?Z)/i.exec(tail)?.[1] : undefined;
    const limit = wall ? { agent: card.agent!, ...(reset ? { resetsAt: reset } : {}) } : null;
    const codex = card.agent === 'codex' ? this.liveAgents.get(card.id) : undefined;
    const active = codex && live ? card.background > 0 || await openCodexTurn(codex.pid) || screenWork(screen, this.config.agents.codex?.workingPattern) || await ownedLaneActive(codex.pid, [], new Map(), this.config, codex.home) : card.workActive;
    if (wall && card.agent === 'codex' && (active || /\besc to interrupt\b/i.test(tail))) return deny('agent working');
    if (wall) return { harness: { canSwitch: true, targets }, limit };
    if (active || card.agentState === 'waiting' || card.agent === 'claude' && card.agentState === 'busy') return { harness: { canSwitch: true, targets }, limit };
    if (card.agent === 'claude') {
      const parsed = parseClaudeScreen(screen);
      if (parsed.screen.kind !== 'composer' && parsed.screen.kind !== 'running' && !['permission', 'question', 'menu', 'planApproval'].includes(parsed.screen.kind)) return deny('screen blocked', limit);
    } else if (card.agent === 'codex') {
      if (/\besc to interrupt\b/i.test(tail)) return { harness: { canSwitch: true, targets }, limit };
      // The empty box shows a dim placeholder ("Ask Codex to do anything"): dim text is not a draft.
      const prompt = codexPrompt(screen);
      // The screen the pass keeps has no colours, so only the live look can tell a draft from the placeholder.
      if (live && prompt === null) return deny('screen blocked', limit);
      if (live && prompt) return { harness: { canSwitch: true, targets }, limit };
    } else return deny('screen blocked', limit);
    return { harness: { canSwitch: true, targets }, limit };
  }
  liveClaudeSources() { return [...this.conversationAgents].filter(([id]) => this.card(id)?.agent === 'claude').map(([id, source]) => ({ id, ...source })); }
  private resolveSession(session: string) {
    const seen = new Set<string>();
    while (this.store.sessionAliases[session] && !seen.has(session)) { seen.add(session); session = this.store.sessionAliases[session]; }
    return session;
  }
  cardForSession(session: string) { const routine = this.config.routines?.find(item => item.session === session); return routine ? `routine-${routine.id}` : session; }
  questionCard(id: string) { const q = this.store.questions[id]; return q ? q.cardId || this.cardForSession(this.resolveSession(q.session)) : null; }
  questionCardByNotice(questionId: unknown, notifyId: unknown) {
    const q = typeof questionId === 'string' ? this.store.questions[questionId] : Object.values(this.store.questions).find(item => !item.closedAt && item.notifyId && item.notifyId === notifyId);
    return q ? this.questionCard(q.id) : null;
  }
  subscribe(listener: (state: State, force: boolean) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private publish(force = false) { const state = this.publicState(); for (const listener of this.listeners) listener(state, force); }
  // A pass already running may have read the store before the caller's write: callers wait for one more pass.
  private rerun: Promise<State> | null = null;
  async refresh(): Promise<State> {
    if (this.refreshPromise) { this.rerun ||= this.refreshPromise.catch(() => undefined).then(() => { this.rerun = null; return this.refresh(); }); return this.rerun; }
    this.refreshPromise = this.rebuild().then(state => { void this.migratePass(); void this.filesPass().catch(() => console.error('files pass failed')); void this.wakerPass().catch(() => console.error('waker pass failed')); void this.sleeperPass().catch(() => console.error('sleeper pass failed')); void this.automations.tick().catch(() => console.error('automations pass failed')); void this.staleRecheckPass().catch(() => console.error('stale recheck pass failed')); this.retryPendingAnswers(); this.retryDoneNotices(); return state; }).finally(() => { this.refreshPromise = null; }); return this.refreshPromise;
  }
  refreshing() { return !!this.refreshPromise; }
  // An old pane snapshot can rediscover a removed session even before the pass reads its stored card.
  // Invalidate only this pass so a later session can reuse the name.
  removeSessionRecord(id: string) {
    const card = this.store.cards[id];
    if (card?.deletedAt && purgeAt(card.deletedAt) > this.clock().toISOString()) return;
    // Expiry runs before the pane snapshot. A different identity may now
    // reuse the name, while the tombstone still excludes the original pane.
    if (this.refreshPromise && !card?.deletedAt) this.removedDuringRefresh.add(id);
    if (card) return this.store.delete(id);
  }
  /** What a sidebar row nests under its thread: every running task and the newest finished ones (the web shows at
   * most eight, finished within 15 minutes). The full, paginated list stays on GET /conversation/tasks. */
  private rememberTasks(id: string, listing: { tasks: any[] }) {
    const shape = (task: any): NonNullable<Card['tasks']>[number] => ({ id: task.id, kind: task.kind, toolEventId: task.toolEventId ?? null, label: task.label, status: task.status, startedAt: task.startedAt, endedAt: task.endedAt ?? null, durationMs: task.durationMs ?? null, elapsedMs: task.elapsedMs ?? null, outputBytes: task.outputBytes ?? null, childId: task.childId ?? null });
    const started = (task: any) => Date.parse(task.startedAt ?? '') || 0;
    const running = listing.tasks.filter(task => task.status === 'running');
    const finished = listing.tasks.filter(task => task.status !== 'running').sort((a, b) => started(b) - started(a)).slice(0, 8);
    this.taskListings.set(id, [...running, ...finished].map(shape));
  }
  // A fresh page load (GET /api/state) reads the outside list again when the last read is older than 10 s, so a question
  // answered elsewhere leaves at once instead of after the 60 s cache; the new state reaches the page through its
  // stream. One read at a time: loads during a read, or within 10 s of one, start nothing.
  freshenOutside() {
    if (!this.config.hooks?.externalAsks || this.externalFreshening || this.clock().getTime() - this.hookAt.external < 10000) return this.externalFreshening;
    this.externalWanted = true;
    this.externalFreshening = this.refresh().catch(() => console.error('board refresh failed')).finally(() => { this.externalFreshening = null; });
    return this.externalFreshening;
  }
  private day() { return new Intl.DateTimeFormat('en-CA', { timeZone: this.config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(this.clock()); }
  private async pollDerived() {
    const now = this.clock().getTime();
    if (!this.config.hooks?.externalAsks) this.externalAsks = [];
    if (!this.config.hooks?.customerStatus) this.customerStatuses = {};
    if (this.config.hooks?.externalAsks && now - this.hookAt.external >= (this.externalWanted ? 10000 : 60000)) {
      this.hookAt.external = now; this.externalWanted = false;
      try {
        const rows = JSON.parse(await runHook(this.config.hooks.externalAsks, [], 15000));
        if (!Array.isArray(rows)) throw new Error('invalid external asks');
        this.externalAsks = rows.filter(row => row && typeof row.id === 'string' && typeof row.session === 'string' && typeof row.label === 'string' && typeof row.text === 'string' && Number.isFinite(Date.parse(row.since)));
        this.externalFetched = true;
      } catch { console.error('externalAsks hook failed'); }
    }
    if (this.config.hooks?.customerStatus && now - this.hookAt.customer >= 60000) {
      this.hookAt.customer = now;
      try {
        const result = JSON.parse(await runHook(this.config.hooks.customerStatus, [], 20000));
        if (!result?.sessions || typeof result.sessions !== 'object' || Array.isArray(result.sessions)) throw new Error('invalid customer status');
        this.customerStatuses = Object.fromEntries(Object.entries(result.sessions).filter(([, value]) => { const row = value as CustomerStatus; return row && typeof row.name === 'string' && ['customer', 'us'].includes(row.lastFrom) && Number.isFinite(Date.parse(row.lastAt)) && typeof row.lastText === 'string' && (row.waitingSince === undefined || Number.isFinite(Date.parse(row.waitingSince))); }).map(([key, value]) => [key, { ...(value as CustomerStatus), lastText: (value as CustomerStatus).lastText.replace(/[\r\n\u2028\u2029]/g, ' ').slice(0, 140) }]));
        // Every registry session belongs on a customer board, awake or asleep; synthetic ones never show.
        const names = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item) : [];
        this.customerMembers = new Set([...Object.keys(this.customerStatuses), ...names(result.members)]);
        this.hiddenSessions = new Set(names(result.hidden));
      } catch { console.error('customerStatus hook failed'); }
    }
  }
  private questionsFor(id: string): StoredQuestion[] {
    return Object.values(this.store.questions).filter(q => !q.closedAt && (q.cardId === id || q.cardId === null && this.cardForSession(this.resolveSession(q.session)) === id)).sort((a, b) => Date.parse(a.askedAt) - Date.parse(b.askedAt)).reverse();
  }
  openQuestions(id: string) { return this.questionsFor(id).filter(openForOwner).map(q => ({ id: q.id, askedAt: q.askedAt, text: q.text })); }
  private publicQuestion(q: StoredQuestion): Question {
    const url = this.questionUrl(q);
    const state = url ? q.storedPage ? 'tablero' as const : q.pageUnrecoverable ? 'expired' as const : this.pagePattern().test(url) ? this.pageChecks.get(url)?.state || 'unknown' as const : 'unknown' as const : undefined;
    const page = state ? state === 'expired' ? { state } : { url, state, ...(q.pageDrafts || q.pageId && this.store.walkPages[q.pageId]?.nativeSubmit === false ? { drafts: true } : {}) } : undefined;
    return { id: q.id, ...(q.label ? { label: q.label } : {}), text: pageAsk(q.text).text, ...(q.recommendation ? { recommendation: q.recommendation } : {}), ...(q.context ? { context: q.context } : {}), ...(q.options ? { options: q.options, multi: !!q.multi, optionsBy: q.optionsBy } : {}), ...(q.message ? { message: q.message } : {}), askedAt: q.askedAt, ...(page ? { page } : {}), ...(q.due ? { due: q.due } : {}), ...(q.amount ? { amount: q.amount } : {}), ...(q.impact ? { impact: q.impact } : {}), ...(q.recheckedAt ? { recheckedAt: q.recheckedAt } : {}), priority: questionPriority(q, this.clock()), old: this.oldAsk({ since: q.askedAt }), via: q.via, answerable: !q.closedAt && openForOwner(q) && this.canAnswer(q), ...(q.pendingAnswer ? { answerPending: true, ...(q.pendingAnswer.uncertain ? { answerUncertain: true } : {}), pendingAnswer: q.pendingAnswer } : {}) };
  }
  private pagePattern() { return new RegExp(this.config.pageCheck?.pattern || DEFAULT_PAGE_PATTERN, 'i'); }
  private pageSyncObject() { return this.config.pageProvider?.syncObject || 'pageSync'; }
  private questionUrl(q: StoredQuestion) { return q.storedPage ? `/pages/${q.pageId || q.id}` : q.url || pageAsk(q.text).url || q.text.match(/https?:\/\/\S+/g)?.find(url => this.pagePattern().test(url)); }
  private canAnswer(q: StoredQuestion) {
    if (q.externalId) return !!this.config.hooks?.answerExternalAsk;
    const session = this.resolveSession(q.session);
    const id = q.cardId || this.cardForSession(session);
    const card = this.card(id);
    if (card) { const route = this.messageRoute(card); return route === 'pane' || route === 'hook' || route === 'wake'; }
    return !!this.livePanes.get(session) || !!this.config.hooks?.messageSession;
  }
  private async syncQuestions() {
    let changed = false;
    for (const page of Object.values(this.store.walkPages)) if (page.nativeSubmit === undefined) {
      const html = await readFile(this.pagePath(page.id), 'utf8').catch(() => '');
      if (html) { page.nativeSubmit = html.includes('forja-page-answer'); changed = true; }
    }
    for (const q of Object.values(this.store.questions)) if (q.storedPage && !q.pageId && q.pageDrafts === undefined) {
      const html = await readFile(this.pagePath(q.id), 'utf8').catch(() => '');
      if (html) { q.pageDrafts = html.includes(this.pageSyncObject()) && !html.includes('forja-page-answer'); changed = true; }
    }
    // One-time migration of stored board questions and the old queue.
    for (const card of Object.values(this.store.cards)) {
      if (card.deletedAt) continue;
      for (const q of [card.question, ...(card.laterQuestions || [])]) if (q?.id && !this.store.questions[q.id] && !this.store.answers.some(answer => answer.questionId === q.id)) {
        this.store.questions[q.id] = { id: q.id, cardId: card.id, session: card.session || card.id, text: q.text, recommendation: q.recommendation, askedAt: q.askedAt, via: 'board', notifyError: 'silent migration' }; changed = true;
      }
      if ('question' in card || 'laterQuestions' in card) { delete card.question; delete card.laterQuestions; changed = true; }
    }
    for (const id of this.legacyQuestions) { const q = this.store.questions[id]; if (q && !q.notifyId && !q.notifyAttempts && !q.notifyError) { q.notifyError = 'silent migration'; changed = true; } }
    this.legacyQuestions.clear();
    for (const ask of this.externalAsks) {
      if (this.store.cards[this.resolveSession(ask.session)]?.deletedAt || this.store.tombstones[this.resolveSession(ask.session)]) continue;
      const existing = this.store.questions[`x:${ask.id}`];
      if (existing?.closeReason === 'answered outside') { delete existing.closedAt; delete existing.closeReason; changed = true; }
      if (this.store.dismissed.includes(ask.id) || this.store.questions[`x:${ask.id}`] || this.store.answers.some(answer => answer.questionId === `x:${ask.id}`)) continue;
      this.store.questions[`x:${ask.id}`] = { id: `x:${ask.id}`, cardId: this.store.cards[this.resolveSession(ask.session)] ? this.resolveSession(ask.session) : null, session: ask.session, label: ask.label, text: ask.text, recommendation: ask.recommendation, context: ask.context, askedAt: ask.since, url: ask.url, via: this.config.addon?.questions?.channel || 'external', externalId: ask.id }; changed = true;
    }
    // An outside ask answered or closed elsewhere leaves the open list and the board.
    if (this.externalFetched) {
      this.externalFetched = false;
      const open = new Set(this.externalAsks.map(ask => ask.id));
      let confirmations = 0;
      for (const q of Object.values(this.store.questions)) if (q.externalId && !q.closedAt && !q.pendingAnswer && !open.has(q.externalId) && !this.questionBusy(q.id)) {
        if (!this.config.hooks?.answerExternalAsk || confirmations >= 4) break;
        const now = this.clock().getTime();
        if (now - (this.externalConfirmAt.get(q.externalId) ?? -Infinity) < 600000) continue;
        this.externalConfirmAt.set(q.externalId, now); confirmations++;
        if (this.externalConfirmAt.size > 2048) this.externalConfirmAt.delete(this.externalConfirmAt.keys().next().value as string);
        try { await runHook(this.config.hooks.answerExternalAsk, [q.externalId, '--close', 'check'], 20000, undefined, { FORJA_HOOK_DRY_RUN: '1' }); }
        catch (error) {
          const message = (error as Error).message;
          if (!this.questionBusy(q.id) && !q.closedAt && (message === `ask ${q.externalId} was already answered` || message === `unknown ask id ${q.externalId}`)) {
            this.notifyAborts.get(q.id)?.abort();
            q.closedAt = this.clock().toISOString(); q.closeReason = 'answered outside'; changed = true;
          }
        }
      }
    }
    const cutoff = this.clock().getTime() - 30 * 86400000;
    for (const q of Object.values(this.store.questions)) if (q.closedAt && Date.parse(q.closedAt) < cutoff) {
      if (q.storedPage && !q.pageId) await unlink(this.pagePath(q.id)).catch(() => {});
      delete this.store.questions[q.id]; changed = true;
    }
    for (const page of Object.values(this.store.walkPages)) if (page.deletedAt && !this.walkPageReferenced(page.id)) {
      await unlink(this.pagePath(page.id)).catch(() => {});
      delete this.store.walkPages[page.id]; changed = true;
    }
    if (changed) await this.store.save();
    const urls = [...new Set(Object.values(this.store.questions).filter(q => !q.closedAt && !q.storedPage).flatMap(q => [q.text, q.context, q.recommendation, q.url].flatMap(value => walkLinks(value || '', this.config).map(link => link.url))))];
    for (const url of urls) {
      if (this.clock().getTime() - (this.pageChecks.get(url)?.at ?? -Infinity) < 3600000) continue;
      this.pageChecks.set(url, { at: this.clock().getTime(), state: 'unknown' });
      this.pageQueue.push(url);
    }
    this.startPageChecks();
    for (const q of Object.values(this.store.questions)) if (q.via === 'board' && !q.closedAt && !q.pendingAnswer && !q.notifyId && !q.notifyError?.startsWith('silent') && (q.notifyAttempts || 0) < 3 && (!q.notifyLastAttemptAt || this.clock().getTime() - Date.parse(q.notifyLastAttemptAt) >= 600000)) void this.notifyQuestion(q);
  }
  private startPageChecks() {
    while (this.pageRunning < 2 && this.pageQueue.length) {
      const url = this.pageQueue.shift()!;
      this.pageRunning++;
      void (async () => {
        try {
          const res = await this.pageFetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10000) });
          let body: Buffer | undefined;
          if (res.ok && res.body && res.headers) body = await limitedResponse(res, 5 * 1024 * 1024).catch(() => undefined);
          this.pageChecks.set(url, { at: this.clock().getTime(), state: res.ok ? 'live' : 'expired', status: res.status, body });
        }
        catch { /* failed checks stay unknown for one hour */ }
        finally { this.pageRunning--; this.startPageChecks(); void this.refresh().catch(() => {}); }
      })();
    }
  }
  private pagePath(id: string) { return join(dirname(this.store.path), 'pages', `${id}.html`); }
  private async pageBytes(page: string) {
    if (!isAbsolute(page) || !page.toLowerCase().endsWith('.html')) throw new Error('invalid page');
    const source = await open(page, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
    if (!source) throw new Error('invalid page');
    try {
      const file = await source.stat();
      if (!file.isFile() || file.size > 5 * 1024 * 1024) throw new Error('invalid page');
      const body = await source.readFile();
      if (body.length > 5 * 1024 * 1024) throw new Error('invalid page');
      return body;
    } finally { await source.close(); }
  }
  async page(id: string) {
    if (!/^[\w-]+$/.test(id)) throw new Error('page not found');
    const q = this.store.questions[id];
    if (q?.storedPage && !q.pageId) {
      if (q.closedAt && this.clock().getTime() - Date.parse(q.closedAt) > 30 * 86400000) throw new Error('page not found');
    } else if (!this.store.walkPages[id] || !this.walkPageReferenced(id)) throw new Error('page not found');
    return readFile(this.pagePath(id));
  }
  async servedPage(id: string) {
    const content = await this.page(id);
    const question = this.store.questions[id]?.storedPage ? this.store.questions[id] : Object.values(this.store.questions).find(q => q.storedPage && q.pageId === id && !q.closedAt) || Object.values(this.store.questions).find(q => q.storedPage && q.pageId === id);
    const saved = question?.savedAnswers ?? this.store.walkPages[id]?.savedAnswers ?? null;
    if (this.store.walkPages[id] && this.store.walkPages[id].nativeSubmit === undefined) {
      this.store.walkPages[id].nativeSubmit = content.includes('forja-page-answer');
      await this.store.save();
    }
    const serve = (html: string) => {
      const copied = withCopyShim(html);
      const readOnly = state === 'open' ? '' : `<script>addEventListener('DOMContentLoaded',()=>{document.querySelectorAll('input,textarea,select,button').forEach(el=>{el.disabled=true})});addEventListener('submit',e=>e.preventDefault(),true)</script>`;
      const rendered = readOnly ? /<script\b/i.test(copied) ? copied.replace(/<script\b/i, tag => readOnly + tag) : /<\/body\s*>/i.test(copied) ? copied.replace(/<\/body\s*>/i, tag => readOnly + tag) : copied + readOnly : copied;
      if (!question) return rendered;
      const redirect = `<script>if(window.top===window)window.location.replace('/#/pagina/${question.id}');</script>`;
      return rendered.replace(/<script\b/i, tag => redirect + tag);
    };
    // every stored page copies through the copy script, placed before its own scripts
    const bridgeNeeded = content.includes(this.pageSyncObject()) && (question?.pageDrafts || this.store.walkPages[id]?.nativeSubmit === false);
    const state = question ? this.pageAnswers(question.id).state : 'closed';
    if (!bridgeNeeded) return { status: 200 as const, state, content: Buffer.from(serve(content.toString('utf8'))) };
    // The frame has an opaque origin. Its parent verifies the source window and saves drafts through the board API.
    const savedJson = JSON.stringify(saved).replace(/[<>&\u2028\u2029]/g, char => `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`);
    const bridge = `<script>let __forjaSaves=0;window.${this.pageSyncObject()}={load:async()=>window.__forjaWalkAnswers,save:value=>(__forjaSaves++,new Promise((resolve,reject)=>{const done=e=>{if(e.source!==parent||e.data?.type!=='forja-page-drafted')return;removeEventListener('message',done);clearTimeout(timer);e.data.ok?(window.__forjaWalkAnswers=value,resolve(value)):reject(new Error('No se guardó el borrador'))};const timer=setTimeout(()=>{removeEventListener('message',done);reject(new Error('El borrador tardó demasiado'))},15000);addEventListener('message',done);parent.postMessage({type:'forja-page-draft',text:typeof value==='string'?value:JSON.stringify(value)},'*')}))};window.__forjaWalkAnswers=${savedJson};addEventListener('message',e=>{if(e.source!==parent||e.data?.type!=='forja-page-flush')return;const before=__forjaSaves,own=Object.getOwnPropertyDescriptor(document,'hidden');try{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'))}finally{if(own)Object.defineProperty(document,'hidden',own);else delete document.hidden}parent.postMessage({type:'forja-page-flushed',saved:__forjaSaves>before},'*')});</script>`;
    // The external page appends its own sync script near </body>. Remove that copy and install ours before page code runs.
    const originalSync = new RegExp(`window\\.${this.pageSyncObject()}\\s*=`);
    const html = content.toString('utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, script => originalSync.test(script) ? '' : script);
    return { status: 200 as const, state, content: Buffer.from(serve(/<script\b/i.test(html) ? html.replace(/<script\b/i, tag => `${bridge}${tag}`) : /<\/body\s*>/i.test(html) ? html.replace(/<\/body\s*>/i, tag => `${bridge}${tag}`) : `${html}${bridge}`)) };
  }
  savedPageAnswers(id: string) {
    if (this.store.walkPages[id] && this.walkPageReferenced(id)) return this.store.walkPages[id].savedAnswers;
    const q = this.store.questions[id];
    if (q?.pageId && this.walkPageReferenced(q.pageId)) return q.savedAnswers || this.store.walkPages[q.pageId]?.savedAnswers || {};
    if (q?.storedPage && !q.pageId) return q.savedAnswers || {};
    throw new Error('page not found');
  }
  private walkPageReferenced(id: string) {
    const url = `/pages/${id}`;
    return Object.values(this.store.questions).some(q => q.pageId === id && (!q.closedAt || this.clock().getTime() - Date.parse(q.closedAt) <= 30 * 86400000)) ||
      Object.values(this.store.cards).some(card => card.links?.some(link => link.url === url) || card.resultUrl === url || card.history?.some(row => row.result === url) || card.delivery?.result === url);
  }
  private walkCandidates() {
    const found = new Map<string, string>();
    const add = (value?: string) => { for (const link of walkLinks(value || '', this.config)) if (!found.has(link.id)) found.set(link.id, link.url); };
    for (const q of Object.values(this.store.questions)) if (!q.closedAt) {
      for (const field of [q.text, q.context, q.recommendation, q.url]) add(field);
    }
    for (const card of Object.values(this.store.cards)) {
      if (card.deletedAt) continue;
      for (const link of card.links || []) add(link.url);
      add(card.resultUrl); add(card.delivery?.result);
      for (const row of card.history || []) add(row.result);
    }
    return found;
  }
  private async migrationLog(action: 'migrated' | 'deleted' | 'unrecoverable' | 'blocked' | 'failed', id: string, counts: { questions: number; cards: number; routines: number }) {
    await appendFile(join(dirname(this.store.path), 'page-migrate.jsonl'), JSON.stringify({ at: this.clock().toISOString(), action, id, ...counts }) + '\n', { mode: 0o600 });
  }
  private async requestRepublish(id: string) {
    const text = '[FORGE] La página de tu pregunta expiró. Vuelve a publicarla en el tablero con forge ask --page.';
    const notified = new Set<string>();
    for (const q of Object.values(this.store.questions)) {
      if (q.closedAt || q.republishRequestedAt || ![q.text, q.context, q.recommendation, q.url].some(value => walkLinks(value || '', this.config).some(link => link.id === id))) continue;
      q.pageUnrecoverable = true;
      const cardId = q.cardId || this.cardForSession(this.resolveSession(q.session));
      if (!notified.has(cardId)) {
        try {
          if (this.pane(cardId) && this.card(cardId)?.agentState !== 'gone') await this.messageToSession(cardId, text);
          else if (this.livePanes.get(this.resolveSession(q.session))) await this.sendToUnboundPane(this.livePanes.get(this.resolveSession(q.session))!, text);
          else continue;
        } catch (error) { if (!deliveryUncertain(error)) continue; }
        notified.add(cardId);
      }
      q.republishRequestedAt = this.clock().toISOString();
    }
    await this.store.save();
  }
  private async walkGone(id: string, url: string) {
    if (!url) return false;
    const publicPage = await this.pageFetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10000) });
    if (![403, 404, 410].includes(publicPage.status)) return false;
    const api = await walkApi(id, 'GET', this.config, this.apiFetch);
    return api.status === 404 || api.status === 410;
  }
  private mergeWalkAnswers(previous: unknown, latest: unknown): unknown {
    if (!previous || !latest || typeof previous !== 'object' || typeof latest !== 'object' || Array.isArray(previous) || Array.isArray(latest)) return latest;
    if (typeof (previous as Record<string, unknown>)._ts === 'number' && typeof (latest as Record<string, unknown>)._ts === 'number') return (previous as Record<string, number>)._ts > (latest as Record<string, number>)._ts ? previous : latest;
    const merged = { ...previous } as Record<string, unknown>;
    for (const [key, value] of Object.entries(latest)) merged[key] = key in merged ? this.mergeWalkAnswers(merged[key], value) : value;
    return merged;
  }
  private async adoptWalkCopy(pageId: string, body: Buffer) {
    const path = this.pagePath(pageId);
    try { await writeFile(path, body, { flag: 'wx', mode: 0o600 }); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let existing: Buffer;
    try { if (!(await file.stat()).isFile()) throw new Error('invalid walk copy'); existing = await file.readFile(); }
    finally { await file.close(); }
    if (existing.equals(body)) return;
    const staged = `${path}.${randomUUID()}`;
    await writeFile(staged, body, { flag: 'wx', mode: 0o600 });
    try { await rename(staged, path); } catch (error) { await unlink(staged).catch(() => {}); throw error; }
  }
  private rewriteWalk(id: string, pageId: string, savedAnswers: unknown) {
    const url = `/pages/${pageId}`;
    const replace = (value: string | undefined) => value === undefined ? value : walkLinks(value, this.config).filter(link => link.id === id).reduce((text, link) => text.replaceAll(link.url, url), value);
    let questions = 0, cards = 0, routines = 0;
    for (const q of Object.values(this.store.questions)) if (!q.closedAt) {
      const fields = [q.text, q.context, q.recommendation, q.url];
      if (!fields.some(value => walkLinks(value || '', this.config).some(link => link.id === id))) continue;
      q.text = replace(q.text)!; q.context = replace(q.context); q.recommendation = replace(q.recommendation); q.url = url;
      q.storedPage = true; q.pageId = pageId; q.savedAnswers = savedAnswers; q.pageUnrecoverable = false; questions++;
    }
    for (const card of Object.values(this.store.cards)) {
      if (card.deletedAt) continue;
      let touched = false;
      for (const link of card.links || []) { const next = replace(link.url)!; if (next !== link.url) { link.url = next; touched = true; } }
      for (const key of ['resultUrl'] as const) { const next = replace(card[key]); if (next !== card[key]) { card[key] = next; touched = true; } }
      if (card.delivery?.result) { const next = replace(card.delivery.result)!; if (next !== card.delivery.result) { card.delivery.result = next; touched = true; } }
      for (const row of card.history || []) { const next = replace(row.result)!; if (next !== row.result) { row.result = next; touched = true; } }
      if (touched) { cards++; if (card.kind === 'routine') routines++; }
    }
    return { questions, cards, routines };
  }
  private async migratePass() {
    // External pages move only when a provider is configured (a copy of the config without it never reaches it)
    if (this.migrating || !this.config.pageProvider) return;
    const found = this.walkCandidates();
    const pendingDelete = Object.values(this.store.walkPages).find(page => !page.deletedAt && this.walkPageReferenced(page.id) && (this.migrationRetry.get(page.erpId) || 0) <= this.clock().getTime());
    const candidate = pendingDelete ? { id: pendingDelete.erpId, url: found.get(pendingDelete.erpId) || '' } : [...found].map(([id, url]) => ({ id, url })).find(item => (this.migrationRetry.get(item.id) || 0) <= this.clock().getTime() && (!Object.values(this.store.questions).some(q => !q.closedAt && [q.text, q.context, q.recommendation, q.url].some(value => walkLinks(value || '', this.config).some(link => link.id === item.id))) || this.pageChecks.get(item.url)?.state !== 'unknown' && !!this.pageChecks.get(item.url)));
    if (!candidate) return;
    this.migrating = true;
    const { id, url } = candidate;
    let counts = { questions: 0, cards: 0, routines: 0 };
    try {
      const pageId = walkPageId(id);
      let page = this.store.walkPages[pageId];
      let alreadyGone = false;
      if (!page) {
        const checked = this.pageChecks.get(url);
        const html = await walkHtml(id, url, this.config, this.pageFetch, checked && checked.state !== 'unknown' ? checked : undefined);
        if (html.missing) {
          // A denied public GET can be an access gate rather than expiry. The API must also say the walk is gone.
          if (![403, 404, 410].includes(html.status || 0) || !await this.walkGone(id, url)) throw new Error('walk may still be live');
          await this.requestRepublish(id);
          await this.migrationLog('unrecoverable', id, counts);
          this.migrationRetry.set(id, this.clock().getTime() + 3600000);
          return;
        }
        let savedAnswers: unknown;
        try { savedAnswers = await walkAnswers(id, this.config, this.apiFetch); }
        catch (error) {
          if ((error as Error).message === 'Page answers missing' && await this.walkGone(id, url)) { savedAnswers = null; alreadyGone = true; }
          else { if ((error as Error).message === 'Page answers missing') await this.migrationLog('blocked', id, counts); throw error; }
        }
        await mkdir(dirname(this.pagePath(pageId)), { recursive: true, mode: 0o700 });
        await this.adoptWalkCopy(pageId, html.body!);
        page = { id: pageId, erpId: id, sourceUrl: url, savedAnswers, nativeSubmit: html.body!.includes('forja-page-answer'), copiedAt: this.clock().toISOString(), ...(alreadyGone ? { deletedAt: this.clock().toISOString() } : {}) };
        this.store.walkPages[pageId] = page;
        await this.store.save();
      }
      counts = this.rewriteWalk(id, pageId, page.savedAnswers);
      if (counts.questions || counts.cards) await this.store.save();
      // GET /pages/:id uses this exact handler result and returns 200 only after it resolves.
      if ((await this.servedPage(pageId)).status !== 200) throw new Error('walk page unavailable');
      if (counts.questions || counts.cards) await this.migrationLog('migrated', id, counts);
      if (!page.deletedAt) {
        const sourceUrl = page.sourceUrl || url;
        let latest: unknown;
        try { latest = await walkAnswers(id, this.config, this.apiFetch); }
        catch (error) {
          if ((error as Error).message === 'Page answers missing' && await this.walkGone(id, sourceUrl)) {
            page.deletedAt = this.clock().toISOString(); await this.store.save(); await this.migrationLog('deleted', id, counts); return;
          }
          await this.migrationLog('blocked', id, counts); throw error;
        }
        const merged = this.mergeWalkAnswers(page.savedAnswers, latest);
        if (JSON.stringify(merged) !== JSON.stringify(page.savedAnswers)) {
          page.savedAnswers = merged;
          for (const q of Object.values(this.store.questions)) if (q.pageId === pageId && !q.closedAt) q.savedAnswers = merged;
          await this.store.save();
        }
        const stable = await walkAnswers(id, this.config, this.apiFetch);
        if (JSON.stringify(stable) !== JSON.stringify(latest)) { await this.migrationLog('blocked', id, counts); throw new Error('Page answers changed after merge'); }
        const response = await walkApi(id, 'DELETE', this.config, this.apiFetch);
        if (response.status !== 204 && response.status !== 404) throw new Error('Page delete failed');
        page.deletedAt = this.clock().toISOString();
        await this.store.save();
        await this.migrationLog('deleted', id, counts);
      }
      void this.refresh().catch(() => {});
    } catch {
      this.migrationRetry.set(id, this.clock().getTime() + 3600000);
      await this.migrationLog('failed', id, counts).catch(() => {});
    } finally { this.migrating = false; }
  }
  private historyEntry(card: Card, status: HistoryEntry['status'], summary: string, result: string, end: string): HistoryEntry { return { date: this.day(), status, summary, result, startedAt: card.runningSince || null, endedAt: end }; }
  private recordHistory(card: Card, entry: HistoryEntry) { card.history = [entry, ...(card.history || []).filter(row => row.date !== entry.date)].slice(0, 60); }
  private async resetRoutines() {
    const day = this.day();
    if (this.store.routineDay && this.store.routineDay !== day) {
      const weekday = new Intl.DateTimeFormat('en-US', { timeZone: this.config.timezone, weekday: 'short' }).format(this.clock()).toLowerCase();
      for (const routine of this.config.routines || []) {
        if (routine.days && !routine.days.includes(weekday)) continue;
        const card = this.store.cards[`routine-${routine.id}`];
        if (card) { card.resultUrl = ''; card.need = null; card.needReason = ''; card.updatedAt = this.clock().toISOString(); }
      }
    }
    if (this.store.routineDay !== day) { this.store.routineDay = day; await this.store.save(); }
  }
  private async rebuild(): Promise<State> {
    this.removedDuringRefresh.clear();
    this.changedDuringRefresh.clear();
    await this.purgeDeleted();
    const profile = process.env.FORJA_PROFILE === '1' ? { started: Date.now(), last: Date.now() } : null;
    const mark = (stage: string) => { if (profile) { const now = Date.now(); console.error(`refresh ${stage} ${now - profile.last}ms total=${now - profile.started}ms`); profile.last = now; } };
    // A session may already occupy the routine card's key when its name is "routine-<id>".
    // Keep that stored session record, while the routine takes the public card id.
    let migrated = false;
    for (const routine of this.config.routines || []) {
      if (routine.session !== `routine-${routine.id}`) continue;
      const saved = this.store.cards[routine.session];
      if (saved?.kind !== 'session' || saved.deletedAt) continue;
      this.store.cards[`__bound-session__${routine.session}`] = saved;
      delete this.store.cards[routine.session];
      migrated = true;
    }
    if (migrated) await this.store.save();
    await this.resetRoutines();
    await this.pollDerived();
    await this.syncQuestions();
    mark('questions');
    // when this pass looked at the panes and processes: an agent it saw alive was alive then, not necessarily now
    const snapshotAt = this.clock().getTime();
    const switchEpoch = new Map(this.switchEpoch);
    const allPanes = await panes(this.config);
    const protocolRoots = (await Promise.all(Object.values(this.store.cards).filter(card => !card.deletedAt && card.transport === 'protocol').map(card => protocolStatus(this.store, card.id).then(status => status?.agentPid || 0).catch(() => 0)))).filter(Boolean);
    const taskRoots = [...this.taskFacts.values()].flatMap(tasks => tasks.flatMap(task => task.processId ? [task.processId] : []));
    const priorOwners = [...this.outputOwners.values()].flat();
    const allProcesses = await processes([...allPanes.map(pane => pane.pid), ...protocolRoots, ...taskRoots, ...priorOwners]);
    mark('processes');
    this.processSnapshot = allProcesses;
    const detected = await detectAgents(this.config, allPanes.map(p => ({ pid: p.pid, command: p.command, session: p.session, id: p.id })), allProcesses);
    const children = new Map<number, number[]>();
    for (const proc of allProcesses) children.set(proc.ppid, [...(children.get(proc.ppid) || []), proc.pid]);
    const candidates = new Set<number>([...detected.values()].map(agent => agent.pid).concat(protocolRoots, taskRoots, priorOwners));
    const pending = [...candidates];
    while (pending.length) for (const pid of children.get(pending.pop()!) || []) if (!candidates.has(pid)) { candidates.add(pid); pending.push(pid); }
    this.outputOwners = await taskOutputOwners(allProcesses.filter(proc => candidates.has(proc.pid)));
    mark('outputOwners');
    const checkedUnits = new Map<string, Promise<number | null>>();
    const active = [...new Set(allPanes.map(pane => pane.session))].map(session => allPanes.find(pane => pane.session === session && pane.windowActive && pane.paneActive) || allPanes.find(pane => pane.session === session && pane.windowActive) || allPanes.find(pane => pane.session === session)!);
    // new-session installs the marker atomically. A crash before the next
    // state write leaves a reservation that only this session can claim.
    for (const pane of active) {
      const id = pane.session, wake = this.store.restoredWakes[id];
      if (!wake || !this.reservedSession(id)) continue;
      const marker = await tmux(this.config, ['show-environment', '-t', pane.sessionId, 'FORGE_WAKE_TOKEN']).catch(() => '');
      const saved = this.store.cards[id];
      if (marker.trim() !== 'FORGE_WAKE_TOKEN=' + wake.token || this.store.restoredWakes[id] !== wake || saved?.deletedAt || !saved?.restoredAt) continue;
      delete this.store.restoredWakes[id];
      await this.store.set({ ...saved, resumeHome: wake.home, sessionId: pane.sessionId, sessionCreated: pane.sessionCreated,
        restoredAt: undefined, sleptAt: undefined, closedAt: null, goneSince: undefined, wokeAt: this.clock().toISOString() });
    }
    this.livePanes = new Map(active.filter(pane => !this.reservedSession(pane.session)).map(pane => [pane.session, pane]));
    const cards: Card[] = []; const others: { session: string }[] = [];
    let capturesRemaining = Math.max(1, Math.ceil(active.length / 12));
    // Built aside and swapped in whole: an open terminal polls pane() and must never see a half-built pass.
    const paneByCard = new Map<string, Pane>();
    const conversationAgents = new Map<string, { home: string; pid: number }>();
    const liveAgents = new Map<string, Detected>();
    let dirty = false;
    for (const pane of active) {
      if (this.removedDuringRefresh.has(pane.session)) continue;
      // A pane opened outside Forge while this name was reserved does not
      // belong to the restored conversation. Only a wake can bind it again.
      if (this.reservedSession(pane.session)) {
        others.push({ session: pane.session });
        continue;
      }
      const stopped = this.store.tombstones[pane.session];
      if (stopped && stopped.sessionId === pane.sessionId && stopped.sessionCreated === pane.sessionCreated && stopped.panePid === pane.pid) continue;
      if (this.config.routines?.some(routine => routine.session === pane.session)) continue;
      const agent = detected.get(pane.pid);
      let saved: StoredCard | undefined = this.store.cards[pane.session];
      {
        // A renamed tmux session keeps its id: the card follows it instead of turning into a closed card plus a blank one.
        const oldName = Object.keys(this.store.cards).find(key => { const c = this.store.cards[key]; return !this.reservedSession(key) && key !== pane.session && c.kind === 'session' && c.sessionId === pane.sessionId && c.sessionCreated === pane.sessionCreated && !active.some(p => p.session === key); });
        if (oldName) {
          const fresh = saved?.sessionId === pane.sessionId && saved.work ? { work: saved.work, column: saved.column, touches: saved.touches } : {};
          saved = { ...this.store.cards[oldName], ...fresh, id: pane.session, session: pane.session };
          delete this.store.cards[oldName];
          this.store.cards[pane.session] = saved;
          delete this.store.sessionAliases[pane.session];
          for (const [alias, target] of Object.entries(this.store.sessionAliases)) if (target === oldName) this.store.sessionAliases[alias] = pane.session;
          this.store.sessionAliases[oldName] = pane.session;
          for (const q of Object.values(this.store.questions)) if (q.cardId === oldName) { q.cardId = pane.session; q.session = pane.session; }
          for (const map of [this.activity, this.paneHints, this.resume, this.linkAt, this.screenSeen] as Map<string, unknown>[]) { if (map.has(oldName)) { map.set(pane.session, map.get(oldName)); map.delete(oldName); } }
          dirty = true;
        }
      }
      if (saved?.sessionId && (saved.sessionId !== pane.sessionId || saved.sessionCreated !== pane.sessionCreated)) {
        saved = undefined;
        delete this.store.cards[pane.session];
        // Its open questions stay with the card id (the same name): a customer session sleeps and wakes under its name,
        // and closing them here would lose its asks silently and leave the outside record pending.
        this.activity.delete(pane.session);
        this.paneHints.delete(pane.session);
        // A reused name is a new conversation: never resume or read the old one for it.
        this.resume.delete(pane.session); this.linkAt.delete(pane.session); this.screenSeen.delete(pane.session); this.resumeLooked.delete(pane.session);
        dirty = true;
      }
      if (this.hiddenSessions.has(pane.session)) continue;
      if (this.store.tombstones[pane.session]) {
        const tombstone = this.store.tombstones[pane.session];
        if (tombstone.sessionId === pane.sessionId && tombstone.sessionCreated === pane.sessionCreated && tombstone.panePid === pane.pid) continue;
        delete this.store.tombstones[pane.session]; dirty = true;
      }
      if (!agent && saved?.kind !== 'session') { others.push({ session: pane.session }); continue; }
      // Keep the comparison base stable across awaits while edits update the live row in place.
      if (saved) saved = { ...saved };
      const { lastSeenAt: _lastSeenAt, resumeId: _resumeId, resumeHome: _resumeHome, resumeCwd: _resumeCwd, sleptAt: _sleptAt, ...publicSaved } = saved || {};
      const board = boardFor(this.config, pane.session, this.customerMembers);
      const card: Card = { ...baseCard(pane.session, 'session', board, pane.session), ...publicSaved, id: pane.session, kind: 'session', board: board.id, session: pane.session, sessionId: pane.sessionId, sessionCreated: pane.sessionCreated, agent: agent?.kind || (saved && resumeAgent(saved, this.config.agents)) || null, model: saved?.model || agent?.model || null, account: agent?.account || saved?.account || null, size: { cols: pane.cols, rows: pane.rows } };
      const currentCodex = agent?.kind === 'codex' && agent.home ? await codexRollout(agent.home, agent.pid, saved?.resumeId) : null;
      if (agent?.kind === 'claude' && agent.home || currentCodex && agent?.home) conversationAgents.set(card.id, { home: agent.home!, pid: agent.pid });
      if (currentCodex && agent?.home) this.resume.set(card.id, { id: currentCodex.id, home: agent.home, cwd: pane.path });
      // The registry can appear after the first transcript pass. That pass records linkAt even
      // when it finds no id, so the 120 s transcript throttle must not delay session binding.
      if (agent?.kind === 'claude' && agent.home && !saved?.resumeId && !this.resume.has(card.id)) {
        const id = await claudeSessionId(this.config, agent.home, agent.pid);
        if (id) this.resume.set(card.id, { id, home: agent.home, cwd: pane.path });
      }
      if (agent) liveAgents.set(card.id, agent);
      paneByCard.set(card.id, pane);
      const paneActivity = pane.activity > 0 ? new Date(pane.activity * 1000).toISOString() : null;
      card.activityAt = paneActivity || this.activity.get(card.id) || card.activityAt || iso();
      this.activity.set(card.id, card.activityAt);
      card.agentState = !agent ? (saved?.agent ? 'gone' : null) : agent.kind === 'claude' ? agent.state : this.clock().getTime() - Date.parse(card.activityAt) < 60000 ? 'busy' : 'idle';
      const read = await this.readScreen(card, pane, capturesRemaining > 0);
      // A working line left on screen by an agent that already exited is history, not work.
      const screen = { ...read, working: read.working && !!agent };
      card.background = agent ? backgroundShells(agent.pid, allProcesses).length : 0;
      const inTurn = !!agent && (screen.working || agent.state === 'busy' || agent.kind === 'codex' && await openCodexTurn(agent.pid));
      card.activity = classifyActivity(inTurn, []);
      const workActive = !!agent && (card.background > 0 || inTurn || await ownedLaneActive(agent.pid, allProcesses, checkedUnits, this.config, agent.home));
      if (agent?.kind === 'codex') card.agentState = workActive ? 'busy' : 'idle';
      if (screen.captured) capturesRemaining--;
      card.summary = card.work ? '' : titleSummary(pane.title, pane.session) || this.paneHints.get(card.id)?.summary || '';
      card.contextPct = this.paneHints.get(card.id)?.contextPct ?? null;
      // The pass that sees a session stop reads its transcript at once: the card must say where it just ended.
      const justStopped = !workActive && saved?.turn === 'working';
      let replyCandidate = true;
      const sinceTranscript = this.clock().getTime() - (this.linkAt.get(card.id) || -Infinity);
      if (agent?.home && (justStopped || card.awaitingReply && !workActive || sinceTranscript >= 120000 || (isSubswitchHandoff(card.lastSaid) || isUsageLimitError(card.lastSaid)) && sinceTranscript >= 3000)) {
        this.linkAt.set(card.id, this.clock().getTime());
        const facts = agent.kind === 'codex' ? await codexTranscriptFacts(agent.home, agent.pid) : await transcriptFacts(this.config, agent.home, agent.pid);
        replyCandidate = !('replyCandidate' in facts) || facts.replyCandidate !== false;
        for (const link of facts.links) {
          const migrated = walkLinks(link.url, this.config).find(item => !!this.store.walkPages[walkPageId(item.id)]);
          const url = migrated ? `/pages/${walkPageId(migrated.id)}` : link.url;
          const title = this.linkTitle(url, link.title);
          const saved = card.links.find(item => item.url === url);
          if (!saved) addLink(card, title, url, this.clock().toISOString());
          // a page link first saved under its bare host takes its question's title
          else if (saved.title !== title && !isAbsolute(url) && saved.title === new URL(url, 'https://x').hostname) saved.title = title;
        }
        card.lastSaid = facts.lastText || ('handledLimit' in facts && facts.handledLimit || isSubswitchHandoff(card.lastSaid) ? '' : this.paneHints.get(card.id)?.said || card.lastSaid);
        if (facts.lastMessageKey) card.replyKey = facts.lastMessageKey;
        else if (this.paneHints.get(card.id)?.saidKey) card.replyKey = this.paneHints.get(card.id)!.saidKey;
        if (facts.id) this.resume.set(card.id, { id: facts.id, home: agent.home, cwd: pane.path });
      } else if (!agent?.home) { const said = this.paneHints.get(card.id)?.said; card.lastSaid = said && !isSubswitchHandoff(said) ? said : isSubswitchHandoff(card.lastSaid) ? '' : card.lastSaid; if (this.paneHints.get(card.id)?.saidKey) card.replyKey = this.paneHints.get(card.id)!.saidKey; }
      // Pane activity is the measured work time. Refreshing the same screen must not count as activity after a close.
      // Only seen work counts as work; the pane's activity alone (a status line redraw) does not.
      // The last moment the working line was on screen: a long silent tool call is still work (and still advances it).
      card.workedAt = workActive ? this.clock().toISOString() : saved?.workedAt ?? null;
      this.observeReply(card, workActive, saved?.lastSaid, replyCandidate);
      this.deriveCustomer(card);
      this.archive(card);
      // The program exited but its tmux pane stays (a shell prompt): it is closed, with its last sentence.
      const agentGone = !agent && !!card.agent;
      const goneSince = agentGone ? saved?.goneSince || this.clock().toISOString() : undefined;
      if (agentGone && !saved?.goneSince && saved?.resumeId && saved.resumeHome) { const last = card.agent === 'codex' ? await codexTranscriptFacts(saved.resumeHome, undefined, saved.resumeId) : await transcriptById(this.config, saved.resumeHome, saved.resumeId); if (last.lastText) card.lastSaid = last.lastText; }
      // A program that exited before the board knew its conversation prints how to resume it ("claude --resume <id>"):
      // read that once from its screen, find the conversation in the agent's homes, and keep it for Despertar.
      if (!agentGone) this.resumeLooked.delete(card.id);
      // Read again only when that screen changed (the exit text may land after the pass that noticed the exit).
      const looked = this.resumeLooked.get(card.id);
      if (agentGone && !saved?.resumeId && !this.resume.has(card.id) && (!looked || looked.activity !== pane.activity || Date.now() - looked.at > 60000)) {
        this.resumeLooked.set(card.id, { activity: pane.activity, at: Date.now() });
        const id = (await paneText(this.config, pane.id).catch(() => '')).match(/--resume\s+([\w-]{8,})/)?.[1];
        const kind = card.agent ? this.config.agents[card.agent] : undefined;
        if (id && kind) for (const home of await homes(kind.homesGlob)) {
          const last = await transcriptById(this.config, home, id);
          if (last.lastText) { card.lastSaid = last.lastText; this.resume.set(card.id, { id, home, cwd: pane.path }); break; }
        }
      }
      const live = { running: !agentGone, goneNoticedAt: goneSince, screenWorking: screen.working, workActive, terminalWaiting: agent?.state === 'waiting', goneAt: agentGone ? [card.workedAt || card.activityAt, goneSince!].filter((value): value is string => !!value).sort()[0] : null };
      const threadHistory = card.thread;
      this.placeCard(card, live);
      const resume = this.resume.get(card.id);
      // Exited but its pane is still open: Despertar resumes it in that same pane.
      card.canWake = agentGone && (board.customers ? !!this.config.hooks?.wakeCustomer : !!(resume?.id || saved?.resumeId) && !!(card.agent && this.config.agents[card.agent]?.resume));
      // Asleep: the sleeper stopped it (iteration 12); it runs again when woken.
      card.asleep = agentGone && !!saved?.sleptAt;
      const persisted = { ...card, thread: threadHistory, crosses: [], lastSeenAt: saved?.lastSeenAt, resumeId: resume?.id || saved?.resumeId, resumeHome: resume?.home || saved?.resumeHome, resumeCwd: resume?.cwd || saved?.resumeCwd, goneSince, sleptAt: agentGone || !saved?.sleptAt || snapshotAt <= Date.parse(saved.sleptAt) ? saved?.sleptAt : undefined };
      if (this.removedDuringRefresh.has(card.id)) continue;
      // A pass that took its process snapshot before a switch must not publish that pane as a protocol card.
      if (this.store.cards[card.id]?.transport === 'protocol') continue;
      if (this.store.tombstones[card.id]?.sessionId === pane.sessionId && this.store.tombstones[card.id]?.sessionCreated === pane.sessionCreated && this.store.tombstones[card.id]?.panePid === pane.pid) continue;
      if (!saved || stored(saved) !== stored(persisted) || !saved.lastSeenAt || this.clock().getTime() - Date.parse(saved.lastSeenAt) > 60000) {
        this.store.cards[card.id] = mergePass(saved, { ...persisted, lastSeenAt: this.clock().toISOString() } as StoredCard, this.store.cards[card.id]); dirty = true;
        // What the owner did meanwhile (opened it, archived it) is what the board shows now, not the pass's older view.
        const latest = this.store.cards[card.id];
        if ((latest.closedAt ?? null) !== (card.closedAt ?? null) || (latest.seenAt ?? null) !== (card.seenAt ?? null)) { card.closedAt = latest.closedAt ?? null; card.seenAt = latest.seenAt ?? null; card.repliedAt = latest.repliedAt; this.placeCard(card, live); }
      }
      cards.push(card);
    }
    const routinesBoard = this.config.boards.find(board => board.routines);
    if (routinesBoard) for (const routine of this.config.routines || []) {
      const id = `routine-${routine.id}`; const saved = this.store.cards[id] && { ...this.store.cards[id] };
      const { lastStartedAt: _lastStartedAt, ...publicSaved } = saved || {};
      const card: Card = { ...baseCard(id, 'routine', routinesBoard, routine.name), ...publicSaved, id, kind: 'routine', session: null, cadence: routine.cadence, dueAt: routine.dueAt, lastRunAt: saved?.lastRunAt || null, runningSince: saved?.runningSince || null, lastStatus: saved?.lastStatus || null, lastSummary: saved?.lastSummary || '' };
      const pane = routine.session ? active.find(item => item.session === routine.session) : undefined;
      let routineWorkActive = false;
      // The routine's conversation, kept like a session card's so its run and its messages resume it (iteration 12).
      let routineResume = saved?.resumeId && saved.resumeHome ? { id: saved.resumeId, home: saved.resumeHome, cwd: saved.resumeCwd || '' } : null;
      let routineAgentLive = false;
      if (pane) {
        const agent = detected.get(pane.pid);
        const sameIdentity = saved?.sessionId === pane.sessionId && saved?.sessionCreated === pane.sessionCreated;
        if (!sameIdentity) this.paneHints.delete(id);
        card.session = pane.session;
        card.sessionId = pane.sessionId; card.sessionCreated = pane.sessionCreated;
        card.size = { cols: pane.cols, rows: pane.rows };
        card.agent = agent?.kind || (sameIdentity ? saved?.agent || null : null);
        card.model = sameIdentity && saved?.model || agent?.model || null;
        card.account = agent?.account || (sameIdentity ? saved?.account || null : null);
        card.activityAt = pane.activity > 0 ? new Date(pane.activity * 1000).toISOString() : sameIdentity ? saved?.activityAt || null : null;
        card.agentState = !agent ? card.agent ? 'gone' : null : agent.kind === 'claude' ? agent.state : Date.now() - Date.parse(card.activityAt || '') < 60000 ? 'busy' : 'idle';
        let hints = this.paneHints.get(id);
        if (capturesRemaining && (!hints || Date.now() - hints.at >= 60000)) {
          capturesRemaining--;
          try { hints = { at: Date.now(), ...paneHints(await paneText(this.config, pane.id), card.agent) }; this.paneHints.set(id, hints); }
          catch { hints = { at: Date.now(), summary: '', contextPct: null }; this.paneHints.set(id, hints); }
        }
        card.summary = card.work ? '' : titleSummary(pane.title, pane.session) || hints?.summary || '';
        card.contextPct = hints?.contextPct ?? null;
        card.background = agent ? backgroundShells(agent.pid, allProcesses).length : 0;
        const routineScreen = agent ? await paneText(this.config, pane.id).catch(() => '') : '';
        const inTurn = !!agent && (agent.state === 'busy' || agent.kind === 'codex' && await openCodexTurn(agent.pid) || !!this.config.agents[agent.kind]?.workingPattern && screenWork(routineScreen, this.config.agents[agent.kind]?.workingPattern) || agent.kind === 'claude' && parseClaudeScreen(routineScreen).screen.kind === 'running');
        card.activity = classifyActivity(inTurn, []);
        routineWorkActive = !!agent && (card.background > 0 || inTurn || await ownedLaneActive(agent.pid, allProcesses, checkedUnits, this.config, agent.home));
        if (agent?.home && (!routineResume || this.clock().getTime() - (this.linkAt.get(id) || -Infinity) >= 120000)) {
          this.linkAt.set(id, this.clock().getTime());
          const facts = agent.kind === 'codex' ? await codexTranscriptFacts(agent.home, agent.pid) : await transcriptFacts(this.config, agent.home, agent.pid);
          if (facts.id) routineResume = { id: facts.id, home: agent.home, cwd: pane.path };
        }
        if (agent?.home) conversationAgents.set(id, { home: agent.home, pid: agent.pid });
        if (agent) { liveAgents.set(id, agent); routineAgentLive = true; }
        paneByCard.set(id, pane);
      } else {
        card.session = null; card.sessionId = undefined; card.sessionCreated = undefined;
        card.size = null; card.agentState = null; card.activityAt = null;
        card.summary = ''; card.contextPct = null;
      }
      const now = this.clock();
      const today = now.toISOString().slice(0, 10);
      const weekday = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][now.getUTCDay()];
      let routineChanged = false;
      if (!this.automations.has(routine.id) && card.runningSince && now.getTime() > Date.parse(card.runningSince) + (routine.maxMinutes ?? 120) * 60000 && card.needReason !== 'Empezó y no terminó') {
        card.lastStatus = 'failed'; card.need = 'stuck'; card.needReason = 'Empezó y no terminó'; card.updatedAt = now.toISOString(); dirty = true;
        this.recordHistory(card, this.historyEntry(card, 'failed', card.needReason, card.resultUrl || '', now.toISOString()));
        card.runningSince = null;
        routineChanged = true;
      } else if (!this.automations.has(routine.id) && routine.dueAt && (!routine.days || routine.days.includes(weekday)) && !card.runningSince && saved?.lastStartedAt?.slice(0, 10) !== today && now.getTime() > Date.parse(`${today}T${routine.dueAt}:00Z`) + (routine.graceMinutes ?? 30) * 60000 && card.needReason !== 'No corrió hoy') {
        card.lastStatus = 'missed'; card.need = 'stuck'; card.needReason = 'No corrió hoy'; card.updatedAt = now.toISOString(); dirty = true;
        this.recordHistory(card, this.historyEntry(card, 'missed', card.needReason, '', now.toISOString()));
        routineChanged = true;
      }
      this.placeCard(card, { running: !!pane, screenWorking: false, workActive: routineWorkActive, terminalWaiting: false, goneAt: null });
      const routineAgent = card.agent || routine.agent || Object.keys(this.config.agents)[0];
      card.canWake = !routineAgentLive && !!routineResume && !!this.config.agents[routineAgent]?.resume;
      card.asleep = !routineAgentLive && !!saved?.sleptAt;
      const routineSleptAt = routineAgentLive && saved?.sleptAt && snapshotAt > Date.parse(saved.sleptAt) ? undefined : saved?.sleptAt;
      const { resumeId: _rId, resumeHome: _rHome, resumeCwd: _rCwd, sleptAt: _rSlept, ...publicRoutine } = card as Card & StoredCard;
      cards.push(publicRoutine as Card);
      const resumeChanged = (routineResume?.id || undefined) !== saved?.resumeId || routineSleptAt !== saved?.sleptAt;
      if (!saved || routineChanged || resumeChanged || pane && (saved.sessionId !== card.sessionId || saved.activityAt !== card.activityAt) || !pane && saved?.session) { this.store.cards[id] = mergePass(saved, { ...publicRoutine, lastStartedAt: saved?.lastStartedAt, resumeId: routineResume?.id, resumeHome: routineResume?.home, resumeCwd: routineResume?.cwd || undefined, sleptAt: routineSleptAt } as StoredCard, this.store.cards[id]); dirty = true; }
    }
    // Registry customers the board has never seen running get a card too: asleep, placed by their chat.
    for (const session of this.customerMembers) if (!this.hiddenSessions.has(session) && !this.store.tombstones[session] && !this.store.cards[session] && !this.store.cards[this.resolveSession(session)] && !cards.some(card => card.id === this.resolveSession(session)) && !this.config.routines?.some(routine => routine.session === session)) {
      const board = boardFor(this.config, session, this.customerMembers);
      this.store.cards[session] = { ...baseCard(session, 'session', board, session), session: null, agentState: 'gone', goneSince: this.clock().toISOString() }; dirty = true;
    }
    const discovered = new Set(cards.map(card => card.id));
    // Large stretches of paneless rows have no I/O. Let target probes and
    // pending state-file renames complete while the pass is building them.
    let rows = 0;
    for (const saved of Object.values(this.store.cards)) {
      if (++rows % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      if (saved.deletedAt || this.removedDuringRefresh.has(saved.id)) continue;
      if (saved.kind === 'session' && saved.transport === 'protocol' && !discovered.has(saved.id)) {
        const board = boardFor(this.config, saved.id, this.customerMembers);
        const status = await this.protocolQueueStatus(saved.id);
        if (status?.limit && status.state === 'idle') this.leaveLimitedAccount(saved.id);
        const binding = await protocolBinding(this.store, saved.id);
        const kind = binding?.kind;
        if (binding?.home && saved.resumeHome !== binding.home) { saved.resumeHome = binding.home; dirty = true; }
        if (this.removedDuringRefresh.has(saved.id)) continue;
        const card = { ...baseCard(saved.id, 'session', board, saved.id), ...saved, board: board.id, session: saved.id, sessionId: status?.nativeId || saved.resumeId, agent: kind || saved.agent, agentState: status?.state || 'gone', model: status?.model || saved.model, effort: status?.effort || saved.effort || null, lastSaid: status?.lastSaid || saved.lastSaid || '', background: status?.background || 0, limit: status?.limit && typeof (status.limit as any).agent === 'string' ? status.limit : null, size: null, transport: 'protocol' } as Card;
        if (kind && saved.agent !== kind) { saved.agent = kind; dirty = true; }
        card.activity = classifyActivity(card.agentState === 'busy', []);
        const active = card.agentState === 'busy' || card.agentState === 'waiting' || card.background > 0;
        this.placeCard(card, { running: card.agentState !== 'gone', screenWorking: active, workActive: active, terminalWaiting: card.agentState === 'waiting', goneAt: card.agentState === 'gone' ? saved.goneSince || this.clock().toISOString() : null });
        card.asleep = !!saved.sleptAt;
        card.canWake = card.agentState === 'gone' && !!(status?.nativeId || saved.resumeId);
        card.conversation = this.hasConversation(card) && !!card.sessionId;
        card.canMessage = true;
        if (status?.nativeId && saved.resumeId !== status.nativeId) { saved.resumeId = status.nativeId; dirty = true; }
        if (status?.lastSaid && saved.lastSaid !== status.lastSaid) { saved.lastSaid = status.lastSaid; dirty = true; }
        cards.push(card);
        continue;
      }
      if (saved.kind === 'note') {
        const board = this.config.boards.find(b => b.id === saved.board && !b.routines && !b.customers) || this.config.boards.find(b => b.default) || this.config.boards[0];
        const card = { ...baseCard(saved.id, 'note', board, saved.title || ''), ...saved, board: board.id } as Card;
        card.brief = noteBrief(card);
        this.placeCard(card, { running: false, screenWorking: false, terminalWaiting: false, goneAt: null });
        if (card.closedAt) { card.turn = 'rest'; card.dot = false; card.column = column(board, 'archived'); }
        // Notes are addressed by id for give/close, but have no board column.
      }
      if (saved.kind === 'session' && saved.transport !== 'protocol' && !this.hiddenSessions.has(saved.id) && !this.config.routines?.some(routine => routine.session === saved.id) && !discovered.has(saved.id)) {
        const board = boardFor(this.config, saved.id, this.customerMembers);
        const base = { ...saved };
        const { lastSeenAt: _lastSeenAt, resumeId, resumeHome: _resumeHome, resumeCwd: _resumeCwd, sleptAt, ...publicSaved } = saved;
        const card = { ...baseCard(saved.id, 'session', board, saved.id), ...publicSaved, board: board.id, session: null, agent: resumeAgent(saved, this.config.agents) || null, agentState: 'gone' as const, size: null } as Card;
        const goneSince = saved.goneSince || this.clock().toISOString();
        // The pass that notices the program is gone reads its conversation one last time: its final sentence may have
        // come after the last periodic read.
        let replyCandidate = true;
        if ((!saved.goneSince || isSubswitchHandoff(card.lastSaid) || isUsageLimitError(card.lastSaid)) && saved.resumeId && saved.resumeHome) { const last = card.agent === 'codex' ? await codexTranscriptFacts(saved.resumeHome, undefined, saved.resumeId) : await transcriptById(this.config, saved.resumeHome, saved.resumeId); replyCandidate = !('replyCandidate' in last) || last.replyCandidate !== false; if (last.lastText) { card.lastSaid = last.lastText; card.replyKey = last.lastMessageKey || card.replyKey; } else if (isSubswitchHandoff(card.lastSaid) || 'handledLimit' in last && last.handledLimit) card.lastSaid = ''; }
        if (this.removedDuringRefresh.has(saved.id)) continue;
        // The last activity before the program went away is when it closed; goneSince is only when the board noticed.
        const goneAt = [card.workedAt || card.activityAt, goneSince].filter((value): value is string => !!value).sort()[0];
        this.deriveCustomer(card);
        this.observeReply(card, false, saved.lastSaid, replyCandidate);
        this.archive(card);
        const threadHistory = card.thread;
        this.placeCard(card, { running: false, screenWorking: false, terminalWaiting: false, goneAt, goneNoticedAt: goneSince });
        card.asleep = board.customers === true || !!sleptAt;
        card.canWake = board.customers ? !!this.config.hooks?.wakeCustomer : !!(resumeId && card.agent && this.config.agents[card.agent]?.resume);
        const persisted = { ...card, thread: threadHistory, crosses: [], goneSince, lastSeenAt: saved.lastSeenAt, resumeId: saved.resumeId, resumeHome: saved.resumeHome, resumeCwd: saved.resumeCwd, sleptAt };
        if (!saved.goneSince || stored(saved) !== stored(persisted)) { this.store.cards[card.id] = mergePass(base, persisted as StoredCard, this.store.cards[card.id]); dirty = true; }
        if (!base.goneSince) void this.keepScreen(card.id);
        cards.push(card);
      }
    }
    if (await this.cleanupEmptyCards(cards)) dirty = true;
    if (await this.cleanupFinishedCards(cards)) dirty = true;
    // What other cards ask the owner about work this card gave them (docs/ref-api.md, Card.waiting): only the questions
    // that say so (StoredQuestion.for); one level, shown only on the open card, never in the inbox, column or dot.
    // Who waits for each open question and since when (iteration 13): it orders Decisiones and says who is blocked.
    for (const card of cards) for (const q of card.questions) { q.waits = this.questionWaits(card, q, cards); q.priority = questionPriority(q, this.clock()); }
    const waiting = new Map<string, WaitingQuestion[]>();
    for (const card of cards) for (const q of card.questions) {
      const id = this.store.questions[q.id]?.for;
      if (openForOwner(q) && id && id !== card.id) waiting.set(id, [...(waiting.get(id) || []), { ...q, cardId: card.id }]);
    }
    for (const card of cards) card.waiting = waiting.get(card.id) || [];
    for (const card of cards) {
      const saved = this.store.cards[card.id];
      card.pinned = saved?.pinned ?? false;
      card.name = saved?.name ?? null;
      card.nameSource = saved?.nameSource || (card.name ? 'owner' : 'first-words');
      if (!card.session || card.agentState === 'gone' || !card.activity || !['turn', 'agents', 'command', 'background', 'none'].includes(card.activity.state)) card.activity = { state: 'none' };
      const workingSince = card.turn === 'working' ? (saved?.turn === 'working' ? saved.workingSince : null) || this.clock().toISOString() : null;
      card.workingSince = workingSince;
      if (saved && saved.workingSince !== workingSince) { saved.workingSince = workingSince; dirty = true; }
    }
    // A card is the board's model/effort fact for state, SSE, CLI and lists. Read each live native
    // session once in this pass; the setting reader only consumes appended transcript rows.
    const settingCards = cards.filter(card => liveAgents.has(card.id));
    for (let offset = 0; offset < settingCards.length; offset += 8) await Promise.all(settingCards.slice(offset, offset + 8).map(async card => {
      const agent = liveAgents.get(card.id);
      if (!agent?.home || (agent.kind !== 'claude' && agent.kind !== 'codex') || card.transport === 'protocol') return;
      const resume = this.resume.get(card.id);
      const nativeId = resume?.id || this.store.cards[card.id]?.resumeId;
      const registryMtime = agent.kind === 'claude' ? (await stat(join(agent.home, 'sessions', `${agent.pid}.json`)).catch(() => null))?.mtimeMs || 0 : 0;
      const cached = this.settingSources.get(card.id);
      let path = cached?.path;
      if (!cached || cached.pid !== agent.pid || cached.nativeId !== nativeId || cached.registryMtime !== registryMtime || !path) {
        const file = agent.kind === 'codex'
          ? await codexRollout(agent.home, agent.pid, nativeId)
          : (await conversationFiles(this.config, agent.home, agent.pid, nativeId)).at(-1);
        path = file?.path;
        this.settingSources.set(card.id, { pid: agent.pid, nativeId, path, registryMtime, stamp: cached?.stamp, setting: cached?.setting });
      }
      const saved = this.store.cards[card.id];
      const [transcriptInfo, settingsInfo] = await Promise.all([
        path ? stat(path).catch(() => null) : null,
        stat(join(agent.home, agent.kind === 'claude' ? 'settings.json' : 'config.toml')).catch(() => null),
      ]);
      const fileStamp = (info: Awaited<ReturnType<typeof stat>> | null) => info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` : '-';
      const stamp = JSON.stringify([agent.kind, agent.pid, agent.home, nativeId, path, fileStamp(transcriptInfo), fileStamp(settingsInfo), this.screenVersion.get(card.id), saved?.pendingHarnessSetting, saved?.pendingWakeSwitch]);
      const source = this.settingSources.get(card.id)!;
      let setting = source.stamp === stamp ? source.setting : undefined;
      if (!setting) {
        const screenText = this.screens.get(card.id)?.text;
        const screen = screenText ? agent.kind === 'codex' ? parseCodexScreen(screenText) : parseClaudeScreen(screenText) : null;
        setting = await currentSetting({ kind: agent.kind, path, home: agent.home, pid: agent.pid,
          choices: this.config.agents[agent.kind]?.models, screen, pending: saved?.pendingHarnessSetting, desired: saved?.pendingWakeSwitch,
          fallback: { model: card.model, effort: card.effort ?? null } });
        source.stamp = stamp; source.setting = setting;
      }
      if (setting.model) card.model = setting.model;
      card.effort = setting.effort;
      if (saved && (saved.model !== card.model || saved.effort !== card.effort)) {
        saved.model = card.model; saved.effort = card.effort; dirty = true;
      }
    }));
    this.paneByCard = paneByCard;
    this.conversationAgents = conversationAgents;
    this.liveAgents = liveAgents;
    for (const q of Object.values(this.store.questions)) {
      if (!q.pendingAnswer?.uncertain || q.closedAt) continue;
      const card = cards.find(card => card.id === this.questionCard(q.id));
      const live = card && this.placedFacts.get(card.id);
      if (await this.reconcileAnswer(q) && card && live) this.placeCard(card, live);
    }
    const kept = conversationCheck(this.config);
    const harnessFacts = new Map(await Promise.all(cards.map(async card => {
      const saved = this.store.cards[card.id];
      card.conversationKept = await kept(saved && { ...saved, board: card.board }, liveAgents.get(card.id));
      if (!card.conversationKept) card.canWake = false;
      delete card.sessionConflict;
      if (this.reservedSession(card.id) && others.some(other => other.session === card.id)) this.flagSessionConflict(card);
      return [card.id, await this.harnessFacts(card)] as const;
    })));
    mark('cards+harness');
    // No await between reconciliation and the state swap. Lifecycle changes
    // replace a whole row. Other edits keep freshly sampled process facts.
    const current = cards.filter(card => !this.removedDuringRefresh.has(card.id) && !this.store.cards[card.id]?.deletedAt);
    for (const id of this.removedDuringRefresh) {
      this.forgetPane(id);
      const replacement = this.card(id);
      if (replacement && this.store.cards[id]) current.push(replacement);
    }
    for (const card of current) {
      const latest = this.store.cards[card.id];
      if (!latest) continue;
      if (this.changedDuringRefresh.has(card.id)) {
        card.pinned = !!latest.pinned;
        card.name = latest.name ?? null;
        card.nameSource = latest.nameSource || 'first-words';
        card.updatedAt = latest.updatedAt;
        if (latest.seenAt !== card.seenAt || (card as StoredCard).unreadReason && !latest.unreadReason) {
          card.seenAt = latest.seenAt ?? null;
          card.repliedAt = latest.repliedAt;
          const live = this.placedFacts.get(card.id);
          if (live) this.placeCard(card, live);
        }
      }
      // Manual dots never create inbox events. Hand the dot back to the
      // normal notification path when a new result replaces the reminder.
      if (latest.unreadReason === 'manual' && !card.closedAt && card.turn !== 'working' && !this.removedDuringRefresh.has(card.id)) {
        const previous = this.card(card.id);
        if (previous && (previous.turn === 'working' || card.repliedAt && card.repliedAt !== previous.repliedAt ||
          card.delivery && card.delivery.at !== previous.delivery?.at ||
          !card.replyKey?.startsWith('u:') && card.lastSaid && card.lastSaid !== previous.lastSaid)) {
          latest.unreadReason = 'result';
          dirty = true;
        }
      }
      card.markedUnread = latest.unreadReason === 'manual' || undefined;
      if (latest.unreadReason) card.dot = true;
    }
    this.updateCrosses(current);
    const ordered = this.orderCards(current);
    const lists = this.listsOf(ordered.cards);
    // A question can close while the pass awaits process and harness facts. Do not publish that stale copy.
    for (const card of ordered.cards) {
      card.questions = card.questions.filter(question => !this.store.questions[question.id]?.closedAt);
      card.questionsOpen = card.questions.filter(openForOwner).length;
      if (card.waiting) card.waiting = card.waiting.filter(question => !this.store.questions[question.id]?.closedAt);
    }
    this.state = { ...this.state, cards: ordered.cards.map(card => { const { unreadReason: _unread, restoredAt: _restored, resumeId: _resumeId, resumeHome: _home, resumeCwd: _cwd, sleptAt: _sleep, pendingBriefs: _private, noteAt: _noteAt, held: _held, heldThrough: _heldThrough, pendingHarnessSetting: _pendingSetting, pendingWakeSwitch: _pendingWake, namingAttempted: _namingAttempted, activityJob: _activityJob, stoppedNotices: _stoppedNotices, stoppedLatched: _stoppedLatched, fileProblems: _fileProblems, ...publicCard } = card as StoredCard & Card; const desired = this.store.cards[card.id]?.pendingWakeSwitch; return { ...publicCard, heldCount: this.store.cards[card.id]?.held?.length || undefined, ...harnessFacts.get(card.id), ...(desired ? { agent: desired.agent, model: desired.model, ...(desired.effort ? { effort: desired.effort } : {}), transport: desired.transport } : {}), ...(this.store.cards[card.id]?.lines ? { lines: this.store.cards[card.id].lines } : {}), stuck: legacyStuck(this.stuckReason(card), card), conversation: card.transport === 'protocol' ? this.hasConversation(card) && !!card.sessionId : this.hasConversation(card) && (card.agent === 'codex' ? !!this.conversationSource(card.id) : !!card.session || !!this.conversationSource(card.id)), canMessage: !card.sessionConflict && (card.conversationKept && card.transport === 'protocol' || !!this.messageRoute(card)), ...(card.kind === 'routine' ? { history: card.history?.slice(0, 14) } : {}), ...this.fileProblemsOf(card) }; }), ...this.makeInbox(ordered.cards), others, features: { conversation: !!this.config.conversation?.enabled }, stuck: ordered.cards.filter(card => this.stuckReason(card)).length, now: this.clock().toISOString(), lists: lists.view };
    const inboxIds = this.state.inbox.filter(item => item.cardId && !item.old).map(item => item.cardId!);
    inboxIds.forEach((id, index) => this.followers.set(id, inboxIds.slice(index + 1)));
    if (dirty || ordered.changed || lists.changed) await this.store.save();
    await this.enrichActivity();
    for (const card of this.state.cards) card.tasks = this.taskListings.get(card.id);
    mark('activity');
    this.publish();
    for (const { id } of this.state.cards) for (const line of this.store.cards[id]?.held || []) {
      if (line.state === 'uncertain' && !this.switchJobs.has(id) && !this.heldActions.has(line)) void this.reconcileHeld(id, line).catch(() => console.error('held message check failed'));
    }
    for (const card of this.state.cards) if (this.store.cards[card.id]?.pendingHarnessSetting && card.agentState === 'idle' && !this.applyingSettings.has(card.id)) setTimeout(() => { void this.applyPendingHarnessSetting(card.id); }, 0).unref();
    return this.state;
  }
  private async applyPendingHarnessSetting(id: string) {
    if (this.applyingSettings.has(id)) return;
    this.applyingSettings.add(id);
    try {
      const pending = this.store.cards[id]?.pendingHarnessSetting, card = this.card(id);
      if (!pending || !card || card.transport === 'protocol' || card.agentState !== 'idle') return;
      if (card.agent === 'codex') {
        const input = await new ConversationParity(this).switchInput(id);
        if (input.screen.screen.kind !== 'composer' || input.screen.draft) return;
        await this.restartTerminal(id, 'codex', pending.model || card.model || '', pending.effort);
        return;
      }
      if (card.agent === 'claude' && pending.permissionMode === 'bypassPermissions' && !await this.claudeHasBypassVariable(id)) {
        const status = await new ConversationParity(this).status(id);
        if (status.screen.kind !== 'composer' || status.phase === 'working') return;
        if (await this.claudeCanRestart(id)) await this.restartTerminal(id, 'claude', pending.model, pending.effort, 'bypassPermissions');
        return;
      }
      const parity = new ConversationParity(this);
      for (const [op, value] of [['model', pending.model], ['effort', pending.effort], ['permissionMode', pending.permissionMode]] as const) {
        if (!value || op === 'model' && value === card.model) continue;
        const status = await parity.status(id);
        if (status.screen.kind !== 'composer' || status.phase === 'working') return;
        await parity.control(id, { op, value, expectedSessionId: status.sessionId, expectedScreenNonce: status.screen.nonce });
      }
      await this.store.set({ ...this.store.cards[id], model: pending.model || card.model, pendingHarnessSetting: undefined });
      await this.refresh();
    } catch { /* a later idle pass retries without losing the requested setting */ }
    finally { this.applyingSettings.delete(id); }
  }
  private async restartTerminal(id: string, kind: 'claude' | 'codex', requestedModel?: string, effort?: string, permission?: string): Promise<Card> {
    if (kind === 'claude' && !await this.claudeCanRestart(id)) throw new Error('session busy');
    const card = this.card(id), pane = this.pane(id), source = this.conversationSource(id), agent = this.config.agents[kind];
    const original = { ...this.store.cards[id] };
    const nativeId = source?.id || original.resumeId, home = source?.home || original.resumeHome;
    if (!card || card.agent !== kind || !pane || !nativeId || !home || !agent?.resume) throw new Error('conversation unavailable');
    const cwd = pane.path || original.resumeCwd || expand(this.config.sessionCwd || '~');
    const model = requestedModel || card.model || agent.models[0];
    const restart = async (chosen: string, mode?: string, level?: string) => {
      const env = kind !== 'claude' ? '' : mode === 'bypassPermissions' ? 'CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1 ' : '-u CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS ';
      const resume = agent.resume!.replaceAll('{id}', quote(nativeId)).replaceAll('{model}', quote(chosen));
      const flags = kind === 'claude' ? ` --permission-mode ${quote(mode || 'default')}${level ? ` --effort ${quote(level)}` : ''}`
        : (level ? ` -c model_reasoning_effort=${quote(level)}` : '') + (mode ? ` -a ${mode === 'bypassPermissions' ? 'never' : 'on-request'} -s ${mode === 'plan' ? 'read-only' : 'danger-full-access'}` : '');
      await tmux(this.config, ['respawn-pane', '-k', '-t', pane.id, '-c', cwd, `exec env ${env}${agent.homeEnv}=${quote(home)} ${resume}${flags}`]);
      await waitForSessionReady(this, id, kind, card.session || id);
    };
    await this.stopSession(card, true);
    try {
      await restart(model, permission || original.permissionMode, effort);
      await this.store.set({ ...original, model, ...(permission ? { permissionMode: permission as Card['permissionMode'] } : {}), resumeId: nativeId, resumeHome: home, resumeCwd: cwd, pendingHarnessSetting: undefined });
      await this.refresh();
      return { ...this.card(id)!, applied: 'now' } as Card;
    } catch (error) {
      try { await restart(card.model || agent.models[0], kind === 'claude' ? card.permissionMode : original.permissionMode); }
      catch { throw new Error('setting: previous agent could not resume'); }
      await this.store.set(original); await this.refresh(); throw error;
    }
  }
  private async claudeHasBypassVariable(id: string): Promise<boolean> {
    const pid = this.conversationSource(id)?.pid;
    return pid ? claudeBypassEnabled(pid) : false;
  }
  private async claudeCanRestart(id: string): Promise<boolean> {
    await this.refresh();
    const card = this.card(id);
    if (!card || card.agentState !== 'idle' || card.workActive || card.background || card.activity.state !== 'none') return false;
    try {
      const parity = new ConversationParity(this);
      const status = await parity.status(id);
      if (status.screen.kind !== 'composer' || status.phase === 'working' || (status.queuedCount || 0) > 0) return false;
      const input = await parity.switchInput(id);
      if (input.screen.screen.kind !== 'composer' || input.screen.draft) return false;
      return (await parity.tasks(id, 0, true)).running === 0;
    } catch { return false; }
  }
  private async enrichActivity() {
    const parity = new ConversationParity(this);
    let changed = false;
    const activityCosts: { id: string; ms: number }[] = [];
    const now = this.clock().getTime();
    const eligible = this.state.cards.filter(card => card.conversation && card.session && (card.activity.state === 'turn' || card.transport === 'protocol' || card.workActive || card.background > 0 || this.lastJobs.has(card.id) || this.store.cards[card.id]?.activityJob || this.seenRunningTasks.has(card.id) || this.turnSeen.has(card.id) || this.store.cards[card.id]?.pendingHarnessSetting));
    // Protocol task files are small and carry turn/command transitions; keep their existing live cadence. The costly
    // terminal transcript inventory (seconds per card on a loaded host) is sampled for at most three cards per pass:
    // a turn that just ended first, then the longest unsampled, each at most every 2 s while a task runs, else 30 s.
    const live = (card: Card) => card.transport === 'protocol' || !!this.store.cards[card.id]?.pendingHarnessSetting;
    const justEnded = (card: Card) => card.activity.state !== 'turn' && this.turnSeen.has(card.id);
    const due = (card: Card) => justEnded(card) || now - (this.taskSampleAt.get(card.id) || 0) >= (this.taskFacts.get(card.id)?.some(task => task.status === 'running') ? 2000 : 30000);
    const sampling = new Set([...eligible.filter(live), ...eligible.filter(card => !live(card) && due(card)).sort((a, b) => Number(justEnded(b)) - Number(justEnded(a)) || (this.taskSampleAt.get(a.id) || 0) - (this.taskSampleAt.get(b.id) || 0)).slice(0, 3)].map(card => card.id));
    await Promise.all(this.state.cards.map(async card => {
      const sampleStarted = Date.now();
      const saved = this.store.cards[card.id];
      if (card.activity.state === 'turn') {
        if (!this.turnSeen.has(card.id) && saved) { saved.lastTurnAt = this.clock().toISOString(); delete saved.activityJob; delete saved.jobDiedAt; changed = true; }
        this.turnSeen.add(card.id); this.lastJobs.delete(card.id); this.taskFacts.delete(card.id); this.seenRunningTasks.delete(card.id); this.activityCache.delete(card.id); card.stuck = null;
        if (sampling.has(card.id)) try {
          const listing = card.transport === 'protocol' ? await protocolTasks(this.store, card.id, 0, true, this.processSnapshot, this.outputOwners) : await parity.tasks(card.id, 0, true, this.processSnapshot);
          this.rememberTasks(card.id, listing); this.taskSampleAt.set(card.id, now);
        } catch { this.taskSampleAt.set(card.id, now); }
        return;
      }
      const justFinishedTurn = this.turnSeen.delete(card.id);
      if (!card.conversation || !card.session) { card.activity = { state: 'none' }; this.lastJobs.delete(card.id); this.taskFacts.delete(card.id); this.taskListings.delete(card.id); this.taskSampleAt.delete(card.id); this.seenRunningTasks.delete(card.id); return; }
      if (card.transport === 'protocol' && saved) {
        const completed = await protocolLastTurnAt(this.store, card.id);
        if (completed && Date.parse(completed) > (Date.parse(saved.lastTurnAt || '') || 0)) { saved.lastTurnAt = completed; changed = true; }
      }
      if (saved?.activityJob && !this.lastJobs.has(card.id)) this.lastJobs.set(card.id, saved.activityJob);
      // An idle session with no observed job has no task to sample or to mark stuck. Its next turn
      // and any live child are discovered by the pane/protocol pass above.
      if (card.transport !== 'protocol' && !justFinishedTurn && !card.workActive && !this.lastJobs.has(card.id) && card.background === 0 && !this.seenRunningTasks.has(card.id)) {
        card.activity = { state: 'none' };
        return;
      }
      let tasks = this.taskFacts.get(card.id) || [];
      const cached = this.activityCache.get(card.id);
      const staticTasks = tasks.length > 0 && !card.workActive && card.background === 0 && !tasks.some(task => task.status === 'running');
      if (!sampling.has(card.id) || cached && staticTasks && cached.stamp === await this.activityStamp(cached.files)) {
        // An unchanged transcript counts as this card's sample, so it does not keep its place at the head of the line.
        if (sampling.has(card.id)) this.taskSampleAt.set(card.id, now);
        card.activity = classifyActivity(false, tasks, this.lastJobs.get(card.id), this.clock().getTime());
      }
      else {
        try {
          const listing = card.transport === 'protocol' ? await protocolTasks(this.store, card.id, 0, true, this.processSnapshot, this.outputOwners) : await parity.tasks(card.id, 0, true, this.processSnapshot);
          this.rememberTasks(card.id, listing); this.taskSampleAt.set(card.id, now);
          // A whole response to an automatic nudge can fit between polls. It has no owner reply thread.
          const reply = 'lastReplyAt' in listing ? listing.lastReplyAt : undefined;
          if (saved && typeof reply === 'string' && Date.parse(reply) > (Date.parse(saved.lastTurnAt || '') || 0)) {
            saved.lastTurnAt = reply; changed = true;
          }
          activityCosts.push({ id: card.id, ms: Date.now() - sampleStarted });
          tasks = listing.tasks.map(task => this.activitySampler.observe(`${card.id}:${task.id}`, task, this.processSnapshot, this.outputOwners, this.clock().getTime()));
          this.taskFacts.set(card.id, tasks);
          card.activity = classifyActivity(false, tasks, this.lastJobs.get(card.id), this.clock().getTime());
          if (!tasks.some(task => task.status === 'running')) {
            const files = [...('activityInputs' in listing && Array.isArray(listing.activityInputs) ? listing.activityInputs : [join(protocolDir(this.store, card.id), 'events.jsonl'), join(protocolDir(this.store, card.id), 'events.jsonl.1')]), ...tasks.filter(task => task.label === this.lastJobs.get(card.id)?.label && task.startedAt === this.lastJobs.get(card.id)?.since).flatMap(task => task.outputPath ? [task.outputPath] : [])];
            this.activityCache.set(card.id, { files, stamp: await this.activityStamp(files) });
          } else this.activityCache.delete(card.id);
        } catch { card.activity = { state: 'none' }; tasks = []; this.taskFacts.delete(card.id); this.taskSampleAt.set(card.id, now); }
      }
      const previous = this.lastJobs.get(card.id);
      const seenRunning = this.seenRunningTasks.get(card.id) || [];
      const known = new Map(seenRunning.map(task => [`${task.id}:${task.startedAt}`, task]));
      for (const task of tasks) {
        const key = `${task.id}:${task.startedAt}`, seen = known.get(key);
        if (task.status === 'running' && task.alive !== false) known.set(key, task);
        // Secondary jobs have no stored jobDiedAt. Keep their first disappearance fixed across polls too.
        else if (seen && !seen.endedAt && jobDisappeared(task)) known.set(key, { ...seen, endedAt: task.endedAt || this.clock().toISOString() });
      }
      this.seenRunningTasks.set(card.id, [...known.values()].filter(task => this.clock().getTime() - Date.parse(task.startedAt || '') < 86400000));
      if (card.activity.job?.alive) {
        const job = card.activity.job;
        this.lastJobs.set(card.id, job);
        if (saved && (saved.activityJob?.since !== job.since || saved.activityJob.label !== job.label)) { saved.activityJob = { ...job, quietMs: null }; changed = true; }
        if (saved?.jobDiedAt) { delete saved.jobDiedAt; changed = true; }
      } else if (previous && saved) {
        const task = tasks.find(task => task.label === previous.label && task.startedAt === previous.since);
        if (task && jobDisappeared(task)) {
          if (!saved.jobDiedAt) { saved.jobDiedAt = this.clock().toISOString(); changed = true; }
        } else if (task && saved.jobDiedAt) { delete saved.jobDiedAt; changed = true; }
      }
      card.stuck = stuckFromTasks(card, tasks, previous, saved?.lastTurnAt, this.clock().getTime(), saved?.jobDiedAt, this.seenRunningTasks.get(card.id)) || card.stuck || null;
    }));
    if (process.env.FORJA_PROFILE === '1') console.error(`activity samples=${activityCosts.length} top=${activityCosts.sort((a, b) => b.ms - a.ms).slice(0, 8).map(item => `${item.id}:${item.ms}`).join(',')}`);
    this.countActivity();
    for (const card of this.state.cards) if (card.activity.state !== 'turn' && this.store.cards[card.id]?.stoppedLatched) { this.store.cards[card.id].stoppedLatched = false; changed = true; }
    if (changed) await this.store.save();
    await this.stuckCounter.sync(this.state.cards.map(card => ({ id: card.id, mark: card.stuck || null, state: card.activity.state })), this.clock().toISOString());
    this.decorateStuck();
    this.state.stuck = this.state.cards.filter(card => stuckShown(card, this.clock().getTime())).length;
    void this.autoNudgePass();
  }
  /** A job mark carries when the session was told and when the warning shows if nothing moved by then. */
  private decorateStuck() {
    const auto = this.config.stuck?.autoNudge !== false, grace = this.config.stuck?.graceMs ?? 60_000, hold = this.config.stuck?.holdMs ?? 300_000;
    for (const card of this.state.cards) {
      const mark = card.stuck;
      if (!mark || !JOB_STUCK.has(mark.code)) continue;
      const entry = this.stuckCounter.entry(card.id);
      const own = entry?.mark.code === mark.code ? entry : null;
      const nudged = own?.nudgedAt !== undefined ? { nudgedAt: new Date(own.nudgedAt).toISOString(), nudgedBy: own.nudgedBy || 'owner' as const } : {};
      const showAt = !auto ? undefined : own?.nudgedAt !== undefined ? own.nudgedAt + hold : (own?.enteredAt ?? this.clock().getTime()) + grace + hold;
      card.stuck = { code: mark.code, label: mark.label, since: mark.since, ...(mark.text ? { text: mark.text } : {}), ...nudged, ...(showAt !== undefined ? { showAt: new Date(showAt).toISOString() } : {}) };
    }
  }
  private autoNudging = false;
  private autoNudgeTried = new Map<string, number>();
  /**
   * Owner 2026-12-07: a job that died, or finished with its session idle, is told to that session by Forge itself (the
   * same words as the owner's "Avisarle"), once per mark, after `graceMs` so a session about to continue is not
   * interrupted. Never during a turn, never over text in its box (the send refuses), never waking or starting one.
   */
  private async autoNudgePass() {
    if (this.autoNudging || this.config.stuck?.autoNudge === false) return;
    this.autoNudging = true;
    try {
      const grace = this.config.stuck?.graceMs ?? 60_000;
      for (const card of [...this.state.cards]) {
        const mark = card.stuck, now = this.clock().getTime();
        if (!mark || (mark.code !== 'job-died' && mark.code !== 'job-finished-idle')) continue;
        const entry = this.stuckCounter.entry(card.id);
        if (!entry || entry.mark.code !== mark.code || entry.nudgedAt !== undefined || now - entry.enteredAt < grace) continue;
        if (card.activity.state === 'turn' || card.closedAt || card.asleep || this.messageRoute(card) !== 'pane') continue;
        const tried = this.autoNudgeTried.get(card.id);
        if (tried !== undefined && now - tried < 120_000) continue;
        this.autoNudgeTried.set(card.id, now);
        const text = this.config.addon?.priority?.formatNudge?.({ code: mark.code, label: mark.label }) ?? nudgeLine(mark.code, mark.label);
        // text in its box, a dialog or a closed pane: the next pass tries again; the warning shows after the hold anyway
        try { await this.messageToSession(card.id, text); } catch (error) { if (!deliveryUncertain(error)) continue; }
        const at = this.clock().toISOString();
        await this.stuckCounter.nudge(card.id, mark.code, at, 'auto');
        this.decorateStuck();
        try { await appendFile(join(dirname(this.store.path), 'audit.log'), `${at} stuck auto-nudge ${card.id} ${mark.code}\n`, { mode: 0o600 }); } catch { console.error('auto nudge audit log failed'); }
      }
    } finally { this.autoNudging = false; }
  }
  private async activityStamp(files: string[]) {
    return (await Promise.all(files.map(path => stat(path).then(info => `${info.ino}:${info.size}:${info.mtimeMs}`, () => '-')))).join('|');
  }
  private countActivity() {
    const empty = () => ({ turn: 0, agents: 0, command: 0, background: 0 });
    const total = empty();
    const byBoard = Object.fromEntries(this.state.boards.map(board => [board.id, empty()]));
    for (const card of this.state.cards) {
      if (card.activity.state === 'none') continue;
      total[card.activity.state]++;
      if (byBoard[card.board]) byBoard[card.board][card.activity.state]++;
    }
    this.state.activityCounts = total;
    this.state.activityCountsByBoard = byBoard;
  }
  async nudgeStuck(id: string, code: unknown) {
    if (typeof code !== 'string' || !STUCK_CODES.includes(code as StuckCode)) throw new Error('invalid nudge');
    await this.stuckCounter.nudge(id, code as StuckCode, this.clock().toISOString(), 'owner');
    this.decorateStuck();
  }
  stuckHealth() { return this.stuckCounter.health(this.clock()); }
  /** A Forge owner interrupt, once until that turn has been observed to end. */
  async recordStopped(id: string) {
    const saved = this.store.cards[id];
    if (!saved || saved.stoppedLatched || this.card(id)?.activity.state !== 'turn') return;
    const at = this.clock().toISOString();
    saved.stoppedLatched = true;
    saved.stoppedNotices = [...(saved.stoppedNotices || []), { id: `stopped:${randomUUID()}`, k: 'notice' as const, kind: 'stopped' as const, by: 'owner' as const, at, text: 'Interrumpido' }].slice(-50);
    await this.store.save();
  }
  private dayOf(at: string) { return new Intl.DateTimeFormat('en-CA', { timeZone: this.config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at)); }
  // The screen decides "working": the agent's own working line near the bottom of its pane, whether or not it printed
  // anything lately (a long tool call keeps the line). A pane is read again only when tmux saw it change since the last
  // read, plus once a minute within the capture budget for the card text, so still panes cost nothing.
  private async readScreen(card: Card, pane: Pane, mayCapture: boolean): Promise<{ working: boolean; captured: boolean }> {
    const agent = card.agent ? this.config.agents[card.agent] : undefined;
    const hints = this.paneHints.get(card.id);
    const periodic = mayCapture && (!hints || Date.now() - hints.at >= 60000);
    if (!agent?.workingPattern) {
      if (periodic) await this.capture(card, pane);
      return { working: false, captured: periodic };
    }
    // tmux stamps activity in whole seconds: a read taken within that same second may predate a later change in it.
    const seen = this.screenSeen.get(card.id);
    if (seen && seen.activity === pane.activity && seen.at >= (pane.activity + 1) * 1000 && !periodic && !card.awaitingReply) return { working: seen.working, captured: false };
    const text = await this.capture(card, pane);
    const working = screenWork(text, agent?.workingPattern);
    this.screenSeen.set(card.id, { activity: pane.activity, at: Date.now(), working });
    return { working, captured: periodic };
  }
  private async capture(card: Card, pane: Pane) {
    try {
      const text = await paneText(this.config, pane.id);
      const screenText = text.replace(/\s+$/, '');
      if (screenText !== this.screens.get(card.id)?.text) this.screenVersion.set(card.id, (this.screenVersion.get(card.id) || 0) + 1);
      const hints = paneHints(text, card.agent);
      const working = !!card.agent && screenWork(text, this.config.agents[card.agent]?.workingPattern);
      this.paneHints.set(card.id, { at: Date.now(), ...hints, saidKey: hints.saidKey && !working ? `${hints.saidKey}:${this.screenVersion.get(card.id)}` : undefined });
      this.screens.set(card.id, { text: screenText, at: this.clock().toISOString() });
      return text;
    } catch { this.paneHints.set(card.id, { at: Date.now(), summary: '', contextPct: null }); return ''; }
  }
  private screenFile(id: string) { return join(dirname(this.store.path), 'screens', `${id.replace(/[^A-Za-z0-9_.-]/g, '_')}.txt`); }
  // The last screen the board saw stays readable after the session closes, so its card shows where it stopped.
  private async keepScreen(id: string) {
    const screen = this.screens.get(id); if (!screen) return;
    try { await mkdir(dirname(this.screenFile(id)), { recursive: true, mode: 0o700 }); await writeFile(this.screenFile(id), JSON.stringify(screen), { mode: 0o600 }); } catch { console.error('keep screen failed'); }
  }
  async screen(id: string): Promise<{ text: string; at: string | null }> {
    if (!this.card(id)) throw new Error('card not found');
    const live = this.screens.get(id); if (live) return live;
    try { const saved = JSON.parse(await readFile(this.screenFile(id), 'utf8')); if (typeof saved.text === 'string' && typeof saved.at === 'string') return saved as { text: string; at: string }; } catch { /* no screen kept */ }
    return { text: '', at: null };
  }
  // Any open outside question of a session is that card's question, however old: the session still waits on it.
  private oldAsk(ask: { since: string }) { return this.clock().getTime() - Date.parse(ask.since) > (this.config.externalMaxAgeDays ?? 7) * 86400000; }
  private observeReply(card: Card, working: boolean, previousSaid?: string, replyCandidate = true) {
    if (!card.awaitingReply) return;
    if (!replyCandidate) return;
    if (isSubswitchHandoff(card.lastSaid)) return;
    if (card.replyKey?.startsWith('u:')) return; // a previous owner prompt is the preview, never the agent's reply
    const sentAt = card.thread?.filter(entry => entry.from === 'owner').at(-1)?.at;
    if (!sentAt) return;
    if (working) card.replyWorkSeen = true;
    // A pane can echo the owner's own line before the agent replies. That echo is not a session answer.
    const identityChanged = !!card.replyKey && !!card.replyBaselineKey && card.replyKey !== card.replyBaselineKey;
    const textChanged = card.replyBaselineHash ? replyHash(card.lastSaid) !== card.replyBaselineHash : card.lastSaid !== previousSaid;
    const echoKey = (value: string) => value.normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '');
    const echoed = !!card.replyEchoText && echoKey(card.replyEchoText).includes(echoKey(card.lastSaid.replace(/^ECHO:/, '')));
    const newReply = !!card.lastSaid && (identityChanged && (card.replyWorkSeen || card.replyKey?.startsWith('t:')) || textChanged) && !card.lastSaid.includes(ownerTag(this.config)) && !echoed;
    if (!working && newReply) {
      card.thread = [...(card.thread || []), { from: 'session' as const, text: card.lastSaid || '', at: this.clock().toISOString() }].slice(-20);
      card.awaitingReply = false; card.replyWorkSeen = false; card.replyEchoText = undefined; card.repliedAt = this.clock().toISOString();
    }
  }
  // Owner edits update the same object. Capture values before the probe and
  // audit write, including changes made earlier in this pass on a stale row.
  private cleanupGuard({ id, updatedAt, seenAt, pinned }: StoredCard) {
    return () => {
      const current = this.store.cards[id];
      return !current || current.deletedAt || current.held?.length || this.removedDuringRefresh.has(id) || this.changedDuringRefresh.has(id) ||
        current.updatedAt !== updatedAt || current.seenAt !== seenAt || current.pinned !== pinned;
    };
  }
  private async cleanupEmptyCards(cards: Card[]) {
    const mode = this.config.cleanup?.empty ?? 'log';
    if (mode === 'off') return false;
    let changed = false;
    const automated = new Set(Object.values(this.store.automations).map(item => item.session));
    for (let index = cards.length - 1; index >= 0; index--) {
      if ((cards.length - index) % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      const card = cards[index];
      const saved = this.store.cards[card.id];
      if (!saved || saved.deletedAt || this.removedDuringRefresh.has(card.id) || card.kind !== 'session') continue;
      const marker = `${card.id}\0${saved.sessionCreated || ''}\0${saved.goneSince || ''}`;
      if (this.emptyLogged.has(marker)) continue;
      const changedSince = this.cleanupGuard(saved);
      const decision = await emptyCardDecision(this.config, saved, this.store.cards, this.store.questions, this.store.answers, this.clock().getTime(), this.livePanes.has(card.id), automated.has(card.id));
      if (!decision.remove || changedSince()) continue;
      const action = mode === 'on' ? 'remove empty session' : 'would remove empty session';
      try {
        await appendFile(join(dirname(this.store.path), 'audit.log'), JSON.stringify({ at: this.clock().toISOString(), action, card: card.id, reason: decision.why }) + '\n', { mode: 0o600 });
      } catch { console.error('empty cleanup audit log failed'); continue; }
      if (changedSince()) continue;
      this.emptyLogged.add(marker);
      if (this.emptyLogged.size > 2048) this.emptyLogged.delete(this.emptyLogged.values().next().value!);
      if (mode !== 'on') continue;
      delete this.store.cards[card.id];
      for (const key of Object.keys(this.store.order)) this.store.order[key] = this.store.order[key].filter(id => id !== card.id);
      cards.splice(index, 1);
      changed = true;
    }
    return changed;
  }
  private async cleanupFinishedCards(cards: Card[]) {
    const mode = this.config.cleanup?.finished ?? 'log';
    if (mode === 'off') return false;
    const automated = new Set(Object.values(this.store.automations).map(item => item.session));
    let changed = false;
    let rows = 0;
    for (const card of cards) {
      if (++rows % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      const saved = this.store.cards[card.id];
      if (!saved || saved.deletedAt || this.removedDuringRefresh.has(card.id) || card.kind !== 'session') continue;
      const changedSince = this.cleanupGuard(saved);
      const decision = finishedCardDecision(this.config, card, saved, this.store.cards, this.store.questions, this.clock().getTime(), this.livePanes.has(card.id), automated.has(card.id));
      if (!decision.archive || changedSince()) continue;
      const marker = `finished\0${card.id}\0${saved.goneSince || ''}\0${saved.reopenedAt || ''}`;
      if (this.emptyLogged.has(marker)) continue;
      const at = this.clock().toISOString();
      const action = mode === 'on' ? 'archive finished session' : 'would archive finished session';
      try { await appendFile(join(dirname(this.store.path), 'audit.log'), JSON.stringify({ at, action, card: card.id, reason: decision.why }) + '\n', { mode: 0o600 }); }
      catch { console.error('finished cleanup audit log failed'); continue; }
      if (changedSince()) continue;
      this.emptyLogged.add(marker);
      if (this.emptyLogged.size > 2048) this.emptyLogged.delete(this.emptyLogged.values().next().value!);
      if (mode !== 'on') continue;
      const board = this.config.boards.find(item => item.id === card.board)!;
      this.store.cards[card.id] = { ...saved, closedAt: at };
      card.closedAt = at;
      card.column = column(board, 'archived');
      card.turn = 'rest'; card.dot = false; card.why = 'closed'; card.line = ''; card.since = at;
      changed = true;
    }
    return changed;
  }
  // An archived card can come back when new work or a question reaches it.
  private archive(card: Card) {
    const board = this.config.boards.find(item => item.id === card.board);
    if (card.kind !== 'session' || !board || board.routines || !board.groups.includes('archived')) return;
    if (card.closedAt) {
      if (this.questionsFor(card.id).length || card.workedAt && Date.parse(card.workedAt) > Date.parse(card.closedAt)) card.closedAt = null;
      return;
    }
  }
  private placeCard(card: Card, live: Pick<Facts, 'running' | 'screenWorking' | 'terminalWaiting' | 'goneAt' | 'goneNoticedAt'> & { workActive?: boolean }) {
    this.placedFacts.set(card.id, live);
    if (!live.running) card.background = 0;
    card.workActive = !!(live.workActive || live.screenWorking || card.agentState === 'busy');
    const board = this.config.boards.find(item => item.id === card.board)!;
    card.questions = this.questionsFor(card.id).map(q => this.publicQuestion(q));
    card.questionsOpen = card.questions.filter(openForOwner).length;
    // A historical needs result is not a new inbox item after the question closes.
    if (card.kind === 'routine' && card.lastStatus === 'needs' && !card.questionsOpen) {
      card.lastStatus = null;
      if (card.need === 'ask') { card.need = null; card.needReason = ''; }
    }
    const firstOpen = card.questions.find(openForOwner);
    const question = firstOpen ? { text: firstOpen.text, at: firstOpen.askedAt } : null;
    const oldest = card.questions.length ? card.questions.at(-1)!.askedAt : undefined;
    card.thread = (card.thread || []).filter(entry => !oldest || Date.parse(entry.at) >= Date.parse(oldest)).slice(-3);
    const routineAt = card.lastStatus === 'failed' || card.lastStatus === 'missed'
      ? card.history?.find(entry => entry.status === card.lastStatus)?.endedAt || card.lastRunAt
      : card.lastRunAt;
    const placed = place(card.kind, board, {
      ...live, now: this.clock().getTime(), archived: !!card.closedAt, question, workedAt: card.workedAt ?? card.activityAt ?? null, workObserved: !!card.workedAt,
      delivery: card.delivery ? { reason: card.delivery.reason, at: card.delivery.at } : null, seenAt: card.seenAt ?? null,
      lastSaid: card.lastSaid || card.summary || '', customer: card.customer,
      routine: card.kind === 'routine' ? { running: !!card.runningSince, status: card.lastStatus ?? null, today: !!routineAt && this.dayOf(routineAt) === this.day(), at: card.runningSince || routineAt || null, summary: card.lastSummary || card.needReason || '' } : null,
      note: card.kind === 'note' ? { title: card.title, createdAt: card.createdAt || card.updatedAt } : null,
    });
    card.turn = placed.turn; card.dot = placed.dot || !!this.store.cards[card.id]?.unreadReason; card.why = placed.why; card.line = placed.line; card.since = placed.since; card.column = column(board, placed.group);
    // A reply without an open question or delivery is conversation history, not an owner action.
  }
  private deriveCustomer(card: Card) {
    const board = this.config.boards.find(item => item.id === card.board);
    if (!board?.customers) return;
    const session = card.session || card.id;
    card.customer = this.customerStatuses[session] || Object.entries(this.customerStatuses).find(([key]) => this.resolveSession(key) === session)?.[1] || null;
    if (card.customer?.name) card.title = card.customer.name;
  }
  private orderKey(card: Card) { return `${card.board}:${card.column}`; }
  private orderCards(cards: Card[]) {
    let changed = false;
    const groups = new Map<string, Card[]>();
    for (const card of cards) { const key = this.orderKey(card); if (!groups.has(key)) groups.set(key, []); groups.get(key)!.push(card); }
    for (const [key, ids] of Object.entries(this.store.order)) {
      // Iteración 16: the thread list's own orders (`list:…`) keep a row while it is away (archived, then reopened)
      if (key.startsWith('list:')) continue;
      const members = new Set(groups.get(key)?.map(card => card.id));
      const kept = ids.filter(id => this.store.cards[id]?.deletedAt || members.has(id));
      if (kept.length !== ids.length) { if (kept.length) this.store.order[key] = kept; else delete this.store.order[key]; changed = true; }
    }
    const rank = (card: Card) => card.questionsOpen || card.why === 'question' ? 0 : card.why === 'finished' || card.why === 'done' ? 1 : 2;
    const compare = (a: Card, b: Card) => {
      if (this.config.boards.find(board => board.id === a.board)?.groups[a.column] === 'you') {
        const priority = rank(a) - rank(b); if (priority) return priority;
        return Date.parse(a.questions.at(-1)?.askedAt || a.since || a.updatedAt) - Date.parse(b.questions.at(-1)?.askedAt || b.since || b.updatedAt) || a.id.localeCompare(b.id);
      }
      const activity = (card: Card) => Date.parse(card.kind === 'note' ? card.updatedAt || card.createdAt || '' : card.since || card.activityAt || card.updatedAt) || 0;
      return activity(b) - activity(a) || a.id.localeCompare(b.id);
    };
    const result: Card[] = [];
    for (const board of this.config.boards) for (let index = 0; index < board.groups.length; index++) {
      const key = `${board.id}:${index}`, group = (groups.get(key) || []).sort(compare);
      const explicit = this.store.order[key] || [];
      const placed = new Set(explicit);
      const byId = new Map(group.map(card => [card.id, card]));
      result.push(...explicit.map(id => byId.get(id)).filter((card): card is Card => !!card), ...group.filter(card => !placed.has(card.id)));
    }
    return { cards: result, changed };
  }
  // ---------- Iteración 16: the owner's order of the thread list ----------
  private static PINNED = 'list:pinned';
  private listKey(list: string) { return list === 'pinned' ? BoardService.PINNED : `list:${list}`; }
  /** A thread the list shows in a list at all: not archived (archived rows keep their own time order). */
  private listed(card: Card) { return !card.closedAt && !archivedColumn(this.config, card); }
  private members(cards: Card[], list: string) {
    return cards.filter(card => this.listed(card) && (list === 'pinned' ? !!card.pinned : !card.pinned && card.board === list));
  }
  /**
   * Fijados in the owner's order (a pin he has not placed goes last) and every folder in Manual in his order: a row he
   * has not placed shows last, except one that starts working, which takes the top once and keeps it. Rows that leave a
   * list leave its saved order only when that order is written again.
   */
  private listsOf(cards: Card[]): { view: ListsView; changed: boolean } {
    let changed = false;
    const sequence = (list: string, members: Card[], top: (card: Card) => boolean) => {
      const key = this.listKey(list);
      const ids = new Set(members.map(card => card.id));
      const saved = (this.store.order[key] || []).filter(id => ids.has(id));
      const placed = new Set(saved);
      const rising = members.filter(card => !placed.has(card.id) && top(card)).map(card => card.id);
      if (rising.length) { this.store.order[key] = [...rising, ...(this.store.order[key] || [])]; changed = true; }
      const head = [...rising, ...saved];
      for (const id of rising) placed.add(id);
      return [...head, ...members.filter(card => !placed.has(card.id)).map(card => card.id)];
    };
    const pinned = sequence('pinned', this.members(cards, 'pinned'), () => false);
    const folders: ListsView['folders'] = {};
    for (const board of this.config.boards) {
      const manual = this.store.listModes[board.id] === 'manual';
      folders[board.id] = manual ? { mode: 'manual', ids: sequence(board.id, this.members(cards, board.id), card => card.turn === 'working') } : { mode: 'priority', ids: [] };
    }
    return { view: { pinned, folders }, changed };
  }
  /** The list a card shows in: Fijados while pinned, else its folder (its board). */
  private listOfCard(card: Card) { return card.pinned ? 'pinned' : card.board; }
  /**
   * Puts a thread at a place in a list (docs/ref-api.md, iteración 16): before or after another row of that list, or at
   * its top or bottom (the default). `list: "pinned"` pins it there; its folder's id unpins it there. A folder becomes
   * Manual; `shown` (that list's ids as the owner sees it) seeds its order the first time.
   */
  async placeInList(id: string, input: { list?: unknown; before?: unknown; after?: unknown; position?: unknown; shown?: unknown }) {
    await this.saveEdit(() => {
      const card = this.card(id); if (!card) throw new Error('card not found');
      const anchors = [input.before, input.after, input.position].filter(value => value !== undefined && value !== null);
      if (anchors.length > 1) throw new Error('invalid place');
      if (input.position !== undefined && input.position !== null && input.position !== 'top' && input.position !== 'bottom') throw new Error('invalid place');
      for (const value of [input.before, input.after, input.list]) if (value !== undefined && value !== null && typeof value !== 'string') throw new Error('invalid place');
      if (input.shown !== undefined && (!Array.isArray(input.shown) || input.shown.length > 2000 || !input.shown.every(value => typeof value === 'string'))) throw new Error('invalid place');
      if (!this.listed(card)) throw new Error('cannot place an archived card');
      const list = (input.list as string | undefined) ?? this.listOfCard(card);
      if (list !== 'pinned' && list !== card.board) throw new Error(this.config.boards.some(board => board.id === list) ? 'different folder' : 'invalid place');
      const pinned = list === 'pinned';
      const next = { ...card, pinned } as Card;
      const members = this.members(this.state.cards.map(other => other.id === id ? next : other), list);
      const current = list === 'pinned' ? this.state.lists?.pinned ?? [] : this.state.lists?.folders[list]?.mode === 'manual' ? this.state.lists.folders[list].ids : [];
      const ids = new Set(members.map(other => other.id));
      const seed = Array.isArray(input.shown) && (list === 'pinned' || this.store.listModes[list] !== 'manual') ? (input.shown as string[]) : current;
      const base = [...new Set(seed.filter(other => ids.has(other)))];
      const seeded = new Set(base);
      for (const other of members) if (!seeded.has(other.id)) base.push(other.id);
      const order = base.filter(other => other !== id);
      const anchor = (input.before ?? input.after) as string | undefined;
      if (anchor !== undefined && anchor !== null && !order.includes(anchor)) throw new Error(anchor === id ? 'invalid place' : 'different folder');
      const at = input.before ? order.indexOf(input.before as string) : input.after ? order.indexOf(input.after as string) + 1 : input.position === 'top' ? 0 : order.length;
      order.splice(at, 0, id);
      const fields = !!card.pinned === pinned ? {} : { pinned, updatedAt: this.clock().toISOString() };
      return {
        order: {
          ...this.withHiddenSlots(this.listKey(list), order),
          ...(!pinned && card.pinned ? { [BoardService.PINNED]: (this.store.order[BoardService.PINNED] || []).filter(other => other !== id) } : {}),
        },
        mode: pinned ? undefined : { list, manual: true },
        card: { id, fields },
        publish: () => this.publishRow({ ...this.card(id)!, ...fields }),
      };
    });
    return this.card(id)!;
  }
  /** A folder's sort mode: Prioridad (Forge's rule) or Manual (the owner's order, seeded with `shown`). */
  async setListMode(list: string, mode: unknown, shown?: unknown) {
    if (list === 'pinned') throw new Error('invalid mode');
    if (!this.config.boards.some(board => board.id === list)) throw new Error('list not found');
    if (mode !== 'priority' && mode !== 'manual') throw new Error('invalid mode');
    if (shown !== undefined && (!Array.isArray(shown) || shown.length > 2000 || !shown.every(value => typeof value === 'string'))) throw new Error('invalid mode');
    const ids = new Set(this.members(this.state.cards, list).map(card => card.id));
    const seed = [...new Set(((shown as string[] | undefined) ?? []).filter(id => ids.has(id)))];
    await this.saveEdit(() => ({
      mode: { list, manual: mode === 'manual' },
      order: mode === 'priority' ? this.withHiddenSlots(this.listKey(list), [])
        : this.store.listModes[list] !== 'manual' || shown ? this.withHiddenSlots(this.listKey(list), seed) : undefined,
    }));
    this.publishSingleCardMutation(this.state.cards); return this.state.lists!;
  }
  private withHiddenSlots(key: string, ids: string[]) {
    // A reorder only sees visible rows. Leave hidden slots where they were.
    (this.store.order[key] || []).forEach((id, index) => {
      if (this.store.cards[id]?.deletedAt && !ids.includes(id)) ids.splice(index, 0, id);
    });
    return { [key]: ids };
  }
  async order(id: string, before: unknown) {
    await this.saveEdit(() => {
      const card = this.card(id); if (!card) throw new Error('card not found');
      if (before !== null && typeof before !== 'string') throw new Error('invalid before');
      const same = this.state.cards.filter(other => other.board === card.board && other.column === card.column);
      if (before !== null && !same.some(other => other.id === before)) throw new Error('different column');
      if (before === id) return;
      const ids = same.map(other => other.id).filter(other => other !== id);
      ids.splice(before === null ? ids.length : ids.indexOf(before), 0, id);
      return { order: this.withHiddenSlots(this.orderKey(card), ids), publish: () => this.publishRow(this.card(id)!, true) };
    });
    return this.card(id)!;
  }
  next(after: string | null) {
    const ordered = this.state.inbox.filter(item => item.cardId && !item.old).map(item => item.cardId!);
    const index = after === null ? -1 : ordered.indexOf(after);
    if (after !== null && index < 0) {
      const followers = this.followers.get(after);
      if (!followers) throw new Error('card not found');
      return { cardId: followers.find(id => ordered.includes(id)) || null };
    }
    return { cardId: ordered[index + 1] || null };
  }
  /**
   * Who waits for an open question's answer and since when: the customer of a customer card while their last message is
   * unanswered (since then), the card that gave the work it is about (`for`), else the asking session, blocked unless it
   * is still working. A customer whose last message we already answered waits for nothing: the session waits on the owner.
   */
  private questionWaits(card: Card, q: Question, cards: Card[]): QuestionWaits {
    const customer = this.config.boards.find(board => board.id === card.board)?.customers ? card.customer : null;
    if (customer?.lastFrom === 'customer') return { who: 'customer', name: customer.name || card.title, since: customer.waitingSince || customer.lastAt, blocked: true, rank: 0 };
    const forId = this.store.questions[q.id]?.for;
    const giver = forId && forId !== card.id ? cards.find(item => item.id === forId) : undefined;
    if (giver) return { who: 'card', name: giver.customer?.name || giver.title, since: q.askedAt, blocked: true, rank: 1 };
    const blocked = card.turn !== 'working';
    return { who: 'session', name: card.title, since: q.askedAt, blocked, rank: blocked ? 2 : 3 };
  }
  private makeInbox(cards: Card[]): { inbox: InboxItem[]; inboxQuestionOrder: string[] } {
    const items: InboxItem[] = [];
    const later = questionPriority({}, this.clock());
    const level = { urgent: 0, important: 1, later: 3 };
    const weightedAmount = (q: Question) => this.amountForPriority(q);
    const group = (card: Card | undefined, id: string, label: string) => card?.customer?.name ? { key: `customer:${card.customer.name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()}`, label: card.customer.name } : { key: `card:${id}`, label };
    for (const card of cards) {
      if (card.kind === 'note') continue;
      // A folder may have been removed since the last full board pass.
      const board = this.config.boards.find(item => item.id === card.board);
      if (!board) continue;
      const inYou = card.column === column(board, 'you');
      const questions = card.questions.slice();
      for (const q of questions) q.priority = questionPriority(q, this.clock());
      // Inside one card the newest equally ranked question shows first (owner's rule 2026-10-17); between items the
      // longest-waiting one ranks first (`orderInbox`, 2026-12-01 GO).
      questions.sort((x, y) => Number(openForOwner(y)) - Number(openForOwner(x)) || level[x.priority.level] - level[y.priority.level] || (x.due ? Date.parse(x.due) : Infinity) - (y.due ? Date.parse(y.due) : Infinity) || weightedAmount(y) - weightedAmount(x) || Date.parse(y.askedAt) - Date.parse(x.askedAt) || x.id.localeCompare(y.id));
      const questionSignal = questions.some(openForOwner) || !questions.length && inYou && card.why === 'question';
      const repliedSignal = questions.some(q => q.answerPending);
      if (card.closedAt || !questionSignal && !repliedSignal && !(inYou && ['finished', 'done'].includes(card.why || ''))) continue;
      const priority = questionSignal ? 'decision' : 'notice';
      const since = questions.length ? new Date(Math.min(...questions.map(q => Date.parse(q.askedAt)))).toISOString() : card.since || card.updatedAt;
      const pageQuestion = questions.find(q => q.page?.url && q.page.state !== 'expired');
      items.push({ id: `c:${card.id}`, cardId: card.id, title: name(card), priority, computedPriority: later, group: group(card, card.id, name(card)), why: questionSignal ? 'question' : repliedSignal ? 'replied' : card.why, line: questions.some(openForOwner) ? questions[0].text : card.line, questions, thread: card.thread, awaitingReply: card.awaitingReply, since, ...(card.why === 'finished' && card.delivery?.result ? { url: card.delivery.result } : pageQuestion?.page?.url ? { url: pageQuestion.page.url } : card.kind === 'routine' && card.resultUrl ? { url: card.resultUrl } : {}) });
    }
    for (const q of Object.values(this.store.questions)) if (!q.closedAt && !this.store.cards[this.questionCard(q.id) || q.session]?.deletedAt && !this.store.tombstones[q.cardId || q.session] && !cards.some(card => card.id === this.questionCard(q.id))) {
      const question = { ...this.publicQuestion(q), waits: { who: 'session' as const, name: q.label || q.session, since: q.askedAt, blocked: true, rank: 2 as const } };
      question.priority = questionPriority(question, this.clock());
      items.push({ id: q.id, cardId: null, title: q.label || q.session, priority: openForOwner(q) ? 'decision' : 'notice', computedPriority: question.priority, group: group(undefined, q.cardId || q.session, q.label || q.session), why: openForOwner(q) ? 'question' : 'replied', line: question.text, questions: [question], thread: [], awaitingReply: false, since: q.askedAt, ...(question.page?.url ? { url: question.page.url } : {}) });
    }
    return this.orderInbox(items);
  }
  private amountForPriority(q: Question) { return q.amount ? q.amount.value * (this.config.priorityCurrencyWeights?.[q.amount.currency] ?? 1) : 0; }
  /**
   * Para ti's one order, at two grains: the items (Todas, each at its most important question's place) and every open
   * decision question across them (Una a una). The same comparison and the same owner's placements sort both.
   */
  private orderInbox(items: InboxItem[]): { inbox: InboxItem[]; inboxQuestionOrder: string[] } {
    type Row = { item: InboxItem; q?: Question };
    const level = { urgent: 0, important: 1, later: 3 };
    // what is being answered goes after everything; a notice goes between important and later
    const rank = ({ item, q }: Row) => q && !openForOwner(q) ? 4 : item.priority === 'decision' ? level[(q?.priority || item.computedPriority)?.level || 'later'] : 2;
    const dueAt = ({ q }: Row) => q?.due ? Date.parse(q.due) : Infinity;
    const amount = ({ q }: Row) => q ? this.amountForPriority(q) : 0;
    const waited = ({ q }: Row) => q?.waits?.who === 'customer' ? Date.parse(q.waits.since) : Infinity;
    const asked = ({ item, q }: Row) => Date.parse(q?.askedAt || item.since);
    const compare = (a: Row, b: Row) => rank(a) - rank(b) || dueAt(a) - dueAt(b) || amount(b) - amount(a) || waited(a) - waited(b) || asked(a) - asked(b) || a.item.id.localeCompare(b.item.id) || (a.q?.id || '').localeCompare(b.q?.id || '');
    const rowsOf = (item: InboxItem): Row[] => item.priority === 'decision' && item.questions.length ? item.questions.map(q => ({ item, q })) : [{ item }];
    const perItem = items.map((item): Row => ({ item, q: item.questions.filter(openForOwner).map(q => ({ item, q })).sort(compare)[0]?.q }));
    for (const { item, q } of perItem) if (item.priority === 'decision') item.computedPriority = q?.priority || item.computedPriority;
    // a card's equally ranked questions take that card's places in the card's own order (the newest first)
    const taken = new Map<InboxItem, number>();
    const perQuestion = items.flatMap(rowsOf).sort(compare).map((row): Row => {
      if (!row.q) return row;
      const at = taken.get(row.item) || 0;
      taken.set(row.item, at + 1);
      return { item: row.item, q: row.item.questions[at] };
    });
    const placements = this.inboxPlacements(items);
    return {
      inbox: this.placeRows(perItem.sort(compare), placements).map(row => row.item),
      inboxQuestionOrder: this.placeRows(perQuestion, placements).filter(row => row.item.priority === 'decision').map(row => row.q?.id || row.item.id),
    };
  }
  // The owner's own placements. At the top or the bottom they stay there, whatever is asked later; in the middle an item
  // keeps the neighbour it was put above. A placement lasts as long as what he placed: a later question on the same
  // card starts again from its computed place.
  private inboxPlacements(items: InboxItem[]) {
    const anchors = this.store.order['list:inbox:anchors'] || [];
    const placedAt = new Map((this.store.order['list:inbox:at'] || []).map(entry => [entry.slice(0, entry.lastIndexOf('@')), Date.parse(entry.slice(entry.lastIndexOf('@') + 1))]));
    const placed = new Set((this.store.order['list:inbox'] || []).filter(id => {
      const item = items.find(row => row.id === id), at = placedAt.get(id);
      return item && anchors.includes(id) && at !== undefined && (item.questions.length ? item.questions.some(q => Date.parse(q.askedAt) <= at) : Date.parse(item.since) <= at);
    }));
    for (const item of items) if (placed.has(item.id)) item.placed = true;
    return { anchors, placed };
  }
  /** Sorted rows (one or several per item) with the owner's moves: all the rows of a moved item go together to its place. */
  private placeRows<Row extends { item: InboxItem }>(rows: Row[], { anchors, placed }: { anchors: string[]; placed: Set<string> }): Row[] {
    // The older Para ti drag used the card column's manual order. Keep those moves authoritative as well.
    for (const [key, ids] of Object.entries(this.store.order)) {
      if (key.startsWith('list:')) continue;
      const together = ids.flatMap(id => rows.filter(row => row.item.cardId === id));
      if (new Set(together.map(row => row.item)).size < 2) continue;
      const at = Math.min(...together.map(row => rows.indexOf(row)));
      for (const row of together) rows.splice(rows.indexOf(row), 1);
      rows.splice(at, 0, ...together);
    }
    if (!placed.size) return rows;
    const moved = new Set(this.store.order['list:inbox'] || []);
    const open = anchors.map((id, index) => moved.has(id) ? -1 : index).filter(index => index >= 0);
    const top: Row[] = [], bottom: Row[] = [], middle = rows.filter(row => !placed.has(row.item.id));
    for (let index = anchors.length - 1; index >= 0; index--) {
      if (!placed.has(anchors[index])) continue;
      const own = rows.filter(row => row.item.id === anchors[index]);
      if (!open.length || index < open[0]) top.unshift(...own);
      else if (index > open[open.length - 1]) bottom.unshift(...own);
      else {
        // above its nearest neighbour below that is still there (else at the end of the computed ones)
        const below = anchors.slice(index + 1).map(id => middle.findIndex(row => row.item.id === id)).find(at => at >= 0);
        middle.splice(below ?? middle.length, 0, ...own);
      }
    }
    return [...top, ...middle, ...bottom];
  }
  async placeInbox(input: { id?: unknown; ids?: unknown; before?: unknown; after?: unknown; position?: unknown; shown?: unknown }) {
    // `ids`: a folded group moves as one block, in the order given
    const moved = input.ids === undefined ? [input.id] : input.ids;
    const current = this.publicState().inbox;
    if (!Array.isArray(moved) || !moved.length || new Set(moved).size !== moved.length || !moved.every(id => typeof id === 'string' && current.some(item => item.id === id))) throw new Error('inbox item not found');
    if (input.shown !== undefined && (!Array.isArray(input.shown) || input.shown.length > 2000 || !input.shown.every(value => typeof value === 'string'))) throw new Error('invalid shown');
    if ([input.before, input.after, input.position].filter(value => value !== undefined).length > 1 || input.position !== undefined && !['top', 'bottom', 'auto'].includes(input.position as string)) throw new Error('invalid place');
    const ids = new Set(current.map(item => item.id));
    const shown = input.shown as string[] | undefined;
    const base = [...new Set((shown || current.map(item => item.id)).filter(other => ids.has(other)))];
    for (const other of current) if (!base.includes(other.id)) base.push(other.id);
    const order = base.filter(other => !moved.includes(other));
    const anchor = input.before ?? input.after;
    if (anchor !== undefined && (typeof anchor !== 'string' || !order.includes(anchor))) throw new Error('inbox anchor not found');
    const at = input.before ? order.indexOf(input.before as string) : input.after ? order.indexOf(input.after as string) + 1 : input.position === 'bottom' ? order.length : 0;
    order.splice(at, 0, ...moved as string[]);
    // Keep only the moved items as overrides (`auto` takes theirs away). Other rows continue following computed priority.
    const auto = input.position === 'auto', now = this.clock().toISOString();
    const kept = (key: string, idOf: (entry: string) => string) => (this.store.order[key] || []).filter(entry => !moved.includes(idOf(entry)) && ids.has(idOf(entry)));
    await this.saveEdit(() => ({ order: {
      'list:inbox': [...kept('list:inbox', entry => entry), ...(auto ? [] : moved as string[])],
      'list:inbox:at': [...kept('list:inbox:at', entry => entry.slice(0, entry.lastIndexOf('@'))), ...(auto ? [] : (moved as string[]).map(id => `${id}@${now}`))],
      'list:inbox:anchors': auto ? kept('list:inbox:anchors', entry => entry) : order,
    } }));
    this.state = { ...this.state, ...this.makeInbox(this.state.cards) }; this.publish();
    const { inbox, inboxQuestionOrder } = this.publicState();
    return { inbox, inboxQuestionOrder };
  }
  // NEW MACHINERY, counter only (owner's GO 2026-10-17): every 5 min the board checks what it shows against facts it
  // reads again on its own, writes each difference to audit.log and never moves a card. Delete it if it counts 0 for
  // 14 days.
  auditReport: { checkedAt: string | null; mismatches: { cardId: string; expected: string; actual: string; detail: string }[]; counted: { at: number; count: number }[] } = { checkedAt: null, mismatches: [], counted: [] };
  async audit() {
    const now = this.clock().getTime();
    const inspect = async () => {
      const found: { cardId: string; expected: string; actual: string; detail: string }[] = [];
      for (const card of this.state.cards) {
        const pane = this.pane(card.id); const agent = card.agent ? this.config.agents[card.agent] : undefined;
        if (!pane) continue;
        let text = ''; try { text = await paneText(this.config, pane.id); } catch { continue; }
        const liveAgent = card.agentState !== 'gone' && card.agentState !== null;
        const working = liveAgent && !!agent?.workingPattern && screenWork(text, agent.workingPattern);
        const running = liveAgent && card.agent === 'claude' && parseClaudeScreen(text).screen.kind === 'running';
        const worked = card.workedAt ?? card.activityAt; const still = worked ? now - Date.parse(worked) : Infinity;
        const group = this.config.boards.find(board => board.id === card.board)?.groups[card.column];
        const display = `activity=${card.activity.state} column=${group || 'none'} turn=${card.turn} dot=${card.dot}`;
        if ((working || running) && card.activity.state !== 'turn') found.push({ cardId: card.id, expected: 'turn', actual: card.activity.state, detail: `the screen shows the agent working; ${display}` });
        if (card.activity.state === 'turn' && card.turn !== 'working' && !card.closedAt) found.push({ cardId: card.id, expected: 'working placement', actual: card.turn, detail: `the activity indicator shows a turn; ${display}` });
        if (card.turn === 'working' && group !== 'working') found.push({ cardId: card.id, expected: 'working column', actual: group || 'none', detail: `the card placement and column differ; ${display}` });
        if (agent?.workingPattern && !working && !running && card.activity.state === 'turn' && still > 60000 && !(card.agent === 'claude' && card.agentState === 'busy')) found.push({ cardId: card.id, expected: 'none or task', actual: 'turn', detail: `the screen has been still for ${Math.round(still / 60000)} min; ${display}` });
      }
      for (const q of Object.values(this.store.questions)) {
        if (q.closedAt || !openForOwner(q) || this.oldAsk({ since: q.askedAt })) continue;
        const card = this.state.cards.find(item => item.id === q.cardId || item.id === this.resolveSession(q.session));
        if (card && !card.dot && card.turn !== 'working') found.push({ cardId: card.id, expected: 'dot', actual: 'no dot', detail: `pending question ${q.id}` });
      }
      for (const session of this.customerMembers) {
        if (this.store.cards[session]?.deletedAt || this.hiddenSessions.has(session) || this.store.tombstones[session] || this.config.routines?.some(routine => routine.session === session)) continue;
        const card = this.state.cards.find(item => item.id === session);
        if (!this.config.boards.find(board => board.id === card?.board)?.customers) found.push({ cardId: session, expected: this.config.boards.find(board => board.customers)?.name || 'customer board', actual: card?.board || 'no card', detail: 'registry session' });
      }
      for (const pane of await panes(this.config).catch(() => [])) {
        const id = this.cardForSession(pane.session);
        if (this.reservedSession(pane.session)) {
          if (!this.state.others.some(other => other.session === pane.session)) found.push({ cardId: pane.session, expected: 'other session', actual: 'none', detail: 'reserved name' });
          continue;
        }
        const deleted = this.store.tombstones[pane.session];
        if (deleted?.sessionId === pane.sessionId && deleted.sessionCreated === pane.sessionCreated && deleted.panePid === pane.pid) continue;
        if (!this.hiddenSessions.has(pane.session) && !this.state.cards.some(card => card.id === id) && !this.state.others.some(other => other.session === pane.session)) found.push({ cardId: pane.session, expected: 'a card or other session', actual: 'none', detail: 'live tmux session' });
      }
      return [...new Map(found.map(item => [`${item.cardId}:${item.expected}`, item])).values()];
    };
    const first = await inspect();
    if (first.length) await this.refresh();
    const confirmed = first.length ? await inspect() : [];
    const keys = new Set(first.map(item => `${item.cardId}:${item.expected}`));
    const unique = confirmed.filter(item => keys.has(`${item.cardId}:${item.expected}`));
    this.auditReport = { checkedAt: new Date(now).toISOString(), mismatches: unique, counted: [...this.auditReport.counted.filter(item => now - item.at < 86400000), { at: now, count: unique.length }] };
    if (unique.length) {
      const lines = unique.map(item => `${new Date(now).toISOString()} ${item.cardId} expected=${item.expected} actual=${item.actual} ${item.detail}`).join('\n') + '\n';
      try { await writeFile(join(dirname(this.store.path), 'audit.log'), lines, { flag: 'a', mode: 0o600 }); } catch { console.error('audit log failed'); }
    }
    return this.auditReport;
  }
  private recheckRunning = false;
  private async staleRecheckPass() {
    if (this.recheckRunning || this.config.staleRecheck?.mode === 'off') return;
    this.recheckRunning = true;
    try {
      const now = this.clock().getTime(), days = this.config.staleRecheck?.days ?? 5, gap = days * 86_400_000;
      const mode = this.config.staleRecheck?.mode ?? 'live';
      let changed = false;
      for (const event of this.store.recheckEvents.filter(item => !item.outcome && item.mode === 'live')) {
        const q = this.store.questions[event.questionId];
        const reask = Object.values(this.store.questions).find(other => other.id !== event.questionId && other.session === q?.session && Date.parse(other.askedAt) > Date.parse(event.at) && Date.parse(other.askedAt) <= Date.parse(event.at) + 86_400_000);
        if (reask) event.outcome = 'reasked';
        else if (q?.closedAt && Date.parse(q.closedAt) >= Date.parse(event.at)) event.outcome = q.closeReason === 'answered' || q.closedBy === 'owner' ? 'answered' : q.closedBy === 'session' || q.closedBy === 'outside' ? 'session_closed' : 'no_action';
        else if (now - Date.parse(event.at) >= 86_400_000) event.outcome = 'no_action';
        if (event.outcome) changed = true;
      }
      // Paced: at most `perHour` live deliveries in any rolling hour, oldest question first, so a backlog never wakes a
      // crowd of sessions at once (2026-09-27: a broadcast woke 26 sleeping sessions).
      const perHour = this.config.staleRecheck?.perHour ?? 4;
      let budget = perHour - this.store.recheckEvents.filter(item => item.mode === 'live' && now - Date.parse(item.at) < 3_600_000).length;
      for (const q of Object.values(this.store.questions).sort((x, y) => Date.parse(x.askedAt) - Date.parse(y.askedAt))) {
        if (mode === 'live' && budget <= 0) break;
        if (q.closedAt || q.pendingAnswer || !Number.isFinite(Date.parse(q.askedAt))) continue;
        if (now - Date.parse(q.askedAt) < gap && (!q.due || Date.parse(q.due) >= now) && !this.oldAsk({ since: q.askedAt })) continue;
        if (q.recheckedAt && now - Date.parse(q.recheckedAt) < gap) continue;
        if (mode === 'shadow' && this.store.recheckEvents.some(item => item.questionId === q.id && item.mode === 'shadow' && now - Date.parse(item.at) < gap)) continue;
        const label = (q.label || pageAsk(q.text).text.split('\n')[0]).replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120);
        const facts = { id: q.id, daysOpen: Math.floor((now - Date.parse(q.askedAt)) / 86_400_000), due: q.due, label };
        const line = this.config.addon?.priority?.formatStale?.(facts) ?? `[STALE-QUESTION] id=${facts.id} open=${facts.daysOpen}d due=${facts.due || '—'} title=${facts.label}`;
        const cardId = q.cardId || this.cardForSession(this.resolveSession(q.session));
        const checkedAt = this.clock().toISOString();
        if (mode === 'live') {
          try { if (this.card(cardId)) await this.messageToSession(cardId, line); else if (this.livePanes.get(q.session)) await this.sendToUnboundPane(this.livePanes.get(q.session)!, line); else continue; }
          catch (error) { if (!deliveryUncertain(error)) continue; }
          q.recheckedAt = checkedAt; budget--;
        }
        this.store.recheckEvents.push({ questionId: q.id, at: checkedAt, mode });
        await this.store.save();
        try { await appendFile(join(dirname(this.store.path), 'audit.log'), `${checkedAt} stale recheck ${mode} ${q.id} ${q.session}\n`, { mode: 0o600 }); } catch { console.error('stale recheck audit log failed'); }
      }
      if (changed) await this.store.save();
    } finally { this.recheckRunning = false; }
  }
  auditSummary() {
    const recheck = { delivered: 0, shadow: 0, sessionClosed: 0, answered: 0, reasked: 0, noAction: 0 };
    for (const item of this.store.recheckEvents) { if (item.mode === 'shadow') recheck.shadow++; else recheck.delivered++; if (item.outcome === 'session_closed') recheck.sessionClosed++; else if (item.outcome === 'answered') recheck.answered++; else if (item.outcome === 'reasked') recheck.reasked++; else if (item.outcome === 'no_action') recheck.noAction++; }
    return { checkedAt: this.auditReport.checkedAt, mismatches: this.auditReport.mismatches, counted24h: this.auditReport.counted.reduce((sum, item) => sum + item.count, 0), staleRecheck: recheck };
  }
  async seen(id: string) {
    const card = this.card(id); if (!card) throw new Error('card not found');
    // While work is in flight clear only an explicit dot. Advancing seenAt
    // could hide a stop arriving between the click and the next pass.
    const saved = this.store.cards[id];
    if (card.turn === 'working') {
      if (!saved?.unreadReason) return card;
      await this.editCard(id, { unreadReason: undefined });
      return this.publishRow({ ...this.card(id)!, dot: false, markedUnread: undefined });
    }
    const at = this.clock().toISOString();
    await this.editCard(id, { unreadReason: undefined, seenAt: at, repliedAt: undefined });
    const next = { ...this.card(id)!, seenAt: at, repliedAt: undefined, markedUnread: undefined };
    // The same live facts the last pass placed it with: only the owner's seen moment changed.
    const live = this.placedFacts.get(id);
    if (live && this.config.boards.some(board => board.id === next.board)) this.placeCard(next, live);
    else next.dot = false;
    return this.publishRow(next);
  }
  async unread(id: string) {
    await this.saveEdit(() => {
      if (!this.card(id)) throw new Error('card not found');
      return { card: { id, fields: { unreadReason: 'manual' } },
        publish: () => this.publishRow({ ...this.card(id)!, dot: true, markedUnread: true }) };
    });
    return this.card(id)!;
  }
  /** Despertar, `forge wake` for a customer, reopening: starts it and logs the wake (iteration 12, sleeper.jsonl). */
  async wake(id: string, reason = 'despertar') {
    const started = Date.now(), slept = !!this.store.cards[id]?.sleptAt;
    try {
      const card = await this.startWakeOnce(id); void this.logWake(id, reason, slept, started);
      // Nobody waits for this start to be ready, so its account choice is answered behind the reply.
      const pane = this.answersAccountChoice(id) && this.pane(id);
      if (pane) void passAccountChoice(this.config, pane.id).catch(() => {});
      return card;
    }
    catch (error) { void this.logWake(id, reason, slept, started, error); throw error; }
  }
  /** One start per card, whoever asks (Despertar, opening the thread, a message, `forge wake`). It answers when the
   * tmux pane exists, or a protocol worker accepted the resume; it never waits for a board pass. */
  private startWakeOnce(id: string, deferred?: DeferredContinuation): Promise<Card> {
    let running = this.wakeStarts.get(id);
    if (!running) { running = this.startWake(id, deferred).finally(() => this.wakeStarts.delete(id)); this.wakeStarts.set(id, running); }
    return running;
  }
  private async showWoken(id: string, name: string): Promise<Card> {
    const pane = (await panes(this.config)).find(item => item.session === name && !item.dead);
    if (!pane) throw new Error('agent did not start');
    this.paneByCard.set(id, pane); this.livePanes.set(name, pane);
    const card = this.card(id)!;
    const next: Card = { ...card, session: name, sessionId: pane.sessionId, sessionCreated: pane.sessionCreated, closedAt: null, asleep: false, canWake: false, canMessage: false, agentState: null };
    this.state = { ...this.state, cards: this.state.cards.map(item => item.id === id ? next : item) }; this.publish();
    void this.refresh().catch(() => console.error('board refresh failed'));
    return next;
  }
  newSessionDefaults(name: string, args: { agent?: unknown; model?: unknown } = {}) {
    const folder = boardFor(this.config, name, this.customerMembers);
    const { agents } = this.config;
    const program = folder === homeBoard(this.config) && !folder.customers && !folder.routines;
    const explicit = typeof args.model === 'string' ? args.model : undefined;
    const owner = explicit && Object.keys(agents).find(id => agents[id].models.includes(explicit));
    const programModel = 'gpt-6.3-astra';
    const agent = typeof args.agent === 'string' ? args.agent : owner || (agents.claude ? 'claude' : Object.keys(agents)[0]);
    const models = agents[agent]?.models;
    if (!models?.length) throw new Error('invalid session options');
    const preferred = agent === 'codex' && program ? programModel
      : agent === 'claude' && folder.customers ? 'claude-sonnet-5-6'
      : agent === 'claude' && !args.agent ? 'claude-opus-5-6' : undefined;
    return { folder, agent, model: explicit ?? (preferred && models.includes(preferred) ? preferred : models[0]) };
  }
  /** A browser start shows its card as soon as tmux has the pane, while the CLI starts and takes the first prompt. */
  async showStartingSession(name: string, kind: string, model: string, account: string | null): Promise<Card> {
    const pane = (await panes(this.config)).find(item => item.session === name && !item.dead);
    if (!pane) throw new Error('agent did not start');
    const folder = boardFor(this.config, name, this.customerMembers);
    const card: Card = { ...baseCard(name, 'session', folder, name), agent: kind, model, account, agentState: null, sessionId: pane.sessionId, sessionCreated: pane.sessionCreated, createdAt: this.clock().toISOString(), updatedAt: this.clock().toISOString() };
    await this.store.set(card);
    this.paneByCard.set(name, pane); this.livePanes.set(name, pane);
    this.state = { ...this.state, cards: [...this.state.cards.filter(item => item.id !== name), card] }; this.publish();
    return card;
  }
  async failStartedSession(id: string, error: unknown) {
    const card = this.card(id); if (!card) return;
    const message = error instanceof Error && /first message not delivered|agent startup blocked|agent did not start/.test(error.message) ? error.message : 'agent did not start';
    await this.store.set({ ...(this.store.cards[id] || card), need: 'stuck', needReason: message, updatedAt: this.clock().toISOString() });
    const next: Card = { ...card, session: null, agentState: 'gone', need: 'stuck', needReason: message, why: 'failed', line: message, turn: 'you', dot: true };
    const cards = this.state.cards.map(item => item.id === id ? next : item);
    this.state = { ...this.state, cards, ...this.makeInbox(cards.filter(item => this.config.boards.some(board => board.id === item.board))) }; this.publish();
  }
  /** A live protocol Claude worker, idle with nothing pending or queued, whose last turn failed with Claude's own
   * sign-in error: a message or a wake resumes it. Read from the worker itself, never from the board's last pass. */
  async protocolSignInLost(id: string) {
    const card = this.card(id);
    if (card?.transport !== 'protocol' || card.agent !== 'claude' || card.agentState === 'gone') return false;
    const status = await protocolStatus(this.store, id);
    if (!status || status.state !== 'idle' || status.stopped || status.pending || status.queued?.length || !signInLost(status.lastSaid)) return false;
    return await protocolLastTurnStatus(this.store, id) === 'failed';
  }
  /** The same kind of worker, whose last turn failed at its account's usage limit, while Forge can pick another one. */
  private async protocolAtLimit(id: string) {
    const card = this.card(id), home = this.store.cards[id]?.resumeHome;
    if (card?.transport !== 'protocol' || !card.agent || !home || card.agentState === 'gone') return false;
    const status = await protocolStatus(this.store, id);
    if (!status || status.state !== 'idle' || status.stopped || status.pending || status.queued?.length || status.limit?.agent !== card.agent) return false;
    if (await protocolLastTurnStatus(this.store, id) !== 'failed') return false;
    return await pickHome(this.config, card.agent, home) !== home;
  }
  /** The account cannot serve this worker any more: a message or a wake resumes it on another one. */
  async protocolAccountLost(id: string) { return await this.protocolSignInLost(id) || await this.protocolAtLimit(id); }
  private limitMoves = new Map<string, number>();
  /** Nobody has to notice the limit: the thread moves by itself and goes on with the turn that failed. */
  private leaveLimitedAccount(id: string) {
    const now = this.clock().getTime();
    if (now - (this.limitMoves.get(id) || 0) < 60000 || this.switchJobs.has(id)) return;
    this.limitMoves.set(id, now);
    void (async () => { if (await this.protocolAtLimit(id)) await this.wakeReady(id, ACCOUNT_MOVED); })()
      .catch(() => console.error(`account move of ${id} failed`));
  }
  async sleepProtocol(id: string) {
    const card = this.card(id), saved = this.store.cards[id];
    if (!card || card.transport !== 'protocol' || !saved) throw new Error('protocol session required');
    const status = await protocolStatus(this.store, id);
    if (status?.state === 'busy' || status?.state === 'waiting') throw new Error('agent working');
    const tasks = await protocolTasks(this.store, id).catch(() => ({ tasks: [] }));
    if (tasks.tasks.some(task => task.status === 'running')) throw new Error('agent working');
    await protocolRequest(this.store, id, { cmd: 'stop' });
    await this.store.set({ ...saved, sleptAt: this.clock().toISOString() });
    await this.refresh(); return this.card(id)!;
  }
  /** One line per wake in sleeper.jsonl: what woke it, whether the sleeper had put it to sleep, how long until it was
   * running (ready, for a wake that waits), and whether it worked. */
  private async logWake(card: string, reason: string, slept: boolean, started: number, error?: unknown) {
    const row = { at: this.clock().toISOString(), card, action: 'wake', reason: reason.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120), slept, ms: Date.now() - started, ok: !error, ...(error ? { error: error instanceof Error ? error.message : String(error) } : {}) };
    try { const file = join(dirname(this.store.path), 'sleeper.jsonl'); await mkdir(dirname(file), { recursive: true, mode: 0o700 }); await appendFile(file, JSON.stringify(row) + '\n', { mode: 0o600 }); }
    catch { console.error('sleeper log failed'); }
  }
  private async startWake(id: string, afterOwner?: DeferredContinuation): Promise<Card> {
    if (this.store.cards[id]?.restoredAt && this.reservedSession(id) && (await panes(this.config)).some(pane => pane.session === id)) {
      throw new Error(SESSION_CONFLICT);
    }
    await this.requireConversation(id);
    const deferred = this.store.cards[id]?.pendingWakeSwitch;
    if (deferred) {
      const original = this.store.cards[id];
      let restoreProtocolFiles: (() => Promise<void>) | undefined;
      await this.store.set({ ...original, pendingWakeSwitch: undefined });
      await this.refresh();
      try {
        if (original.agent !== deferred.agent || original.transport !== deferred.transport) {
          this.applyingWakeSwitch.add(id);
          try { return await this.switchHarness(id, deferred.agent, deferred.model, deferred.transport, deferred.effort); }
          finally { this.applyingWakeSwitch.delete(id); }
        }
        await this.store.set({ ...this.store.cards[id], model: deferred.model, ...(deferred.effort && deferred.transport === 'terminal' ? { pendingHarnessSetting: { effort: deferred.effort } } : {}) });
        if (deferred.transport === 'protocol') {
          const dir = protocolDir(this.store, id);
          const launchPath = join(dir, 'launch.json'), statePath = join(dir, 'state.json');
          const [launchRaw, stateRaw] = await Promise.all([readFile(launchPath, 'utf8'), readFile(statePath, 'utf8')]);
          restoreProtocolFiles = async () => { await Promise.all([writeFile(launchPath, launchRaw, { mode: 0o600 }), writeFile(statePath, stateRaw, { mode: 0o600 })]); };
          const launch = JSON.parse(launchRaw), workerState = JSON.parse(stateRaw);
          await Promise.all([
            writeFile(launchPath, JSON.stringify({ ...launch, model: deferred.model, ...(deferred.effort ? { effort: deferred.effort } : {}) }), { mode: 0o600 }),
            writeFile(statePath, JSON.stringify({ ...workerState, model: deferred.model, ...(deferred.effort ? { effort: deferred.effort } : {}) }), { mode: 0o600 }),
          ]);
        }
        await this.refresh();
        return await this.startWake(id, afterOwner);
      } catch (error) { await restoreProtocolFiles?.(); await this.store.set(original); await this.refresh(); throw error; }
    }
    const card = this.card(id); if (!card) throw new Error('card not found');
    if (card.transport === 'protocol') {
      const editState = async (change: (state: Record<string, unknown>) => Record<string, unknown>) => {
        const path = join(protocolDir(this.store, id), 'state.json');
        await writeFile(path, JSON.stringify(change(JSON.parse(await readFile(path, 'utf8')))), { mode: 0o600 });
      };
      // A worker whose account lost its sign-in or reached its limit answers every turn with that error: it is stopped and resumed like a
      // sleeping one, under the account Forge picks now.
      let continuation;
      if (card.agentState !== 'gone') {
        if (!(await this.protocolAccountLost(id))) throw new Error('session running');
        const signedOut = await this.protocolSignInLost(id);
        if (!signedOut) continuation = await protocolLastTurn(this.store, id);
        await protocolRequest(this.store, id, { cmd: 'stop' }); await waitProtocolStopped(this.store, id);
        // The resumed worker starts from state.json: it must not carry the old error as its own last answer.
        if (signedOut) await editState(state => ({ ...state, limit: undefined, lastSaid: '' }));
      }
      const saved = this.store.cards[id], from = saved?.resumeHome;
      let home = from && card.agent ? await pickHome(this.config, card.agent, from) : from;
      if (card.agent === 'codex' && from && home && home !== from) {
        const status = await protocolStatus(this.store, id);
        const nativePath = await copyCodexRollout(status?.nativePath, from, home);
        if (nativePath) await editState(state => ({ ...state, nativePath, limit: undefined })); else home = from;
      }
      if (card.agent === 'claude' && home !== from) await editState(state => ({ ...state, limit: undefined }));
      const resumed = await wakeProtocol(this.store, id, home);
      await this.protocolQueueStatus(id);
      const current = this.store.cards[id]; if (current) await this.store.set({ ...current, resumeHome: home, closedAt: null, goneSince: undefined, sleptAt: undefined, wokeAt: this.clock().toISOString() });
      if (home !== from && continuation?.status === 'failed') {
        // The replacement has a fresh receipt table. Continue the failed
        // delivery under its original token without replaying the input.
        const resume = () => protocolRequest(this.store, id, { cmd: 'send', text: ACCOUNT_MOVED, worker: resumed.worker,
          nativeId: resumed.nativeId, deliveryId: continuation.deliveryId });
        if (afterOwner) afterOwner.send = resume;
        else await resume();
      }
      const next: Card = { ...card, heldCount: current?.held?.length || undefined, session: card.session || id, agentState: null, asleep: false, canWake: false, closedAt: null };
      this.state = { ...this.state, cards: this.state.cards.map(item => item.id === id ? next : item) }; this.publish();
      void this.refresh().catch(() => console.error('board refresh failed'));
      return next;
    }
    const pane = card.session ? this.pane(id) : undefined;
    if (pane && card.agentState !== 'gone') throw new Error('session running');
    const board = this.config.boards.find(item => item.id === card.board)!;
    if (board.customers) {
      if (!this.config.hooks?.wakeCustomer) throw new Error('cannot wake');
      await runHook(this.config.hooks.wakeCustomer, [card.id], 180000);
      // The hook names the session; when it is not where the card expects it, the next pass finds it.
      return this.showWoken(id, card.session || id).catch(() => { void this.refresh().catch(() => console.error('board refresh failed')); return this.card(id)!; });
    } else {
      const saved = this.store.cards[id];
      // A routine's session resumes under the routine's session name (iteration 12).
      const routine = card.kind === 'routine' ? this.config.routines?.find(item => `routine-${item.id}` === id && item.session) : undefined;
      const kind = card.agent || (routine ? routine.agent ?? Object.keys(this.config.agents)[0] : undefined);
      const agent = kind ? this.config.agents[kind] : undefined;
      if (card.kind !== 'session' && !routine || !agent?.resume || !saved?.resumeId || !saved.resumeHome || !/^[\w-]+$/.test(saved.resumeId)) throw new Error('cannot wake');
      const home = kind === 'claude' ? await pickHome(this.config, kind, saved.resumeHome) : saved.resumeHome;
      const preferred = card.segments?.length ? card.model ?? routine?.model : routine?.model ?? card.model;
      const model = preferred && agent.models.includes(preferred) ? preferred : agent.models[0];
      const mode = kind === 'claude' && saved.permissionMode ? ` --permission-mode ${quote(saved.permissionMode)}` : kind === 'codex' && saved.permissionMode ? ` -a ${saved.permissionMode === 'bypassPermissions' ? 'never' : 'on-request'} -s ${saved.permissionMode === 'plan' ? 'read-only' : 'danger-full-access'}` : '';
      const bypass = kind === 'claude' && saved.permissionMode === 'bypassPermissions' ? 'CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1 ' : '';
      const command = `${bypass}${agent.resume.replaceAll('{id}', quote(saved.resumeId)).replaceAll('{model}', quote(model))}${mode}`;
      const cwd = saved.resumeCwd || expand(this.config.sessionCwd || '~');
      const name = routine ? routine.session! : card.id;
      // The program exited in a pane that is still open (a shell prompt): resume it there, as the owner would type it.
      // A pane kept open after its program exited (tmux remain-on-exit) takes no input: the program starts again in it.
      if (pane?.dead) await tmux(this.config, ['respawn-pane', '-t', pane.id, '-c', cwd, `exec env ${agent.homeEnv}=${quote(home)} ${command}`]);
      if (pane) {
        if (!pane.dead) {
          try { await launchAtShell(this.config, pane, `cd ${quote(cwd)} && exec env ${agent.homeEnv}=${quote(home)} ${command}`); }
          catch (error) {
            if ((error as Error).message !== 'screen blocked') throw error;
            throw new Error('session running');
          }
        }
        this.resume.set(id, { id: saved.resumeId, home, cwd });
        await this.store.set({ ...saved, resumeHome: home, closedAt: null, goneSince: undefined, sleptAt: undefined, wokeAt: this.clock().toISOString() });
        return this.showWoken(id, name);
      }
      // The new tmux session has a new identity; the card keeps its history and follows it. The old identity goes first:
      // a board pass that sees the new pane before this write would take it for another conversation and drop the card.
      // A restored thread must retain its reservation if external creation wins the race.
      if (!routine && !this.reservedSession(id)) await this.store.set({ ...saved, sessionId: undefined, sessionCreated: undefined, restoredAt: undefined });
      const marker: string[] = [];
      if (!routine && this.reservedSession(id)) {
        const token = randomUUID();
        this.store.restoredWakes[id] = { token, home };
        await this.store.save();
        marker.push('-e', 'FORGE_WAKE_TOKEN=' + token);
      }
      let created = '';
      try { created = await tmux(this.config, ['new-session', '-d', ...marker, '-P', '-F', '#{session_id}\t#{session_created}', '-s', name, '-c', cwd, `exec env ${agent.homeEnv}=${quote(home)} ${command}`]); }
      catch (error) {
        if (!/duplicate session|already exists/i.test(String(error))) throw new Error('agent did not start');
        throw new Error(this.reservedSession(id) ? SESSION_CONFLICT : 'session running');
      }
      this.resume.set(id, { id: saved.resumeId, home, cwd });
      // A routine card takes the new identity at once, so its open questions are not read as another conversation's.
      const [sessionId, sessionCreated] = created.trim().split('\t');
      delete this.store.restoredWakes[id];
      await this.store.set({ ...this.store.cards[id], resumeHome: home, restoredAt: undefined, sessionId: sessionId || undefined, sessionCreated: sessionCreated || undefined, closedAt: null, goneSince: undefined, sleptAt: undefined, wokeAt: this.clock().toISOString() });
    }
    return this.showWoken(id, card.kind === 'routine' ? this.config.routines?.find(item => `routine-${item.id}` === id)?.session || id : id);
  }
  async deliver(id: string, reason: unknown, result?: unknown) {
    const card = this.card(id); if (!card) throw new Error('card not found');
    if (card.kind === 'note') return this.closeNote(id, reason);
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 240 || /[\r\n\u2028\u2029]/.test(reason)) throw new Error('invalid reason');
    if (result !== undefined && (typeof result !== 'string' || !validManualLink(result))) throw new Error('invalid result');
    if (typeof result === 'string') await this.keepFile(result);
    const at = this.clock().toISOString();
    const previous = this.store.cards[id] || card;
    const pending = (previous.pending || []).filter(item => Date.parse(item.at) >= Date.parse(at));
    // who gave the work this delivery clears; a fix after a delivery goes to the same cards
    const cleared = [...new Set((previous.pending || []).filter(item => !pending.includes(item)).map(item => this.cardForSession(this.resolveSession(item.by))))];
    const asked = cleared.length ? cleared : previous.delivery?.for || [];
    const briefs = Object.fromEntries(Object.entries(previous.pendingBriefs || {}).filter(([noteId]) => pending.some(item => item.noteId === noteId)));
    const next = { ...previous, delivery: { reason, ...(result ? { result } : {}), at, ...(asked.length ? { for: asked } : {}) }, pending, pendingBriefs: briefs, ...(pending.length ? {} : { requestedBy: null }), updatedAt: at } as Card;
    if (result) addLink(next, this.linkTitle(result), result, at);
    await this.store.set(next); await this.refresh();
    if (previous.delivery?.reason !== reason || previous.delivery?.result !== result) for (const id of asked) this.tellRequester(card, id, reason, result);
    return this.card(id)!;
  }
  // Telling who asked is the system's end-of-work duty, not the finishing session's memory (docs/ref-api.md, Delivery).
  // It never fails or delays the delivery; a stopped routine or a requester with no way to receive a line is left alone.
  private tellRequester(card: Card, id: string, reason: string, result?: string) {
    const requester = id && id !== card.id ? this.card(id) : undefined;
    const route = requester && !requester.closedAt ? this.messageRoute(requester) : null;
    if (!route || route === 'routine') return;
    const line = `[FORGE] ${card.id} terminó lo que pediste: ${reason}${result ? ` Resultado: ${result}` : ''}`;
    void this.sendDoneNotice(randomUUID(), id, line);
  }
  private retryDoneNotices() {
    for (const [key, notice] of Object.entries(this.store.pendingDone)) {
      if (notice.nextAt <= this.clock().getTime()) void this.sendDoneNotice(key, notice.id, notice.line);
    }
  }
  private async sendDoneNotice(key: string, id: string, line: string) {
    const pending = this.store.pendingDone[key];
    const now = this.clock().getTime();
    // Older entries only recorded the next retry, one minute after refusal.
    const firstAt = pending ? pending.firstAt ??= pending.nextAt - 60_000 : now;
    const expires = firstAt + SEND_KEY_MS;
    if (pending) pending.nextAt = Math.min(now + 60_000, expires);
    try {
      const job = this.switchJobs.get(id);
      if (job && now < expires) await job.promise.catch(() => {});
      const requester = this.card(id);
      if (this.clock().getTime() >= expires) {
        if (this.store.pendingDone[key] !== pending) return;
        console.error(`done notice to ${id} expired`);
      } else if (requester && !requester.closedAt) await this.sendThreadMessage(id, line, key);
    } catch {
      if (this.store.pendingDone[key] !== pending) return;
      // Only a refusal before dispatch is safe to retry automatically.
      if (!this.store.sentWith(id + '\0' + key) && this.store.refusalReason(id, key) !== undefined) {
        this.store.pendingDone[key] = { id, line, firstAt, nextAt: Math.min(this.clock().getTime() + 60_000, expires) };
        await this.store.save().catch(() => console.error('done notice save failed'));
        return;
      }
      console.error(`done notice to ${id} failed`);
    }
    if (pending) {
      delete this.store.pendingDone[key];
      await this.store.save().catch(() => console.error('done notice save failed'));
    }
  }
  /** Every local file a card links to or delivered: its links, its result, its delivery and its runs' results. */
  private referencedFiles(card: Card | StoredCard) {
    const found = new Set<string>();
    const add = (value?: string) => { if (isLocalFile(value)) found.add(value); };
    for (const link of card.links || []) add(link.url);
    add(card.resultUrl); add(card.delivery?.result);
    for (const row of card.history || []) add(row.result);
    if (card.id.startsWith('routine-')) for (const run of this.store.automationRuns[card.id.slice('routine-'.length)] || []) add(run.result);
    return found;
  }
  /** A local file is copied when it is linked or delivered; a secret-shaped one is refused with the reason. */
  private async keepFile(value: string) {
    if (!isLocalFile(value)) return;
    const problem = await this.kept.keep(value);
    if (problem === 'secret') throw new Error(secretRefusal(value));
    if (problem) this.fileProblems.set(value, problem); else this.fileProblems.delete(value);
  }
  /** The files of a card that cannot be shown, and why: the board shows that instead of a link that fails. */
  private fileProblemsOf(card: Card | StoredCard): { fileProblems?: Record<string, FileProblem> } {
    const problems = [...this.referencedFiles(card)].flatMap(path => this.fileProblems.has(path) ? [[path, this.fileProblems.get(path)!] as const] : []);
    return problems.length ? { fileProblems: Object.fromEntries(problems) } : {};
  }
  /** Once a minute: copy every linked file not yet kept (so old links work too), note the ones that cannot be shown, and delete copies nothing links to. */
  private async filesPass() {
    if (this.filesPassing || this.clock().getTime() - this.filesPassAt < 60000) return;
    this.filesPassing = true; this.filesPassAt = this.clock().getTime();
    try {
      const referenced = new Set<string>();
      for (const card of Object.values(this.store.cards)) for (const path of this.referencedFiles(card)) referenced.add(path);
      let changed = false;
      for (const path of referenced) {
        const problem = await this.kept.hasCopy(path) ? null : await this.kept.keep(path);
        if ((this.fileProblems.get(path) ?? null) === problem) continue;
        if (problem) this.fileProblems.set(path, problem); else this.fileProblems.delete(path);
        changed = true;
      }
      for (const path of [...this.fileProblems.keys()]) if (!referenced.has(path)) this.fileProblems.delete(path);
      await this.kept.prune(referenced);
      if (changed) { this.state = { ...this.state, cards: this.state.cards.map(card => { const { fileProblems: _old, ...rest } = card; return { ...rest, ...this.fileProblemsOf(card) }; }) }; this.publish(); }
    } finally { this.filesPassing = false; }
  }
  /** What a card's file link opens: the live file, or Forge's copy once the file is gone. Only files the card links to. */
  async cardFile(id: string, path: string) {
    const card = this.store.cards[id] || this.card(id);
    if (this.store.cards[id]?.deletedAt || !card || !this.referencedFiles(card).has(path)) return null;
    const served = await this.kept.serve(path);
    if ('problem' in served) this.fileProblems.set(path, served.problem); else this.fileProblems.delete(path);
    return served;
  }
  async addCardLink(id: string, title: unknown, url: unknown) {
    const card = this.card(id); if (!card) throw new Error('card not found');
    if (typeof title !== 'string' || !title.trim() || title.length > 240 || typeof url !== 'string' || !validManualLink(url)) throw new Error('invalid link');
    await this.keepFile(url);
    const base = (this.store.cards[id] || card) as Card; const next = { ...base, links: [...(base.links || [])] }; addLink(next, title.trim(), url, this.clock().toISOString());
    await this.store.set(next);
    // A link changes only this card: show it now and let the full board pass (slow with many panes) follow.
    this.state = { ...this.state, cards: this.state.cards.map(item => item.id === id ? { ...item, links: next.links } : item) }; this.publish();
    void this.refresh().catch(() => console.error('board refresh failed'));
    return this.card(id)!;
  }
  /**
   * Iteration 13 (`forge card line --to <card> "<text>"`): one dated line on another card, saying who wrote it. It wakes
   * nothing, starts nothing and moves nothing: the card only shows it (the last 20).
   */
  async addCardLine(target: unknown, text: unknown, by: string) {
    const find = () => typeof target === 'string' && target ? this.card(target) || this.card(this.cardForSession(this.resolveSession(target))) || this.state.cards.find(card => card.session === target) : undefined;
    const card = find() || (typeof target === 'string' && target ? await this.refresh().then(find) : undefined);
    if (!card || card.kind === 'note') throw new Error('card not found');
    if (typeof text !== 'string' || !text.trim() || text.length > 500 || /[\r\n\u2028\u2029]/.test(text.trim())) throw new Error('invalid line');
    const base = (this.store.cards[card.id] || card) as Card;
    const lines = [...(base.lines || []), { by, text: text.trim(), at: this.clock().toISOString() }].slice(-20);
    await this.store.set({ ...base, lines });
    this.state = { ...this.state, cards: this.state.cards.map(item => item.id === card.id ? { ...item, lines } : item) }; this.publish();
    return { ...card, lines };
  }
  /** A board page is named by its question; any other link by linkTitle (docs/ref-api.md §5). */
  private linkTitle(url: string, fallback?: string) {
    const page = /(?:#\/pagina\/|\/pages\/)([\w-]+)/.exec(url)?.[1];
    const q = page ? Object.values(this.store.questions).find(item => (item.pageId || item.id) === page) : undefined;
    if (q) return (q.label || q.text.split('\n')[0]).slice(0, 120);
    return fallback ?? defaultLinkTitle(url);
  }
  private archivable(id: string) { const card = this.card(id); if (!card) throw new Error('card not found'); const board = this.config.boards.find(item => item.id === card.board)!; if (card.kind !== 'session' || board.customers || board.routines || !board.groups.includes('archived')) throw new Error('cannot archive'); return card; }
  private async stopSession(card: Card, keepPane = false) {
    if (card.transport === 'protocol') {
      const status = await protocolStatus(this.store, card.id);
      if (!status?.stopped) await protocolRequest(this.store, card.id, { cmd: 'stop' });
      return;
    }
    const pane = this.pane(card.id);
    if (!pane || !card.sessionId) return;
    const same = async () => (await panes(this.config)).find(item => item.session === (card.session || card.id) && item.sessionId === card.sessionId && item.sessionCreated === card.sessionCreated && item.pid === pane.pid);
    if (!await same()) throw new Error('stale session');
    if (keepPane) await tmux(this.config, ['set-window-option', '-t', pane.id, 'remain-on-exit', 'on']);
    if (card.agentState !== 'gone') {
      try {
        if (card.agent === 'codex') {
          const before = await new ConversationParity(this).switchInput(card.id);
          if (before.screen.screen.kind !== 'composer' || before.screen.draft) throw new Error('exit: screen blocked');
          await tmux(this.config, ['send-keys', '-t', pane.id, '-l', '/exit']);
          await new Promise(resolve => setTimeout(resolve, 150));
          await tmux(this.config, ['send-keys', '-t', pane.id, 'Escape']);
          const typed = parseCodexScreen(await paneScreen(this.config, pane.id));
          if (typed.screen.kind !== 'composer' || typed.draft !== '/exit') throw new Error('exit: screen blocked');
          await tmux(this.config, ['send-keys', '-t', pane.id, 'Enter']);
        } else await this.sendMessageToPane(card.id, '/exit', 0, false, false);
      }
      catch (error) {
        const current = await same();
        if (current) {
          const found = await detectAgents(this.config, [{ pid: current.pid, command: current.command, session: current.session, id: current.id }], await processes([current.pid]));
          if (found.has(current.pid)) throw error;
        }
      }
    }
    let deadline = Date.now() + 10000, confirmed = false;
    while (Date.now() < deadline) {
      const current = await same(); if (!current) return;
      const found = await detectAgents(this.config, [{ pid: current.pid, command: current.command, session: current.session, id: current.id }], await processes([current.pid]));
      if (!found.has(current.pid)) break;
      // Claude asks before it exits with background work. The switch or archive already said these jobs end.
      if (!confirmed && card.agent === 'claude' && exitStopsTasks(await paneScreen(this.config, pane.id).catch(() => ''))) {
        confirmed = true; deadline = Date.now() + 10000;
        await tmux(this.config, ['send-keys', '-t', pane.id, 'Enter']);
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (await same()) {
      if (keepPane) {
        const current = (await same())!;
        const found = await detectAgents(this.config, [{ pid: current.pid, command: current.command, session: current.session, id: current.id }], await processes([current.pid]));
        if (found.has(current.pid)) throw new Error('agent did not stop');
        return;
      }
      await tmux(this.config, ['kill-session', '-t', card.sessionId]);
    }
  }
  async sleepForMove(id: string) {
    await this.refresh();
    const card = this.card(id), saved = this.store.cards[id];
    if (!card || card.kind !== 'session' || !saved) throw new Error('card not found');
    if (card.activity.state !== 'none' || card.workActive || card.agentState === 'busy' || card.agentState === 'waiting' || card.background > 0 || card.questionsOpen > 0) throw new Error('agent working');
    const before = { ...saved };
    const awake = card.agentState !== 'gone' && (card.transport === 'protocol' || !!this.pane(id));
    if (awake) await this.stopSession(card);
    await this.store.set({ ...this.store.cards[id], sleptAt: this.clock().toISOString() });
    await this.refresh();
    return { card: this.card(id)!, saved: before, awake };
  }
  async discardMoveTarget(id: string) {
    const saved = this.store.cards[id], card = this.card(id);
    if (!saved || !card) return;
    await this.stopSession(card);
    if (card.transport === 'protocol') { await waitProtocolStopped(this.store, id); await rm(protocolDir(this.store, id), { recursive: true, force: true }); }
    await this.removeSessionRecord(id); await this.refresh();
  }
  async switchPreflight(id: string, requestedAgent: unknown, requestedModel?: unknown) {
    const card = this.card(id);
    if (!card) throw new Error('card not found');
    const kind = typeof requestedAgent === 'string' ? requestedAgent : '';
    const target = this.config.agents[kind];
    if (!target) throw new Error('invalid agent');
    if (requestedModel !== undefined && (typeof requestedModel !== 'string' || !target.models.includes(requestedModel))) throw new Error('invalid model');
    if (card.kind !== 'session' && card.kind !== 'routine') throw new Error('not a session');
    let state: 'idle' | 'turn' | 'dialog' | 'asleep' = 'idle';
    let queued = 0;
    let protocolAgentPid = 0;
    let protocolWorkerPid = 0;
    const protocol = card.transport === 'protocol' ? await protocolStatus(this.store, id) : null;
    protocolAgentPid = protocol?.agentPid || 0;
    protocolWorkerPid = protocol?.pid || 0;
    if (card.asleep || card.agentState === 'gone') state = 'asleep';
    else if (card.transport === 'protocol') {
      if (protocol?.state === 'busy') state = 'turn';
      else if (protocol?.state === 'waiting') state = 'dialog';
      queued = protocol?.queued?.length || 0;
    } else {
      const input = await new ConversationParity(this).switchInput(id);
      state = input.screen.screen.kind === 'running' ? 'turn' : ['permission', 'question', 'menu', 'planApproval'].includes(input.screen.screen.kind) ? 'dialog' : 'idle';
      queued = input.queuedCount;
    }
    const agentPid = protocolAgentPid || this.conversationSource(id)?.pid || 0;
    const knownTasks = this.taskFacts.get(id) || [];
    const knownPids = knownTasks.flatMap(task => task.processId ? [task.processId] : []);
    const knownOwners = knownTasks.flatMap(task => task.outputPath ? this.outputOwners.get(task.outputPath) || [] : []);
    const all = await processes([agentPid, ...knownPids, ...knownOwners]);
    const owners = await taskOutputOwners(all);
    const tasks = (card.transport === 'protocol' ? (await protocolTasks(this.store, id, 0, true, all, owners).catch(() => ({ tasks: [] }))).tasks : (await new ConversationParity(this).tasks(id, 0, true, all).catch(() => ({ tasks: [] }))).tasks) as import('./activity.js').ActivityTask[];
    const sessionOf = async (pid: number) => { try { const raw = await readFile(`/proc/${pid}/stat`, 'utf8'); return Number(raw.slice(raw.lastIndexOf(')') + 2).split(' ')[3]); } catch { return 0; } };
    const cgroupOf = async (pid: number) => readFile(`/proc/${pid}/cgroup`, 'utf8').catch(() => '');
    const agentSession = agentPid ? await sessionOf(agentPid) : 0;
    const workerCgroup = protocolWorkerPid ? await cgroupOf(protocolWorkerPid) : '';
    const managedUnit = card.transport === 'protocol' && workerCgroup.includes('forja-protocol-');
    const jobs = await Promise.all(tasks.filter(task => task.status === 'running').map(async task => {
      let survives = task.kind === 'lane';
      if (!survives && agentSession && (task.kind === 'shell' || task.kind === 'monitor')) {
        const roots = task.processId ? [task.processId] : task.outputPath ? owners.get(task.outputPath) || [] : [];
        survives = (await Promise.all(roots.map(async pid => {
          const session = await sessionOf(pid);
          return !!session && session !== agentSession && (!managedUnit || await cgroupOf(pid) !== workerCgroup);
        }))).some(Boolean);
      }
      return { label: task.label, kind: task.kind, survives };
    }));
    if (card.transport === 'terminal' && !jobs.some(job => job.kind === 'shell')) {
      const source = this.conversationSource(id);
      if (source?.pid && backgroundShells(source.pid, all).length) jobs.push({ label: 'Comando en terminal', kind: 'shell', survives: false });
    }
    if (card.transport === 'protocol' && !jobs.some(job => job.kind === 'shell') && protocolAgentPid) {
      const byPid = new Map(all.map(proc => [proc.pid, proc]));
      const owned = (pid: number) => { for (let i = 0; i < 32 && pid; i++) { if (pid === protocolAgentPid) return true; pid = byPid.get(pid)?.ppid || 0; } return false; };
      if (all.some(proc => /^(?:sh|bash|zsh|dash|fish|ksh)$/.test(proc.comm) && owned(proc.ppid))) jobs.push({ label: 'Comando en terminal', kind: 'shell', survives: false });
    }
    return { state, interrupts: state === 'turn' || state === 'dialog', jobs, queued };
  }
  async changePermissionMode(id: string, value: unknown) {
    if (!['bypassPermissions', 'default', 'plan', 'acceptEdits', 'auto'].includes(String(value))) throw new Error('invalid mode');
    const mode = value as Card['permissionMode'];
    await this.refresh();
    const card = this.card(id), saved = this.store.cards[id];
    if (!card || !saved || (card.kind !== 'session' && card.kind !== 'routine')) throw new Error('card not found');
    if (value === 'auto' && (card.transport === 'protocol' || card.agent !== 'claude')) throw new Error('invalid mode');
    if (saved.transport === 'protocol') {
      const status = await protocolStatus(this.store, id);
      if (!status || status.stopped) {
        const dir = protocolDir(this.store, id);
        const launchPath = join(dir, 'launch.json'), statePath = join(dir, 'state.json');
        const launch = await readFile(launchPath, 'utf8').then(JSON.parse, () => null);
        const state = await readFile(statePath, 'utf8').then(JSON.parse, () => null);
        await Promise.all([
          launch && writeFile(launchPath, JSON.stringify({ ...launch, permissionMode: mode }), { mode: 0o600 }),
          state && writeFile(statePath, JSON.stringify({ ...state, permissionMode: mode }), { mode: 0o600 }),
        ]);
        await this.store.set({ ...saved, permissionMode: mode }); await this.refresh();
        return { accepted: true, applied: 'on-wake', observed: { permissionMode: mode } };
      }
      const result = await protocolRequest(this.store, id, { cmd: 'setPermissionMode', mode });
      await this.store.set({ ...saved, permissionMode: mode }); await this.refresh();
      return { ...result, accepted: true, observed: { permissionMode: mode } };
    }
    if (card.asleep || card.agentState === 'gone') {
      await this.store.set({ ...saved, permissionMode: mode }); await this.refresh();
      return { accepted: true, applied: 'on-wake', observed: { permissionMode: mode } };
    }
    const parity = new ConversationParity(this);
    const status = await parity.status(id);
    if (status.screen.kind !== 'composer' || status.phase === 'working') {
      await this.store.set({ ...saved, permissionMode: mode, pendingHarnessSetting: { ...saved.pendingHarnessSetting, permissionMode: mode } });
      await this.refresh();
      return { accepted: true, applied: 'next-turn', observed: { permissionMode: mode } };
    }
    if (card.agent === 'claude' && mode === 'bypassPermissions' && !await this.claudeHasBypassVariable(id)) {
      if (await this.claudeCanRestart(id)) {
        try {
          const applied = await this.restartTerminal(id, 'claude', undefined, undefined, mode);
          return { accepted: true, applied: applied.applied, observed: { permissionMode: mode } };
        } catch (error) { if (!/session busy/.test(String(error))) throw error; }
      }
      await this.store.set({ ...this.store.cards[id], permissionMode: mode, pendingHarnessSetting: { ...this.store.cards[id]?.pendingHarnessSetting, permissionMode: mode } });
      await this.refresh();
      return { accepted: true, applied: 'next-turn', observed: { permissionMode: mode } };
    }
    if (card.agent === 'codex') {
      await this.store.set({ ...saved, permissionMode: mode });
      try { await this.restartTerminal(id, 'codex', card.model || this.config.agents.codex.models[0]); return { accepted: true, applied: 'now', observed: { permissionMode: mode } }; }
      catch (error) { await this.store.set({ ...saved, permissionMode: mode, pendingHarnessSetting: { ...saved.pendingHarnessSetting, permissionMode: mode } }); await this.refresh(); return { accepted: true, applied: 'next-turn', observed: { permissionMode: mode } }; }
    }
    try {
      const result = await parity.control(id, { op: 'permissionMode', value: mode!, expectedSessionId: status.sessionId, expectedScreenNonce: status.screen.nonce });
      await this.store.set({ ...saved, permissionMode: mode }); await this.refresh();
      return { ...result, accepted: true, applied: 'now' };
    } catch (error) {
      if (!/screen blocked|stale screen/.test(String(error))) throw error;
      await this.store.set({ ...saved, permissionMode: mode, pendingHarnessSetting: { ...saved.pendingHarnessSetting, permissionMode: mode } });
      await this.refresh();
      return { accepted: true, applied: 'next-turn', observed: { permissionMode: mode } };
    }
  }
  async queueTerminalSetting(id: string, op: 'model' | 'effort', value: unknown) {
    const card = this.card(id), saved = this.store.cards[id];
    if (!card || !saved || card.transport === 'protocol' || (card.kind !== 'session' && card.kind !== 'routine')) throw new Error('card not found');
    if (typeof value !== 'string' || !value.trim() || value.length > 200 || op === 'effort' && !['low', 'medium', 'high', 'xhigh', 'max'].includes(value)) throw new Error(op === 'model' ? 'invalid model' : 'invalid effort');
    await this.store.set({ ...saved, pendingHarnessSetting: { ...saved.pendingHarnessSetting, [op]: value } });
    await this.refresh();
    return { accepted: true, applied: 'next-turn', observed: { model: op === 'model' ? value : card.model, effort: op === 'effort' ? value : null } };
  }
  assertNotSwitching(id: string) {
    if (this.switchJobs.has(id)) throw new Error('switch in progress');
  }
  // Only a new agent (or proof that the old one is gone) retires a queue.
  // Read both journal generations once per agent, including across server upgrades.
  private queueOwners = new Map<string, string>();
  async protocolQueueStatus(id: string) {
    const status = await protocolStatus(this.store, id);
    if (!status || !this.store.cards[id] || this.switchJobs.has(id)) return status;
    const gone = status.state === 'gone';
    if (gone && status.queued?.length) status.queued = []; // older workers report the dead agent's queue
    const owner = [status.worker, status.pid, status.agentPid, gone].join(':');
    if (this.queueOwners.get(id) === owner) return status;
    const rows = await journal(this.store, id);
    const saved = this.store.cards[id];
    if (!saved || this.switchJobs.has(id)) return status;
    const deadAt = gone && status.stopped && !status.worker ? status.seq : undefined;
    const { lost, pending } = interruptedQueue(rows, saved.heldThrough || 0, deadAt);
    // An older worker can still own attachments that neither its journal
    // nor its original server saved. Capture them while it is reachable.
    if (status.worker && status.queued?.length && pending.some(row => !row.files)) {
      const queue: SwitchMessage[] = await protocolRequest(this.store, id, { cmd: 'switchQueue' }).catch(() => []);
      let changed = false;
      for (const message of queue) {
        if (!message.deliveryId || !message.files?.length) continue;
        const evidence = Object.entries(this.store.sendKeys).find(([key, entry]) => key.startsWith(id + '\0') && entry.evidence?.token === message.deliveryId)?.[1].evidence;
        if (evidence && !evidence.files && evidence.digest === sendDigest(message.text, message.files)) {
          evidence.files = message.files; changed = true;
        }
      }
      if (changed) await this.store.save();
    }
    if (lost.length) {
      const waiting = this.heldLines(id, lost);
      const proven = new Set<HeldMessage>();
      for (const [index, row] of lost.entries()) {
        const line = waiting[index];
        line.at = row.at || line.at;
        if (!row.dispatch) continue;
        // The pipe write and journal append cannot commit atomically.
        const attempt = { at: Date.parse(row.dispatch) - 1, until: Date.parse(row.until!), kind: saved.agent!, home: saved.resumeHome, id: status.nativeId };
        line.state = 'uncertain';
        line.attempt = attempt;
        if (await this.heldProof(line)) proven.add(line);
      }
      await this.store.saveEdit(() => {
        const current = this.store.cards[id];
        const heldThrough = lost.at(-1)!.seq;
        if (!current || this.switchJobs.has(id) || heldThrough <= (current.heldThrough || 0)) return;
        const fresh = waiting.filter((line, i) => !proven.has(line) && lost[i].seq > (current.heldThrough || 0));
        const fields = { heldThrough, held: fresh.length ? [...(current.held || []), ...fresh].sort((a, b) => a.at.localeCompare(b.at)) : current.held };
        return { card: { id, fields }, publish: () => this.publishHeld(id) };
      });
    }
    if (rows.at(-1)?.seq === status.seq && !this.switchJobs.has(id)) this.queueOwners.set(id, owner);
    return status;
  }
  private heldLines(id: string, batch: (SwitchMessage & { seq?: number })[]) {
    const keys = Object.entries(this.store.sendKeys).filter(([key, entry]) => key.startsWith(id + '\0') && entry.evidence && this.store.sentWith(key))
      .sort((a, b) => b[1].evidence!.at - a[1].evidence!.at);
    // A queue is the tail of submissions. Match repeated lines from the end.
    const waiting: HeldMessage[] = [];
    for (const message of batch.slice().reverse()) {
      const digest = sendDigest(message.text, message.files);
      const index = keys.findIndex(([, entry]) => {
        const evidence = entry.evidence!;
        if (!message.deliveryId) return message.seq === undefined && evidence.digest === digest;
        return evidence.token === message.deliveryId && (!message.files || evidence.digest === digest);
      });
      const receipt = index < 0 ? undefined : keys.splice(index, 1)[0];
      const files = message.files ?? receipt?.[1].evidence?.files;
      waiting.unshift({ text: message.text, files, sendKey: receipt?.[0].slice(id.length + 1), id: randomUUID(), at: iso(), state: 'not_sent' });
    }
    return waiting;
  }
  queueStatus(id: string, queued: string[] | null) {
    const held = this.store.cards[id]?.held?.map(({ id, text, state, at, files = [] }) => {
      const paths = [...files];
      text = text.replace(/^(?:Attached file: (\/[^\n]+)|(\/[^\n]*\/uploads\/\d{8}\/[^\n]+))\n?/gm, (_, attachment, upload) => { paths.push(attachment || upload); return ''; });
      const author = /^\[(?:NOTA )?de ([^\]]+)\] /.exec(text);
      return { id, text: text.slice(author?.[0].length || 0), state, at, from: author?.[1], files: paths.length ? paths.map(path => basename(path).replace(/^[0-9a-f-]{36}-/i, '')) : undefined };
    });
    return { queued, queuedCount: queued?.length ?? null, held: held?.length ? held : undefined };
  }
  private publishHeld(id: string) {
    const heldCount = this.store.cards[id]?.held?.length || undefined;
    this.state.cards = this.state.cards.map(card => card.id === id ? { ...card, heldCount } : card);
    this.publish();
  }
  private removeHeld(id: string, line: HeldMessage, proof?: string | true) {
    return this.store.saveEdit(() => {
      const current = this.store.cards[id]?.held;
      if (!current?.includes(line) || typeof proof === 'string' && line.attempt?.used?.includes(proof)) return;
      const held = current.filter(item => item !== line);
      // A repeated message can have the same timestamp. Persist the consumed
      // row on its remaining twins in the very write that removes this one.
      if (typeof proof === 'string') for (const twin of held) {
        const a = twin.attempt;
        if (a && a.id === line.attempt?.id && a.home === line.attempt?.home && composedLine(twin) === composedLine(line)) (a.used ||= []).push(proof);
      }
      const fields = { held: held.length ? held : undefined };
      if (!proof) return { card: { id, fields }, publish: () => this.publishHeld(id) };
      // A transfer gets a fresh dispatch token. Keep the sender's original
      // receipt attached to the new turn without reopening the key.
      const entry = line.sendKey?.startsWith('thread:') && this.store.sentWith(id + '\0' + line.sendKey);
      if (entry && entry.evidence && line.attempt) {
        const { home, kind, id: nativeId, at, token } = line.attempt;
        entry.evidence = { digest: entry.evidence.digest, home, kind, nativeId, at, token };
      }
      Object.assign(this.store.cards[id], fields);
      this.publishHeld(id);
      return {};
    });
  }
  private async heldProof(line: HeldMessage) {
    const a = line.attempt;
    if (!a?.home || !a.id || a.kind !== 'claude' && a.kind !== 'codex') return;
    let proof = '';
    if (await recordedLine(this.config, { id: a.id, home: a.home }, a.kind, composedLine(line), a.at + 1, a,
      (key, time) => (!a.until || time <= a.until) && !a.used?.includes(key) && !!(proof = key)).catch(() => false)) return proof;
  }
  private async reconcileHeld(id: string, line: HeldMessage) {
    const a = line.attempt;
    if (!a) return;
    if (a.token) {
      if ((await journal(this.store, id).catch(() => [])).some(e => ['user', 'queued'].includes(e.type) && e.deliveryId === a.token && Date.parse(e.at || '') > a.at)) await this.removeHeld(id, line, true);
    } else {
      const proof = await this.heldProof(line);
      if (proof) await this.removeHeld(id, line, proof);
    }
  }
  private heldActions = new Map<HeldMessage, { action: string; done: Promise<void> }>();
  async actHeld(id: string, input: { id: string; action: string; again?: boolean }, send: (line: HeldMessage, key: string) => Promise<unknown>) {
    const line = this.store.cards[id]?.held?.find(item => item.id === input?.id);
    if (!line) throw new Error('not held');
    const active = this.heldActions.get(line);
    if (active) {
      if (active.action === input.action) return active.done;
      if (active.action === 'send') throw new Error('sending');
      await active.done;
      throw new Error('not held');
    }
    const done = (async () => {
      if (input.action === 'discard') return this.removeHeld(id, line);
      if (input.action !== 'send') throw new Error('invalid action');
      if (line.state === 'uncertain') {
        await this.reconcileHeld(id, line);
        if (!this.store.cards[id]?.held?.includes(line)) return;
        if (input.again !== true) throw new Error('may have arrived');
      }
      await send(line, line.state === 'uncertain' ? randomUUID() : line.id);
      await this.removeHeld(id, line, true);
    })();
    this.heldActions.set(line, { action: input.action, done });
    try { await done; } finally { this.heldActions.delete(line); }
  }
  // Snapshot before the source is interrupted. Only this switch owns this
  // batch. A restart can inspect it but can never resume the loop.
  private async transferMessages(id: string, switchAgent: (keep: KeepQueue, detached: () => void) => Promise<Card>) {
    const terminal = this.card(id)?.transport !== 'protocol';
    const waiting: HeldMessage[] = [];
    let sourceOwnsQueue = true;
    const card = await switchAgent(async batch => {
      if (!batch.length) return;
      waiting.push(...this.heldLines(id, batch));
      await this.store.saveEdit(() => ({ card: { id, fields: { held: [...(this.store.cards[id].held || []), ...waiting] } }, publish: () => this.publishHeld(id) }));
    }, () => { sourceOwnsQueue = false; }).catch(async error => {
      // The source can still deliver these lines. Retire only this snapshot,
      // even if the user already had identical messages on hold.
      if (!sourceOwnsQueue || !waiting.length) throw error;
      // Escape can start the head of the queue before the stop fails.
      // Match from the tail so repeated lines consume only one copy each.
      const queued = terminal ? (await new ConversationParity(this).switchInput(id).catch(() => null))?.queued ?? [] : null;
      const retained = new Set(waiting.slice().reverse().filter(line => {
        if (!queued) return true;
        const index = queued.lastIndexOf(line.text);
        if (index < 0) return false;
        queued.splice(index, 1);
        return true;
      }));
      await this.store.saveEdit(() => {
        const saved = this.store.cards[id];
        if (!saved?.held?.some(line => retained.has(line))) return;
        const remaining = saved.held.filter(line => !retained.has(line));
        saved.held = remaining.length ? remaining : undefined;
        this.publishHeld(id);
        return {};
      });
      throw error;
    });
    for (const line of waiting) {
      const protocol = card.transport === 'protocol', text = composedLine(line);
      const status = protocol ? await protocolStatus(this.store, id) : null;
      const pane = this.pane(id);
      if (protocol ? !status?.worker || status.stopped : !pane || pane.dead) throw new Error('session not running');
      const source = protocol ? null : await terminalAttempt(this, id, pane!, text);
      line.attempt = { kind: card.agent!, id: source?.nativeId || status?.nativeId || this.store.cards[id].resumeId,
        home: source?.home || this.store.cards[id].resumeHome, at: Date.now(), token: protocol ? line.id : undefined };
      line.state = 'uncertain';
      try { await this.store.save(); }
      catch (error) { line.state = 'not_sent'; delete line.attempt; throw error; }
      try {
        if (protocol) await protocolRequest(this.store, id, { cmd: 'send', text: line.text, files: line.files, worker: status?.worker, nativeId: status?.nativeId, deliveryId: line.id });
        else await this.sendMessageToPane(id, text, 0, false, true, 'held');
      } catch (error) {
        if (error instanceof WorkerRefusal || !protocol && !deliveryUncertain(error) && !(error as { typed?: boolean }).typed) {
          line.state = 'not_sent'; delete line.attempt; await this.store.save();
        }
        throw error;
      }
      await this.removeHeld(id, line, true);
    }
    return waiting.length ? this.card(id)! : card;
  }
  /** One request owns the switch; duplicate clicks share its result. */
  async switchHarness(id: string, requestedAgent: unknown, requestedModel?: unknown, requestedTransport?: unknown, requestedEffort?: unknown): Promise<Card> {
    const target = typeof requestedAgent === 'string' ? requestedAgent : '';
    const model = typeof requestedModel === 'string' ? requestedModel : this.card(id)?.agent === target ? this.card(id)?.model || this.config.agents[target]?.models[0] || '' : this.config.agents[target]?.models[0] || '';
    const transport = typeof requestedTransport === 'string' ? requestedTransport : this.card(id)?.transport || 'terminal';
    const running = this.switchJobs.get(id);
    if (running) {
      if (running.target !== target || running.model !== model || running.transport !== transport || running.effort !== requestedEffort) throw new Error('switch in progress');
      return running.promise;
    }
    const promise = this.transferMessages(id, (keep, detached) => this.performSwitchHarness(id, keep, detached, requestedAgent, requestedModel, requestedTransport, requestedEffort));
    this.switchJobs.set(id, { target, model, effort: typeof requestedEffort === 'string' ? requestedEffort : undefined, transport, promise });
    try { return await promise; }
    finally { this.switchJobs.delete(id); }
  }
  private async performSwitchHarness(id: string, keep: KeepQueue, detached: () => void, requestedAgent: unknown, requestedModel?: unknown, requestedTransport?: unknown, requestedEffort?: unknown): Promise<Card> {
    const targetKind = typeof requestedAgent === 'string' ? requestedAgent : '';
    const target = this.config.agents[targetKind];
    if (!target) throw new Error('invalid agent');
    if (requestedModel !== undefined && typeof requestedModel !== 'string') throw new Error('invalid model');
    const model = requestedModel || (this.card(id)?.agent === targetKind ? this.card(id)?.model : null) || target.models[0];
    if (!target.models.includes(model)) throw new Error('invalid model');
    if (requestedEffort !== undefined && (typeof requestedEffort !== 'string' || !['low', 'medium', 'high', 'xhigh', 'max'].includes(requestedEffort))) throw new Error('invalid effort');
    if (requestedTransport !== undefined && requestedTransport !== 'protocol' && requestedTransport !== 'terminal') throw new Error('invalid transport');
    await this.refresh();
    const protocolCard = this.card(id);
    const protocolLive = protocolCard?.transport === 'protocol' ? await protocolStatus(this.store, id) : null;
    const dormant = protocolCard?.transport === 'protocol'
      ? !!protocolLive?.stopped || !protocolLive && !!protocolCard && (protocolCard.asleep || protocolCard.agentState === 'gone' || !protocolCard.sessionId)
      : !!protocolCard && (protocolCard.asleep || protocolCard.agentState === 'gone');
    if (protocolCard && !this.applyingWakeSwitch.has(id) && dormant) {
      if (protocolCard.kind !== 'session' && protocolCard.kind !== 'routine') throw new Error('not a session');
      const prior = this.store.cards[id]?.pendingWakeSwitch;
      const effort = requestedEffort || (prior?.agent === targetKind ? prior.effort : undefined);
      await this.store.set({ ...this.store.cards[id], pendingWakeSwitch: { agent: targetKind, model, ...(effort ? { effort: effort as string } : {}), transport: (requestedTransport || protocolCard.transport || 'terminal') as 'terminal' | 'protocol' } });
      await this.refresh();
      return { ...this.card(id)!, applied: 'on-wake' } as Card;
    }
    if (protocolCard?.transport === 'protocol') {
      if (protocolCard.agent === targetKind && requestedTransport !== 'terminal') {
        const status = await protocolStatus(this.store, id);
        if (status?.model === model && (requestedEffort === undefined || status.effort === requestedEffort)) return { ...protocolCard, applied: 'now' } as Card;
        if (status?.model !== model) await protocolRequest(this.store, id, { cmd: 'setModel', model });
        if (requestedEffort !== undefined && status?.effort !== requestedEffort) await protocolRequest(this.store, id, { cmd: 'setEffort', effort: requestedEffort });
        await this.store.set({ ...this.store.cards[id], model }); await this.refresh();
        return { ...this.card(id)!, applied: status?.state === 'idle' ? 'now' : 'next-turn' } as Card;
      }
      const preflight = await this.switchPreflight(id, targetKind, model);
      const context = `Switch preflight: ${preflight.state}. Live background jobs: ${preflight.jobs.map(job => `${job.label} (${job.kind}, ${job.survives ? 'survives' : 'check after switch'})`).join('; ') || 'none'}.`;
      const status = await protocolStatus(this.store, id);
      let interrupted = false;
      let cancel: SwitchMessage[] | undefined;
      try {
        if (!status?.stopped) {
          const queued: SwitchMessage[] | null = await protocolRequest(this.store, id, { cmd: 'switchQueue' }).catch(error => {
            if (error.message !== 'unknown command') throw error;
            return null;
          });
          if (queued === null) {
            // Older workers detach the queue and stay locked until stopped or cancelled.
            cancel = [];
            const prepared = await protocolRequest(this.store, id, { cmd: 'prepareSwitch' });
            interrupted = prepared.interrupted;
            cancel = prepared.queued;
            await keep(prepared.queued);
            detached();
            cancel = []; // The saved batch now belongs to the owner.
          } else {
            await keep(queued);
            try { ({ interrupted } = await protocolRequest(this.store, id, { cmd: 'prepareSwitch', queued })); }
            catch (error) {
              // A lost reply or failed interrupt may follow queue removal.
              if (!(error instanceof Error && ['queue changed', 'switch in progress'].includes(error.message))) detached();
              throw error;
            }
            detached();
          }
          const deadline = Date.now() + 12000;
          while (Date.now() < deadline && (await protocolStatus(this.store, id))?.state !== 'idle') await new Promise(resolve => setTimeout(resolve, 100));
          if ((await protocolStatus(this.store, id))?.state !== 'idle') throw new Error('idle: agent did not become idle');
        }
        this.switching.add(id); this.switchEpoch.set(id, (this.switchEpoch.get(id) || 0) + 1);
        const start = requestedTransport === 'terminal' ? switchProtocolToTerminal : switchProtocolToProtocol;
        return await start(this, protocolCard, targetKind, model, context, interrupted);
      } catch (error) {
        if (cancel) await protocolRequest(this.store, id, { cmd: 'cancelSwitch', queued: cancel }).catch(() => {});
        throw error;
      } finally { this.switching.delete(id); }
    }
    if (requestedTransport === 'protocol') {
      if (!protocolCard || !['claude', 'codex'].includes(targetKind)) throw new Error('invalid protocol session');
      const preflight = await this.switchPreflight(id, targetKind, model);
      const prepared = preflight.state === 'asleep' ? { interrupted: false, replayedUserIds: [] } : await new ConversationParity(this).prepareSwitch(id, keep);
      const context = `Switch preflight: ${preflight.state}. Live background jobs: ${preflight.jobs.map(job => `${job.label} (${job.kind}, ${job.survives ? 'survives' : 'check after switch'})`).join('; ') || 'none'}.`;
      this.switching.add(id); this.switchEpoch.set(id, (this.switchEpoch.get(id) || 0) + 1);
      try { return await switchTerminalToProtocol(this, protocolCard, targetKind, model, async () => { await this.stopSession(protocolCard, true); detached(); }, context, prepared.interrupted, prepared.replayedUserIds); }
      finally { this.switching.delete(id); }
    }
    this.switching.add(id);
    this.switchEpoch.set(id, (this.switchEpoch.get(id) || 0) + 1);
    try {
      await this.refresh();
      const card = this.card(id), pane = this.pane(id);
      if (!card) throw new Error('card not found');
      const sessionName = card.session || (card.kind === 'routine' ? this.config.routines?.find(item => `routine-${item.id}` === id)?.session : id);
      if (card.agent === targetKind) {
        if (card.model === model && requestedEffort === undefined) return { ...card, applied: 'now' } as Card;
        const parity = new ConversationParity(this);
        const status = await parity.status(id);
        if (status.screen.kind !== 'composer' || status.phase === 'working') {
          await this.store.set({ ...this.store.cards[id], pendingHarnessSetting: { ...(card.model === model ? {} : { model }), ...(requestedEffort ? { effort: requestedEffort } : {}) } });
          await this.refresh(); return { ...this.card(id)!, applied: 'next-turn' } as Card;
        }
        if (card.agent === 'codex') {
          const input = await parity.switchInput(id);
          if (input.screen.screen.kind !== 'composer' || input.screen.draft) {
            await this.store.set({ ...this.store.cards[id], pendingHarnessSetting: { ...(card.model === model ? {} : { model }), ...(requestedEffort ? { effort: requestedEffort } : {}) } });
            await this.refresh(); return { ...this.card(id)!, applied: 'next-turn' } as Card;
          }
          return this.restartTerminal(id, 'codex', model, requestedEffort as string | undefined);
        }
        try {
          if (card.model !== model) await parity.control(id, { op: 'model', value: model, expectedSessionId: status.sessionId, expectedScreenNonce: status.screen.nonce });
          if (requestedEffort) { const current = await parity.status(id); await parity.control(id, { op: 'effort', value: requestedEffort, expectedSessionId: current.sessionId, expectedScreenNonce: current.screen.nonce }); }
        } catch (error) {
          if (!/screen blocked|stale screen|picker|timed out/i.test(String(error))) throw error;
          await this.store.set({ ...this.store.cards[id], pendingHarnessSetting: { ...(card.model === model ? {} : { model }), ...(requestedEffort ? { effort: requestedEffort } : {}) } });
          await this.refresh();
          return { ...this.card(id)!, applied: 'next-turn' } as Card;
        }
        await this.store.set({ ...this.store.cards[id], model }); await this.refresh();
        return { ...this.card(id)!, applied: 'now' } as Card;
      }
      if ((card.kind !== 'session' && card.kind !== 'routine') || !sessionName || (!pane && !card.asleep && card.agentState !== 'gone')) throw new Error('no pane');
      const preflight = await this.switchPreflight(id, targetKind, model);
      const prepared = preflight.state === 'asleep' ? { interrupted: false, replayedUserIds: [] } : await new ConversationParity(this).prepareSwitch(id, keep);
      const oldKind = card.agent;
      const oldAgent = oldKind ? this.config.agents[oldKind] : undefined;
      if (!oldKind || !oldAgent?.resume) throw new Error('cannot resume previous agent');
      const source = this.conversationSource(id);
      const original = { ...(this.store.cards[id] || card) } as StoredCard;
      const oldId = source?.id || this.resume.get(id)?.id || original.resumeId || (source?.pid && source.home ? (oldKind === 'codex' ? (await codexRollout(source.home, source.pid))?.id : (await transcriptFacts(this.config, source.home, source.pid)).id) : undefined);
      const oldHome = source?.home || original.resumeHome;
      if (!oldHome || !oldId || !/^[\w-]+$/.test(oldId)) throw new Error('conversation unavailable');
      const home = await pickHome(this.config, targetKind);
      if (!home) throw new Error('no account home');
      const cwd = pane?.path || original.resumeCwd || expand(this.config.sessionCwd || '~');
      const launch = target.launch.replaceAll('{model}', quote(model));
      const mode = targetKind === 'claude' && original.permissionMode ? ` --permission-mode ${quote(original.permissionMode)}` : targetKind === 'codex' && original.permissionMode ? ` -a ${original.permissionMode === 'bypassPermissions' ? 'never' : 'on-request'} -s ${original.permissionMode === 'plan' ? 'read-only' : 'danger-full-access'}` : '';
      const bypass = targetKind === 'claude' && original.permissionMode === 'bypassPermissions' ? ' CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1' : '';
      const command = `exec env ${target.homeEnv}=${quote(home)}${bypass} ${launch}${mode}`;
      // Reuse the sleeper's bounded /exit path, then the wake path's respawn in this pane.
      let stopped = card.agentState === 'gone' || !pane || !!pane.dead;
      let created = '';
      // Read the thread while its agent still runs: once the CLI exits, its process no longer points at the transcript.
      const context = `Switch preflight: ${preflight.state}. Live background jobs: ${preflight.jobs.map(job => `${job.label} (${job.kind}, ${job.survives ? 'survives' : 'check after switch'})`).join('; ') || 'none'}.`;
      const handoff = await handoffFile(this, card, context, prepared.interrupted);
      try {
        if (!stopped) {
          await this.stopSession(card, true); stopped = true; detached();
        }
        const segment: HarnessSegment = { agent: oldKind, home: oldHome, id: oldId, startedAt: original.segments?.at(-1)?.endedAt || original.createdAt || new Date(Number(card.sessionCreated || 0) * 1000).toISOString(), endedAt: iso(), interrupted: prepared.interrupted, ...(card.model ? { model: card.model } : {}), ...(prepared.replayedUserIds.length ? { replayedUserIds: prepared.replayedUserIds } : {}) };
        this.resume.delete(id);
        this.screenSeen.delete(id); this.paneHints.delete(id); this.screens.delete(id); this.linkAt.delete(id);
        await this.store.set({ ...original, agent: targetKind, model, account: null, resumeId: undefined, resumeHome: home, resumeCwd: cwd, sessionId: pane ? original.sessionId : undefined, sessionCreated: pane ? original.sessionCreated : undefined, segments: [...(original.segments || []), segment] });
        if (pane) await tmux(this.config, ['respawn-pane', '-k', '-t', pane.id, '-c', cwd, command]);
        else {
          created = (await tmux(this.config, ['new-session', '-d', '-P', '-F', '#{session_id}', '-s', sessionName, '-c', cwd, command])).trim();
          await tmux(this.config, ['set-option', '-t', created, '@forja_created', '1']);
        }
        await waitForSessionReady(this, id, targetKind, sessionName);
        const current = this.pane(id);
        if (!current) throw new Error('agent did not start');
        const prompt = handoffPrompt(oldKind, handoff, prepared.interrupted);
        await this.sendMessageToPane(id, prompt, 0, false, false, 'handoff');
        await verifyTerminalHandoff(this, id);
        await this.refresh();
        const live = this.conversationSource(id);
        const newId = live?.id || (live?.pid && live.home ? (targetKind === 'codex' ? (await codexRollout(live.home, live.pid))?.id : (await transcriptFacts(this.config, live.home, live.pid)).id) : undefined);
        if (newId) await this.store.set({ ...this.store.cards[id], resumeId: newId, resumeHome: home, resumeCwd: cwd });
        await this.refresh();
        return this.card(id)!;
      } catch (error) {
        if (!stopped || deliveryUncertain(error)) throw error;
        try {
          await this.store.set(original);
          this.resume.set(id, { id: oldId, home: oldHome, cwd });
          this.screenSeen.delete(id); this.paneHints.delete(id); this.screens.delete(id); this.linkAt.delete(id);
          if (pane) {
            const resume = oldAgent.resume.replaceAll('{id}', quote(oldId)).replaceAll('{model}', quote(card.model || oldAgent.models[0]));
            await tmux(this.config, ['respawn-pane', '-k', '-t', pane.id, '-c', cwd, `exec env ${oldAgent.homeEnv}=${quote(oldHome)} ${resume}`]);
            await waitForSessionReady(this, id, oldKind, sessionName);
          } else {
            if (created) await tmux(this.config, ['kill-session', '-t', created]);
            await this.refresh();
          }
        } catch { throw new Error('agent did not start; previous agent could not resume'); }
        throw error;
      }
    } finally { this.switching.delete(id); }
  }
  private async saveEdit(prepare: () => BoardEdit | undefined) {
    try {
      await this.store.saveEdit(() => {
        const edit = prepare();
        if (edit?.card) {
          const { id, fields } = edit.card;
          if (this.store.cards[id]?.deletedAt && !fields?.restoredAt) throw new Error('card not found');
          if (!this.store.cards[id] && fields && !fields.kind) {
            const card = this.card(id);
            if (!card) throw new Error('card not found');
            edit.card.fields = { ...card, ...fields };
          }
        }
        return edit;
      });
    } catch (error) {
      // Reconcile optimistic clients immediately, even while disk is unavailable.
      this.publish(true);
      throw error;
    }
  }
  private editCard(id: string, fields: Partial<StoredCard> | null) {
    return this.saveEdit(() => ({ card: { id, fields } }));
  }
  private async saveRemoval(id: string, fields: Partial<StoredCard>, stopped: boolean) {
    const reason = fields.deletedAt ? 'deleted' : 'closed';
    const prepare = () => {
      const questions = this.questionsFor(id);
      const close = { questions, fields: { closedAt: this.clock().toISOString(), closeReason: reason, closedBy: 'owner' as const, pendingAnswer: undefined, answerAttempt: undefined } };
      const publish = () => {
        for (const q of questions) {
          this.notifyAborts.get(q.id)?.abort();
          if (q.externalId && this.config.hooks?.answerExternalAsk) void runHook(this.config.hooks.answerExternalAsk, [q.externalId, '--close', reason], 20000).catch(() => {});
        }
        if (this.refreshPromise) this.removedDuringRefresh.add(id);
        this.forgetPane(id);
        if (fields.deletedAt) this.publishSingleCardMutation(this.state.cards.filter(item => item.id !== id));
        else this.publishRow(this.restingCard(this.store.cards[id], this.card(id)?.conversationKept ?? true));
      };
      return { card: { id, fields }, close, publish };
    };
    if (!stopped) return this.whileClosing(this.questionsFor(id), () => this.saveEdit(prepare));
    // A real session stop cannot be undone. Retain the tombstone and closure
    // even if the following save fails.
    const { close, publish } = prepare();
    Object.assign(this.store.cards[id], fields);
    for (const q of close.questions) {
      Object.assign(q, close.fields);
      if (q.externalId && !this.store.dismissed.includes(q.externalId)) this.store.dismissed.push(q.externalId);
    }
    publish();
    try { await this.store.save(); }
    catch (cause) {
      throw Object.assign(new Error('stopped, but not saved yet', { cause }), { code: (cause as NodeJS.ErrnoException).code });
    }
  }
  private updateCrosses(cards: Card[]) {
    const touching = cards.filter(card => card.touches?.length && !archivedColumn(this.config, card));
    for (const card of cards) card.crosses = card.touches?.length && !archivedColumn(this.config, card)
      ? touching.filter(other => other.id !== card.id && crosses(card.touches, other.touches)).map(other => other.title) : [];
  }
  private publishSingleCardMutation(cards: Card[], reorder = true) {
    if (reorder) this.updateCrosses(cards);
    for (const card of cards) if (card.waiting?.length) card.waiting = card.waiting.filter(q => !this.store.questions[q.id]?.closedAt);
    const ordered = reorder ? this.orderCards(cards) : { cards };
    const lists = this.listsOf(ordered.cards);
    const made = this.makeInbox(ordered.cards);
    this.state = { ...this.state, cards: ordered.cards, lists: lists.view, ...made, stuck: ordered.cards.filter(card => this.stuckReason(card)).length, now: this.clock().toISOString() };
    this.countActivity();
    const inboxIds = made.inbox.filter(item => item.cardId && !item.old).map(item => item.cardId!);
    inboxIds.forEach((id, index) => this.followers.set(id, inboxIds.slice(index + 1)));
    this.publish();
  }
  private publishRow(next: Card, reorder = false) {
    if (this.refreshPromise) this.changedDuringRefresh.add(next.id);
    const cards = this.state.cards.map(item => item.id === next.id ? next : item);
    if (next.kind === 'session' && !cards.includes(next)) cards.push(next);
    // Editing metadata never moves a row between columns. Keep the current
    // order, including provisional rows that have no measured column yet.
    const previous = this.state.cards.find(item => item.id === next.id);
    this.publishSingleCardMutation(cards, reorder || !previous || previous.column !== next.column);
    return next;
  }
  private forgetPane(id: string) {
    this.paneByCard.delete(id);
    this.liveAgents.delete(id);
    this.conversationAgents.delete(id);
    this.livePanes.delete(id);
    this.resume.delete(id);
    this.taskListings.delete(id);
    if (this.sleepCandidates.delete(id)) this.state.sleepy = this.sleepCandidates.size;
  }
  private async requireConversation(id: string) {
    const saved = this.store.cards[id];
    if (saved?.deletedAt) throw new Error('card not found');
    const card = this.card(id);
    const kept = await conversationCheck(this.config)(saved && { ...saved, board: card?.board ?? saved.board }, this.liveAgents.get(id));
    if (this.store.cards[id]?.deletedAt) throw new Error('card not found');
    if (!kept) throw new Error('conversation gone');
  }
  // Register before the first probe so a third click observes the second.
  // Only lifecycle operations wait for the probe, never the state writer.
  private transitions = new Map<string, Promise<unknown>>();
  async waitForRestore(id: string) {
    if (this.store.cards[id]?.deletedAt) await this.transitions.get(id)?.catch(() => {});
  }
  private transition<T>(id: string, run: () => Promise<T>) {
    const prior = this.transitions.get(id);
    const next = prior ? prior.catch(() => {}).then(run) : run();
    this.transitions.set(id, next);
    return next.finally(() => { if (this.transitions.get(id) === next) this.transitions.delete(id); });
  }
  // Inspect only the target. A pane that appeared after a paneless snapshot,
  // even with the same name, has never been authorized for this operation.
  private async checkRemoval(id: string, force: boolean, expected?: { sessionId: string; sessionCreated: string }) {
    const card = this.archivable(id);
    const pane = this.pane(id);
    let stopped = false;
    if (!this.store.cards[id]) throw new Error('stale session');
    if (this.switchJobs.has(id) || this.wakeStarts.has(id)) throw new Error('switch in progress');
    if (card.transport === 'protocol') {
      const status = await protocolStatus(this.store, id);
      if (status?.nativeId && status.nativeId !== card.sessionId) throw new Error('stale session');
      if (!force && (card.workActive || status?.state === 'busy' || status?.state === 'waiting' || !!status?.background)) throw new Error('working');
      if (!status?.stopped && (status || card.agentState !== 'gone')) { await protocolRequest(this.store, id, { cmd: 'stop' }); stopped = true; }
      await waitProtocolStopped(this.store, id);
    } else {
      if (expected ? card.sessionId !== expected.sessionId || card.sessionCreated !== expected.sessionCreated : !!card.sessionId || !!pane) throw new Error('stale session');
      const live = (await panes(this.config)).find(item => item.session === (card.session || id));
      if (live && (!pane || live.sessionId !== card.sessionId || live.sessionCreated !== card.sessionCreated || live.pid !== pane.pid)) throw new Error('stale session');
      if (!force && card.workActive) throw new Error('working');
      if (live && !force) {
        const all = await processes([live.pid]);
        const agent = (await detectAgents(this.config, [live], all)).get(live.pid);
        if (agent && (agent.state === 'busy' || backgroundShells(agent.pid, all).length || (await this.readScreen(card, live, false)).working ||
          agent.kind === 'codex' && await openCodexTurn(agent.pid) || await ownedLaneActive(agent.pid, all, new Map(), this.config, agent.home))) throw new Error('working');
      }
      await this.stopSession(card);
      stopped = !!live;
      if (pane) {
        void this.keepScreen(id);
        // The last line may have arrived during exit, after the last poll.
        const { resumeHome, resumeId } = this.store.cards[id];
        if (resumeHome && resumeId) {
          const last = card.agent === 'codex' ? await codexTranscriptFacts(resumeHome, undefined, resumeId)
            : await transcriptById(this.config, resumeHome, resumeId);
          const latest = this.store.cards[id];
          if (last.lastText && latest?.resumeId === resumeId && !latest.deletedAt) {
            latest.lastSaid = last.lastText;
            latest.replyKey = last.lastMessageKey || latest.replyKey;
          }
        }
      }
    }
    const current = this.card(id);
    if (!current || current.sessionId !== card.sessionId || current.sessionCreated !== card.sessionCreated || current.transport !== card.transport) throw new Error('stale session');
    if (pane && card.sessionId && card.sessionCreated) this.store.tombstones[id] = { sessionId: card.sessionId, sessionCreated: card.sessionCreated, panePid: pane.pid };
    return { card, stopped };
  }
  private restingCard(saved: StoredCard, conversationKept: boolean): Card {
    const { deletedAt, unreadReason, restoredAt, pendingBriefs, resumeHome, resumeCwd, resumeId, sleptAt, lastSeenAt, held, heldThrough, pendingHarnessSetting,
      pendingWakeSwitch, namingAttempted, activityJob, stoppedNotices, stoppedLatched, noteAt, ...fields } = saved;
    const board = this.config.boards.find(item => item.id === saved.board) || boardFor(this.config, saved.id, this.customerMembers);
    const protocol = saved.transport === 'protocol';
    const canWake = board.customers ? !!this.config.hooks?.wakeCustomer : conversationKept && !!resumeId && (protocol || !!(saved.agent && this.config.agents[saved.agent]?.resume));
    const card: Card = { ...baseCard(saved.id, 'session', board, saved.id), ...fields, heldCount: held?.length || undefined, board: board.id, session: protocol ? saved.id : null,
      sessionId: protocol ? resumeId : saved.sessionId, agentState: 'gone', size: null, activity: { state: 'none' }, workingSince: null,
      asleep: !!sleptAt, canWake, canMessage: canWake, conversationKept, conversation: this.hasConversation({ kind: saved.kind, agent: saved.agent || null, segments: saved.segments }) && !!resumeId };
    this.placeCard(card, { running: false, screenWorking: false, terminalWaiting: false, goneAt: saved.goneSince || null });
    card.markedUnread = unreadReason === 'manual' || undefined;
    if (unreadReason) card.dot = true;
    card.stuck = legacyStuck(this.stuckReason(card), card);
    return card;
  }
  async endCard(id: string, force = false, expected?: { sessionId: string; sessionCreated: string }) {
    return this.transition(id, async () => {
      const { card, stopped } = await this.checkRemoval(id, force, expected);
      const at = this.clock().toISOString();
      await this.saveRemoval(id, { board: card.board, sessionId: card.sessionId, sessionCreated: card.sessionCreated,
        closedAt: at, goneSince: at, seenAt: at, delivery: null, repliedAt: undefined }, stopped);
      return this.card(id)!;
    });
  }
  async closeCard(id: string, force = false, expected?: { sessionId: string; sessionCreated: string }) { return this.endCard(id, force, expected); }
  async reopenCard(id: string) {
    return this.transition(id, async () => {
      await this.requireConversation(id);
      let wakeAt: string | undefined;
      await this.saveEdit(() => {
        const card = this.card(id);
        if (!card) throw new Error('card not found');
        if (card.kind !== 'session' || !this.config.boards.find(item => item.id === card.board)?.groups.includes('archived')) throw new Error('cannot reopen');
        if (!card.closedAt) return;
        const at = this.clock().toISOString();
        if (card.canWake) { wakeAt = at; return; }
        return { card: { id, fields: { closedAt: null, reopenedAt: at, seenAt: at } },
          publish: () => {
            if (this.refreshPromise) this.removedDuringRefresh.add(id);
            this.publishRow(this.restingCard(this.store.cards[id], true));
          } };
      });
      if (!wakeAt) return this.card(id)!;
      // Starting a session can itself save. Never hold the writer across it.
      const reopened = await this.wake(id, 'reabrir');
      await this.store.set({ ...this.store.cards[id], reopenedAt: wakeAt });
      return reopened;
    });
  }
  async move(id: string, to: unknown, before: unknown = null, expected?: { sessionId: string; sessionCreated: string }) {
    const card = this.card(id); if (!card) throw new Error('card not found');
    if (card.kind === 'note' && to === 'working') throw new Error('invalid move');
    if (before !== null && typeof before !== 'string') throw new Error('invalid before');
    const board = this.config.boards.find(item => item.id === card.board)!;
    const from = board.groups[card.column];
    if (to === from) return this.order(id, before);
    if (!['rest', 'archived', 'working'].includes(String(to))) throw new Error('invalid column');
    if (before !== null && !this.state.cards.some(other => other.id === before && other.board === card.board && board.groups[other.column] === to)) throw new Error('different column');
    if (to === 'rest' && from === 'you') {
      if (card.questions.length || card.why === 'question') throw new Error('has open questions');
      await this.store.set({ ...(this.store.cards[id] || card), seenAt: this.clock().toISOString(), delivery: null, repliedAt: undefined });
      await this.refresh();
    } else if (to === 'archived' && card.kind === 'note') {
      await this.editCard(id, { closedAt: this.clock().toISOString() }); await this.refresh();
    } else if (to === 'archived') { const ended = await this.endCard(id, false, expected); return before !== null ? this.order(ended.id, before) : ended; }
    else if (to === 'working') throw new Error('only the session decides it is working');
    else throw new Error('invalid move');
    if (before !== null) return this.order(id, before);
    return this.card(id)!;
  }
  async deleteCard(id: string, force = false, expected?: { sessionId: string; sessionCreated: string }) {
    return this.transition(id, async () => {
      const card = this.card(id); if (!card) return;
      if (card.kind === 'note') { await this.removeNote(id); return; }
      let stopped: boolean;
      try { ({ stopped } = await this.checkRemoval(id, force, expected)); }
      catch (error) {
        // A concurrent delete can win while this call is checking the pane.
        if (this.store.cards[id]?.deletedAt) return;
        throw error;
      }
      if (this.store.cards[id]?.deletedAt) return;
      const deletedAt = this.clock().toISOString();
      try { await this.saveRemoval(id, { board: card.board, deletedAt, goneSince: deletedAt }, stopped); }
      catch (error) { if (!stopped && this.store.cards[id]?.deletedAt) return; throw error; }
    });
  }
  private async remoteDeleted() {
    const hosts = this.hosts;
    if (!hosts || this.config.hostMode) return [];
    await Promise.all((this.config.hosts || []).map(host => hosts.readDeleted(host.id).catch(() => {})));
    return [...hosts.deleted].flatMap(([host, items]) => items.map(item => ({ host, item })));
  }
  async deletedCards(): Promise<DeletedCard[]> {
    const kept = conversationCheck(this.config);
    const hidden = Object.values(this.store.cards).filter(card => card.deletedAt && purgeAt(card.deletedAt) > this.clock().toISOString());
    const local = await Promise.all(hidden.map(async card => ({
      id: card.id, name: card.name || card.title || card.id, board: card.board!, agent: card.agent ?? null, deletedAt: card.deletedAt!,
      purgeAt: purgeAt(card.deletedAt!), wasArchived: !!card.closedAt, conversationKept: await kept(card),
    })));
    const remote = await this.remoteDeleted();
    return [...local, ...remote.map(row => row.item)].sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  }
  async restoreCard(id: string): Promise<Card> {
    return this.transition(id, async () => {
      const saved = this.store.cards[id];
      if (!saved && this.hosts && !this.config.hostMode) {
        const host = this.hosts.cardHost(id) || (await this.remoteDeleted()).find(row => row.item.id === id)?.host;
        if (host) {
          const card = await this.hosts.call(host, 'POST', `/api/cards/${encodeURIComponent(id)}/restore`) as Card;
          this.setRemoteCards(host, [...(this.remoteCards.get(host) || []).filter(item => item.id !== id), card]);
          return { ...card, host };
        }
      }
      // Slow probes stay outside the writer. Decide whether to restore only
      // once the previous edit (including a pending delete) has committed.
      const [kept, live] = await Promise.all([conversationCheck(this.config)(saved), panes(this.config)]);
      await this.saveEdit(() => {
        const current = this.store.cards[id];
        if (!current || current.kind !== 'session') throw new Error('card not found');
        if (!current.deletedAt) {
          if (!this.card(id)) throw new Error('card not found');
          return;
        }
        const at = this.clock().toISOString();
        if (purgeAt(current.deletedAt) <= at) throw new Error('card not found');
        const fields = { deletedAt: undefined, restoredAt: at, sleptAt: at, seenAt: at, repliedAt: undefined, reopenedAt: current.closedAt ? current.reopenedAt : at };
        return { card: { id, fields }, publish: () => {
          if (this.refreshPromise) this.removedDuringRefresh.add(id);
          const card = this.restingCard(this.store.cards[id], kept);
          if (live.some(pane => pane.session === id)) {
            this.flagSessionConflict(card);
            if (!this.state.others.some(other => other.session === id)) this.state = { ...this.state, others: [...this.state.others, { session: id }] };
          }
          this.publishRow(card);
        } };
      });
      return this.card(id)!;
    });
  }
  private async purgeDeleted() {
    const now = this.clock().toISOString();
    for (const { id, deletedAt } of Object.values(this.store.cards)) {
      if (!deletedAt || purgeAt(deletedAt) > now) continue;
      // A thread can have switched back to terminal after using protocol.
      // Only generated session ids may address a protocol directory.
      if (/^[\w-]{1,100}$/.test(id)) {
        try { await rm(protocolDir(this.store, id), { recursive: true, force: true }); }
        catch { continue; } // retain the reservation and retry next pass
      }
      for (const key of Object.keys(this.store.order)) this.store.order[key] = this.store.order[key].filter(item => item !== id);
      await this.removeSessionRecord(id);
    }
  }
  availableName(base: string, display = false) {
    const reserved = new Set<string>();
    const taken = new Set<string>();
    const key = (value: string) => normalizeSessionName(value) || value.trim().toLowerCase();
    for (const card of [...Object.values(this.store.cards), ...[...this.remoteCards.values()].flat()]) {
      for (const value of [card.id, card.session, card.name]) if (value) {
        taken.add(key(value));
        if ('deletedAt' in card && card.deletedAt) reserved.add(key(value));
      }
    }
    for (const items of this.hosts?.deleted?.values() || []) for (const card of items) {
      for (const value of [card.id, card.name]) { reserved.add(key(value)); taken.add(key(value)); }
    }
    if (!base || !reserved.has(key(base))) return base;
    let name = base;
    for (let n = 2; taken.has(key(name)) || this.state.others.some(item => item.session === name) || this.config.routines?.some(item => item.session === name); n++) {
      const suffix = (display ? ' ' : '-') + n;
      name = base.slice(0, 48 - suffix.length) + suffix;
    }
    return name;
  }
  async missingCard(id: string, text: unknown) { const card = this.card(id); if (!card) throw new Error('card not found'); if (typeof text !== 'string' || !text.trim()) throw new Error('text required'); const pane = this.pane(id); if (!pane) throw new Error('session not running'); await this.sendMessageToPane(id, `${ownerTag(this.config).slice(0, -1)}, revisando tu entrega] ${text}`); await this.refresh(); return this.card(id)!; }
  history(id: string) { const card = this.store.cards[id]; if (card?.kind !== 'routine') throw new Error('card not found'); return card.history || []; }
  async answerExternal(id: string, text: unknown) { await this.answerQuestion(id, text); }
  async dismissExternal(ids: unknown) { if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new Error('invalid ids'); for (const id of ids) await this.closeQuestion(id, 'dismissed', 'owner'); }
  async patch(id: string, input: Record<string, unknown>) {
    if (this.store.cards[id]?.deletedAt) await this.waitForRestore(id);
    const current = this.card(id); if (!current) throw new Error('card not found');
    const allowed = ['board', 'column', 'work', 'touches', 'need', 'needReason', 'title', 'requestedBy', 'resultUrl', 'lastRunAt', 'pinned', 'name', 'provisional'];
    if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('invalid field');
    if (input.provisional !== undefined && (input.provisional !== true || input.name === undefined)) throw new Error('invalid provisional');
    for (const field of ['board', 'work', 'needReason', 'title', 'resultUrl', 'lastRunAt']) if (input[field] !== undefined && (typeof input[field] !== 'string' || (input[field] as string).length > (field === 'work' ? 10000 : 500))) throw new Error('invalid field');
    if (input.requestedBy !== undefined && input.requestedBy !== null && (typeof input.requestedBy !== 'string' || input.requestedBy.length > 500)) throw new Error('invalid field');
    if (input.pinned !== undefined && typeof input.pinned !== 'boolean') throw new Error('invalid pinned');
    if (input.name !== undefined) {
      if (input.name !== null && typeof input.name !== 'string') throw new Error('invalid name');
      if (typeof input.name === 'string' && /[\u0000-\u001f\u007f-\u009f]/u.test(input.name)) throw new Error('invalid name');
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (name.length > 80) throw new Error('invalid name');
      input.name = name ? this.availableName(name, true) : null;
    }
    if (typeof input.resultUrl === 'string' && input.resultUrl && !/^https?:$/.test(new URL(input.resultUrl).protocol)) throw new Error('invalid result URL');
    // Every column is derived from what the board measures; nobody places a card by hand.
    if (input.column !== undefined || input.board !== undefined) throw new Error('derived board');
    if (input.need !== undefined && input.need !== null && !['ask', 'stuck'].includes(String(input.need))) throw new Error('invalid need');
    if (input.need === 'stuck' && current.kind === 'session') throw new Error('invalid need');
    if (input.touches !== undefined && (!Array.isArray(input.touches) || input.touches.length > 100 || !input.touches.every(value => typeof value === 'string' && value.length <= 500))) throw new Error('invalid touches');
    const { provisional, ...patch } = input;
    const fields: Partial<StoredCard> = { ...patch, updatedAt: this.clock().toISOString() };
    if (input.name !== undefined) fields.nameSource = provisional ? 'first-words' : 'owner';
    if (input.work !== undefined || input.touches !== undefined || input.requestedBy !== undefined) fields.noteAt = fields.updatedAt;
    const quick = Object.keys(input).every(key => ['name', 'pinned', 'provisional'].includes(key));
    const publish = quick ? () => {
      const { name, nameSource, pinned, updatedAt } = this.store.cards[id];
      const live = this.card(id)!;
      this.publishRow({ ...live, name: name ?? null, nameSource: nameSource ?? live.nameSource, pinned: !!pinned, updatedAt });
    } : undefined;
    await this.saveEdit(() => {
      const latest = this.store.cards[id] || current;
      if (provisional && (latest.nameSource === 'owner' || latest.nameSource === 'auto')) return {};
      const card = { id, fields };
      if (typeof input.pinned !== 'boolean' || input.pinned === !!latest.pinned) return { card, publish };
      const pins = (this.store.order[BoardService.PINNED] || []).filter(other => other !== id);
      return { card, publish, order: { [BoardService.PINNED]: input.pinned ? [...(this.state.lists?.pinned ?? []).filter(other => other !== id && !pins.includes(other)), ...pins, id] : pins } };
    });
    if (!quick) await this.refresh();
    return this.card(id)!;
  }
  async recordStartedBy(id: string, session: string) {
    const card = this.card(id); if (!card) throw new Error('card not found');
    await this.store.set({ ...(this.store.cards[id] || card), startedBy: session });
    await this.refresh(); return this.card(id)!;
  }
  async note(title: string, work = '', boardId?: string, createdBy = 'owner') {
    if (typeof title !== 'string' || !title.trim() || title.length > 500 || typeof work !== 'string' || work.length > 10000 || (boardId !== undefined && (typeof boardId !== 'string' || boardId.length > 500))) throw new Error('invalid note');
    if (boardId && !this.config.boards.some(board => board.id === boardId)) throw new Error('invalid board');
    const board = this.config.boards.find(b => b.id === boardId) || this.config.boards.find(b => b.default) || this.config.boards[0];
    const card = { ...baseCard(`note-${randomUUID()}`, 'note', board, title), work, createdBy, createdAt: this.clock().toISOString() };
    await this.editCard(card.id, card); await this.refresh(); return this.card(card.id)!;
  }
  async addRoutineNote(title: unknown, work: unknown, boardId: unknown, from: unknown, session?: string) {
    if (typeof title !== 'string' || !title.trim() || title.length > 200 || typeof work !== 'string' || work.length > 10000) throw new Error('invalid note');
    if (boardId !== undefined && typeof boardId !== 'string') throw new Error('invalid board');
    const board = boardId === undefined ? this.config.boards.find(item => !item.routines && !item.customers) : this.config.boards.find(item => item.id === boardId && !item.routines && !item.customers);
    if (!board) throw new Error('invalid board');
    let requestedBy: string | null = null;
    if (from !== undefined) {
      const routine = this.config.routines?.find(item => item.id === from);
      if (!routine) throw new Error('routine not found');
      requestedBy = routine.name;
    }
    const card = { ...baseCard(`note-${randomUUID()}`, 'note', board, title.trim()), work, requestedBy, createdBy: requestedBy || session || 'una sesión', createdAt: this.clock().toISOString() };
    await this.editCard(card.id, card); await this.refresh(); return this.card(card.id)!;
  }
  async routine(action: unknown, id: unknown, status: unknown, summary: unknown, result: unknown) {
    if (typeof id !== 'string' || !this.config.routines?.some(item => item.id === id)) throw new Error('routine not found');
    const card = this.card(`routine-${id}`); if (!card) throw new Error('routine not found');
    const now = this.clock().toISOString();
    if (action === 'start') {
      if (status !== undefined || summary !== undefined || result !== undefined) throw new Error('invalid routine start');
      await this.store.set({ ...card, need: null, needReason: '', runningSince: now, waitingSince: null, lastStatus: card.lastStatus === 'missed' ? null : card.lastStatus, lastStartedAt: now, resultUrl: '', updatedAt: now });
    } else if (action === 'done') {
      if (status === undefined) status = 'ok';
      if (!['ok', 'needs', 'failed'].includes(String(status))) throw new Error('invalid status');
      if (summary === undefined) summary = '';
      if (typeof summary !== 'string' || summary.length > 240 || /[\u0000-\u001f\u007f\u2028\u2029]/.test(summary)) throw new Error('invalid summary');
      if (result === undefined) result = '';
      if (typeof result !== 'string' || result.length > 500) throw new Error('invalid result URL');
      if (result && !validManualLink(result)) throw new Error('invalid result URL');
      if (status === 'needs') this.automations.requireQuestion(id, card.runningSince);
      if (result) await this.keepFile(result);
      const need = status === 'needs' ? 'ask' : status === 'failed' ? 'stuck' : null;
      const previousStart = this.store.cards[card.id]?.lastStartedAt;
      const next = { ...card, history: this.store.cards[card.id]?.history || card.history, need, needReason: status === 'needs' ? summary : status === 'failed' ? summary || 'Falló' : '', runningSince: null, waitingSince: null, lastRunAt: now, lastStatus: status as Card['lastStatus'], lastSummary: summary, resultUrl: result, lastStartedAt: previousStart?.slice(0, 10) === now.slice(0, 10) ? previousStart : now, updatedAt: now } as Card;
      // A file of the day becomes a card link, so the file endpoint serves it like a delivery page.
      if (result.startsWith('/')) addLink(next, result.split('/').at(-1)!, result, now);
      this.recordHistory(next, this.historyEntry(card, status as HistoryEntry['status'], summary, result, now));
      await this.store.set(next);
    } else throw new Error('invalid routine action');
    await this.refresh(); return this.card(card.id)!;
  }
  async attachSession(id: string) {
    if (this.card(id)) return this.card(id)!;
    const pane = (await panes(this.config)).find(item => item.session === id);
    if (!pane) throw new Error('session not running');
    await this.store.set({ ...baseCard(id, 'session', boardFor(this.config, id, this.customerMembers), id), sessionId: pane.sessionId, sessionCreated: pane.sessionCreated });
    await this.refresh();
    return this.card(id)!;
  }
  /** A note started into a new session stays archived with `givenTo`, like a given note, so its pending can be started again by id. */
  async archiveNote(id: string, givenTo: string) { const note = this.card(id); if (note?.kind !== 'note') throw new Error('not a note'); await this.store.set({ ...(this.store.cards[id] || note), givenTo, closedAt: this.clock().toISOString() }); await this.refresh(); }
  async removeNote(id: string) { if (this.card(id)?.kind !== 'note') throw new Error('not a note'); await this.editCard(id, null); await this.refresh(); }
  private notifyQuestion(q: StoredQuestion) {
    if (!this.config.hooks?.notifyQuestion || q.closedAt || q.notifyId || q.notifyError?.startsWith('silent') || this.notifying.has(q.id) || (q.notifyAttempts || 0) >= 3 || q.notifyLastAttemptAt && this.clock().getTime() - Date.parse(q.notifyLastAttemptAt) < 600000) return;
    const wait = q.notifyAfter ? Date.parse(q.notifyAfter) - this.clock().getTime() : 0;
    if (wait > 0) {
      if (!this.noticeTimers.has(q.id)) {
        const timer = setTimeout(() => { this.noticeTimers.delete(q.id); this.notifyQuestion(q); }, wait);
        timer.unref(); this.noticeTimers.set(q.id, timer);
      }
      return;
    }
    const timer = this.noticeTimers.get(q.id);
    if (timer) { clearTimeout(timer); this.noticeTimers.delete(q.id); }
    this.notifying.add(q.id);
    this.notifyQueue.push(q);
    this.drainNotices();
  }
  private drainNotices() {
    while (this.notifyRunning < 2 && this.notifyQueue.length) {
      const q = this.notifyQueue.shift()!;
      this.notifyRunning++;
      void this.runNotice(q).finally(() => { this.notifyRunning--; this.notifying.delete(q.id); this.drainNotices(); });
    }
  }
  private async runNotice(q: StoredQuestion) {
    if (q.closedAt || q.notifyId || q.notifyError?.startsWith('silent')) return;
    const controller = new AbortController(); this.notifyAborts.set(q.id, controller);
    try {
      q.notifyAttempts = (q.notifyAttempts || 0) + 1; q.notifyLastAttemptAt = this.clock().toISOString(); q.notifyError = 'pending';
      await this.store.save();
      if (q.closedAt || q.notifyId) return;
      const origin = this.config.publicUrl || this.config.auth.publicOrigin;
      if (!origin) throw new Error('public board URL required for question notices');
      const route = q.storedPage ? `pagina/${q.id}` : `card/${q.cardId || q.session}`;
      const payload = { ...q, label: q.label || '', question: this.publicQuestion(q), boardUrl: `${origin}/#/${route}` };
      // The sender itself allows 45 s for typing and 45 s for the send; a shorter limit gave up on notices that then arrived.
      const receipt = JSON.parse(await runHook(this.config.hooks!.notifyQuestion!, [JSON.stringify(payload)], 120000, controller.signal));
      if (q.closedAt) return;
      if (q.notifyId) { delete q.notifyError; await this.store.save(); return; }
      if (typeof receipt?.notifyId !== 'string' || !receipt.notifyId) throw new Error('missing notifyId');
      q.notifyId = receipt.notifyId; delete q.notifyError; await this.store.save();
    } catch { if (!q.closedAt) { q.notifyError = 'notify failed'; await this.store.save(); console.error('notifyQuestion hook failed'); } }
    finally { this.notifyAborts.delete(q.id); }
  }
  // `askedAt`, `silent`, `notifyId` and `legacyId` serve the one-time move of open ask-owner questions: they keep
  // their original time, send no new notice (the owner already got one when they were asked), keep that notice's
  // id so a reply quoting it closes the moved question, and make a rerun return the question already moved.
  async ask(id: string, text: string, recommendation?: string, context?: string, page?: string, label?: string, options: { askedAt?: string; silent?: boolean; notifyId?: unknown; legacyId?: unknown; pageKey?: string; for?: unknown; due?: unknown; amount?: unknown; impact?: unknown; factsBy?: string; options?: unknown; recommended?: unknown; multi?: unknown; message?: unknown } = {}) {
    if (this.card(id)?.kind === 'note') throw new Error('notes cannot ask');
    // A moved legacy ask (legacyId) may belong to a session that is asleep or gone: it is kept like an imported ask, by
    // session name and without a card, until the session has one.
    if (this.store.cards[id]?.deletedAt || !this.card(id) && options.legacyId === undefined) throw new Error('card not found');
    for (const field of ['notifyId', 'legacyId'] as const) {
      const value = options[field];
      if (value === undefined) continue;
      if (!options.silent) throw new Error(`${field} requires silent`);
      if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error(`invalid ${field}`);
    }
    const legacyId = options.legacyId as string | undefined;
    const moved = legacyId === undefined ? undefined : Object.values(this.store.questions).find(q => q.legacyId === legacyId);
    if (moved) return this.publicQuestion(moved);
    if (options.notifyId !== undefined && Object.values(this.store.questions).some(q => !q.closedAt && q.notifyId === options.notifyId)) throw new Error('notifyId in use');
    const askedAt = options.askedAt === undefined ? this.clock().toISOString() : options.askedAt;
    if (typeof askedAt !== 'string' || !Number.isFinite(Date.parse(askedAt)) || Date.parse(askedAt) > this.clock().getTime() + 60000) throw new Error('invalid question');
    if (typeof text !== 'string' || !text.trim() || text.length > 10000 || [recommendation, context, label].some(value => value !== undefined && (typeof value !== 'string' || value.length > 10000))) throw new Error('invalid question');
    const pageBody = page === undefined ? undefined : await this.pageBytes(page);
    const forCard = this.questionFor(id, options.for);
    const facts = parseQuestionFacts(options as Record<string, unknown>, this.config.ownerTimeZone ?? 'UTC', this.config.defaultQuestionCurrency ?? 'USD');
    const message = parseQuestionMessage(options.message);
    // a message question answers Enviar / No enviar (and his own version of the text); other answers go in the text he edits
    if (message && (options.options !== undefined || options.multi)) throw new Error('a message question offers Enviar and No enviar; put any other version in the text the owner can edit');
    const choices = message ? { options: messageOptions(options.recommended) } : parseQuestionOptions(options.options, options.recommended, options.multi);
    const question: StoredQuestion = { id: randomUUID(), cardId: this.card(id) ? id : null, ...(forCard ? { for: forCard } : {}), session: this.card(id)?.session || id, text: text.trim(), recommendation, context, askedAt: new Date(askedAt).toISOString(), ...facts, ...choices, ...(choices.options ? { optionsBy: 'session' } : {}), ...(message ? { message } : {}), ...(Object.keys(facts).length ? { factsBy: options.factsBy || id, factsAt: this.clock().toISOString() } : {}), ...(page ? { storedPage: true, pageDrafts: pageBody!.includes(this.pageSyncObject()) && !pageBody!.includes('forja-page-answer') } : {}), ...(options.pageKey ? { pageKey: options.pageKey } : {}), ...(label ? { label } : {}), ...(options.silent ? { notifyError: 'silent migration' } : { notifyAfter: new Date(this.clock().getTime() + 60000).toISOString() }), ...(typeof options.notifyId === 'string' ? { notifyId: options.notifyId } : {}), ...(legacyId ? { legacyId } : {}), via: 'board' };

    if (page) {
      await mkdir(dirname(this.pagePath(question.id)), { recursive: true, mode: 0o700 });
      await writeFile(this.pagePath(question.id), pageBody!, { flag: 'wx', mode: 0o600 });
    }
    let landed: StoredQuestion | undefined;
    const due: StoredQuestion[] = [], superseded: StoredQuestion[] = [];
    try {
      await this.saveEdit(() => {
        // Another import or deletion can finish during page I/O or a queued write.
        const existing = Object.values(this.store.questions);
        if (legacyId) landed = existing.find(q => q.legacyId === legacyId);
        if (landed) return;
        if (this.store.cards[id]?.deletedAt) throw new Error('card not found');
        if (question.notifyId && existing.some(q => !q.closedAt && q.notifyId === question.notifyId)) throw new Error('notifyId in use');
        if (!options.silent) for (const previous of existing) {
          if (previous.session !== question.session || previous.closedAt || !previous.notifyAfter || previous.notifyAttempts || previous.notifyId || previous.notifyError) continue;
          (Date.parse(previous.notifyAfter) <= this.clock().getTime() ? due : superseded).push(previous);
        }
        return { ask: { question, superseded } };
      });
    } finally {
      if (page && !this.store.questions[question.id]) await unlink(this.pagePath(question.id)).catch(() => {});
    }
    if (landed) return this.publicQuestion(landed);
    for (const previous of superseded) {
      const timer = this.noticeTimers.get(previous.id);
      if (timer) clearTimeout(timer);
      this.noticeTimers.delete(previous.id);
    }
    for (const previous of due) this.notifyQuestion(previous);
    await this.refresh().catch(() => console.error('refresh after saved question failed'));
    return this.card(this.questionCard(question.id) || '')?.questions.find(item => item.id === question.id) || this.publicQuestion(question);
  }
  async publishPage(id: string, file: unknown, title: unknown, key: unknown, text: unknown, recommendation: unknown, context: unknown) {
    if (typeof file !== 'string' || typeof title !== 'string' || !title.trim() || title.length > 10000 ||
        key !== undefined && (typeof key !== 'string' || !key.trim() || key.length > 10000) ||
        text !== undefined && (typeof text !== 'string' || !text.trim() || text.length > 10000) ||
        [recommendation, context].some(value => value !== undefined && (typeof value !== 'string' || value.length > 10000))) throw new Error('invalid page');
    const pageKey = key === undefined ? resolve(file) : key as string;
    const body = await this.pageBytes(file);
    const session = this.card(id)?.session || id;
    const existing = Object.values(this.store.questions).find(q => q.session === session && q.pageKey === pageKey && q.storedPage && !q.closedAt);
    if (existing) {
      const path = this.pagePath(existing.id);
      const staged = `${path}.${randomUUID()}`;
      await writeFile(staged, body, { flag: 'wx', mode: 0o600 });
      try { await rename(staged, path); } catch (error) { await unlink(staged).catch(() => {}); throw error; }
      existing.text = (text as string | undefined)?.trim() || title.trim();
      existing.label = title.trim(); existing.recommendation = recommendation as string | undefined;
      existing.context = context as string | undefined;
      existing.pageDrafts = body.includes(this.pageSyncObject()) && !body.includes('forja-page-answer');
      await this.store.save(); await this.refresh();
      return { questionId: existing.id, url: this.pageUrl(existing.id), updated: true };
    }
    const question = await this.ask(id, (text as string | undefined)?.trim() || title.trim(), recommendation as string | undefined, context as string | undefined, file, title.trim(), { pageKey });
    return { questionId: question.id, url: this.pageUrl(question.id), updated: false };
  }
  private pageUrl(id: string) { return `${this.config.publicUrl || ''}/#/pagina/${id}`; }
  pageAnswers(ref: unknown) {
    const id = this.pageReference(ref);
    const page = Object.values(this.store.walkPages).find(item => item.id === id || item.erpId === id);
    const q = (this.store.questions[id]?.storedPage ? this.store.questions[id] : undefined) || (page &&
      (Object.values(this.store.questions).find(item => item.storedPage && item.pageId === page.id && !item.closedAt) ||
      Object.values(this.store.questions).find(item => item.storedPage && item.pageId === page.id)));
    if (!q && !page) throw new Error('page not found');
    const answer = q && [...this.store.answers].reverse().find(item => item.questionId === q.id);
    const state: 'open' | 'answered' | 'closed' = answer || q?.pendingAnswer && !q.pendingAnswer.uncertain ? 'answered' : q?.closedAt ? 'closed' : 'open';
    return { questionId: q?.id || page!.id, state, answer: answer?.text || q?.pendingAnswer?.deliveredText || q?.pendingAnswer?.text || null,
      saved: q?.savedAnswers ?? page?.savedAnswers ?? null, answeredAt: answer?.answeredAt || null, ...(answer?.routed || q?.pendingAnswer?.routed ? { routed: answer?.routed || q?.pendingAnswer?.routed } : {}) };
  }
  pageReference(ref: unknown) {
    if (typeof ref !== 'string' || !ref.trim()) throw new Error('page not found');
    const raw = ref.trim();
    if (!raw.includes('/') && !raw.includes('#')) return raw;
    let url: URL;
    try { url = new URL(raw, 'https://board.invalid'); } catch { throw new Error('page not found'); }
    const path = url.hash.match(/^#\/pagina\/([\w-]+)$/)?.[1] || url.pathname.match(/^\/pages\/([\w-]+)$/)?.[1] || url.pathname.match(/^\/w\/([\w-]+)$/)?.[1];
    if (!path) throw new Error('page not found');
    return path;
  }
  private async deliverLine(q: StoredQuestion, line: string, text: string) {
    const session = this.resolveSession(q.session);
    const id = q.cardId || this.cardForSession(session);
    const pending = q.pendingAnswer;
    let dispatched = false;
    const reserve: ReserveAnswer = async (target, check) => {
      await this.saveEdit(() => {
        if (q.closedAt || q.pendingAnswer !== pending) throw new Error('question already answered');
        return { question: { row: q, fields: { answerAttempt: { session: id, at: Date.now(), target } } } };
      });
      if (q.closedAt || q.pendingAnswer !== pending) throw new Error('question already answered');
      if (check) await check();
      dispatched = true;
      if (target?.transport === 'terminal' && check) return () => {
        if (q.closedAt || q.pendingAnswer !== pending || this.closing.has(q.id)) throw new Error('delivery uncertain');
        return checkTerminalDraft(this, id, target);
      };
    };
    try {
      if (q.externalId) {
        if (!this.config.hooks?.answerExternalAsk) throw new Error('hook unavailable');
        await reserve();
        await runHook(this.config.hooks.answerExternalAsk, [q.externalId, text], 20000);
      } else if (this.card(id)) await this.messageToSession(id, line, 0, true, true, reserve);
      else {
        const pane = this.livePanes.get(session);
        if (!pane && !this.config.hooks?.messageSession) throw new Error('session not running');
        await reserve(pane ? await terminalAttempt(this, id, pane, line) : undefined);
        if (pane) await this.sendToUnboundPane(pane, line);
        else await runHook(this.config.hooks!.messageSession!, [session, line], 20000);
      }
    } catch (error) {
      if (dispatched && !(error instanceof WorkerRefusal || error instanceof HookRefusal)) throw new Error('delivery uncertain');
      delete q.answerAttempt;
      throw error;
    }
  }
  // How a message reaches the card's session, or null when nothing can receive one (the card's `canMessage`: the web
  // offers no composer then): its running pane, the customer delivery hook, or a routine's own session, started with
  // the message as its first task when it is not running (the same start as `forge routine run`).
  // A program or routine whose agent is gone and that can wake is woken first (iteration 12).
  private messageRoute(card: Card): 'pane' | 'hook' | 'wake' | 'routine' | null {
    if (card.kind === 'note') return null;
    if (card.transport === 'protocol') return card.agentState === 'gone' ? card.canWake ? 'wake' : null : 'pane';
    const pane = this.pane(card.id);
    if (pane && card.agentState !== 'gone') return 'pane';
    const customers = !!this.config.boards.find(board => board.id === card.board)?.customers;
    if (customers && this.config.hooks?.messageSession) return 'hook';
    if (card.canWake && (card.kind === 'session' || card.kind === 'routine')) return 'wake';
    if (card.kind === 'routine' && !pane && this.config.routines?.some(routine => `routine-${routine.id}` === card.id && routine.session)) return 'routine';
    return null;
  }
  /** Starts a routine's session with its first task, or fails when it cannot. */
  async startRoutineSession(id: string, task: string) {
    const routine = this.config.routines?.find(item => item.id === id);
    if (!routine?.session) throw new Error('routine has no session');
    const agentId = routine.agent ?? Object.keys(this.config.agents)[0];
    return createSession(this, { name: routine.session, task, agent: agentId, model: routine.model ?? this.config.agents[agentId].models[0], account: 'auto', ...(this.automations.has(id) ? { dir: this.automations.directory(id) } : {}) }, `routine-${routine.id}`);
  }
  private async sendToUnboundPane(pane: Pane, line: string) {
    if (atShell(pane)) await send(this.config, pane.id, line);
    else await automaticSend(this.config, pane.id, line);
  }
  /** The board snapshot can lag an exited CLI. Recheck the bound process before any terminal delivery. */
  private async liveTerminalAgent(id: string) {
    const source = this.conversationSource(id);
    if (source?.pid && this.pane(id) && (await processes([source.pid])).some(proc => proc.pid === source.pid)) return true;
    // A new pane or a restarted CLI may not be in the last board snapshot. Check only this pane's process tree;
    // a send must not queue behind a full refresh of unrelated sessions.
    const pane = this.pane(id), kind = this.card(id)?.agent;
    if (!pane || !kind) return false;
    const current = (await panes(this.config)).find(item => item.id === pane.id && item.sessionId === pane.sessionId && !item.dead);
    if (!current) return false;
    const agent = (await detectAgents(this.config, [current], await processes([current.pid]))).get(current.pid);
    if (!agent || agent.kind !== kind) return false;
    this.paneByCard.set(id, current);
    if (agent.home) this.conversationAgents.set(id, { home: agent.home, pid: agent.pid });
    return true;
  }
  /** A customer's session is woken by its own hook, which answers the account choice itself. */
  private answersAccountChoice(id: string) {
    const card = this.card(id);
    return card?.agent === 'claude' && card.transport !== 'protocol' && !this.config.boards.find(item => item.id === card.board)?.customers;
  }
  async ensureLiveTerminal(id: string, reason = 'mensaje') {
    if (await this.liveTerminalAgent(id)) {
      // Whoever resumed it may have left it on the account choice, which refuses every message.
      const pane = this.answersAccountChoice(id) && this.pane(id);
      if (pane && ownerMoveKey(await paneText(this.config, pane.id).catch(() => ''))) await passAccountChoice(this.config, pane.id, 30000);
      return;
    }
    const card = this.card(id);
    if (card?.agentState === 'gone' || !this.pane(id)) await this.wakeReady(id, reason);
    else throw new Error('session not running');
    if (!(await this.liveTerminalAgent(id))) throw new Error('session not running');
  }
  async assertLiveTerminal(id: string) {
    if (!(await this.liveTerminalAgent(id))) throw new Error('session not running');
  }
  async sendMessageToPane(id: string, line: string, waitMs = 0, replace = false, requireSource = true, switching: false | 'handoff' | 'held' = false, reserve?: ReserveAnswer) {
    const pane = this.pane(id)!;
    const kind = this.card(id)?.agent;
    if (kind === 'claude' || kind === 'codex') await automaticSend(this.config, pane.id, line, this.conversationSource(id), waitMs, replace, kind,
      reserve && (async check => reserve(await terminalAttempt(this, id, pane, line), check)), switching);
    else {
      await reserve?.(await terminalAttempt(this, id, pane, line));
      await send(this.config, pane.id, line);
    }
    if (requireSource && (kind === 'claude' || kind === 'codex')) await this.assertLiveTerminal(id).catch(error => { throw switching ? new Error('delivery uncertain') : error; });
  }
  // The owner who triggers an account move goes first. Keep the failed
  // turn's token on the continuation, even when the owner send is refused.
  async withProtocolReady<T>(id: string, line: string, owner: boolean, send: () => Promise<T>) {
    const afterOwner: DeferredContinuation | undefined = owner ? {} : undefined;
    try {
      if (this.card(id)?.agentState === 'gone' || await this.protocolAccountLost(id)) {
        await this.wakeReady(id, `mensaje: ${line.slice(0, 80)}`, afterOwner);
      }
      return await send();
    } finally { await afterOwner?.send?.().catch(() => console.error(`account continuation of ${id} failed`)); }
  }
  private limitProbes = new Set<string>();
  private async messageToSession(id: string, line: string, waitMs = 0, replace = false, allowRoutineStart = true, reserve?: ReserveAnswer) {
    const running = this.switchJobs.get(id);
    if (running && waitMs > 0) await running.promise.catch(() => {});
    this.assertNotSwitching(id);
    if (this.store.cards[id]?.pendingWakeSwitch) await this.wakeReady(id, `mensaje: ${line.slice(0, 80)}`);
    const card = this.card(id); if (!card) throw new Error('card not found');
    if (card.transport === 'protocol') return this.withProtocolReady(id, line, replace, async () => {
      const status = reserve && await protocolStatus(this.store, id);
      // Only thread sends reserve without replacing the owner's draft.
      // Permit a single probe after a transient limit on the same home.
      let probe = false;
      if (!replace && status?.state === 'idle' && status.limit && status.limit.agent === card.agent) {
        const last = await protocolLastTurn(this.store, id);
        if (last?.status === 'failed') {
          if (this.limitProbes.has(id) ||
              this.clock().getTime() - Date.parse(last.at || '') < LIMIT_RETRY_MS) throw new Error(NO_ACCOUNT);
          this.limitProbes.add(id);
          probe = true;
        }
      }
      try {
        const target = reserve && protocolAttempt(status?.nativeId || this.store.cards[id]?.resumeId || id, [], status);
        await reserve?.(target);
        return await protocolRequest(this.store, id, { cmd: 'send', text: line, ...(target?.worker ?
          { worker: target.worker, nativeId: target.nativeId, deliveryId: target.token } : {}) });
      } finally { if (probe) this.limitProbes.delete(id); }
    });
    // Keep the original route through readiness. A sleeping customer with
    // both hooks needs the wake to finish before the message hook runs.
    let route = this.messageRoute(card);
    if ((route !== 'hook' || this.config.hooks?.wakeCustomer) && (card.agent === 'claude' || card.agent === 'codex')) {
      await this.ensureLiveTerminal(id, `mensaje: ${line.slice(0, 80)}`);
      if (route !== 'hook') route = 'pane';
    }
    if (route === 'pane') { await this.sendMessageToPane(id, line, waitMs, replace, true, false, reserve); return; }
    if (route === 'hook') { await reserve?.(); await runHook(this.config.hooks!.messageSession!, [card.session || card.id, line], 20000); return; }
    if (route === 'wake') { await this.wakeReady(id, `mensaje: ${line.slice(0, 80)}`); await this.sendMessageToPane(id, line, waitMs, replace, true, false, reserve); return; }
    if (route === 'routine' && allowRoutineStart) { await reserve?.(); await this.startRoutineSession(id.slice('routine-'.length), line); return; }
    throw new Error('session not running');
  }
  // The terminal account mover owns the process. Keep the send in flight
  // until the same conversation is bound to the replacement, without typing
  // into a usage prompt or starting a competing resume.
  private async followTerminalMove(card: Card) {
    const id = card.id, pane = this.pane(id), source = this.conversationSource(id);
    if (!pane || pane.dead || !source?.pid || !usageWall(await paneScreen(this.config, pane.id))) return;
    if (!source.id) throw new Error('usage limit: conversation not bound');
    await new Promise<void>((resolve, reject) => {
      const finish = () => { off(); clearTimeout(timer); clearTimeout(grace); };
      let gracePassed = false;
      const check = () => {
        const next = this.conversationSource(id);
        if (!next?.pid) {
          const current = this.pane(id);
          if (!gracePassed || this.card(id)?.agentState !== 'gone' || current && !current.dead && !atShell(current)) return;
        }
        if (next?.pid === source.pid && !gracePassed) return;
        finish();
        if (next?.id !== source.id || this.card(id)?.agent !== card.agent) reject(new Error('stale session'));
        else resolve();
      };
      const off = this.subscribe(check);
      const timeout = routineDraftWait();
      // Old limits remain in the scrollback after the account resets. Give a
      // mover time to start, then let automaticSend check the live composer.
      const grace = setTimeout(async () => {
        if (!await this.liveTerminalAgent(id).catch(() => false)) {
          try { await this.refresh(); }
          catch (error) { finish(); reject(error); return; }
        }
        gracePassed = true;
        check();
      }, Math.min(1500, timeout / 2));
      const timer = setTimeout(() => { finish(); reject(new Error('usage limit: account did not move')); }, timeout);
      check();
    });
    if (this.card(id)?.agentState === 'gone') await this.ensureLiveTerminal(id);
    const current = this.pane(id);
    if (!current || this.card(id)?.agent !== card.agent || (await terminalAttempt(this, id, current, '')).nativeId !== source.id) throw new Error('stale session');
  }
  async sendThreadMessage(id: string, line: string, key: string = randomUUID()) {
    const card = this.card(id); if (!card || !['session', 'routine'].includes(card.kind)) throw new Error('card not found');
    if (line.length > 60000) throw new Error('invalid text');
    await this.store.sendOnce(id, key, { text: line },
      (attempt, at) => recoverSend(this, id, line, attempt, at),
      async reserve => {
        this.assertNotSwitching(id);
        if (card.transport !== 'protocol' && (card.agent === 'claude' || card.agent === 'codex')) await this.followTerminalMove(card);
        const result = await this.messageToSession(id, line, routineDraftWait(), false, true, async (attempt, check) => {
          await reserve!(attempt ?? { transport: 'external' }, check);
          if (attempt?.transport === 'terminal' && check) return () => checkTerminalDraft(this, id, attempt, ownTyped);
        });
        return result ?? { ok: true };
      });
    return this.card(id)!;
  }
  /** Wakes a gone program or routine and waits until it is ready; lines for the same card share one wake. */
  async wakeReady(id: string, reason = 'mensaje', afterOwner?: DeferredContinuation) {
    let running = this.waking.get(id);
    if (!running) {
      running = (async () => {
        const card = this.card(id); if (!card) throw new Error('card not found');
        const routine = card.kind === 'routine' ? this.config.routines?.find(item => `routine-${item.id}` === id) : undefined;
        const started = Date.now(), slept = !!this.store.cards[id]?.sleptAt;
        let woken: Card;
        try {
          try { woken = await this.startWakeOnce(id, afterOwner); }
          catch (error) { if ((error as Error).message !== 'session running') throw error; woken = this.card(id)!; }
          const kind = woken.agent || card.agent || routine?.agent || Object.keys(this.config.agents)[0];
          if (woken.transport !== 'protocol') await waitForSessionReady(this, id, kind, routine?.session || id);
          const settingDeadline = Date.now() + 10000;
          while (this.store.cards[id]?.pendingHarnessSetting && this.card(id)?.agentState === 'idle' && Date.now() < settingDeadline) {
            if (!this.applyingSettings.has(id)) await this.applyPendingHarnessSetting(id);
            if (this.store.cards[id]?.pendingHarnessSetting) await new Promise(resolve => setTimeout(resolve, 50));
          }
          if (this.store.cards[id]?.pendingHarnessSetting) throw new Error('setting did not apply on wake');
          void this.logWake(id, reason, slept, started);
        } catch (error) { void this.logWake(id, reason, slept, started, error); throw error; }
      })().finally(() => this.waking.delete(id));
      this.waking.set(id, running);
    }
    await running;
    if (this.card(id)?.agentState === 'gone' || this.card(id)?.transport !== 'protocol' && !this.pane(id)) throw new Error('session not running');
  }
  private async lineRecorded(id: string, line: string, pending: { at: string }) {
    let source = this.conversationSource(id), kind = this.store.cards[id]?.agent || this.card(id)?.agent;
    const pane = !source && this.livePanes.get(id);
    if (pane && !this.card(id)) {
      const agent = (await detectAgents(this.config, [pane], await processes([pane.pid]))).get(pane.pid);
      if (agent?.home) { source = { home: agent.home, pid: agent.pid, id: undefined }; kind = agent.kind; }
    }
    return !!source && (kind === 'claude' || kind === 'codex') &&
      await recordedLine(this.config, source, kind, line, Date.parse(pending.at), pending).catch(() => false);
  }
  private answerDelivery(q: StoredQuestion) {
    const pending = q.pendingAnswer!;
    const short = (q.label || q.text).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 160);
    const selected = pending.optionIds?.map(optionId => q.options?.find(option => option.id === optionId)?.label).filter((label): label is string => !!label).join('; ');
    const answerText = q.message ? messageAnswerText(q.message, pending) : selected ? selected + (pending.text ? ` — ${pending.text}` : '') : pending.deliveredText ?? pending.text ?? '';
    return { answerText, line: `${ownerTag(this.config)} Sobre «${short}»${pending.relayedBy ? ` (lo contestó en ${pending.relayedBy})` : ''}: ${answerText}` };
  }
  private async reconcileAnswer(q: StoredQuestion) {
    const pending = q.pendingAnswer;
    if (!pending?.uncertain || q.closedAt) return false;
    const { answerText, line } = this.answerDelivery(q);
    const attempt = q.answerAttempt;
    if (attempt) {
      const { target, at, session } = attempt;
      if (!target || target.transport === 'external') return false;
      if (target.transport === 'protocol') {
        const rows = await journal(this.store, session).catch(() => []);
        if (!rows.some(row => (row.type === 'user' || row.type === 'queued') && Date.parse(row.at || '') >= at &&
          (row.deliveryId === target.token || !target.worker && !row.deliveryId && row.seq > target.seq && row.text === line &&
            this.card(session)?.sessionId === target.nativeId))) return false;
      } else {
        const { home, nativeId, kind, composed } = target;
        if (!home || !nativeId || kind !== 'claude' && kind !== 'codex' ||
          !await recordedLine(this.config, { home, id: nativeId }, kind, composed, at, attempt).catch(() => false)) return false;
      }
    } else if (!await this.lineRecorded(this.questionCard(q.id)!, line, pending)) return false;
    if (q.pendingAnswer === pending && !q.closedAt && !this.closing.has(q.id)) await this.finishAnswer(q, answerText);
    return q.closeReason === 'answered';
  }
  private async finishAnswer(q: StoredQuestion, answerText: string) {
    const { id, pendingAnswer: pending } = q;
    if (!pending || q.closedAt) return;
    this.notifyAborts.get(id)?.abort();
    if (q.externalId && !q.cardId) this.state = { ...this.state, inbox: this.state.inbox.filter(item => item.id !== q.id), inboxQuestionOrder: this.state.inboxQuestionOrder.filter(other => other !== q.id) };
    q.closedAt = this.clock().toISOString(); q.closeReason = 'answered'; delete q.pendingAnswer; delete q.answerAttempt;
    this.updateVisibleAnswer(q);
    if (q.externalId && !this.store.dismissed.includes(q.externalId)) this.store.dismissed.push(q.externalId);
    await this.store.recordAnswer(q.cardId || q.session, id, answerText, pending.routed, pending.relayedBy, pending.via);
    if (this.config.hooks?.answerQuestion && !q.externalId) void hook(this.config.hooks.answerQuestion, [id, answerText]).catch(() => console.error('answerQuestion hook failed'));
  }
  private retryPendingAnswers() {
    for (const q of Object.values(this.store.questions)) if (q.pendingAnswer && !q.pendingAnswer.uncertain && !q.closedAt && !this.questionBusy(q.id) && (!q.pendingAnswer.deliverAt || Date.parse(q.pendingAnswer.deliverAt) <= this.clock().getTime()) && (!q.pendingAnswer.nextAt || Date.parse(q.pendingAnswer.nextAt) <= this.clock().getTime())) void this.deliverPendingAnswer(q.id).catch(() => console.error(`answer ${q.id} to ${q.session} pending: retry failed`));
  }
  private async deliverPendingAnswer(id: string) {
    const q = this.store.questions[id];
    if (!q?.pendingAnswer || q.pendingAnswer.uncertain || q.closedAt || this.questionBusy(id) || q.pendingAnswer.deliverAt && Date.parse(q.pendingAnswer.deliverAt) > this.clock().getTime()) return;
    this.answering.add(id);
    const pending = q.pendingAnswer;
    const { answerText, line } = this.answerDelivery(q);
    try {
      if (!pending.sent) {
        const arrived = pending.attempts && await this.lineRecorded(this.questionCard(id)!, line, pending);
        if (q.closedAt || q.pendingAnswer !== pending) return;
        if (!arrived) await this.deliverLine(q, line, answerText);
        pending.sent = true;
        await this.store.save();
      }
      if (q.closedAt || q.pendingAnswer !== pending) return;
      await this.finishAnswer(q, answerText);
    } catch (error) {
      if (q.closedAt || q.pendingAnswer !== pending) return;
      if (q.externalId && error instanceof HookRefusal && (error.message === 'already answered' || error.message === `ask ${q.externalId} was already answered`)) {
        // The cached list predates the refusal. Only a fresh listing can reopen this ask.
        this.externalAsks = this.externalAsks.filter(ask => ask.id !== q.externalId);
        q.closedAt = this.clock().toISOString(); q.closeReason = 'answered outside';
        delete q.pendingAnswer; delete q.answerAttempt;
        this.updateVisibleAnswer(q);
        await this.store.save();
      } else {
        const reason = error instanceof Error && ['screen blocked', 'draft in composer', 'text not confirmed', 'delivery uncertain', 'session not running', 'hook unavailable', 'hook failed'].includes(error.message) ? error.message : 'delivery failed';
        pending.attempts = (pending.attempts || 0) + 1;
        if (reason === 'delivery uncertain') { pending.uncertain = true; delete pending.nextAt; }
        else pending.nextAt = new Date(this.clock().getTime() + ([10_000, 30_000, 60_000][pending.attempts - 1] ?? 120_000)).toISOString();
        await this.store.save();
        console.error(`answer ${id} to ${q.session} pending: ${reason}`);
      }
    } finally {
      this.answering.delete(id);
      const retry = q.pendingAnswer?.nextAt;
      if (!q.closedAt && retry && Date.parse(retry) <= this.clock().getTime()) queueMicrotask(() => void this.deliverPendingAnswer(id).catch(() => console.error(`answer ${id} to ${q.session} pending: retry failed`)));
    }
    await this.refresh();
  }
  async answerCardQuestion(id: string, input: unknown) {
    while (this.questionEdits.has(id) && !this.closing.has(id)) await this.questionEdits.get(id);
    const q = this.store.questions[id];
    if (!q) throw new Error('question not found');
    if (this.closing.has(id)) throw new Error('question already answered');
    if (q.closedAt || this.questionBusy(id) || q.pendingAnswer && !q.pendingAnswer.uncertain && (!q.pendingAnswer.deliverAt || Date.parse(q.pendingAnswer.deliverAt) <= this.clock().getTime())) throw new Error('already delivered');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('answer required');
    const { optionIds, text, message } = input as { optionIds?: unknown; text?: unknown; message?: unknown };
    if (optionIds !== undefined && (!Array.isArray(optionIds) || !optionIds.length || optionIds.some(value => typeof value !== 'string') || new Set(optionIds).size !== optionIds.length)) throw new Error('invalid optionIds');
    if (optionIds && (!q.options || optionIds.some(value => !q.options!.some(option => option.id === value)) || optionIds.length > 1 && !q.multi)) throw new Error('invalid optionIds for question');
    if (text !== undefined && (typeof text !== 'string' || text.length > 65536)) throw new Error('invalid answer text');
    if (!optionIds && (typeof text !== 'string' || !text.trim())) throw new Error('answer requires optionIds or text');
    // his own version of a message question's text: only with Enviar, kept byte for byte; the same text is no version
    if (message !== undefined && (!q.message || !sendsMessage(optionIds as string[] | undefined))) throw new Error('a message version goes only with Enviar on a message question');
    const version = message === undefined ? undefined : parseBubbles(message);
    const own = version && q.message && !sameBubbles(version, q.message.bubbles) ? version : undefined;
    const at = this.clock().toISOString();
    await this.acceptAnswer(q, { optionIds: optionIds as string[] | undefined, message: own, text: typeof text === 'string' ? text.trim() || undefined : undefined, at, deliverAt: at, via: 'board' });
    return this.publicQuestion(q);
  }
  async answerQuestion(id: string, value: unknown, deliveredText?: string, via = 'board', relayedBy?: string) {
    while (this.questionEdits.has(id) && !this.closing.has(id)) await this.questionEdits.get(id);
    const q = this.store.questions[id]; if (!q) throw new Error('question not found');
    if (q.closedAt || !openForOwner(q) || this.questionBusy(id)) throw new Error('question already answered');
    if (typeof value !== 'string' || !value.trim() || value.length > 65536) throw new Error('text required');
    await this.acceptAnswer(q, { text: value.trim(), at: this.clock().toISOString(), via, relayedBy, deliveredText });
    return q.cardId ? this.card(q.cardId) : { ok: true };
  }
  private async editQuestion(row: StoredQuestion, fields: Partial<StoredQuestion>, publish?: () => void) {
    const { id, pendingAnswer, closedAt } = row;
    if (this.closing.has(id)) throw new Error('question already answered');
    const write = this.saveEdit(() => {
      if (this.store.questions[id] !== row || row.pendingAnswer !== pendingAnswer || row.closedAt !== closedAt) throw new Error('question already answered');
      return { question: { row, fields }, publish };
    });
    // The writer owns any error. Waiters validate against whichever state committed.
    const settled = write.catch(() => {});
    this.questionEdits.set(id, settled);
    try { await write; }
    finally { if (this.questionEdits.get(id) === settled) this.questionEdits.delete(id); }
  }
  async undoCardAnswer(id: string) {
    const q = this.store.questions[id];
    if (!q) throw new Error('question not found');
    if (q.closedAt || this.questionBusy(id) || !q.pendingAnswer?.uncertain && (!q.pendingAnswer?.deliverAt || Date.parse(q.pendingAnswer.deliverAt) <= this.clock().getTime())) throw new Error('already delivered');
    await this.editQuestion(q, { pendingAnswer: undefined, answerAttempt: undefined });
    void this.refresh().catch(() => console.error('board refresh failed'));
    return this.publicQuestion(q);
  }
  async setQuestionOptions(id: string, input: unknown, by: 'owner' | 'backfill' | 'session') {
    const q = this.store.questions[id];
    if (!q || q.closedAt || q.pendingAnswer) throw new Error('question not found');
    if (q.message) throw new Error('a message question keeps Enviar and No enviar');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('options required');
    const { options, recommended, multi } = input as Record<string, unknown>;
    const parsed = parseQuestionOptions(options, recommended, multi);
    if (options === undefined) throw new Error('options required');
    await this.editQuestion(q, { options: parsed.options, multi: parsed.options ? parsed.multi : undefined, optionsBy: parsed.options ? by : undefined });
    await this.refresh();
    return this.publicQuestion(q);
  }
  private async acceptAnswer(q: StoredQuestion, pending: PendingQuestionAnswer) {
    const { id, pendingAnswer: previous } = q;
    let retry = false;
    if (previous?.uncertain) {
      const same = previous.text === pending.text && JSON.stringify(previous.optionIds) === JSON.stringify(pending.optionIds)
        && JSON.stringify(previous.message) === JSON.stringify(pending.message) && (!pending.deliveredText || previous.deliveredText === pending.deliveredText);
      if (await this.reconcileAnswer(q)) {
        await this.refresh();
        if (!same) throw new Error('already delivered');
        return;
      }
      if (this.closing.has(id)) throw new Error('question already answered');
      if (q.closedAt || q.pendingAnswer !== previous || !previous.uncertain) throw new Error('already delivered');
      retry = same;
      if (same) pending = { ...previous, uncertain: undefined, attempts: previous.attempts || 1 };
    }
    const page = pending.via === 'page' && (q.pageId || q.pageDrafts) ? { savedAnswers: this.pageDraft(pending.text!) } : {};
    await this.editQuestion(q, { pendingAnswer: pending, answerAttempt: null, ...page }, () => {
      // References to the original pending answer survive an explicit retry.
      if (previous && retry) {
        Object.assign(previous, pending);
        q.pendingAnswer = pending = previous;
      }
    });
    if (q.pendingAnswer !== pending) return;
    this.updateVisibleAnswer(q);
    this.notifyAborts.get(id)?.abort();
    const timer = this.noticeTimers.get(id); if (timer) clearTimeout(timer); this.noticeTimers.delete(id);
    void this.deliverPendingAnswer(id).catch(() => console.error(`answer ${id} to ${q.session} pending: retry failed`));
    void this.refresh().catch(() => console.error('board refresh failed'));
  }
  private updateVisibleAnswer(q: StoredQuestion) {
    // The socket acknowledges before the background delivery and full board pass.
    // Keep its visible question in step with the saved answer at that boundary.
    const id = q.id, visible = this.card(q.cardId || this.resolveSession(q.session));
    if (visible) {
      visible.questions = visible.questions.flatMap(item => item.id !== id ? [item] : q.closedAt ? [] : [this.publicQuestion(q)]);
      visible.questionsOpen = visible.questions.filter(openForOwner).length;
      const live = visible.kind === 'routine' && this.placedFacts.get(visible.id);
      if (live) {
        this.placeCard(visible, live);
        this.state = { ...this.state, ...this.makeInbox(this.state.cards) };
      }
    }
  }
  async answer(id: string, questionId: string, text: string, _affirm = false) {
    const q = this.store.questions[questionId]; if (!q || (q.cardId !== id && this.resolveSession(q.session) !== id)) throw new Error('question not found');
    await this.answerQuestion(questionId, text);
    const card = this.card(id)!;
    const questions = card.questions.filter(item => !this.store.questions[item.id]?.closedAt).map(item => this.publicQuestion(this.store.questions[item.id]));
    return { ...card, questions, questionsOpen: questions.filter(openForOwner).length };
  }
  /** The owner answered in another session's pane: that session passes his exact words on (`forge answer --relay`,
   * docs/ref-api.md iteration 13). Accepted only when they are words he typed in that session in the last 12 h; then it
   * is his answer, delivered and recorded like one from the board, saying where he gave it. */
  async relayAnswer(relayer: string, questionId: unknown, notifyId: unknown, words: unknown) {
    const q = typeof questionId === 'string' ? this.store.questions[questionId] : Object.values(this.store.questions).find(item => !item.closedAt && item.notifyId && item.notifyId === notifyId);
    if (!q) throw new Error('question not found');
    while (this.questionEdits.has(q.id) && !this.closing.has(q.id)) await this.questionEdits.get(q.id);
    if (q.closedAt || !openForOwner(q) || this.questionBusy(q.id)) throw new Error('question already answered');
    if (typeof words !== 'string' || !words.trim() || words.length > 65536) throw new Error('text required');
    const card = this.card(relayer);
    const source = this.conversationSource(relayer);
    const pending = q.pendingAnswer;
    const since = Math.max(this.clock().getTime() - 12 * 3600000, pending ? Date.parse(pending.at) + 1 : 0);
    const typed = source ? await ownerTyped(this.config, source.home, source.pid, source.id, since) : [];
    if (q.pendingAnswer !== pending) throw new Error('question already answered');
    const name = card?.session || relayer;
    if (!ownerSaid(typed, words)) throw new Error(`relay not verified: ${ownerLabel(this.config)} did not type those words in ${name} in the last 12 h; pass his exact words (a fragment is enough), not a summary`);
    return this.answerQuestion(q.id, words, undefined, 'relay', name);
  }
  async answerByNotice(questionId: unknown, notifyId: unknown, text: unknown, fromSession = false) {
    const q = typeof questionId === 'string' ? this.store.questions[questionId] : Object.values(this.store.questions).find(item => !item.closedAt && item.notifyId && item.notifyId === notifyId);
    if (!q) throw new Error('question not found'); return this.answerQuestion(q.id, text, undefined, fromSession ? 'session' : this.config.addon?.questions?.channel || 'external');
  }
  openStoredPage(id: string) {
    const q = this.store.questions[id];
    if (!q?.storedPage || q.closedAt || !openForOwner(q) || this.questionBusy(id)) throw new Error('page not found');
  }
  async answerPage(id: string, text: unknown, deliveredText?: string) {
    const q = this.store.questions[id];
    if (!q?.storedPage) throw new Error('page not found');
    return this.answerQuestion(id, text, deliveredText, 'page');
  }
  /** A page's answer may carry cards that other sessions asked (`routes`): each text answers that open question through
   * answerQuestion, as if the owner answered it on the board (docs/ref-api.md §4). A bad shape routes nothing; one
   * route that cannot be answered is reported and never fails the others or the page's own answer. */
  async routePageAnswers(routes: unknown) {
    const routed: { questionId: string; ok: boolean; reason?: string }[] = [];
    const valid = Array.isArray(routes) && routes.length <= 40 && routes.every(route => !!route && typeof route === 'object' && typeof route.questionId === 'string' && typeof route.text === 'string' && route.text.length <= 2000);
    if (!valid) return routed;
    for (const { questionId, text } of routes as { questionId: string; text: string }[]) {
      const q = this.store.questions[questionId];
      if (!q) { routed.push({ questionId, ok: false, reason: 'unknown' }); continue; }
      if (q.closedAt || !openForOwner(q)) { routed.push({ questionId, ok: false, reason: q.closeReason === 'dismissed' ? 'dismissed' : 'closed' }); continue; }
      try { await this.answerQuestion(questionId, text); routed.push({ questionId, ok: true }); }
      catch (error) { routed.push({ questionId, ok: false, reason: (error instanceof Error ? error.message : String(error)).split(/\r?\n/)[0] }); }
    }
    return routed;
  }
  /** The page answer keeps what happened to each card it carried; a failed one leaves a journal line (no answer text). */
  async recordRouted(id: string, routed: { questionId: string; ok: boolean; reason?: string }[]) {
    for (const item of routed) if (!item.ok) console.error(`page ${id} route ${item.questionId} failed: ${item.reason || 'unknown'}`);
    const answer = [...this.store.answers].reverse().find(item => item.questionId === id);
    if (answer) answer.routed = routed;
    else if (this.store.questions[id]?.pendingAnswer) this.store.questions[id].pendingAnswer.routed = routed;
    else return;
    await this.store.save();
  }
  async draftPage(id: string, text: unknown) {
    while (this.questionEdits.has(id) && !this.closing.has(id)) await this.questionEdits.get(id);
    const q = this.store.questions[id];
    if (!q?.storedPage || !q.pageId && !q.pageDrafts) throw new Error('page not found');
    if (q.closedAt || !openForOwner(q) || this.questionBusy(id)) throw new Error('question already answered');
    if (typeof text !== 'string' || !text.trim() || text.length > 65536) throw new Error('text required');
    await this.editQuestion(q, { savedAnswers: this.pageDraft(text) });
  }
  private pageDraft(text: string) {
    let saved: unknown = text;
    try { saved = JSON.parse(text); } catch { /* plain text is a valid draft */ }
    return saved;
  }
  /** An outside ask or silent move already reached the owner through its transport: no Web Push. */
  quietQuestion(id: string) { const q = this.store.questions[id]; return !!q && (q.via !== 'board' || !!q.notifyError?.startsWith('silent')); }
  async setQuestionFacts(id: string, input: Record<string, unknown>, by: string) {
    const q = this.store.questions[id]; if (!q || q.closedAt || q.pendingAnswer) throw new Error('question not found');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid facts');
    if (Object.keys(input).some(key => !['due', 'amount', 'impact'].includes(key)) || !Object.keys(input).length) throw new Error('due, amount or impact required');
    const facts = parseQuestionFacts(input, this.config.ownerTimeZone ?? 'UTC', this.config.defaultQuestionCurrency ?? 'USD', true);
    const fields: Partial<StoredQuestion> = { factsBy: by, factsAt: this.clock().toISOString() };
    for (const key of ['due', 'amount', 'impact'] as const) if (key in input) Object.assign(fields, { [key]: facts[key] });
    await this.editQuestion(q, fields);
    await this.refresh();
    return this.card(this.questionCard(id) || '')?.questions.find(item => item.id === id) || this.publicQuestion(q);
  }

  private async whileClosing<T>(questions: StoredQuestion[], write: () => Promise<T>) {
    if (questions.some(q => this.closing.has(q.id))) throw new Error('question already answered');
    for (const q of questions) this.closing.add(q.id);
    try { return await write(); }
    finally { for (const q of questions) this.closing.delete(q.id); }
  }
  async closeQuestion(id: string, reason: unknown, by: QuestionCloser = 'system') {
    const q = this.store.questions[id]; if (!q || q.closedAt) throw new Error('question not found');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 10000) throw new Error('reason required');
    return this.whileClosing([q], () => this.finishClose(q, reason.trim(), by));
  }
  private async finishClose(q: StoredQuestion, reason: string, by: QuestionCloser) {
    const id = q.id;
    if (q.externalId) {
      if (!this.config.hooks?.answerExternalAsk) throw new Error('hook unavailable');
      // Already answered or closed outside: closing it here is all that is left to do.
      try { await runHook(this.config.hooks.answerExternalAsk, [q.externalId, '--close', reason.trim()], 20000); }
      catch (error) { if (!(error instanceof Error && /already answered|unknown ask id/.test(error.message))) throw error; }
    }
    const fields = { closedAt: this.clock().toISOString(), closeReason: reason.trim(), closedBy: by, pendingAnswer: undefined, answerAttempt: undefined };
    if (q.externalId) {
      // The hook already closed it. Keep that fact through a failed write.
      if (q.closedAt) throw new Error('question not found');
      Object.assign(q, fields);
      if (!this.store.dismissed.includes(q.externalId)) this.store.dismissed.push(q.externalId);
    } else {
      await this.saveEdit(() => {
        if (q.closedAt || this.store.questions[id] !== q) throw new Error('question not found');
        return { close: { questions: [q], fields } };
      });
    }
    this.notifyAborts.get(id)?.abort();
    const timer = this.noticeTimers.get(id); if (timer) clearTimeout(timer); this.noticeTimers.delete(id);
    if (q.externalId) await this.store.save();
    const cards = this.state.cards.map(card => {
      if (card.id !== q.cardId && card.id !== this.resolveSession(q.session)) return card;
      // Placed again with the live facts of the last pass, now without this question.
      const next = { ...card }, live = this.placedFacts.get(card.id);
      if (live && this.config.boards.some(board => board.id === next.board)) this.placeCard(next, live);
      else { next.questions = card.questions.filter(item => item.id !== id); next.questionsOpen = next.questions.filter(openForOwner).length; }
      return next;
    });
    this.state = { ...this.state, cards, ...this.makeInbox(cards.filter(item => this.config.boards.some(board => board.id === item.board))) }; this.publish();
    return { ok: true };
  }
  /** `forge ask --close <id> --replaced-by <newer id>`: the newer open question of the same card carries it on (a daily
   * page replaced by today's, an incomplete ask asked again complete); the board records the close as its own. */
  replacement(id: string, by: unknown) {
    if (by === undefined) return false;
    const q = this.store.questions[id], next = typeof by === 'string' ? this.store.questions[by] : undefined;
    if (!q || !next || next.id === q.id || next.closedAt || this.questionCard(next.id) !== this.questionCard(q.id)) throw new Error('invalid replaced-by');
    return true;
  }
  /**
   * "Cerradas sin ti" (iteration 13): questions closed in the last 14 days without the owner's answer, by their session,
   * by an agent outside tmux or by the daily staleness check, newest first. A question closed before `closedBy` existed
   * counts when its reason is a session's own words (not the board's answered, dismissed, deleted, closed or moved).
   */
  closedWithoutOwner(): ClosedQuestion[] {
    const since = this.clock().getTime() - 14 * 86400000;
    const items: ClosedQuestion[] = [];
    for (const q of Object.values(this.store.questions)) {
      const by = this.closedWithout(q);
      if (!by || Date.parse(q.closedAt!) < since) continue;
      const cardId = q.cardId || this.cardForSession(this.resolveSession(q.session));
      const card = this.card(cardId);
      const text = pageAsk(q.text).text;
      items.push({ id: q.id, cardId: card ? card.id : null, name: card ? card.customer?.name || card.title : q.session, title: (q.label || text.split('\n')[0]).slice(0, 160), text: text.slice(0, 600), askedAt: q.askedAt, closedAt: q.closedAt!, reason: (q.closeReason || '').slice(0, 600), by, reopenable: !q.externalId && !this.store.cards[cardId]?.deletedAt && !this.store.tombstones[cardId] });
    }
    return items.sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt) || a.id.localeCompare(b.id));
  }
  private closedWithout(q: StoredQuestion): ClosedQuestion['by'] | null {
    if (!q.closedAt || q.pendingAnswer) return null;
    if (q.closedBy) return q.closedBy === 'session' || q.closedBy === 'outside' || q.closedBy === 'check' ? q.closedBy : null;
    const reason = (q.closeReason || '').trim();
    return !reason || ['answered', 'answered outside', 'dismissed', 'deleted', 'closed', 'movida a Forja'].includes(reason) || this.store.answers.some(answer => answer.questionId === q.id) ? null : 'session';
  }
  /** "Reabrir": a question closed without the owner is open again on the same card, for the same session. */
  async reopenQuestion(id: string) {
    const q = this.store.questions[id];
    if (!q) throw new Error('question not found');
    if (!this.closedWithout(q) || q.externalId || this.store.cards[this.questionCard(q.id) || q.session]?.deletedAt || this.store.tombstones[q.cardId || this.cardForSession(this.resolveSession(q.session))]) throw new Error('cannot reopen');
    await this.editQuestion(q, { closedAt: undefined, closeReason: undefined, closedBy: undefined, reopenedAt: this.clock().toISOString() });
    await this.refresh(); return { ok: true };
  }
  /**
   * Iteration 13, NEW MACHINERY (log-only first): what `forge ask` carried of the decision format, one metadata line in
   * `<state dir>/ask-format.jsonl` (never the question's text). `on` keeps an incomplete question off Para ti.
   */
  async recordAskFormat(id: string, format: AskFormat) {
    const q = this.store.questions[id]; if (!q) return false;
    const mode = this.config.askFormat?.mode ?? 'log';
    if (format.missing.length) q.formatMissing = format.missing; else delete q.formatMissing;
    const line = JSON.stringify({ at: this.clock().toISOString(), questionId: id, card: q.cardId, session: q.session, mode, present: format.present, visible: format.visible, missing: format.missing }) + '\n';
    try { await appendFile(join(dirname(this.store.path), 'ask-format.jsonl'), line, { mode: 0o600 }); } catch { console.error('ask format log failed'); }
    await this.store.save();
    if (mode === 'on' && format.missing.length) await this.refresh();
    return mode === 'on' && format.missing.length > 0;
  }
  /**
   * Iteration 13 (`forge questions`): every open question with the facts the daily routine judges staleness by. Facts only:
   * the routine decides.
   */
  questionFacts() {
    const now = this.clock().getTime();
    const shipped = /\b(?:EN PRODUCCI[ÓO]N|EN PROD|IN PROD(?:UCTION)?|EN MASTER|MERGED|SHIPPED|DESPLEGAD[OA])\b/i;
    return Object.values(this.store.questions).filter(q => !q.closedAt && !q.pendingAnswer).sort((a, b) => Date.parse(a.askedAt) - Date.parse(b.askedAt) || a.id.localeCompare(b.id)).map(q => {
      const cardId = q.cardId || this.cardForSession(this.resolveSession(q.session));
      const card = this.card(cardId);
      const live = !!card && !!this.pane(card.id) && card.agentState !== 'gone';
      const asker = !card ? 'none' : card.closedAt ? 'closed' : card.asleep ? 'asleep' : !live ? 'gone' : card.turn === 'working' ? 'working' : 'stopped';
      const worked = card?.workedAt ?? card?.activityAt ?? null;
      const delivered = card?.delivery && Date.parse(card.delivery.at) > Date.parse(q.askedAt) ? { at: card.delivery.at, reason: card.delivery.reason } : null;
      const says = [card?.kind === 'session' ? card.work : '', delivered?.reason || ''].find(text => text && shipped.test(text)) || null;
      return { id: q.id, card: card ? card.id : null, session: q.session, label: q.label || null, text: pageAsk(q.text).text.replace(/\s+/g, ' ').slice(0, 300), askedAt: q.askedAt, ageDays: Math.round((now - Date.parse(q.askedAt)) / 8640000) / 10, asker, alive: live, workedSinceAsked: !!worked && Date.parse(worked) > Date.parse(q.askedAt), workedAt: worked, deliveredSinceAsked: delivered, cardWork: card?.kind === 'session' ? (card.work || '').slice(0, 300) : '', saysShipped: !!says, page: !!this.questionUrl(q) };
    });
  }
  /**
   * Iteration 13, NEW MACHINERY (log-only first): the daily routine's verdict on one stale question. `staleCheck.mode`
   * "log" (default) only records "would close" in `<state dir>/stale-check.jsonl`; "on" closes it into "Cerradas sin ti".
   */
  async closeStale(id: unknown, reason: unknown, by: string) {
    const q = typeof id === 'string' ? this.store.questions[id] : undefined;
    if (!q || q.closedAt) throw new Error('question not found');
    // answered and still being delivered: the owner's answer is never thrown away by a staleness verdict
    if (q.pendingAnswer) throw new Error('already answered');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000) throw new Error('reason required');
    const mode = this.config.staleCheck?.mode ?? 'log';
    const action = mode === 'on' ? 'closed' : 'would close';
    const line = JSON.stringify({ at: this.clock().toISOString(), action, questionId: q.id, card: q.cardId, session: q.session, by, reason: reason.trim() }) + '\n';
    if (mode === 'on') await this.closeQuestion(q.id, reason, 'check');
    try { await appendFile(join(dirname(this.store.path), 'stale-check.jsonl'), line, { mode: 0o600 }); } catch { console.error('stale check log failed'); }
    return { ok: true, action };
  }
  async message(id: string, value: unknown) {
    if (typeof value !== 'string' || !value.trim() || value.length > 10000) throw new Error('text required');
    const text = value.trim(); await this.messageToSession(id, `${ownerTag(this.config)} ${text}`, 0, true);
    await this.recordOwnerMessage(id, text, text);
    await this.refresh(); return this.card(id)!;
  }
  private async recordOwnerMessage(id: string, text: string, sentText: string) {
    const card = this.store.cards[id] || this.card(id)!;
    const live = this.card(id)!;
    await this.store.set({ ...card, thread: [...(card.thread || []), { from: 'owner' as const, text, at: this.clock().toISOString() }].slice(-20), awaitingReply: true, replyWorkSeen: false, replyBaselineHash: replyHash(live.lastSaid || ''), replyBaselineKey: live.replyKey, replyEchoText: sentText, repliedAt: undefined });
  }
  giveOptions(id: string) {
    const note = this.card(id); if (note?.kind !== 'note') throw new Error('not a note');
    const routine = this.config.routines?.find(item => [item.id, `routine-${item.id}`, item.name, item.session].includes(note.createdBy || ''));
    const creator = routine ? `routine-${routine.id}` : note.createdBy ? this.cardForSession(this.resolveSession(note.createdBy)) : '';
    return this.state.cards.filter(card => card.kind === 'session' || card.kind === 'routine' && !!card.session).sort((a, b) => Number(b.id === creator) - Number(a.id === creator) || Number(crosses(b.touches, note.touches)) - Number(crosses(a.touches, note.touches)) || Date.parse(b.activityAt || b.updatedAt) - Date.parse(a.activityAt || a.updatedAt)).map(card => ({ cardId: card.id, title: (card.work || card.summary || card.title).split('\n')[0].slice(0, 120), session: card.session, activityAt: card.activityAt, creator: card.id === creator }));
  }
  /** `from`: the session that gives it (`forge note start --to`); only the owner's own give from the board uses the configured owner tag. */
  async give(id: string, target: unknown, from?: string) {
    const note = this.card(id); if (note?.kind !== 'note') throw new Error('not a note');
    if (typeof target !== 'string' || !this.card(target) || !['session', 'routine'].includes(this.card(target)!.kind)) throw new Error('card not found');
    const brief = note.brief || noteBrief(note);
    await this.messageToSession(target, `${from ? `[NOTA de ${from}]` : ownerTag(this.config)} ${brief}`);
    await this.recordOwnerMessage(target, brief.split('\n')[0], brief);
    await this.addPending(target, note, from || ownerLabel(this.config));
    await this.store.set({ ...(this.store.cards[id] || note), givenTo: target, closedAt: this.clock().toISOString() });
    await this.refresh(); return this.card(id)!;
  }
  /** Whose work a question is about (docs/ref-api.md, Card.waiting): the explicit --for, or the one card a session
   *  started for that card's note owes; never a guess from dates. */
  private questionFor(id: string, value: unknown) {
    const card = this.card(id);
    if (value !== undefined) {
      const target = typeof value === 'string' && value ? this.cardForSession(this.resolveSession(value)) : '';
      if (!target || target === id || !this.card(target)) throw new Error('invalid for');
      return target;
    }
    const owners = new Set((card?.pending || []).map(item => this.cardForSession(this.resolveSession(item.by))));
    const [only] = owners;
    return owners.size === 1 && card?.startedBy && this.cardForSession(this.resolveSession(card.startedBy)) === only && only !== id && this.card(only) ? only : undefined;
  }
  async addPending(target: string, note: Card, by = note.createdBy || note.requestedBy || ownerLabel(this.config)) {
    const card = this.card(target); if (!card || !['session', 'routine'].includes(card.kind)) throw new Error('card not found');
    const saved = this.store.cards[target] || card;
    const at = this.clock().toISOString();
    // A note is owed by one card only: handing it on releases the card that had it (docs/ref-api.md §2).
    for (const other of Object.values(this.store.cards)) if (other.id !== target && other.pending?.some(item => item.noteId === note.id)) {
      const { [note.id]: _moved, ...briefs } = other.pendingBriefs || {};
      await this.store.set({ ...other, pending: other.pending.filter(item => item.noteId !== note.id), pendingBriefs: briefs });
    }
    const giver = this.cardForSession(this.resolveSession(by));
    await this.store.set({ ...saved, ...(giver !== target && this.card(giver) ? { requestedBy: giver } : {}), pending: [...(saved.pending || []).filter(item => item.noteId !== note.id), { noteId: note.id, title: note.title, at, by: by === 'owner' ? ownerLabel(this.config) : by }], pendingBriefs: { ...saved.pendingBriefs, [note.id]: note.brief || noteBrief(note) } });
    await this.refresh();
  }
  async closeNote(id: unknown, reason: unknown, givenTo?: unknown, by = ownerLabel(this.config)) {
    const note = typeof id === 'string' ? this.card(id) : undefined;
    if (note?.kind !== 'note') throw new Error('not a note');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 240 || /[\r\n\u2028\u2029]/.test(reason)) throw new Error('invalid reason');
    if (note.closedAt) return note;
    let target: Card | undefined;
    if (givenTo !== undefined) {
      if (typeof givenTo !== 'string') throw new Error('card not found');
      const resolved = this.resolveSession(givenTo);
      target = this.card(givenTo) || this.card(this.cardForSession(resolved)) || this.state.cards.find(card => card.session === resolved);
      if (!target || !['session', 'routine'].includes(target.kind)) throw new Error('card not found');
      await this.addPending(target.id, note, by);
    }
    const fields = { closedAt: this.clock().toISOString(), closeReason: reason.trim() };
    if (target) await this.store.set({ ...(this.store.cards[note.id] || note), ...fields, givenTo: target.id });
    else await this.editCard(note.id, fields);
    await this.refresh(); return this.card(note.id)!;
  }
  private stuckReason(card: Card): 'closed' | 'asleep' | 'gone' | 'idle' | null {
    if (!card.pending?.length || card.turn === 'working') return null;
    // Uncertain delivery needs the owner, but is no reason to skip other approved work.
    const uncertain = card.questions.filter(q => q.answerUncertain).length;
    if (card.questionsOpen > uncertain || card.why === 'question' && !uncertain) return null;
    if (card.closedAt) return 'closed';
    if (card.asleep) return 'asleep';
    if (card.agentState === 'gone' || !card.session && card.kind === 'session') return 'gone';
    const last = card.activityAt || card.pending.at(-1)!.at;
    return this.clock().getTime() - Date.parse(last) >= 48 * 3600000 ? 'idle' : null;
  }
  private wakerProgress(id: string, since: number) {
    const saved = this.store.cards[id];
    if (Date.parse(saved?.noteAt || '') > since || Date.parse(saved?.delivery?.at || '') > since) return true;
    return Object.values(this.store.questions).some(q => (q.cardId ?? this.cardForSession(this.resolveSession(q.session))) === id
      && (Date.parse(q.askedAt) > since || Date.parse(q.reopenedAt || '') > since));
  }
  private async wakerPass() {
    if (this.wakerRunning) return;
    this.wakerRunning = true;
    try {
      const file = join(dirname(this.store.path), 'waker.jsonl');
      if (!this.wakerHistory) {
        const lines = await readFile(file, 'utf8').catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; });
        this.wakerHistory = [];
        for (const line of lines.split('\n')) {
          if (!line) continue;
          let row: WakerRow;
          try { row = JSON.parse(line); } catch { continue; }
          // Old decisions lack a mode and proof of delivery. Count only the start of each live attempt.
          if (row && typeof row.card === 'string' && Number.isFinite(Date.parse(row.at)) && row.outcome !== 'sent' && row.outcome !== 'failed') this.wakerHistory.push(row);
        }
      }
      const mode = this.config.waker?.mode ?? 'log';
      const now = this.clock().getTime();
      const history = this.wakerHistory.filter(row => (row.mode ?? 'log') === mode && Date.parse(row.at) <= now);
      const recent = history.filter(row => now - Date.parse(row.at) < 3600000);
      if (recent.length >= 10 || recent.some(row => now - Date.parse(row.at) < 120000)) return;
      for (const card of this.state.cards) {
        const reason = this.stuckReason(card);
        if (!reason) continue;
        const prior = history.filter(row => row.card === card.id);
        if (prior.some(row => now - Date.parse(row.at) < 86400000)) continue;
        const pending = card.pending!.map(item => item.noteId).sort();
        const same = prior.filter(row => row.pending?.length === pending.length && pending.every((id, i) => row.pending[i] === id));
        if (same.some(row => row.action === 'escalate')) continue;
        // A question may have opened and closed between passes. Unrelated patches also change updatedAt.
        const stalled = mode === 'on' && same.length >= 2 && !this.wakerProgress(card.id, Date.parse(same.at(-2)!.at));
        const route = this.messageRoute(card);
        const action = stalled ? 'escalate' : route === 'pane' && !card.closedAt ? 'message'
          : route === 'hook' ? 'messageSession' : route === 'wake' && card.kind === 'session' ? 'wake' : 'escalate';
        const target = this.config.waker?.escalateTo;
        const logOnly = mode === 'log' || action === 'escalate' && !target;
        const row: WakerRow = { at: new Date(now).toISOString(), card: card.id, reason, action, pending, mode, outcome: logOnly ? 'logged' : 'started' };
        const append = (entry: WakerRow) => appendFile(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
        // Reserve the slot before touching a session. A restart mid-send must not send a second time.
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await append(row);
        this.wakerHistory.push(row);
        if (logOnly || this.store.cards[card.id]?.deletedAt) return;
        let outcome: WakerRow['outcome'] = 'sent';
        try {
          if (action === 'escalate') {
            await this.addCardLine(target, `[FORGE] ${card.id} tiene trabajo aprobado pendiente. ${stalled ? 'Dos intentos sin avance.' : 'No hay sesión disponible para continuarlo.'}`, 'forge');
          } else {
            const line = `[FORGE] Trabajo aprobado pendiente: ${card.pending!.map(item => item.title).join(', ')}. Termínalo y ciérralo con forge card done --reason "<resumen>". Si ya está hecho, ciérralo ahora. Si necesitas una decisión de ${ownerLabel(this.config)}, usa forge ask.`;
            if (action === 'wake') {
              try { await this.wakeReady(card.id, 'waker'); }
              catch (error) {
                if (!(error instanceof Error && error.message === 'agent startup blocked: running')) throw error;
                // Resume already started work. Count the attempt without typing into a running session.
                await append({ ...row, outcome: 'sent' });
                return;
              }
            }
            // The assignment may have moved or been delivered while the session resumed.
            const current = this.store.cards[card.id]?.pending;
            if (current?.length !== pending.length || !current.every(item => pending.includes(item.noteId)) || this.questionsFor(card.id).some(q => !q.pendingAnswer?.uncertain)) throw new Error('work changed');
            if (action === 'messageSession') await runHook(this.config.hooks!.messageSession!, [card.session || card.id, line], 20000);
            else await this.messageToSession(card.id, line, 0, false, false);
          }
        } catch { outcome = 'failed'; }
        await append({ ...row, outcome });
        return;
      }
    } finally { this.wakerRunning = false; }
  }
  // NEW MACHINERY (owner's GO 2026-11-10, docs/ref-api.md iteration 12): a session idle for 12 h with nothing in
  // progress sleeps; it wakes by itself on a message, an answer, a note or its routine run. Log-only until `on`.
  private async sleepDecision(card: Card, now: number): Promise<({ card: string; session: string; idleHours: number } & ({ action: 'skip'; reason: string } | { action: 'sleep'; checks: string[] })) | null> {
    if (card.kind !== 'session' && card.kind !== 'routine' || this.config.boards.find(board => board.id === card.board)?.customers) return null;
    if (card.transport === 'protocol') {
      if (card.agentState === 'gone' || !this.store.cards[card.id]?.resumeId) return null;
      // A cached idle snapshot cannot answer a stop request or justify taking a batch slot.
      const saved = this.store.cards[card.id], status = await liveProtocolStatus(this.store, card.id);
      if (status.stopped || status.state === 'gone') return null;
      const activity = card.agent === 'claude' && saved.resumeHome ? await transcriptActivity(this.config, saved.resumeHome, undefined, saved.resumeId) : null;
      const journalChanged = (await stat(join(protocolDir(this.store, card.id), 'events.jsonl')).catch(() => null))?.mtimeMs || 0;
      const changed = Math.max(activity?.lastTurnAt || 0, journalChanged) || now;
      const idleHours = (now - Math.max(changed, Date.parse(saved.wokeAt || '') || 0)) / 3600000;
      if (idleHours < (this.config.sleeper?.sessionIdleHours?.[card.id] ?? this.config.sleeper?.idleHours ?? 12)) return null;
      const base = { card: card.id, session: card.id, idleHours: Math.round(idleHours * 10) / 10 };
      const skip = (reason: string) => ({ ...base, action: 'skip' as const, reason });
      if (card.agentState === 'busy' || card.agentState === 'waiting') return skip(card.agentState);
      if (status.state === 'busy' || status.state === 'waiting') return skip(status.state);
      if (card.workActive) return skip('workActive');
      if (this.questionsFor(card.id).length) return skip('question');
      if (status?.agentPid && (await liveChildren(status.agentPid)).length) return skip('children');
      if (status?.agentPid && saved.resumeHome && await ownedUnitLive(status.agentPid, this.config, saved.resumeHome)) return skip('lane');
      if (activity?.scheduled.some(item => item.expiresAt === null || item.expiresAt > now)) return skip('scheduled');
      return { ...base, action: 'sleep', checks: ['busy', 'waiting', 'workActive', 'question', 'children', 'lane', 'scheduled'] };
    }
    const pane = this.pane(card.id), agent = this.liveAgents.get(card.id);
    if (!pane || agent?.kind !== 'claude' || !agent.home) return null;
    const resumeId = this.resume.get(card.id)?.id || this.store.cards[card.id]?.resumeId;
    if (!resumeId) return null;
    const activity = await transcriptActivity(this.config, agent.home, agent.pid, resumeId);
    if (!activity?.lastTurnAt) return null;
    const session = card.session || card.id;
    // a wake is activity too: a session woken with nothing typed yet does not go back to sleep on the next pass
    const woke = Date.parse(this.store.cards[card.id]?.wokeAt || '');
    const idleHours = (now - Math.max(activity.lastTurnAt, Number.isFinite(woke) ? woke : -Infinity)) / 3600000;
    if (idleHours < (this.config.sleeper?.sessionIdleHours?.[session] ?? this.config.sleeper?.idleHours ?? 12)) return null;
    const base = { card: card.id, session, idleHours: Math.round(idleHours * 10) / 10 };
    const skip = (reason: string) => ({ ...base, action: 'skip' as const, reason });
    if (card.agentState === 'busy' || card.agentState === 'waiting') return skip(card.agentState);
    if (card.workActive) return skip('workActive');
    const screen = parseClaudeScreen(await paneScreen(this.config, pane.id).catch(() => ''));
    if (screen.screen.kind !== 'composer') return skip('screen');
    if (screen.draft) return skip('draft');
    if (this.questionsFor(card.id).length) return skip('question');
    if ((await liveChildren(agent.pid)).length) return skip('children');
    if (await ownedUnitLive(agent.pid, this.config, agent.home)) return skip('lane');
    if (activity.scheduled.some(item => item.expiresAt === null || item.expiresAt > now)) return skip('scheduled');
    return { ...base, action: 'sleep', checks: ['busy', 'waiting', 'workActive', 'screen', 'draft', 'question', 'children', 'lane', 'scheduled'] };
  }
  private async sleeperPass() {
    const now = this.clock().getTime();
    if (this.sleeperRunning || now >= this.sleeperAt && now - this.sleeperAt < 300000) return;
    this.sleeperRunning = true; this.sleeperAt = now;
    try {
      const file = join(dirname(this.store.path), 'sleeper.jsonl');
      if (!this.sleeperHistory) {
        const lines = await readFile(file, 'utf8').catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; });
        this.sleeperHistory = lines.split('\n').filter(Boolean).flatMap(line => { try { const row = JSON.parse(line); return typeof row.at === 'string' && typeof row.card === 'string' ? [{ at: row.at, card: row.card, key: `${row.action}:${row.reason || ''}` }] : []; } catch { return []; } });
      }
      const asleep: Card[] = [];
      for (const card of this.state.cards) {
        const decision = await this.sleepDecision(card, now).catch(() => null);
        if (!decision || this.store.cards[card.id]?.deletedAt) continue;
        if (decision.action === 'sleep') asleep.push(card);
        const key = `${decision.action}:${decision.action === 'skip' ? decision.reason : ''}`;
        if (this.sleeperHistory.some(row => row.card === card.id && row.key === key && now >= Date.parse(row.at) && now - Date.parse(row.at) < 86400000)) continue;
        const at = new Date(now).toISOString();
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await appendFile(file, JSON.stringify({ at, ...decision }) + '\n', { mode: 0o600 });
        this.sleeperHistory.push({ at, card: card.id, key });
      }
      this.sleepCandidates = new Set(asleep.filter(card => !this.store.cards[card.id]?.deletedAt).map(card => card.id));
      if (this.state.sleepy !== this.sleepCandidates.size) { this.state = { ...this.state, sleepy: this.sleepCandidates.size }; this.publish(); }
      if (this.config.sleeper?.mode !== 'on' || !asleep.length) return;
      for (const card of asleep.slice(0, this.config.sleeper?.maxPerPass ?? asleep.length)) {
        try {
          // read once more right before acting: a line may have just arrived in the box
          const pane = this.pane(card.id);
          const screen = pane ? parseClaudeScreen(await paneScreen(this.config, pane.id)) : null;
          if (card.transport !== 'protocol' && (screen?.screen.kind !== 'composer' || screen.draft)) continue;
          if (this.store.cards[card.id]?.deletedAt) continue;
          await this.stopSession(card);
          const saved = this.store.cards[card.id];
          // stamped after it stopped: a board pass that looked at the processes before this moment cannot clear it
          const sleptAt = this.clock().toISOString();
          // A slow stop can cross the poll boundary. Space batches from the
          // actual stop so the next refresh cannot immediately drain another.
          this.sleeperAt = Date.parse(sleptAt);
          if (saved) await this.store.set({ ...saved, sleptAt });
          await appendFile(file, JSON.stringify({ at: sleptAt, card: card.id, action: 'slept' }) + '\n', { mode: 0o600 });
        } catch { console.error(`sleep ${card.id} failed`); }
      }
      await this.refresh();
    } finally { this.sleeperRunning = false; }
  }
  async pollQuestions() { if (this.questionPoll) return this.questionPoll; this.questionPoll = this.loadQuestions().finally(() => { this.questionPoll = null; }); return this.questionPoll; }
  private async loadQuestions() {
    if (!this.config.hooks?.pendingQuestions) return;
    try {
      const lines = (await hook(this.config.hooks.pendingQuestions, [], 10000)).split('\n').filter(Boolean);
      for (const line of lines) { const item = JSON.parse(line); if (typeof item.id === 'string' && !this.store.questions[item.id] && !this.store.answers.some(answer => answer.questionId === item.id) && typeof item.session === 'string' && typeof item.text === 'string') this.store.questions[item.id] = { id: item.id, cardId: this.cardForSession(item.session), session: item.session, text: item.text, recommendation: item.recommendation, askedAt: item.askedAt || iso(), via: 'board', notifyError: 'silent migration' }; }
      await this.store.save();
      await this.refresh();
    } catch { console.error('pendingQuestions hook failed'); }
  }
}
