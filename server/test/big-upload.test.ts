import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import type { Config } from '../src/config.js';
import { validate } from '../src/config.js';
import { Store } from '../src/store.js';
import { BoardService } from '../src/cards.js';
import { createHttp } from '../src/http.js';
import { paneText, tmux } from '../src/tmux.js';
import { UPLOAD_CHUNK, UPLOAD_QUOTA } from '../src/uploads.js';
import { chunkedUpload } from './upload.js';

// Big uploads (docs/ref-api.md §6): chunks, quota with reservations, expiry, and the same delivery as before.
delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-big-upload-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
let dir: string, agent: string, config: Config, board: BoardService, server: ReturnType<typeof createHttp>, base: string;
let now = new Date();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const day = () => now.toISOString().slice(0, 10).replace(/-/g, '');
const uploads = () => join(dir, 'uploads');
const partials = async () => (await readdir(join(uploads(), '.partial')).catch(() => [] as string[]));
const card = (id = 'big-agent') => `${base}/api/cards/${id}/uploads`;
async function start(size: number, options: { name?: string; composeOnly?: boolean; cardId?: string; headers?: Record<string, string> } = {}) {
  const response = await fetch(card(options.cardId), { method: 'POST', headers: { 'Content-Type': 'application/json', ...options.headers }, body: JSON.stringify({ name: options.name ?? 'file.bin', size, composeOnly: options.composeOnly ?? true }) });
  return { status: response.status, data: await response.json() as { uploadId: string; chunkSize: number } };
}
async function put(uploadId: string, offset: number, data: Buffer, headers: Record<string, string> = {}, cardId?: string) {
  const response = await fetch(`${card(cardId)}/${uploadId}?offset=${offset}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...headers }, body: new Uint8Array(data) });
  return response.status;
}
async function finish(uploadId: string, headers: Record<string, string> = {}, cardId?: string) {
  const response = await fetch(`${card(cardId)}/${uploadId}/finish`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
  return { status: response.status, data: await response.json() as { path: string; uploadId: string; composed: boolean } };
}
async function echoed(text: string) {
  const pane = board.pane('big-agent')!.id;
  await tmux(config, ['send-keys', '-t', pane, 'Enter']);
  for (let attempt = 0; attempt < 40; attempt++) { if ((await paneText(config, pane)).replace(/\n/g, '').includes(`ECHO:${text}`)) return true; await sleep(100); }
  return false;
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-big-upload-'));
  agent = join(dir, 'fakeagent');
  // Delimit each reply so the terminal's local echo of the next line
  // cannot be counted as part of it. Record the agent's actual reads too.
  await writeFile(agent, '#!/bin/sh\nwhile IFS= read -r line; do printf "%s\\n" "$line" >> receipt-log; printf "ECHO:%s\\nEND\\n" "$line"; done\n'); await chmod(agent, 0o755);
  const home = join(dir, 'agent-home'); await mkdir(home);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Work', columns: ['For you', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: { fake: { label: 'Fake', process: 'fakeagent', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: agent } }, sessionCwd: dir });
  await tmux(config, ['new-session', '-d', '-s', 'big-agent', '-c', dir, `FAKE_HOME='${home}' '${agent}'`]);
  // keeps the private tmux server up when big-agent is recreated, so the new session gets a new id
  await tmux(config, ['new-session', '-d', '-s', 'keeper', '-c', dir, 'sleep 3600']);
  const store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store, () => new Date(now)); await board.refresh();
  server = createHttp(board); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});
after(async () => { await new Promise<void>(resolve => server?.close(() => resolve())); await tmux(config, ['kill-server']).catch(() => {}); if (dir) await rm(dir, { recursive: true, force: true }); });

test('chunks sent out of order and in parallel give the exact bytes; the path is typed without Enter', async () => {
  const data = randomBytes(UPLOAD_CHUNK * 3 + 12345);
  const { status, data: started } = await start(data.length, { name: 'nota de voz.m4a', composeOnly: false });
  assert.equal(status, 201); assert.equal(started.chunkSize, UPLOAD_CHUNK);
  const offsets = [3, 1, 0, 2].map(index => index * UPLOAD_CHUNK);
  assert.deepEqual(await Promise.all(offsets.map(offset => put(started.uploadId, offset, data.subarray(offset, offset + UPLOAD_CHUNK)))), [200, 200, 200, 200]);
  const done = await finish(started.uploadId);
  assert.equal(done.status, 200);
  assert.equal(done.data.composed, true); assert.equal(done.data.uploadId, started.uploadId);
  assert.ok(done.data.path.startsWith(join(uploads(), day()) + '/') && done.data.path.endsWith('-nota-de-voz.m4a'), done.data.path);
  assert.equal(sha(await readFile(done.data.path)), sha(data));
  assert.equal((await stat(done.data.path)).mode & 0o777, 0o600);
  assert.deepEqual(await partials(), []);
  assert.ok(!(await paneText(config, board.pane('big-agent')!.id)).replace(/\n/g, '').includes(`ECHO:${done.data.path}`), 'no Enter with the path');
  assert.ok(await echoed(done.data.path));
  // a finished upload is gone: its chunks and its finish are refused
  assert.equal(await put(started.uploadId, 0, data.subarray(0, UPLOAD_CHUNK)), 404);
  assert.equal((await finish(started.uploadId)).status, 404);
});

test('a chunk sent again is fine; a missing range refuses finish until it arrives', async () => {
  const data = randomBytes(UPLOAD_CHUNK * 2 + 7);
  const { data: { uploadId } } = await start(data.length);
  const first = data.subarray(0, UPLOAD_CHUNK);
  assert.deepEqual(await Promise.all([put(uploadId, 0, first), put(uploadId, 0, first)]), [200, 200]);
  assert.equal(await put(uploadId, 2 * UPLOAD_CHUNK, data.subarray(2 * UPLOAD_CHUNK)), 200);
  const refused = await finish(uploadId);
  assert.equal(refused.status, 409);
  assert.equal(await put(uploadId, UPLOAD_CHUNK, data.subarray(UPLOAD_CHUNK, 2 * UPLOAD_CHUNK)), 200);
  assert.equal(await put(uploadId, 0, first), 200);
  const done = await finish(uploadId);
  assert.equal(done.status, 200);
  assert.equal(sha(await readFile(done.data.path)), sha(data));
});

test('wrong sizes, offsets and oversize files are refused', async () => {
  const data = randomBytes(UPLOAD_CHUNK + 100);
  const { data: { uploadId } } = await start(data.length);
  // the last chunk is 100 bytes: more is 413, less is 400, and neither counts as received
  assert.equal(await put(uploadId, UPLOAD_CHUNK, randomBytes(101)), 413);
  assert.equal(await put(uploadId, UPLOAD_CHUNK, randomBytes(99)), 400);
  assert.equal(await put(uploadId, 0, randomBytes(UPLOAD_CHUNK + 1)), 413);
  assert.equal(await put(uploadId, 5, randomBytes(10)), 400);
  assert.equal(await put(uploadId, 2 * UPLOAD_CHUNK, randomBytes(10)), 400);
  assert.equal(await put(uploadId, 0, data.subarray(0, UPLOAD_CHUNK)), 200);
  assert.equal((await finish(uploadId)).status, 409);
  assert.equal(await put(uploadId, UPLOAD_CHUNK, data.subarray(UPLOAD_CHUNK)), 200);
  assert.equal(sha(await readFile((await finish(uploadId)).data.path)), sha(data));
  // a declared size above 2 GiB is 413 before any byte; a size that is not a whole number is 400
  assert.equal((await start(2 * 1024 ** 3 + 1)).status, 413);
  assert.equal((await start(2 * 1024 ** 3)).status, 201);
  for (const size of [-1, 1.5, '10', null]) assert.equal((await start(size as number)).status, 400);
  assert.equal((await start(10, { name: '...' })).status, 400);
  // chunks are raw bytes, never a form: another content type is refused
  const { data: other } = await start(4);
  assert.equal((await fetch(`${card()}/${other.uploadId}?offset=0`, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: 'abcd' })).status, 403);
  // an empty file is fine
  const empty = await chunkedUpload(base, 'big-agent', 'vacio.txt', Buffer.alloc(0), { composeOnly: true });
  assert.equal(empty.status, 200); assert.equal((await stat(empty.data.path)).size, 0);
});

test('the quota counts what is on disk plus what open uploads reserved', async () => {
  const quotaServer = createHttp(board); await new Promise<void>(resolve => quotaServer.listen(0, '127.0.0.1', resolve));
  const quotaBase = `http://127.0.0.1:${(quotaServer.address() as import('node:net').AddressInfo).port}`;
  const filler = join(uploads(), day(), 'filler.bin');
  try {
    await mkdir(join(uploads(), day()), { recursive: true });
    // everything else uploaded so far, then a sparse file up to 1 MiB under the quota
    const used = async (path: string): Promise<number> => { let total = 0; for (const entry of await readdir(path, { withFileTypes: true })) total += entry.isDirectory() ? await used(join(path, entry.name)) : (await stat(join(path, entry.name))).size; return total; };
    const handle = await open(filler, 'w'); await handle.truncate(UPLOAD_QUOTA - 1024 * 1024 - await used(uploads())); await handle.close();
    const startAt = async (size: number) => { const response = await fetch(`${quotaBase}/api/cards/big-agent/uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'q.bin', size }) }); return { status: response.status, data: await response.json() as { uploadId: string } }; };
    const first = await startAt(768 * 1024);
    assert.equal(first.status, 201);
    // nothing written yet, but the reservation already counts
    assert.equal((await startAt(512 * 1024)).status, 507);
    assert.equal((await fetch(`${quotaBase}/api/cards/big-agent/uploads/${first.data.uploadId}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' } })).status, 204);
    assert.equal((await startAt(512 * 1024)).status, 201);
  } finally { await new Promise<void>(resolve => quotaServer.close(() => resolve())); await rm(filler, { force: true }); }
});

test('an upload idle for an hour expires with its partial file; orphan partial files are removed', async () => {
  const data = randomBytes(UPLOAD_CHUNK + 1);
  const { data: { uploadId } } = await start(data.length);
  assert.equal(await put(uploadId, 0, data.subarray(0, UPLOAD_CHUNK)), 200);
  assert.ok((await partials()).includes(`${uploadId}.part`));
  now = new Date(now.getTime() + 61 * 60000);
  const next = await start(1);
  assert.equal(next.status, 201);
  assert.ok(!(await partials()).includes(`${uploadId}.part`), 'the idle partial file is gone');
  assert.equal(await put(uploadId, UPLOAD_CHUNK, data.subarray(UPLOAD_CHUNK)), 404);
  assert.equal((await finish(uploadId)).status, 404);
  // a partial file left by an earlier server process: removed by the cleanup once it is an hour old
  const orphan = join(uploads(), '.partial', 'left-behind.part'), fresh = join(uploads(), '.partial', 'fresh.part');
  await writeFile(orphan, 'x'); await writeFile(fresh, 'y');
  const old = new Date(Date.now() - 2 * 3600000); await utimes(orphan, old, old);
  const cleanServer = createHttp(board); await new Promise<void>(resolve => cleanServer.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(cleanServer.address() as import('node:net').AddressInfo).port}/api/cards/big-agent/uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'c.bin', size: 1 }) });
    assert.equal(response.status, 201);
  } finally { await new Promise<void>(resolve => cleanServer.close(() => resolve())); }
  const left = await partials();
  assert.ok(!left.includes('left-behind.part') && left.includes('fresh.part'), left.join());
  await rm(fresh);
});

