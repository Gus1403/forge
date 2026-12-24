import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Config } from '../src/config.js';
import { validate } from '../src/config.js';
import { Store } from '../src/store.js';
import { BoardService } from '../src/cards.js';
import { createHttp } from '../src/http.js';
import { handleAgentRequest } from '../src/agent-socket.js';
import { paneText, tmux } from '../src/tmux.js';
import { scanTranscript } from '../src/links.js';
import { chunkedUpload } from './upload.js';

// Each test file runs in its own process and owns only its private tmux socket.
delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-it6-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const exec = promisify(execFile);
let dir: string, root: string, outside: string, home: string, config: Config, store: Store, board: BoardService, server: ReturnType<typeof createHttp>, base: string;
let now = new Date();
const tick = (ms: number) => { now = new Date(now.getTime() + ms); };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>) { for (let i = 0; i < 50; i++) { if (await check()) return; await sleep(100); } throw new Error('condition timed out'); }
async function api(path: string, method = 'GET', value?: unknown, headers: Record<string,string> = {}) {
  const response = await fetch(base + path, { method, headers: method === 'GET' ? headers : { 'Content-Type': 'application/json', ...headers }, body: value === undefined ? undefined : JSON.stringify(value) });
  return { status: response.status, data: await response.json() };
}
async function hook(name: string, script: string) { const path = join(dir, name); await writeFile(path, `#!/bin/sh\n${script}\n`); await chmod(path, 0o755); return path; }

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-it6-'));
  root = join(dir, 'files'); outside = join(dir, 'outside'); await mkdir(root); await mkdir(outside);
  home = join(dir, 'agent-home'); await mkdir(home);
  const agent = await hook('fakeagent', 'while IFS= read -r line; do if [ "$line" = /exit ]; then exit 0; fi; printf "ECHO:%s\\n" "$line"; done');
  config = validate({ listen: { host: '127.0.0.1', port: 4798 }, auth: { mode: 'none' },
    boards: [
      { id: 'work', name: 'Work', columns: ['For you', 'Working', 'Rest', 'Todo', 'Archived'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true },
      { id: 'customers', name: 'Customers', columns: ['For you', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] },
      { id: 'routines', name: 'Routines', columns: ['For you', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true },
    ], routines: [{ id: 'daily', name: 'Daily', cadence: 'daily' }],
    agents: { fake: { label: 'Fake', process: 'fakeagent', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: agent, resume: agent + ' --resume {id}' } },
    fileRoots: [root], linkHosts: ['example.test'], autoCloseIdleDays: 7,
    sessionCwd: dir, agentSocket: join(dir, 'agent.sock') });
  await tmux(config, ['new-session', '-d', '-s', 'work-agent', '-c', dir, `FAKE_HOME='${home}' '${agent}'`]);
  await tmux(config, ['new-session', '-d', '-s', 'customer-003', '-c', dir, `FAKE_HOME='${home}' '${agent}'`]);
  store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store, () => new Date(now)); await board.refresh();
  server = createHttp(board); await new Promise<void>(resolve => server.listen(4798, '127.0.0.1', resolve)); base = 'http://127.0.0.1:4798';
});
after(async () => { await new Promise<void>(resolve => server?.close(() => resolve())); await tmux(config, ['kill-server']).catch(() => {}); if (dir) await rm(dir, { recursive: true, force: true }); });

test('config validates the parallel derived groups', () => {
  assert.throws(() => validate({ ...config, boards: [{ ...config.boards[0], groups: ['you'] }] }), /Invalid groups/);
  assert.throws(() => validate({ ...config, boards: [{ ...config.boards[1], groups: ['you', 'working', 'rest', 'rest'] }] }), /Invalid groups/);
});

