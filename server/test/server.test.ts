import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer as createFakeServer, request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import pty from 'node-pty';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import WebSocket from 'ws';
import type { Config } from '../src/config.js';
import { validate } from '../src/config.js';
import { Store } from '../src/store.js';
import { BoardService, crosses } from '../src/cards.js';
import { createHttp } from '../src/http.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { createSession } from '../src/sessions.js';
import { paneText, tmux } from '../src/tmux.js';
import { PushService } from '../src/push.js';
import { createECDH, randomBytes } from 'node:crypto';

// A developer running the suite from inside tmux must not leak their own pane into the CLI tests.
delete process.env.TMUX; delete process.env.TMUX_PANE;

const exec = promisify(execFile);
let dir: string, config: Config, board: BoardService, http: ReturnType<typeof createHttp>, socket: Awaited<ReturnType<typeof startAgentSocket>>, url: string, script: string;
const uniqueSocket = `forja-it6-${process.pid}`;
process.env.FORJA_TMUX_SOCKET = uniqueSocket;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, timeout = 5000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await check()) return; await sleep(100); } throw new Error('condition timed out'); }
async function api(path: string, method = 'GET', value?: unknown) {
  const response = await fetch(url + path, { method, headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: value === undefined ? undefined : JSON.stringify(value) });
  return { status: response.status, data: response.status === 204 ? null : await response.json() };
}
async function capture(name = 'customer-003') { return paneText(config, board.pane(name)!.id); }

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-test-'));
  const account = join(dir, 'accounts', 'fakeagent-7'); await mkdir(account, { recursive: true });
  script = join(dir, 'fakeagent');
  await writeFile(script, '#!/bin/sh\nwhile IFS= read -r line; do if [ "$line" = /exit ]; then exit 0; fi; printf "ECHO:%s\\n" "$line"; done\n'); await chmod(script, 0o755);
  config = validate({
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Work', columns: ['For you', 'Working', 'Rest', 'Todo', 'Archived'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true }, { id: 'clients', name: 'Clients', columns: ['For you', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] }, { id: 'routines', name: 'Routines', columns: ['For you', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true }],
    routines: [{ id: 'daily', name: 'Daily', cadence: 'daily' }],
    agents: { fake: { label: 'Fake', process: 'fakeagent', models: ['test-model'], homesGlob: join(dir, 'accounts', '*'), homeEnv: 'FAKE_HOME', launch: `${script} --model {model}` } },
    sessionCwd: dir, agentSocket: join(dir, 'agent.sock'),
  });
  await tmux(config, ['new-session', '-d', '-s', 'customer-003', '-c', dir, `FAKE_HOME='${account}' '${script}' --model test-model`]);
  await tmux(config, ['new-session', '-d', '-s', 'plain', '-c', dir, 'exec sh']);
  const store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store);
  await until(async () => { await board.refresh(); return !!board.card('customer-003'); });
  socket = await startAgentSocket(board);
  http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>(resolve => http?.close(() => resolve()));
  await new Promise<void>(resolve => socket?.close(() => resolve()));
  await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('state detects agent descendant, model, account, matching board, and plain shell', async () => {
  const { status, data } = await api('/api/state');
  assert.equal(status, 200);
  const card = data.cards.find((item: { id: string }) => item.id === 'customer-003');
  assert.equal(card.board, 'clients'); assert.equal(card.agent, 'fake'); assert.equal(card.model, 'test-model'); assert.equal(card.account, 'cuenta 7');
  assert.equal('lastSeenAt' in card, false);
  assert.ok(data.others.some((item: { session: string }) => item.session === 'plain'));
});

test('an idle agent remains uncolored after two hours without pane activity', async () => {
  const future = new BoardService(config, new Store(join(dir, 'future-idle.json')), () => new Date(Date.now() + 2 * 60 * 60 * 1000));
  await future.refresh();
  assert.equal(future.card('customer-003')?.agentState, 'idle');
  assert.equal(future.card('customer-003')?.need, null);
});

test('PATCH, note creation, and deletion persist through refresh', async () => {
  const note = await api('/api/cards', 'POST', { title: 'Scratch', work: 'Plan' }); assert.equal(note.status, 201); assert.ok(!board.state.cards.some(card => card.id === note.data.id)); assert.equal(note.data.kind, 'note');
  const changed = await api(`/api/cards/${note.data.id}`, 'PATCH', { work: 'Build', touches: ['server/src'] }); assert.equal(changed.data.work, 'Build');
  await board.refresh(); assert.deepEqual(board.card(note.data.id)?.touches, ['server/src']);
  const reloaded = new Store(join(dir, 'state.json')); await reloaded.load(); assert.deepEqual(reloaded.cards[note.data.id].touches, ['server/src']);
  assert.equal((await api(`/api/cards/${note.data.id}`, 'DELETE')).status, 204);
  assert.equal(board.card(note.data.id), undefined);
});

test('send and allowed key reach the agent pane', async () => {
  assert.equal((await api('/api/cards/customer-003/send', 'POST', { text: 'SEND-test' })).status, 200);
  await until(async () => (await capture()).includes('ECHO:SEND-test'));
  await tmux(config, ['send-keys', '-t', 'customer-003', '-l', 'KEY-test']);
  assert.equal((await api('/api/cards/customer-003/key', 'POST', { key: 'Enter' })).status, 200);
  await until(async () => (await capture()).includes('ECHO:KEY-test'));
  assert.equal((await api('/api/cards/customer-003/key', 'POST', { key: 'F12' })).status, 400);
});

test('bracketed paste keeps an LF inside one submitted prompt', async () => {
  const agent = join(dir, 'paste-agent', 'fakeagent');
  await mkdir(join(dir, 'paste-agent'), { recursive: true });
  await writeFile(agent, await readFile(join(import.meta.dirname, 'fixtures', 'paste-agent.mjs')));
  await chmod(agent, 0o755);
  await tmux(config, ['new-session', '-d', '-s', 'paste-case', '-c', dir, `exec '${agent}'`]);
  await board.attachSession('paste-case');
  const result = await api('/api/cards/paste-case/send', 'POST', { text: 'line-one\nline-two' });
  assert.equal(result.status, 200);
  await until(async () => (await capture('paste-case')).includes('ECHO:line-one\\nline-two'));
  const output = await capture('paste-case');
  assert.equal(output.split('ECHO:line-one').length - 1, 1);
  assert.ok(!output.includes('ECHO:line-one\\rline-two'));
});

test('pane title wins, generic titles fall back past notices, and context refreshes with work', async () => {
  const agent = join(dir, 'markeragent');
  await writeFile(agent, '#!/bin/sh\ncase "$1" in\n  safe) printf "\\033]2;✳ Build the export\\007› Summarize the report\\nctx: 54.0k/1000.0k (5%%)\\n";;\n  generic) printf "\\033]2;Claude Code\\007› Read the brief\\n› [machine notice]\\nctx: 7.0k/100.0k (7%%)\\n";;\n  secret) printf "\\033]2;token=private-looking-value\\007› token=private-looking-value\\nctx: 17.0k/100.0k (17%%)\\n";;\nesac\nwhile IFS= read -r line; do printf "ctx: 29.0k/100.0k (29%%)\\n"; done\n');
  await chmod(agent, 0o755);
  await tmux(config, ['new-session', '-d', '-s', 'summary-safe', '-c', dir, `exec '${agent}' safe`]);
  await tmux(config, ['new-session', '-d', '-s', 'summary-generic', '-c', dir, `exec '${agent}' generic`]);
  await tmux(config, ['new-session', '-d', '-s', 'summary-secret', '-c', dir, `exec '${agent}' secret`]);
  const hintConfig = { ...config, agents: { codex: { ...config.agents.fake, process: 'markeragent' } } };
  const hints = new BoardService(hintConfig, new Store(join(dir, 'hints.json')));
  await hints.store.load();
  try {
    await until(async () => { await hints.refresh(); return hints.card('summary-safe')?.summary === 'Build the export' && hints.card('summary-safe')?.contextPct === 5; });
    assert.equal(hints.card('summary-safe')?.contextPct, 5);
    await until(async () => { await hints.refresh(); return hints.card('summary-generic')?.contextPct === 7; });
    assert.equal(hints.card('summary-generic')?.summary, 'Read the brief');
    await until(async () => { await hints.refresh(); return hints.card('summary-secret')?.contextPct === 17; });
    assert.equal(hints.card('summary-secret')?.summary, '');
    await hints.patch('summary-safe', { work: 'Manual work' });
    assert.equal(hints.card('summary-safe')?.summary, '');
    assert.equal(hints.card('summary-safe')?.contextPct, 5);
    await tmux(config, ['send-keys', '-t', '=summary-safe:', 'update', 'Enter']);
    await until(async () => (await paneText(config, hints.pane('summary-safe')!.id)).includes('(29%)'));
    await hints.refresh();
    assert.equal(hints.card('summary-safe')?.contextPct, 5);
    const now = Date.now;
    try {
      Date.now = () => now() + 61000;
      await until(async () => { await hints.refresh(); return hints.card('summary-safe')?.contextPct === 29; });
    } finally { Date.now = now; }
    assert.equal(hints.card('summary-safe')?.work, 'Manual work');
  } finally {
    await tmux(config, ['kill-session', '-t', '=summary-safe:']);
    await tmux(config, ['kill-session', '-t', '=summary-generic:']);
    await tmux(config, ['kill-session', '-t', '=summary-secret:']);
  }
});

test('terminal WS streams output, forwards input, and keeps window dimensions', async () => {
  const baseline = pty.spawn('tmux', ['-L', uniqueSocket, 'attach-session', '-t', 'customer-003'], { cols: 100, rows: 40, name: 'xterm-256color', cwd: dir, env: process.env as Record<string, string> });
  await until(async () => (await tmux(config, ['display-message', '-p', '-t', 'customer-003', '#{window_width}'])).trim() === '100');
  const before = (await tmux(config, ['display-message', '-p', '-t', 'customer-003', '#{window_width}x#{window_height}'])).trim();
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws/term?card=customer-003', { headers: { Origin: url } });
  const messages: string[] = [];
  ws.on('message', data => messages.push(data.toString()));
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ type: 'input', data: 'WS-test\n' }));
  ws.send(JSON.stringify({ type: 'resize', cols: 200, rows: 60 }));
  await until(async () => messages.join('').includes('ECHO:WS-test'));
  assert.ok(messages[0].includes('"type":"size"'));
  const after = (await tmux(config, ['display-message', '-p', '-t', 'customer-003', '#{window_width}x#{window_height}'])).trim();
  assert.equal(after, before);
  const smaller = pty.spawn('tmux', ['-L', uniqueSocket, 'attach-session', '-f', 'ignore-size', '-t', 'customer-003'], { cols: 20, rows: 10, name: 'xterm-256color', cwd: dir, env: process.env as Record<string, string> });
  await sleep(200);
  assert.equal((await tmux(config, ['display-message', '-p', '-t', 'customer-003', '#{window_width}x#{window_height}'])).trim(), before);
  smaller.kill();
  ws.close(); await new Promise(resolve => ws.once('close', resolve));
  baseline.kill();
});

