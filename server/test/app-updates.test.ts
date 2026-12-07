// The native apps update themselves from Forge: the Mac app's updater reads an appcast and its archive from
// /api/app-updates/<platform>/<file>, out of the folder `appUpdates.dir` names, behind the same sign-in as the API.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { createHttp } from '../src/http.js';
import { Store } from '../src/store.js';
import { validate, type Config } from '../src/config.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-app-updates-${process.pid}`;
delete process.env.TMUX; delete process.env.TMUX_PANE;

let dir: string, updates: string;
const servers: ReturnType<typeof createHttp>[] = [];
async function serve(extra: Record<string, unknown>) {
  const config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents: {}, ...extra } as unknown as Config);
  const store = new Store(join(dir, `state-${servers.length}.json`)); await store.load();
  const board = new BoardService(config, store);
  const http = createHttp(board); servers.push(http);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-app-updates-'));
  updates = join(dir, 'updates');
  await mkdir(join(updates, 'mac', 'old'), { recursive: true });
  await writeFile(join(updates, 'mac', 'appcast.xml'), '<rss><channel><item><title>1.0.2</title></item></channel></rss>');
  await writeFile(join(updates, 'mac', 'Forge-1.0.2-4.zip'), Buffer.alloc(4096, 7));
  await writeFile(join(dir, 'outside.zip'), 'not an update');
  await symlink(join(dir, 'outside.zip'), join(updates, 'mac', 'escape.zip'));
  await writeFile(join(updates, 'mac', 'notes.sh'), 'echo');
});
after(async () => {
  for (const http of servers) await new Promise<void>(resolve => http.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

test('the appcast and its archive are served from the platform folder, HEAD included', async () => {
  const base = await serve({ appUpdates: { dir: updates } });
  const feed = await fetch(`${base}/api/app-updates/mac/appcast.xml`);
  assert.equal(feed.status, 200);
  assert.match(feed.headers.get('content-type') || '', /^application\/xml/);
  assert.equal(feed.headers.get('cache-control'), 'no-store');
  assert.match(await feed.text(), /<title>1\.0\.2<\/title>/);
  const archive = await fetch(`${base}/api/app-updates/mac/Forge-1.0.2-4.zip`);
  assert.equal(archive.status, 200);
  assert.equal(archive.headers.get('content-type'), 'application/zip');
  assert.equal((await archive.arrayBuffer()).byteLength, 4096);
  const head = await fetch(`${base}/api/app-updates/mac/Forge-1.0.2-4.zip`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '4096');
});

test('anything that is not an update file inside the folder answers 404', async () => {
  const base = await serve({ appUpdates: { dir: updates } });
  for (const path of ['/api/app-updates/mac/missing.zip', '/api/app-updates/mac/old', '/api/app-updates/mac/escape.zip', '/api/app-updates/mac/notes.sh',
    '/api/app-updates/mac/..%2Foutside.zip', '/api/app-updates/mac/.hidden.zip', '/api/app-updates/MAC/appcast.xml', '/api/app-updates/appcast.xml'])
    assert.equal((await fetch(base + path)).status, 404, path);
  assert.equal((await fetch(`${base}/api/app-updates/mac/appcast.xml`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404);
});

test('without appUpdates the address does not exist', async () => {
  const base = await serve({});
  assert.equal((await fetch(`${base}/api/app-updates/mac/appcast.xml`)).status, 404);
});

test('on the device host the updates need a paired device, like the rest of the API', async () => {
  const base = await serve({ appUpdates: { dir: updates }, devices: { host: 'app.test' } });
  const status = await new Promise<number>((resolve, reject) => {
    const request = httpRequest(`${base}/api/app-updates/mac/appcast.xml`, { headers: { Host: 'app.test' } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode || 0)); });
    request.on('error', reject); request.end();
  });
  assert.equal(status, 401);
});

test('a broken appUpdates config is refused at start', () => {
  for (const appUpdates of [null, 'dir', {}, { dir: '' }, { dir: 4 }])
    assert.throws(() => validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents: {}, appUpdates } as unknown as Config), /Invalid appUpdates config/);
});
