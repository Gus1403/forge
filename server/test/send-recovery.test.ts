import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { parseClaudeScreen } from '../src/claude-screen.js';
import { automaticSend } from '../src/conversation-parity.js';
import { runRoutine } from '../src/agent-socket.js';
import { paneScreen, tmux } from '../src/tmux.js';
import { protocolDir } from '../src/protocol/client.js';
import type { Config } from '../src/config.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';
let socket = 0;
const key = 'send-123456', text = 'Review the sample';
const unknown = [409, { error: 'delivery uncertain' }];
const reused = [409, { error: 'key reused' }];
const ok = [200, { ok: true }];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(t: TestContext, protocol = false, env = '') {
  process.env.FORJA_TMUX_SOCKET = `test-recovery-${process.pid}-${++socket}`;
  const dir = await mkdtemp(join(tmpdir(), 'send-'));
  const config: Config = { listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, timezone: 'UTC',
    boards: [{ id: 'work', name: 'Work', groups: ['you', 'working', 'rest'], columns: ['You', 'Working', 'Rest'], default: true }],
    agents: { claude: { label: 'Test', process: 'fixture', models: ['test'], homesGlob: dir, homeEnv: 'CLAUDE_CONFIG_DIR', launch: 'false' } } };
  const path = join(dir, 'state.json'), log = join(dir, 'keys');
  t.after(async () => { await tmux(config, ['kill-server']).catch(() => {}); await rm(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const initial = new Store(path);
  const journal = protocolDir(initial, 'sample');
  const transcript = join(dir, 'projects', 'sample', 'example.jsonl');
  async function waitScreen(kind: string) {
    const end = Date.now() + 8000;
    while (parseClaudeScreen(await paneScreen(config, 'sample')).screen.kind !== kind) {
      assert.ok(Date.now() < end, 'waiting for ' + kind);
      await wait(50);
    }
  }
  if (protocol) {
    await mkdir(journal, { recursive: true });
    initial.cards.sample = { id: 'sample', board: 'work', agent: 'claude', kind: 'session', transport: 'protocol', resumeId: 'native', updatedAt: new Date().toISOString() };
    await initial.save();
  } else {
    await mkdir(join(dir, 'projects', 'sample'), { recursive: true });
    await mkdir(join(dir, 'sessions'));
    await writeFile(transcript, JSON.stringify({ type: 'user', timestamp: '2020-01-01T00:00:00Z', message: { content: text } }) + '\n');
    await writeFile(join(dir, 'fixture'), '#!' + process.execPath + '\n' + await readFile(join(import.meta.dirname, 'fixtures/fake-claude.mjs'), 'utf8'), { mode: 0o700 });
    await tmux(config, ['new-session', '-d', '-s', 'sample', '-x', '120', '-y', '40', '-c', dir,
      `exec env CLAUDE_CONFIG_DIR=${dir} FAKE_CLAUDE_LOG=${log} ${env} ${dir}/fixture`]);
    const pid = (await tmux(config, ['display-message', '-p', '-t', 'sample', '#{pane_pid}'])).trim();
    await writeFile(join(dir, 'sessions', pid + '.json'), JSON.stringify({ sessionId: 'example' }));
    await waitScreen('composer');
  }
  async function restart() {
    const store = new Store(path); await store.load();
    const board = new BoardService(config, store); await board.refresh();
    const http = createHttp(board);
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>(resolve => http.close(() => resolve())));
    async function send(input: object = {}) {
      const result = await fetch(`http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}/api/cards/sample/send`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idempotencyKey: key, text, requireComposer: true, ...input }),
      });
      return [result.status, await result.json()];
    }
    return { send, board, store };
  }
  return { restart, transcript, log, journal, waitScreen };
}

