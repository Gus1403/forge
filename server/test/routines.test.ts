import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { handleAgentRequest, startAgentSocket } from '../src/agent-socket.js';
import { Store } from '../src/store.js';
import { procStart } from '../src/agents.js';

process.env.FORJA_TMUX_SOCKET = `forja-it6-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
delete process.env.TMUX; delete process.env.TMUX_PANE;
const exec = promisify(execFile);

async function fixture(start = '2026-10-14T12:00:00Z', dueAt: string | null = '13:00') {
  const dir = await mkdtemp(join(tmpdir(), 'forja-it4-'));
  let time = start;
  const config: Config = validate({
    listen: { host: '127.0.0.1', port: 4794 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Work', columns: ['For you', 'Working', 'Rest', 'Todo', 'Archived'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true }, { id: 'routines', name: 'Routines', columns: ['For you', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true }],
    routines: [{ id: 'daily', name: 'Daily report', cadence: 'weekdays', days: ['mon', 'tue', 'wed', 'thu', 'fri'], ...(dueAt === null ? {} : { dueAt }), graceMinutes: 30, maxMinutes: 120 }],
    agents: {}, timezone: 'UTC', agentSocket: join(dir, 'agent.sock'),
  });
  const store = new Store(join(dir, 'state.json')); await store.load();
  const board = new BoardService(config, store, () => new Date(time)); await board.refresh();
  return { board, store, config, dir, setTime: (value: string) => { time = value; }, close: () => rm(dir, { recursive: true, force: true }) };
}

test('routine done maps ok, needs and failed to the public turn signal', async () => {
  const f = await fixture();
  try {
    for (const [status, need, reason, why, turn, dot] of [['ok', null, '', 'done', 'you', true], ['needs', 'ask', 'Review the finding', 'question', 'you', true], ['failed', 'stuck', 'Review the finding', 'failed', 'rest', false]] as const) {
      const question = status === 'needs' ? await f.board.ask('routine-daily', 'Review?') : null;
      const card = await f.board.routine('done', 'daily', status, 'Review the finding', undefined);
      assert.equal(card.lastStatus, status); assert.equal(card.need, need); assert.equal(card.needReason, reason);
      assert.equal(card.why, why); assert.equal(card.turn, turn); assert.equal(card.dot, dot);
      if (question) await f.board.closeQuestion(question.id, 'resolved');
      assert.equal(card.lastSummary, 'Review the finding'); assert.equal(card.lastRunAt, '2026-10-14T12:00:00.000Z');
    }
    const failed = await f.board.routine('done', 'daily', 'failed', '', undefined);
    assert.equal(failed.needReason, 'Falló');
  } finally { await f.close(); }
});

test('moving a needs routine to rest settles that run until a later needs run', async () => {
  const f = await fixture();
  try {
    const question = await f.board.ask('routine-daily', 'Review one?');
    const first = await f.board.routine('done', 'daily', 'needs', 'Review one', undefined);
    assert.equal(first.column, 0);
    f.setTime('2026-10-14T12:01:00Z');
    await assert.rejects(f.board.move('routine-daily', 'rest'), /open questions/);
    await f.board.closeQuestion(question.id, 'resolved');
    const settled = await f.board.move('routine-daily', 'rest');
    assert.equal(settled.column, 2);
    await f.board.refresh(); assert.equal(f.board.card('routine-daily')?.column, 2);
    f.setTime('2026-10-14T12:02:00Z');
    await f.board.ask('routine-daily', 'Review two?');
    const second = await f.board.routine('done', 'daily', 'needs', 'Review two', undefined);
    assert.equal(second.column, 0);
  } finally { await f.close(); }
});

test('missed requires a scheduled day and due time plus grace, and start clears it', async () => {
  const f = await fixture('2026-10-14T13:30:00Z');
  try {
    assert.equal(f.board.card('routine-daily')?.lastStatus, null);
    f.setTime('2026-10-14T13:30:01Z'); await f.board.refresh();
    assert.equal(f.board.card('routine-daily')?.lastStatus, 'missed');
    assert.equal(f.board.card('routine-daily')?.why, 'missed'); assert.equal(f.board.card('routine-daily')?.dot, false);
    assert.equal(f.board.card('routine-daily')?.needReason, 'No corrió hoy');
    const started = await f.board.routine('start', 'daily', undefined, undefined, undefined);
    assert.equal(started.runningSince, '2026-10-14T13:30:01.000Z'); assert.equal(started.lastStatus, null); assert.equal(started.need, null);
    f.setTime('2026-10-14T14:00:00Z'); await f.board.refresh();
    assert.notEqual(f.board.card('routine-daily')?.lastStatus, 'missed');
  } finally { await f.close(); }
});

test('an unscheduled day stays unmissed past the due time', async () => {
  const f = await fixture('2026-10-17T23:00:00Z');
  try { assert.equal(f.board.card('routine-daily')?.lastStatus, null); }
  finally { await f.close(); }
});

test('overrun fails once after maxMinutes and finishing replaces it', async () => {
  const f = await fixture();
  try {
    f.config.routines![0].session = 'daily-agent'; await f.board.refresh();
    await f.board.routine('start', 'daily', undefined, undefined, undefined);
    f.setTime('2026-10-14T14:00:00Z'); await f.board.refresh();
    assert.equal(f.board.card('routine-daily')?.need, null);
    f.setTime('2026-10-14T14:00:01Z'); await f.board.refresh();
    assert.equal(f.board.card('routine-daily')?.lastStatus, 'failed');
    assert.equal(f.board.card('routine-daily')?.why, 'failed'); assert.equal(f.board.card('routine-daily')?.dot, false);
    assert.equal(f.board.card('routine-daily')?.needReason, 'Empezó y no terminó');
    const updatedAt = f.board.card('routine-daily')?.updatedAt;
    await f.board.refresh(); assert.equal(f.board.card('routine-daily')?.updatedAt, updatedAt);
    const done = await f.board.routine('done', 'daily', 'ok', 'Recovered', undefined);
    assert.equal(done.runningSince, null); assert.equal(done.need, null);
  } finally { await f.close(); }
});

test('daily reset keeps the last run and moves yesterday to rest', async () => {
  const f = await fixture();
  try {
    await f.board.routine('start', 'daily', undefined, undefined, undefined);
    const question = await f.board.ask('routine-daily', 'Fix report?');
    await f.board.routine('done', 'daily', 'needs', 'Fix report', 'https://example.test/report');
    await f.board.closeQuestion(question.id, 'resolved');
    f.setTime('2026-10-15T09:00:00Z'); await f.board.refresh();
    const card = f.board.card('routine-daily')!;
    assert.equal(card.column, 2); assert.equal(card.turn, 'rest'); assert.equal(card.resultUrl, ''); assert.equal(card.need, null);
    assert.equal(card.lastStatus, null); assert.equal(card.history?.[0].status, 'needs');
    assert.equal(card.lastSummary, 'Fix report');
    assert.equal(card.lastRunAt, '2026-10-14T12:00:00.000Z');
  } finally { await f.close(); }
});

test('routine without dueAt never becomes missed', async () => {
  const f = await fixture('2026-10-14T23:59:59Z', null);
  try { await f.board.refresh(); assert.equal(f.board.card('routine-daily')?.lastStatus, null); }
  finally { await f.close(); }
});

test('agent socket validates routine inputs and note add puts work in first non-routines board', async () => {
  const f = await fixture();
  try {
    for (const args of [
      { action: 'done', id: 'daily', status: 'unknown' },
      { action: 'done', id: 'daily', summary: 'x'.repeat(241) },
      { action: 'done', id: 'daily', summary: 'two\nlines' },
      { action: 'done', id: 'missing' },
    ]) await assert.rejects(handleAgentRequest(f.board, { cmd: 'routine', args }));
    for (const title of ['', 'x'.repeat(201)]) await assert.rejects(handleAgentRequest(f.board, { cmd: 'note-add', args: { title } }));
    const response = await handleAgentRequest(f.board, { cmd: 'note-add', args: { title: 'Fix report', work: 'Check source', from: 'daily', keep: true } });
    assert.ok(response.card);
    assert.equal(response.card.board, 'work'); assert.ok(!f.board.state.cards.some(card => card.id === response.card?.id));
    assert.equal(response.card.requestedBy, 'Daily report');
    const socket = await startAgentSocket(f.board);
    try {
      const cli = join(process.cwd(), '../cli/forja');
      await assert.rejects(exec(cli, ['routine', 'done', 'unknown'], { env: { ...process.env, FORJA_AGENT_SOCKET: f.config.agentSocket! } }), { code: 2 });
    } finally { await new Promise<void>(resolve => socket.close(() => resolve())); }
  } finally { await f.close(); }
});

test('invalid dueAt fails at config validation', async () => {
  const f = await fixture();
  try { assert.throws(() => validate({ ...f.config, routines: [{ id: 'daily', name: 'Daily', cadence: 'daily', dueAt: '25:90' }] }), /Invalid dueAt/); }
  finally { await f.close(); }
});

test('routine session config normalizes names and rejects ambiguous bindings at boot', async () => {
  const f = await fixture();
  try {
    const bound = { id: 'daily', name: 'Daily', cadence: 'daily', session: '  Rutína   Uno! ' };
    assert.equal(validate({ ...f.config, agents: { fake: { label: 'Fake', process: 'fake', models: ['model'], homesGlob: '/tmp/none', homeEnv: 'FAKE_HOME', launch: 'fake' } }, routines: [bound] }).routines?.[0].session, 'rutina-uno');
    const agent = { fake: { label: 'Fake', process: 'fake', models: ['model'], homesGlob: '/tmp/none', homeEnv: 'FAKE_HOME', launch: 'fake' } };
    assert.throws(() => validate({ ...f.config, agents: agent, routines: [bound, { ...bound, id: 'other', session: 'rutina-uno' }] }), /Conflicting session/);
    assert.throws(() => validate({ ...f.config, agents: agent, routines: [{ ...bound, session: 'work' }] }), /Conflicting session/);
    assert.throws(() => validate({ ...f.config, agents: agent, routines: [{ ...bound, session: '---' }] }), /Invalid session/);
    assert.throws(() => validate({ ...f.config, agents: agent, routines: [{ ...bound, model: 'missing' }] }), /Invalid agent or model/);
  } finally { await f.close(); }
});

test('a stored session named like its routine card remains stored but is displayed once', async () => {
  const f = await fixture();
  try {
    f.config.routines![0].session = 'routine-daily';
    await f.store.set({ id: 'routine-daily', kind: 'session', updatedAt: '2026-10-13T00:00:00Z', work: 'Earlier session work' });
    await f.board.refresh();
    assert.equal(f.board.state.cards.filter(card => card.id === 'routine-daily').length, 1);
    assert.equal(f.board.card('routine-daily')?.kind, 'routine');
    assert.ok(Object.values(f.store.cards).some(card => card.kind === 'session' && card.id === 'routine-daily' && card.work === 'Earlier session work'));
  } finally { await f.close(); }
});

test('timed-out routine records one failure, clears running state, then misses a later due day', async () => {
  const f = await fixture('2026-10-12T12:00:00Z');
  try {
    await f.board.routine('start', 'daily', undefined, undefined, undefined);
    f.setTime('2026-10-12T14:00:01Z'); await f.board.refresh();
    assert.equal(f.board.card('routine-daily')?.lastStatus, 'failed');
    assert.equal(f.board.card('routine-daily')?.runningSince, null);
    assert.equal(f.board.history('routine-daily')[0].startedAt, '2026-10-12T12:00:00.000Z');
    f.setTime('2026-10-13T13:31:00Z'); await f.board.refresh();
    assert.equal(f.board.card('routine-daily')?.lastStatus, 'missed');
    assert.equal(f.board.history('routine-daily')[0].status, 'missed');
    assert.equal(f.board.history('routine-daily')[1].status, 'failed');
  } finally { await f.close(); }
});

test('a question or a clear on a routine that ran today never turns it into missed', async () => {
  const f = await fixture('2026-10-14T13:00:05Z');
  try {
    await f.board.routine('start', 'daily', undefined, undefined, undefined);
    await f.board.ask('routine-daily', 'Backup card?');
    await f.board.routine('done', 'daily', 'needs', 'Two decisions wait', undefined);
    await f.board.patch('routine-daily', { need: null });
    await f.board.ask('routine-daily', 'Go ahead?');
    f.setTime('2026-10-14T13:30:01Z'); await f.board.refresh();
    assert.equal(f.board.card('routine-daily')?.lastStatus, 'needs');
    assert.equal(f.board.card('routine-daily')?.history?.[0]?.status, 'needs');
    assert.equal(f.store.cards['routine-daily']?.lastStartedAt, '2026-10-14T13:00:05.000Z');
  } finally { await f.close(); }
});

test('a fresh outside question for a running routine session shows in the inbox', async () => {
  const f = await fixture();
  const socket = process.env.FORJA_TMUX_SOCKET!;
  try {
    const asks = join(f.dir, 'asks.json');
    await writeFile(asks, JSON.stringify([{ id: 'r1', session: 'daily-agent', label: 'Daily', text: 'Decide?', since: '2026-10-14T11:59:00Z' }]));
    f.config.routines![0].session = 'daily-agent';
    const hook = join(f.dir, 'asks-hook'); await writeFile(hook, `#!/bin/sh\ncat '${asks}'\n`, { mode: 0o755 });
    f.config.hooks = { externalAsks: hook };
    await exec('tmux', ['-L', socket, 'new-session', '-d', '-s', 'daily-agent', 'sleep 60']);
    try {
      await f.board.refresh();
      assert.equal(f.board.card('routine-daily')?.session, 'daily-agent');
      assert.equal(f.board.card('routine-daily')?.questionsOpen, 1);
      assert.equal(f.board.state.inbox.filter(item => item.questions.some(q => q.id === 'x:r1')).length, 1);
      assert.equal(f.board.state.inbox.find(item => item.questions.some(q => q.id === 'x:r1'))?.cardId, 'routine-daily');
    } finally { await exec('tmux', ['-L', socket, 'kill-session', '-t', '=daily-agent:']).catch(() => undefined); }
  } finally { await f.close(); }
});

