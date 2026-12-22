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
/** The log's rows once there are `count`: a line is written just after its answer went out. */
async function logged(file: string, count: number) {
  const read = async () => (await readFile(file, 'utf8').catch(() => '')).split('\n').slice(0, -1).map(line => JSON.parse(line));
  let rows = await read();
  for (const end = Date.now() + 5000; rows.length < count && Date.now() < end;) { await new Promise(resolve => setTimeout(resolve, 10)); rows = await read(); }
  return rows;
}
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
    const log = join(f.dir, 'dictation.jsonl'); await logged(log, 1);
    assert.equal((await stat(log)).mode & 0o777, 0o600);
    const rows = (await readFile(log, 'utf8')).trim().split('\n');
    assert.equal(rows.length, 1);
    const row = JSON.parse(rows[0]);
    // the facts that tell silence from lost words ride along; never the text, the prompt or the audio
    assert.deepEqual(Object.keys(row), ['at', 'seconds', 'bytes', 'ms', 'ok', 'status', 'textLength', 'language', 'mime', 'client', 'peakDb', 'clientPeakDb', 'rangeDb', 'noSpeech', 'dropped']);
    assert.equal(row.textLength, 10); assert.equal(row.language, 'spanish'); assert.equal(row.mime, 'audio/webm'); assert.equal(row.peakDb, null);
    assert.ok(!rows[0].includes('Nombre del hilo'));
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

const wav = (samples: number[]) => {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(v, i * 2));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii'); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8, 'ascii'); head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(16000, 24); head.writeUInt32LE(32000, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36, 'ascii'); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
};

test('the log says how loud a WAV was, which client sent it and how much text came back', async () => {
  process.env.FORJA_DICTATION_TEST_KEY = 'fake-secret';
  const replies = ['', 'hola'];
  const f = await fixture(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ text: replies.shift(), duration: 1, language: 'spanish' }));
  });
  try {
    const silent = await post(f.url, wav(new Array(4000).fill(0)), { 'Content-Type': 'audio/wav', 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) ForgeApp/1.0', 'X-Audio-Peak-Db': '-200' });
    assert.equal(silent.status, 200);
    assert.deepEqual(await silent.json(), { text: '', seconds: 1, language: 'spanish' });
    const loud = await post(f.url, wav([0, 16384, -16384, 8, 0]), { 'Content-Type': 'audio/wav', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'X-Audio-Peak-Db': '-6.1' });
    assert.equal(loud.status, 200);
    const rows = await logged(join(f.dir, 'dictation.jsonl'), 2);
    assert.deepEqual(rows.map(row => [row.client, row.mime, row.textLength, row.peakDb, row.clientPeakDb]), [
      ['forge-mac', 'audio/wav', 0, -200, -200],
      ['chrome', 'audio/wav', 4, -6, -6.1],
    ]);
  } finally { await f.cleanup(); delete process.env.FORJA_DICTATION_TEST_KEY; }
});

test('a WAV peak is measured across chunk boundaries that split a sample', async () => {
  process.env.FORJA_DICTATION_TEST_KEY = 'fake-secret';
  const f = await fixture(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ text: 'x', duration: 1 }));
  });
  try {
    const body = wav([1, 2, -32768, 3]);
    // 45 bytes, then the rest: the loud sample straddles the two pieces
    const stream = Readable.from((async function* () { yield body.subarray(0, 45); yield body.subarray(45, 49); yield body.subarray(49); })());
    const response = await new Promise<number>((resolve, reject) => {
      const u = new URL(`${f.url}/api/dictation`);
      const r = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'audio/wav' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode || 0)); });
      r.on('error', reject); stream.pipe(r);
    });
    assert.equal(response, 200);
    const [row] = await logged(join(f.dir, 'dictation.jsonl'), 1);
    assert.equal(row.peakDb, 0);
  } finally { await f.cleanup(); delete process.env.FORJA_DICTATION_TEST_KEY; }
});

test('a sentence invented for steady noise is dropped; quiet speech and a scored-low real word are kept', async () => {
  process.env.FORJA_DICTATION_TEST_KEY = 'fake-secret';
  // one second at 16 kHz: a steady hiss, and the same hiss with a louder burst in the middle
  const hiss = Array.from({ length: 16000 }, (_, i) => ((i * 7919) % 41) - 20);
  const word = hiss.map((v, i) => i > 6000 && i < 10000 ? v + Math.round(400 * Math.sin(i / 5)) : v);
  const replies = [0.8, 0.72, 0.01].map(score => ({ text: 'Thanks for watching', duration: 1, language: 'english', segments: [{ no_speech_prob: score }] }));
  const f = await fixture(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(replies.shift()));
  });
  try {
    const texts: string[] = [];
    for (const samples of [hiss, word, hiss]) texts.push((await (await post(f.url, wav(samples), { 'Content-Type': 'audio/wav' })).json()).text);
    assert.deepEqual(texts, ['', 'Thanks for watching', 'Thanks for watching']);
    const rows = await logged(join(f.dir, 'dictation.jsonl'), 3);
    assert.deepEqual(rows.map(row => [row.dropped, row.noSpeech, row.textLength]), [[true, 0.8, 0], [false, 0.72, 19], [false, 0.01, 19]]);
    assert.ok(rows[0].rangeDb < 5 && rows[1].rangeDb > 9, `the level range tells them apart: ${rows.map(row => row.rangeDb)}`);
  } finally { await f.cleanup(); delete process.env.FORJA_DICTATION_TEST_KEY; }
});
