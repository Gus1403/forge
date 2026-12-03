import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BoardService } from '../src/cards.js';
import { validate } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { startAgentSocket } from '../src/agent-socket.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const run = promisify(execFile);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let dir: string, store: Store, board: BoardService, server: ReturnType<typeof createHttp>, socket: Awaited<ReturnType<typeof startAgentSocket>>, base: string;
let now = new Date('2026-12-03T12:00:00Z');
const delivered: string[] = [];
const config = () => validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, agentSocket: join(dir, 'agent.sock'), boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents: {}, staleRecheck: { mode: 'off' } });
async function api(path: string, input: object) { const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }); return { status: response.status, data: await response.json() as any }; }
function agent(request: object): Promise<any> { return new Promise((resolve, reject) => { const client = createConnection(join(dir, 'agent.sock')); let output = ''; client.on('connect', () => client.write(JSON.stringify(request) + '\n')); client.on('data', data => output += data.toString()); client.on('end', () => { try { resolve(JSON.parse(output)); } catch (error) { reject(error); } }); client.on('error', reject); }); }
async function until(check: () => boolean) { for (let i = 0; i < 50; i++) { if (check()) return; await sleep(20); } throw new Error('timed out'); }
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forge-question-cards-'));
  store = new Store(join(dir, 'state.json')); await store.load();
  await store.set({ id: 'example', kind: 'session', board: 'work', title: 'Example', updatedAt: now.toISOString() });
  board = new BoardService(config(), store, () => now);
  (board as any).deliverLine = async (_question: unknown, line: string) => { delivered.push(line); };
  await board.refresh(); socket = await startAgentSocket(board); server = createHttp(board);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});
after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => socket.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });

test('CLI and socket asks validate numbered options and keep heading-free context', async () => {
  const cli = await run(process.execPath, [resolve('../cli/forge'), 'ask', 'Pick a route?', '--card', 'example', '--option', 'One::Fast', '--option', 'Two::Careful', '--recommended', '2'], { env: { ...process.env, FORJA_AGENT_SOCKET: join(dir, 'agent.sock') } });
  const first = store.questions[cli.stdout.trim()];
  assert.deepEqual(first.options, [{ id: 'o1', label: 'One', consequence: 'Fast' }, { id: 'o2', label: 'Two', consequence: 'Careful', recommended: true }]);
  assert.equal(first.optionsBy, 'session');
  await assert.rejects(run(process.execPath, [resolve('../cli/forge'), 'ask', 'Invalid?', '--card', 'example', '--option', 'Only one'], { env: { ...process.env, FORJA_AGENT_SOCKET: join(dir, 'agent.sock') } }), /options must contain 2 to 4 items/);
  const sessionChange = await agent({ cmd: 'ask-options', session: 'example', args: { questionId: first.id, options: [{ label: 'Left' }, { label: 'Right' }] } });
  assert.equal(sessionChange.ok, true); assert.deepEqual(store.questions[first.id].options?.map(option => option.label), ['Left', 'Right']);
  assert.equal((await agent({ cmd: 'ask-options', session: 'other', args: { questionId: first.id, options: null } })).ok, false);
  const outside = await agent({ cmd: 'ask-options', args: { questionId: first.id, options: [{ label: 'North' }, { label: 'South' }], recommended: 1 } });
  assert.equal(outside.ok, true); assert.equal(store.questions[first.id].optionsBy, 'backfill');
  assert.deepEqual(store.questions[first.id].options?.map(option => [option.label, !!option.recommended]), [['North', true], ['South', false]]);
  const second = await agent({ cmd: 'ask', args: { card: 'example', text: 'Which steps?', context: 'A short plain sentence.', options: [{ label: 'A' }, { label: 'B' }], multi: true } });
  assert.equal(second.ok, true); assert.equal(store.questions[second.questionId].multi, true);
  assert.equal(second.hint, undefined);
  for (const options of [[], [{ label: 'A' }], Array.from({ length: 5 }, (_, i) => ({ label: String(i) })), [{ label: '' }, { label: 'B' }], [{ label: 'A' }, { label: 'a' }], [{ label: 'A'.repeat(81) }, { label: 'B' }], [{ label: 'A', consequence: 'x'.repeat(141) }, { label: 'B' }]]) {
    const response = await agent({ cmd: 'ask', args: { card: 'example', text: 'Invalid?', options } });
    assert.equal(response.ok, false, JSON.stringify(options));
  }
  assert.equal((await agent({ cmd: 'ask', args: { card: 'example', text: 'Invalid?', options: [{ label: 'A' }, { label: 'B' }], recommended: 3 } })).ok, false);
});

