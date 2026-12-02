import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const WebSocket = require('../server/node_modules/ws');

const base = process.env.FORJA_URL?.replace(/\/$/, '');
const clientId = process.env.CF_ACCESS_CLIENT_ID;
const clientSecret = process.env.CF_ACCESS_CLIENT_SECRET;
if (!base || !clientId || !clientSecret) { console.error('Required: FORJA_URL, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET'); process.exit(1); }
const auth = { 'CF-Access-Client-Id': clientId, 'CF-Access-Client-Secret': clientSecret };
if (process.env.FORJA_VERIFY_JWT) auth['Cf-Access-Jwt-Assertion'] = process.env.FORJA_VERIFY_JWT;
const rows = [];
async function check(label, fn) {
  try { await fn(); rows.push([label, 'PASS']); }
  catch (error) { rows.push([label, `FAIL: ${error instanceof Error ? error.message : String(error)}`]); }
}
function expect(condition, message) { if (!condition) throw new Error(message); }
async function request(path, options = {}) { return fetch(base + path, { signal: AbortSignal.timeout(10000), ...options }); }
function socket(card, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + `/ws/term?card=${encodeURIComponent(card)}`, { headers: { Origin: base, ...headers }, handshakeTimeout: 10000 });
    const frames = { size: false, bytes: false };
    const timeout = setTimeout(() => { ws.terminate(); reject(new Error('terminal frame timeout')); }, 10000);
    ws.on('message', (data, binary) => {
      if (binary) frames.bytes = true;
      else { try { const value = JSON.parse(data.toString()); if (value.type === 'size' && value.cols > 0 && value.rows > 0) frames.size = true; } catch {} }
      if (frames.size && frames.bytes) { clearTimeout(timeout); ws.close(); resolve(frames); }
    });
    ws.on('unexpected-response', (_req, response) => {
      clearTimeout(timeout);
      let body = '';
      response.on('data', chunk => { body += chunk.toString().slice(0, 10000); });
      response.on('end', () => reject(new Error(`WS HTTP ${response.statusCode}${body.includes('"boards"') || body.includes('"cards"') ? ' board data exposed' : ''}`)));
    });
    ws.on('error', error => { clearTimeout(timeout); reject(new Error(error.message.replace(/\?.*/, ''))); });
  });
}

for (const path of ['/', '/api/state', '/api/events']) await check(`unauth ${path}`, async () => {
  const response = await request(path, { redirect: 'manual' });
  const location = response.headers.get('location');
  const foreignRedirect = response.status >= 300 && response.status < 400 && location && new URL(location, response.url).origin !== new URL(base).origin;
  const foreignHost = new URL(response.url).host !== new URL(base).host;
  const body = response.status === 200 || response.status === 401 || response.status === 403 ? (await response.text()).slice(0, 10000) : '';
  const exposed = body.includes('"boards"') || body.includes('"cards"');
  expect(!exposed && ([401, 403].includes(response.status) || foreignRedirect || response.status === 200 && foreignHost), `HTTP ${response.status} or board data exposed`);
});
await check('unauth WS', async () => {
  try { await socket('missing'); throw new Error('WS upgraded'); }
  catch (error) { expect(/WS HTTP (?!101)\d+/.test(String(error)) && !String(error).includes('board data exposed'), String(error)); }
});

let state;
await check('auth state and headers', async () => {
  const response = await request('/api/state', { headers: auth });
  expect(response.status === 200, `HTTP ${response.status}`);
  for (const name of ['content-security-policy', 'x-frame-options', 'referrer-policy', 'x-content-type-options']) expect(response.headers.has(name), `missing ${name}`);
  state = await response.json(); expect(Array.isArray(state.boards) && state.boards.length > 0 && Array.isArray(state.cards), 'invalid board state');
});
await check('auth options', async () => { const r = await request('/api/options', { headers: auth }); const body = r.status === 200 ? await r.json() : null; expect(Array.isArray(body?.agents) && body.agents.length > 0 && Array.isArray(body.transports), `HTTP ${r.status}`); });
await check('auth push key', async () => { const r = await request('/api/push/key', { headers: auth }); expect(r.status === 200 && /^[A-Za-z0-9_-]+$/.test((await r.json()).publicKey), `HTTP ${r.status}`); });
await check('auth SSE state', async () => {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const r = await request('/api/events', { headers: auth, signal: controller.signal });
    expect(r.status === 200 && r.headers.get('content-type')?.includes('text/event-stream'), `HTTP ${r.status}`);
    const reader = r.body.getReader(); let text = '';
    while (!text.includes('\n\n')) { const chunk = await reader.read(); expect(!chunk.done, 'SSE closed'); text += new TextDecoder().decode(chunk.value); }
    expect(text.includes('event: state') && text.includes('"boards"'), 'missing state event');
    await reader.cancel();
  } finally { clearTimeout(timer); controller.abort(); }
});
await check('auth WS terminal', async () => {
  const card = state?.cards.find(item => item.kind === 'session' && item.session);
  expect(card, 'no live session card');
  await socket(card.id, auth);
});
await check('foreign Origin CSRF', async () => {
  const r = await request('/api/cards', { method: 'POST', headers: { ...auth, Origin: 'https://foreign.invalid', 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'must-not-create' }) });
  expect(r.status === 403, `HTTP ${r.status}`);
});
if (process.env.FORJA_VERIFY_WRITE === '1') {
  let id;
  try {
    await check('write create note', async () => {
      const r = await request('/api/cards', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: `verify-${Date.now()}` }) });
      expect(r.status === 201, `HTTP ${r.status}`); id = (await r.json()).id; expect(id, 'missing id');
    });
    if (id) await check('write move note', async () => {
      const r = await request(`/api/cards/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ column: 1 }) });
      expect(r.status === 200 && (await r.json()).column === 1, `HTTP ${r.status}`);
    });
  } finally {
    if (id) await check('write delete and confirm', async () => {
      const r = await request(`/api/cards/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { ...auth, 'Content-Type': 'application/json' } });
      expect(r.status === 204, `HTTP ${r.status}`);
      const after = await (await request('/api/state', { headers: auth })).json();
      expect(!after.cards.some(item => item.id === id), 'note remains in state');
    });
  }
}
if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: rows.every(([, result]) => result === 'PASS'), checks: rows.map(([check, result]) => ({ check, result })) }));
else { console.log('CHECK | RESULT'); for (const row of rows) console.log(row.join(' | ')); }
// Exit explicitly: through a proxy the aborted event stream can keep the connection (and the process) alive for minutes.
process.exit(rows.some(([, result]) => result !== 'PASS') ? 1 : 0);
