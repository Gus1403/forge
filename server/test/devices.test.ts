import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { generateKeyPairSync, verify } from 'node:crypto';
import { createServer as createH2Server } from 'node:http2';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import WebSocket from 'ws';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { BoardService } from '../src/cards.js';
import { createHttp } from '../src/http.js';
import { tmux } from '../src/tmux.js';
import { ApnsSender } from '../src/apns.js';
import type { DeviceRecord } from '../src/devices.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-devices-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const configOf = (dir: string): Config => validate({
  listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, devices: { host: 'app.test' },
  boards: [{ id: 'work', name: 'Work', columns: ['For you', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], default: true }],
  agents: { fake: { label: 'Fake', process: 'sh', models: ['test'], homesGlob: join(dir, 'homes', '*'), homeEnv: 'FAKE_HOME', launch: 'sh' } },
  sessionCwd: dir,
});

test('pairing grants only the device host, authenticates every transport, and revocation closes live streams', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-devices-'));
  const config = configOf(dir), store = new Store(join(dir, 'state.json'));
  const board = new BoardService(config, store);
  let server: ReturnType<typeof createHttp> | undefined;
  try {
    await tmux(config, ['new-session', '-d', '-s', 'device-card', '-c', dir, 'exec sh']);
    await board.refresh();
    assert.ok(board.card('device-card'));
    server = createHttp(board);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const access = (path: string, method = 'GET', body?: unknown) => fetch(base + path, { method, headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = (path: string, cookie = '', method = 'GET', body?: unknown, stream = false, type = 'application/json') => new Promise<any>((resolve, reject) => {
      const request = httpRequest(base + path, { method, headers: { Host: 'app.test', ...(cookie ? { Cookie: cookie } : {}), ...(method !== 'GET' ? { 'content-type': type } : {}) } }, response => {
        if (stream) { resolve(response); return; }
        const chunks: Buffer[] = []; response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => { const content = Buffer.concat(chunks).toString(); resolve({ status: response.statusCode, headers: { get: (name: string) => response.headers[name.toLowerCase()]?.toString() || null }, json: async () => content ? JSON.parse(content) : null }); });
      });
      request.on('error', reject); request.end(Buffer.isBuffer(body) ? body : body === undefined ? undefined : JSON.stringify(body));
    });
    const device = (path: string, cookie = '', method = 'GET', body?: unknown) => raw(path, cookie, method, body);
    assert.equal((await access('/api/state')).status, 200);
    assert.equal((await device('/')).status, 401);
    assert.equal((await device('/api/state')).status, 401);
    assert.equal((await device('/api/events')).status, 401);
    assert.equal((await device('/api/uploads', '', 'POST', { name: 'a.txt', size: 1 })).status, 401);
    const denied = new WebSocket(base.replace('http:', 'ws:') + '/ws/term?card=device-card', { headers: { Host: 'app.test', Origin: 'http://app.test' } });
    denied.on('error', () => {});
    const deniedError = await once(denied, 'unexpected-response');
    assert.equal((deniedError[1] as import('node:http').IncomingMessage).statusCode, 401);
    (deniedError[1] as import('node:http').IncomingMessage).destroy();

    const pair = await (await access('/api/devices/pair', 'POST')).json() as { code: string; expiresAt: string; url: string };
    assert.match(pair.code, /^[A-Z2-7]{26}$/);
    assert.equal(pair.url, `forge://pair?host=app.test&code=${pair.code}`);
    const claim = await device('/api/devices/claim', '', 'POST', { code: pair.code, name: 'My Mac', platform: 'macos' });
    assert.equal(claim.status, 200);
    const { deviceId } = await claim.json() as { deviceId: string };
    const cookie = claim.headers.get('set-cookie')?.split(';')[0] || '';
    assert.match(claim.headers.get('set-cookie') || '', /HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=34560000/);
    assert.equal(store.devices[0].tokenHash.length, 64);
    assert.ok(!JSON.stringify(store.devices).includes(cookie.slice(13)));
    assert.equal((await device('/api/devices/claim', '', 'POST', { code: pair.code, name: 'Replay', platform: 'ios' })).status, 400);
    assert.equal((await device('/api/state', 'forge_device=invalid')).status, 401);
    assert.equal((await device('/api/state', cookie)).status, 200);
    assert.equal((await device('/', cookie)).status, 200);
    const createdAt = store.devices[0].createdAt;
    store.devices[0].createdAt = new Date(Date.now() - 401 * 86400_000).toISOString();
    assert.equal((await device('/api/state', cookie)).status, 401);
    store.devices[0].createdAt = createdAt;
    assert.equal((await device('/api/devices/me/apns', cookie, 'PUT', { apnsToken: 'c'.repeat(64), apnsEnv: 'sandbox' })).status, 204);
    assert.equal(store.devices[0].apnsToken, 'c'.repeat(64));
    assert.equal((await device('/')).status, 401);
    assert.equal((await device('/api/state', cookie, 'POST', {})).status, 404);
    const upload = await device('/api/uploads', cookie, 'POST', { name: 'a.txt', size: 1 });
    assert.equal(upload.status, 201);
    const { uploadId } = await upload.json() as { uploadId: string };
    const put = await raw(`/api/uploads/${uploadId}?offset=0`, cookie, 'PUT', Buffer.from('a'), false, 'application/octet-stream');
    assert.equal(put.status, 200);
    assert.equal((await device(`/api/uploads/${uploadId}/finish`, cookie, 'POST', {})).status, 200);
    const sse = await raw('/api/events', cookie, 'GET', undefined, true) as IncomingMessage;
    assert.equal(sse.statusCode, 200); sse.resume();
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws/term?card=device-card', { headers: { Host: 'app.test', Cookie: cookie, Origin: 'http://app.test' } });
    await once(ws, 'open');
    const closedWs = once(ws, 'close');
    sse.on('error', () => {});
    const closedSse = new Promise<void>(resolve => sse.once('close', () => resolve()));
    const listed = await (await access('/api/devices')).json() as { devices: { id: string; push: boolean }[] };
    assert.equal(listed.devices[0].id, deviceId);
    assert.equal(listed.devices[0].push, true);
    assert.ok(!JSON.stringify(listed).includes('tokenHash'));
    assert.equal((await access(`/api/devices/${deviceId}`, 'DELETE')).status, 204);
    await closedWs; await closedSse;
    assert.equal((await device('/api/state', cookie)).status, 401);
    const selfPair = await (await access('/api/devices/pair', 'POST')).json() as { code: string };
    const selfClaim = await device('/api/devices/claim', '', 'POST', { code: selfPair.code, name: 'My iPhone', platform: 'ios' });
    const selfCookie = selfClaim.headers.get('set-cookie')!.split(';')[0];
    const selfId = (await selfClaim.json() as { deviceId: string }).deviceId;
    assert.equal((await device(`/api/devices/${selfId}`, selfCookie, 'DELETE')).status, 204);
    assert.equal((await device('/api/state', selfCookie)).status, 401);
    const expired = await (await access('/api/devices/pair', 'POST')).json() as { code: string };
    store.pairCodes.at(-1)!.expiresAt = new Date(Date.now() - 1).toISOString();
    assert.equal((await device('/api/devices/claim', '', 'POST', { code: expired.code, name: 'Old', platform: 'ios' })).status, 400);
    const attempts = await Promise.all(Array.from({ length: 11 }, () => device('/api/devices/claim', '', 'POST', { code: 'AAAAAAAAAAAAAAAAAAAAAAAAAA', name: 'Guess', platform: 'ios' })));
    assert.ok(attempts.some(response => response.status === 429));
    assert.equal(store.devices.length, 0);
  } finally {
    await new Promise<void>(resolve => server?.close(() => resolve()) || resolve());
    await tmux(config, ['kill-server']).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test('APNs signs ES256 JWTs, routes each environment and clears rejected tokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-apns-'));
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keyFile = join(dir, 'apns.p8');
  await writeFile(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const seen: { env: string; headers: Record<string, unknown>; body: any }[] = [];
  const fake = (env: string) => {
    const server = createH2Server();
    server.on('stream', (stream, headers) => {
      let raw = ''; stream.setEncoding('utf8'); stream.on('data', chunk => raw += chunk);
      stream.on('end', () => { seen.push({ env, headers, body: JSON.parse(raw) }); stream.respond({ ':status': env === 'sandbox' ? 200 : 410 }); stream.end(env === 'sandbox' ? '{}' : '{"reason":"BadDeviceToken"}'); });
    });
    return server;
  };
  const sandbox = fake('sandbox'), production = fake('production');
  process.env.FORJA_APNS_ALLOW_LOCAL = '1';
  try {
    await Promise.all([new Promise<void>(r => sandbox.listen(0, '127.0.0.1', r)), new Promise<void>(r => production.listen(0, '127.0.0.1', r))]);
    const endpoint = (server: typeof sandbox) => `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const config = validate({ ...configOf(dir), apns: { keyFile, keyId: 'ABCDEFGHIJ', teamId: 'KLMNOPQRST', bundleId: 'com.example.forge', endpoints: { sandbox: endpoint(sandbox), production: endpoint(production) } } });
    const store = new Store(join(dir, 'state.json'));
    const sender = await new ApnsSender(config.apns!, store).init();
    const make = (env: 'sandbox' | 'production'): DeviceRecord => ({ id: env, name: env, platform: 'ios', tokenHash: 'a'.repeat(64), createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), apnsToken: 'b'.repeat(64), apnsEnv: env });
    const a = make('sandbox'), b = make('production'); store.devices = [a, b];
    await sender.send(a, { title: 'Question', body: 'Needs you', cardId: 'card-1' }, true);
    await sender.send(b, { title: 'Delivered', body: 'Done', cardId: 'card-2' }, false);
    assert.deepEqual(seen.map(item => item.env), ['sandbox', 'production']);
    for (const item of seen) {
      const jwt = String(item.headers.authorization).slice(7).split('.');
      assert.equal(JSON.parse(Buffer.from(jwt[0], 'base64url').toString()).alg, 'ES256');
      assert.equal(JSON.parse(Buffer.from(jwt[1], 'base64url').toString()).iss, 'KLMNOPQRST');
      assert.ok(verify('sha256', Buffer.from(`${jwt[0]}.${jwt[1]}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(jwt[2], 'base64url')));
      assert.equal(item.headers['apns-topic'], 'com.example.forge');
      assert.equal(item.body.aps['thread-id'], item.env === 'sandbox' ? 'card-1' : 'card-2');
      assert.ok(item.body.url.startsWith('#/card/'));
    }
    assert.deepEqual(sender.counters, { sent: 1, failed: 1, cleared: 1 });
    assert.equal(a.apnsToken, 'b'.repeat(64)); assert.equal(b.apnsToken, undefined);
  } finally {
    await Promise.all([new Promise<void>(r => sandbox.close(() => r())), new Promise<void>(r => production.close(() => r()))]);
    await rm(dir, { recursive: true, force: true });
    delete process.env.FORJA_APNS_ALLOW_LOCAL;
  }
});

test('the Access host still requires its JWT and a JWT never authenticates the device host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-device-auth-'));
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'owner' };
  const config = validate({ ...configOf(dir), auth: { mode: 'cloudflare-access', teamDomain: 'access.example.test', audience: 'forge', allowEmails: ['owner@example.test'] } });
  const board = new BoardService(config, new Store(join(dir, 'state.json')));
  const server = createHttp(board, createLocalJWKSet({ keys: [jwk] }));
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const jwt = await new SignJWT({ email: 'owner@example.test' }).setProtectedHeader({ alg: 'RS256', kid: 'owner' }).setIssuer('https://access.example.test').setAudience('forge').setExpirationTime('1h').sign(privateKey);
    const read = (host: string, token?: string) => new Promise<number>((resolve, reject) => {
      const request = httpRequest(base + '/api/state', { headers: { Host: host, ...(token ? { 'cf-access-jwt-assertion': token } : {}) } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode || 0)); });
      request.on('error', reject); request.end();
    });
    assert.equal(await read('access.example.test'), 401);
    assert.equal(await read('access.example.test', jwt), 200);
    assert.equal(await read('app.test', jwt), 401);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
