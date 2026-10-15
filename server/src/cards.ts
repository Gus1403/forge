import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import type { Config, BoardConfig } from './config.js';
import { detectAgents, processes } from './agents.js';
import { panes, paneText, send } from './tmux.js';
import type { Pane } from './tmux.js';
import type { Card, Question, State, StoredCard } from './types.js';
import { Store } from './store.js';

const iso = () => new Date().toISOString();
const finalColumn = (config: Config, card: Card) => card.column === (config.boards.find(board => board.id === card.board)?.columns.length || 1) - 1;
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
  return { id, kind, session: kind === 'session' ? id : null, board: board.id, column: board.defaultColumn || 0, title, work: '', touches: [], crosses: [], requestedBy: null, agent: null, model: null, account: null, agentState: null, need: null, needReason: '', question: null, summary: '', stalledMinutes: null, contextPct: null, activityAt: null, size: null, updatedAt: iso() };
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
  private refreshPromise: Promise<State> | null = null;
  constructor(public config: Config, public store: Store, private clock: () => Date = () => new Date()) {
    this.state = { boards: config.boards.map(({ id, name, columns, routines, defaultColumn }) => ({ id, name, columns, defaultColumn: defaultColumn || 0, ...(routines ? { routines } : {}) })), cards: [], others: [], tool: { name: config.toolName || 'Forja' }, now: iso() };
    for (const answer of store.answers.slice(-500)) this.answeredIds.add(answer.questionId);
  }
  pane(id: string) { return this.paneByCard.get(id); }
  now() { return this.clock(); }
  card(id: string) { return this.state.cards.find(card => card.id === id); }
  cardForSession(session: string) { const routine = this.config.routines?.find(item => item.session === session); return routine ? `routine-${routine.id}` : session; }
  subscribe(listener: (state: State) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private publish() { for (const listener of this.listeners) listener(this.state); }
  async refresh() { if (!this.refreshPromise) this.refreshPromise = this.rebuild().finally(() => { this.refreshPromise = null; }); return this.refreshPromise; }
  private day() { return new Intl.DateTimeFormat('en-CA', { timeZone: this.config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(this.clock()); }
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
      card.agentState = !agent ? (saved?.agent ? 'gone' : null) : agent.kind === 'claude' ? agent.state : Date.now() - Date.parse(activityAt) < 60000 ? 'busy' : 'idle';
      if (card.need === 'stuck' && (card.needReason.startsWith('Sin avance') || card.agentState !== 'gone' || card.column === 0 || finalColumn(this.config, card))) { card.need = null; card.needReason = ''; }
      const ageMinutes = Math.floor((Date.now() - Date.parse(activityAt)) / 60000);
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
      if (card.need === null && (card.question || card.agentState === 'waiting' && Date.now() - (this.answeredAt.get(card.id) || 0) > 12000)) { card.need = 'ask'; card.needReason = ''; }
      else if (card.need === null && card.agentState === 'gone' && card.column > 0 && !finalColumn(this.config, card)) { card.need = 'stuck'; card.needReason = 'El programa se cerró'; }
      if (!saved || changed || saved.need !== card.need || !saved.lastSeenAt || Date.now() - Date.parse(saved.lastSeenAt) > 60000) {
        const staleStuck = saved?.need === 'stuck' && card.need !== 'stuck';
        this.store.cards[card.id] = { ...card, need: staleStuck ? null : saved?.need || null, needReason: staleStuck ? '' : saved?.needReason || '', crosses: [], lastSeenAt: iso() }; dirty = true;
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
        if (!sameIdentity) { card.question = null; this.pendingQuestions.delete(id); this.paneHints.delete(id); }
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
        routineChanged = true;
      } else if (routine.dueAt && (!routine.days || routine.days.includes(weekday)) && !card.runningSince && saved?.lastStartedAt?.slice(0, 10) !== today && now.getTime() > Date.parse(`${today}T${routine.dueAt}:00Z`) + (routine.graceMinutes ?? 30) * 60000 && card.needReason !== 'No corrió hoy') {
        card.lastStatus = 'missed'; card.need = 'stuck'; card.needReason = 'No corrió hoy'; card.updatedAt = now.toISOString(); dirty = true;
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
        if (finalColumn(this.config, card) && Date.now() - Date.parse(saved.lastSeenAt || saved.updatedAt) > 86400000) { delete this.store.cards[saved.id]; dirty = true; continue; }
        if (!finalColumn(this.config, card) && card.column > 0 && card.need === null) { card.need = 'stuck'; card.needReason = 'El programa se cerró'; }
        if (card.need === 'stuck' && (card.column === 0 || finalColumn(this.config, card) || card.needReason.startsWith('Sin avance'))) { card.need = null; card.needReason = ''; }
        cards.push(card);
      }
    }
    for (const card of cards) if (!finalColumn(this.config, card)) card.crosses = cards.filter(other => other.id !== card.id && !finalColumn(this.config, other) && crosses(card.touches, other.touches)).map(other => other.title);
    if (dirty) await this.store.save();
    this.paneByCard = paneByCard;
    this.state = { ...this.state, cards, others, now: this.clock().toISOString() };
    this.publish();
    return this.state;
  }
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
    if (input.column !== undefined && (!Number.isInteger(input.column) || Number(input.column) < 0 || Number(input.column) >= board.columns.length)) throw new Error('invalid column');
    if (input.need !== undefined && input.need !== null && !['ask', 'stuck', 'done'].includes(String(input.need))) throw new Error('invalid need');
    if (input.need === 'stuck' && (current.kind !== 'session' || current.agentState !== 'gone' || current.column === 0 || finalColumn(this.config, current))) throw new Error('invalid need');
    if (input.touches !== undefined && (!Array.isArray(input.touches) || input.touches.length > 100 || !input.touches.every(value => typeof value === 'string' && value.length <= 500))) throw new Error('invalid touches');
    const next = { ...current, ...input, column: input.column === undefined ? Math.min(current.column, board.columns.length - 1) : input.column, updatedAt: iso() } as Card;
    if (input.question === null || input.need === null && input.question === undefined) { next.question = null; this.pendingQuestions.delete(id); }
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
      if (result) { try { if (!/^https?:$/.test(new URL(result).protocol)) throw new Error(); } catch { throw new Error('invalid result URL'); } }
      const need = status === 'needs' ? 'ask' : status === 'failed' ? 'stuck' : null;
      const previousStart = this.store.cards[card.id]?.lastStartedAt;
      await this.store.set({ ...card, column: 2, need, needReason: status === 'needs' ? summary : status === 'failed' ? summary || 'Falló' : '', runningSince: null, lastRunAt: now, lastStatus: status as Card['lastStatus'], lastSummary: summary, resultUrl: result, lastStartedAt: previousStart?.slice(0, 10) === now.slice(0, 10) ? previousStart : now, updatedAt: now });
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
    const question: Question = { id: randomUUID(), text, recommendation, askedAt: iso() };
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
    const result = await this.patch(id, { question: null, need: card.need === 'ask' ? null : card.need, needReason: '', ...(advance ? { column: 1 } : {}) });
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
