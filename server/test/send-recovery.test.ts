import { threadSendStatus } from '../src/send-recovery.js';
import { chunkedUpload } from './upload.js';
import { writeFault } from './write-fault.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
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
  const config: Config = { agentSocket: join(dir, 'agent.sock'), conversation: { enabled: true }, listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, timezone: 'UTC',
    boards: [{ id: 'work', name: 'Work', groups: ['you', 'working', 'rest'], columns: ['You', 'Working', 'Rest'], default: true }],
    agents: { claude: { label: 'Test', process: 'fixture', models: ['test'], homesGlob: dir, homeEnv: 'CLAUDE_CONFIG_DIR', launch: 'false' } } };
  const path = join(dir, 'state.json'), log = join(dir, 'keys');
  const shutdown: (() => Promise<void>)[] = [];
  t.after(async () => {
    // TestContext runs after hooks in registration order. Stop every poller
    // and drain any pass already writing before removing the shared store.
    await Promise.all(shutdown.map(close => close()));
    await tmux(config, ['kill-server']).catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const initial = new Store(path);
  const journal = protocolDir(initial, 'sample');
  const transcript = join(dir, 'projects', 'sample', 'example.jsonl');
  async function waitScreen(kind: string, session = 'sample') {
    const end = Date.now() + 8000;
    while (parseClaudeScreen(await paneScreen(config, session)).screen.kind !== kind) {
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
    shutdown.push(async () => {
      await new Promise<void>(resolve => http.close(() => resolve()));
      // The first pass can still be appending sleeper.jsonl after refresh resolves.
      while (board.refreshing() || board['sleeperRunning']) await wait(10);
    });
    const base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
    async function send(input: object = {}) {
      const result = await fetch(base + '/api/cards/sample/send', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idempotencyKey: key, text, requireComposer: true, ...input }),
      });
      return [result.status, await result.json()];
    }
    return { send, board, store, http, base };
  }
  return { restart, transcript, log, journal, waitScreen, dir, config };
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

const questionCall = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'ask' }] } }) + '\n';
for (const kind of ['permission', 'question']) test('a slash command cannot use a ' + kind + ' as submission evidence', async t => {
  const f = await fixture(t, false, 'FAKE_DIALOG_ON_ENTER=' + kind);
  const { send } = await f.restart();
  if (kind === 'question') await appendFile(f.transcript, questionCall);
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

const answerLine = '[OWNER] Sobre «Which sample?»: First';
const userRow = (content: string, type = 'user', timestamp = new Date().toISOString()) =>
  JSON.stringify({ type, timestamp, message: { content } }) + '\n';

async function uncertainAnswer(t: TestContext) {
  const f = await fixture(t);
  const first = await f.restart();
  const { id } = await first.board.ask('sample', 'Which sample?', undefined, undefined, undefined, undefined, { silent: true });
  const at = first.board.now().toISOString();
  first.store.questions[id].pendingAnswer = { at, via: 'board', text: 'First', uncertain: true };
  await first.store.save();
  await appendFile(f.transcript, userRow(answerLine, 'assistant') + userRow(answerLine, 'user', '2020-01-01T00:00:00Z') + userRow(answerLine + '!'));
  await writeFile(join(f.transcript, '..', 'other.jsonl'), userRow(answerLine));
  const later = await f.restart();
  const post = (action: string) => fetch(later.base + '/api/questions/' + id + '/' + action, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(action === 'undo' ? {} : { text: 'First' }),
  });
  return { ...later, ...f, id, post };
}

test('recovery: restarted uncertainty counts as an open owner decision and permits later questions', async t => {
  const { board, id } = await uncertainAnswer(t);
  const card = board.card('sample')!, q = card.questions[0], row = board.state.inbox.find(item => item.cardId === card.id)!;
  assert.deepEqual([q.answerPending, q.answerUncertain, q.answerable, card.questionsOpen, row.priority, row.why, board.state.inboxQuestionOrder], [true, true, true, 1, 'decision', 'question', [id]]);
  const send = t.mock.method(board, 'sendMessageToPane', async () => {});
  const next = await board.ask('sample', 'Which next?', undefined, undefined, undefined, undefined, { silent: true });
  assert.equal(board.card('sample')!.questionsOpen, 2);
  await board.answerQuestion(next.id, 'Second');
  const end = Date.now() + 3000;
  while (!board.store.questions[next.id].closedAt && Date.now() < end) await wait(25);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(board.store.questions[next.id].closeReason, 'answered');
  assert.equal(board.card('sample')!.questionsOpen, 1);
});

for (const action of ['refresh', 'answer', 'undo', 'resend']) test('recovery: owner ' + action, async t => {
  const { board, id, store, transcript, log, post } = await uncertainAnswer(t);
  assert.equal(store.questions[id].closedAt, undefined);
  const sends = t.mock.method(board, 'sendMessageToPane', async () => {});
  if (action === 'refresh' || action === 'answer') await appendFile(transcript, userRow(answerLine));
  if (action === 'refresh') {
    await appendFile(transcript, userRow('x'.repeat(1100000), 'assistant'));
    await board.refresh();
  } else {
    const response = await post(action === 'undo' ? action : 'answer');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.question.answerUncertain, undefined);
    if (action !== 'undo') assert.equal(body.ok, true);
    if (action !== 'resend') assert.equal(body.question.answerPending, undefined);
  }
  const deadline = Date.now() + 3000;
  while (store.questions[id].pendingAnswer && Date.now() < deadline) await wait(30);
  assert.equal(store.questions[id].pendingAnswer, undefined);
  assert.equal(store.questions[id].closeReason, action === 'undo' ? undefined : 'answered');
  assert.deepEqual(store.answers.map(a => a.text), action === 'undo' ? [] : ['First']);
  assert.equal(sends.mock.callCount(), action === 'resend' ? 1 : 0);
  assert.equal((await readFile(log, 'utf8').catch(() => '')).includes('line:'), false);
});

for (const action of ['closeCard', 'deleteCard'] as const) test('recovery: waker and ' + action + ' ignore uncertain answer', async t => {
  const { board, store, id } = await uncertainAnswer(t);
  const card = board.card('sample')!;
  card.pending = store.cards.sample.pending = [{ noteId: 'n', title: 'work', at: '2020-01-01T00:00:00Z', by: 'owner' }];
  card.activityAt = card.pending[0].at;
  board.config.waker = { mode: 'on' };
  const sent = t.mock.method(board, 'sendMessageToPane', async () => {});
  while (board['wakerRunning']) await wait(20);
  await board['wakerPass']();
  assert.equal(sent.mock.callCount(), 1);
  assert.equal(card.questions[0].answerUncertain, true);
  board.config.boards[0].groups.push('archived');
  board.config.boards[0].columns.push('Archived');
  await board[action](card.id, true, { sessionId: card.sessionId!, sessionCreated: card.sessionCreated! });
  assert.equal(store.questions[id].closeReason, action === 'closeCard' ? 'closed' : 'deleted');
  assert.equal(store.questions[id].pendingAnswer, undefined);
});

