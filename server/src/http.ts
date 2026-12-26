import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat, unlink, realpath, appendFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, extname, dirname, join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { JWTVerifyGetKey } from 'jose';
import type { BoardService } from './cards.js';
import { protocolAttempt, recoverSend, inspectSend, terminalAttempt } from './send-recovery.js';
import { SESSION_CONFLICT } from './thread-life.js';
import { Auth } from './auth.js';
import { bridge } from './term.js';
import { createSessionPromptly, options } from './sessions.js';
import { key, send, paste, guardedSend } from './tmux.js';
import { fileUnavailable } from './file-page.js';
import type { PushService } from './push.js';
import { ConversationService } from './conversation.js';
import { ConversationParity, automaticSend, confirmedSubmission, sendGuard, waitSendable } from './conversation-parity.js';
import { Uploads } from './uploads.js';
import type { HeldMessage, State } from './types.js';
import { AccountsReader } from './accounts.js';
import { Dictation } from './dictation.js';
import { discoverSkills, primeCodexPlugins } from './skills.js';
import { homes, normalizeSessionName } from './config.js';
import { protocolRequest, protocolStatus, subscribeProtocol, protocolLog, protocolLogLine, type ProtocolEvent, type ProtocolStatus } from './protocol/client.js';
import { protocolAgentEvents, protocolTask, protocolTasks, stopProtocolTask, protocolUserAttachment } from './protocol/tasks.js';
import { AutoNamer } from './naming.js';
import { Hosts } from './hosts.js';
import { composedLine, noteBrief } from './cards.js';
import { prepareMove, rollbackMove, importMove, commitMove, abortImportedMove } from './move.js';
import { protocolDir } from './protocol/client.js';
import { conversationRead } from './conversation.js';
import { forgeThreadRequest, threadState } from './forge-threads.js';
import { Devices } from './devices.js';

