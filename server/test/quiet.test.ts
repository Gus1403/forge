import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { validate } from '../src/config.js';
import { Store } from '../src/store.js';
import { stuckFromTasks } from '../src/stuck.js';
import type { Card } from '../src/types.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forge-test-quiet-${process.pid}`;
const day = 86400000;
const start = Date.parse('2026-03-01T10:00:00Z');
const at = (offset: number) => new Date(start + offset).toISOString();
const pending = [{ noteId: 'n', title: 'Build', by: 'owner', at: at(-day) }];
const job = { label: 'Build', kind: 'shell' as const, since: at(-3600000), alive: true, quietMs: 0, cpuPct: 0 };
const session = (id: string) => ({ id, kind: 'session', board: 'work', activity: { state: 'none' }, session: id, questions: [], thread: [], updatedAt: at(-day), turn: 'rest', agentState: 'idle' } as Partial<Card> as Card);

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'forge-quiet-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = validate({
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, stuck: { autoNudge: false },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: { claude: { label: 'Claude', process: 'fixture', launch: 'false', models: ['test'], homeEnv: 'FIXTURE_HOME', homesGlob: dir } },
  });
  config.waker = { mode: 'on', escalateTo: 'inbox' };
  let now = start;
  const store = new Store(join(dir, 'state.json'));
  const board = new BoardService(config, store, () => new Date(now));
  const card: Card = { ...session('build'), asleep: true, agentState: 'gone', canWake: true, pending };
  const inbox = session('inbox');
  board.state.cards = [card, inbox];
  store.cards.build = card; store.cards.inbox = inbox;
  const messages: string[] = [];
  board.wakeReady = async () => {};
  board['messageToSession'] = async (_id, text) => { messages.push(text); };
  const file = join(dir, 'waker.jsonl');
  const rows = async () => (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const pass = async (ms: number) => { now = start + ms; await board['wakerPass'](); };
  return { dir, board, store, card, config, messages, file, rows, pass };
}

async function transcript(t: TestContext, secondary = false) {
  const { dir, card, board, store, pass } = await fixture(t);
  Object.assign(card, { asleep: false, pending: [], agentState: 'idle', agent: 'claude', conversation: true, background: 0 });
  Object.assign(store.cards.build, { resumeHome: dir, resumeId: 'sample', activityJob: job });
  await mkdir(join(dir, 'projects', 'sample'), { recursive: true });
  if (secondary) {
    delete store.cards.build.activityJob;
    board['seenRunningTasks'].set('build', [{ ...job, id: 'build-task', startedAt: job.since, status: 'running' }]);
  }
  const path = join(dir, 'projects', 'sample', 'sample.jsonl');
  const rows = [
    { type: 'assistant', uuid: 'call', timestamp: job.since, message: { content: [{ type: 'tool_use', id: 'tool', name: 'Bash', input: { description: 'Build', run_in_background: true } }] } },
    { type: 'user', uuid: 'result', timestamp: job.since, message: { content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'launched' }] }, toolUseResult: { backgroundTaskId: 'build-task' } },
  ];
  await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const sample = async () => {
    board['taskSampleAt'].clear();
    card.stuck = null;
    await board['enrichActivity']();
    return board.card(card.id)?.stuck?.code;
  };
  return { board, path, sample, pass };
}

test('a queued completion before sleep supersedes the missing job process', async t => {
  const { path, sample, board } = await transcript(t);
  assert.equal(await sample(), 'job-died');
  const content = '<task-notification><task-id>build-task</task-id><status>completed</status><summary>Build completed (exit code 0)</summary></task-notification>';
  await appendFile(path, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: at(-600000), content }) + '\n');
  assert.equal(await sample(), 'job-finished-idle');
  assert.equal(board.store.cards.build.jobDiedAt, undefined);
});

for (const secondary of [false, true]) test(`a reply between polls clears a nudged ${secondary ? 'secondary' : 'primary'} job without an owner thread`, async t => {
  const { board, path, sample, pass } = await transcript(t, secondary);
  assert.equal(await sample(), 'job-died');
  await board.nudgeStuck('build', 'job-died');
  await appendFile(path, JSON.stringify({ type: 'assistant', uuid: 'reply', timestamp: at(1000), message: { content: [{ type: 'text', text: 'Nothing pending.' }] } }) + '\n');
  await pass(30000);
  assert.equal(await sample(), undefined);
  await pass(60000);
  assert.equal(await sample(), undefined);
});

for (const state of [{ asleep: true }, { closedAt: at(-1000) }, { delivery: { reason: 'Done', at: at(-2000) } }]) {
  test(`no job warning after ${Object.keys(state)[0]}`, () => {
    for (const status of ['ended', 'done']) {
      const task = { ...job, startedAt: job.since, alive: false, status, endedAt: at(-600000) };
      assert.equal(stuckFromTasks({ ...session('build'), ...state }, [task], job, undefined, start, at(-500)), null);
    }
  });
}

test('one attempt in 24 hours across restarts, including when the pending set changes', async t => {
  const { board, card, messages, pass } = await fixture(t);
  await pass(0);
  card.pending = [...pending, { ...pending[0], noteId: 'more' }];
  board['wakerHistory'] = null;
  await pass(day - 1); assert.equal(messages.length, 1);
  await pass(day); assert.equal(messages.length, 2);
  assert.match(messages[0], /forge card done/);
  assert.match(messages[0], /forge ask/);
});

