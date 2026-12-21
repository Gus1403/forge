import type { IncomingMessage } from 'node:http';
import { appendFile, readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import type { Config } from './config.js';
import { expand } from './config.js';

const MAX_BYTES = 25_000_000;
const MIME = new Set(['audio/webm', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/ogg']);
const TIMEOUT_MS = 120_000;
// The provider picks its decoder from the file name: an audio-only MP4 (what Safari records) is refused as .mp4 and accepted as .m4a.
const EXTENSION: Record<string, string> = { 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg' };
type Result = { status: number; body: { error: string } | { text: string; seconds: number | null; language: string | null } };
type Row = { at: string; seconds: number; bytes: number; ms: number; ok: boolean; status: number } & Partial<Facts>;
/** What tells "nothing was heard" apart from "the words got lost", never the words or the audio themselves. */
export type Facts = { textLength: number | null; language: string | null; mime: string | null; client: string; peakDb: number | null; clientPeakDb: number | null; rangeDb: number | null; noSpeech: number | null; dropped: boolean };
/** The kind of client from its User-Agent: the Forge apps name themselves (ForgeApp/x), browsers by engine. */
export function clientFamily(ua: string | undefined): string {
  const value = String(ua || '');
  if (/ForgeApp\//.test(value)) return /iPhone|iPad|iOS/.test(value) ? 'forge-ios' : 'forge-mac';
  if (/Edg\//.test(value)) return 'edge';
  if (/Firefox\//.test(value)) return 'firefox';
  if (/Chrome\/|CriOS\//.test(value)) return 'chrome';
  if (/Version\/[\d.]+.*Safari\//.test(value)) return /iPhone|iPad/.test(value) ? 'safari-ios' : 'safari';
  if (/AppleWebKit\//.test(value)) return 'webkit';
  return value ? 'other' : 'unknown';
}
/** Whisper invents a sentence for room noise ("thanks for watching"). Its text is dropped only when both signs agree:
 * every segment is scored as no speech, and the level is flat. Steady noise spans under 5 dB, speech 9 dB or more even
 * when barely audible; the score alone also flags a real one-word "hola". */
const NO_SPEECH = 0.6;
const FLAT_DB = 7;
/** The loudest sample of a 16-bit PCM WAV as it streams by, in dBFS, and how far its level moves (null for any other format). */
class WavLevel {
  private static readonly FRAME = 320;
  private frames: number[] = [];
  private energy = 0;
  private count = 0;
  private header = Buffer.alloc(0);
  private odd: number | null = null;
  private max = 0;
  private pcm: boolean | null = null;
  push(chunk: Buffer): void {
    if (this.pcm === false) return;
    let data = chunk;
    if (this.pcm === null) {
      this.header = Buffer.concat([this.header, chunk]);
      if (this.header.length < 44) return;
      const ok = this.header.toString('ascii', 0, 4) === 'RIFF' && this.header.toString('ascii', 8, 12) === 'WAVE' && this.header.readUInt16LE(20) === 1 && this.header.readUInt16LE(34) === 16 && this.header.toString('ascii', 36, 40) === 'data';
      this.pcm = ok;
      if (!ok) return;
      data = this.header.subarray(44);
      this.header = Buffer.alloc(0);
    }
    let i = 0;
    if (this.odd !== null && data.length) { this.sample(Buffer.from([this.odd, data[0]]).readInt16LE(0)); this.odd = null; i = 1; }
    for (; i + 1 < data.length; i += 2) this.sample(data.readInt16LE(i));
    if (i < data.length) this.odd = data[i];
  }
  private sample(v: number) {
    const a = Math.abs(v); if (a > this.max) this.max = a;
    this.energy += v * v;
    if (++this.count === WavLevel.FRAME) { this.frames.push(10 * Math.log10(this.energy / this.count + 0.1)); this.energy = 0; this.count = 0; }
  }
  /** dB between the quiet (10th percentile) and the loud (95th) 20 ms frames of a 16 kHz recording. */
  range(): number | null {
    if (!this.pcm || this.frames.length < 10) return null;
    const sorted = [...this.frames].sort((a, b) => a - b);
    return Math.round(10 * (sorted[Math.floor(sorted.length * 0.95)] - sorted[Math.floor(sorted.length * 0.1)])) / 10;
  }
  db(): number | null { return this.pcm ? (this.max ? Math.round(200 * Math.log10(this.max / 32768)) / 10 : -Infinity) : null; }
}

export class Dictation {
  private key: string | null | undefined;
  private keyLoading?: Promise<string | null>;
  private recording: Promise<void> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly config: Config['dictation'], stateFile: string, private readonly now: () => Date = () => new Date()) {
    this.file = join(dirname(stateFile), 'dictation.jsonl');
  }

  configured(): boolean {
    if (this.key !== undefined) return !!this.key;
    return !!this.config && (!!this.config.keyFile || !!process.env[this.config.keyEnv || 'OPENAI_API_KEY']);
  }

  private async getKey(): Promise<string | null> {
    if (this.key !== undefined) return this.key;
    if (!this.keyLoading) this.keyLoading = (async () => {
      let key: string | null = null;
      if (this.config?.keyFile) {
        try {
          const content = (await readFile(expand(this.config.keyFile), 'utf8')).trim();
          const variable = this.config.keyVar || 'OPENAI_API_KEY';
          if (content.includes('\n') || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(content)) {
            const line = content.split(/\r?\n/).find(line => new RegExp(`^\\s*(?:export\\s+)?${variable}\\s*=`).test(line));
            const raw = line?.slice(line.indexOf('=') + 1).trim();
            key = raw ? raw.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, (_whole, double, single) => double ?? single) : null;
          } else key = content || null;
        } catch { key = null; }
      } else if (this.config) key = process.env[this.config.keyEnv || 'OPENAI_API_KEY']?.trim() || null;
      this.key = key;
      return key;
    })();
    return this.keyLoading;
  }

  private options(req: IncomingMessage): { language?: string; prompt?: string; seconds: number; clientPeakDb: number | null } | Result {
    const query = new URL(req.url || '/', 'http://localhost').searchParams;
    const language = query.get('language');
    const prompt = query.get('prompt');
    if (language !== null && !/^[a-z]{2}$/.test(language)) return { status: 400, body: { error: 'invalid language' } };
    if (prompt !== null && prompt.length > 400) return { status: 400, body: { error: 'invalid prompt' } };
    const rawSeconds = req.headers['x-audio-seconds'];
    const seconds = rawSeconds === undefined ? 0 : Number(rawSeconds);
    if (rawSeconds !== undefined && (Array.isArray(rawSeconds) || String(rawSeconds).trim() === '' || !Number.isFinite(seconds) || seconds < 0)) return { status: 400, body: { error: 'invalid audio seconds' } };
    const rawPeak = req.headers['x-audio-peak-db'];
    const peak = rawPeak === undefined || Array.isArray(rawPeak) ? NaN : Number(rawPeak);
    const clientPeakDb = Number.isFinite(peak) && peak <= 0 && peak >= -200 ? peak : null;
    return { ...(language === null ? {} : { language }), ...(prompt === null ? {} : { prompt }), seconds, clientPeakDb };
  }

  async transcribe(req: IncomingMessage, measured: { bytes: number; seconds: number; facts?: Facts }): Promise<Result> {
    const type = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
    const facts: Facts = { textLength: null, language: null, mime: MIME.has(type) ? type : null, client: clientFamily(req.headers['user-agent']), peakDb: null, clientPeakDb: null, rangeDb: null, noSpeech: null, dropped: false };
    measured.facts = facts;
    if (!MIME.has(type)) return { status: 415, body: { error: 'unsupported audio' } };
    const length = req.headers['content-length'];
    if (length !== undefined && Number(length) > MAX_BYTES) return { status: 413, body: { error: 'too large' } };
    const options = this.options(req);
    if ('status' in options) return options;
    measured.seconds = options.seconds;
    facts.clientPeakDb = options.clientPeakDb;
    const key = await this.getKey();
    if (!key) return { status: 503, body: { error: 'dictation not configured' } };

    const boundary = `forja-${randomBytes(18).toString('hex')}`;
    const field = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const prefix = field('model', this.config?.model || 'whisper-1') + field('response_format', 'verbose_json') +
      (options.language ? field('language', options.language) : '') + (options.prompt ? field('prompt', options.prompt) : '') +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="dictation.${EXTENSION[type]}"\r\nContent-Type: ${type}\r\n\r\n`;
    const controller = new AbortController();
    let oversized = false;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, TIMEOUT_MS);
    const level = new WavLevel();
    const upload = Readable.from((async function* () {
      yield prefix;
      for await (const chunk of req) {
        measured.bytes += chunk.length;
        level.push(chunk as Buffer);
        if (measured.bytes > MAX_BYTES) { oversized = true; controller.abort(); return; }
        yield chunk;
      }
      yield `\r\n--${boundary}--\r\n`;
    })());
    try {
      const base = this.config?.baseUrl || 'https://api.openai.com/v1';
      const response = await fetch(new URL('audio/transcriptions', base.endsWith('/') ? base : `${base}/`), {
        method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: upload as unknown as BodyInit, duplex: 'half', signal: controller.signal,
      } as RequestInit & { duplex: 'half' });
      if (!response.ok) return { status: 502, body: { error: 'transcription failed' } };
      const value: unknown = await response.json();
      if (!value || typeof value !== 'object' || typeof (value as Record<string, unknown>).text !== 'string') return { status: 502, body: { error: 'transcription failed' } };
      const data = value as Record<string, unknown>;
      const seconds = typeof data.duration === 'number' && Number.isFinite(data.duration) && data.duration >= 0 ? data.duration : null;
      measured.seconds = seconds ?? options.seconds;
      const db = level.db();
      facts.peakDb = db === null ? null : Number.isFinite(db) ? db : -200;
      facts.rangeDb = level.range();
      const scores = (Array.isArray(data.segments) ? data.segments : []).map(segment => Number((segment as Record<string, unknown> | null)?.no_speech_prob));
      facts.noSpeech = scores.length && scores.every(Number.isFinite) ? Math.round(100 * Math.min(...scores)) / 100 : null;
      facts.dropped = facts.noSpeech !== null && facts.noSpeech >= NO_SPEECH && facts.rangeDb !== null && facts.rangeDb < FLAT_DB;
      const text = facts.dropped ? '' : data.text as string;
      facts.textLength = text.trim().length;
      facts.language = typeof data.language === 'string' ? data.language : null;
      return { status: 200, body: { text, seconds, language: typeof data.language === 'string' ? data.language : null } };
    } catch {
      return { status: oversized ? 413 : timedOut ? 504 : 502, body: { error: oversized ? 'too large' : timedOut ? 'timeout' : 'transcription failed' } };
    } finally {
      clearTimeout(timer);
      if (!upload.destroyed) upload.destroy();
    }
  }

  record(row: Row): void {
    this.recording = this.recording.catch(() => {}).then(() => appendFile(this.file, JSON.stringify(row) + '\n', { mode: 0o600 }));
    void this.recording.catch(() => { console.error('dictation counter failed'); });
  }

  async health(): Promise<{ configured: boolean; requests7d: number; seconds7d: number }> {
    await this.recording.catch(() => {});
    let rows: Row[] = [];
    try { rows = (await readFile(this.file, 'utf8')).split('\n').flatMap(line => { try { return [JSON.parse(line) as Row]; } catch { return []; } }); } catch { /* no requests yet */ }
    const cutoff = this.now().getTime() - 7 * 86400000;
    const recent = rows.filter(row => Date.parse(row.at) >= cutoff);
    return { configured: this.configured(), requests7d: recent.length, seconds7d: recent.reduce((total, row) => total + (row.ok && Number.isFinite(row.seconds) ? row.seconds : 0), 0) };
  }
}