test('delivery shows a finished dot, and owner actions preserve delivery', async () => {
  const page = join(root, 'delivery.html'); await writeFile(page, '<h1>Done</h1>');
  tick(61000); await board.refresh();
  const done = await handleAgentRequest(board, { cmd: 'done', args: { card: 'work-agent', reason: 'Verified', result: page } });
  assert.ok(done.card);
  assert.equal(done.card.why, 'finished'); assert.equal(done.card.turn, 'you'); assert.equal(done.card.dot, true);
  assert.equal(done.card.delivery?.reason, 'Verified'); assert.equal(done.card.links[0].url, page);
  assert.ok(board.state.inbox.some(item => item.why === 'finished' && item.cardId === 'work-agent'));
  assert.equal((await api('/api/cards/work-agent/seen', 'POST', {})).status, 200);
  assert.equal(board.card('work-agent')?.dot, false);
  await board.store.set({ ...board.store.cards['work-agent'], resumeId: 'conversation-iteration6', resumeHome: home, resumeCwd: dir });
  const identity = board.card('work-agent')!;
  assert.equal((await api('/api/cards/work-agent/close', 'POST', { sessionId: identity.sessionId, sessionCreated: identity.sessionCreated, force: true })).data.column, 3);
  assert.ok(board.card('work-agent')?.closedAt);
  assert.equal((await api('/api/cards/work-agent/reopen', 'POST', {}, { 'X-Forja-Session-Id': 'stale' })).status, 200);
  assert.equal((await api('/api/cards/work-agent/reopen', 'POST', {})).status, 200);
  await board.deliver('work-agent', 'Again', page);
  const missing = await api('/api/cards/work-agent/missing', 'POST', { text: 'Please add a source' });
  assert.equal(missing.data.delivery.reason, 'Again');
  assert.match(await paneText(config, board.pane('work-agent')!.id), /Please add a source/);
  // Iteration 7 removed the nudge: the board shows the stop with the session's last sentence instead.
  assert.equal((await api('/api/cards/work-agent/nudge', 'POST', {})).status, 404);
  assert.equal((await api('/api/cards/work-agent', 'PATCH', { need: 'done' })).status, 400);
});

// 2026-10-17 (owner's GO): no 3-minute grace any more; a session whose working line is gone is the owner's turn at once.
test('a stop is the owner\'s turn at once, and an idle live session stays open', async () => {
  await board.patch('work-agent', { need: null });
  await board.store.set({ ...board.store.cards['work-agent'], delivery: null, closedAt: null, seenAt: null, workedAt: now.toISOString() });
  await board.refresh();
  assert.equal(board.card('work-agent')?.why, 'stopped'); assert.equal(board.card('work-agent')?.dot, false);
  await board.seen('work-agent'); assert.equal(board.card('work-agent')?.turn, 'rest');
  tick(8 * 86400000); await board.refresh();
  assert.equal(board.card('work-agent')?.closedAt, null);
  const question = await board.ask('work-agent', 'New question?');
  assert.equal(board.card('work-agent')?.why, 'question'); assert.equal(board.card('work-agent')?.closedAt, null);
  await board.patch('work-agent', { need: null });
  await board.closeQuestion(question.id, 'test complete');
});

test('gone resumable program keeps a closed signal until seen and stays open', async () => {
  await board.store.set({ ...board.store.cards['work-agent'], delivery: null, closedAt: null, question: null, seenAt: null, workedAt: now.toISOString() });
  await tmux(config, ['kill-session', '-t', '=work-agent:']); await board.refresh();
  assert.equal(board.card('work-agent')?.agentState, 'gone');
  assert.equal(board.card('work-agent')?.why, 'closed'); assert.equal(board.card('work-agent')?.dot, false);
  await board.seen('work-agent'); assert.equal(board.card('work-agent')?.dot, false);
  tick(8 * 86400000); await board.refresh(); assert.equal(board.card('work-agent')?.closedAt, null);
});

