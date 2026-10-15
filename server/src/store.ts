import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { statePath } from './config.js';
import type { StoredCard } from './types.js';
import type { PushSubscriptionRecord } from './push.js';

export class Store {
  cards: Record<string, StoredCard> = Object.create(null);
  answers: { card: string; questionId: string; text: string; answeredAt: string }[] = [];
  subscriptions: PushSubscriptionRecord[] = [];
  routineDay = '';
  dismissed: string[] = [];
  sessionAliases: Record<string, string> = Object.create(null);
  readonly path: string;
  private pending: Promise<void> = Promise.resolve();
  constructor(path = statePath()) { this.path = path; }
  async load() { try { const data = JSON.parse(await readFile(this.path, 'utf8')); this.cards = Object.assign(Object.create(null), data.cards || {}); this.answers = data.answers || []; this.subscriptions = Array.isArray(data.subscriptions) ? data.subscriptions.slice(-20) : []; this.routineDay = data.routineDay || ''; this.dismissed = Array.isArray(data.dismissed) ? data.dismissed : []; this.sessionAliases = Object.assign(Object.create(null), data.sessionAliases || {}); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
  save() {
    const data = JSON.stringify({ cards: this.cards, answers: this.answers, subscriptions: this.subscriptions, routineDay: this.routineDay, dismissed: this.dismissed, sessionAliases: this.sessionAliases });
    this.pending = this.pending.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${randomUUID()}.tmp`;
      await writeFile(tmp, data, { mode: 0o600 });
      await rename(tmp, this.path);
    });
    return this.pending;
  }
  set(card: StoredCard) { this.cards[card.id] = card; return this.save(); }
  delete(id: string) { delete this.cards[id]; return this.save(); }
  recordAnswer(card: string, questionId: string, value: string) { this.answers.push({ card, questionId, text: value, answeredAt: new Date().toISOString() }); this.answers = this.answers.slice(-500); return this.save(); }
}