for (const report of [true, false]) test('recovery: uncertain live automation ' + (report ? 'accepts its report' : 'keeps the overrun deadline'), async t => {
  const f = await fixture(t, false, 'FAKE_DIALOG_ON_ENTER=missing FAKE_TOGGLE_DIALOG=working');
  const { board, store } = await f.restart();
  board.config.boards.push({ id: 'runs', name: 'Runs', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true });
  const { id } = await board.automations.create({ name: 'Review', schedule: { kind: 'manual' }, maxRunMinutes: 1 });
  const item = store.automations[id];
  item.consecutiveFailures = 2;
  await tmux(board.config, ['rename-session', '-t', '=sample', item.session]);
  await board.refresh();
  await assert.rejects(board.automations.run(id), /delivery uncertain/);
  assert.match(await readFile(f.log, 'utf8'), /line:Automatización: Review/);
  const pid = board.pane('routine-' + id)!.pid;
  process.kill(pid, 'SIGUSR2');
  await f.waitScreen('composer', item.session);
  process.kill(pid, 'SIGUSR2');
  await f.waitScreen('running', item.session);
  const run = item.lastRun!;
  if (report) {
    await board.automations.done(id, 'ok', 'complete', '', run.n);
    assert.deepEqual([run.status, item.consecutiveFailures, item.enabled], ['ok', 0, true]);
  } else {
    assert.deepEqual([run.status, item.consecutiveFailures, item.enabled, run.retryAt], ['running', 2, true, undefined]);
    board['clock'] = () => new Date(Date.parse(run.startedAt) + 61000);
    await board.automations['expire'](item);
    assert.equal(run.status, 'running');
    board['clock'] = () => new Date(Date.parse(run.startedAt) + 121000);
    await board.automations['expire'](item);
    assert.equal(run.status, 'timeout');
  }
});

for (const notice of ['stale', 'republish', 'nudge']) test('recovery: recorded ' + notice + ' notice is not repeated', async t => {
  const f = await fixture(t);
  const { board, store } = await f.restart();
  const card = board.card('sample')!;
  const old = '2020-01-01T00:00:00Z';
  const q = store.questions.notice = { id: 'notice', via: 'board', session: card.id, cardId: card.id, askedAt: old, text: 'See https://example.org/pages/sample' };
  card.stuck = { code: 'job-died', label: 'sample', since: old };
  await board['stuckCounter'].sync([{ id: card.id, mark: card.stuck, state: 'none' }], old);
  const sent: string[] = [];
  t.mock.method(board, 'sendMessageToPane', async (_id: string, line: string) => {
    sent.push(line);
    throw new Error('delivery uncertain');
  });
  const pass = () => notice === 'republish' ? board['requestRepublish']('sample') : notice === 'stale' ? board['staleRecheckPass']() : board['autoNudgePass']();
  await pass();
  assert.equal(sent.length, 1);
  assert.ok(notice === 'republish' ? store.questions[q.id].republishRequestedAt : notice === 'stale' ? store.questions[q.id].recheckedAt : board['stuckCounter'].entry(card.id)?.nudgedAt);
  await appendFile(f.transcript, userRow(sent[0]));
  const later = Date.now() + 86400000;
  board['clock'] = () => new Date(later);
  await pass();
  assert.equal(sent.length, 1);
  assert.ok(notice === 'republish' ? store.questions[q.id].republishRequestedAt : notice === 'stale' ? store.questions[q.id].recheckedAt : board['stuckCounter'].entry(card.id)?.nudgedAt);
});

for (const dialog of ['menu', 'tool', 'permission']) test('recovery: slash selection ' + dialog, async t => {
  const f = await fixture(t, false, 'FAKE_DIALOG_ON_ENTER=' + (dialog === 'permission' ? 'missing' : 'selector'));
  const { send } = await f.restart();
  if (dialog === 'tool') await appendFile(f.transcript, questionCall);
  assert.deepEqual(await send({ text: '/sample' }), dialog === 'menu' ? ok : unknown);
  assert.equal((await readFile(f.log, 'utf8')).match(/^key:.*$/gm)?.length, 1);
});

test('recovery: quoted permission hint above a draft is ordinary output', () => {
  const hint = '  You can answer in a moment\n\n─────\n❯ sample\n─────\n  ⏵⏵ bypass permissions on';
  assert.equal(parseClaudeScreen('● Reply\n' + hint).draft, 'sample');
  assert.equal(parseClaudeScreen('● Reply\n  1. Yes\n  2. No\n' + hint).draft, 'sample');
  assert.equal(parseClaudeScreen('─────\n Do you want to proceed?\n   1. Yes\n   2. No\n\n' + hint).screen.kind, 'permission');
});

test('recovery: lowercase dialog hint blocks a box-shaped option', () => {
  for (const hint of ['enter to select · esc to cancel', 'esc to cancel · tab to amend']) {
    assert.equal(parseClaudeScreen('─────\n Which color?\n   1. Red\n   2. Blue\n─────\n❯ Type something\n─────\n  ' + hint).draft, null);
  }
});