test('compose-only types nothing and its id goes with the text in one send', async () => {
  const pane = board.pane('big-agent')!.id;
  const data = randomBytes(UPLOAD_CHUNK + 3);
  const done = await chunkedUpload(base, 'big-agent', 'grabacion.m4a', data, { composeOnly: true });
  assert.equal(done.status, 200); assert.equal(done.data.composed, false);
  assert.equal(sha(await readFile(done.data.path)), sha(data));
  await sleep(300);
  assert.ok(!(await paneText(config, pane)).includes(done.data.path), 'nothing typed');
  const sent = await fetch(`${base}/api/cards/big-agent/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Transcribe esto', uploadIds: [done.data.uploadId] }) });
  assert.equal(sent.status, 200);
  assert.ok(await echoed(done.data.path));
  assert.equal((await fetch(`${base}/api/cards/big-agent/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'otra vez', uploadIds: [done.data.uploadId] }) })).status, 409);
});

test('a stale session is refused at every step, and a session that changed refuses finish', async () => {
  const stale = { 'X-Forja-Session-Id': 'stale' };
  assert.equal((await start(4, { headers: stale })).status, 409);
  const { data: { uploadId } } = await start(4);
  assert.equal(await put(uploadId, 0, Buffer.from('abcd'), stale), 409);
  assert.equal((await finish(uploadId, stale)).status, 409);
  // the session ended and another one took its name: the upload belonged to the old one
  const before = board.pane('big-agent')!.sessionId;
  assert.equal(await put(uploadId, 0, Buffer.from('abcd')), 200);
  await tmux(config, ['kill-session', '-t', '=big-agent:']);
  await tmux(config, ['new-session', '-d', '-s', 'big-agent', '-c', dir, `FAKE_HOME='${join(dir, 'agent-home')}' '${agent}'`]);
  await board.refresh();
  assert.notEqual(board.pane('big-agent')!.sessionId, before);
  const refused = await finish(uploadId);
  assert.equal(refused.status, 409);
  assert.ok(!(await partials()).includes(`${uploadId}.part`));
  // no pane: nothing starts
  assert.equal((await start(4, { cardId: 'nobody' })).status, 404);
});

