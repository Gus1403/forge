import test from 'node:test';
import assert from 'node:assert/strict';
import pty from 'node-pty';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import type { BoardService } from '../src/cards.js';
import type WebSocket from 'ws';
import { bridge } from '../src/term.js';
import { claimFitClient, registerFitClient, tmux } from '../src/tmux.js';
import type { Config } from '../src/config.js';

// Real tmux on a private socket. Round 4: the terminal always fits the screen that shows it, so one phone often is
// the only fit client of a pane while a desktop client, the most recent one, is attached to another session.
test('a send claims for the one fit client even when another session has the most recent client', async () => {
  const socket = `forja-fit-claim-${process.pid}`;
  process.env.FORJA_TMUX_SOCKET = socket;
  const config = { tmuxArgs: ['-L', socket] } as unknown as Config;
  const env = { ...process.env } as Record<string, string>; delete env.TMUX; delete env.TMUX_PANE;
  const clients: pty.IPty[] = [];
  try {
    for (const name of ['desk', 'phone']) {
      await tmux(config, ['new-session', '-d', '-x', '80', '-y', '24', '-s', name, 'sh', '-c', 'sleep 60']);
      await tmux(config, ['set-window-option', '-t', `=${name}:`, 'window-size', 'latest']);
    }
    const phone = pty.spawn('tmux', ['-L', socket, 'attach-session', '-t', 'phone'], { cols: 43, rows: 36, name: 'xterm-256color', env });
    clients.push(phone);
    const pane = (await tmux(config, ['display-message', '-p', '-t', '=phone:', '#{pane_id}'])).trim();
    const unregister = await registerFitClient(config, pane, phone.pid, () => ({ cols: 43, rows: 36 }), (cols, rows) => phone.resize(cols, rows));
    // a desktop client on the other session, attached after the phone: tmux's best client is now this one
    const desk = pty.spawn('tmux', ['-L', socket, 'attach-session', '-t', 'desk'], { cols: 136, rows: 39, name: 'xterm-256color', env });
    clients.push(desk);
    for (let i = 0; i < 40 && !(await tmux(config, ['list-clients', '-F', '#{client_session}'])).includes('desk'); i++) await new Promise(resolve => setTimeout(resolve, 50));
    desk.write('x');
    await new Promise(resolve => setTimeout(resolve, 200));
    // no pid: a send or a key from the HTTP API; the phone is the only fit client of its pane, already at its size
    await claimFitClient(config, pane);
    assert.equal((await tmux(config, ['display-message', '-p', '-t', '=phone:', '#{window_width}x#{window_height}'])).trim(), '43x35');
    await unregister();
  } finally {
    for (const client of clients) client.kill();
    await tmux(config, ['kill-server']).catch(() => {});
  }
});

