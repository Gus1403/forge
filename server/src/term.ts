import pty from 'node-pty';
import type WebSocket from 'ws';
import { tmuxArgs } from './config.js';
import { claimFitClient, enqueuePane, registerFitClient, tmux } from './tmux.js';
import type { BoardService } from './cards.js';

// Device attribute, cursor and status reports, focus in/out, OSC and DCS answers that xterm.js sends by itself.
const TERMINAL_REPLY = /^(?:\x1b\[[?>]?[\d;]*[cRn]|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;
const clamp = (value: number, lower: number, upper: number) => Math.max(lower, Math.min(upper, Math.trunc(value)));
export async function bridge(board: BoardService, id: string, ws: WebSocket, fit = false, requested?: { cols: number; rows: number }) {
  let closed = false;
  let terminal: pty.IPty | undefined;
  let timer: NodeJS.Timeout | undefined;
  let resizeTimer: NodeJS.Timeout | undefined;
  let unregisterFit: (() => Promise<void>) | undefined;
  const earlyFrames: string[] = [];
  let handleFrame: ((data: string) => void) | undefined;
  const stop = () => { closed = true; if (timer) clearInterval(timer); if (resizeTimer) clearTimeout(resizeTimer); terminal?.kill(); if (unregisterFit) void unregisterFit(); unregisterFit = undefined; };
  ws.on('close', stop);
  ws.on('error', stop);
  ws.on('message', data => { const raw = data.toString(); if (handleFrame) handleFrame(raw); else earlyFrames.push(raw); });
  const pane = board.pane(id);
  if (!pane) { ws.send(JSON.stringify({ type: 'exit' })); ws.close(); return; }
  // The session id, never the name: a name reused by a new session must not be attached under the old card.
  const target = pane.sessionId;
  const statusOption = (await tmux(board.config, ['show-option', '-qv', '-t', target, 'status']).catch(() => 'on')).trim();
  if (closed || ws.readyState !== ws.OPEN) return;
  const statusRows = statusOption === 'off' ? 0 : /^\d+$/.test(statusOption) ? Number(statusOption) : 1;
  const cols = fit && requested ? clamp(requested.cols, 20, 300) : pane.cols;
  const rows = fit && requested ? clamp(requested.rows, 5, 120) : pane.rows + statusRows;
  const sessionId = pane.sessionId;
  ws.send(JSON.stringify({ type: 'size', cols, rows }));
  const env = { ...process.env }; delete env.TMUX; delete env.TMUX_PANE;
  const attached = pty.spawn('tmux', [...tmuxArgs(board.config), 'attach-session', ...(fit ? [] : ['-f', 'ignore-size']), '-t', target], { cols, rows, name: 'xterm-256color', cwd: process.cwd(), env: env as Record<string, string> });
  terminal = attached;
  let desired = { cols, rows };
  attached.onData(data => { if (ws.readyState === ws.OPEN) ws.send(Buffer.from(data), { binary: true }); });
  attached.onExit(() => { if (ws.readyState === ws.OPEN) { ws.send(JSON.stringify({ type: 'exit' })); ws.close(); } });
  let lastResize = 0;
  let lastSize = `${cols}x${rows}`;
  // The size we last asked tmux for. We hold the window while tmux shows that size (or we asked a moment ago).
  let asked = `${cols}x${rows}`, askedAt = Date.now();
  const holds = () => lastSize === asked || Date.now() - askedAt < 600;
  const ask = () => { asked = `${desired.cols}x${desired.rows}`; askedAt = Date.now(); };
  handleFrame = data => {
    try {
      const frame = JSON.parse(data);
      if (frame.type === 'input' && typeof frame.data === 'string' && board.pane(id)?.sessionId === sessionId) void enqueuePane(pane.id, async () => {
        const interrupted = frame.data === '\x1b' && board.card(id)?.activity.state === 'turn';
        attached.write(frame.data);
        if (interrupted) await board.recordStopped(id);
        // Typing here takes the window back, but only real input (not the terminal's automatic replies or focus
        // reports) and only when another screen holds it: no tmux call per keystroke otherwise.
        if (fit && !TERMINAL_REPLY.test(frame.data) && !holds()) { ask(); await claimFitClient(board.config, pane.id, attached.pid); }
      }).catch(() => {});
    }
    catch { /* Ignore malformed input frames. */ }
    try {
      const frame = JSON.parse(data);
      if (!fit) return;
      if (board.pane(id)?.sessionId !== sessionId) return;
      if (frame.type === 'claim') {
        ask();
        void enqueuePane(pane.id, () => claimFitClient(board.config, pane.id, attached.pid)).catch(() => {});
      } else if (frame.type === 'resize' && Number.isFinite(frame.cols) && Number.isFinite(frame.rows)) {
        // While another screen holds the window, a layout change here only records the wish:
        // resizing our client would make it the latest one and take the window without a claim.
        const held = holds();
        desired = { cols: clamp(frame.cols, 20, 300), rows: clamp(frame.rows, 5, 120) };
        if (!held) return;
        ask();
        // At most one pty resize per 250 ms, and the last size asked always lands.
        const apply = () => { resizeTimer = undefined; lastResize = Date.now(); if (!closed) attached.resize(desired.cols, desired.rows); };
        if (resizeTimer) return;
        const wait = 250 - (Date.now() - lastResize);
        if (wait <= 0) apply(); else resizeTimer = setTimeout(apply, wait);
      }
    } catch { /* Ignore malformed frames. */ }
  };
  for (const frame of earlyFrames) handleFrame(frame);
  earlyFrames.length = 0;
  // Registered after the input handler exists: the terminal's own replies to tmux's attach queries must not wait behind this.
  if (fit) {
    try {
      unregisterFit = await registerFitClient(board.config, pane.id, attached.pid, () => desired, (width, height) => attached.resize(width, height));
      if (closed) { stop(); return; }
      await enqueuePane(pane.id, () => claimFitClient(board.config, pane.id, attached.pid));
    } catch (error) { stop(); throw error; }
  }
  let checking = false;
  if (closed) return;
  timer = setInterval(async () => {
    if (checking) return; checking = true;
    try {
    const current = board.pane(id);
    if (!current || current.sessionId !== sessionId) { ws.send(JSON.stringify({ type: 'exit' })); ws.close(); return; }
    const readAt = Date.now();
    const raw = await tmux(board.config, ['display-message', '-p', '-t', target, '#{window_width} #{window_height}']);
    const [windowCols, windowRows] = raw.trim().split(' ').map(Number);
    if (!Number.isInteger(windowCols) || !Number.isInteger(windowRows)) return;
    const fullRows = windowRows + statusRows;
    // Our own new size may still be on its way to tmux: another one read meanwhile is the old one, and applying it
    // would undo ours. The size we want is always news: it says the window is ours.
    if (fit && `${windowCols}x${fullRows}` !== `${desired.cols}x${desired.rows}` && (resizeTimer || readAt - Math.max(askedAt, lastResize) < 600)) return;
    const size = `${windowCols}x${fullRows}`;
    if (fit && size === `${desired.cols}x${desired.rows}`) asked = size;
    if (size !== lastSize) {
      lastSize = size;
      attached.resize(windowCols, fullRows);
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'size', cols: windowCols, rows: fullRows }));
      const clients = await tmux(board.config, ['list-clients', '-F', '#{client_pid}\t#{client_tty}']).catch(() => '');
      const own = clients.split('\n').map(line => line.split('\t')).find(([pid]) => Number(pid) === attached.pid)?.[1];
      if (own) await tmux(board.config, ['refresh-client', '-t', own]).catch(() => {});
    }
    // A layout change made while the window was not yet ours was only recorded; once tmux shows the size we asked
    // for, the window is ours again and the recorded size lands.
    if (fit && !closed && !resizeTimer && size === asked && `${desired.cols}x${desired.rows}` !== size) { ask(); lastResize = Date.now(); attached.resize(desired.cols, desired.rows); }
    } catch { /* The session may have ended between polls. */ }
    finally { checking = false; }
  }, 500);
}
