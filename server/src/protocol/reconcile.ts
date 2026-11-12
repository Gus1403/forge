import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Launch } from './wire.js';

async function tail(path: string) {
  const size = (await stat(path)).size, start = Math.max(0, size - 8 * 1024 * 1024);
  const handle = await open(path, 'r');
  try { const bytes = Buffer.alloc(size - start); await handle.read(bytes, 0, bytes.length, start); return bytes.toString('utf8').split('\n').slice(start ? 1 : 0).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }); }
  finally { await handle.close(); }
}
export async function reconcile(launch: Launch, nativeId?: string, nativePath?: string) {
  if (!nativeId) return { status: 'abandoned' as const };
  let path = nativePath;
  if (launch.kind === 'claude') {
    const root = join(launch.home, 'projects');
    for (const project of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!project.isDirectory()) continue;
      const candidate = join(root, project.name, `${nativeId}.jsonl`);
      if (await stat(candidate).then(info => info.isFile(), () => false)) { path = candidate; break; }
    }
  }
  if (!path) return { status: 'abandoned' as const };
  const rows = await tail(path).catch(() => []);
  let user = -1, assistant = -1, lastSaid = '';
  rows.forEach((row: any, index) => {
    if (launch.kind === 'claude') {
      if (row.type === 'user' && !row.isMeta) user = index;
      if (row.type === 'assistant') { assistant = index; lastSaid = (row.message?.content || []).filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n') || lastSaid; }
    } else if (row.type === 'event_msg' && row.payload?.type === 'item_completed') {
      if (row.payload.item?.type === 'UserMessage') user = index;
      if (row.payload.item?.type === 'AgentMessage') { assistant = index; lastSaid = row.payload.item.text || lastSaid; }
    }
  });
  return { status: assistant > user ? 'completed' as const : 'abandoned' as const, ...(lastSaid ? { lastSaid } : {}) };
}
