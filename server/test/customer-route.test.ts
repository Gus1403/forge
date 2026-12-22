import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
import { tmux } from '../src/tmux.js';
import type { Config } from '../src/config.js';

process.env.FORJA_TMUX_SOCKET = 'test-owner-route-' + process.pid;
for (const state of ['asleep', 'awake', 'never started']) test('owner route ' + state, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'routes-'));
  const wakeCustomer = join(dir, 'wake'), messageSession = join(dir, 'message'), log = join(dir, 'calls');
  const agent = join(dir, 'fixture');
  const config: Config = {
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, timezone: 'UTC',
    agents: { claude: { label: 'Test', process: 'fixture', models: ['test'], homesGlob: dir, homeEnv: 'FIXTURE', launch: agent, readyPattern: 'READY' } },
    boards: [{ id: 'work', name: 'Work', groups: ['you', 'working', 'rest'], columns: ['You', 'Working', 'Rest'], default: true, customers: true }],
    hooks: { wakeCustomer, messageSession },
  };
  t.after(async () => { await tmux(config, ['kill-server']).catch(() => {}); await rm(dir, { recursive: true, force: true }); });
  const script = (path: string, lines: string) => writeFile(path, '#!/bin/sh\nset -e\n' + lines + '\n', { mode: 0o700 });
  await script(agent, 'echo READY; read -r line');
  await script(wakeCustomer, `echo wake >> '${log}'
tmux -L "$FORJA_TMUX_SOCKET" new-session -d -s "$1" '${agent}'
echo awake >> '${log}'`);
  await script(messageSession, `echo "hook $2" >> '${log}'`);
  const store = new Store(join(dir, 'state.json')), at = new Date().toISOString();
  store.cards.sample = { id: 'sample', kind: 'session', board: 'work', updatedAt: at, goneSince: at,
    ...(state === 'never started' ? {} : { agent: 'claude', resumeHome: dir, resumeId: 'missing' }),
    ...(state === 'asleep' ? { sleptAt: at } : {}) };
  if (state === 'awake') await tmux(config, ['new-session', '-d', '-s', 'sample', agent]);
  const board = new BoardService(config, store);
  await board.refresh();
  board.sendMessageToPane = async (_, line) => { await writeFile(log, 'pane ' + line + '\n', { flag: 'a' }); };
  await board.message('sample', 'hello');
  const calls = (await readFile(log, 'utf8')).trim().split('\n');
  console.log(state, calls);
  assert.deepEqual(calls, state === 'awake' ? ['pane [OWNER] hello'] : [...(state === 'asleep' ? ['wake', 'awake'] : []), 'hook [OWNER] hello']);
});