for (const swallowed of [false, true]) test('terminal recovery after Enter and restart, swallowed=' + swallowed, async t => {
  const f = await fixture(t, false, swallowed ? 'FAKE_SWALLOW_ENTER=1' : '');
  const first = await f.restart();
  if (!swallowed) first.board.assertLiveTerminal = async () => { throw new Error('session not running'); };
  assert.deepEqual(await first.send(), unknown);
  await wait(250);
  const { send } = await f.restart();
  assert.deepEqual(await send({ text: 'edited' }), reused);
  const row = (type: string) => JSON.stringify({ type, timestamp: new Date().toISOString(), message: { content: text } }) + '\n';
  if (!swallowed) {
    await appendFile(f.transcript, row('assistant'));
    await writeFile(join(f.transcript, '..', 'other.jsonl'), row('user'));
    assert.deepEqual(await send(), unknown, 'old user row, assistant echo and unrelated file prove nothing');
    await appendFile(f.transcript, row('user'));
  }
  assert.deepEqual(await send(), ok);
  assert.deepEqual(await send(), ok);
  await wait(250);
  assert.deepEqual((await readFile(f.log, 'utf8')).split('\n').filter(line => line.startsWith('line:')), ['line:' + text]);
});

test('refusals leave no reservation, changed text cannot join or replay', async t => {
  const { restart } = await fixture(t);
  const { send, store } = await restart();
  for (const fields of [{ text: 17 }, { sessionId: 'wrong' }, { uploadIds: ['expired'] }, { expectedScreenNonce: 'old' }]) {
    assert.equal((await send(fields))[0], 'text' in fields ? 400 : 409);
    assert.deepEqual(Object.keys(store.sendKeys), []);
  }
  const first = send();
  await wait(120);
  assert.deepEqual(await send({ text: 'changed' }), reused);
  assert.deepEqual(await first, ok);
  assert.deepEqual(await send({ text: 'changed' }), reused);
  assert.deepEqual(await send({ uploadIds: ['new'] }), reused);
});

test('a dialog appearing after paste but before Enter releases the key', async t => {
  const { restart, waitScreen } = await fixture(t, false, 'FAKE_DIALOG_ON_PASTE=1');
  const { send, store } = await restart();
  const sending = send();
  await waitScreen('question');
  assert.deepEqual(await sending, [409, { error: 'screen blocked' }]);
  assert.deepEqual(Object.keys(store.sendKeys), []);
});

for (const kind of ['permission', 'question']) test('Enter race during reservation save: ' + kind, async t => {
  const f = await fixture(t, false, 'FAKE_TOGGLE_DIALOG=' + kind);
  const { board, store, send } = await f.restart();
  const toggle = () => process.kill(board.pane('sample')!.pid, 'SIGUSR2');
  const save = store.save.bind(store);
  store.save = async () => {
    if (Object.values(store.sendKeys).some(entry => entry.attempt)) {
      store.save = save;
      toggle();
      await f.waitScreen(kind);
    }
    await save();
  };
  const result = await send();
  const log = await readFile(f.log, 'utf8').catch(() => '');
  assert.deepEqual({ result, log }, { result: [409, { error: 'screen blocked' }], log: '' });
  assert.deepEqual(Object.keys(store.sendKeys), []);
  toggle();
  await f.waitScreen('composer');
  const retry = await f.restart();
  assert.deepEqual(Object.keys(retry.store.sendKeys), []);
  assert.deepEqual(await retry.send(), ok);
  assert.deepEqual(await retry.send(), ok);
  assert.deepEqual((await readFile(f.log, 'utf8')).split('\n').filter(line => line.startsWith('line:')), ['line:' + text]);
});

for (const kind of ['permission', 'question']) test('a slash command cannot use a ' + kind + ' as submission evidence', async t => {
  const f = await fixture(t, false, 'FAKE_DIALOG_ON_ENTER=' + kind);
  const { send } = await f.restart();
  assert.deepEqual(await send({ text: '/model' }), unknown);
  await f.waitScreen(kind);
  assert.deepEqual((await readFile(f.log, 'utf8')).split('\n').filter(line => line.startsWith('key:')), ['key:"\\r"']);
});

