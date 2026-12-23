import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// Files sent to a session (docs/ref-api.md §6): announced with their size, sent in chunks written straight to disk at
// their offset, and moved to the day folder only once every byte arrived.
export async function uploadHash(file: string) {
  const hash = createHash('sha256');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await pipeline(handle.createReadStream(), hash); }
  finally { await handle.close(); }
  return hash.digest('hex');
}
export const UPLOAD_MAX = 2 * 1024 ** 3;
export const UPLOAD_QUOTA = 20 * 1024 ** 3;
// 4 MiB: four in flight stay well inside the 5-minute request limit even below 1 Mbps (a phone on a weak line)
export const UPLOAD_CHUNK = 4 * 1024 ** 2;
export const UPLOAD_IDLE_MS = 3600000;
const PARTIAL = '.partial';
const controls = /[\u0000-\u001f\u007f-\u009f]/u;

interface Upload { cardId: string; sessionId: string; name: string; size: number; composeOnly: boolean; part: string; received: Set<number>; writing: number; at: number; finishing: boolean }

/** The name a file keeps on disk: its last path segment, letters, digits, `.`, `_` and `-` only, no leading dots. */
export function safeName(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('filename required');
  const name = raw.split(/[\\/]/).at(-1)!.replace(/[^\p{L}\p{N}._-]/gu, '-').replace(/^\.+/, '').slice(0, 120);
  if (!name) throw new Error('invalid filename');
  return name;
}
const chunks = (size: number) => Math.ceil(size / UPLOAD_CHUNK);

async function usage(root: string, skip: Set<string>): Promise<number> {
  let total = 0;
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) total += await usage(path, skip);
    else if (!skip.has(path)) total += (await lstat(path)).size;
  }
  return total;
}

export class Uploads {
  private items = new Map<string, Upload>();
  private queue = Promise.resolve();
  private lastCleanup = -Infinity;
  constructor(private root: () => string, private clock: () => Date) {}

  private now() { return this.clock().getTime(); }
  private get(id: string, cardId: string) {
    const item = this.items.get(id);
    if (!item || item.cardId !== cardId || item.finishing) throw new Error('upload not found');
    return item;
  }
  /** An upload nobody wrote to for an hour is dropped with its partial file. */
  private async sweep() {
    for (const [id, item] of this.items) if (!item.writing && !item.finishing && this.now() - item.at > UPLOAD_IDLE_MS) { this.items.delete(id); await unlink(item.part).catch(() => {}); }
  }
  /** Day folders older than 14 days, and partial files of uploads this process no longer tracks (idle an hour). */
  private async expire() {
    const root = this.root();
    const cutoff = this.clock(); cutoff.setUTCHours(0, 0, 0, 0); cutoff.setUTCDate(cutoff.getUTCDate() - 14);
    for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !/^\d{8}$/.test(entry.name)) continue;
      const date = Date.parse(`${entry.name.slice(0, 4)}-${entry.name.slice(4, 6)}-${entry.name.slice(6)}T00:00:00Z`);
      if (Number.isFinite(date) && date < cutoff.getTime()) await rm(join(root, entry.name), { recursive: true, force: true });
    }
    const active = new Set([...this.items.values()].map(item => item.part));
    for (const name of await readdir(join(root, PARTIAL)).catch(() => [] as string[])) {
      const path = join(root, PARTIAL, name);
      if (active.has(path)) continue;
      const info = await lstat(path).catch(() => null);
      if (info && Date.now() - info.mtimeMs > UPLOAD_IDLE_MS) await rm(path, { force: true });
    }
  }
  private async serial<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await fn(); } finally { release(); }
  }

  /** Reserves `size` bytes against the quota and creates the empty partial file. */
  async start(input: { cardId: string; sessionId: string; name: unknown; size: unknown; composeOnly: unknown }, day: string) {
    const name = safeName(input.name);
    const size = input.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new Error('invalid size');
    if (size > UPLOAD_MAX) throw new Error('file too large');
    if (input.composeOnly !== undefined && typeof input.composeOnly !== 'boolean') throw new Error('invalid composeOnly');
    const root = this.root();
    if (controls.test(join(root, day, `${randomUUID()}-${name}`))) throw new Error('invalid upload path');
    return this.serial(async () => {
      await this.sweep();
      if (Date.now() - this.lastCleanup >= 3600000) { await this.expire(); this.lastCleanup = Date.now(); }
      const active = [...this.items.values()];
      if (await usage(root, new Set(active.map(item => item.part))) + active.reduce((sum, item) => sum + item.size, 0) + size > UPLOAD_QUOTA) throw new Error('upload quota exceeded');
      const id = randomUUID();
      const part = join(root, PARTIAL, `${id}.part`);
      await mkdir(join(root, PARTIAL), { recursive: true });
      await (await open(part, 'wx', 0o600)).close();
      this.items.set(id, { cardId: input.cardId, sessionId: input.sessionId, name, size, composeOnly: input.composeOnly === true, part, received: new Set(), writing: 0, at: this.now(), finishing: false });
      return { uploadId: id, chunkSize: UPLOAD_CHUNK };
    });
  }

  /** Streams one chunk to its offset. Chunks are aligned to UPLOAD_CHUNK; sending the same one again rewrites it. */
  async write(id: string, cardId: string, rawOffset: string | null, req: IncomingMessage) {
    await this.sweep();
    const item = this.get(id, cardId);
    const offset = Number(rawOffset);
    if (rawOffset === null || !/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset) || offset % UPLOAD_CHUNK || offset >= item.size) throw new Error('invalid offset');
    const expected = Math.min(UPLOAD_CHUNK, item.size - offset);
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > expected) throw new Error('body too large');
    if (declared !== undefined && Number(declared) !== expected) throw new Error('invalid chunk');
    item.writing++; item.at = this.now();
    try {
      let length = 0;
      const count = new Transform({ transform(chunk: Buffer, _encoding, done) { length += chunk.length; done(length > expected ? new Error('body too large') : null, chunk); } });
      await pipeline(req, count, createWriteStream(item.part, { flags: 'r+', start: offset }));
      if (length !== expected) throw new Error('invalid chunk');
      item.received.add(offset / UPLOAD_CHUNK);
    } finally { item.writing--; item.at = this.now(); }
  }

  /** Every chunk arrived and the file has its announced size: it moves to `directory` under its final name. */
  async finish(id: string, cardId: string, sessionId: string, directory: string) {
    const item = this.get(id, cardId);
    if (item.sessionId !== sessionId) { await this.cancel(id, cardId); throw new Error('stale session'); }
    if (item.writing || item.received.size !== chunks(item.size)) throw new Error('incomplete upload');
    item.finishing = true;
    try {
      if ((await stat(item.part)).size !== item.size) throw new Error('incomplete upload');
      const file = join(directory, `${randomUUID()}-${item.name}`);
      if (controls.test(file)) throw new Error('invalid upload path');
      await mkdir(directory, { recursive: true });
      await rename(item.part, file);
      this.items.delete(id);
      // What the file is, whatever its upload id: a message sent again with the same files is the same message.
      let content: string | undefined;
      if (item.composeOnly) {
        content = JSON.stringify([item.name, item.size, await uploadHash(file)]);
      }
      return { file, composeOnly: item.composeOnly, content };
    } catch (error) { item.finishing = false; item.at = this.now(); throw error; }
  }

  async cancel(id: string, cardId: string) {
    const item = this.items.get(id);
    if (!item || item.cardId !== cardId) return;
    this.items.delete(id);
    await unlink(item.part).catch(() => {});
  }
}
