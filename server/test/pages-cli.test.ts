import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { paneText, tmux } from '../src/tmux.js';

const exec = promisify(execFile);
const cli = join(process.cwd(), '../cli/forja');
process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-pages-${process.pid}`;
delete process.env.TMUX; delete process.env.TMUX_PANE;
let dir: string, config: Config, store: Store, board: BoardService;
let socket: Awaited<ReturnType<typeof startAgentSocket>>, http: ReturnType<typeof createHttp>, base: string;
let sessionId: string;
let now = new Date();
async function advanceNotice() { now = new Date(now.getTime() + 61000); await board.refresh(); }
function env(tmuxInside = false) {
  const result: NodeJS.ProcessEnv = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket!, FORJA_STRICT: '1' };
  if (tmuxInside) result.TMUX = `/tmp/private,1,${sessionId}`;
  else { delete result.TMUX; delete result.TMUX_PANE; }
  return result;
}
async function run(args: string[], tmuxInside = false) {
  const result = await exec(cli, args, { env: env(tmuxInside) });
  return result.stdout.trim();
}
async function api(path: string, method = 'GET', text?: string) {
  const response = await fetch(base + path, { method, headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' }, body: text === undefined ? undefined : JSON.stringify({ text }) });
  return response;
}
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 40; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error('condition timed out');
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-pages-'));
  const home = join(dir, 'fake-home'); await mkdir(home);
  const fake = join(dir, 'fake-agent');
  await writeFile(fake, '#!/bin/sh\nwhile IFS= read -r line; do printf "ECHO:%s\\n" "$line"; done\n'); await chmod(fake, 0o755);
  const notice = join(dir, 'notice');
  await writeFile(notice, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${join(dir, 'notified')}'\nprintf '{"notifyId":"fake"}\\n'\n`); await chmod(notice, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none', publicOrigin: 'https://board.example' },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Todo', 'Archived'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true }],
    agents: { fake: { label: 'Fake', process: 'fake-agent', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: fake } },
    sessionCwd: dir, agentSocket: join(dir, 'agent.sock'), hooks: { notifyQuestion: notice } });
  await tmux(config, ['new-session', '-d', '-s', 'prog-page', '-c', dir, `exec env FAKE_HOME='${home}' '${fake}'`]);
  sessionId = (await tmux(config, ['display-message', '-p', '-t', '=prog-page:', '#{session_id}'])).trim();
  store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store, () => new Date(now)); await board.refresh();
  socket = await startAgentSocket(board); http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>(resolve => http?.close(() => resolve()));
  await new Promise<void>(resolve => socket?.close(() => resolve()));
  if (config) await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('publish URL, key lifecycle, and tmux session guard', async () => {
  const file = join(dir, 'page.html'); await writeFile(file, '<h1>First</h1>');
  const args = ['page', 'publish', '--file', file, '--title', 'Choose', '--key', 'stable', '--session', 'prog-page'];
  const first = JSON.parse(await run(args));
  assert.equal(first.updated, false);
  assert.equal(first.url, `/#/pagina/${first.questionId}`);
  assert.equal(store.questions[first.questionId].text, 'Choose');
  assert.equal(board.card('prog-page')?.questions.some(q => q.id === first.questionId), true);
  await advanceNotice();
  await until(async () => (await readFile(join(dir, 'notified'), 'utf8').catch(() => '')).includes(first.questionId));
  const notices = (await readFile(join(dir, 'notified'), 'utf8')).trim().split('\n').length;
  await writeFile(file, '<h1>Second</h1>');
  const updated = JSON.parse(await run(args));
  assert.deepEqual(updated, { ...first, updated: true });
  assert.equal((await readFile(join(dir, 'pages', `${first.questionId}.html`), 'utf8')), '<h1>Second</h1>');
  assert.equal(Object.values(store.questions).filter(q => q.id === first.questionId).length, 1);
  assert.equal((await readFile(join(dir, 'notified'), 'utf8')).trim().split('\n').length, notices);
  config.publicUrl = 'https://board.example';
  const publicLink = JSON.parse(await run(args));
  assert.equal(publicLink.url, `https://board.example/#/pagina/${first.questionId}`);
  await assert.rejects(run(args, true), /explicit card or session only outside tmux/);
  const inside = JSON.parse(await run(args.filter((_, i) => i !== args.indexOf('--session') && i !== args.indexOf('prog-page')), true));
  assert.equal(inside.questionId, first.questionId);
  assert.equal(inside.updated, true);
  assert.equal((await readFile(join(dir, 'notified'), 'utf8')).trim().split('\n').length, notices);
  assert.equal((await api(`/api/pages/${first.questionId}/answers`, 'POST', 'Yes')).status, 200);
  await until(() => !!store.questions[first.questionId].closedAt);
  const next = JSON.parse(await run(args));
  assert.notEqual(next.questionId, first.questionId);
  assert.equal(next.updated, false);
  await advanceNotice();
  await until(async () => (await readFile(join(dir, 'notified'), 'utf8')).includes(next.questionId));
  await run(['page', 'close', next.questionId, '--reason', 'obsolete']);
  const third = JSON.parse(await run(args));
  assert.notEqual(third.questionId, next.questionId);
});

