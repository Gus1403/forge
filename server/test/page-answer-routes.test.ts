import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { paneText, tmux } from '../src/tmux.js';

// A daily page (published by one session) carries cards that other sessions asked: its answer can route each card's
// text to that session's own open question, through the same answer path as the board (docs/ref-api.md §4).
process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-routes-${process.pid}`;
delete process.env.TMUX; delete process.env.TMUX_PANE;
let dir: string, config: Config, store: Store, board: BoardService, http: ReturnType<typeof createHttp>, base: string;
async function post(path: string, data: unknown) {
  const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  return { status: response.status, data: await response.json() };
}
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 40; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error('condition timed out');
}
async function page(name: string) { const file = join(dir, `${name}.html`); await writeFile(file, '<p>Revisiones</p>'); return board.ask('prog-routine', `Revisiones ${name}`, undefined, undefined, file); }
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-routes-'));
  const home = join(dir, 'fake-home'); await mkdir(home);
  const fake = join(dir, 'fake-agent');
  await writeFile(fake, '#!/bin/sh\nwhile IFS= read -r line; do printf "ECHO:%s\\n" "$line"; done\n'); await chmod(fake, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Todo', 'Archived'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true }],
    agents: { fake: { label: 'Fake', process: 'fake-agent', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: fake } },
    sessionCwd: dir });
  for (const name of ['prog-routine', 'prog-review']) await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `exec env FAKE_HOME='${home}' '${fake}'`]);
  store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store); await board.refresh();
  http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>(resolve => http?.close(() => resolve()));
  if (config) await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('a page answer routes a card to another session\'s open question exactly like a board answer', async () => {
  const daily = await page('routed');
  const review = await board.ask('prog-review', '¿Comparto el parche con Ada Demo?');
  const result = await post(`/api/pages/${daily.id}/answers`, { text: '{"review":"yes"}', routes: [{ questionId: review.id, text: 'Sí, compártelo hoy' }] });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { ok: true, routed: [{ questionId: review.id, ok: true }] });
  await until(() => !!store.questions[daily.id].closedAt && !!store.questions[review.id].closedAt);
  assert.ok(store.questions[daily.id].closedAt);
  assert.equal(store.questions[review.id].closeReason, 'answered');
  assert.deepEqual(store.answers.filter(a => a.questionId === review.id).map(a => [a.card, a.text]), [['prog-review', 'Sí, compártelo hoy']]);
  await until(async () => (await paneText(config, board.pane('prog-review')!.id)).includes('ECHO:[OWNER] Sobre «¿Comparto el parche con Ada Demo?»: Sí, compártelo hoy'));
  await until(async () => (await paneText(config, board.pane('prog-routine')!.id)).includes('ECHO:[OWNER] Sobre «Revisiones routed»: {"review":"yes"}'));
  assert.ok(!(await paneText(config, board.pane('prog-routine')!.id)).includes('Sí, compártelo hoy'));
});

test('closed, dismissed and unknown routes are skipped with a reason; the page answer is still saved', async () => {
  const daily = await page('skipped');
  const closed = await board.ask('prog-review', 'Already answered?'); await board.answerQuestion(closed.id, 'Yes');
  const dismissed = await board.ask('prog-review', 'No longer applies?'); await board.closeQuestion(dismissed.id, 'dismissed');
  const open = await board.ask('prog-review', 'Still open?');
  const result = await post(`/api/pages/${daily.id}/answers`, { text: 'Page answer', routes: [
    { questionId: closed.id, text: 'Again' }, { questionId: dismissed.id, text: 'Again' }, { questionId: 'q-unknown', text: 'Again' },
    { questionId: daily.id, text: 'Self' }, { questionId: open.id, text: 'Go' }, { questionId: open.id, text: 'Twice' }] });
  assert.equal(result.status, 200);
  await until(() => !!store.questions[daily.id].closedAt && !!store.questions[open.id].closedAt);
  assert.deepEqual(result.data.routed, [
    { questionId: closed.id, ok: false, reason: 'closed' }, { questionId: dismissed.id, ok: false, reason: 'dismissed' },
    { questionId: 'q-unknown', ok: false, reason: 'unknown' }, { questionId: daily.id, ok: false, reason: 'closed' },
    { questionId: open.id, ok: true }, { questionId: open.id, ok: false, reason: 'closed' }]);
  assert.ok(store.questions[daily.id].closedAt);
  assert.equal(store.answers.filter(a => a.questionId === daily.id).at(-1)?.text, 'Page answer');
  assert.deepEqual(store.answers.filter(a => a.questionId === closed.id).map(a => a.text), ['Yes']);
  assert.equal(store.questions[dismissed.id].closeReason, 'dismissed');
  assert.deepEqual(store.answers.filter(a => a.questionId === open.id).map(a => a.text), ['Go']);
  // the page answer keeps what happened to each card, for whoever reads the page answers later (forge page answers)
  assert.deepEqual(store.answers.filter(a => a.questionId === daily.id).at(-1)?.routed, result.data.routed);
  assert.deepEqual(board.pageAnswers(daily.id).routed, result.data.routed);
});

test('an invalid routes shape is ignored and the page answer is saved; no routes behaves as before', async () => {
  const review = await board.ask('prog-review', 'Untouched?');
  for (const routes of ['nope', [{ questionId: review.id, text: 'x'.repeat(2001) }], Array.from({ length: 41 }, () => ({ questionId: review.id, text: 'x' })), [{ questionId: 7, text: 'x' }], [null]]) {
    const daily = await page(`invalid-${store.answers.length}`);
    const result = await post(`/api/pages/${daily.id}/answers`, { text: 'Fine', routes });
    await until(() => !!store.questions[daily.id].closedAt);
    assert.equal(result.status, 200); assert.deepEqual(result.data, { ok: true, routed: [] });
    assert.ok(store.questions[daily.id].closedAt);
  }
  assert.equal(store.questions[review.id].closedAt, undefined);
  const plain = await page('plain');
  const result = await post(`/api/pages/${plain.id}/answers`, { text: 'Plain' });
  await until(() => !!store.questions[plain.id].closedAt);
  assert.equal(result.status, 200); assert.deepEqual(result.data, { ok: true });
  assert.ok(store.questions[plain.id].closedAt);
  assert.equal(store.questions[review.id].closedAt, undefined);
});

for (const [route, error] of [
  ['board', 'already delivered'], ['page', 'question already answered'],
  ['card', 'question already answered'], ['phone', 'question already answered'],
  ['external', 'question already answered'],
]) test('answer conflict on ' + route + ' returns ' + error, async () => {
  const { id } = await page('conflict-' + route);
  await board.answerQuestion(id, 'First');
  await until(() => !!store.questions[id].closedAt);
  const external = 'x:' + id;
  store.questions[external] = { ...store.questions[id], id: external, cardId: null, externalId: id };
  const path = route === 'board' ? '/api/questions/' + id + '/answer'
    : route === 'page' ? '/api/pages/' + id + '/answers'
    : route === 'card' ? '/api/cards/prog-routine/answer'
    : (route === 'phone' ? '/api/inbox/' : '/api/questions/') + external + '/answer';
  assert.deepEqual(await post(path, { questionId: id, text: 'Second' }), { status: 409, data: { error } });
});
