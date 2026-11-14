import { appendFile, chmod, open, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { StuckCode, StuckMark } from './stuck.js';

const LIMIT = 5 * 1024 * 1024;
type Row = { at: string; card: string; code: StuckCode; label?: string; since?: string; ms?: number; by?: 'turn' | 'task-ended' | 'output' | 'nudge' | 'gone'; nudge?: true };

export class StuckCounter {
  private path: string;
  private current = new Map<string, { mark: StuckMark; enteredAt: number }>();
  private nudged = new Set<string>();
  private ready: Promise<void> | null = null;
  private writing = Promise.resolve();
  constructor(statePath: string) { this.path = join(dirname(statePath), 'stuck.jsonl'); }
  private async rows(): Promise<Row[]> {
    const read = async (path: string) => {
      const info = await stat(path).catch(() => null);
      if (!info) return '';
      if (info.size > LIMIT) {
        const handle = await open(path, 'r');
        try { const bytes = Buffer.alloc(LIMIT); await handle.read(bytes, 0, bytes.length, info.size - LIMIT); return bytes.toString('utf8').replace(/^[^\n]*\n/, ''); }
        finally { await handle.close(); }
      }
      return readFile(path, 'utf8');
    };
    const text = await Promise.all([read(`${this.path}.1`), read(this.path)]);
    return text.join('').split('\n').flatMap(line => { try { const row = JSON.parse(line); return typeof row.at === 'string' && typeof row.card === 'string' && typeof row.code === 'string' ? [row as Row] : []; } catch { return []; } });
  }
  private async init() {
    if (!this.ready) this.ready = this.rows().then(rows => {
      for (const row of rows) {
        if (row.by) { this.current.delete(row.card); this.nudged.delete(row.card); }
        else if (row.nudge) this.nudged.add(row.card);
        else if (row.label && row.since) { this.current.set(row.card, { mark: { code: row.code, label: row.label, since: row.since }, enteredAt: Date.parse(row.at) }); this.nudged.delete(row.card); }
      }
    });
    await this.ready;
  }
  private async append(row: Row) {
    this.writing = this.writing.then(async () => {
      if (((await stat(this.path).catch(() => null))?.size || 0) >= LIMIT) await rename(this.path, `${this.path}.1`);
      await appendFile(this.path, JSON.stringify(row) + '\n', { mode: 0o600 });
      await chmod(this.path, 0o600);
    });
    await this.writing;
  }
  async nudge(card: string, code: StuckCode, at: string) { await this.init(); if (this.current.get(card)?.mark.code === code) this.nudged.add(card); await this.append({ at, card, code, nudge: true }); }
  async sync(cards: { id: string; mark: StuckMark | null; state: string }[], at: string) {
    await this.init();
    const now = Date.parse(at), seen = new Set(cards.map(card => card.id));
    for (const card of cards) {
      const prior = this.current.get(card.id), next = card.mark;
      if (prior && (!next || prior.mark.code !== next.code)) {
        const by = this.nudged.has(card.id) ? 'nudge' : card.state === 'turn' ? 'turn' : prior.mark.code === 'silent' && next?.code !== 'job-died' && card.state !== 'none' ? 'output' : card.state === 'none' ? 'task-ended' : 'gone';
        await this.append({ at, card: card.id, code: prior.mark.code, ms: Math.max(0, now - prior.enteredAt), by });
        this.current.delete(card.id);
      }
      if (next && (!prior || prior.mark.code !== next.code)) {
        await this.append({ at, card: card.id, code: next.code, label: next.label, since: next.since });
        this.current.set(card.id, { mark: next, enteredAt: now });
      }
      this.nudged.delete(card.id);
    }
    for (const [card, prior] of this.current) if (!seen.has(card)) {
      await this.append({ at, card, code: prior.mark.code, ms: Math.max(0, now - prior.enteredAt), by: 'gone' });
      this.current.delete(card);
    }
  }
  async health(now: Date) {
    await this.init();
    const day = now.toISOString().slice(0, 10), seven = Array.from({ length: 7 }, (_, i) => new Date(now.getTime() - (6 - i) * 86400000).toISOString().slice(0, 10));
    const recent = (await this.rows()).filter(row => seven.includes(row.at.slice(0, 10)));
    const today = recent.filter(row => row.at.startsWith(day));
    const entered = (rows: Row[]) => rows.filter(row => !!row.label && !row.by && !row.nudge).length;
    const nudges = (rows: Row[]) => rows.filter(row => row.nudge).length;
    const detections = today.filter(row => !!row.label && row.since).map(row => Math.max(0, Date.parse(row.at) - Date.parse(row.since!))).sort((a, b) => a - b);
    const medianDetectMs = detections.length ? Math.round((detections[Math.floor((detections.length - 1) / 2)] + detections[Math.floor(detections.length / 2)]) / 2) : null;
    return { today: { entered: entered(today), cleared: today.filter(row => !!row.by).length, nudges: nudges(today), medianDetectMs }, last7: seven.map(day => { const rows = recent.filter(row => row.at.startsWith(day)); return { day, entered: entered(rows), nudges: nudges(rows) }; }) };
  }
}