for (const record of [true, false]) test('Enter race after submit: record=' + record, async t => {
  const f = await fixture(t, false, 'FAKE_CLAUDE_TRANSCRIPT=$PWD/projects/sample/example.jsonl FAKE_DIALOG_ON_ENTER=' + (record ? 'record' : 'missing'));
  const { send } = await f.restart();
  assert.deepEqual(await send(), record ? ok : unknown);
  await f.waitScreen('permission');
  assert.equal((await readFile(f.transcript, 'utf8')).trim().split('\n').length, record ? 2 : 1, 'wait for fresh evidence before success');
  assert.deepEqual(await send(), record ? ok : unknown);
  assert.deepEqual((await readFile(f.log, 'utf8')).split('\n').filter(line => line.startsWith('key:')), ['key:"\\r"']);
});

test('protocol timeout, restart, unknown, journal acceptance and fenced refusal', async t => {
  const f = await fixture(t, true);
  let attempts = 0, token = '', refused = false;
  const worker = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', data => {
      const req = JSON.parse(data.toString());
      const reply = (result: object) => socket.end(JSON.stringify({ id: req.id, result }) + '\n');
      if (req.cmd === 'status') return reply({ worker: 'original', state: 'idle', seq: 4, nativeId: 'native' });
      if (req.cmd === 'delivery') return reply({ worker: 'original', nativeId: 'native', refused });
      if (req.cmd === 'send') {
        attempts++; token = req.deliveryId;
        if (attempts === 1) return; // consumed, reply lost
        if (attempts === 2) return socket.end(JSON.stringify({ id: req.id, error: 'failed' }) + '\n');
        reply({ queued: false });
      }
    });
  });
  await new Promise<void>(resolve => worker.listen(join(f.journal, 'control.sock'), resolve));
  t.after(() => { worker.close(); });
  const first = await f.restart();
  assert.deepEqual(await first.send(), unknown);
  const { send } = await f.restart();
  assert.deepEqual(await send(), unknown);
  assert.deepEqual(await send({ text: 'changed' }), reused);
  const line = (deliveryId: string) => JSON.stringify({ type: 'queued', text, deliveryId, at: new Date().toISOString(), seq: 5 }) + '\n';
  const file = join(f.journal, 'events.jsonl.1');
  await writeFile(file, line('unrelated'));
  assert.deepEqual(await send(), unknown);
  await appendFile(file, line(token));
  assert.deepEqual(await send(), [200, { queued: true }]);
  assert.equal(attempts, 1);
  const next = { idempotencyKey: 'second-key' };
  assert.deepEqual(await send(next), unknown);
  refused = true;
  assert.deepEqual(await send(next), [200, { queued: false }]);
  assert.equal(attempts, 3);
});

test('protocol refusal before dispatch frees the key, an ordinary error with the same words does not', async t => {
  const f = await fixture(t, true);
  let count = 0;
  const worker = createServer(socket => {
    socket.once('data', data => {
      const req = JSON.parse(data.toString());
      const status = { state: 'idle', seq: 1, nativeId: 'native' };
      const response = req.cmd === 'status' ? { result: status } : { error: 'session not running', refused: ++count === 1 };
      socket.end(JSON.stringify({ id: req.id, ...response }) + '\n');
    });
  });
  await new Promise<void>(resolve => worker.listen(join(f.journal, 'control.sock'), resolve));
  t.after(() => { worker.close(); });
  const first = await f.restart();
  assert.deepEqual(await first.send(), [404, { error: 'session not running' }]);
  assert.deepEqual(Object.keys(first.store.sendKeys), []);
  const edited = { text: 'edited' };
  const { send } = await f.restart();
  assert.deepEqual(await send(edited), unknown);
  assert.deepEqual(await send(edited), unknown);
  assert.equal(count, 2);
  await writeFile(join(f.journal, 'events.jsonl'), JSON.stringify({ type: 'user', seq: 2, at: new Date().toISOString(), text: edited.text }) + '\n');
  assert.deepEqual(await send(edited), [200, { queued: false }]);
  assert.equal(count, 2);
});