test('a 96 MB upload streams to disk: exact bytes, and server memory does not grow by the file size', async () => {
  const size = 96 * 1024 * 1024;
  const source = join(dir, 'big-source.bin');
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(source); out.on('error', reject); out.on('finish', resolve);
    for (let written = 0; written < size; written += 1024 * 1024) { const block = randomBytes(1024 * 1024); hash.update(block); out.write(block); }
    out.end();
  });
  // the client runs in its own process, reading slices from disk, so only the server's memory is measured here
  const client = `
    import { openAsBlob } from 'node:fs';
    const [base, file] = process.argv.slice(1);
    const blob = await openAsBlob(file);
    const at = Date.now();
    const started = await (await fetch(base + '/api/cards/big-agent/uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'grande.bin', size: blob.size }) })).json();
    const offsets = []; for (let offset = 0; offset < blob.size; offset += started.chunkSize) offsets.push(offset);
    const worker = async () => { for (let offset = offsets.shift(); offset !== undefined; offset = offsets.shift()) { const r = await fetch(base + '/api/cards/big-agent/uploads/' + started.uploadId + '?offset=' + offset, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: blob.slice(offset, offset + started.chunkSize), duplex: 'half' }); if (r.status !== 200) throw new Error('chunk ' + r.status); } };
    await Promise.all([worker(), worker(), worker(), worker()]);
    const done = await fetch(base + '/api/cards/big-agent/uploads/' + started.uploadId + '/finish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    console.log(JSON.stringify({ status: done.status, ms: Date.now() - at, ...(await done.json()) }));`;
  global.gc?.();
  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
  const output = await new Promise<string>((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', client, base, source], { timeout: 120000 }, (error, stdout) => error ? reject(error) : resolve(stdout)));
  clearInterval(sampler);
  const result = JSON.parse(output) as { status: number; ms: number; path: string };
  assert.equal(result.status, 200);
  assert.equal(createHash('sha256').update(await readFile(result.path)).digest('hex'), hash.digest('hex'));
  const growth = peak - baseline;
  console.log(`96 MB upload: ${result.ms} ms (${(96 / (result.ms / 1000)).toFixed(0)} MB/s), server RSS growth ${(growth / 1024 / 1024).toFixed(1)} MB`);
  assert.ok(growth < size / 2, `server RSS grew ${growth} bytes for a ${size}-byte file`);
  await rm(source); await rm(result.path);
});