test('the last size of a burst lands even when tmux answers late with the size from before it', async () => {
  const socket = `forja-fit-burst-${process.pid}`, dir = await mkdtemp(join(tmpdir(), 'forja-fit-')), path = process.env.PATH;
  process.env.FORJA_TMUX_SOCKET = socket;
  const config = { tmuxArgs: ['-L', socket] } as unknown as Config;
  const real = execFileSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).trim();
  const ws = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send() {}, close() {} });
  try {
    await tmux(config, ['new-session', '-d', '-x', '80', '-y', '24', '-s', 'burst', 'sh', '-c', 'sleep 60']);
    await tmux(config, ['set-window-option', '-t', '=burst:', 'window-size', 'latest']);
    const [id, sessionId] = (await tmux(config, ['display-message', '-p', '-t', '=burst:', '#{pane_id} #{session_id}'])).trim().split(' ');
    const size = async () => (await tmux(config, ['display-message', '-p', '-t', '=burst:', '#{window_width}x#{window_height}'])).trim();
    const until = async (want: string) => { for (let i = 0; i < 60 && await size() !== want; i++) await new Promise(resolve => setTimeout(resolve, 50)); return size(); };
    // the answer to a size question is taken at once and handed over 400 ms later, as on a loaded machine
    await writeFile(join(dir, 'tmux'), `#!/bin/sh\ncase "$*" in *'#{window_width} #{window_height}'*) out=$('${real}' "$@"); rc=$?; sleep .4; printf '%s\\n' "$out"; exit $rc;; *) exec '${real}' "$@";; esac\n`);
    await chmod(join(dir, 'tmux'), 0o755); process.env.PATH = `${dir}:${path}`;
    const board = { config, pane: () => ({ id, sessionId, cols: 80, rows: 24 }), card: () => undefined } as unknown as BoardService;
    await bridge(board, 'burst', ws as unknown as WebSocket, true, { cols: 42, rows: 31 });
    assert.equal(await until('42x30'), '42x30');
    const frame = (cols: number, rows: number) => ws.emit('message', JSON.stringify({ type: 'resize', cols, rows }));
    // several bursts, so that one of them meets a question already on its way
    for (let round = 0; round < 6; round++) {
      frame(140, 42); assert.equal(await until('140x41'), '140x41', `round ${round}`);
      await new Promise(resolve => setTimeout(resolve, 700 + round * 90));
      frame(100 + round, 40); for (let i = 0; i < 10; i++) frame(141 + i, 43);
      await new Promise(resolve => setTimeout(resolve, 1500));
      assert.equal(await size(), '150x42', `round ${round}: the last size asked`);
    }
  } finally {
    process.env.PATH = path; ws.emit('close');
    await tmux(config, ['kill-server']).catch(() => {}); await rm(dir, { recursive: true, force: true });
  }
});

for (const [how, gaps] of [['a held key', [33]], ['steady typing', [120]], ['uneven typing', [80, 240, 130, 300, 90]]] as const) test(`${how} after another screen took the window: this screen hears its size at once`, async () => {
  const socket = `forja-fit-typing-${process.pid}-${gaps.length}-${gaps[0]}`; process.env.FORJA_TMUX_SOCKET = socket;
  const config = { tmuxArgs: ['-L', socket] } as unknown as Config, env = { ...process.env } as Record<string, string>; delete env.TMUX; delete env.TMUX_PANE;
  const heard: { at: number; size: string }[] = [];
  const ws = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, close() {}, send(data: unknown) { if (typeof data === 'string') { const frame = JSON.parse(data); if (frame.type === 'size') heard.push({ at: Date.now(), size: `${frame.cols}x${frame.rows}` }); } } });
  let other: pty.IPty | undefined;
  try {
    await tmux(config, ['new-session', '-d', '-x', '80', '-y', '24', '-s', 'typing', 'cat']);
    await tmux(config, ['set-window-option', '-t', '=typing:', 'window-size', 'latest']);
    const [id, sessionId] = (await tmux(config, ['display-message', '-p', '-t', '=typing:', '#{pane_id} #{session_id}'])).trim().split(' ');
    const board = { config, pane: () => ({ id, sessionId, cols: 80, rows: 24 }), card: () => undefined } as unknown as BoardService;
    await bridge(board, 'typing', ws as unknown as WebSocket, true, { cols: 120, rows: 40 });
    other = pty.spawn('tmux', ['-L', socket, 'attach-session', '-t', 'typing'], { cols: 44, rows: 30, name: 'xterm-256color', env });
    const last = () => heard.at(-1)?.size, wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    await wait(700); other.write('x');
    for (let i = 0; i < 100 && last() !== '44x30'; i++) await wait(50);
    assert.equal(last(), '44x30', 'the other screen has the window'); await wait(700);
    const from = Date.now();
    for (let i = 0; last() !== '120x40' && Date.now() - from < 4000; i++) { ws.emit('message', JSON.stringify({ type: 'input', data: 'a' })); await wait(gaps[i % gaps.length]); }
    assert.equal(last(), '120x40'); assert.ok(heard.at(-1)!.at - from < 2000, `${heard.at(-1)!.at - from} ms`);
  } finally { ws.emit('close'); other?.kill(); await tmux(config, ['kill-server']).catch(() => {}); }
});