// a1 asks for a session with no card: since iteration 7 an open ask of a carded session, however old, is that card's
// question (next test), so the old-group row needs a session the board does not know.
test('external inbox hooks answer, fail, dismiss persist, and keep last good on timeout', async () => {
  const listFile = join(dir, 'asks.json');
  await writeFile(listFile, JSON.stringify([{ id: 'a1', session: 'gone-chat', label: 'Customer', text: 'Can you decide?', since: new Date(now.getTime()-8*86400000).toISOString() }, { id: 'a2', session: 'missing', label: 'Other', text: 'Another', since: now.toISOString() }]));
  config.hooks = { externalAsks: await hook('list-asks', `cat '${listFile}'`), answerExternalAsk: await hook('answer-ask', 'if [ "$1" = a2 ] && [ "$2" != --close ]; then echo "failed answer" >&2; exit 1; fi\nexit 0') };
  await board.refresh();
  // Iteration 8 outside questions use the same question store and inbox shape.
  assert.deepEqual(board.state.inbox.filter(item => item.cardId === null).map(item => item.id), ['x:a1', 'x:a2']);
  assert.equal(board.state.inbox.find(item => item.id === 'x:a1')?.old, undefined);
  const failed = await api('/api/inbox/x:a2/answer', 'POST', { text: 'No' });
  assert.deepEqual(failed, { status: 200, data: { ok: true } });
  await until(() => !!store.questions['x:a2'].pendingAnswer?.nextAt);
  // The browser percent-encodes the colon; both spellings must reach the same item.
  assert.equal((await api('/api/inbox/x%3Aa1/answer', 'POST', { text: 'Yes' })).status, 200);
  await until(() => !!store.questions['x:a1'].closedAt);
  assert.ok(!board.state.inbox.some(item => item.id === 'x:a1'));
  await api('/api/inbox/dismiss', 'POST', { ids: ['x:a2'] });
  const restored = new Store(store.path); await restored.load(); assert.ok(restored.dismissed.includes('a2'));
  await writeFile(listFile, JSON.stringify([{ id: 'a3', session: 'customer-003', label: 'Customer', text: 'Still there', since: now.toISOString() }]));
  tick(61000); await board.refresh(); assert.equal(board.card('customer-003')?.questions[0]?.id, 'x:a3');
  // Two fresh asks of the same card: one row for the card (the newest first), never a second row for it.
  await writeFile(listFile, JSON.stringify([{ id: 'a3', session: 'customer-003', label: 'Customer', text: 'Still there', since: now.toISOString() }, { id: 'a4', session: 'customer-003', label: 'Customer', text: 'And this?', since: new Date(now.getTime() + 1000).toISOString() }]));
  tick(61000); await board.refresh();
  // The newest question shows first within a card.
  assert.deepEqual(board.state.inbox.filter(item => item.cardId === 'customer-003').map(item => item.questions.map(q => q.id)), [['x:a4', 'x:a3']]);
  await writeFile(listFile, JSON.stringify([{ id: 'a3', session: 'customer-003', label: 'Customer', text: 'Still there', since: now.toISOString() }]));

  config.hooks.externalAsks = await hook('timeout-asks', 'exec sleep 16');
  // The last good list (a3 and a4) is kept on timeout; its newest is the card's question.
  tick(61000); await board.refresh(); assert.equal(board.card('customer-003')?.questions[0]?.id, 'x:a4');
});