test('card answer accepts option, text and both; multi selection is explicit; options clear', async () => {
  const q = await board.ask('example', 'Choose?', undefined, undefined, undefined, undefined, { options: [{ label: 'First' }, { label: 'Second' }] });
  assert.equal((await api(`/api/questions/${q.id}/answer`, { optionIds: ['o1', 'o2'] })).status, 400);
  assert.equal((await api(`/api/questions/${q.id}/answer`, {})).status, 400);
  const answer = await api(`/api/questions/${q.id}/answer`, { optionIds: ['o2'], text: 'because' });
  assert.equal(answer.status, 200);
  await until(() => delivered.includes('[OWNER] Sobre «Choose?»: Second — because'));
  // owner decision 2026-12-03 "perfectly instant": no hold, so a second answer and an Undo find it already delivered
  assert.equal((await api(`/api/questions/${q.id}/answer`, { optionIds: ['o1'] })).status, 409);
  assert.equal((await api(`/api/questions/${q.id}/undo`, {})).status, 409);
  const multi = await board.ask('example', 'Which?', undefined, undefined, undefined, undefined, { options: [{ label: 'X' }, { label: 'Y' }] });
  const set = await api(`/api/questions/${multi.id}/options`, { options: [{ label: 'A' }, { label: 'B' }], multi: true, optionsBy: 'backfill' });
  assert.equal(set.status, 200); assert.equal(set.data.question.multi, true); assert.equal(set.data.question.optionsBy, 'backfill');
  assert.equal((await api(`/api/questions/${multi.id}/answer`, { optionIds: ['o1', 'o2'] })).status, 200);
  await until(() => delivered.includes('[OWNER] Sobre «Which?»: A; B'));
  const cleared = await board.ask('example', 'Words?', undefined, undefined, undefined, undefined, { options: [{ label: 'P' }, { label: 'Q' }] });
  assert.equal((await api(`/api/questions/${cleared.id}/options`, { options: null })).status, 200);
  assert.equal(store.questions[cleared.id].options, undefined); assert.equal(store.questions[cleared.id].optionsBy, undefined);
  assert.equal((await api(`/api/questions/${cleared.id}/answer`, { optionIds: ['o1'] })).status, 400);
  assert.equal((await api(`/api/questions/${cleared.id}/answer`, { text: 'Free text' })).status, 200);
  await until(() => delivered.includes('[OWNER] Sobre «Words?»: Free text'));
});

test('an answer is delivered at once and exactly once, also across a restart', async () => {
  const q = await board.ask('example', 'Ship route?', undefined, undefined, undefined, 'Route', { options: [{ label: 'One' }, { label: 'Two' }] });
  const before = delivered.length;
  const started = Date.now();
  assert.equal((await api(`/api/questions/${q.id}/answer`, { optionIds: ['o2'], text: 'with note' })).status, 200);
  await until(() => delivered.length > before);
  const ms = Date.now() - started;
  console.log(`answer delivered in ${ms} ms`);
  assert.ok(ms < 1000, `delivered in ${ms} ms`);
  assert.deepEqual(delivered.slice(before), ['[OWNER] Sobre «Route»: Two — with note']);
  assert.equal((await api(`/api/questions/${q.id}/answer`, { optionIds: ['o1'] })).status, 409);
  // the delivery is recorded (question closed, answer saved) before the process restarts
  await until(() => store.answers.some(row => row.questionId === q.id) && !!store.questions[q.id]?.closedAt);
  await new Promise<void>(resolve => socket.close(() => resolve()));
  await new Promise<void>(resolve => server.close(() => resolve()));
  const loaded = new Store(join(dir, 'state.json')); await loaded.load();
  board = new BoardService(config(), loaded, () => now);
  (board as any).deliverLine = async (_question: unknown, line: string) => { delivered.push(line); };
  server = createHttp(board); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  socket = await startAgentSocket(board);
  now = new Date(now.getTime() + 10000); await board.refresh();
  assert.equal(delivered.length, before + 1, `a restart delivers nothing again: ${JSON.stringify(delivered.slice(before))}`);
  assert.equal((await api(`/api/questions/${q.id}/undo`, {})).status, 409);
});

test('a single option and free text each deliver the chosen answer', async () => {
  const first = await board.ask('example', 'Pick one?', undefined, undefined, undefined, undefined, { options: [{ label: 'Alpha' }, { label: 'Beta' }] });
  assert.equal((await api(`/api/questions/${first.id}/answer`, { optionIds: ['o1'] })).status, 200);
  now = new Date(now.getTime() + 5001); await board.refresh();
  await until(() => store.questions[first.id]?.closedAt !== undefined || board.store.questions[first.id]?.closedAt !== undefined);
  assert.equal(delivered.at(-1), '[OWNER] Sobre «Pick one?»: Alpha');
  const second = await board.ask('example', 'Explain?', undefined, undefined, undefined, undefined);
  assert.equal((await api(`/api/questions/${second.id}/answer`, { text: 'My own answer' })).status, 200);
  now = new Date(now.getTime() + 5001); await board.refresh();
  await until(() => board.store.questions[second.id]?.closedAt !== undefined);
  assert.equal(delivered.at(-1), '[OWNER] Sobre «Explain?»: My own answer');
});
