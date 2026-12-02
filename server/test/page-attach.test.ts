import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { UPLOAD_CHUNK } from '../src/uploads.js';
import { chunkedUpload } from './upload.js';
import { paneText, tmux } from '../src/tmux.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-page-attach-${process.pid}`;
delete process.env.TMUX; delete process.env.TMUX_PANE;
let dir: string, deliveredLog: string, config: Config, store: Store, board: BoardService, http: ReturnType<typeof createHttp>, base: string;
const jsonHeaders = { 'Content-Type': 'application/json' };
async function post(path: string, data: unknown) {
  const response = await fetch(base + path, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(data) });
  return { status: response.status, data: await response.json() as Record<string, any> };
}
async function until(check: () => boolean | Promise<boolean>) { for (let i = 0; i < 60; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 100)); } throw new Error('condition timed out'); }
async function page(name: string) {
  const file = join(dir, `${name}.html`); await writeFile(file, '<p>Decisión</p>');
  return board.ask('prog-page', name, undefined, undefined, file);
}
async function start(questionId: string, size = 1) { return post(`/api/pages/${questionId}/uploads`, { name: 'foto.png', size }); }
async function finish(questionId: string, uploadId: string) { return post(`/api/pages/${questionId}/uploads/${uploadId}/finish`, {}); }
async function upload(questionId: string, name: string, bytes: Buffer) {
  const route = `/api/pages/${questionId}/uploads`;
  const begun = await post(route, { name, size: bytes.length });
  assert.equal(begun.status, 201); assert.equal(begun.data.chunkSize, UPLOAD_CHUNK);
  for (let offset = 0; offset < bytes.length; offset += begun.data.chunkSize) {
    const response: Response = await fetch(`${base}${route}/${begun.data.uploadId}?offset=${offset}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(bytes.subarray(offset, offset + begun.data.chunkSize)) });
    assert.equal(response.status, 200);
  }
  const done = await finish(questionId, begun.data.uploadId);
  assert.equal(done.status, 200);
  assert.deepEqual(Object.keys(done.data).sort(), ['path', 'uploadId']);
  return done.data as { path: string; uploadId: string };
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-page-attach-'));
  deliveredLog = join(dir, 'delivered.log');
  const home = join(dir, 'home'); await mkdir(home);
  const fake = join(dir, 'fake-agent');
  await writeFile(fake, `#!/bin/sh\nwhile IFS= read -r line; do printf '%s\\n' "$line" >> '${deliveredLog}'; printf "ECHO:%s\\n" "$line"; done\n`); await chmod(fake, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: { fake: { label: 'Fake', process: 'fake-agent', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: fake } }, sessionCwd: dir });
  await tmux(config, ['new-session', '-d', '-s', 'prog-page', '-c', dir, `exec env FAKE_HOME='${home}' '${fake}'`]);
  store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store); await board.refresh();
  http = createHttp(board); await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>(resolve => http?.close(() => resolve()));
  if (config) await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('two page files are delivered in order with exact bytes and labels, without typing on finish', async () => {
  const q = await page('Archivos');
  const firstBytes = randomBytes(UPLOAD_CHUNK + 3), secondBytes = Buffer.from('segundo');
  const first = await upload(q.id, 'foto.png', firstBytes);
  const second = await upload(q.id, 'nota.txt', secondBytes);
  const day = board.now().toISOString().slice(0, 10).replace(/-/g, '');
  for (const [file, bytes] of [[first, firstBytes], [second, secondBytes]] as const) {
    assert.ok(file.path.startsWith(join(dir, 'uploads', day) + '/'));
    assert.deepEqual(await readFile(file.path), bytes);
  }
  const pane = board.pane('prog-page')!.id;
  assert.ok(!(await paneText(config, pane)).includes(first.path), 'finish did not type a path');
  const text = 'Sí, publicar';
  const result = await post(`/api/pages/${q.id}/answers`, { text, uploads: [
    { uploadId: first.uploadId, label: 'Portada' }, { uploadId: second.uploadId, label: 'Detalle' }] });
  assert.equal(result.status, 200);
  const delivered = `${text}\n\nAdjuntos:\n- Portada: ${first.path}\n- Detalle: ${second.path}`;
  await until(() => !!store.answers.find(answer => answer.questionId === q.id));
  assert.equal(store.answers.find(answer => answer.questionId === q.id)?.text, delivered);
  const line = `[OWNER] Sobre «Archivos»: ${delivered}\n`;
  let received = '';
  for (let attempt = 0; attempt < 40; attempt++) {
    received = await readFile(deliveredLog, 'utf8').catch(() => '');
    if (received.includes(line)) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(received.includes(line), 'the session received the exact answer and attachment lines');
  const screen = await paneText(config, pane);
  assert.ok(screen.includes('Adjuntos:') && screen.includes('Portada:') && screen.includes('Detalle:'));
});

test('upload start and finish require an open stored page', async () => {
  assert.deepEqual(await start('unknown'), { status: 404, data: { error: 'page not found' } });
  const normal = await board.ask('prog-page', 'Normal question');
  assert.equal((await start(normal.id)).status, 404);
  const closed = await page('Closed');
  const pending = await start(closed.id); assert.equal(pending.status, 201);
  await board.closeQuestion(closed.id, 'closed');
  assert.equal((await start(closed.id)).status, 404);
  assert.deepEqual(await finish(closed.id, pending.data.uploadId), { status: 404, data: { error: 'page not found' } });
});

test('invalid upload lists refuse the answer before any question or route is answered', async () => {
  const q = await page('Validate'); const other = await page('Other');
  const route = await board.ask('prog-page', 'Route must stay open');
  const own = await upload(q.id, 'own.txt', Buffer.from('own'));
  const foreign = await upload(other.id, 'other.txt', Buffer.from('other'));
  const unfinished = await start(q.id); assert.equal(unfinished.status, 201);
  const card = await chunkedUpload(base, 'prog-page', 'card.txt', Buffer.from('card'), { composeOnly: true });
  assert.equal(card.status, 200);
  const bad = [
    [{ uploadId: 'unknown' }], [{ uploadId: card.data.uploadId }], [{ uploadId: unfinished.data.uploadId }],
    [{ uploadId: foreign.uploadId }], Array.from({ length: 21 }, () => ({ uploadId: own.uploadId })),
    [{ uploadId: own.uploadId, label: 'x'.repeat(121) }], [{ uploadId: own.uploadId, label: 'bad\nlabel' }],
    [{ uploadId: own.uploadId }, { uploadId: own.uploadId }], 'invalid',
  ];
  for (const uploads of bad) {
    const result = await post(`/api/pages/${q.id}/answers`, { text: 'Answer', uploads, routes: [{ questionId: route.id, text: 'route' }] });
    assert.equal(result.status, 400, JSON.stringify(result)); assert.match(result.data.error, /upload|label/i);
    assert.equal(store.questions[q.id].closedAt, undefined); assert.equal(store.questions[route.id].closedAt, undefined);
  }
  const valid = await post(`/api/pages/${q.id}/answers`, { text: 'Answer', uploads: [{ uploadId: own.uploadId }] });
  assert.equal(valid.status, 200, JSON.stringify(valid));
  await until(() => !!store.answers.find(answer => answer.questionId === q.id));
  assert.equal(store.answers.find(answer => answer.questionId === q.id)?.text, `Answer\n\nAdjuntos:\n- ${own.path}`);
  assert.equal((await post(`/api/pages/${q.id}/answers`, { text: 'Again', uploads: [{ uploadId: own.uploadId }] })).status, 400);
});

test('plain answers remain plain and routes work alongside attachments', async () => {
  const plain = await page('Plain');
  assert.deepEqual(await post(`/api/pages/${plain.id}/answers`, { text: 'Plain answer' }), { status: 200, data: { ok: true } });
  await until(() => !!store.answers.find(answer => answer.questionId === plain.id));
  assert.equal(store.answers.find(answer => answer.questionId === plain.id)?.text, 'Plain answer');
  const q = await page('With route'); const routed = await board.ask('prog-page', 'Separate');
  const file = await upload(q.id, 'r.txt', Buffer.from('r'));
  const result = await post(`/api/pages/${q.id}/answers`, { text: 'Yes', uploads: [{ uploadId: file.uploadId }], routes: [{ questionId: routed.id, text: 'Go' }] });
  assert.equal(result.status, 200); assert.deepEqual(result.data, { ok: true, routed: [{ questionId: routed.id, ok: true }] });
  await until(() => !!store.answers.find(answer => answer.questionId === q.id) && !!store.answers.find(answer => answer.questionId === routed.id));
  assert.equal(store.answers.find(answer => answer.questionId === q.id)?.text, `Yes\n\nAdjuntos:\n- ${file.path}`);
  assert.equal(store.answers.find(answer => answer.questionId === routed.id)?.text, 'Go');
});

test('a migrated page saves only its own text while the answer record includes attachments', async () => {
  const q = await page('Migrated');
  const pageId = 'migrated-page';
  store.questions[q.id].pageId = pageId;
  store.walkPages[pageId] = { id: pageId, erpId: 'legacy', savedAnswers: null, copiedAt: board.now().toISOString() };
  const file = await upload(q.id, 'legacy.txt', Buffer.from('legacy'));
  const text = '{"decision":"yes"}';
  const result = await post(`/api/pages/${q.id}/answers`, { text, uploads: [{ uploadId: file.uploadId }] });
  assert.equal(result.status, 200);
  await until(() => !!store.answers.find(answer => answer.questionId === q.id));
  assert.deepEqual(store.questions[q.id].savedAnswers, { decision: 'yes' });
  assert.deepEqual(store.walkPages[pageId].savedAnswers, { decision: 'yes' });
  assert.equal(store.answers.find(answer => answer.questionId === q.id)?.text, `${text}\n\nAdjuntos:\n- ${file.path}`);
});