test('ignore-size terminal tracks larger and smaller tmux windows in its own pty', async () => {
  await tmux(config, ['new-session', '-d', '-x', '80', '-y', '24', '-s', 'size-case', '-c', dir, 'exec sh']);
  await tmux(config, ['set-window-option', '-t', '=size-case:', 'window-size', 'latest']);
  await board.attachSession('size-case');
  const before = (await tmux(config, ['list-clients', '-F', '#{client_pid}'])).trim().split('\n');
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws/term?card=size-case', { headers: { Origin: url } });
  const frames: { type: string; cols?: number; rows?: number }[] = [];
  const bytes: string[] = [];
  ws.on('message', (data, binary) => binary ? bytes.push(data.toString()) : frames.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  let clientPid = '';
  await until(async () => { const current = (await tmux(config, ['list-clients', '-F', '#{client_pid}'])).trim().split('\n'); clientPid = current.find(pid => !before.includes(pid)) || ''; return !!clientPid; });
  const clientSize = async () => (await tmux(config, ['list-clients', '-F', '#{client_pid} #{client_width}x#{client_height}'])).split('\n').find(line => line.startsWith(`${clientPid} `))?.split(' ')[1];
  const second = pty.spawn('tmux', ['-L', uniqueSocket, 'attach-session', '-t', 'size-case'], { cols: 110, rows: 32, name: 'xterm-256color', cwd: dir, env: process.env as Record<string, string> });
  try {
    await until(async () => frames.some(frame => frame.type === 'size' && frame.cols === 110 && frame.rows === 32) && await clientSize() === '110x32');
    second.resize(65, 18);
    await until(async () => frames.some(frame => frame.type === 'size' && frame.cols === 65 && frame.rows === 18) && await clientSize() === '65x18');
    assert.ok(bytes.join('').includes('['), 'tmux did not redraw the client after resizing');
  } finally { second.kill(); ws.close(); await new Promise(resolve => ws.once('close', resolve)); }
});

test('fit client takes latest from an active owner, reclaims without pane bytes, and releases on close', async () => {
  const leak = join(dir, 'fit-cat-v.txt');
  await tmux(config, ['new-session', '-d', '-x', '80', '-y', '24', '-s', 'fit-case', '-c', dir, `stty raw -echo; exec stdbuf -o0 cat -v > '${leak}'`]);
  await tmux(config, ['set-window-option', '-t', '=fit-case:', 'window-size', 'latest']);
  await board.attachSession('fit-case');
  const other = pty.spawn('tmux', ['-L', uniqueSocket, 'attach-session', '-t', 'fit-case'], { cols: 185, rows: 56, name: 'xterm-256color', cwd: dir, env: process.env as Record<string, string> });
  const size = async () => { const [cols, rows] = (await tmux(config, ['display-message', '-p', '-t', '=fit-case:', '#{window_width} #{window_height}'])).trim().split(' ').map(Number); return `${cols}x${rows + 1}`; };
  let ws: WebSocket | undefined;
  try {
    await until(async () => await size() === '185x56');
    other.write('o');
    await until(async () => (await readFile(leak, 'utf8').catch(() => '')).includes('o'));
    ws = new WebSocket(url.replace('http', 'ws') + '/ws/term?card=fit-case&fit=1&cols=42&rows=31', { headers: { Origin: url } });
    const frames: { type: string; cols?: number; rows?: number }[] = [];
    ws.on('message', (data, binary) => { if (!binary) frames.push(JSON.parse(data.toString())); });
    await new Promise<void>((resolve, reject) => { ws!.once('open', resolve); ws!.once('error', reject); });
    await until(async () => await size() === '42x31');
    assert.equal(await readFile(leak, 'utf8'), 'o', 'attach leaked a key into cat -v');
    const inMode = async () => (await tmux(config, ['display-message', '-p', '-t', '=fit-case:', '#{pane_in_mode}'])).trim();
    assert.equal(await inMode(), '0', 'attach left the pane in a tmux mode that swallows typed text');
    other.write('p'); await until(async () => await size() === '185x56');
    // A layout change in the browser while the owner holds the window must not take it back.
    await sleep(1700); ws.send(JSON.stringify({ type: 'resize', cols: 42, rows: 31 })); await sleep(900);
    assert.equal(await size(), '185x56', 'a resize frame took the window without a claim');
    await sleep(100); const beforeClaim = await readFile(leak, 'utf8');
    ws.send(JSON.stringify({ type: 'claim' }));
    await until(async () => await size() === '42x31');
    assert.equal(await readFile(leak, 'utf8'), beforeClaim, 'claim leaked a key into cat -v');
    assert.equal(await inMode(), '0', 'claim left the pane in a tmux mode that swallows typed text');
    // A lone Escape typed just before a claim must still arrive, and nothing else with it.
    ws.send(JSON.stringify({ type: 'input', data: '\x1b' })); await sleep(40); ws.send(JSON.stringify({ type: 'claim' }));
    await until(async () => (await readFile(leak, 'utf8')).endsWith('^['));
    await sleep(700); assert.equal(await readFile(leak, 'utf8'), beforeClaim + '^[', 'a claim after Escape changed what the pane received');
    other.write('q'); await until(async () => await size() === '185x56');
    // The terminal's automatic replies and focus reports are not typing: they must not take the window back.
    await sleep(700); for (const reply of ['\x1b[?1;2c', '\x1b]11;rgb:1c1c/1c1c/1e1e\x1b\\', '\x1b[O']) ws.send(JSON.stringify({ type: 'input', data: reply }));
    await sleep(900); assert.equal(await size(), '185x56', 'an automatic terminal reply took the window');
    assert.equal((await api('/api/cards/fit-case/send', 'POST', { text: 'sent' })).status, 200);
    await until(async () => await size() === '42x31');
    other.write('r'); await until(async () => await size() === '185x56');
    assert.equal((await api('/api/cards/fit-case/key', 'POST', { key: 'Enter' })).status, 200);
    await until(async () => await size() === '42x31');
    other.write('s'); await until(async () => await size() === '185x56');
    ws.send(JSON.stringify({ type: 'input', data: 'i' }));
    await until(async () => await size() === '42x31');
    ws.send(JSON.stringify({ type: 'resize', cols: 140, rows: 42 }));
    for (let i = 0; i < 10; i++) ws.send(JSON.stringify({ type: 'resize', cols: 141 + i, rows: 43 }));
    await until(async () => await size() === '140x42');
    await sleep(300);
    ws.send(JSON.stringify({ type: 'resize', cols: 999, rows: 1 }));
    await until(async () => await size() === '300x5');
    await until(async () => frames.some(frame => frame.type === 'size' && frame.cols === 300 && frame.rows === 5));
    assert.ok(!(await readFile(leak, 'utf8')).includes('^[[24~'), 'no-op F12 leaked into cat -v');
    ws.close(); await new Promise(resolve => ws!.once('close', resolve)); ws = undefined;
    await until(async () => await size() === '185x56');
  } finally { ws?.close(); other.kill(); }
});

test('answer delivers prefix, clears the question, and lets the board place the card', async () => {
  const question = await board.ask('customer-003', 'Proceed?', 'Yes');
  assert.ok(board.card('customer-003')?.questions.length);
  const result = await api('/api/cards/customer-003/answer', 'POST', { questionId: question.id, text: 'si, procede', affirm: true });
  assert.equal(result.status, 200); assert.equal(board.store.questions[question.id].pendingAnswer?.text, 'si, procede');
  assert.equal(result.data.questions.find((item: { id: string }) => item.id === question.id)?.answerPending, true);
  await until(async () => !!board.store.questions[question.id].closedAt && !board.card('customer-003')?.questions.some(q => q.id === question.id), 15000);
  assert.match(await tmux(config, ['capture-pane', '-p', '-S', '-200', '-t', board.pane('customer-003')!.id]), /ECHO:\[OWNER] Sobre «Proceed\?»: si, procede/);
  const reloaded = new Store(join(dir, 'state.json')); await reloaded.load();
  assert.equal(reloaded.answers.at(-1)?.questionId, question.id);
});

test('crosses matches trimmed case-insensitive path prefixes and ignores archived cards', async () => {
  assert.ok(crosses([' Server/Src '], ['server/src/http.ts']));
  assert.ok(!crosses(['server/src'], ['server/source']));
  const account = join(dir, 'accounts', 'fakeagent-7');
  await tmux(config, ['new-session', '-d', '-s', 'prog-cross-a', '-c', dir, `FAKE_HOME='${account}' '${script}' --model test-model`]);
  await tmux(config, ['new-session', '-d', '-s', 'prog-cross', '-c', dir, `FAKE_HOME='${account}' '${script}' --model test-model`]);
  try {
    await until(async () => { await board.refresh(); return !!board.card('prog-cross') && !!board.card('prog-cross-a'); });
    await board.patch('prog-cross-a', { touches: ['SERVER/src'] }); await board.patch('prog-cross', { touches: ['server/src/http.ts'] });
    assert.ok(board.card('prog-cross-a')?.crosses.includes('prog-cross'));
    await board.closeCard('prog-cross', true, { sessionId: board.card('prog-cross')!.sessionId!, sessionCreated: board.card('prog-cross')!.sessionCreated! });
    assert.equal(board.card('prog-cross')?.column, 3);
    assert.ok(!board.card('prog-cross-a')?.crosses.includes('prog-cross'));
  } finally { await tmux(config, ['kill-session', '-t', '=prog-cross:']).catch(() => {}); await tmux(config, ['kill-session', '-t', '=prog-cross-a:']).catch(() => {}); }
});

test('agent CLI resolves TMUX-like session and performs note, ask, done, board', async () => {
  const sessionId = (await tmux(config, ['display-message', '-p', '-t', 'customer-003', '#{session_id}'])).trim();
  const environment = { ...process.env, TMUX: `/tmp/private,123,${sessionId}`, FORJA_AGENT_SOCKET: config.agentSocket! };
  const run = (...args: string[]) => exec(join(process.cwd(), '../cli/forja'), args, { cwd: process.cwd(), env: environment });
  await assert.rejects(run('card', 'move', 'Doing'));
  await run('card', 'note', '--work', 'CLI work', '--touches', 'server,cli');
  const asked = await run('ask', '--recommendation', 'Proceed', 'Continue?'); assert.ok(asked.stdout.trim());
  assert.ok(board.card('customer-003')?.questions.length);
  await run('card', 'done', '--reason', 'Finished'); assert.equal(board.card('customer-003')?.delivery?.reason, 'Finished'); assert.ok(board.card('customer-003')?.questions.length);
  const listing = await run('board'); assert.ok(listing.stdout.includes('CLI work'));
  assert.match(listing.stdout, /Clients\t.*customer-003\t.*CLI work\tserver, cli/);
  assert.equal((await run('whoami')).stdout.trim(), 'customer-003');
  await run('card', 'note', '--work', 'Only work');
  assert.deepEqual(board.card('customer-003')?.touches, ['server', 'cli']);
  await run('card', 'note', '--touches', 'docs');
  assert.equal(board.card('customer-003')?.work, 'Only work');
  assert.deepEqual(board.card('customer-003')?.touches, ['docs']);
});

test('ask attaches a card for a live session before agent detection', async () => {
  assert.equal(board.card('plain'), undefined);
  const sessionId = (await tmux(config, ['display-message', '-p', '-t', '=plain:', '#{session_id}'])).trim();
  const cli = join(process.cwd(), '../cli/forja');
  const environment = { ...process.env, TMUX: `/tmp/private,123,${sessionId}`, FORJA_AGENT_SOCKET: config.agentSocket! };
  assert.equal((await exec(cli, ['whoami'], { cwd: process.cwd(), env: environment })).stdout.trim(), 'plain');
  const result = await exec(cli, ['ask', '--recommendation', 'Proceed because the input is ready', 'Proceed?'], { cwd: process.cwd(), env: environment });
  assert.ok(result.stdout.trim());
  assert.ok(board.card('plain')?.questions.length);
  assert.equal(board.card('plain')?.session, 'plain');
  assert.ok(board.pane('plain'));
});

test('a previously detected agent whose process is gone has no stuck need', async () => {
  const plain = board.card('plain')!;
  await board.store.set({ ...plain, agent: 'fake', column: 1, question: null, need: null });
  await board.refresh();
  assert.equal(board.card('plain')?.agentState, 'gone');
  assert.equal(board.card('plain')?.need, null);
});

test('missing agent socket is silent unless strict', async () => {
  const environment = { ...process.env, FORJA_AGENT_SOCKET: join(dir, 'missing.sock') };
  const cli = join(process.cwd(), '../cli/forja');
  const relaxed = await exec(cli, ['board'], { cwd: process.cwd(), env: environment });
  assert.equal(relaxed.stdout, ''); assert.equal(relaxed.stderr, '');
  await assert.rejects(exec(cli, ['board'], { cwd: process.cwd(), env: { ...environment, FORJA_STRICT: '1' } }), { code: 1 });
});

test('exact session targets do not fall through from x-1 to x-11', async () => {
  const account = join(dir, 'accounts', 'fakeagent-7');
  for (const name of ['x-1', 'x-11']) await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `FAKE_HOME='${account}' '${script}' --model test-model`]);
  await until(async () => { await board.refresh(); return !!board.pane('x-1') && !!board.pane('x-11'); });
  assert.equal((await api('/api/cards/x-1/send', 'POST', { text: 'EXACT-send' })).status, 200);
  await until(async () => (await capture('x-1')).includes('ECHO:EXACT-send'));
  assert.ok(!(await capture('x-11')).includes('EXACT-send'));
  await tmux(config, ['send-keys', '-t', board.pane('x-1')!.id, '-l', 'EXACT-key']);
  assert.equal((await api('/api/cards/x-1/key', 'POST', { key: 'Enter' })).status, 200);
  await until(async () => (await capture('x-1')).includes('ECHO:EXACT-key'));
  assert.ok(!(await capture('x-11')).includes('EXACT-key'));
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws/term?card=x-1', { headers: { Origin: url } });
  const frames: string[] = []; ws.on('message', data => frames.push(data.toString()));
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ type: 'input', data: 'EXACT-attach\n' }));
  await until(async () => frames.join('').includes('ECHO:EXACT-attach'));
  assert.ok(!(await capture('x-11')).includes('EXACT-attach'));
  ws.close(); await new Promise(resolve => ws.once('close', resolve));
  await tmux(config, ['kill-session', '-t', '=x-1:']);
  await board.refresh();
  assert.equal((await api('/api/cards/x-1/send', 'POST', { text: 'SHOULD-NOT-ARRIVE' })).status, 404);
  assert.equal((await api('/api/cards/x-1/key', 'POST', { key: 'Enter' })).status, 404);
  assert.ok(!(await capture('x-11')).includes('SHOULD-NOT-ARRIVE'));
  assert.equal((await tmux(config, ['display-message', '-p', '-t', '=x-11:', '#{session_name}'])).trim(), 'x-11');
});

