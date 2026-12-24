import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { tmux } from '../src/tmux.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-it7-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
let dir: string, home: string, agent: string, statusFile: string, config: Config, board: BoardService;
let http: ReturnType<typeof createHttp>, socket: Awaited<ReturnType<typeof startAgentSocket>>;
let now = new Date(), port = 0;
const tick = (ms: number) => { now = new Date(now.getTime() + ms); };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await check()) return; await sleep(100); }
  throw new Error('condition timed out');
}
async function api(path: string, method = 'GET', value?: unknown) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' }, body: value === undefined ? undefined : JSON.stringify(value) });
  return { status: response.status, data: await response.json() };
}
function agentSocket(request: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const connection = createConnection(config.agentSocket!);
    let response = '';
    connection.on('connect', () => connection.write(JSON.stringify(request) + '\n'));
    connection.on('data', chunk => { response += chunk.toString(); });
    connection.on('end', () => { try { resolve(JSON.parse(response)); } catch (error) { reject(error); } });
    connection.on('error', reject);
  });
}
async function send(name: string, line: string) { await tmux(config, ['send-keys', '-t', `=${name}:`, line, 'Enter']); }

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-it7-'));
  home = join(dir, 'agent-7');
  await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'example'), { recursive: true });
  agent = join(dir, 'fakeagent');
  await writeFile(agent, '#!/bin/sh\nwhile IFS= read -r line; do case "$line" in /exit) exit 0;; start) printf "✻ Working… (3s · esc to interrupt)\\n";; stop) printf "\\033[2J\\033[HStopped\\n";; *) printf "ECHO:%s\\n" "$line";; esac; done\n');
  await chmod(agent, 0o755);
  statusFile = join(dir, 'customers.json');
  await writeFile(statusFile, JSON.stringify({ sessions: {}, members: ['customer-007'], hidden: ['customer-018'] }));
  const customerHook = join(dir, 'customer-hook');
  await writeFile(customerHook, `#!/bin/sh\ncat '${statusFile}'\n`); await chmod(customerHook, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [
      { id: 'work', name: 'Programs', columns: ['For you', 'Working', 'Rest', 'Todo', 'Archived'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true },
      { id: 'customers', name: 'Customers', columns: ['For you', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] },
    ], agents: { fake: { label: 'Fake', process: 'fakeagent', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: `${agent} --model {model}`, resume: `${agent} --model {model} --resume {id}`, workingPattern: 'esc to interrupt' } },
    hooks: { customerStatus: customerHook }, sessionCwd: dir, agentSocket: join(dir, 'agent.sock') });
  await tmux(config, ['new-session', '-d', '-s', 'prog-agent', '-c', dir, `exec env FAKE_HOME='${home}' '${agent}' --model test`]);
  await tmux(config, ['new-session', '-d', '-s', 'customer-018', '-c', dir, `exec env FAKE_HOME='${home}' '${agent}' --model test`]);
  const pid = Number((await tmux(config, ['display-message', '-p', '-t', '=prog-agent:', '#{pane_pid}'])).trim());
  await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: 'conversation-7' }));
  // the conversation of the program that exits before the board knew it (test 'an exited program in an open pane')
  await writeFile(join(home, 'projects', 'example', '11111111-2222-3333-4444-555555555555.jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Dejé el borrador listo. ¿Lo reviso mañana?' }] } }) + '\n');
  await writeFile(join(home, 'projects', 'example', 'conversation-7.jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'The report is ready. More details follow.' }] } }) + '\n');
  const store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store, () => new Date(now)); await board.refresh();
  socket = await startAgentSocket(board); http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  port = (http.address() as import('node:net').AddressInfo).port;
});
after(async () => {
  await new Promise<void>(resolve => http?.close(() => resolve()));
  await new Promise<void>(resolve => socket?.close(() => resolve()));
  if (config) await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

// The card reads the end of the last message (2026-10-17, owner's GO): a short last paragraph shows whole.
test('program works, stops with its transcript line, settles after seen, delivers, and wakes with its conversation', async () => {
  await send('prog-agent', 'start');
  await until(async () => { await board.refresh(); return board.card('prog-agent')?.turn === 'working' && (await board.screen('prog-agent')).text.includes('esc to interrupt'); });
  assert.equal(board.card('prog-agent')?.lastSaid, 'The report is ready. More details follow.');
  // Opening a working card marks nothing, so the stop that follows still gets its dot (review of 2d2acdb).
  assert.equal((await api('/api/cards/prog-agent/seen', 'POST', {})).status, 200);
  assert.equal(board.store.cards['prog-agent']?.seenAt ?? null, null);
  await send('prog-agent', 'stop'); await sleep(100);
  tick(6 * 60000);
  const mismatch = await board.audit();
  assert.ok(!mismatch.mismatches.some(item => item.cardId === 'prog-agent'), 'the confirming refresh sees the stopped screen');
  await board.refresh();
  assert.equal(board.card('prog-agent')?.why, 'stopped'); assert.equal(board.card('prog-agent')?.line, 'The report is ready. More details follow.');
  assert.equal(board.card('prog-agent')?.dot, false);
  assert.deepEqual((await board.audit()).mismatches, []);
  // A working session with an open question stays working and keeps the question in the inbox.
  const asked = await board.ask('prog-agent', 'Publish now?');
  await send('prog-agent', 'start'); await until(async () => { await board.refresh(); return (await board.screen('prog-agent')).text.includes('esc to interrupt'); });
  assert.deepEqual([board.card('prog-agent')?.turn, board.card('prog-agent')?.questionsOpen], ['working', 1]);
  assert.ok(board.state.inbox.some(item => item.cardId === 'prog-agent' && item.questions.some(q => q.id === asked.id)));
  assert.deepEqual((await board.audit()).mismatches, []);
  await board.patch('prog-agent', { need: null }); assert.ok(asked.id);
  await board.closeQuestion(asked.id, 'test complete');
  await send('prog-agent', 'stop'); await sleep(100); await board.refresh();
  assert.equal((await api('/api/audit')).data.counted24h, mismatch.mismatches.length);
  assert.equal((await api('/api/cards/prog-agent/seen', 'POST', {})).status, 200);
  assert.equal(board.card('prog-agent')?.turn, 'rest'); assert.equal(board.card('prog-agent')?.dot, false);
  tick(1);
  const delivery = await agentSocket({ cmd: 'done', session: 'prog-agent', args: { reason: 'Report delivered' } });
  assert.equal(delivery.card.why, 'finished'); assert.equal(delivery.card.dot, true);
  const oldIdentity = board.card('prog-agent')?.sessionId;
  // The end action reads the transcript after the CLI exits.
  await writeFile(join(home, 'projects', 'example', 'conversation-7.jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Final words here. Nothing else.' }] } }) + '\n', { flag: 'a' });
  await board.closeCard('prog-agent', false, { sessionId: board.card('prog-agent')!.sessionId!, sessionCreated: board.card('prog-agent')!.sessionCreated! }); await board.refresh();
  const closed = board.card('prog-agent')!;
  assert.equal(closed.lastSaid, 'Final words here. Nothing else.');
  assert.equal(closed.column, 3); assert.equal(closed.canWake, true);
  const screen = await api('/api/cards/prog-agent/screen'); assert.equal(screen.status, 200); assert.equal(typeof screen.data.text, 'string');
  assert.equal((await api('/api/cards/prog-agent/wake', 'POST', {})).status, 200);
  assert.notEqual(board.card('prog-agent')?.sessionId, oldIdentity);
  assert.equal((await tmux(config, ['display-message', '-p', '-t', '=prog-agent:', '#{session_name}'])).trim(), 'prog-agent');
  const resumed = (await tmux(config, ['display-message', '-p', '-t', '=prog-agent:', '#{pane_start_command}'])).trim();
  assert.match(resumed, /conversation-7/);
  assert.equal(board.card('prog-agent')?.board, 'work');
});

