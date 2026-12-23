import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { tmux } from '../src/tmux.js';
import { protocolDir } from '../src/protocol/client.js';
import type { Config } from '../src/config.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = 'test-recovery-' + process.pid;
const key = 'send-123456', text = 'Review the sample';
const unknown = [409, { error: 'delivery uncertain' }];
const reused = [409, { error: 'key reused' }];
const ok = [200, { ok: true }];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(t: TestContext, protocol = false, env = '') {
  const dir = await mkdtemp(join(tmpdir(), 'send-'));
  const config: Config = { listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, timezone: 'UTC',
    boards: [{ id: 'work', name: 'Work', groups: ['you', 'working', 'rest'], columns: ['You', 'Working', 'Rest'], default: true }],
    agents: { claude: { label: 'Test', process: 'fixture', models: ['test'], homesGlob: dir, homeEnv: 'CLAUDE_CONFIG_DIR', launch: 'false' } } };
  const path = join(dir, 'state.json'), log = join(dir, 'keys');
  const shutdown: (() => Promise<void>)[] = [];
  t.after(async () => {
    // TestContext runs after hooks in registration order. Stop every poller
    // and drain any pass already writing before removing the shared store.
    await Promise.all(shutdown.map(close => close()));
    await tmux(config, ['kill-server']).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const initial = new Store(path);
  const journal = protocolDir(initial, 'sample');
  const transcript = join(dir, 'projects', 'sample', 'example.jsonl');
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
    await wait(250);
  }
  async function restart() {
    const store = new Store(path); await store.load();
    const board = new BoardService(config, store); await board.refresh();
    const http = createHttp(board);
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
    shutdown.push(async () => {
      await new Promise<void>(resolve => http.close(() => resolve()));
      // The first pass can still be appending sleeper.jsonl after refresh resolves.
      while (board.refreshing() || board['sleeperRunning']) await wait(10);
    });
    async function send(input: object = {}) {
      const result = await fetch(`http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}/api/cards/sample/send`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idempotencyKey: key, text, requireComposer: true, ...input }),
      });
      return [result.status, await result.json()];
    }
    return { send, board, store, http };
  }
  return { restart, transcript, log, journal };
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
  const { restart } = await fixture(t, false, 'FAKE_DIALOG_ON_PASTE=1');
  const { send, store } = await restart();
  assert.deepEqual(await send(), [409, { error: 'screen blocked' }]);
  assert.deepEqual(Object.keys(store.sendKeys), []);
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

test('the recovery fixture stops polling before removing its state directory', async t => {
  const f = await fixture(t);
  const { http, store, board } = await f.restart();
  let stoppedBeforeRemoval = false;
  http.once('close', () => { stoppedBeforeRemoval = existsSync(store.path); });
  t.after(() => {
    assert.equal(stoppedBeforeRemoval, true);
    assert.equal(board['sleeperRunning'], false);
    assert.equal(existsSync(join(store.path, '..')), false);
  });
});