test('routines show working, done, then rest once seen across a local date change', async () => {
  const id = 'routine-daily';
  const environment = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket! };
  const run = (...args: string[]) => exec(join(process.cwd(), '../cli/forja'), args, { cwd: process.cwd(), env: environment });
  await run('routine', 'start', 'daily'); assert.equal(board.card(id)?.column, 1); assert.ok(board.card(id)?.runningSince); assert.equal(board.card(id)?.lastRunAt, null);
  await run('routine', 'done', 'daily', '--result', 'https://example.com/result');
  assert.equal(board.card(id)?.column, 0); assert.equal(board.card(id)?.why, 'done'); assert.equal(board.card(id)?.resultUrl, 'https://example.com/result');
  config.timezone = 'Pacific/Kiritimati'; await board.refresh();
  config.timezone = 'Pacific/Honolulu'; await board.refresh();
  assert.equal(board.card(id)?.column, 0); assert.equal(board.card(id)?.resultUrl, ''); assert.ok(board.card(id)?.lastRunAt); assert.equal(board.card(id)?.lastStatus, 'ok');
  await board.seen(id); assert.equal(board.card(id)?.column, 2);
});

test('sessions create starts configured fake agent and delivers task', async () => {
  const picker = join(dir, 'picker-fails');
  await writeFile(picker, '#!/bin/sh\nexit 1\n'); await chmod(picker, 0o755);
  config.hooks = { pickAccount: picker };
  const started = Date.now();
  const card = await createSession(board, { name: 'new-agent', task: 'TASK-test', agent: 'fake', model: 'test-model', account: 'auto' });
  assert.ok(Date.now() - started >= 1500, 'task was delivered before the agent pane was quiet');
  config.hooks = undefined;
  assert.equal(card.id, 'new-agent'); assert.equal(card.agent, 'fake');
  assert.equal(card.account, 'cuenta 7');
  assert.equal((await tmux(config, ['show-options', '-v', '-t', '=new-agent:', '@forja_created'])).trim(), '1');
  await until(async () => (await capture('new-agent')).includes('ECHO:TASK-test'));
  await tmux(config, ['kill-session', '-t', 'new-agent']);
  await until(async () => { await board.refresh(); return board.card('new-agent')?.agentState === 'gone'; });
  assert.equal(board.card('new-agent')?.need, null);
});

test('HTTP session creation acknowledges its pane while a slow board inventory is running', async () => {
  // A board pass held until the start answers (20 s ceiling): a start that waited for it could not answer first.
  const original = (board as any).rebuild.bind(board);
  let release!: () => void;
  const held = new Promise(resolve => { release = () => resolve(board.state); });
  (board as any).rebuild = () => held;
  const slow = board.refresh();
  const ceiling = setTimeout(() => release(), 20000);
  const request = api('/api/sessions', 'POST', { name: 'quick-http', task: 'TASK-quick', agent: 'fake', model: 'test-model', account: 'auto' });
  const winner = await Promise.race([request.then(() => 'session'), held.then(() => 'board pass')]);
  clearTimeout(ceiling); (board as any).rebuild = original; release(); await slow;
  try {
    assert.equal(winner, 'session');
    const response = await request;
    assert.equal(response.status, 201);
    assert.equal(response.data.id, 'quick-http');
    assert.equal(response.data.sessionId, board.pane('quick-http')?.sessionId);
    await until(async () => (await capture('quick-http')).includes('ECHO:TASK-quick'));
  } finally { await tmux(config, ['kill-session', '-t', '=quick-http:']).catch(() => {}); }
});

test('session names normalize and board membership is derived', async () => {
  const card = await createSession(board, { name: '  Prógrama   Demo!! ', task: 'TASK-normalized', agent: 'fake', model: 'test-model', account: 'auto' });
  assert.equal(card.id, 'programa-demo'); assert.equal(card.board, 'work');
  await until(async () => (await capture('programa-demo')).includes('ECHO:TASK-normalized'));
  await assert.rejects(createSession(board, { name: '---', task: 'test', agent: 'fake', model: 'test-model', account: 'auto' }), /invalid name/);
  await tmux(config, ['kill-session', '-t', '=programa-demo:']);
});

test('bound routine runs in one persistent card across CLI, HTTP and terminal WebSocket', async () => {
  const original = config.routines;
  const cli = join(process.cwd(), '../cli/forja');
  config.routines = [{ id: 'daily', name: 'Daily', cadence: 'daily', session: 'routine-agent', agent: 'fake', model: 'test-model', prompt: 'RUN-DAY' }];
  try {
    await board.refresh();
    const cliEnv = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket! };
    assert.equal(board.card('routine-daily')?.session, null);
    await exec(cli, ['routine', 'run', 'daily'], { env: cliEnv });
    await until(async () => (await capture('routine-daily')).includes('ECHO:RUN-DAY'));
    let card = board.card('routine-daily')!;
    assert.equal(card.session, 'routine-agent'); assert.equal(card.agent, 'fake'); assert.equal(card.model, 'test-model');
    assert.equal(card.account, 'cuenta 7'); assert.ok(card.sessionId); assert.ok(card.runningSince);
    assert.equal(board.card('routine-agent'), undefined);
    assert.ok(!board.state.others.some(item => item.session === 'routine-agent'));
    const storedSession = { id: 'routine-agent', kind: 'session' as const, updatedAt: new Date().toISOString(), work: 'preserved' };
    await board.store.set(storedSession); await board.refresh();
    assert.equal(board.store.cards['routine-agent'].work, 'preserved');
    assert.equal(board.state.cards.filter(item => item.session === 'routine-agent').length, 1);
    await assert.rejects(exec(cli, ['routine', 'run', 'daily'], { env: cliEnv }), { code: 3 });
    assert.equal((await capture('routine-daily')).split('ECHO:RUN-DAY').length - 1, 1);
    const sessionId = (await tmux(config, ['display-message', '-p', '-t', '=routine-agent:', '#{session_id}'])).trim();
    const inside = { ...cliEnv, TMUX: `/tmp/private,123,${sessionId}` };
    assert.equal((await exec(cli, ['whoami'], { env: inside })).stdout.trim(), 'routine-daily');
    await exec(cli, ['card', 'note', '--work', 'Routine work'], { env: inside });
    assert.equal(board.card('routine-daily')?.work, 'Routine work');
    await exec(cli, ['ask', '--recommendation', 'Continue', 'Continue today?'], { env: inside });
    card = board.card('routine-daily')!; assert.equal(card.questions[0]?.text, 'Continue today?');
    assert.equal((await api('/api/cards/routine-daily/answer', 'POST', { questionId: card.questions[0]!.id, text: 'Yes', sessionId: card.sessionId })).status, 200);
    assert.equal((await api('/api/cards/routine-daily/send', 'POST', { text: 'FROM-HTTP', sessionId: card.sessionId })).status, 200);
    await until(async () => (await capture('routine-daily')).includes('ECHO:FROM-HTTP'));
    assert.equal((await api('/api/cards/routine-daily/key', 'POST', { key: 'Enter', sessionId: card.sessionId })).status, 200);
    const ws = new WebSocket(`${url.replace('http', 'ws')}/ws/term?card=routine-daily&sessionId=${encodeURIComponent(card.sessionId!)}`, { headers: { Origin: url } });
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const output = new Promise<string>((resolve, reject) => { const timer = setTimeout(() => reject(new Error('terminal output timed out')), 5000); ws.on('message', data => { if (data.toString().includes('FROM-HTTP')) { clearTimeout(timer); resolve(data.toString()); } }); });
    assert.match(await output, /FROM-HTTP/); ws.close();
    await exec(cli, ['routine', 'done', '--status', 'ok', '--summary', 'Finished'], { env: inside });
    assert.equal(board.card('routine-daily')?.runningSince, null);
    await board.store.set({ ...board.store.cards['routine-daily'], lastStatus: 'missed', need: 'stuck', needReason: 'No corrió hoy' });
    await board.refresh();
    await exec(cli, ['routine', 'run', 'daily', '--context', 'CONTEXT-LINE'], { env: cliEnv });
    await until(async () => (await capture('routine-daily')).includes('ECHO:CONTEXT-LINE'));
    assert.notEqual(board.card('routine-daily')?.lastStatus, 'missed');
    assert.equal(board.card('routine-daily')?.need, null);
    assert.equal((await capture('routine-daily')).split('ECHO:RUN-DAY').length - 1, 2);
    assert.equal(board.state.cards.filter(item => item.session === 'routine-agent').length, 1);
    await assert.rejects(exec(cli, ['routine', 'run', 'unknown'], { env: cliEnv }), { code: 2 });
    config.routines = [...original!, { id: 'program', name: 'Program', cadence: 'daily' }]; await board.refresh();
    await assert.rejects(exec(cli, ['routine', 'run', 'program'], { env: cliEnv }), { code: 2 });
    await assert.rejects(exec(cli, ['routine', 'run', 'daily'], { env: { ...cliEnv, FORJA_AGENT_SOCKET: join(dir, 'missing.sock') } }), { code: 1 });
  } finally {
    await tmux(config, ['kill-session', '-t', '=routine-agent:']).catch(() => {});
    config.routines = original; await board.store.delete('routine-agent'); await board.refresh();
  }
});

