import { mkdir, readFile, rename, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Attempt } from './send-recovery.js';
import { HookRefusal } from './hooks.js';
import { WorkerRefusal } from './protocol/client.js';
import { createHash, randomUUID } from 'node:crypto';
import { statePath } from './config.js';
import type { HeldMessage, StoredCard, StoredQuestion, StoredWalkPage } from './types.js';
import type { PushSubscriptionRecord } from './push.js';
import type { Automation, AutomationRun } from './automations.js';
import type { DeviceRecord, PairCode } from './devices.js';

export const SEND_KEY_MS = 24 * 60 * 60 * 1000;

// Only board edits with no external effect can wait for disk before becoming visible.
export type BoardEdit = {
  // Publish the committed view before the next prepare reads it.
  publish?: () => void;
  card?: { id: string; fields: Partial<StoredCard> | null };
  order?: Record<string, string[]>;
  mode?: { list: string; manual: boolean };
  automation?: Automation;
  automationEdit?: { item: Automation; fields: Partial<Automation> };
  question?: { row: StoredQuestion; fields: Partial<StoredQuestion> };
  ask?: { question: StoredQuestion; superseded: StoredQuestion[] };
  close?: { questions: StoredQuestion[]; fields: Partial<StoredQuestion> };
};

// Match the exact input the agent received, including unique upload paths.
// Receipts keep a digest, not a second copy of the message.
export const sendDigest = (text: unknown, files: unknown = []) =>
  createHash('sha256').update(JSON.stringify([text, files])).digest('hex');
type SendEvidence = { home?: string; kind?: string; files?: string[]; at: number; digest: string; nativeId?: string; token?: string; row?: string };
export type SendEntry = { at: number; fingerprint?: string; uploads?: [id: string, file: string | null][]; result?: unknown; attempt?: Attempt; evidence?: SendEvidence };

