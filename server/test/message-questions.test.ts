// Message questions (docs/ref-api.md, "Message questions"): a question about sending a message carries who gets it, the
// channel, the exact text and the last message each way; the owner sends it as is, sends his own version byte for byte,
// or not. Who waits is the truth: a customer only while their last message is unanswered.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
const now = new Date('2026-12-07T12:00:00Z');
const delivered: string[] = [];
const statusFile = () => join(dir, 'customers.json');
async function api(path: string, input: object) { const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }); return { status: response.status, data: await response.json() as any }; }
function agent(request: object): Promise<any> { return new Promise((resolve, reject) => { const client = createConnection(join(dir, 'agent.sock')); let output = ''; client.on('connect', () => client.write(JSON.stringify(request) + '\n')); client.on('data', data => output += data.toString()); client.on('end', () => { try { resolve(JSON.parse(output)); } catch (error) { reject(error); } }); client.on('error', reject); }); }
async function until(check: () => boolean) { for (let i = 0; i < 100; i++) { if (check()) return; await sleep(20); } throw new Error('timed out'); }
const cli = (...args: string[]) => run(process.execPath, [resolve('../cli/forge'), ...args], { env: { ...process.env, FORJA_AGENT_SOCKET: join(dir, 'agent.sock') } });
async function customers(sessions: Record<string, object>) {
  await writeFile(statusFile(), JSON.stringify({ sessions }));
  (board as unknown as { hookAt: { customer: number } }).hookAt.customer = -Infinity;
  await board.refresh();
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forge-message-questions-'));
  const hook = join(dir, 'customer-status');
  await writeFile(hook, `#!/bin/sh\ncat '${join(dir, 'customers.json')}'\n`); await chmod(hook, 0o755);
  await writeFile(join(dir, 'customers.json'), JSON.stringify({ sessions: {} }));
  store = new Store(join(dir, 'state.json')); await store.load();
  await store.set({ id: 'example', kind: 'session', board: 'work', title: 'Example', updatedAt: now.toISOString() });
  await store.set({ id: 'customer-ana', kind: 'session', board: 'clients', title: 'customer-ana', updatedAt: now.toISOString() });
  board = new BoardService(validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, agentSocket: join(dir, 'agent.sock'), hooks: { customerStatus: hook },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }, { id: 'clients', name: 'Clients', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] }],
    agents: {}, staleRecheck: { mode: 'off' } }), store, () => now);
  (board as any).deliverLine = async (_question: unknown, line: string) => { delivered.push(line); };
  await board.refresh(); socket = await startAgentSocket(board); server = createHttp(board);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});
after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => socket.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });

test('forge ask --to --channel --message keeps who, when, the exact text, both last messages and the files', async () => {
  const out = await cli('ask', 'Send the follow-up to Ana?', '--card', 'example', '--to', 'Ana from Example Shop', '--channel', 'whatsapp', '--send-at', 'today 13:40',
    '--message', 'Hi Ana, did you check it with Leo?', '--message', 'Collections are ready  \nif you want a short call',
    '--theirs', 'I will check it with Leo', '--theirs-at', '2026-11-27', '--ours', 'Here is the proposal', '--ours-at', '2026-11-26T18:02', '--attach', 'Proposal.pdf',
    '--recommendation', 'Send it: it brings something new.');
  const q = store.questions[out.stdout.trim()];
  assert.deepEqual(q.message, { to: 'Ana from Example Shop', channel: 'whatsapp', sendAt: 'today 13:40', bubbles: ['Hi Ana, did you check it with Leo?', 'Collections are ready  \nif you want a short call'], theirs: { text: 'I will check it with Leo', at: '2026-11-27' }, ours: { text: 'Here is the proposal', at: '2026-11-26T18:02' }, attachments: ['Proposal.pdf'] });
  assert.deepEqual(q.options, [{ id: 'o1', label: 'Enviar', recommended: true }, { id: 'o2', label: 'No enviar' }]);
  const shown = board.card('example')!.questions.find(item => item.id === q.id)!;
  assert.deepEqual(shown.message, q.message, 'the board shows the message as asked');
  const skip = await cli('ask', 'Send it?', '--card', 'example', '--to', 'Ana', '--channel', 'email', '--message', 'Hello', '--recommended', '2');
  assert.deepEqual(store.questions[skip.stdout.trim()].options, [{ id: 'o1', label: 'Enviar' }, { id: 'o2', label: 'No enviar', recommended: true }]);
});

test('a message question without its exact text, or with its own options, is refused to the session', async () => {
  await assert.rejects(cli('ask', 'Send it?', '--card', 'example', '--to', 'Ana', '--channel', 'whatsapp'), /needs --to .*--channel .*--message/);
  await assert.rejects(cli('ask', 'Send it?', '--card', 'example', '--message', 'Hello'), /needs --to/);
  const bad = [
    { message: { to: 'Ana', channel: 'whatsapp', bubbles: [] } },
    { message: { to: 'Ana', channel: 'whatsapp', bubbles: ['   '] } },
    { message: { to: '', channel: 'whatsapp', bubbles: ['Hi'] } },
    { message: { to: 'Ana', bubbles: ['Hi'] } },
    { message: { to: 'Ana', channel: 'whatsapp', bubbles: ['Hi'], theirs: { text: 'x', at: 'last week' } } },
    { message: { to: 'Ana', channel: 'whatsapp', bubbles: ['Hi'], extra: 1 } },
    { message: { to: 'Ana', channel: 'whatsapp', bubbles: ['Hi'] }, options: [{ label: 'A' }, { label: 'B' }] },
    { message: { to: 'Ana', channel: 'whatsapp', bubbles: ['Hi'] }, recommended: 3 },
  ];
  for (const args of bad) assert.equal((await agent({ cmd: 'ask', args: { card: 'example', text: 'Send it?', ...args } })).ok, false, JSON.stringify(args));
  const plain = await board.ask('example', 'Plain?', undefined, undefined, undefined, undefined, { options: [{ label: 'A' }, { label: 'B' }] });
  assert.equal(store.questions[plain.id].message, undefined, 'a question without --to stays an ordinary question');
});

