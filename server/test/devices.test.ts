import { test } from 'node:test';
import { writeFault } from './write-fault.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

test('pairing grants only the device host, authenticates every transport, and revocation closes live streams', async t => {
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
    const raw = (path: string, cookie = '', method = 'GET', body?: unknown, stream = false, type = 'application/json', extra: Record<string, string> = {}) => new Promise<any>((resolve, reject) => {
      const request = httpRequest(base + path, { method, agent: false, headers: { Host: 'app.test', ...(cookie ? { Cookie: cookie } : {}), ...(method !== 'GET' ? { 'content-type': type } : {}), ...extra } }, response => {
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
    // Enumerated from http.ts: literals, parameterized route families, uploads,
    // the saved-page route and static fallback all meet the same gate.
    const routes = [
      '/', '/index.html', '/assets/app.js', '/pages/q', '/api/me', '/api/state', '/api/hosts', '/api/next', '/api/audit', '/api/accounts', '/api/health', '/api/events', '/api/options',
      '/api/devices', '/api/devices/pair', '/api/devices/me/apns', '/api/devices/00000000-0000-0000-0000-000000000000',
      '/api/automations', '/api/automations/a', '/api/automations/a/runs', '/api/automations/a/run', '/api/automations/a/pause', '/api/automations/a/resume',
      '/api/push/key', '/api/push/subscribe', '/api/push/unsubscribe', '/api/push/test', '/api/dictation', '/api/cards', '/api/sessions', '/api/uploads', '/api/uploads/u', '/api/uploads/u/finish',
      '/api/pages/q', '/api/pages/q/answers', '/api/pages/q/draft', '/api/pages/q/saved-answers', '/api/pages/q/uploads', '/api/pages/q/uploads/u', '/api/pages/q/uploads/u/finish',
      '/api/questions/closed', '/api/questions/q/answer', '/api/questions/q/dismiss', '/api/questions/q/reopen', '/api/inbox/dismiss', '/api/inbox/x%3Aq/answer',
      '/api/lists/work/mode', '/api/metrics/terminal-open', '/api/cards/c', '/api/cards/c/send', '/api/cards/c/move', '/api/cards/c/wake', '/api/cards/c/conversation',
      '/api/cards/c/conversation/skills', '/api/cards/c/conversation/status', '/api/cards/c/conversation/tasks', '/api/cards/c/conversation/tasks/t/stop', '/api/cards/c/conversation/control', '/api/cards/c/attachments/c~user%3A1/0',
      '/api/cards/c/uploads', '/api/cards/c/uploads/u', '/api/cards/c/uploads/u/finish', '/api/cards/c/switch/preflight', '/api/hosts/h/move-all',
      '/api/host/prepare/c', '/api/host/rollback/c', '/api/host/commit/c', '/api/host/protocol-path/c', '/api/host/abort-import/c', '/api/host/thread-read/c', '/api/host/import-path/00000000-0000-0000-0000-000000000000', '/api/host/started/c', '/api/host/thread-action', '/api/host/create-session', '/api/host/prepare-paths', '/api/host/import', '/api/unknown',
      '/api/inbox/x%3Aq/dismiss', '/api/cards/c/conversation/tasks/t', '/api/cards/c/conversation/t/expand',
      ...['key', 'answer', 'message', 'close', 'end', 'order', 'reopen', 'missing', 'history', 'file', 'seen', 'sleep', 'screen', 'give', 'give-options', 'harness', 'place'].map(action => `/api/cards/c/${action}`),
    ];
    for (const route of routes) assert.equal((await raw(route)).status, 401, route);
    for (const method of ['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']) assert.equal((await raw('/api/state', '', method)).status, 401, method);
    assert.equal((await raw('/api/devices/claim', '', 'GET')).status, 401);
    assert.equal((await raw('/api/devices/claim', '', 'POST', { code: 'AAAAAAAAAAAAAAAAAAAAAAAAAA', name: 'No', platform: 'ios' })).status, 400);
    const denied = new WebSocket(base.replace('http:', 'ws:') + '/ws/term?card=device-card', { headers: { Host: 'app.test', Origin: 'http://app.test' } });
    denied.on('error', () => {});
    const deniedError = await once(denied, 'unexpected-response');
    assert.equal((deniedError[1] as import('node:http').IncomingMessage).statusCode, 401);
    (deniedError[1] as import('node:http').IncomingMessage).destroy();
    const deniedOther = new WebSocket(base.replace('http:', 'ws:') + '/ws/other', { headers: { Host: 'app.test', Origin: 'http://app.test' } });
    deniedOther.on('error', () => {});
    const otherError = await once(deniedOther, 'unexpected-response');
    assert.equal((otherError[1] as IncomingMessage).statusCode, 401);
    (otherError[1] as IncomingMessage).destroy();

    const pair = await (await access('/api/devices/pair', 'POST')).json() as { code: string; expiresAt: string; url: string };
    assert.match(pair.code, /^[A-Z2-7]{26}$/);
    assert.equal(pair.url, `forge://pair?host=app.test&code=${pair.code}`);
    assert.ok(!(await readFile(join(dir, 'state.json'), 'utf8')).includes(pair.code), 'pair code is hashed on disk');
    const claim = await device('/api/devices/claim', '', 'POST', { code: pair.code, name: 'My Mac', platform: 'macos' });
    assert.equal(claim.status, 200);
    const { deviceId } = await claim.json() as { deviceId: string };
    const cookie = claim.headers.get('set-cookie')?.split(';')[0] || '';
    assert.match(claim.headers.get('set-cookie') || '', /HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=34560000/);
    assert.equal(store.devices[0].tokenHash.length, 64);
    assert.ok(!JSON.stringify(store.devices).includes(cookie.slice(13)));
    assert.ok(!(await readFile(join(dir, 'state.json'), 'utf8')).includes(cookie.slice(13)), 'device token is hashed on disk');
    assert.equal((await device('/api/devices/claim', '', 'POST', { code: pair.code, name: 'Replay', platform: 'ios' })).status, 400);
    assert.equal((await device('/api/state', 'forge_device=invalid')).status, 401);
    assert.equal((await device('/api/state', cookie)).status, 200);
    assert.equal((await device('/', cookie)).status, 200);
    // Even while writes fail, a paired phone must see the exact conflict on
    // both surfaces and must never be allowed to send the answer again.
    const fault = writeFault(t, store);
    store.questions.choice = { id: 'choice', cardId: 'device-card', session: 'device-card', text: 'Ready?',
      via: 'board', askedAt: store.devices[0].createdAt, storedPage: true, closedAt: store.devices[0].createdAt, closeReason: 'answered' };
    fault.fail(Infinity);
    await assert.rejects(store.save(), { code: 'EISDIR' });
    for (const [path, reason] of [['/api/questions/choice/answer', 'already delivered'], ['/api/pages/choice/answers', 'question already answered']]) {
      const conflict = await device(path, cookie, 'POST', { text: 'Changed' });
      assert.deepEqual([conflict.status, await conflict.json()], [409, { error: reason }]);
    }
    fault.reset();
    delete store.questions.choice;
    const uploadDir = join(dir, 'uploads', '20261203');
    await mkdir(uploadDir, { recursive: true });
    const image = join(uploadDir, 'pixel.png'); await writeFile(image, 'device image');
    const journalDir = join(dir, 'protocol', 'device-card'); await mkdir(journalDir, { recursive: true });
    await writeFile(join(journalDir, 'events.jsonl'), JSON.stringify({ seq: 1, type: 'user', files: [image] }) + '\n');
    assert.equal((await device('/api/cards/device-card/attachments/device-card~user%3A1/0', cookie)).status, 200, 'a paired owner device can read a sent attachment');
    assert.equal((await device('/api/devices/pair', cookie, 'POST', {})).status, 404);
    assert.equal((await device('/api/devices', cookie)).status, 404);
    assert.equal((await raw('/api/uploads', cookie, 'POST', { name: 'csrf.txt', size: 1 }, false, 'application/json', { Origin: 'https://evil.test' })).status, 403);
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
    assert.equal((await raw(`/api/uploads/${uploadId}?offset=1`, cookie, 'PUT', Buffer.from('b'), false, 'application/octet-stream', { Origin: 'https://evil.test' })).status, 403);
    assert.equal((await device(`/api/uploads/${uploadId}/finish`, cookie, 'POST', {})).status, 200);
    const sse = await raw('/api/events', cookie, 'GET', undefined, true) as IncomingMessage;
    assert.equal(sse.statusCode, 200); sse.resume();
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws/term?card=device-card', { headers: { Host: 'app.test', Cookie: cookie, Origin: 'http://app.test' } });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'input', data: "printf 'device-input-proof\\n'\n" }));
    let inputSeen = false;
    for (let i = 0; i < 50 && !inputSeen; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      inputSeen = (await tmux(config, ['capture-pane', '-p', '-t', '=device-card:'])).includes('device-input-proof');
    }
    assert.ok(inputSeen, 'authenticated device input reaches its private tmux pane');
    const foreign = new WebSocket(base.replace('http:', 'ws:') + '/ws/term?card=device-card', { headers: { Host: 'app.test', Cookie: cookie, Origin: 'http://evil.test' } });
    const foreignStatus = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('foreign WebSocket upgrade timed out')), 2000);
      foreign.once('unexpected-response', (_request, response) => { clearTimeout(timer); const status = response.statusCode || 0; response.destroy(); resolve(status); });
      foreign.once('error', error => { clearTimeout(timer); reject(error); });
    });
    assert.equal(foreignStatus, 403);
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
    assert.notEqual(selfCookie, cookie, 'a new pairing issues a distinct bearer token');
    const selfId = (await selfClaim.json() as { deviceId: string }).deviceId;
    assert.equal((await device(`/api/devices/${deviceId}`, selfCookie, 'DELETE')).status, 403);
    assert.equal((await device(`/api/devices/${selfId}`, selfCookie, 'DELETE')).status, 204);
    assert.equal((await device('/api/state', selfCookie)).status, 401);
    const expired = await (await access('/api/devices/pair', 'POST')).json() as { code: string };
    store.pairCodes.at(-1)!.expiresAt = new Date(Date.now() - 1).toISOString();
    assert.equal((await device('/api/devices/claim', '', 'POST', { code: expired.code, name: 'Old', platform: 'ios' })).status, 400);
    const raced = await (await access('/api/devices/pair', 'POST')).json() as { code: string };
    const sameCode = await Promise.all([0, 1].map(() => raw('/api/devices/claim', '', 'POST', { code: raced.code, name: 'Race', platform: 'ios' }, false, 'application/json', { 'CF-Connecting-IP': '192.0.2.1' })));
    assert.deepEqual(sameCode.map(result => result.status).sort(), [200, 400]);
    const racedId = (await sameCode.find(result => result.status === 200)!.json() as { deviceId: string }).deviceId;
    const racedCookie = sameCode.find(result => result.status === 200)!.headers.get('set-cookie')!.split(';')[0];
    const nextPair = await (await access('/api/devices/pair', 'POST')).json() as { code: string };
    const [nextClaim, racedRevoke] = await Promise.all([
      device('/api/devices/claim', '', 'POST', { code: nextPair.code, name: 'Next', platform: 'ios' }),
      access(`/api/devices/${racedId}`, 'DELETE'),
    ]);
    assert.equal(racedRevoke.status, 204);
    assert.equal(nextClaim.status, 200);
    assert.equal((await device('/api/state', racedCookie)).status, 401, 'concurrent claim cannot resurrect a revoked token');
    const nextCookie = nextClaim.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await device('/api/state', nextCookie)).status, 200);
    assert.equal((await access(`/api/devices/${(await nextClaim.json() as { deviceId: string }).deviceId}`, 'DELETE')).status, 204);
    const attempts = await Promise.all(Array.from({ length: 11 }, (_, i) => raw('/api/devices/claim', '', 'POST', { code: 'AAAAAAAAAAAAAAAAAAAAAAAAAA', name: 'Guess', platform: 'ios' }, false, 'application/json', { 'CF-Connecting-IP': `198.51.100.${i + 1}`, 'X-Forwarded-For': `203.0.113.${i + 1}` })));
    assert.ok(attempts.some(response => response.status === 429), 'spoofed proxy IP headers must not reset the socket-peer budget');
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
  const config = validate({ ...configOf(dir), auth: { mode: 'cloudflare-access', teamDomain: 'access.example.test', audience: 'forge', allowEmails: ['owner@example.test'], publicOrigin: 'https://access.example.test' } });
  assert.throws(() => validate({ ...config, auth: { ...config.auth, publicOrigin: undefined }, publicUrl: undefined }), /distinct Access origin/);
  assert.throws(() => validate({ ...config, auth: { ...config.auth, accessHosts: ['app.test'] } }), /Invalid accessHosts/);
  assert.throws(() => validate({ ...config, auth: { ...config.auth, accessHosts: ['bad host'] } }), /Invalid accessHosts/);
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
    for (const host of ['APP.TEST', 'app.test:443', 'app.test.', 'app.test.:443']) assert.equal(await read(host, jwt), 401, host);
    for (const host of ['other.example.test', '127.0.0.1']) assert.equal(await read(host, jwt), 401, host);
    assert.equal(await read('access.example.test:443', jwt), 200);
    // A second hostname fronted by the same Access application is accepted only when listed.
    assert.equal(await read('second.example.test', jwt), 401);
    board.config.auth.accessHosts = ['second.example.test'];
    assert.equal(await read('second.example.test', jwt), 200);
    assert.equal(await read('second.example.test'), 401);
    assert.equal(await read('other.example.test', jwt), 401);
    delete board.config.auth.accessHosts;
    const ambiguous = (headers: string[]) => new Promise<number>((resolve, reject) => {
      const request = httpRequest(base + '/api/state', { headers }, response => { response.resume(); response.on('end', () => resolve(response.statusCode || 0)); });
      request.on('error', reject); request.end();
    });
    assert.equal(await ambiguous(['Host', 'access.example.test', 'Host', 'app.test', 'cf-access-jwt-assertion', jwt]), 401);
    assert.equal(await ambiguous(['Host', 'app.test', 'X-Forwarded-Host', 'access.example.test', 'cf-access-jwt-assertion', jwt]), 401);
    const missingHost = () => new Promise<number>((resolve, reject) => {
      const request = httpRequest(base + '/api/state', { setHost: false, headers: { 'cf-access-jwt-assertion': jwt } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode || 0)); });
      request.on('error', reject); request.end();
    });
    assert.equal(await missingHost(), 400, 'Node rejects HTTP/1.1 without Host before the application sees it');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