export class Store {
  restoredWakes: Record<string, { token: string; home: string }> = Object.create(null);
  pendingDone: Record<string, { id: string; line: string; nextAt: number; firstAt?: number }> = Object.create(null);
  /** `uploads`: the ids a message's files had and what each file was, so the same files uploaded again are the same message. */
  sendKeys: Record<string, SendEntry> = Object.create(null);
  private keysSince: number;
  private keysStamp() { return sendDigest(Object.keys(this.sendKeys)); }
  // An ordinary copy can have equal creation and modification times. Mark our
  // atomic writes one millisecond earlier so a copy or rewrite breaks coverage.
  private coverageTime(birthtime: Date) { return new Date(birthtime.getTime() - 1); }
  private refused = new Map<string, { at: number; reason: string }>();
  private sendsInFlight = new Map<string, { fingerprint: string; uploads: [string, string | null][]; send: Promise<unknown> }>();
  cards: Record<string, StoredCard> = Object.create(null);
  questions: Record<string, StoredQuestion> = Object.create(null);
  walkPages: Record<string, StoredWalkPage> = Object.create(null);
  answers: { card: string; questionId: string; text: string; answeredAt: string; via?: string; relayedBy?: string; routed?: { questionId: string; ok: boolean; reason?: string }[] }[] = [];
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
  automations: Record<string, Automation> = Object.create(null);
  automationRuns: Record<string, AutomationRun[]> = Object.create(null);
  deletedAutomations: string[] = [];
  lastHost = 'local';
  readonly path: string;
  private pending: Promise<void> = Promise.resolve();
  constructor(path = statePath(), startedAt = Date.now()) { this.path = path; this.keysSince = startedAt; }
  async load() { try { const data = JSON.parse(await readFile(this.path, 'utf8')); this.cards = Object.assign(Object.create(null), data.cards || {}); this.questions = Object.assign(Object.create(null), data.questions || {}); this.walkPages = Object.assign(Object.create(null), data.walkPages || {}); this.answers = data.answers || []; this.subscriptions = Array.isArray(data.subscriptions) ? data.subscriptions.slice(-20) : []; this.devices = Array.isArray(data.devices) ? data.devices : []; this.pairCodes = Array.isArray(data.pairCodes) ? data.pairCodes : []; this.routineDay = data.routineDay || ''; this.dismissed = Array.isArray(data.dismissed) ? data.dismissed : []; this.sessionAliases = Object.assign(Object.create(null), data.sessionAliases || {}); this.order = Object.assign(Object.create(null), data.order || {}); this.recheckEvents = Array.isArray(data.recheckEvents) ? data.recheckEvents : []; this.listModes = Object.assign(Object.create(null), data.listModes || {}); this.tombstones = Object.assign(Object.create(null), data.tombstones || {}); this.automations = Object.assign(Object.create(null), data.automations || {}); this.automationRuns = Object.assign(Object.create(null), data.automationRuns || {}); this.deletedAutomations = Array.isArray(data.deletedAutomations) ? data.deletedAutomations : []; this.restoredWakes = Object.assign(Object.create(null), data.restoredWakes || {}); this.sendKeys = Object.assign(Object.create(null), data.sendKeys || {}); this.pendingDone = Object.assign(Object.create(null), data.pendingDone || {}); this.lastHost = typeof data.lastHost === 'string' ? data.lastHost : 'local';
    this.keysSince = Date.now();
    this.refused.clear();
    // A restart cannot distinguish a crash before Enter from a lost receipt.
    for (const q of Object.values(this.questions)) {
      const pending = q.pendingAnswer;
      if (!pending || pending.sent) continue;
      // Older versions saved the intent but had no pre-dispatch marker.
      const legacy = q.answerAttempt === undefined && !pending.attempts &&
        (!pending.deliverAt || Date.parse(pending.deliverAt) <= Date.now());
      if (q.answerAttempt || legacy) {
        pending.uncertain = true;
        delete pending.nextAt;
      }
    }
    for (const card of Object.values(this.cards)) {
      const legacy = card as StoredCard & { pendingHarnessMessages?: string[]; pendingHarnessDraft?: unknown; pendingHarnessKey?: string };
      for (const text of legacy.pendingHarnessMessages || []) (card.held ||= []).push({ id: randomUUID(), text, at: card.updatedAt, state: 'not_sent' });
      if (legacy.pendingHarnessKey) delete this.sendKeys[card.id + '\u0000' + legacy.pendingHarnessKey];
      delete legacy.pendingHarnessMessages; delete legacy.pendingHarnessDraft; delete legacy.pendingHarnessKey;
    }
    if (data.sendKeys && Number.isSafeInteger(data.keysSince) && data.keysSince > 0 && data.keysSince <= this.keysSince &&
        data.keysStamp === this.keysStamp()) {
      // An older snapshot written over the file can still have a consistent set of keys.
      const { birthtime, mtime } = await stat(this.path);
      if (this.coverageTime(birthtime).getTime() === mtime.getTime()) this.keysSince = data.keysSince;
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
  private snapshot(edit: BoardEdit) {
    const cards: Record<string, StoredCard> = Object.create(null);
    for (const [id, card] of Object.entries(this.cards)) {
      cards[id] = card.questions || card.waiting || card.tasks
        ? { ...card, questions: undefined, waiting: undefined, tasks: undefined } : card;
    }
    if (edit.card) {
      const { id, fields } = edit.card;
      if (!fields) delete cards[id];
      else cards[id] = { ...cards[id], ...fields, questions: undefined, waiting: undefined, tasks: undefined };
    }
    const { ask, automation, automationEdit, close, mode, question } = edit;
    const questions = close || ask || question ? { ...this.questions } : this.questions;
    let walkPages = this.walkPages;
    if (question) {
      const { row, fields } = question;
      questions[row.id] = { ...row, ...fields };
      if ('savedAnswers' in fields && row.pageId && walkPages[row.pageId]) {
        walkPages = { ...walkPages, [row.pageId]: { ...walkPages[row.pageId], savedAnswers: fields.savedAnswers } };
      }
    }
    if (ask) {
      questions[ask.question.id] = ask.question;
      for (const q of ask.superseded) questions[q.id] = { ...q, notifyError: 'silent superseded' };
    }
    const updated = automationEdit ? { ...automationEdit.item, ...automationEdit.fields } : automation;
    const automations = updated ? { ...this.automations, [updated.id]: updated } : this.automations;
    const automationRuns = automation ? { ...this.automationRuns, [automation.id]: [] } : this.automationRuns;
    const dismissed = close ? [...this.dismissed] : this.dismissed;
    if (close) for (const q of close.questions) {
      questions[q.id] = { ...q, ...close.fields };
      if (q.externalId && !dismissed.includes(q.externalId)) dismissed.push(q.externalId);
    }
    const order = edit.order ? { ...this.order, ...edit.order } : this.order;
    const listModes = mode ? { ...this.listModes, [mode.list]: mode.manual ? 'manual' : undefined } : this.listModes;
    return JSON.stringify({ cards, questions, walkPages, answers: this.answers, subscriptions: this.subscriptions, devices: this.devices, pairCodes: this.pairCodes, routineDay: this.routineDay, dismissed, sessionAliases: this.sessionAliases, order, recheckEvents: this.recheckEvents, listModes, tombstones: this.tombstones, automations, automationRuns, deletedAutomations: this.deletedAutomations, lastHost: this.lastHost, restoredWakes: this.restoredWakes, sendKeys: this.sendKeys, pendingDone: this.pendingDone, keysSince: this.keysSince, keysStamp: this.keysStamp() });
  }
  // Serialize at the head of the queue. A later write sees a preceding edit
  // only if its rename succeeded. Never rewind live delivery or run state.
  save() { return this.saveEdit(() => ({})); }
  saveEdit(prepare: () => BoardEdit | undefined) {
    this.pending = this.pending.catch(() => {}).then(async () => {
      const edit = prepare();
      if (!edit) return;
      const data = this.snapshot(edit);
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${randomUUID()}.tmp`;
      await writeFile(tmp, data, { mode: 0o600 });
      const { atime, birthtime } = await stat(tmp);
      await utimes(tmp, atime, this.coverageTime(birthtime));
      await rename(tmp, this.path);
      if (edit.card) {
        const { id, fields } = edit.card;
        if (!fields) delete this.cards[id];
        else if (this.cards[id]) Object.assign(this.cards[id], fields);
        else this.cards[id] = fields as StoredCard;
      }
      if (edit.order) Object.assign(this.order, edit.order);
      if (edit.mode) {
        if (edit.mode.manual) this.listModes[edit.mode.list] = 'manual';
        else delete this.listModes[edit.mode.list];
      }
      if (edit.automationEdit) Object.assign(edit.automationEdit.item, edit.automationEdit.fields);
      if (edit.question) {
        const { row, fields } = edit.question;
        Object.assign(row, fields);
        if ('savedAnswers' in fields && row.pageId && this.walkPages[row.pageId]) this.walkPages[row.pageId].savedAnswers = fields.savedAnswers;
      }
      if (edit.automation) {
        this.automations[edit.automation.id] = edit.automation;
        this.automationRuns[edit.automation.id] = [];
      }
      if (edit.ask) {
        const { question, superseded } = edit.ask;
        this.questions[question.id] = question;
        for (const q of superseded) if (!q.notifyAttempts && !q.notifyId && !q.notifyError) q.notifyError = 'silent superseded';
      }
      if (edit.close) for (const q of edit.close.questions) {
        if (q.closedAt) continue;
        Object.assign(q, edit.close.fields);
        if (q.externalId && !this.dismissed.includes(q.externalId)) this.dismissed.push(q.externalId);
      }
      edit.publish?.();
    });
    return this.pending;
  }
  // Callers write the public card; the server-only stamps (when a routine last started, when a session was last seen or
  // went away) are not on it, so a card that leaves them out keeps the stored ones instead of losing them.
  set(card: StoredCard) {
    const previous = this.cards[card.id];
    // An outstanding task may finish with the snapshot it took before deletion.
    // Only restoreCard may clear the marker. Pending reassignment keeps it.
    if (previous?.deletedAt && (previous === card || previous.deletedAt !== card.deletedAt)) throw new Error('card not found');
    const kept = previous ? Object.fromEntries((['lastStartedAt', 'lastSeenAt', 'goneSince', 'unreadReason', 'restoredAt'] as const).filter(key => !(key in card) && previous[key] !== undefined).map(key => [key, previous[key]])) : {};
    const { questions: _derived, waiting: _waiting, tasks: _tasks, heldCount, ...saved } = card;
    if (previous) { saved.held = previous.held; saved.heldThrough = previous.heldThrough; }
    this.cards[card.id] = { ...saved, ...kept }; return this.save();
  }
  delete(id: string) { delete this.cards[id]; return this.save(); }
  sentWith(key: string, now = Date.now()) {
    const seen = this.sendKeys[key];
    return seen && (now - seen.at < SEND_KEY_MS || this.sendsInFlight.has(key)) ? seen : undefined;
  }
  refusalReason(card: string, key: string) { return this.refused.get(card + '\0' + key)?.reason; }
  async sendStatus(card: string, clientKey: string, inspect: (attempt: Attempt, at: number) => Promise<unknown>): Promise<{ state: string; keysSince: string; held?: boolean }> {
    const key = card + '\0' + clientKey;
    const entry = this.sentWith(key);
    const status = (state: string) => ({ state, keysSince: new Date(Math.max(this.keysSince, Date.now() - SEND_KEY_MS)).toISOString(),
      ...(state === 'delivered' && this.cards[card]?.held?.some(line => line.sendKey === clientKey) ? { held: true } : {}) });
    if (this.sendsInFlight.has(key)) return status('sending');
    if (!entry) return status(Date.now() - (this.refused.get(key)?.at ?? 0) < SEND_KEY_MS ? 'refused' : 'unknown');
    if (!entry.attempt) return status('delivered');
    const result = await inspect(entry.attempt, entry.at).catch(() => undefined);
    if (this.sendsInFlight.has(key)) return status('sending');
    if (this.sendKeys[key] !== entry) return this.sendStatus(card, clientKey, inspect);
    if (result === null) return status('refused');
    if (!result) return status('uncertain');
    this.sendKeys[key] = { ...entry, at: Date.now(), attempt: undefined, result };
    await this.save().catch(() => console.error('send receipt save failed'));
    return status('delivered');
  }
  async sendOnce(card: string, clientKey: unknown, input: { text: unknown; uploadIds?: unknown; files?: unknown },
    recover: (attempt: Attempt, at: number) => Promise<unknown>,
    deliver: (reserve?: (attempt: Attempt, check?: () => Promise<void>) => Promise<void>) => Promise<unknown>,
    /** An upload's file as its name, size and content hash; undefined once the server forgot it. */
    fileOf: (uploadId: string) => string | undefined = () => undefined, held?: HeldMessage) {
    if (clientKey === undefined) return deliver();
    if (typeof clientKey !== 'string' || !/^[A-Za-z0-9._:-]{8,100}$/.test(clientKey)) throw new Error('invalid idempotencyKey');
    const key = card + '\u0000' + clientKey;
    const fingerprint = sendDigest(input.text, input.files ?? []);
    const running = this.sendsInFlight.get(key);
    const seen = this.sentWith(key);
    const first = running?.uploads ?? seen?.uploads ?? [];
    const uploads = (Array.isArray(input.uploadIds) ? input.uploadIds : input.uploadIds === undefined ? [] : [input.uploadIds])
      .map((id): [string, string | null] => [String(id), first.find(([was]) => was === id)?.[1] ?? fileOf(String(id)) ?? null]);
    // A null-text probe can read an existing receipt but can never initiate a send.
    if (input.text === null && seen && !seen.attempt) return seen.result;
    if ((running || seen) && ((running ?? seen)!.fingerprint !== fingerprint || first.length !== uploads.length)) throw new Error('key reused');
    if (running || seen) {
      // The same words with files this server no longer knows: only another upload can tell whether they are the same.
      if (uploads.some(([id, file], at) => file === null && first[at][0] !== id)) throw new Error('stale upload');
      if (uploads.some(([id, file], at) => first[at][0] !== id && first[at][1] !== file)) throw new Error('key reused');
    }
    if (running) return running.send;
    if (seen && !seen.attempt) return seen.result;
    // Also prune when every new attempt loses its response.
    const now = Date.now();
    for (const old of Object.keys(this.sendKeys)) if (old !== key && !this.sentWith(old, now)) delete this.sendKeys[old];
    const send = (async () => {
      let result: unknown;
      if (seen?.attempt) {
        result = await recover(seen.attempt, seen.at).catch(() => { throw new Error('delivery uncertain'); });
        if (result === null) {
          delete this.sendKeys[key];
          await this.save();
        }
      }
      if (!seen || result === null) {
        // Persist before the last terminal check. Only a failure before dispatch
        // can release a saved reservation without reconciling the attempt.
        const prior = held && { state: held.state, attempt: held.attempt };
        let dispatching = false;
        try {
          result = await deliver(async (attempt, check) => {
            const at = Date.now(), saved = this.cards[card];
            if (held) Object.assign(held, { state: 'uncertain', attempt: { at, kind: saved.agent, id: attempt.nativeId,
              home: attempt.transport === 'terminal' ? attempt.home : saved.resumeHome, token: attempt.transport === 'protocol' ? attempt.token : undefined } });
            const digest = attempt.transport === 'terminal' ? sendDigest(attempt.composed) : sendDigest(input.text, attempt.files);
            const evidence = { at, digest, ...(attempt.transport === 'terminal' ? { home: attempt.home, kind: attempt.kind } : {}), nativeId: attempt.nativeId, files: attempt.transport === 'protocol' && attempt.files.length ? attempt.files : undefined, token: attempt.transport === 'protocol' ? attempt.token : undefined };
            this.sendKeys[key] = { at, fingerprint, uploads, attempt, evidence };
            await this.save();
            if (check) await check();
            dispatching = true;
          });
        } catch (error) {
          if (dispatching && !(error instanceof WorkerRefusal || error instanceof HookRefusal)) throw new Error('delivery uncertain');
          if (held) Object.assign(held, prior);
          const now = Date.now();
          for (const [k, time] of this.refused) if (now - time.at >= SEND_KEY_MS) this.refused.delete(k);
          this.refused.set(key, { at: now, reason: error instanceof Error ? error.message : 'send refused' });
          if (this.sendKeys[key]) {
            delete this.sendKeys[key];
            await this.save().catch(() => console.error('send key release failed'));
          }
          throw error;
        }
      }
      const at = Date.now();
      this.refused.delete(key);
      this.sendKeys[key] = { at, fingerprint, uploads, result, evidence: this.sendKeys[key]?.evidence };
      await this.save().catch(() => { throw new Error('delivery uncertain'); });
      return result;
    })();
    this.sendsInFlight.set(key, { fingerprint, uploads, send });
    try { return await send; } finally { this.sendsInFlight.delete(key); }
  }
  recordAnswer(card: string, questionId: string, value: string, routed?: { questionId: string; ok: boolean; reason?: string }[], relayedBy?: string, via?: string) { this.answers.push({ card, questionId, text: value, answeredAt: new Date().toISOString(), ...(routed ? { routed } : {}), ...(relayedBy ? { relayedBy } : {}), ...(via ? { via } : {}) }); this.answers = this.answers.slice(-500); return this.save(); }
}
