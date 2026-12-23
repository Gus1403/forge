import test from 'node:test';
import assert from 'node:assert/strict';
import pty from 'node-pty';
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