test('answers and close preserve answer history and resolve migrated ERP ids', async () => {
  const file = join(dir, 'answers.html'); await writeFile(file, '<h1>Answer</h1>');
  const open = JSON.parse(await run(['page', 'publish', '--file', file, '--title', 'Answer', '--session', 'prog-page']));
  const sameFile = JSON.parse(await run(['page', 'publish', '--file', file, '--title', 'Answer', '--session', 'prog-page']));
  assert.equal(sameFile.questionId, open.questionId); assert.equal(sameFile.updated, true);
  assert.deepEqual(JSON.parse(await run(['page', 'answers', open.url, '--json'])), { questionId: open.questionId, state: 'open', answer: null, saved: null, answeredAt: null });
  await run(['page', 'close', open.url, '--reason', 'obsolete']);
  assert.equal(JSON.parse(await run(['page', 'answers', open.questionId])).state, 'closed');
  await run(['page', 'close', open.questionId, '--reason', 'already closed']);
  const answered = JSON.parse(await run(['page', 'publish', '--file', file, '--title', 'Final', '--session', 'prog-page']));
  assert.equal((await api(`/api/pages/${answered.questionId}/answers`, 'POST', 'Done')).status, 200);
  await until(() => !!store.questions[answered.questionId].closedAt);
  const result = JSON.parse(await run(['page', 'answers', answered.questionId]));
  assert.equal(result.state, 'answered'); assert.equal(result.answer, 'Done'); assert.ok(result.answeredAt);
  await run(['page', 'close', answered.questionId, '--reason', 'keep history']);
  assert.deepEqual(JSON.parse(await run(['page', 'answers', answered.questionId])), result);
  assert.ok(store.answers.some(a => a.questionId === answered.questionId && a.text === 'Done'));
  const migrated = await board.ask('prog-page', 'Migrated?');
  const pageId = 'walk-migrated';
  store.walkPages[pageId] = { id: pageId, erpId: 'erp-old', savedAnswers: { choice: 'yes' }, copiedAt: new Date().toISOString(), deletedAt: new Date().toISOString() };
  Object.assign(store.questions[migrated.id], { storedPage: true, pageId, savedAnswers: { choice: 'yes' } });
  await mkdir(join(dir, 'pages'), { recursive: true }); await writeFile(join(dir, 'pages', `${pageId}.html`), '<h1>Legacy</h1>');
  await store.save(); await board.refresh();
  const byId = JSON.parse(await run(['page', 'answers', 'erp-old']));
  assert.equal(byId.questionId, migrated.id); assert.deepEqual(byId.saved, { choice: 'yes' });
  assert.deepEqual(JSON.parse(await run(['page', 'answers', 'https://erp.example/w/erp-old'])), byId);
  await board.closeQuestion(migrated.id, 'complete');
  store.cards['prog-page'].links = [{ title: 'Legacy', url: `/pages/${pageId}`, at: new Date().toISOString() }];
  await store.save();
  const orphan = JSON.parse(await run(['page', 'answers', 'erp-old']));
  assert.equal(orphan.state, 'closed');
  const bareId = 'walk-card-only';
  store.walkPages[bareId] = { id: bareId, erpId: 'erp-card', savedAnswers: { row: 2 }, copiedAt: new Date().toISOString(), deletedAt: new Date().toISOString() };
  store.cards['prog-page'].links.push({ title: 'Card', url: `/pages/${bareId}`, at: new Date().toISOString() });
  await store.save();
  assert.deepEqual(JSON.parse(await run(['page', 'answers', 'erp-card'])), { questionId: bareId, state: 'open', answer: null, saved: { row: 2 }, answeredAt: null });
});

