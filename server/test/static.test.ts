import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validate } from '../src/config.js';
import { Store } from '../src/store.js';
import { BoardService } from '../src/cards.js';
import { createHttp } from '../src/http.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-static-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';

let dir: string, http: ReturnType<typeof createHttp>, url: string;
const BOARD = '<!doctype html><title>board</title>';
const MAQUETA = '<!doctype html><title>maqueta</title>';

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-static-'));
  const dist = join(dir, 'dist');
  await mkdir(join(dist, 'maqueta', 'assets'), { recursive: true }); await mkdir(join(dist, 'empty'), { recursive: true });
  await writeFile(join(dist, 'index.html'), BOARD);
  await writeFile(join(dist, 'maqueta', 'index.html'), MAQUETA);
  await writeFile(join(dist, 'maqueta', 'assets', 'app.js'), 'console.log(1)');
  await writeFile(join(dir, 'secret.txt'), 'outside-the-dist');
  // review r9: a symlinked folder or file pointing outside, and an index.html inside the build's asset folder
  await mkdir(join(dir, 'outside')); await writeFile(join(dir, 'outside', 'index.html'), 'outside-the-dist');
  await symlink(join(dir, 'outside'), join(dist, 'link-dir')); await symlink(join(dir, 'secret.txt'), join(dist, 'link.txt'));
  await mkdir(join(dist, 'assets')); await writeFile(join(dist, 'assets', 'index.html'), 'asset-index');
  const config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, webDist: dist, boards: [{ id: 'work', name: 'Work', columns: ['For you', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents: {}, sessionCwd: dir, agentSocket: join(dir, 'agent.sock') } as Parameters<typeof validate>[0]);
  http = createHttp(new BoardService(config, new Store(join(dir, 'state.json'))));
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>(resolve => http?.close(() => resolve()));
  if (dir) await rm(dir, { recursive: true, force: true });
});

const get = async (path: string) => { const r = await fetch(url + path); return { status: r.status, headers: r.headers, body: await r.text() }; };

test('a directory with its own index.html serves it, with the same headers as any static file', async () => {
  for (const path of ['/maqueta/', '/maqueta']) {
    const r = await get(path);
    assert.equal(r.status, 200, path); assert.equal(r.body, MAQUETA, path);
    assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(r.headers.get('cache-control'), 'no-cache');
    assert.ok(r.headers.get('content-security-policy'));
    // a picture attached in the composer shows from its local object URL before it is uploaded
    assert.match(r.headers.get('content-security-policy') || '', /img-src 'self' data: blob:;/);
    assert.equal(r.headers.get('x-frame-options'), 'DENY'); assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  }
  assert.equal((await get('/maqueta/assets/app.js')).body, 'console.log(1)');
});

test('the board SPA still answers the root, unknown paths and directories without an index', async () => {
  for (const path of ['/', '/index.html', '/card/prog-x', '/maqueta/nope/route', '/empty/', '/empty', '/assets/', '/assets']) {
    const r = await get(path);
    assert.equal(r.status, 200, path); assert.equal(r.body, BOARD, path);
  }
});

test('no path leaves the dist folder', async () => {
  for (const path of ['/..%2fsecret.txt', '/maqueta/..%2f..%2fsecret.txt', '/%2e%2e/secret.txt', '/link-dir/', '/link-dir', '/link-dir/index.html', '/link.txt']) {
    const r = await get(path);
    assert.ok(!r.body.includes('outside-the-dist'), path);
  }
});
