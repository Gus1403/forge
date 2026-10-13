import { createServer, createConnection, type Server as NetServer } from 'node:net';
import { chmod, mkdir, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { BoardService } from './cards.js';
import { socketPath } from './config.js';
import { tmux } from './tmux.js';

// $TMUX is "<socket>,<server pid>,<session number>" (the number has no "$"); $TMUX_PANE ("%N") is the most exact target.
export function tmuxTarget(raw: string, pane?: unknown): string | null {
  if (typeof pane === 'string' && /^%\d+$/.test(pane)) return pane;
  const token = raw.split(',').at(-1)!.replace(/^\$/, '');
  return /^\d+$/.test(token) ? `$${token}` : null;
}
async function sessionName(board: BoardService, raw: unknown, pane?: unknown): Promise<string> {
  if (typeof raw !== 'string' || !raw) throw new Error('session required');
  if (!raw.includes(',')) return raw;
  const target = tmuxTarget(raw, pane);
  if (!target) throw new Error('invalid session');
  return (await tmux(board.config, ['display-message', '-p', '-t', target, '#{session_name}'])).trim();
}
export async function handleAgentRequest(board: BoardService, request: { cmd?: string; args?: Record<string, unknown>; session?: string; pane?: string }) {
  await board.refresh();
  const args = request.args || {};
  if (request.cmd === 'board') return { ok: true, state: board.state };
  if (request.cmd === 'routine') {
    const id = `routine-${String(args.id || '')}`;
    const card = board.card(id); if (!card || card.kind !== 'routine') throw new Error('routine not found');
    if (args.action === 'start') return { ok: true, card: await board.patch(id, { column: 1, need: null, resultUrl: '', lastRunAt: new Date().toISOString() }) };
    if (args.action === 'done') return { ok: true, card: await board.patch(id, { column: 2, need: 'done', resultUrl: String(args.result || ''), lastRunAt: new Date().toISOString() }) };
    throw new Error('invalid routine action');
  }
  const id = typeof args.card === 'string' ? args.card : await sessionName(board, request.session, request.pane);
  if (request.cmd === 'whoami') return { ok: true, cardId: id };
  const card = board.card(id) || (request.cmd === 'ask' && typeof args.card !== 'string' ? await board.attachSession(id) : null);
  if (!card) throw new Error('card not found');
  if (request.cmd === 'move') {
    const columns = board.config.boards.find(b => b.id === card.board)!.columns;
    const raw = String(args.column || '');
    const index = /^\d+$/.test(raw) ? Number(raw) : columns.findIndex(column => column.toLowerCase() === raw.toLowerCase());
    return { ok: true, card: await board.patch(id, { column: index }) };
  }
  if (request.cmd === 'note') return { ok: true, card: await board.patch(id, { ...(args.work !== undefined ? { work: String(args.work) } : {}), ...(args.touches !== undefined ? { touches: String(args.touches).split(',').map(item => item.trim()).filter(Boolean) } : {}), ...(args.requestedBy !== undefined ? { requestedBy: String(args.requestedBy) } : {}) }) };
  if (request.cmd === 'done') return { ok: true, card: await board.patch(id, { need: 'done', needReason: String(args.reason || ''), question: null }) };
  if (request.cmd === 'clear') return { ok: true, card: await board.patch(id, { need: null, needReason: '', question: null }) };
  if (request.cmd === 'ask') { const question = await board.ask(id, String(args.text || ''), args.recommendation ? String(args.recommendation) : undefined); return { ok: true, questionId: question.id }; }
  throw new Error('unknown command');
}
export async function startAgentSocket(board: BoardService): Promise<NetServer> {
  const path = socketPath(board.config);
  await mkdir(dirname(path), { recursive: true });
  const probe = await new Promise<'live' | 'stale' | 'missing'>(resolve => {
    const connection = createConnection(path);
    connection.once('connect', () => { connection.end(); resolve('live'); });
    connection.once('error', error => resolve((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'stale'));
  });
  if (probe === 'live') throw new Error('agent socket already in use');
  if (probe === 'stale') await unlink(path);
  const server = createServer(socket => {
    let buffer = '';
    socket.on('error', () => {});
    socket.on('data', data => {
      buffer += data.toString();
      if (buffer.length > 1024 * 1024) { socket.destroy(); return; }
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      const line = buffer.slice(0, end); buffer = '';
      Promise.resolve().then(() => handleAgentRequest(board, JSON.parse(line))).then(result => socket.end(JSON.stringify(result) + '\n'), error => socket.end(JSON.stringify({ ok: false, error: String(error.message || error) }) + '\n'));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, () => { server.off('error', reject); resolve(); }); });
  await chmod(path, 0o600);
  return server;
}