test('routine questions stay open and answers reach a replacement pane', async () => {
  const original = config.routines;
  const routineId = 'routine-pane-replaced';
  const session = 'pane-replaced-agent';
  const cli = join(process.cwd(), '../cli/forja');
  config.routines = [...original!, { id: 'pane-replaced', name: 'Pane Replaced', cadence: 'daily', session, agent: 'fake', model: 'test-model' }];
  try {
    await tmux(config, ['new-session', '-d', '-s', session, '-c', dir, `exec '${script}' --model test-model`]);
    await board.refresh();
    const firstSessionId = board.card(routineId)?.sessionId;
    assert.ok(firstSessionId);
    const inside = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket!, TMUX: `/tmp/private,123,${firstSessionId}` };
    await exec(cli, ['ask', '--recommendation', 'Continue', 'Continue after replacement?'], { env: inside });
    const question = board.card(routineId)?.questions.find(item => item.text === 'Continue after replacement?');
    assert.ok(question);

    await tmux(config, ['kill-session', '-t', `=${session}:`]);
    await tmux(config, ['new-session', '-d', '-s', session, '-c', dir, `exec '${script}' --model test-model`]);
    await board.refresh();
    const card = board.card(routineId)!;
    assert.notEqual(card.sessionId, firstSessionId);
    assert.ok(card.questions.some(item => item.id === question.id));
    assert.equal(board.store.questions[question.id].closedAt, undefined);

    const answer = await api(`/api/cards/${routineId}/answer`, 'POST', { questionId: question.id, text: 'Continue in new pane', sessionId: card.sessionId });
    assert.equal(answer.status, 200);
    await until(async () => (await capture(routineId)).includes('ECHO:[OWNER] Sobre «Continue after replacement?»: Continue in new pane'));
    // the pane shows the line as soon as it is typed; the question closes after Forge has saved that it was sent
    await until(async () => board.store.questions[question.id].closeReason === 'answered');
    assert.equal(board.store.questions[question.id].closeReason, 'answered');
  } finally {
    await tmux(config, ['kill-session', '-t', `=${session}:`]).catch(() => {});
    config.routines = original;
    await board.store.delete(routineId);
    await board.refresh();
  }
});

test('pending-question and answer hooks exchange IDs and text', async () => {
  const pending = join(dir, 'pending-hook'); const answered = join(dir, 'answered-hook'); const receipt = join(dir, 'hook-answer');
  await writeFile(pending, '#!/bin/sh\nprintf "%s\\n" \'{"id":"hook-1","session":"customer-003","text":"Proceed?","recommendation":"Yes","askedAt":"2026-10-13T00:00:00Z"}\'\n');
  await writeFile(answered, `#!/bin/sh\nprintf '%s|%s' "$1" "$2" > '${receipt}'\n`);
  await chmod(pending, 0o755); await chmod(answered, 0o755);
  config.hooks = { pendingQuestions: pending, answerQuestion: answered };
  await board.pollQuestions(); assert.ok(board.card('customer-003')?.questions.some(q => q.id === 'hook-1'));
  // Iteration 8 closes only the answered question; other questions on the card remain open.
  await board.answer('customer-003', 'hook-1', 'yes');
  await until(async () => !board.card('customer-003')?.questions.some(q => q.id === 'hook-1'));
  await board.pollQuestions(); assert.ok(!board.card('customer-003')?.questions.some(q => q.id === 'hook-1'));
  await until(async () => { try { return (await readFile(receipt, 'utf8')) === 'hook-1|yes'; } catch { return false; } });
  config.hooks = undefined;
});

test('SSE emits an initial state and then only a changed state', async () => {
  const controller = new AbortController();
  const response = await fetch(url + '/api/events', { signal: controller.signal });
  assert.equal(response.status, 200);
  let stream = '';
  const reader = response.body!.getReader();
  const reading = (async () => { try { while (true) { const next = await reader.read(); if (next.done) break; stream += Buffer.from(next.value).toString(); } } catch { /* Aborted at test end. */ } })();
  const states = () => [...stream.matchAll(/event: state\ndata: ([^\n]+)\n\n/g)].map(match => { const state = JSON.parse(match[1]); delete state.now; return JSON.stringify(state); });
  try {
    await until(async () => states().length > 0);
    await sleep(5200);
    const prior = states();
    for (let i = 1; i < prior.length; i++) assert.notEqual(prior[i], prior[i - 1]);
    await board.patch('customer-003', { work: 'SSE change' });
    await until(async () => states().length > prior.length, 7000);
    const updated = states(); assert.notEqual(updated.at(-1), prior.at(-1));
  } finally { controller.abort(); await reading; }
});