test('a send with an idempotency key is delivered once, also after a restart and with its upload already used', async () => {
  const marker = `una-vez-${Date.now()}`;
  const data = randomBytes(10);
  const done = await chunkedUpload(base, 'big-agent', 'foto.png', data, { composeOnly: true });
  const post = (address: string, body: object) => fetch(`${address}/api/cards/big-agent/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const send = { text: marker, uploadIds: [done.data.uploadId], idempotencyKey: 'mensaje-uno' };
  const [first, second] = await Promise.all([post(base, send), post(base, send)]);
  assert.equal(first.status, 200); assert.equal(second.status, 200);
  assert.ok(await echoed(marker));
  const typed = async () => ((await paneText(config, board.pane('big-agent')!.id)).replace(/\n/g, '').match(new RegExp(`ECHO:[^E]*${marker}`, 'g')) || []).length;
  const received = async () => (await readFile(join(dir, 'receipt-log'), 'utf8')).split('\n').filter(line => line === marker).length;
  assert.equal(await typed(), 1, 'two tries at once deliver once');
  assert.equal(await received(), 1);
  // a restart: a new server over the same state file forgets the upload, and the retry still gets the first answer
  const restarted = new Store(join(dir, 'state.json')); await restarted.load();
  const again = createHttp(new BoardService(config, restarted, () => new Date(now)));
  await new Promise<void>(resolve => again.listen(0, '127.0.0.1', resolve));
  try {
    const after = await post(`http://127.0.0.1:${(again.address() as import('node:net').AddressInfo).port}`, send);
    assert.equal(after.status, 200); assert.deepEqual(await after.json(), { ok: true });
  } finally { await new Promise<void>(resolve => again.close(() => resolve())); }
  await sleep(300);
  assert.equal(await typed(), 1, 'the retry after the restart typed nothing');
  assert.equal(await received(), 1);
  // without the key, the used upload is refused by name, so a client knows to upload again
  const stale = await post(base, { text: marker, uploadIds: [done.data.uploadId] });
  assert.equal(stale.status, 409); assert.deepEqual(await stale.json(), { error: 'stale upload' });
  // a different key is a different message; a malformed key is refused
  assert.equal((await post(base, { text: `${marker}-b`, idempotencyKey: 'mensaje-dos' })).status, 200);
  assert.ok(await echoed(`${marker}-b`));
  assert.equal((await post(base, { text: 'x', idempotencyKey: 'bad key' })).status, 400);
});