// 17-oct: right after a stop the card showed a line up to 2 minutes old (the transcript was read every 2 min).
test('the pass that sees a session stop reads its transcript at once, so the card says where it just ended', async () => {
  await until(async () => { await board.refresh(); return board.card('prog-agent')?.agentState !== 'gone' && !!board.card('prog-agent')?.agent; }, 15000);
  const pid = Number((await tmux(config, ['display-message', '-p', '-t', '=prog-agent:', '#{pane_pid}'])).trim());
  await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: 'conversation-7' }));
  tick(60000); // later than the delivery of the previous test
  await send('prog-agent', 'start');
  await until(async () => { await board.refresh(); return board.card('prog-agent')?.turn === 'working'; });
  await writeFile(join(home, 'projects', 'example', 'conversation-7.jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Listo. ¿Lo publico ya?' }] } }) + '\n', { flag: 'a' });
  await send('prog-agent', 'stop'); await sleep(200);
  await until(async () => { await board.refresh(); return board.card('prog-agent')?.turn !== 'working'; });
  assert.equal(board.card('prog-agent')?.lastSaid, 'Listo. ¿Lo publico ya?'); assert.equal(board.card('prog-agent')?.line, 'Listo. ¿Lo publico ya?');
});

// 17-oct: a program that exited before the board knew its conversation (shell-235140) showed "Se cerró" with no
// sentence and no Despertar while its pane stayed open. Its screen says how to resume it; Despertar resumes it there.
test('an exited program in an open pane gets its conversation from the screen, its last sentence and Despertar in that pane', async () => {
  const id = '11111111-2222-3333-4444-555555555555';
  await tmux(config, ['new-session', '-d', '-s', 'prog-exit', '-c', dir, 'sh']);
  try {
    await send('prog-exit', `FAKE_HOME='${home}' '${agent}' --model test`);
    await until(async () => { await board.refresh(); return board.card('prog-exit')?.agent === 'fake' && board.card('prog-exit')?.agentState !== 'gone'; }, 10000);
    // like Claude Code, the hint is on screen as the program exits
    await send('prog-exit', `claude --resume ${id}`); await sleep(300);
    await tmux(config, ['send-keys', '-t', '=prog-exit:', 'C-d']);
    await until(async () => { await board.refresh(); const c = board.card('prog-exit'); return c?.agentState === 'gone' && c.canWake; }, 10000);
    const closed = board.card('prog-exit')!;
    assert.deepEqual([closed.why, closed.lastSaid, closed.line], ['closed', 'Dejé el borrador listo. ¿Lo reviso mañana?', 'Dejé el borrador listo. ¿Lo reviso mañana?']);
    assert.equal(board.store.cards['prog-exit']?.resumeId, id);
    assert.equal((await api('/api/cards/prog-exit/wake', 'POST', {})).status, 200);
    await until(async () => { await board.refresh(); const c = board.card('prog-exit'); return c?.agentState !== 'gone' && !c?.canWake; }, 10000);
    assert.match((await tmux(config, ['capture-pane', '-p', '-J', '-t', '=prog-exit:'])), new RegExp(`--resume '?${id}`));
  } finally { await tmux(config, ['kill-session', '-t', '=prog-exit:']).catch(() => {}); }
});