test('stored pageSync question bridges drafts and final answer; native submit and ask --page stay intact', async () => {
  const file = join(dir, 'walk.html');
  await writeFile(file, '<!doctype html><script>window.pageSync={load:async()=>null,save:async()=>null}</script><script>window.ready=1</script>');
  const published = JSON.parse(await run(['page', 'publish', '--file', file, '--title', 'Walk', '--session', 'prog-page']));
  const id = published.questionId;
  assert.equal(board.card('prog-page')?.questions.find(q => q.id === id)?.page?.drafts, true);
  store.questions[id].savedAnswers = { choice: 'old' }; await store.save();
  const served = await (await fetch(`${base}/pages/${id}`)).text();
  assert.ok(served.indexOf('window.top') < served.indexOf('window.ready=1'));
  assert.ok(served.indexOf('window.pageSync={load:async') < served.indexOf('window.ready=1'));
  assert.ok(!served.includes('window.pageSync={load:async()=>null'));
  assert.ok(served.includes('"choice":"old"'));
  assert.equal((await api(`/api/pages/${id}/draft`, 'POST', '{"choice":"yes"}')).status, 200);
  assert.deepEqual(JSON.parse(await run(['page', 'answers', id])).saved, { choice: 'yes' });
  assert.equal((await api(`/api/pages/${id}/answers`, 'POST', '{"choice":"yes"}')).status, 200);
  await until(async () => (await paneText(config, board.pane('prog-page')!.id)).includes('ECHO:[OWNER] Sobre «Walk»: {"choice":"yes"}'));
  assert.deepEqual(JSON.parse(await run(['page', 'answers', id])).saved, { choice: 'yes' });
  const nativeFile = join(dir, 'native.html');
  await writeFile(nativeFile, '<script>window.pageSync={};parent.postMessage({type:"forja-page-answer",text:"yes"},"*")</script>');
  const native = JSON.parse(await run(['page', 'publish', '--file', nativeFile, '--title', 'Native', '--session', 'prog-page']));
  assert.equal(board.card('prog-page')?.questions.find(q => q.id === native.questionId)?.page?.drafts, undefined);
  const nativeServed = await (await fetch(`${base}/pages/${native.questionId}`)).text();
  assert.ok(nativeServed.includes('parent.postMessage({type:"forja-page-answer"'));
  assert.ok(!nativeServed.includes('window.__forjaWalkAnswers'));
  assert.ok(nativeServed.indexOf('window.top') < nativeServed.indexOf('parent.postMessage'));
  const asked = await run(['ask', '--page', nativeFile, '--session', 'prog-page', 'Old ask']);
  assert.ok(asked);
  assert.equal(store.questions[asked].text, 'Old ask');
  assert.equal((await fetch(`${base}/pages/${asked}`)).status, 200);
  const askServed = await (await fetch(`${base}/pages/${asked}`)).text();
  assert.ok(askServed.indexOf('window.top') < askServed.indexOf('parent.postMessage'));
});

test('an unknown or partial page reference is not found and never touches another open page question', async () => {
  const file = join(dir, 'bystander.html'); await writeFile(file, '<h1>Bystander</h1>');
  const bystander = JSON.parse(await run(['page', 'publish', '--file', file, '--title', 'Bystander', '--session', 'prog-page']));
  for (const ref of ['no-such-page', bystander.questionId.slice(0, 8), '/#/pagina/no-such-page']) {
    await assert.rejects(run(['page', 'answers', ref]), /page not found/);
    await assert.rejects(run(['page', 'close', ref, '--reason', 'wrong id']), /page not found/);
  }
  assert.equal(store.questions[bystander.questionId].closedAt, undefined);
  assert.equal(JSON.parse(await run(['page', 'answers', bystander.questionId])).state, 'open');
});

test('publicUrl validation requires HTTPS', () => {
  assert.throws(() => validate({ ...config, publicUrl: 'http://board.example' }), /publicUrl/);
  assert.throws(() => validate({ ...config, publicUrl: 'https://board.example/path' }), /publicUrl/);
  assert.equal(validate({ ...config, publicUrl: 'https://board.example' }).publicUrl, 'https://board.example');
});
