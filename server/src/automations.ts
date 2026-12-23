import { spawn } from 'node:child_process';
import { appendFile, mkdir, open, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { BoardService } from './cards.js';
import { expand, normalizeSessionName } from './config.js';
import { automationPresets, nextRunAt, validateSchedule, type Schedule } from './automation-schedule.js';
import { runRoutine } from './agent-socket.js';
import { exactSessionTarget, panes, paneText, tmux } from './tmux.js';
import { parseClaudeScreen } from './conversation-parity.js';
import { ownerMoveKey, signedOutScreen } from './claude-screen.js';
import { detectAgents, processes, pickHome } from './agents.js';
import { parseCodexScreen } from './codex-screen.js';
import { validManualLink } from './links.js';
import { backgroundShells, liveChildren, openCodexTurn, ownedLaneActive, screenWork } from './work-active.js';
import { waitForSessionReady } from './sessions.js';

export interface AutomationRun { n: number; trigger: 'schedule' | 'manual' | 'agent'; scheduledAt: string | null; startedAt: string; finishedAt: string | null; status: 'waiting' | 'running' | 'ok' | 'needs' | 'failed' | 'timeout' | 'skipped'; summary: string; result: string; threadId: string | null; retryContext?: string; prepared?: string; retryAt?: string; retryOf?: number; lastAttemptAt?: string; lastAttemptError?: string; leftHomes?: string[]; overdueAt?: string; releaseAt?: string; agentPid?: number; agentStarted?: number; paneId?: string; sessionId?: string; sessionCreated?: string }
export interface Automation { id: string; name: string; enabled: boolean; schedule: Schedule; agent: string; model: string; threadMode: 'same' | 'new'; session: string; dir: string; createdBy: string; createdAt: string; nextRunAt: string | null; lastRun: AutomationRun | null; consecutiveFailures: number; escalated?: boolean; pausedReason?: string; numberedResults?: boolean; maxRunMinutes: number }

const editable = new Set(['name', 'enabled', 'schedule', 'agent', 'model', 'threadMode', 'session', 'instructions', 'maxRunMinutes']);
const cleanText = (value: unknown, label: string, max: number) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`invalid ${label}`);
  return value.trim();
};
const DAY_NAMES = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
/** The schedule in the owner's words: "Todos los días · 15:00 y 22:00 · UTC", "lun, vie · 21:00 · New York". */
export const cadence = (schedule: Schedule) => {
  if (schedule.kind === 'manual') return 'Manual';
  if (schedule.kind === 'once') return `Una vez · ${schedule.at}`;
  const [minute, hour, , , day] = schedule.cron.split(' ');
  const plain = (value: string) => /^\d+(,\d+)*$/.test(value);
  const time = /^\d+$/.test(minute) && plain(hour) ? hour.split(',').map(h => `${h.padStart(2, '0')}:${minute.padStart(2, '0')}`).join(' y ') : schedule.cron;
  const list = day === '*' ? [0, 1, 2, 3, 4, 5, 6] : day === '1-5' ? [1, 2, 3, 4, 5] : plain(day) ? [...new Set(day.split(',').map(d => Number(d) % 7))].sort((x, y) => (x || 7) - (y || 7)) : null;
  const days = !list ? `Días ${day}` : list.length === 7 ? 'Todos los días' : list.join() === '1,2,3,4,5' ? 'Lunes a viernes' : list.map(d => DAY_NAMES[d]).join(', ');
  return `${days} · ${time} · ${schedule.timezone.split('/').at(-1)!.replaceAll('_', ' ')}`;
};
const dueAt = (item: Automation) => item.nextRunAt ? item.nextRunAt.slice(11, 16) : undefined;
const WAITING = 'Esperando a que la sesión esté libre';
const transientStart = (message: string) => /(?:screen blocked|draft in composer|text not confirmed|agent working)/i.test(message);
const blockedReason = (screen: string) => {
  const tail = screen.split('\n').filter(line => line.trim()).slice(-14).join('\n');
  if (!/enter to confirm/i.test(tail) || !/^\s*❯\s*(?:No, exit|Yes, I trust this folder|Exit Claude Code|Change login|Copy to \S+ and continue)\s*$/m.test(tail)) return '';
  if (tail.includes('This session belongs to another account') && tail.includes('Change login')) return 'la sesión pertenece a otra cuenta';
  if (tail.includes('Yes, I trust this folder') && tail.includes('No, exit')) return 'falta autorizar la carpeta';
  return '';
};
// A run that never started says, when its window ends, what its last attempt met, in the owner's words.
const expiredReason = (message = '') => /screen blocked/i.test(message) ? 'la sesión quedó en una pantalla que no es el chat' : /draft in composer|text not confirmed/i.test(message) ? 'había texto sin enviar en la caja' : 'la sesión siguió ocupada';
const RETRY_MS = 10 * 60_000;

const RECOVERY_MS = 30 * 60_000;

