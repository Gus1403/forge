import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { paneText, tmux } from '../src/tmux.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-answer-burst-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
let dir: string, config: Config, store: Store, board: BoardService;
let socket: Awaited<ReturnType<typeof startAgentSocket>>;
let now = new Date('2026-10-29T15:11:19Z');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 60; i++) { if (await check()) return; await sleep(100); }
  throw new Error('condition timed out');
}
function answer(notifyId: string, text: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve, reject) => {
    const connection = createConnection(config.agentSocket!); let output = '';
    connection.on('connect', () => connection.write(JSON.stringify({ cmd: 'answer', args: { notifyId, text } }) + '\n'));
    connection.on('data', data => output += data.toString());
    connection.on('end', () => { try { resolve(JSON.parse(output)); } catch (error) { reject(error); } });
    connection.on('error', reject);
  });
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-answer-burst-'));
  const home = join(dir, 'agent'); await mkdir(home);
  const fake = join(dir, 'fake-agent');
  await writeFile(fake, '#!/bin/sh\nwhile IFS= read -r line; do printf "ECHO:%s\\n" "$line"; done\n'); await chmod(fake, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], default: true }],
    agents: { fake: { label: 'Fake', process: 'fake-agent', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: fake } },
    agentSocket: join(dir, 'agent.sock'), sessionCwd: dir });
  for (const session of ['customer-010', 'customer-013', 'customer-045']) await tmux(config, ['new-session', '-d', '-s', session, '-c', dir, `exec env FAKE_HOME='${home}' '${fake}'`]);
  store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store, () => now); await board.refresh(); socket = await startAgentSocket(board);
});
after(async () => {
  await new Promise<void>(resolve => socket?.close(() => resolve()));
  if (config) await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('three quoted answers are accepted within one second; blocked panes retry independently once', async () => {
  const sessions = ['customer-010', 'customer-013', 'customer-045'];
  const questions = await Promise.all(sessions.map((session, index) => board.ask(session, `Choice ${index}?`, undefined, undefined, undefined, undefined, { silent: true, notifyId: `notice-${index}` })));
  const blocked = new Map([['customer-010', 'draft in composer'], ['customer-013', 'screen blocked']]);
  const journal: string[] = []; const originalError = console.error;
  console.error = (...parts) => { const line = parts.join(' '); if (line.startsWith('answer ')) journal.push(line); else originalError(...parts); };
  const real = (board as any).deliverLine.bind(board);
  (board as any).deliverLine = (q: { session: string }, line: string, text: string) => blocked.has(q.session) ? Promise.reject(new Error(blocked.get(q.session)!)) : real(q, line, text);
  const started = Date.now();
  const responses = await Promise.all(sessions.map((_, index) => answer(`notice-${index}`, `answer-${index}`)));
  assert.ok(Date.now() - started < 1000, 'socket acknowledgements must not wait for panes');
  assert.deepEqual(responses, [{ ok: true }, { ok: true }, { ok: true }]);
  await until(() => !!store.answers.find(row => row.questionId === questions[2].id));
  assert.equal(store.answers.length, 1);
  assert.equal(store.questions[questions[0].id].pendingAnswer?.text, 'answer-0');
  assert.equal(store.questions[questions[1].id].pendingAnswer?.text, 'answer-1');
  assert.equal(board.card(sessions[0])?.questions[0].answerPending, true);
  assert.equal(board.card(sessions[0])?.questionsOpen, 0);
  assert.deepEqual(await answer('notice-0', 'duplicate'), { ok: false, error: 'question already answered' });
  assert.equal(journal.length, 2); assert.ok(journal.every(line => !line.includes('answer-0') && !line.includes('answer-1')));
  blocked.clear(); now = new Date(now.getTime() + 10_000); await board.refresh();
  await until(() => store.answers.length === 3);
  assert.deepEqual(store.answers.map(row => row.text).sort(), ['answer-0', 'answer-1', 'answer-2']);
  for (const [index, q] of questions.entries()) {
    assert.equal(store.questions[q.id].closeReason, 'answered');
    const output = await paneText(config, board.pane(sessions[index])!.id);
    assert.equal([...output.matchAll(new RegExp(`ECHO:\\[OWNER] Sobre «Choice ${index}\\?»: answer-${index}`, 'g'))].length, 1);
  }
  console.error = originalError;
});

test('a pending answer survives restart and closes after the next board pass', async () => {
  const q = await board.ask('customer-013', 'Restart?', undefined, undefined, undefined, undefined, { silent: true, notifyId: 'restart-notice' });
  (board as any).deliverLine = async () => { throw new Error('screen blocked'); };
  assert.deepEqual(await answer('restart-notice', 'after-restart'), { ok: true });
  await until(() => !!store.questions[q.id].pendingAnswer?.nextAt);
  await new Promise<void>(resolve => socket.close(() => resolve()));
  store = new Store(join(dir, 'state.json')); await store.load();
  assert.equal(store.questions[q.id].pendingAnswer?.text, 'after-restart');
  now = new Date(now.getTime() + 10_000);
  board = new BoardService(config, store, () => now); await board.refresh();
  socket = await startAgentSocket(board);
  await until(() => store.answers.some(row => row.questionId === q.id));
  assert.equal(store.questions[q.id].closeReason, 'answered');
  assert.equal(store.answers.filter(row => row.questionId === q.id).length, 1);
});

test('closing while an attempt is in flight prevents a later retry or duplicate answer', async () => {
  const q = await board.ask('customer-010', 'Close race?', undefined, undefined, undefined, undefined, { silent: true, notifyId: 'race-notice' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  let entered!: () => void;
  const started = new Promise<void>(resolve => entered = resolve);
  (board as any).deliverLine = async () => { entered(); await gate; };
  assert.deepEqual(await answer('race-notice', 'race-answer'), { ok: true });
  await started;
  await board.closeQuestion(q.id, 'no longer applies');
  release(); await sleep(50);
  now = new Date(now.getTime() + 120_000); await board.refresh();
  assert.equal(store.questions[q.id].pendingAnswer, undefined);
  assert.equal(store.questions[q.id].closeReason, 'no longer applies');
  assert.equal(store.answers.filter(row => row.questionId === q.id).length, 0);
});