test('registry customers include asleep sessions, hide synthetic sessions, and an unanswered chat is not the owner\'s', async () => {
  const waitingSince = new Date(now.getTime() - 11 * 60000).toISOString();
  await writeFile(statusFile, JSON.stringify({ sessions: { 'customer-038': { name: 'Waiting customer', lastFrom: 'customer', lastAt: waitingSince, waitingSince, lastText: 'Please reply' } }, members: ['customer-007', 'customer-038'], hidden: ['customer-018'] }));
  tick(61000); await board.refresh();
  assert.equal(board.card('customer-007')?.board, 'customers'); assert.equal(board.card('customer-007')?.asleep, true);
  assert.equal(board.card('customer-018'), undefined);
  assert.deepEqual([board.card('customer-038')?.turn, board.card('customer-038')?.why, board.card('customer-038')?.dot], ['rest', null, false]);
  assert.ok(!board.state.inbox.some(item => item.cardId === 'customer-038'));
  await writeFile(statusFile, JSON.stringify({ sessions: { 'customer-038': { name: 'Waiting customer', lastFrom: 'us', lastAt: now.toISOString(), lastText: 'Answered' } }, members: ['customer-007', 'customer-038'], hidden: ['customer-018'] }));
  tick(61000); await board.refresh();
  assert.equal(board.card('customer-038')?.turn, 'rest'); assert.equal(board.card('customer-038')?.dot, false);
  assert.equal((await api('/api/cards/customer-038', 'PATCH', { column: 0 })).status, 400);
});

test('audit respects a deleted session tombstone while its pane is still alive', async () => {
  await tmux(config, ['new-session', '-d', '-s', 'prog-deleted-audit', '-c', dir, `exec env FAKE_HOME='${home}' '${agent}' --model test`]);
  await board.refresh();
  const pane = board.pane('prog-deleted-audit')!;
  assert.ok(board.card('prog-deleted-audit'));
  board.store.tombstones['prog-deleted-audit'] = { sessionId: pane.sessionId, sessionCreated: pane.sessionCreated, panePid: pane.pid };
  delete board.store.cards['prog-deleted-audit'];
  await board.refresh();
  assert.equal(board.card('prog-deleted-audit'), undefined);
  assert.ok(!(await board.audit()).mismatches.some(item => item.cardId === 'prog-deleted-audit'));
  await tmux(config, ['kill-session', '-t', '=prog-deleted-audit:']);
});

