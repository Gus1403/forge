import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitForSessionReady } from '../src/sessions.js';
import { panes, tmux } from '../src/tmux.js';
import type { BoardService } from '../src/cards.js';
import type { Config } from '../src/config.js';

test('a new Codex thread accepts its folder trust prompt and reaches the composer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-codex-trust-'));
  const prior = process.env.FORJA_TMUX_SOCKET;
  process.env.FORJA_TMUX_SOCKET = `forja-codex-trust-${process.pid}`;
  const config = { agents: { codex: { process: 'codex' } } } as unknown as Config;
  try {
    const fake = join(dir, 'fake.mjs');
    await writeFile(fake, `process.stdout.write('Trust this folder? Codex can read, edit, and run files here.\\n' + Array.from({length:15}, (_, n) => '  explanation ' + n + '\\n').join('') + '› 1. Trust and continue\\n  2. Do not trust\\nenter continue · esc skip\\n'); process.stdin.once('data', () => { process.stdout.write('\\x1b[2J\\x1b[H› Ask Codex to do anything\\n'); }); setInterval(() => {}, 1000);`);
    await tmux(config, ['new-session', '-d', '-s', 'trust', '-x', '100', '-y', '30', '-c', dir, `exec node '${fake}'`]);
    const pane = (await panes(config)).find(item => item.session === 'trust');
    assert.ok(pane);
    const card = { agent: 'codex', agentState: 'idle' };
    const board = { config, pane: () => pane, card: () => card, refresh: async () => {} } as unknown as BoardService;
    assert.equal(await waitForSessionReady(board, 'trust', 'codex'), card);
  } finally {
    await tmux(config, ['kill-server']).catch(() => {});
    if (prior === undefined) delete process.env.FORJA_TMUX_SOCKET; else process.env.FORJA_TMUX_SOCKET = prior;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a created Claude pane reaches its composer while a board inventory is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-claude-startup-'));
  const prior = process.env.FORJA_TMUX_SOCKET;
  process.env.FORJA_TMUX_SOCKET = `forja-claude-startup-${process.pid}`;
  const config = { agents: { claude: { process: 'claude' } } } as unknown as Config;
  try {
    const screen = await readFile(new URL('./fixtures/claude-screens/composer-default.txt', import.meta.url));
    const fake = join(dir, 'fake.mjs');
    await writeFile(fake, `process.stdout.write(Buffer.from('${screen.toString('base64')}', 'base64')); setInterval(() => {}, 1000);`);
    await tmux(config, ['new-session', '-d', '-s', 'startup', '-x', '120', '-y', '36', '-c', dir, `exec node '${fake}'`]);
    const card = { agent: 'claude', agentState: null };
    const board = { config, pane: () => undefined, card: () => card, refresh: async () => {} } as unknown as BoardService;
    assert.equal(await waitForSessionReady(board, 'startup', 'claude'), card);
  } finally {
    await tmux(config, ['kill-server']).catch(() => {});
    if (prior === undefined) delete process.env.FORJA_TMUX_SOCKET; else process.env.FORJA_TMUX_SOCKET = prior;
    await rm(dir, { recursive: true, force: true });
  }
});