test('card actions accept an empty body and inbox uses a single card line', async () => {
  const note = await board.note('Empty body');
  const response = await fetch(base + `/api/cards/${note.id}/seen`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  assert.equal(response.status, 200); assert.ok(!board.state.cards.some(card => card.id === note.id));
  for (const item of board.state.inbox) assert.doesNotMatch(item.line, /\d{4}-\d{2}-\d{2}T/);
});

test('customer placement follows waitingSince, reply, dormancy and rejects movement', async () => {
  // Iteration 8 closes each imported ask independently before this chat-only case.
  for (const q of board.card('customer-003')?.questions || []) await board.closeQuestion(q.id, 'test complete');
  await board.patch('customer-003', { need: null });
  const statusFile = join(dir, 'customers.json');
  config.hooks = { customerStatus: await hook('customer-status', `cat '${statusFile}'`) };
  const put = async (lastFrom: 'customer'|'us', age: number) => { const at = new Date(now.getTime()-age).toISOString(); await writeFile(statusFile, JSON.stringify({ sessions: { 'customer-003': { name: 'Example', lastFrom, lastAt: at, waitingSince: at, lastText: 'One line' } } })); tick(61000); await board.refresh(); };
  // a customer without an answer is their session's: at rest, no dot, never in Para ti
  await put('customer', 12 * 60000); assert.deepEqual([board.card('customer-003')?.column, board.card('customer-003')?.why, board.card('customer-003')?.dot, board.card('customer-003')?.customer?.lastText], [2, null, false, 'One line']);
  assert.ok(!board.state.inbox.some(item => item.cardId === 'customer-003'));
  assert.equal(board.card('customer-003')?.title, 'Example');
  await put('us', 2 * 60000); assert.equal(board.card('customer-003')?.column, 2);
  await put('us', 4 * 86400000); assert.equal(board.card('customer-003')?.column, 3);
  await board.ask('customer-003', 'Owner decision?'); assert.equal(board.card('customer-003')?.column, 0);
  assert.equal((await api('/api/cards/customer-003', 'PATCH', { column: 2 })).status, 400);
  assert.equal((await api('/api/cards/customer-003', 'PATCH', { board: 'work' })).status, 400);
});

// 2026-10-17 (owner's GO, after cards showed 19-day-old questions first): a card shows its newest outside question of
// the last week; anything older goes to the inbox's Antiguas group with no dot; a "name: link" question reads as a page.
test('a card shows its newest question of the week, older ones go to Antiguas, and a link question is a page', async () => {
  const statusFile = join(dir, 'customers-old.json');
  for (const q of board.card('customer-003')?.questions || []) await board.closeQuestion(q.id, 'test complete');
  await board.patch('customer-003', { need: null });
  const asksFile = join(dir, 'asks-old.json');
  await writeFile(statusFile, JSON.stringify({ sessions: { 'customer-003': { name: 'Example', lastFrom: 'us', lastAt: new Date(now.getTime() - 60000).toISOString(), lastText: 'One line' } } }));
  config.hooks = { customerStatus: await hook('customer-status-old', `cat '${statusFile}'`), externalAsks: await hook('external-asks-old', `cat '${asksFile}'`) };
  await writeFile(asksFile, JSON.stringify([{ id: 'old1', session: 'customer-003', label: 'Old', text: 'Old question?', since: new Date(now.getTime() - 9 * 86400000).toISOString() }]));
  tick(61000); await board.refresh();
  assert.equal(board.card('customer-003')?.column, 0); assert.equal(board.card('customer-003')?.questions[0]?.old, true); assert.equal(board.card('customer-003')?.dot, true);
  assert.deepEqual(board.state.inbox.filter(item => item.cardId === 'customer-003').map(item => item.old), [undefined]);
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  await writeFile(asksFile, JSON.stringify([{ id: 'old1', session: 'customer-003', label: 'Old', text: 'Old question?', since: ago(9 * 86400000) }, { id: 'mid1', session: 'customer-003', label: 'Mid', text: 'Three days ago?', since: ago(3 * 86400000) }, { id: 'new1', session: 'customer-003', label: 'New', text: 'New question?', since: ago(3600000) }]));
  tick(61000); await board.refresh();
  assert.equal(board.card('customer-003')?.column, 0); assert.equal(board.card('customer-003')?.questions[0]?.id, 'x:new1'); assert.equal(board.card('customer-003')?.line, 'New question?');
  // Iteration 8 groups old and fresh questions on the same card item; urgent first, then the newest important.
  assert.deepEqual(board.state.inbox.filter(item => item.cardId === 'customer-003').map(item => item.questions.map(q => q.id)), [['x:new1', 'x:mid1', 'x:old1']]);
  await writeFile(asksFile, JSON.stringify([{ id: 'page1', session: 'customer-003', label: 'Page', text: 'sample-quality: https://example.test/w/abc', since: ago(60000) }]));

  tick(61000); await board.refresh();
  assert.equal(board.card('customer-003')?.line, 'Página para decidir: sample quality');
  assert.equal(board.state.inbox.find(item => item.id === 'c:customer-003')?.url, 'https://example.test/w/abc');
  config.hooks = {};
});

test('routine history replaces same day, caps at 60 and exposes 14 in state', async () => {
  await board.routine('start', 'daily', undefined, undefined, undefined);
  const first = await board.ask('routine-daily', 'Review first?');
  await board.routine('done', 'daily', 'needs', 'First', 'https://example.test/first');
  await board.closeQuestion(first.id, 'resolved');
  await board.routine('done', 'daily', 'ok', 'Replacement', undefined);
  assert.equal(board.history('routine-daily').length, 1);
  assert.equal(board.history('routine-daily')[0].summary, 'Replacement');
  const old = board.history('routine-daily')[0];
  store.cards['routine-daily'].history = Array.from({ length: 61 }, (_, index) => ({ ...old, date: `2026-01-${String(index+1).padStart(2, '0')}` }));
  await board.routine('done', 'daily', 'ok', 'Newest', undefined);
  assert.equal(board.history('routine-daily').length, 60);
  assert.equal(board.state.cards.find(card => card.id === 'routine-daily')?.history?.length, 14);
  assert.equal((await api('/api/cards/routine-daily/history')).data.length, 60);
});

test('a routine can hand in a file of the day, which the card then serves', async () => {
  const page = join(root, 'routine-day.html'); await writeFile(page, '<h1>Today</h1>');
  const card = await board.routine('done', 'daily', 'ok', 'Daily page', page);
  assert.equal(card.resultUrl, page);
  assert.equal(board.history('routine-daily')[0].result, page); // newest first
  const served = await fetch(base + '/api/cards/routine-daily/file?path=' + encodeURIComponent(page));
  assert.equal(served.status, 200); assert.match(await served.text(), /Today/);
  await assert.rejects(board.routine('done', 'daily', 'ok', 'Bad', 'relative/page.html'), /invalid result/);
  await assert.rejects(board.routine('done', 'daily', 'ok', 'Bad', 'javascript:alert(1)'), /invalid result/);
});

test('inbox has one item per dotted card and external ask, ordered in the first SSE event', async () => {
  const question = await board.note('Question'); await assert.rejects(board.ask(question.id, 'Decide?'), /notes cannot ask/);
  const routineQuestion = await board.ask('routine-daily', 'Routine needs owner');
  await board.routine('done', 'daily', 'needs', 'Routine needs owner', undefined);
  const listFile = join(dir, 'inbox-items.json');
  await writeFile(listFile, JSON.stringify([{ id: 'latest', session: 'missing-session', label: 'External', text: 'Outside question', since: now.toISOString() }]));
  config.hooks = { externalAsks: await hook('inbox-hook', `cat '${listFile}'`), answerExternalAsk: await hook('close-inbox-ask', 'test "$2" = --close') };
  tick(61000); await board.refresh();
  // Iteration 8 groups by cardId and uses null for a question without a card.
  assert.ok(board.state.inbox.some(item => item.cardId === null));
  assert.equal(board.state.inbox.filter(item => item.cardId === question.id).length, 0);
  assert.ok(board.state.inbox.some(item => item.cardId === 'routine-daily' && item.line === 'Routine needs owner'));
  assert.ok(board.state.inbox.every(item => ['decision', 'notice'].includes(item.priority)));
  const controller = new AbortController(); const response = await fetch(base + '/api/events', { signal: controller.signal });
  const first = new TextDecoder().decode((await response.body!.getReader().read()).value);
  assert.match(first, /"inbox":/); controller.abort();
  assert.equal((await api('/api/inbox/x:latest/dismiss', 'POST', {})).status, 200);
  assert.ok(!board.state.inbox.some(item => item.id === 'x:latest'));
  await board.closeQuestion(routineQuestion.id, 'resolved');
});

test('card links, transcript scan and file endpoint: linked files only, size, CSP; transcript scan keeps its roots', async () => {
  const file = join(root, 'report.html'); await writeFile(file, '<h1>Report</h1>');
  const markdown = join(root, 'notes.md'); await writeFile(markdown, '# Notes');
  const escaped = join(root, 'escape.html'); await writeFile(join(outside, 'escape.html'), 'outside'); await symlink(join(outside, 'escape.html'), escaped);
  const large = join(root, 'large.pdf'); await writeFile(large, Buffer.alloc(20 * 1024 * 1024 + 1));
  await handleAgentRequest(board, { cmd: 'link', args: { card: 'customer-003', title: 'Report', url: file } });
  await board.addCardLink('customer-003', 'Notes', markdown); await board.addCardLink('customer-003', 'Escaped', escaped); await board.addCardLink('customer-003', 'Large', large);
  const get = (path: string) => fetch(base + `/api/cards/customer-003/file?path=${encodeURIComponent(path)}`);
  const response = await get(file); assert.equal(response.status, 200); assert.equal(response.headers.get('content-security-policy'), 'sandbox allow-scripts'); assert.equal(await response.text(), '<h1>Report</h1>');
  const md = await get(markdown); assert.equal(md.headers.get('content-type'), 'text/plain; charset=utf-8');
  for (const path of [join(root, 'unlinked.html'), join(outside, 'escape.html')]) assert.equal((await get(path)).status, 404);
  // a file the card links to opens wherever it lives (Forge keeps a copy); one over 20 MB says so
  assert.equal(await (await get(escaped)).text(), 'outside');
  assert.equal((await get(large)).status, 413);
  const home = join(dir, 'claude-home'); await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'project'), { recursive: true });
  await writeFile(join(home, 'sessions', '123.json'), JSON.stringify({ sessionId: 'sid-123' }));
  await writeFile(join(home, 'projects', 'project', 'sid-123.jsonl'), [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `https://example.test/too-old ${'x'.repeat(2 * 1024 * 1024)}` }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: `https://example.test/ignored ${file}` }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `See https://example.test/report and ${file}. Ignore https://other.test/no and ${join(outside, 'escape.html')}` }] } }),
  ].join('\n'));
  const links = await scanTranscript(config, home, 123);
  assert.deepEqual(links.map(link => link.url).sort(), [file, 'https://example.test/report'].sort());
});

