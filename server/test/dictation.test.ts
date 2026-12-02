import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';
type Fake = (req: IncomingMessage, res: ServerResponse) => void;
const listen = (server: ReturnType<typeof createServer>) => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const close = (server: ReturnType<typeof createServer>) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
const address = (server: ReturnType<typeof createServer>) => `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;

async function fixture(handler: Fake, dictation: Config['dictation'] = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'forja-dictation-'));
  const fake = createServer(handler); await listen(fake);
  const config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: {}, dictation: { keyEnv: 'FORJA_DICTATION_TEST_KEY', baseUrl: `${address(fake)}/v1`, ...dictation } });
  const store = new Store(join(dir, 'state.json')); await store.load();
  const board = new BoardService(config, store);
  const server = createHttp(board); await listen(server);
  return { dir, fake, server, board, config, url: address(server), async cleanup() { await close(server); await close(fake); await rm(dir, { recursive: true, force: true }); } };
}
const post = (url: string, body = Buffer.from('audio data'), headers: Record<string, string> = {}, query = '') => fetch(`${url}/api/dictation${query}`, { method: 'POST', headers: { 'Content-Type': 'audio/webm;codecs=opus', ...headers }, body });

test('streams multipart model, language and prompt; returns transcription and private usage facts', async () => {
  process.env.FORJA_DICTATION_TEST_KEY = 'fake-secret';
  let received = '';
  const f = await fixture(async (req, res) => {
    assert.equal(req.url, '/v1/audio/transcriptions');
    assert.match(String(req.headers['content-type']), /^multipart\/form-data; boundary=/);
    assert.equal(req.headers.authorization, 'Bearer fake-secret');
    for await (const chunk of req) received += chunk.toString();
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ text: 'hola mundo', duration: 2.5, language: 'spanish' }));
  }, { model: 'whisper-1' });
  try {
    const response = await post(f.url, Buffer.from('private audio'), { 'X-Audio-Seconds': '3' }, '?language=es&prompt=Nombre%20del%20hilo');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { text: 'hola mundo', seconds: 2.5, language: 'spanish' });
    for (const value of ['name="model"', 'whisper-1', 'name="response_format"', 'verbose_json', 'name="language"', 'es', 'name="prompt"', 'Nombre del hilo', 'name="file"', 'private audio']) assert.ok(received.includes(value), value);
    const health = await (await fetch(`${f.url}/api/health`)).json();
    assert.deepEqual(health.dictation, { configured: true, requests7d: 1, seconds7d: 2.5 });
    const log = join(f.dir, 'dictation.jsonl');
    assert.equal((await stat(log)).mode & 0o777, 0o600);
    const rows = (await readFile(log, 'utf8')).trim().split('\n');
    assert.equal(rows.length, 1);
    const row = JSON.parse(rows[0]);
    assert.deepEqual(Object.keys(row), ['at', 'seconds', 'bytes', 'ms', 'ok', 'status']);
    assert.equal(row.bytes, 13); assert.equal(row.seconds, 2.5); assert.equal(row.ok, true); assert.equal(row.status, 200);
    assert.ok(!rows[0].includes('hola mundo') && !rows[0].includes('private audio'));
  } finally { await f.cleanup(); delete process.env.FORJA_DICTATION_TEST_KEY; }
});

test('rejects cross-origin, unsupported audio, invalid options and declared oversize before uploading', async () => {
  process.env.FORJA_DICTATION_TEST_KEY = 'fake-secret';
  let calls = 0;
  const f = await fixture((_req, res) => { calls++; res.end('{}'); });
  try {
    const cases: [Response, number, string][] = [
      [await post(f.url, undefined, { Origin: 'https://other.example' }), 403, 'forbidden'],
      [await post(f.url, undefined, { 'Content-Type': 'text/plain' }), 415, 'unsupported audio'],
      [await post(f.url, undefined, {}, '?language=not-a-code'), 400, 'invalid language'],
      [await post(f.url, undefined, {}, `?prompt=${'x'.repeat(401)}`), 400, 'invalid prompt'],
    ];
    for (const [response, status, error] of cases) { assert.equal(response.status, status); assert.deepEqual(await response.json(), { error }); }
    const oversized = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(`${f.url}/api/dictation`, { method: 'POST', headers: { 'Content-Type': 'audio/webm', 'Content-Length': '25000001' } }, res => {
        let body = ''; res.on('data', chunk => body += chunk); res.on('end', () => resolve({ status: res.statusCode!, body }));
      }); req.on('error', reject); req.flushHeaders();
    });
    assert.equal(oversized.status, 413); assert.deepEqual(JSON.parse(oversized.body), { error: 'too large' });
    assert.equal(calls, 0);
    assert.equal((await (await fetch(`${f.url}/api/health`)).json()).dictation.requests7d, 5);
  } finally { await f.cleanup(); delete process.env.FORJA_DICTATION_TEST_KEY; }
});

test('stops a chunked upload when it crosses 25 MB', async () => {
  process.env.FORJA_DICTATION_TEST_KEY = 'fake-secret';
  let received = 0;
  const f = await fixture(async (req, res) => { try { for await (const chunk of req) received += chunk.length; } catch { /* aborted upload */ } res.end('{}'); });
  try {
    const chunk = Buffer.alloc(1_000_000);
    const body = Readable.from((async function* () { for (let i = 0; i < 26; i++) yield chunk; })());
    const response = await fetch(`${f.url}/api/dictation`, { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: body as unknown as BodyInit, duplex: 'half' } as RequestInit & { duplex: 'half' });
    assert.equal(response.status, 413); assert.deepEqual(await response.json(), { error: 'too large' });
    assert.ok(received <= 25_010_000, `upstream received ${received} bytes including multipart fields`);
  } finally { await f.cleanup(); delete process.env.FORJA_DICTATION_TEST_KEY; }
});

test('service identity cannot transcribe', async () => {
  process.env.FORJA_DICTATION_TEST_KEY = 'fake-secret';
  let calls = 0;
  const f = await fixture((_req, res) => { calls++; res.end('{}'); });
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey); jwk.kid = 'test';
  f.board.config.auth = { mode: 'cloudflare-access', teamDomain: 'access.example', audience: 'forge', allowServiceTokens: ['dictation-service'] };
  const guarded = createHttp(f.board, createLocalJWKSet({ keys: [jwk] })); await listen(guarded);
  try {
    const token = await new SignJWT({ common_name: 'dictation-service' }).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer('https://access.example').setAudience('forge').setExpirationTime('1h').sign(privateKey);
    const response = await post(address(guarded), undefined, { 'cf-access-jwt-assertion': token });
    assert.equal(response.status, 403); assert.deepEqual(await response.json(), { error: 'forbidden' }); assert.equal(calls, 0);
  } finally { await close(guarded); await f.cleanup(); delete process.env.FORJA_DICTATION_TEST_KEY; }
});

test('key comes from environment, bare file, or selected dotenv variable and is cached', async () => {
  process.env.FORJA_DICTATION_TEST_KEY = 'env-key';
  const seen: string[] = [];
  const f = await fixture(async (req, res) => { seen.push(String(req.headers.authorization)); for await (const _chunk of req) { /* drain */ } res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"text":"ok","duration":1}'); });
  try {
    const keyFile = join(f.dir, 'key.txt'); await writeFile(keyFile, 'file-key\n');
    const dotenv = join(f.dir, 'keys.txt'); await writeFile(dotenv, 'OTHER=wrong\nSELECTED="dotenv-key"\n');
    for (const config of [
      { keyEnv: 'FORJA_DICTATION_TEST_KEY' },
      { keyFile },
      { keyFile: dotenv, keyVar: 'SELECTED' },
    ]) {
      const board = new BoardService({ ...f.config, dictation: { ...f.config.dictation, ...config } }, new Store(join(f.dir, `state-${seen.length}.json`)));
      await board.store.load();
      const server = createHttp(board); await listen(server);
      try {
        assert.equal((await post(address(server))).status, 200);
        if (config.keyFile) { await writeFile(config.keyFile, 'changed-key'); assert.equal((await post(address(server))).status, 200); }
      } finally { await close(server); }
      if (config.keyFile === keyFile) await writeFile(keyFile, 'file-key\n');
    }
    assert.deepEqual(seen, ['Bearer env-key', 'Bearer file-key', 'Bearer file-key', 'Bearer dotenv-key', 'Bearer dotenv-key']);
  } finally { await f.cleanup(); delete process.env.FORJA_DICTATION_TEST_KEY; }
});

test('missing key, upstream failure and timeout return plain errors', async () => {
  delete process.env.FORJA_DICTATION_TEST_KEY;
  let slow = false;
  const f = await fixture(async (req, res) => { for await (const _chunk of req) { /* drain */ } if (slow) return; res.writeHead(500); res.end('failed'); });
  try {
    let response = await post(f.url); assert.equal(response.status, 503); assert.deepEqual(await response.json(), { error: 'dictation not configured' });
    assert.deepEqual((await (await fetch(`${f.url}/api/health`)).json()).dictation, { configured: false, requests7d: 1, seconds7d: 0 });
    const board = new BoardService({ ...f.config, dictation: { ...f.config.dictation, keyEnv: 'FORJA_DICTATION_FAILURE_KEY' } }, new Store(join(f.dir, 'failure-state.json')));
    await board.store.load(); process.env.FORJA_DICTATION_FAILURE_KEY = 'fake-secret';
    const server = createHttp(board); await listen(server);
    try {
      response = await post(address(server)); assert.equal(response.status, 502); assert.deepEqual(await response.json(), { error: 'transcription failed' });
      slow = true;
      const original = global.setTimeout;
      global.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => original(callback, ms === 120_000 ? 30 : ms, ...args)) as typeof setTimeout;
      try { response = await post(address(server)); } finally { global.setTimeout = original; }
      assert.equal(response.status, 504); assert.deepEqual(await response.json(), { error: 'timeout' });
    } finally { await close(server); delete process.env.FORJA_DICTATION_FAILURE_KEY; }
  } finally { await f.cleanup(); }
});

test('an audio-only MP4 (Safari) is forwarded under a name the provider accepts', async () => {
  process.env.FORJA_DICTATION_TEST_KEY = 'fake-secret';
  const names: string[] = [];
  const f = await fixture(async (req, res) => {
    let received = '';
    for await (const chunk of req) received += chunk.toString();
    names.push(/filename="([^"]+)"/.exec(received)?.[1] || '');
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ text: 'ok', duration: 1, language: 'spanish' }));
  });
  try {
    for (const type of ['audio/mp4', 'audio/webm;codecs=opus', 'audio/mpeg', 'audio/ogg;codecs=opus', 'audio/wav']) assert.equal((await post(f.url, Buffer.from('a'), { 'Content-Type': type })).status, 200);
    assert.deepEqual(names, ['dictation.m4a', 'dictation.webm', 'dictation.mp3', 'dictation.ogg', 'dictation.wav']);
  } finally { await f.cleanup(); }
});