test('Enviar sends the exact text; his own version goes back byte for byte; No enviar and his words are clear', async () => {
  const message = { to: 'Ana', channel: 'whatsapp', bubbles: ['Hi Ana', 'Second line'] };
  const asIs = await board.ask('example', 'Send A?', undefined, undefined, undefined, undefined, { message });
  assert.equal((await api(`/api/questions/${asIs.id}/answer`, { optionIds: ['o1'], message: ['Hi Ana', 'Second line'] })).status, 200, 'the same text is no version');
  await until(() => delivered.some(line => line.startsWith('[OWNER] Sobre «Send A?»: Enviar.')));
  assert.equal(delivered.at(-1), '[OWNER] Sobre «Send A?»: Enviar. Mándalo exactamente como está (2 mensajes, en este orden), sin cambiar nada:\n<<<\nHi Ana\n>>>\n<<<\nSecond line\n>>>');

  const edited = await board.ask('example', 'Send B?', undefined, undefined, undefined, undefined, { message });
  const mine = ['  Hi Ana,\n\ttwo spaces  and a tab ', 'Bye'];
  assert.equal((await api(`/api/questions/${edited.id}/answer`, { optionIds: ['o1'], message: mine })).status, 200);
  await until(() => delivered.some(line => line.includes('«Send B?»')));
  assert.equal(delivered.at(-1), `[OWNER] Sobre «Send B?»: Enviar mi versión. Lo edité: manda exactamente este texto (2 mensajes, en este orden), byte por byte, en lugar del tuyo:\n<<<\n${mine[0]}\n>>>\n<<<\n${mine[1]}\n>>>`);

  const no = await board.ask('example', 'Send C?', undefined, undefined, undefined, undefined, { message });
  assert.equal((await api(`/api/questions/${no.id}/answer`, { optionIds: ['o2'], message: ['Other'] })).status, 400, 'a version goes only with Enviar');
  assert.equal((await api(`/api/questions/${no.id}/answer`, { optionIds: ['o1'], message: ['  '] })).status, 400, 'a blank version is refused');
  assert.equal((await api(`/api/questions/${no.id}/answer`, { optionIds: ['o2'] })).status, 200);
  await until(() => delivered.some(line => line.includes('«Send C?»')));
  assert.equal(delivered.at(-1), '[OWNER] Sobre «Send C?»: No enviar.');
  await until(() => board.store.answers.find(item => item.questionId === no.id)?.via === 'board');

  const words = await board.ask('example', 'Send D?', undefined, undefined, undefined, undefined, { message: { ...message, bubbles: ['Only one'] } });
  await board.answerByNotice(words.id, undefined, 'Si');
  await until(() => delivered.some(line => line.includes('«Send D?»')));
  assert.equal(delivered.at(-1), '[OWNER] Sobre «Send D?»: Si\n(Esto es sobre el mensaje que propusiste:\n<<<\nOnly one\n>>>\n)', 'a reply in words says which text it is about');

  const plain = await board.ask('example', 'Plain E?', undefined, undefined, undefined, undefined, { options: [{ label: 'A' }, { label: 'B' }] });
  assert.equal((await api(`/api/questions/${plain.id}/answer`, { optionIds: ['o1'], message: ['x'] })).status, 400, 'only a message question takes a version');
  assert.equal((await api(`/api/questions/${asIs.id}/options`, { options: [{ label: 'A' }, { label: 'B' }] })).status, 404, 'its two answers are fixed');
});

test('who waits is the truth: a customer only while their last message is unanswered, else the session waits on the owner', async () => {
  await customers({ 'customer-ana': { name: 'Ana', lastFrom: 'us', lastAt: '2026-11-27T15:00:00Z', lastText: 'Here it is' } });
  const q = await board.ask('customer-ana', 'Send Ana the follow-up?', undefined, undefined, undefined, undefined, { askedAt: '2026-12-04T16:00:00Z', message: { to: 'Ana', channel: 'whatsapp', bubbles: ['Hi Ana'], theirs: { text: 'I will check', at: '2026-11-27' } } });
  const shown = () => board.card('customer-ana')!.questions.find(item => item.id === q.id)!;
  assert.deepEqual([shown().waits?.who, shown().waits?.since, shown().waits?.rank], ['session', '2026-12-04T16:00:00.000Z', 2], 'Ana wrote nothing unanswered: the session waits since it asked');
  assert.notEqual(shown().priority.reason.code, 'customer_waiting_long');
  assert.equal(shown().priority.level, 'later', 'no deadline, no impact and nobody else waiting');

  await customers({ 'customer-ana': { name: 'Ana', lastFrom: 'customer', lastAt: '2026-12-06T10:00:00Z', lastText: 'Any news?', waitingSince: '2026-12-06T09:58:00Z' } });
  assert.deepEqual([shown().waits?.who, shown().waits?.name, shown().waits?.since, shown().waits?.rank], ['customer', 'Ana', '2026-12-06T09:58:00Z', 0], 'her unanswered message: she waits since then');
  assert.equal(shown().priority.reason.code, 'customer_waiting_long');
});
