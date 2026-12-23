import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, request as httpRequest } from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdir, writeFile, chmod, readFile, rm, readdir, cp, symlink, appendFile, readlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';
import pty from '../server/node_modules/node-pty/lib/index.js';
import WebSocket from '../server/node_modules/ws/wrapper.mjs';
import { byLang, L, LANG, lit, tr } from '../web/i18n-test.mjs';

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '..');
const dir = join(import.meta.dirname, '.tmp', `run-${process.pid}`);
const verify = join(import.meta.dirname, 'verify');
const socket = `forja-it7-${process.pid}`;
// iteration 7: the sessions the run starts before the server, and the sentences the fake agent says
const PROGRAMS = ['prog-alpha', 'prog-wide', 'prog-narrow', 'prog-quiet', 'prog-work', 'prog-sleep'];
const SLEEP_SAID = 'Dejé listo el borrador de la compilación.';
const WORK_SAID = 'Listo: dejé el reporte de pruebas en borrador. Falta revisar los totales.';
const NOTE_TITLE = 'Revisar el cálculo de resultado';
const NOTE_WORK = 'En la compilación 123 el resultado sale doble.';
// What the web writes before a card's line (web/src/messages.ts `why`), per iteration-7 `why`.
// Iteration 8: eight fixed words everywhere (a failed routine "Se detuvo", a finished one "Terminó").
const PREFIX = { question: tr('Te pregunta'), replied: tr('Te contestó'), finished: tr('Terminó'), stopped: tr('Se detuvo'), closed: tr('Se cerró'), customer: byLang('Cliente esperando · hace', 'Customer waiting · '), failed: tr('Se detuvo'), missed: tr('No corrió hoy'), done: tr('Terminó'), note: tr('Nueva nota') };
// iteration 8: what the fake agents say back, and the note given to a session
const REPLY = 'Nadie lo usa desde agosto; lo quito cuando me digas.';
const ALPHA_SAID = 'Dejé el cálculo listo para revisar.';
const GIVE_TITLE = 'Revisar avisos de compilación';
const GIVE_WORK = 'Dos avisos salieron sin enlace al registro.';
// a decision page a session stores with its question (forge ask --page): it runs sandboxed, so its own button answers
// by postMessage to the board, which posts the answer and replies; #probe tries the API from inside the frame
const DECISION_HTML = '<!doctype html><meta charset="utf-8"><title>Decidir</title><h1>Seis revisiones</h1><button id="send">Enviar</button> <button id="probe">Probar API</button><p id="ok" hidden>Listo</p><p id="api"></p><script>addEventListener("message",e=>{if(e.source!==parent||!e.data||e.data.type!=="forja-page-answered")return;document.body.dataset.reply=JSON.stringify(e.data);if(e.data.ok)document.getElementById("ok").hidden=false;});document.getElementById("send").onclick=()=>parent.postMessage({type:"forja-page-answer",text:"Sí a los seis"},"*");document.getElementById("probe").onclick=async()=>{let out;try{const r=await fetch("/api/state");out=r.ok?"read":"refused "+r.status;}catch(e){out="refused";}document.getElementById("api").textContent=out;};</script>';
const PAGE_SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals allow-downloads';
const base = 'http://127.0.0.1:4790';
// protocol workers run as plain detached children here, never as systemd units of the host; the dictation route talks
// to the fake transcription service on 4791 with a dummy key
const env = { ...process.env, FORJA_TMUX_SOCKET: socket, FORJA_ALLOW_NO_AUTH: '1', FORJA_PROTOCOL_NO_SYSTEMD: '1', FORJA_E2E_DICTATION_KEY: 'e2e-dummy-key' };
delete env.TMUX; delete env.TMUX_PANE;
const rows = [];
const pages = [];
const failures = [];
const cspViolations = [];
const deliberate = { conflict: false, restart: false, unauthorized: false, sandbox: false, provisionalGap: false, preflightGap: false, wakeFailed: false, startRefused: false };
// the asleep thread's opening wake, held and then failed on purpose (the two Asleep steps)
let napOpenWakes = 0;
const dictationUpstream = [];
let server;
let fake;
let browser;
let leftWorkers = 0;
let tmpConfig;
let runNumber = 0;
let desktopContext;
let phoneContext;
let desktopPage;
let phonePage;
let authMode = false;

function safe(name) { return name.replace(/[^a-z0-9-]+/gi, '-').toLowerCase(); }
async function cmd(file, args, opts = {}) { return exec(file, args, { env, timeout: 30000, ...opts }); }
async function tmux(...args) { return (await cmd('tmux', ['-L', socket, ...args])).stdout.trim(); }
async function capture(name) { return tmux('capture-pane', '-p', '-t', name); }
// joined: a long line the pane wrapped comes back as one line
async function captureJoined(name) { return tmux('capture-pane', '-p', '-J', '-S', '-200', '-t', name); }
const state = async () => (await api('/api/state')).data;
const cardOf = async (id) => (await state()).cards.find(c => c.id === id);
// notes are not in State.cards (iteration 11): the server's own store says what became of one
const stored = async (id) => JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).cards[id];
const storedNotes = async () => Object.values(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).cards).filter(c => c.kind === 'note');
const uploadsDir = () => join(dir, 'uploads', new Date().toISOString().slice(0, 10).replace(/-/g, ''));
async function uploads() { return existsSync(uploadsDir()) ? (await readdir(uploadsDir())).map(name => join(uploadsDir(), name)) : []; }
const minutesAgo = (n) => new Date(Date.now() - n * 60000).toISOString();
function assertCustomerWaitingAge(text, since, suffix = '') {
  // The browser refreshes its board clock separately from this assertion. Check the exact age in a 30 s observation
  // window, including the minute-to-hour boundary reached by a long serial browser run.
  const expected = [-30000, 0, 30000].map(delta => {
    const seconds = Math.max(0, (Date.now() + delta - Date.parse(since)) / 1000);
    const age = seconds < 3600 ? byLang(`hace ${Math.floor(seconds / 60)} min`, `${Math.floor(seconds / 60)}m ago`) : byLang(`hace ${Math.floor(seconds / 3600)} h`, `${Math.floor(seconds / 3600)}h ago`);
    return byLang(`Cliente esperando · ${age}`, `Customer waiting · ${age}`) + suffix;
  });
  assert.ok(expected.includes(text), `Customer wait age ${JSON.stringify(text)} must equal one of ${JSON.stringify(expected)}`);
}
async function until(fn, ms = 10000) { const stop = Date.now() + ms; let error; while (Date.now() < stop) { try { const value = await fn(); if (value) return value; } catch (e) { error = e; } await new Promise(r => setTimeout(r, 100)); } throw error || new Error('Timed out'); }
async function api(path, method = 'GET', body, cookie) {
  const response = await fetch(base + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { Cookie: `CF_Authorization=${cookie}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, data: response.status === 204 ? null : await response.json() };
}
async function upgradeStatus(cookie) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(base + '/ws/term?card=prog-alpha', { headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: base, 'Sec-WebSocket-Key': randomBytes(16).toString('base64'), 'Sec-WebSocket-Version': '13', ...(cookie ? { Cookie: `CF_Authorization=${cookie}` } : {}) } });
    request.on('response', response => { response.resume(); resolve(response.statusCode); });
    request.on('upgrade', (_response, socket) => { socket.destroy(); resolve(101); });
    request.on('error', reject); request.end();
  });
}
async function snap(page, label) { const name = `${String(++runNumber).padStart(3, '0')}-${page._forjaMode}-${safe(label)}.png`; await page.screenshot({ path: join(verify, name), fullPage: false }); return name; }
/**
 * Round 4: the terminal always fits the screen that shows it, so a page that only watches a pane (a screenshot
 * mirror, a step that measures what another client does to the window) gets the pane through a socket of its own
 * that asks for no size, and its own resize and claim frames go nowhere. The route lasts as long as the page
 * (`unrouteAll` does not remove a WebSocket route), so only a page opened for watching gets it.
 */
async function observeTerminal(page) {
  await page.routeWebSocket(/\/ws\/term/, route => {
    const url = new URL(route.url());
    for (const key of ['fit', 'cols', 'rows']) url.searchParams.delete(key);
    const upstream = new WebSocket(url.toString().replace(/^http/, 'ws'), { headers: { Origin: base } });
    upstream.on('message', (data, binary) => { try { route.send(binary ? data : data.toString()); } catch { /* the page went away */ } });
    upstream.on('close', () => { try { route.close(); } catch { /* already closed */ } });
    upstream.on('error', () => { try { route.close(); } catch { /* already closed */ } });
    route.onMessage(message => {
      // input still reaches the pane (tmux waits for the terminal's replies); a size or a claim never does
      let frame = null; try { frame = typeof message === 'string' ? JSON.parse(message) : null; } catch { /* binary input */ }
      if (frame && (frame.type === 'resize' || frame.type === 'claim')) return;
      if (upstream.readyState === WebSocket.OPEN) upstream.send(message);
    });
    route.onClose(() => upstream.close());
    // a page that closes does not always close its routed sockets: the pane's client goes with the page
    page.once('close', () => upstream.close());
  });
}
async function pairScreenshot(page, label) {
  if (page._forjaMode === 'phone') assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'phone page overflow');
  const own = await snap(page, label);
  if (!desktopContext || !phoneContext) return own;
  if (authMode) {
    const other = page === desktopPage ? phonePage : desktopPage;
    return `${own}, ${await snap(other, label)}`;
  }
  const mode = page.context() === desktopContext ? 'phone' : 'desktop';
  const context = mode === 'phone' ? phoneContext : desktopContext;
  const mirror = await context.newPage();
  // Opening a sleeping thread wakes it (the owner 2026-11-19); the mirror only looks, so its wake is refused here
  // (409, said in its screenshot) and the session stays as the step left it
  mirror._forjaMirror = true;
  await mirror.route('**/api/cards/*/wake', route => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'session running' }) }));
  monitor(mirror, mode);
  try {
    // A screenshot mirror only observes the card: it must not resize the shared tmux window while the primary page is
    // being tested.
    await observeTerminal(mirror);
    await mirror.goto(page.url());
    await mirror.locator('.app').waitFor();
    await until(async () => (await mirror.locator('[aria-busy="true"]').count()) === 0, 10000);
    // a Claude session's thread opens on Conversación in a browser that never chose its Terminal tab (the mirror's
    // context); Para ti shows no terminal of its own
    if (await page.locator('.xterm-screen').count() && !(await page.locator('.thead .tabs').count()) && !/#\/inbox/.test(page.url())) await until(async () => {
      const row = mirror.locator('.xterm-rows > div:last-child');
      if (!(await row.count())) return (await mirror.getByText(tr('La sesión terminó')).count()) > 0;
      return (await row.innerText()).trim().length > 0;
    }, 5000);
    if (mode === 'phone') assert.ok(await mirror.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'phone mirror overflow');
    return `${own}, ${await snap(mirror, label)}`;
  } finally { await mirror.close(); }
}
async function step(label, page, fn) {
  try { await fn(); const screenshot = page ? await pairScreenshot(page, label) : ''; rows.push({ label, verdict: 'PASS', screenshot }); }
  catch (error) { rows.push({ label, verdict: 'FAIL', screenshot: page ? await snap(page, `${label}-fail`).catch(() => '') : '' }); throw new Error(`${label}: ${error.stack || error}`); }
}
function monitor(page, mode) {
  page._forjaMode = mode;
  const errors = [];
  // sandbox: a stored page's own call to /api/state is refused by CORS (opaque origin), on purpose
  // restart: a request in flight when the run stops the server on purpose gets a refused, cut or empty response
  const record = value => errors.push({ value, allowed: deliberate.sandbox && /\/api\/state|ERR_FAILED/.test(value) || deliberate.conflict && value.includes('409') || deliberate.restart && /ERR_CONNECTION_REFUSED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_EMPTY_RESPONSE|WebSocket connection/.test(value) || deliberate.unauthorized && value.includes('401')
    // a server without PATCH {provisional} (a known server gap, said in the run) refuses the new sessions' first words
    || deliberate.provisionalGap && /\/api\/cards\/prog-(new-task-e2e(-\d+)?|cuenta-del-uno-veinte)\)$/.test(value) && /\b(400|500)\b/.test(value)
    // a server without the switch preflight (a known server gap, said in the run): asked once, 404, then the plain confirm
    || deliberate.preflightGap && /\/switch\/preflight\?/.test(value) && /\b404\b/.test(value)
    // an opened thread whose start is made to fail (502) on purpose, to show why with Despertar
    || deliberate.wakeFailed && /\b502\b/.test(value) && /\/wake\b/.test(value)
    // a new chat's start (502) or upload (507) refused on purpose, to show the text and the files come back
    || deliberate.startRefused && /\b(502|507)\b/.test(value)
    // a screenshot mirror's own opening wake, refused on purpose (pairScreenshot)
    || !!page._forjaMirror && /\b409\b/.test(value) && /\/wake\b/.test(value) });
  page.on('pageerror', e => record(`page: ${e.message}`));
  page.on('console', e => { if (/Content Security Policy|violates the following Content Security Policy directive/i.test(e.text())) cspViolations.push(e.text()); if (e.type() === 'error') record(`console: ${e.text()} (${e.location().url})`); });
  page.on('requestfailed', r => { if (!r.failure()?.errorText?.includes('ERR_ABORTED')) record(`request: ${r.url()} ${r.failure()?.errorText}`); });
  page._forjaErrors = errors;
  pages.push(page);
}
async function openPage(context, mode, hash = '#/b/programas') { const page = await context.newPage(); monitor(page, mode); await page.goto(base + '/' + hash); return page; }
function jwt(privateKey, email, commonName) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'local' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: 'https://local.test', aud: 'forja-test', ...(email ? { email } : {}), ...(commonName ? { common_name: commonName } : {}), iat: Math.floor(Date.now()/1000), exp: Math.floor(Date.now()/1000)+3600 })).toString('base64url');
  return `${header}.${payload}.${sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')}`;
}
async function startServer(auth = false, patch = {}) {
  const config = { ...JSON.parse(await readFile(tmpConfig, 'utf8')), ...patch };
  config.auth = auth ? { mode: 'cloudflare-access', teamDomain: 'local.test', audience: 'forja-test', allowEmails: ['owner@example.test'], allowServiceTokens: ['local-service-client'], certsUrl: 'http://127.0.0.1:4791/certs' } : { mode: 'none' };
  config.push = { vapidFile: join(dir, 'vapid.json') };
  await writeFile(tmpConfig, JSON.stringify(config));
  const output = [];
  server = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: join(root, 'server'), env: { ...env, FORJA_CONFIG: tmpConfig, FORJA_STATE: join(dir, 'state.json'), FORJA_AGENT_SOCKET: join(dir, 'agent.sock') }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', chunk => output.push(chunk.toString()));
  server.stderr.on('data', chunk => output.push(chunk.toString()));
  await until(async () => { if (server.exitCode !== null || server.signalCode !== null) throw new Error(output.join('')); try { return (await fetch(base + '/api/state')).status === (auth ? 401 : 200); } catch { return false; } }, 15000);
}
async function stopServer() { if (!server || server.exitCode !== null || server.signalCode !== null) return; const child = server; child.kill('SIGTERM'); await until(() => child.exitCode !== null || child.signalCode !== null, 5000); server = null; }
const cliPanes = new Map();
const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
async function cli(session, ...args) {
  const result = await cliRun(session, ...args);
  if (result.code !== 0) throw new Error(`forge CLI exited ${result.code}: ${result.stdout}`);
  return result;
}
// A line submitted to the fake agent in a session (WORK, STOP <text>, SAY <text>, or anything it echoes).
async function say(session, text) { await tmux('send-keys', '-t', session, '-l', text); await tmux('send-keys', '-t', session, 'Enter'); }
const openCount = (s, id) => s.cards.filter(c => c.board === id && s.boards.find(b => b.id === id).groups[c.column] !== 'archived' && !c.closedAt).length;
// Forge (iteración 15, web/src/format.ts statusOf): the one glyph a row shows, from the server's facts. An archived
// thread only shows its time.
// (the 10 points, 9: the ring only in a turn, from the card's `activity` when the server sends it; a clock while it only
// waits on its own background job)
const glyphOf = (s, c) => {
  const board = s.boards.find(b => b.id === c.board);
  if (board?.groups[c.column] === 'archived' || c.closedAt) return 'rest';
  if ([...(c.questions ?? []), ...(c.waiting ?? [])].some(q => !q.answerPending)) return 'ask';
  if (c.activity ? c.activity.state === 'turn' : c.turn === 'working') return 'work';
  if (c.activity?.state === 'background' && c.activity.job?.alive !== false) return 'wait';
  return c.dot ? 'done' : c.asleep ? 'sleep' : 'rest';
};
const RANK = { work: 0, done: 1, wait: 1.5, ask: 2, sleep: 3, rest: 3 };
// a folder's live rows in Forge's order: what works (oldest start first), finished unread, needs the owner, then the
// rest by when their turn started, newest first (at least 5 resting rows, up to 12 rows in all)
function expectedRows(s, boardId) {
  const at = iso => (iso ? Date.parse(iso) || 0 : 0);
  const turnAt = c => at(c.since ?? c.customer?.lastAt ?? c.activityAt);
  const archived = c => s.boards.find(b => b.id === c.board)?.groups[c.column] === 'archived' || !!c.closedAt;
  const live = s.cards.filter(c => c.kind !== 'note' && c.board === boardId && !c.pinned && !archived(c));
  const g = c => glyphOf(s, c);
  live.sort((a, b) => RANK[g(a)] - RANK[g(b)] || (g(a) === 'work' ? at(a.workingSince ?? a.since) - at(b.workingSince ?? b.since) : turnAt(b) - turnAt(a)) || a.id.localeCompare(b.id));
  const active = live.filter(c => RANK[g(c)] < 3);
  const rest = live.filter(c => RANK[g(c)] >= 3);
  return [...active, ...rest.slice(0, Math.max(5, 12 - active.length))].map(c => c.id);
}
// Every row on screen carries the one glyph the server's facts give it: the spinner, the ? ring, the blue dot, the
// moon, or its time at rest.
async function expectSignals(page) {
  await until(async () => {
    const s = await state();
    const dom = await page.evaluate(() => [...document.querySelectorAll('.side .row[data-id]')].map(r => [r.dataset.id, r.dataset.status, !!r.querySelector('.g .fspin'), !!r.querySelector('.g .fq'), !!r.querySelector('.g .fdot'), !!r.querySelector('.g .fmoon'), !!r.querySelector('.ago'), !!r.querySelector('.g .fclock')]));
    for (const [id, status, spin, ask, dot, moon, ago, clock] of dom) {
      const want = glyphOf(s, s.cards.find(c => c.id === id));
      if (status !== want || spin !== (want === 'work') || ask !== (want === 'ask') || dot !== (want === 'done') || moon !== (want === 'sleep') || ago !== (want === 'rest') || clock !== (want === 'wait')) throw new Error(`${id} shows ${status} (spin ${spin}, ring ${ask}, dot ${dot}, moon ${moon}, time ${ago}, clock ${clock}); the server says ${want}`);
    }
    return dom.length > 0;
  }, 12000);
}
async function seenOpen(page, id) {
  // the web posts seen when a card opens; a card already open is not opened again
  if (page.url().endsWith(`#/card/${id}`)) { await page.goto(base + '/#/inbox'); await page.locator('.ptv').waitFor(); }
  const seen = page.waitForResponse(r => r.url().endsWith(`/api/cards/${id}/seen`) && r.request().method() === 'POST');
  await page.goto(base + `/#/card/${id}`);
  assert.equal((await seen).status(), 200);
}
async function cliRun(session, ...args) {
  const owner = session || 'aux-shell';
  let pane = cliPanes.get(owner);
  if (!pane) {
    pane = session ? await tmux('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', `${owner}:`, '-n', 'forja-cli', '-c', dir, 'exec sh') : await tmux('display-message', '-p', '-t', 'aux-shell', '#{pane_id}');
    cliPanes.set(owner, pane);
    await tmux('send-keys', '-t', pane, 'stty -echo', 'Enter');
  }
  const marker = `FORJA_CLI_${randomBytes(6).toString('hex')}`;
  const command = `printf '\\n${marker}_BEGIN\\n'; FORJA_AGENT_SOCKET=${shellQuote(join(dir, 'agent.sock'))} ${shellQuote(join(root, 'cli', 'forja'))} ${args.map(shellQuote).join(' ')}; rc=$?; printf '\\n${marker}_END:%s\\n' "$rc"`;
  await tmux('send-keys', '-t', pane, '-l', command);
  await tmux('send-keys', '-t', pane, 'Enter');
  let output = '';
  // `forge note add` starts the note's session before it answers (up to the server's 30 s readiness wait)
  await until(async () => { output = await tmux('capture-pane', '-p', '-J', '-S', '-200', '-t', pane); return output.includes(`${marker}_END:`); }, 40000);
  const start = output.lastIndexOf(`${marker}_BEGIN`) + `${marker}_BEGIN`.length;
  const end = output.lastIndexOf(`${marker}_END:`);
  const code = Number(output.slice(end + `${marker}_END:`.length).split(/\s/)[0]);
  return { code, stdout: output.slice(start, end).trim(), stderr: '' };
}
async function setUp() {
  await mkdir(join(dir, 'bin'), { recursive: true }); await mkdir(verify, { recursive: true });
  // only this run's own screenshots: e2e/verify/it6 belongs to it6-ui.mjs
  for (const name of await readdir(verify)) if (/^\d{3}-.*\.png$/.test(name)) await rm(join(verify, name));
  await rm(join(verify, 'live'), { recursive: true, force: true });
  const agent = join(dir, 'bin', 'fakeagent');
  const fakeSystemctl = join(dir, 'bin', 'systemctl');
  const fakeCodex = join(dir, 'bin', 'codex');
  const unitState = join(dir, 'unit-state');
  const unitPid = join(dir, 'unit-pid');
  await writeFile(fakeSystemctl, `#!/bin/sh\nstate=$(cat '${unitState}' 2>/dev/null || printf inactive)\npid=$(cat '${unitPid}' 2>/dev/null || printf 0)\ncase "$*" in *show*) printf 'ActiveState=%s\\nMainPID=%s\\nActiveEnterTimestamp=@%s\\n' "$state" "$pid" "$(stat -c %Y '${unitState}')";; *is-active*) test "$state" = active;; esac\n`);
  await chmod(fakeSystemctl, 0o755);
  await symlink('/bin/sleep', fakeCodex);
  await writeFile(unitState, 'inactive');
  env.FORJA_SYSTEMCTL_BIN = fakeSystemctl;
  env.FORJA_FAKE_BIN = join(dir, 'bin');
  env.FORJA_FAKE_CODEX = fakeCodex;
  env.FORJA_FAKE_UNIT_STATE = unitState;
  env.FORJA_FAKE_UNIT_PID = unitPid;
  // e2e/fixtures/fake-agent.mjs: the paste agent plus a working line, a transcript and --resume (iteration 7)
  await writeFile(agent, await readFile(join(import.meta.dirname, 'fixtures', 'fake-agent.mjs'))); await chmod(agent, 0o755);
  const account = join(dir, 'accounts', 'fakeagent-1'); await mkdir(account, { recursive: true });
  const config = JSON.parse(await readFile(join(root, 'config.example.json'), 'utf8'));
  config.listen.port = 4790;
  config.auth = { mode: 'none' };
  // This scenario owns its invented board fixture; the example config stays minimal.
  config.boards = [
    { id: 'programas', name: 'Programas', columns: ['Para ti', 'Trabajando', 'En reposo', 'Archivadas'], groups: ['you', 'working', 'rest', 'archived'], default: true, namePrefix: 'prog-' },
    { id: 'clientes', name: 'Clientes', columns: ['Para ti', 'Trabajando', 'En reposo', 'Archivadas'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] },
    { id: 'rutinas', name: 'Rutinas', columns: ['Para ti', 'Trabajando', 'En reposo'], groups: ['you', 'working', 'rest'], routines: true },
  ];
  // iteration 7: the board reads "working" from the pane and wakes a closed program through `resume`
  config.agents = { fake: { label: 'Fake Agent', process: 'fakeagent', models: ['test-model'], homesGlob: join(dir, 'accounts', '*'), homeEnv: 'FAKE_HOME', launch: `${agent} --model {model}`, workingPattern: 'esc to interrupt', resume: `${agent} --resume {id} --model {model}` } };
  // iteration 9: a fake Claude (its own process name and home) whose transcript the run writes, behind the switch.
  // It draws Claude Code's real layout (server/test/fixtures/fake-claude.mjs, from captured 2.1.303 screens): the input
  // box between two rules, the custom status line and the permission-mode footer, the live status line while it works,
  // the /model picker and Shift+Tab. The node shebang keeps its process name `fakeclaude`.
  const fakeClaude = join(dir, 'bin', 'fakeclaude');
  await writeFile(fakeClaude, `#!${process.execPath}\n` + await readFile(join(root, 'server', 'test', 'fixtures', 'fake-claude.mjs'), 'utf8'));
  await chmod(fakeClaude, 0o755);
  // an account home's name is a word with an optional number (like ~/.claude-5): forge note add picks it for the new session
  const claudeHome = join(dir, 'claude-1');
  await mkdir(join(claudeHome, 'sessions'), { recursive: true }); await mkdir(join(claudeHome, 'projects', 'e2e'), { recursive: true });
  // `resume` as the real one: a resumed session keeps writing the same transcript (here the fake appends a user row per
  // line it takes and logs each one, so a wake that delivers twice would show)
  config.agents.claude = { label: 'Claude', process: 'fakeclaude', models: ['claude-opus-5-5'], homesGlob: claudeHome, homeEnv: 'CLAUDE_CONFIG_DIR', launch: fakeClaude, workingPattern: 'esc to interrupt', resume: `env FAKE_CLAUDE_LOG='${join(dir, 'resumed.keys')}' FAKE_CLAUDE_TRANSCRIPT='${join(claudeHome, 'projects', 'e2e')}/'{id}'.jsonl' '${fakeClaude}' --resume {id}` };
  // increment 5: a fake Codex for switching a thread between agents (server/test/fixtures/fake-switch.mjs writes each
  // kind's native transcript, takes /exit and draws each input box), and the same fake as a `fakeclaude` for the
  // thread that switches (the other Claude fake does not take /exit)
  const switchSource = `#!${process.execPath}\n` + await readFile(join(root, 'server', 'test', 'fixtures', 'fake-switch.mjs'), 'utf8');
  const switchCodex = join(dir, 'bin', 'fakecodex');
  await writeFile(switchCodex, switchSource); await chmod(switchCodex, 0o755);
  await mkdir(join(dir, 'bin-switch'), { recursive: true });
  await writeFile(join(dir, 'bin-switch', 'fakeclaude'), switchSource); await chmod(join(dir, 'bin-switch', 'fakeclaude'), 0o755);
  const codexHome = join(dir, 'codex-1'); await mkdir(codexHome, { recursive: true });
  // a protocol session (Texto en vivo) runs its agent by its process name: the stream fake answers on stdin/stdout,
  // writing small text deltas (server/test/fixtures/fake-claude-stream.mjs); only this one name on the PATH
  await mkdir(join(dir, 'protocol-bin'), { recursive: true });
  // (reading above while it streams: "leer arriba" answers with a long text, "leer arriba corto" with a shorter one)
  const streamFake = (await readFile(join(root, 'server', 'test', 'fixtures', 'fake-claude-stream.mjs'), 'utf8')).replace(/^#!.*\n/, '');
  const answerAt = 'const answer = /context/.test(prompt) ?';
  assert.ok(streamFake.includes(answerAt), 'the stream fake still chooses its answer where the run adds the long one');
  const longAnswer = "/leer arriba/.test(prompt) ? Array.from({ length: /corto/.test(prompt) ? 400 : 1500 }, (_, i) => `palabra${i + 1}${i % 30 === 29 ? '.\\n\\n' : ' '}`).join('') + 'LECTURA-FIN' : ";
  await writeFile(join(dir, 'protocol-bin', 'fakeclaude'), `#!${process.execPath}\n` + streamFake.replace(answerAt, `const answer = ${longAnswer}/context/.test(prompt) ?`));
  await chmod(join(dir, 'protocol-bin', 'fakeclaude'), 0o755);
  env.PATH = `${join(dir, 'protocol-bin')}:${env.PATH}`;
  config.dictation = { keyEnv: ['FORJA', 'E2E', 'DICTATION', 'KEY'].join('_'), baseUrl: 'http://127.0.0.1:4791/v1' };
  config.agents.codex = { label: 'Codex', process: 'fakecodex', models: ['gpt-6-sol'], homesGlob: codexHome, homeEnv: 'CODEX_HOME', launch: `env FAKE_KIND=codex FAKE_LOG='${join(dir, 'switch-codex.log')}' '${switchCodex}' --model {model}`, resume: `env FAKE_KIND=codex '${switchCodex}' --resume {id} --model {model}`, readyPattern: 'READY', workingPattern: 'esc to interrupt' };
  config.conversation = { enabled: true };
  config.routines = [{ id: 'daily', name: 'Daily', cadence: 'daily' }, { id: 'bound', name: 'Bound routine', cadence: 'daily', session: 'routine-bound', agent: 'fake', model: 'test-model', prompt: 'BOUND-PROMPT' }];
  config.sessionCwd = dir; config.agentSocket = join(dir, 'agent.sock');
  config.pageCheck = { pattern: '^http://127\\.0\\.0\\.1:4791/pages/[^\\s/]+' };
  // deliveries open files under a root, customers and outside questions come from hooks, and the day is a far-east
  // one (the restart later moves to a far-west zone so the routine gets a second day of history)
  const files = join(dir, 'files'); await mkdir(files, { recursive: true });
  await writeFile(join(files, 'entrega.html'), '<!doctype html><meta charset="utf-8"><h1>Entrega E2E</h1>');
  await writeFile(join(files, 'informe.pdf'), '%PDF-1.4\n%E2E\n');
  config.fileRoots = [files];
  config.timezone = 'Pacific/Kiritimati';
  // .cjs: e2e/package.json says "type": "module", which would make an extensionless script ESM
  const node = (name, body) => { const path = join(dir, 'bin', `${name}.cjs`); return writeFile(path, `#!${process.execPath}\nconst fs = require('node:fs');\n${body}\n`).then(() => chmod(path, 0o755)).then(() => path); };
  await writeFile(join(dir, 'external.json'), JSON.stringify([
    { id: 'issue-1', session: 'customer-008', label: 'Incidencia del proyecto', text: '¿Comparto el parche hoy?', recommendation: 'Sí, ya la revisaste.', since: minutesAgo(90) },
    { id: 'issue-2', session: 'sin-sesion', label: 'Pruebas', text: '¿Reactivo la ejecución de octubre?', since: minutesAgo(200) },
    // older than a week: out of its card (no dot), into Antiguas
    { id: 'old-1', session: 'customer-008', label: 'Incidencia del proyecto', text: '¿Sigue pendiente el cambio de septiembre?', since: minutesAgo(9 * 24 * 60) },
    // only "name: link": reads as a page to decide on, with its button
    { id: 'page-1', session: 'sin-sesion', label: 'Compilaciones', text: 'plan-compilaciones: https://example.test/pages/plan-compilaciones', since: minutesAgo(30) },
  ]));
  // The registry reports every customer session, running or asleep: gamma and orbita have no tmux session, zeta is
  // only a member (no chat row), synth is a hidden synthetic session that runs but never shows.
  await writeFile(join(dir, 'customers.json'), JSON.stringify({ sessions: {
    'customer-008': { name: tr('Beta · Editor'), lastFrom: 'us', lastAt: minutesAgo(4), lastText: 'Subo el parche en un momento' },
    'customer-016': { name: 'Gamma · Parser', lastFrom: 'customer', lastAt: minutesAgo(30), waitingSince: minutesAgo(40), lastText: '¿Está disponible el parche para la rama de prueba?' },
    'customer-011': { name: 'Módulo Delta · Docs', lastFrom: 'us', lastAt: minutesAgo(60 * 24 * 5), lastText: '¿Pudiste revisar el cambio?' },
    'customer-014': { name: 'Eps · UI', lastFrom: 'customer', lastAt: minutesAgo(3), lastText: 'Perfecto, gracias' },
    'customer-027': { name: tr('Módulo Órbita · Tests'), lastFrom: 'us', lastAt: minutesAgo(60), lastText: 'Lo reviso mañana' },
    'customer-036': { name: tr('Sintética'), lastFrom: 'customer', lastAt: minutesAgo(30), lastText: 'prueba sintética' },
  }, members: ['customer-039'], hidden: ['customer-036'] }));
  const launch = `exec env FAKE_HOME='${account}' '${agent}' --model test-model`;
  config.hooks = {
    ...config.hooks,
    externalAsks: await node('external-asks', `process.stdout.write(fs.readFileSync(${JSON.stringify(join(dir, 'external.json'))}, 'utf8'));`),
    answerExternalAsk: await node('answer-external', `const file = ${JSON.stringify(join(dir, 'external.json'))};\nfs.writeFileSync(${JSON.stringify(join(dir, 'answered.json'))}, JSON.stringify(process.argv.slice(2)));\nfs.writeFileSync(file, JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')).filter(item => item.id !== process.argv[2])));`),
    customerStatus: await node('customer-status', `process.stdout.write(fs.readFileSync(${JSON.stringify(join(dir, 'customers.json'))}, 'utf8'));`),
    // wakes a customer the way the real hook does: starts its session (here on the run's private tmux socket)
    wakeCustomer: await node('wake-customer', `fs.appendFileSync(${JSON.stringify(join(dir, 'woken.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');\nconst env = { ...process.env }; delete env.TMUX; delete env.TMUX_PANE;\nconst run = require('node:child_process').spawnSync('tmux', ['-L', ${JSON.stringify(socket)}, 'new-session', '-d', '-s', process.argv[2], '-c', ${JSON.stringify(dir)}, ${JSON.stringify(launch)}], { env, stdio: 'inherit' });\nprocess.exit(run.status ?? 1);`),
  };
  // The run serves its own copy of the build, so a step can publish a "new build" without touching the real one.
  await cmd('npm', ['--prefix', join(root, 'web'), 'run', 'build'], { timeout: 120000 });
  await cp(join(root, 'web', 'dist'), join(dir, 'dist'), { recursive: true }); config.webDist = join(dir, 'dist');
  tmpConfig = join(dir, 'config.json'); await writeFile(tmpConfig, JSON.stringify(config));
  for (const name of [...PROGRAMS, 'customer-008', 'customer-011', 'customer-014', 'customer-036']) {
    const dims = name === 'prog-wide' ? ['-x','185','-y','55'] : name === 'prog-narrow' ? ['-x','99','-y','34'] : [];
    await tmux('new-session', ...dims, '-d', '-s', name, '-c', dir, launch);
  }
  await tmux('new-session', '-d', '-s', 'aux-shell', '-c', dir, 'exec sh');
  // prog-sleep says one sentence (its transcript's last message) before the server ever looks at it
  await until(async () => (await capture('prog-sleep')).includes('PROMPT:ready'));
  await say('prog-sleep', `SAY ${SLEEP_SAID}`);
  await until(async () => (await capture('prog-sleep')).includes(`\n${SLEEP_SAID}`));
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = keys.publicKey.export({ format: 'jwk' }); jwk.kid = 'local'; jwk.alg = 'RS256';
  fake = createServer(async (req, res) => {
    if (req.url === '/certs') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ keys: [jwk] })); return; }
    if (req.url === '/pages/live') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>Live page</h1>'); return; }
    if (req.url === '/pages/expired') { res.writeHead(404); res.end('Expired'); return; }
    // the transcription service the dictation route calls (OpenAI's shape, verbose_json)
    if (req.url === '/v1/audio/transcriptions' && req.method === 'POST') {
      let bytes = 0; const parts = []; req.on('data', c => { bytes += c.length; parts.push(c); });
      req.on('end', () => { const body = Buffer.concat(parts).toString('latin1'); dictationUpstream.push({ bytes, auth: req.headers.authorization === 'Bearer e2e-dummy-key', type: String(req.headers['content-type'] || ''), wav: body.includes('filename="dictation.wav"') && body.includes('Content-Type: audio/wav') && body.includes('RIFF') && body.includes('WAVE') }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ text: 'DICTADO-E2E revisa el plan anual', duration: 1.5, language: 'es' })); });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => { fake.once('error', reject); fake.listen(4791, '127.0.0.1', resolve); });
  await startServer();
  return keys.privateKey;
}

