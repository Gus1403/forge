import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { statePath } from './config.js';
import type { StoredCard, StoredQuestion, StoredWalkPage } from './types.js';
import type { PushSubscriptionRecord } from './push.js';
import type { Automation, AutomationRun } from './automations.js';
import type { DeviceRecord, PairCode } from './devices.js';

export const SEND_KEY_MS = 24 * 60 * 60 * 1000;

export class Store {
  sendKeys: Record<string, { at: number; result: unknown }> = Object.create(null);
  private sendsInFlight = new Map<string, Promise<unknown>>();
  cards: Record<string, StoredCard> = Object.create(null);
  questions: Record<string, StoredQuestion> = Object.create(null);
  walkPages: Record<string, StoredWalkPage> = Object.create(null);
  answers: { card: string; questionId: string; text: string; answeredAt: string; relayedBy?: string; routed?: { questionId: string; ok: boolean; reason?: string }[] }[] = [];
  subscriptions: PushSubscriptionRecord[] = [];
  devices: DeviceRecord[] = [];
  pairCodes: PairCode[] = [];
  routineDay = '';
  dismissed: string[] = [];
  sessionAliases: Record<string, string> = Object.create(null);
  order: Record<string, string[]> = Object.create(null);
  recheckEvents: { questionId: string; at: string; mode: 'live' | 'shadow'; outcome?: 'session_closed' | 'answered' | 'reasked' | 'no_action' }[] = [];
  /** Iteración 16: the folders the owner keeps in manual order (board id → 'manual'; absent is Prioridad). */
  listModes: Record<string, 'manual'> = Object.create(null);
  tombstones: Record<string, { sessionId: string; sessionCreated: string; panePid: number }> = Object.create(null);
  customerDismissed: Record<string, string> = Object.create(null);
  automations: Record<string, Automation> = Object.create(null);
  automationRuns: Record<string, AutomationRun[]> = Object.create(null);
  deletedAutomations: string[] = [];
  lastHost = 'local';
  readonly path: string;
  private pending: Promise<void> = Promise.resolve();
  constructor(path = statePath()) { this.path = path; }
  async load() { try { const data = JSON.parse(await readFile(this.path, 'utf8')); this.cards = Object.assign(Object.create(null), data.cards || {}); this.questions = Object.assign(Object.create(null), data.questions || {}); this.walkPages = Object.assign(Object.create(null), data.walkPages || {}); this.answers = data.answers || []; this.subscriptions = Array.isArray(data.subscriptions) ? data.subscriptions.slice(-20) : []; this.devices = Array.isArray(data.devices) ? data.devices : []; this.pairCodes = Array.isArray(data.pairCodes) ? data.pairCodes : []; this.routineDay = data.routineDay || ''; this.dismissed = Array.isArray(data.dismissed) ? data.dismissed : []; this.sessionAliases = Object.assign(Object.create(null), data.sessionAliases || {}); this.order = Object.assign(Object.create(null), data.order || {}); this.recheckEvents = Array.isArray(data.recheckEvents) ? data.recheckEvents : []; this.listModes = Object.assign(Object.create(null), data.listModes || {}); this.tombstones = Object.assign(Object.create(null), data.tombstones || {}); this.customerDismissed = Object.assign(Object.create(null), data.customerDismissed || {}); this.automations = Object.assign(Object.create(null), data.automations || {}); this.automationRuns = Object.assign(Object.create(null), data.automationRuns || {}); this.deletedAutomations = Array.isArray(data.deletedAutomations) ? data.deletedAutomations : []; this.sendKeys = Object.assign(Object.create(null), data.sendKeys || {}); this.lastHost = typeof data.lastHost === 'string' ? data.lastHost : 'local'; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
  save() {
    // Stringify synchronously for a consistent snapshot. Most rows already
    // lack the derived collections and need no copy on every single edit.
    const cards: Record<string, StoredCard> = Object.create(null);
    for (const [id, card] of Object.entries(this.cards)) {
      cards[id] = card.questions || card.waiting || card.tasks
        ? { ...card, questions: undefined, waiting: undefined, tasks: undefined } : card;
    }
    const data = JSON.stringify({ cards, questions: this.questions, walkPages: this.walkPages, answers: this.answers, subscriptions: this.subscriptions, devices: this.devices, pairCodes: this.pairCodes, routineDay: this.routineDay, dismissed: this.dismissed, sessionAliases: this.sessionAliases, order: this.order, recheckEvents: this.recheckEvents, listModes: this.listModes, tombstones: this.tombstones, customerDismissed: this.customerDismissed, automations: this.automations, automationRuns: this.automationRuns, deletedAutomations: this.deletedAutomations, lastHost: this.lastHost, sendKeys: this.sendKeys });

    this.pending = this.pending.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${randomUUID()}.tmp`;
      await writeFile(tmp, data, { mode: 0o600 });
      await rename(tmp, this.path);
    });
    return this.pending;
  }
  // Callers write the public card; the server-only stamps (when a routine last started, when a session was last seen or
  // went away) are not on it, so a card that leaves them out keeps the stored ones instead of losing them.
  set(card: StoredCard) {
    const previous = this.cards[card.id];
    // An outstanding task may finish with the snapshot it took before deletion.
    // Only restoreCard may clear the marker. Pending reassignment keeps it.
    if (previous?.deletedAt && previous.deletedAt !== card.deletedAt) throw new Error('card not found');
    const kept = previous ? Object.fromEntries((['lastStartedAt', 'lastSeenAt', 'goneSince', 'unreadReason', 'restoredAt'] as const).filter(key => !(key in card) && previous[key] !== undefined).map(key => [key, previous[key]])) : {};
    const { questions: _derived, waiting: _waiting, tasks: _tasks, ...saved } = card;
    this.cards[card.id] = { ...saved, ...kept }; return this.save();
  }
  delete(id: string) { delete this.cards[id]; return this.save(); }
  sentWith(key: string, now = Date.now()) {
    const seen = this.sendKeys[key];
    return seen && now - seen.at < SEND_KEY_MS ? seen : undefined;
  }
  async sendOnce(card: string, clientKey: unknown, deliver: () => Promise<unknown>) {
    if (clientKey === undefined) return deliver();
    if (typeof clientKey !== 'string' || !/^[A-Za-z0-9._:-]{8,100}$/.test(clientKey)) throw new Error('invalid idempotencyKey');
    const key = card + '\u0000' + clientKey;
    // The operation owns the lock, even if its HTTP connection has already closed.
    const running = this.sendsInFlight.get(key);
    if (running) return running;
    const seen = this.sentWith(key);
    if (seen) return seen.result;
    const send = deliver().then(async result => {
      const at = Date.now();
      for (const [old, entry] of Object.entries(this.sendKeys)) if (at - entry.at >= SEND_KEY_MS) delete this.sendKeys[old];
      this.sendKeys[key] = { at, result };
      await this.save();
      return result;
    });
    this.sendsInFlight.set(key, send);
    try { return await send; } finally { this.sendsInFlight.delete(key); }
  }
  recordAnswer(card: string, questionId: string, value: string, routed?: { questionId: string; ok: boolean; reason?: string }[], relayedBy?: string) { this.answers.push({ card, questionId, text: value, answeredAt: new Date().toISOString(), ...(routed ? { routed } : {}), ...(relayedBy ? { relayedBy } : {}) }); this.answers = this.answers.slice(-500); return this.save(); }
}
