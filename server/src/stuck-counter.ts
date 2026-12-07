import { appendFile, chmod, open, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { StuckCode, StuckMark } from './stuck.js';

const LIMIT = 5 * 1024 * 1024;
// Rows written before 2026-12-07 may carry the removed 'silent' code and the 'output'/'nudge' causes; they are read, never written.
type Row = { at: string; card: string; code: StuckCode | 'silent'; label?: string; since?: string; ms?: number; by?: 'turn' | 'task-ended' | 'output' | 'nudge' | 'gone'; nudge?: true; auto?: true; nudged?: 'auto' | 'owner'; afterNudgeMs?: number };
type Entry = { mark: StuckMark; enteredAt: number; nudgedAt?: number; nudgedBy?: 'auto' | 'owner' };

export class StuckCounter {
  private path: string;
  private current = new Map<string, Entry>();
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
        if (row.code === 'silent') { this.current.delete(row.card); continue; }
        const entry = this.current.get(row.card);
        if (row.by) this.current.delete(row.card);
        else if (row.nudge) { if (entry && entry.mark.code === row.code) { entry.nudgedAt = Date.parse(row.at); entry.nudgedBy = row.auto ? 'auto' : 'owner'; } }
        else if (row.label && row.since) this.current.set(row.card, { mark: { code: row.code, label: row.label, since: row.since }, enteredAt: Date.parse(row.at) });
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
  /** The open mark of a card with when it entered and when it was last nudged, or null. */
  entry(card: string): Readonly<Entry> | null { return this.current.get(card) || null; }
  async nudge(card: string, code: StuckCode, at: string, by: 'auto' | 'owner' = 'owner') {
    await this.init();
    const entry = this.current.get(card);
    if (entry?.mark.code === code) { entry.nudgedAt = Date.parse(at); entry.nudgedBy = by; }
    await this.append({ at, card, code, nudge: true, ...(by === 'auto' ? { auto: true as const } : {}) });
  }
  async sync(cards: { id: string; mark: StuckMark | null; state: string }[], at: string) {
    await this.init();
    const now = Date.parse(at), seen = new Set(cards.map(card => card.id));
    for (const card of cards) {
      const prior = this.current.get(card.id), next = card.mark;
      if (prior && (!next || prior.mark.code !== next.code)) {
        const by = card.state === 'turn' ? 'turn' : card.state === 'none' ? 'task-ended' : 'gone';
        // a nudged mark says who nudged and how long after the nudge it cleared: the auto nudge's own counter
        const nudged = prior.nudgedAt !== undefined ? { nudged: prior.nudgedBy || 'owner', afterNudgeMs: Math.max(0, now - prior.nudgedAt) } : {};
        await this.append({ at, card: card.id, code: prior.mark.code, ms: Math.max(0, now - prior.enteredAt), by, ...nudged });
        this.current.delete(card.id);
      }
      if (next && (!prior || prior.mark.code !== next.code)) {
        await this.append({ at, card: card.id, code: next.code, label: next.label, since: next.since });
        this.current.set(card.id, { mark: next, enteredAt: now });
      }
    }
    for (const [card, prior] of this.current) if (!seen.has(card)) {
      await this.append({ at, card, code: prior.mark.code, ms: Math.max(0, now - prior.enteredAt), by: 'gone' });
      this.current.delete(card);
    }
  }
  async health(now: Date) {
    await this.init();
    const day = now.toISOString().slice(0, 10), seven = Array.from({ length: 7 }, (_, i) => new Date(now.getTime() - (6 - i) * 86400000).toISOString().slice(0, 10));
    // the removed 'silent' mark is history under an old rule: today's numbers count only the current marks
    const recent = (await this.rows()).filter(row => seven.includes(row.at.slice(0, 10)) && row.code !== 'silent');
    const today = recent.filter(row => row.at.startsWith(day));
    const entered = (rows: Row[]) => rows.filter(row => !!row.label && !row.by && !row.nudge).length;
    const nudges = (rows: Row[]) => rows.filter(row => row.nudge && !row.auto).length;
    const autoNudges = (rows: Row[]) => rows.filter(row => row.nudge && row.auto).length;
    const detections = today.filter(row => !!row.label && row.since).map(row => Math.max(0, Date.parse(row.at) - Date.parse(row.since!))).sort((a, b) => a - b);
    const medianDetectMs = detections.length ? Math.round((detections[Math.floor((detections.length - 1) / 2)] + detections[Math.floor(detections.length / 2)]) / 2) : null;
    return { today: { entered: entered(today), cleared: today.filter(row => !!row.by).length, nudges: nudges(today), autoNudges: autoNudges(today), autoCleared: today.filter(row => row.by && row.nudged === 'auto').length, medianDetectMs }, last7: seven.map(day => { const rows = recent.filter(row => row.at.startsWith(day)); return { day, entered: entered(rows), nudges: nudges(rows) + autoNudges(rows) }; }) };
  }
}