test('Cloudflare JWT guards HTTP and WS; loopback is mandatory', async () => {
  assert.throws(() => validate({ ...config, listen: { host: '0.0.0.0', port: 4795 } }));
  assert.throws(() => validate({ ...config, auth: { mode: 'cloudflare-access', teamDomain: 'example.test', audience: 'aud', allowEmails: ['owner@example.test'] }, listen: { host: '0.0.0.0', port: 4795 } }));
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey); jwk.kid = 'test'; jwk.alg = 'RS256';
  const ec = await generateKeyPair('ES256');
  const ecJwk = await exportJWK(ec.publicKey); ecJwk.kid = 'ec-test'; ecJwk.alg = 'ES256';
  const authConfig: Config = { ...config, auth: { mode: 'cloudflare-access', teamDomain: 'example.test', audience: 'aud', allowEmails: ['owner@example.test', ''] }, push: { vapidFile: join(dir, 'auth-vapid.json') } };
  const guardedBoard = new BoardService(authConfig, new Store(join(dir, 'auth-state.json'))); await guardedBoard.refresh();
  const guarded = createHttp(guardedBoard, createLocalJWKSet({ keys: [jwk, ecJwk] }), await new PushService(guardedBoard).init());
  await new Promise<void>(resolve => guarded.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(guarded.address() as import('node:net').AddressInfo).port}`;
  const sign = (claims: Record<string, unknown>, audience = 'aud') => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer('https://example.test').setAudience(audience).setIssuedAt().setExpirationTime('1h').sign(privateKey);
  const valid = await sign({ email: 'OWNER@example.test' });
  const wrongAud = await sign({ email: 'owner@example.test' }, 'other');
  const wrongEmail = await sign({ email: 'stranger@example.test' });
  const emptyEmail = await sign({ email: '' });
  const serviceId = 'service-client-123456';
  const service = await sign({ common_name: serviceId });
  const otherService = await sign({ common_name: 'another-client' });
  const expired = await new SignJWT({ email: 'owner@example.test' }).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer('https://example.test').setAudience('aud').setIssuedAt().setExpirationTime('-1s').sign(privateKey);
  const wrongIssuer = await new SignJWT({ email: 'owner@example.test' }).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer('https://other.test').setAudience('aud').setIssuedAt().setExpirationTime('1h').sign(privateKey);
  const wrongAlg = await new SignJWT({ email: 'owner@example.test' }).setProtectedHeader({ alg: 'HS256', kid: 'test' }).setIssuer('https://example.test').setAudience('aud').setIssuedAt().setExpirationTime('1h').sign(Buffer.from('wrong-secret'));
  const validButWrongAlg = await new SignJWT({ email: 'owner@example.test' }).setProtectedHeader({ alg: 'ES256', kid: 'ec-test' }).setIssuer('https://example.test').setAudience('aud').setIssuedAt().setExpirationTime('1h').sign(ec.privateKey);
  const noExpiry = await new SignJWT({ email: 'owner@example.test' }).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer('https://example.test').setAudience('aud').sign(privateKey);
  const otherKey = (await generateKeyPair('RS256')).privateKey;
  const badSig = await new SignJWT({ email: 'owner@example.test' }).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer('https://example.test').setAudience('aud').setExpirationTime('1h').sign(otherKey);
  for (const route of ['/', '/api/state']) assert.equal((await fetch(endpoint + route)).status, 401);
  const denied = await Promise.all([badSig, wrongAud, wrongEmail, emptyEmail, expired, wrongIssuer, wrongAlg, validButWrongAlg, noExpiry].map(async token => (await fetch(endpoint + '/api/state', { headers: { 'Cf-Access-Jwt-Assertion': token } })).status));
  assert.deepEqual(denied, Array(denied.length).fill(401));
  assert.equal((await fetch(endpoint + '/api/me', { headers: { 'Cf-Access-Jwt-Assertion': valid } })).status, 200);
  assert.equal((await fetch(endpoint + '/api/me', { headers: { Cookie: `CF_Authorization=${valid}` } })).status, 200);
  authConfig.auth.allowServiceTokens = [serviceId];
  const serviceResponse = await fetch(endpoint + '/api/me', { headers: { 'Cf-Access-Jwt-Assertion': service } });
  assert.equal(serviceResponse.status, 200);
  assert.equal((await serviceResponse.json()).email, 'service:service-');
  assert.equal((await fetch(endpoint + '/api/me', { headers: { 'Cf-Access-Jwt-Assertion': otherService } })).status, 401);
  authConfig.auth.allowServiceTokens = [];
  assert.equal((await fetch(endpoint + '/api/me', { headers: { 'Cf-Access-Jwt-Assertion': service } })).status, 401);
  authConfig.auth.allowServiceTokens = [serviceId];
  const options = await fetch(endpoint + '/api/options', { headers: { 'Cf-Access-Jwt-Assertion': valid } });
  assert.equal(options.status, 200); assert.equal((await options.json()).boards, undefined);
  const created = await fetch(endpoint + '/api/cards', { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': valid, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Derived note' }) });
  assert.equal(created.status, 201); const derivedId = (await created.json()).id;
  for (const [method, suffix, body] of [['POST', '/order', { before: null }], ['POST', '/move', { to: 'archived' }], ['POST', '/end', {}], ['POST', '/close', {}], ['POST', '/reopen', {}], ['DELETE', '', {}]] as const) {
    const denied = await fetch(endpoint + `/api/cards/${derivedId}${suffix}`, { method, headers: { 'Cf-Access-Jwt-Assertion': service, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(denied.status, 403, `${method} ${suffix}`);
  }
  const moved = await fetch(endpoint + `/api/cards/${derivedId}`, { method: 'PATCH', headers: { 'Cf-Access-Jwt-Assertion': valid, 'Content-Type': 'application/json' }, body: JSON.stringify({ column: 1 }) });
  assert.equal(moved.status, 400); assert.equal((await moved.json()).error, 'derived board');
  assert.equal((await fetch(endpoint + `/api/cards/${derivedId}`, { method: 'DELETE', headers: { 'Cf-Access-Jwt-Assertion': valid, 'Content-Type': 'application/json' } })).status, 204);
  const code = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(endpoint + '/ws/term?card=customer-003', { headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: endpoint, 'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64'), 'Sec-WebSocket-Version': '13' } });
    req.on('response', res => { res.resume(); resolve(res.statusCode || 0); }); req.on('error', reject); req.end();
  });
  assert.equal(code, 401);
  const originCode = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(endpoint + '/ws/term?card=customer-003', { headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: 'https://other.example.test', 'Cf-Access-Jwt-Assertion': valid, 'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64'), 'Sec-WebSocket-Version': '13' } });
    req.on('response', res => { res.resume(); resolve(res.statusCode || 0); }); req.on('error', reject); req.end();
  });
  assert.equal(originCode, 403);
  const wrongSchemeCode = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(endpoint + '/ws/term?card=customer-003', { headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: endpoint, 'X-Forwarded-Proto': 'https', 'Cf-Access-Jwt-Assertion': valid, 'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64'), 'Sec-WebSocket-Version': '13' } });
    req.on('response', res => { res.resume(); resolve(res.statusCode || 0); }); req.on('error', reject); req.end();
  });
  assert.equal(wrongSchemeCode, 403);
  await new Promise<void>(resolve => guarded.close(() => resolve()));
});

test('unsafe HTTP requests require a same-origin JSON or audio request before state changes', async () => {
  const before = (await capture()).toString();
  const cases = [
    { path: '/api/cards/customer-003/send', method: 'POST', body: '{"text":"UNSAFE"}' },
    { path: '/api/cards/customer-003/key', method: 'POST', body: '{"key":"Enter"}' },
    { path: '/api/cards/customer-003/answer', method: 'POST', body: '{"questionId":"unknown","text":"UNSAFE"}' },
    { path: '/api/cards', method: 'POST', body: '{"title":"UNSAFE"}' },
    { path: '/api/sessions', method: 'POST', body: '{"name":"unsafe-session","task":"UNSAFE","agent":"fake","model":"test-model","account":"auto"}' },
        { path: '/api/cards/customer-003', method: 'PATCH', body: '{"work":"UNSAFE"}' },
    { path: '/api/cards/customer-003', method: 'DELETE', body: '' },
  ];
  for (const item of cases) {
    for (const headers of [new Headers({ Origin: 'http://other.test', 'Content-Type': 'application/json' }), new Headers({ Origin: url, 'Content-Type': 'text/plain' }), new Headers({ 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' })]) assert.equal((await fetch(url + item.path, { method: item.method, headers, body: item.body || undefined })).status, 403);
  }
  assert.equal(await capture(), before);
  assert.ok(!board.state.cards.some(card => card.title === 'UNSAFE'));
  assert.ok(!board.state.cards.some(card => card.id === 'unsafe-session'));
  const accepted = await fetch(url + '/api/cards', { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'SAFE' }) });
  assert.equal(accepted.status, 201);
  const safeId = (await accepted.json() as { id: string }).id;
  assert.equal((await fetch(url + `/api/cards/${safeId}`, { method: 'DELETE', headers: { 'Sec-Fetch-Site': 'none', 'Content-Type': 'application/json' } })).status, 204);
});

test('Cloudflare cookie cannot make a cross-origin simple mutation', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey); jwk.kid = 'csrf'; jwk.alg = 'RS256';
  const guardedBoard = new BoardService({ ...config, auth: { mode: 'cloudflare-access', teamDomain: 'example.test', audience: 'aud', allowEmails: ['owner@example.test'] } }, new Store(join(dir, 'csrf-state.json')));
  await guardedBoard.refresh();
  const guarded = createHttp(guardedBoard, createLocalJWKSet({ keys: [jwk] }));
  await new Promise<void>(resolve => guarded.listen(0, '127.0.0.1', resolve));
  try {
    const endpoint = `http://127.0.0.1:${(guarded.address() as import('node:net').AddressInfo).port}`;
    const token = await new SignJWT({ email: 'owner@example.test' }).setProtectedHeader({ alg: 'RS256', kid: 'csrf' }).setIssuer('https://example.test').setAudience('aud').setExpirationTime('1h').sign(privateKey);
    const headers = { Cookie: `CF_Authorization=${token}`, Origin: 'http://other.test', 'Content-Type': 'text/plain' };
    for (const path of ['/api/state', '/api/deleted']) {
      const response = await fetch(endpoint + path, { headers });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), null);
      assert.equal(response.headers.get('access-control-allow-credentials'), null);
      await response.arrayBuffer();
    }
    const before = await capture();
    assert.equal((await fetch(endpoint + '/api/cards/customer-003/send', { method: 'POST', headers, body: '{"text":"cookie-unsafe"}' })).status, 403);
    assert.equal((await fetch(endpoint + '/api/cards', { method: 'POST', headers, body: '{"title":"cookie-unsafe"}' })).status, 403);
    assert.equal(await capture(), before);
    assert.ok(!guardedBoard.state.cards.some(card => card.title === 'cookie-unsafe'));
  } finally { await new Promise<void>(resolve => guarded.close(() => resolve())); }
});

test('twenty concurrent sends remain twenty separate lines', async () => {
  const words = Array.from({ length: 20 }, (_, index) => `SERIAL-${index}-END`);
  const results = await Promise.all(words.map(text => api('/api/cards/customer-003/send', 'POST', { text })));
  assert.ok(results.every(result => result.status === 200));
  const output = await tmux(config, ['capture-pane', '-p', '-S', '-200', '-t', board.pane('customer-003')!.id]);
  for (const word of words) assert.match(output, new RegExp(`ECHO:${word}(?:\\r?\\n|$)`));
});

test('answer text and button do not move a card; each question is claimed once', async () => {
  for (const q of board.card('customer-003')?.questions || []) await board.closeQuestion(q.id, 'test complete');
  await board.patch('customer-003', { need: null });
  const originalColumn = board.card('customer-003')?.column;
  const first = await board.ask('customer-003', 'Conditional?');
  const conditional = await api('/api/cards/customer-003/answer', 'POST', { questionId: first.id, text: 'Si falla, cancela' });
  assert.equal(conditional.status, 200); assert.equal(board.store.questions[first.id].pendingAnswer?.text, 'Si falla, cancela');
  await until(async () => !!board.store.questions[first.id].closedAt);
  await until(async () => board.card('customer-003')?.column === originalColumn);
  assert.equal(board.card('customer-003')?.column, originalColumn);
  const second = await board.ask('customer-003', 'Proceed?');
  const answers = await Promise.all([api('/api/cards/customer-003/answer', 'POST', { questionId: second.id, text: 'Sí', affirm: true }), api('/api/cards/customer-003/answer', 'POST', { questionId: second.id, text: 'Sí', affirm: true })]);
  assert.deepEqual(answers.map(answer => answer.status).sort(), [200, 409]);
  await until(async () => !!board.store.questions[second.id].closedAt);
  await until(async () => board.card('customer-003')?.column === originalColumn);
  assert.equal(board.card('customer-003')?.questions.length, 0); assert.equal(board.card('customer-003')?.column, originalColumn);
});

test('bad card field types and oversized strings are rejected without changing the board', async () => {
  const note = await api('/api/cards', 'POST', { title: 'Valid note' });
  assert.equal(note.status, 201);
  for (const patch of [{ work: { bad: true } }, { work: null }, { board: null }, { title: 'x'.repeat(5000) }, { touches: [42] }, { needReason: { bad: true } }]) {
    assert.equal((await api(`/api/cards/${note.data.id}`, 'PATCH', patch)).status, 400);
  }
  assert.equal(typeof board.card(note.data.id)?.work, 'string');
  assert.equal((await api(`/api/cards/${note.data.id}`, 'PATCH', { board: 'clients', column: 2 })).status, 400);
  assert.equal((await api(`/api/cards/${note.data.id}`, 'PATCH', { board: 'work' })).status, 400);
  assert.equal(board.card(note.data.id)!.board, 'work');
  assert.equal((await fetch(url + '/api/state')).headers.get('x-frame-options'), 'DENY');
});

test('a failed save does not poison the next save', async () => {
  const broken = new Store(join(dir, 'missing-parent', 'state.json'));
  broken.cards['one'] = { id: 'one', kind: 'note', updatedAt: new Date().toISOString() };
  const fs = await import('node:fs/promises');
  await writeFile(join(dir, 'missing-parent'), 'block directory');
  await assert.rejects(broken.save());
  await fs.unlink(join(dir, 'missing-parent'));
  await broken.save();
  const reloaded = new Store(join(dir, 'missing-parent', 'state.json')); await reloaded.load();
  assert.ok(reloaded.cards.one);
});

