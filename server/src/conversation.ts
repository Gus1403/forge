import { watch, constants, type FSWatcher } from 'node:fs';
import { open, stat, mkdir, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { BoardService } from './cards.js';
import { conversationFiles } from './links.js';
import { paneText } from './tmux.js';
import { normalizeClaude, redact, clip, type ConversationEvent } from '../../shared/transcript.mjs';

const CHUNK = 64 * 1024;
const MAX_LINE = 20 * 1024 * 1024;
type Cursor = { session: string; file: number; offset: number; dev: number; ino: number };
type Source = { id: string; home: string; pid?: number; session?: string };
type PublicEvent = ConversationEvent;
const safe = (events: ConversationEvent[]): PublicEvent[] => events.map(event => {
  const { out: _out, cmd: _cmd, prompt: _prompt, pending: _pending, text: thinkingText, ...rest } = event;
  if (event.k === 'thinking') return rest;
  if (event.k === 'tool' || event.k === 'edit' || event.k === 'agent') return { ...rest, ...(event.k === 'tool' || event.k === 'edit' ? { status: event.error ? 'failed' : event.ms === undefined ? 'running' : 'done' } : {}), ...(typeof _out === 'string' && _out ? { summary: clip(_out.split('\n')[0], 160, 1) } : {}) };
  return { ...rest, ...(thinkingText === undefined ? {} : { text: thinkingText }) };
});
function parse(line: Buffer): unknown | null { try { return JSON.parse(line.toString('utf8')); } catch { return null; } }
function isHuman(row: any) {
  if (row?.type !== 'user' || row.isMeta || row.isCompactSummary || Array.isArray(row.message?.content) && row.message.content.some((part: any) => part?.type === 'tool_result')) return false;
  return normalizeClaude([row]).events.some(event => event.k === 'user');
}
function encode(cursor: Cursor) { return Buffer.from(JSON.stringify(cursor)).toString('base64url'); }
function decode(value: string): Cursor {
  let data: Cursor;
  try { data = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch { throw new Error('invalid cursor'); }
  if (!data || typeof data.session !== 'string' || !Number.isInteger(data.file) || !Number.isSafeInteger(data.offset) || data.offset < 0 || !Number.isInteger(data.dev) || !Number.isInteger(data.ino)) throw new Error('invalid cursor');
  return data;
}
async function readBack(path: string, before: number, turns: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const rows: { row: unknown; start: number }[] = [];
  let position = before, pieces: Buffer[] = [], pieceBytes = 0, human = 0, oldest = before, unparsed = 0, skipped = 0, stopped = false, oversized = false;
  try {
    let dropIncomplete = false;
    if (before > 0) { const end = Buffer.alloc(1); await handle.read(end, 0, 1, before - 1); dropIncomplete = end[0] !== 10; }
    while (position > 0 && human <= turns) {
      const start = Math.max(0, position - CHUNK);
      const chunk = Buffer.alloc(position - start);
      await handle.read(chunk, 0, chunk.length, start);
      let end = chunk.length;
      for (let i = chunk.length - 1; i >= 0; i--) {
        if (chunk[i] !== 10) continue;
        const fragment = chunk.subarray(i + 1, end);
        end = i;
        if (dropIncomplete) { dropIncomplete = false; pieces = []; pieceBytes = 0; oversized = false; continue; }
        if (oversized) { oversized = false; pieces = []; pieceBytes = 0; continue; }
        if (!fragment.length && !pieceBytes) continue;
        if (fragment.length + pieceBytes > MAX_LINE) { skipped++; pieces = []; pieceBytes = 0; continue; }
        const line = Buffer.concat([fragment, ...pieces], fragment.length + pieceBytes);
        pieces = []; pieceBytes = 0;
        const row = parse(line);
        if (!row) { unparsed++; continue; }
        if (isHuman(row)) { if (human === turns) { stopped = true; break; } human++; }
        const offset = start + i + 1;
        oldest = offset;
        rows.push({ row, start: offset });
      }
      if (stopped) break;
      if (!oversized && end) {
        if (pieceBytes + end > MAX_LINE) { pieces = []; pieceBytes = 0; oversized = true; skipped++; }
        else { pieces.unshift(chunk.subarray(0, end)); pieceBytes += end; }
      }
      position = start;
    }
    if (!stopped && position === 0 && pieceBytes && !oversized) {
      const row = parse(Buffer.concat(pieces, pieceBytes));
      if (row && !(isHuman(row) && human >= turns)) { rows.push({ row, start: 0 }); oldest = 0; }
      else if (row) stopped = true;
      else unparsed++;
    }
  } finally { await handle.close(); }
  return { records: rows.reverse().map(item => item.row), before: oldest, exhausted: !stopped && oldest === 0, unparsed, skipped };
}
async function trailingPartial(path: string, size: number) {
  if (!size) return { bytes: Buffer.alloc(0), oversized: false };
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const pieces: Buffer[] = [];
  let position = size, total = 0;
  try {
    const end = Buffer.alloc(1); await handle.read(end, 0, 1, size - 1);
    if (end[0] === 10) return { bytes: Buffer.alloc(0), oversized: false };
    while (position > 0) {
      const start = Math.max(0, position - CHUNK);
      const chunk = Buffer.alloc(position - start);
      await handle.read(chunk, 0, chunk.length, start);
      const newline = chunk.lastIndexOf(10);
      const piece = chunk.subarray(newline + 1);
      total += piece.length;
      if (total > MAX_LINE) return { bytes: Buffer.alloc(0), oversized: true };
      pieces.unshift(piece);
      if (newline >= 0) break;
      position = start;
    }
    return { bytes: Buffer.concat(pieces, total), oversized: false };
  } finally { await handle.close(); }
}

export function liveText(screen: string): string | null {
  const lines = screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n');
  const status = lines.findIndex(line => /(?:✻|esc to interrupt)/i.test(line));
  if (status < 0) return null;
  let start = -1;
  for (let i = 0; i < status; i++) if (/^\s*●\s*/.test(lines[i])) start = i;
  if (start < 0) return null;
  const body = lines.slice(start, status).map((line, i) => i === 0 ? line.replace(/^\s*●\s*/, '') : line.replace(/^\s{2}/, '')).join('\n').trim();
  return body ? clip(redact(body), 4000, 80) : null;
}

export function shadowMath(transcript: Set<string>, emitted: string[]) {
  const unique = new Set(emitted);
  return { eventsEmitted: emitted.length, eventsInTranscript: transcript.size, lost: [...transcript].filter(id => !unique.has(id)).length, duplicated: emitted.length - unique.size };
}

class Tail {
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private liveTimer?: NodeJS.Timeout;
  private offset = 0;
  private partial = Buffer.alloc(0);
  private skipping = false;
  private dev = -1;
  private ino = -1;
  private records: unknown[] = [];
  private previous = new Map<string, string>();
  private sentValues = new Set<string>();
  private running = false;
  private closed = false;
  private path = '';
  private lastLive: string | null = null;
  readonly emitted: string[] = [];
  readonly transcript = new Set<string>();
  readonly latencies: number[] = [];
  duplicateFrames = 0;
  unparsed = 0;
  skipped = 0;
  constructor(private service: ConversationService, readonly source: Source, readonly shadow = false) {}
  async start() {
    await this.tick(true);
    this.timer = setInterval(() => void this.tick().catch(() => {}), 500);
    this.timer.unref();
    if (!this.shadow) { this.liveTimer = setInterval(() => void this.updateLive(), 350); this.liveTimer.unref(); }
  }
  close() { this.closed = true; if (this.timer) clearInterval(this.timer); if (this.liveTimer) clearInterval(this.liveTimer); this.watcher?.close(); }
  private async updateLive() {
    if (this.closed || !this.service.board.card(this.source.id)?.conversation) return;
    const pane = this.service.board.pane(this.source.id);
    const value = pane ? liveText(await paneText(this.service.board.config, pane.id).catch(() => '')) : null;
    if (value !== this.lastLive) { this.lastLive = value; this.service.push(this.source.id, [], value); }
  }
  private async tick(initial = false) {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      const bound = this.service.board.conversationSource(this.source.id);
      const files = await conversationFiles(this.service.board.config, bound?.home || this.source.home, bound ? bound.pid : this.source.pid, bound?.id || this.source.session);
      const file = files.at(-1);
      if (!file) return;
      const details = await stat(file.path);
      if (file.path !== this.path || details.dev !== this.dev || details.ino !== this.ino || details.size < this.offset) {
        this.watcher?.close();
        this.path = file.path; this.dev = details.dev; this.ino = details.ino;
        this.offset = initial ? details.size : 0;
        this.partial = Buffer.alloc(0); this.records = []; this.previous.clear(); this.skipping = false;
        try { this.watcher = watch(dirname(file.path), () => void this.tick().catch(() => {})); this.watcher.on('error', () => {}); } catch { /* periodic check remains */ }
        if (initial) {
          const seed = await readBack(file.path, details.size, this.shadow ? 200 : 2);
          this.records = seed.records;
          const partial = await trailingPartial(file.path, details.size);
          this.partial = partial.bytes; this.skipping = partial.oversized;
          for (const ev of safe(normalizeClaude(this.records).events)) { const value = JSON.stringify(ev); this.previous.set(ev.id, value); this.sentValues.add(`${ev.id}\0${value}`); if (!this.transcript.has(ev.id)) this.emitted.push(ev.id); this.transcript.add(ev.id); }
          return;
        }
      }
      if (details.size === this.offset) return;
      const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const newRows: unknown[] = [];
      try {
        while (this.offset < details.size) {
          const length = Math.min(CHUNK, details.size - this.offset);
          const bytes = Buffer.alloc(length);
          const { bytesRead } = await handle.read(bytes, 0, length, this.offset);
          if (!bytesRead) break;
          this.offset += bytesRead;
          let start = 0;
          for (let i = 0; i < bytesRead; i++) if (bytes[i] === 10) {
            if (!this.skipping) {
              const line = Buffer.concat([this.partial, bytes.subarray(start, i)]);
              if (line.length <= MAX_LINE) { const row = parse(line); if (row) newRows.push(row); else this.unparsed++; }
              else this.skipped++;
            }
            this.partial = Buffer.alloc(0); this.skipping = false; start = i + 1;
          }
          if (!this.skipping && start < bytesRead) {
            const fragment = bytes.subarray(start, bytesRead);
            if (this.partial.length + fragment.length > MAX_LINE) { this.partial = Buffer.alloc(0); this.skipping = true; this.skipped++; }
            else this.partial = Buffer.concat([this.partial, fragment]);
          }
        }
      } finally { await handle.close(); }
      if (!newRows.length) return;
      this.records.push(...newRows);
      if (this.records.length > 3000) this.records.splice(0, this.records.length - 3000);
      const current = safe(normalizeClaude(this.records).events);
      const changed: PublicEvent[] = [];
      for (const event of current) {
        if (!this.transcript.has(event.id)) this.emitted.push(event.id);
        this.transcript.add(event.id);
        const value = JSON.stringify(event);
        if (this.previous.get(event.id) !== value) {
          const fingerprint = `${event.id}\0${value}`;
          if (this.sentValues.has(fingerprint)) this.duplicateFrames++;
          this.sentValues.add(fingerprint);
          changed.push(event); this.previous.set(event.id, value);
        }
      }
      if (changed.length) { this.latencies.push(Math.max(0, Date.now() - details.mtimeMs)); this.service.push(this.source.id, changed, this.lastLive); }
    } finally { this.running = false; }
  }
}

export class ConversationService {
  private tails = new Map<string, { tail: Tail; listeners: Set<(value: unknown) => void> }>();
  private shadowTails = new Map<string, Tail>();
  private shadowTimer?: NodeJS.Timeout;
  private shadowSync?: NodeJS.Timeout;
  private unsubscribe: () => void;
  constructor(readonly board: BoardService) {
    this.unsubscribe = board.subscribe(state => {
      for (const [id, entry] of this.tails) if (!state.cards.some(card => card.id === id && card.conversation)) { entry.tail.close(); this.tails.delete(id); }
    });
    if (board.config.conversation?.shadow) {
      this.shadowSync = setInterval(() => void this.syncShadow(), 5000); this.shadowSync.unref();
      this.shadowTimer = setInterval(() => void this.writeShadow(), 60000); this.shadowTimer.unref();
      void this.syncShadow();
    }
  }
  async page(id: string, before?: string | null, limit = 60) {
    const card = this.board.card(id);
    if (!card) throw new Error('card not found');
    if (!card.conversation || card.agent !== 'claude') throw new Error('conversation unavailable');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid limit');
    const source = this.board.conversationSource(id);
    if (!source) return { events: [], before: null, live: null };
    const files = await conversationFiles(this.board.config, source.home, source.pid, source.id);
    if (!files.length) return { events: [], before: null, live: null };
    const session = files[0].id;
    const cursor = before ? decode(before) : null;
    if (cursor && (cursor.session !== session || cursor.file >= files.length || cursor.file < 0)) throw new Error('stale cursor');
    let index = cursor?.file ?? files.length - 1;
    let offset = cursor?.offset ?? (await stat(files[index].path)).size;
    const records: unknown[] = [];
    let remaining = limit, next: string | null = null;
    while (index >= 0 && remaining > 0) {
      const details = await stat(files[index].path);
      if (cursor && index === cursor.file && (cursor.dev !== details.dev || cursor.ino !== details.ino || offset > details.size)) throw new Error('stale cursor');
      const chunk = await readBack(files[index].path, offset, remaining);
      records.unshift(...chunk.records);
      remaining -= chunk.records.filter(isHuman).length;
      if (!chunk.exhausted) { next = encode({ session, file: index, offset: chunk.before, dev: details.dev, ino: details.ino }); break; }
      index--;
      if (index >= 0) {
        const previous = await stat(files[index].path);
        offset = previous.size;
        if (remaining <= 0) { next = encode({ session, file: index, offset, dev: previous.dev, ino: previous.ino }); break; }
      }
    }
    const pane = this.board.pane(id);
    const live = pane ? liveText(await paneText(this.board.config, pane.id).catch(() => '')) : null;
    return { events: safe(normalizeClaude(records).events), before: next, live };
  }
  async watch(id: string, listener: (value: unknown) => void) {
    const card = this.board.card(id);
    if (!card) throw new Error('card not found');
    if (!card.conversation || card.agent !== 'claude') throw new Error('conversation unavailable');
    let entry = this.tails.get(id);
    if (!entry) {
      const source = this.board.conversationSource(id);
      if (!source) throw new Error('conversation unavailable');
      const tail = new Tail(this, { id, home: source.home, pid: source.pid, session: source.id });
      entry = { tail, listeners: new Set() }; this.tails.set(id, entry);
      try { await tail.start(); } catch (error) { this.tails.delete(id); tail.close(); throw error; }
    }
    entry.listeners.add(listener);
    return () => { const current = this.tails.get(id); if (!current) return; current.listeners.delete(listener); if (!current.listeners.size) { current.tail.close(); this.tails.delete(id); } };
  }
  push(id: string, events: PublicEvent[], live: string | null) {
    const value = { cardId: id, events, live };
    for (const listener of this.tails.get(id)?.listeners || []) listener(value);
  }
  private async syncShadow() {
    const live = this.board.liveClaudeSources();
    const ids = new Set(live.map(item => item.id));
    for (const [id, tail] of this.shadowTails) if (!ids.has(id)) { tail.close(); this.shadowTails.delete(id); }
    for (const source of live) if (!this.shadowTails.has(source.id)) {
      const tail = new Tail(this, source, true); this.shadowTails.set(source.id, tail);
      try { await tail.start(); } catch { tail.close(); this.shadowTails.delete(source.id); }
    }
  }
  private async writeShadow() {
    const path = join(homedir(), '.local/state/forja/conversation-shadow.jsonl');
    const rows = await Promise.all([...this.shadowTails].map(async ([session, tail]) => {
      const source = this.board.conversationSource(session);
      const files = source ? await conversationFiles(this.board.config, source.home, source.pid, source.id).catch(() => []) : [];
      const latest = files.at(-1);
      const records = latest ? (await readBack(latest.path, (await stat(latest.path)).size, 200).catch(() => null))?.records || [] : [];
      const expected = new Set(normalizeClaude(records).events.map(event => event.id));
      const emitted = tail.emitted.filter(id => expected.has(id));
      return { session, ...shadowMath(expected, emitted), duplicated: tail.duplicateFrames, pushLatencyMsP95: tail.latencies.length ? [...tail.latencies].sort((a, b) => a - b)[Math.ceil(tail.latencies.length * .95) - 1] : null, unparsed: tail.unparsed, skipped: tail.skipped };
    }));
    try { await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await appendFile(path, JSON.stringify({ at: new Date().toISOString(), sessions: rows }) + '\n', { mode: 0o600 }); } catch { console.error('conversation shadow log failed'); }
  }
  close() { this.unsubscribe(); for (const entry of this.tails.values()) entry.tail.close(); for (const tail of this.shadowTails.values()) tail.close(); this.tails.clear(); this.shadowTails.clear(); if (this.shadowSync) clearInterval(this.shadowSync); if (this.shadowTimer) clearInterval(this.shadowTimer); }
}