// Drain stdout continuously. Keep only the end of the last nonempty line, even
// for a command that never emits a newline. Neither stderr nor the path is sent.
function prepare(command: string, timeoutMs: number, signal: AbortSignal): Promise<string> {
  return new Promise(resolve => {
    const child = spawn(command, [], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let last = '', line = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      const parts = chunk.split(/[\r\n\u2028\u2029]/);
      for (let i = 0; i < parts.length; i++) {
        if (i) { if (line.trim()) last = line; line = ''; }
        line = (line + parts[i]).slice(-1000);
      }
    });
    const stop = () => {
      // A script may leave a child holding stdout open.
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
      child.stdout.destroy();
      resolve('Preparation timed out');
    };
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', () => resolve('Preparation failed to start'));
    child.on('close', (code, reason) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve(code === 0 ? (line.trim() || last.trim()).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ') : `Preparation failed (${code ?? reason})`);
    });
  });
}

export class Automations {
  private legacy: NonNullable<BoardService['config']['routines']>;
  private legacyBoardName: string | undefined;
  private passing = false;
  private preparing = new Map<string, AbortController>();
  // Results being written, by run: a start that ends meanwhile waits for them.
  private reporting = new WeakMap<AutomationRun, Promise<void>>();
  constructor(private board: BoardService) { this.legacy = [...(board.config.routines || [])]; this.legacyBoardName = board.config.boards.find(item => item.routines)?.name; for (const item of Object.values(this.store.automations)) item.lastRun = this.store.automationRuns[item.id]?.at(-1) || null; this.sync(); }
  get store() { return this.board.store; }
  get(id: string) { const item = this.store.automations[id]; if (!item) throw new Error('automation not found'); return item; }
  has(id: string) { return !!this.store.automations[id]; }
  directory(id: string) { return this.get(id).dir; }
  private root() { return join(resolve(expand(this.board.config.automations?.dataDir || dirname(this.store.path))), 'automations'); }
  sync() {
    const migrated = new Set(Object.keys(this.store.automations));
    this.board.config.routines = [...this.legacy.filter(r => !migrated.has(r.id) && !this.store.deletedAutomations.includes(r.id)), ...Object.values(this.store.automations).map(a => ({ id: a.id, name: a.name, cadence: cadence(a.schedule), dueAt: dueAt(a), session: a.session, agent: a.agent, model: a.model, maxMinutes: a.maxRunMinutes, prompt: '' }))];
    const title = migrated.size || this.store.deletedAutomations.length ? 'Automatizaciones' : this.legacyBoardName;
    for (const item of this.board.config.boards) if (item.routines && title) item.name = title;
    for (const item of this.board.state.boards) if (item.routines && title) item.name = title;
  }
  private validate(input: Record<string, unknown>, existing?: Automation) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !editable.has(key))) throw new Error('invalid automation field');
    const name = input.name === undefined ? existing?.name : cleanText(input.name, 'name', 120);
    if (!name) throw new Error('name required');
    const schedule = input.schedule === undefined ? existing?.schedule : validateSchedule(input.schedule);
    if (!schedule) throw new Error('schedule required');
    const agent = input.agent === undefined ? existing?.agent || Object.keys(this.board.config.agents)[0] : cleanText(input.agent, 'agent', 80);
    const model = input.model === undefined ? existing?.model && existing.agent === agent ? existing.model : this.board.config.agents[agent]?.models[0] : cleanText(input.model, 'model', 120);
    if (!agent || !model || !this.board.config.agents[agent]?.models.includes(model)) throw new Error('invalid agent or model');
    const threadMode = input.threadMode === undefined ? existing?.threadMode || 'same' : input.threadMode;
    if (threadMode !== 'same' && threadMode !== 'new') throw new Error('invalid threadMode');
    const enabled = input.enabled === undefined ? existing?.enabled ?? true : input.enabled;
    if (typeof enabled !== 'boolean') throw new Error('invalid enabled');
    const maxRunMinutes = input.maxRunMinutes === undefined ? existing?.maxRunMinutes ?? 180 : input.maxRunMinutes;
    if (!Number.isSafeInteger(maxRunMinutes) || Number(maxRunMinutes) < 1 || Number(maxRunMinutes) > 10080) throw new Error('invalid maxRunMinutes');
    const session = input.session === undefined ? existing?.session : normalizeSessionName(cleanText(input.session, 'session', 80));
    if (input.session !== undefined && (!session || session !== input.session)) throw new Error('invalid session');
    if (session && Object.values(this.store.automations).some(a => a.id !== existing?.id && a.session === session) || session && this.legacy.some(r => r.id !== existing?.id && r.session === session)) throw new Error('session exists');
    if (input.instructions !== undefined && (typeof input.instructions !== 'string' || input.instructions.length > 60000)) throw new Error('invalid instructions');
    return { name, schedule, agent, model, threadMode: threadMode as 'same' | 'new', enabled, maxRunMinutes: Number(maxRunMinutes), session };
  }
  async create(input: Record<string, unknown>, createdBy = 'owner') {
    const values = this.validate(input);
    const base = normalizeSessionName(values.name).slice(0, 36) || 'automation';
    let id = base;
    for (let n = 2; this.store.automations[id] || this.store.cards[`routine-${id}`]?.deletedAt || this.legacy.some(r => r.id === id); n++) id = `${base}-${n}`;
    const dir = join(this.root(), id);
    const session = this.board.availableName(values.session || normalizeSessionName(`automation-${id}`));
    if (this.board.config.routines?.some(r => r.session === session) || this.board.state.cards.some(c => c.session === session || c.id === session)) throw new Error('session exists');
    const now = this.board.now().toISOString();
    const item: Automation = { id, ...values, session, dir, createdBy, createdAt: now, nextRunAt: values.enabled ? nextRunAt(values.schedule, new Date(now)) : null, lastRun: null, consecutiveFailures: 0 };
    const runs = join(dir, 'runs');
    const created = await mkdir(dir, { recursive: true });
    let createdRuns = false;
    const files: string[] = [];
    try {
      for (const [file, text] of [['instructions.md', String(input.instructions || '')], ['notes.md', '']]) {
        const path = join(dir, file);
        const handle = await open(path, 'wx', 0o600);
        files.push(path);
        try { await handle.writeFile(text); } finally { await handle.close(); }
      }
      createdRuns = !!await mkdir(runs, { recursive: true });
      await this.store.saveEdit(() => {
        if (this.has(id) || Object.values(this.store.automations).some(a => a.session === session)) throw new Error('session exists');
        return { automation: item };
      });
    } catch (error) {
      // Only remove files this request created exclusively, never existing data.
      if (createdRuns) await rmdir(runs).catch(() => {});
      for (const path of files.reverse()) await unlink(path).catch(() => {});
      if (created) await rmdir(dir).catch(() => {});
      throw error;
    }
    this.sync(); await this.board.refresh();
    return this.detail(id);
  }
  async edit(id: string, input: Record<string, unknown>) {
    const old = this.get(id);
    await this.expire(old);
    const values = this.validate(input, old);
    if ((this.running(old) || this.waiting(old)) && (values.session !== old.session || values.threadMode !== old.threadMode)) throw this.busy(old);
    const newSession = values.session !== old.session && values.session;
    if (newSession && (this.board.availableName(newSession) !== newSession || this.board.state.cards.some(c => c.id === values.session || c.session === values.session) ||
        this.board.state.others.some(c => c.session === values.session))) throw new Error('session exists');
    if (input.instructions !== undefined) await writeFile(join(old.dir, 'instructions.md'), input.instructions as string, { mode: 0o600 });
    const changedSchedule = input.schedule !== undefined || input.enabled !== undefined;
    const fields: Partial<Automation> = { ...values };
    if (!old.enabled && values.enabled) Object.assign(fields, { consecutiveFailures: 0, escalated: undefined });
    if (changedSchedule) fields.nextRunAt = values.enabled ? nextRunAt(values.schedule, this.board.now()) : null;
    if (values.enabled) fields.pausedReason = undefined;
    await this.change(old, fields, !!newSession);
    await this.board.refresh();
    return this.detail(id);
  }
  private async change(item: Automation, fields: Partial<Automation>, reset = false) {
    const id = item.id, card = 'routine-' + id;
    if (fields.enabled === false && (this.preparing.has(id) || this.waiting(item) || this.store.automationRuns[id]?.some(run => run.retryAt))) {
      // Cancellation must take effect before another start or preparation can finish.
      this.cancelPending(item);
      Object.assign(item, fields);
      if (reset) this.clearConversation(id);
      await this.store.save();
    } else {
      await this.store.saveEdit(() => {
        if (this.get(id) !== item) throw new Error('automation not found');
        return { automationEdit: { item, fields }, card: reset && this.store.cards[card] ? { id: card, fields: this.conversationReset() } : undefined };
      });
    }
    this.sync();
  }
  private cancelPending(item: Automation) {
    this.preparing.get(item.id)?.abort();
    const waiting = this.waiting(item);
    if (waiting) {
      this.finished(item, waiting, 'skipped', 'Pausada', '');
      const card = this.store.cards[`routine-${item.id}`];
      if (card) card.waitingSince = null;
    }
    this.clearRetry(item);
  }
  async pause(id: string, reason = 'Pausada por el usuario') {
    const item = this.get(id);
    await this.change(item, { enabled: false, pausedReason: reason, nextRunAt: null });
    await this.expire(item);
    return this.detail(id);
  }
  async resume(id: string) {
    const item = this.get(id);
    await this.expire(item);
    await this.change(item, { enabled: true, pausedReason: undefined, consecutiveFailures: 0, escalated: undefined, nextRunAt: nextRunAt(item.schedule, this.board.now()) });
    return this.detail(id);
  }
  async remove(id: string) {
    const item = this.get(id);
    await this.expire(item);
    if (this.running(item)) throw this.busy(item);
    await mkdir(join(this.root(), '.deleted'), { recursive: true });
    await rename(item.dir, join(this.root(), '.deleted', `${id}-${this.board.now().toISOString().replace(/[:.]/g, '-')}`));
    delete this.store.automations[id]; delete this.store.automationRuns[id];
    if (!this.store.deletedAutomations.includes(id)) this.store.deletedAutomations.push(id);
    await this.store.save(); this.sync(); await this.board.refresh();
  }
  private publicRun(run: AutomationRun) { const { agentPid: _pid, agentStarted: _started, paneId: _pane, retryContext: _context, prepared: _prepared, lastAttemptAt: _attempt, lastAttemptError: _error, leftHomes: _left, ...visible } = run; return visible; }
  private latest(item: Automation) {
    if (!item.lastRun) return null;
    const run = this.publicRun(item.lastRun);
    if (run.status === 'needs' && !this.board.openQuestions(`routine-${item.id}`).length) run.status = 'ok';
    return run;
  }
  async list() { return { automations: await Promise.all(Object.values(this.store.automations).map(async a => ({ ...a, lastRun: this.latest(a), instructionsLength: (await readFile(join(a.dir, 'instructions.md'), 'utf8')).length }))), presets: automationPresets }; }
  async detail(id: string) { const item = this.get(id); return { ...item, lastRun: this.latest(item), instructions: await readFile(join(item.dir, 'instructions.md'), 'utf8'), notes: await readFile(join(item.dir, 'notes.md'), 'utf8').catch(() => ''), runs: this.runs(id) }; }
  runs(id: string, before?: number) { this.get(id); return (this.store.automationRuns[id] || []).filter(run => before === undefined || run.n < before).slice(-20).reverse().map(run => this.publicRun(run)); }
  private append(item: Automation, run: AutomationRun) { const list = this.store.automationRuns[item.id] ||= []; list.push(run); while (list.length > 100) { const at = list.findIndex(row => row.status !== 'running' && row.status !== 'waiting'); if (at < 0) break; list.splice(at, 1); } item.lastRun = run; }
  private running(item: Automation) {
    return [...(this.store.automationRuns[item.id] || [])].reverse().find(run =>
      run.status === 'running' || run.status === 'timeout' && this.reporting.has(run)) || null;
  }
  private waiting(item: Automation) { return [...(this.store.automationRuns[item.id] || [])].reverse().find(run => run.status === 'waiting') || null; }
  private clearRetry(item: Automation) {
    const source = this.store.automationRuns[item.id]?.find(run => run.retryAt);
    if (source) { delete source.retryAt; delete source.retryContext; }
  }
  private finished(item: Automation, run: AutomationRun, status: AutomationRun['status'], summary: string, result: string, countFailure = true) {
    run.status = status; run.finishedAt = this.board.now().toISOString(); run.summary = summary; run.result = result; item.lastRun = run;
    delete run.prepared; delete run.lastAttemptAt; delete run.lastAttemptError; delete run.leftHomes;
    if (status === 'ok' || status === 'needs') { item.consecutiveFailures = 0; delete item.escalated; }
    if (status === 'failed' || status === 'timeout') {
      if ((countFailure && !run.retryOf) || this.board.config.automations?.escalateTo) item.consecutiveFailures++;
      if (!this.board.config.automations?.escalateTo && item.consecutiveFailures >= 3) {
        item.enabled = false; item.pausedReason = 'Tres ejecuciones fallidas seguidas'; item.nextRunAt = null;
      }
      const due = Date.parse(run.finishedAt) + RECOVERY_MS;
      if (item.enabled && !run.retryOf && (!item.nextRunAt || due < Date.parse(item.nextRunAt))) {
        run.retryAt = new Date(due).toISOString();
      }
    }
    if (!run.retryAt) delete run.retryContext;
  }
  private async saveResult(item: Automation, run: AutomationRun) {
    const target = this.board.config.automations?.escalateTo;
    const overdue = run.status === 'running' && run.overdueAt;
    if (target && item.enabled && !item.escalated && (overdue || item.consecutiveFailures >= 2 && !run.retryAt)) {
      // addCardLine saves the card and the streak marker in the same store snapshot.
      item.escalated = true;
      const line = `${item.name} · ejecución ${run.n} ${overdue ? 'demorada' : 'fallida'}: ${run.summary || run.status}`.replace(/[\r\n\u2028\u2029]/g, ' ');
      try { await this.board.addCardLine(target, line, item.session); }
      catch { delete item.escalated; console.error('automation escalation failed'); }
    }
    await this.store.save();
  }
  requireQuestion(id: string, startedAt?: string | null, historical = false) {
    const card = `routine-${id}`;
    if (this.board.openQuestions(card).length) return;
    if (!historical && this.has(id)) startedAt = this.running(this.get(id))?.startedAt;
    if (startedAt && Object.values(this.store.questions).some(q => this.board.questionCard(q.id) === card &&
        Date.parse(q.askedAt) >= Date.parse(startedAt) && Date.parse(q.askedAt) <= this.board.now().getTime())) return;
    throw new Error('No question on this card. Use forge ask first or finish with --status ok');
  }
  // The run's own time, not the attempt's: a retry types the same text, so a first attempt whose Enter was lost is recognized
  // in the box as this run's own text and submitted, never taken for someone's draft.
  private prompt(item: Automation, n: number, at: string) { return `Automatización: ${item.name}\nEjecución ${n} · ${at}\nLee ${join(item.dir, 'instructions.md')} y ${join(item.dir, 'notes.md')}. Haz esta ejecución. Si necesitas una respuesta, usa forge ask antes de marcar needs. Al terminar, usa forge automation done ${item.id} --run ${n} --status ok|needs|failed --summary "<una frase>" [--result <ruta o URL>].`; }
  private conversationReset() {
    return { resumeId: undefined, resumeHome: undefined, resumeCwd: undefined, segments: [], sessionId: undefined, sessionCreated: undefined, sleptAt: undefined };
  }
  clearConversation(id: string) {
    const cardId = `routine-${id}`;
    const saved = this.store.cards[cardId];
    if (saved) Object.assign(saved, this.conversationReset());
  }
  private async rotate(item: Automation, n: number) {
    if (item.threadMode !== 'new') return;
    const previous = item.session, next = this.board.availableName(normalizeSessionName(`automation-${item.id}-${n}`));
    if (previous === next) return; // handed over again: this run already has its own thread
    const card = this.board.card(`routine-${item.id}`);
    if (card?.turn === 'working' && !card.runningSince) throw new Error('agent working');
    const pane = this.board.pane(`routine-${item.id}`);
    if (pane && card?.agent === 'claude') {
      const parsed = parseClaudeScreen(await paneText(this.board.config, pane.id));
      if (parsed.screen.kind !== 'composer' || parsed.draft) throw new Error(parsed.draft ? 'draft in composer' : 'screen blocked');
    }
    if (pane && card?.agent === 'codex') {
      const screen = await paneText(this.board.config, pane.id);
      const prompt = [...screen.replace(/\x1b\[2m[^\x1b]*\x1b\[(?:0|22)?m/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n')].reverse().find(line => /^\s*›(?: |$)/.test(line));
      if (!prompt || prompt.replace(/^\s*› ?/, '').trim()) throw new Error(prompt ? 'draft in composer' : 'screen blocked');
    }
    const target = exactSessionTarget(previous);
    const marker = await tmux(this.board.config, ['show-options', '-v', '-t', target, '@forja_created']).catch(() => '');
    if (marker.trim() === '1') await tmux(this.board.config, ['kill-session', '-t', target]);
    else if (await tmux(this.board.config, ['has-session', '-t', target]).then(() => true, () => false)) throw new Error('session not created by Forge');
    this.clearConversation(item.id);
    item.session = next;
    this.sync(); await this.store.save(); await this.board.refresh();
  }
  // A routine session that another program resumed in place under another account or folder (an account move) stops
  // on Claude's folder-trust or account choice. Forge answers them the way it does for a session it starts or wakes:
  // its folders are its own, and the thread is copied to the signed-in account. Any other screen is left alone.
  private async unblock(item: Automation) {
    const id = `routine-${item.id}`, pane = this.board.pane(id);
    if (!pane || this.board.card(id)?.agent !== 'claude') return;
    const screen = await paneText(this.board.config, pane.id).catch(() => '');
    if (parseClaudeScreen(screen).screen.kind === 'composer' || !blockedReason(screen) && !ownerMoveKey(screen)) return;
    await waitForSessionReady(this.board, id, 'claude', item.session, pane.id).catch(() => {});
  }
  // A session whose account lost its sign-in answers nothing until someone signs in again. Forge closes it, and the run
  // wakes the same conversation under the account it picks now. It stays as it is when that is the same account, when
  // the conversation is unknown, while the session has a draft or work of its own running, or when this run already left
  // the picked account. `waiting` is saved before closing, so a restart in between finds the run and retries it.
  private async leaveSignedOut(item: Automation, run: AutomationRun, waiting = false) {
    const id = `routine-${item.id}`, pane = this.board.pane(id), source = this.board.conversationSource(id);
    if (!pane || !source?.id || this.board.card(id)?.agent !== 'claude') return false;
    // The error can still be on screen while the next turn already streams: then Claude itself says it is busy.
    const signedOut = async () => {
      const screen = await paneText(this.board.config, pane.id).catch(() => '');
      const { screen: { kind }, draft } = parseClaudeScreen(screen);
      return signedOutScreen(screen) && kind !== 'running' && !(kind === 'composer' && this.board.card(id)?.agentState === 'busy') && (!draft || draft === 'Once fixed, resend your message');
    };
    if (!await signedOut()) return false;
    const home = await pickHome(this.board.config, 'claude', source.home);
    if (!home || home === source.home || run.leftHomes?.includes(home) || source.pid && (await liveChildren(source.pid)).length) return false;
    if (!await signedOut() || run.finishedAt || this.reporting.has(run)) return false; // it moved on, or its result came in, meanwhile
    (run.leftHomes ||= []).push(source.home);
    // the stored card, not the public one: only it carries the conversation to resume
    if (waiting) { run.status = 'waiting'; const card = this.store.cards[id]; if (card) await this.store.set({ ...card, runningSince: null }); }
    await this.store.save();
    await tmux(this.board.config, ['kill-session', '-t', exactSessionTarget(pane.session)]);
    await this.board.refresh();
    return true;
  }
  private deadline(item: Automation, run: AutomationRun) {
    const limit = item.maxRunMinutes * 60000;
    const end = Date.parse(run.startedAt) + limit;
    const slot = item.nextRunAt && Date.parse(item.nextRunAt) > end ? item.nextRunAt : nextRunAt(item.schedule, new Date(end));
    return Math.min(end + limit, slot ? Date.parse(slot) : Infinity, run.releaseAt ? Date.parse(run.releaseAt) : Infinity);
  }
  private busy(item: Automation) {
    const run = this.running(item);
    if (run && this.reporting.has(run)) return new Error('automation running: saving the result. Retry when the save finishes.');
    return new Error(run
      ? `automation already running (run ${run.n}) until at most ${new Date(this.deadline(item, run)).toISOString()}. Pause to stop future starts.`
      : 'automation running: waiting to start. Pause to cancel the wait.');
  }
  private async activity(item: Automation, run: AutomationRun) {
    const pane = (await panes(this.board.config)).find(p => !p.dead && p.session === item.session &&
      (!run.sessionId || p.sessionId === run.sessionId && p.sessionCreated === run.sessionCreated) && (run.paneId ? p.id === run.paneId : p.windowActive && p.paneActive));
    if (!pane) return 'gone';
    const all = await processes([pane.pid]);
    const agent = (await detectAgents(this.board.config, [pane], all)).get(pane.pid);
    if (!agent || run.agentPid && agent.pid !== run.agentPid ||
        run.agentStarted && all.find(proc => proc.pid === agent.pid)?.startedTicks !== run.agentStarted) return 'gone';
    if (!run.agentPid && (!run.sessionId || agent.kind !== item.agent)) return 'unknown';
    if (backgroundShells(agent.pid, all).length || await ownedLaneActive(agent.pid, all, new Map(), this.board.config, agent.home)) return 'working';
    const screen = await paneText(this.board.config, pane.id).catch(() => '');
    const kind = agent.kind === 'claude' ? parseClaudeScreen(screen).screen.kind :
      agent.kind === 'codex' ? parseCodexScreen(screen).screen.kind : null;
    if (agent.state === 'waiting' || kind && !['running', 'composer', 'unknown'].includes(kind)) return 'idle';
    return kind === 'running' || agent.state === 'busy' || agent.kind === 'codex' && await openCodexTurn(agent.pid) ||
      screenWork(screen, this.board.config.agents[agent.kind]?.workingPattern) ? 'working' : 'idle';
  }
  // Also checked by owner actions, even with the scheduler off. A delayed
  // first observation never extends the original deadline.
  private expiring = new Map<string, Promise<AutomationRun | undefined>>();
  private expire(item: Automation) {
    const pending = this.expiring.get(item.id);
    if (pending) return pending;
    const pass = this.checkDeadline(item).finally(() => this.expiring.delete(item.id));
    this.expiring.set(item.id, pass);
    return pass;
  }
  private async checkDeadline(item: Automation) {
    const run = this.running(item), now = this.board.now();
    if (!run || this.reporting.has(run) || this.preparing.has(item.id) ||
        now.getTime() <= Date.parse(run.startedAt) + item.maxRunMinutes * 60000) return;
    const activity = await this.activity(item, run).catch(() => 'unknown');
    if (run.finishedAt || this.reporting.has(run) || run.status !== 'running') return;
    const deadline = this.deadline(item, run);
    if (activity === 'working') {
      if (!run.overdueAt || !item.escalated && this.board.config.automations?.escalateTo) {
        run.overdueAt ||= now.toISOString();
        run.releaseAt = new Date(deadline).toISOString();
        run.summary = 'Sigue trabajando fuera de plazo hasta ' + run.releaseAt;
        await this.saveResult(item, run);
      }
      if (now.getTime() < deadline || run.finishedAt || this.reporting.has(run)) return;
    }
    const summary = activity === 'working' ? 'Tiempo agotado. El agente sigue trabajando, sin reintento.' : 'Empezó y no terminó';
    this.finished(item, run, 'timeout', summary, '');
    item.numberedResults = true;
    if (activity !== 'gone') { delete run.retryAt; delete run.retryContext; }
    await this.saveResult(item, run);
    await this.board.routine('done', item.id, 'failed', summary, '');
    return activity === 'working' && item.nextRunAt && Date.parse(item.nextRunAt) === deadline ? run : undefined;
  }
  async run(id: string, trigger: AutomationRun['trigger'] = 'manual', scheduledAt: string | null = null, context?: string, retry?: AutomationRun, draftWaitMs?: number, retryOf?: number) {
    const item = this.get(id);
    if (!item.enabled && trigger !== 'manual') throw new Error('automation paused');
    if (context !== undefined && (typeof context !== 'string' || context.length > 1000 || /[\r\n\u2028\u2029]/.test(context))) throw new Error('invalid context');
    if (this.running(item) || this.expiring.has(id)) await this.expire(item);
    if (this.running(item) || this.waiting(item) && !retry) throw this.busy(item);
    const n = retry?.n ?? (this.store.automationRuns[id]?.at(-1)?.n || 0) + 1;
    const run: AutomationRun = retry || { n, trigger, scheduledAt, startedAt: this.board.now().toISOString(), finishedAt: null, status: 'running', summary: '', result: '', threadId: null };
    if (!retry) {
      // Consume a retry and reserve its run in one write, before any external work.
      this.clearRetry(item);
      if (retryOf) run.retryOf = retryOf;
      this.append(item, run);
    } else { run.status = 'running'; item.lastRun = run; }
    run.lastAttemptAt = this.board.now().toISOString();
    if (context !== undefined) run.retryContext = context;
    await this.store.save();
    try {
      const commands = this.board.config.automations?.prepare;
      if (!item.enabled && trigger !== 'manual') {
        this.finished(item, run, 'skipped', 'Pausada', '');
        await this.store.save();
        return this.detail(id);
      }
      if (!retry && commands && Object.hasOwn(commands, id)) {
        const spec = commands[id];
        const controller = new AbortController();
        this.preparing.set(id, controller);
        try { run.prepared = await prepare(spec.command, spec.timeoutMs, controller.signal).catch(() => 'Preparation failed to start'); }
        finally { this.preparing.delete(id); }
        if (run.finishedAt) return this.detail(id);
        if (controller.signal.aborted) {
          this.finished(item, run, 'skipped', 'Pausada', '');
          await this.store.save();
          return this.detail(id);
        }
        run.startedAt = this.board.now().toISOString();
        await this.store.save();
      }
      // An account mover may have replaced the session since the board last looked: its old pane is gone then.
      const known = this.board.pane(`routine-${id}`);
      if (!known || await paneText(this.board.config, known.id).then(() => false, () => true)) await this.board.refresh();
      await this.leaveSignedOut(item, run);
      await this.unblock(item);
      await this.leaveSignedOut(item, run); // a trusted folder can open straight onto the login dialog
      await this.rotate(item, n);
      const routine = this.board.config.routines!.find(r => r.id === id)!;
      routine.prompt = this.prompt(item, n, run.scheduledAt || run.startedAt);
      const combined = run.prepared ? [context, run.prepared].filter(Boolean).join(' ').slice(-1000) : context;
      const card = await runRoutine(this.board, id, combined, draftWaitMs, async () => { await this.reporting.get(run)?.catch(() => {}); return !!run.finishedAt; });
      // A short run can report its result before its own start returns: that result stands.
      if (run.finishedAt) return this.detail(id);
      run.status = 'running'; run.summary = ''; run.startedAt = this.board.now().toISOString();
      delete run.lastAttemptAt; delete run.lastAttemptError;
      Object.assign(run, this.board.agentIdentity(card.id));
      run.paneId = this.board.pane(card.id)?.id;
      run.sessionId = card.sessionId;
      run.sessionCreated = card.sessionCreated;
      run.threadId = this.store.cards[card.id]?.resumeId || card.sessionId || null;
      await this.store.save();
      return this.detail(id);
    } catch (error) {
      if (run.finishedAt) return this.detail(id);
      const message = error instanceof Error ? error.message : String(error);
      const cardId = `routine-${id}`;
      const live = message === 'delivery uncertain' && this.board.pane(cardId);
      if (live && !live.dead) {
        // Enter may have started this run. Keep its identity for the normal deadline and numbered result.
        Object.assign(run, this.board.agentIdentity(cardId), { paneId: live.id, sessionId: live.sessionId,
          sessionCreated: live.sessionCreated, threadId: this.store.cards[cardId]?.resumeId || live.sessionId });
        run.lastAttemptError = message;
        await this.store.save();
        throw error;
      }
      const pane = /screen blocked/i.test(message) && this.board.pane(`routine-${id}`);
      const reason = pane ? blockedReason(await paneText(this.board.config, pane.id).catch(() => '')) : '';
      if (!reason && (trigger === 'schedule' || trigger === 'agent') && transientStart(message) && this.board.now().getTime() <= Date.parse(scheduledAt || run.startedAt) + item.maxRunMinutes * 60000) {
        run.status = 'waiting'; run.summary = WAITING; run.retryContext = context; run.lastAttemptError = message;
        const card = this.board.card(`routine-${id}`);
        if (card) await this.board.store.set({ ...card, need: null, needReason: '', runningSince: null, waitingSince: scheduledAt || run.startedAt, lastStatus: null, lastSummary: WAITING, updatedAt: this.board.now().toISOString() });
        await this.store.save(); await this.board.refresh();
        throw error;
      }
      this.finished(item, run, 'failed', `No inició: ${reason || message}`.slice(0, 240), '', !!reason || trigger !== 'manual' || !transientStart(message));
      if (message === 'delivery uncertain') this.clearRetry(item);
      await this.saveResult(item, run);
      await this.board.routine('done', id, 'failed', run.summary, '').catch(() => {});
      throw error;
    }
  }
  async start(id: string, trigger: AutomationRun['trigger'] = 'agent') {
    const item = this.get(id);
    if (this.running(item) || this.expiring.has(id)) await this.expire(item);
    if (this.running(item) || this.waiting(item)) throw this.busy(item);
    const n = (this.store.automationRuns[id]?.at(-1)?.n || 0) + 1;
    const run: AutomationRun = { n, trigger, scheduledAt: null, startedAt: this.board.now().toISOString(), finishedAt: null, status: 'running', summary: '', result: '', threadId: this.board.card(`routine-${id}`)?.sessionId || null };
    const pane = this.board.pane(`routine-${id}`);
    Object.assign(run, this.board.agentIdentity(`routine-${id}`));
    run.paneId = pane?.id;
    run.sessionId = pane?.sessionId;
    run.sessionCreated = pane?.sessionCreated;
    this.clearRetry(item); this.append(item, run); await this.store.save();
    await this.board.routine('start', id, undefined, undefined, undefined);
    return this.detail(id);
  }
  async done(id: string, status: 'ok' | 'needs' | 'failed' = 'ok', summary = '', result = '', number?: unknown) {
    const item = this.get(id);
    if (this.expiring.has(id)) await this.expiring.get(id);
    const rows = this.store.automationRuns[id];
    if (number !== undefined && !/^[1-9]\d*$/.test(String(number))) throw new Error('invalid --run number');
    if (number === undefined && item.numberedResults) throw new Error('Specify --run N from the automation prompt after a timeout');
    const run = number === undefined ? this.running(item) : rows.find(row => row.n === Number(number));
    if (!run || !['running', 'timeout'].includes(run.status)) throw new Error('automation not running');
    if (!['ok', 'needs', 'failed'].includes(status) || typeof summary !== 'string' || summary.length > 240 || /[\r\n]/.test(summary)) throw new Error('invalid run result');
    if (this.reporting.has(run)) throw new Error('automation result already being written');
    const report = (async () => {
      if (run.status === 'timeout') {
        if (typeof result !== 'string' || result.length > 500 || result && !validManualLink(result) || /[\u0000-\u001f\u007f\u2028\u2029]/.test(summary)) throw new Error('invalid run result');
        if (status === 'needs') this.requireQuestion(id, run.startedAt, true);
        const newer = rows.some(row => row.n > run.n && row.status !== 'skipped');
        if (newer) {
          Object.assign(run, { status, summary, result, finishedAt: this.board.now().toISOString() });
          await this.store.save();
          return;
        }
        this.clearRetry(item);
      }
      await this.board.routine('done', id, status, summary, result);
      this.finished(item, run, status, summary, result);
      await this.saveResult(item, run);
    })();
    this.reporting.set(run, report);
    try { await report; } finally { this.reporting.delete(run); }
    return this.detail(id);
  }
  async tick() {
    if (this.passing) return;
    this.passing = true;
    // Preparation can take longer than the interval between two other jobs.
    // Reserve each run synchronously, then let later ticks pass while it prepares.
    const preparing: Promise<unknown>[] = [];
    const launch = async (item: Automation, slot: string, source?: AutomationRun) => {
      const start = this.run(item.id, source?.trigger === 'agent' ? 'agent' : 'schedule', slot, source?.retryContext, undefined, 0, source?.n).catch(() => {});
      if (this.board.config.automations?.prepare?.[item.id]) preparing.push(start);
      else await start;
    };
    try {
      const now = this.board.now();
      const mode = this.board.config.automations?.scheduler || 'log';
      for (const item of Object.values(this.store.automations)) {
        if (this.expiring.has(item.id)) continue;
        const current = this.running(item);
        if (mode === 'off') {
          if (current) await this.expire(item);
          continue;
        }
        if (current && (this.reporting.has(current) || this.preparing.has(item.id))) continue;
        let collision;
        if (current && now.getTime() > Date.parse(current.startedAt) + item.maxRunMinutes * 60000) {
          collision = await this.expire(item);
        } else if (item.enabled && current && !current.lastAttemptAt && await this.leaveSignedOut(item, current, true).catch(() => false)) {
          // Its login ended during the run (Claude only finds out when it answers): the same run is handed over again.
          await this.run(item.id, current.trigger, current.scheduledAt, current.retryContext, current, 0).catch(() => {});
        }
        const pending = this.waiting(item);
        if (item.enabled && pending && (mode === 'on' || pending.trigger === 'agent' || pending.leftHomes)) {
          const superseded = pending.retryOf && item.nextRunAt && now.getTime() >= Date.parse(item.nextRunAt);
          if (superseded || now.getTime() > Date.parse(pending.scheduledAt || pending.startedAt) + item.maxRunMinutes * 60000) {
            this.finished(item, pending, 'failed', `No inició: ${expiredReason(pending.lastAttemptError)}`, '');
            await this.saveResult(item, pending);
            await this.board.routine('done', item.id, 'failed', pending.summary, '');
          } else if (now.getTime() >= Date.parse(pending.lastAttemptAt || pending.startedAt) + RETRY_MS) {
            await this.run(item.id, pending.trigger, pending.scheduledAt, pending.retryContext, pending, 0).catch(() => {});
          }
        }
        const source = this.store.automationRuns[item.id]?.find(run => run.retryAt);
        if (item.enabled && source?.retryAt && (mode === 'on' || source.trigger === 'agent')) {
          const due = Date.parse(source.retryAt);
          if (item.nextRunAt && Math.max(due, now.getTime()) >= Date.parse(item.nextRunAt)) {
            this.clearRetry(item);
            await this.store.save();
          } else if (now.getTime() >= due) {
            await launch(item, source.retryAt, source);
          }
        }
        if (!item.enabled || !item.nextRunAt || Date.parse(item.nextRunAt) > now.getTime()) continue;
        const scheduledAt = item.nextRunAt;
        item.nextRunAt = nextRunAt(item.schedule, now);
        await this.store.save(); this.sync();
        // `external` automations are started by a timer of the machine's own, which prepares their data first: only logged.
        if (mode === 'log' || this.board.config.automations?.external?.includes(item.id)) {
          await appendFile(join(dirname(this.store.path), 'automations.jsonl'), JSON.stringify({ at: now.toISOString(), id: item.id, scheduledAt, action: 'would-start' }) + '\n', { mode: 0o600 });
          continue;
        }
        const overlap = collision || this.running(item) || this.waiting(item);
        if (overlap) {
          const n = (this.store.automationRuns[item.id]?.at(-1)?.n || 0) + 1;
          const row: AutomationRun = { n, trigger: 'schedule', scheduledAt, startedAt: now.toISOString(), finishedAt: now.toISOString(), status: 'skipped', summary: 'La ejecución anterior sigue activa', result: '', threadId: overlap.threadId };
          this.append(item, row); await this.store.save();
          continue;
        }
        await launch(item, scheduledAt);
      }
    } finally { this.passing = false; }
    await Promise.all(preparing);
  }
}
