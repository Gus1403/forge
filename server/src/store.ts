import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { statePath } from './config.js';
import type { StoredCard } from './types.js';

export class Store {
  cards: Record<string, StoredCard> = {};
  answers: { card: string; questionId: string; text: string; answeredAt: string }[] = [];
  routineDay = '';
  private path: string;
  private pending: Promise<void> = Promise.resolve();
  constructor(path = statePath()) { this.path = path; }
  async load() { try { const data = JSON.parse(await readFile(this.path, 'utf8')); this.cards = data.cards || {}; this.answers = data.answers || []; this.routineDay = data.routineDay || ''; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
  save() {
    const data = JSON.stringify({ cards: this.cards, answers: this.answers, routineDay: this.routineDay });
    this.pending = this.pending.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${randomUUID()}.tmp`;
      await writeFile(tmp, data, { mode: 0o600 });
      await rename(tmp, this.path);
    });
    return this.pending;
  }
  set(card: StoredCard) { this.cards[card.id] = card; return this.save(); }
  delete(id: string) { delete this.cards[id]; return this.save(); }
  recordAnswer(card: string, questionId: string, value: string) { this.answers.push({ card, questionId, text: value, answeredAt: new Date().toISOString() }); return this.save(); }
}
