// The native apps' own updates (an appcast and its archives), read from the folder `appUpdates.dir` names, one folder per
// platform. Only a signed-in person or a paired device reads them: the Mac app sends its device cookie with every check.
import { open, realpath } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import type { ServerResponse } from 'node:http';
import { expand } from './config.js';

const TYPES: Record<string, string> = {
  '.xml': 'application/xml; charset=utf-8',
  '.zip': 'application/zip',
  '.dmg': 'application/x-apple-diskimage',
  '.html': 'text/html; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/** `/api/app-updates/<platform>/<file>` → the file's path inside the folder, or null when the address is not one. */
export function appUpdatePath(dir: string | undefined, path: string): string | null {
  const match = path.match(/^\/api\/app-updates\/([a-z]+)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/);
  if (!dir || !match || match[2].includes('..') || !TYPES[extname(match[2]).toLowerCase()]) return null;
  return join(expand(dir), match[1], match[2]);
}

/** Streams the file when it is a regular file inside the folder; false when it is not there. */
export async function serveAppUpdate(dir: string, file: string, res: ServerResponse, head: boolean): Promise<boolean> {
  const root = await realpath(expand(dir)).catch(() => '');
  const target = await realpath(file).catch(() => '');
  if (!root || !target.startsWith(root + sep)) return false;
  const handle = await open(target, 'r').catch(() => null);
  if (!handle) return false;
  const details = await handle.stat();
  if (!details.isFile()) { await handle.close(); return false; }
  const type = TYPES[extname(target).toLowerCase()];
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', String(details.size));
  res.setHeader('Cache-Control', 'no-store');
  if (type.startsWith('text/html')) res.setHeader('Content-Security-Policy', 'sandbox');
  res.writeHead(200);
  if (head) { await handle.close(); res.end(); return true; }
  const stream = handle.createReadStream();
  await new Promise<void>((done) => { stream.on('close', done); stream.pipe(res); });
  return true;
}