async function run() {
  const privateKey = await setUp();
  // Chromium's fake microphone (a tone) and an auto-granted permission, for the dictation step
  browser = await (process.env.E2E_BROWSER === 'webkit' ? webkit : chromium).launch({ headless: true, ...(process.env.E2E_BROWSER === 'webkit' ? {} : { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }) });
  const desktop = desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: process.env.E2E_BROWSER === 'webkit' ? [] : ['clipboard-read', 'clipboard-write'] });
  const phone = phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  // the language under test (E2E_LANG; English by default, like the app): Spanish is the device's own choice
  if (LANG === 'es') for (const c of [desktop, phone]) await c.addInitScript(() => { try { if (!localStorage.getItem('forge.lang.set')) { localStorage.setItem('forge.lang', 'es'); localStorage.setItem('forge.lang.set', '1'); } } catch { /* no storage */ } });
  // Texto en vivo is on in a new chat by default (owner GO 2026-11-30). These two browsers start with it turned off, stored
  // exactly as the switch stores it, so the new-chat steps keep testing the terminal start; a step that turns it on
  // turns it off again. A fresh browser's default has its own step.
  for (const c of [desktop, phone]) await c.addInitScript(() => { try { if (localStorage.getItem('forja.newSession.liveText') === null) localStorage.setItem('forja.newSession.liveText', '0'); } catch { /* no storage */ } });
  const d = desktopPage = await openPage(desktop, 'desktop'); const p = phonePage = await openPage(phone, 'phone');
  // what the desktop browser writes to the terminal socket (Ctrl+C checks)
  const framesSent = [];
  d.on('websocket', socket => socket.on('framesent', frame => framesSent.push(String(frame.payload))));
  // Forge (iteración 15): the list's rows; Para ti one decision at a time, every decision under Todas (one row per
  // question) and the waiting customers, in the server's order, and what finished folded in Terminado; a card's or a customer's questions in a row fold into one row,
  // opened here
  const rowSel = id => `.side .row[data-id="${id}"]`;
  const folderRows = (page, id) => page.locator(`.fold[data-folder="${id}"] > .row[data-id]`).evaluateAll(rs => rs.map(r => r.dataset.id));
  // round 4: the thread's header is its name and its one glyph (no sentence); its menu opens from its title on a desk
  const headGlyph = page => page.evaluate(() => { const g = document.querySelector('.thead .hg'); if (!g) return null; return g.querySelector('.fspin') ? 'work' : g.querySelector('.fq') ? 'ask' : g.querySelector('.fdot') ? 'done' : g.querySelector('.fmoon') ? 'sleep' : 'rest'; });
  // (its title on a desk, the header's ⋯ on a phone)
  const threadMenu = page => page.locator('.thead .cmenu').click();
  const threadDetails = async page => { await threadMenu(page); await page.locator('.cmpop [data-act="details"]').click(); await page.locator('.cmpop .mfacts').waitFor(); };
  const fromMenu = async (page, act) => { await threadMenu(page); await page.locator(`.cmpop [data-act="${act}"]`).click(); };
  const todas = async page => {
    await page.goto(base + '/#/inbox');
    await page.locator('.ptv').waitFor();
    if (await page.locator('.ptv .tabs [role="tab"]').count()) await page.locator('.ptv .tabs [role="tab"]', { hasText: tr('Todas') }).click();
    await openGroups(page);
  };
  const openGroups = page => page.evaluate(() => { for (const g of document.querySelectorAll('.grp[aria-expanded="false"], .g-done .tg[aria-expanded="false"]')) g.click(); });
  // the rows of Todas as they show, by item (a folded group's items in order)
  const shownItems = page => page.locator('.all [data-unit]').evaluateAll(us => us.flatMap(u => u.dataset.id ? [u.dataset.id] : [...new Set([...u.querySelectorAll('.it[data-id]')].map(r => r.dataset.id))]));
  const qrows = (page, id) => page.locator(`.ptl .it[data-id="${id}"]`);
  const row = (page, id) => page.locator(`.ptl .it[data-id="${id}"], .ntcs .ntc[data-id="${id}"]`);
  const freshRows = page => page.locator('.ptl .it[data-id], .ntcs .ntc[data-id]').evaluateAll(list => [...new Set(list.map(r => r.dataset.id))].sort());
  const toast = (page, text) => page.locator('.toast.show', { hasText: text }).waitFor({ timeout: 8000 });

  await step('list: one folder per board, one glyph per row and every live row desktop', d, async () => {
    await d.locator(rowSel('prog-alpha')).waitFor();
    for (const name of PROGRAMS) assert.equal(await d.locator(rowSel(name)).count(), 1);
    assert.equal((await d.locator('.nav [data-nav="inbox"]').innerText()).split('\n')[0].trim(), tr('Para ti'));
    // iteration 11: no Por hacer (the server drops a configured todo column); Forge lists one folder per board
    // the 10 points, 8: automations are their own screen (an entry under Para ti), never a folder or a section here
    assert.deepEqual(await d.locator('.side .fold').evaluateAll(fs => fs.map(f => f.getAttribute('aria-label'))), ['Programas', tr('Clientes y leads')]);
    assert.equal(await d.locator('.nav [data-nav="automations"]').count(), 1, 'the Automatizaciones entry');
    assert.equal(await d.getByText('Por hacer').count(), 0);
    assert.deepEqual((await state()).boards.find(b => b.id === 'programas').groups, ['you', 'working', 'rest', 'archived']);
    assert.equal(await d.locator('.fold[data-folder="programas"] .more[data-archived]').count(), 0, 'nothing archived yet');
    // the asleep registry customers get their card on the pass after the hook named them
    await until(async () => { const s = await state(); return openCount(s, 'programas') === 6 && openCount(s, 'clientes') === 4 && openCount(s, 'rutinas') === 2; });
    // each folder shows every live thread of its board (these are few: no "Mostrar N más")
    for (const id of ['programas', 'clientes']) await until(async () => (await folderRows(d, id)).length === openCount(await state(), id));
    // owner 2026-11-13: an automation's thread is never a row of the list (what needs him is the Automatizaciones
    // screen's first group); the list has no automations section
    assert.equal(await d.locator('.side .fold[data-folder="autos"]').count(), 0, 'no automations section in the list');
    {
      const routines = (await state()).cards.filter(c => c.board === 'rutinas').map(c => c.id);
      const shown = await d.locator('.side .fold .row[data-id]').evaluateAll(rs => rs.map(r => r.dataset.id));
      assert.deepEqual(shown.filter(id => routines.includes(id)), [], 'no routine thread in the list');
    }
    // a stopped program with no open question rests in iteration 10
    assert.deepEqual([(await cardOf('prog-alpha')).turn, (await cardOf('prog-alpha')).why], ['rest', 'stopped']);
    await expectSignals(d);
    assert.equal(await d.locator('[draggable="true"]').count(), 0);
    // round 4: the tmux sessions that are not threads left the list; Configuración → Salud names them, read only
    assert.equal(await d.locator('.side .otras').count(), 0, 'no "Otras sesiones" in the list');
    await d.goto(base + '/#/config/salud');
    await d.locator('[data-others] p', { hasText: 'aux-shell' }).waitFor();
    assert.equal(await d.locator('[data-others] h3').textContent(), tr('Otra sesión de la terminal'));
    // a hidden synthetic session runs in tmux but is neither a card nor an "other" session
    const s = await state();
    assert.ok(!s.cards.some(c => c.id === 'customer-036') && !s.others.some(o => o.session === 'customer-036'));
    assert.doesNotMatch(await d.locator('[data-others]').innerText(), /customer-036/);
    await d.goto(base + '/#/inbox');
    await d.locator(rowSel('customer-008')).waitFor();
  });
  await step('list: folders and glyphs phone', p, async () => {
    await p.locator(rowSel('prog-alpha')).waitFor();
    assert.equal(await p.locator(rowSel('prog-wide')).count(), 1);
    // the phone's home is the list, with its bar at the bottom
    assert.deepEqual((await p.locator('.tabbar a').allInnerTexts()).map(t => t.split('\n')[0].trim()), [tr('Sesiones'), tr('Para ti'), tr('Nueva'), tr('Cuenta')]);
    await expectSignals(p);
    await p.locator(rowSel('customer-008')).scrollIntoViewIfNeeded();
    await expectSignals(p);
  });
  await step('terminal input reaches the real pane, no composer', d, async () => {
    const sockets = [];
    d.on('websocket', socket => sockets.push(socket.url()));
    await d.goto(base + '/#/card/prog-alpha'); await d.locator('.xterm-screen').waitFor();
    await until(async () => (await d.locator('.xterm-screen').innerText()).includes('PROMPT:ready'));
    const identity = await tmux('display-message', '-p', '-t', 'prog-alpha', '#{session_id}');
    assert.ok(sockets.some(socket => socket.includes(`sessionId=${encodeURIComponent(identity)}`)));
    assert.equal(await d.locator('.chatv .ccb textarea') /* the conversation's composer (in English its label starts like the thread box's) */.count(), 0, 'no composer');
    assert.equal(await d.getByRole('button', { name: tr('Dictar') }).count(), 0, 'no microphone');
    await d.locator('.xterm-helper-textarea').focus(); await d.keyboard.type('direct-input'); await d.keyboard.press('Enter');
    await until(async () => (await capture('prog-alpha')).includes('ECHO:direct-input'));
    await until(async () => (await d.locator('.xterm-screen').innerText()).includes('ECHO:direct-input'));
  });
  await step('phone key row reaches pane', p, async () => {
    await p.goto(base + '/#/card/customer-008'); await p.locator('.xterm-screen').waitFor();
    await tmux('send-keys', '-t', 'customer-008', '-l', 'phone-key');
    await p.getByRole('button', { name: 'Enter' }).click();
    await until(async () => (await capture('customer-008')).includes('ECHO:phone-key'));
  });
  // round 4: the Terminal always fits the screen that shows it (the "Tamaño original" toggle is gone): the window takes
  // the size of the page that shows it, a second page of that same size changes nothing, a phone fits its own
  await step('the terminal fits the screen that shows it: the window takes its box\'s size; a second page of that size keeps it; a phone fits its own', d, async () => {
    const size = async name => (await tmux('display-message','-p','-t',name,'#{window_width}x#{window_height}')).split('x').map(Number);
    const before = { wide: await size('prog-wide'), narrow: await size('prog-narrow') };
    await d.goto(base + '/#/card/prog-wide'); await d.locator('.xterm-screen').waitFor();
    // the page's screen and the window agree: as many rows as the window has (and its status line)
    await until(async () => { const [w, h] = await size('prog-wide'); return (await d.locator('.xterm-rows > div').count()) === h + 1 && (w !== before.wide[0] || h !== before.wide[1]); }, 15000);
    const desk = await size('prog-wide');
    const other = await openPage(desktop, 'desktop-second', '#/card/prog-wide');
    await other.locator('.xterm-screen').waitFor();
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.deepEqual(await size('prog-wide'), desk, 'a second page of the same size changes nothing');
    await other.close();
    await p.goto(base + '/#/card/prog-narrow'); await p.locator('.xterm-screen').waitFor();
    await until(async () => { const [w, h] = await size('prog-narrow'); return w < desk[0] && (await p.locator('.xterm-rows > div').count()) === h + 1; }, 15000);
  });
  await step('tmux size change redraws browser status on the last row', d, async () => {
    const account = join(dir, 'accounts', 'fakeagent-1');
    const agent = join(dir, 'bin', 'fakeagent');
    await tmux('new-session', '-d', '-x', '80', '-y', '24', '-s', 'prog-resize', '-c', dir, `exec env FAKE_HOME='${account}' '${agent}' --model test-model`);
    await tmux('set-window-option', '-t', '=prog-resize:', 'window-size', 'latest');
    await tmux('set-option', '-t', '=prog-resize:', 'status-left', 'STATUS-IT2');
    // The explicit fit socket below must be the only fit client for this pane: a page of its own only watches it
    // (the route wraps the WebSocket of the documents that page loads, for as long as the page lives).
    const watch = await desktop.newPage(); monitor(watch, 'desktop');
    await observeTerminal(watch);
    await watch.goto(base + '/#/card/prog-resize'); await watch.locator('.xterm-screen').waitFor();
    const second = pty.spawn('tmux', ['-L', socket, 'attach-session', '-t', 'prog-resize'], { cols: 185, rows: 56, name: 'xterm-256color', cwd: dir, env });
    try {
      second.write('a');
      await until(async () => (await watch.locator('.xterm-rows > div').count()) === 56 && (await watch.locator('.xterm-rows > div:last-child').innerText()).includes('STATUS-IT2'));
      second.resize(65, 18);
      await until(async () => (await watch.locator('.xterm-rows > div').count()) === 18 && (await watch.locator('.xterm-rows > div:last-child').innerText()).includes('STATUS-IT2'));
      const fixed = await tmux('display-message', '-p', '-t', '=prog-resize:', '#{window_width}x#{window_height}');
      const ignored = new WebSocket(base.replace('http', 'ws') + '/ws/term?card=prog-resize', { headers: { Origin: base } });
      await new Promise((resolve, reject) => { ignored.once('open', resolve); ignored.once('error', reject); });
      ignored.send(JSON.stringify({ type: 'resize', cols: 200, rows: 50 }));
      await new Promise(resolve => setTimeout(resolve, 350));
      assert.equal(await tmux('display-message', '-p', '-t', '=prog-resize:', '#{window_width}x#{window_height}'), fixed);
      ignored.close(); await new Promise(resolve => ignored.once('close', resolve));
      second.resize(185, 56); second.write('b');
      await until(async () => (await tmux('display-message', '-p', '-t', '=prog-resize:', '#{window_width}x#{window_height}')) === '185x55');
      const fit = new WebSocket(base.replace('http', 'ws') + '/ws/term?card=prog-resize&fit=1&cols=42&rows=31', { headers: { Origin: base } });
      const frames = []; fit.on('message', (data, binary) => { if (!binary) frames.push(JSON.parse(data.toString())); });
      await new Promise((resolve, reject) => { fit.once('open', resolve); fit.once('error', reject); });
      const windowSize = () => tmux('display-message', '-p', '-t', '=prog-resize:', '#{window_width}x#{window_height}');
      const stableSize = async expected => {
        await until(async () => (await windowSize()) === expected);
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(await windowSize(), expected);
      };
      await until(async () => (await windowSize()) === '42x30');
      // tmux applies the attached client's size before the bridge finishes registering it for explicit claims.
      await new Promise(resolve => setTimeout(resolve, 1600));
      second.write('c'); await stableSize('185x55');
      await new Promise(resolve => setTimeout(resolve, 1700));
      fit.send(JSON.stringify({ type: 'claim' })); await until(async () => (await windowSize()) === '42x30').catch(async () => { throw new Error(`fit claim stayed ${await windowSize()}, socket ${fit.readyState}`); });
      second.write('d'); await stableSize('185x55');
      await new Promise(resolve => setTimeout(resolve, 700));
      assert.equal((await api('/api/cards/prog-resize/send', 'POST', { text: 'fit-send' })).status, 200);
      await until(async () => (await windowSize()) === '42x30').catch(async () => { throw new Error(`a send did not give the window back to the one fit client: ${await windowSize()}; clients: ${(await tmux('list-clients', '-F', '#{client_pid} #{client_session} #{client_width}x#{client_height} #{client_tty}')).replace(/\n/g, ' | ')}`); });
      second.write('e'); await stableSize('185x55');
      await new Promise(resolve => setTimeout(resolve, 700));
      assert.equal((await api('/api/cards/prog-resize/key', 'POST', { key: 'Enter' })).status, 200);
      await until(async () => (await windowSize()) === '42x30');
      second.write('f'); await stableSize('185x55');
      fit.send(JSON.stringify({ type: 'input', data: 'g' })); await until(async () => (await windowSize()) === '42x30');
      fit.send(JSON.stringify({ type: 'resize', cols: 140, rows: 42 }));
      for (let i = 0; i < 10; i++) fit.send(JSON.stringify({ type: 'resize', cols: 141 + i, rows: 43 }));
      // The last size of the burst always lands (sizes in between last 250 ms and are not a state to wait for).
      await until(async () => (await windowSize()) === '150x42').catch(async () => { throw new Error(`fit resize stayed ${await windowSize()}`); });
      await new Promise(resolve => setTimeout(resolve, 300));
      fit.send(JSON.stringify({ type: 'resize', cols: 999, rows: 1 }));
      await until(async () => frames.some(frame => frame.type === 'size' && frame.cols === 300 && frame.rows === 5));
      fit.close(); await new Promise(resolve => fit.once('close', resolve));
      await until(async () => (await windowSize()) === '185x55');
      await until(async () => (await watch.locator('.xterm-rows > div').count()) === 56 && (await watch.locator('.xterm-rows > div:last-child').innerText()).includes('STATUS-IT2'));
    } finally { second.kill(); await watch.close(); }
  });
  await step('CLI ask: the thread pins the question and the ? ring shows; Sí in the thread reaches the pane', d, async () => {
    await d.goto(base + '/#/card/prog-alpha');
    await cli('prog-alpha','ask','--recommendation','Si','Seguimos?');
    // Forge: the thread's open question is pinned above its box
    await d.locator('.qp .qt', { hasText: 'Seguimos?' }).waitFor({ timeout: 3000 });
    await until(async () => { const c = await cardOf('prog-alpha'); return c.turn === 'you' && c.why === 'question' && c.dot && c.column === 0; });
    await d.locator('.thead .hg .fq').waitFor();
    await d.locator(`${rowSel('prog-alpha')}[data-status="ask"] .fq`).waitFor();
    await d.locator('.qp').getByRole('button', { name: tr('Sí'), exact: true }).click();
    // iteration 8: an answer reaches the pane as [OWNER] Sobre «<question>»: <text>
    await until(async () => (await capture('prog-alpha')).includes(`ECHO:[OWNER] Sobre «Seguimos?»: ${L.yes}`));
    await until(async () => { const c = await cardOf('prog-alpha'); return c.questions.length === 0 && c.why !== 'question'; });
  });
  await step('question options: answer on the card and the session gets that one choice at once (owner decision 2026-12-03: perfectly instant)', d, async () => {
    await d.goto(base + '/#/card/prog-alpha');
    await cli('prog-alpha', 'ask', '--label', 'Route choice', '--option', 'First route::Ships today', '--option', 'Second route::Ships tomorrow', '--recommended', '1', 'Which route?');
    const card = d.locator('.qp', { hasText: 'Which route?' });
    const option = n => card.locator(`.qo[data-opt="o${n}"]`);
    await option(1).waitFor({ timeout: 10000 });
    assert.deepEqual(await card.locator('.qo .qlab').allInnerTexts(), ['First route', 'Second route'], 'numbered options from the ask');
    assert.equal(await card.locator('.qo.star .qrec').count(), 1, 'the recommended one is marked');
    const qid = await card.getAttribute('data-q');
    const delivered = async () => (await captureJoined('prog-alpha')).split('ECHO:[OWNER] Sobre «Route choice»:').length - 1;
    await option(2).click();
    await card.locator('.qsend').click();
    const sentAt = Date.now();
    // no hold: nothing offers an Undo, and the line reaches the session's pane at once
    assert.equal(await d.locator('.qundo').count(), 0, 'no Undo is offered');
    await until(async () => (await delivered()) >= 1, 10000);
    const ms = Date.now() - sentAt;
    console.log(`answer reached the pane in ${ms} ms`);
    assert.ok(ms < 3000, `the answer reached the pane in ${ms} ms, with no hold`);
    assert.match(await captureJoined('prog-alpha'), /ECHO:\[OWNER\] Sobre «Route choice»: Second route/, 'the chosen option, with the owner tag from config');
    await until(async () => (await cardOf('prog-alpha')).questions.every(q => q.id !== qid), 10000);
    await d.waitForTimeout(1500);
    assert.equal(await delivered(), 1, 'the session receives exactly one answer line');
    await snap(d, 'question-option-delivered');
  });
  // ---- Para ti one decision at a time, talking with a session, pages in the panel, notes given to a session, Visto
  await step('For you: one session asks 3 questions in server order; Yes closes only one', d, async () => {
    await cli('prog-narrow', 'ask', '--recommendation', 'Hoy, ya está revisada', '--context', 'La lista anterior se puede volver a poner en un minuto.', '¿Publico el tema de colores hoy?');
    await cli('prog-narrow', 'ask', '--recommendation', 'Sí, una nota corta', '¿Aviso a los revisores en el hilo?');
    await cli('prog-narrow', 'ask', '¿Quito el modo de prueba?');
    const asked = ['¿Quito el modo de prueba?', '¿Aviso a los revisores en el hilo?', '¿Publico el tema de colores hoy?'];
    const card = await cardOf('prog-narrow');
    assert.deepEqual(card.questions.map(q => q.text), asked, 'newest first');
    assert.equal(card.questions[2].context, tr('La lista anterior se puede volver a poner en un minuto.'));
    await todas(d);
    const r = qrows(d, 'c:prog-narrow');
    await until(async () => (await openGroups(d), (await r.count()) === 3));
    // without a label each question is its own title; equally important ones of one card show the newest first, the
    // server's order (2026-12-01)
    assert.deepEqual(await r.locator('.itb > span').allInnerTexts(), asked);
    // importance first (2026-12-01): the waiting customer is urgent and leads the undated internal questions, and Para
    // ti shows exactly the server's fresh items in the server's order
    await until(async () => {
      assert.ok((await d.locator('.ntcs .ntc[data-id="c:customer-016"]').count()) === 1, 'the waiting customer is a row');
      assert.equal(await d.locator('.ntcs .ntc[data-id="c:customer-016"] .lvl').getAttribute('data-level'), 'urgent');
      const order = await shownItems(d);
      assert.deepEqual(order, (await state()).inbox.filter(item => !item.old && item.priority !== 'notice').map(item => item.id), 'the server order');
      assert.ok(order.indexOf('c:customer-016') < order.indexOf('c:prog-narrow'), 'the urgent customer before later questions');
      assert.deepEqual(await freshRows(d), (await state()).inbox.filter(item => !item.old).map(item => item.id).sort());
      return true;
    });
    await snap(d, 'para-ti-tres-preguntas');
    // one by one: the decision with who asks, who waits, the recommendation and the context
    await r.filter({ hasText: tr('¿Publico el tema de colores hoy?') }).click();
    const dec = d.locator('.dec');
    await dec.locator('h2', { hasText: tr('¿Publico el tema de colores hoy?') }).waitFor();
    assert.match(await dec.locator('.from').innerText(), /Narrow/);
    assert.match(await dec.locator('.qw').innerText(), byLang(/^Espera tu respuesta desde /, /^Waiting for your reply since /));
    assert.match(await dec.locator('.box.rec').innerText(), /Hoy, ya está revisada/);
    assert.match(await dec.locator('.box.ctx').innerText(), /La lista anterior se puede volver a poner en un minuto\./);
    await dec.locator('.btns .b.p.yn').click();
    await until(async () => (await captureJoined('prog-narrow')).includes(`ECHO:[OWNER] Sobre «¿Publico el tema de colores hoy?»: ${L.yes}`));
    await d.locator('.ptv .tabs [role="tab"]', { hasText: tr('Todas') }).click();
    await until(async () => (await qrows(d, 'c:prog-narrow').count()) === 2);
    // the row drops the answered question at once; the server confirms a moment later
    await until(async () => (await cardOf('prog-narrow')).questions.map(q => q.text).join('|') === asked.slice(0, 2).join('|'));
    // the thread pins the same two questions
    await d.goto(base + '/#/card/prog-narrow');
    await d.locator('.qp .lbl', { hasText: tr('Necesita tu decisión · 1 de 2') }).waitFor();
  });
  await step('a thread with nothing pinned: its box writes to the session; Pensando…, then Te contestó', d, async () => {
    // Forge: the box under the terminal is a message to the session; a pinned question is answered in its own card
    // (owner GO 2026-12-02; the next step answers prog-narrow's with words there)
    await d.goto(base + '/#/card/prog-wide');
    const box = d.locator('.tbot .say textarea');
    await box.waitFor();
    assert.equal(await d.locator('.qp').count(), 0, 'nothing pinned');
    await box.fill('¿El plan de prueba lo usa alguien hoy?');
    await box.press('Enter');
    await until(async () => (await captureJoined('prog-wide')).includes(tr('ECHO:[OWNER] ¿El plan de prueba lo usa alguien hoy?')));
    await d.locator('.tbot .think', { hasText: tr('Pensando…') }).waitFor();
    const c = await cardOf('prog-wide');
    assert.deepEqual([c.awaitingReply, c.questions.length, c.thread.at(-1).from], [true, 0, 'owner']);
    await snap(d, 'hilo-pensando');
    // the session answers: a new last message
    await say('prog-wide', `SAY ${REPLY}`);
    await until(async () => (await d.locator('.tbot .thr li.session').count()) > 0 && (await d.locator('.tbot .think').count()) === 0, 20000);
    assert.equal(await d.locator('.tbot .thr li.session').last().innerText(), `${L.why.replied}: ${REPLY}`);
    assert.deepEqual((await cardOf('prog-wide')).thread.map(entry => entry.from), ['owner', 'session']);
  });
  await step('phone: the thread answers with words and Ya no aplica; the completed thread rests', p, async () => {
    await p.goto(base + '/#/card/prog-narrow');
    await p.locator('.qp .lbl', { hasText: tr('Necesita tu decisión · 1 de 2') }).waitFor();
    await snap(p, 'hilo-preguntas-telefono');
    // the newest is pinned first: Ya no aplica on it, then the card's own box answers the next one with words (owner GO
    // 2026-12-02: the thread's box only messages the session); the answer is delivered at once (2026-12-03)
    await p.locator('.qp', { hasText: tr('¿Quito el modo') }).getByRole('button', { name: tr('Ya no aplica') }).click();
    const next = p.locator('.qp', { hasText: tr('¿Aviso a los revisores') });
    await next.waitFor();
    await next.locator('.qbox textarea').fill('Mejor el lunes');
    await next.locator('.qsend').click();
    await until(async () => (await captureJoined('prog-narrow')).includes(tr('ECHO:[OWNER] Sobre «¿Aviso a los revisores en el hilo?»: Mejor el lunes')));
    await until(async () => (await cardOf('prog-narrow')).questions.length === 0);
    assert.doesNotMatch(await captureJoined('prog-narrow'), /Sobre «¿Quito el modo de prueba\?»/, 'Ya no aplica sends nothing to the session');
    // Iteration 10: with no open question the card rests and leaves Para ti.
    await todas(p);
    await until(async () => (await row(p, 'c:prog-narrow').count()) === 0);
    await until(async () => { const c = await cardOf('prog-narrow'); return !c.dot && c.column === 2; });
    assert.match(p.url(), /#\/inbox$/);
  });
  await step('phone: a stopped session with no question rests without an inbox notice', p, async () => {
    await until(async () => { const c = await cardOf('prog-work'); return !c.dot && c.why === 'stopped' && c.column === 2; }, 60000);
    await todas(p);
    assert.equal(await row(p, 'c:prog-work').count(), 0);
    await p.goto(base + '/#/');
    await p.locator(`${rowSel('prog-work')}[data-status="rest"] .ago`).waitFor();
  });
  await step('a stored page opens sandboxed in the panel beside its thread; it cannot call the API; its own answer closes the question', d, async () => {
    const file = join(dir, 'files', 'decision.html');
    await writeFile(file, DECISION_HTML);
    // the size checks above left keys typed in this pane without Enter: submit them so the next line starts clean
    await tmux('send-keys', '-t', 'prog-resize', 'Enter');
    const id = (await cli('prog-resize', 'ask', '--page', file, '--recommendation', 'Contesta en la página', 'Revisa los seis revisiones')).stdout.trim().split('\n').at(-1).trim();
    assert.match(id, /^[\w-]+$/);
    await d.goto(base + '/#/card/prog-resize');
    await d.locator(`.qp[data-q="${id}"] [data-page]`).click();
    const frame = d.locator('.dp[data-doc="page"] .pg iframe');
    await frame.waitFor();
    assert.equal(await frame.getAttribute('src'), `/pages/${id}`);
    assert.equal(await frame.getAttribute('sandbox'), PAGE_SANDBOX);
    const served = await d.request.get(base + `/pages/${id}`);
    const csp = served.headers()['content-security-policy'];
    assert.equal(served.status(), 200); assert.match(csp, /frame-ancestors 'self'/); assert.match(csp, /^sandbox allow-scripts/); assert.doesNotMatch(csp, /allow-same-origin/);
    const tab = d.locator('.dp .pgbar a');
    assert.deepEqual([await tab.getAttribute('href'), await tab.getAttribute('target')], [`/#/pagina/${id}`, '_blank']);
    const inside = d.frameLocator('.dp .pg iframe');
    await inside.locator('h1', { hasText: 'Seis revisiones' }).waitFor();
    // inside the frame Forge's API is out of reach (opaque origin)
    deliberate.sandbox = true;
    await inside.locator('#probe').click();
    await until(async () => (await inside.locator('#api').innerText()).startsWith('refused'));
    await new Promise(resolve => setTimeout(resolve, 300));
    deliberate.sandbox = false;
    // a page question has no bare Sí / No: it is answered on the page (or with words)
    assert.equal(await d.locator('.qp .yn').count(), 0);
    // the page fills the panel, next to the thread
    const fills = await d.evaluate(() => { const a = document.querySelector('.dp').getBoundingClientRect(); const b = document.querySelector('.dp .pg iframe').getBoundingClientRect(); return b.height > a.height * 0.7 && Math.abs(a.width - b.width) < 3 && !!document.querySelector('.thead[data-id="prog-resize"]'); });
    assert.ok(fills, 'the page fills the panel beside its thread');
    await snap(d, 'pagina-panel');
    // Escape closes the panel, not the thread
    await d.locator('.thead .hg').click(); // (the title opens the thread's menu)
    await d.keyboard.press('Escape');
    await d.locator('.dp').waitFor({ state: 'detached' });
    assert.match(d.url(), /#\/card\/prog-resize$/, 'Escape closes the panel, not the thread');
    await d.locator(`.qp[data-q="${id}"] [data-page]`).click();
    await inside.locator('h1', { hasText: 'Seis revisiones' }).waitFor();
    await inside.locator('#send').click();
    await until(async () => (await cardOf('prog-resize')).questions.length === 0);
    await until(async () => (await captureJoined('prog-resize')).includes(tr('ECHO:[OWNER] Sobre «Revisa los seis revisiones»: Sí a los seis')), 15000)
      .catch(async () => { throw new Error(`the page's answer did not reach the pane:\n${(await captureJoined('prog-resize')).split('\n').slice(-12).join('\n')}\nwindows: ${await tmux('list-windows', '-t', '=prog-resize', '-F', '#{window_index} #{window_name} #{window_active} #{pane_id}')}`); });
    // the question leaves the thread
    await d.locator(`.qp[data-q="${id}"]`).waitFor({ state: 'detached' });
    await p.goto(base + `/#/inbox`);
  });
  await step('"Abrir en otra pestaña" opens the board route: the page on the whole screen, answerable, and the page hears ok', d, async () => {
    const file = join(dir, 'files', 'decision-tab.html');
    await writeFile(file, DECISION_HTML);
    const id = (await cli('prog-resize', 'ask', '--page', file, 'Revisa en otra pestaña')).stdout.trim().split('\n').at(-1).trim();
    await d.goto(base + '/#/card/prog-resize');
    await d.locator(`.qp[data-q="${id}"] [data-page]`).click();
    const link = d.locator('.dp .pgbar a');
    await link.waitFor();
    const [tab] = await Promise.all([d.context().waitForEvent('page'), link.click()]);
    monitor(tab, 'desktop');
    await tab.waitForLoadState();
    assert.equal(new URL(tab.url()).hash, `#/pagina/${id}`);
    const frame = tab.locator('.pgscreen iframe');
    await frame.waitFor();
    assert.deepEqual([await frame.getAttribute('src'), await frame.getAttribute('sandbox')], [`/pages/${id}`, PAGE_SANDBOX]);
    const inside = tab.frameLocator('.pgscreen iframe');
    await inside.locator('h1', { hasText: 'Seis revisiones' }).waitFor();
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await snap(tab, 'pagina-pestana');
    await inside.locator('#send').click();
    await inside.locator('#ok').waitFor({ state: 'visible' });
    assert.deepEqual(JSON.parse(await inside.locator('body').getAttribute('data-reply')), { type: 'forja-page-answered', ok: true });
    await until(async () => !(await cardOf('prog-resize')).questions.some(q => q.id === id));
    await until(async () => (await captureJoined('prog-resize')).includes(tr('ECHO:[OWNER] Sobre «Revisa en otra pestaña»: Sí a los seis')), 15000);
    // the page stays on screen after its answer, and the bar says so
    await tab.locator('.pgscreen .pgbar .ok', { hasText: tr('Respuesta enviada') }).waitFor();
    assert.equal(await tab.locator('.pgscreen iframe').count(), 1);
    await snap(tab, 'pagina-pestana-contestada');
    assert.equal(await tab.locator('.pgscreen .pgbar a[href="#/inbox"]').count(), 1, 'a way back to Para ti');
    await tab.close();
  });
  await step('phone: the page opens in the full-screen panel; focus goes in, stays in with Tab, and returns to Ver página', p, async () => {
    const file = join(dir, 'files', 'decision-sheet.html');
    await writeFile(file, DECISION_HTML);
    const id = (await cli('prog-resize', 'ask', '--page', file, 'Revisa en el teléfono')).stdout.trim().split('\n').at(-1).trim();
    await p.goto(base + '/#/card/prog-resize');
    const trigger = p.locator(`.qp[data-q="${id}"] [data-page]`);
    await trigger.waitFor();
    const where = () => p.evaluate(() => { const a = document.activeElement; return { inPanel: !!a?.closest('.dp'), label: a?.getAttribute('aria-label') || '', tag: a?.tagName || '', trigger: !!a?.hasAttribute('data-page') }; });
    await trigger.click();
    await p.locator('.dp[data-doc="page"]').waitFor();
    assert.ok(await p.evaluate(() => { const r = document.querySelector('.dp').getBoundingClientRect(); return Math.abs(r.width - innerWidth) < 2 && Math.abs(r.height - innerHeight) < 2; }), 'the panel takes the whole phone screen');
    assert.deepEqual(await where(), { inPanel: true, label: tr('Volver'), tag: 'BUTTON', trigger: false });
    await p.frameLocator('.dp iframe').locator('h1').waitFor();
    for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
      await p.keyboard.press(key);
      assert.equal((await where()).inPanel, true, `focus left the full-screen panel after ${key}`);
    }
    await p.locator(tr('.dp .dh button[aria-label="Volver"]')).click();
    await p.locator('.dp').waitFor({ state: 'detached' });
    assert.equal((await where()).trigger, true, 'focus returns to Ver página after the back arrow');
    await trigger.click();
    await p.locator('.dp').waitFor();
    assert.equal((await where()).label, tr('Volver'));
    await snap(p, 'pagina-panel-telefono');
    await p.keyboard.press('Escape');
    await p.locator('.dp').waitFor({ state: 'detached' });
    assert.match(p.url(), /#\/card\/prog-resize$/, 'Escape closes the panel, not the thread');
    assert.equal((await where()).trigger, true, 'focus returns to Ver página after Escape');
    await api(`/api/questions/${id}/dismiss`, 'POST', {});
    await p.goto(base + '/#/inbox');
  });
  await step('expired local page hides its URL on desktop and phone; asking for republication reaches the pane', d, async () => {
    const liveId = (await cli('prog-resize', 'ask', 'Current: http://127.0.0.1:4791/pages/live')).stdout.trim().split('\n').at(-1).trim();
    await until(async () => (await cardOf('prog-resize')).questions.find(q => q.id === liveId)?.page?.state === 'live');
    assert.equal((await cardOf('prog-resize')).questions.find(q => q.id === liveId).page.url, 'http://127.0.0.1:4791/pages/live');
    await api(`/api/questions/${liveId}/dismiss`, 'POST', {});
    const id = (await cli('prog-resize', 'ask', 'Expired report: http://127.0.0.1:4791/pages/expired')).stdout.trim().split('\n').at(-1).trim();
    await until(async () => (await cardOf('prog-resize')).questions.find(q => q.id === id)?.page?.state === 'expired');
    const item = (await state()).inbox.find(item => item.cardId === 'prog-resize');
    assert.deepEqual(item.questions.find(q => q.id === id).page, { state: 'expired' });
    assert.equal(item.url, undefined);
    for (const page of [d, p]) {
      await page.goto(base + '/#/card/prog-resize');
      await page.locator(`.qp[data-q="${id}"] [data-page]`).click();
      await page.locator('.dp .pgx b', { hasText: tr('Página expirada') }).waitFor();
      assert.equal(await page.locator('a[href="http://127.0.0.1:4791/pages/expired"], iframe[src="http://127.0.0.1:4791/pages/expired"]').count(), 0);
      await snap(page, 'pagina-expirada');
    }
    await d.getByRole('button', { name: tr('Pedirle que la vuelva a publicar') }).click();
    await until(async () => (await captureJoined('prog-resize')).includes(L.pageRepublishText('Expired report').split(/(?<=\.) /)[0]) /* the UI writes it in its language */);
    await until(async () => (await cardOf('prog-resize')).awaitingReply);
    await snap(d, 'pagina-expirada-pensando');
    await api(`/api/questions/${id}/dismiss`, 'POST', {});
    await p.goto(base + '/#/inbox');
  });
  await step('a note added with --keep is on no board; given by id to the session that wrote it, the full brief reaches its pane and the card lists it under Pendiente aprobado', d, async () => {
    // iteration 11: --keep only adds it and prints "<noteId>\t<title>: <column>"
    const added = (await cli('prog-resize', 'note', 'add', '--keep', '--title', GIVE_TITLE, '--work', GIVE_WORK)).stdout.split('\n').at(-1).trim();
    // (tmux's capture of the pane shows the tab as spaces)
    const [, noteId, rest] = added.match(/^(note-[\w-]+)\s+(.*)$/) || [];
    assert.ok(noteId && rest.startsWith(`${GIVE_TITLE}: `), added);
    assert.equal((await stored(noteId)).createdBy, 'prog-resize');
    // notes are not in State.cards and not on any board
    assert.ok(!(await state()).cards.some(c => c.id === noteId || c.kind === 'note'), 'no note in State.cards');
    await d.goto(base + '/#/'); await d.locator(rowSel('prog-alpha')).waitFor();
    assert.equal(await d.locator('.side .row[data-id^="note-"]').count(), 0, 'no note row');
    // nothing starts it by dragging: a note cannot be moved to Trabajando
    const moved = await api(`/api/cards/${noteId}/move`, 'POST', { to: 'working' });
    assert.deepEqual([moved.status, moved.data], [409, { error: 'invalid move' }]);
    // it is addressed by id: only the session that wrote it is the creator among the give options
    const options = (await api(`/api/cards/${noteId}/give-options`)).data;
    assert.deepEqual(options.filter(o => o.creator).map(o => o.cardId), ['prog-resize']);
    // the owner's give (what "Dársela a" posts) delivers it as [OWNER] <brief>
    assert.equal((await api(`/api/cards/${noteId}/give`, 'POST', { cardId: 'prog-resize' })).status, 200);
    // the full brief, as one message (the fake agent writes its newlines as \\n)
    await until(async () => { const pane = await captureJoined('prog-resize'); const line = pane.split('\n').find(l => l.startsWith(`ECHO:[OWNER] Tarea: ${GIVE_TITLE}`)); return line && line.includes(GIVE_WORK) && line.includes('forge card done'); });
    // the server closes the note right after the delivery, given to that card, and it stays off the boards
    await until(async () => { const given = await stored(noteId); return given.closedAt && given.givenTo === 'prog-resize'; });
    assert.ok(!(await state()).cards.some(c => c.id === noteId));
    await until(async () => { const card = await cardOf('prog-resize'); return card.awaitingReply && card.thread.at(-1)?.text === `Tarea: ${GIVE_TITLE}`; });
    const pending = (await cardOf('prog-resize')).pending;
    assert.deepEqual(pending.map(item => [item.noteId, item.title, item.by]), [[noteId, GIVE_TITLE, 'Owner']]);
    await d.goto(base + '/#/card/prog-resize');
    await d.locator('.tbot .think', { hasText: tr('Pensando…') }).waitFor();
    // "Pendiente aprobado…" in its ⋯ (round 4: no header chip) opens the approved work it owes in the panel
    await threadMenu(d);
    assert.match(await d.locator('.cmpop [data-act="pending"]').innerText(), new RegExp(`^${lit('Pendiente aprobado…')}\\s*1$`));
    await d.locator('.cmpop [data-act="pending"]').click();
    const box = d.locator('.dp[data-doc="pending"] .sec.pend');
    await d.locator('.dp .dh b', { hasText: tr('Pendiente aprobado · 1') }).waitFor();
    assert.equal(await box.locator('li .t').innerText(), GIVE_TITLE);
    assert.match(await box.locator('li .s').innerText(), new RegExp(`^${lit(L.noteFrom('Owner'))} · `));
    await snap(d, 'nota-entregada-pensando');
    await say('prog-resize', 'SAY Recibí la nota y revisaré los avisos.');
    await until(async () => !(await cardOf('prog-resize')).awaitingReply, 20000);
    await until(async () => (await cardOf('prog-resize')).thread.some(entry => entry.from === 'session' && entry.text === tr('Recibí la nota y revisaré los avisos.')));
    await snap(d, 'nota-entregada-te-contesto');
    await until(async () => (await cardOf('prog-resize')).column === 2);
  });
  await step('thread: a working session says Trabajando and pins nothing', d, async () => {
    await d.goto(base + '/#/inbox'); await d.locator('.ptv').waitFor();
    await say('prog-alpha', 'WORK');
    await until(async () => (await cardOf('prog-alpha')).turn === 'working', 15000);
    await d.goto(base + '/#/card/prog-alpha');
    await until(async () => (await headGlyph(d)) === 'work');
    await d.locator('.thead .hg .fspin').waitFor();
    assert.equal(await d.locator('.qp').count(), 0, 'it needs nothing from the owner');
  });
  await step('thread: a stopped session rests, keeps its last words and pins nothing', d, async () => {
    await d.goto(base + '/#/inbox'); await d.locator('.ptv').waitFor();
    await say('prog-alpha', `STOP ${ALPHA_SAID}`);
    await until(async () => { const c = await cardOf('prog-alpha'); return c.why === 'stopped' && !c.dot && c.column === 2 && c.lastSaid === ALPHA_SAID; }, 20000);
    await d.goto(base + '/#/card/prog-alpha');
    await until(async () => (await headGlyph(d)) === 'rest');
    assert.equal(await d.locator('.qp').count(), 0);
    // its last words are the card's (round 4: no row preview shows them; checked above on the card)
    await d.locator(rowSel('prog-alpha')).hover();
    await d.waitForTimeout(700);
    assert.equal(await d.locator('.hc').count(), 0, 'no hover preview');
    await d.mouse.move(900, 450);
    assert.equal(await d.locator('.tbot .say textarea').count(), 1);
    // technical details live in the thread's menu, behind Detalles
    await threadMenu(d);
    assert.equal(await d.locator('.cmpop .mfacts').count(), 0);
    assert.equal(await d.locator('.cmpop [data-act="details"]').innerText(), L.forge.details);
    await d.locator('.cmpop [data-act="details"]').click();
    await d.locator('.cmpop .mfacts').waitFor();
    await snap(d, 'hilo-se-detuvo');
    await d.keyboard.press('Escape');
    await d.reload();
    await until(async () => (await headGlyph(d)) === 'rest');
  });
  await step('CLI: move is gone and a column cannot be set; note overlap and board', d, async () => {
    // round 4: `card move` is the list order now (--before/--after/--top/--bottom); a column word is still refused
    // and nothing moves
    const column = (await cardOf('prog-alpha')).column;
    const moved = await cliRun('prog-alpha','card','move',tr('Trabajando'));
    assert.notEqual(moved.code, 0); assert.match(moved.stdout, /card move needs one of --before <id or session>, --after <id or session>, --top, --bottom/);
    assert.equal((await cardOf('prog-alpha')).column, column);
    for (const body of [{ column: 0 }, { board: 'clientes' }]) {
      const patched = await api('/api/cards/prog-alpha', 'PATCH', body);
      assert.equal(patched.status, 400); assert.deepEqual(patched.data, { error: 'derived board' });
    }
    await cli('prog-alpha','card','note','--work','alpha work','--touches','server/src,web/src');
    await cli('prog-wide','card','note','--work','wide work','--touches','server/src/http.ts');
    await until(async () => (await cardOf('prog-alpha')).crosses.includes('prog-wide') && (await cardOf('prog-wide')).crosses.includes('prog-alpha'));
    // Forge: the row's name is the session's, made readable; what it works on finds it in ⌘K
    await d.goto(base + '/#/');
    assert.equal(await d.locator(`${rowSel('prog-alpha')} a.t`).innerText(), 'Alpha');
    await d.locator('.thead, .ptv').first().waitFor();
    await d.keyboard.press('Control+k');
    await d.locator('.pal input').fill('alpha work');
    await d.locator('.pal .pi.on[data-key="prog-alpha"]').waitFor();
    await d.keyboard.press('Escape');
    await d.locator('.pal').waitFor({ state: 'detached' });
    // what it crosses is in the thread's menu under Detalles
    await d.goto(base + '/#/card/prog-alpha'); await threadDetails(d);
    await d.locator('.cmpop .mfacts p', { hasText: `${L.crosses}: prog-wide` }).waitFor();
    await d.keyboard.press('Escape');
    const listing = (await cli('prog-alpha','board')).stdout;
    assert.match(listing,/alpha work/); assert.match(listing,/wide work/);
  });
  await step('a thread opens at its readable address; the old #/card/<id> link still opens it; a shared name falls back to the id', d, async () => {
    // like session "customer-043" titled "prog-tablero": the tmux name and the name in the list differ
    assert.equal((await api('/api/cards/prog-narrow', 'PATCH', { title: 'Tablero Público' })).status, 200);
    await d.goto(base + '/#/');
    const link = d.locator(`${rowSel('prog-narrow')} a.t`);
    await until(async () => (await link.getAttribute('href')) === '#/card/tablero-publico');
    assert.equal(await link.innerText(), tr('Tablero Público'));
    await link.click();
    await d.waitForURL('**/#/card/tablero-publico'); await d.locator('.thead h1', { hasText: tr('Tablero Público') }).waitFor();
    await d.reload(); await d.locator('.thead h1', { hasText: tr('Tablero Público') }).waitFor();
    assert.ok(d.url().endsWith('#/card/tablero-publico'));
    // a link sent before (WhatsApp notice, push notification) names the id: it opens the same thread, then the bar reads well
    await d.goto(base + '/#/inbox'); await d.locator('.ptv').waitFor();
    await d.goto(base + '/#/card/prog-narrow'); await d.locator('.thead h1', { hasText: tr('Tablero Público') }).waitFor();
    await d.waitForURL('**/#/card/tablero-publico');
    // two cards with the same name: neither takes the readable address
    assert.equal((await api('/api/cards/prog-quiet', 'PATCH', { title: 'Tablero Público' })).status, 200);
    await d.goto(base + '/#/');
    await until(async () => (await link.getAttribute('href')) === '#/card/prog-narrow' && (await d.locator(`${rowSel('prog-quiet')} a.t`).getAttribute('href')) === '#/card/prog-quiet');
    for (const id of ['prog-narrow', 'prog-quiet']) assert.equal((await api(`/api/cards/${id}`, 'PATCH', { title: id })).status, 200);
    await until(async () => (await link.getAttribute('href')) === '#/card/prog-narrow');
  });
  await step('delivery: Terminó with the dot in Para ti, opening clears it and the thread rests; Falta algo reaches the pane', d, async () => {
    const html = join(dir, 'files', 'entrega.html'); const pdf = join(dir, 'files', 'informe.pdf');
    const reason = 'Reporte listo y probado en el navegador';
    await cli('prog-wide','card','done','--reason', reason,'--result', html);
    await cli('prog-wide','card','link','--title','Informe PDF','--url', pdf);
    await until(async () => { const c = await cardOf('prog-wide'); return c.why === 'finished' && c.dot && c.turn === 'you' && c.column === 0 && c.line === reason; });
    assert.equal((await cardOf('prog-wide')).delivery.result, html);
    await d.goto(base + '/#/');
    await d.locator(`${rowSel('prog-wide')}[data-status="done"] .g .fdot`).waitFor();
    await d.goto(base + '/#/inbox');
    // what finished waits folded in Terminado
    await d.locator('.g-done .tg[aria-expanded="false"]').click();
    const r = d.locator('.g-done .ntc[data-id="c:prog-wide"]');
    await r.waitFor();
    assert.equal(await r.locator('.nb > p').first().innerText(), `${L.why.finished}: ${reason}`);
    await snap(d, 'para-ti-terminada');
    const href = `/api/cards/prog-wide/file?path=${encodeURIComponent(html)}`;
    assert.equal(await r.getByRole('link', { name: tr('Abrir entrega') }).getAttribute('href'), href);
    const page = await d.request.get(base + href);
    assert.equal(page.status(), 200); assert.match(page.headers()['content-type'], /^text\/html/); assert.match(page.headers()['content-security-policy'], /sandbox/);
    assert.match(await page.text(), /Entrega E2E/);
    // the notice opens the thread, and opening it is the Visto
    const seen = d.waitForResponse(res => res.url().endsWith('/api/cards/prog-wide/seen') && res.request().method() === 'POST');
    await r.getByRole('link', { name: tr('Abrir'), exact: true }).click();
    await d.waitForURL('**/#/card/prog-wide'); assert.equal((await seen).status(), 200);
    await until(async () => { const c = await cardOf('prog-wide'); return !c.dot && c.turn === 'rest' && c.column === 2 && c.why === 'finished'; });
    // the thread holds the delivery: Abrir entrega in its header, its files and links in the panel
    assert.equal(await d.locator('.thead [data-chip="result"]').getAttribute('href'), href);
    assert.equal(await d.locator('.thead [data-chip="result"]').innerText(), tr('Resultado'));
    await fromMenu(d, 'links');
    const pdfLink = d.locator('.dp[data-doc="links"] .sec.links a', { hasText: 'Informe PDF' });
    const pdfFile = await d.request.get(base + await pdfLink.getAttribute('href'));
    assert.equal(pdfFile.status(), 200); assert.equal(pdfFile.headers()['content-type'], 'application/pdf');
    assert.equal(await pdfLink.getAttribute('target'), '_blank');
    await snap(d, 'hilo-entrega-real');
    await d.locator(tr('.dp .dh button[aria-label="Cerrar el panel"]')).click();
    // what is missing is a message to the session ("Escribirle a …"), which closes nothing
    await d.locator('.tbot .say textarea').fill('Falta la gráfica por sucursal');
    await d.locator('.tbot .say textarea').press('Enter');
    await until(async () => (await captureJoined('prog-wide')).includes(tr('ECHO:[OWNER] Falta la gráfica por sucursal')));
    // the session goes back to work: the spinner, and the delivery is no longer the news (Abrir entrega leaves the header)
    await say('prog-wide', 'WORK');
    await until(async () => (await cardOf('prog-wide')).turn === 'working');
    await d.locator('.thead .hg .fspin').waitFor();
    await until(async () => (await headGlyph(d)) === 'work');
    await until(async () => (await d.locator('.thead [data-chip="result"]').count()) === 0);
    await say('prog-wide', 'STOP Agregué la gráfica por sucursal.');
    await until(async () => !/esc to interrupt/.test(await capture('prog-wide')));
    // one server pass after the screen went still, so the next delivery is newer than the last work the board saw
    await new Promise(r => setTimeout(r, 6000));
  });
  await step('delivery: Archivar moves the thread under Archivados; Reabrir brings it back', d, async () => {
    // the owner is not looking at it: an open thread marks a new delivery seen at once (by design)
    await d.goto(base + '/#/');
    await cli('prog-wide','card','done','--reason','Ya con la gráfica por sucursal','--result', join(dir, 'files', 'entrega.html'));
    await until(async () => { const c = await cardOf('prog-wide'); return c.why === 'finished' && c.dot && c.column === 0; });
    // The test-only CLI shell must not keep this tmux session alive
    // after its agent exits, or occupy the name on reopen.
    await tmux('kill-pane', '-t', cliPanes.get('prog-wide'));
    cliPanes.delete('prog-wide');
    await seenOpen(d, 'prog-wide');
    // Forge: Archivar is in the thread's ⋯
    await threadMenu(d);
    await d.locator('.cmpop [role="menuitem"]', { hasText: tr('Archivar') }).click();
    await until(async () => (await cardOf('prog-wide')).closedAt || await d.locator('.cdlg').count());
    if (await d.locator('.cdlg').count()) {
      await d.locator('.cdlg h2', { hasText: tr('Archivar') }).waitFor();
      await d.locator('.cdlg .btn', { hasText: tr('Archivar') }).click();
    }
    // iteration 11: Programas is Para ti, Trabajando, En reposo, Archivadas (index 3)
    await until(async () => { const c = await cardOf('prog-wide'); return !!c.closedAt && c.column === 3; });
    // archiving the open thread goes back home; the row leaves the folder's live rows
    await until(() => !new URL(d.url()).hash.startsWith('#/card/'));
    await d.locator(rowSel('prog-alpha')).waitFor();
    assert.equal(await d.locator('.fold[data-folder="programas"] > .row[data-id="prog-wide"]').count(), 0);
    await until(async () => (await folderRows(d, 'programas')).length === openCount(await state(), 'programas'));
    // iteration 11: a note given to a session is closed but never listed, so Archivados counts only cards in State.cards
    const archivedNow = (await state()).cards.filter(c => c.board === 'programas' && c.closedAt).length;
    assert.ok(archivedNow >= 1);
    assert.ok(!(await state()).cards.some(c => c.kind === 'note'), 'no closed note under Archivados');
    await d.locator('.fold[data-folder="programas"] .more[data-archived]', { hasText: tr(`Archivados · ${archivedNow}`) }).click();
    await d.locator(`${rowSel('prog-wide')}.arch`).waitFor();
    await snap(d, 'archivados-real');
    await d.locator(`${rowSel('prog-wide')} a.t`).click();
    await until(async () => (await headGlyph(d)) === 'rest' && !!(await cardOf('prog-wide')).closedAt);
    await threadMenu(d);
    const reopened = d.waitForResponse(response => response.url().endsWith('/api/cards/prog-wide/reopen'));
    await d.locator('.cmpop [role="menuitem"]', { hasText: tr('Reabrir') }).click();
    assert.equal((await reopened).status(), 200);
    await until(async () => { const c = await cardOf('prog-wide'); return c.closedAt === null && c.column === 2 && !c.dot; });
    await d.goto(base + '/#/');
    await d.locator(`.fold[data-folder="programas"] > .row[data-id="prog-wide"][data-status="rest"]`).waitFor();
  });
  await step('list: nothing is dragged and no column is set; only the session decides it is working; its place survives a reload', d, async () => {
    // resting (En reposo)
    const before = await until(async () => (await cardOf('prog-alpha')).column === 2 && 2, 15000);
    // iteration 11: there is no Por hacer anywhere
    assert.equal(await d.getByText('Por hacer').count(), 0);
    // Forge has no drag at all (nothing HTML-draggable); only the session decides it is working
    assert.equal(await d.locator('[draggable="true"]').count(), 0);
    const toWorking = await api('/api/cards/prog-alpha/move', 'POST', { to: 'working' });
    assert.deepEqual([toWorking.status, toWorking.data], [409, { error: 'only the session decides it is working' }]);
    assert.equal((await api('/api/cards/prog-alpha', 'PATCH', { column: 1 })).status, 400);
    assert.equal((await cardOf('prog-alpha')).column, before);
    await d.reload(); await until(async () => (await d.locator(`${rowSel('prog-alpha')}[data-status="rest"]`).count()) === 1);
    await until(async () => (await folderRows(d, 'programas')).join() === expectedRows(await state(), 'programas').join(), 10000);
  });
  await step('Forge on the real server: opening is the Visto, Para ti one by one, ↑/↓, the list\'s order, Archivar, Reabrir and Borrar', d, async () => {
    const names = ['it10-question', 'it10-seen', 'it10-next-a', 'it10-next-b', 'it10-close'];
    const account = join(dir, 'accounts', 'fakeagent-1');
    const agent = join(dir, 'bin', 'fakeagent');
    for (const name of names) await tmux('new-session', '-d', '-s', name, '-c', dir, `exec env FAKE_HOME=${shellQuote(account)} ${shellQuote(agent)} --model test-model`);
    await until(async () => (await state()).cards.filter(c => names.includes(c.id) && c.session).length === names.length, 15000);
    for (const name of ['it10-seen', 'it10-next-a', 'it10-next-b']) await cli(name, 'card', 'done', '--reason', `${name} listo`);
    await cli('it10-question', 'ask', '--recommendation', 'Si', '¿Seguimos con la prueba?');
    await until(async () => {
      const s = await state();
      return ['it10-seen', 'it10-next-a', 'it10-next-b', 'it10-question'].every(id => s.cards.find(c => c.id === id)?.column === 0);
    }, 15000);
    // a question keeps a session in Para ti: the server refuses to rest it (Forge has no drag; opening is the Visto)
    const refused = await api('/api/cards/it10-question/move', 'POST', { to: 'rest', before: null });
    assert.deepEqual([refused.status, refused.data], [409, { error: 'has open questions' }]);
    assert.equal((await cardOf('it10-question')).column, 0);
    await seenOpen(d, 'it10-seen');
    await until(async () => (await cardOf('it10-seen')).column === 2);
    // the server still serves the inbox order (/api/next), and a seen card keeps its successor
    const follower = (await api('/api/next?after=it10-next-a')).data.cardId;
    assert.ok(follower && follower !== 'it10-next-a');
    await seenOpen(d, 'it10-next-a');
    await until(async () => (await cardOf('it10-next-a')).column === 2);
    assert.equal((await api('/api/next?after=it10-next-a')).data.cardId, follower, 'the served successor survives Visto');
    // Para ti one decision at a time: S answers the decision shown and the next one takes its place
    await todas(d);
    const total = await d.locator('.ptl .it[data-q]').count();
    await qrows(d, 'c:it10-question').click();
    await d.locator('.dec h2', { hasText: tr('¿Seguimos con la prueba?') }).waitFor();
    await d.locator('.ptv .oh h1').click();
    await d.keyboard.press(L.yesKey.toLowerCase());
    await until(async () => (await captureJoined('it10-question')).includes(`ECHO:[OWNER] Sobre «¿Seguimos con la prueba?»: ${L.yes}`));
    await d.locator('.dec h2', { hasText: tr('¿Seguimos con la prueba?') }).waitFor({ state: 'detached' });
    if (total > 1) await d.locator('.dec .prog span', { hasText: new RegExp(` ${byLang('de', 'of')} ${total - 1}$`) }).waitFor();
    // ↑/↓ outside text fields walk the list as it shows
    // (opening a finished thread is its Visto: it rests and takes its resting place first; the walk follows the list
    // as it shows at each key)
    await d.goto(base + '/#/card/it10-next-b');
    await d.locator('.thead[data-id="it10-next-b"]').waitFor();
    await d.locator(`${rowSel('it10-next-b')}[data-status="rest"]`).waitFor();
    await d.locator('.thead .hg').click(); // (the title opens the thread's menu)
    const listIds = () => d.locator('.side .row[data-id]').evaluateAll(rs => rs.map(r => r.dataset.id));
    const ids = await listIds();
    const at = ids.indexOf('it10-next-b');
    assert.ok(at >= 0 && at < ids.length - 1, `it10-next-b in the list: ${ids}`);
    await d.keyboard.press('ArrowDown');
    await d.locator(`.thead[data-id="${ids[at + 1]}"]`).waitFor();
    const now = await listIds();
    const above = now[now.indexOf(ids[at + 1]) - 1];
    await d.keyboard.press('ArrowUp');
    await d.locator(`.thead[data-id="${above}"]`).waitFor();
    // the order is Forge's own (working, finished unread, needs the owner, then the rest), also after a reload
    await d.reload();
    await until(async () => (await folderRows(d, 'programas')).join() === expectedRows(await state(), 'programas').join(), 10000).catch(async () => { const s = await state(); throw new Error(`folder order: shown ${(await folderRows(d, 'programas')).join()} expected ${expectedRows(s, 'programas').join()} mode ${JSON.stringify(s.lists?.folders?.programas?.mode)} glyphs ${expectedRows(s, 'programas').map(id => glyphOf(s, s.cards.find(c => c.id === id))).join()}`); });
    await until(async () => !!JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).cards['it10-close']?.resumeId, 15000);
    await d.goto(base + '/#/card/it10-close');
    await d.locator('.thead[data-id="it10-close"]').waitFor(); await threadMenu(d);
    await d.getByRole('menuitem', { name: tr('Archivar') }).click();
    if (await d.getByRole('alertdialog').waitFor({ state: 'visible', timeout: 1000 }).then(() => true).catch(() => false)) await d.getByRole('alertdialog').getByRole('button', { name: tr('Archivar') }).click();
    await until(async () => (await cardOf('it10-close'))?.column === 3);
    assert.ok(!(await tmux('list-sessions', '-F', '#{session_name}')).split('\n').includes('it10-close'), 'Archivar ended the fake CLI and its private tmux session');
    await until(async () => !!(await cardOf('it10-close'))?.canWake, 15000);
    await d.goto(base + '/#/card/it10-close');
    await d.locator('.thead[data-id="it10-close"]').waitFor(); await threadMenu(d);
    const reopening = d.waitForResponse(response => response.url().endsWith('/api/cards/it10-close/reopen'), { timeout: 10000 });
    await d.getByRole('menuitem', { name: tr('Reabrir') }).click();
    assert.equal((await reopening).status(), 200, 'Reabrir accepted the saved conversation');
    await until(async () => (await cardOf('it10-close'))?.session === 'it10-close', 15000);
    // The resumed CLI paints after tmux reattaches the session: wait for it like every other pane read.
    await until(async () => /RESUMED:/.test(await capture('it10-close')), 15000);
    assert.match(await capture('it10-close'), /RESUMED:/);
    // Borrar asks once, working or not: it says it stops, and it can be restored for 30 days
    await say('it10-close', 'WORK');
    await until(async () => !!(await cardOf('it10-close'))?.workActive, 15000);
    await threadMenu(d);
    await d.getByRole('menuitem', { name: tr('Borrar') }).click();
    assert.equal(await d.getByRole('alertdialog').locator('p').innerText(), L.confirmDeleteBody);
    const deletingWorking = d.waitForRequest(request => request.method() === 'DELETE' && request.url().endsWith('/api/cards/it10-close'), { timeout: 10000 });
    await d.getByRole('alertdialog').getByRole('button', { name: tr('Borrar') }).click();
    assert.equal((await deletingWorking).postDataJSON().force, true, 'a confirmed Borrar sends force');
    await until(async () => !(await cardOf('it10-close')));
    await d.reload();
    assert.ok(!(await state()).cards.some(c => c.id === 'it10-close'));
    assert.ok(!(await tmux('list-sessions', '-F', '#{session_name}')).split('\n').includes('it10-close'), 'Borrar ended the reopened fake session');
    // a session that does not work: the same question, and the server removes it from every list
    await d.goto(base + '/#/card/it10-next-b');
    await d.locator('.thead[data-id="it10-next-b"]').waitFor();
    // a fake agent counts as working for 60 s after its last activity
    await until(async () => (await cardOf('it10-next-b')).workActive === false, 90000);
    await threadMenu(d);
    await d.getByRole('menuitem', { name: tr('Borrar') }).click();
    assert.equal(await d.getByRole('alertdialog').locator('p').innerText(), L.confirmDeleteBody);
    const deletingResting = d.waitForRequest(request => request.method() === 'DELETE' && request.url().endsWith('/api/cards/it10-next-b'), { timeout: 10000 });
    const deletedResting = d.waitForResponse(response => response.request().method() === 'DELETE' && response.url().endsWith('/api/cards/it10-next-b'), { timeout: 10000 });
    await d.getByRole('alertdialog').getByRole('button', { name: tr('Borrar') }).click();
    assert.equal((await deletingResting).postDataJSON().force, true, 'the question said it stops the session, so force goes');
    assert.equal((await deletedResting).status(), 204);
    await until(async () => !(await cardOf('it10-next-b')));
    await toast(d, `${tr('Borrada.')}${L.forge.restore}`);
    for (const name of names.filter(name => name !== 'it10-close' && name !== 'it10-next-b')) {
      const card = await cardOf(name);
      assert.equal((await api(`/api/cards/${name}`, 'DELETE', { sessionId: card.sessionId, sessionCreated: card.sessionCreated, force: true })).status, 204);
    }
  });
  await step('phone: the thread has no stage selector; its ⋯ names the agent under Detalles', p, async () => {
    await p.goto(base + '/#/card/prog-alpha'); await p.locator('.xterm-screen').waitFor();
    await threadDetails(p);
    await p.locator('.cmpop .mfacts p', { hasText: 'Fake Agent' }).waitFor();
    assert.equal(await p.getByLabel('Etapa').count(), 0); assert.equal(await p.locator('.main select, .cmpop select').count(), 0);
    assert.doesNotMatch(await p.locator('.cmpop').innerText(), /Etapa/);
    await p.keyboard.press('Escape');
    await p.locator('.cmpop').waitFor({ state: 'detached' });
  });
  await step('upload: drop an image and a pdf on the real terminal, paths typed in order without Enter', d, async () => {
    await d.goto(base + '/#/card/prog-alpha'); await d.locator('.xterm-screen').waitFor();
    // the agent is ready (round 4: the phone that showed this pane last fits it, and the narrower window's reflow
    // can push the first line into tmux's history, so the pane is read with its history)
    await until(async () => (await captureJoined('prog-alpha')).includes('PROMPT:ready'));
    // the desktop takes the window back from the phone (as the owner does with "Usar este tamaño"): the steps that
    // follow select and copy on the desktop's own screen
    if (await d.locator('.tbar.held').waitFor({ timeout: 3000 }).then(() => true).catch(() => false)) {
      await d.locator('.tbar.held button', { hasText: tr('Usar este tamaño') }).click();
      await d.locator('.tbar.held').waitFor({ state: 'detached' });
    }
    const before = new Set(await uploads());
    const echoes = (await capture('prog-alpha')).split('ECHO:').length;
    await d.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['PNG-E2E-BYTES'], 'foto.png', { type: 'image/png' }));
      dt.items.add(new File(['%PDF-1.4 e2e'], 'informe de octubre.pdf', { type: 'application/pdf' }));
      const target = document.querySelector('.term');
      target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      window.__forjaDrop = dt;
    });
    await d.locator('.tdrop', { hasText: tr('Suelta para enviar a la sesión') }).waitFor();
    await snap(d, 'soltar-en-terminal-real');
    await d.evaluate(() => document.querySelector('.term').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.__forjaDrop })));
    await toast(d, tr('Listo: la ruta quedó escrita en la terminal'));
    const added = await until(async () => { const now = (await uploads()).filter(f => !before.has(f)); return now.length === 2 && now; });
    const png = added.find(f => f.endsWith('-foto.png')); const pdf = added.find(f => f.endsWith(tr('-informe-de-octubre.pdf')));
    assert.ok(png && pdf, `uploaded: ${added.join(', ')}`);
    assert.equal(await readFile(png, 'utf8'), 'PNG-E2E-BYTES'); assert.equal(await readFile(pdf, 'utf8'), '%PDF-1.4 e2e');
    // typed, not submitted: the agent has not received a line yet
    await new Promise(r => setTimeout(r, 700));
    assert.equal((await capture('prog-alpha')).split('ECHO:').length, echoes, 'no Enter was sent with the paths');
    await tmux('send-keys', '-t', 'prog-alpha', 'Enter');
    // capture-pane drops the trailing space the server types after the last path
    await until(async () => (await captureJoined('prog-alpha')).includes(`ECHO:${png} ${pdf}`));
    await snap(d, 'rutas-en-terminal-real');
  });
  await step('upload: a pasted image arrives as pegado-…png', d, async () => {
    // Both uploads show the same confirmation. Wait for the first to clear
    // so Enter cannot race the second upload's terminal paste.
    await d.locator('.toast.show').waitFor({ state: 'hidden' });
    const before = new Set(await uploads());
    await d.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['SCREENSHOT-E2E'], 'image.png', { type: 'image/png' }));
      document.querySelector('.xterm-helper-textarea').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    });
    const [file] = await until(async () => { const now = (await uploads()).filter(f => !before.has(f)); return now.length === 1 && now; });
    assert.match(file, /-pegado-\d{8}-\d{6}\.png$/);
    assert.equal(await readFile(file, 'utf8'), 'SCREENSHOT-E2E');
    await toast(d, tr('Listo: la ruta quedó escrita en la terminal'));
    await tmux('send-keys', '-t', 'prog-alpha', 'Enter');
    await until(async () => (await captureJoined('prog-alpha')).includes(`ECHO:${file}`));
  });
  await step('upload: the paperclip on the phone', p, async () => {
    await p.goto(base + '/#/card/customer-008'); await p.locator('.xterm-screen').waitFor();
    const before = new Set(await uploads());
    const [chooser] = await Promise.all([p.waitForEvent('filechooser'), p.locator('.tclip').click()]);
    assert.ok(chooser.isMultiple());
    await chooser.setFiles({ name: 'notas.txt', mimeType: 'text/plain', buffer: Buffer.from('notas e2e') });
    const [file] = await until(async () => { const now = (await uploads()).filter(f => !before.has(f)); return now.length === 1 && now; });
    assert.match(file, /-notas\.txt$/);
    // the file is saved before its path is typed: Enter only after the server answered
    await toast(p, tr('Listo: la ruta quedó escrita en la terminal'));
    await tmux('send-keys', '-t', 'customer-008', 'Enter');
    await until(async () => (await captureJoined('customer-008')).includes(`ECHO:${file}`));
  });
  await step('upload: a 56 MB recording goes in chunks to the real server; its exact bytes land and the path is typed', d, async () => {
    const size = 56 * 1024 * 1024;
    const pattern = (i) => (i * 31 + (i >> 13)) & 255;
    const expected = createHash('sha256');
    for (let at = 0; at < size; at += 1024 * 1024) { const block = Buffer.alloc(1024 * 1024); for (let i = 0; i < block.length; i++) block[i] = pattern(at + i); expected.update(block); }
    await d.goto(base + '/#/card/prog-alpha'); await d.locator('.xterm-screen').waitFor();
    const before = new Set(await uploads());
    const echoes = (await capture('prog-alpha')).split('ECHO:').length;
    await d.evaluate((n) => {
      const bytes = new Uint8Array(n);
      for (let i = 0; i < n; i++) bytes[i] = (i * 31 + (i >> 13)) & 255;
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'nota de voz.m4a', { type: 'audio/mp4' }));
      window.__forjaBig = dt;
    }, size);
    // the previous step's "Listo" must be gone, or it would answer for this upload
    await d.locator('.toast.show').waitFor({ state: 'detached', timeout: 10000 });
    const started = Date.now();
    await d.evaluate(() => document.querySelector('.term').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.__forjaBig })));
    await d.locator('.toast.show', { hasText: tr('Listo: la ruta quedó escrita en la terminal') }).waitFor({ timeout: 30000 });
    const ms = Date.now() - started;
    console.log(`56 MB upload through the real server (Chromium, one client): ${ms} ms, ${(56 / (ms / 1000)).toFixed(0)} MB/s`);
    const [file] = await until(async () => { const now = (await uploads()).filter(f => !before.has(f)); return now.length === 1 && now; });
    assert.match(file, /-nota-de-voz\.m4a$/);
    assert.equal(createHash('sha256').update(await readFile(file)).digest('hex'), expected.digest('hex'), 'the exact bytes');
    assert.ok(!existsSync(join(dir, 'uploads', '.partial')) || !(await readdir(join(dir, 'uploads', '.partial'))).length, 'no partial file left');
    assert.equal(await d.locator('.termbox .upbar').count(), 0, 'the bar leaves');
    await new Promise(r => setTimeout(r, 500));
    assert.equal((await capture('prog-alpha')).split('ECHO:').length, echoes, 'no Enter was sent with the path');
    await tmux('send-keys', '-t', 'prog-alpha', 'Enter');
    await until(async () => (await captureJoined('prog-alpha')).includes(`ECHO:${file}`));
    await d.evaluate(() => { delete window.__forjaBig; });
  });
  await step('copy out: tmux selection reaches the clipboard through OSC 52', d, async () => {
    // the owner's tmux: mouse on, clipboard to the outer terminal
    await tmux('set', '-g', 'mouse', 'on'); await tmux('set', '-s', 'set-clipboard', 'external');
    await d.goto(base + '/#/card/prog-alpha'); await d.locator('.xterm-screen').waitFor();
    await d.evaluate(() => navigator.clipboard.writeText(''));
    // a buffer tmux sends to the clipboard of the client attached to this pane (the desktop browser)
    await p.goto(base + '/#/inbox');
    // round 4: every page fits, so the desktop page is not always the newest client of this pane (the phone's socket
    // may still be closing): the buffer goes to each client attached to it, the desktop page among them
    const clients = await until(async () => (await tmux('list-clients', '-t', '=prog-alpha:', '-F', '#{client_name}')).split('\n').filter(Boolean));
    for (const client of clients) await tmux('set-buffer', '-w', '-t', client, 'copiado desde tmux ñ');
    await until(async () => (await d.evaluate(() => navigator.clipboard.readText())) === tr('copiado desde tmux ñ'));
    await toast(d, tr('Copiado'));
    // a mouse drag in the browser terminal: tmux selects in copy mode and copies on release
    await tmux('send-keys', '-t', 'prog-alpha', '-l', 'COPY-ME-123'); await tmux('send-keys', '-t', 'prog-alpha', 'Enter');
    await until(async () => (await d.locator('.xterm-screen').innerText()).includes('ECHO:COPY-ME-123'));
    await d.evaluate(() => navigator.clipboard.writeText(''));
    const rowsLoc = d.locator('.xterm-rows > div');
    const texts = await rowsLoc.allInnerTexts();
    const index = texts.findLastIndex(t => t.includes('ECHO:COPY-ME-123'));
    const box = await rowsLoc.nth(index).boundingBox();
    const cols = Number(await tmux('display-message', '-p', '-t', 'prog-alpha', '#{window_width}'));
    const screen = await d.locator('.xterm-screen').boundingBox();
    const cell = screen.width / cols;
    const start = texts[index].indexOf('ECHO:COPY-ME-123');
    await d.mouse.move(box.x + (start + 0.5) * cell, box.y + box.height / 2);
    await d.mouse.down();
    // tmux (mode-keys emacs, the owner's setting) leaves out the cell under the pointer, so the drag ends one cell past the text, as a person does.
    await d.mouse.move(box.x + (start + 16.5) * cell, box.y + box.height / 2, { steps: 10 });
    await d.mouse.up();
    await until(async () => (await d.evaluate(() => navigator.clipboard.readText())).includes('ECHO:COPY-ME-123'), 5000);
    await snap(d, 'copiado-real');
  });
  await step('copy out: Ctrl+C copies a native selection, without one it is ^C', d, async () => {
    await d.evaluate(() => navigator.clipboard.writeText(''));
    const rowsLoc = d.locator('.xterm-rows > div');
    const texts = await rowsLoc.allInnerTexts();
    const box = await rowsLoc.nth(texts.findLastIndex(t => t.includes('ECHO:COPY-ME-123'))).boundingBox();
    // Shift+drag selects in the browser even while tmux owns the mouse
    await d.keyboard.down('Shift');
    await d.mouse.move(box.x + 2, box.y + box.height / 2); await d.mouse.down();
    await d.mouse.move(box.x + 200, box.y + box.height / 2, { steps: 8 }); await d.mouse.up();
    await d.keyboard.up('Shift');
    const sent = framesSent.length;
    await d.keyboard.press('Control+c');
    await until(async () => (await d.evaluate(() => navigator.clipboard.readText())).includes('ECHO:COPY'));
    await new Promise(r => setTimeout(r, 300));
    assert.ok(!framesSent.slice(sent).some(f => f.includes('\\u0003')), 'a selection copy sends nothing to the session');
    await d.keyboard.press('Control+c');
    await until(async () => framesSent.slice(sent).some(f => f === JSON.stringify({ type: 'input', data: '\u0003' })));
    // the fake agent keeps the ^C in its line: submit it so later checks start clean
    await tmux('send-keys', '-t', 'prog-alpha', 'Enter');
  });
  await step('Review threads: a waiting reviewer is for you, 3 silent days archive, asleep is an icon, hidden never shows', d, async () => {
    await d.goto(base + '/#/');
    await d.locator(rowSel('customer-016')).waitFor();
    await until(async () => { const s = await state(); const at = id => s.cards.find(c => c.id === id)?.column; return at('customer-008') === 0 && at('customer-016') === 0 && at('customer-014') === 2 && at('customer-027') === 2 && at('customer-011') === 3 && at('customer-039') === 3; });
    // beta asks (the ? ring), gamma's customer waits (the blue dot), eps rests with its time, orbita sleeps (the moon)
    const statusOf = id => d.locator(rowSel(id)).getAttribute('data-status');
    await until(async () => [await statusOf('customer-008'), await statusOf('customer-016'), await statusOf('customer-014'), await statusOf('customer-027')].join() === 'ask,done,rest,sleep');
    assert.deepEqual(await folderRows(d, 'clientes'), expectedRows(await state(), 'clientes'));
    assert.equal(await d.locator('.fold[data-folder="clientes"] .more[data-archived]').innerText(), tr('Archivados · 2'));
    // the customer wrote last 40 min ago and its session (asleep) has not worked since: the owner's turn
    const gamma = await cardOf('customer-016');
    assert.deepEqual([gamma.turn, gamma.why, gamma.dot, gamma.asleep, gamma.canWake, gamma.since], ['you', 'customer', true, true, true, JSON.parse(await readFile(join(dir, 'customers.json'), 'utf8')).sessions['customer-016'].waitingSince]);
    const rowOf = id => d.locator(rowSel(id));
    // a row says two things: the customer's name and its one glyph (or its time at rest)
    assert.equal(await rowOf('customer-016').locator('a.t').innerText(), 'Gamma · Parser');
    assert.equal(await rowOf('customer-016').locator('.g .fdot').count(), 1);
    assert.equal(await rowOf('customer-008').locator('.g .fq').count(), 1);
    assert.equal(await rowOf('customer-014').locator('.ago').count(), 1);
    // what waits is the customer's (round 4: no row preview; the row's dot says it waits)
    assert.equal(gamma.customer?.lastText, tr('¿Está disponible el parche para la rama de prueba?'));
    await rowOf('customer-016').hover();
    await d.waitForTimeout(700);
    assert.equal(await d.locator('.hc').count(), 0, 'no hover preview');
    await d.mouse.move(900, 450);
    // the moon is the one glyph of a sleeping thread that needs nothing (gamma's waiting customer takes its place)
    for (const [id, moon] of [['customer-027', 1], ['customer-016', 0], ['customer-014', 0], ['customer-008', 0]]) assert.equal(await rowOf(id).locator('.fmoon').count(), moon, `${id} moon`);
    // a hidden synthetic session runs but never shows
    assert.match(await tmux('list-sessions', '-F', '#{session_name}'), /customer-036/);
    assert.equal(await rowOf('customer-036').count(), 0);
    assert.ok(!(await state()).cards.some(c => c.id === 'customer-036'));
    await expectSignals(d);
    assert.equal(await d.locator('[draggable="true"]').count(), 0);
    const patched = await api('/api/cards/customer-016', 'PATCH', { column: 2 });
    assert.equal(patched.status, 400); assert.deepEqual(patched.data, { error: 'derived board' });
    await snap(d, 'clientes-real');
    await d.locator('.fold[data-folder="clientes"] .more[data-archived]').click();
    await rowOf('customer-011').waitFor();
    // archived: the name and how long ago, nothing else
    for (const id of ['customer-011', 'customer-039']) {
      assert.equal(await rowOf(id).getAttribute('class').then(c => c.split(' ').includes('arch')), true, `${id} is archived`);
      assert.equal(await rowOf(id).locator('.g').count(), 0, `${id} shows only its time`);
    }
    await snap(d, 'clientes-archivados-real');
  });
  await step('outside questions: answered in the thread through the hook, dismissed for good', d, async () => {
    await todas(d);
    // a fresh outside ask of a session with a card is that card's question: its own decision, titled by its label;
    // the customer's last message was answered (ours, 4 min ago), so the session waits on the owner, not the customer
    const qOf = async text => (await until(async () => (await state()).inbox.find(item => item.id === 'c:customer-008')?.questions.find(q => q.text === text))).id;
    const r = d.locator(`.ptl .it[data-id="c:customer-008"][data-q="${await qOf('¿Comparto el parche hoy?')}"]`);
    await r.waitFor();
    assert.equal(await r.locator('.itb > span').innerText(), tr('Incidencia del proyecto'));
    assert.equal(await row(d, 'x:issue-1').count(), 0);
    await r.click();
    await d.locator('.dec .ql', { hasText: tr('Incidencia del proyecto') }).waitFor();
    assert.equal(await d.locator('.dec h2').innerText(), tr('¿Comparto el parche hoy?'));
    assert.match(await d.locator('.dec .from').innerText(), /Beta · Editor/);
    assert.match(await d.locator('.dec .qw').innerText(), byLang(/^Espera tu respuesta desde /, /^Waiting for your reply since /));
    // a typed answer is given in the thread: the pinned card's own box answers it (owner GO 2026-12-02), delivered at once (2026-12-03)
    await d.locator('.dec a.b', { hasText: tr('Responder en el hilo') }).click();
    await d.waitForURL(/#\/card\//);
    const pinned = d.locator('.qp', { hasText: tr('¿Comparto el parche hoy?') });
    await pinned.waitFor();
    await pinned.locator('.qbox textarea').fill('Sí, compártelo hoy');
    await pinned.locator('.qsend').click();
    await until(async () => JSON.parse(await readFile(join(dir, 'answered.json'), 'utf8').catch(() => 'null'))?.[0] === 'issue-1');
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'answered.json'), 'utf8')), ['issue-1', 'Sí, compártelo hoy']);
    // The answered ask leaves; its nine-day-old open ask still keeps the card in Para ti.
    await until(async () => {
      const inbox = (await state()).inbox;
      return !inbox.some(item => item.id === 'x:issue-1') && inbox.some(item => item.id === 'c:customer-008' && !item.old && item.questions.some(q => q.old));
    });
    await until(async () => (await cardOf('customer-008')).column === 0);
    // a page question: what it is, "Ver página", and in the panel a page from elsewhere opens in its own tab
    await todas(d);
    const page = qrows(d, 'x:page-1');
    await page.waitFor();
    assert.equal(await page.locator('.itb > span').innerText(), 'Compilaciones', 'titled by its label');
    await page.click();
    await d.locator('.dec .ql', { hasText: 'Compilaciones' }).waitFor();
    assert.equal(await d.locator('.dec h2').innerText(), tr('Página para decidir: plan compilaciones'));
    assert.equal(await d.locator('.dec .btns a[href^="http"], .dec .yn').count(), 0, 'no link and no bare Sí / No');
    await d.locator('.dec [data-page]').click();
    await d.locator('.dp .pgx b', { hasText: tr('No se puede mostrar aquí') }).waitFor();
    assert.equal(await d.locator('.dp .pgx a').getAttribute('href'), 'https://example.test/pages/plan-compilaciones');
    // The old but still-open decision remains actionable in Para ti, with the ? ring.
    assert.equal((await cardOf('customer-008')).dot, true);
    await todas(d);
    const oldRow = d.locator(`.ptl .it[data-id="c:customer-008"][data-q="${await qOf('¿Sigue pendiente el cambio de septiembre?')}"]`);
    await oldRow.waitFor();
    assert.equal(await oldRow.locator('.fq').count(), 1);
    await oldRow.click();
    await d.locator('.dec h2', { hasText: tr('¿Sigue pendiente el cambio de septiembre?') }).waitFor();
    assert.equal(await d.locator('.dec .btns .yn').count(), 2, 'Sí / No in place');
    await snap(d, 'pregunta-antigua-abierta');
    // Ya no aplica closes an outside question for good (the hook closes its record)
    await d.goto(base + '/#/inbox/x:issue-2');
    await d.locator('.dec[data-id="x:issue-2"]').getByRole('button', { name: tr('Ya no aplica') }).click();
    await until(async () => !(await state()).inbox.some(item => item.id === 'x:issue-2'));
    await d.reload(); await todas(d);
    assert.equal(await row(d, 'x:issue-2').count(), 0, 'dismissed for good');
  });
  let stopAt = 0;
  await step('spinner: only while the agent works; the moment it stops it rests', d, async () => {
    await until(async () => (await cardOf('prog-work')).turn !== 'working', 60000);
    await seenOpen(d, 'prog-work');
    await until(async () => { const c = await cardOf('prog-work'); return !c.dot && c.turn === 'rest'; });
    await d.goto(base + '/#/');
    const r = d.locator(rowSel('prog-work'));
    await until(async () => (await r.getAttribute('data-status')) === 'rest');
    assert.equal(await r.locator('.fspin').count(), 0);
    await say('prog-work', 'WORK');
    await until(async () => (await r.getAttribute('data-status')) === 'work' && (await r.locator('.g .fspin').count()) === 1, 15000);
    assert.equal(await r.locator('.g .fspin').evaluate(el => getComputedStyle(el).animationName), 'spin');
    const c = await cardOf('prog-work');
    assert.deepEqual([c.turn, c.why, c.dot], ['working', null, false]);
    assert.ok(!(await state()).inbox.some(item => item.cardId === 'prog-work'));
    await expectSignals(d);
    await snap(d, 'trabajando-spinner');
    await say('prog-work', `STOP ${WORK_SAID}`);
    stopAt = Date.now();
    await until(async () => !/esc to interrupt/.test(await capture('prog-work')));
    // Once the work stops without a question, the row rests with no spinner or owner dot.
    await until(async () => (await r.getAttribute('data-status')) === 'rest', 15000);
    assert.ok(Date.now() - stopAt < 15000, `stopped after ${Math.round((Date.now() - stopAt) / 1000)} s`);
    assert.equal(await r.locator('.fspin').count(), 0);
    assert.deepEqual(await cardOf('prog-work').then(c => [c.turn, c.why, c.dot, c.column]), ['rest', 'stopped', false, 2]);
  });
  await step('waiting for an own background agent stays in Trabajando until the wait ends', d, async () => {
    await say('prog-work', 'WAIT');
    const enteredAt = Date.now();
    await until(async () => (await cardOf('prog-work')).turn === 'working', 5000);
    console.log(`TIMING waiting entry ${Date.now() - enteredAt} ms`);
    assert.ok(Date.now() - enteredAt < 2000, `waiting entry took ${Date.now() - enteredAt} ms`);
    // (the 10 points, 9: the row follows the server's `activity`: the ring in a turn, the clock while it only waits)
    const shows = async (page) => { const s = await state(); const want = glyphOf(s, s.cards.find(c => c.id === 'prog-work')); return ['work', 'wait'].includes(want) && (await page.locator(rowSel('prog-work')).getAttribute('data-status')) === want; };
    await until(async () => shows(d));
    await snap(d, 'esperando-agente-propio');
    await p.goto(base + '/#/');
    await until(async () => shows(p));
    await snap(p, 'esperando-agente-propio');
    await say('prog-work', `STOP ${WORK_SAID}`);
    const leftAt = Date.now();
    await until(async () => (await cardOf('prog-work')).turn !== 'working', 5000);
    console.log(`TIMING waiting exit ${Date.now() - leftAt} ms`);
    assert.ok(Date.now() - leftAt < 2000, `waiting exit took ${Date.now() - leftAt} ms`);
  });
  await step('an owned cx waiter stays in Trabajando only while its fake unit and Codex live', d, async () => {
    await say('prog-work', 'LANE');
    await until(async () => (await cardOf('prog-work')).turn === 'working', 5000);
    // (the 10 points, 9: the card stays in Trabajando (`turn`), and the row draws what the server's `activity` says: the
    // ring in a turn, the clock while it waits on a job the task inventory verifies, else nothing but its time; this
    // fake lane is not in the inventory, so the server says `none`)
    const shows = async (page) => { const s = await state(); const want = glyphOf(s, s.cards.find(c => c.id === 'prog-work')); return (await page.locator(rowSel('prog-work')).getAttribute('data-status')) === want; };
    await until(async () => shows(d));
    await snap(d, 'carril-propio-activo');
    await until(async () => shows(p));
    await snap(p, 'carril-propio-activo');
    console.log(`LANE_WAITER activity ${JSON.stringify((await cardOf('prog-work')).activity)}`);
    await say('prog-work', 'UNLANE');
    await until(async () => (await cardOf('prog-work')).turn !== 'working', 5000);
  });
  let sleepId = '';
  await step('Para ti keeps decisions and deliveries; stopped sessions rest in their folders', d, async () => {
    // a program that said one sentence closes: its last screen is kept
    await until(async () => (await cardOf('prog-sleep')).lastSaid === SLEEP_SAID, 150000);
    await until(async () => (await api('/api/cards/prog-sleep/screen')).data.text.includes(SLEEP_SAID), 90000);
    const pid = await tmux('display-message', '-p', '-t', '=prog-sleep:', '#{pane_pid}');
    sleepId = JSON.parse(await readFile(join(dir, 'accounts', 'fakeagent-1', 'sessions', `${pid}.json`), 'utf8')).sessionId;
    await tmux('kill-session', '-t', '=prog-sleep');
    await until(async () => { const c = await cardOf('prog-sleep'); return c.session === null && c.why === 'closed' && !c.dot && c.canWake && c.line === SLEEP_SAID && c.column === 2; });
    // a routine runs and ends ok
    await cli(null, 'routine', 'start', 'daily');
    assert.deepEqual(await cardOf('routine-daily').then(c => [c.turn, c.column]), ['working', 1]);
    await cli(null, 'routine', 'done', 'daily', '--summary', 'Todo al día', '--result', 'https://example.test/result');
    await until(async () => { const c = await cardOf('routine-daily'); return c.why === 'done' && c.dot && c.column === 0; });
    // a delivery and a question
    await cli('prog-resize', 'card', 'done', '--reason', 'Tamaños probados en tres pantallas');
    await cli('prog-narrow', 'ask', '--recommendation', tr('Sí'), '¿Cierro el pendiente de temas?');
    // a program never opened, idle at its prompt
    await until(async () => { const c = await cardOf('prog-quiet'); return c.why === 'stopped' && !c.dot && c.column === 2; }, 60000);
    await todas(d);
    await until(async () => {
      await openGroups(d);
      const s = await state();
      const fresh = s.inbox.filter(item => !item.old);
      assert.deepEqual(await freshRows(d), fresh.map(item => item.id).sort());
      for (const item of fresh) {
        // iteration 13: a question is its own decision titled by its label (else its text), in the server's order
        // (2026-12-01); any other row (a notice) says its fixed word first
        const open = item.questions;
        const text = open.length ? await qrows(d, item.id).first().locator('.itb > span').innerText() : await row(d, item.id).first().locator('.nb > p, .itb > span').first().innerText();
        const want = open.length ? open[0].label || open[0].text : null;
        if (open.length ? text !== want : !text.startsWith(PREFIX[item.why])) throw new Error(`${item.id} says "${text}", expected ${open.length ? want : `the prefix ${PREFIX[item.why]}`}`);
      }
      for (const why of ['question', 'finished', 'customer', 'done']) if (!fresh.some(item => item.why === why)) throw new Error(`no ${why} row`);
      // one count everywhere: each decision (a question, or a decision item without one); waiting customers and
      // what finished are not counted
      const decisions = fresh.filter(item => item.priority === 'decision').reduce((n, item) => n + Math.max(1, item.questions.length), 0);
      assert.ok(decisions > 0);
      assert.equal(await d.locator('.nav [data-nav="inbox"] .cnt').innerText(), String(decisions));
      assert.equal(await d.evaluate(() => document.title), `(${decisions}) ${s.tool.name}`);
      assert.equal(await d.locator('.ptv .oh .st').innerText(), L.forge.decisionsN(decisions));
      return true;
    }, 15000);
    const ix = id => d.locator(`.ntcs .ntc[data-id="${id}"] .nb > p`).first().innerText();
    assert.equal(await ix('c:prog-resize'), `${L.why.finished}: Tamaños probados en tres pantallas`);
    assert.equal(await ix('c:routine-daily'), `${L.why.finished}: Todo al día`);
    for (const id of ['c:prog-sleep', 'c:prog-quiet']) assert.equal(await row(d, id).count(), 0, `${id} is outside Para ti`);
    assert.equal(await qrows(d, 'c:prog-narrow').locator('.itb > span').innerText(), '¿Cierro el pendiente de temas?');
    assertCustomerWaitingAge(await ix('c:customer-016'), (await cardOf('customer-016')).since);
    assert.equal(await d.locator('.ntcs .ntc[data-id="c:customer-016"] p.q').innerText(), tr('«¿Está disponible el parche para la rama de prueba?»'));
    await snap(d, 'para-ti-real');
    await d.goto(base + '/#/');
    await d.locator(`${rowSel('prog-sleep')}[data-status="rest"]`).waitFor();
    assert.doesNotMatch(await d.locator(rowSel('prog-sleep')).innerText(), byLang(/Se cerró/, /Closed/));
    await expectSignals(d);
    await snap(d, 'programas-para-ti-real');
    await d.goto(base + '/#/inbox');
  });
  await step('opening a card posts seen and its dot goes; a question keeps it until answered', d, async () => {
    await seenOpen(d, 'prog-resize');
    await until(async () => { const c = await cardOf('prog-resize'); return !c.dot && c.turn === 'rest' && c.why === 'finished'; });
    await seenOpen(d, 'routine-daily');
    await until(async () => { const c = await cardOf('routine-daily'); return !c.dot && c.column === 2; });
    await seenOpen(d, 'prog-narrow');
    const asked = await cardOf('prog-narrow');
    assert.deepEqual([asked.dot, asked.why, asked.column], [true, 'question', 0]);
    await d.locator('.qp', { hasText: tr('¿Cierro el pendiente de temas?') }).getByRole('button', { name: tr('Sí'), exact: true }).click();
    await until(async () => (await captureJoined('prog-narrow')).includes(`ECHO:[OWNER] Sobre «¿Cierro el pendiente de temas?»: ${L.yes}`));
    await until(async () => !(await cardOf('prog-narrow')).dot);
    await todas(d);
    for (const id of ['c:prog-resize', 'c:routine-daily', 'c:prog-narrow']) assert.equal(await row(d, id).count(), 0, id);
  });
  await step('opened asleep: a closed program wakes at once from its last screen (Despertando…), resumes, and the live terminal returns without a reload', d, async () => {
    // the owner 2026-11-19: opening a thread that sleeps or is closed, and can wake, wakes it; the request is held here
    // until the waking state has been looked at
    let release; const held = new Promise(resolve => (release = resolve)); let asked = 0;
    await d.route('**/api/cards/prog-sleep/wake', async route => { asked++; await held; await route.continue(); });
    await d.evaluate(() => { window.__sinRecarga = true; });
    await seenOpen(d, 'prog-sleep');
    await until(async () => { const c = await cardOf('prog-sleep'); return !c.dot && c.why === 'closed' && c.column === 2; });
    await d.locator('.lastscreen', { hasText: SLEEP_SAID }).waitFor();
    await d.locator('.wact .btn.p[aria-busy="true"]').waitFor();
    assert.equal(await d.locator('.wact .btn.p').innerText(), tr('Despertando…'));
    assert.equal(await d.locator('.wact .whyl').innerText(), `${L.why.closed}: ${SLEEP_SAID}`);
    assert.match(await d.locator('.wbar').innerText(), byLang(/^Última pantalla · Así se veía /, /^Last screen · How it looked /));
    assert.equal(asked, 1, 'opening asks one wake');
    await snap(d, 'cerrada-despertando');
    release();
    await until(async () => (await d.locator('.xterm-screen').count()) > 0 && (await d.locator('.xterm-screen').innerText()).includes(`RESUMED:${sleepId}`), 20000);
    assert.match(await tmux('display-message', '-p', '-t', '=prog-sleep:', '#{pane_start_command}'), new RegExp(`--resume '?${sleepId}'? --model '?test-model`));
    await until(async () => { const c = await cardOf('prog-sleep'); return c.session === 'prog-sleep' && !c.canWake && c.closedAt === null; });
    assert.equal(await d.locator('.wake').count(), 0);
    assert.equal(asked, 1, 'one wake for the opening');
    assert.equal(await d.evaluate(() => window.__sinRecarga === true), true, 'no page reload');
    await d.unroute('**/api/cards/prog-sleep/wake');
  });
  await step('customer: opening keeps a waiting customer\'s dot and wakes it through the wakeCustomer hook', d, async () => {
    // opening it wakes it (the owner 2026-11-19); held until the asleep customer has been looked at
    let release; const held = new Promise(resolve => (release = resolve)); let asked = 0;
    await d.route('**/api/cards/customer-016/wake', async route => { asked++; await held; await route.continue(); });
    await seenOpen(d, 'customer-016');
    const waiting = await cardOf('customer-016');
    assert.deepEqual([waiting.dot, waiting.why, waiting.asleep], [true, 'customer', true]);
    assert.deepEqual((await api('/api/cards/customer-016/screen')).data, { text: '', at: null });
    await d.locator('.lastscreen', { hasText: tr('No hay pantalla guardada.') }).waitFor();
    // its header: the waiting customer (the dot) and the sentence; the moon is the row's sign only when nothing waits
    // the waiting customer is its dot beside the name
    assert.equal(await headGlyph(d), 'done');
    assert.equal(await d.locator('.thead .hg .fdot').count(), 1);
    assertCustomerWaitingAge(await d.locator('.wact .whyl').innerText(), waiting.since, byLang(' «¿Está disponible el parche para la rama de prueba?»', ' “¿Está disponible el parche para la rama de prueba?”'));
    await d.locator('.wact .btn.p[aria-busy="true"]', { hasText: tr('Despertando…') }).waitFor();
    assert.equal(asked, 1, 'opening asks one wake');
    await snap(d, 'cliente-dormido-despertando');
    release();
    await until(async () => (await readFile(join(dir, 'woken.log'), 'utf8').catch(() => '')).trim() === '["customer-016"]');
    await until(async () => (await d.locator('.xterm-screen').count()) > 0 && (await d.locator('.xterm-screen').innerText()).includes('PROMPT:ready'), 20000);
    // its session acted on the message (it started after it): the customer is no longer waiting
    await until(async () => { const c = await cardOf('customer-016'); return c.session === 'customer-016' && !c.asleep && !c.dot && c.turn === 'rest' && c.column === 2; });
    await until(async () => (await headGlyph(d)) === 'rest');
    assert.equal(await d.locator('.thead .hg .fdot, .thead .hg .fmoon').count(), 0);
    assert.equal(await d.locator(`${rowSel('customer-016')} .fmoon`).count(), 0);
    assert.equal(asked, 1, 'one wake for the opening');
    await d.unroute('**/api/cards/customer-016/wake');
  });
  await step('a note from a session starts at once: a new session gets its brief and owes it under Pendiente aprobado; --to gives it as [NOTA de <session>]; a gone session that owes it is Atorados', d, async () => {
    // iteration 11: forge note add starts the note by default and prints the new session's card
    const out = (await cli('prog-alpha', 'note', 'add', '--title', NOTE_TITLE, '--work', NOTE_WORK)).stdout;
    const started = JSON.parse(out.split('\n').find(line => line.startsWith('{')));
    // the list's task poller must not ask a session that just started (no transcript to read yet: 409)
    const refusedTasks = [];
    const onTasks = r => r.url().includes(`/api/cards/${started.id}/conversation/tasks`) && r.status() >= 400 && refusedTasks.push(`${r.status()} ${r.url()}`);
    d.on('response', onTasks);
    assert.equal(started.kind, 'session');
    assert.match(started.id, /^prog-revisar-el-calculo-de-resultado/);
    assert.deepEqual([started.work, started.requestedBy, started.startedBy], [NOTE_WORK, 'prog-alpha', 'prog-alpha']);
    assert.deepEqual(started.pending.map(item => [item.title, item.by]), [[NOTE_TITLE, 'prog-alpha']]);
    const noteId = started.pending[0].noteId;
    // the note left with the session: it is in no column and stays archived with givenTo, so its pending can be started again
    assert.deepEqual([(await stored(noteId))?.givenTo, !!(await stored(noteId))?.closedAt], [started.id, true]);
    assert.ok(!(await state()).cards.some(c => c.kind === 'note'));
    // the session received the brief: who asked, and how to deliver
    await until(async () => (await captureJoined(started.id)).includes(`Tarea: ${NOTE_TITLE}`), 15000);
    const brief = (await stored(started.id)).pendingBriefs[noteId];
    for (const part of [`Tarea: ${NOTE_TITLE}`, NOTE_WORK, 'La pidió: prog-alpha', 'forge card done --reason']) assert.ok(brief.includes(part), `brief has ${part}`);
    // a session gives a note to the session that owns the topic: [NOTA de <session>] <brief>, never [OWNER]
    const GIVEN_TITLE = 'Revisar folios de octubre';
    const GIVEN_WORK = 'Tres folios repetidos en la serie A.';
    const given = JSON.parse((await cli('prog-alpha', 'note', 'add', '--to', 'prog-wide', '--title', GIVEN_TITLE, '--work', GIVEN_WORK)).stdout.split('\n').find(line => line.startsWith('{')));
    assert.deepEqual([given.kind, given.givenTo, !!given.closedAt], ['note', 'prog-wide', true]);
    await until(async () => { const line = (await captureJoined('prog-wide')).split('\n').find(l => l.startsWith(tr(`ECHO:[NOTA de prog-alpha] Tarea: ${GIVEN_TITLE}`))); return line && line.includes(GIVEN_WORK); }, 15000);
    assert.doesNotMatch(await captureJoined('prog-wide'), new RegExp(`\\[OWNER] Tarea: ${GIVEN_TITLE}`));
    await until(async () => (await cardOf('prog-wide')).pending?.some(item => item.noteId === given.id && item.title === GIVEN_TITLE && item.by === 'prog-alpha'));
    await d.goto(base + '/#/card/prog-wide');
    await fromMenu(d, 'pending');
    const box = d.locator('.dp[data-doc="pending"] .sec.pend');
    await box.locator('li', { hasText: GIVEN_TITLE }).waitFor();
    assert.match(await box.locator('li', { hasText: GIVEN_TITLE }).locator('.s').innerText(), new RegExp(`^${lit(L.noteFrom('prog-alpha'))} · `));
    await snap(d, 'nota-de-sesion-pendiente');
    d.off('response', onTasks);
    assert.deepEqual(refusedTasks, [], 'no refused tasks request for the session that just started');
    // the session that owes the note ends: the server marks it atorada, and Para ti does not bother the owner with it
    assert.equal(typeof (await state()).stuck, 'number');
    await tmux('kill-session', '-t', `=${started.id}`);
    await until(async () => { const s = await state(); const c = s.cards.find(x => x.id === started.id); return s.stuck >= 1 && ['gone', 'closed'].includes(c?.stuck?.code); }, 30000);
    await d.goto(base + '/#/inbox');
    await d.locator('.ptv').waitFor();
    assert.equal(await d.locator('.ptv', { hasText: NOTE_TITLE }).count(), 0, 'no stuck work in Para ti');
    await snap(d, 'para-ti-sin-atorados');
  });
  // round 4: a new session is an empty conversation; Enter starts it as its thread (its name from his first words, the
  // same words again get the next free name: no name field and no "already exists" any more)
  await step('new session: an empty conversation; Enter starts it as its thread at once; the same words again get the next free name', d, async () => {
    // (does this server take a provisional title? Asked on an existing card with the name it already shows: nothing
    // changes either way; a server without the field answers 400 "invalid field")
    {
      const alpha = await cardOf('prog-alpha');
      deliberate.provisionalGap = (await api('/api/cards/prog-alpha', 'PATCH', { name: alpha?.name || 'prog-alpha', provisional: true })).status !== 200;
      // (and the switch preflight: a server without it answers 404; the web then shows the plain confirm)
      deliberate.preflightGap = (await api('/api/cards/prog-alpha/switch/preflight?to=codex&model=gpt-6-sol')).status === 404;
      if (deliberate.preflightGap) console.log('SERVER GAP: this server has no GET /api/cards/:id/switch/preflight; the switch confirm is the plain one');
    }
    await d.goto(base + '/#/new'); await d.locator('.newv .ccb textarea').waitFor();
    assert.equal(await d.locator('#nTask, #nName').count(), 0, 'no form');
    await d.locator('.newv .ccb textarea').fill('new task e2e');
    await d.locator('.newv .ccb textarea').press('Enter');
    await d.waitForURL('**/#/card/**');
    await d.locator('.cbk.k-user, .tbot', { hasText: 'new task e2e' }).first().waitFor({ timeout: 10000 }).catch(() => {});
    await until(async () => (await capture('prog-new-task-e2e')).includes('ECHO:new task e2e'), 20000);
    assert.match(await tmux('list-sessions','-F','#{session_name}'), /prog-new-task-e2e/);
    // P04/P05: the first words go as a provisional title (PATCH {name, provisional: true}); a server that does not take
    // `provisional` yet refuses the field (a server gap, said here): then the title waits for the automatic name
    if (!deliberate.provisionalGap) {
      await until(async () => (await cardOf('prog-new-task-e2e'))?.name === 'new task e2e');
      assert.notEqual((await cardOf('prog-new-task-e2e')).nameSource, 'owner', 'a provisional title is not his');
      await d.locator('.thead h1', { hasText: 'new task e2e' }).waitFor();
    } else console.log('SERVER GAP: this server refuses PATCH {provisional: true}; the first words are not set as a provisional title');
    await d.locator(`${rowSel('prog-new-task-e2e')}`).waitFor();
    await d.goto(base + '/#/new'); await d.locator('.newv .ccb textarea').fill('new task e2e');
    await d.locator('.newv .ccb textarea').press('Enter');
    await until(async () => !!(await cardOf('prog-new-task-e2e-2')), 20000);
    assert.match(await tmux('list-sessions','-F','#{session_name}'), /prog-new-task-e2e-2/);
  });
  // Owner 2026-11-24: a new chat takes files before its first message, on every input path, and the session gets them IN
  // that first message exactly as a thread's attachments arrive (paths typed in order, then the text, one Enter)
  const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=', 'base64');
  // a new chat with that agent and model; it answers the one chosen before (the browser remembers the choice for the
  // next new chat, so a step that changes it puts it back)
  const newChat = async (page, model) => {
    await page.goto(base + '/#/new'); await page.locator('.newv .ccb textarea').waitFor();
    await page.locator('.newv [data-slot="model"]').click();
    const before = await page.locator('.cpop [data-model][aria-checked="true"]').getAttribute('data-model');
    await page.locator(`.cpop [data-model="${model}"]`).click();
    return before;
  };
  const pickFiles = async (page, files) => {
    await page.locator('.newv .ccf .plus').click();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.cpop [data-act="attach"]').click()]);
    assert.ok(chooser.isMultiple(), 'the picker takes several files');
    await chooser.setFiles(files);
  };
  const chipNames = page => page.evaluate(() => [...document.querySelectorAll('.newv .ccth .th')].map(t => t.getAttribute('title')));
  const newFiles = async (before, n) => until(async () => { const now = (await uploads()).filter(f => !before.has(f)); return now.length === n && now; }, 20000);
  const newCard = async (prefix, known) => until(async () => (await state()).cards.find(c => c.id.startsWith(prefix) && !known.has(c.id))?.id, 20000);
  const knownIds = async () => new Set((await state()).cards.map(c => c.id));
  // the sessions a step started are deleted when it ends, so the folders the later steps read stay as they were
  const dropNew = async known => {
    for (const card of (await state()).cards.filter(c => !known.has(c.id))) assert.equal((await api(`/api/cards/${card.id}`, 'DELETE', { sessionId: card.sessionId, sessionCreated: card.sessionCreated, force: true })).status, 204, `delete ${card.id}`);
  };
  // the lines the fake agent echoed (one per submission; a new line inside one shows as \n)
  const echoes = async id => (await captureJoined(id)).split('\n').map(l => l.trimEnd()).filter(l => l.startsWith('ECHO:'));
  await step('new chat with files: the "+" picker (an image and a PDF), a paste in the box and on the page, a drop on the page and on the box, one removed; ONE first message with the paths in order, then the text; the exact bytes land', d, async () => {
    await newChat(d, 'fake:test-model');
    await pickFiles(d, [{ name: 'foto.png', mimeType: 'image/png', buffer: PIXEL }, { name: 'informe de octubre.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 nuevo chat') }]);
    await d.locator('.newv .ccth .th img').waitFor();
    await until(() => d.locator('.newv .ccth .th img').evaluate(img => img.complete && img.naturalWidth === 1), 5000).catch(() => assert.fail('the image chip shows its thumbnail'));
    const paste = where => d.evaluate(([where, b64]) => {
      const dt = new DataTransfer(); dt.items.add(new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], 'image.png', { type: 'image/png' }));
      if (where === 'page') document.activeElement?.blur();
      const e = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
      (where === 'page' ? document.body : document.querySelector('.newv .ccb textarea')).dispatchEvent(e);
      return e.defaultPrevented;
    }, [where, PIXEL.toString('base64')]);
    assert.ok(await paste('box'), 'a paste in the box is taken');
    assert.ok(await paste('page'), 'a paste on the page is taken');
    for (const [selector, file] of [['.newv .nsempty', { text: 'PNG-SOLTADA-E2E', name: 'soltada.png', type: 'image/png' }], ['.newv .ccb', { text: 'notas de la revisión', name: 'notas.txt', type: 'text/plain' }]]) {
      await d.evaluate(([selector, f]) => {
        const dt = new DataTransfer(); dt.items.add(new File([f.text], f.name, { type: f.type }));
        const t = document.querySelector(selector);
        t.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
        t.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        window.__nsDrop = { t, dt };
      }, [selector, file]);
      await d.locator('.newv .cdrop', { hasText: tr('Suelta para enviar a la sesión') }).waitFor();
      assert.ok(await d.evaluate(() => { const { t, dt } = window.__nsDrop; const e = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }); t.dispatchEvent(e); delete window.__nsDrop; return e.defaultPrevented; }), `a drop on ${selector} is the page's`);
    }
    await until(async () => (await chipNames(d)).length === 6);
    const six = await chipNames(d);
    await d.locator('.newv .ccth .th').nth(3).locator('button').click();
    const order = await chipNames(d);
    assert.deepEqual(order, six.filter((_, i) => i !== 3), 'only the removed one is gone');
    const known = await knownIds();
    const before = new Set(await uploads());
    await d.locator('.newv .ccb textarea').fill('Revisa estos archivos E2E');
    await d.locator('.newv .ccb textarea').press('Enter');
    await d.waitForURL('**/#/card/**');
    const added = await newFiles(before, 5);
    // in the order he saw them (the server's names keep his, made safe)
    const safeName = n => n.replace(/[^\p{L}\p{N}._-]/gu, '-');
    const paths = order.map(n => added.find(f => f.endsWith(`-${safeName(n)}`)));
    assert.ok(paths.every(Boolean), `every file saved: ${added.join(', ')}`);
    assert.deepEqual(await readFile(paths[0]), PIXEL); assert.equal(await readFile(paths[1], 'utf8'), '%PDF-1.4 nuevo chat');
    assert.equal(await readFile(paths[3], 'utf8'), 'PNG-SOLTADA-E2E'); assert.equal(await readFile(paths[4], 'utf8'), 'notas de la revisión');
    const id = await newCard('prog-revisa', known);
    const first = `ECHO:${paths.join('\\n')}\\nRevisa estos archivos E2E`;
    await until(async () => (await echoes(id)).includes(first), 20000);
    await new Promise(r => setTimeout(r, 800));
    assert.deepEqual(await echoes(id), [first], 'one first message, nothing after it');
    await dropNew(known);
  });
  await step('new chat on the phone (390 px, touch): files only from the "+" picker start the session with just their paths', p, async () => {
    await newChat(p, 'fake:test-model');
    // in Programas (the phone looked at a customer last)
    await p.locator('.newv [data-slot="folder"]').click();
    await p.locator('.cpop [role="menuitemradio"]', { hasText: 'Programas' }).click();
    await pickFiles(p, [{ name: 'contrato.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 contrato') }, { name: 'firma.png', mimeType: 'image/png', buffer: PIXEL }]);
    await p.locator('.newv .ccth .th img').waitFor();
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no overflow with the chips');
    assert.equal(await p.locator('.newv .ccs').isDisabled(), false, 'files alone can be sent');
    const known = await knownIds();
    const before = new Set(await uploads());
    await p.locator('.newv .ccs').tap();
    await p.waitForURL('**/#/card/**');
    const added = await newFiles(before, 2);
    const pdf = added.find(f => f.endsWith('-contrato.pdf')), png = added.find(f => f.endsWith('-firma.png'));
    assert.equal(await readFile(pdf, 'utf8'), '%PDF-1.4 contrato');
    // (with no text, its name is the fallback one)
    const id = await newCard('prog-', known);
    await until(async () => JSON.stringify(await echoes(id)) === JSON.stringify([`ECHO:${pdf}\\n${png}`]), 20000);
    await dropNew(known);
  });
  await step('new chat: a 24 MB file goes in chunks with its bar; Cancel gives back the text and the file, nothing starts, no partial stays; sent again, the exact bytes and its path arrive', d, async () => {
    const size = 24 * 1024 * 1024;
    const bytes = randomBytes(size);
    const sha = createHash('sha256').update(bytes).digest('hex');
    await newChat(d, 'fake:test-model');
    // each chunk held for a moment, so the bar can be seen and cancelled while it goes
    await d.route(/\/api\/uploads\/[^/?]+\?offset=\d+$/, async route => { await new Promise(r => setTimeout(r, 2500)); await route.continue().catch(() => {}); });
    await d.locator('.newv .ccf input[type="file"]').setInputFiles({ name: 'grabacion grande.m4a', mimeType: 'audio/mp4', buffer: bytes });
    await d.locator('.newv .ccb textarea').fill('Transcribe la grabación E2E');
    const known = await knownIds();
    const before = new Set(await uploads());
    await d.locator('.newv .ccb textarea').press('Enter');
    await d.waitForURL('**/#/card/**');
    await d.locator('.cc .upbar .upn', { hasText: 'grabacion grande.m4a' }).waitFor({ timeout: 10000 });
    assert.equal(await d.locator('.cbk.k-user .cuimg').innerText(), 'grabacion grande.m4a', 'his bubble names the file');
    await d.locator('.cc .upbar .upx').click();
    await d.waitForURL(/#\/new/);
    await d.locator('.newv .ccb textarea').waitFor();
    assert.equal(await d.locator('.newv .ccb textarea').inputValue(), 'Transcribe la grabación E2E');
    assert.deepEqual(await chipNames(d), ['grabacion grande.m4a']);
    assert.equal(await d.locator('.newv .nserr').count(), 0, 'a cancel is not an error');
    await until(async () => !existsSync(join(dir, 'uploads', '.partial')) || !(await readdir(join(dir, 'uploads', '.partial'))).length, 10000);
    assert.equal((await uploads()).filter(f => !before.has(f)).length, 0, 'nothing saved');
    assert.ok(!(await state()).cards.some(c => c.id.startsWith('prog-transcribe') && !known.has(c.id)), 'nothing started');
    await d.unroute(/\/api\/uploads\/[^/?]+\?offset=\d+$/);
    await d.locator('.newv .ccb textarea').press('Enter');
    const [file] = await newFiles(before, 1);
    assert.match(file, /-grabacion-grande\.m4a$/);
    assert.equal(createHash('sha256').update(await readFile(file)).digest('hex'), sha, 'the exact bytes');
    const id = await newCard('prog-transcribe', known);
    await until(async () => JSON.stringify(await echoes(id)) === JSON.stringify([`ECHO:${file}\\nTranscribe la grabación E2E`]), 20000);
    await dropNew(known);
  });
  await step('new chat: a start or an upload the server refuses gives back the text and the files (the image still shows); then it starts with them', d, async () => {
    await newChat(d, 'fake:test-model');
    await pickFiles(d, [{ name: 'foto.png', mimeType: 'image/png', buffer: PIXEL }, { name: 'informe.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 rechazo') }]);
    await d.locator('.newv .ccb textarea').fill('Con foto y PDF E2E');
    deliberate.startRefused = true;
    try {
      await d.route('**/api/sessions', route => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'agent did not start' }) }));
      await d.locator('.newv .ccb textarea').press('Enter');
      await d.locator('.newv .nserr', { hasText: L.forge.start.failed }).waitFor({ timeout: 15000 });
      assert.equal(await d.locator('.newv .ccb textarea').inputValue(), 'Con foto y PDF E2E');
      assert.deepEqual(await chipNames(d), ['foto.png', 'informe.pdf']);
      await until(() => d.locator('.newv .ccth .th img').evaluate(img => img.complete && img.naturalWidth === 1), 5000).catch(() => assert.fail('the image still shows'));
      await snap(d, 'nuevo-chat-rechazado-conserva-archivos');
      await d.unroute('**/api/sessions');
      await d.route('**/api/uploads', route => route.fulfill({ status: 507, contentType: 'application/json', body: JSON.stringify({ error: 'upload quota exceeded' }) }));
      await d.locator('.newv .ccb textarea').press('Enter');
      await d.locator('.newv .nserr', { hasText: L.uploadNoSpace }).waitFor({ timeout: 15000 });
      assert.deepEqual(await chipNames(d), ['foto.png', 'informe.pdf']);
      await d.unroute('**/api/uploads');
    } finally { deliberate.startRefused = false; }
    const known = await knownIds();
    const before = new Set(await uploads());
    await d.locator('.newv .ccb textarea').press('Enter');
    const added = await newFiles(before, 2);
    const png = added.find(f => f.endsWith('-foto.png')), pdf = added.find(f => f.endsWith('-informe.pdf'));
    const id = await newCard('prog-con', known);
    await until(async () => JSON.stringify(await echoes(id)) === JSON.stringify([`ECHO:${png}\\n${pdf}\\nCon foto y PDF E2E`]), 20000);
    await dropNew(known);
  });
  await step('new chat on Codex (terminal): its first message carries the files exactly as its thread composer sends the same files', d, async () => {
    const codexLog = join(dir, 'switch-codex.log');
    const lines = async () => (await readFile(codexLog, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    const seen = (await lines()).length;
    const chosen = await newChat(d, 'codex:gpt-6-sol');
    const files = [{ name: 'captura.png', mimeType: 'image/png', buffer: PIXEL }, { name: 'reporte.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 codex') }];
    await pickFiles(d, files);
    await d.locator('.newv .ccb textarea').fill('Mira estos E2E');
    const known = await knownIds();
    await d.locator('.newv .ccb textarea').press('Enter');
    const id = await newCard('prog-mira', known);
    await until(async () => (await lines()).length > seen && (await lines()).slice(seen).some(l => l.includes('reporte.pdf')), 30000);
    // the same files from the opened thread's own composer
    await d.locator(`.thread[data-card="${id}"] .chatv .ccb textarea`).waitFor({ timeout: 20000 });
    await until(async () => (await cardOf(id))?.agentState === 'idle' || (await cardOf(id))?.agentState === 'waiting', 20000).catch(() => {});
    await d.locator('.ccf .plus').click();
    const [chooser] = await Promise.all([d.waitForEvent('filechooser'), d.locator('.cpop [data-act="attach"]').click()]);
    await chooser.setFiles(files);
    await d.locator('.chatv .ccb textarea').fill('Mira estos E2E');
    await d.locator('.chatv .ccb textarea').press('Enter');
    await until(async () => (await lines()).slice(seen).filter(l => l.includes('reporte.pdf')).length === 2, 30000);
    const [startLine, threadLine] = (await lines()).slice(seen).filter(l => l.includes('reporte.pdf')).map(l => l.replace(/\/uploads\/\d{8}\/[0-9a-f-]{36}-/g, '/uploads/DAY/ID-'));
    assert.equal(startLine, threadLine, 'the first message is what the thread sends');
    assert.match(startLine, /captura\.png.*reporte\.pdf.*Mira estos E2E$/s);
    await newChat(d, chosen);
    await dropNew(known);
  });
  await step('owner note: Guardar como nota asks ¿Quién la hace?; Sesión nueva starts it, Dársela a gives it, Cancelar deletes it', d, async () => {
    const dialog = d.locator('.givedlg[role="dialog"]');
    // round 4: the note is what he wrote in the new session's composer, saved from its "+"
    const writeNote = async (name) => {
      await d.goto(base + '/#/inbox'); await d.locator('.ptv').waitFor();
      await d.goto(base + '/#/new'); await d.locator('.newv .ccb textarea').fill(name);
      await d.locator('.newv .ccf .plus').click();
      await d.locator('.cpop [data-act="note"]').click();
      await dialog.locator('h2', { hasText: tr('¿Quién la hace?') }).waitFor();
      assert.equal(await dialog.locator('#gdlg-b').innerText(), name);
      const note = await until(async () => (await storedNotes()).find(c => c.title === name && !c.closedAt));
      assert.equal(note.createdBy, 'owner');
      // written, it is on no board
      assert.ok(!(await state()).cards.some(c => c.id === note.id));
      for (const label of [tr('Sesión nueva'), tr('Cancelar')]) assert.equal(await dialog.getByRole('button', { name: label, exact: true }).count(), 1, label);
      await dialog.locator('.give .main', { hasText: byLang(/^Dársela a/, /^Give to/) }).waitFor();
      return note;
    };
    // Sesión nueva: a session named from the note's words (prog-note-start), started with the note's whole brief
    const first = await writeNote('note-start');
    await snap(d, 'nota-quien-la-hace');
    await dialog.getByRole('button', { name: tr('Sesión nueva'), exact: true }).click();
    await until(async () => (await captureJoined('prog-note-start')).includes('ECHO:Tarea: note-start\\n'), 40000);
    assert.ok((await captureJoined('prog-note-start')).includes('La pidió: Owner'), 'the brief says who asked');
    // its address is its id (no form names it now); its readable name is the note's first words
    await d.waitForURL('**/#/card/prog-note-start');
    await d.locator('.thead h1', { hasText: 'note-start' }).waitFor();
    await until(async () => (await cardOf('prog-note-start'))?.pending?.some(item => item.noteId === first.id && item.title === 'note-start' && item.by === 'Owner'));
    assert.equal((await stored(first.id))?.givenTo, 'prog-note-start', 'the note left with its session, archived');
    await d.locator('.thead[data-id="prog-note-start"]').waitFor();
    await fromMenu(d, 'pending');
    await d.locator('.dp[data-doc="pending"] .sec.pend li', { hasText: 'note-start' }).waitFor();
    // Dársela a: the owner picks the session in the list; it gets [OWNER] <brief> and owes it
    const second = await writeNote('note-give');
    const target = (await api(`/api/cards/${second.id}/give-options`)).data.find(o => o.cardId === 'prog-note-start');
    assert.ok(target, 'prog-note-start is offered');
    await dialog.locator('.give .pick').click();
    await dialog.locator('.give .menu [role="option"]').first().waitFor();
    await dialog.locator('.give .menu [role="option"]').filter({ has: d.locator('.t').getByText(target.title, { exact: true }) }).first().click();
    assert.equal(await dialog.locator('.give .main b').innerText(), target.title);
    await dialog.locator('.give .main').click();
    await toast(d, L.given(target.title));
    await d.waitForURL('**/#/card/prog-note-start');
    await until(async () => { const line = (await captureJoined('prog-note-start')).split('\n').find(l => l.startsWith('ECHO:[OWNER] Tarea: note-give')); return line && line.includes('forge card done'); });
    await until(async () => { const note = await stored(second.id); return note?.closedAt && note.givenTo === 'prog-note-start'; });
    await until(async () => (await cardOf('prog-note-start')).pending?.map(item => item.title).join('|') === 'note-start|note-give');
    // newest first, in the thread's pendientes
    if (!(await d.locator('.dp[data-doc="pending"]').count())) await fromMenu(d, 'pending');
    await d.locator('.dp .dh b', { hasText: tr('Pendiente aprobado · 2') }).waitFor();
    await until(async () => (await d.locator('.dp[data-doc="pending"] .sec.pend li .t').allInnerTexts()).join('|') === 'note-give|note-start');
    await snap(d, 'nota-dada-pendiente');
    // Cancelar deletes the note just written
    const third = await writeNote('note-delete');
    const deleted = d.waitForResponse(r => r.request().method() === 'DELETE' && r.url().endsWith(`/api/cards/${third.id}`));
    await dialog.getByRole('button', { name: tr('Cancelar'), exact: true }).click();
    assert.equal((await deleted).status(), 204);
    await dialog.waitFor({ state: 'detached' });
    await until(async () => (await stored(third.id)) === undefined);
    assert.match(d.url(), /#\/new$/);
  });
  await step('routine result and CLI SSE', d, async () => {
    // started (working, column 1) and ended ok (Para ti, then rest once seen) in the Para ti steps above
    assert.equal((await cardOf('routine-daily')).column, 2);
    await d.goto(base + '/#/card/routine-daily'); await d.getByRole('link', { name: tr('Ver resultado de hoy') }).waitFor();
    assert.equal(await d.getByRole('link', { name: tr('Ver resultado de hoy') }).getAttribute('href'), 'https://example.test/result');
    // the list follows the board's stream: ⌘K, open on what the session works on, finds it the moment the CLI says it
    await d.goto(base + '/#/'); await d.locator(rowSel('prog-alpha')).waitFor();
    await d.keyboard.press('Control+k');
    await d.locator('.pal input').fill('sse-immediate');
    await d.locator('.pal .pnone').waitFor();
    const started = Date.now(); await cli('prog-alpha','card','note','--work','sse-immediate');
    await until(async () => (await d.locator('.pal .pi[data-key="prog-alpha"]').count()) === 1, 3000);
    console.log(`TIMING CLI SSE ${Date.now() - started} ms`);
    assert.ok(Date.now() - started < 3000);
    await d.keyboard.press('Escape');
  });
  await step('bound routine opens its live terminal', d, async () => {
    await cli(null, 'routine', 'run', 'bound');
    await until(async () => (await capture('routine-bound')).includes('ECHO:BOUND-PROMPT'));
    await d.goto(base + '/#/card/routine-bound');
    await d.locator('.xterm-screen').waitFor();
    await until(async () => (await d.locator('.xterm-screen').innerText()).includes('ECHO:BOUND-PROMPT'));
    assert.equal((await api('/api/state')).data.cards.filter(card => card.session === 'routine-bound').length, 1);
    // a routine with no day saved yet still shows where its history will be: its Historial says so
    await fromMenu(d, 'history');
    await d.locator('.dp[data-doc="history"] .dh b', { hasText: tr('Historial de la rutina') }).waitFor();
    assert.match(await d.locator('.dp .sec.hist').innerText(), byLang(/aún no hay días guardados/, /no saved days yet/));
  });
  await step('GET /api/audit answers (counter only)', null, async () => {
    const { status, data } = await api('/api/audit');
    assert.equal(status, 200);
    assert.ok(data.checkedAt === null || Number.isFinite(Date.parse(data.checkedAt)), `checkedAt ${data.checkedAt}`);
    assert.ok(Array.isArray(data.mismatches) && data.mismatches.every(item => ['cardId', 'expected', 'actual', 'detail'].every(key => typeof item[key] === 'string')));
    assert.ok(Number.isInteger(data.counted24h) && data.counted24h >= (data.checkedAt ? data.mismatches.length : 0));
    console.log(`audit: ${JSON.stringify(data)}`);
  });
  await step('Para ti by importance: due and production questions in order with their levels; a manual move survives a server restart', d, async () => {
    const names = ['prio-later', 'prio-due', 'prio-prod'];
    const account = join(dir, 'accounts', 'fakeagent-1');
    const agent = join(dir, 'bin', 'fakeagent');
    for (const name of names) await tmux('new-session', '-d', '-s', name, '-c', dir, `exec env FAKE_HOME=${shellQuote(account)} ${shellQuote(agent)} --model test-model`);
    await until(async () => (await state()).cards.filter(c => names.includes(c.id) && c.session).length === names.length, 15000);
    // asked from the least to the most important
    const days = n => new Date(Date.now() + n * 86400000).toISOString();
    // the id is the last line (a hint about what the question lacks can come before it)
    const ask = async (name, ...args) => (await cli(name, 'ask', ...args)).stdout.trim().split('\n').at(-1).trim();
    const ids = {};
    ids.later = await ask('prio-later', '¿Le cambio el nombre al reporte?');
    ids.due = await ask('prio-due', '--due', days(4), '¿Le ofrezco un mes a mitad de precio?');
    ids.prod = await ask('prio-prod', '--impact', 'production', '¿Regreso la versión anterior?');
    await todas(d);
    const mine = async () => (await shownItems(d)).filter(id => names.includes(id.slice(2)));
    await until(async () => (await mine()).join() === 'c:prio-prod,c:prio-due,c:prio-later', 15000);
    assert.deepEqual(await shownItems(d), (await state()).inbox.filter(item => !item.old).map(item => item.id), 'the server\'s order, every row');
    const face = async id => { const r = d.locator(`.ptl .it[data-id="${id}"]`); return [await r.locator('.lvl').innerText(), await r.locator('.rsn').innerText()]; };
    const { level, production, noDeadline } = L.forge.prio;
    assert.deepEqual(await face('c:prio-prod'), [level('urgent'), production]);
    assert.deepEqual(await face('c:prio-due'), [level('important'), L.dates.prio.dueSoon(L.dates.prio.inTime(L.dates.prio.daysN(4)))]);
    assert.deepEqual(await face('c:prio-later'), [level('later'), noDeadline]);
    await snap(d, 'para-ti-por-importancia');
    // one by one crosses the cards: the urgent card's own later question waits for the other card's important one
    ids.prod2 = await ask('prio-prod', '--impact', 'internal', '¿Le cambio el color al botón?');
    const wanted = [ids.prod, ids.due, ids.later, ids.prod2];
    await until(async () => (await state()).inboxQuestionOrder.filter(id => wanted.includes(id)).join() === wanted.join(), 15000);
    await d.goto(base + '/#/');
    await d.goto(base + '/#/inbox');
    await d.locator('.ptv .tabs [role="tab"]').first().click();
    const stepped = [];
    for (const total = Number((await d.locator('.dec .prog span').textContent()).match(/\d+/g).at(-1)); stepped.length < total;) {
      const q = await d.locator('.dec').getAttribute('data-q');
      stepped.push(q);
      if (total === 1) break;
      await d.locator('.dec .skip').click();
      await d.waitForFunction(x => document.querySelector('.dec')?.dataset.q !== x, q);
    }
    assert.deepEqual(stepped.filter(id => wanted.includes(id)), wanted, 'one by one: urgent, important, later, across cards');
    await cli('prio-prod', 'ask', '--close', ids.prod2, '--reason', 'fin de la prueba');
    await until(async () => !(await state()).inboxQuestionOrder.includes(ids.prod2), 15000);
    await todas(d);
    // the owner puts the least important one at the top
    const unit = d.locator('[data-unit]', { has: d.locator('.it[data-id="c:prio-later"]') });
    await unit.hover();
    await unit.locator('[data-act="top"]').click();
    await until(async () => (await shownItems(d))[0] === 'c:prio-later', 10000);
    await toast(d, L.forge.prio.movedTop);
    deliberate.restart = true;
    await stopServer(); await d.getByText(tr('Sin conexión. Reintentando…')).waitFor({ timeout: 15000 });
    await startServer(); await until(async () => (await d.getByText(tr('Sin conexión. Reintentando…')).count()) === 0, 15000);
    deliberate.restart = false;
    await until(async () => (await state()).inbox[0]?.id === 'c:prio-later', 15000);
    await todas(d);
    await until(async () => (await mine()).join() === 'c:prio-later,c:prio-prod,c:prio-due', 15000);
    assert.equal((await shownItems(d))[0], 'c:prio-later', 'the manual move survives a server restart');
    assert.equal(await d.locator('.it[data-id="c:prio-later"] .plc').innerText(), L.forge.prio.placed);
    await snap(d, 'para-ti-puesto-por-ti');
    // the phone moves without dragging
    await todas(p);
    const onPhone = p.locator('[data-unit]', { has: p.locator('.it[data-id="c:prio-due"]') }).locator('[data-act="top"]');
    await onPhone.scrollIntoViewIfNeeded();
    assert.ok((await onPhone.boundingBox()).height >= 40);
    await onPhone.click();
    await until(async () => (await state()).inbox[0]?.id === 'c:prio-due', 10000);
    await until(async () => (await shownItems(p)).slice(0, 2).join() === 'c:prio-due,c:prio-later', 10000);
    // the thread's pinned question says it too
    await d.goto(base + '/#/card/prio-prod');
    await d.locator(`.qp[data-q="${ids.prod}"] .lvl[data-level="urgent"]`).waitFor();
    // and back to the automatic order
    for (const id of ['c:prio-due', 'c:prio-later']) assert.equal((await api('/api/inbox/place', 'POST', { id, position: 'auto' })).status, 200);
    await todas(d);
    await until(async () => (await mine()).join() === 'c:prio-prod,c:prio-due,c:prio-later' && !(await d.locator('.plc').count()), 15000);
    await d.goto(base + '/#/inbox'); await p.goto(base + '/#/');
    for (const [key, name] of [['later', 'prio-later'], ['due', 'prio-due'], ['prod', 'prio-prod']]) {
      await cli(name, 'ask', '--close', ids[key], '--reason', 'fin de la prueba');
      const card = await cardOf(name);
      assert.equal((await api(`/api/cards/${name}`, 'DELETE', { sessionId: card.sessionId, sessionCreated: card.sessionCreated, force: true })).status, 204);
    }
    await until(async () => !(await state()).cards.some(c => names.includes(c.id)), 15000);
  });
  await step('restart offline recover and persistence', d, async () => {
    const before = await cardOf('prog-alpha');
    deliberate.restart = true;
    await stopServer(); await d.getByText(tr('Sin conexión. Reintentando…')).waitFor({ timeout: 15000 });
    // the far-west zone is always another calendar day than the far-east one used so far
    await startServer(false, { timezone: 'Pacific/Pago_Pago' }); await until(async () => (await d.getByText(tr('Sin conexión. Reintentando…')).count()) === 0, 15000);
    // the new server's first pass resets the routines for its new day; a routine that finishes before that reset
    // landed would lose its state to it (later steps run routines on this day)
    const pagoDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Pago_Pago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    await until(async () => JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).routineDay === pagoDay, 15000);
    deliberate.restart = false;
    const card = await cardOf('prog-alpha');
    assert.deepEqual([card.column, card.turn, card.dot, card.seenAt], [before.column, before.turn, before.dot, before.seenAt]);
    assert.equal(card.work, 'sse-immediate'); assert.deepEqual(card.touches, ['server/src','web/src']);
  });
  await step('routine history: two runs on two days', d, async () => {
    await cli(null, 'routine', 'start', 'daily');
    const finish = ['routine', 'done', 'daily', '--status', 'needs', '--summary', 'Dos cambios sin revisión', '--result', 'https://example.test/dia-dos'];
    const refused = await cliRun(null, ...finish);
    assert.equal(refused.code, 1);
    assert.match(refused.stdout, /No question on this card\. Use forge ask first/);
    assert.equal((await api('/api/cards/routine-daily/history')).data.length, 1);
    const askDaily = (...args) => cmd(join(root, 'cli', 'forja'), ['ask', '--card', 'routine-daily', ...args],
      { env: { ...env, FORJA_AGENT_SOCKET: join(dir, 'agent.sock') } });
    const question = (await askDaily('Dos cambios sin revisión', '--context', '¿Cómo revisamos los cambios?',
      '--option', 'Juntos::Una revisión para ambos', '--option', 'Por separado::Una revisión por cambio')).stdout.trim().split('\n').at(-1);
    assert.equal((await cardOf('routine-daily')).questions[0].id, question);
    await cli(null, ...finish);
    const history = (await api('/api/cards/routine-daily/history')).data;
    assert.equal(history.length, 2, JSON.stringify(history));
    assert.notEqual(history[0].date, history[1].date);
    assert.deepEqual(history.map(h => h.status), ['needs', 'ok']);
    assert.equal(history[0].summary, tr('Dos cambios sin revisión'));
    // The open decision stays in the inbox while the owner reads the history.
    assert.equal((await cardOf('routine-daily')).lastSummary, 'Dos cambios sin revisión');
    assert.equal((await cardOf('routine-daily')).column, 0);
    assert.equal((await state()).inbox.find(item => item.id === 'c:routine-daily')?.line, 'Dos cambios sin revisión');
    await d.goto(base + '/#/card/routine-daily');
    await fromMenu(d, 'history');
    const rows = d.locator('.dp[data-doc="history"] .sec.hist li');
    await until(async () => (await rows.count()) === 2);
    assert.match(await rows.nth(0).innerText(), /Dos cambios sin revisión/);
    assert.match(await rows.nth(1).innerText(), /Todo al día/);
    assert.equal(await rows.nth(0).locator('a').getAttribute('href'), 'https://example.test/dia-dos');
    assert.equal((await cardOf('routine-daily')).column, 0);
    await askDaily('--close', question, '--reason', 'Se revisan por separado');
    await until(async () => (await cardOf('routine-daily')).column === 2);
    await snap(d, 'rutina-historial-real');
  });
  await step('routine hands in a file of the day: card button and history open it', d, async () => {
    const page = join(dir, 'files', 'rutina-dia.html');
    await writeFile(page, '<!doctype html><meta charset="utf-8"><h1>Rutina del dia E2E</h1>');
    await cli(null, 'routine', 'done', 'daily', '--status', 'ok', '--summary', 'Informe del dia', '--result', page);
    const expected = `/api/cards/routine-daily/file?path=${encodeURIComponent(page)}`;
    await d.goto(base + '/#/card/routine-daily');
    const today = d.getByRole('link', { name: tr('Ver resultado de hoy') });
    await until(async () => (await today.count()) > 0 && (await today.first().getAttribute('href')) === expected);
    assert.equal(await d.locator('.thead [data-chip="result"]').getAttribute('href'), expected, 'and Ver resultado in its header');
    // the chip toggles the panel: the previous step may have left this thread's Historial open
    if (!(await d.locator('.dp[data-doc="history"]').count())) await fromMenu(d, 'history');
    await until(async () => (await d.locator('.dp[data-doc="history"] .sec.hist li a').first().getAttribute('href', { timeout: 1000 }).catch(() => null)) === expected);
    assert.match(await d.evaluate(async href => (await fetch(href)).text(), expected), /Rutina del dia E2E/);
    await d.goto(base + '/#/');
    // the row carries no "Ver resultado" link (its name and its glyph or time); the thread has the result. (The 10
    // points, 8: an automation's thread is a row only while it needs him or has news: once its result is seen it leaves
    // the list; while it shows, it has only the link to its thread)
    await d.locator('.side .list').waitFor();
    await until(async () => d.evaluate(sel => [...document.querySelectorAll(sel)].every(r => r.querySelectorAll('a').length === 1), rowSel('routine-daily')));
    await until(async () => { const s = await state(); const c = s.cards.find(x => x.id === 'routine-daily'); const shown = await d.locator(rowSel('routine-daily')).count(); return shown === (['ask', 'done'].includes(glyphOf(s, c)) ? 1 : 0); });
    await snap(d, 'rutina-archivo-del-dia');
  });
  await step('stopped: the last message stays with the thread, at rest', d, async () => {
    await until(async () => { const c = await cardOf('prog-work'); return c.turn === 'rest' && c.why === 'stopped' && !c.dot && c.column === 2 && c.line === WORK_SAID && c.lastSaid === WORK_SAID; }, 15000);
    await d.goto(base + '/#/');
    const r = d.locator(`${rowSel('prog-work')}[data-status="rest"]`);
    await r.waitFor();
    // the row keeps only its name and its time; its last message is the card's (round 4: no row preview)
    assert.doesNotMatch(await r.innerText(), byLang(/Se detuvo/, /Stopped/));
    assert.equal(await r.locator('.fspin').count(), 0);
    await r.hover();
    await d.waitForTimeout(700);
    assert.equal(await d.locator('.hc').count(), 0, 'no hover preview');
    await snap(d, 'se-detuvo-lista');
    await d.mouse.move(900, 450);
    await todas(d);
    assert.equal(await row(d, 'c:prog-work').count(), 0);
    await d.goto(base + '/#/');
    await d.locator(`${rowSel('prog-work')}[data-status="rest"]`).waitFor();
    assert.doesNotMatch(await d.locator(rowSel('prog-work')).innerText(), byLang(/Se detuvo/, /Stopped/));
  });
  await step('an open tab reloads into a new build once it is not in use', d, async () => {
    await d.goto(base + '/#/b/programas'); await d.locator('.side .row[data-id]').first().waitFor();
    await d.evaluate(() => { window.__beforeDeploy = true; });
    const assets = join(dir, 'dist', 'assets');
    const script = (await readdir(assets)).find(name => /^index-.*\.js$/.test(name));
    await cp(join(assets, script), join(assets, 'index-nuevo.js'));
    const index = join(dir, 'dist', 'index.html');
    await writeFile(index, (await readFile(index, 'utf8')).replace(`/assets/${script}`, '/assets/index-nuevo.js'));
    // Coming back to the tab is the moment it checks and reloads; the person was not typing.
    await d.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
    await until(async () => (await d.evaluate(() => window.__beforeDeploy !== true).catch(() => false)), 10000);
    await d.locator('.side .row[data-id]').first().waitFor();
    assert.equal(await d.evaluate(() => document.querySelector('script[type="module"][src]').getAttribute('src')), '/assets/index-nuevo.js');
    assert.match(d.url(), /#\/b\/programas$/);
  });
  await step('ended while watching: the terminal ends, then its last screen and Despertar, and it does not wake by itself', p, async () => {
    let exited = false;
    p.on('websocket', socket => socket.on('framereceived', frame => { if (String(frame.payload) === JSON.stringify({ type: 'exit' })) exited = true; }));
    let wakes = 0;
    const count = request => { if (request.method() === 'POST' && request.url().endsWith('/api/cards/prog-narrow/wake')) wakes++; };
    p.on('request', count);
    await p.goto(base + '/#/card/prog-narrow'); await p.locator('.xterm-screen').waitFor();
    await tmux('kill-session','-t','prog-narrow');
    // (its CLI window went with it: a later step that picks a session with a CLI pane must not pick this one)
    cliPanes.delete('prog-narrow');
    await until(() => exited, 12000);
    await p.locator('.wact .btn.p', { hasText: tr('Despertar') }).waitFor({ timeout: 15000 });
    await p.locator('.lastscreen').waitFor();
    const c = await cardOf('prog-narrow');
    assert.deepEqual([c.session, c.why, c.canWake], [null, 'closed', true]);
    // only opening a sleeping thread wakes it: one that ends under his eyes stays ended
    await p.waitForTimeout(3000);
    p.off('request', count);
    assert.equal(wakes, 0, 'no wake request');
    assert.equal((await cardOf('prog-narrow')).session, null, 'still ended');
    assert.equal(await p.locator('.wact .btn.p').innerText(), tr('Despertar'));
  });
  await step('phone no horizontal overflow', p, async () => {
    await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth || (() => { throw new Error('horizontal overflow'); })());
  });
  await step('Conversación: a Claude thread opens on it, no switch, turns fold, the composer types into the pane, live in < 1 s, a subagent in the panel, the tab remembered', d, async () => {
    const home = join(dir, 'claude-1');
    await tmux('new-session', '-d', '-s', 'prog-chat', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' '${join(dir, 'bin', 'fakeclaude')}'`);
    const pid = Number(await tmux('display-message', '-p', '-t', 'prog-chat', '#{pane_pid}'));
    await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: 'e2e-chat' }));
    const file = join(home, 'projects', 'e2e', 'e2e-chat.jsonl');
    const at = (s) => new Date(Date.now() - s * 1000).toISOString();
    const row = (r) => JSON.stringify(r) + '\n';
    await writeFile(file, [
      row({ type: 'user', uuid: 'e2e-u1', timestamp: at(60), message: { content: 'Revisa el cálculo del resultado' } }),
      row({ type: 'assistant', uuid: 'e2e-a1', timestamp: at(58), effort: 'high', message: { id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { description: 'Correr las pruebas del resultado', command: 'npm test -- iva' } }] } }),
      row({ type: 'user', uuid: 'e2e-r1', timestamp: at(55), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: '12 passed' }] } }),
      row({ type: 'assistant', uuid: 'e2e-a2', timestamp: at(54), message: { id: 'm2', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Hola desde el transcript: **el resultado ya sale bien**.\n\n| Compilación | Antes | Después |\n|---|---|---|\n| 123 | doble | correcto |' }] } }),
      row({ type: 'system', subtype: 'turn_duration', uuid: 'e2e-s1', timestamp: at(54), durationMs: 6000 }),
    ].join(''));
    await until(async () => (await cardOf('prog-chat'))?.agent === 'claude', 15000);
    // the server this run tests may not have the parity routes yet: then (and only then) their one 404 each is expected
    await d.goto(base + '/#/card/prog-chat');
    // every Claude session card has the conversation (no switch): it opens on Conversación
    await d.locator('.thead .tabs [role="tab"][aria-selected="true"]', { hasText: tr('Conversación') }).waitFor({ timeout: 10000 });
    assert.equal((await cardOf('prog-chat')).conversation, true, 'a Claude session card has the conversation by rule');
    await threadDetails(d);
    assert.equal(await d.locator('[role="switch"], .convsw').count(), 0, 'Detalles has no Conversación switch');
    assert.doesNotMatch(await d.locator('.cmpop').innerText(), new RegExp(lit('Conversación')));
    await d.keyboard.press('Escape');
    await d.locator('.cmpop').waitFor({ state: 'detached' });
    await d.locator('.cbk.k-text', { hasText: tr('Hola desde el transcript') }).waitFor({ timeout: 10000 });
    await d.locator('.cbk.k-text table').waitFor();
    assert.equal(await d.locator('.cbk.k-user', { hasText: tr('Revisa el cálculo del resultado') }).count(), 1, 'the owner\'s message once');
    // (the 10 points, 2) a finished turn folds everything intermediate behind one head, "Trabajó 6 s ›", and keeps the
    // final answer with Copiar under it; opened, the tool call is its own step row (the steps contract, 2026-11-30)
    const folded = d.locator('.cbk.k-work[data-running="0"] .cworkb').first();
    await folded.waitFor();
    assert.equal(await folded.innerText(), tr('Trabajó 6 s'));
    assert.equal(await d.locator('.ccol > .cbk.k-copy [data-act="copy-reply"]').count(), 1, 'Copiar under the answer');
    await folded.click();
    const stepRow = d.locator('.ccol > .cbk.mid .cai[data-kind="bash"]').first();
    assert.deepEqual([await stepRow.locator('.caib .l').textContent(), await stepRow.getAttribute('data-status')], ['Correr las pruebas del resultado', 'done'], 'the tool call as its own step row');
    // the parity status route is real here: the composer bar shows what the fake's status line and transcript say (the
    // model with its effort and the permission mode; the context only as a warning from 80 %, so not at 42 %)
    const status = (await api('/api/cards/prog-chat/conversation/status'));
    assert.equal(status.status, 200, 'the server under test has the status route');
    assert.equal(status.data.context.usedPercent, 42);
    await until(async () => (await d.locator('[data-slot="model"]').textContent().catch(() => '')) === `Opus 5.5 ${tr('Alto')}`, 10000);
    const strip = await d.evaluate(() => Object.fromEntries(['model', 'context', 'usage', 'permission-mode'].map((k) => [k, document.querySelector(`[data-slot="${k}"]`)?.textContent ?? ''])));
    assert.deepEqual(strip, { model: `Opus 5.5 ${tr('Alto')}`, context: '', usage: '', 'permission-mode': tr('Aprobar ediciones') }, `composer bar: ${JSON.stringify(strip)}`);
    assert.ok(!/null|undefined|NaN/.test(await d.locator('.ccf .csl').textContent()), 'no raw nulls in the composer bar');
    // one text box: the composer (no "Escribirle a…" box under a conversation)
    assert.equal(await d.locator('.tbot .say textarea').count(), 0, 'no second text box');
    // typing anywhere on the page lands in the composer (Slack-like), the first key and an accent included
    await d.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
    await d.keyboard.type('tecleo á');
    assert.equal(await d.locator('.ccb textarea').inputValue(), tr('tecleo á'), 'typed on the page body, it is in the composer');
    assert.ok(await d.locator('.ccb textarea').evaluate((el) => document.activeElement === el), 'the composer has the focus');
    // Esc with a draft leaves the composer and keeps the text; the card stays open
    await d.keyboard.press('Escape');
    await d.waitForTimeout(200);
    assert.equal(await d.locator('.chatv').count(), 1, 'Esc with a draft does not close the card');
    assert.equal(await d.locator('.ccb textarea').inputValue(), tr('tecleo á'), 'Esc with a draft keeps the text');
    // the composer types into the pane, exactly like the terminal (text, then Enter)
    await d.locator('.ccb textarea').fill('HOLA-E2E desde la conversación');
    await d.locator('.ccb textarea').press('Enter');
    await until(async () => (await capture('prog-chat')).includes(tr('Escribo: HOLA-E2E desde la conversación')), 10000);
    assert.equal(await d.evaluate(() => sessionStorage.getItem('forja.draft.prog-chat')), null, 'a sent message clears the draft');
    // the pane's in-progress text shows as Escribiendo…
    // (one line in the turn's foot, not a block that comes and goes)
    await d.locator('.cbk.k-foot .lbl', { hasText: 'Escribo: HOLA-E2E' }).waitFor({ timeout: 5000 });
    // a line appended to the transcript is on screen in under a second, once
    await appendFile(file, row({ type: 'user', uuid: 'e2e-u2', timestamp: at(0), message: { content: 'HOLA-E2E desde la conversación' } }));
    await d.locator('.cbk.k-user', { hasText: tr('HOLA-E2E desde la conversación') }).waitFor({ timeout: 5000 });
    const t0 = Date.now();
    await appendFile(file, row({ type: 'assistant', uuid: 'e2e-a3', timestamp: at(0), message: { id: 'm3', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'LINEA-EN-VIVO llegó.' }] } }));
    await d.locator('.cbk.k-text', { hasText: 'LINEA-EN-VIVO' }).waitFor({ timeout: 5000 });
    const latency = Date.now() - t0;
    console.log(`CONVERSATION_LIVE_MS ${latency}`);
    assert.ok(latency < 1000, `new transcript content on screen in ${latency} ms`);
    assert.equal(await d.locator('.cbk.k-text', { hasText: 'LINEA-EN-VIVO' }).count(), 1, 'shown once');
    assert.equal(await d.locator('.cbk.pend').count(), 0, 'the sent bubble gave way to the transcript message');
    await snap(d, 'conversacion-real');
    // a subagent: the session's own background Agent call and its child transcript under <session>/subagents; the
    // registry entry proves this process, so the child started by it reads as running
    const paneId = await tmux('display-message', '-p', '-t', 'prog-chat', '#{pane_id}');
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: 'e2e-chat', procStart: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19], tmux: `prog-chat.${paneId}`, startedAt: Date.now() - 300000 }));
    const childDir = join(home, 'projects', 'e2e', 'e2e-chat', 'subagents');
    await mkdir(childDir, { recursive: true });
    const child = join(childDir, 'agent-e2echild1.jsonl');
    const childPrompt = 'Cuenta las pruebas con resultado duplicado y dime cuáles son.';
    await writeFile(child, [
      row({ type: 'user', uuid: 'c-u1', isSidechain: true, timestamp: at(20), message: { content: childPrompt } }),
      row({ type: 'assistant', uuid: 'c-a1', isSidechain: true, timestamp: at(19), message: { id: 'cm1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'c-tool-1', name: 'Bash', input: { description: 'Contar las pruebas con resultado duplicado', command: 'grep -c doble compilaciones.csv' } }] } }),
      row({ type: 'user', uuid: 'c-r1', isSidechain: true, timestamp: at(18), message: { content: [{ type: 'tool_result', tool_use_id: 'c-tool-1', content: '3' }] } }),
      row({ type: 'assistant', uuid: 'c-a2', isSidechain: true, timestamp: at(17), message: { id: 'cm2', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Hay **3** pruebas con resultado duplicado. Reviso cuáles son.' }] } }),
    ].join(''));
    await appendFile(file, [
      row({ type: 'assistant', uuid: 'e2e-a4', timestamp: at(21), message: { id: 'm4', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'tool-agent-1', name: 'Agent', input: { description: 'Revisar las compilaciones', prompt: childPrompt, subagent_type: 'general-purpose', run_in_background: true } }] } }),
      row({ type: 'user', uuid: 'e2e-r4', timestamp: at(21), toolUseResult: { agentId: 'e2echild1', status: 'async_launched' }, message: { content: [{ type: 'tool_result', tool_use_id: 'tool-agent-1', content: 'Async agent launched successfully. agentId: e2echild1' }] } }),
    ].join(''));
    const tasksChip = d.locator('[data-slot="tasks"]');
    await tasksChip.waitFor({ timeout: 10000 });
    // (the 10 points, 6) the pill opens En segundo plano in the side panel; the subagent's row opens its steps there
    await tasksChip.click();
    const childRow = d.locator('.dp .cbg button[data-task="e2echild1"]');
    await childRow.waitFor({ timeout: 10000 });
    assert.equal(await childRow.locator('.n').textContent(), tr('Revisar las compilaciones'));
    await until(async () => (await childRow.locator('.k').textContent()) === tr('Subagente · Trabajando'), 10000);
    assert.equal(await d.locator('.cbg h3[data-section="running"]').textContent(), tr('En curso · 1'));
    await childRow.click();
    const drawer = d.locator('.cdraw.child');
    await drawer.locator('.chask .chq', { hasText: childPrompt }).waitFor({ timeout: 10000 });
    await drawer.locator('.caib', { hasText: tr('Contar las pruebas con resultado duplicado') }).waitFor({ timeout: 10000 });
    await drawer.locator('.cbk.k-text', { hasText: tr('Hay 3 pruebas con resultado duplicado') }).waitFor();
    assert.equal(await drawer.locator('.cbk.k-user').count(), 0, 'the prompt is not repeated as a step');
    // its tool row opens to the step's own command and output
    await drawer.locator('.caib', { hasText: tr('Contar las pruebas con resultado duplicado') }).click();
    await drawer.locator('.caio pre.cmd', { hasText: 'grep -c doble compilaciones.csv' }).waitFor();
    // a step appended to the child transcript shows live, once
    const c0 = Date.now();
    await appendFile(child, row({ type: 'assistant', uuid: 'c-a3', isSidechain: true, timestamp: at(0), message: { id: 'cm3', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'PASO-HIJO-EN-VIVO: son la 123, la 130 y la 131.' }] } }));
    await drawer.locator('.cbk.k-text', { hasText: 'PASO-HIJO-EN-VIVO' }).waitFor({ timeout: 8000 });
    console.log(`CHILD_LIVE_MS ${Date.now() - c0}`);
    await d.waitForTimeout(1500);
    assert.equal(await drawer.locator('.cbk.k-text', { hasText: 'PASO-HIJO-EN-VIVO' }).count(), 1, 'the live child step is shown once');
    // Forge: the subagent's steps are in the panel beside the thread, and its row in the list nests under the thread
    assert.equal(await d.locator('.dp[data-doc="task"] .dslot .cdraw.child').count(), 1, 'the drawer is drawn in the panel');
    await d.locator(`${rowSel('prog-chat')} .tw.has`).waitFor({ timeout: 15000 });
    await snap(d, 'conversacion-subagente');
    await d.keyboard.press('Escape');
    await d.locator('.dp').waitFor({ state: 'detached' });
    // the same drawer from the subagent's one line in the conversation ("Revisar las compilaciones empezó a trabajar")
    await d.locator('.cag', { hasText: `Revisar las compilaciones ${L.chat.agentsStartedOne}` }).click();
    await drawer.locator('.cbk.k-text', { hasText: 'PASO-HIJO-EN-VIVO' }).waitFor({ timeout: 10000 });
    await d.keyboard.press('Escape');
    await d.locator('.dp').waitFor({ state: 'detached' });
    // and from the thread's row in the list: expanded, its subagent opens the same steps
    await d.locator(`${rowSel('prog-chat')} .tw.has`).click();
    await d.locator('.kid .krow[data-task="e2echild1"]').click();
    await drawer.locator('.cbk.k-text', { hasText: 'PASO-HIJO-EN-VIVO' }).waitFor({ timeout: 10000 });
    await d.keyboard.press('Escape');
    await d.locator('.dp').waitFor({ state: 'detached' });
    // the terminal one tap away
    await d.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
    await d.locator('.xterm-screen').waitFor();
    await d.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
    // no switch to turn it off and no route for one
    assert.equal((await api('/api/cards/prog-chat/conversation', 'POST', { on: false })).status, 404, 'the conversation switch route is gone');
    // the owner's last tab is what this card opens on next in this browser: Terminal, and still one text box (the composer's is hidden with it)
    await d.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
    await d.locator('.xterm-screen').waitFor();
    await d.goto(base + '/#/inbox'); await d.locator('.ptv').waitFor();
    await d.goto(base + '/#/card/prog-chat');
    await d.locator('.thead .tabs [role="tab"][aria-selected="true"]', { hasText: 'Terminal' }).waitFor({ timeout: 10000 });
    await d.locator('.xterm-screen').waitFor();
    assert.equal(await d.locator('.tbot .say textarea').count(), 0, 'no second text box on the Terminal tab either');
    // and back: Conversación is remembered the same way
    await d.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
    await d.goto(base + '/#/inbox'); await d.locator('.ptv').waitFor();
    await d.goto(base + '/#/card/prog-chat');
    await d.locator('.thead .tabs [role="tab"][aria-selected="true"]', { hasText: tr('Conversación') }).waitFor({ timeout: 10000 });
    await d.locator('.cbk.k-text', { hasText: 'LINEA-EN-VIVO' }).waitFor({ timeout: 10000 });
  });
  // A Claude session with a long saved conversation and a question for the owner, then the same session asleep.
  const napTurns = 30;
  await step('Para ti → its thread: a decision opens the live session\'s thread on its Conversación (Conversación / Terminal tabs, transcript, the question pinned)', d, async () => {
    const home = join(dir, 'claude-1');
    const file = join(home, 'projects', 'e2e', 'e2e-nap.jsonl');
    const at = (s) => new Date(Date.now() - s * 1000).toISOString();
    const row = (r) => JSON.stringify(r) + '\n';
    const rowsOut = [];
    for (let i = 1; i <= napTurns; i++) {
      const n = String(i).padStart(2, '0');
      rowsOut.push(row({ type: 'user', uuid: `nap-u${n}`, timestamp: at(4000 - i * 100), message: { content: `NAP-PREGUNTA-${n}` } }));
      rowsOut.push(row({ type: 'assistant', uuid: `nap-a${n}`, timestamp: at(3990 - i * 100), message: { id: `nm${n}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: `NAP-RESPUESTA-${n}: listo el paso ${i}.` }] } }));
    }
    await writeFile(file, rowsOut.join(''));
    // the fake writes the Claude session registry for this conversation itself (FAKE_SESSION_ID), like a resumed one
    await tmux('new-session', '-d', '-s', 'prog-nap', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' FAKE_SESSION_ID=e2e-nap '${join(dir, 'bin', 'fakeclaude')}'`);
    await until(async () => (await cardOf('prog-nap'))?.agent === 'claude', 15000);
    await cli('prog-nap', 'ask', '¿Publico el resumen del paso 30?');
    const item = await until(async () => (await state()).inbox.find(i => i.cardId === 'prog-nap'), 10000);
    // Para ti shows the decision; "Responder en el hilo" opens the session's thread on its Conversación
    await d.goto(base + `/#/inbox/${encodeURIComponent(item.id)}`);
    await d.locator('.dec h2', { hasText: tr('¿Publico el resumen del paso 30?') }).waitFor({ timeout: 10000 });
    await d.locator('.dec a.b', { hasText: tr('Responder en el hilo') }).click();
    await d.waitForURL('**/#/card/prog-nap');
    await d.locator('.thead .tabs [role="tab"][aria-selected="true"]', { hasText: tr('Conversación') }).waitFor({ timeout: 10000 });
    assert.deepEqual(await d.locator('.thead .tabs [role="tab"]').allInnerTexts(), [tr('Conversación'), 'Terminal'], 'one tab row in the thread header');
    await d.locator('.cbk.k-text', { hasText: `NAP-RESPUESTA-${napTurns}` }).waitFor({ timeout: 10000 });
    assert.equal(await d.locator('.csleep').count(), 0, 'a live session has no asleep line');
    assert.equal(await d.locator('.ccb textarea').isEnabled(), true, 'the composer is ready');
    // the question is pinned above the composer
    await d.locator('.qp .qt', { hasText: tr('¿Publico el resumen del paso 30?') }).waitFor();
    // the Terminal tab shows the live terminal in place, and back
    await d.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
    await d.locator('.xterm-screen').waitFor({ timeout: 10000 });
    await d.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
    await d.locator('.cbk.k-text', { hasText: `NAP-RESPUESTA-${napTurns}` }).waitFor();
    await snap(d, 'para-ti-al-hilo-vivo');
  });
  // owner GO 2026-12-02: the thread composer always messages the session without answering; the pinned card answers in its own box
  await step('a pinned question: the composer types a plain message into the pane and the question stays open; the card keeps its own answer box', d, async () => {
    await d.locator('.qp .qt', { hasText: tr('¿Publico el resumen del paso 30?') }).waitFor();
    const qid = await d.locator('.qp').getAttribute('data-q');
    assert.equal(await d.locator(`.qp[data-q="${qid}"] .qbox textarea`).getAttribute('placeholder'), tr('O escribe tu respuesta…'), 'the card answers in its own box');
    assert.equal(await d.locator('.qp .linkb.mode').count(), 0, 'no answer-mode toggle on the composer');
    assert.match(await d.locator('.ccb textarea').getAttribute('placeholder'), byLang(/^Escribirle a .+…$/, /^Message .+…$/), 'the composer names the session');
    await d.locator('.ccb textarea').fill('MENSAJE-SIN-CONTESTAR antes revisa el paso 29');
    await d.locator('.ccb textarea').press('Enter');
    await until(async () => (await captureJoined('prog-nap')).includes(tr('Escribo: MENSAJE-SIN-CONTESTAR antes revisa el paso 29')), 10000);
    const q = (await cardOf('prog-nap')).questions.find(x => x.id === qid);
    assert.ok(q && !q.answerPending && !q.pendingAnswer, `the question is still open: ${JSON.stringify(q)}`);
    assert.equal(await d.locator(`.qp[data-q="${qid}"]`).count(), 1, 'and still pinned');
    assert.equal(await d.locator(`.qp[data-q="${qid}"] .qbox textarea`).inputValue(), '', 'the composer\'s words did not go to the card');
    await snap(d, 'escribirle-sin-contestar');
  });
  await step('Asleep, opened: it wakes at once (Despertando…) over its saved conversation (older pages on scroll) and an enabled composer; a start that fails shows why with Despertar, once', d, async () => {
    // put to sleep the way the sleeper leaves it: the program stopped, the card stamped sleptAt
    await until(async () => !!(await stored('prog-nap'))?.resumeId, 15000);
    deliberate.restart = true;
    await tmux('kill-session', '-t', 'prog-nap');
    cliPanes.delete('prog-nap');
    await until(async () => (await cardOf('prog-nap'))?.session === null, 15000);
    await stopServer();
    const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    saved.cards['prog-nap'].sleptAt = new Date().toISOString();
    await writeFile(join(dir, 'state.json'), JSON.stringify(saved));
    await startServer();
    deliberate.restart = false;
    const c = await until(async () => { const card = await cardOf('prog-nap'); return card?.asleep ? card : null; }, 15000);
    assert.deepEqual([c.session, c.asleep, c.canWake, c.conversation], [null, true, true, true], 'asleep, wakeable, with its conversation');
    // opening it wakes it (the owner 2026-11-19). Here that start is held, then fails (502), so the thread stays asleep
    // for the next step, where writing wakes it; a wake {ready} (the composer's) goes through
    let release; const held = new Promise(resolve => (release = resolve));
    napOpenWakes = 0;
    await d.route('**/api/cards/prog-nap/wake', async route => {
      if (JSON.parse(route.request().postData() || '{}').ready === true) return route.continue();
      napOpenWakes++; await held;
      await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'agent did not start' }) }).catch(() => {});
    });
    await d.goto(base + '/#/inbox');
    await d.reload();
    await d.locator('.ptv').waitFor();
    await d.goto(base + '/#/card/prog-nap');
    await d.locator('.thead .tabs [role="tab"][aria-selected="true"]', { hasText: tr('Conversación') }).waitFor({ timeout: 10000 });
    await d.locator('.cbk.k-text', { hasText: `NAP-RESPUESTA-${napTurns}` }).waitFor({ timeout: 10000 });
    await d.locator('.csleep', { hasText: tr('Despertando…') }).waitFor({ timeout: 10000 });
    assert.equal(await d.locator('.ccb textarea').isEnabled(), true, 'the composer of a waking session is ready');
    assert.equal(await d.locator('.wact').count(), 0, 'no Despertar to press first');
    assert.equal(napOpenWakes, 1, 'opening asks one wake');
    assert.equal(await d.locator('.tbot .say textarea').count(), 0, 'one text box: the composer');
    // its question is still pinned, so its row rings (the question outranks the moon)
    await d.locator('.qp .qt', { hasText: tr('¿Publico el resumen del paso 30?') }).waitFor();
    assert.equal(await d.locator(`${rowSel('prog-nap')}[data-status="ask"]`).count(), 1);
    // scrolling up reads the older pages back to the first message
    await until(async () => {
      await d.locator('.cscroll').evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
      return (await d.locator('.cbk.k-user', { hasText: 'NAP-PREGUNTA-01' }).count()) === 1;
    }, 15000);
    const napUsers = () => d.locator('.cbk.k-user').evaluateAll((els) => els.filter((el) => /NAP-PREGUNTA-\d\d/.test(el.textContent || '')).length);
    assert.equal(await napUsers(), napTurns, 'every turn once');
    await snap(d, 'hilo-dormido-despertando');
    // the Terminal tab while it wakes: its last screen and Despertando…
    await d.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
    await d.locator('.wact .btn.p[aria-busy="true"]', { hasText: tr('Despertando…') }).waitFor({ timeout: 10000 });
    // the start fails: why, with Despertar, under the last screen and in the conversation, and no second try by itself
    deliberate.wakeFailed = true;
    release();
    await d.locator('.wact .werr', { hasText: tr('No arrancó. Intenta de nuevo.') }).waitFor({ timeout: 10000 });
    assert.equal(await d.locator('.wact .btn.p').innerText(), tr('Despertar'));
    await d.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
    await d.locator('.csleep', { hasText: tr('No arrancó. Intenta de nuevo.') }).waitFor();
    assert.equal(await d.locator('.csleep .cwake').innerText(), tr('Despertar'));
    await d.waitForTimeout(2000);
    assert.equal(napOpenWakes, 1, 'a failed start is not retried by itself');
    assert.equal((await cardOf('prog-nap')).session, null, 'still asleep');
    await snap(d, 'hilo-no-arranco');
  });
  await step('Asleep: writing in Conversación wakes it (no Despertar), the message arrives once, and the view goes live without a reload', d, async () => {
    // the thread is still the one opened above (its opening wake failed): writing is what wakes it now
    assert.match(d.url(), /#\/card\/prog-nap$/);
    await d.locator('.cbk.k-text', { hasText: `NAP-RESPUESTA-${napTurns}` }).waitFor({ timeout: 10000 });
    // the pinned question would take what is written: Ya no aplica first (it sends nothing and wakes nothing)
    await d.locator('.qp').getByRole('button', { name: tr('Ya no aplica') }).click();
    await d.locator('.qp').waitFor({ state: 'detached' });
    assert.equal((await cardOf('prog-nap')).session, null, `Ya no aplica wakes nothing; wakes logged: ${(await readFile(join(dir, 'sleeper.jsonl'), 'utf8').catch(() => '')).split('\n').filter(l => l.includes('prog-nap') && l.includes('"wake"')).join(' ')}`);
    assert.equal(await d.locator('.ccb textarea').getAttribute('placeholder').then(t => t.startsWith(L.chat.placeholder('').replace(/…$/, '').trim())), true, 'the composer writes to the session again');
    await d.evaluate(() => { window.__sinRecarga = true; });
    await d.locator('.ccb textarea').fill('DESPIERTA-E2E');
    await d.locator('.ccb textarea').press('Enter');
    // at once: the message as sent, and the quiet waking line
    await d.locator('.cbk.k-user.pend', { hasText: 'DESPIERTA-E2E' }).waitFor({ timeout: 2000 });
    await until(async () => { const c = await cardOf('prog-nap'); return c.session === 'prog-nap' && !c.asleep; }, 30000);
    await d.locator('.cbk.k-user:not(.pend)', { hasText: 'DESPIERTA-E2E' }).waitFor({ timeout: 15000 });
    await d.locator('.csleep').waitFor({ state: 'detached', timeout: 10000 });
    await d.waitForTimeout(1500);
    assert.equal(await d.locator('.cbk.k-user', { hasText: 'DESPIERTA-E2E' }).count(), 1, 'shown once');
    const lines = (await readFile(join(dir, 'resumed.keys'), 'utf8')).split('\n').filter(l => l === 'line:DESPIERTA-E2E');
    assert.equal(lines.length, 1, 'the woken session received it exactly once');
    const transcript = (await readFile(join(dir, 'claude-1', 'projects', 'e2e', 'e2e-nap.jsonl'), 'utf8')).split('\n').filter(l => l.includes('"DESPIERTA-E2E"'));
    assert.equal(transcript.length, 1, 'one user row in the transcript');
    assert.equal(await d.evaluate(() => window.__sinRecarga === true), true, 'no page reload');
    assert.ok(await d.locator('.cbk.k-user').evaluateAll((els) => els.filter((el) => /NAP-PREGUNTA-\d\d/.test(el.textContent || '')).length) >= 20, 'the history stays on screen');
    const woke = (await readFile(join(dir, 'sleeper.jsonl'), 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.card === 'prog-nap' && r.action === 'wake');
    assert.deepEqual(woke.map(r => [r.reason, r.slept, r.ok]), [['conversación', true, true]], 'one wake, by the conversation');
    // live now: the Terminal tab is the live terminal
    await d.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
    await d.locator('.xterm-screen').waitFor({ timeout: 10000 });
    await d.locator('.thead .tabs [role="tab"]', { hasText: tr('Conversación') }).click();
    assert.equal(napOpenWakes, 1, 'nothing else asked to wake it');
    await d.unroute('**/api/cards/prog-nap/wake');
    deliberate.wakeFailed = false;
  });
  await step('A Claude session with no saved conversation: its decision in Para ti, one clear line in its thread', d, async () => {
    await tmux('new-session', '-d', '-s', 'prog-bare', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${join(dir, 'claude-1')}' '${join(dir, 'bin', 'fakeclaude')}'`);
    await until(async () => (await cardOf('prog-bare'))?.agent === 'claude', 15000);
    await cli('prog-bare', 'ask', '¿Cierro la rama vieja?');
    await tmux('kill-session', '-t', 'prog-bare');
    cliPanes.delete('prog-bare');
    const c = await until(async () => { const card = await cardOf('prog-bare'); return card?.session === null ? card : null; }, 15000);
    assert.deepEqual([c.conversation, c.canWake], [false, false], 'nothing saved to show or resume');
    const item = await until(async () => (await state()).inbox.find(i => i.cardId === 'prog-bare'), 10000);
    await d.goto(base + `/#/inbox/${encodeURIComponent(item.id)}`);
    await d.locator('.dec h2', { hasText: tr('¿Cierro la rama vieja?') }).waitFor();
    await d.locator('.dec a.b', { hasText: tr('Responder en el hilo') }).click();
    await d.locator('.tbody .note p', { hasText: tr('La sesión terminó') }).waitFor();
    assert.equal(await d.locator('.chatv, .thead .tabs').count(), 0, 'no empty conversation pane');
    await d.locator('.qp .qt', { hasText: tr('¿Cierro la rama vieja?') }).waitFor();
  });
  await step('cannot wake: opening a thread that cannot wake says why at once and asks no wake', d, async () => {
    let wakes = 0;
    const count = request => { if (request.method() === 'POST' && request.url().endsWith('/api/cards/prog-bare/wake')) wakes++; };
    d.on('request', count);
    await d.goto(base + '/#/inbox');
    await d.locator('.ptv').waitFor();
    const opened = Date.now();
    await d.goto(base + '/#/card/prog-bare');
    await d.locator('.tbody .note p', { hasText: tr('La sesión terminó') }).waitFor({ timeout: 2000 });
    assert.ok(Date.now() - opened < 2000, 'the reason shows at once');
    await d.waitForTimeout(1500);
    d.off('request', count);
    assert.equal(wakes, 0, 'no wake request');
    assert.equal(await d.locator('.wact .btn.p').count(), 0, 'no Despertar to press');
    await snap(d, 'no-se-puede-despertar');
  });
  await step('Conversación on a real-layout fleet pane (bypass footer): no permission card, model and effort for this session only, Detener only while it works', d, async () => {
    const home = join(dir, 'claude-1');
    const keys = join(dir, 'fleet-chat.keys');
    await tmux('new-session', '-d', '-s', 'prog-chat-fleet', '-x', '120', '-y', '40', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' FAKE_CLAUDE_LOG='${keys}' '${join(dir, 'bin', 'fakeclaude')}' --mode bypassPermissions --work 8000`);
    const pid = Number(await tmux('display-message', '-p', '-t', 'prog-chat-fleet', '#{pane_pid}'));
    await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: 'e2e-fleet' }));
    const at = (s) => new Date(Date.now() - s * 1000).toISOString();
    const row = (r) => JSON.stringify(r) + '\n';
    await writeFile(join(home, 'projects', 'e2e', 'e2e-fleet.jsonl'), [
      row({ type: 'permission-mode', permissionMode: 'bypassPermissions' }),
      row({ type: 'user', uuid: 'fleet-u1', timestamp: at(30), message: { content: 'Revisa la cola' } }),
      row({ type: 'assistant', uuid: 'fleet-a1', timestamp: at(28), effort: 'high', message: { id: 'fm1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'La cola está vacía. FLOTA-OK' }] } }),
      row({ type: 'system', subtype: 'turn_duration', uuid: 'fleet-s1', timestamp: at(28), durationMs: 2000 }),
    ].join(''));
    await until(async () => (await cardOf('prog-chat-fleet'))?.agent === 'claude', 15000);
    assert.equal((await cardOf('prog-chat-fleet')).conversation, true, 'a Claude session card has the conversation by rule');
    await d.goto(base + '/#/card/prog-chat-fleet');
    await d.locator('.cbk.k-text', { hasText: 'FLOTA-OK' }).waitFor({ timeout: 10000 });
    await d.locator('[data-slot="permission-mode"]', { hasText: tr('Acceso total') }).waitFor({ timeout: 10000 });
    const idle = (await api('/api/cards/prog-chat-fleet/conversation/status')).data;
    assert.deepEqual([idle.screen.kind, idle.permissionMode, idle.working], ['composer', 'bypassPermissions', null], `idle status ${JSON.stringify(idle.screen)}`);
    assert.equal(await d.locator('.cp.live').count(), 0, 'no permission card on an idle pane with the bypass footer');
    assert.equal(await d.locator('.cstop').count(), 0, 'no Detener while idle');
    assert.equal((await api('/api/cards/prog-chat-fleet/conversation/control', 'POST', { op: 'interrupt', expectedSessionId: idle.sessionId, expectedScreenNonce: idle.screen.nonce })).status, 409, 'nothing to interrupt');
    // model and effort from the strip: the server drives the /model picker and keeps the choice to this session (s)
    await d.locator('[data-slot="model"]').click();
    await d.locator('.cpop button', { hasText: 'Sonnet 5.5' }).click();
    await until(async () => /^set:session:Sonnet 5\.5:high$/m.test(await readFile(keys, 'utf8').catch(() => '')), 10000);
    // Esfuerzo is a slider: one stop to the right (Alto → Muy alto) applies when the key is released
    await d.locator('[data-slot="model"]').click();
    await d.locator('.cpop .ctrack[data-effort="high"]').waitFor();
    // (the status line read after the model change: the effort goes only on the input box)
    await until(async () => (await api('/api/cards/prog-chat-fleet/conversation/status')).data.screen?.kind === 'composer', 10000);
    await d.evaluate(() => { window.__toasts = []; new MutationObserver(() => { const t = document.querySelector('.toast.show')?.textContent; if (t) window.__toasts.push(t); }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true }); });
    await d.locator('.cpop .ctrack').focus();
    await d.keyboard.press('ArrowRight');
    await until(async () => /^set:session:Sonnet 5\.5:xhigh$/m.test(await readFile(keys, 'utf8').catch(() => '')), 10000).catch(async (err) => {
      throw new Error(`effort not applied: ${err.message}; toasts ${JSON.stringify(await d.evaluate(() => [...new Set(window.__toasts)]))}; keys ${JSON.stringify((await readFile(keys, 'utf8')).split('\n').slice(-6))}; status ${JSON.stringify((await api('/api/cards/prog-chat-fleet/conversation/status')).data.screen)}`);
    });
    await d.keyboard.press('Escape');
    assert.ok(!/^set:default:/m.test(await readFile(keys, 'utf8')), 'never saved as the default for new sessions');
    // a turn runs: Detener shows and stops it with Escape
    await d.locator('.ccb textarea').fill('TRABAJA-FLOTA');
    await d.locator('.ccb textarea').press('Enter');
    await d.locator('.cstop').waitFor({ timeout: 10000 });
    // typed while it works: typed into the pane at once (the CLI queues it and reads it at its next step), exactly once;
    // (the 10 points, 3) it shows at once as his bubble inside the running turn, marked "la lee en su siguiente paso",
    // with "Enviar ya", which only interrupts (nothing is typed again); the box has no queue row and no ×
    const lines = async (text) => (await readFile(keys, 'utf8')).split('\n').filter(l => l === `line:${text}`).length;
    await d.locator('.ccb textarea').fill('EN-COLA-FLOTA');
    await d.locator('.ccb textarea').press('Enter');
    await until(async () => (await lines('EN-COLA-FLOTA')) === 1, 5000);
    const waitingBubble = d.locator('.ccol > .cbk.pend[data-state="queued"]', { hasText: 'EN-COLA-FLOTA' });
    await waitingBubble.waitFor({ timeout: 5000 });
    assert.equal(await waitingBubble.locator('.cus').evaluate(el => el.firstChild?.textContent), tr('la lee en su siguiente paso'));
    assert.equal(await d.locator('.cqd, .cqx').count(), 0, 'no queue row in the box, and a delivered message cannot be taken back');
    const escapes = async () => (await readFile(keys, 'utf8')).split('\n').filter(l => l === 'key:"\\u001b"').length;
    const before = await escapes();
    await waitingBubble.locator('[data-act="send-now"]').click();
    await until(async () => (await escapes()) === before + 1, 10000);
    await d.waitForTimeout(800);
    assert.equal(await lines('EN-COLA-FLOTA'), 1, 'Enviar ya does not type the message again');
    // Detener: a turn runs again, the empty box's button stops it with Escape. The step waits until the fake really runs
    // the new turn (its line logged, the server reading a running screen) before pressing it: Detener can still show for
    // a beat from the turn Enviar ya just ended, and pressed then there is nothing to stop (the web now reads the screen
    // again first and says so, instead of sending a stale nonce)
    await d.locator('.ccb textarea').fill('TRABAJA-FLOTA-2');
    await d.locator('.ccb textarea').press('Enter');
    await until(async () => (await lines('TRABAJA-FLOTA-2')) === 1 && (await api('/api/cards/prog-chat-fleet/conversation/status')).data.screen?.kind === 'running', 10000);
    await d.locator('.cstop').waitFor({ timeout: 10000 });
    await d.locator('.cstop').click();
    await until(async () => (await escapes()) === before + 2, 10000).catch(async (err) => {
      throw new Error(`Detener sent no Escape: ${err.message}; escapes ${await escapes()} (want ${before + 2}); status ${JSON.stringify((await api('/api/cards/prog-chat-fleet/conversation/status')).data.screen)}; toast «${await d.locator('.toast').innerText().catch(() => '')}»`);
    });
    await d.locator('.cstop').waitFor({ state: 'detached', timeout: 10000 });
    assert.equal(await d.locator('.cp.live').count(), 0, 'still no permission card');
    await snap(d, 'conversacion-flota');
  });
  await step('order by dragging: a drop in a folder in Prioridad makes it Manual on the server (Deshacer); a drop in Fijados pins there; forge card move --top; it all survives a reload', d, async () => {
    await d.goto(base + '/#/inbox'); await d.locator('.ptv').waitFor();
    const folderIds = () => d.evaluate(() => [...document.querySelectorAll('.fold[data-folder="programas"] > .row[data-id]')].map(r => r.dataset.id));
    // a row that moved (a reorder animates) is measured once it stands still
    const settled = async id => {
      let last = null;
      return until(async () => { const box = await d.locator(rowSel(id)).boundingBox(); const same = last && Math.abs(box.y - last.y) < 0.5; last = box; if (!same) await new Promise(r => setTimeout(r, 120)); return same && box; });
    };
    const dragTo = async (from, to) => {
      const a = await settled(from); const b = await settled(to);
      await d.mouse.move(a.x + 70, a.y + a.height / 2); await d.mouse.down();
      await d.mouse.move(a.x + 70, a.y + a.height / 2 - 8, { steps: 3 });
      // the list stays where it was under the pointer when the drag starts (an empty Fijados opens above the view)
      const still = await d.locator(rowSel(to)).boundingBox();
      assert.ok(Math.abs(still.y - b.y) <= 1, `the list moved under the pointer: ${b.y} -> ${still.y}`);
      await d.mouse.move(a.x + 70, b.y + 4, { steps: 14 });
      await d.locator('.dropline').waitFor(); await d.mouse.up();
    };
    const before = await folderIds();
    assert.ok(before.length >= 3, `rows in Programas: ${before}`);
    const [first, , third] = before;
    await dragTo(third, first);
    await until(async () => (await state()).lists?.folders.programas?.mode === 'manual', 10000);
    await until(async () => (await folderIds())[0] === third);
    assert.equal((await state()).lists.folders.programas.ids[0], third, 'the server keeps the owner order');
    await d.locator('.toast.show .tact', { hasText: tr('Deshacer') }).click();
    await until(async () => (await state()).lists.folders.programas.mode === 'priority', 10000);
    // dragged again: Manual; a row dropped in Fijados is pinned at that place
    await dragTo(third, first);
    await until(async () => (await state()).lists.folders.programas.mode === 'manual', 10000);
    const pins = (await state()).lists.pinned;
    if (pins.length) {
      await dragTo(before[1], pins[0]);
      await until(async () => (await state()).lists.pinned[0] === before[1], 10000);
    } else {
      // nothing pinned: dragged up to the list's top edge, the list scrolls to the empty Fijados, and the drop pins it
      const a = await settled(before[1]); const edge = await d.locator('.side .list').boundingBox();
      await d.mouse.move(a.x + 70, a.y + a.height / 2); await d.mouse.down();
      await d.mouse.move(a.x + 70, a.y + a.height / 2 - 8, { steps: 3 }); await d.mouse.move(a.x + 70, edge.y + 4, { steps: 14 });
      await until(async () => (await d.locator('.side .list').evaluate(el => el.scrollTop)) === 0, 5000);
      const zone = await d.locator('.fold[data-folder="pin"] .dropzone').boundingBox();
      await d.mouse.move(a.x + 70, zone.y + zone.height / 2, { steps: 4 });
      await d.locator('.dropline').waitFor(); await d.mouse.up();
      await until(async () => (await state()).lists.pinned[0] === before[1], 10000);
    }
    assert.equal((await cardOf(before[1])).pinned, true);
    // agents get the same verb
    // Finish the drag interaction before observing a different client.
    // The list holds its positions while the pointer is over it.
    await d.mouse.move(700, 300);
    const mover = (await state()).lists.folders.programas.ids.find(id => id.startsWith('prog-') && cliPanes.has(id)) ?? 'prog-alpha';
    await cli(mover, 'card', 'move', '--top');
    await until(async () => (await state()).lists.folders.programas.ids[0] === mover, 10000);
    await until(async () => (await folderIds())[0] === mover).catch(async error => {
      const lists = (await state()).lists;
      throw new Error(`${error.message}: moved ${mover}; page ${await folderIds()}; server ${lists.folders.programas.mode} ${lists.folders.programas.ids}; pinned ${lists.pinned}`);
    });
    await d.reload(); await d.locator('.side .row[data-id]').first().waitFor();
    assert.equal((await folderIds())[0], mover, 'the order survives a reload');
    await snap(d, 'orden-arrastrar');
    // leave the folders as the next steps expect them
    await api('/api/lists/programas/mode', 'POST', { mode: 'priority' });
    if (!pins.includes(before[1])) await api(`/api/cards/${before[1]}`, 'PATCH', { pinned: false });
  });
  await step('Texto en vivo: a new protocol session streams its answer word by word in one block; the final text replaces it; Registro', d, async () => {
    await d.goto(base + '/#/new');
    await d.locator('.newv [data-slot="model"]').click();
    await d.locator('.cpop [data-model="claude:claude-opus-5-5"]').click();
    await d.locator('.newv [data-slot="model"]').click();
    const toggle = d.locator('.cpop [data-act="live-text"]');
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false', 'Texto en vivo starts off');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    await d.keyboard.press('Escape');
    assert.equal(await d.evaluate(() => localStorage.getItem('forja.newSession.liveText')), '1', 'remembered in this browser');
    await d.locator('.newv .ccb textarea').fill('Cuenta del uno al veinte, long');
    const launch = d.waitForResponse(response => response.url().endsWith('/api/sessions') && response.request().method() === 'POST', { timeout: 40000 });
    await d.locator('.newv .ccb textarea').press('Enter');
    const launchResponse = await launch;
    assert.equal(launchResponse.status(), 201, `protocol launch: ${launchResponse.status()} ${await launchResponse.text()}`);
    // the thread opens at once; the server creates it on the protocol transport
    const id = await until(async () => (await state()).cards.find(c => c.transport === 'protocol')?.id, 30000);
    await d.locator(`.thread[data-card="${id}"] .thead .tabs [role="tab"][data-tab="log"]`).waitFor({ timeout: 20000 });
    assert.equal(await d.locator('.thead .tabs [role="tab"]').nth(1).innerText(), tr('Registro'));
    // mid-stream: one block grows (the partial), with the caret, before the final text arrives
    const streaming = d.locator('.cbk.k-text .md.streaming');
    await streaming.waitFor({ timeout: 20000 });
    const first = await streaming.innerText();
    await d.waitForTimeout(600);
    const later = await d.locator('.cbk.k-text .md.streaming, .cbk.k-text .md').last().innerText();
    assert.ok(later.length > first.length, `the partial text grows (${first.length} → ${later.length})`);
    await snap(d, 'texto-en-vivo');
    // the final event takes the same block: no streaming block left, the whole answer once
    await streaming.waitFor({ state: 'detached', timeout: 20000 });
    await until(async () => (await d.locator('.cbk.k-text').last().innerText()).trim().endsWith('20'), 10000);
    assert.equal(await d.locator('.cbk.k-text').filter({ hasText: /^\s*1\s+2\s+3/ }).count(), 1, 'the answer is one block');
    // a protocol thread takes files like any thread (its worker resolves the upload ids) and has no permission mode
    await d.locator('.ccf .plus').click();
    assert.equal(await d.locator('.cpop [data-act="attach"]').count(), 1, 'Adjuntar on a protocol thread');
    await d.keyboard.press('Escape');
    assert.equal(await d.locator('[data-slot="permission-mode"]').count(), 0, 'no permissions shield on a protocol thread');
    // off again, so the next new sessions are the terminal's
    await d.goto(base + '/#/new');
    await d.locator('.newv [data-slot="model"]').click();
    await d.locator('.cpop [data-act="live-text"]').click();
    await d.keyboard.press('Escape');
    assert.equal(await d.evaluate(() => localStorage.getItem('forja.newSession.liveText')), '0', 'turned off in this browser');
  });
  // acceptance run 2026-11-13 (D05): a protocol thread's control the worker took is a success, never "Revisa la terminal"
  await step('protocol thread: Enviar ya on a queued message is acknowledged as done, with no terminal in its words', d, async () => {
    const id = (await state()).cards.find(c => c.transport === 'protocol')?.id;
    assert.ok(id, 'the protocol thread of the step before');
    await d.goto(base + `/#/card/${encodeURIComponent(id)}`);
    await d.locator('.chatv .ccb textarea').waitFor({ timeout: 10000 });
    await d.locator('.ccb textarea').fill('Otra vez del uno al veinte, long');
    await d.locator('.ccb textarea').press('Enter');
    await d.locator('.cstop').waitFor({ timeout: 10000 });
    await d.evaluate(() => { window.__toasts = []; new MutationObserver(() => { const t = document.querySelector('.toast.show')?.textContent; if (t && window.__toasts.at(-1) !== t) window.__toasts.push(t); }).observe(document.body, { subtree: true, childList: true, characterData: true }); });
    await d.locator('.ccb textarea').fill('EN-COLA-PROTOCOLO');
    await d.locator('.ccb textarea').press('Enter');
    await d.locator('.ccol > .cbk.pend [data-act="send-now"]').click({ timeout: 10000 });
    await until(async () => (await d.evaluate(() => window.__toasts.length)) > 0, 10000);
    const said = await d.evaluate(() => window.__toasts);
    assert.ok(said.every(x => !byLang(/terminal|no lo aceptó|Detenido/i, /terminal|didn't accept|Stopped/i).test(x)), `a control the worker took is a success, and Enviar ya never says Detenido: ${JSON.stringify(said)}`);
    await snap(d, 'protocolo-enviar-ya');
  });
  // owner 2026-11-18: reading above while the agent streams. On the real server a protocol session streams a long
  // answer in small deltas; at the end and untouched the view follows it; up by any amount (the wheel on a desk, a finger
  // on a phone) it stops at once and what he reads does not move while the text keeps coming below, the streamed block
  // included; back at the end by his own scroll, Ir a lo último or a send, it follows again
  await step('reading above while a long answer streams: up by any amount it stays put, the end, Ir a lo último and a send follow again (desktop and phone)', d, async () => {
    const shots = '/tmp/claude-1000/forge-build/shots/scroll';
    await mkdir(shots, { recursive: true });
    // one protocol thread per device; the first answer (shorter) is what there is to read above
    const made = {};
    for (const mode of ['desktop', 'phone']) {
      const r = await api('/api/sessions', 'POST', { name: `leer-arriba-${mode}`, task: 'leer arriba corto', agent: 'claude', model: 'claude-opus-5-5', account: 'auto', board: 'programas', transport: 'protocol' });
      assert.ok(r.status < 300 && r.data?.transport === 'protocol' && r.data.id, `the protocol thread starts: ${r.status} ${JSON.stringify(r.data)}`);
      made[mode] = r.data.id;
    }
    for (const [page, mode] of [[d, 'desktop'], [p, 'phone']]) {
      const id = made[mode];
      await page.goto(base + `/#/card/${encodeURIComponent(id)}`);
      await page.locator('.chatv .ccb textarea').waitFor({ timeout: 20000 });
      await page.locator('.cbk.k-text', { hasText: 'LECTURA-FIN' }).waitFor({ timeout: 90000 });
      await until(async () => (await page.locator('.cbk.k-text .md.streaming').count()) === 0 && !(await page.locator('.cstop').count()), 30000);
      const box = page.locator('.ccb textarea');
      await box.fill('leer arriba');
      if (mode === 'phone') await page.locator('.ccb .ccs').click(); else await box.press('Enter');
      await page.locator('.cbk.k-text .md.streaming').waitFor({ timeout: 20000 });
      await page.waitForTimeout(800);
      const gap = () => page.evaluate(() => { const el = document.querySelector('.cscroll'); return el.scrollHeight - el.scrollTop - el.clientHeight; });
      // every frame for `ms`, and on until the answer has grown at least once (a loaded host can stall the stream for a
      // moment; what is judged is the view while it grows): the end's distance, and how far the first block in view moved
      const watch = (ms) => page.evaluate(async (ms) => {
        const sc = document.querySelector('.cscroll');
        const v = () => sc.getBoundingClientRect().top;
        const first = [...sc.querySelectorAll('.cbk[data-id]')].find((b) => b.getBoundingClientRect().bottom > v());
        const id = first?.dataset.id ?? null;
        const top0 = first ? first.getBoundingClientRect().top - v() : 0;
        const h0 = sc.scrollHeight;
        const r = { id, streamed: !!first?.querySelector('.md.streaming'), moved: 0, gapMax: 0, frames: 0, gone: false, grew: 0 };
        const end = performance.now() + ms, cap = performance.now() + 30000;
        await new Promise((done) => {
          const frame = () => {
            const n = id ? sc.querySelector(`.cbk[data-id="${CSS.escape(id)}"]`) : null;
            if (!n) r.gone = true; else r.moved = Math.max(r.moved, Math.abs(n.getBoundingClientRect().top - v() - top0));
            r.gapMax = Math.max(r.gapMax, sc.scrollHeight - sc.scrollTop - sc.clientHeight);
            r.frames++;
            const now = performance.now();
            if (now < end || sc.scrollHeight === h0 && now < cap) requestAnimationFrame(frame); else done();
          };
          requestAnimationFrame(frame);
        });
        r.grew = sc.scrollHeight - h0;
        return r;
      }, ms);
      const rect = await page.locator('.cscroll').boundingBox();
      const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
      const cdp = mode === 'phone' ? await page.context().newCDPSession(page) : null;
      // a finger on the text dragged by `dy` (down: the view goes up), lifted at rest or while moving fast
      const drag = async (y, dy, fling = false) => {
        const at = (yy) => [{ x: Math.round(cx), y: Math.round(yy), id: 1 }];
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(y) });
        const steps = fling ? 8 : Math.max(4, Math.ceil(Math.abs(dy) / 10));
        for (let i = 1; i <= steps; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(y + (dy * i) / steps) }); await page.waitForTimeout(16); }
        if (!fling) await page.waitForTimeout(100);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      // the scroll has landed: the view moved and holds still for a few frames (a loaded host applies input late)
      const landed = (from) => page.evaluate(async (from) => {
        const sc = document.querySelector('.cscroll');
        let last = sc.scrollTop, still = 0;
        const cap = performance.now() + 10000;
        await new Promise((done) => { const frame = () => { const top = sc.scrollTop; still = top === last && top !== from ? still + 1 : 0; last = top; if (still >= 5 || performance.now() > cap) done(); else requestAnimationFrame(frame); }; requestAnimationFrame(frame); });
      }, from);
      const up = async (px) => {
        const from = await page.evaluate(() => document.querySelector('.cscroll').scrollTop);
        if (cdp) await drag(cy - 120, px);
        else { await page.mouse.move(cx, cy); await page.mouse.wheel(0, -px); }
        await landed(from);
      };
      const down = async () => {
        for (let i = 0; i < 60 && (await gap()) > 1; i++) {
          if (cdp) await drag(cy + 250, -500, true); else await page.mouse.wheel(0, 100000);
          await page.waitForTimeout(cdp ? 120 : 150);
        }
        assert.ok((await gap()) <= 1, `${mode}: back at the end by his own scroll`);
      };
      const following = (r, what) => assert.ok(r.grew > 0 && r.gapMax <= 1, `${mode} ${what}: the end stays in view while the answer streams: ${JSON.stringify(r)}`);
      const still = (r, what) => assert.ok(r.grew > 0 && r.id && !r.gone && r.moved <= 1, `${mode} ${what}: what he reads stays put (≤ 1 px) while the answer streams below: ${JSON.stringify(r)}`);
      const results = {};
      // (a) at the end, untouched: it follows
      following(results.end = await watch(2000), 'at the end');
      // (b) a small move up, then a bigger one
      await up(mode === 'phone' ? 40 : 30);
      still(results.small = await watch(3200), mode === 'phone' ? 'a 40 px touch drag up' : 'a 30 px wheel up');
      assert.ok(await page.locator('.cjump').isVisible(), `${mode}: reading above while it streams, Ir a lo último offers the end`);
      await up(300);
      still(results.big = await watch(3200), mode === 'phone' ? 'a 300 px touch drag up' : 'a 300 px wheel up');
      // (c) back at the end by his own scroll
      await down();
      following(results.back = await watch(1500), 'back at the end by his own scroll');
      // reading inside the block that streams (taller than the screen by now)
      await until(async () => page.evaluate(() => { const b = document.querySelector('.cbk.k-text .md.streaming'); return !!b && b.getBoundingClientRect().height > document.querySelector('.cscroll').clientHeight + 450; }), 60000);
      await up(300);
      still(results.inside = await watch(3200), 'reading inside the block that streams');
      assert.ok(results.inside.streamed, `${mode}: the block in view is the one that streams: ${JSON.stringify(results.inside)}`);
      await page.screenshot({ path: join(shots, `e2e-${mode}-leyendo-arriba.png`) });
      await snap(page, 'leer-arriba-durante-stream');
      // (d) Ir a lo último
      await page.locator('.cjump').click();
      await page.waitForTimeout(900);
      following(results.jump = await watch(1500), 'after Ir a lo último');
      // (e) up again, then he sends
      await up(300);
      still(results.again = await watch(1200), 'up again before sending');
      await box.fill('Sigue, te leo');
      if (mode === 'phone') await page.locator('.ccb .ccs').click(); else await box.press('Enter');
      await page.waitForTimeout(400);
      following(results.sent = await watch(1500), 'after he sends');
      console.log(`READ_ABOVE ${mode} ${Object.entries(results).map(([k, r]) => `${k}: moved ${r.moved.toFixed(2)} gap ${r.gapMax.toFixed(2)} grew ${r.grew} frames ${r.frames}`).join(' | ')}`);
      // the long answer stops here (Detener), so the run goes on with an idle thread
      await page.locator('.cstop').click().catch(() => {});
    }
  });
  // acceptance run 2026-11-13 (D09): ⌘K finds a folder; choosing it opens it in the list
  await step('new chat with Texto en vivo (Claude, protocol): the first message reaches the worker with the image as an image', d, async () => {
    const received = join(dir, 'claude-1', 'image-received.json');
    await rm(received, { force: true });
    const chosen = await newChat(d, 'claude:claude-opus-5-5');
    await d.locator('.newv [data-slot="model"]').click();
    const toggle = d.locator('.cpop [data-act="live-text"]');
    if (await toggle.getAttribute('aria-checked') !== 'true') await toggle.click();
    await d.keyboard.press('Escape');
    await pickFiles(d, [{ name: 'pixel.png', mimeType: 'image/png', buffer: PIXEL }]);
    await d.locator('.newv .ccb textarea').fill('Describe la imagen E2E');
    const known = await knownIds();
    const launch = d.waitForResponse(r => r.url().endsWith('/api/sessions') && r.request().method() === 'POST', { timeout: 40000 });
    await d.locator('.newv .ccb textarea').press('Enter');
    const response = await launch;
    assert.equal(response.status(), 201, `protocol launch: ${await response.text()}`);
    assert.equal(JSON.parse(response.request().postData()).uploadIds.length, 1);
    await until(async () => existsSync(received), 20000);
    const parts = JSON.parse(await readFile(received, 'utf8'));
    assert.ok(parts.some(x => x.type === 'image' && x.media_type === 'image/png' && x.bytes > 0), JSON.stringify(parts));
    // off again, so the next new sessions are the terminal's
    await d.goto(base + '/#/new');
    await d.locator('.newv [data-slot="model"]').click();
    await d.locator('.cpop [data-act="live-text"]').click();
    await d.keyboard.press('Escape');
    assert.equal(await d.evaluate(() => localStorage.getItem('forja.newSession.liveText')), '0', 'turned off in this browser');
    await newChat(d, chosen);
    await dropNew(known);
  });
  await step('a sent composer image stays as a thumbnail and opens in the viewer', d, async () => {
    const chosen = await newChat(d, 'claude:claude-opus-5-5');
    await d.locator('.newv [data-slot="model"]').click();
    const toggle = d.locator('.cpop [data-act="live-text"]');
    if (await toggle.getAttribute('aria-checked') !== 'true') await toggle.click();
    await d.keyboard.press('Escape');
    // a picture that can be seen (160×100, blue with a white band), drawn by the browser itself
    const picture = Buffer.from((await d.evaluate(() => { const c = document.createElement('canvas'); c.width = 160; c.height = 100; const g = c.getContext('2d'); g.fillStyle = '#2563eb'; g.fillRect(0, 0, 160, 100); g.fillStyle = '#ffffff'; g.fillRect(0, 40, 160, 20); return c.toDataURL('image/png'); })).split(',')[1], 'base64');
    await pickFiles(d, [{ name: 'banda.png', mimeType: 'image/png', buffer: picture }]);
    await d.locator('.newv .ccb textarea').fill('Keep this image visible');
    const known = await knownIds();
    await d.locator('.newv .ccb textarea').press('Enter');
    await d.waitForURL('**/#/card/**');
    const sent = d.locator('.cbk.k-user:not(.pend)', { hasText: 'Keep this image visible' });
    const thumbnail = sent.locator('img').first(); await thumbnail.waitFor({ timeout: 15000 });
    await until(async () => thumbnail.evaluate(img => img.complete && img.naturalWidth === 160 && img.naturalHeight === 100), 5000);
    assert.equal(await thumbnail.getAttribute('loading'), 'lazy', 'thumbnails load lazily');
    await snap(d, 'sent-image-thumbnail');
    await thumbnail.click();
    const viewer = d.getByRole('dialog'); await viewer.waitFor();
    await until(async () => viewer.locator('img').first().evaluate(img => img.complete && img.naturalWidth === 160), 5000);
    await until(async () => viewer.evaluate(el => getComputedStyle(el).opacity === '1'), 3000);
    await snap(d, 'sent-image-viewer');
    await d.keyboard.press('Escape'); await viewer.waitFor({ state: 'detached' });
    await d.goto(base + '/#/new'); await d.locator('.newv [data-slot="model"]').click();
    await d.locator('.cpop [data-act="live-text"]').click(); await d.keyboard.press('Escape');
    await newChat(d, chosen); await dropNew(known);
  });
  // owner GO 2026-11-30: in a fresh browser a new Claude chat has Texto en vivo on and the real server makes a protocol
  // thread; once turned off, that browser keeps it off after a reload
  await step('a fresh browser starts a new Claude chat on Texto en vivo by default; turned off, it stays off after a reload', d, async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const f = await openPage(context, 'desktop');
      const toggle = f.locator('.cpop [data-act="live-text"]');
      await f.goto(base + '/#/new'); await f.locator('.newv .ccb textarea').waitFor();
      assert.equal(await f.evaluate(() => localStorage.getItem('forja.newSession.liveText')), null, 'a fresh browser has no stored choice');
      await f.locator('.newv [data-slot="model"]').click();
      await f.locator('.cpop [data-model="claude:claude-opus-5-5"]').click();
      await f.locator('.newv [data-slot="model"]').click();
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute('aria-checked'), 'true', 'Texto en vivo is on by default');
      await snap(f, 'texto-en-vivo-por-defecto');
      await f.keyboard.press('Escape');
      const known = await knownIds();
      await f.locator('.newv .ccb textarea').fill('Cuenta del uno al tres');
      const launch = f.waitForResponse(r => r.url().endsWith('/api/sessions') && r.request().method() === 'POST', { timeout: 40000 });
      await f.locator('.newv .ccb textarea').press('Enter');
      const response = await launch;
      assert.equal(response.status(), 201, `default launch: ${await response.text()}`);
      assert.equal(JSON.parse(response.request().postData()).transport, 'protocol', 'the start asks for the protocol transport');
      const id = await until(async () => (await state()).cards.find(c => !known.has(c.id))?.id, 30000);
      assert.equal((await state()).cards.find(c => c.id === id)?.transport, 'protocol', 'the server made a protocol thread');
      await f.goto(base + '/#/new'); await f.locator('.newv .ccb textarea').waitFor();
      await f.locator('.newv [data-slot="model"]').click();
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-checked'), 'false');
      assert.equal(await f.evaluate(() => localStorage.getItem('forja.newSession.liveText')), '0', 'turned off, this browser remembers it');
      await f.keyboard.press('Escape');
      // (a reload forgets the chosen agent, so Claude is chosen again: the switch is offered for Claude and Codex)
      await f.reload(); await f.locator('.newv .ccb textarea').waitFor();
      await f.locator('.newv [data-slot="model"]').click();
      await f.locator('.cpop [data-model="claude:claude-opus-5-5"]').click();
      await f.locator('.newv [data-slot="model"]').click();
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute('aria-checked'), 'false', 'after a reload it is still off');
      await f.keyboard.press('Escape');
      await dropNew(known);
    } finally { await context.close(); }
  });
  await step('⌘K finds a folder and opens it in the list', d, async () => {
    await d.goto(base + '/#/inbox'); await d.locator('.ptv').waitFor();
    await d.keyboard.press('Control+k');
    await d.locator('.pal input').fill('Programas');
    await d.locator('.pal .pi[data-key="f:programas"]').click();
    await d.locator('.fold[data-folder="programas"] .sec[aria-expanded="true"]').waitFor({ timeout: 5000 });
  });
  await step('a turn that runs stays still on the real server: nothing on screen moves or goes away, the turn only grows, the last line keeps its place', d, async () => {
    const home = join(dir, 'claude-1');
    const file = join(home, 'projects', 'e2e', 'e2e-steady.jsonl');
    await writeFile(file, '');
    await tmux('new-session', '-d', '-s', 'prog-steady', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' FAKE_CLAUDE_TRANSCRIPT='${file}' '${join(dir, 'bin', 'fakeclaude')}' --work 9000`);
    const pid = Number(await tmux('display-message', '-p', '-t', 'prog-steady', '#{pane_pid}'));
    await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: 'e2e-steady' }));
    const row = (r) => JSON.stringify({ timestamp: new Date().toISOString(), ...r }) + '\n';
    // a thread longer than the screen, so the view is at its end (pinned) when the turn starts, as in a real session
    const earlier = Array.from({ length: 12 }, (_, i) => row({ type: 'user', uuid: `sd-hu${i}`, message: { content: `Pregunta anterior ${i + 1}` } }) + row({ type: 'assistant', uuid: `sd-ha${i}`, message: { id: `shm${i}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: `Respuesta anterior ${i + 1}. ${'Una línea de contexto para llenar la pantalla. '.repeat(6)}` }] } })).join('');
    await appendFile(file, earlier + row({ type: 'user', uuid: 'sd-u0', message: { content: 'Hola' } }) + row({ type: 'assistant', uuid: 'sd-a0', message: { id: 'sm0', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Hola, ¿qué reviso?' }] } }));
    await until(async () => (await cardOf('prog-steady'))?.conversation === true, 15000);
    await d.goto(base + '/#/card/prog-steady');
    await d.locator('.cbk.k-text', { hasText: tr('¿qué reviso?') }).waitFor({ timeout: 10000 });
    await d.evaluate(() => {
      const S = (window.__stable = { frames: 0, maxShift: 0, worst: '', removed: 0, drops: 0, gapMin: Infinity, gapMax: -Infinity, inTurn: false, footNotLast: 0, steps: [] });
      // the running turn's step rows (each tool call its own row since the steps contract)
      S.count = () => { const heads = col.querySelectorAll(':scope > .cbk.k-work'); let n = 0; for (let el = heads[heads.length - 1]?.nextElementSibling; el; el = el.nextElementSibling) if (el.matches('.k-act')) n += el.querySelectorAll('li.cai[data-status]:not(.cexp)').length; return n; };
      const col = document.querySelector('.ccol');
      let tops = new WeakMap(); const known = new Set(); let last = null;
      const frame = () => {
        // measured from the moment the turn shows (his message landed, its head and foot under it) until it ends (its
        // head says so in the frame it folds: what folds is checked after, on purpose)
        const heads0 = col.querySelectorAll(':scope > .cbk.k-work');
        if (S.inTurn && heads0[heads0.length - 1]?.dataset.running === '0') S.inTurn = false;
        if (!S.inTurn) { tops = new WeakMap(); known.clear(); return requestAnimationFrame(frame); }
        S.frames++;
        const colTop = col.getBoundingClientRect().top;
        const blocks = [...col.querySelectorAll(':scope > .cbk')];
        for (const el of known) if (!el.isConnected) { S.removed++; known.delete(el); }
        for (const el of blocks) {
          known.add(el);
          // (the status line is the running turn's last line since the steps contract: it moves down as the turn grows, by
          // design, and is checked below to be that last line instead)
          const top = el.getBoundingClientRect().top - colTop;
          if (el.classList.contains('k-foot')) tops.set(el, top);
          else if (!tops.has(el)) tops.set(el, top); else if (Math.abs(top - tops.get(el)) > S.maxShift) { S.maxShift = Math.abs(top - tops.get(el)); S.worst = el.className; }
        }
        {
          const heads = col.querySelectorAll(':scope > .cbk.k-work'), feet = col.querySelectorAll(':scope > .cbk.k-foot');
          const head = heads[heads.length - 1], foot = feet[feet.length - 1];
          const all = col.querySelectorAll(':scope > .cbk'), end = all[all.length - 1];
          if (head && foot && end) {
            // the status line ends the running turn (his queued messages, if any, come after it)
            let lastEl = null;
            for (let el = head.nextElementSibling; el; el = el.nextElementSibling) if (!el.matches('.pend')) lastEl = el;
            if (lastEl !== foot) S.footNotLast++;
            const n = S.count();
            if (S.steps.at(-1) !== n) S.steps.push(n);
            const h = end.getBoundingClientRect().bottom - head.getBoundingClientRect().top;
            if (last !== null && h < last - 0.5) S.drops++;
            last = h;
            const sc = document.querySelector('.cscroll');
            const gap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
            S.gapMin = Math.min(S.gapMin, gap); S.gapMax = Math.max(S.gapMax, gap);
          }
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    // his message: the fake works for 9 s while its steps land in the transcript one by one
    await d.locator('.ccb textarea').fill('Busca dónde se valida la sesión');
    await d.locator('.ccb textarea').press('Enter');
    await d.locator('.cbk.k-user:not(.pend)', { hasText: tr('Busca dónde se valida la sesión') }).waitFor({ timeout: 10000 });
    await d.locator('.cbk.k-foot[data-running="1"]').waitFor({ timeout: 10000 });
    assert.ok(await d.evaluate(() => { const el = document.querySelector('.cscroll'); return el.scrollHeight > el.clientHeight + 200; }), 'the thread is longer than the screen');
    // (the count when sampling starts is read here, before the first step is written: a frame can come after it lands)
    await d.evaluate(() => { window.__stable.steps.push(window.__stable.count()); window.__stable.inTurn = true; });
    for (let k = 0; k < 8; k++) {
      await appendFile(file, row({ type: 'assistant', uuid: `sd-t${k}`, message: { id: `st${k}`, model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: `sd-tool-${k}`, name: 'Bash', input: { description: `Paso ${k + 1} de la revisión`, command: `cd server && sed -n '1,200p' src/auth.ts | grep -n guard # ${k}` } }] } }));
      await d.waitForTimeout(300);
      await appendFile(file, row({ type: 'user', uuid: `sd-r${k}`, message: { content: [{ type: 'tool_result', tool_use_id: `sd-tool-${k}`, content: `ok ${k}` }] } }));
      if (k === 3) await appendFile(file, row({ type: 'assistant', uuid: 'sd-i1', message: { id: 'si1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Locating guard code: el guardia valida antes de leer la cookie.' }] } }));
      await d.waitForTimeout(400);
    }
    await appendFile(file, row({ type: 'assistant', uuid: 'sd-f', message: { id: 'sf', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Listo: la sesión se valida después de leer la cookie.' }] } }) + row({ type: 'system', subtype: 'turn_duration', uuid: 'sd-s', durationMs: 8000 }));
    await d.locator('.cbk.k-text', { hasText: tr('Listo: la sesión se valida') }).waitFor({ timeout: 10000 });
    // (this turn's own head: an earlier turn can have an ended head too, e.g. when "Nuevo desde que saliste" sits inside
    // it; `.last()` of the ended heads matched that one while this turn still ran)
    // (polled from here: the real server's CSP refuses the eval behind page.waitForFunction)
    await until(async () => (await d.evaluate(() => [...document.querySelectorAll('.ccol > .cbk.k-work')].at(-1)?.dataset.running)) === '0', 20000);
    await d.waitForTimeout(500);
    const r = await d.evaluate(() => (window.__stable.inTurn = false, window.__stable));
    console.log(`STABLE_TURN frames ${r.frames} shift ${r.maxShift.toFixed(2)} removed ${r.removed} drops ${r.drops} gap ${r.gapMin.toFixed(2)}-${r.gapMax.toFixed(2)}`);
    assert.ok(r.frames > 200, `sampled every frame: ${r.frames}`);
    assert.ok(r.maxShift <= 0.5, `nothing already on screen moved: ${r.maxShift} px (${r.worst})`);
    assert.equal(r.removed, 0, 'nothing shown was removed');
    assert.equal(r.drops, 0, 'the live turn never got shorter');
    assert.ok(r.gapMax - r.gapMin <= 1, `pinned to the end, the last line stays put: ${r.gapMin}–${r.gapMax}`);
    assert.equal(r.footNotLast, 0, 'the status line is always the running turn\'s last line');
    // (the steps contract, 2026-11-30) each step is its own row as soon as it starts, one by one, in order
    assert.deepEqual(r.steps, [0, 1, 2, 3, 4, 5, 6, 7, 8], `each step is its own row as it starts: ${r.steps.join('→')}`);
    // ended, one head "Trabajó 8 s ›" folds the interim text and the steps, the final answer stays; opened, they come back
    // in order
    const head = d.locator('.cbk.k-work[data-running="0"]').last();
    assert.equal(await head.innerText(), tr('Trabajó 8 s'));
    assert.equal(await d.locator('.cbk.k-text', { hasText: 'Locating guard code' }).count(), 0, 'the interim text is in the fold');
    await snap(d, 'turno-estable');
    await head.locator('.cworkb').click();
    assert.equal(await d.locator('.cbk.mid.k-text', { hasText: 'Locating guard code' }).count(), 1, 'opened: the interim text is back');
    assert.deepEqual(await d.locator('.ccol > .cbk.mid .cai[data-kind="bash"] .caib .l').allTextContents(), Array.from({ length: 8 }, (_, k) => `Paso ${k + 1} de la revisión`), 'opened: the eight steps in order');
    await tmux('kill-session', '-t', '=prog-steady');
  });
  // the steps contract on the real server (owner 2026-11-30, "why don't I see ALL the agent is doing?"): the normalizer's
  // public steps reach the web while the turn runs, each its own row (parallel web searches each spinning, then their
  // query and links; a command with what it ran and its output; reads and a search as one Explorado row); lifecycle
  // notices are cards on the session's side with no "[correo]"; [OWNER] is his own bubble
  await step('every step in order while it runs on the real server; lifecycle notices as cards; [OWNER] on his side', d, async () => {
    const home = join(dir, 'claude-1');
    const file = join(home, 'projects', 'e2e', 'e2e-steps.jsonl');
    await writeFile(file, '');
    await tmux('new-session', '-d', '-s', 'prog-steps', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' FAKE_CLAUDE_TRANSCRIPT='${file}' '${join(dir, 'bin', 'fakeclaude')}' --work 15000`);
    const pid = Number(await tmux('display-message', '-p', '-t', 'prog-steps', '#{pane_pid}'));
    await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: 'e2e-steps' }));
    const row = (r) => JSON.stringify({ timestamp: new Date().toISOString(), ...r }) + '\n';
    const use = (id, name, input) => row({ type: 'assistant', uuid: `ss-${id}`, message: { id: `ssm-${id}`, model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name, input }] } });
    const result = (id, content) => row({ type: 'user', uuid: `ssr-${id}`, message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
    await appendFile(file, row({ type: 'user', uuid: 'ss-u0', message: { content: 'Hola' } }) + row({ type: 'assistant', uuid: 'ss-a0', message: { id: 'ssm0', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Hola, dime qué investigo.' }] } }) + row({ type: 'system', subtype: 'turn_duration', uuid: 'ss-s0', durationMs: 1000 }));
    await until(async () => (await cardOf('prog-steps'))?.conversation === true, 15000);
    await d.goto(base + '/#/card/prog-steps');
    await d.locator('.cbk.k-text', { hasText: 'dime qué investigo' }).waitFor({ timeout: 10000 });
    await d.locator('.ccb textarea').fill('Mira cómo muestran otras apps cada paso');
    await d.locator('.ccb textarea').press('Enter');
    await d.locator('.cbk.k-user:not(.pend)', { hasText: tr('Mira cómo muestran otras apps cada paso') }).waitFor({ timeout: 10000 });
    await d.locator('.cbk.k-foot[data-running="1"]').waitFor({ timeout: 10000 });
    const queries = ['how the Codex app shows agent steps', 'web search results inline chat UI', 'fold finished agent work in a thread'];
    await appendFile(file, row({ type: 'assistant', uuid: 'ss-th', message: { id: 'ssm-th', model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: 'Primero veo cómo lo hacen otras apps.' }, { type: 'text', text: 'Busco cómo lo muestran otras apps.' }] } }) + queries.map((q, i) => use(`ws${i}`, 'WebSearch', { query: q })).join(''));
    await until(async () => (await d.locator('.ccol .cai[data-kind="web"][data-status="running"] .fspin').count()) === 3, 10000);
    const links = (i) => `Web search results for query: "${queries[i]}"\n\nLinks: ${JSON.stringify([{ title: `Result ${i + 1}a`, url: `https://example.com/${i}/a` }, { title: `Result ${i + 1}b`, url: `https://example.org/${i}/b` }])}\n\nSummary.`;
    await appendFile(file, result('ws0', links(0)) + result('ws1', links(1)) + use('b1', 'Bash', { description: 'Medir el ancho de la conversación', command: 'node scripts/measure.mjs --width 390' }));
    await until(async () => (await d.locator('.ccol .cai[data-kind="bash"][data-status="running"]').count()) === 1, 10000);
    await appendFile(file, result('ws2', links(2)) + result('b1', 'conversation width: 362 px\nrows over the edge: 0') + use('r1', 'Read', { file_path: '/srv/app/web/src/chat/ChatView.tsx' }) + result('r1', 'export function ChatView() {}') + use('g1', 'Grep', { pattern: 'buildBlocks', path: 'web/src' }) + result('g1', 'web/src/chat/ChatView.tsx:61:function buildBlocks('));
    await d.locator('.ccol .cai.cexp[data-status="done"]').waitFor({ timeout: 10000 });
    const rows = await d.evaluate(() => { const all = [...document.querySelectorAll('.ccol > .cbk')]; const h = all.findLastIndex((b) => b.matches('.k-work')); return all.slice(h + 1).flatMap((b) => (b.matches('.k-act') ? [...b.querySelectorAll(':scope > .cal.steps > .cai')].map((li) => `${li.dataset.kind}:${li.dataset.status ?? ''}`) : [b.matches('.k-foot') ? 'foot' : b.className.replace('cbk ', '')])); });
    assert.deepEqual(rows, ['thinking:', 'k-text', 'web:done', 'web:done', 'web:done', 'bash:done', 'explore:done', 'foot'], `every step in order while it runs, the status line last: ${JSON.stringify(rows)}`);
    const search = d.locator('.ccol .cai[data-kind="web"]').first();
    await search.locator('.caib').click();
    assert.deepEqual(await search.locator('.caio .clinks a').evaluateAll((as) => as.map((a) => a.getAttribute('href'))), ['https://example.com/0/a', 'https://example.org/0/b'], 'a web search opens to its result links');
    assert.equal(await search.locator('.caio pre.cmd').textContent(), queries[0], 'and its query');
    const bash = d.locator('.ccol .cai[data-kind="bash"]').first();
    await bash.locator('.caib').click();
    await bash.locator('.caio pre.out', { hasText: 'rows over the edge: 0' }).waitFor({ timeout: 5000 });
    assert.ok((await bash.locator('.caio pre.cmd').textContent()).includes('node scripts/measure.mjs --width 390'), 'a command opens to what it ran');
    assert.deepEqual(await d.locator('.ccol .cai.cexp > .cal > .cai .caib .l').allTextContents(), ['ChatView.tsx', 'buildBlocks · src'], 'the read and the search are one Explorado row (a grep is labelled by its pattern and its folder\'s name)');
    await d.locator('.cscroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await pairScreenshot(d, 'pasos-en-vivo');
    await appendFile(file, row({ type: 'assistant', uuid: 'ss-f', message: { id: 'ssm-f', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Listo: cada paso se ve en orden.' }] } }) + row({ type: 'system', subtype: 'turn_duration', uuid: 'ss-s1', durationMs: 12000 }));
    // (the turn ends when the fake's 15 s of work end: the screen, not the transcript, says a turn runs)
    await until(async () => (await d.evaluate(() => [...document.querySelectorAll('.ccol > .cbk.k-work')].at(-1)?.dataset.running)) === '0', 30000);
    assert.equal(await d.locator('.ccol .cbk.k-work').last().locator('.cworkb').innerText(), tr('Trabajó 12 s'), 'it folds into "Trabajó 12 s"');
    // Invented lifecycle notices, one wrapped in a pasted block, and an owner reply.
    await appendFile(file,
      row({ type: 'user', uuid: 'ss-l1', message: { content: '<pasted_content id="p1">\n[NEW-REQUEST] Ada Demo · Hola, quiero revisar el tema\nCanal: ejemplo · Hora: 10:42\n</pasted_content id="p1">' } })
      + row({ type: 'user', uuid: 'ss-l2', message: { content: '[WAITING] Parser Example · Lleva 26 h sin contestar\nRef: 120363000000000001@g.us' } })
      + row({ type: 'user', uuid: 'ss-owner', message: { content: '[OWNER] Sobre «Abro la prueba?»: Si, ábrela.' } }));
    await d.locator('.ccol .cbk.k-user .cu.relayed').waitFor({ timeout: 10000 });
    const cards = await d.evaluate(() => [...document.querySelectorAll('.ccol .cev')].map((c) => ({ tag: c.dataset.tag, label: c.querySelector('.cevk')?.textContent, line: c.querySelector('.cevl')?.textContent })));
    assert.deepEqual(cards.map((c) => [c.tag, c.label]), [['NEW-REQUEST', byLang('Solicitud nueva', 'New request')], ['WAITING', byLang('En espera', 'Waiting')]], `two event cards: ${JSON.stringify(cards)}`);
    assert.ok(cards[0].line.startsWith('Ada Demo · Hola, quiero revisar el tema'), `who · body: ${cards[0].line}`);
    const text = await d.locator('.ccol').innerText();
    assert.ok(!text.includes('[correo]') && !text.includes(L.chat.pasted(1).split(' · ')[0]) && !/(From|De) (WAITING|NEW-REQUEST|owner)/i.test(text), 'no [correo], no pasted text, no "From <TAG>"');
    await d.locator('.ccol .cev[data-tag="WAITING"] [data-act="event-all"]').click();
    assert.ok((await d.locator('.ccol .cev[data-tag="WAITING"] .cevx').textContent()).includes('120363000000000001@g.us'), 'Mostrar todo keeps the sample external id');
    assert.deepEqual([await d.locator('.ccol .cu.relayed .cuf').textContent(), await d.locator('.ccol .cu.relayed .cut').textContent()], [tr('Tus palabras, reenviadas'), 'Sobre «Abro la prueba?»: Si, ábrela.'], '[OWNER] is his bubble, labelled, without the tag');
    await d.locator('.cscroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await pairScreenshot(d, 'avisos-y-owner');
    await tmux('kill-session', '-t', '=prog-steps');
  });
  // the 10 points, 4 and 9, on the real server: Detener ends the turn; with the server's `stopped` notice its head says "Lo
  // detuviste" (no invented answer), and with `activity` on the card the row's ring follows only the turn. A server
  // without them yet (the server lane's branch) is said and the rest still holds.
  await step('Detener on the real server: the turn ends; "Lo detuviste" from the stopped notice; the ring follows the turn only', d, async () => {
    const home = join(dir, 'claude-1');
    const file = join(home, 'projects', 'e2e', 'e2e-stop.jsonl');
    await writeFile(file, '');
    await tmux('new-session', '-d', '-s', 'prog-stop', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' FAKE_CLAUDE_TRANSCRIPT='${file}' '${join(dir, 'bin', 'fakeclaude')}' --work 30000`);
    const pid = Number(await tmux('display-message', '-p', '-t', 'prog-stop', '#{pane_pid}'));
    await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: 'e2e-stop' }));
    const row = (r) => JSON.stringify({ timestamp: new Date().toISOString(), ...r }) + '\n';
    await appendFile(file, row({ type: 'user', uuid: 'sp-u0', message: { content: 'Hola' } }) + row({ type: 'assistant', uuid: 'sp-a0', message: { id: 'spm0', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Hola, dime.' }] } }) + row({ type: 'system', subtype: 'turn_duration', uuid: 'sp-s0', durationMs: 1000 }));
    await until(async () => (await cardOf('prog-stop'))?.conversation === true, 15000);
    await d.goto(base + '/#/card/prog-stop');
    await d.locator('.cbk.k-text', { hasText: 'Hola, dime.' }).waitFor({ timeout: 10000 });
    await d.locator('.ccb textarea').fill('Revisa todo el servidor');
    await d.locator('.ccb textarea').press('Enter');
    await d.locator('.cbk.k-user:not(.pend)', { hasText: tr('Revisa todo el servidor') }).waitFor({ timeout: 10000 });
    await appendFile(file, row({ type: 'assistant', uuid: 'sp-t1', message: { id: 'spt1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Empiezo por las rutas.' }] } }));
    await d.locator('.cstop').waitFor({ timeout: 10000 });
    const card = await cardOf('prog-stop');
    if (card.activity) {
      assert.equal(card.activity.state, 'turn', 'activity says turn while it works');
      await until(async () => (await d.locator(`${rowSel('prog-stop')} .g .fspin`).count()) === 1, 10000);
    } else console.log('NOTE: the server under test sends no card.activity yet (server lane): the ring follows `turn`');
    await d.locator('.cstop').click();
    await d.locator('.cstop').waitFor({ state: 'detached', timeout: 15000 });
    await d.locator('.cbk.k-work[data-running="0"]').last().waitFor({ timeout: 15000 });
    const events = (await api('/api/cards/prog-stop/conversation')).data.events;
    const lastHead = () => d.locator('.cbk.k-work').last().innerText();
    if (events.some(e => e.k === 'notice' && e.kind === 'stopped')) {
      // the notice reaches the open view through its stream (it may come a beat after the turn's end)
      const live = await until(async () => (await lastHead()) === tr('Lo detuviste'), 15000).then(() => true, () => false);
      if (!live) {
        console.log(`NOTE: the stopped notice did not reach the open view by its stream within 15 s (head: ${await lastHead()}); a reload reads it`);
        await d.reload();
        await d.locator('.cbk.k-text', { hasText: tr('Empiezo por las rutas.') }).waitFor({ timeout: 10000 });
      }
      assert.equal(await lastHead(), tr('Lo detuviste'), 'the stopped notice: Lo detuviste');
      assert.equal(await d.locator('.ccol > .cbk.k-copy').count() === 0 || !(await d.locator('.ccol > .cbk').last().evaluate(el => el.classList.contains('k-copy'))), true, 'no Copiar for an answer it never gave');
    } else console.log(`NOTE: the server under test writes no stopped notice yet (server lane); head: ${await lastHead()}`);
    // no invented answer: what it said stays, and no Copiar row stands for an answer it never gave
    assert.equal(await d.locator('.cbk.k-text', { hasText: tr('Empiezo por las rutas.') }).count(), 1, 'what it said stays');
    if ((await cardOf('prog-stop')).activity) await until(async () => (await d.locator(`${rowSel('prog-stop')} .g .fspin`).count()) === 0, 10000);
    await snap(d, 'detenido');
    await tmux('kill-session', '-t', '=prog-stop');
  });
  // owner 2026-11-13: a thread's open questions are on its Terminal tab too, answered there through the answer route
  await step('Terminal tab: the session\'s question is beside the terminal and answered there; the answer reaches the pane once', d, async () => {
    const home = join(dir, 'claude-1');
    const keys = join(dir, 'term-question.keys');
    await tmux('new-session', '-d', '-s', 'prog-tq', '-x', '120', '-y', '40', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' FAKE_CLAUDE_LOG='${keys}' '${join(dir, 'bin', 'fakeclaude')}'`);
    const pid = Number(await tmux('display-message', '-p', '-t', 'prog-tq', '#{pane_pid}'));
    await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: 'e2e-tq' }));
    const row = (r) => JSON.stringify({ timestamp: new Date().toISOString(), ...r }) + '\n';
    await writeFile(join(home, 'projects', 'e2e', 'e2e-tq.jsonl'), row({ type: 'user', uuid: 'tq-u1', message: { content: 'Prepara la versión' } }) + row({ type: 'assistant', uuid: 'tq-a1', message: { id: 'tqm1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Lista para publicar. TQ-OK' }] } }));
    await until(async () => (await cardOf('prog-tq'))?.conversation === true, 15000);
    const QUESTION = '¿Publico la versión nueva hoy?';
    await cli('prog-tq', 'ask', QUESTION);
    await until(async () => (await cardOf('prog-tq')).questions.some(q => q.text === QUESTION), 10000);
    await d.goto(base + '/#/card/prog-tq');
    await d.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
    const card = d.locator('.tq', { hasText: QUESTION });
    await card.waitFor({ timeout: 10000 });
    const box = await d.evaluate(() => { const t = document.querySelector('.termbox:not([hidden])').getBoundingClientRect(); const q = document.querySelector('.tq').getBoundingClientRect(); return { termBottom: t.bottom, termRight: t.right, qTop: q.top, qLeft: q.left, side: document.querySelector('.tq').classList.contains('beside') }; });
    assert.ok(box.side ? box.qLeft >= box.termRight - 1 : box.qTop >= box.termBottom - 1, `the card does not cover the terminal: ${JSON.stringify(box)}`);
    await snap(d, 'pregunta-en-terminal');
    // the card's own box answers (owner GO 2026-12-02); the answer is delivered at once, exactly once (2026-12-03)
    await card.locator('.qbox textarea').fill('Sí, publícala a las seis');
    await card.locator('.qsend').click();
    const answered = async () => (await readFile(keys, 'utf8').catch(() => '')).split('\n').filter(l => l.startsWith('line:') && l.includes('Sí, publícala a las seis') /* what he typed: data */);
    await until(async () => (await answered()).length === 1, 10000);
    await until(async () => (await cardOf('prog-tq')).questions.length === 0, 10000);
    await d.waitForTimeout(800);
    const lines = await answered();
    assert.equal(lines.length, 1, `the answer reaches the pane once: ${JSON.stringify(lines)}`);
    assert.match(lines[0], /^line:\[[A-Z]+\] .*«¿Publico la versión nueva hoy\?».*Sí, publícala a las seis/, 'with the answer prefix and the question');
    await d.locator('.tq').waitFor({ state: 'detached', timeout: 10000 });
    await tmux('kill-session', '-t', '=prog-tq');
  });
  if (process.env.E2E_BROWSER !== 'webkit') await step('dictation: the microphone records (fake device), the route transcribes, the text lands at the caret and is not sent', d, async () => {
    await d.goto(base + '/#/card/prog-chat');
    await d.locator('.thead .tabs [role="tab"][aria-selected="true"]', { hasText: tr('Conversación') }).waitFor({ timeout: 10000 });
    // a picture pasted into the composer shows its thumbnail from the local file (the page's policy allows blob: images)
    await d.locator('.ccb textarea').evaluate(async (el) => {
      const c = document.createElement('canvas'); c.width = 40; c.height = 30;
      const g = c.getContext('2d'); g.fillStyle = '#3a6'; g.fillRect(0, 0, 40, 30);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      const dt = new DataTransfer(); dt.items.add(new File([blob], 'Screenshot 2026-11-12 at 5.06.png', { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    const thumb = d.locator('.ccth .th img').first();
    await thumb.waitFor();
    await until(async () => (await thumb.evaluate((img) => img.complete && img.naturalWidth)) === 40, 5000);
    assert.deepEqual(await thumb.evaluate((img) => [img.getBoundingClientRect().width, img.getBoundingClientRect().height]), [28, 28], 'a 28 px thumbnail');
    await d.locator('.ccth .th button').first().click();
    const sentBefore = (await captureJoined('prog-chat')).split('DICTADO-E2E').length;
    await d.locator('.ccb textarea').fill('Antes del dictado:');
    await d.locator('.cci.mic').click();
    await d.locator('.cdict').waitFor();
    await d.waitForTimeout(1500);
    assert.match(await d.locator('.cdict time').innerText(), /^0:0[1-9]$/);
    await d.locator('.cdict .rb.ok').click();
    await until(async () => (await d.locator('.ccb textarea').inputValue()) === tr('Antes del dictado: DICTADO-E2E revisa el plan anual'), 15000);
    assert.equal(dictationUpstream.length, 1, 'one transcription');
    assert.ok(dictationUpstream[0].auth && dictationUpstream[0].bytes > 1000 && /^multipart\/form-data/.test(dictationUpstream[0].type), `the route sent the recording upstream: ${JSON.stringify(dictationUpstream[0])}`);
    assert.ok(dictationUpstream[0].wav, 'the recording went up as the WAV the waveform heard');
    // the log keeps the facts that tell silence from lost words: the fake microphone's tone is loud, the text came back
    const row = JSON.parse((await readFile(join(dir, 'dictation.jsonl'), 'utf8')).trim().split('\n').at(-1));
    assert.ok(row.mime === 'audio/wav' && row.client === 'chrome' && row.textLength > 0 && row.peakDb > -40 && row.clientPeakDb > -40, `dictation facts: ${JSON.stringify(row)}`);
    await d.waitForTimeout(800);
    assert.equal((await captureJoined('prog-chat')).split('DICTADO-E2E').length, sentBefore, 'dictation never sends by itself');
    const health = (await api('/api/health')).data.dictation;
    assert.ok(health.configured && health.requests7d >= 1, `health counts it: ${JSON.stringify(health)}`);
    await snap(d, 'dictado');
    await d.locator('.ccb textarea').fill('');
  });
  if (process.env.E2E_BROWSER !== 'webkit') await step('dictation: a microphone that sends no sound is said so, and nothing is uploaded', d, async () => {
    await d.goto(base + '/#/card/prog-chat');
    await d.locator('.thead .tabs [role="tab"][aria-selected="true"]', { hasText: tr('Conversación') }).waitFor({ timeout: 10000 });
    // a live track of digital silence (what a muted or blocked input gives)
    await d.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const ctx = new AudioContext();
        const osc = ctx.createOscillator(); const gain = ctx.createGain(); gain.gain.value = 0;
        const out = ctx.createMediaStreamDestination(); osc.connect(gain).connect(out); osc.start();
        return out.stream;
      };
    });
    const before = dictationUpstream.length;
    await d.locator('.cci.mic').click();
    await d.locator('.cdict').waitFor();
    await d.waitForTimeout(1200);
    await d.locator('.cdict .rb.ok').click();
    const alert = d.locator('.cdst.err');
    await alert.waitFor({ timeout: 5000 });
    assert.match(await alert.innerText(), /No te escuché|Didn't hear you/, 'he is told the microphone sent nothing');
    assert.equal(dictationUpstream.length, before, 'a silent recording is never uploaded');
    assert.equal(await d.locator('.ccb textarea').inputValue(), '', 'nothing lands in the box');
    await d.reload();
  });
  await step('the terminal already has text: his message from the conversation is sent in its place, with no question', d, async () => {
    await d.goto(base + '/#/card/prog-chat');
    await d.locator('.thead .tabs [role="tab"][aria-selected="true"]', { hasText: tr('Conversación') }).waitFor({ timeout: 10000 });
    await tmux('send-keys', '-t', 'prog-chat', '-l', 'texto a medias');
    await until(async () => (await capture('prog-chat')).includes('texto a medias'));
    await d.locator('.ccb textarea').fill('MI-MENSAJE-E2E');
    await d.locator('.ccb textarea').press('Enter');
    await until(async () => (await captureJoined('prog-chat')).includes('Escribo: MI-MENSAJE-E2E'), 10000);
    assert.ok(!(await captureJoined('prog-chat')).includes('Escribo: texto a mediasMI-MENSAJE-E2E'), 'the old text was cleared first');
    assert.equal(await d.locator('.cdraft').count(), 0, 'no notice about the terminal');
    assert.equal(await d.locator('.ccb textarea').inputValue(), '');
    await snap(d, 'terminal-con-texto');
  });
  await step('Claude ↔ Codex: the composer menu switches the same thread to Codex after one confirm; the history shows the boundary from its facts; Codex takes the composer', d, async () => {
    const home = join(dir, 'claude-1');
    await tmux('new-session', '-d', '-s', 'prog-switch', '-c', dir, `exec env FAKE_KIND=claude CLAUDE_CONFIG_DIR='${home}' '${join(dir, 'bin-switch', 'fakeclaude')}' --model claude-opus-5-5`);
    await until(async () => { const c = await cardOf('prog-switch'); return c?.agent === 'claude' && c.conversation === true; }, 15000);
    const before = await cardOf('prog-switch');
    await d.goto(base + '/#/card/prog-switch');
    await d.locator('.thead .tabs [role="tab"][aria-selected="true"]', { hasText: tr('Conversación') }).waitFor({ timeout: 10000 });
    // a first owner turn, in the Claude part
    // (the send is done when its row is in the transcript, not when the composer shows it on its way: switching while
    // the server still types it into the pane is refused as "draft in composer")
    await d.locator('.ccb textarea').fill('PRIMERA-PARTE con Claude');
    await d.locator('.ccb textarea').press('Enter');
    await d.locator('.cbk.k-user:not(.pend)', { hasText: tr('PRIMERA-PARTE con Claude') }).waitFor({ timeout: 10000 });
    await until(async () => (await cardOf('prog-switch')).harness?.canSwitch === true, 15000);
    // one menu: Claude's models, then Cambiar a Codex; choosing asks once
    await d.locator('[data-slot="model"]').click();
    // (every other configured agent is a target: this run also has the fake agent)
    assert.deepEqual(await d.locator('.cpop .cph2').allInnerTexts().then(h => h.map(x => x.toLowerCase())), ['claude', tr('Cambiar este hilo a Fake agent'), tr('Cambiar este hilo a Codex')].map((x) => x.toLowerCase()));
    assert.equal(await d.locator('.cpop .ctrack[role="slider"]').count(), 1, 'Esfuerzo is the slider under the models');
    await d.locator('.cpop [data-switch="codex:gpt-6-sol"]').click();
    assert.equal(await d.locator('.cdlg h2').innerText(), tr('Cambiar este hilo a Codex · GPT-6 Sol'));
    const answered = d.waitForResponse(r => r.url().endsWith('/api/cards/prog-switch/harness'), { timeout: 60000 });
    await d.locator('.cdlg .btn.p').click();
    const res = await answered;
    assert.equal(res.status(), 200, `POST /harness answered ${res.status()} ${await res.text().catch(() => '')}`);
    await until(async () => (await cardOf('prog-switch')).agent === 'codex', 30000);
    await d.locator('[data-slot="model"] .v', { hasText: 'GPT-6 Sol' }).waitFor({ timeout: 10000 });
    // the same card (name, tmux identity), the Claude part above the boundary, the handoff prompt never shown
    const after = await cardOf('prog-switch');
    assert.equal(after.sessionId, before.sessionId);
    assert.equal(after.segments?.length, 1);
    const boundary = d.locator('.cbk.k-switch');
    await boundary.waitFor({ timeout: 15000 });
    assert.match(await boundary.innerText(), byLang(/^Cambió de Claude a Codex · GPT-6 Sol · \d\d:\d\d$/, /^Switched from Claude to Codex · GPT-6 Sol · \d{1,2}:\d\d [AP]M$/));
    const order = await d.evaluate(() => [...document.querySelectorAll('.chatv .cbk[data-id]')].map(b => (b.classList.contains('k-switch') ? 'SWITCH' : b.textContent)));
    assert.ok(order.findIndex(t => t.includes(tr('PRIMERA-PARTE con Claude'))) < order.indexOf('SWITCH'), `the Claude part is above the boundary: ${order.join(' / ')}`);
    assert.ok(!(await d.locator('.chatv').innerText()).includes('FORGE_HARNESS_HANDOFF'), 'the handoff prompt is not a message');
    assert.ok((await readFile(join(dir, 'switch-codex.log'), 'utf8')).includes('[FORGE_HARNESS_HANDOFF]'), 'Codex got the handoff');
    // Codex takes the composer: no Claude controls, and what is written lands after the boundary
    assert.equal(await d.locator('[data-slot="permission-mode"]').count(), 0);
    await d.locator('.ccb textarea').fill('SEGUNDA-PARTE con Codex');
    await d.locator('.ccb textarea').press('Enter');
    await d.locator('.cbk.k-user:not(.pend)', { hasText: tr('SEGUNDA-PARTE con Codex') }).waitFor({ timeout: 15000 });
    const order2 = await d.evaluate(() => [...document.querySelectorAll('.chatv .cbk[data-id]')].map(b => (b.classList.contains('k-switch') ? 'SWITCH' : b.textContent)));
    assert.ok(order2.indexOf('SWITCH') < order2.findIndex(t => t.includes(tr('SEGUNDA-PARTE con Codex'))), `the Codex part is below the boundary: ${order2.join(' / ')}`);
    await snap(d, 'cambio-claude-codex');
    await tmux('kill-session', '-t', '=prog-switch');
    cliPanes.delete('prog-switch');
  });
  // ---- Automatizaciones (owner's GO 2026-11-12): one automation through its page against the real server ----
  await step('automation: create, edit schedule and instructions, run now, Historial, pause, resume, delete', d, async () => {
    const auto = sel => d.locator(`[data-auto-page] ${sel}`);
    // (the 10 points, 8) their own screen, from its entry under Para ti, with + Nueva
    await d.goto(base + '/#/');
    await d.locator('.nav [data-nav="automations"]').click();
    await d.locator('[data-autos="index"]').waitFor();
    await d.locator('[data-autos="index"] [data-act="new-automation"]').click();
    await d.locator('[data-auto-page="new"] [data-field="name"]').fill('Reporte E2E');
    await d.locator('.aed .achip[data-kind="manual"]').click();
    await d.locator('[data-auto-page="new"] [data-field="instructions"]').fill('Escribe REPORTE-E2E y termina.');
    await d.locator('.amodel .cchip').click(); await d.locator('.cpop [data-model="fake:test-model"]').click();
    await d.locator('[data-act="create"]').last().click();
    await d.locator('[data-auto-page="reporte-e2e"]').waitFor();
    let item = (await api('/api/automations/reporte-e2e')).data;
    assert.deepEqual([item.name, item.schedule, item.agent, item.model, item.threadMode, item.instructions], ['Reporte E2E', { kind: 'manual' }, 'fake', 'test-model', 'same', 'Escribe REPORTE-E2E y termina.']);
    await d.goto(base + '/#/automatizaciones');
    await d.locator('[data-autos="index"] .asec[data-section="active"] a[data-auto="reporte-e2e"]').waitFor();
    assert.equal(await d.locator('[data-autos="index"] a[data-auto="reporte-e2e"] .afact').innerText(), 'Manual');
    await d.locator('[data-autos="index"] a[data-auto="reporte-e2e"]').click();
    await d.locator('[data-auto-page="reporte-e2e"]').waitFor();
    // Cuándo: weekdays at 7:45 in a named zone
    await auto('[data-act="when"]').click();
    await d.locator('.aed .achip[data-kind="weekdays"]').click();
    await d.locator('.aed [data-field="time"]').fill('07:45');
    await d.locator('.aed [data-field="zone"]').selectOption('America/Mexico_City');
    await d.locator('[data-act="save-when"]').click();
    await until(async () => JSON.stringify((await api('/api/automations/reporte-e2e')).data.schedule) === JSON.stringify({ kind: 'cron', cron: '45 7 * * 1-5', timezone: 'America/Mexico_City' }));
    assert.equal(await auto('.awhen .ws').innerText(), tr('De lunes a viernes a las 7:45 · Ciudad de México'));
    await until(async () => byLang(/^Próxima: /, /^Next: /).test(await auto('.anext').innerText()));
    // Instrucciones: saved by themselves, into the automation's own file
    await auto('.ains').fill('Escribe REPORTE-E2E-2 y termina.');
    await auto('.amark.saved').waitFor();
    item = (await api('/api/automations/reporte-e2e')).data;
    assert.equal(item.instructions, 'Escribe REPORTE-E2E-2 y termina.');
    assert.equal(await readFile(join(item.dir, 'instructions.md'), 'utf8'), 'Escribe REPORTE-E2E-2 y termina.');
    // Ejecutar ahora: the fake agent gets the run's prompt; the session reports done and Historial shows it
    await auto('[data-act="run-now"]').click();
    await auto('.ahist li[data-n="1"][data-status="running"]').waitFor();
    await until(async () => (await capture(item.session).catch(() => '')).includes('Automatización: Reporte E2E'), 15000);
    await cli(null, 'automation', 'done', 'reporte-e2e', '--status', 'ok', '--summary', 'Reporte E2E listo');
    assert.equal((await api('/api/automations/reporte-e2e')).data.lastRun?.status, 'ok', 'CLI completion is saved before the page refreshes');
    await auto('.ahist li[data-n="1"][data-status="ok"]').waitFor({ timeout: 10000 });
    assert.match(await auto('.ahist li[data-n="1"]').innerText(), byLang(/Bien[\s\S]*Reporte E2E listo/, /OK[\s\S]*Reporte E2E listo/));
    await snap(d, 'automatizacion-historial');
    // (a result he has not seen asks nothing of him: it stays under Activas with a dot, which goes once it is seen)
    await d.goto(base + '/#/automatizaciones');
    await d.locator('[data-autos="index"] .asec[data-section="active"] a[data-auto="reporte-e2e"] [data-unseen]').waitFor();
    assert.equal(await d.locator('[data-autos="index"] .asec[data-section="need"] a[data-auto="reporte-e2e"]').count(), 0);
    assert.equal((await api('/api/cards/routine-reporte-e2e/seen', 'POST', {})).status, 200);
    await d.locator('[data-autos="index"] a[data-auto="reporte-e2e"] [data-unseen]').waitFor({ state: 'detached' });
    await d.locator('[data-autos="index"] a[data-auto="reporte-e2e"]').click();
    // Activa / Pausada
    await auto('.aswitch').click();
    await until(async () => (await api('/api/automations/reporte-e2e')).data.enabled === false);
    await d.goto(base + '/#/automatizaciones');
    await d.locator('[data-autos="index"] .asec[data-section="paused"] a[data-auto="reporte-e2e"] .afact[data-fact="paused"]').waitFor();
    await d.locator('[data-autos="index"] a[data-auto="reporte-e2e"]').click();
    await auto('.aswitch').click();
    await until(async () => { const a = (await api('/api/automations/reporte-e2e')).data; return a.enabled === true && !!a.nextRunAt; });
    // Eliminar, with one confirmation: its folder is archived and its row leaves
    await auto('[data-act="delete-automation"]').click();
    await d.locator('.cdlg .btn.danger').click();
    await until(async () => (await api('/api/automations/reporte-e2e')).status === 404);
    await d.locator('[data-autos="index"]').waitFor();
    assert.equal(await d.locator('[data-autos="index"] a[data-auto="reporte-e2e"]').count(), 0, 'its row leaves the screen');
    assert.ok((await readdir(join(dir, 'automations', '.deleted'))).some(name => name.startsWith('reporte-e2e-')));
    await tmux('kill-session', '-t', `=${item.session}`).catch(() => {});
  });
  await step('auth rejects missing and other email', d, async () => {
    deliberate.restart = true; deliberate.unauthorized = true;
    await stopServer(); await startServer(true);
    authMode = true;
    for (const route of ['/','/api/state','/api/events']) assert.equal((await fetch(base+route)).status, 401);
    assert.equal(await upgradeStatus(), 401);
    const wrong = jwt(privateKey, 'other@example.test');
    for (const route of ['/','/api/state','/api/events']) assert.equal((await fetch(base+route, { headers: { Cookie: `CF_Authorization=${wrong}` } })).status, 401);
    assert.equal(await upgradeStatus(wrong), 401);
  });
  await step('auth cookie opens UI and terminal', d, async () => {
    const valid = jwt(privateKey, 'owner@example.test');
    await desktop.addCookies([{ name: 'CF_Authorization', value: valid, url: base }]);
    await phone.addCookies([{ name: 'CF_Authorization', value: valid, url: base }]);
    await d.goto(base + '/#/card/prog-alpha'); await d.reload(); await d.locator('.xterm-screen').waitFor();
    await p.goto(base + '/#/card/prog-alpha'); await p.reload(); await p.locator('.xterm-screen').waitFor();
    // both screens show the live pane (round 4: its first line, PROMPT:ready, is in tmux's history by now, the fitting
    // pages reflow it; a fresh line is what the pane shows)
    await tmux('send-keys', '-t', 'prog-alpha', '-l', 'AUTH-OK'); await tmux('send-keys', '-t', 'prog-alpha', 'Enter');
    await until(async () => (await d.locator('.xterm-screen').innerText()).includes('ECHO:AUTH-OK'));
    await until(async () => (await p.locator('.xterm-screen').innerText()).includes('ECHO:AUTH-OK'));
  });
  await step('service token browser verification', null, async () => {
    const token = jwt(privateKey, undefined, 'local-service-client');
    try {
      const result = await cmd(process.execPath, [join(root, 'ops', 'verify-live-browser.mjs')], { env: { ...env, FORJA_URL: base, FORJA_VERIFY_OUT: join(verify, 'live'), CF_ACCESS_CLIENT_ID: 'local-service-client', CF_ACCESS_CLIENT_SECRET: 'local-test-secret', FORJA_VERIFY_JWT: token }, timeout: 120000 });
      console.log(result.stdout.trim());
    } catch (error) { throw new Error(`browser verifier failed: ${error.stdout || error.stderr || error.message}`); }
  });
  await step('auth expired screen', d, async () => {
    await desktop.clearCookies(); await phone.clearCookies(); await stopServer(); await startServer(true);
    await d.getByText(tr('Tu sesión expiró')).waitFor({ timeout: 15000 });
    await p.getByText(tr('Tu sesión expiró')).waitFor({ timeout: 15000 });
    deliberate.restart = false; deliberate.unauthorized = false;
  });
  const unexpected = pages.flatMap(page => page._forjaErrors.filter(e => !e.allowed).map(e => e.value));
  await step('console and network clean', null, async () => assert.deepEqual(unexpected, []));
  await step('zero CSP violations', null, async () => assert.deepEqual(cspViolations, []));
  console.log(`Deliberate browser errors: ${pages.flatMap(page => page._forjaErrors).filter(e => e.allowed).length}`);
}

try { await run(); }
catch (error) { failures.push(String(error.stack || error)); }
finally {
  await browser?.close().catch(() => {});
  await stopServer().catch(() => {});
  if (fake) await new Promise(resolve => fake.close(resolve));
  await tmux('kill-server').catch(() => {});
  // the protocol workers this run started (detached: FORJA_PROTOCOL_NO_SYSTEMD) end with it; they run inside its folder
  for (const pid of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => '');
    if (cwd.startsWith(`${dir}/`)) try { process.kill(Number(pid), 'SIGTERM'); leftWorkers++; } catch { /* already gone */ }
  }
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
console.log('\nSTEP | RESULT | SCREENSHOT');
for (const row of rows) console.log(`${row.label} | ${row.verdict} | ${row.screenshot}`);
if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; }
else console.log(`ALL PASS (${rows.length})`);
console.log('Screenshots:', (await readdir(verify)).filter(name => name.endsWith('.png')).join(', '));
console.log(`Teardown: tmux -L ${socket} ls -> ${await tmux('ls').then(() => 'STILL RUNNING', () => 'no server running')}`);
console.log(`Teardown: protocol workers stopped: ${leftWorkers}`);