test('failed delivery is recorded and rate limited, then escalates after two failures', async t => {
  const { board, pass, rows, store } = await fixture(t);
  board['messageToSession'] = async () => { throw new Error('draft'); };
  await pass(0); await pass(day - 1); await pass(day); await pass(2 * day);
  assert.deepEqual((await rows()).map(row => row.outcome), ['started', 'failed', 'started', 'failed', 'started', 'sent']);
  assert.equal(store.cards.inbox.lines?.length, 1);
});

test('two attempts, one escalation per pending set across restarts', async t => {
  const { board, card, store, messages, pass } = await fixture(t);
  await pass(0); await pass(day); await pass(2 * day);
  board['wakerHistory'] = null;
  await pass(3 * day);
  assert.equal(messages.length, 2);
  assert.equal(store.cards.inbox.lines?.length, 1);
  assert.match(store.cards.inbox.lines![0].text, /build/);
  card.pending = [{ ...pending[0], noteId: 'next' }];
  await pass(4 * day); await pass(5 * day); await pass(6 * day);
  assert.equal(messages.length, 4);
  assert.equal(store.cards.inbox.lines?.length, 2);
});

for (const progress of ['note', 'delivery', 'question']) {
  test(`${progress} after a wake resets the streak`, async t => {
    const { board, card, pass, store, messages } = await fixture(t);
    await pass(0); await pass(day);
    if (progress === 'note') {
      board.refresh = async () => board.state;
      await pass(day + 100);
      await board.patch(card.id, { work: 'Checked the output' });
    } else if (progress === 'delivery') card.delivery = { at: at(day + 1), reason: 'Delivered' };
    else {
      card.questionsOpen = 1;
      store.questions.q = { id: 'q', cardId: card.id, session: card.id, askedAt: at(day + 1), text: 'Which format?', via: 'board' };
      await pass(2 * day); assert.equal(messages.length, 2);
      store.questions.q.closedAt = at(2 * day + 1); card.questionsOpen = 0;
    }
    await pass(3 * day);
    assert.equal(messages.length, 3);
    assert.equal(board.card('inbox')?.lines, undefined);
    await pass(4 * day);
    assert.equal(messages.length, 4);
    await pass(5 * day);
    assert.equal(messages.length, 4);
    assert.equal(store.cards.inbox.lines?.length, 1);
  });
}

test('no destination logs one escalation without opening a session or moving work', async t => {
  const { config, card, board, rows, pass } = await fixture(t);
  config.waker = { mode: 'on' };
  card.canWake = false;
  board.newSessionDefaults = () => { throw new Error('tried to create a session'); };
  await pass(0); await pass(day);
  assert.deepEqual((await rows()).map(row => [row.action, row.outcome]), [['escalate', 'logged']]);
  assert.deepEqual(card.pending, pending);
});

test('legacy and fresh log decisions consume no live attempt or global capacity', async t => {
  const { file, card, board, config, messages, pass } = await fixture(t);
  await writeFile(file, JSON.stringify({ at: at(-1), card: card.id, reason: 'asleep', action: 'wake' }) + '\n');
  await pass(0); assert.equal(messages.length, 1);
  config.waker!.mode = 'log'; await pass(day);
  config.waker!.mode = 'on'; board['wakerHistory'] = null;
  await pass(day); assert.equal(messages.length, 2);
});

test('live attempts keep the global two-minute spacing and ten-per-hour limit', async t => {
  const { board, card, store, messages, pass } = await fixture(t);
  for (let i = 0; i < 10; i++) {
    const next = { ...card, id: `work-${i}` };
    board.state.cards.push(next);
    store.cards[next.id] = next;
  }
  await pass(0); await pass(119999);
  assert.equal(messages.length, 1);
  for (let i = 1; i <= 10; i++) await pass(i * 120000);
  assert.equal(messages.length, 10);
  await pass(3600000);
  assert.equal(messages.length, 11);
});

test('a pin is not a progress note, and the same set in a different order stays escalated', async t => {
  const { board, card, store, messages, pass } = await fixture(t);
  board.refresh = async () => board.state;
  card.pending = [...pending, { ...pending[0], noteId: 'second' }];
  await pass(0); await pass(day); await pass(day + 100);
  await board.patch(card.id, { pinned: true });
  await pass(2 * day);
  card.pending.reverse();
  await pass(3 * day);
  assert.equal(messages.length, 2);
  assert.equal(store.cards.inbox.lines?.length, 1);
});

test('a delivery while resuming prevents a stale send', async t => {
  const { board, store, messages, pass, rows } = await fixture(t);
  board.wakeReady = async () => { store.cards.build.pending = []; };
  await pass(0);
  assert.deepEqual(messages, []);
  assert.equal((await rows()).at(-1).outcome, 'failed');
});

test('waker counts a running resume as sent without typing, then escalates after two attempts', async t => {
  const { board, pass, rows, store, messages } = await fixture(t);
  board.wakeReady = async () => { throw new Error('agent startup blocked: running'); };
  await pass(0);
  board['wakerHistory'] = null;
  await pass(day - 1); await pass(day); await pass(2 * day);
  assert.deepEqual(messages, []);
  assert.deepEqual((await rows()).map(row => [row.action, row.outcome]), [
    ['wake', 'started'], ['wake', 'sent'], ['wake', 'started'], ['wake', 'sent'], ['escalate', 'started'], ['escalate', 'sent'],
  ]);
  assert.equal(store.cards.inbox.lines?.length, 1);
});

test('waker still fails on a blocked resume', async t => {
  const { board, pass, rows, messages } = await fixture(t);
  board.wakeReady = async () => { throw new Error('agent startup blocked: permission'); };
  await pass(0);
  assert.deepEqual(messages, []);
  assert.equal((await rows()).at(-1).outcome, 'failed');
});
