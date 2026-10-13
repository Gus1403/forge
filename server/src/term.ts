import pty from 'node-pty';
import type WebSocket from 'ws';
import { tmuxArgs } from './config.js';
import { exactSessionTarget, enqueuePane } from './tmux.js';
import type { BoardService } from './cards.js';

export function bridge(board: BoardService, id: string, ws: WebSocket) {
  const pane = board.pane(id);
  if (!pane) { ws.send(JSON.stringify({ type: 'exit' })); ws.close(); return; }
  const cols = pane.cols, rows = pane.rows;
  const sessionId = pane.sessionId;
  ws.send(JSON.stringify({ type: 'size', cols, rows }));
  const terminal = pty.spawn('tmux', [...tmuxArgs(board.config), 'attach-session', '-f', 'ignore-size', '-t', exactSessionTarget(pane.session)], { cols, rows, name: 'xterm-256color', cwd: process.cwd(), env: process.env as Record<string, string> });
  terminal.onData(data => { if (ws.readyState === ws.OPEN) ws.send(Buffer.from(data), { binary: true }); });
  terminal.onExit(() => { if (ws.readyState === ws.OPEN) { ws.send(JSON.stringify({ type: 'exit' })); ws.close(); } });
  ws.on('message', data => {
    try { const frame = JSON.parse(data.toString()); if (frame.type === 'input' && typeof frame.data === 'string' && board.pane(id)?.sessionId === sessionId) void enqueuePane(pane.id, async () => { terminal.write(frame.data); }); }
    catch { /* Ignore malformed input frames. */ }
  });
  let lastSize = `${cols}x${rows}`;
  const timer = setInterval(() => {
    const current = board.pane(id);
    if (!current || current.sessionId !== sessionId) { ws.send(JSON.stringify({ type: 'exit' })); ws.close(); return; }
    const size = `${current.cols}x${current.rows}`;
    if (size !== lastSize) { lastSize = size; ws.send(JSON.stringify({ type: 'size', cols: current.cols, rows: current.rows })); }
  }, 5000);
  ws.on('close', () => { clearInterval(timer); terminal.kill(); });
  ws.on('error', () => { clearInterval(timer); terminal.kill(); });
}
