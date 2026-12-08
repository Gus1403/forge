import { watch, constants, createReadStream, type FSWatcher } from 'node:fs';
import { realpathSync, statSync } from 'node:fs';
import { open, stat, mkdir, appendFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { BoardService } from './cards.js';
import { conversationFiles } from './links.js';
import { codexRollout } from './rollouts.js';
import { paneText } from './tmux.js';
import { liveStatusIndex } from './work-active.js';
import { ClaudeNormalizer, CodexNormalizer, normalizeClaude, normalizeCodex, lastTurns, redact, clip, type ConversationEvent } from '../../shared/transcript.mjs';

const CHUNK = 64 * 1024;
const MAX_LINE = 20 * 1024 * 1024;
// One watched conversation keeps at most WINDOW events (and the indexes that go with them) in memory.
const WINDOW = 3000;
// A watcher's seed (first watch, or the session switched to another transcript) reads at most this much of the file.
const SEED_BYTES = 8 * 1024 * 1024;
// One tick reads at most this much new data; the rest is read by the next tick.
const TICK_BYTES = 8 * 1024 * 1024;
type Cursor = { session: string; file: number; offset: number; dev: number; ino: number; segment?: number; boundary?: boolean };
type Source = { id: string; home: string; pid?: number; session?: string; agent: string };
type PublicEvent = ConversationEvent;
export type ConversationListener = (event: 'conversation' | 'conversation-reset', value: unknown) => void;
const safe = (events: ConversationEvent[], root: string, cardId: string): PublicEvent[] => events.map(event => {
  const { pending: _pending, text: thinkingText, attachmentInputs: inputs, ...rest } = event;
  if (event.k === 'user' && Array.isArray(inputs) && inputs.length) {
    let uploadRoot = '';
    try { uploadRoot = realpathSync(root); } catch { /* uploads not created yet */ }
    const attachments = inputs.map((input: any, index: number) => {
      let available = typeof input.data === 'string' && !!input.data;
      if (input.path) try { const file = realpathSync(input.path); available = !!uploadRoot && file.startsWith(uploadRoot + '/') && statSync(file).isFile(); } catch { available = false; }
      const url = `/api/cards/${encodeURIComponent(cardId)}/attachments/${encodeURIComponent(`${cardId}~${event.id}`)}/${index}`;
      return { kind: input.kind === 'image' ? 'image' : 'file', name: String(input.name || 'file').split('/').at(-1)?.replace(/^[0-9a-f-]{36}-/i, '').slice(0, 160) || 'file', ...(available ? { url, ...(input.kind === 'image' ? { thumbUrl: url } : {}) } : {}), available };
    });
    (rest as any).attachments = attachments;
  }
  if (event.k === 'thinking') return rest;
  if (event.k === 'tool' || event.k === 'edit' || event.k === 'agent') return { ...rest, ...(event.k === 'tool' || event.k === 'edit' ? { status: event.error ? 'failed' : event.ms === undefined ? 'running' : 'done' } : {}), ...(typeof event.out === 'string' && event.out ? { summary: clip(event.out.split('\n')[0], 160, 1) } : {}) };
  return { ...rest, ...(thinkingText === undefined ? {} : { text: thinkingText }) };
});
function parse(line: Buffer): unknown | null { try { return JSON.parse(line.toString('utf8')); } catch { return null; } }
// A human turn starts at a person's message: a user row, or a message typed while the session was busy (queued).
function isHuman(row: any, agent = 'claude') {
  if (agent === 'codex') return row?.type === 'event_msg' && row.payload?.type === 'item_completed' && row.payload?.item?.type === 'UserMessage' && normalizeCodex([row]).events.some(event => event.k === 'user' || event.k === 'event');
  if (row?.type === 'attachment') return row.attachment?.type === 'queued_command' && row.attachment.commandMode === 'prompt' && normalizeClaude([row]).events.some(event => event.k === 'user' || event.k === 'event');
  if (row?.type !== 'user' || row.isMeta || row.isCompactSummary || Array.isArray(row.message?.content) && row.message.content.some((part: any) => part?.type === 'tool_result')) return false;
  return normalizeClaude([row]).events.some(event => event.k === 'user' || event.k === 'event');
}
function encode(cursor: Cursor) { return Buffer.from(JSON.stringify(cursor)).toString('base64url'); }
function decode(value: string): Cursor {
  let data: Cursor;
  try { data = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch { throw new Error('invalid cursor'); }
  if (!data || typeof data.session !== 'string' || !Number.isInteger(data.file) || !Number.isSafeInteger(data.offset) || data.offset < 0 || !Number.isInteger(data.dev) || !Number.isInteger(data.ino) || data.segment !== undefined && (!Number.isInteger(data.segment) || data.segment < 0) || data.boundary !== undefined && typeof data.boundary !== 'boolean') throw new Error('invalid cursor');
  return data;
}
async function readBack(path: string, before: number, turns: number, maxBytes = Infinity, agent = 'claude') {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const rows: { row: unknown; start: number }[] = [];
  let position = before, pieces: Buffer[] = [], pieceBytes = 0, human = 0, oldest = before, unparsed = 0, skipped = 0, stopped = false, oversized = false;
  try {
    let dropIncomplete = false;
    if (before > 0) { const end = Buffer.alloc(1); await handle.read(end, 0, 1, before - 1); dropIncomplete = end[0] !== 10; }
    while (position > 0 && human <= turns) {
      if (before - position >= maxBytes) { stopped = true; break; }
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
        if (isHuman(row, agent)) { if (human === turns) { stopped = true; break; } human++; }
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
      if (row && !(isHuman(row, agent) && human >= turns)) { rows.push({ row, start: 0 }); oldest = 0; }
      else if (row) stopped = true;
      else unparsed++;
    }
  } finally { await handle.close(); }
  rows.reverse();
  return { records: rows.map(item => item.row), offsets: rows.map(item => item.start), before: oldest, exhausted: !stopped && oldest === 0, unparsed, skipped };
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

// The in-progress block is the last ● block above the live status line (spinner glyph, verb, ellipsis, running timer)
// that Claude draws at column 0 just above the input box. A finished "✻ <Verb> for …" line, a "Waiting for …" line or
// any other column-0 line between that ● and the status means nothing is being written now.
export function liveText(screen: string): string | null {
  const lines = screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trimEnd().split('\n');
  const status = liveStatusIndex(lines);
  if (status < 0) return null;
  let start = -1;
  for (let i = status - 1; i >= 0; i--) {
    if (!lines[i].trim() || /^\s/.test(lines[i])) continue;
    if (/^●\s/.test(lines[i])) start = i;
    break;
  }
  if (start < 0) return null;
  // Claude draws a running tool as a ● block too, with an ⎿ command/result line.
  // It is already a step in the native transcript, so it must not become assistant prose in `live`.
  if (lines.slice(start + 1, status).some(line => /^\s*⎿/.test(line))) return null;
  const body = lines.slice(start, status).map((line, i) => i === 0 ? line.replace(/^●\s*/, '') : line.replace(/^\s{2}/, '')).join('\n').trim();
  return body ? clip(redact(body), 4000, 80) : null;
}

export function shadowMath(transcript: Set<string>, emitted: string[]) {
  const unique = new Set(emitted);
  return { eventsEmitted: emitted.length, eventsInTranscript: transcript.size, lost: [...transcript].filter(id => !unique.has(id)).length, duplicated: emitted.length - unique.size };
}

/** Keeps a Set or array at its newest `max` entries. */
function trim(collection: Set<string> | unknown[], max: number) {
  if (Array.isArray(collection)) { if (collection.length > max) collection.splice(0, collection.length - max); return; }
  let drop = collection.size - max;
  for (const value of collection) { if (drop-- <= 0) break; collection.delete(value); }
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
  private path = '';
  private session = '';
  private normalizer: ClaudeNormalizer | CodexNormalizer;
  // Oldest byte offset whose events are all still in the window.
  private from = 0;
  private previous = new Map<string, string>();
  private sentValues = new Set<string>();
  private running = false;
  private again = false;
  closed = false;
  private lastLive: string | null = null;
  readonly emitted: string[] = [];
  readonly transcript = new Set<string>();
  readonly latencies: number[] = [];
  duplicateFrames = 0;
  unparsed = 0;
  skipped = 0;
  rowsNormalized = 0;
  // The first watcher's page cursor: the first seed reaches back to it (within SEED_BYTES), not only two turns.
  private agent: string;
  constructor(private service: ConversationService, readonly source: Source, readonly shadow = false, private seedAfter: Cursor | null = null) { this.agent = source.agent; this.normalizer = source.agent === 'codex' ? new CodexNormalizer(WINDOW) : new ClaudeNormalizer(WINDOW); }
  get live() { return this.lastLive; }
  async start() {
    await this.tick(true);
    this.timer = setInterval(() => void this.tick().catch(() => {}), 500);
    this.timer.unref();
    if (!this.shadow) { this.liveTimer = setInterval(() => void this.updateLive(), 350); this.liveTimer.unref(); }
  }
  close() { this.closed = true; if (this.timer) clearInterval(this.timer); if (this.liveTimer) clearInterval(this.liveTimer); this.watcher?.close(); }
  /**
   * What a new watcher must receive first, computed from memory (no await, so no tick can interleave): the last two
   * turns, plus every event created or changed at or after `after` (the page's end cursor). A cursor for another file or
   * older than the window cannot be honoured: the watcher gets a reset instead.
   */
  snapshot(after: Cursor | null) {
    const events = this.normalizer.events;
    const recent = new Set(lastTurns(events, 2));
    let reset = false;
    if (after) {
      if (after.session !== this.session || after.dev !== this.dev || after.ino !== this.ino || after.offset < this.from) reset = true;
      else for (const event of events) { const upd = this.normalizer.offsetOf(event)?.upd; if (upd !== undefined && upd >= after.offset) recent.add(event); }
    }
    return { reset, events: safe(events.filter(event => recent.has(event)), join(dirname(this.service.board.store.path), 'uploads'), this.source.id) };
  }
  private async updateLive() {
    if (this.closed || !this.service.board.card(this.source.id)?.conversation) return;
    const pane = this.service.board.pane(this.source.id);
    const value = pane ? liveText(await paneText(this.service.board.config, pane.id).catch(() => '')) : null;
    if (this.closed) return;
    if (value !== this.lastLive) { this.lastLive = value; this.service.push(this.source.id, [], value); }
  }
  private async tick(initial = false) {
    if (this.closed) return;
    if (this.running) { this.again = true; return; }
    this.running = true;
    try {
      let first = initial;
      do { this.again = false; await this.step(first); first = false; } while (this.again && !this.closed);
    } finally { this.running = false; }
  }
  private remember(events: PublicEvent[]) {
    for (const event of events) { if (!this.transcript.has(event.id)) this.emitted.push(event.id); this.transcript.add(event.id); }
    trim(this.transcript, WINDOW); trim(this.emitted, WINDOW);
  }
  private async seed(path: string, size: number, reach: number | null) {
    let back = await readBack(path, size, this.shadow ? 200 : 2, SEED_BYTES, this.agent);
    if (reach !== null && reach < back.before && size - reach < SEED_BYTES) back = await readBack(path, size, Infinity, size - reach + 1, this.agent);
    const partial = await trailingPartial(path, size);
    const normalizer = this.agent === 'codex' ? new CodexNormalizer(WINDOW) : new ClaudeNormalizer(WINDOW);
    normalizer.push(back.records, back.offsets);
    this.rowsNormalized += back.records.length;
    this.normalizer = normalizer;
    this.from = Math.max(back.before, normalizer.oldest);
    this.previous.clear();
    const events = safe(normalizer.events, join(dirname(this.service.board.store.path), 'uploads'), this.source.id);
    for (const event of events) this.previous.set(event.id, JSON.stringify(event));
    this.remember(events);
    this.offset = size; this.partial = partial.bytes; this.skipping = partial.oversized;
  }
  private async step(initial: boolean) {
    if (this.closed) return;
    const bound = this.service.board.conversationSource(this.source.id);
    const agent = this.service.board.card(this.source.id)?.agent || this.source.agent;
    if (agent !== this.agent) { this.agent = agent; this.path = ''; }
    const files = await this.service.files({ ...this.source, agent, home: bound?.home || this.source.home, pid: bound?.pid, session: bound?.id || this.source.session });
    const file = files.at(-1);
    if (!file || this.closed) return;
    const details = await stat(file.path);
    if (file.path !== this.path || details.dev !== this.dev || details.ino !== this.ino || details.size < this.offset) {
      // A new transcript (first watch, /resume, /clear, a replaced file): seed a bounded tail of it, never the whole file.
      this.watcher?.close();
      const after = initial ? this.seedAfter : null;
      const reach = after && after.session === files[0].id && after.dev === details.dev && after.ino === details.ino && after.offset <= details.size ? after.offset : null;
      await this.seed(file.path, details.size, reach);
      if (this.closed) return;
      this.path = file.path; this.dev = details.dev; this.ino = details.ino; this.session = files[0].id;
      try { this.watcher = watch(dirname(file.path), () => void this.tick().catch(() => {})); this.watcher.on('error', () => {}); } catch { /* periodic check remains */ }
      if (!initial && !this.shadow) this.service.reset(this.source.id, this.session, this.snapshot(null).events, this.lastLive);
      return;
    }
    if (details.size === this.offset) return;
    // Read into locals and commit only after the rows were normalized: an error leaves the offset on unread data.
    let offset = this.offset, partial = this.partial, skipping = this.skipping, unparsed = 0, skipped = 0;
    let lineStart = offset - partial.length;
    const end = Math.min(details.size, offset + TICK_BYTES);
    const rows: unknown[] = [], offsets: number[] = [];
    const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      while (offset < end) {
        const length = Math.min(CHUNK, end - offset);
        const bytes = Buffer.alloc(length);
        const { bytesRead } = await handle.read(bytes, 0, length, offset);
        if (!bytesRead) break;
        const at = offset;
        offset += bytesRead;
        let start = 0;
        for (let i = 0; i < bytesRead; i++) if (bytes[i] === 10) {
          if (!skipping) {
            const line = Buffer.concat([partial, bytes.subarray(start, i)]);
            if (line.length <= MAX_LINE) { const row = parse(line); if (row) { rows.push(row); offsets.push(lineStart); } else unparsed++; }
            else skipped++;
          }
          partial = Buffer.alloc(0); skipping = false; start = i + 1; lineStart = at + i + 1;
        }
        if (!skipping && start < bytesRead) {
          const fragment = bytes.subarray(start, bytesRead);
          if (partial.length + fragment.length > MAX_LINE) { partial = Buffer.alloc(0); skipping = true; skipped++; }
          else partial = Buffer.concat([partial, fragment]);
        }
      }
    } finally { await handle.close(); }
    if (this.closed) return;
    const result = this.normalizer.push(rows, offsets);
    const { changed, evicted } = result;
    const removed: string[] = 'removed' in result ? result.removed as string[] : [];
    this.offset = offset; this.partial = partial; this.skipping = skipping; this.unparsed += unparsed; this.skipped += skipped;
    this.rowsNormalized += rows.length;
    if (offset < details.size) this.again = true;
    for (const id of [...evicted, ...(removed || [])]) this.previous.delete(id);
    if (evicted.length) this.from = Math.max(this.from, this.normalizer.oldest);
    const updates: PublicEvent[] = [];
    for (const event of safe(changed, join(dirname(this.service.board.store.path), 'uploads'), this.source.id)) {
      const value = JSON.stringify(event);
      if (this.previous.get(event.id) === value) continue;
      const fingerprint = createHash('sha1').update(event.id).update('\0').update(value).digest('base64url');
      if (this.sentValues.has(fingerprint)) this.duplicateFrames++;
      this.sentValues.add(fingerprint);
      updates.push(event); this.previous.set(event.id, value);
    }
    trim(this.sentValues, WINDOW);
    this.remember(updates);
    if (removed?.length && !this.shadow) {
      // The limit may already be on screen; replace the current view with the corrected transcript tail.
      this.service.reset(this.source.id, this.session, this.snapshot(null).events, this.lastLive);
      return;
    }
    if (updates.length) {
      this.latencies.push(Math.max(0, Date.now() - details.mtimeMs)); trim(this.latencies, 1000);
      if (!this.shadow) this.service.push(this.source.id, updates, this.lastLive);
    }
  }
}

type Entry = { tail: Tail; listeners: Set<ConversationListener>; ready: Promise<void>; waiting: number };

export class ConversationService {
  private tails = new Map<string, Entry>();
  private shadowTails = new Map<string, Tail>();
  private shadowTimer?: NodeJS.Timeout;
  private shadowSync?: NodeJS.Timeout;
  private unsubscribe: () => void;
  constructor(readonly board: BoardService, enableShadow = true) {
    this.unsubscribe = board.subscribe(state => {
      for (const [id, entry] of this.tails) if (!state.cards.some(card => card.id === id && card.conversation)) { entry.tail.close(); this.tails.delete(id); }
    });
    if (enableShadow && board.config.conversation?.shadow) {
      this.shadowSync = setInterval(() => void this.syncShadow(), 5000); this.shadowSync.unref();
      this.shadowTimer = setInterval(() => void this.writeShadow(), 60000); this.shadowTimer.unref();
      void this.syncShadow();
    }
  }
  files(source: Source) { return source.agent === 'codex' ? codexRollout(source.home, source.pid, source.session).then(file => file ? [file] : []) : conversationFiles(this.board.config, source.home, source.pid, source.session); }
  async attachmentSource(cardId: string, eventId: string, index: number): Promise<{ kind: 'image' | 'file'; name: string; path?: string; data?: string; mediaType?: string } | null> {
    const card = this.board.card(cardId);
    if (!card || !Number.isInteger(index) || index < 0 || !/^u:[\w.:-]+$/.test(eventId)) return null;
    const source = this.board.conversationSource(cardId);
    const sources: Source[] = [...(card.segments || []).map(segment => ({ id: cardId, home: segment.home, session: segment.id, agent: segment.agent })), ...(source ? [{ id: cardId, home: source.home, pid: source.pid, session: source.id, agent: card.agent! }] : [])];
    for (const item of sources) for (const file of await this.files(item)) {
      let pending = Buffer.alloc(0), offset = 0;
      for await (const chunk of createReadStream(file.path, { highWaterMark: CHUNK })) {
        const bytes = Buffer.concat([pending, chunk as Buffer]);
        let start = 0;
        for (let at = 0; at < bytes.length; at++) if (bytes[at] === 10) {
          const line = bytes.subarray(start, at), lineOffset = offset + start - pending.length;
          start = at + 1;
          if (line.length > MAX_LINE) continue;
          const row = parse(line); if (!row) continue;
          const normalized = item.agent === 'codex' ? normalizeCodex([{ ...(row as object), __forjaOffset: lineOffset }]).events : normalizeClaude([row]).events;
          const event = normalized.find(value => value.k === 'user' && value.id === eventId);
          if (event) return (event as any).attachmentInputs?.[index] || null;
        }
        offset += (chunk as Buffer).length;
        pending = bytes.subarray(start);
        if (pending.length > MAX_LINE) pending = Buffer.alloc(0);
      }
    }
    return null;
  }
  async page(id: string, before?: string | null, limit = 60, internal = false) {
    const card = this.board.card(id);
    if (!card) throw new Error('card not found');
    if ((!internal && !card.conversation) || !['claude', 'codex'].includes(card.agent || '')) throw new Error('conversation unavailable');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid limit');
    const source = this.board.conversationSource(id);
    const sources: Source[] = [...(card.segments || []).map(segment => ({ id, home: segment.home, session: segment.id, agent: segment.agent })), ...(source ? [{ id, home: source.home, pid: source.pid, session: source.id, agent: card.agent! }] : [])];
    if (!sources.length) return { events: [], before: null, after: null, live: null };
    const cursor = before ? decode(before) : null;
    let segmentIndex = cursor?.segment ?? sources.length - 1;
    if (segmentIndex >= sources.length) throw new Error('stale cursor');
    const firstFiles = await this.files(sources[segmentIndex]);
    // The agent is running but has not written its transcript yet (it is starting, or came back from a failed switch):
    // its conversation is on its way, not a stale cursor. An empty newest page says so, and the screen asks again.
    if (!cursor && !firstFiles.length) return { events: [], before: null, after: null, live: null, pending: true as const };
    if (!firstFiles.length || cursor && (cursor.session !== firstFiles[0].id || cursor.file >= firstFiles.length || cursor.file < 0)) throw new Error('stale cursor');
    const firstIndex = cursor?.file ?? firstFiles.length - 1;
    const newest = await stat(firstFiles[firstIndex].path);
    let offset = cursor?.offset ?? newest.size;
    let after: string | null = null;
    if (!cursor) { const partial = await trailingPartial(firstFiles[firstIndex].path, offset); if (!partial.oversized) after = encode({ session: firstFiles[0].id, file: firstIndex, offset: offset - partial.bytes.length, dev: newest.dev, ino: newest.ino, segment: segmentIndex }); }
    const parts: PublicEvent[][] = [];
    let remaining = limit, next: string | null = null;
    if (cursor?.boundary && sources[segmentIndex + 1]) parts.unshift([this.boundary(card, segmentIndex)]);
    for (; segmentIndex >= 0; segmentIndex--) {
      const files = segmentIndex === (cursor?.segment ?? sources.length - 1) ? firstFiles : await this.files(sources[segmentIndex]);
      if (!files.length) continue;
      let index = segmentIndex === (cursor?.segment ?? sources.length - 1) ? firstIndex : files.length - 1;
      if (index !== firstIndex || segmentIndex !== (cursor?.segment ?? sources.length - 1)) offset = (await stat(files[index].path)).size;
      const records: unknown[] = [], recordOffsets: number[] = [];
      for (; index >= 0 && remaining > 0; index--) {
        const details = await stat(files[index].path);
        if (cursor && segmentIndex === (cursor.segment ?? sources.length - 1) && index === cursor.file && (cursor.dev !== details.dev || cursor.ino !== details.ino || offset > details.size)) throw new Error('stale cursor');
        const chunk = await readBack(files[index].path, offset, remaining, Infinity, sources[segmentIndex].agent);
        records.unshift(...chunk.records); recordOffsets.unshift(...chunk.offsets);
        remaining -= chunk.records.filter(row => isHuman(row, sources[segmentIndex].agent)).length;
        if (!chunk.exhausted) { next = encode({ session: files[0].id, file: index, offset: chunk.before, dev: details.dev, ino: details.ino, segment: segmentIndex }); break; }
        if (index > 0) {
          const previous = await stat(files[index - 1].path);
          offset = previous.size;
          if (remaining <= 0) { next = encode({ session: files[0].id, file: index - 1, offset, dev: previous.dev, ino: previous.ino, segment: segmentIndex }); break; }
        }
      }
      const normalized = (sources[segmentIndex].agent === 'codex' ? normalizeCodex(records.map((row: any, i) => ({ ...row, __forjaOffset: recordOffsets[i] }))) : normalizeClaude(records)).events;
      // A Claude terminal may record a queued owner turn before the switch replays it.
      // Hide only the recorded event ids that were transferred, preserving earlier repeats.
      const transferred = new Set(card.segments?.[segmentIndex]?.replayedUserIds || []);
      parts.unshift(safe(normalized.filter(event => !transferred.has(event.id)), join(dirname(this.board.store.path), 'uploads'), id));
      if (next) break;
      if (segmentIndex > 0) {
        if (remaining <= 0) {
          const prior = await this.files(sources[segmentIndex - 1]);
          if (prior.length) { const file = prior.at(-1)!; const details = await stat(file.path); next = encode({ session: prior[0].id, file: prior.length - 1, offset: details.size, dev: details.dev, ino: details.ino, segment: segmentIndex - 1, boundary: true }); }
          break;
        }
        parts.unshift([this.boundary(card, segmentIndex - 1)]);
      }
    }
    const pane = this.board.pane(id);
    const live = pane ? liveText(await paneText(this.board.config, pane.id).catch(() => '')) : null;
    const events = parts.flat();
    if (!before) {
      const notices = this.board.store.cards[id]?.stoppedNotices || [];
      for (const notice of notices) if (!events.some(event => event.k === 'notice' && event.id === notice.id)) events.push(notice);
      events.sort((a, b) => Date.parse(a.at || '') - Date.parse(b.at || ''));
    }
    return { events, before: next, after, live };
  }
  private boundary(card: import('./types.js').Card, older: number): PublicEvent {
    const from = card.segments?.[older]?.agent || '';
    const next = card.segments?.[older + 1];
    const to = next?.agent || card.agent;
    return { id: `harness:${card.id}:${older}`, k: 'notice', kind: 'switched', text: `${from} → ${to}`, at: card.segments?.[older]?.endedAt, from, to, interrupted: card.segments?.[older]?.interrupted === true, model: next?.model || card.model };
  }
  /**
   * Subscribes `listener` to a card's conversation. Before it returns, the listener receives (synchronously, in this
   * order) an optional `conversation-reset` and one `conversation` frame with `resync: true`; later frames are pushes.
   */
  async watch(id: string, listener: ConversationListener, after?: string | null) {
    const card = this.board.card(id);
    if (!card) throw new Error('card not found');
    if (!card.conversation || !['claude', 'codex'].includes(card.agent || '')) throw new Error('conversation unavailable');
    const cursor = after ? decode(after) : null;
    let entry = this.tails.get(id);
    if (!entry) {
      const source = this.board.conversationSource(id);
      if (!source) throw new Error('conversation unavailable');
      const tail = new Tail(this, { id, home: source.home, pid: source.pid, session: source.id, agent: card.agent! }, false, cursor);
      const created: Entry = { tail, listeners: new Set(), ready: tail.start(), waiting: 0 };
      created.ready.catch(() => { if (this.tails.get(id) === created) this.tails.delete(id); tail.close(); });
      entry = created; this.tails.set(id, entry);
    }
    entry.waiting++;
    try { await entry.ready; } finally { entry.waiting--; }
    if (this.tails.get(id) !== entry || entry.tail.closed) throw new Error('conversation unavailable');
    const first = entry.tail.snapshot(cursor);
    if (first.reset) listener('conversation-reset', { cardId: id, reason: 'stale-after' });
    listener('conversation', { cardId: id, events: first.events, live: entry.tail.live, resync: true });
    entry.listeners.add(listener);
    const current = entry;
    return () => { current.listeners.delete(listener); if (!current.listeners.size && !current.waiting && this.tails.get(id) === current) { current.tail.close(); this.tails.delete(id); } };
  }
  /** Listeners currently subscribed, across all cards. */
  watching() { let count = 0; for (const entry of this.tails.values()) count += entry.listeners.size; return count; }
  push(id: string, events: PublicEvent[], live: string | null) {
    const value = { cardId: id, events, live };
    for (const listener of this.tails.get(id)?.listeners || []) listener('conversation', value);
  }
  /** The watched session moved to another transcript: clients drop what they show and take the new tail. */
  reset(id: string, sessionId: string, events: PublicEvent[], live: string | null) {
    for (const listener of this.tails.get(id)?.listeners || []) {
      listener('conversation-reset', { cardId: id, sessionId, reason: 'switched' });
      listener('conversation', { cardId: id, events, live, resync: true });
    }
  }
  private async syncShadow() {
    const live = this.board.liveClaudeSources();
    const ids = new Set(live.map(item => item.id));
    for (const [id, tail] of this.shadowTails) if (!ids.has(id)) { tail.close(); this.shadowTails.delete(id); }
    for (const source of live) if (!this.shadowTails.has(source.id)) {
      const tail = new Tail(this, { ...source, agent: 'claude' }, true); this.shadowTails.set(source.id, tail);
      try { await tail.start(); } catch { tail.close(); this.shadowTails.delete(source.id); }
    }
  }
  private async writeShadow() {
    const path = join(homedir(), '.local/state/forja/conversation-shadow.jsonl');
    const rows = await Promise.all([...this.shadowTails].map(async ([session, tail]) => {
      const source = this.board.conversationSource(session);
      const files = source ? await conversationFiles(this.board.config, source.home, source.pid, source.id).catch(() => []) : [];
      const latest = files.at(-1);
      const records = latest ? (await readBack(latest.path, (await stat(latest.path)).size, 200, SEED_BYTES).catch(() => null))?.records || [] : [];
      const expected = new Set(normalizeClaude(records).events.map(event => event.id));
      const emitted = tail.emitted.filter(id => expected.has(id));
      return { session, ...shadowMath(expected, emitted), duplicated: tail.duplicateFrames, pushLatencyMsP95: tail.latencies.length ? [...tail.latencies].sort((a, b) => a - b)[Math.ceil(tail.latencies.length * .95) - 1] : null, unparsed: tail.unparsed, skipped: tail.skipped };
    }));
    try { await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await appendFile(path, JSON.stringify({ at: new Date().toISOString(), sessions: rows }) + '\n', { mode: 0o600 }); } catch { console.error('conversation shadow log failed'); }
  }
  close() { this.unsubscribe(); for (const entry of this.tails.values()) entry.tail.close(); for (const tail of this.shadowTails.values()) tail.close(); this.tails.clear(); this.shadowTails.clear(); if (this.shadowSync) clearInterval(this.shadowSync); if (this.shadowTimer) clearInterval(this.shadowTimer); }
}

/** On-demand handoff text for either native transcript. Whole newest human turns fit within `byteBudget`. */
export async function conversationRead(board: BoardService, id: string, byteBudget: number, options: { last?: number; since?: string } = {}): Promise<{ text: string; turns: number; truncated: boolean }> {
  if (!Number.isSafeInteger(byteBudget) || byteBudget < 1) throw new Error('invalid byte budget');
  if (options.last !== undefined && (!Number.isSafeInteger(options.last) || options.last < 1)) throw new Error('invalid last');
  const since = options.since === undefined ? null : Date.parse(options.since);
  if (since !== null && !Number.isFinite(since)) throw new Error('invalid since');
  const service = new ConversationService(board, false);
  try {
    const turns: string[] = [];
    let before: string | null = null;
    let bytes = 0;
    for (;;) {
      const page = await service.page(id, before, 40, true);
      const grouped: ConversationEvent[][] = [];
      for (const event of page.events) {
        if (event.k === 'user' || event.k === 'event' || !grouped.length) grouped.push([]);
        grouped.at(-1)!.push(event);
      }
      for (const [index, group] of grouped.reverse().entries()) {
        const at = group.find(event => event.k === 'user' || event.k === 'event')?.at || group[0]?.at;
        if (since !== null && at && Date.parse(at) < since) return { text: turns.reverse().join('\n\n'), turns: turns.length, truncated: false };
        const lines = group.flatMap(event => {
          if (event.k === 'user') return [`user: ${event.text || ''}`];
          if (event.k === 'event') return [`event: ${event.text || ''}`];
          if (event.k === 'text') return [`assistant: ${event.md || ''}`];
          if (event.k === 'tool' || event.k === 'edit' || event.k === 'agent') return [`tool: ${event.label || event.file || event.description || event.name || event.tool || event.k}`];
          return [];
        });
        const turn = lines.join('\n');
        const size = Buffer.byteLength(turn + '\n\n');
        if (bytes + size > byteBudget) return { text: turns.reverse().join('\n\n'), turns: turns.length, truncated: true };
        if (turn) { turns.push(turn); bytes += size; }
        if (options.last !== undefined && turns.length >= options.last) return { text: turns.reverse().join('\n\n'), turns: turns.length, truncated: !!page.before || index < grouped.length - 1 };
      }
      if (!page.before || page.before === before) break;
      before = page.before;
    }
    return { text: turns.reverse().join('\n\n'), turns: turns.length, truncated: false };
  } finally { service.close(); }
}
export async function conversationText(board: BoardService, id: string, byteBudget: number): Promise<string> {
  return (await conversationRead(board, id, byteBudget)).text;
}