test('a busy routine keeps working while its imported question stays on the routine card', async () => {
  const f = await fixture();
  const home = join(f.dir, 'home'); const script = join(f.dir, 'fakeclaude');
  await mkdir(join(home, 'sessions'), { recursive: true });
  await writeFile(script, '#!/bin/sh\nprintf "❯\\n"\nwhile IFS= read -r line; do :; done\n'); await chmod(script, 0o755);
  f.config.agents.claude = { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: script, workingPattern: 'esc to interrupt' };
  f.config.routines![0].session = 'daily-agent';
  try {
    await exec('tmux', ['-L', process.env.FORJA_TMUX_SOCKET!, 'new-session', '-d', '-s', 'daily-agent', `exec env FAKE_HOME='${home}' '${script}'`]);
    const [pid, pane] = (await exec('tmux', ['-L', process.env.FORJA_TMUX_SOCKET!, 'display-message', '-p', '-t', '=daily-agent:', '#{pane_pid}\t#{pane_id}'])).stdout.trim().split('\t');
    await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid: Number(pid), procStart: await procStart(Number(pid)), tmux: `daily-agent:@1.${pane}`, status: 'busy' }));
    await f.board.refresh();
    await f.board.routine('start', 'daily', undefined, undefined, undefined);
    f.store.questions['x:busy'] = { id: 'x:busy', cardId: null, session: 'daily-agent', text: 'Decide?', askedAt: '2026-10-14T11:59:00Z', via: 'whatsapp', externalId: 'busy' };
    await f.store.save(); await f.board.refresh();
    assert.equal(f.board.card('routine-daily')?.turn, 'working');
    assert.equal(f.board.card('routine-daily')?.questionsOpen, 1);
    assert.equal(f.board.state.inbox.filter(item => item.questions.some(q => q.id === 'x:busy')).length, 1);
  } finally {
    await exec('tmux', ['-L', process.env.FORJA_TMUX_SOCKET!, 'kill-session', '-t', '=daily-agent:']).catch(() => undefined);
    await f.close();
  }
});
