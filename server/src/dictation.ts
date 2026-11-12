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
type Row = { at: string; seconds: number; bytes: number; ms: number; ok: boolean; status: number };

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

  private options(req: IncomingMessage): { language?: string; prompt?: string; seconds: number } | Result {
    const query = new URL(req.url || '/', 'http://localhost').searchParams;
    const language = query.get('language');
    const prompt = query.get('prompt');
    if (language !== null && !/^[a-z]{2}$/.test(language)) return { status: 400, body: { error: 'invalid language' } };
    if (prompt !== null && prompt.length > 400) return { status: 400, body: { error: 'invalid prompt' } };
    const rawSeconds = req.headers['x-audio-seconds'];
    const seconds = rawSeconds === undefined ? 0 : Number(rawSeconds);
    if (rawSeconds !== undefined && (Array.isArray(rawSeconds) || String(rawSeconds).trim() === '' || !Number.isFinite(seconds) || seconds < 0)) return { status: 400, body: { error: 'invalid audio seconds' } };
    return { ...(language === null ? {} : { language }), ...(prompt === null ? {} : { prompt }), seconds };
  }

  async transcribe(req: IncomingMessage, measured: { bytes: number; seconds: number }): Promise<Result> {
    const type = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
    if (!MIME.has(type)) return { status: 415, body: { error: 'unsupported audio' } };
    const length = req.headers['content-length'];
    if (length !== undefined && Number(length) > MAX_BYTES) return { status: 413, body: { error: 'too large' } };
    const options = this.options(req);
    if ('status' in options) return options;
    measured.seconds = options.seconds;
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
    const upload = Readable.from((async function* () {
      yield prefix;
      for await (const chunk of req) {
        measured.bytes += chunk.length;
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
      return { status: 200, body: { text: data.text as string, seconds, language: typeof data.language === 'string' ? data.language : null } };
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