test('links: markdown glued to a URL is cut, a # route is named, a board page takes its question and --title is kept', async () => {
  const home = join(dir, 'claude-home-links'); await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'project'), { recursive: true });
  await writeFile(join(home, 'sessions', '124.json'), JSON.stringify({ sessionId: 'sid-124' }));
  await writeFile(join(home, 'projects', 'project', 'sid-124.jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '**Parser ([ver](https://example.test/docs/parser#meta):** y la página https://example.test/#/pagina/abc-1.' }] } }));
  assert.deepEqual((await scanTranscript(config, home, 124)).map(link => [link.url, link.title]).sort(), [['https://example.test/#/pagina/abc-1', 'abc-1'], ['https://example.test/docs/parser#meta', 'parser']]);
  const question = await board.ask('customer-003', 'Elige el perfil?\nDetalle', undefined, undefined, undefined, 'Perfil para Módulo Alfa');
  await board.deliver('customer-003', 'Listo', `https://example.test/#/pagina/${question.id}`);
  assert.equal(board.card('customer-003')?.links.find(link => link.url.endsWith(question.id))?.title, 'Perfil para Módulo Alfa');
  const linked = await board.addCardLink('customer-003', 'Notas de Taro Sample', 'https://example.test/#/pagina/otra');
  assert.equal(linked.links[0].title, 'Notas de Taro Sample');
  assert.equal(board.state.cards.find(card => card.id === 'customer-003')?.links[0].title, 'Notas de Taro Sample', 'the board state shows the link at once');
});

test('upload saves mode 600 and pastes path without Enter; oversize is 413', async () => {
  const pane = board.pane('customer-003')!.id;
  const upload = await chunkedUpload(base, 'customer-003', '../Quarterly report.pdf', Buffer.from('small'));
  assert.equal(upload.status, 200); const { path } = upload.data;
  assert.equal((await stat(path)).mode & 0o777, 0o600); assert.equal(await readFile(path, 'utf8'), 'small');
  assert.ok(path.includes('Quarterly-report.pdf'));
  assert.ok(!(await paneText(config, pane)).includes(`ECHO:${path}`));
  await tmux(config, ['send-keys', '-t', pane, 'Enter']); await sleep(100);
  let echoed = false; for (let attempt = 0; attempt < 20 && !echoed; attempt++) { const text = (await paneText(config, pane)).replace(/\n/g, ''); echoed = text.includes(`ECHO:${path}`); if (!echoed) await sleep(100); }
  assert.ok(echoed);
  const tooLarge = await api('/api/cards/customer-003/uploads', 'POST', { name: 'big.bin', size: 2 * 1024 ** 3 + 1 });
  assert.equal(tooLarge.status, 413);
  const stale = await chunkedUpload(base, 'customer-003', 'small.bin', Buffer.from('x'), { headers: { 'X-Forja-Session-Id': 'stale' } });
  assert.equal(stale.status, 409);
  assert.equal((await fetch(base + '/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 404);
});

test('identity-preserving rename keeps old hook keys attached across a store reload', async () => {
  const agent = join(dir, 'fakeagent');
  await tmux(config, ['new-session', '-d', '-s', 'customer-005', '-c', dir, `FAKE_HOME='${join(dir, 'agent-home')}' '${agent}'`]);
  let prior = board.card('customer-005');
  for (let attempt = 0; attempt < 10 && !prior?.sessionId; attempt++) { await sleep(100); await board.refresh(); prior = board.card('customer-005'); }
  assert.ok(prior?.sessionId);
  await tmux(config, ['rename-session', '-t', '=customer-005:', 'customer-004']);
  const statusFile = join(dir, 'alias-status.json'), asksFile = join(dir, 'alias-asks.json');
  await writeFile(statusFile, JSON.stringify({ sessions: { 'customer-005': { name: 'Alias customer', lastFrom: 'us', lastAt: now.toISOString(), lastText: 'Waiting' } } }));
  await writeFile(asksFile, JSON.stringify([{ id: 'alias-ask', session: 'customer-005', label: 'Alias ask', text: 'Decision?', since: now.toISOString() }]));
  config.hooks = { customerStatus: await hook('alias-status', `cat '${statusFile}'`), externalAsks: await hook('alias-asks', `cat '${asksFile}'`) };
  tick(61000); await board.refresh();
  assert.equal(board.card('customer-004')?.sessionId, prior.sessionId);
  assert.equal(board.card('customer-004')?.title, 'Alias customer');
  assert.equal(board.card('customer-004')?.column, 0);
  assert.equal(board.card('customer-004')?.questions[0]?.id, 'x:alias-ask');
  assert.ok(board.state.inbox.some(item => item.id === 'c:customer-004' && item.why === 'question'));
  assert.equal(board.card('customer-005'), undefined);
  const reloaded = new Store(store.path); await reloaded.load();
  assert.equal(reloaded.sessionAliases['customer-005'], 'customer-004');
  config.hooks = {};
  await tmux(config, ['kill-session', '-t', '=customer-004:']);
});

test('upload expires old day folders and returns 507 when current uploads exceed 20 GB', async () => {
  const uploads = join(dir, 'uploads');
  const old = join(uploads, '20000101'); await mkdir(old, { recursive: true }); await writeFile(join(old, 'old.bin'), 'old');
  const current = join(uploads, now.toISOString().slice(0, 10).replace(/-/g, '')); await mkdir(current, { recursive: true });
  const quota = join(current, 'quota.bin');
  const handle = await (await import('node:fs/promises')).open(quota, 'w'); await handle.truncate(20 * 1024 ** 3 + 1); await handle.close();
  const quotaServer = createHttp(board); await new Promise<void>(resolve => quotaServer.listen(4799, '127.0.0.1', resolve));
  try {
    const response = await chunkedUpload('http://127.0.0.1:4799', 'customer-003', 'new.bin', Buffer.from('x'));
    assert.equal(response.status, 507);
  } finally { await new Promise<void>(resolve => quotaServer.close(() => resolve())); }
  await assert.rejects(stat(old), { code: 'ENOENT' });
  await rm(quota);
});

test('upload rejects controls anywhere in its full path', async () => {
  const oldPath = (board.store as any).path;
  const unsafeDir = join(dir, 'unsafe\nstate'); await mkdir(unsafeDir);
  (board.store as any).path = join(unsafeDir, 'state.json');
  try {
    const response = await chunkedUpload(base, 'customer-003', 'safe.bin', Buffer.from('x'));
    assert.equal(response.status, 400);
    await assert.rejects(stat(join(unsafeDir, 'uploads')), { code: 'ENOENT' });
  } finally { (board.store as any).path = oldPath; }
});

test('failed terminal paste removes its newly written upload', async () => {
  const agent = join(dir, 'fakeagent');
  await tmux(config, ['new-session', '-d', '-s', 'customer-029', '-c', dir, `FAKE_HOME='${join(dir, 'agent-home')}' '${agent}'`]);
  await board.refresh();
  await mkdir(join(dir, 'uploads', now.toISOString().slice(0, 10).replace(/-/g, '')), { recursive: true });
  const before = new Set(await (await import('node:fs/promises')).readdir(join(dir, 'uploads', now.toISOString().slice(0, 10).replace(/-/g, ''))));
  await tmux(config, ['kill-session', '-t', '=customer-029:']);
  const failed = await chunkedUpload(base, 'customer-029', 'paste.bin', Buffer.from('x'));
  assert.notEqual(failed.status, 200);
  const after = new Set(await (await import('node:fs/promises')).readdir(join(dir, 'uploads', now.toISOString().slice(0, 10).replace(/-/g, ''))));
  assert.deepEqual(after, before);
});

test('customer card without tmux is asleep and stays on Clientes', async () => {
  await board.patch('customer-003', { need: null });
  await tmux(config, ['kill-session', '-t', '=customer-003:']); await board.refresh();
  assert.equal(board.card('customer-003')?.board, 'customers');
  assert.equal(board.card('customer-003')?.asleep, true);
});

test('after restart a still pane uses its last activity for the stopped signal', async () => {
  const agent = join(dir, 'fakeagent');
  await tmux(config, ['new-session', '-d', '-s', 'work-restart', '-c', dir, `FAKE_HOME='${join(dir, 'agent-home')}' '${agent}'`]);
  await sleep(1100);
  const activity = Number((await tmux(config, ['display', '-p', '-t', '=work-restart:', '#{window_activity}'])).trim());
  // Its own store: the shared one is written by the main board, whose test clock earlier tests moved 16 days ahead
  // (it archived this new session there, so the restart read an archived card).
  const fresh = new Store(join(dir, 'restart-state.json')); await fresh.load();
  const restarted = new BoardService(config, fresh, () => new Date(activity * 1000 + 2 * 3600000));
  await restarted.refresh();
  const card = restarted.card('work-restart')!;
  assert.equal(card.why, 'stopped'); assert.equal(card.since, new Date(activity * 1000).toISOString());
  await tmux(config, ['kill-session', '-t', '=work-restart:']);
});

test('iteration 8 answers any open question and groups them newest first', async () => {
  await tmux(config, ['new-session', '-d', '-s', 'work-queue', '-c', dir, `FAKE_HOME='${join(dir, 'agent-home')}' '${join(dir, 'fakeagent')}'`]);
  await sleep(1100); await board.refresh();
  const first = await board.ask('work-queue', 'Urgent card?', 'Yes');
  const second = await board.ask('work-queue', 'Go ahead?');
  // Iteration 8 replaces the sequential queue: both questions are visible and independently answerable.
  assert.deepEqual(board.card('work-queue')?.questions.map(q => q.id), [second.id, first.id]);
  assert.equal(board.state.inbox.filter(item => item.why === 'question' && item.cardId === 'work-queue').length, 1);
  assert.equal((await api('/api/cards/work-queue/answer', 'POST', { questionId: second.id, text: 'Sí' })).status, 200);
  assert.equal((await api('/api/cards/work-queue/answer', 'POST', { questionId: first.id, text: 'Sí' })).status, 200);
  await until(() => !!store.questions[second.id].closedAt && !!store.questions[first.id].closedAt);
  assert.deepEqual(board.card('work-queue')?.questions, []);
  assert.equal((await api('/api/cards/work-queue/answer', 'POST', { questionId: second.id, text: 'No' })).status, 409);
  const one = await board.ask('work-queue', 'One?'); const two = await board.ask('work-queue', 'Two?');
  await board.patch('work-queue', { need: null });
  assert.deepEqual(board.card('work-queue')?.questions.map(q => q.id), [two.id, one.id]);
  await board.closeQuestion(one.id, 'test complete'); await board.closeQuestion(two.id, 'test complete');
  assert.deepEqual(board.card('work-queue')?.questions, []);
  await tmux(config, ['kill-session', '-t', '=work-queue:']);
});
