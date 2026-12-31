import { threadSendStatus } from '../src/send-recovery.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startAgentSocket } from '../src/agent-socket.js';
import { BoardService } from '../src/cards.js';
import { validate } from '../src/config.js';
import { protocolDir, protocolRequest, protocolStatus, waitProtocolStopped } from '../src/protocol/client.js';
import { WireAgent, type WireEvent } from '../src/protocol/wire.js';
import { journal } from '../src/protocol/tasks.js';
import { createHttp } from '../src/http.js';
import { createSession } from '../src/sessions.js';
import { Store } from '../src/store.js';

const exec = promisify(execFile);
const agents = ['claude', 'codex'];
const cli = join(import.meta.dirname, '../../cli/forge');
const fixture = (kind: string) => join(import.meta.dirname, 'fixtures', kind === 'claude' ? 'fake-claude-stream.mjs' : 'fake-codex-appserver.mjs');
process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_PROTOCOL_NO_SYSTEMD = '1';

async function setup(t: TestContext, sender: string, receiver: string) {
  let elapsed = 0;
  const dir = await mkdtemp(join(tmpdir(), 'msg-'));
  process.env.FORJA_TMUX_SOCKET = 'test-' + dir.split('/').pop();
  const config = validate({
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true }, naming: { enabled: false },
    agentSocket: join(dir, 'agent.sock'), sessionCwd: dir,
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: Object.fromEntries(agents.map(kind => [kind, { label: kind, process: 'fake' + kind, protocolCommand: fixture(kind),
      models: ['test'], homesGlob: join(dir, kind + '-*'), homeEnv: kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME', launch: 'false' }])),
  });
  const until = (check: () => Promise<boolean>) => t.waitFor(async () => assert.ok(await check()), { timeout: 5000 });
  const store = new Store(join(dir, 'state.json'));
  await store.load();
  const board = new BoardService(config, store, () => new Date(Date.now() + elapsed));
  const socket = await startAgentSocket(board);
  t.after(async () => {
    await new Promise<void>(resolve => socket.close(() => resolve()));
    for (const id of ['source', 'target']) {
      await protocolRequest(store, id, { cmd: 'stop' }).catch(() => {});
      await waitProtocolStopped(store, id);
    }
    await rm(dir, { recursive: true, force: true });
  });
  for (const [name, agent] of [['source', sender], ['target', receiver]]) {
    const account = agent + (name === 'source' ? '-1' : '-2');
    await mkdir(join(dir, account));
    await createSession(board, { name, agent, account, model: 'test', task: 'context', transport: 'protocol' });
    await until(async () => (await protocolStatus(store, name))?.state === 'idle');
  }
  await board.refresh();
  const launch = JSON.parse(await readFile(join(protocolDir(store, 'source'), 'launch.json'), 'utf8'));
  const env = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, FORJA_SESSION: 'source', FORJA_SESSION_TOKEN: launch.token };
  const call = async (...args: string[]) => {
    const result = await exec(process.execPath, [cli, 'thread', ...args, '--json'], { env }).catch(error => {
      if (error.code !== 1 || !error.stdout || JSON.parse(error.stdout).state !== 'failed') throw error;
      return error;
    });
    return JSON.parse(result.stdout);
  };
  const status = () => protocolStatus(store, 'target');
  const wall = join(dir, receiver + '-2', 'limit-reached');
  return { dir, config, store, board, call, until, status, wall, advance: (ms: number) => { elapsed += ms; } };
}

for (const receiver of agents) for (const saved of ['idle', 'busy']) test(`a ${receiver} thread killed while ${saved} takes a message only once it is ready`, async t => {
  const { dir, store, board, call, until, status } = await setup(t, 'claude', receiver);
  await writeFile(join(dir, receiver + '-2', 'slow-start'), '');
  if (saved === 'busy') {
    await protocolRequest(store, 'target', { cmd: 'send', text: 'approve first' });
    await until(async () => !!(await status())?.pending);
  }
  const before = (await status())!;
  process.kill(before.pid!, 'SIGKILL');
  await until(async () => (await status())?.state === 'gone');
  await board.refresh();
  const first = await call('send', 'target', 'approve sample');
  assert.notEqual(first.state, 'failed', first.reason);
  await until(async () => !!(await status())?.pending);
  await protocolRequest(store, 'target', { cmd: 'approve', requestId: (await status())!.pending!.requestId });
  await until(async () => (await call('status', 'target', '--key', first.key)).state === 'done');
  const rows = await journal(store, 'target');
  assert.ok(rows.map(row => row.type).lastIndexOf('ready') < rows.findIndex(row => row.deliveryId && row.text?.endsWith('approve sample')));
  assert.equal((await status())?.state, 'idle');
});

for (const sender of agents) for (const receiver of agents) for (const mode of ['idle', 'busy', 'asleep', 'limit']) {
  test(`delivery ${sender} -> ${receiver} ${mode}`, async t => {
    const { dir, config, store, board, call, until, status, wall } = await setup(t, sender, receiver);
    const key = 'sample-key';
    const send = () => call('send', 'target', 'approve sample', '--key', key);
    const receipt = () => call('status', 'target', '--key', key);
    const before = (await status())!;
    const approve = async () => {
      await until(async () => !!(await status())?.pending);
      await protocolRequest(store, 'target', { cmd: 'approve', requestId: (await status())!.pending!.requestId });
    };
    const free = join(dir, receiver + '-3');
    if (mode === 'busy') {
      await protocolRequest(store, 'target', { cmd: 'send', text: 'approve first' });
      await until(async () => !!(await status())?.pending);
    } else if (mode === 'asleep') {
      await board.sleepProtocol('target');
      await waitProtocolStopped(store, 'target');
      assert.equal(board.card('target')?.agentState, 'gone');
    } else if (mode === 'limit') {
      await mkdir(free);
      await writeFile(wall, '');
      await writeFile(join(free, 'pause-continuation'), '');
      const chooser = join(dir, 'choose');
      await writeFile(chooser, `#!/bin/sh\necho '${free}'\n`, { mode: 0o755 });
      config.hooks = { pickAccount: chooser };
    }
    const [first, duplicate] = await Promise.all([send(), send()]);
    assert.equal(duplicate.key, first.key);
    const addressed = () => journal(store, 'target').then(rows => rows.filter(row => row.text === '[de source (source)] approve sample'));
    if (mode === 'busy') {
      assert.equal((await addressed()).filter(row => row.type === 'queued').length, 1);
      assert.equal((await receipt()).state, 'received');
      await approve();
    }
    await until(async () => (await addressed()).some(row => row.type === 'user'));
    assert.equal((await status())?.nativeId, before.nativeId);
    if (mode === 'limit') {
      await until(async () => (await status())?.limit?.agent === receiver && (await status())?.state === 'idle');
      const rows = await journal(store, 'target');
      const original = (await addressed()).find(row => row.type === 'user')!;
      assert.ok(original.deliveryId);
      assert.ok(rows.some(row => row.type === 'turn-end' && row.deliveryId === original.deliveryId && row.status === 'failed'));
      await board.refresh();
      await until(async () => !!(await status())?.pending);
      assert.equal(store.cards.target.resumeHome, free);
      assert.equal((await status())?.nativeId, before.nativeId);
      assert.equal((await journal(store, 'target')).filter(row => row.type === 'user' && row.text?.startsWith('[subswitch]')).length, 1);
    }
    if (mode === 'asleep' || mode === 'limit') assert.notEqual((await status())?.worker, before.worker);
    assert.equal(first.key, key);
    const working = (await receipt()).state;
    await approve();
    await until(async () => (await status())?.state === 'idle');
    assert.deepEqual([working, (await receipt()).state], ['working', 'done']);
    assert.notEqual(first.state, 'failed');
    assert.notEqual(duplicate.state, 'failed');
    assert.equal((await send()).state, 'done');
    assert.equal((await addressed()).filter(row => row.type === 'user').length, 1);
    await assert.rejects(call('send', 'target', 'changed', '--key', key), /key reused/);
    if (mode === 'idle') {
      const next = await call('send', 'target', 'sample failure');
      await until(async () => (await status())?.state === 'idle');
      const failed = await call('status', 'target', '--key', next.key);
      assert.equal(failed.state, 'failed');
      assert.equal(failed.reason, 'test rejection');
      assert.equal((await receipt()).state, 'done');
    }
  });
}

async function sameHome(t: TestContext) {
  const f = await setup(t, 'codex', 'claude');
  const chooser = join(f.dir, 'choose');
  await writeFile(chooser, `#!/bin/sh\necho '${join(f.dir, 'claude-2')}'\n`, { mode: 0o755 });
  f.config.hooks = { pickAccount: chooser };
  await writeFile(f.wall, '');
  await protocolRequest(f.store, 'target', { cmd: 'send', text: 'exhaust' });
  await f.until(async () => (await f.status())?.limit?.agent === 'claude' && (await f.status())?.state === 'idle');
  await rm(f.wall);
  const lines = async () => (await journal(f.store, 'target')).filter(row => row.type === 'user').map(row => row.text);
  return { ...f, lines };
}

test('same home accepts the owner answer immediately after a limit', async t => {
  const { board, until, lines, store } = await sameHome(t);
  const q = await board.ask('target', 'Proceed?', undefined, undefined, undefined, undefined, { silent: true });
  await board.answer('target', q.id, 'Yes');
  await until(async () => !!store.questions[q.id].closedAt || !!store.questions[q.id].pendingAnswer?.attempts);
  assert.deepEqual((await lines()).filter(line => line?.includes('[OWNER]')), ['[OWNER] Sobre «Proceed?»: Yes']);
  assert.equal(store.answers.filter(answer => answer.questionId === q.id).length, 1);
});

test('same home accepts the direct owner message immediately after a limit', async t => {
  const { board, until, lines } = await sameHome(t);
  await board.message('target', 'Proceed');
  await until(async () => (await lines()).includes('[OWNER] Proceed'));
  assert.equal((await lines()).filter(line => line === '[OWNER] Proceed').length, 1);
});

test('same home refuses a thread briefly then accepts the same key once', async t => {
  const { call, advance, until, lines } = await sameHome(t);
  const send = () => call('send', 'target', 'retry sample', '--key', 'sample-key');
  const refused = await send();
  assert.equal(refused.state, 'failed');
  assert.equal(refused.reason, 'usage limit: no account available');
  assert.equal((await call('status', 'target', '--key', 'sample-key')).reason, refused.reason);
  advance(5 * 60000);
  assert.notEqual((await send()).state, 'failed');
  await send();
  await until(async () => (await lines()).filter(line => line?.endsWith('retry sample')).length === 1);
});

test('same home retries a refused done notice on a later pass once', async t => {
  const { board, store, advance, until, lines } = await sameHome(t);
  const notices = async () => (await lines()).filter(line => line?.includes('finished sample'));
  store.cards.source.delivery = { at: board.now().toISOString(), reason: 'previous', for: ['target'] };
  const send = board.sendThreadMessage.bind(board);
  let refused = false;
  board.sendThreadMessage = async (...args) => {
    try { return await send(...args); }
    catch (error) { refused = true; throw error; }
  };
  await board.deliver('source', 'finished sample');
  await until(async () => refused);
  assert.equal((await notices()).length, 0);
  advance(5 * 60000);
  await board.refresh();
  await until(async () => (await notices()).length === 1);
  await board.refresh();
  assert.equal((await notices()).length, 1);
});

test('thread ignores a Codex completion for a different turn', async t => {
  const { board, store, status, until } = await setup(t, 'claude', 'codex');
  await board.sendThreadMessage('target', 'approve with foreign completion', 'turn-key');
  await until(async () => !!(await status())?.pending);
  const state = async () => (await threadSendStatus(board, 'target', 'turn-key')).state;
  await until(async () => (await journal(store, 'target')).some(row => row.type === 'permission'));
  // The permission row can land while the send's own receipt is still being saved.
  await until(async () => await state() === 'working');
  await protocolRequest(store, 'target', { cmd: 'approve', requestId: (await status())!.pending!.requestId });
  await until(async () => await state() === 'done');
});

for (const starter of ['owner', 'thread']) test('same home queues behind a recovered ' + starter + ' turn', async t => {
  const { board, dir, store, status, until, advance, lines } = await sameHome(t);
  const native = join(dir, 'claude-2', 'native');
  await mkdir(native, { recursive: true });
  if (starter === 'owner') await board.message('target', 'model gate');
  else {
    advance(4 * 60_000);
    await board.sendThreadMessage('target', 'model gate', 'probe-key');
  }
  assert.equal((await status())?.state, 'busy');
  assert.equal((await status())?.limit?.agent, 'claude');
  await board.sendThreadMessage('target', 'next message', 'next-key');
  assert.equal((await threadSendStatus(board, 'target', 'next-key')).state, 'received');
  await writeFile(join(native, 'target-model-release'), '');
  await until(async () => (await threadSendStatus(board, 'target', 'next-key')).state === 'done');
  assert.equal((await lines()).filter(line => line === 'next message').length, 1);
});

test('completion notice survives a non-limit refusal before dispatch', async t => {
  const { board, store, advance, until } = await setup(t, 'codex', 'claude');
  store.cards.source.delivery = { at: board.now().toISOString(), reason: 'previous', for: ['target'] };
  const guard = t.mock.method(board, 'assertNotSwitching', () => { throw new Error('switch in progress'); });
  await board.deliver('source', 'finished sample');
  await until(async () => guard.mock.callCount() > 0);
  guard.mock.restore();
  await store.save();
  const copy = new Store(store.path);
  await copy.load();
  assert.equal(Object.keys(copy.pendingDone).length, 1);
  advance(61_000);
  await board.refresh();
  const notices = async () => (await journal(store, 'target')).filter(row => row.type === 'user' && row.text?.includes('finished sample'));
  await until(async () => (await notices()).length === 1 && !Object.keys(store.pendingDone).length);
  await board.refresh();
  assert.equal((await notices()).length, 1);
});

test('thread waits for its own Claude result after a background turn', async t => {
  const { board, store, status, until } = await setup(t, 'codex', 'claude');
  await protocolRequest(store, 'target', { cmd: 'send', text: 'start notification' });
  await until(async () => (await status())?.pending?.requestId === 'background');
  await board.sendThreadMessage('target', 'approve next', 'next-key');
  if ((await status())?.pending?.requestId === 'background') {
    await protocolRequest(store, 'target', { cmd: 'approve', requestId: 'background' });
  }
  await until(async () => (await status())?.pending?.requestId === 'approval-1');
  await until(async () => (await journal(store, 'target')).filter(row => row.type === 'permission').length === 2);
  const state = async () => (await threadSendStatus(board, 'target', 'next-key')).state;
  assert.equal(await state(), 'working');
  await protocolRequest(store, 'target', { cmd: 'approve', requestId: 'approval-1' });
  await until(async () => await state() === 'done');
});

for (const route of ['board', 'http', 'failed readiness']) test(route === 'failed readiness'
  ? 'continuation survives a failed readiness check after resume'
  : 'owner goes first on a protocol account move via ' + route, async t => {
  const { dir, board, config, status, store, until, wall } = await setup(t, 'codex', 'claude');
  await writeFile(wall, '');
  await board.sendThreadMessage('target', 'original task', 'original-key');
  await until(async () => (await status())?.limit?.agent === 'claude' && (await status())?.state === 'idle');
  // The worker can report idle before the failed turn is durable. The
  // owner's send checks both before it starts a move.
  await until(async () => (await journal(store, 'target')).some(row => row.type === 'turn-end' && row.status === 'failed'));
  const free = join(dir, 'claude-3'), chooser = join(dir, 'choose');
  await mkdir(free);
  await writeFile(chooser, `#!/bin/sh\necho '${free}'\n`, { mode: 0o755 });
  config.hooks = { pickAccount: chooser };
  if (route === 'failed readiness') {
    const wake = board.wakeReady.bind(board);
    t.mock.method(board, 'wakeReady', async (...args: Parameters<typeof wake>) => {
      await wake(...args);
      throw new Error('session not running');
    });
    await assert.rejects(board.message('target', 'approve change'), /session not running/);
    await until(async () => (await threadSendStatus(board, 'target', 'original-key')).state === 'done');
    const users = (await journal(store, 'target')).filter(row => row.type === 'user');
    assert.equal(users.filter(row => row.text?.startsWith('[subswitch]')).length, 1);
    assert.ok(!users.some(row => row.text?.endsWith('approve change')));
    return;
  }
  if (route === 'board') await board.message('target', 'approve change');
  else {
    const http = createHttp(board);
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
    t.after(() => http.close());
    const { port } = http.address() as import('node:net').AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/cards/target/send`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'approve change', idempotencyKey: 'owner-key' }),
    });
    assert.equal(response.status, 200);
  }
  await until(async () => !!(await status())?.pending);
  const turns = async () => (await journal(store, 'target')).filter(row => row.type === 'user').map(row => row.text);
  await until(async () => (await turns()).some(line => line?.endsWith('approve change')));
  assert.equal(store.cards.target.resumeHome, free);
  assert.deepEqual((await turns()).slice(2), [route === 'board' ? '[OWNER] approve change' : 'approve change']);
  await protocolRequest(store, 'target', { cmd: 'approve', requestId: (await status())!.pending!.requestId });
  await until(async () => (await threadSendStatus(board, 'target', 'original-key')).state === 'done');
  assert.equal((await turns()).filter(line => line?.startsWith('[subswitch]')).length, 1);
});

test('completion notice expires once after 24 hours of refusals', async t => {
  const { board, store, advance, until } = await setup(t, 'codex', 'claude');
  store.cards.source.delivery = { at: board.now().toISOString(), reason: 'previous', for: ['target'] };
  const refuse = t.mock.method(board, 'assertNotSwitching', () => { throw new Error('cannot wake'); });
  const errors = t.mock.method(console, 'error', () => {});
  await board.deliver('source', 'finished sample');
  await until(async () => Object.keys(store.pendingDone).length === 1);
  advance(23 * 3600_000);
  await board.refresh();
  await until(async () => refuse.mock.callCount() === 2);
  await store.save();
  const copy = new Store(store.path);
  await copy.load();
  assert.equal(Object.keys(copy.pendingDone).length, 1);
  store.pendingDone = copy.pendingDone;
  advance(3600_000);
  await board.refresh();
  advance(9 * 24 * 3600_000);
  await board.refresh();
  assert.equal(refuse.mock.callCount(), 2);
  assert.equal(Object.keys(store.pendingDone).length, 0);
  assert.equal(errors.mock.calls.filter(call => /done notice.*expired/.test(String(call.arguments[0]))).length, 1);
  await store.save();
  await copy.load();
  assert.equal(Object.keys(copy.pendingDone).length, 0);
});

for (const prompt of ['notice only', 'stray assistant', 'stray assistant silent', 'start notification']) test('Claude background frames: ' + prompt, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wire-'));
  const events: WireEvent[] = [];
  const agent = new WireAgent({ kind: 'claude', command: fixture('claude'), cwd: dir, home: dir,
    homeEnv: 'CLAUDE_CONFIG_DIR', model: 'test', card: 'target', token: 'test' }, event => { events.push(event); });
  t.after(async () => { agent.stop(); await rm(dir, { recursive: true, force: true }); });
  await agent.start();
  await agent.send(prompt, [], 'first');
  await t.waitFor(() => assert.ok(prompt === 'notice only' ? events.some(e => e.type === 'task-notification')
    : events.filter(e => e.state === 'busy').length === 2));
  assert.equal(agent.working, prompt !== 'notice only');
  const next = await agent.send('approve next', [], 'next');
  assert.equal(next.queued, prompt !== 'notice only');
  if (next.queued) await agent.interrupt();
  await t.waitFor(() => assert.ok(events.some(e => e.requestId === 'approval-1')), { timeout: 15_000 });
  assert.equal(agent.queued.length, 0);
  const ends = () => events.filter(e => e.type === 'turn-end' && e.deliveryId === 'next').map(e => e.status);
  assert.deepEqual(ends(), []);
  await agent.decide('approval-1', 'approve');
  await t.waitFor(() => assert.deepEqual(ends(), ['completed']));
  assert.equal(agent.working, false);
});