for (const field of ['text', 'optionIds', 'message']) test('last pass: recorded answer conflicts with changed ' + field, async t => {
  const { board, store, id, transcript, base } = await uncertainAnswer(t);
  const q = store.questions[id];
  const input: Record<string, unknown> = { text: 'Second' };
  if (field !== 'text') {
    q.options = [{ id: 'o1', label: 'Send' }, { id: 'o2', label: 'Skip' }];
    q.pendingAnswer!.optionIds = ['o1'];
    input.text = 'First';
    input.optionIds = field === 'message' ? ['o1'] : ['o2'];
    if (field === 'message') {
      q.message = { to: 'Example', channel: 'chat', bubbles: ['Original'] };
      input.message = ['Edited'];
    }
  }
  const { line, answerText } = board['answerDelivery'](q);
  await appendFile(transcript, userRow(line));
  const send = t.mock.method(board, 'sendMessageToPane', async () => {});
  const res = await fetch(base + '/api/questions/' + id + '/answer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
  assert.deepEqual([res.status, await res.json()], [409, { error: 'already delivered' }]);
  assert.equal(q.closeReason, 'answered');
  assert.equal(q.pendingAnswer, undefined);
  assert.deepEqual(store.answers.map(a => a.text), [answerText]);
  assert.equal(send.mock.callCount(), 0);
});

test('last pass: identical resend retries the original pending answer', async t => {
  const { board, id, store, post } = await uncertainAnswer(t);
  const pending = store.questions[id].pendingAnswer!;
  Object.assign(pending, { via: 'page', attempts: 2, deliveredText: 'First with attachment' });
  const delivery = t.mock.method(board, 'sendMessageToPane', async () => { throw new Error('screen blocked'); });
  assert.equal((await post('answer')).status, 200);
  const end = Date.now() + 3000;
  while (!delivery.mock.callCount() && Date.now() < end) await wait(20);
  assert.equal(delivery.mock.callCount(), 1);
  assert.equal(store.questions[id].pendingAnswer, pending);
  assert.equal(pending.uncertain, undefined);
  assert.equal(pending.attempts, 3);
});

test('last pass: refresh parses only newly appended complete answer records', async t => {
  const { board, id, store, transcript } = await uncertainAnswer(t);
  const marker = 'already scanned tool output';
  await appendFile(transcript, userRow(marker, 'assistant'));
  await board['reconcileAnswer'](store.questions[id]);
  const parse = JSON.parse;
  let reparsed = 0;
  t.mock.method(JSON, 'parse', (line: string, reviver?: Parameters<typeof parse>[1]) => {
    if (line.includes(marker)) reparsed++;
    return parse(line, reviver);
  });
  const row = userRow(answerLine);
  await appendFile(transcript, row.slice(0, -4));
  await board['reconcileAnswer'](store.questions[id]);
  assert.equal(store.questions[id].closedAt, undefined);
  assert.equal(reparsed, 0);
  await appendFile(transcript, row.slice(-4));
  await board['reconcileAnswer'](store.questions[id]);
  assert.equal(store.questions[id].closeReason, 'answered');
});

for (const [layout, body] of [
  ['wrapped title', ' Do you want to make this edit to\n conversation-parity-long-name.ts?\n   1. Yes\n   2. Yes, allow all edits during this session\n   3. No'],
  ['long options', " Do you want to proceed?\n   1. Yes\n   2. Yes, and don't ask again for:\n      a\n      b\n      c\n      d\n      e\n      f\n   3. No"],
  ['other title', ' Claude needs your permission to use Fetch\n   1. Yes\n   2. No'],
]) test('last pass: pending permission with ' + layout, () => {
  const rule = '─'.repeat(45);
  const parsed = parseClaudeScreen([rule, body, '', '  Send or clear your message to answer · ctrl+s to stash', '', rule, '❯ sample', rule, '  ⏸ manual mode on'].join('\n'));
  assert.deepEqual([parsed.screen.kind, parsed.draft], ['permission', null]);
});

for (const action of ['open', 'draft', 'submit', 'notice', 'route', 'conflict']) test('last pass: uncertain page ' + action, async t => {
  const { board, store, id, base, transcript } = await uncertainAnswer(t);
  const q = store.questions[id];
  Object.assign(q, { storedPage: true, pageDrafts: true, notifyId: 'sample-notice', savedAnswers: 'First' });
  const send = t.mock.method(board, 'sendMessageToPane', async () => {});
  if (action === 'open') return board.openStoredPage(id);
  if (action === 'draft') {
    await board.draftPage(id, 'Draft');
    assert.equal(q.savedAnswers, 'Draft');
    assert.equal(q.pendingAnswer?.uncertain, true);
    return;
  }
  if (action === 'notice') await board.answerByNotice(undefined, q.notifyId, 'Second');
  else if (action === 'route') assert.deepEqual(await board.routePageAnswers([{ questionId: id, text: 'Second' }]), [{ questionId: id, ok: true }]);
  else {
    if (action === 'conflict') await appendFile(transcript, userRow(answerLine));
    const res = await fetch(base + '/api/pages/' + id + '/answers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Second' }) });
    if (action === 'conflict') {
      assert.deepEqual([res.status, await res.json()], [409, { error: 'already delivered' }]);
      assert.equal(q.savedAnswers, 'First');
      assert.equal(send.mock.callCount(), 0);
      assert.equal(q.closeReason, 'answered');
      return;
    }
    assert.equal(res.status, 200);
    assert.equal(q.savedAnswers, 'Second');
  }
  const end = Date.now() + 3000;
  while (!q.closedAt && Date.now() < end) await wait(20);
  assert.deepEqual(store.answers.map(a => a.text), ['Second']);
  assert.equal(send.mock.callCount(), 1);
});

for (const scenario of ['delivered', 'uncertain', 'unrelated edit']) test('write failure during answer: ' + scenario, async t => {
  const { board, store } = await (await fixture(t)).restart();
  const { id } = await board.ask('sample', 'Which sample?', undefined, undefined, undefined, undefined, { silent: true });
  const q = store.questions[id], fault = writeFault(t, store);
  const sent: string[] = [];
  let editError: unknown;
  t.mock.method(board, 'sendMessageToPane', async (_id: string, line: string) => {
    sent.push(line);
    if (scenario === 'unrelated edit') {
      fault.fail();
      await board.patch('sample', { name: 'Discard' }).catch(error => { editError = error.code; });
    } else {
      fault.fail(Infinity);
      if (scenario === 'uncertain') throw new Error('delivery uncertain');
    }
  });
  await board.answerQuestion(id, 'First');
  const idle = async () => {
    const end = Date.now() + 5000;
    while (board['answering'].has(id) || board.refreshing()) {
      assert.ok(Date.now() < end);
      await wait(20);
    }
  };
  await idle();
  assert.ok(fault.failures() > 0);
  if (scenario === 'unrelated edit') {
    assert.equal(editError, 'EISDIR');
    assert.notEqual(store.cards.sample.name, 'Discard');
  }
  if (scenario === 'delivered') {
    assert.equal(q.pendingAnswer?.sent, true);
    // Exercise every retry pass without waiting for the backoff.
    delete q.pendingAnswer!.nextAt;
  }
  for (let i = 0; i < 6; i++) {
    await board.refresh().catch(error => assert.equal(error.code, 'EISDIR'));
    await idle();
    assert.deepEqual(sent, [answerLine]);
  }
  fault.reset();
  await board.refresh(); await idle(); await store.save();
  const disk = new Store(store.path); await disk.load();
  assert.equal(store.questions[id], q);
  assert.deepEqual(sent, [answerLine]);
  if (scenario === 'uncertain') assert.equal(disk.questions[id].pendingAnswer?.uncertain, true);
  else {
    assert.equal(disk.questions[id].closeReason, 'answered');
    assert.deepEqual(disk.answers.map(answer => answer.text), ['First']);
  }
});

test('write failure at reservation leaves no Enter and no key', async t => {
  const f = await fixture(t);
  const { send, store } = await f.restart();
  const fault = writeFault(t, store);
  fault.fail(Infinity);
  assert.equal((await send())[0], 503);
  assert.ok(fault.failures() > 0);
  assert.deepEqual(Object.keys(store.sendKeys), []);
  assert.equal(await readFile(f.log, 'utf8').catch(() => ''), '');
  fault.reset();
  await store.save();
  assert.deepEqual(JSON.parse(await readFile(store.path, 'utf8')).sendKeys, {});
});

for (const release of [false, true]) test('write failure ' + (release ? 'releasing a refused key' : 'between reservation and receipt'), async t => {
  const { store } = await (await fixture(t)).restart();
  const fault = writeFault(t, store);
  const attempt = { transport: 'terminal' as const, pane: '%1', pid: 1, session: 'sample', created: '1', composed: text };
  const first = store.sendOnce('sample', key, { text }, async () => assert.fail(), async reserve => {
    await reserve!(attempt, async () => {
      fault.fail();
      if (release) throw new Error('screen blocked');
      await assert.rejects(store.save(), { code: 'EISDIR' });
    });
    return 'sent';
  });
  if (release) {
    await assert.rejects(first, /screen blocked/);
    assert.deepEqual(Object.keys(store.sendKeys), []);
  } else assert.equal(await first, 'sent');
  assert.equal(fault.failures(), 1);
  await store.save();
  const disk = new Store(store.path); await disk.load();
  let calls = 0;
  const retry = await disk.sendOnce('sample', key, { text }, async () => assert.fail(), async () => { calls++; return 'retry'; });
  assert.deepEqual([retry, calls], release ? ['retry', 1] : ['sent', 0]);
});

async function typeDraft(board: BoardService, value: string) {
  const pane = board.pane('sample')!.id;
  await tmux(board.config, ['send-keys', '-t', pane, '-l', value]);
  const end = Date.now() + 3000;
  while (parseClaudeScreen(await paneScreen(board.config, pane)).draft !== value) {
    assert.ok(Date.now() < end, 'waiting for draft');
    await wait(20);
  }
}

