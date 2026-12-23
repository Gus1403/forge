import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { BoardService } from '../src/cards.js';
import { validate } from '../src/config.js';
import { tmux, send } from '../src/tmux.js';

// Kill the process, including its writer, without running any finally blocks.
// The worker boundary is simulated so the interruption is deterministic.
for (const step of ['before-stop', 'after-stop', 'before-send', 'after-first']) test('switch survives SIGKILL ' + step, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'switch-crash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { Store } from './src/store.ts';
    import { BoardService } from './src/cards.ts';
    const store = new Store(process.env.TEST_PATH);
    const card = store.cards.sample = { id: 'sample', kind: 'session', agent: 'claude', resumeHome: process.env.TEST_PATH, resumeId: 'original', updatedAt: new Date().toISOString() };
    const board = new BoardService({ boards: [], agents: {}, agentSocket: process.env.TEST_PATH + '.sock' }, store);
    board.state.cards = [card];
    const stop = where => { if (where === process.env.STEP) process.kill(process.pid, 'SIGKILL'); };
    board.pane = () => ({ id: 'pane', pid: 1 });
    board.conversationSource = () => null;
    board.sendMessageToPane = async (_, text) => stop(text === 'first' ? 'before-send' : 'after-first');
    await board.transferMessages('sample', async keep => {
      await keep([{ text: 'first' }, { text: 'second' }, { text: 'third' }]);
      stop('before-stop');
      card.resumeId = 'new-session';
      await store.save();
      stop('after-stop');
      return card;
    });
  `], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, TEST_PATH: path, STEP: step, FORJA_TMUX_SOCKET: 'crash-' + process.pid } });
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  const disk = new Store(path); await disk.load();
  const lines = disk.cards.sample.held!;
  assert.deepEqual(lines.map(m => m.text), step === 'after-first' ? ['second', 'third'] : ['first', 'second', 'third']);
  assert.ok(lines.slice(1).every(m => m.state === 'not_sent'));
  if (step === 'before-send' || step === 'after-first') {
    assert.equal(lines[0].state, 'uncertain');
    assert.equal(lines[0].attempt?.id, 'new-session');
  } else assert.equal(lines[0].state, 'not_sent');
});

test('SIGKILL after the first real terminal handoff leaves the unsent suffix on disk', async t => {
  delete process.env.TMUX; delete process.env.TMUX_PANE;
  process.env.FORJA_ALLOW_NO_AUTH = '1';
  process.env.FORJA_TMUX_SOCKET = 'crash-test-' + process.pid;
  const dir = await mkdtemp(join(tmpdir(), 'forja-harness-'));
  const source = await readFile(join(import.meta.dirname, 'fixtures', 'fake-switch.mjs'), 'utf8');
  for (const kind of ['claude', 'codex']) {
    await mkdir(join(dir, `.${kind}`), { recursive: true });
    const script = join(dir, `fake${kind}`);
    await writeFile(script, `#!${process.execPath}\n${source}`, { mode: 0o755 });
  }
  const config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: Object.fromEntries(['claude', 'codex'].map(kind => [kind, { label: kind, process: `fake${kind}`, models: [`${kind}-test`], homesGlob: join(dir, `.${kind}`), homeEnv: kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME', launch: `env FAKE_KIND=${kind} FAKE_LOG='${join(dir, `${kind}.log`)}' '${join(dir, `fake${kind}`)}' --model {model}`, resume: `env FAKE_KIND=${kind} FAKE_LOG='${join(dir, `${kind}.log`)}' '${join(dir, `fake${kind}`)}' --resume {id} --model {model}`, readyPattern: 'READY', workingPattern: kind === 'claude' ? 'Working…' : 'esc to interrupt' }])),
    sessionCwd: dir, agentSocket: join(dir, 'agent.sock') });
  t.after(async () => {
    await tmux(config, ['kill-server']).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const board = new BoardService(config, new Store(join(dir, 'initial.json')));
  const id = 'crash-switch';
  await tmux(config, ['new-session', '-d', '-s', id, '-c', dir,
    `exec env FAKE_KIND=claude CLAUDE_CONFIG_DIR='${join(dir, '.claude')}' FAKE_BUSY=1 FAKE_INTERRUPTIBLE=1 '${join(dir, 'fakeclaude')}' --model claude-test`]);
  for (let i = 0; i < 50 && !board.card(id)?.conversation; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    await board.refresh();
  }
  assert.equal(board.card(id)?.agent, 'claude');
  for (const word of ['first', 'second', 'third']) await send(config, board.pane(id)!.id, 'crash ' + word);
  const path = join(dir, 'crash.json');
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { Store } from './src/store.ts';
    import { BoardService } from './src/cards.ts';
    const store = new Store(process.env.TEST_PATH);
    await store.load();
    const board = new BoardService(JSON.parse(process.env.CONFIG), store);
    await board.refresh();
    const remove = board.removeHeld.bind(board);
    board.removeHeld = async (...args) => { await remove(...args); process.kill(process.pid, 'SIGKILL'); };
    await board.switchHarness('crash-switch', 'codex');
  `], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, TEST_PATH: path, CONFIG: JSON.stringify(config) }, timeout: 45000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  const disk = new Store(path); await disk.load();
  assert.deepEqual(disk.cards[id].held?.map(m => [m.text, m.state]), [['crash second', 'not_sent'], ['crash third', 'not_sent']]);
  await new BoardService(config, disk).refresh();
  const matches = (line: string) => line.startsWith('crash ');
  const log = await readFile(join(dir, 'codex.log'), 'utf8');
  assert.deepEqual(log.split('\n').filter(matches), ['crash first']);
});