for (const source of [true, false]) test('blank redraw after Enter, source=' + source, async t => {
  const f = await fixture(t, false, 'FAKE_BLANK=450');
  const { board, send } = await f.restart();
  if (source) assert.deepEqual(await send(), ok);
  else await automaticSend(board.config, board.pane('sample')!.id, text);
  assert.equal(parseClaudeScreen(await paneScreen(board.config, 'sample')).draft, '');
  assert.deepEqual((await readFile(f.log, 'utf8')).match(/^line:.*$/gm), ['line:' + text]);
});

test('blank beyond the deadline keeps the unkeyed result without another Enter', async t => {
  const f = await fixture(t, false, 'FAKE_BLANK=5000');
  const { board } = await f.restart();
  await automaticSend(board.config, board.pane('sample')!.id, text);
  assert.deepEqual((await readFile(f.log, 'utf8')).match(/^key:.*$/gm), ['key:"\\r"']);
});

test('owner answer stays pending without a second attempt after an uncertain Enter', async t => {
  const f = await fixture(t, false, 'FAKE_DIALOG_ON_ENTER=missing FAKE_TOGGLE_DIALOG=permission');
  const { store, board } = await f.restart();
  const question = await board.ask('sample', 'Which sample?', undefined, undefined, undefined, undefined, { silent: true });
  const q = store.questions[question.id];
  q.pendingAnswer = { text: 'First', via: 'board', at: board.now().toISOString() };
  await board['deliverPendingAnswer'](q.id);
  process.kill(board.pane('sample')!.pid, 'SIGUSR2');
  await f.waitScreen('composer');
  const later = new BoardService(board.config, new Store(store.path), () => new Date(Date.now() + 11000));
  await later.store.load();
  await later.refresh();
  const deadline = Date.now() + 8000;
  while (later['answering'].has(q.id)) { assert.ok(Date.now() < deadline); await wait(50); }
  assert.deepEqual((await readFile(f.log, 'utf8')).match(/^line:.*$/gm)?.length, 1);
  assert.equal(later.store.questions[q.id].pendingAnswer?.text, 'First');
  assert.equal(later.store.questions[q.id].pendingAnswer?.nextAt, undefined);
});

test('failed save on key release preserves refusal and permits same-key retry', async () => {
  const store = new Store();
  let writes = 0;
  store.save = async () => { if (++writes === 2) throw new Error('write failed'); };
  const refusal = new Error('screen blocked');
  await assert.rejects(store.sendOnce('sample', key, { text }, async () => assert.fail(), async reserve => {
    await reserve!({ transport: 'terminal', pane: '%1', pid: 1, session: 'sample', created: '1', composed: text }, async () => { throw refusal; });
  }), error => error === refusal);
  assert.deepEqual(Object.keys(store.sendKeys), []);
  assert.deepEqual(await store.sendOnce('sample', key, { text }, async () => assert.fail(), async () => ok), ok);
});

test('a running Codex routine receives its prompt without a Claude composer', async t => {
  const f = await fixture(t);
  const { board } = await f.restart();
  board.config.routines = [{ id: 'check', session: 'sample', name: 'Check', cadence: 'daily', agent: 'codex', prompt: text }];
  const card = { ...board.card('sample')!, agent: 'codex' };
  board.card = () => card;
  board.refresh = async () => board.state;
  await runRoutine(board, 'check', undefined, 0, async () => true);
  await f.waitScreen('running');
  assert.deepEqual((await readFile(f.log, 'utf8')).match(/^line:.*$/gm), ['line:' + text]);
});

test('uncertain routine submission schedules no recovery run', async t => {
  const { board, store } = await (await fixture(t)).restart();
  board.config.boards.push({ id: 'runs', name: 'Runs', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true });
  const { id } = await board.automations.create({ name: 'Review', schedule: { kind: 'manual' } });
  t.mock.method(board, 'startRoutineSession', async () => { throw new Error('delivery uncertain'); });
  await assert.rejects(board.automations.run(id), /delivery uncertain/);
  assert.equal(store.automations[id].lastRun?.status, 'failed');
  assert.equal(store.automations[id].lastRun?.retryAt, undefined);
});
