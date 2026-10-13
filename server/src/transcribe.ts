import { readFile } from 'node:fs/promises';
import type { Config } from './config.js';
import { expand } from './config.js';

async function apiKey(config: Config) {
  const key = config.transcription?.apiKeyEnv || 'OPENAI_API_KEY';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('invalid transcription key name');
  if (process.env[key]) return process.env[key]!;
  if (config.transcription?.envFile) {
    const content = await readFile(expand(config.transcription.envFile), 'utf8');
    const line = content.split('\n').find(row => new RegExp(`^\\s*(?:export\\s+)?${key}=`).test(row));
    if (line) return line.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '');
  }
  throw new Error('transcription key unavailable');
}
// The transcription API picks the decoder from the file name, so it must match what the browser recorded.
export function audioFilename(contentType: string) {
  const type = contentType.split(';')[0].trim().toLowerCase();
  const ext = ({ 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'm4a', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/x-wav': 'wav' } as Record<string, string>)[type];
  return `audio.${ext || 'webm'}`;
}
export async function transcribe(config: Config, audio: Buffer, contentType: string): Promise<string> {
  const key = await apiKey(config);
  const base = process.env.FORJA_OPENAI_BASE_URL || 'https://api.openai.com';
  for (const model of ['gpt-4o-mini-transcribe', 'whisper-1']) {
    const form = new FormData();
    form.append('model', model);
    form.append('file', new Blob([new Uint8Array(audio)], { type: contentType.split(';')[0].trim() }), audioFilename(contentType));
    const response = await fetch(`${base.replace(/\/$/, '')}/v1/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(config.transcription?.timeoutMs ?? 60000) });
    if (response.ok) { const result = await response.json() as { text?: string }; return result.text || ''; }
    if (model === 'gpt-4o-mini-transcribe' && response.status >= 400 && response.status < 500 && /model/i.test(await response.text())) continue;
    throw new Error(`transcription failed: ${response.status}`);
  }
  throw new Error('transcription failed');
}
