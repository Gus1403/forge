import { writeFault } from './write-fault.js';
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

test('last pass: owner cannot overtake the retained queue', async t => {
  const f = await fixture(t, false, 'FAKE_TOGGLE_DIALOG=permission');
  const { board, store, send } = await f.restart();
  const queue = ['old one', 'old two'];
  store.cards.sample.pendingHarnessMessages = [...queue];
  const toggle = () => process.kill(board.pane('sample')!.pid, 'SIGUSR2');
  toggle(); await f.waitScreen('permission');
  assert.deepEqual(await send(), [409, { error: 'screen blocked' }]);
  assert.deepEqual(store.cards.sample.pendingHarnessMessages, queue);
  toggle(); await f.waitScreen('composer');
  assert.deepEqual(await send(), ok);
  assert.deepEqual((await readFile(f.log, 'utf8')).split('\n').filter(l => l.startsWith('line:')), [...queue, text].map(line => 'line:' + line));
  assert.equal(store.cards.sample.pendingHarnessMessages, undefined);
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

test('write failure saving retained switch messages delivers each only once', async t => {
  const { board, store } = await (await fixture(t)).restart();
  const fault = writeFault(t, store);
  store.cards.sample.pendingHarnessMessages = ['one', 'two'];
  await store.save();
  const sent: string[] = [];
  t.mock.method(board, 'sendMessageToPane', async (_id: string, line: string) => { sent.push(line); });
  fault.fail();
  await assert.rejects(board.beforeOwnerMessage('sample'), { code: 'EISDIR' });
  assert.deepEqual(store.cards.sample.pendingHarnessMessages, ['two']);
  await board.beforeOwnerMessage('sample');
  assert.deepEqual(sent, ['one', 'two']);
  assert.equal(store.cards.sample.pendingHarnessMessages, undefined);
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

for (const draft of ['leftover', 'collapsed', 'exact', 'near', 'recorded']) test('retained queue with ' + draft + ' draft', async t => {
  const f = await fixture(t);
  const { board, store, send } = await f.restart();
  const first = 'queued first', tail = ['queued second', 'queued third'];
  const previous = draft !== 'leftover' && draft !== 'collapsed';
  store.cards.sample.pendingHarnessMessages = previous ? [first, ...tail] : [...tail];
  if (!previous) await typeDraft(board, draft === 'collapsed' ? 'queuedsecond' : 'unrelated draft');
  else {
    const deliver = board.sendMessageToPane.bind(board);
    t.mock.method(board, 'sendMessageToPane', async (...args: Parameters<typeof deliver>) => {
      if (args[1] !== first) return deliver(...args);
      await typeDraft(board, draft === 'near' ? 'queuedfirst' : first);
      if (draft === 'recorded') await appendFile(f.transcript, userRow(first));
      throw new Error('delivery uncertain');
    });
  }
  assert.deepEqual(await send(), ok);
  await board.refresh();
  assert.deepEqual(await send(), ok);
  const log = await readFile(f.log, 'utf8');
  assert.deepEqual(log.split('\n').filter(line => line.startsWith('line:')),
    [...(draft === 'exact' ? [first] : []), ...tail, text].map(line => 'line:' + line));
  if (draft === 'exact') assert.ok(!log.includes('key:"\\u0015"'), 'no Ctrl+U on the uncertain draft');
  assert.equal(store.cards.sample.pendingHarnessMessages, undefined);
});

test('retained queue reconciles a worker timeout after restart before sending the tail', async t => {
  const f = await fixture(t, true);
  const sent: string[] = [];
  let token: string | undefined;
  const worker = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', data => {
      const req = JSON.parse(data.toString());
      const reply = (result: object) => socket.end(JSON.stringify({ id: req.id, result }) + '\n');
      if (req.cmd === 'status') return reply({ worker: 'original', state: 'idle', seq: 4, nativeId: 'native' });
      if (req.cmd === 'delivery') return reply({ worker: 'original', nativeId: 'native' });
      if (req.cmd === 'send') {
        sent.push(req.text);
        if (sent.length === 1) { token = req.deliveryId; return; }
        reply({ queued: false });
      }
    });
  });
  await new Promise<void>(resolve => worker.listen(join(f.journal, 'control.sock'), resolve));
  t.after(() => { worker.close(); });
  const first = await f.restart();
  first.store.cards.sample.pendingHarnessMessages = ['first', 'second'];
  await first.store.save();
  await assert.rejects(first.board.beforeOwnerMessage('sample'), /screen blocked/);
  const later = await f.restart();
  await assert.rejects(later.board.beforeOwnerMessage('sample'), /screen blocked/);
  assert.deepEqual(sent, ['first']);
  assert.ok(token);
  await appendFile(join(f.journal, 'events.jsonl'), JSON.stringify({ type: 'queued', text: 'first', deliveryId: token, at: new Date().toISOString(), seq: 5 }) + '\n');
  await later.board.beforeOwnerMessage('sample');
  assert.deepEqual(sent, ['first', 'second']);
  assert.equal(later.store.cards.sample.pendingHarnessMessages, undefined);
});

test('retained queue waits for a dialog to close before recovering an uncertain handoff after restart', async t => {
  const f = await fixture(t, false, 'FAKE_TOGGLE_DIALOG=permission');
  const { board } = await f.restart();
  const pane = board.pane('sample')!;
  const prompt = 'Read the sample history';
  const deliver = board.sendMessageToPane.bind(board);
  t.mock.method(board, 'sendMessageToPane', async (...args: Parameters<typeof deliver>) => {
    if (args[1] !== prompt) return deliver(...args);
    await typeDraft(board, prompt);
    process.kill(pane.pid, 'SIGUSR2');
    await f.waitScreen('permission');
    throw new Error('delivery uncertain');
  });
  await assert.rejects(board.terminalHandoff('sample', prompt, ['queued next'], true), /delivery uncertain/);
  const later = await f.restart();
  await assert.rejects(later.board.beforeOwnerMessage('sample'), /screen blocked/);
  assert.doesNotMatch(await readFile(f.log, 'utf8'), /permission:answered/);
  process.kill(pane.pid, 'SIGUSR2');
  await f.waitScreen('composer');
  assert.deepEqual(await later.send(), ok);
  await later.board.refresh();
  await later.board.beforeOwnerMessage('sample');
  assert.deepEqual((await readFile(f.log, 'utf8')).split('\n').filter(line => line.startsWith('line:')),
    [prompt, 'queued next', text].map(line => 'line:' + line));
});

test('failed wake returns the login refusal', async t => {
  const f = await fixture(t);
  const { board, store, send } = await f.restart();
  const pane = board.pane.bind(board);
  let gone = true, attempts = 0;
  t.mock.method(board, 'pane', (id: string) => gone ? undefined : pane(id));
  t.mock.method(board, 'wakeReady', async () => { if (!attempts++) throw new Error('login required'); gone = false; });
  assert.deepEqual(await send(), [409, { error: 'login required' }]);
  assert.deepEqual(await send(), ok);
});