test('two-window session uses the visible active agent pane for state, send, key and terminal', async () => {
  const account = join(dir, 'accounts', 'fakeagent-7');
  await tmux(config, ['new-session', '-d', '-s', 'two-window', '-c', dir, 'exec sh']);
  const first = (await tmux(config, ['display-message', '-p', '-t', '=two-window:0', '#{pane_id}'])).trim();
  await tmux(config, ['new-window', '-t', '=two-window:', '-c', dir, `FAKE_HOME='${account}' '${script}' --model test-model`]);
  await until(async () => { await board.refresh(); return board.card('two-window')?.agent === 'fake'; });
  const agentPane = board.pane('two-window')!;
  assert.notEqual(agentPane.id, first);
  assert.equal(board.card('two-window')?.sessionId, agentPane.sessionId);
  assert.equal((await api('/api/cards/two-window/send', 'POST', { text: 'VISIBLE-SEND', sessionId: agentPane.sessionId })).status, 200);
  await until(async () => (await paneText(config, agentPane.id)).includes('ECHO:VISIBLE-SEND'));
  assert.ok(!(await paneText(config, first)).includes('VISIBLE-SEND'));
  await tmux(config, ['send-keys', '-t', agentPane.id, '-l', 'VISIBLE-KEY']);
  assert.equal((await api('/api/cards/two-window/key', 'POST', { key: 'Enter', sessionId: agentPane.sessionId })).status, 200);
  await until(async () => (await paneText(config, agentPane.id)).includes('ECHO:VISIBLE-KEY'));
  const ws = new WebSocket(`${url.replace('http', 'ws')}/ws/term?card=two-window&sessionId=${encodeURIComponent(agentPane.sessionId)}`, { headers: { Origin: url } });
  const messages: string[] = []; ws.on('message', data => messages.push(data.toString()));
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  await until(async () => messages.join('').includes('VISIBLE-KEY'));
  ws.close(); await new Promise(resolve => ws.once('close', resolve));
});

test('replacement tmux identity keeps open questions and rejects old HTTP and WS control', async () => {
  const account = join(dir, 'accounts', 'fakeagent-7');
  const name = 'identity-case';
  await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `FAKE_HOME='${account}' '${script}' --model test-model`]);
  await until(async () => { await board.refresh(); return !!board.card(name); });
  const original = board.card(name)!;
  const question = await board.ask(name, 'Old question?');
  await tmux(config, ['kill-session', '-t', `=${name}:`]);
  // Hold startup until the board has seen the replacement pane without its agent.
  await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `read -r start && FAKE_HOME='${account}' exec '${script}' --model test-model`]);
  await board.refresh();
  await tmux(config, ['send-keys', '-t', `=${name}:`, 'Enter']);
  await until(async () => { await board.refresh(); return board.card(name)?.agent === 'fake'; });
  const replacement = board.card(name)!;
  assert.notEqual(replacement.sessionId, original.sessionId);
  assert.deepEqual(replacement.questions.map(q => q.id), [question.id]);
  assert.equal(replacement.need, null);
  assert.equal((await api(`/api/cards/${name}/send`, 'POST', { text: 'STALE', sessionId: original.sessionId })).status, 409);
  assert.equal((await api(`/api/cards/${name}/answer`, 'POST', { questionId: question.id, text: 'Sí', affirm: true, sessionId: original.sessionId })).status, 409);
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(`${url}/ws/term?card=${name}&sessionId=${encodeURIComponent(original.sessionId!)}`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: url, 'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64'), 'Sec-WebSocket-Version': '13' } });
    req.on('response', res => { res.resume(); resolve(res.statusCode || 0); }); req.on('error', reject); req.end();
  });
  assert.equal(status, 409);
  assert.ok(!(await paneText(config, board.pane(name)!.id)).includes('STALE'));
});

test('a renamed tmux session keeps its card, notes and derived placement', async () => {
  const account = join(dir, 'accounts', 'fakeagent-7');
  await tmux(config, ['new-session', '-d', '-s', 'prog-rename-a', '-c', dir, `FAKE_HOME='${account}' '${script}' --model test-model`]);
  await until(async () => { await board.refresh(); return !!board.card('prog-rename-a'); });
  await board.patch('prog-rename-a', { work: 'Keeps this note' });
  const original = board.card('prog-rename-a')!;
  await tmux(config, ['rename-session', '-t', '=prog-rename-a:', 'renamed-b']);
  await board.refresh();
  assert.equal(board.card('prog-rename-a'), undefined);
  const moved = board.card('renamed-b')!;
  assert.equal(moved.sessionId, original.sessionId);
  assert.equal(moved.work, 'Keeps this note');
  assert.equal(moved.turn, original.turn);
  assert.equal(moved.board, original.board);
  assert.notEqual(moved.need, 'stuck');
  await board.refresh();
  assert.equal(board.state.cards.filter(card => card.sessionId === original.sessionId).length, 1);
  await tmux(config, ['kill-session', '-t', '=renamed-b:']);
});
test('scheduled routines reset on Monday but stay done on Saturday and Sunday', async () => {
  const RealDate = Date;
  let fixed = '2026-10-16T12:00:00Z';
  const FakeDate = class extends RealDate {
    constructor(value?: string | number | Date) { super(value === undefined ? fixed : value); }
    static now() { return RealDate.parse(fixed); }
  };
  const previousDay = board.store.routineDay;
  const previousRoutines = config.routines;
  const previousZone = config.timezone;
  try {
    globalThis.Date = FakeDate as DateConstructor;
    config.timezone = 'UTC'; config.routines = [{ id: 'daily', name: 'Daily', cadence: 'weekdays', days: ['mon', 'tue', 'wed', 'thu', 'fri'] }];
    board.store.routineDay = '2026-10-16';
    await board.routine('done', 'daily', 'ok', 'Friday complete', 'https://example.test/friday');
    fixed = '2026-10-17T12:00:00Z'; await board.refresh(); assert.equal(board.card('routine-daily')?.column, 2);
    fixed = '2026-10-18T12:00:00Z'; await board.refresh(); assert.equal(board.card('routine-daily')?.column, 2);
    fixed = '2026-10-19T12:00:00Z'; await board.refresh(); assert.equal(board.card('routine-daily')?.column, 2);
    assert.equal(board.card('routine-daily')?.resultUrl, '');
  } finally { globalThis.Date = RealDate; config.routines = previousRoutines; config.timezone = previousZone; board.store.routineDay = previousDay; await board.refresh(); }
});

test('options hide account paths and unsafe result URLs are refused', async () => {
  const result = await api('/api/options');
  assert.equal(result.status, 200);
  assert.equal(result.data.agents[0].accounts[0].id, 'fakeagent-7');
  assert.ok(!result.data.agents[0].accounts[0].id.includes('/'));
  assert.equal(result.data.boards, undefined);
  assert.deepEqual(result.data.transports, ['terminal', 'protocol']);
  const routine = board.card('routine-daily')!;
  await assert.rejects(board.patch(routine.id, { resultUrl: 'javascript:alert(1)' }));
  assert.equal((await api('/api/cards/customer-003/send', 'POST', { text: 'x'.repeat(65536) })).status, 413);
  const response = await fetch(url + '/api/state');
  for (const header of ['content-security-policy', 'x-frame-options', 'referrer-policy', 'x-content-type-options']) assert.ok(response.headers.get(header));
  const previous = process.env.FORJA_ALLOW_NO_AUTH;
  try { delete process.env.FORJA_ALLOW_NO_AUTH; assert.throws(() => validate(config), /FORJA_ALLOW_NO_AUTH/); }
  finally { process.env.FORJA_ALLOW_NO_AUTH = previous; }
});

test('open Cloudflare SSE and WS streams close at JWT expiry', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey); jwk.kid = 'short'; jwk.alg = 'RS256';
  const authConfig: Config = { ...config, auth: { mode: 'cloudflare-access', teamDomain: 'example.test', audience: 'aud', allowEmails: ['owner@example.test'] } };
  const guardedBoard = new BoardService(authConfig, board.store); await guardedBoard.refresh();
  const guarded = createHttp(guardedBoard, createLocalJWKSet({ keys: [jwk] }));
  await new Promise<void>(resolve => guarded.listen(0, '127.0.0.1', resolve));
  let ws: WebSocket | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const endpoint = `http://127.0.0.1:${(guarded.address() as import('node:net').AddressInfo).port}`;
    const token = await new SignJWT({ email: 'owner@example.test' }).setProtectedHeader({ alg: 'RS256', kid: 'short' }).setIssuer('https://example.test').setAudience('aud').setIssuedAt().setExpirationTime('3s').sign(privateKey);
    const response = await fetch(endpoint + '/api/events', { headers: { Cookie: `CF_Authorization=${token}` } });
    assert.equal(response.status, 200);
    const openWs = new WebSocket(endpoint.replace('http', 'ws') + '/ws/term?card=customer-003', { headers: { Origin: endpoint, Cookie: `CF_Authorization=${token}` } });
    ws = openWs;
    await new Promise<void>((resolve, reject) => { openWs.once('open', resolve); openWs.once('error', reject); });
    reader = response.body!.getReader();
    const sseClosed = (async () => { while (!(await reader.read()).done) { /* drain */ } })();
    const wsClosed = new Promise<void>(resolve => openWs.once('close', () => resolve()));
    await Promise.race([Promise.all([sseClosed, wsClosed]), sleep(6000).then(() => { throw new Error('streams survived JWT expiry'); })]);
  } finally { ws?.terminate(); if (reader) await reader.cancel().catch(() => {}); await new Promise<void>(resolve => guarded.close(() => resolve())); }
});

test('terminal cap replaces the oldest connection for the same card and rejects another card', async () => {
  const prior = config.maxTerminals; config.maxTerminals = 1;
  const endpoint = url.replace('http', 'ws');
  const connect = (card: string) => new WebSocket(`${endpoint}/ws/term?card=${card}`, { headers: { Origin: url } });
  await board.attachSession('plain');
  const first = connect('customer-003');
  let second: WebSocket | undefined;
  try {
  await new Promise<void>((resolve, reject) => { first.once('open', resolve); first.once('error', reject); });
  const closed = new Promise<void>(resolve => first.once('close', () => resolve()));
  const openSecond = connect('customer-003');
  second = openSecond;
  await new Promise<void>((resolve, reject) => { openSecond.once('open', resolve); openSecond.once('error', reject); });
  await Promise.race([closed, sleep(2000).then(() => { throw new Error('old terminal stayed open'); })]);
  const rejected = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(url + '/ws/term?card=plain', { headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: url, 'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64'), 'Sec-WebSocket-Version': '13' } });
    req.on('response', res => { res.resume(); resolve(res.statusCode || 0); }); req.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101); }); req.on('error', reject); req.end();
  });
  assert.equal(rejected, 503);
  openSecond.close(); await new Promise(resolve => openSecond.once('close', resolve));
  } finally { first.terminate(); second?.terminate(); config.maxTerminals = prior; }
});

test('SSE cap releases a disconnected subscriber', async () => {
  const prior = config.maxSseClients; config.maxSseClients = 1;
  const first = await fetch(url + '/api/events'); assert.equal(first.status, 200);
  try {
  const second = await fetch(url + '/api/events');
  if (second.status === 200) await second.body!.cancel();
  assert.equal(second.status, 503);
  await first.body!.cancel();
  await until(async () => {
    const third = await fetch(url + '/api/events');
    if (third.status !== 200) return false;
    await third.body!.cancel(); return true;
  });
  } finally { await first.body!.cancel().catch(() => {}); config.maxSseClients = prior; }
});