test('agent socket note records its caller, and a session started from it receives the full brief', async () => {
  const response = await agentSocket({ cmd: 'note-add', session: 'prog-agent', args: { title: 'Investigate export', work: 'Check the generated file.', keep: true } });
  assert.equal(response.ok, true);
  const note = board.card(response.card.id)!;
  assert.equal(note.createdBy, 'prog-agent'); assert.equal(note.createdAt, now.toISOString());
  assert.match(note.brief!, /Tarea: Investigate export/); assert.match(note.brief!, /Check the generated file/);
  const started = await api('/api/sessions', 'POST', { name: 'note-worker', agent: 'fake', model: 'test', account: 'auto', fromNote: note.id });
  assert.equal(started.status, 201); assert.equal(board.card(note.id)?.givenTo, 'note-worker'); assert.ok(board.card(note.id)?.closedAt);
  await until(async () => (await tmux(config, ['capture-pane', '-p', '-t', '=note-worker:'])).includes('Tarea: Investigate export'));
  const pane = await tmux(config, ['capture-pane', '-p', '-t', '=note-worker:']);
  assert.match(pane, /Check the generated file/); assert.match(pane, /La pidió: prog-agent/);
});

test('iteration 8 exposes all open questions newest first and keeps one inbox item', async () => {
  const first = await board.ask('prog-agent', 'First?'); const second = await board.ask('prog-agent', 'Second?');
  // Iteration 8 replaces the single public question and laterQuestions queue with questions[].
  assert.deepEqual(board.card('prog-agent')?.questions.map(item => item.id), [second.id, first.id]);
  assert.equal(board.state.inbox.filter(item => item.cardId === 'prog-agent').length, 1);
  await board.answer('prog-agent', first.id, 'Proceed');
  await until(async () => !!board.store.questions[first.id].closedAt);
  assert.deepEqual(board.card('prog-agent')?.questions.map(item => item.id), [second.id]);
  assert.equal(board.card('prog-agent')?.why, 'question');
});

test('two asks at the same moment both land in the question store', async () => {
  for (const q of board.card('prog-agent')?.questions || []) await board.closeQuestion(q.id, 'previous test complete');
  const [first, second] = await Promise.all([board.ask('prog-agent', 'First?'), board.ask('prog-agent', 'Second?')]);
  // Iteration 8 stores all questions by ID and exposes them newest first.
  assert.ok(board.store.questions[first.id]); assert.ok(board.store.questions[second.id]);
  assert.deepEqual(new Set(board.card('prog-agent')?.questions.map(item => item.id)), new Set([first.id, second.id]));
  await board.closeQuestion(first.id, 'test complete'); await board.closeQuestion(second.id, 'test complete');
});

test('a working line left on screen after the agent exited is not work and does not undo an archive', async () => {
  await tmux(config, ['new-session', '-d', '-s', 'prog-stale', '-c', dir, `sh -c 'printf "✻ Working… (3s · esc to interrupt)\\n"; exec sleep 600'`]);
  try {
    const [sessionId, sessionCreated] = (await tmux(config, ['display-message', '-p', '-t', '=prog-stale:', '#{session_id}\t#{session_created}'])).trim().split('\t');
    await board.store.set({ id: 'prog-stale', kind: 'session', board: 'work', title: 'prog-stale', updatedAt: now.toISOString(), agent: 'fake', sessionId, sessionCreated, workedAt: new Date(now.getTime() - 3600000).toISOString() });
    await sleep(1100); await board.refresh();
    assert.notEqual(board.card('prog-stale')?.turn, 'working');
    // The agent exited and only its tmux pane remains: a closed program (rule 7), not a stopped one.
    assert.equal(board.card('prog-stale')?.why, 'closed');
    await board.closeCard('prog-stale', false, { sessionId, sessionCreated }); await board.refresh(); await board.refresh();
    assert.ok(board.card('prog-stale')?.closedAt);
    assert.equal(board.config.boards.find(item => item.id === 'work')?.groups[board.card('prog-stale')!.column], 'archived');
  } finally { await tmux(config, ['kill-session', '-t', '=prog-stale:']).catch(() => undefined); await board.store.delete('prog-stale'); }
});
