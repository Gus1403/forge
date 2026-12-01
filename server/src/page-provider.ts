import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { expand, type Config } from './config.js';

const LIMIT = 5 * 1024 * 1024;
export const walkPageId = (id: string) => `walk-${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;

export async function limitedResponse(response: Response, limit: number): Promise<Buffer> {
  if (Number(response.headers.get('content-length') || 0) > limit) throw new Error('Page response too large');
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = []; let length = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      length += result.value.length;
      if (length > limit) throw new Error('Page response too large');
      chunks.push(Buffer.from(result.value));
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks, length);
}

export function walkLinks(value: string, config: Config): { id: string; url: string }[] {
  const pattern = new RegExp(config.pageCheck?.pattern || config.pageProvider?.pattern || '^https://example\\.org/pages/[^\\s/]+', 'i');
  const found = new Map<string, string>();
  for (const match of value.matchAll(/https?:\/\/[^\s"'<>]+/g)) {
    const url = match[0].replace(/[),.;!?]+$/, '');
    if (!pattern.test(url)) continue;
    try {
      const path = new URL(url).pathname.match(new RegExp(config.pageProvider?.pathIdPattern || '/([A-Za-z0-9_-]{1,64})/?$'));
      if (path) found.set(path[1], url);
    } catch { /* invalid links are ordinary text */ }
  }
  return [...found].map(([id, url]) => ({ id, url }));
}

async function registrySource(id: string, config: Config): Promise<Buffer | null> {
  const registry = expand(config.pageProvider?.registryFile || '');
  let entries: Record<string, { id?: string }>;
  try { entries = JSON.parse(await readFile(registry, 'utf8')); }
  catch { return null; }
  for (const [path, entry] of Object.entries(entries)) {
    if (entry?.id !== id || !isAbsolute(path) || !path.toLowerCase().endsWith('.html')) continue;
    // No component may redirect this registry path elsewhere, including a parent symlink.
    if (await realpath(path).catch(() => null) !== resolve(path)) continue;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
    if (!file) continue;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > LIMIT) continue;
      const body = await file.readFile();
      if (body.length <= LIMIT) return body;
    } finally { await file.close(); }
  }
  return null;
}

export async function walkHtml(id: string, url: string, config: Config, pageFetch: typeof fetch, checked?: { status?: number; body?: Buffer }): Promise<{ body?: Buffer; missing: boolean; status?: number }> {
  const local = await registrySource(id, config);
  if (local) return { body: local, missing: false };
  if (checked) {
    if (checked.body) return { body: checked.body, missing: false };
    if (checked.status && checked.status >= 400 && checked.status < 500 && checked.status !== 429) return { missing: true, status: checked.status };
    throw new Error('walk HTML unavailable');
  }
  const response = await pageFetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10000) });
  if (response.status >= 400 && response.status < 500 && response.status !== 429) return { missing: true, status: response.status };
  if (!response.ok) throw new Error('walk HTML unavailable');
  const body = await limitedResponse(response, LIMIT);
  return { body, missing: false };
}

function envValue(data: string, name: string) {
  const line = data.split(/\r?\n/).find(row => row.startsWith(`${name}=`));
  return line?.slice(name.length + 1).trim().replace(/^(['"])(.*)\1$/, '$2') || '';
}

export async function walkApi(id: string, method: 'GET' | 'DELETE', config: Config, apiFetch: typeof fetch): Promise<Response> {
  if (!config.pageProvider) throw new Error('Page API configuration unavailable');
  const file = expand(config.pageProvider.keyFile || '');
  const env = await readFile(file, 'utf8');
  const key = envValue(env, config.pageProvider.keyName || 'PAGE_API_KEY');
  const base = config.pageProvider.apiUrl || envValue(env, config.pageProvider.apiUrlEnv || 'PAGE_API_URL');
  let endpoint: URL;
  try { endpoint = new URL(base); } catch { throw new Error('Page API configuration unavailable'); }
  if (!key || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/' || endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['127.0.0.1', '::1', 'localhost'].includes(endpoint.hostname))) throw new Error('Page API configuration unavailable');
  const suffix = method === 'GET' ? '/answers' : '';
  return apiFetch(`${base.replace(/\/$/, '')}${config.pageProvider.apiPath || '/api/pages'}/${encodeURIComponent(id)}${suffix}`, {
    method, redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: { 'X-Agent-Key': key, 'X-Agent-Actor': config.pageProvider.actor || 'forge/page-migrate', Accept: 'application/json' },
  });
}

/** The walk's saved answers. Missing answers never prove that a public page is gone. */
export async function walkAnswers(id: string, config: Config, apiFetch: typeof fetch): Promise<unknown> {
  const response = await walkApi(id, 'GET', config, apiFetch);
  if (response.status === 404 || response.status === 410) throw new Error('Page answers missing');
  if (response.status !== 200) throw new Error('Page answers unavailable');
  const parsed: unknown = JSON.parse((await limitedResponse(response, 1024 * 1024)).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Page answers invalid');
  return parsed;
}
