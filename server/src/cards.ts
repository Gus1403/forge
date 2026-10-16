import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import type { Config, BoardConfig } from './config.js';
import { detectAgents, processes } from './agents.js';
import { panes, paneText, send } from './tmux.js';
import type { Pane } from './tmux.js';
import type { Card, Question, State, StoredCard } from './types.js';
import type { ExternalAsk, CustomerStatus, InboxItem, HistoryEntry } from './types.js';
import { Store } from './store.js';
import { runHook } from './hooks.js';
import { addLink, scanTranscript, validManualLink } from './links.js';

const iso = () => new Date().toISOString();
const finalColumn = (config: Config, card: Card) => { const board = config.boards.find(item => item.id === card.board); return card.column === (board?.closedColumn ?? (board?.columns.length || 1) - 1); };
const normalized = (path: string) => path.trim().toLowerCase().replace(/\/+$/, '');
function cleanSummary(value: string) {
  const summary = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 140);
  if (/(?:sk-|Bearer\s|password|token=|[a-f0-9]{32,}|[A-Za-z0-9+/=_-]{48,})/i.test(summary)) return '';
  return summary;
}
function titleSummary(title: string, session: string) {
  const value = cleanSummary(title.replace(/^[\s\p{S}\u2800-\u28ff]+/u, ''));
  const generic = new Set([session.toLowerCase(), hostname().toLowerCase(), hostname().split('.')[0].toLowerCase(), 'claude code', 'claude', 'codex', 'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'nu', 'pwsh', 'powershell']);
  return generic.has(value.toLowerCase()) ? '' : value;
}
function paneHints(text: string, agent: string | null) {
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
  return { summary, contextPct: percent === undefined ? null : Math.min(100, Number(percent)) };
}
export function crosses(a: string[], b: string[]) { return a.some(one => b.some(two => { const x = normalized(one), y = normalized(two); return !!x && !!y && (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)); })); }
function boardFor(config: Config, name: string): BoardConfig {
  return config.boards.find(board => board.match?.some(pattern => new RegExp(pattern).test(name))) || config.boards.find(board => board.default) || config.boards[0];
}
function baseCard(id: string, kind: Card['kind'], board: BoardConfig, title: string): Card {
  return { id, kind, session: kind === 'session' ? id : null, board: board.id, column: board.defaultColumn || 0, title, work: '', touches: [], crosses: [], requestedBy: null, agent: null, model: null, account: null, agentState: null, need: null, needReason: '', question: null, summary: '', stalledMinutes: null, contextPct: null, activityAt: null, size: null, updatedAt: iso(), delivery: null, closedAt: null, quiet: null, customer: null, links: [] };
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
export class BoardService {
  state: State;
  private paneByCard = new Map<string, Pane>();
  private activity = new Map<string, string>();
  private paneHints = new Map<string, { at: number; summary: string; contextPct: number | null }>();
  private listeners = new Set<(state: State) => void>();
  private pendingQuestions = new Map<string, Question>();
  private answeredAt = new Map<string, number>();
  private answering = new Set<string>();
  private answeredIds = new Set<string>();
  private questionPoll: Promise<void> | null = null;
  private externalAsks: ExternalAsk[] = [];
  private customerStatuses: Record<string, CustomerStatus> = {};
  private hookAt = { external: -Infinity, customer: -Infinity };
  private linkAt = new Map<string, number>();
  private idleSince = new Map<string, string>();
  private refreshPromise: Promise<State> | null = null;
  constructor(public config: Config, public store: Store, private clock: () => Date = () => new Date()) {
    this.state = { boards: config.boards.map(({ id, name, columns, routines, defaultColumn, reviewColumn, closedColumn, derived }) => ({ id, name, columns, defaultColumn: defaultColumn || 0, reviewColumn, closedColumn, derived, ...(routines ? { routines } : {}) })), cards: [], inbox: [], others: [], tool: { name: config.toolName || 'Forja' }, now: this.clock().toISOString() };
    for (const answer of store.answers.slice(-500)) this.answeredIds.add(answer.questionId);
  }
  pane(id: string) { return this.paneByCard.get(id); }
  now() { return this.clock(); }
  card(id: string) { return this.state.cards.find(card => card.id === id); }
  private resolveSession(session: string) {
    const seen = new Set<string>();
    while (this.store.sessionAliases[session] && !seen.has(session)) { seen.add(session); session = this.store.sessionAliases[session]; }
    return session;
  }
  cardForSession(session: string) { const routine = this.config.routines?.find(item => item.session === session); return routine ? `routine-${routine.id}` : session; }
  subscribe(listener: (state: State) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private publish() { for (const listener of this.listeners) listener(this.state); }
  async refresh() { if (!this.refreshPromise) this.refreshPromise = this.rebuild().finally(() => { this.refreshPromise = null; }); return this.refreshPromise; }
  private day() { return new Intl.DateTimeFormat('en-CA', { timeZone: this.config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(this.clock()); }
  private async pollDerived() {
    const now = this.clock().getTime();
    if (!this.config.hooks?.externalAsks) this.externalAsks = [];
    if (!this.config.hooks?.customerStatus) this.customerStatuses = {};
    if (this.config.hooks?.externalAsks && now - this.hookAt.external >= 60000) {
      this.hookAt.external = now;
      try {
        const rows = JSON.parse(await runHook(this.config.hooks.externalAsks, [], 15000));
        if (!Array.isArray(rows)) throw new Error('invalid external asks');
        this.externalAsks = rows.filter(row => row && typeof row.id === 'string' && typeof row.session === 'string' && typeof row.label === 'string' && typeof row.text === 'string' && Number.isFinite(Date.parse(row.since)));
      } catch { console.error('externalAsks hook failed'); }
    }
    if (this.config.hooks?.customerStatus && now - this.hookAt.customer >= 60000) {
      this.hookAt.customer = now;
      try {
        const result = JSON.parse(await runHook(this.config.hooks.customerStatus, [], 20000));
        if (!result?.sessions || typeof result.sessions !== 'object' || Array.isArray(result.sessions)) throw new Error('invalid customer status');
        this.customerStatuses = Object.fromEntries(Object.entries(result.sessions).filter(([, value]) => { const row = value as CustomerStatus; return row && typeof row.name === 'string' && ['customer', 'us'].includes(row.lastFrom) && Number.isFinite(Date.parse(row.lastAt)) && typeof row.lastText === 'string'; }).map(([key, value]) => [key, { ...(value as CustomerStatus), lastText: (value as CustomerStatus).lastText.replace(/[\r\n\u2028\u2029]/g, ' ').slice(0, 140) }]));
      } catch { console.error('customerStatus hook failed'); }
    }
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
        if (card) { card.column = 0; card.resultUrl = ''; card.need = null; card.needReason = ''; card.updatedAt = this.clock().toISOString(); }
      }
    }
    if (this.store.routineDay !== day) { this.store.routineDay = day; await this.store.save(); }
  }
  private async rebuild(): Promise<State> {
    // A session may already occupy the routine card's key when its name is "routine-<id>".
    // Keep that stored session record, while the routine takes the public card id.
    let migrated = false;
    for (const routine of this.config.routines || []) {
      if (routine.session !== `routine-${routine.id}`) continue;
      const saved = this.store.cards[routine.session];
      if (saved?.kind !== 'session') continue;
      this.store.cards[`__bound-session__${routine.session}`] = saved;
      delete this.store.cards[routine.session];
      migrated = true;
    }
    if (migrated) await this.store.save();
    await this.resetRoutines();
    await this.pollDerived();
    const allPanes = await panes(this.config);
    const detected = await detectAgents(this.config, allPanes.map(p => ({ pid: p.pid, command: p.command })), await processes());
    const active = [...new Set(allPanes.map(pane => pane.session))].map(session => allPanes.find(pane => pane.session === session && pane.windowActive && pane.paneActive) || allPanes.find(pane => pane.session === session && pane.windowActive) || allPanes.find(pane => pane.session === session)!);
    const cards: Card[] = []; const others: { session: string }[] = [];
    let capturesRemaining = Math.max(1, Math.ceil(active.length / 12));
    // Built aside and swapped in whole: an open terminal polls pane() and must never see a half-built pass.
    const paneByCard = new Map<string, Pane>();
    let dirty = false;
    for (const pane of active) {
      if (this.config.routines?.some(routine => routine.session === pane.session)) continue;
      const agent = detected.get(pane.pid);
      let saved: StoredCard | undefined = this.store.cards[pane.session];
      {
        // A renamed tmux session keeps its id: the card follows it instead of turning into a closed card plus a blank one.
        const oldName = Object.keys(this.store.cards).find(key => { const c = this.store.cards[key]; return key !== pane.session && c.kind === 'session' && c.sessionId === pane.sessionId && c.sessionCreated === pane.sessionCreated && !active.some(p => p.session === key); });
        if (oldName) {
          const fresh = saved?.sessionId === pane.sessionId && saved.work ? { work: saved.work, column: saved.column, touches: saved.touches } : {};
          saved = { ...this.store.cards[oldName], ...fresh, id: pane.session, session: pane.session };
          delete this.store.cards[oldName];
          this.store.cards[pane.session] = saved;
          delete this.store.sessionAliases[pane.session];
          for (const [alias, target] of Object.entries(this.store.sessionAliases)) if (target === oldName) this.store.sessionAliases[alias] = pane.session;
          this.store.sessionAliases[oldName] = pane.session;
          for (const map of [this.pendingQuestions, this.activity, this.paneHints] as Map<string, unknown>[]) { if (map.has(oldName)) { map.set(pane.session, map.get(oldName)); map.delete(oldName); } }
          dirty = true;
        }
      }
      if (saved?.sessionId && (saved.sessionId !== pane.sessionId || saved.sessionCreated !== pane.sessionCreated)) {
        saved = undefined;
        delete this.store.cards[pane.session];
        this.pendingQuestions.delete(pane.session);
        this.activity.delete(pane.session);
        this.paneHints.delete(pane.session);
        dirty = true;
      }
      if (!agent && saved?.kind !== 'session') { others.push({ session: pane.session }); continue; }
      const { lastSeenAt: _lastSeenAt, ...publicSaved } = saved || {};
      const card: Card = { ...baseCard(pane.session, 'session', boardFor(this.config, pane.session), pane.session), ...publicSaved, id: pane.session, kind: 'session', session: pane.session, sessionId: pane.sessionId, sessionCreated: pane.sessionCreated, agent: agent?.kind || saved?.agent || null, model: agent?.model || saved?.model || null, account: agent?.account || saved?.account || null, size: { cols: pane.cols, rows: pane.rows } };
      paneByCard.set(card.id, pane);
      const paneActivity = pane.activity > 0 ? new Date(pane.activity * 1000).toISOString() : null;
      const previousActivity = this.activity.get(card.id);
      const activityAt = paneActivity || previousActivity || card.activityAt || iso();
      let changed = !!previousActivity && activityAt !== previousActivity;
      this.activity.set(card.id, activityAt);
      card.activityAt = activityAt;
      card.agentState = !agent ? (saved?.agent ? 'gone' : null) : agent.kind === 'claude' ? agent.state : this.clock().getTime() - Date.parse(activityAt) < 60000 ? 'busy' : 'idle';
      if (card.need === 'stuck' && (card.agentState === 'gone' || card.needReason.startsWith('Sin avance'))) { card.need = null; card.needReason = ''; }
      const ageMinutes = Math.floor((this.clock().getTime() - Date.parse(activityAt)) / 60000);
      card.stalledMinutes = card.agentState === 'busy' && ageMinutes >= (this.config.stuckAfterMinutes || 30) ? ageMinutes : null;
      let hints = this.paneHints.get(card.id);
      if (capturesRemaining && (!hints || Date.now() - hints.at >= 60000)) {
        capturesRemaining--;
        try { const text = await paneText(this.config, pane.id); hints = { at: Date.now(), ...paneHints(text, card.agent) }; this.paneHints.set(card.id, hints); }
        catch { hints = { at: Date.now(), summary: '', contextPct: null }; this.paneHints.set(card.id, hints); }
      }
      card.summary = card.work ? '' : titleSummary(pane.title, pane.session) || hints?.summary || '';
      card.contextPct = hints?.contextPct ?? null;
      const hookQuestion = this.pendingQuestions.get(card.id);
      if (hookQuestion && !this.answeredIds.has(hookQuestion.id) && (!card.question || card.question.id !== hookQuestion.id)) { card.question = hookQuestion; changed = true; }
      if (card.need === null && (card.question || card.agentState === 'waiting' && this.clock().getTime() - (this.answeredAt.get(card.id) || 0) > 12000)) { card.need = 'ask'; card.needReason = ''; }
      this.lifecycle(card, saved, changed);
      if (agent?.kind === 'claude' && agent.home && this.clock().getTime() - (this.linkAt.get(card.id) || -Infinity) >= 120000) {
        this.linkAt.set(card.id, this.clock().getTime());
        for (const link of await scanTranscript(this.config, agent.home, agent.pid)) if (!card.links.some(saved => saved.url === link.url)) addLink(card, link.title, link.url, this.clock().toISOString());
      }
      this.deriveCustomer(card);
      if (!saved || changed || saved.need !== card.need || saved.column !== card.column || JSON.stringify(saved.quiet) !== JSON.stringify(card.quiet) || JSON.stringify(saved.delivery) !== JSON.stringify(card.delivery) || JSON.stringify(saved.links) !== JSON.stringify(card.links) || JSON.stringify(saved.customer) !== JSON.stringify(card.customer) || saved.title !== card.title || !saved.lastSeenAt || this.clock().getTime() - Date.parse(saved.lastSeenAt) > 60000) {
        const staleStuck = saved?.need === 'stuck' && card.need !== 'stuck';
        const savedNeed = saved?.need || null;
        const closed = this.config.boards.find(board => board.id === card.board)?.closedColumn === card.column;
        this.store.cards[card.id] = { ...card, need: staleStuck || closed ? null : savedNeed, needReason: staleStuck || closed ? '' : saved?.needReason || '', crosses: [], lastSeenAt: this.clock().toISOString(), goneSince: card.agentState === 'gone' ? saved?.goneSince || this.clock().toISOString() : undefined }; dirty = true;
      }
      cards.push(card);
    }
    const routinesBoard = this.config.boards.find(board => board.routines);
    if (routinesBoard) for (const routine of this.config.routines || []) {
      const id = `routine-${routine.id}`; const saved = this.store.cards[id];
      const { lastStartedAt: _lastStartedAt, ...publicSaved } = saved || {};
      const card: Card = { ...baseCard(id, 'routine', routinesBoard, routine.name), ...publicSaved, id, kind: 'routine', session: null, cadence: routine.cadence, dueAt: routine.dueAt, lastRunAt: saved?.lastRunAt || null, runningSince: saved?.runningSince || null, lastStatus: saved?.lastStatus || null, lastSummary: saved?.lastSummary || '' };
      const pane = routine.session ? active.find(item => item.session === routine.session) : undefined;
      if (pane) {
        const agent = detected.get(pane.pid);
        const sameIdentity = saved?.sessionId === pane.sessionId && saved?.sessionCreated === pane.sessionCreated;
        if (!sameIdentity) { card.question = null; card.laterQuestions = []; this.pendingQuestions.delete(id); this.paneHints.delete(id); }
        card.session = pane.session;
        card.sessionId = pane.sessionId; card.sessionCreated = pane.sessionCreated;
        card.size = { cols: pane.cols, rows: pane.rows };
        card.agent = agent?.kind || (sameIdentity ? saved?.agent || null : null);
        card.model = agent?.model || (sameIdentity ? saved?.model || null : null);
        card.account = agent?.account || (sameIdentity ? saved?.account || null : null);
        card.activityAt = pane.activity > 0 ? new Date(pane.activity * 1000).toISOString() : sameIdentity ? saved?.activityAt || null : null;
        card.agentState = !agent ? card.agent ? 'gone' : null : agent.kind === 'claude' ? agent.state : Date.now() - Date.parse(card.activityAt || '') < 60000 ? 'busy' : 'idle';
        card.stalledMinutes = card.agentState === 'busy' && card.activityAt && Date.now() - Date.parse(card.activityAt) >= (this.config.stuckAfterMinutes || 30) * 60000 ? Math.floor((Date.now() - Date.parse(card.activityAt)) / 60000) : null;
        let hints = this.paneHints.get(id);
        if (capturesRemaining && (!hints || Date.now() - hints.at >= 60000)) {
          capturesRemaining--;
          try { hints = { at: Date.now(), ...paneHints(await paneText(this.config, pane.id), card.agent) }; this.paneHints.set(id, hints); }
          catch { hints = { at: Date.now(), summary: '', contextPct: null }; this.paneHints.set(id, hints); }
        }
        card.summary = card.work ? '' : titleSummary(pane.title, pane.session) || hints?.summary || '';
        card.contextPct = hints?.contextPct ?? null;
        paneByCard.set(id, pane);
      } else {
        card.session = null; card.sessionId = undefined; card.sessionCreated = undefined;
        card.size = null; card.agentState = null; card.activityAt = null;
        card.summary = ''; card.contextPct = null; card.stalledMinutes = null;
      }
      const now = this.clock();
      const today = now.toISOString().slice(0, 10);
      const weekday = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][now.getUTCDay()];
      let routineChanged = false;
      if (card.runningSince && now.getTime() > Date.parse(card.runningSince) + (routine.maxMinutes ?? 120) * 60000 && card.needReason !== 'Empezó y no terminó') {
        card.lastStatus = 'failed'; card.need = 'stuck'; card.needReason = 'Empezó y no terminó'; card.updatedAt = now.toISOString(); dirty = true;
        this.recordHistory(card, this.historyEntry(card, 'failed', card.needReason, card.resultUrl || '', now.toISOString()));
        card.runningSince = null;
        routineChanged = true;
      } else if (routine.dueAt && (!routine.days || routine.days.includes(weekday)) && !card.runningSince && saved?.lastStartedAt?.slice(0, 10) !== today && now.getTime() > Date.parse(`${today}T${routine.dueAt}:00Z`) + (routine.graceMinutes ?? 30) * 60000 && card.needReason !== 'No corrió hoy') {
        card.lastStatus = 'missed'; card.need = 'stuck'; card.needReason = 'No corrió hoy'; card.updatedAt = now.toISOString(); dirty = true;
        this.recordHistory(card, this.historyEntry(card, 'missed', card.needReason, '', now.toISOString()));
        routineChanged = true;
      }
      cards.push(card);
      if (!saved || routineChanged || pane && (saved.sessionId !== card.sessionId || saved.activityAt !== card.activityAt || saved.question !== card.question) || !pane && saved?.session) { this.store.cards[id] = { ...card, lastStartedAt: saved?.lastStartedAt }; dirty = true; }
    }
    for (const saved of Object.values(this.store.cards)) {
      if (saved.kind === 'note') { const board = this.config.boards.find(b => b.id === saved.board) || this.config.boards[0]; cards.push({ ...baseCard(saved.id, 'note', board, saved.title || ''), ...saved } as Card); }
      if (saved.kind === 'session' && !this.config.routines?.some(routine => routine.session === saved.id) && !cards.some(card => card.id === saved.id)) {
        const board = this.config.boards.find(b => b.id === saved.board) || boardFor(this.config, saved.id);
        const { lastSeenAt: _lastSeenAt, ...publicSaved } = saved;
        const card = { ...baseCard(saved.id, 'session', board, saved.id), ...publicSaved, session: null, agentState: 'gone' as const, size: null } as Card;
        if (card.need === 'stuck') { card.need = null; card.needReason = ''; }
        this.lifecycle(card, saved, false);
        this.deriveCustomer(card);
        const goneSince = saved.goneSince || this.clock().toISOString();
        if (!saved.goneSince || saved.column !== card.column || saved.closedAt !== card.closedAt || saved.need !== card.need || saved.title !== card.title || JSON.stringify(saved.quiet) !== JSON.stringify(card.quiet) || JSON.stringify(saved.customer) !== JSON.stringify(card.customer)) {
          this.store.cards[card.id] = { ...card, goneSince, lastSeenAt: saved.lastSeenAt };
          dirty = true;
        }
        cards.push(card);
      }
    }
    for (const card of cards) if (!finalColumn(this.config, card)) card.crosses = cards.filter(other => other.id !== card.id && !finalColumn(this.config, other) && crosses(card.touches, other.touches)).map(other => other.title);
    if (dirty) await this.store.save();
    this.paneByCard = paneByCard;
    this.state = { ...this.state, cards: cards.map(card => card.kind === 'routine' ? { ...card, history: card.history?.slice(0, 14) } : card), inbox: this.makeInbox(cards), others, now: this.clock().toISOString() };
    this.publish();
    return this.state;
  }
  private lifecycle(card: Card, saved: StoredCard | undefined, activityChanged: boolean) {
    const board = this.config.boards.find(item => item.id === card.board);
    if (card.kind !== 'session' || board?.reviewColumn === undefined) return;
    const now = this.clock().getTime(), stamp = this.clock().toISOString();
    const closed = board.closedColumn;
    if (closed !== undefined && card.column === closed) {
      if (card.question || card.need === 'ask' || card.session && card.activityAt && card.closedAt && Date.parse(card.activityAt) > Date.parse(card.closedAt)) {
        card.column = board.defaultColumn ?? 0; card.closedAt = null;
      } else { card.quiet = null; return; }
    }
    if (card.column === board.reviewColumn) {
      card.quiet = null;
      if (closed !== undefined && card.delivery && now - Date.parse(card.delivery.at) >= (this.config.autoCloseReviewHours ?? 48) * 3600000) {
        card.column = closed; card.closedAt = stamp; card.need = null; card.needReason = '';
      }
      return;
    }
    if (closed !== undefined && !card.delivery) {
      const lastActivity = card.agentState === 'gone' ? saved?.goneSince || saved?.lastSeenAt || card.activityAt : card.activityAt;
      const last = [lastActivity, card.updatedAt].filter(Boolean).sort().at(-1);
      if (last && now - Date.parse(last) >= (this.config.autoCloseIdleDays ?? 7) * 86400000 && !card.question && card.need !== 'ask') {
        card.column = closed; card.closedAt = stamp; card.quiet = null; card.need = null; card.needReason = ''; return;
      }
    }
    if (card.question || card.need === 'ask') { card.quiet = null; return; }
    if (card.agentState === 'gone') {
      // The last activity before the program went away is when it closed; goneSince is only when the board noticed.
      const since = [card.activityAt, saved?.goneSince || stamp].filter((value): value is string => !!value).sort()[0];
      card.quiet = { since, reason: 'gone' }; return;
    }
    if (card.agentState === 'idle') {
      // First sight after a restart: the pane's own last activity says when it went quiet, not the restart.
      const since = activityChanged ? stamp : this.idleSince.get(card.id) ?? (card.activityAt && Date.parse(card.activityAt) < now ? card.activityAt : stamp);
      if (activityChanged) card.quiet = null;
      this.idleSince.set(card.id, since);
      if (now - Date.parse(since) >= (this.config.quietAfterMinutes ?? 45) * 60000 && (!card.delivery || !card.activityAt || Date.parse(card.delivery.at) <= Date.parse(card.activityAt))) card.quiet = { since, reason: 'idle' };
      return;
    }
    this.idleSince.delete(card.id); card.quiet = null;
  }
  private deriveCustomer(card: Card) {
    const board = this.config.boards.find(item => item.id === card.board);
    if (board?.derived !== 'chat') return;
    const session = card.session || card.id;
    card.customer = this.customerStatuses[session] || Object.entries(this.customerStatuses).find(([key]) => this.resolveSession(key) === session)?.[1] || null;
    if (card.customer?.name) card.title = card.customer.name;
    const now = this.clock().getTime();
    // An old ask stays in the inbox's "Viejas" group; only a recent one says the customer needs the owner.
    const pending = this.externalAsks.some(item => this.resolveSession(item.session) === session && !this.store.dismissed.includes(item.id) && now - Date.parse(item.since) <= (this.config.externalMaxAgeDays ?? 7) * 86400000);
    card.column = card.question || card.need === 'ask' || pending ? 0 : card.customer?.lastFrom === 'customer' && now - Date.parse(card.customer.lastAt) >= (board.replyAfterMinutes ?? 10) * 60000 ? 1 : card.agentState === 'gone' || card.customer && now - Date.parse(card.customer.lastAt) >= (board.dormantDays ?? 3) * 86400000 ? 3 : 2;
  }
  private makeInbox(cards: Card[]): InboxItem[] {
    const items: InboxItem[] = [];
    const bySession = new Map(cards.flatMap(card => card.session ? [[card.session, card] as const] : card.kind === 'session' ? [[card.id, card] as const] : []));
    for (const card of cards) {
      if (card.question || card.kind !== 'routine' && card.need === 'ask') items.push({ id: `q:${card.id}`, kind: 'question', cardId: card.id, title: card.title, text: card.question?.text || card.needReason, recommendation: card.question?.recommendation, since: card.question?.askedAt || card.updatedAt });
      if (card.kind === 'routine' && card.lastStatus === 'needs' && card.lastRunAt && this.day() === new Intl.DateTimeFormat('en-CA', { timeZone: this.config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(card.lastRunAt))) items.push({ id: `r:${card.id}`, kind: 'routine', cardId: card.id, title: card.title, text: card.lastSummary || '', since: card.lastRunAt, url: card.resultUrl });
      const board = this.config.boards.find(item => item.id === card.board);
      if (board?.reviewColumn !== undefined && card.column === board.reviewColumn && card.delivery) items.push({ id: `v:${card.id}`, kind: 'review', cardId: card.id, title: card.title, text: card.delivery.reason, since: card.delivery.at, url: card.delivery.result });
      if (card.quiet) items.push({ id: `i:${card.id}`, kind: 'quiet', cardId: card.id, title: card.title, text: `${card.quiet.reason === 'gone' ? 'El programa se cerró' : 'Sin actividad'} desde las ${new Intl.DateTimeFormat('es-MX', { timeZone: this.config.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(card.quiet.since))}`, since: card.quiet.since });
    }
    for (const ask of this.externalAsks) if (!this.store.dismissed.includes(ask.id)) items.push({ id: `x:${ask.id}`, kind: 'external', cardId: (bySession.get(ask.session) || bySession.get(this.resolveSession(ask.session)))?.id || null, title: ask.label, text: ask.text, recommendation: ask.recommendation, since: ask.since, url: ask.url, old: this.clock().getTime() - Date.parse(ask.since) > (this.config.externalMaxAgeDays ?? 7) * 86400000 });
    return items.sort((a, b) => Date.parse(a.since) - Date.parse(b.since) || a.id.localeCompare(b.id));
  }
  async deliver(id: string, reason: unknown, result?: unknown) {
    const card = this.card(id); if (!card) throw new Error('card not found');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 240 || /[\r\n\u2028\u2029]/.test(reason)) throw new Error('invalid reason');
    if (result !== undefined && (typeof result !== 'string' || !validManualLink(result))) throw new Error('invalid result');
    const board = this.config.boards.find(item => item.id === card.board)!;
    const at = this.clock().toISOString();
    const next = { ...card, delivery: { reason, ...(result ? { result } : {}), at }, ...(board.reviewColumn === undefined ? {} : { column: board.reviewColumn, need: null, needReason: '', question: null, laterQuestions: [], quiet: null }), updatedAt: at };
    if (result) addLink(next, result.startsWith('/') ? result.split('/').at(-1)! : new URL(result).pathname.split('/').filter(Boolean).at(-1) || new URL(result).hostname, result, at);
    await this.store.set(next); await this.refresh(); return this.card(id)!;
  }
  async addCardLink(id: string, title: unknown, url: unknown) {
    const card = this.card(id); if (!card) throw new Error('card not found');
    if (typeof title !== 'string' || !title.trim() || title.length > 240 || typeof url !== 'string' || !validManualLink(url)) throw new Error('invalid link');
    const next = { ...card, links: [...card.links] }; addLink(next, title.trim(), url, this.clock().toISOString());
    await this.store.set(next); await this.refresh(); return this.card(id)!;
  }
  async closeCard(id: string) { const card = this.card(id)!; const board = this.config.boards.find(item => item.id === card.board)!; if (board.closedColumn === undefined) throw new Error('closed column required'); await this.store.set({ ...card, column: board.closedColumn, closedAt: this.clock().toISOString(), need: null, needReason: '', quiet: null }); await this.refresh(); return this.card(id)!; }
  async reopenCard(id: string) { const card = this.card(id)!; const board = this.config.boards.find(item => item.id === card.board)!; if (board.closedColumn === undefined) throw new Error('closed column required'); await this.store.set({ ...card, column: board.defaultColumn ?? 0, closedAt: null, quiet: null, updatedAt: this.clock().toISOString() }); await this.refresh(); return this.card(id)!; }
  async missingCard(id: string, text: unknown) { const card = this.card(id)!; const board = this.config.boards.find(item => item.id === card.board)!; if (board.reviewColumn === undefined) throw new Error('review column required'); if (typeof text !== 'string' || !text.trim()) throw new Error('text required'); const pane = this.pane(id); if (!pane) throw new Error('session not running'); await send(this.config, pane.id, `[owner, revisando tu entrega] ${text}`); await this.store.set({ ...card, column: board.defaultColumn ?? 0, quiet: null }); await this.refresh(); return this.card(id)!; }
  async nudgeCard(id: string) { const card = this.card(id)!; const pane = this.pane(id); if (!pane) throw new Error('session not running'); await send(this.config, pane.id, '¿En qué quedó esto? Si ya terminaste, entrega con forja card done --reason "…" --result <página o enlace>. Si te falta algo mío, pregúntalo con forja ask. Si sigues trabajando, di qué falta.'); this.idleSince.set(id, this.clock().toISOString()); await this.store.set({ ...card, quiet: null }); await this.refresh(); return this.card(id)!; }
  history(id: string) { const card = this.store.cards[id]; if (card?.kind !== 'routine') throw new Error('card not found'); return card.history || []; }
  async answerExternal(id: string, text: unknown) { if (!id.startsWith('x:') || !this.externalAsks.some(item => item.id === id.slice(2))) throw new Error('item not found'); if (typeof text !== 'string' || !text.trim()) throw new Error('text required'); if (!this.config.hooks?.answerExternalAsk) throw new Error('hook unavailable'); await runHook(this.config.hooks.answerExternalAsk, [id.slice(2), text], 20000); this.externalAsks = this.externalAsks.filter(item => item.id !== id.slice(2)); this.hookAt.external = this.clock().getTime(); await this.refresh(); }
  async dismissExternal(ids: unknown) { if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && id.startsWith('x:'))) throw new Error('invalid ids'); for (const id of ids) if (!this.store.dismissed.includes(id.slice(2))) this.store.dismissed.push(id.slice(2)); await this.store.save(); await this.refresh(); }
  async patch(id: string, input: Record<string, unknown>) {
    const current = this.card(id); if (!current) throw new Error('card not found');
    const allowed = ['board', 'column', 'work', 'touches', 'need', 'needReason', 'title', 'requestedBy', 'question', 'resultUrl', 'lastRunAt'];
    if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('invalid field');
    for (const field of ['board', 'work', 'needReason', 'title', 'resultUrl', 'lastRunAt']) if (input[field] !== undefined && (typeof input[field] !== 'string' || (input[field] as string).length > (field === 'work' ? 10000 : 500))) throw new Error('invalid field');
    if (input.requestedBy !== undefined && input.requestedBy !== null && (typeof input.requestedBy !== 'string' || input.requestedBy.length > 500)) throw new Error('invalid field');
    if (input.question !== undefined && input.question !== null && (typeof input.question !== 'object' || typeof (input.question as Question).id !== 'string' || typeof (input.question as Question).text !== 'string')) throw new Error('invalid question');
    if (typeof input.resultUrl === 'string' && input.resultUrl && !/^https?:$/.test(new URL(input.resultUrl).protocol)) throw new Error('invalid result URL');
    const board = this.config.boards.find(b => b.id === (input.board || current.board));
    if (!board) throw new Error('invalid board');
    if (board.derived === 'chat' && (input.column !== undefined || input.board !== undefined) || this.config.boards.find(b => b.id === current.board)?.derived === 'chat' && (input.column !== undefined || input.board !== undefined)) throw new Error('derived board');
    if (input.column !== undefined && (!Number.isInteger(input.column) || Number(input.column) < 0 || Number(input.column) >= board.columns.length)) throw new Error('invalid column');
    if (input.need !== undefined && input.need !== null && !['ask', 'stuck'].includes(String(input.need))) throw new Error('invalid need');
    if (input.need === 'stuck' && current.kind === 'session') throw new Error('invalid need');
    if (input.touches !== undefined && (!Array.isArray(input.touches) || input.touches.length > 100 || !input.touches.every(value => typeof value === 'string' && value.length <= 500))) throw new Error('invalid touches');
    const next = { ...current, ...input, column: input.column === undefined ? Math.min(current.column, board.columns.length - 1) : input.column, updatedAt: this.clock().toISOString() } as Card;
    if (input.question === null || input.need === null && input.question === undefined) { next.question = null; next.laterQuestions = []; this.pendingQuestions.delete(id); }
    await this.store.set({ ...next, need: input.need === undefined ? this.store.cards[id]?.need || null : next.need, needReason: input.needReason === undefined ? this.store.cards[id]?.needReason || '' : next.needReason, crosses: [] }); await this.refresh(); return this.card(id)!;
  }
  async note(title: string, work = '', boardId?: string) {
    if (typeof title !== 'string' || !title.trim() || title.length > 500 || typeof work !== 'string' || work.length > 10000 || (boardId !== undefined && (typeof boardId !== 'string' || boardId.length > 500))) throw new Error('invalid note');
    if (boardId && !this.config.boards.some(board => board.id === boardId)) throw new Error('invalid board');
    const board = this.config.boards.find(b => b.id === boardId) || this.config.boards.find(b => b.default) || this.config.boards[0];
    const card = { ...baseCard(`note-${randomUUID()}`, 'note', board, title), column: 0, work };
    await this.store.set(card); await this.refresh(); return this.card(card.id)!;
  }
  async addRoutineNote(title: unknown, work: unknown, boardId: unknown, from: unknown) {
    if (typeof title !== 'string' || !title.trim() || title.length > 200 || typeof work !== 'string' || work.length > 10000) throw new Error('invalid note');
    if (boardId !== undefined && typeof boardId !== 'string') throw new Error('invalid board');
    const board = boardId === undefined ? this.config.boards.find(item => !item.routines) : this.config.boards.find(item => item.id === boardId && !item.routines);
    if (!board) throw new Error('invalid board');
    let requestedBy: string | null = null;
    if (from !== undefined) {
      const routine = this.config.routines?.find(item => item.id === from);
      if (!routine) throw new Error('routine not found');
      requestedBy = routine.name;
    }
    const card = { ...baseCard(`note-${randomUUID()}`, 'note', board, title.trim()), column: 0, work, requestedBy };
    await this.store.set(card); await this.refresh(); return this.card(card.id)!;
  }
  async routine(action: unknown, id: unknown, status: unknown, summary: unknown, result: unknown) {
    if (typeof id !== 'string' || !this.config.routines?.some(item => item.id === id)) throw new Error('routine not found');
    const card = this.card(`routine-${id}`); if (!card) throw new Error('routine not found');
    const now = this.clock().toISOString();
    if (action === 'start') {
      if (status !== undefined || summary !== undefined || result !== undefined) throw new Error('invalid routine start');
      await this.store.set({ ...card, column: 1, need: null, needReason: '', runningSince: now, lastStatus: card.lastStatus === 'missed' ? null : card.lastStatus, lastStartedAt: now, resultUrl: '', updatedAt: now });
    } else if (action === 'done') {
      if (status === undefined) status = 'ok';
      if (!['ok', 'needs', 'failed'].includes(String(status))) throw new Error('invalid status');
      if (summary === undefined) summary = '';
      if (typeof summary !== 'string' || summary.length > 240 || /[\u0000-\u001f\u007f\u2028\u2029]/.test(summary)) throw new Error('invalid summary');
      if (result === undefined) result = '';
      if (typeof result !== 'string' || result.length > 500) throw new Error('invalid result URL');
      if (result && !validManualLink(result)) throw new Error('invalid result URL');
      const need = status === 'needs' ? 'ask' : status === 'failed' ? 'stuck' : null;
      const previousStart = this.store.cards[card.id]?.lastStartedAt;
      const next = { ...card, history: this.store.cards[card.id]?.history || card.history, column: 2, need, needReason: status === 'needs' ? summary : status === 'failed' ? summary || 'Falló' : '', runningSince: null, lastRunAt: now, lastStatus: status as Card['lastStatus'], lastSummary: summary, resultUrl: result, lastStartedAt: previousStart?.slice(0, 10) === now.slice(0, 10) ? previousStart : now, updatedAt: now } as Card;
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
    await this.store.set({ ...baseCard(id, 'session', boardFor(this.config, id), id), sessionId: pane.sessionId, sessionCreated: pane.sessionCreated });
    await this.refresh();
    return this.card(id)!;
  }
  async removeNote(id: string) { if (this.card(id)?.kind !== 'note') throw new Error('not a note'); await this.store.delete(id); await this.refresh(); }
  async ask(id: string, text: string, recommendation?: string) {
    const question: Question = { id: randomUUID(), text, recommendation, askedAt: this.clock().toISOString() };
    // A second question waits behind the open one instead of replacing it; answering the open one shows the next.
    const open = this.card(id)?.question;
    if (open) { const card = this.card(id)!; await this.store.set({ ...card, laterQuestions: [...card.laterQuestions || [], question], updatedAt: question.askedAt }); await this.refresh(); return question; }
    await this.patch(id, { question, need: 'ask', needReason: '' }); return question;
  }
  async answer(id: string, questionId: string, text: string, affirm = false) {
    const card = this.card(id); if (!card || !card.question || card.question.id !== questionId) throw new Error('question not found');
    if (this.answering.has(questionId) || this.answeredIds.has(questionId)) throw new Error('question already answered');
    const pane = this.pane(id); if (!pane) throw new Error('session not running');
    this.answering.add(questionId);
    const question = card.question.text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 160);
    try { await send(this.config, pane.id, `${this.config.answerPrefix || '[Respuesta]'} ${text}${question ? ` (respuesta a: «${question}»)` : ''}`); }
    catch (error) { this.answering.delete(questionId); throw error; }
    this.answering.delete(questionId);
    this.answeredIds.add(questionId);
    if (this.answeredIds.size > 500) this.answeredIds.delete(this.answeredIds.values().next().value!);
    await this.store.recordAnswer(id, questionId, text);
    const board = this.config.boards.find(b => b.id === card.board)!;
    const advance = !board.routines && card.column === 0 && affirm === true;
    this.pendingQuestions.delete(id);
    this.answeredAt.set(id, Date.now());
    const [nextQuestion, ...later] = card.laterQuestions || [];
    if (nextQuestion) { await this.store.set({ ...card, laterQuestions: later }); await this.refresh(); }
    const result = await this.patch(id, nextQuestion ? { question: nextQuestion, need: 'ask', needReason: '' } : { question: null, need: card.need === 'ask' ? null : card.need, needReason: '', ...(advance ? { column: 1 } : {}) });
    if (this.config.hooks?.answerQuestion) hook(this.config.hooks.answerQuestion, [questionId, text]).catch(() => console.error('answerQuestion hook failed'));
    return result;
  }
  async pollQuestions() { if (this.questionPoll) return this.questionPoll; this.questionPoll = this.loadQuestions().finally(() => { this.questionPoll = null; }); return this.questionPoll; }
  private async loadQuestions() {
    if (!this.config.hooks?.pendingQuestions) return;
    try {
      const lines = (await hook(this.config.hooks.pendingQuestions, [], 10000)).split('\n').filter(Boolean);
      for (const line of lines) { const item = JSON.parse(line); if (typeof item.id === 'string' && !this.answeredIds.has(item.id) && typeof item.session === 'string' && typeof item.text === 'string') this.pendingQuestions.set(item.session, { id: item.id, text: item.text, recommendation: item.recommendation, askedAt: item.askedAt || iso() }); }
      await this.refresh();
    } catch { console.error('pendingQuestions hook failed'); }
  }
}