function hold(value: string, id = 'held-line') {
  return { text: value, id, at: new Date().toISOString(), state: 'not_sent' as const };
}
async function held(base: string, id = 'held-line', action = 'send', again = false) {
  const response = await fetch(base + '/api/cards/sample/held', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, action, again }),
  });
  return [response.status, await response.json()];
}
const statusOf = (base: string) => fetch(base + '/api/cards/sample/conversation/status').then(r => r.json());
const lines = async (log: string) => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(line => line.startsWith('line:'));
const unproven = [409, { error: 'may have arrived' }];
const missing = [404, { error: 'not held' }];

test('legacy messages survive restart, refresh preserves a live draft and only the owner sends', async t => {
  const f = await fixture(t);
  const old = new Store(join(f.dir, 'state.json'));
  old.cards.sample = { id: 'sample', kind: 'session', updatedAt: new Date().toISOString() };
  Object.assign(old.cards.sample, { pendingHarnessMessages: ['old one', 'old two'], pendingHarnessDraft: {}, pendingHarnessKey: key });
  old.sendKeys['sample\0' + key] = { at: Date.now() };
  await old.save();
  const { board, store, send, base } = await f.restart();
  await typeDraft(board, 'still writing');
  await board.refresh();
  await wait(600);
  assert.equal(parseClaudeScreen(await paneScreen(board.config, 'sample')).draft, 'still writing');
  assert.deepEqual(await lines(f.log), []);
  const status = await statusOf(base);
  assert.deepEqual(status.held.map((m: any) => [m.text, m.state]), [['old one', 'not_sent'], ['old two', 'not_sent']]);
  assert.deepEqual([status.queued, status.queuedCount], [[], 0]);
  assert.equal(board.card('sample')?.heldCount, 2);
  assert.equal(JSON.stringify(board.publicState()).includes('old one'), false);
  assert.deepEqual(await send(), ok);
  assert.deepEqual(await lines(f.log), ['line:' + text]);
  const disk = new Store(store.path); await disk.load();
  assert.deepEqual(disk.cards.sample.held, status.held);
  assert.doesNotMatch(JSON.stringify(disk.cards), /pendingHarness(Messages|Draft|Key)/);
});

test('two devices send once, cannot discard during send, and cannot send after discard', async t => {
  const f = await fixture(t);
  const { board, store, base } = await f.restart();
  store.cards.sample.held = [hold('shared'), hold('discard me', 'held-next')];
  await store.save();
  const first = held(base);
  const until = Date.now() + 5000;
  while (!board['heldActions'].size) { assert.ok(Date.now() < until); await wait(5); }
  const second = held(base);
  assert.deepEqual(await held(base, 'held-line', 'discard'), [409, { error: 'sending' }]);
  assert.deepEqual(await first, ok);
  assert.deepEqual(await second, ok);
  assert.deepEqual(await held(base), missing);
  assert.ok(store.sendKeys['sample\0held-line']?.result);
  const discard = held(base, 'held-next', 'discard');
  assert.deepEqual(await held(base, 'held-next'), missing);
  assert.deepEqual(await discard, ok);
  assert.deepEqual(await held(base, 'held-next', 'discard'), missing);
  assert.deepEqual(await lines(f.log), ['line:shared']);
  assert.equal((await statusOf(base)).held, undefined);
  assert.equal(board.card('sample')?.heldCount, undefined);
});

test('failed held writes leave the line recoverable and a refused send leaves it untouched', async t => {
  const f = await fixture(t, false, 'FAKE_TOGGLE_DIALOG=permission');
  const { board, store, base } = await f.restart();
  const line = hold('try once');
  store.cards.sample.held = [line];
  await store.save();
  const fault = writeFault(t, store);
  fault.fail();
  assert.equal((await held(base, line.id, 'discard'))[0], 503);
  process.kill(board.pane('sample')!.pid, 'SIGUSR2');
  await f.waitScreen('permission');
  assert.deepEqual(await held(base), [409, { error: 'screen blocked' }]);
  assert.deepEqual(store.cards.sample.held, [line]);
  assert.deepEqual(await lines(f.log), []);
  const later = await f.restart();
  await later.board.refresh();
  assert.doesNotMatch(await readFile(f.log, 'utf8').catch(() => ''), /permission:answered/);
  process.kill(board.pane('sample')!.pid, 'SIGUSR2');
  await f.waitScreen('composer');
  assert.deepEqual(await later.send(), ok);
  assert.deepEqual(await held(later.base), ok);
  assert.deepEqual(await lines(f.log), ['line:' + text, 'line:try once']);
});

test('write failure after transfer does not replay the confirmed prefix', async t => {
  const f = await fixture(t);
  const { board, store, base } = await f.restart();
  const fault = writeFault(t, store);
  const deliver = board.sendMessageToPane.bind(board);
  t.mock.method(board, 'sendMessageToPane', async (...args: Parameters<typeof deliver>) => { await deliver(...args); fault.fail(); });
  await assert.rejects(board['transferMessages']('sample', async keep => {
    await keep([{ text: 'first' }, { text: 'second' }]);
    return board.card('sample')!;
  }), { code: 'EISDIR' });
  assert.equal(fault.failures(), 1);
  assert.deepEqual(store.cards.sample.held?.map(m => m.text), ['second']);
  await store.save();
  await board.refresh();
  assert.deepEqual(await held(base, store.cards.sample.held![0].id), ok);
  assert.deepEqual(await lines(f.log), ['line:first', 'line:second']);
});

test('a failed snapshot leaves the source running and never enters the transfer', async t => {
  const f = await fixture(t);
  const { board, store } = await f.restart();
  const fault = writeFault(t, store);
  fault.fail();
  await assert.rejects(board['transferMessages']('sample', async keep => {
    await keep([{ text: 'first' }]);
    return assert.fail('must not stop');
  }), { code: 'EISDIR' });
  assert.equal(store.cards.sample.held, undefined);
  assert.deepEqual(await lines(f.log), []);
});

test('a wrapped uncertain line survives a refresh, then send anyway uses one fresh key', async t => {
  const f = await fixture(t, false, 'FAKE_CLIP_ROWS=5');
  const { board, store, base } = await f.restart();
  const long = 'Read the whole history of the sample carefully and '.repeat(6).trim();
  store.cards.sample.held = [{ ...hold(long), state: 'uncertain' }];
  await store.save();
  await tmux(board.config, ['send-keys', '-t', 'sample', '-l', long]);
  await wait(300);
  const draft = () => paneScreen(board.config, 'sample').then(raw => parseClaudeScreen(raw).draft);
  const before = await draft();
  assert.ok(before && before !== long);
  await board.refresh();
  assert.deepEqual(await held(base), unproven);
  assert.equal(await draft(), before);
  assert.deepEqual(await lines(f.log), []);
  assert.deepEqual(await Promise.all([held(base, 'held-line', 'send', true), held(base, 'held-line', 'send', true)]), [ok, ok]);
  assert.deepEqual(await lines(f.log), ['line:' + long]);
  assert.equal(Object.keys(store.sendKeys).length, 1);
  assert.equal(store.sendKeys['sample\0held-line'], undefined);
});

