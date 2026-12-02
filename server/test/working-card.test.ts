import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { procStart } from '../src/agents.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { tmux } from '../src/tmux.js';

test('a quiet screen with old agent rows follows validated busy, and its question stays in Para ti', async () => {
  delete process.env.TMUX; delete process.env.TMUX_PANE;
  process.env.FORJA_ALLOW_NO_AUTH = '1';
  process.env.FORJA_TMUX_SOCKET = `forja-work-${process.pid}`;
  const dir = await mkdtemp(join(tmpdir(), 'forja-work-'));
  const home = join(dir, 'home');
  const script = join(dir, 'fakeclaude');
  await mkdir(join(home, 'sessions'), { recursive: true });
  await writeFile(script, '#!/bin/sh\nprintf "❯\\n1 shell, 3 monitors\\n◯ [subagent] 8m 45s\\n"\nwhile IFS= read -r line; do :; done\n');
  await chmod(script, 0o755);
  const config: Config = validate({
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Programs', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: script, workingPattern: 'esc to interrupt' } },
  });
  try {
    await tmux(config, ['new-session', '-d', '-s', 'prog-busy', '-c', dir, `exec env FAKE_HOME='${home}' '${script}'`]);
    const [pid, pane] = (await tmux(config, ['display-message', '-p', '-t', '=prog-busy:', '#{pane_pid}\t#{pane_id}'])).trim().split('\t');
    const file = join(home, 'sessions', `${pid}.json`);
    const registry = { pid: Number(pid), procStart: await procStart(Number(pid)), tmux: `prog-busy:@1.${pane}`, status: 'busy' };
    await writeFile(file, JSON.stringify(registry));
    const store = new Store(join(dir, 'state.json')); await store.load();
    const board = new BoardService(config, store); await board.refresh();
    assert.deepEqual([board.card('prog-busy')?.turn, board.card('prog-busy')?.agentState], ['working', 'busy']);
    const question = await board.ask('prog-busy', 'Approve?');
    assert.deepEqual([board.card('prog-busy')?.turn, board.card('prog-busy')?.questionsOpen], ['working', 1]);
    assert.ok(board.state.inbox.some(item => item.cardId === 'prog-busy' && item.questions.some(q => q.id === question.id)));
    await writeFile(file, JSON.stringify({ ...registry, status: 'shell' }));
    await board.refresh();
    assert.deepEqual([board.card('prog-busy')?.turn, board.card('prog-busy')?.questionsOpen], ['you', 1]);
    await board.closeQuestion(question.id, 'test complete');
    assert.notEqual(board.card('prog-busy')?.turn, 'working');
  } finally {
    await tmux(config, ['kill-server']).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