test('a send to a pane left in copy mode still submits', async () => {
  const leak = join(dir, 'mode-cat-v.txt');
  await tmux(config, ['new-session', '-d', '-s', 'mode-case', '-c', dir, `stty raw -echo; exec stdbuf -o0 cat -v > '${leak}'`]);
  await board.attachSession('mode-case');
  try {
    await tmux(config, ['copy-mode', '-t', '=mode-case:']);
    assert.equal((await tmux(config, ['display-message', '-p', '-t', '=mode-case:', '#{pane_in_mode}'])).trim(), '1');
    assert.equal((await api('/api/cards/mode-case/send', 'POST', { text: 'hello' })).status, 200);
    await until(async () => /hello.*\^M$/s.test(await readFile(leak, 'utf8').catch(() => '')));
    assert.equal((await tmux(config, ['display-message', '-p', '-t', '=mode-case:', '#{pane_in_mode}'])).trim(), '0');
  } finally { await tmux(config, ['kill-session', '-t', '=mode-case']).catch(() => {}); }
});

test('a refresh pass never hides a live pane from an open terminal', async () => {
  for (const name of ['gap-a', 'gap-b']) { await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, 'sleep 600']); await board.attachSession(name); }
  await board.refresh();
  const live = board.state.cards.filter(card => card.kind === 'session' && board.pane(card.id)).map(card => card.id);
  assert.ok(live.length > 1, 'needs two live sessions so one is built after an awaited capture');
  for (let round = 0; round < 5; round++) {
    // Force the pass to capture a pane (an await in the middle of the build).
    (board as unknown as { paneHints: Map<string, unknown> }).paneHints.clear();
    let done = false; const pass = board.refresh().finally(() => { done = true; });
    while (!done) { for (const id of live) assert.ok(board.pane(id), `pane ${id} vanished while a pass was running`); await new Promise(resolve => setImmediate(resolve)); }
    await pass;
  }
  for (const name of ['gap-a', 'gap-b']) await tmux(config, ['kill-session', '-t', `=${name}`]);
});

test('failed upgrade and disconnected agent socket leave HTTP service alive', async () => {
  const original = board.refresh.bind(board);
  board.refresh = async () => { throw new Error('forced refresh failure'); };
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(url + '/ws/term?card=not-in-snapshot', { headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: url, 'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64'), 'Sec-WebSocket-Version': '13' } });
      req.on('response', res => { res.resume(); resolve(res.statusCode || 0); }); req.on('error', reject); req.end();
      req.setTimeout(1000, () => { req.destroy(); resolve(0); });
    });
    assert.equal(status, 403);
  } finally { board.refresh = original; }
  const client = createConnection(config.agentSocket!);
  await new Promise<void>((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
  client.write(JSON.stringify({ cmd: 'board' }) + '\n'); client.destroy();
  assert.equal((await fetch(url + '/api/state')).status, 200);
});

test('failed new session keeps its source note and removes only its marked session', async () => {
  const note = await board.note('Keep this note', 'Undelivered task');
  const agent = config.agents.fake;
  const oldPattern = agent.readyPattern;
  const realNow = Date.now;
  let offset = 0;
  agent.readyPattern = 'THIS_PATTERN_NEVER_APPEARS';
  Date.now = () => realNow() + offset;
  const advance = setTimeout(() => { offset = 31000; }, 1000);
  try {
    await assert.rejects(createSession(board, { name: 'failed-start', task: 'undelivered', agent: 'fake', model: 'test-model', account: 'auto', fromNote: note.id }));
  } finally { clearTimeout(advance); Date.now = realNow; agent.readyPattern = oldPattern; }
  assert.equal(board.card(note.id)?.work, 'Undelivered task');
  await assert.rejects(tmux(config, ['has-session', '-t', '=failed-start:']));
  assert.equal(board.card('failed-start'), undefined);
});

for (const stage of ['before card lookup', 'after card lookup', 'before first binding']) test(`a refresh holding a failed new session cannot restore it when cleanup runs ${stage}`, async () => {
  const name = 'failed-overlap';
  const store = new Store(join(dir, `overlap-${stage}.json`));
  const local = new BoardService({ ...config, agents: { fakeagent: config.agents.fake } }, store);
  const note = await local.note('Keep the source', 'Undelivered work');
  // Stop after inventory, either at an earlier pane or inside the failed pane's own read.
  const pauseAt = stage === 'before card lookup' ? 'customer-003' : name;
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const read = local['readScreen'].bind(local);
  local['readScreen'] = async (card, pane, capture) => {
    const screen = await read(card, pane, capture);
    if (card.id === pauseAt) { entered(); await gate; }
    return screen;
  };
  const show = local.showStartingSession.bind(local);
  const refresh = local.refresh.bind(local);
  local.showStartingSession = async (...args) => {
    if (stage !== 'before first binding') await show(...args);
    // Let the old pass finish only once failed-start cleanup requests its own refresh.
    const pass = refresh();
    await Promise.race([reading, pass.then(() => assert.fail('refresh missed the starting session'))]);
    local.refresh = () => { local.refresh = refresh; release(); return refresh(); };
    throw new Error('forced startup failure');
  };
  await assert.rejects(createSession(local, { name, agent: 'fakeagent', model: 'test-model', fromNote: note.id }), /forced startup failure/);
  assert.equal(local.card(note.id)?.work, 'Undelivered work');
  await assert.rejects(tmux(config, ['has-session', '-t', `=${name}:`]));
  const afterCleanup = local.card(name);
  await local.refresh();
  const reloaded = new Store(store.path); await reloaded.load();
  const state = (card?: { agentState?: string | null }) => card && (card.agentState ?? 'present');
  assert.deepEqual({ afterCleanup: state(afterCleanup), afterRefresh: state(local.card(name)), onDisk: state(reloaded.cards[name]) },
    { afterCleanup: undefined, afterRefresh: undefined, onDisk: undefined });
});

test('a hook-derived ask makes one question dot without persisting need', async () => {
  const pending = join(dir, 'derived-hook');
  await writeFile(pending, '#!/bin/sh\nprintf "%s\\n" \'{"id":"derived-1","session":"customer-003","text":"Derived?"}\'\n');
  await chmod(pending, 0o755);
  const oldHooks = config.hooks;
  try {
    await board.patch('customer-003', { need: null });
    config.hooks = { pendingQuestions: pending };
    await board.pollQuestions();
    assert.equal(board.card('customer-003')?.why, 'question'); assert.equal(board.card('customer-003')?.dot, true);
    assert.equal(board.store.cards['customer-003'].need, null);
  } finally { config.hooks = oldHooks; await board.closeQuestion('derived-1', 'test complete'); await board.patch('customer-003', { need: null }); await board.refresh(); assert.equal(board.card('customer-003')?.questions.length, 0); }
});

test('closing a hook question prevents it from reopening on refresh', async () => {
  const pending = join(dir, 'clear-hook');
  await writeFile(pending, '#!/bin/sh\nprintf "%s\\n" \'{"id":"clear-1","session":"customer-003","text":"Clear me?"}\'\n');
  await chmod(pending, 0o755);
  const previous = config.hooks;
  try {
    config.hooks = { pendingQuestions: pending };
    await board.pollQuestions(); assert.equal(board.card('customer-003')?.questions[0]?.id, 'clear-1');
    config.hooks = undefined;
    await board.patch('customer-003', { need: null });
    assert.equal(board.card('customer-003')?.questions.some(q => q.id === 'clear-1'), true);
    await board.closeQuestion('clear-1', 'test complete');
    await board.refresh(); assert.equal(board.card('customer-003')?.questions.length, 0);
  } finally { config.hooks = previous; await board.patch('customer-003', { need: null }); }
});

test('stored cards retain special keys', async () => {
  const store = new Store(join(dir, 'special-state.json'));
  await store.set({ id: '__proto__', kind: 'note', updatedAt: new Date().toISOString() });
  assert.ok(Object.hasOwn(store.cards, '__proto__'));
  const loaded = new Store(join(dir, 'special-state.json')); await loaded.load();
  assert.ok(Object.hasOwn(loaded.cards, '__proto__'));
});

test('answer history retains only the last 500 entries', async () => {
  const loaded = new Store(join(dir, 'answer-limit.json'));
  loaded.answers = Array.from({ length: 500 }, (_, index) => ({ card: 'x', questionId: String(index), text: 'a', answeredAt: new Date().toISOString() }));
  await loaded.recordAnswer('x', 'last', 'a');
  assert.equal(loaded.answers.length, 500);
  assert.equal(loaded.answers.at(-1)?.questionId, 'last');
});

test('unauthenticated mode needs an explicit environment opt-in', () => {
  const previous = process.env.FORJA_ALLOW_NO_AUTH;
  try { delete process.env.FORJA_ALLOW_NO_AUTH; assert.throws(() => validate(config), /FORJA_ALLOW_NO_AUTH/); }
  finally { process.env.FORJA_ALLOW_NO_AUTH = previous; }
});

test('error bodies do not return tmux stderr or private paths', async () => {
  const previous = board.note.bind(board);
  board.note = async () => { throw new Error(`tmux failed: ${join(dir, 'private-directory')}`); };
  try {
    const response = await fetch(url + '/api/cards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Path test' }) });
    const text = await response.text();
    assert.equal(response.status, 400);
    assert.ok(!text.includes(dir));
    assert.ok(!text.includes('tmux'));
  } finally { board.note = previous; }
});

test('oversized WebSocket frame closes only that terminal', async () => {
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws/term?card=customer-003', { headers: { Origin: url } });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const closed = new Promise<void>(resolve => ws.once('close', () => resolve()));
  try {
    ws.send(JSON.stringify({ type: 'input', data: 'x'.repeat(65536) }));
    await Promise.race([closed, sleep(1500).then(() => { throw new Error('oversized terminal frame stayed open'); })]);
    assert.equal((await fetch(url + '/api/state')).status, 200);
  } finally { ws.terminate(); }
});

test('answered hook IDs remain closed after board reconstruction', async () => {
  await board.store.recordAnswer('customer-003', 'persisted-answer-1', 'yes');
  const pending = join(dir, 'persisted-question-hook');
  await writeFile(pending, '#!/bin/sh\nprintf "%s\\n" \'{"id":"persisted-answer-1","session":"customer-003","text":"Already answered?"}\'\n');
  await chmod(pending, 0o755);
  const previous = config.hooks;
  config.hooks = { pendingQuestions: pending };
  try {
    const restored = new Store(join(dir, 'state.json')); await restored.load();
    const fresh = new BoardService(config, restored); await fresh.refresh(); await fresh.pollQuestions();
    assert.equal(fresh.card('customer-003')?.questions.length, 0);
  } finally { config.hooks = previous; }
});