for (const value of ['leftover', 'queuedsecond', 'queued second']) test('switch leaves a preexisting draft untouched: ' + value, async t => {
  const f = await fixture(t);
  const { board, store } = await f.restart();
  await typeDraft(board, value);
  await assert.rejects(board['transferMessages']('sample', async keep => {
    await keep([{ text: 'queued second' }, { text: 'queued third' }]);
    return board.card('sample')!;
  }), /draft in composer/);
  await board.refresh();
  assert.deepEqual(store.cards.sample.held?.map(m => m.state), ['not_sent', 'not_sent']);
  assert.equal(parseClaudeScreen(await paneScreen(board.config, 'sample')).draft, value);
  assert.deepEqual(await lines(f.log), []);
});

test('an uncertain attempt clears only its own unsubmitted text', async t => {
  const f = await fixture(t, false, 'FAKE_SWALLOW_ENTER=1');
  const { board, store } = await f.restart();
  await assert.rejects(board['transferMessages']('sample', async keep => {
    await keep([{ text: 'own draft' }]);
    return board.card('sample')!;
  }), /delivery uncertain/);
  assert.equal(store.cards.sample.held?.[0].state, 'uncertain');
  assert.equal(parseClaudeScreen(await paneScreen(board.config, 'sample')).draft, '');
  assert.deepEqual(await lines(f.log), []);
});

test('one fresh original-session record clears one twin, even after restart and rebinding', async t => {
  const f = await fixture(t);
  const { board, store, base } = await f.restart();
  const at = Date.now() - 5000, value = 'repeated';
  store.cards.sample.held = ['held-one', 'held-two'].map(id => ({ ...hold(value, id), state: 'uncertain', attempt: { id: 'original', home: f.dir, at, kind: 'claude' } }));
  const file = join(f.dir, 'projects', 'sample', 'original.jsonl');
  await writeFile(file, userRow(value, 'user', new Date(at).toISOString()));
  await appendFile(f.transcript, userRow(value));
  await store.save();
  assert.deepEqual(await held(base, 'held-one'), unproven);
  await appendFile(file, userRow(value));
  assert.deepEqual(await held(base, 'held-one'), ok);
  const later = await f.restart();
  await later.board.refresh();
  assert.deepEqual(await held(later.base, 'held-two'), unproven);
  await appendFile(file, userRow(value));
  await later.board.refresh();
  const end = Date.now() + 3000;
  while (later.store.cards.sample.held) { assert.ok(Date.now() < end); await wait(10); }
  assert.deepEqual(await lines(f.log), []);
  assert.equal(board.card('sample')?.heldCount, 1);
});

test('lost protocol proof cannot block new sends and a late journal row clears only its own line', async t => {
  const f = await fixture(t, true);
  const sent: any[] = [];
  const worker = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', data => {
      const req = JSON.parse(data.toString());
      if (req.cmd === 'send') sent.push(req);
      const result = req.cmd === 'status' ? { queued: [], worker: 'next', state: 'idle', seq: 4, nativeId: 'native' } : { queued: false };
      socket.end(JSON.stringify({ id: req.id, result }) + '\n');
    });
  });
  await new Promise<void>(resolve => worker.listen(join(f.journal, 'control.sock'), resolve));
  t.after(() => { worker.close(); });
  const first = await f.restart();
  const file = join(f.dir, 'notes.txt');
  await writeFile(file, 'notes');
  first.store.cards.sample.held = [
    { ...hold('first'), state: 'uncertain', attempt: { kind: 'claude', home: f.dir, id: 'previous', at: Date.now() - 10, token: 'original' } },
    { ...hold('[de writer] second', 'held-next'), files: [file] },
  ];
  await first.store.save();
  const later = await f.restart();
  const status = await statusOf(later.base);
  assert.equal(status.held[1].from, 'writer');
  assert.equal(status.held[1].text, 'second');
  assert.deepEqual(status.held[1].files, ['notes.txt']);
  assert.equal(JSON.stringify(status.held).includes(f.dir), false);
  assert.equal(status.queuedCount, 0);
  assert.deepEqual(await held(later.base), unproven);
  for (let i = 0; i < 3; i++) assert.equal((await later.send({ idempotencyKey: 'new-send-' + i }))[0], 200);
  assert.deepEqual(sent.map(r => r.text), [text, text, text]);
  await appendFile(join(f.journal, 'events.jsonl'), JSON.stringify({ type: 'queued', text: 'first', deliveryId: 'original', at: new Date().toISOString(), seq: 5 }) + '\n');
  assert.deepEqual(await held(later.base), ok);
  assert.deepEqual(await held(later.base, 'held-next'), ok);
  assert.deepEqual(sent.map(r => r.text), [text, text, text, '[de writer] second']);
  assert.deepEqual(sent.at(-1).files, [file]);
});

test('failed wake returns the login refusal and the next send does not drain held text', async t => {
  const f = await fixture(t);
  const { board, store, send } = await f.restart();
  store.cards.sample.held = [hold('kept')];
  const pane = board.pane.bind(board);
  let gone = true, attempts = 0;
  t.mock.method(board, 'pane', (id: string) => gone ? undefined : pane(id));
  t.mock.method(board, 'wakeReady', async () => { if (!attempts++) throw new Error('login required'); gone = false; });
  assert.deepEqual(await send(), [409, { error: 'login required' }]);
  assert.deepEqual(await send(), ok);
  assert.deepEqual(await lines(f.log), ['line:' + text]);
  assert.equal(store.cards.sample.held.length, 1);
});

test('a switch never clears the owner’s edit to its unsubmitted draft', async t => {
  const f = await fixture(t, false, 'FAKE_SWALLOW_ENTER=1');
  const { board, store } = await f.restart();
  const stopped = assert.rejects(board['transferMessages']('sample', async keep => {
    await keep([{ text: 'first' }, { text: 'next' }]);
    return board.card('sample')!;
  }), /delivery uncertain/);
  const end = Date.now() + 5000;
  while (!(await readFile(f.log, 'utf8').catch(() => '')).includes('enter:swallowed')) {
    assert.ok(Date.now() < end);
    await wait(10);
  }
  await tmux(board.config, ['send-keys', '-t', 'sample', '-l', ' edit']);
  await stopped;
  await board.refresh();
  assert.equal(parseClaudeScreen(await paneScreen(board.config, 'sample')).draft, 'first edit');
  assert.deepEqual(store.cards.sample.held?.map(m => [m.text, m.state]), [['first', 'uncertain'], ['next', 'not_sent']]);
  assert.deepEqual(await lines(f.log), []);
});

for (const failSave of [false, true]) test('legacy worker cancels a failed switch with one queue owner, save failure ' + failSave, async t => {
  const f = await fixture(t, true);
  f.config.agents.codex = { ...f.config.agents.claude };
  const batch = [{ text: 'waiting', files: [join(f.dir, 'sample.txt')] }];
  let switching = false, fault: ReturnType<typeof writeFault>;
  const worker = createServer(socket => socket.once('data', data => {
    const req = JSON.parse(data.toString());
    const reply = (result: unknown, error?: string) => socket.end(JSON.stringify({ id: req.id, result, error }) + '\n');
    if (req.cmd === 'status') return reply({ state: 'idle', seq: 4, nativeId: 'native' });
    if (req.cmd === 'prepareSwitch') {
      assert.equal(Object.hasOwn(req, 'queued'), false);
      switching = true;
      if (failSave) fault.fail();
      return reply({ interrupted: true, queued: batch.splice(0) });
    }
    if (req.cmd === 'cancelSwitch') { switching = false; batch.push(...req.queued); return reply({ ok: true }); }
    if (req.cmd === 'send') return reply({ queued: false }, switching ? 'switch in progress' : undefined);
    return reply(null, 'unknown command');
  }));
  await new Promise<void>(resolve => worker.listen(join(f.journal, 'control.sock'), resolve));
  t.after(() => { worker.close(); });
  const { board, store } = await f.restart();
  fault = writeFault(t, store);
  // No resume home, so the handoff must fail before stopping the worker.
  await assert.rejects(board.switchHarness('sample', 'codex'), failSave ? /EISDIR/ : /conversation unavailable/);
  const disk = new Store(store.path); await disk.load();
  const kept = disk.cards.sample.held || [];
  assert.deepEqual([batch.length, kept.length], failSave ? [1, 0] : [0, 1]);
  assert.deepEqual([...batch, ...kept].map(({ text, files }) => [text, files]), [['waiting', [join(f.dir, 'sample.txt')]]]);
  assert.equal(switching, false);
  await board.sendThreadMessage('sample', 'next');
});

