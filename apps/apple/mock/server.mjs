// A stand-in for the device host (contract-devices.md), for running the apps in demo mode. Node, no dependencies.
//   node mock/server.mjs [port]      prints a pairing link with a one-use code; POST /mock/code makes another
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

const port = Number(process.argv[2] || 4790);
const tokens = new Set(process.env.MOCK_TOKEN ? [process.env.MOCK_TOKEN] : []);
const codes = new Set();
const uploads = new Map();
const CHUNK = 4 * 1024 ** 2;
const base32 = (bytes) => [...bytes].map((b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[b & 31]).join('');
const link = () => { const code = base32(randomBytes(26)); codes.add(code); return `forge://pair?host=localhost:${port}&code=${code}`; };
const card = (id, name, work, extra = {}) => ({ id, kind: 'session', name, title: id, board: 'forge', work, asleep: false, canWake: false, activityAt: new Date().toISOString(), ...extra });
const state = {
  cards: [card('prog-app', 'Native app', 'Building the Mac and iPhone shells'), card('prog-devices', 'Devices and pairing', 'QR pairing and push'), card('prog-docs', 'Documentation', '', { asleep: true, canWake: true })],
  inbox: [
    { id: 'i1', cardId: 'prog-app', title: 'Native app', priority: 'decision', line: 'Ship the first TestFlight build?', questions: [{ id: 'q1' }] },
    { id: 'i2', cardId: 'prog-devices', title: 'Devices and pairing', priority: 'decision', line: 'Ready for review', questions: [] },
  ],
};
const page = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Forge</title>
<style>:root{color-scheme:light dark}body{font:15px -apple-system,sans-serif;margin:0;padding:calc(20px + env(safe-area-inset-top)) 20px}a{display:block;padding:12px 0;border-bottom:1px solid #8883;color:inherit;text-decoration:none}h1{font-size:22px}</style>
<h1 id="t">Forge (mock)</h1><div id="l"></div><script>
const cards=${JSON.stringify(state.cards)};l.innerHTML=cards.map(c=>'<a href="#/card/'+c.id+'">'+c.name+'</a>').join('');
const tell=()=>{const id=(location.hash.match(/^#\\/card\\/(.+)/)||[])[1]||null;const c=cards.find(c=>c.id===id);t.textContent=c?c.name:'Forge (mock)';
window.webkit?.messageHandlers?.forge?.postMessage({type:'thread',id,title:c?.name});};addEventListener('hashchange',tell);tell();
window.webkit?.messageHandlers?.forge?.postMessage({type:'needs',count:2});</script>`;

const read = (req) => new Promise((done) => { const parts = []; req.on('data', (d) => parts.push(d)); req.on('end', () => done(Buffer.concat(parts))); });
createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  const body = await read(req);
  const json = (status, value, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
  const input = () => JSON.parse(body.toString() || '{}');
  console.log(req.method, url.pathname, req.headers['content-type'] === 'application/json' ? body.toString().replace(/"(code|apnsToken)":"[^"]*"/g, '"$1":"…"') : `${body.length} bytes`);
  if (url.pathname === '/mock/code') return json(200, { url: link() });
  if (url.pathname === '/api/devices/claim' && req.method === 'POST') {
    if (!codes.delete(input().code)) return json(404, { error: 'invalid code' });
    const token = randomBytes(32).toString('base64url');
    tokens.add(token);
    return json(200, { deviceId: 'mock-device' }, { 'Set-Cookie': `forge_device=${token}; Path=/; Max-Age=34560000; HttpOnly; SameSite=Lax` });
  }
  const token = /(?:^|;\s*)forge_device=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  if (!token || !tokens.has(token)) { res.writeHead(401); return res.end(); }
  if (req.method !== 'GET' && req.headers.origin !== `http://localhost:${port}`) return json(403, { error: 'forbidden' });
  if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(page); }
  if (url.pathname === '/api/state') return json(200, state);
  if (url.pathname === '/api/devices/me/apns') return json(200, { ok: true });
  if (/^\/api\/devices\/[^/]+$/.test(url.pathname) && req.method === 'DELETE') { tokens.delete(token); res.writeHead(204); return res.end(); }
  const m = /^\/api\/cards\/([^/]+)\/(wake|send|uploads)(?:\/([^/]+))?(\/finish)?$/.exec(url.pathname);
  if (!m) return json(404, { error: 'not found' });
  if (m[2] === 'wake' || m[2] === 'send') return json(200, { ok: true });
  if (req.method === 'POST' && !m[3]) { const id = randomBytes(8).toString('hex'); uploads.set(id, { ...input(), got: 0 }); return json(201, { uploadId: id, chunkSize: CHUNK }); }
  const up = uploads.get(m[3]);
  if (req.method === 'DELETE') { uploads.delete(m[3]); res.writeHead(204); return res.end(); }
  if (!up) return json(404, { error: 'upload not found' });
  if (req.method === 'PUT') { up.got += body.length; return json(200, { ok: true }); }
  if (up.got !== up.size) return json(409, { error: 'missing chunks' });
  return json(200, { path: `/mock/${up.name}`, uploadId: m[3], composed: false });
}).listen(port, '127.0.0.1', () => console.log(link()));
