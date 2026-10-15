import { readdir, readFile, open, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Config } from './config.js';
import type { Card } from './types.js';

const fileExt = new Set(['.html', '.pdf', '.md', '.png', '.jpg']);
const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.pdf': 'application/pdf', '.md': 'text/plain; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg' };
export function addLink(card: Card, title: string, url: string, at: string) {
  card.links = [{ title: title.slice(0, 240), url, at }, ...(card.links || []).filter(link => link.url !== url)].slice(0, 30);
}
export function validLink(config: Config, value: string) {
  if (isAbsolute(value)) return fileExt.has(extname(value).toLowerCase()) && (config.fileRoots || []).some(root => within(value, resolve(root)));
  try { const url = new URL(value); return url.protocol === 'https:' && (config.linkHosts || []).some(host => url.hostname === host.toLowerCase()); } catch { return false; }
}
export function validManualLink(value: string) {
  if (isAbsolute(value)) return true;
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password; } catch { return false; }
}
function within(path: string, root: string) { const rel = relative(root, path); return rel === '' || rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel); }
export async function linkedFile(config: Config, card: Card, path: string) {
  if (!isAbsolute(path) || !card.links?.some(link => link.url === path)) return null;
  try {
    const target = await realpath(path);
    const roots = await Promise.all((config.fileRoots || []).map(root => realpath(resolve(root)).catch(() => null)));
    if (!roots.some(root => root && within(target, root))) return null;
    const details = await stat(target);
    if (!details.isFile() || details.size > 20 * 1024 * 1024) return null;
    return { target, type: mime[extname(path).toLowerCase()] || 'application/octet-stream' };
  } catch { return null; }
}
export async function scanTranscript(config: Config, home: string, pid: number): Promise<{ title: string; url: string }[]> {
  try {
    const session = JSON.parse(await readFile(join(home, 'sessions', `${pid}.json`), 'utf8'));
    if (typeof session.sessionId !== 'string' || !/^[\w-]+$/.test(session.sessionId)) return [];
    const projects = await readdir(join(home, 'projects'), { withFileTypes: true });
    let transcript: string | null = null;
    for (const project of projects) if (project.isDirectory()) {
      const candidate = join(home, 'projects', project.name, `${session.sessionId}.jsonl`);
      try { if ((await stat(candidate)).isFile()) { transcript = candidate; break; } } catch { /* next project */ }
    }
    if (!transcript) return [];
    const handle = await open(transcript, 'r');
    let raw = '';
    try { const size = (await handle.stat()).size; const length = Math.min(size, 2 * 1024 * 1024); const buffer = Buffer.alloc(length); await handle.read(buffer, 0, length, size - length); raw = buffer.toString('utf8'); } finally { await handle.close(); }
    if (raw && !raw.startsWith('{')) raw = raw.slice(raw.indexOf('\n') + 1);
    const found = new Map<string, string>();
    for (const line of raw.split('\n')) {
      let item: any; try { item = JSON.parse(line); } catch { continue; }
      if (item?.type !== 'assistant') continue;
      const blocks = item.message?.content;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) if (block?.type === 'text' && typeof block.text === 'string') {
        for (const match of block.text.matchAll(/https:\/\/[^\s<>"'`]+|\/(?:[^\s<>"'`]+\/)*[^\s<>"'`]+\.(?:html|pdf|md|png|jpg)/g)) {
          const value = match[0].replace(/[),.;]+$/, '');
          if (validLink(config, value)) found.set(value, isAbsolute(value) ? basename(value) : new URL(value).pathname.split('/').filter(Boolean).at(-1) || new URL(value).hostname);
        }
      }
    }
    return [...found].map(([url, title]) => ({ title, url }));
  } catch { return []; }
}