for (const rows of [5, 1]) test('uncertain switch clears only a complete wrapped draft, rows ' + rows, async t => {
  const f = await fixture(t, false, 'FAKE_SWALLOW_ENTER=1 FAKE_CLIP_ROWS=' + rows);
  const { board, store } = await f.restart();
  const long = 'Read the whole history of the sample carefully and '.repeat(7).trim();
  await assert.rejects(board['transferMessages']('sample', async keep => {
    await keep([{ text: long }]);
    return board.card('sample')!;
  }), /delivery uncertain/);
  const disk = new Store(store.path); await disk.load();
  assert.deepEqual(disk.cards.sample.held?.map(m => [m.text, m.state]), [[long, 'uncertain']]);
  const draft = parseClaudeScreen(await paneScreen(board.config, 'sample')).draft;
  if (rows === 1) { assert.ok(draft && draft.length >= 40 && long.endsWith(draft)); return; }
  assert.equal(draft, '');
  await board.sendThreadMessage('sample', 'another message');
  assert.deepEqual(await lines(f.log), ['line:another message']);
});

async function sendState(base: string, clientKey = key) {
  const response = await fetch(base + '/api/cards/sample/sends/' + clientKey);
  assert.equal(response.status, 200);
  const { keysSince, ...status } = await response.json();
  assert.equal(new Date(keysSince).toISOString(), keysSince);
  return status;
}

test('send status never submits an exact draft, even after restart', async t => {
  const f = await fixture(t, false, 'FAKE_SWALLOW_ENTER=1');
  const first = await f.restart();
  assert.deepEqual(await first.send(), unknown);
  const { base } = await f.restart();
  assert.deepEqual(await sendState(base), { state: 'uncertain' });
  assert.equal(parseClaudeScreen(await paneScreen(f.config, 'sample')).draft, text);
  const missing = await fetch(base + '/api/cards/missing/sends/' + key);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'card not found' });
});