const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' };
function json(res: ServerResponse, status: number, value: unknown) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); }
function protocolConversationStatus(board: BoardService, id: string, status: ProtocolStatus | null) {
  const card = board.card(id), state = status?.state || 'gone';
  const desired = board.store.cards[id]?.pendingWakeSwitch;
  return { cardId: id, sessionId: status?.nativeId || card?.sessionId || null, agent: card?.agent || null, model: { configured: desired?.model || status?.model || card?.model || null, actual: status?.model || null }, effort: desired?.effort || status?.effort || card?.effort || null, context: { usedTokens: null, sizeTokens: null, usedPercent: null }, usage: { fiveHourPercent: null, sevenDayPercent: null }, permissionMode: status?.permissionMode || card?.permissionMode || (card?.agent === 'claude' ? 'bypassPermissions' : null), phase: state === 'busy' ? 'working' : state === 'waiting' ? 'waiting' : 'idle', working: state === 'busy' ? { verb: null, elapsedMs: null, tokens: null } : null, branch: null, cwd: board.store.cards[id]?.resumeCwd || null, ...board.queueStatus(id, status?.queued ?? null), screen: { kind: state === 'waiting' ? status?.pending?.type || 'permission' : state === 'busy' ? 'running' : state === 'idle' ? 'composer' : 'unknown', nonce: String(status?.seq || 0) }, requestId: status?.pending?.requestId, observedAt: new Date().toISOString() };
}
function protocolQuestion(event: ProtocolEvent) {
  const params = event.params && typeof event.params === 'object' ? event.params as Record<string, any> : {};
  const source = params.input?.questions || params.questions || [];
  return { id: String(event.requestId), k: 'question', at: event.at, questions: (Array.isArray(source) ? source : []).map((q: any) => ({ q: String(q.question || q.title || ''), header: String(q.header || ''), multi: !!(q.multiSelect || q.multi_select), options: (Array.isArray(q.options) ? q.options : []).map((option: any) => ({ label: String(typeof option === 'string' ? option : option.label || option.title || ''), description: String(option.description || '') })) })) };
}
async function body(req: IncomingMessage, max = 64 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = []; let length = 0;
  for await (const chunk of req) { length += chunk.length; if (length > max) throw new Error('body too large'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
/** A failure of the machine (a missing socket or file, a refused connection) is not the caller's mistake. */
const systemError = (error: unknown) => typeof (error as { code?: unknown })?.code === 'string' && /^E[A-Z]+$/.test((error as { code: string }).code);
function badRequest(error: unknown) { if (systemError(error) || error instanceof Error && error.message === 'stopped, but not saved yet') return 503; if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError' || error.message === 'hook timeout')) return 504; const message = error instanceof Error ? error.message : String(error); return message === 'not held' ? 404 : /^(delivery uncertain|key reused|sending|may have arrived|login required|not logged in|setting did not apply on wake|queue changed)$/.test(message) ? 409 : /task gone/.test(message) ? 410 : /task not running|task group not isolated/.test(message) ? 409 : /upload quota/.test(message) ? 507 : /body too large|file too large/.test(message) ? 413 : /not found|not running|not a note|cannot wake/.test(message) ? 404 : /^(?:idle|dismiss|interrupt|draft):|exists|already on host|already answered|already delivered|stale session|stale upload|incomplete upload|stale screen|screen blocked|draft in composer|text not confirmed|stale cursor|session running|automation running|automation already running|session not created by Forge|conversation gone|conversation unavailable|working|has open questions|different column|different folder|cannot place|invalid column|invalid move|only the session decides it is working|cannot archive|cannot delete|cannot reopen|same agent|no pane|not a session|dialog open|switch in progress|agent working|cannot resume previous agent|cannot verify previous agent|agent did not stop|no account home/.test(message) ? 409 : /^handoff:|hook unavailable|did not start|agent startup blocked|first message not delivered|hook failed/.test(message) ? 502 : 400; }
function originAllowed(req: IncomingMessage, websocket = false, publicOrigin?: string) {
  try {
    if (!req.headers.origin) return !websocket && (!req.headers['sec-fetch-site'] || ['same-origin', 'none'].includes(String(req.headers['sec-fetch-site'])));
    const origin = new URL(req.headers.origin);
    if (origin.host.toLowerCase() !== String(req.headers.host || '').toLowerCase()) return false;
    if (websocket) return origin.protocol === (publicOrigin ? new URL(publicOrigin).protocol : req.headers['x-forwarded-proto'] === 'https' ? 'https:' : 'http:');
    return true;
  } catch { return false; }
}
const csp = "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const pageCsp = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; default-src 'self' 'unsafe-inline' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; frame-ancestors 'self'";
function securityHeaders(res: ServerResponse) { res.setHeader('Content-Security-Policy', csp); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Content-Type-Options', 'nosniff'); }
function validType(req: IncomingMessage, path: string) { const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase(); return req.method === 'POST' && path === '/api/dictation' ? true : req.method === 'PUT' && /^\/api\/(?:(?:cards|pages)\/[^/]+\/)?uploads\/[^/]+$/.test(path) ? type === 'application/octet-stream' : type === 'application/json'; }
// Host is an HTTP authority, not a forwarded header. Reject ambiguous authorities before
// selecting an authentication realm, including duplicate Host fields collapsed by Node.
function requestHost(req: IncomingMessage): string | null {
  if (req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'host').length !== 1) return null;
  const raw = req.headers.host;
  if (!raw || !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/i.test(raw)) return null;
  const host = raw.replace(/:[0-9]{1,5}$/, '').replace(/\.$/, '').toLowerCase();
  return host && !host.includes('..') ? host : null;
}
const isImagePath = (path: string) => /\.(?:png|jpe?g|gif|webp)$/i.test(path);
// Check the original segment before URL parsing can remove dot segments.
// Special object keys are ordinary names in the store's null-prototype maps.
export function validCardTarget(target: string) {
  const segment = /^\/api\/(?:cards|host\/protocol-path)\/([^/?]*)/.exec(target);
  let id: string | null;
  if (segment) {
    try { id = decodeURIComponent(segment[1]); } catch { return false; }
  } else if (target.startsWith('/ws/term?') || target.startsWith('/api/events?')) {
    const url = new URL(target, 'http://localhost');
    id = url.searchParams.get(url.pathname === '/ws/term' ? 'card' : 'conversation');
    if (id === null) return true;
  } else return true;
  return id !== '.' && id !== '..' && id.length <= 255 && !/[/\\\x00]/.test(id);
}
function sessionMatches(board: BoardService, id: string, given: unknown) { const current = board.card(id); const pane = board.pane(id); if (current?.session && typeof given === 'string' && (given !== current.sessionId || (pane && given !== pane.sessionId))) throw new Error('stale session'); }
function destructiveMatches(board: BoardService, id: string, input: Record<string, unknown>) {
  const card = board.card(id);
  if (!card || card.kind !== 'session') return;
  if (card.transport === 'protocol') {
    if (input.sessionId !== card.sessionId) throw new Error('stale session');
    return;
  }
  const pane = board.pane(id);
  if (!card.sessionId && !pane) return;
  if (typeof input.sessionId !== 'string' || typeof input.sessionCreated !== 'string' ||
      input.sessionId !== card.sessionId || input.sessionCreated !== card.sessionCreated ||
      (pane && (pane.sessionId !== input.sessionId || pane.sessionCreated !== input.sessionCreated))) throw new Error('stale session');
  return { sessionId: input.sessionId, sessionCreated: input.sessionCreated };
}
// setTimeout silently turns a delay above 2^31-1 ms (24.8 days) into 1 ms, so a 30-day identity would be closed at once:
// wait in chunks and re-check.
const MAX_TIMER_MS = 2 ** 31 - 1;
export function expiryDelay(exp: number, now = Date.now()) { return Math.min(MAX_TIMER_MS, Math.max(0, exp * 1000 - now)); }
export function expiryTimer(exp: number, close: () => void) {
  if (!Number.isFinite(exp)) return undefined;
  const handle: { timer?: NodeJS.Timeout } = {};
  const arm = () => { handle.timer = setTimeout(() => { if (exp * 1000 - Date.now() <= 0) close(); else arm(); }, expiryDelay(exp)); handle.timer.unref(); };
  arm();
  return handle;
}
function sendUpgradeError(socket: import('node:stream').Duplex, status: number) { socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nContent-Type: application/json\r\nContent-Security-Policy: ${csp}\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n${JSON.stringify({ error: status === 401 ? 'unauthorized' : 'forbidden' })}`); }
// The board publishes after every pass (about every second while a page listens). Between real changes a pass only moves
// the moments a working session was last seen (activityAt, since, workedAt) and the clock (now): those ride along with
// the next real change, or go out on their own at most every STAMPS_MS, so a page does not read and draw the whole board
// every second for times it shows in minutes.
export const STAMPS_MS = 15000;
export const stateChangeKey = (state: State) => JSON.stringify({ ...state, now: undefined, cards: state.cards.map(card => ({ ...card, activityAt: undefined, since: undefined, workedAt: undefined, activity: card.activity ? { ...card.activity, job: card.activity.job && { ...card.activity.job, quietMs: undefined } } : undefined })) });
const stampsKey = (state: State) => JSON.stringify(state.cards.map(card => [card.id, card.activityAt, card.since, card.workedAt ?? null, card.activity?.job?.quietMs == null ? null : Math.floor(card.activity.job.quietMs / 30000)]));
export function createHttp(board: BoardService, keySource?: JWTVerifyGetKey, push?: PushService) {
  const auth = new Auth(board.config, keySource);
  const devices = board.config.devices && !board.config.hostMode ? new Devices(board.store, board.config.devices.host) : null;
  const deviceHost = (req: IncomingMessage) => !!devices && requestHost(req) === board.config.devices!.host.replace(/:[0-9]{1,5}$/, '').replace(/\.$/, '').toLowerCase();
  const accessHost = board.config.auth.publicOrigin || board.config.publicUrl;
  const allowedHost = (req: IncomingMessage) => {
    const host = requestHost(req);
    if (!host) return false;
    if (!devices || board.config.auth.mode !== 'cloudflare-access') return true;
    // Every hostname Cloudflare Access fronts (the primary may be served under several), the device host, nothing else.
    const listed = (board.config.auth.accessHosts || []).map(item => item.replace(/\.$/, '').toLowerCase());
    return host === board.config.devices!.host.replace(/:[0-9]{1,5}$/, '').replace(/\.$/, '').toLowerCase() || host === new URL(accessHost!).hostname.toLowerCase() || listed.includes(host);
  };
  const deviceStreams = new Map<ServerResponse, string>();
  const deviceSockets = new Map<WebSocket, string>();
  const closeDevice = (id: string) => {
    for (const [res, deviceId] of deviceStreams) if (deviceId === id) { res.end(); res.destroy(); deviceStreams.delete(res); }
    for (const [ws, deviceId] of deviceSockets) if (deviceId === id) { ws.close(1008, 'revoked'); ws.terminate(); deviceSockets.delete(ws); }
  };
  const hosts = new Hosts(board);
  board.hosts = hosts;
  const conversation = new ConversationService(board);
  const refreshCodexPlugins = () => {
    if (board.config.agents.codex?.process === 'codex') void homes(board.config.agents.codex.homesGlob).then(paths => {
      const stored = Object.values(board.store.cards).filter(card => !card.deletedAt && card.agent === 'codex').map(card => card.resumeHome).filter((path): path is string => !!path);
      for (const path of new Set([...paths, ...stored])) primeCodexPlugins(path, true);
    });
  };
  refreshCodexPlugins();
  const pluginsTimer = setInterval(refreshCodexPlugins, 60_000); pluginsTimer.unref();
  const parity = new ConversationParity(board);
  const namer = new AutoNamer(board);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const clients = new Map<ServerResponse, { stable: string; stamps: string; sentAt: number; timer?: { timer?: NodeJS.Timeout }; only?: boolean; cleanup?: () => void }>();
  let opening = 0;
  const terminals = new Map<import('ws').WebSocket, string>();
  const uploadsRoot = () => join(dirname(board.store.path), 'uploads');
  const fileAttachments = async (cardId: string, eventId: string, files: unknown) => {
    if (!Array.isArray(files)) return [];
    const root = await realpath(uploadsRoot()).catch(() => '');
    return Promise.all(files.map(async (path: unknown, index: number) => {
      const file = typeof path === 'string' ? await realpath(path).catch(() => '') : '';
      const available = !!root && !!file && file.startsWith(root + '/') && !!(await stat(file).catch(() => null))?.isFile();
      const name = typeof path === 'string' ? basename(path).replace(/^[0-9a-f-]{36}-/i, '').slice(0, 160) : 'file';
      const kind = /\.(?:png|jpe?g|gif|webp)$/i.test(name) ? 'image' : 'file';
      const url = `/api/cards/${encodeURIComponent(cardId)}/attachments/${encodeURIComponent(`${cardId}~${eventId}`)}/${index}`;
      return { kind, name, ...(available ? { url, ...(kind === 'image' ? { thumbUrl: url } : {}) } : {}), available };
    }));
  };
  const uploads = new Uploads(uploadsRoot, () => board.now());
  const accounts = new AccountsReader(board.config);
  const dictation = new Dictation(board.config.dictation, board.store.path, () => board.now());
  const terminalOpens = join(dirname(board.store.path), 'terminal-opens.jsonl');
  const terminalCount = async () => {
    try { const cutoff = board.now().getTime() - 7 * 86400000; return (await readFile(terminalOpens, 'utf8')).split('\n').filter(line => { try { return Date.parse(JSON.parse(line).at) >= cutoff; } catch { return false; } }).length; }
    catch { return 0; }
  };
  const pendingUploads = new Map<string, { cardId: string; sessionId: string; path: string; at: number; composed: boolean; content?: string }>();
  const pendingPageUploads = new Map<string, { questionId: string; path: string; at: number }>();
  // files for a session not started yet (a new chat's first message), kept for that owner's POST /api/sessions
  const pendingNewUploads = new Map<string, { owner: string; path: string; at: number }>();
  const server = createServer(async (req, res) => {
    const start = Date.now(); let path = '/'; let emailHash = '-';
    const dictationMeasured: { bytes: number; seconds: number; facts?: import('./dictation.js').Facts } = { bytes: 0, seconds: 0 };
    securityHeaders(res);
    res.on('finish', () => {
      const ms = Date.now() - start;
      console.log(`${req.method} ${path} ${res.statusCode} ${ms}ms ${emailHash}`);
      if (req.method === 'POST' && path === '/api/dictation') dictation.record({ at: board.now().toISOString(), seconds: dictationMeasured.seconds, bytes: dictationMeasured.bytes, ms, ok: res.statusCode === 200, status: res.statusCode, ...dictationMeasured.facts });
    });
    try {
      path = new URL(req.url || '/', 'http://localhost').pathname;
      if (!allowedHost(req)) { json(res, 401, { error: 'unauthorized' }); return; }
      const unsafe = req.method !== 'GET' && req.method !== 'HEAD';
      const forbidden = unsafe && (!originAllowed(req) || !validType(req, path));
      const onDeviceHost = deviceHost(req);
      if (onDeviceHost && req.method === 'POST' && path === '/api/devices/claim') {
        if (forbidden) { json(res, 403, { error: 'forbidden' }); return; }
        if (!devices!.limit(req)) { json(res, 429, { error: 'rate limited' }); return; }
        const claimed = await devices!.claim(JSON.parse((await body(req)).toString()));
        if (!claimed) { json(res, 400, { error: 'invalid code' }); return; }
        res.setHeader('Set-Cookie', `forge_device=${claimed.token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=34560000`);
        json(res, 200, { deviceId: claimed.deviceId }); return;
      }
      const device = onDeviceHost ? devices!.authenticate(req) : null;
      const identity = onDeviceHost ? device ? { email: board.config.auth.allowEmails?.[0] || 'device', owner: board.config.auth.allowEmails?.[0] || 'device', exp: Date.parse(device.createdAt) / 1000 + 400 * 86400 } : null : await auth.identity(req);
      if (!identity) { json(res, onDeviceHost ? 401 : forbidden ? 403 : 401, { error: onDeviceHost ? 'unauthorized' : forbidden ? 'forbidden' : 'unauthorized' }); return; }
      emailHash = createHash('sha256').update(identity.email).digest('hex').slice(0, 10);
      if (forbidden) { json(res, 403, { error: 'forbidden' }); return; }
      if (!validCardTarget(req.url || '/')) { json(res, 400, { error: 'invalid card id' }); return; }
      if (onDeviceHost && req.method === 'PUT' && path === '/api/devices/me/apns') {
        if (!await devices!.apns(device!, JSON.parse((await body(req)).toString()))) { json(res, 400, { error: 'invalid APNs token' }); return; }
        res.writeHead(204); res.end(); return;
      }
      if (!onDeviceHost && devices && req.method === 'POST' && path === '/api/devices/pair') {
        if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        json(res, 200, await devices.pair()); return;
      }
      if (!onDeviceHost && devices && req.method === 'GET' && path === '/api/devices') { if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; } json(res, 200, { devices: devices.list() }); return; }
      const revoked = devices && req.method === 'DELETE' && path.match(/^\/api\/devices\/([a-f0-9-]{36})$/);
      if (revoked) {
        if (onDeviceHost && device?.id !== revoked[1]) { json(res, 403, { error: 'forbidden' }); return; }
        if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        if (!await devices!.revoke(revoked[1])) { json(res, 404, { error: 'not found' }); return; }
        closeDevice(revoked[1]); res.writeHead(204); res.end(); return;
      }
      const sendStatus = req.method === 'GET' && path.match(/^\/api\/cards\/([^/]+)\/sends\/([^/]+)$/);
      if (sendStatus && identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
      if (board.config.hostMode) {
        const prep = path.match(/^\/api\/host\/prepare\/([\w-]+)$/);
        const rollback = path.match(/^\/api\/host\/rollback\/([\w-]+)$/);
        const commit = path.match(/^\/api\/host\/commit\/([\w-]+)$/);
        const protocolPath = path.match(/^\/api\/host\/protocol-path\/([\w-]+)$/);
        const abortImport = path.match(/^\/api\/host\/abort-import\/([\w-]+)$/);
        const threadRead = path.match(/^\/api\/host\/thread-read\/([\w-]+)$/);
        const importPath = path.match(/^\/api\/host\/import-path\/([a-f0-9-]{36})$/);
        const started = path.match(/^\/api\/host\/started\/([\w-]+)$/);
        if (req.method === 'POST' && prep) { json(res, 200, await prepareMove(board, prep[1])); return; }
        if (req.method === 'POST' && rollback) { await rollbackMove(board, JSON.parse((await body(req, 512 * 1024)).toString())); json(res, 200, { ok: true }); return; }
        if (req.method === 'POST' && commit) { const input = JSON.parse((await body(req)).toString()); json(res, 200, await commitMove(board, commit[1], input.to, input.id)); return; }
        if (req.method === 'GET' && protocolPath) { if (board.store.cards[protocolPath[1]]) throw new Error('session exists'); json(res, 200, { path: protocolDir(board.store, protocolPath[1]) }); return; }
        if (req.method === 'POST' && abortImport) { await abortImportedMove(board, abortImport[1]); json(res, 200, { ok: true }); return; }
        if (req.method === 'POST' && threadRead) { const input = JSON.parse((await body(req)).toString()); json(res, 200, await conversationRead(board, threadRead[1], input.maxBytes, { last: input.last, since: input.since })); return; }
        if (req.method === 'POST' && started) { json(res, 200, await board.patch(started[1], JSON.parse((await body(req)).toString()))); return; }
        if (req.method === 'POST' && path === '/api/host/thread-action') { const input = JSON.parse((await body(req)).toString()); json(res, 200, await forgeThreadRequest(board, input.action, input.args, undefined, undefined, input.source)); return; }
        if (req.method === 'GET' && importPath) { const dir = join(dirname(board.store.path), 'host-uploads'); const name = new URL(req.url || '/', 'http://localhost').searchParams.get('name') || 'file'; if (!/^[\w. -]{1,160}$/.test(name) || name.includes('..')) throw new Error('invalid name'); await mkdir(dir, { recursive: true, mode: 0o700 }); json(res, 200, { path: join(dir, `${importPath[1]}-${name}`) }); return; }
        if (req.method === 'POST' && path === '/api/host/create-session') {
          const input = JSON.parse((await body(req)).toString());
          if (!Array.isArray(input.files) || input.files.length > 20 || input.files.some((file: unknown) => typeof file !== 'string' || !file.startsWith(join(dirname(board.store.path), 'host-uploads') + '/'))) throw new Error('invalid files');
          json(res, 201, await createSessionPromptly(board, input.input, input.files)); return;
        }
        if (req.method === 'POST' && path === '/api/host/prepare-paths') {
          const input = JSON.parse((await body(req)).toString());
          if (![input.cwd, input.home, input.nativeFile].every((item: unknown) => typeof item === 'string' && item.startsWith('/')) || !input.cwd.startsWith(input.home.slice(0, input.home.lastIndexOf('/')) + '/') || !input.nativeFile.startsWith(input.home + '/')) throw new Error('invalid path');
          await mkdir(dirname(input.cwd), { recursive: true }); await mkdir(dirname(input.nativeFile), { recursive: true });
          if (input.protocolDir) { if (!String(input.protocolDir).startsWith(dirname(board.store.path) + '/protocol/')) throw new Error('invalid path'); await mkdir(dirname(input.protocolDir), { recursive: true }); }
          json(res, 200, { ok: true }); return;
        }
        if (req.method === 'POST' && path === '/api/host/import') { json(res, 201, await importMove(board, JSON.parse((await body(req, 512 * 1024)).toString()))); return; }
      }
      if (!board.config.hostMode) {
        const move = path.match(/^\/api\/cards\/([^/]+)\/move$/);
        const moveAll = path.match(/^\/api\/hosts\/([^/]+)\/move-all$/);
        if (req.method === 'POST' && move) {
          if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
          const id = decodeURIComponent(move[1]), input = JSON.parse((await body(req)).toString());
          if (board.store.cards[id]?.deletedAt) await board.waitForRestore(id);
          if (input.host !== undefined) { json(res, 200, await hosts.move(id, input.host)); return; }
          const remote = hosts.cardHost(id);
          if (remote) { json(res, 200, await hosts.call(remote, 'POST', path, input)); return; }
          const expected = input.to === 'archived' ? destructiveMatches(board, id, input) : undefined;
          json(res, 200, await board.move(id, input.to, input.before, expected)); return;
        }
        if (req.method === 'POST' && moveAll) {
          if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
          const input = JSON.parse((await body(req)).toString());
          const source = decodeURIComponent(moveAll[1]);
          if (source !== 'local') hosts.host(source);
          const read = async () => {
            if (source === 'local') return board.state.cards;
            board.setRemoteState(source, await hosts.call(source, 'GET', '/api/state') as State);
            return board.remoteCards.get(source) || [];
          };
          let cards = await read();
          const results = [];
          for (const listed of cards.filter(card => card.kind === 'session' && !card.movedTo)) {
            const id = listed.id, card = cards.find(item => item.id === id) || listed;
            // An archived thread stays where it is; moving it would reopen and start it on the other host.
            if (threadState(board, card) === 'archived') { results.push({ id, ok: false, skipped: true, error: 'archived' }); continue; }
            if (card.activity.state !== 'none') { results.push({ id, ok: false, error: 'agent working' }); continue; }
            try { results.push({ id, ok: true, result: await hosts.move(id, input.to) }); }
            catch (error) { results.push({ id, ok: false, error: error instanceof Error ? error.message : 'move failed' }); }
            // A move takes seconds: what the owner archived meanwhile stays too.
            cards = await read().catch(() => cards);
          }
          json(res, 200, { results }); return;
        }
      }
      if (!board.config.hostMode) {
        if (identity.owner.startsWith('service:') && /^\/api\/cards\/[^/]+\/(restore|unread)$/.test(path)) { json(res, 403, { error: 'forbidden' }); return; }
        const remoteEvent = path === '/api/events' ? new URL(req.url || '/', 'http://localhost').searchParams.get('conversation') : null;
        const remoteCard = /^\/api\/cards\/([^/]+)/.exec(path)?.[1];
        const remoteId = remoteCard ? decodeURIComponent(remoteCard) : remoteEvent;
        const remoteHost = remoteId ? hosts.cardHost(remoteId) : undefined;
        if (remoteHost) { if (identity.owner.startsWith('service:') && /\/attachments\//.test(path)) { json(res, 403, { error: 'forbidden' }); return; } await hosts.proxy(remoteHost, req, res); return; }
        const remoteQuestion = /^\/api\/questions\/([^/]+)\/(?:answer|undo|options|dismiss|reopen|facts)$/.exec(path)?.[1];
        const questionHost = remoteQuestion ? hosts.questionHost(decodeURIComponent(remoteQuestion)) : undefined;
        if (questionHost) { await hosts.proxy(questionHost, req, res); return; }
        const remotePage = /^\/(?:api\/)?pages\/([^/]+)/.exec(path)?.[1];
        const pageHost = remotePage ? hosts.pageHost(decodeURIComponent(remotePage)) : undefined;
        if (pageHost) { await hosts.proxy(pageHost, req, res); return; }
      }
      if (req.method === 'GET' && path === '/api/me') { json(res, 200, { email: identity.email }); return; }
      if (req.method === 'GET' && path === '/api/deleted') {
        if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        json(res, 200, { items: await board.deletedCards() }); return;
      }
      if (req.method === 'GET' && path === '/api/state') { void board.freshenOutside(); json(res, 200, board.publicState()); return; }
      if (req.method === 'GET' && path === '/api/hosts') { json(res, 200, { hosts: hosts.list(), default: board.store.lastHost === 'local' || board.config.hosts?.some(host => host.id === board.store.lastHost) ? board.store.lastHost : 'local' }); return; }
      if (req.method === 'GET' && path === '/api/next') { json(res, 200, board.next(new URL(req.url || '/', 'http://localhost').searchParams.get('after'))); return; }
      if (req.method === 'GET' && path === '/api/audit') { json(res, 200, board.auditSummary()); return; }
      if (req.method === 'GET' && path === '/api/accounts') { json(res, 200, await accounts.read()); return; }
      if (req.method === 'GET' && path === '/api/health') { const audit = board.auditSummary(); json(res, 200, { state: { checkedAt: audit.checkedAt, mismatches24h: audit.counted24h }, terminal: { opens7d: await terminalCount() }, dictation: await dictation.health(), stuck: await board.stuckHealth() }); return; }
      if (req.method === 'POST' && path === '/api/dictation') {
        if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        const result = await dictation.transcribe(req, dictationMeasured);
        json(res, result.status, result.body); return;
      }
      // Iteración 16: a folder's sort mode (owner state, like pins)
      const listMode = path.match(/^\/api\/lists\/([^/]+)\/mode$/);
      if (listMode && req.method === 'POST') {
        if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        const input = JSON.parse((await body(req)).toString() || '{}');
        json(res, 200, await board.setListMode(decodeURIComponent(listMode[1]), input?.mode, input?.shown)); return;
      }
      if (req.method === 'POST' && path === '/api/metrics/terminal-open') {
        const input = JSON.parse((await body(req)).toString());
        if (typeof input?.cardId !== 'string') throw new Error('cardId required');
        if (board.card(input.cardId)) {
          const now = board.now().toISOString();
          try {
            const info = await stat(terminalOpens).catch(() => null);
            if (info && info.size > 128 * 1024) {
              const recent = (await readFile(terminalOpens, 'utf8')).split('\n').filter(line => { try { return Date.parse(JSON.parse(line).at) >= board.now().getTime() - 7 * 86400000; } catch { return false; } }).slice(-2000);
              await writeFile(terminalOpens, recent.join('\n') + '\n', { mode: 0o600 });
            }
            await appendFile(terminalOpens, JSON.stringify({ at: now, card: input.cardId }) + '\n', { mode: 0o600 });
          } catch { /* a counter never blocks terminal use */ }
        }
        json(res, 200, { ok: true }); return;
      }
      if (req.method === 'GET' && path === '/api/events') {
        if (device) { deviceStreams.set(res, device.id); res.once('close', () => deviceStreams.delete(res)); }
        const query = new URL(req.url || '/', 'http://localhost').searchParams;
        const cardId = query.get('conversation');
        const watchedTask = query.get('task');
        const only = query.get('only');
        if (only !== null && (only !== 'conversation' || !cardId)) { json(res, 400, { error: 'invalid only' }); return; }
        if (clients.size + opening >= (board.config.maxSseClients || 20)) { json(res, 503, { error: 'unavailable' }); return; }
        if (cardId && identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        // The close listener exists before anything is awaited: a client that leaves while the watch starts must not
        // keep a tail or an SSE slot. Frames produced before the headers are written wait in `queued`.
        let closed = false, streaming = false;
        const queued: string[] = [];
        const write = (frame: string) => { if (closed) return; if (streaming) res.write(frame); else queued.push(frame); };
        res.on('close', () => { closed = true; });
        let unwatch: (() => void) | null = null;
        let unwatchProtocol: (() => void) | null = null;
        opening++;
        try {
          if (cardId && board.card(cardId)?.transport === 'protocol') {
            const page = await conversation.page(cardId).catch(() => ({ events: [] }));
            const agentEvents = await protocolAgentEvents(board.store, cardId);
            write(`event: conversation\ndata: ${JSON.stringify({ cardId, events: [...page.events, ...agentEvents].sort((a, b) => Date.parse(a.at || '') - Date.parse(b.at || '')), resync: true })}\n\n`);
          } else if (cardId) unwatch = await conversation.watch(cardId, (event, value) => write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`), query.get('after'));
        }
        finally { opening--; }
        if (cardId && board.card(cardId)?.transport === 'protocol') {
          const status = await board.protocolQueueStatus(cardId);
          write(`event: conversation-status\ndata: ${JSON.stringify(protocolConversationStatus(board, cardId, status))}\n\n`);
          const initialTasks = await protocolTasks(board.store, cardId);
          const agentIds = new Map(initialTasks.tasks.filter(task => task.kind === 'agent' && task.childId).map(task => [task.childId!, task.id]));
          write(`event: conversation-tasks\ndata: ${JSON.stringify(initialTasks)}\n\n`);
          let taskAfter: string | null = null, lastTaskStatus = '';
          if (watchedTask) try { const detail = await protocolTask(board.store, cardId, watchedTask, null, null); taskAfter = detail.after; lastTaskStatus = detail.status; write(`event: conversation-task\ndata: ${JSON.stringify(detail)}\n\n`); } catch { /* task may have been removed */ }
          let taskStable = JSON.stringify({ running: initialTasks.running, tasks: initialTasks.tasks.map(task => ({ ...task, elapsedMs: undefined })) });
          let taskTimer: NodeJS.Timeout | undefined;
          const refreshTasks = async () => {
            if (closed) return;
            const tasks = await protocolTasks(board.store, cardId);
            const stable = JSON.stringify({ running: tasks.running, tasks: tasks.tasks.map(task => ({ ...task, elapsedMs: undefined })) });
            if (stable !== taskStable) { taskStable = stable; write(`event: conversation-tasks\ndata: ${JSON.stringify(tasks)}\n\n`); }
            if (tasks.running && !taskTimer) taskTimer = setInterval(() => void refreshTasks().catch(() => {}), 2000);
            if (!tasks.running && taskTimer) { clearInterval(taskTimer); taskTimer = undefined; }
            if (watchedTask) try { const detail = await protocolTask(board.store, cardId, watchedTask, taskAfter, null); if (detail.after !== taskAfter || detail.status !== lastTaskStatus) { taskAfter = detail.after; lastTaskStatus = detail.status; write(`event: conversation-task\ndata: ${JSON.stringify(detail)}\n\n`); } } catch { /* task may have been removed */ }
          };
          if (initialTasks.running) taskTimer = setInterval(() => void refreshTasks().catch(() => {}), 2000);
          const pending = new Map<string, { seq: number; k: string; append: string }>();
          let deltaTimer: NodeJS.Timeout | undefined;
          const flush = () => {
            if (deltaTimer) clearTimeout(deltaTimer);
            deltaTimer = undefined;
            for (const [eventId, item] of [...pending].sort((a, b) => a[1].seq - b[1].seq)) write(`event: conversation-delta\ndata: ${JSON.stringify({ eventId, seq: item.seq, k: item.k, append: item.append })}\n\n`);
            pending.clear();
          };
          for (const [eventId, append] of Object.entries(status?.partials || {})) write(`event: conversation-delta\ndata: ${JSON.stringify({ eventId, seq: status?.seq || 0, k: status?.partialKinds?.[eventId] || 'text', append })}\n\n`);
          // An asleep or stopped thread has no worker socket yet: the page above is already sent, and the stream
          // keeps trying to subscribe so a wake (the owner's next message) streams live into the same view.
          let lastSeq = status?.seq || 0, retry: NodeJS.Timeout | undefined, stopSubscription: (() => void) | null = null;
          const sendStatus = async () => {
            try {
              const current = await board.protocolQueueStatus(cardId);
              write(`event: conversation-status\ndata: ${JSON.stringify(protocolConversationStatus(board, cardId, current))}\n\n`);
              return current;
            } catch { console.error('protocol queue recovery failed'); return null; }
          };
          const onProtocolEvent = (event: ProtocolEvent) => {
            if (typeof event.seq === 'number' && event.seq > lastSeq) lastSeq = event.seq;
            if (event.type === 'delta') {
              const eventId = String(event.eventId), prior = pending.get(eventId);
              if (prior) { prior.append += String(event.append || ''); prior.seq = event.seq; }
              else pending.set(eventId, { seq: event.seq, k: String(event.k), append: String(event.append || '') });
              deltaTimer ||= setTimeout(flush, 40);
            } else if (event.type === 'user') { flush(); void fileAttachments(cardId, `user:${event.seq}`, event.files).then(attachments => write(`event: conversation\ndata: ${JSON.stringify({ cardId, events: [{ id: `user:${event.seq}`, k: 'user', text: event.text, at: event.at, ...(event.images ? { images: event.images } : {}), ...(attachments.length ? { attachments } : {}) }] })}\n\n`)); }
            else if (event.type === 'final') { flush(); write(`event: conversation\ndata: ${JSON.stringify({ cardId, events: [{ id: event.eventId, k: event.k, ...(event.k === 'thinking' ? { text: event.text } : { md: event.md }), at: event.at }] })}\n\n`); }
            else if (event.type === 'item' && event.phase !== 'detail') {
              const item = event.item && typeof event.item === 'object' ? event.item as Record<string, any> : {};
              // These native items already have user, thinking, or text frames. They are not tool steps.
              if (/^(?:userMessage|agentMessage|reasoning)$/i.test(String(item.type || ''))) return;
              if (item.type === 'subAgentActivity') {
                if (event.phase === 'start' && item.kind === 'started' && typeof item.agentThreadId === 'string') {
                  agentIds.set(item.agentThreadId, item.id);
                  const view = { id: item.id, k: 'agent', at: event.at, description: String(item.agentPath || '').split('/').filter(Boolean).at(-1) || 'Agente', subagent: 'agent', status: 'running' };
                  write(`event: conversation\ndata: ${JSON.stringify({ cardId, events: [view] })}\n\n`);
                } else if (event.phase === 'start' && item.kind === 'completed') {
                  const id = agentIds.get(item.agentThreadId);
                  if (id) {
                    const view = { id, k: 'agent', at: event.at, description: String(item.agentPath || '').split('/').filter(Boolean).at(-1) || 'Agente', subagent: 'agent', status: 'done' };
                    write(`event: conversation\ndata: ${JSON.stringify({ cardId, events: [view] })}\n\n`);
                  }
                }
              } else {
              const name = String(item.name || item.type || 'tool'), status = event.phase === 'start' ? 'running' : item.status === 'failed' || item.error ? 'failed' : 'done';
              const view = /filechange/i.test(String(item.type || '')) ? { id: item.id || `item:${event.seq}`, k: 'edit', tool: name, path: String(item.path || ''), file: String(item.path || ''), add: 0, del: 0, hunks: [], status, at: event.at } : { id: item.id || `item:${event.seq}`, k: 'tool', kind: 'other', name, label: name, status, at: event.at };
              write(`event: conversation\ndata: ${JSON.stringify({ cardId, events: [view] })}\n\n`);
              }
            }
            else if (event.type === 'question') write(`event: conversation\ndata: ${JSON.stringify({ cardId, events: [protocolQuestion(event)] })}\n\n`);
            else if (event.type === 'permission') write(`event: conversation\ndata: ${JSON.stringify({ cardId, events: [{ id: String(event.requestId), k: 'tool', kind: 'other', name: 'Permission', label: 'Permission', status: 'running', at: event.at }] })}\n\n`);
            else if (event.type === 'resolved' && event.requestType === 'permission') write(`event: conversation\ndata: ${JSON.stringify({ cardId, events: [{ id: String(event.requestId), k: 'tool', kind: 'other', name: 'Permission', label: 'Permission', status: event.decision === 'deny' ? 'failed' : 'done', at: event.at }] })}\n\n`);
            if (['status', 'queued', 'permission', 'question', 'resolved', 'agent-exit', 'ready'].includes(event.type)) void sendStatus();
            if (['item', 'task-result', 'task-notification', 'task-child', 'final', 'turn-end', 'status', 'agent-exit'].includes(event.type)) void refreshTasks().catch(() => {});
          };
          const resubscribe = () => { if (!closed && !retry) retry = setTimeout(() => { retry = undefined; void subscribe(); }, 1000); };
          let lost = false;
          const subscribe = async () => {
            if (closed) return;
            try {
              const stop = await subscribeProtocol(board.store, cardId, lastSeq, onProtocolEvent, () => { stopSubscription = null; lost = true; resubscribe(); });
              lost = false;
              if (closed) stop(); else stopSubscription = stop;
            } catch {
              // A worker that died says nothing: tell the open page once its end is known.
              if (lost && (await sendStatus())?.stopped) lost = false;
              resubscribe();
            }
          };
          await subscribe();
          unwatchProtocol = () => { if (retry) clearTimeout(retry); retry = undefined; const stop = stopSubscription; stopSubscription = null; stop?.(); };
          res.on('close', () => { if (deltaTimer) clearTimeout(deltaTimer); if (taskTimer) clearInterval(taskTimer); pending.clear(); });
        }
        if (closed || res.destroyed) { unwatch?.(); unwatchProtocol?.(); return; }
        let parityTimer: NodeJS.Timeout | undefined;
        if (device && !board.store.devices.some(item => item.id === device.id)) { json(res, 401, { error: 'unauthorized' }); return; }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const state = board.publicState();
        const timer = expiryTimer(identity.exp, () => res.end());
        const cleanup = () => { closed = true; deviceStreams.delete(res); if (timer) clearTimeout(timer.timer); if (parityTimer) clearInterval(parityTimer); clients.delete(res); unwatch?.(); unwatch = null; unwatchProtocol?.(); unwatchProtocol = null; };
        clients.set(res, only === 'conversation' ? { stable: '', stamps: '', sentAt: 0, timer, only: true, cleanup } : { stable: stateChangeKey(state), stamps: stampsKey(state), sentAt: Date.now(), timer, cleanup });
        res.on('close', cleanup);
        if (only !== 'conversation') res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
        streaming = true;
        for (const frame of queued.splice(0)) res.write(frame);
        if (cardId && board.card(cardId)?.transport !== 'protocol') {
          let lastStatus = '', lastTasks = '', taskAfter: string | null = null, lastTaskStable = '', busy = false;
          // Status and tasks are independent: one failing (no pane yet) never holds back the other. One pass at a time:
          // a tick that finds the previous pass still running is skipped, so a slow source never piles up work.
          const update = async () => {
            if (closed || busy) return;
            busy = true;
            try { await pass(); } finally { busy = false; }
          };
          const pass = async () => {
            try {
              const status = await parity.status(cardId);
              const stable = JSON.stringify({ ...status, observedAt: undefined, working: status.working && { ...status.working, elapsedMs: undefined } });
              if (stable !== lastStatus && !closed) { lastStatus = stable; res.write(`event: conversation-status\ndata: ${JSON.stringify(status)}\n\n`); }
            } catch { /* source can disappear between ticks */ }
            try {
              const tasks = await parity.tasks(cardId);
              const taskStable = JSON.stringify(tasks.tasks.map(task => ({ ...task, elapsedMs: undefined })));
              if (taskStable !== lastTasks && !closed) { lastTasks = taskStable; res.write(`event: conversation-tasks\ndata: ${JSON.stringify(tasks)}\n\n`); }
            } catch { /* source can disappear between ticks */ }
            if (watchedTask) try {
              const detail = await parity.task(cardId, watchedTask, taskAfter, 32768);
              const stable = JSON.stringify({ after: detail.after, status: detail.status, result: 'result' in detail ? detail.result : undefined });
              if ((stable !== lastTaskStable || !taskAfter) && !closed) { taskAfter = detail.after; lastTaskStable = stable; res.write(`event: conversation-task\ndata: ${JSON.stringify(detail)}\n\n`); }
            } catch { /* the task can disappear between ticks */ }
          };
          parityTimer = setInterval(() => void update(), 1000); parityTimer.unref(); void update();
        }
        return;
      }
      if (req.method === 'GET' && path === '/api/options') { json(res, 200, await options(board)); return; }
      if (path === '/api/automations') {
        if (req.method === 'GET') { json(res, 200, await board.automations.list()); return; }
        if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        if (req.method === 'POST') { json(res, 201, await board.automations.create(JSON.parse((await body(req)).toString()))); return; }
      }
      const automationRoute = path.match(/^\/api\/automations\/([a-z0-9-]+)(?:\/(runs|run|pause|resume))?$/);
      if (automationRoute) {
        const [, id, action] = automationRoute;
        if (req.method === 'GET' && !action) { json(res, 200, await board.automations.detail(id)); return; }
        if (req.method === 'GET' && action === 'runs') {
          const before = new URL(req.url || '/', 'http://localhost').searchParams.get('before');
          if (before !== null && (!/^\d+$/.test(before) || Number(before) < 1)) throw new Error('invalid cursor');
          json(res, 200, { runs: board.automations.runs(id, before === null ? undefined : Number(before)) }); return;
        }
        if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        if (req.method === 'PATCH' && !action) { json(res, 200, await board.automations.edit(id, JSON.parse((await body(req)).toString()))); return; }
        if (req.method === 'DELETE' && !action) { await board.automations.remove(id); res.writeHead(204); res.end(); return; }
        if (req.method === 'POST' && action === 'run') { json(res, 200, await board.automations.run(id, 'manual')); return; }
        if (req.method === 'POST' && action === 'pause') { json(res, 200, await board.automations.pause(id)); return; }
        if (req.method === 'POST' && action === 'resume') { json(res, 200, await board.automations.resume(id)); return; }
      }
      if (req.method === 'GET' && path === '/api/push/key') { if (!push || !board.config.push) throw new Error('unavailable'); json(res, 200, { publicKey: push.publicKey() }); return; }
      if (req.method === 'POST' && path === '/api/push/subscribe') { if (!push || !board.config.push) throw new Error('unavailable'); await push.subscribe(identity.owner, JSON.parse((await body(req)).toString())); res.writeHead(204); res.end(); return; }
      if (req.method === 'POST' && path === '/api/push/unsubscribe') { if (!push || !board.config.push) throw new Error('unavailable'); await push.unsubscribeEndpoint(identity.owner, JSON.parse((await body(req)).toString()).endpoint); res.writeHead(204); res.end(); return; }
      if (req.method === 'POST' && path === '/api/push/test') { if (!push || !board.config.push) throw new Error('unavailable'); await push.test(identity.owner); res.writeHead(204); res.end(); return; }
      if (req.method === 'POST' && path === '/api/cards') {
        const input = JSON.parse((await body(req)).toString());
        if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('title required');
        json(res, 201, await board.note(input.title, input.work === undefined ? '' : input.work, input.board)); return;
      }
      if (req.method === 'POST' && path === '/api/sessions') {
        const input = JSON.parse((await body(req)).toString());
        if (identity.owner.startsWith('service:') && input.transport === 'protocol') { json(res, 403, { error: 'forbidden' }); return; }
        const selected = board.config.hostMode ? 'local' : input.host === undefined ? board.store.lastHost === 'local' || board.config.hosts?.some(host => host.id === board.store.lastHost) ? board.store.lastHost : 'local' : input.host;
        if (typeof input.name === 'string') input.name = board.availableName(normalizeSessionName(input.name));
        if (!board.config.hostMode && board.card(normalizeSessionName(String(input.name || '')))) throw new Error('session exists');
        if (input.host !== undefined && selected !== 'local' && board.config.hostMode) throw new Error('invalid host');
        // the first message's files (a new chat's attachments, uploaded on /api/uploads): their paths go with the task
        if (input.uploadIds !== undefined && (!Array.isArray(input.uploadIds) || input.uploadIds.length > 20 || input.uploadIds.some((value: unknown) => typeof value !== 'string') || new Set(input.uploadIds).size !== input.uploadIds.length)) throw new Error('invalid uploadIds');
        const ids: string[] = input.uploadIds || [];
        const files = ids.map(uploadId => {
          const item = pendingNewUploads.get(uploadId);
          if (!item || item.owner !== identity.owner || Date.now() - item.at > 3600000) throw new Error('stale upload');
          return item.path;
        });
        if (selected !== 'local' && !board.config.hostMode) {
          if (typeof selected !== 'string') throw new Error('invalid host');
          const note = input.fromNote === undefined ? null : board.card(String(input.fromNote));
          if (input.fromNote !== undefined && note?.kind !== 'note') throw new Error('invalid source note');
          const remoteInput = { ...input, host: undefined, uploadIds: undefined, fromNote: undefined, task: input.task || (note ? noteBrief(note) : input.task) };
          const remoteFiles = files.length ? await hosts.transferNewFiles(selected, files) : [];
          let card = remoteFiles.length ? await hosts.call(selected, 'POST', '/api/host/create-session', { input: remoteInput, files: remoteFiles }) : await hosts.call(selected, 'POST', '/api/sessions', remoteInput);
          if (note) {
            card = await hosts.call(selected, 'POST', `/api/host/started/${(card as import('./types.js').Card).id}`, { work: note.work, touches: note.touches, requestedBy: note.createdBy || note.requestedBy });
            await board.archiveNote(note.id, (card as import('./types.js').Card).id);
          }
          board.store.lastHost = selected; await board.store.save();
          const remote = card as import('./types.js').Card;
          board.setRemoteCards(selected, [...(board.remoteCards.get(selected) || []).filter(item => item.id !== remote.id), remote]);
          for (const uploadId of ids) pendingNewUploads.delete(uploadId);
          json(res, 201, { ...remote, host: selected }); return;
        }
        const card = await createSessionPromptly(board, input, files);
        if (!board.config.hostMode) { board.store.lastHost = 'local'; await board.store.save(); }
        for (const uploadId of ids) pendingNewUploads.delete(uploadId);
        json(res, 201, card); return;
      }
      // A file for a session that does not exist yet (docs/ref-api.md §6): the same three steps as a card's uploads,
      // bound to the owner instead of a pane; finish only saves it, and its id goes with POST /api/sessions.
      const newUpload = path.match(/^\/api\/uploads(?:\/([\w-]+)(\/finish)?)?$/);
      if (newUpload) {
        const uploadId = newUpload[1], owner = `new:${identity.owner}`;
        if (req.method === 'POST' && !uploadId) {
          const input = JSON.parse((await body(req)).toString());
          const day = board.now().toISOString().slice(0, 10).replace(/-/g, '');
          json(res, 201, await uploads.start({ cardId: owner, sessionId: owner, name: input?.name, size: input?.size, composeOnly: true }, day)); return;
        }
        if (req.method === 'PUT' && uploadId && !newUpload[2]) { await uploads.write(uploadId, owner, new URL(req.url || '/', 'http://localhost').searchParams.get('offset'), req); json(res, 200, { ok: true }); return; }
        if (req.method === 'DELETE' && uploadId && !newUpload[2]) { await uploads.cancel(uploadId, owner); if (pendingNewUploads.get(uploadId)?.owner === identity.owner) pendingNewUploads.delete(uploadId); res.writeHead(204); res.end(); return; }
        if (req.method === 'POST' && uploadId && newUpload[2]) {
          const day = board.now().toISOString().slice(0, 10).replace(/-/g, '');
          const { file } = await uploads.finish(uploadId, owner, owner, join(uploadsRoot(), day));
          pendingNewUploads.set(uploadId, { owner: identity.owner, path: file, at: Date.now() });
          for (const [key, item] of pendingNewUploads) if (Date.now() - item.at > 3600000) pendingNewUploads.delete(key);
          json(res, 200, { path: file, uploadId }); return;
        }
        json(res, 404, { error: 'not found' }); return;
      }
      const page = path.match(/^\/pages\/([\w-]+)$/);
      if (req.method === 'GET' && page) {
        const served = await board.servedPage(page[1]);
        // Agent-supplied HTML runs sandboxed in an opaque origin (never allow-same-origin): it cannot read the board or call
        // its API. It answers by postMessage to the board, which posts /api/pages/:id/answers itself (docs/ref-api.md §4).
        res.setHeader('Content-Security-Policy', pageCsp);
        res.setHeader('X-Forja-Page-State', served.state);
        res.removeHeader('X-Frame-Options');
        res.writeHead(served.status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(served.content); return;
      }
      const pageAnswer = path.match(/^\/api\/pages\/([\w-]+)\/answers$/);
      const pageDetail = path.match(/^\/api\/pages\/([\w-]+)$/);
      if (req.method === 'GET' && pageDetail) {
        await board.page(pageDetail[1]);
        const info = board.pageAnswers(pageDetail[1]);
        const q = board.store.questions[info.questionId];
        if (!q?.storedPage) throw new Error('page not found');
        json(res, 200, { ...info, label: q?.label || null, text: q?.text || '', pageUrl: `/pages/${q?.pageId || info.questionId}`, drafts: !!q?.pageDrafts }); return;
      }
      const pageDraft = path.match(/^\/api\/pages\/([\w-]+)\/draft$/);
      const savedPageAnswers = path.match(/^\/api\/pages\/([\w-]+)\/saved-answers$/);
      if (req.method === 'GET' && savedPageAnswers) { json(res, 200, board.savedPageAnswers(savedPageAnswers[1])); return; }
      if (req.method === 'POST' && pageDraft) { await board.draftPage(pageDraft[1], JSON.parse((await body(req, 512 * 1024)).toString()).text); json(res, 200, { ok: true }); return; }
      if (req.method === 'POST' && pageAnswer) {
        // the page's own answer first; then any cards it carries for other sessions' questions (docs/ref-api.md §4)
        const input = JSON.parse((await body(req, 512 * 1024)).toString());
        let delivered: string | undefined;
        if (input.uploads !== undefined) {
          if (!Array.isArray(input.uploads) || input.uploads.length > 20) throw new Error('invalid uploads: expected at most 20 files');
          const seen = new Set<string>();
          const lines = input.uploads.map((entry: unknown) => {
            if (!entry || typeof entry !== 'object' || typeof (entry as { uploadId?: unknown }).uploadId !== 'string') throw new Error('invalid uploads: uploadId required');
            const { uploadId, label } = entry as { uploadId: string; label?: unknown };
            if (seen.has(uploadId)) throw new Error('invalid uploads: duplicate uploadId');
            seen.add(uploadId);
            if (label !== undefined && (typeof label !== 'string' || label.length > 120 || /[\u0000-\u001f\u007f-\u009f]/u.test(label))) throw new Error('invalid uploads: label must be at most 120 characters without control characters');
            const item = pendingPageUploads.get(uploadId);
            if (!item || item.questionId !== pageAnswer[1] || Date.now() - item.at > 3600000) throw new Error('invalid uploads: unknown, unfinished, used or wrong-page uploadId');
            return `- ${label ? `${label}: ` : ''}${item.path}`;
          });
          if (lines.length && typeof input.text === 'string') delivered = `${input.text.trim()}\n\nAdjuntos:\n${lines.join('\n')}`;
        }
        await board.answerPage(pageAnswer[1], input.text, delivered);
        if (input.uploads) for (const { uploadId } of input.uploads as { uploadId: string }[]) pendingPageUploads.delete(uploadId);
        if (input.routes === undefined) { json(res, 200, { ok: true }); return; }
        const routed = await board.routePageAnswers(input.routes);
        await board.recordRouted(pageAnswer[1], routed);
        json(res, 200, { ok: true, routed }); return;
      }
      const pageUpload = path.match(/^\/api\/pages\/([\w-]+)\/uploads(?:\/([\w-]+)(\/finish)?)?$/);
      if (pageUpload) {
        const questionId = pageUpload[1], uploadId = pageUpload[2], owner = `page:${questionId}`;
        if (req.method === 'POST' && !uploadId) {
          board.openStoredPage(questionId);
          const input = JSON.parse((await body(req)).toString());
          board.openStoredPage(questionId);
          const day = board.now().toISOString().slice(0, 10).replace(/-/g, '');
          const started = await uploads.start({ cardId: owner, sessionId: owner, name: input?.name, size: input?.size, composeOnly: true }, day);
          try { board.openStoredPage(questionId); }
          catch (error) { await uploads.cancel(started.uploadId, owner); throw error; }
          json(res, 201, started); return;
        }
        if (req.method === 'PUT' && uploadId && !pageUpload[3]) { await uploads.write(uploadId, owner, new URL(req.url || '/', 'http://localhost').searchParams.get('offset'), req); json(res, 200, { ok: true }); return; }
        if (req.method === 'DELETE' && uploadId && !pageUpload[3]) { await uploads.cancel(uploadId, owner); res.writeHead(204); res.end(); return; }
        if (req.method === 'POST' && uploadId && pageUpload[3]) {
          try { board.openStoredPage(questionId); }
          catch (error) { await uploads.cancel(uploadId, owner); throw error; }
          const day = board.now().toISOString().slice(0, 10).replace(/-/g, '');
          const { file } = await uploads.finish(uploadId, owner, owner, join(uploadsRoot(), day));
          try { board.openStoredPage(questionId); }
          catch (error) { await unlink(file).catch(() => {}); throw error; }
          pendingPageUploads.set(uploadId, { questionId, path: file, at: Date.now() });
          for (const [key, item] of pendingPageUploads) if (Date.now() - item.at > 3600000) pendingPageUploads.delete(key);
          json(res, 200, { path: file, uploadId }); return;
        }
        json(res, 404, { error: 'not found' }); return;
      }
      const dismissQuestion = path.match(/^\/api\/questions\/([\w:-]+)\/dismiss$/);
      if (req.method === 'POST' && dismissQuestion) { if (identity.owner.startsWith('service:') && board.card(board.questionCard(dismissQuestion[1]) || '')?.transport === 'protocol') { json(res, 403, { error: 'forbidden' }); return; } await board.closeQuestion(dismissQuestion[1], 'dismissed', identity.owner.startsWith('service:') ? 'outside' : 'owner'); json(res, 200, { ok: true }); return; }
      const reopenQuestion = path.match(/^\/api\/questions\/([\w:-]+)\/reopen$/);
      if (req.method === 'POST' && reopenQuestion) { if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; } json(res, 200, await board.reopenQuestion(reopenQuestion[1])); return; }
      if (req.method === 'GET' && path === '/api/questions/closed') { json(res, 200, { items: board.closedWithoutOwner() }); return; }
      const questionFacts = path.match(/^\/api\/questions\/([\w:-]+)\/facts$/);
      if (req.method === 'POST' && questionFacts) {
        if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        json(res, 200, await board.setQuestionFacts(questionFacts[1], JSON.parse((await body(req)).toString() || '{}'), identity.owner)); return;
      }
      if (req.method === 'POST' && path === '/api/inbox/place') {
        if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        const input = JSON.parse((await body(req)).toString() || '{}');
        json(res, 200, await board.placeInbox(input)); return;
      }
      const answerQuestion = path.match(/^\/api\/questions\/([\w:-]+)\/answer$/);
      if (req.method === 'POST' && answerQuestion) {
        if (identity.owner.startsWith('service:') && board.card(board.questionCard(answerQuestion[1]) || '')?.transport === 'protocol') { json(res, 403, { error: 'forbidden' }); return; }
        const input = JSON.parse((await body(req)).toString());
        if (board.store.questions[answerQuestion[1]]?.cardId === null && !board.store.questions[answerQuestion[1]]?.options && input?.optionIds === undefined) {
          await board.answerQuestion(answerQuestion[1], input?.text);
          json(res, 200, { ok: true }); return;
        }
        try { const question = await board.answerCardQuestion(answerQuestion[1], input); json(res, 200, { ok: true, pendingAnswer: question.pendingAnswer, question }); }
        catch (error) { if (error instanceof Error && error.message === 'session not running') { json(res, 409, { error: 'session not running' }); return; } throw error; }
        return;
      }
      const undoQuestion = path.match(/^\/api\/questions\/([\w:-]+)\/undo$/);
      if (req.method === 'POST' && undoQuestion) { if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; } json(res, 200, { question: await board.undoCardAnswer(undoQuestion[1]) }); return; }
      const questionOptions = path.match(/^\/api\/questions\/([\w:-]+)\/options$/);
      if (req.method === 'POST' && questionOptions) { if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; } const input = JSON.parse((await body(req)).toString()); json(res, 200, { question: await board.setQuestionOptions(questionOptions[1], input, input.optionsBy === 'backfill' ? 'backfill' : 'owner') }); return; }
      const attachment = path.match(/^\/api\/cards\/([^/]+)\/attachments\/([^/]+)\/(\d+)$/);
      if (attachment && req.method === 'GET') {
        if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        const cardId = decodeURIComponent(attachment[1]), addressed = decodeURIComponent(attachment[2]);
        if (!board.card(cardId)) { json(res, 404, { error: 'not found' }); return; }
        if (!addressed.startsWith(`${cardId}~`)) { json(res, 404, { error: 'not found' }); return; }
        const eventId = addressed.slice(cardId.length + 1);
        const protocolPath = eventId.startsWith('user:') ? await protocolUserAttachment(board.store, cardId, eventId, Number(attachment[3])) : null;
        const source: { path?: string; name: string; kind: 'image' | 'file'; data?: string; mediaType?: string } | null = protocolPath ? { path: protocolPath, name: basename(protocolPath), kind: /\.(?:png|jpe?g|gif|webp)$/i.test(protocolPath) ? 'image' : 'file' } : await conversation.attachmentSource(cardId, eventId, Number(attachment[3]));
        if (!source) { json(res, 404, { error: 'not found' }); return; }
        let bytes: Buffer, type: string;
        if (source.path) {
          const root = await realpath(uploadsRoot()).catch(() => '');
          const file = await realpath(source.path).catch(() => '');
          if (!root || !file.startsWith(root + '/') || !(await stat(file).catch(() => null))?.isFile()) { json(res, 404, { error: 'not found' }); return; }
          bytes = await readFile(file);
          type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8' }[extname(file).toLowerCase()] || 'application/octet-stream';
        } else if (source.data && source.data.length <= 28_000_000) {
          bytes = Buffer.from(source.data, 'base64');
          type = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'].includes(source.mediaType || '') ? source.mediaType! : 'application/octet-stream';
        } else { json(res, 404, { error: 'not found' }); return; }
        const name = basename(source.name).replace(/^[0-9a-f-]{36}-/i, '').replace(/[^\w. -]/g, '_').slice(0, 160) || 'attachment';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `inline; filename="${name.replace(/"/g, '_')}"` });
        res.end(bytes); return;
      }
      if (req.method === 'POST' && path === '/api/inbox/dismiss') { await board.dismissExternal(JSON.parse((await body(req)).toString()).ids); json(res, 200, { ok: true }); return; }
      const skillsRoute = path.match(/^\/api\/cards\/([^/]+)\/conversation\/skills$/);
      if (req.method === 'GET' && skillsRoute) {
        const id = decodeURIComponent(skillsRoute[1]);
        if (!board.card(id)) await board.refresh().catch(() => {});
        const card = board.card(id);
        if (!card) { json(res, 404, { error: 'card not found' }); return; }
        if (card.agent !== 'claude' && card.agent !== 'codex') { json(res, 200, { skills: [], commands: [] }); return; }
        const saved = board.store.cards[id];
        const home = board.conversationSource(id)?.home || saved?.resumeHome;
        const cwd = board.pane(id)?.path || saved?.resumeCwd;
        json(res, 200, home && cwd ? await discoverSkills(card.agent, home, cwd) : { skills: [], commands: [] }); return;
      }
      const parityRoute = path.match(/^\/api\/cards\/([^/]+)\/conversation\/(status|tasks|tasks\/[^/]+(?:\/stop)?|control|[^/]+\/expand)$/);
      if (parityRoute) {
        const id = decodeURIComponent(parityRoute[1]);
        const route = parityRoute[2];
        if (req.method === 'POST' && route.startsWith('tasks/') && route.endsWith('/stop')) {
          if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
          if (!board.card(id)) { json(res, 404, { error: 'card not found' }); return; }
          const taskId = decodeURIComponent(route.slice(6, -5));
          const status = board.card(id)?.transport === 'protocol' ? await stopProtocolTask(board.store, id, taskId) : await parity.stopTask(id, taskId);
          json(res, 200, { ok: true, status }); return;
        }
        if (board.card(id)?.transport === 'protocol') {
          if (req.method === 'GET' && route === 'status') { json(res, 200, protocolConversationStatus(board, id, await board.protocolQueueStatus(id))); return; }
          if (req.method === 'GET' && route === 'tasks') { json(res, 200, await protocolTasks(board.store, id, Number(new URL(req.url || '/', 'http://localhost').searchParams.get('page') || 0))); return; }
          if (req.method === 'GET' && route.startsWith('tasks/')) {
            const query = new URL(req.url || '/', 'http://localhost').searchParams;
            json(res, 200, await protocolTask(board.store, id, decodeURIComponent(route.slice(6)), query.get('after'), query.get('before'), Number(query.get('limitEvents') ?? 60))); return;
          }
          if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
          if (req.method === 'POST' && route === 'control') {
            const input = JSON.parse((await body(req)).toString());
            if (input.op === 'permissionMode') { json(res, 200, await board.changePermissionMode(id, input.value)); return; }
            if (input.op === 'model' || input.op === 'effort') {
              const current = board.card(id)!;
              const selected = await board.switchHarness(id, current.agent, input.op === 'model' ? input.value : undefined, undefined, input.op === 'effort' ? input.value : undefined);
              json(res, 200, { accepted: true, applied: selected.applied, observed: { model: selected.model, effort: input.op === 'effort' ? input.value : null } }); return;
            }
            const pending = (input.op === 'answer' || input.op === 'permission') ? (await protocolStatus(board.store, id))?.pending : null;
            const requestId = input.requestId || pending?.requestId;
            let answer = input.value;
            if (input.op === 'answer' && /^\d+$/.test(String(answer)) && pending?.params) {
              const params = pending.params as Record<string, any>, question = (params.input?.questions || params.questions || [])[0];
              answer = question?.options?.[Number(answer)]?.label || answer;
            }
            const command = input.op === 'model' ? { cmd: 'setModel', model: input.value } : input.op === 'effort' ? { cmd: 'setEffort', effort: input.value } : input.op === 'interrupt' ? { cmd: 'interrupt' } : input.op === 'answer' ? { cmd: 'answer', requestId, answers: answer } : input.op === 'permission' ? { cmd: input.value === 'yes' ? 'approve' : 'deny', requestId } : null;
            if (!command) throw new Error('invalid control');
            const result = await protocolRequest(board.store, id, command);
            if (input.op === 'interrupt' && input.sendNow !== true) await board.recordStopped(id);
            json(res, 200, { ...result, accepted: true }); return;
          }
        }
        if (identity.owner.startsWith('service:')) { json(res, 403, { error: 'forbidden' }); return; }
        if (req.method === 'GET' && route === 'status') {
          const status = await parity.status(id).catch(error => {
            if (board.card(id)?.heldCount) return protocolConversationStatus(board, id, null);
            throw error;
          });
          json(res, 200, status); return;
        }
        if (req.method === 'GET' && route === 'tasks') { json(res, 200, await parity.tasks(id, Number(new URL(req.url || '/', 'http://localhost').searchParams.get('page') || 0))); return; }
        if (req.method === 'GET' && route.startsWith('tasks/')) {
          const query = new URL(req.url || '/', 'http://localhost').searchParams;
          json(res, 200, await parity.task(id, decodeURIComponent(route.slice(6)), query.get('after'), Number(query.get('limitBytes') ?? 32768), query.get('before'), Number(query.get('limitEvents') ?? 60))); return;
        }
        if (req.method === 'GET' && route.endsWith('/expand')) { json(res, 200, await parity.expand(id, decodeURIComponent(route.slice(0, -7)))); return; }
        if (req.method === 'POST' && route === 'control') {
          const input = JSON.parse((await body(req)).toString());
          if (input.op === 'permissionMode') { json(res, 200, await board.changePermissionMode(id, input.value)); return; }
          if (input.op === 'model' || input.op === 'effort') {
            const card = board.card(id)!;
            if (card.asleep || card.agentState === 'gone') {
              const selected = await board.switchHarness(id, card.agent, input.op === 'model' ? input.value : undefined, undefined, input.op === 'effort' ? input.value : undefined);
              json(res, 200, { accepted: true, applied: selected.applied, observed: { model: selected.model, effort: input.op === 'effort' ? input.value : null } }); return;
            }
            const status = await parity.status(id);
            if (status.phase === 'working' || status.screen.kind !== 'composer') { json(res, 200, await board.queueTerminalSetting(id, input.op, input.value)); return; }
          }
          let result;
          try { result = await parity.control(id, input); }
          catch (error) {
            if ((input.op === 'model' || input.op === 'effort') && /screen blocked|stale screen/i.test(String(error))) { json(res, 200, await board.queueTerminalSetting(id, input.op, input.value)); return; }
            throw error;
          }
          if (input.op === 'interrupt' && input.sendNow !== true) await board.recordStopped(id);
          json(res, 200, input.op === 'model' || input.op === 'effort' ? { ...result, applied: 'now' } : result); return;
        }
      }
      const inbox = path.match(/^\/api\/inbox\/(x(?::|%3[Aa])[^/]+)\/(answer|dismiss)$/);
      if (req.method === 'POST' && inbox) {
        const id = decodeURIComponent(inbox[1]);
        if (inbox[2] === 'answer') await board.answerExternal(id, JSON.parse((await body(req)).toString()).text);
        else await board.dismissExternal([id]);
        json(res, 200, { ok: true }); return;
      }
      const chunked = path.match(/^\/api\/cards\/([^/]+)\/uploads(?:\/([\w-]+)(\/finish)?)?$/);
      if (chunked) {
        // A file for the session (docs/ref-api.md §6): announced, sent in chunks, then finished, which types its path
        // into the pane or keeps its id for the composer's /send, exactly like a one-request upload did.
        const id = decodeURIComponent(chunked[1]);
        const uploadId = chunked[2];
        if (!board.card(id)) await board.refresh();
        if (!board.card(id)) { json(res, 404, { error: 'card not found' }); return; }
        if (identity.owner.startsWith('service:') && board.card(id)?.transport === 'protocol') { json(res, 403, { error: 'forbidden' }); return; }
        sessionMatches(board, id, req.headers['x-forja-session-id']);
        if (req.method === 'POST' && !uploadId) {
          const pane = board.pane(id), protocol = board.card(id)?.transport === 'protocol';
          if (!pane && !protocol) throw new Error('session not running');
          const input = JSON.parse((await body(req)).toString());
          const day = board.now().toISOString().slice(0, 10).replace(/-/g, '');
          const sessionId = protocol ? (await protocolStatus(board.store, id))?.nativeId || board.store.cards[id]?.resumeId || id : pane!.sessionId;
          json(res, 201, await uploads.start({ cardId: id, sessionId, name: input?.name, size: input?.size, composeOnly: protocol ? true : input?.composeOnly }, day)); return;
        }
        if (req.method === 'PUT' && uploadId && !chunked[3]) { await uploads.write(uploadId, id, new URL(req.url || '/', 'http://localhost').searchParams.get('offset'), req); json(res, 200, { ok: true }); return; }
        if (req.method === 'DELETE' && uploadId && !chunked[3]) { await uploads.cancel(uploadId, id); res.writeHead(204); res.end(); return; }
        if (req.method === 'POST' && uploadId && chunked[3]) {
          const pane = board.pane(id), protocol = board.card(id)?.transport === 'protocol';
          if (!pane && !protocol) throw new Error('session not running');
          const day = board.now().toISOString().slice(0, 10).replace(/-/g, '');
          const sessionId = protocol ? (await protocolStatus(board.store, id))?.nativeId || board.store.cards[id]?.resumeId || id : pane!.sessionId;
          const { file, composeOnly, content } = await uploads.finish(uploadId, id, sessionId, join(uploadsRoot(), day));
          pendingUploads.set(uploadId, { cardId: id, sessionId, path: file, at: Date.now(), composed: !composeOnly, content });
          for (const [key, item] of pendingUploads) if (Date.now() - item.at > 3600000) pendingUploads.delete(key);
          if (!composeOnly && pane) try { await paste(board.config, pane.id, `${file} `); }
          catch (error) { pendingUploads.delete(uploadId); await unlink(file).catch(() => {}); throw error; }
          json(res, 200, { path: file, uploadId, composed: !composeOnly }); return;
        }
        json(res, 404, { error: 'not found' }); return;
      }
      if (sendStatus) {
        const id = decodeURIComponent(sendStatus[1]), key = decodeURIComponent(sendStatus[2]);
        if (!board.card(id) || board.store.cards[id]?.deletedAt) { json(res, 404, { error: 'card not found' }); return; }
        res.setHeader('Cache-Control', 'no-store');
        if (board.card(id)?.transport === 'protocol') await board.protocolQueueStatus(id);
        json(res, 200, await board.store.sendStatus(id, key, (attempt, at) => inspectSend(board, id, attempt, at)));
        return;
      }
      const match = path.match(/^\/api\/cards\/([^/]+)(?:\/(send|key|answer|message|close|end|move|order|reopen|restore|unread|missing|history|file|seen|wake|sleep|screen|give|give-options|conversation|harness|held|place))?$/);
      const preflight = path.match(/^\/api\/cards\/([^/]+)\/switch\/preflight$/);
      if (preflight && req.method === 'GET') {
        const query = new URL(req.url || '/', 'http://localhost').searchParams;
        json(res, 200, await board.switchPreflight(decodeURIComponent(preflight[1]), query.get('to'), query.get('model') || undefined)); return;
      }
      if (match) {
        const id = decodeURIComponent(match[1]);
        if (identity.owner.startsWith('service:') && (board.card(id)?.transport === 'protocol' && req.method !== 'GET' || req.method === 'DELETE' && !match[2] || req.method === 'POST' && ['order', 'move', 'end', 'close', 'reopen', 'restore', 'unread', 'harness', 'held', 'place'].includes(match[2] || ''))) { json(res, 403, { error: 'forbidden' }); return; }
        if (req.method === 'POST' && match[2] === 'restore') { json(res, 200, await board.restoreCard(id)); return; }
        if (req.method !== 'GET' && board.store.cards[id]?.deletedAt) await board.waitForRestore(id);
        if (board.store.cards[id]?.deletedAt) {
          if (req.method === 'DELETE' && !match[2]) { await board.deleteCard(id); res.writeHead(204); res.end(); return; }
          throw new Error('card not found');
        }
        // A full pass costs hundreds of ms with many sessions; the poll keeps the snapshot current and sends target the exact pane id.
        if (!board.card(id)) await board.refresh();
        if (!board.card(id)) { if (req.method === 'DELETE' && !match[2]) { res.writeHead(204); res.end(); return; } json(res, 404, { error: 'card not found' }); return; }
        if (req.method !== 'POST' || match[2] !== 'send') sessionMatches(board, id, req.headers['x-forja-session-id']);
        if (req.method === 'GET' && match[2] === 'conversation') {
          const query = new URL(req.url || '/', 'http://localhost').searchParams;
          const limit = query.has('limit') ? Number(query.get('limit')) : 60;
          // A live protocol thread whose agent has not reported its native session yet has a conversation on its
          // way, not a conflict: an empty newest page that says so, and the screen asks again.
          const starting = board.card(id)!;
          if (!query.get('before') && starting.transport === 'protocol' && !starting.sessionId && starting.agentState !== 'gone' && board.hasConversation(starting)) { json(res, 200, { events: [], before: null, after: null, live: null, pending: true }); return; }
          const page = await conversation.page(id, query.get('before'), limit);
          if (board.card(id)?.transport === 'protocol' && !query.get('before')) page.events = [...page.events, ...await protocolAgentEvents(board.store, id)].sort((a, b) => Date.parse(a.at || '') - Date.parse(b.at || ''));
          json(res, 200, page); return;
        }
        if (req.method === 'GET' && match[2] === 'history') { json(res, 200, board.history(id)); return; }
        if (req.method === 'GET' && match[2] === 'screen') { json(res, 200, await board.screen(id)); return; }
        if (req.method === 'GET' && match[2] === 'give-options') { json(res, 200, board.giveOptions(id)); return; }
        if (req.method === 'GET' && match[2] === 'file') {
          const target = await board.cardFile(id, new URL(req.url || '/', 'http://localhost').searchParams.get('path') || '');
          if (!target || 'problem' in target) { fileUnavailable(req, res, target?.problem); return; }
          if (target.type.startsWith('text/html')) res.setHeader('Content-Security-Policy', 'sandbox allow-scripts');
          res.setHeader('Content-Type', target.type); res.setHeader('Cache-Control', 'no-store'); res.end(target.body); return;
        }
        if (req.method === 'PATCH' && !match[2]) {
          const input = JSON.parse((await body(req)).toString());
          if (!input || typeof input !== 'object' || Object.keys(input).some(field => !['board', 'column', 'work', 'touches', 'need', 'needReason', 'title', 'pinned', 'name', 'provisional', 'sessionId'].includes(field))) throw new Error('invalid field');
          sessionMatches(board, id, input.sessionId);
          delete input.sessionId;
          json(res, 200, await board.patch(id, input)); return;
        }
        if (req.method === 'DELETE' && !match[2]) { const raw = (await body(req)).toString(); const input = raw.trim() ? JSON.parse(raw) : {}; const expected = destructiveMatches(board, id, input); if (input.force !== undefined && typeof input.force !== 'boolean') throw new Error('invalid force'); await board.deleteCard(id, input.force === true, expected); res.writeHead(204); res.end(); return; }
        if (req.method === 'POST' && match[2]) {
          // An action without fields (seen, wake, close, reopen) may come with an empty body.
          const raw = (await body(req)).toString();
          const input = raw.trim() ? JSON.parse(raw) : {};
          if ((match[2] === 'send' || match[2] === 'message') && input.nudge !== undefined && (typeof input.nudge !== 'string' || !['closed', 'asleep', 'gone', 'idle', 'job-died', 'job-finished-idle'].includes(input.nudge))) throw new Error('invalid nudge');
          const sendOwner = async (input: { text: string; [key: string]: any }, held?: HeldMessage) => {
            let delivered = false;
            const result = await board.store.sendOnce(id, match[2] === 'message' ? undefined : input.idempotencyKey, input,
              async (attempt, at) => {
                const receipt = await recoverSend(board, id, input.text, attempt, at);
                delivered = !!receipt;
                return receipt;
              }, async reserve => {
              delivered = true;
              sessionMatches(board, id, req.headers['x-forja-session-id']);
              sessionMatches(board, id, input.sessionId);
              board.assertNotSwitching(id);
              if (board.card(id)?.transport === 'protocol') {
                if (board.card(id)?.agentState === 'gone' || await board.protocolAccountLost(id)) await board.wakeReady(id, `mensaje: ${String(input.text || '').slice(0, 80)}`);
                if (input.uploadIds !== undefined && (!Array.isArray(input.uploadIds) || input.uploadIds.length > 20 || input.uploadIds.some((value: unknown) => typeof value !== 'string'))) throw new Error('invalid uploadIds');
                if (input.files !== undefined && (!Array.isArray(input.files) || input.files.length > 20 || input.files.some((value: unknown) => typeof value !== 'string'))) throw new Error('invalid files');
                if (typeof input.text !== 'string' || input.text.length > 60000) throw new Error('invalid text');
                const status = await protocolStatus(board.store, id);
                const nativeId = status?.nativeId || board.store.cards[id]?.resumeId || id;
                const paths = (input.uploadIds || []).map((uploadId: string) => {
                  const item = pendingUploads.get(uploadId);
                  if (!item || item.composed || item.cardId !== id || item.sessionId !== nativeId || Date.now() - item.at > 3600000) throw new Error('stale upload');
                  return item.path;
                });
                const files: string[] = [...(input.files || []), ...paths];
                if (files.length > 20 || files.some(path => !path.startsWith('/'))) throw new Error('invalid files');
                for (const path of files) if (!(await stat(path).catch(() => null))?.isFile()) throw new Error('invalid file');
                const attempt = { ...protocolAttempt(nativeId, files, status), text: input.text };
                await reserve?.(attempt);
                return protocolRequest(board.store, id, { cmd: 'send', text: input.text, files,
                  ...(reserve && status?.worker ? { deliveryId: attempt.token, worker: status.worker, nativeId } : {}) });
              }
              if (board.card(id)?.agent === 'claude' || board.card(id)?.agent === 'codex') await board.ensureLiveTerminal(id, 'conversación');
              const pane = board.pane(id); if (!pane) throw new Error('session not running');
              if (typeof input.text !== 'string') throw new Error('text required');
              // `/model <name>` and `/effort <level>` rewrite the default of every new session of that Claude home; the
              // conversation control route changes them for this session only (the picker's `s`). Bare /model opens the picker.
              if (/^\s*\/(?:model|effort)\s+\S/.test(input.text)) throw new Error('use the model control');
              let composed = input.text, uploadPaths: string[] | undefined;
              if (input.uploadIds !== undefined) {
                if (!Array.isArray(input.uploadIds) || input.uploadIds.length > 20 || input.uploadIds.some((value: unknown) => typeof value !== 'string')) throw new Error('invalid uploadIds');
                const paths = input.uploadIds.map((uploadId: string) => {
                  const item = pendingUploads.get(uploadId);
                  if (!item || item.composed || item.cardId !== id || item.sessionId !== pane.sessionId || Date.now() - item.at > 3600000) throw new Error('stale upload');
                  return item.path;
                });
                // images first: Claude Code 2.1.282 drops an image chip typed after another line (a file path); 2.1.337 keeps it
                uploadPaths = paths;
                const ordered: string[] = [...paths.filter(isImagePath), ...paths.filter((path: string) => !isImagePath(path))];
                composed = `${ordered.join('\n')}${ordered.length && input.text ? '\n' : ''}${input.text}`;
              }
              const kind = board.card(id)?.agent;
              const source = board.conversationSource(id);
              const beforeSubmit = reserve && (async (check?: () => Promise<void>) => reserve({ ...await terminalAttempt(board, id, pane, composed), uploadPaths }, check));
              if (kind === 'claude' || kind === 'codex') {
                const guard = sendGuard(board.config, pane.id, input, composed, source, kind);
                if (guard) await guardedSend(board.config, pane.id, composed, {
                  ...guard, submitted: at => confirmedSubmission(board.config, pane.id, composed, kind, at, false, source),
                  beforeEnter: () => beforeSubmit ? beforeSubmit(guard.beforeEnter) : guard.beforeEnter(),
                });
                else await automaticSend(board.config, pane.id, composed, source, 0, false, kind, beforeSubmit);
              } else { await beforeSubmit?.(); await send(board.config, pane.id, composed); }
              if (kind === 'claude' || kind === 'codex') await board.assertLiveTerminal(id);
              return { ok: true };
            }, uploadId => { const item = pendingUploads.get(uploadId); return item?.cardId === id ? item.content : undefined; }, held);
            if (delivered) {
              for (const uploadId of input.uploadIds || []) pendingUploads.delete(uploadId);
              if (input.nudge !== undefined) await board.nudgeStuck(id, input.nudge);
            }
            return result;
          };
          if (match[2] === 'held') {
            board.assertNotSwitching(id);
            await board.actHeld(id, input, (line, idempotencyKey) => sendOwner({ idempotencyKey, requireComposer: true,
              ...(board.card(id)?.transport === 'protocol' ? { text: line.text, files: line.files } : { text: composedLine(line) }) }, line));
            json(res, 200, { ok: true }); return;
          }
          if (match[2] === 'send' || match[2] === 'message' && board.card(id)?.transport === 'protocol') { json(res, 200, await sendOwner(input)); return; }
          sessionMatches(board, id, input.sessionId);
          if (board.card(id)?.transport === 'protocol') {
            if (match[2] === 'answer') {
              // Forge board questions and native worker requests share this URL, but have different ids and owners.
              if (typeof input.questionId === 'string' && board.store.questions[input.questionId]) {
                if (typeof input.text !== 'string' || (input.affirm !== undefined && typeof input.affirm !== 'boolean')) throw new Error('questionId and text required');
                json(res, 200, await board.answer(id, input.questionId, input.text, input.affirm === true)); return;
              }
              const pending = (await protocolStatus(board.store, id))?.pending;
              if (!pending || input.questionId && input.questionId !== pending.requestId) throw new Error('question not found');
              json(res, 200, await protocolRequest(board.store, id, { cmd: input.affirm === false ? 'deny' : 'answer', requestId: pending.requestId, answers: input.text })); return;
            }
            if (match[2] === 'wake') { json(res, 200, await board.wake(id)); return; }
            if (match[2] === 'sleep') { json(res, 200, await board.sleepProtocol(id)); return; }
            if (match[2] === 'key') { json(res, 409, { error: 'read-only terminal' }); return; }
          }
          if (match[2] === 'order') { json(res, 200, await board.order(id, input.before)); return; }
          if (match[2] === 'sleep') { json(res, 200, (await board.sleepForMove(id)).card); return; }
          if (match[2] === 'place') { json(res, 200, await board.placeInList(id, input)); return; }
          if (match[2] === 'harness') { json(res, 200, await board.switchHarness(id, input.agent, input.model, input.transport, input.effort)); return; }
          if (match[2] === 'move') { const expected = input.to === 'archived' ? destructiveMatches(board, id, input) : undefined; json(res, 200, await board.move(id, input.to, input.before, expected)); return; }
          if (match[2] === 'end') { const expected = destructiveMatches(board, id, input); if (input.force !== undefined && typeof input.force !== 'boolean') throw new Error('invalid force'); json(res, 200, await board.endCard(id, input.force === true, expected)); return; }
          if (match[2] === 'answer') { if (typeof input.questionId !== 'string' || typeof input.text !== 'string' || (input.affirm !== undefined && typeof input.affirm !== 'boolean')) throw new Error('questionId and text required'); json(res, 200, await board.answer(id, input.questionId, input.text, input.affirm === true)); return; }
          if (match[2] === 'message') { json(res, 200, await board.message(id, input.text)); return; }
          if (match[2] === 'give') { json(res, 200, await board.give(id, input.cardId)); return; }
          if (match[2] === 'unread') { json(res, 200, await board.unread(id)); return; }
          if (match[2] === 'seen') { await board.seen(id); json(res, 200, { ok: true }); return; }
          if (match[2] === 'wake') {
            // `ready: true` (the Conversación's composer on a sleeping card): wake it and answer once it takes input,
            // the same wake a board message uses (wakeReady: one wake per card, however many ask)
            if (input.ready !== undefined && typeof input.ready !== 'boolean') throw new Error('invalid ready');
            if (!input.ready) { json(res, 200, await board.wake(id)); return; }
            if (!board.pane(id) || board.card(id)?.agentState === 'gone') await board.wakeReady(id, 'conversación');
            // the composer's send is refused unless the pane shows its input box: answer when it does (this also covers
            // a second ask that finds the agent already up while the first wake still waits)
            const woken = board.pane(id);
            if (woken && board.card(id)?.agent === 'claude') await waitSendable(board.config, woken.id, board.conversationSource(id));
            json(res, 200, board.card(id)); return;
          }
          if (match[2] === 'close') { const expected = destructiveMatches(board, id, input); json(res, 200, await board.closeCard(id, input.force === true, expected)); return; }
          if (match[2] === 'reopen') { json(res, 200, await board.reopenCard(id)); return; }
          if (match[2] === 'missing') { json(res, 200, await board.missingCard(id, input.text)); return; }
          if (match[2] !== 'key') { json(res, 404, { error: 'not found' }); return; }
          const pane = board.pane(id); if (!pane) throw new Error('session not running');
          if (typeof input.key !== 'string') throw new Error('key required'); const wasTurn = board.card(id)?.activity.state === 'turn'; await key(board.config, pane.id, input.key); if (input.key === 'Escape' && wasTurn && input.sendNow !== true) await board.recordStopped(id);
          json(res, 200, { ok: true }); return;
        }
      }
      if (path.startsWith('/api/')) { json(res, 404, { error: 'not found' }); return; }
      if (req.method !== 'GET' && req.method !== 'HEAD') { json(res, 404, { error: 'not found' }); return; }
      const dist = resolve(board.config.webDist || resolve(import.meta.dirname, '../../web/dist'));
      let file = resolve(dist, '.' + decodeURIComponent(path));
      if (!file.startsWith(dist + '/') && file !== dist) throw new Error('invalid path');
      // A directory with its own index.html is its own app (the maqueta under /maqueta/); anything else is the board's SPA.
      // The build's own asset folder is never an app. A symlink is followed only when its target stays inside the dist.
      try {
        const info = await stat(file);
        if (info.isDirectory() && file !== resolve(dist, 'assets') && (await stat(resolve(file, 'index.html')).catch(() => null))?.isFile()) file = resolve(file, 'index.html');
        else if (!info.isFile()) file = resolve(dist, 'index.html');
        const real = await realpath(file), root = await realpath(dist);
        if (!real.startsWith(root + '/')) file = resolve(dist, 'index.html');
      }
      catch { file = resolve(dist, 'index.html'); }
      try { const content = await readFile(file); res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream', 'Cache-Control': /[\\/]assets[\\/]/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache', 'X-Content-Type-Options': 'nosniff' }); res.end(req.method === 'HEAD' ? undefined : content); }
      catch { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(req.method === 'HEAD' ? undefined : 'Forge server running'); }
    } catch (error) { if (!res.headersSent) { const reason = error instanceof Error ? error.message : ''; if (systemError(error) || path === '/api/events') console.error(`${req.method} ${path} failed: ${reason}`); else if (path.endsWith('/send') && badRequest(error) === 409) console.error(`${req.method} ${path} refused: ${reason}${typeof (error as { screen?: unknown })?.screen === 'string' ? ` (${(error as { screen?: string }).screen})` : ''}`); json(res, badRequest(error), { error: /\/(send|held)$/.test(path) && ['session not running', 'stale screen'].includes(reason) || reason.startsWith('automation already running') || reason.startsWith('automation running:') || path.endsWith('/harness') || path.endsWith('/wake') && ['cannot wake', 'agent did not start', 'worker did not start', 'session running', 'no account home'].includes(reason) || reason === 'page not found' || reason.startsWith('invalid uploads:') || reason.startsWith('agent startup blocked:') || reason.startsWith('first message not delivered:') || [SESSION_CONFLICT, 'cannot verify previous agent', 'agent did not stop', 'stopped, but not saved yet', 'not held', 'sending', 'may have arrived', 'login required', 'not logged in', 'setting did not apply on wake', 'queue changed', 'switch in progress', 'already delivered', 'question already answered', 'delivery uncertain', 'key reused', 'conversation gone', 'derived board', 'working', 'agent working', 'no account home', 'target path exists with different content', 'already on host', 'invalid host', 'has open questions', 'different column', 'invalid column', 'invalid move', 'only the session decides it is working', 'cannot archive', 'cannot delete', 'stale session', 'stale upload', 'draft in composer', 'text not confirmed', 'screen blocked', 'different folder'].includes(reason) ? reason : 'request failed', ...(reason === 'draft in composer' && typeof (error as { draft?: unknown }).draft === 'string' ? { draft: (error as { draft: string }).draft } : {}) }); } else res.end(); }
  });
  server.on('upgrade', async (req, socket, head) => {
    try {
    if (!allowedHost(req)) { sendUpgradeError(socket, 401); return; }
    const onDeviceHost = deviceHost(req);
    const device = onDeviceHost ? devices!.authenticate(req) : null;
    const identity = onDeviceHost ? device ? { email: 'device', owner: 'device', exp: Date.parse(device.createdAt) / 1000 + 400 * 86400 } : null : await auth.identity(req);
    if (!identity) { sendUpgradeError(socket, 401); return; }
    if (!board.config.hostMode && !originAllowed(req, true, onDeviceHost ? undefined : board.config.auth.publicOrigin)) { sendUpgradeError(socket, 403); return; }
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname !== '/ws/term' || !validCardTarget(req.url || '/')) { sendUpgradeError(socket, 403); return; }
    const id = url.searchParams.get('card') || '';
    const remoteHost = !board.config.hostMode ? hosts.cardHost(id) : undefined;
    if (remoteHost) {
      const host = hosts.host(remoteHost), token = await hosts.token(host);
      const target = new URL(req.url || '/', host.url); target.protocol = 'ws:';
      wss.handleUpgrade(req, socket, head, client => {
        if (device) { if (!board.store.devices.some(item => item.id === device.id)) { client.close(1008, 'revoked'); return; } deviceSockets.set(client, device.id); client.on('close', () => deviceSockets.delete(client)); }
        const peer = new WebSocket(target, { headers: { authorization: `Bearer ${token}` }, maxPayload: 64 * 1024 });
        const queued: { message: import('ws').RawData; binary: boolean }[] = [];
        peer.on('open', () => { for (const item of queued.splice(0)) peer.send(item.message, { binary: item.binary }); });
        peer.on('message', (message, binary) => { if (client.readyState === WebSocket.OPEN) client.send(message, { binary }); });
        client.on('message', (message, binary) => { if (peer.readyState === WebSocket.OPEN) peer.send(message, { binary }); else if (queued.length < 20) queued.push({ message, binary }); });
        peer.on('close', () => client.close()); client.on('close', () => peer.close());
        peer.on('error', () => client.close(1011)); client.on('error', () => peer.close());
      });
      return;
    }
    // The poll keeps the snapshot current; a full pass here cost ~250 ms before every terminal opened.
    // A protocol thread never has a pane: a pass would find nothing new and holds its log for seconds on a busy board.
    if (!board.pane(id) && board.card(id)?.transport !== 'protocol') await board.refresh();
    if (!board.pane(id) && board.card(id)?.kind !== 'session') { sendUpgradeError(socket, 403); return; }
    if (url.searchParams.has('sessionId') && url.searchParams.get('sessionId') !== board.card(id)?.sessionId) { sendUpgradeError(socket, 409); return; }
    const max = board.config.maxTerminals || 12;
    if (terminals.size >= max) {
      const oldest = [...terminals].find(([, card]) => card === id)?.[0];
      if (oldest) { terminals.delete(oldest); oldest.close(1008, 'replaced'); }
      else { sendUpgradeError(socket, 503); return; }
    }
    wss.handleUpgrade(req, socket, head, ws => {
      if (device) { if (!board.store.devices.some(item => item.id === device.id)) { ws.close(1008, 'revoked'); return; } deviceSockets.set(ws, device.id); ws.on('close', () => deviceSockets.delete(ws)); }
      terminals.set(ws, id);
      const timer = expiryTimer(identity.exp, () => ws.close(1008, 'expired'));
      ws.on('close', () => { terminals.delete(ws); if (timer) clearTimeout(timer.timer); });
      ws.on('error', () => ws.terminate());
      try {
        if (board.card(id)?.transport === 'protocol') {
          // A protocol thread has no tmux window: its Terminal tab is the readable log, as wide as the screen asks.
          // The size frame comes first, like a terminal's, and every resize is answered with the size it now has,
          // so the screen never reads the log as a window another screen holds.
          const fitted = (cols: number, rows: number) => ({ type: 'size', cols: Math.max(20, Math.min(300, Math.trunc(cols))), rows: Math.max(5, Math.min(120, Math.trunc(rows))) });
          const askedCols = Number(url.searchParams.get('cols')), askedRows = Number(url.searchParams.get('rows'));
          ws.send(JSON.stringify(url.searchParams.get('fit') === '1' && Number.isFinite(askedCols) && Number.isFinite(askedRows) ? fitted(askedCols, askedRows) : fitted(80, 24)));
          ws.on('message', raw => {
            try { const frame = JSON.parse(raw.toString()); if (frame.type === 'resize' && Number.isFinite(frame.cols) && Number.isFinite(frame.rows) && ws.readyState === ws.OPEN) ws.send(JSON.stringify(fitted(frame.cols, frame.rows))); }
            catch { /* The log takes no input. */ }
          });
          void (async () => {
            const status = await protocolStatus(board.store, id);
            const log = await protocolLog(board.store, id);
            if (ws.readyState !== ws.OPEN) return;
            ws.send(Buffer.from(log));
            const unsubscribe = await subscribeProtocol(board.store, id, status?.seq || 0, event => {
              if (ws.readyState !== ws.OPEN) return;
              const line = protocolLogLine(event);
              if (line) ws.send(Buffer.from(line));
            });
            ws.on('close', unsubscribe);
          })().catch(() => ws.close(1011, 'protocol log failed'));
          return;
        }
        const fit = url.searchParams.get('fit') === '1';
        const cols = Number(url.searchParams.get('cols')), rows = Number(url.searchParams.get('rows'));
        void bridge(board, id, ws, fit, fit && Number.isFinite(cols) && Number.isFinite(rows) ? { cols, rows } : undefined).catch(() => ws.close(1011, 'terminal failed'));
      } catch { ws.close(1011, 'terminal failed'); }
    });
    } catch { sendUpgradeError(socket, 403); }
  });
  // A connection that died without a close event is dropped here, so it frees its slot and its watcher.
  const heartbeat = setInterval(() => { for (const [res, client] of clients) { if (res.destroyed || res.writableEnded) { client.cleanup?.(); clients.delete(res); continue; } res.write(': heartbeat\n\n'); } }, 20000);
  const unsubscribe = board.subscribe((state, force) => {
    if (![...clients.values()].some(client => !client.only)) return;
    const stable = stateChangeKey(state), stamps = stampsKey(state), now = Date.now();
    // one serialization per pass, whatever the number of pages
    let frame: string | undefined;
    for (const [res, client] of clients) {
      if (client.only || !force && stable === client.stable && (stamps === client.stamps || now - client.sentAt < STAMPS_MS)) continue;
      frame ??= `event: state\ndata: ${JSON.stringify(state)}\n\n`;
      client.stable = stable; client.stamps = stamps; client.sentAt = now;
      res.write(frame);
    }
  });
  let polling = false;
  let lastPoll = 0;
  const poll = setInterval(async () => {
    if (polling || board.refreshing() || !clients.size && Date.now() - lastPoll < 5000) return;
    polling = true;
    lastPoll = Date.now();
    try { await board.refresh(); }
    catch { console.error('board refresh failed'); }
    finally { polling = false; }
  }, 500);
  const questions = setInterval(() => { void board.pollQuestions(); }, 30000);
  const runAudit = () => { void board.audit().catch(() => console.error('audit failed')); };
  const firstAudit = setTimeout(runAudit, 60000);
  const audit = setInterval(runAudit, 5 * 60000);
  server.on('close', () => { hosts.close(); clearInterval(heartbeat); clearInterval(poll); clearInterval(questions); clearInterval(audit); clearInterval(pluginsTimer); clearTimeout(firstAudit); unsubscribe(); conversation.close(); namer.close(); push?.close(); wss.close(); });
  return server;
}