test('a retry whose files were uploaded again is the same message, by their name, size and content', async () => {
  const marker = `mismos-archivos-${Date.now()}`;
  const data = randomBytes(5 * 1024 * 1024), other = randomBytes(data.length);
  const upload = async (name: string, bytes: Buffer) => (await chunkedUpload(base, 'big-agent', name, bytes, { composeOnly: true })).data.uploadId as string;
  const post = async (address: string, body: object) => {
    const res = await fetch(`${address}/api/cards/big-agent/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: marker, idempotencyKey: 'mismos-archivos', ...body }) });
    return [res.status, await res.json()];
  };
  const ok = [200, { ok: true }], reused = [409, { error: 'key reused' }], stale = [409, { error: 'stale upload' }];
  const typed = async () => ((await paneText(config, board.pane('big-agent')!.id)).replace(/\n/g, '').match(new RegExp(`ECHO:${marker}`, 'g')) || []).length;
  const first = await upload('foto.png', data);
  assert.deepEqual(await post(base, { uploadIds: [first] }), ok);
  assert.ok(await echoed(marker));
  assert.deepEqual(await post(base, { uploadIds: [await upload('foto.png', data)] }), ok, 'the same file under a new upload id');
  assert.deepEqual(await post(base, { uploadIds: [first] }), ok, 'its first upload id, already used');
  assert.deepEqual(await post(base, { uploadIds: [await upload('foto.png', other)] }), reused, 'same name and size, other content');
  assert.deepEqual(await post(base, { uploadIds: [await upload('otra.png', data)] }), reused, 'another name');
  assert.deepEqual(await post(base, {}), reused, 'without its file');
  assert.deepEqual(await post(base, { uploadIds: ['never-seen'] }), stale, 'an upload the server does not know proves nothing: it asks for the file');
  const restarted = new Store(join(dir, 'state.json')); await restarted.load();
  const again = createHttp(new BoardService(config, restarted, () => new Date(now)));
  await new Promise<void>(resolve => again.listen(0, '127.0.0.1', resolve));
  try {
    const address = `http://127.0.0.1:${(again.address() as import('node:net').AddressInfo).port}`;
    assert.deepEqual(await post(address, { uploadIds: [first] }), ok, 'after a restart, its first upload id');
  } finally { await new Promise<void>(resolve => again.close(() => resolve())); }
  await sleep(300);
  assert.equal(await typed(), 1, 'delivered once, with its file');
});

test('idempotency keys last a day per card and a rejection leaves the key free', async () => {
  const key = 'day-long-send';
  const post = (id: string, text: unknown) => fetch(`${base}/api/cards/${id}/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, idempotencyKey: key }),
  });
  assert.equal((await post('big-agent', null)).status, 400);
  assert.equal((await post('big-agent', 'accepted')).status, 200);
  assert.equal((await post('big-agent', null)).status, 200);
  await tmux(config, ['new-session', '-d', '-s', 'second-agent', '-c', dir, agent]);
  await board.refresh();
  assert.equal((await post('second-agent', 'another')).status, 200);
  assert.ok((await paneText(config, board.pane('second-agent')!.id)).includes('ECHO:another'));
  assert.equal((await post('keeper', null)).status, 404);
  const disk = new Store(board.store.path); await disk.load();
  const saved = disk.sendKeys['big-agent\u0000' + key];
  assert.deepEqual(disk.sentWith('big-agent\u0000' + key, saved.at + 86400000 - 1)?.result, { ok: true });
});