test('send status distinguishes absent, refused, running, delivered and expired keys', async t => {
  const { send, base, store } = await (await fixture(t)).restart();
  assert.deepEqual(await sendState(base), { state: 'unknown' });
  assert.deepEqual(Object.keys(store.sendKeys), []);
  assert.equal((await send({ uploadIds: ['missing'] }))[0], 409);
  assert.deepEqual(await sendState(base), { state: 'refused' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  const inflight = store.sendOnce('sample', key, { text }, async () => null, async () => { await gate; return { ok: true }; });
  try { assert.deepEqual(await sendState(base), { state: 'sending' }); }
  finally { release(); await inflight; }
  assert.deepEqual(await sendState(base), { state: 'delivered' });
  store.sendKeys['sample\0' + key].at -= 86400001;
  assert.deepEqual(await sendState(base), { state: 'unknown' });
});

for (const protocol of [false, true]) test('send status requires the original upload and attempt, protocol=' + protocol, async t => {
  const f = await fixture(t, protocol);
  let token = '';
  if (protocol) {
    const worker = createServer(socket => socket.once('data', data => {
      const req = JSON.parse(data.toString());
      if (req.cmd === 'send') token = req.deliveryId;
      socket.end(JSON.stringify({ id: req.id, ...req.cmd === 'send' ? { error: 'lost' }
        : { result: { worker: 'original', state: 'idle', seq: 4, nativeId: 'native' } } }) + '\n');
    }));
    await new Promise<void>(resolve => worker.listen(join(f.journal, 'control.sock'), resolve));
    t.after(() => worker.close());
  }
  const first = await f.restart();
  const upload = async (value: string) => {
    const result = await chunkedUpload(first.base, 'sample', 'image.png', Buffer.from(value), { composeOnly: true });
    assert.equal(result.status, 200);
    return result.data as { uploadId: string; path: string };
  };
  const a = await upload('red'), b = await upload('tan');
  assert.notEqual(a.path, b.path);
  first.board.assertLiveTerminal = async () => { throw new Error('session not running'); };
  assert.deepEqual(await first.send({ text: '', uploadIds: [a.uploadId] }), unknown);
  assert.deepEqual(await first.send({ text: '', uploadIds: [b.uploadId] }), reused);
  const record = (file: string, deliveryId: string, seq: number) => protocol
    ? appendFile(join(f.journal, 'events.jsonl'), JSON.stringify({ type: 'user', text: '', files: [file], deliveryId, at: new Date().toISOString(), seq }) + '\n')
    : appendFile(f.transcript, userRow(file));
  await record(b.path, 'another', 5);
  const { base } = await f.restart();
  assert.deepEqual(await sendState(base, 'never-sent'), { state: 'unknown' });
  assert.deepEqual(await sendState(base), { state: 'uncertain' });
  await record(a.path, token, 6);
  assert.deepEqual(await sendState(base), { state: 'delivered' });
});

for (const recorded of [false, true]) test('answer restart between Enter and result save, recorded=' + recorded, async t => {
  const f = await fixture(t);
  const { board, store } = await f.restart();
  const { id } = await board.ask('sample', 'Which sample?', undefined, undefined, undefined, undefined, { silent: true });
  const fault = writeFault(t, store);
  const original = board.assertLiveTerminal.bind(board);
  board.assertLiveTerminal = async card => { await original(card); fault.fail(Infinity); };
  await board.answerCardQuestion(id, { text: 'First' });
  const end = Date.now() + 8000;
  while (board['answering'].has(id) || board.refreshing()) { assert.ok(Date.now() < end); await wait(20); }
  assert.ok(fault.failures());
  fault.reset();
  if (recorded) await appendFile(f.transcript, userRow(answerLine));
  const next = await f.restart();
  while (next.board['answering'].has(id)) { assert.ok(Date.now() < end); await wait(20); }
  await next.board.refresh();
  assert.deepEqual((await readFile(f.log, 'utf8')).split('\n').filter(line => line.startsWith('line:')), ['line:' + answerLine]);
  const q = next.store.questions[id];
  if (recorded) {
    assert.equal(q.closeReason, 'answered');
    assert.deepEqual(next.store.answers.map(a => a.text), ['First']);
  } else {
    assert.equal(q.pendingAnswer?.uncertain, true);
    assert.equal(next.store.answers.length, 0);
  }
});

for (const legacy of [false, true]) for (const receipt of [false, true]) test('send status assigns one terminal row once across identical attempts, receipt=' + receipt + ', legacy=' + legacy, async t => {
  const f = await fixture(t);
  const first = await f.restart();
  const fail = async () => { throw new Error('session not running'); };
  if (!receipt) first.board.assertLiveTerminal = fail;
  assert.deepEqual(await first.send({ text: 'ok' }), receipt ? ok : unknown);
  first.board.assertLiveTerminal = fail;
  const second = 'second-key';
  assert.deepEqual(await first.send({ text: 'ok', idempotencyKey: second }), unknown);
  if (legacy) {
    for (const entry of Object.values(first.store.sendKeys)) delete entry.evidence;
    await first.store.save();
  }
  await appendFile(f.transcript, userRow('ok'));
  const { base } = await f.restart();
  assert.deepEqual(await sendState(base, second), { state: 'uncertain' });
  assert.deepEqual(await sendState(base), { state: 'delivered' });
  const next = await f.restart();
  assert.deepEqual(await sendState(next.base, second), { state: 'uncertain' });
  assert.deepEqual(await next.send({ text: 'ok', idempotencyKey: second }), unknown);
  await appendFile(f.transcript, userRow('ok'));
  assert.deepEqual(await sendState(next.base, second), { state: 'delivered' });
});

test('send status follows the original session across a switch and recognizes held lines', async t => {
  const f = await fixture(t);
  const { base, board, send, store } = await f.restart();
  board.assertLiveTerminal = async () => { throw new Error('session not running'); };
  assert.deepEqual(await send(), unknown);
  board.card('sample')!.agent = 'codex';
  await writeFile(join(f.transcript, '..', 'next.jsonl'), userRow(text));
  assert.deepEqual(await sendState(base), { state: 'uncertain' });
  await appendFile(f.transcript, userRow(text));
  assert.deepEqual(await sendState(base), { state: 'delivered' });
  await assert.rejects(board['transferMessages']('sample', async (keep, detached) => {
    await keep([{ text }]); detached(); throw new Error('start failed');
  }), /start failed/);
  assert.equal(store.cards.sample.held?.length, 1);
  assert.deepEqual(await sendState(base), { state: 'delivered', held: true });
});

test('send status resets coverage after restoring an older snapshot, forgotten upload can be replaced', async t => {
  const f = await fixture(t);
  const first = await f.restart();
  const url = '/api/cards/sample/sends/' + key;
  await first.store.save();
  const older = await readFile(first.store.path);
  const start = (await (await fetch(first.base + url)).json()).keysSince;
  const upload = async (base: string) => {
    const response = await chunkedUpload(base, 'sample', 'image.png', Buffer.from('data'), { composeOnly: true });
    assert.equal(response.status, 200);
    return (response.data as { uploadId: string }).uploadId;
  };
  const id = await upload(first.base);
  const next = await f.restart();
  assert.deepEqual(await next.send({ uploadIds: [id] }), [409, { error: 'stale upload' }]);
  assert.deepEqual(await next.send({ uploadIds: [await upload(next.base)] }), ok);
  const lost = Date.now();
  await writeFile(first.store.path, older);
  const restored = await f.restart();
  const after = await (await fetch(restored.base + url)).json();
  assert.equal(after.state, 'unknown');
  assert.ok(Date.parse(after.keysSince) > Date.parse(start) && Date.parse(after.keysSince) >= lost);
});

test('protocol send status parses only appended records and waits for a complete row', async t => {
  const f = await fixture(t, true);
  const { base, store } = await f.restart();
  const file = join(f.journal, 'events.jsonl');
  const attempt = { transport: 'protocol' as const, nativeId: 'native', token: 'delivery', seq: 1, files: [], text };
  store.sendKeys['sample\0' + key] = { at: Date.now(), attempt };
  await appendFile(file, JSON.stringify({ seq: 1, at: new Date().toISOString(), type: 'user', text: text + ' other', deliveryId: attempt.token }) + '\n');
  assert.deepEqual(await sendState(base), { state: 'uncertain' });
  const marker = 'already parsed journal event';
  await writeFile(file, JSON.stringify({ type: 'item', seq: 1, text: marker }) + '\n');
  assert.deepEqual(await sendState(base), { state: 'uncertain' });
  const parse = JSON.parse;
  let reparsed = 0;
  t.mock.method(JSON, 'parse', (line: string, reviver?: Parameters<typeof parse>[1]) => {
    if (line.includes(marker)) reparsed++;
    return parse(line, reviver);
  });
  const row = JSON.stringify({ seq: 2, at: new Date().toISOString(), type: 'user', text, deliveryId: attempt.token }) + '\n';
  await appendFile(file, row.slice(0, -6));
  assert.deepEqual(await sendState(base), { state: 'uncertain' });
  await appendFile(file, row.slice(-6));
  assert.deepEqual(await sendState(base), { state: 'delivered' });
  assert.equal(reparsed, 0);
});

test('send status rejects different bytes even at the original upload path', async t => {
  const f = await fixture(t);
  const { base, board, send } = await f.restart();
  const response = await chunkedUpload(base, 'sample', 'image.png', Buffer.from('one'), { composeOnly: true });
  const { uploadId, path } = response.data as { uploadId: string; path: string };
  board.assertLiveTerminal = async () => { throw new Error('session not running'); };
  assert.deepEqual(await send({ text: '', uploadIds: [uploadId] }), unknown);
  await writeFile(path, 'two');
  await appendFile(f.transcript, userRow(path));
  assert.deepEqual(await sendState(base), { state: 'uncertain' });
});

test('only an owner may inspect send status', async t => {
  const { base } = await (await fixture(t)).restart();
  const { Auth } = await import('../src/auth.js');
  const identity = t.mock.method(Auth.prototype, 'identity', async () => null);
  const url = base + '/api/cards/sample/sends/' + key;
  assert.equal((await fetch(url)).status, 401);
  identity.mock.mockImplementation(async () => ({ email: 'service', owner: 'service:reader', exp: Infinity }));
  assert.equal((await fetch(url)).status, 403);
});

test('restart treats a legacy first delivery without a receipt as uncertain', async t => {
  const f = await fixture(t);
  const { board, store } = await f.restart();
  const { id } = await board.ask('sample', 'Which sample?', undefined, undefined, undefined, undefined, { silent: true });
  const at = new Date().toISOString();
  store.questions[id].pendingAnswer = { at, via: 'board', text: 'First', deliverAt: at };
  await store.save();
  const next = await f.restart();
  const end = Date.now() + 5000;
  while (next.board['answering'].has(id)) { assert.ok(Date.now() < end); await wait(20); }
  assert.equal(next.store.questions[id].pendingAnswer?.uncertain, true);
  assert.deepEqual(await lines(f.log), []);
  await appendFile(f.transcript, userRow(answerLine));
  await next.board.refresh();
  assert.equal(next.store.questions[id].closeReason, 'answered');
  assert.deepEqual(await lines(f.log), []);
});

for (const change of ['none', 'text', 'session', 'dialog', 'late edit']) test('swallowed answer Enter, change: ' + change, async t => {
  const f = await fixture(t, false, 'FAKE_SWALLOW_ENTER=1 FAKE_TOGGLE_DIALOG=permission');
  const { board, store } = await f.restart();
  const { id } = await board.ask('sample', 'Which sample?', undefined, undefined, undefined, undefined, { silent: true });
  const pane = board.pane('sample')!;
  const q = store.questions[id];
  q.pendingAnswer = { text: 'First', via: 'board', at: board.now().toISOString() };
  const delivery = board['deliverPendingAnswer'](id);
  const end = Date.now() + 8000;
  while (!(await readFile(f.log, 'utf8').catch(() => '')).includes('enter:swallowed')) {
    assert.ok(Date.now() < end, 'waiting for swallowed Enter');
    await wait(20);
  }
  if (change === 'text') await tmux(f.config, ['send-keys', '-t', pane.id, '-l', ' edit']);
  if (change === 'late edit') {
    const live = board.assertLiveTerminal.bind(board);
    board.assertLiveTerminal = async card => {
      await live(card);
      await tmux(f.config, ['send-keys', '-t', pane.id, '-l', ' edit']);
      while (parseClaudeScreen(await paneScreen(f.config, pane.id)).draft !== answerLine + ' edit') {
        assert.ok(Date.now() < end, 'waiting for edit');
        await wait(20);
      }
    };
  }
  if (change === 'session') await writeFile(join(f.dir, 'sessions', pane.pid + '.json'), JSON.stringify({ sessionId: 'another' }));
  if (change === 'dialog') {
    process.kill(pane.pid, 'SIGUSR2'); await f.waitScreen('permission');
    await wait(400);
    process.kill(pane.pid, 'SIGUSR2'); await f.waitScreen('composer');
  }
  await delivery;
  const log = await readFile(f.log, 'utf8');
  assert.equal(log.match(/^key:"\\r"$/gm)?.length, change === 'none' ? 2 : 1);
  assert.deepEqual(log.match(/^line:.*$/gm) ?? [], change === 'none' ? ['line:' + answerLine] : []);
  assert.equal(parseClaudeScreen(await paneScreen(f.config, pane.id)).draft, change === 'none' ? '' : answerLine + (change === 'text' || change === 'late edit' ? ' edit' : ''));
  if (change === 'none') assert.equal(q.closeReason, 'answered');
  else assert.equal(q.pendingAnswer?.uncertain, true);
});

test('send coverage survives ordinary restarts and resets after key loss or a legacy save', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'coverage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const since = async (store: Store) => Date.parse((await store.sendStatus('sample', key, async () => undefined)).keysSince);
  const store = new Store(path);
  const start = await since(store);
  await store.save();
  for (const withKey of [false, true]) {
    if (withKey) {
      store.sendKeys['sample\0other-key'] = { at: Date.now(), result: { ok: true } };
      await store.save();
    }
    await wait(10);
    const restarted = new Store(path); await restarted.load();
    assert.equal(await since(restarted), start);
  }
  const saved = JSON.parse(await readFile(path, 'utf8'));
  const copy = new Store(join(dir, 'restored.json'));
  await writeFile(copy.path, JSON.stringify(saved));
  await copy.load();
  assert.ok(await since(copy) > start);
  const { mtime } = await stat(path);
  for (const changed of [{ ...saved, sendKeys: {} }, { sendKeys: saved.sendKeys }]) {
    await writeFile(path, JSON.stringify(changed));
    await utimes(path, mtime, mtime);
    const time = Date.now();
    const restored = new Store(path); await restored.load();
    assert.ok(await since(restored) >= time);
  }
});

for (const display of ['folded', 'wrapped']) test('thread retries swallowed Enter with ' + display + ' draft', async t => {
  const f = await fixture(t, false, 'FAKE_SWALLOW_ENTER=1' + (display === 'wrapped' ? ' FAKE_CLIP_ROWS=2' : ''));
  const { board } = await f.restart();
  const line = '[de sample] ' + 'sample text '.repeat(30) + 'end';
  await board.sendThreadMessage('sample', line, key);
  const keys = await readFile(f.log, 'utf8');
  assert.match(keys, /enter:swallowed/);
  assert.deepEqual(keys.match(/^line:.*$/gm), ['line:' + line]);
});

test('thread keeps terminal evidence across a turn larger than 1 MiB', async t => {
  const f = await fixture(t);
  const { board, store } = await f.restart();
  await board.sendThreadMessage('sample', text, key);
  const timestamp = new Date().toISOString();
  const row = (value: object) => JSON.stringify({ timestamp, ...value }) + '\n';
  const bulk = row({ type: 'progress', detail: 'x'.repeat(65536) }).repeat(17);
  await appendFile(f.transcript, row({ type: 'user', message: { content: text } }) + bulk);
  const state = async () => (await threadSendStatus(board, 'sample', key)).state;
  const during = await state();
  await appendFile(f.transcript, row({ type: 'assistant', message: { stop_reason: 'end_turn' } }));
  assert.deepEqual([during, await state()], ['working', 'done']);
  assert.ok(store.sentWith('sample\0' + key));
});

for (const boundary of ['ready', 'reconciled']) test('thread stops working on worker ' + boundary, async t => {
  const f = await fixture(t, true);
  const { board, store } = await f.restart();
  const at = Date.now();
  store.sendKeys['sample\0' + key] = { at, evidence: { at, digest: 'example', token: 'turn-one' }, result: {} };
  const path = join(f.journal, 'events.jsonl');
  await writeFile(path, JSON.stringify({ seq: 1, type: 'user', deliveryId: 'turn-one' }) + '\n');
  const state = async () => (await threadSendStatus(board, 'sample', key)).state;
  assert.equal(await state(), 'working');
  await appendFile(path, JSON.stringify({ seq: 2, type: boundary, status: 'abandoned' }) + '\n');
  assert.equal(await state(), 'failed');
});

test('thread prunes expired uncertain reservations and keeps recent ones', async t => {
  const { store } = await (await fixture(t, true)).restart();
  for (const id of ['expired-key', 'recent-key']) {
    await assert.rejects(store.sendOnce('sample', id, { text }, async () => null, async reserve => {
      await reserve!({ transport: 'external' });
      throw new Error('lost response');
    }), /delivery uncertain/);
  }
  store.sendKeys['sample\0expired-key'].at -= 86400001;
  await store.sendOnce('sample', key, { text }, async () => null, async () => ({}));
  const saved = new Store(store.path);
  await saved.load();
  assert.ok(saved.sentWith('sample\0recent-key')?.attempt);
  assert.equal(saved.sendKeys['sample\0expired-key'], undefined);
});

for (const outcome of ['completed', 'failed']) test('thread reads legacy ' + outcome + ' before a worker restart', async t => {
  const f = await fixture(t, true);
  const { board, store } = await f.restart();
  const at = Date.now(), path = join(f.journal, 'events.jsonl');
  store.sendKeys['sample\0' + key] = { at, evidence: { at, digest: 'example', token: 'turn-one' }, result: {} };
  const rows = [
    { type: 'user', deliveryId: 'turn-one' },
    { type: 'queued', deliveryId: 'turn-two' },
    { type: 'turn-end', status: outcome },
    { type: 'user', deliveryId: 'turn-two' },
    { type: 'turn-end', status: outcome === 'completed' ? 'failed' : 'completed' },
  ];
  await writeFile(path, rows.map((row, seq) => JSON.stringify({ ...row, seq: seq + 1 }) + '\n').join(''));
  const state = async () => (await threadSendStatus(board, 'sample', key)).state;
  const before = await state();
  await appendFile(path, JSON.stringify({ seq: 6, type: 'ready' }) + '\n');
  const expected = outcome === 'completed' ? 'done' : 'failed';
  assert.deepEqual([before, await state()], [expected, expected]);
});