test('authenticated request logs show a short email hash', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey); jwk.kid = 'log'; jwk.alg = 'RS256';
  const guarded = createHttp(new BoardService({ ...config, auth: { mode: 'cloudflare-access', teamDomain: 'example.test', audience: 'aud', allowEmails: ['owner@example.test'] } }, new Store(join(dir, 'log-state.json'))), createLocalJWKSet({ keys: [jwk] }));
  await new Promise<void>(resolve => guarded.listen(0, '127.0.0.1', resolve));
  const token = await new SignJWT({ email: 'owner@example.test' }).setProtectedHeader({ alg: 'RS256', kid: 'log' }).setIssuer('https://example.test').setAudience('aud').setExpirationTime('1h').sign(privateKey);
  const output: string[] = [];
  const original = console.log;
  console.log = (...parts: unknown[]) => output.push(parts.join(' '));
  try {
    const endpoint = `http://127.0.0.1:${(guarded.address() as import('node:net').AddressInfo).port}`;
    assert.equal((await fetch(endpoint + '/api/me', { headers: { 'Cf-Access-Jwt-Assertion': token } })).status, 200);
    await until(async () => output.length > 0);
    assert.ok(output.some(line => /\b[0-9a-f]{10}\b/.test(line)));
    assert.ok(output.every(line => !line.includes('owner@example.test')));
  } finally { console.log = original; await new Promise<void>(resolve => guarded.close(() => resolve())); }
});

test('WebSocket Origin scheme follows forwarded HTTPS', async () => {
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(url + '/ws/term?card=customer-003', { headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: url, 'X-Forwarded-Proto': 'https', 'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64'), 'Sec-WebSocket-Version': '13' } });
    req.on('response', res => { res.resume(); resolve(res.statusCode || 0); });
    req.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101); });
    req.on('error', reject); req.end();
  });
  assert.equal(status, 403);
});

test('every JSON mutation enforces the 64 KiB body limit', async () => {
  const response = await fetch(url + '/api/cards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Too large', work: 'x'.repeat(65536) }) });
  assert.equal(response.status, 413);
  assert.ok(!board.state.cards.some(card => card.title === 'Too large'));
});

test('derived board rejects card movement without changing placement', async () => {
  const note = await board.note('Derived board');
  try {
    await assert.rejects(board.patch(note.id, { column: 2 }), /derived board/);
    await assert.rejects(board.patch(note.id, { board: 'clients' }), /derived board/);
    assert.ok(!board.state.cards.some(card => card.id === note.id)); assert.equal(board.card(note.id)?.board, 'work');
  } finally { await board.removeNote(note.id); }
});

test('tmux name race returns 409 without disturbing the existing session', async () => {
  await board.refresh();
  await tmux(config, ['new-session', '-d', '-s', 'race-name', '-c', dir, 'exec sh']);
  try {
    const response = await fetch(url + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'race-name', task: 'never sent', agent: 'fake', model: 'test-model', account: 'auto' }) });
    assert.equal(response.status, 409);
    assert.equal((await tmux(config, ['display-message', '-p', '-t', '=race-name:', '#{session_name}'])).trim(), 'race-name');
  } finally { await tmux(config, ['kill-session', '-t', '=race-name:']); }
});

test('routine result rejects executable URL schemes at the agent socket', async () => {
  const cli = join(process.cwd(), '../cli/forja');
  await assert.rejects(exec(cli, ['routine', 'done', 'daily', '--result', 'javascript:alert(1)'], { cwd: process.cwd(), env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket! } }));
  assert.notEqual(board.card('routine-daily')?.resultUrl, 'javascript:alert(1)');
});

test('concurrent answers deliver the question once', async () => {
  // Iteration 8 clears earlier open questions before checking one delivery per question.
  await board.patch('customer-003', { need: null });
  const question = await board.ask('customer-003', 'Only once?');
  assert.equal(board.card('customer-003')?.questions[0]?.id, question.id);
  const answers = await Promise.all([api('/api/cards/customer-003/answer', 'POST', { questionId: question.id, text: 'unique-answer-43' }), api('/api/cards/customer-003/answer', 'POST', { questionId: question.id, text: 'unique-answer-43' })]);
  assert.deepEqual(answers.map(answer => answer.status).sort(), [200, 409]);
  await until(async () => !!board.store.questions[question.id].closedAt, 15000);
  const output = await tmux(config, ['capture-pane', '-p', '-S', '-200', '-t', board.pane('customer-003')!.id]);
  assert.equal([...output.matchAll(/ECHO:\[OWNER] Sobre «Only once\?»: unique-answer-43/g)].length, 1);
});

test('push routes send encrypted VAPID requests on inbox appearances and retire a 410 subscription', async () => {
  process.env.FORJA_PUSH_ALLOW_LOCAL = '1';
  const requests: { headers: import('node:http').IncomingHttpHeaders; body: Buffer }[] = [];
  let retired = false;
  const receiver = createFakeServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(retired ? 410 : 201).end();
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const receiverPort = (receiver.address() as import('node:net').AddressInfo).port;
  const store = new Store(join(dir, 'push-state.json')); await store.load();
  const pushConfig: Config = { ...config, push: { vapidFile: join(dir, 'vapid.json') } };
  const pushBoard = new BoardService(pushConfig, store); await pushBoard.refresh();
  const push = await new PushService(pushBoard).init();
  const app = createHttp(pushBoard, undefined, push);
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${(app.address() as import('node:net').AddressInfo).port}`;
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  const subscription = { endpoint: `http://127.0.0.1:${receiverPort}/push/private-token`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') }, expirationTime: null };
  const post = (path: string, value: unknown) => fetch(address + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  try {
    const keyResponse = await fetch(address + '/api/push/key');
    assert.equal(keyResponse.status, 200);
    assert.match((await keyResponse.json()).publicKey, /^[A-Za-z0-9_-]+$/);
    assert.equal((await post('/api/push/subscribe', subscription)).status, 204);
    assert.equal((await post('/api/push/subscribe', subscription)).status, 204);
    assert.equal(store.subscriptions.length, 1);
    await pushBoard.ask('customer-003', 'Proceed?');
    await until(async () => requests.length === 1);
    assert.equal(requests[0].headers.ttl, '3600');
    assert.equal(requests[0].headers.urgency, 'high');
    assert.match(String(requests[0].headers.authorization), /^vapid /);
    assert.ok(requests[0].body.length > 0);
    assert.ok(!requests[0].body.includes(Buffer.from('Proceed?')));
    const secondQuestion = await pushBoard.ask('customer-003', 'Another question on the same row?');
    await until(async () => requests.length === 2);
    assert.equal(pushBoard.state.inbox.filter(item => item.cardId === 'customer-003').length, 1);
    assert.equal(pushBoard.state.inbox.find(item => item.cardId === 'customer-003')?.questions.some(q => q.id === secondQuestion.id), true);
    await pushBoard.refresh(); await sleep(200);
    assert.equal(requests.length, 2, 'a previously pushed question is not pushed again');
    await pushBoard.patch('customer-003', { need: null });
    await pushBoard.ask('customer-003', 'A new decision?');
    await until(async () => requests.length === 3);
    await pushBoard.routine('start', 'daily', undefined, undefined, undefined);
    store.cards['routine-daily'].runningSince = new Date(Date.now() - 121 * 60000).toISOString();
    await pushBoard.refresh();
    assert.equal(pushBoard.card('routine-daily')?.needReason, 'Empezó y no terminó');
    await sleep(200); assert.equal(requests.length, 3, 'a failed routine without a question stays out of Para ti');
    const review = await pushBoard.ask('routine-daily', 'Review needed?');
    await pushBoard.routine('done', 'daily', 'needs', 'Review needed', undefined);
    assert.equal(pushBoard.card('routine-daily')?.why, 'question');
    await until(async () => requests.length === 4);
    await pushBoard.closeQuestion(review.id, 'resolved');
    await pushBoard.routine('start', 'daily', undefined, undefined, undefined);
    await pushBoard.routine('done', 'daily', 'failed', 'Failed later', undefined);
    await sleep(200); assert.equal(requests.length, 4, 'failed without an open question sends no notice');
    retired = true;
    await pushBoard.patch('customer-003', { need: null });
    await pushBoard.ask('customer-003', 'Ready?');
    await until(async () => requests.length === 5 && store.subscriptions.length === 0);
    const reloaded = new Store(join(dir, 'push-state.json')); await reloaded.load();
    assert.equal(reloaded.subscriptions.length, 0);
  } finally {
    await new Promise<void>(resolve => app.close(() => resolve()));
    await new Promise<void>(resolve => receiver.close(() => resolve()));
    delete process.env.FORJA_PUSH_ALLOW_LOCAL;
  }
});

test('push stays quiet for imported outside asks and silent moved questions; a normal ask still pushes once', async () => {
  process.env.FORJA_PUSH_ALLOW_LOCAL = '1';
  let received = 0;
  const receiver = createFakeServer(async (req, res) => { for await (const _chunk of req) { /* drain */ } received++; res.writeHead(201).end(); });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const receiverPort = (receiver.address() as import('node:net').AddressInfo).port;
  let now = Date.now();
  const outside = join(dir, 'quiet-outside.json'); await writeFile(outside, '[]');
  const list = join(dir, 'quiet-outside.sh'); await writeFile(list, `#!/bin/sh\ncat '${outside}'\n`); await chmod(list, 0o755);
  const store = new Store(join(dir, 'quiet-push-state.json')); await store.load();
  const quietBoard = new BoardService({ ...config, hooks: { ...config.hooks, externalAsks: list }, push: { vapidFile: join(dir, 'vapid.json') } }, store, () => new Date(now));
  await quietBoard.refresh();
  const push = await new PushService(quietBoard).init();
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  await push.subscribe('owner', { endpoint: `http://127.0.0.1:${receiverPort}/push/quiet`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } });
  try {
    // the first refresh after deploy imports every open ask-owner record at once
    await writeFile(outside, JSON.stringify(Array.from({ length: 140 }, (_, i) => ({ id: `quiet-${i}`, session: 'customer-003', label: 'Cliente', text: `Outside ${i}?`, since: new Date(now).toISOString() }))));
    now += 61000; await quietBoard.refresh();
    assert.equal(Object.keys(store.questions).filter(id => id.startsWith('x:quiet-')).length, 140);
    await sleep(300); assert.equal(received, 0, 'imported outside asks do not ring the phone');
    // the one-time move of open asks: a burst of silent questions
    for (let i = 0; i < 40; i++) await quietBoard.ask('customer-003', `Moved ${i}?`, undefined, undefined, undefined, undefined, { silent: true, notifyId: `quiet-notice-${i}` });
    await sleep(300); assert.equal(received, 0, 'silent moved questions do not ring the phone');
    await quietBoard.ask('customer-003', 'A real new question?');
    await until(async () => received === 1);
    await quietBoard.refresh(); await sleep(300);
    assert.equal(received, 1, 'a normal question pushes once');
  } finally {
    push.close();
    await new Promise<void>(resolve => receiver.close(() => resolve()));
    delete process.env.FORJA_PUSH_ALLOW_LOCAL;
  }
});
