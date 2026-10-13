import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { WebSocketServer } from 'ws';
import type { JWTVerifyGetKey } from 'jose';
import type { BoardService } from './cards.js';
import { Auth } from './auth.js';
import { bridge } from './term.js';
import { createSession, options } from './sessions.js';
import { key, send } from './tmux.js';
import { transcribe } from './transcribe.js';

const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' };
function json(res: ServerResponse, status: number, value: unknown) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); }
async function body(req: IncomingMessage, max = 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = []; let length = 0;
  for await (const chunk of req) { length += chunk.length; if (length > max) throw new Error('body too large'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
function badRequest(error: unknown) { const message = error instanceof Error ? error.message : String(error); return /not found|not running|not a note/.test(message) ? 404 : /exists/.test(message) ? 409 : /unavailable|transcription failed|did not start/.test(message) ? 502 : 400; }
function originAllowed(req: IncomingMessage) {
  try { return !!req.headers.origin && new URL(req.headers.origin).host.toLowerCase() === String(req.headers.host || '').toLowerCase(); } catch { return false; }
}
function sendUpgradeError(socket: import('node:stream').Duplex, status: number) { socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${JSON.stringify({ error: status === 401 ? 'unauthorized' : 'forbidden' })}`); }
export function createHttp(board: BoardService, keySource?: JWTVerifyGetKey) {
  const auth = new Auth(board.config, keySource);
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Map<ServerResponse, string>();
  const server = createServer(async (req, res) => {
    const start = Date.now(); const path = new URL(req.url || '/', 'http://localhost').pathname;
    let email = '-';
    res.on('finish', () => console.log(`${req.method} ${path} ${res.statusCode} ${Date.now() - start}ms ${email}`));
    try {
      const identity = await auth.email(req);
      if (!identity) { json(res, 401, { error: 'unauthorized' }); return; }
      email = identity;
      if (req.method === 'GET' && path === '/api/me') { json(res, 200, { email }); return; }
      if (req.method === 'GET' && path === '/api/state') { json(res, 200, board.state); return; }
      if (req.method === 'GET' && path === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const state = board.state;
        clients.set(res, JSON.stringify({ ...state, now: undefined })); req.on('close', () => clients.delete(res));
        res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`); return;
      }
      if (req.method === 'GET' && path === '/api/options') { json(res, 200, await options(board)); return; }
      if (req.method === 'POST' && path === '/api/cards') {
        const input = JSON.parse((await body(req)).toString());
        if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('title required');
        json(res, 201, await board.note(input.title, input.work || '', input.board)); return;
      }
      if (req.method === 'POST' && path === '/api/sessions') { json(res, 201, await createSession(board, JSON.parse((await body(req)).toString()))); return; }
      if (req.method === 'POST' && path === '/api/transcribe') {
        const type = String(req.headers['content-type'] || '');
        if (!type.startsWith('audio/')) throw new Error('audio content type required');
        json(res, 200, { text: await transcribe(board.config, await body(req, 25 * 1024 * 1024), type) }); return;
      }
      const match = path.match(/^\/api\/cards\/([^/]+)(?:\/(send|key|answer))?$/);
      if (match) {
        const id = decodeURIComponent(match[1]); await board.refresh();
        if (!board.card(id)) { json(res, 404, { error: 'card not found' }); return; }
        if (req.method === 'PATCH' && !match[2]) {
          const input = JSON.parse((await body(req)).toString());
          if (!input || typeof input !== 'object' || Object.keys(input).some(field => !['board', 'column', 'work', 'touches', 'need', 'needReason', 'title'].includes(field))) throw new Error('invalid field');
          json(res, 200, await board.patch(id, input)); return;
        }
        if (req.method === 'DELETE' && !match[2]) { await board.removeNote(id); res.writeHead(204); res.end(); return; }
        if (req.method === 'POST' && match[2]) {
          const input = JSON.parse((await body(req)).toString());
          if (match[2] === 'answer') { if (typeof input.questionId !== 'string' || typeof input.text !== 'string') throw new Error('questionId and text required'); json(res, 200, await board.answer(id, input.questionId, input.text)); return; }
          const pane = board.pane(id); if (!pane) throw new Error('session not running');
          if (match[2] === 'send') { if (typeof input.text !== 'string') throw new Error('text required'); await send(board.config, pane.id, input.text); }
          else { if (typeof input.key !== 'string') throw new Error('key required'); await key(board.config, pane.id, input.key); }
          json(res, 200, { ok: true }); return;
        }
      }
      if (path.startsWith('/api/')) { json(res, 404, { error: 'not found' }); return; }
      if (req.method !== 'GET' && req.method !== 'HEAD') { json(res, 404, { error: 'not found' }); return; }
      const dist = resolve(board.config.webDist || resolve(import.meta.dirname, '../../web/dist'));
      let file = resolve(dist, '.' + decodeURIComponent(path));
      if (!file.startsWith(dist + '/') && file !== dist) throw new Error('invalid path');
      try { if (!(await stat(file)).isFile()) file = resolve(dist, 'index.html'); }
      catch { file = resolve(dist, 'index.html'); }
      try { const content = await readFile(file); res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream', 'Cache-Control': /[\\/]assets[\\/]/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache', 'X-Content-Type-Options': 'nosniff' }); res.end(req.method === 'HEAD' ? undefined : content); }
      catch { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(req.method === 'HEAD' ? undefined : 'Forja server running'); }
    } catch (error) { if (!res.headersSent) json(res, badRequest(error), { error: error instanceof Error ? error.message : 'request failed' }); else res.end(); }
  });
  server.on('upgrade', async (req, socket, head) => {
    const start = Date.now(); const path = new URL(req.url || '/', 'http://localhost').pathname;
    const email = await auth.email(req);
    if (!email) { sendUpgradeError(socket, 401); console.log(`GET ${path} 401 ${Date.now() - start}ms -`); return; }
    if (!originAllowed(req)) { sendUpgradeError(socket, 403); console.log(`GET ${path} 403 ${Date.now() - start}ms ${email}`); return; }
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname !== '/ws/term') { sendUpgradeError(socket, 403); console.log(`GET ${path} 403 ${Date.now() - start}ms ${email}`); return; }
    await board.refresh(); const id = url.searchParams.get('card') || '';
    if (!board.pane(id) && board.card(id)?.kind !== 'session') { sendUpgradeError(socket, 403); console.log(`GET ${path} 403 ${Date.now() - start}ms ${email}`); return; }
    wss.handleUpgrade(req, socket, head, ws => { console.log(`GET ${path} 101 ${Date.now() - start}ms ${email}`); bridge(board, id, ws); });
  });
  const heartbeat = setInterval(() => { for (const res of clients.keys()) res.write(': heartbeat\n\n'); }, 20000);
  const unsubscribe = board.subscribe(state => {
    const stable = JSON.stringify({ ...state, now: undefined });
    for (const [res, previous] of clients) if (stable !== previous) { clients.set(res, stable); res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`); }
  });
  let polling = false;
  const poll = setInterval(async () => {
    if (polling) return;
    polling = true;
    try { await board.refresh(); }
    catch { console.error('board refresh failed'); }
    finally { polling = false; }
  }, 5000);
  const questions = setInterval(() => { void board.pollQuestions(); }, 30000);
  server.on('close', () => { clearInterval(heartbeat); clearInterval(poll); clearInterval(questions); unsubscribe(); wss.close(); });
  return server;
}
