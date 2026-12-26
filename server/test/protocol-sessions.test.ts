import { stopPolling } from './stop-polling.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, chmod, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { BoardService } from '../src/cards.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { createHttp } from '../src/http.js';
import { WireAgent, allowsAccountSwitch } from '../src/protocol/wire.js';
import { copyCodexRollout, protocolDir, protocolRequest, protocolStatus, waitProtocolStopped } from '../src/protocol/client.js';
import { startProtocol, subscribeProtocol, wakeProtocol } from '../src/protocol/client.js';
import { createSession } from '../src/sessions.js';
import { tmux } from '../src/tmux.js';
import { parseCodexScreen } from '../src/codex-screen.js';
import { chunkedUpload } from './upload.js';
import { ownTyped } from '../src/conversation-parity.js';
import { transcriptActivity } from '../src/links.js';
import { generateKeyPair, SignJWT } from 'jose';
import WebSocket from 'ws';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const claudeFake = join(root, 'server/test/fixtures/fake-claude-stream.mjs');
const codexFake = join(root, 'server/test/fixtures/fake-codex-appserver.mjs');
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const exec = promisify(execFile);
async function until(check: () => boolean | Promise<boolean>, timeout = 10000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await check()) return; await wait(40); } throw new Error('timed out'); }
let dir: string, config: Config, store: Store, board: BoardService, socket: Awaited<ReturnType<typeof startAgentSocket>>, http: ReturnType<typeof createHttp>, base: string;
const workers: string[] = [];
const streams: (() => Promise<unknown>)[] = [];
async function api(path: string, method = 'GET', value?: unknown) { const response = await fetch(base + path, { method, headers: value ? { 'content-type': 'application/json' } : {}, body: value ? JSON.stringify(value) : undefined }); return { status: response.status, value: await response.json() }; }
async function privateProtocolFiles(id: string) {
  const path = join(dir, 'protocol', id);
  assert.equal((await stat(path)).mode & 0o777, 0o700);
  assert.equal((await stat(join(path, 'control.sock'))).mode & 0o777, 0o600, `${id}/control.sock`);
  for (const name of ['launch.json', 'state.json', 'events.jsonl']) assert.equal((await stat(join(path, name))).mode & 0o777, 0o600, `${id}/${name}`);
}
async function events(card: string) {
  const response = await fetch(base + `/api/events?conversation=${card}&only=conversation`);
  assert.equal(response.status, 200);
  const frames: { kind: string; value: any; at: number }[] = [];
  const reader = response.body!.getReader(); let input = '';
  void (async () => { try { for (;;) { const part = await reader.read(); if (part.done) break; input += Buffer.from(part.value).toString(); while (input.includes('\n\n')) { const index = input.indexOf('\n\n'), raw = input.slice(0, index); input = input.slice(index + 2); const kind = /^event: (.+)$/m.exec(raw)?.[1]; const data = /^data: (.+)$/m.exec(raw)?.[1]; if (kind && data) frames.push({ kind, value: JSON.parse(data), at: Date.now() }); } } } catch { /* closed */ } })();
  const close = () => reader.cancel().catch(() => {}); streams.push(close);
  return { frames, close };
}
before(async () => {
  delete process.env.TMUX; delete process.env.TMUX_PANE;
  process.env.FORJA_ALLOW_NO_AUTH = '1'; process.env.FORJA_PROTOCOL_NO_SYSTEMD = '1'; process.env.FORJA_TMUX_SOCKET = `forja-test-protocol-${process.pid}`;
  process.env.FORJA_TEST_CLI = join(root, 'cli/forja');
  dir = await mkdtemp(join(tmpdir(), 'forja-protocol-test-'));
  const claudeHome = join(dir, 'claude-1'), codexHome = join(dir, 'codex-1');
  await mkdir(join(claudeHome, 'projects'), { recursive: true }); await mkdir(join(codexHome, 'sessions'), { recursive: true });
  await chmod(claudeFake, 0o755); await chmod(codexFake, 0o755);
  const protocolBin = join(dir, 'protocol-bin'), terminalBin = join(dir, 'terminal-bin'); await mkdir(protocolBin); await mkdir(terminalBin);
  await symlink(claudeFake, join(protocolBin, 'fakeclaude')); await symlink(codexFake, join(protocolBin, 'fakecodex'));
  const terminalSource = `#!${process.execPath}\n` + await readFile(join(root, 'server/test/fixtures/fake-switch.mjs'), 'utf8');
  await writeFile(join(terminalBin, 'fakeclaude'), terminalSource, { mode: 0o755 }); await writeFile(join(terminalBin, 'fakecodex'), terminalSource, { mode: 0o755 });
  process.env.PATH = `${protocolBin}:${process.env.PATH}`;
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true }, naming: { enabled: false }, agentSocket: join(dir, 'agent.sock'), sessionCwd: dir,
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], default: true }],
    agents: {
      claude: { label: 'Claude', process: 'fakeclaude', models: ['fake-claude'], homesGlob: claudeHome, homeEnv: 'CLAUDE_CONFIG_DIR', launch: `env FAKE_KIND=claude '${join(terminalBin, 'fakeclaude')}' --model {model}`, resume: `env FAKE_KIND=claude '${join(terminalBin, 'fakeclaude')}' --resume {id} --model {model}`, readyPattern: 'READY' },
      codex: { label: 'Codex', process: 'fakecodex', models: ['fake-codex'], homesGlob: codexHome, homeEnv: 'CODEX_HOME', launch: `env FAKE_KIND=codex '${join(terminalBin, 'fakecodex')}' --model {model}`, resume: `env FAKE_KIND=codex '${join(terminalBin, 'fakecodex')}' --resume {id} --model {model}`, readyPattern: 'READY' },
    } });
  store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store); await board.refresh();
  socket = await startAgentSocket(board); http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
});
after(async () => {
  await Promise.all(streams.map(close => close()));
  if (http) await stopPolling(http, board);
  if (socket) await new Promise<void>(resolve => socket.close(() => resolve()));
  for (const card of workers) await protocolRequest(store, card, { cmd: 'stop' }).catch(() => {});
  await Promise.all(workers.map(card => waitProtocolStopped(store, card).catch(() => {})));
  await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('D02: a second protocol subscriber receives the live user boundary', async () => {
  const card = 'user-peer'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  const first = await events(card), peer = await events(card);
  try {
    assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'Second turn boundary' })).status, 200);
    await until(() => first.frames.some(frame => frame.kind === 'conversation' && frame.value.events?.some((event: any) => event.k === 'text')));
    await until(() => peer.frames.some(frame => frame.kind === 'conversation' && frame.value.events?.some((event: any) => event.k === 'user' && event.text === 'Second turn boundary')), 3000);
  } finally { await first.close(); await peer.close(); }
});

test('a protocol session runs the configured protocolCommand (a credential wrapper), not the bare process name', async () => {
  const card = 'protocol-command-wrapper'; workers.push(card);
  const marker = join(dir, 'wrapper-ran'), wrapper = join(dir, 'claude-wrapper');
  await writeFile(wrapper, `#!/bin/sh\necho ran > '${marker}'\nexec fakeclaude "$@"\n`, { mode: 0o755 });
  assert.throws(() => validate({ ...config, agents: { ...config.agents, claude: { ...config.agents.claude, protocolCommand: 'relative/wrapper' } } }), /Invalid protocolCommand/);
  config.agents.claude.protocolCommand = wrapper;
  try {
    assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
    await until(async () => (await protocolStatus(store, card))?.state === 'idle');
    assert.equal((await readFile(marker, 'utf8')).trim(), 'ran');
  } finally { delete config.agents.claude.protocolCommand; }
});

test('Codex protocol streams assistant messages without inventing tool steps', async () => {
  const card = 'codex-message-shape'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  const stream = await events(card);
  try {
    assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'A plain answer' })).status, 200);
    await until(() => stream.frames.some(frame => frame.kind === 'conversation' && frame.value.events?.some((event: any) => event.k === 'text' && event.md?.includes('20'))));
    const invented = stream.frames.flatMap(frame => frame.kind === 'conversation' ? frame.value.events || [] : []).filter((event: any) => event.k === 'tool' && /^(?:userMessage|agentMessage|reasoning)$/i.test(event.name || ''));
    assert.deepEqual(invented, []);
  } finally { await stream.close(); }
});

for (const kind of ['claude', 'codex'] as const) test(`ten points: ${kind} protocol turn, background task and completion are distinct`, async () => {
  const card = `ten-${kind}`; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: kind, model: `fake-${kind}`, account: `${kind}-1`, task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  await board.refresh(); assert.equal(board.card(card)?.activity.state, 'none');
  const stream = kind === 'codex' ? await events(card) : null;
  const releaseDir = join(dir, `${kind}-1`, 'native'); await mkdir(releaseDir, { recursive: true });
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'background gated' })).status, 200);
  await until(async () => { await board.refresh(); return board.card(card)?.activity.state === 'turn'; });
  await writeFile(join(releaseDir, `${card}-turn-release`), 'release');
  await until(async () => { await board.refresh(); return board.card(card)?.activity.state === (kind === 'codex' ? 'agents' : 'command'); });
  assert.equal(board.card(card)?.activity.job?.label, 'Review live background job');
  if (kind === 'codex') {
    const preflight = await api(`/api/cards/${card}/switch/preflight?to=claude&model=fake-claude`);
    assert.equal(preflight.value.jobs.find((job: any) => job.kind === 'agent')?.survives, false);
  }
  await writeFile(join(releaseDir, `${card}-task-release`), 'release');
  await until(async () => { await board.refresh(); return board.card(card)?.activity.state === 'none'; }, 10000);
  if (stream) {
    const agentEvents = () => stream.frames.filter(frame => frame.kind === 'conversation').flatMap(frame => frame.value.events || []).filter((event: any) => event.k === 'agent' && event.id === 'bg-codex-live');
    await until(() => agentEvents().some((event: any) => event.status === 'done'));
    assert.deepEqual(agentEvents().map((event: any) => event.status), ['running', 'done']);
    await stream.close();
  }
});

test('ten points: a protocol shell stop ends only its verified task', async () => {
  const card = 'ten-stop'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'background stop' })).status, 200);
  await until(async () => { await board.refresh(); return board.card(card)?.activity.state === 'command'; });
  const preflight = await api(`/api/cards/${card}/switch/preflight?to=codex&model=fake-codex`);
  assert.equal(preflight.value.jobs.find((job: any) => job.kind === 'shell')?.survives, true, 'an isolated background shell outlives the parent agent');
  const stopped = await api(`/api/cards/${card}/conversation/tasks/bg-claude-live/stop`, 'POST', {});
  assert.deepEqual([stopped.status, stopped.value.status], [200, 'stopped']);
  assert.equal((await api(`/api/cards/${card}/conversation/tasks/bg-claude-live/stop`, 'POST', {})).status, 409);
});

test('Codex native command keeps a finished turn waiting and has a working stop route', async () => {
  const card = 'native-command'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'native shell' })).status, 200);
  await until(async () => { await board.refresh(); return board.card(card)?.activity.state === 'background'; });
  const listing = await api(`/api/cards/${card}/conversation/tasks`);
  assert.deepEqual([listing.value.running, listing.value.tasks[0].id, listing.value.tasks[0].kind], [1, 'exec-native-live', 'shell']);
  assert.equal((await api(`/api/cards/${card}/conversation/tasks/exec-native-live/stop`, 'POST', {})).status, 200);
  await until(async () => { await board.refresh(); return board.card(card)?.activity.state === 'none'; });
});

test('nudge sends an ordinary owner message and increments the health counter once', async () => {
  const card = 'nudge-case'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  const old = new Date(Date.now() - 49 * 3600000).toISOString();
  await store.set({ ...store.cards[card], pending: [{ noteId: 'nudge-note', title: 'Follow up', by: 'owner', at: old }], closedAt: old });
  await board.refresh(); assert.equal(board.card(card)?.stuck?.code, 'closed');
  const before = (await api('/api/health')).value.stuck.today.nudges;
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'Do not deliver', nudge: 'unknown' })).status, 400);
  const sentAt = Date.now();
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'Please check the result', nudge: 'closed' })).status, 200);
  assert.equal((await api('/api/health')).value.stuck.today.nudges, before + 1);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  await until(async () => { await board.refresh(); return Date.parse(store.cards[card].lastTurnAt || '') >= sentAt; });
  assert.ok(Date.parse(store.cards[card].lastTurnAt || '') >= sentAt, 'completed short turns are reaction evidence between refreshes');
  const page = await api(`/api/cards/${card}/conversation`);
  assert.equal(page.value.events.filter((event: any) => event.k === 'user' && event.text === 'Please check the result').length, 1);
  assert.equal(page.value.events.filter((event: any) => event.k === 'user' && event.text === 'Do not deliver').length, 0);
});

test('D03: protocol Registro sends initial and live log bytes for xterm', async () => {
  const card = 'readable-log'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'context', transport: 'protocol' })).status, 201);
  const log = new WebSocket(`${base.replace('http', 'ws')}/ws/term?card=${card}`, { headers: { Origin: base } });
  const frames: { data: string; binary: boolean }[] = [];
  log.on('message', (data, binary) => frames.push({ data: data.toString(), binary }));
  try {
    await new Promise<void>(resolve => log.once('open', resolve));
    await until(() => frames.some(frame => frame.data.includes('> context')));
    assert.ok(frames.some(frame => frame.binary && frame.data.includes('> context')));
    assert.ok(frames.some(frame => frame.data.includes('[state]')));
    const priorStates = frames.filter(frame => frame.data.includes('[state]')).length;
    assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'Log live turn' })).status, 200);
    await until(() => frames.some(frame => frame.data.includes('> Log live turn')));
    await until(() => frames.filter(frame => frame.data.includes('[state]')).length > priorStates);
    // the log bytes are binary; the only text frames are the size frames a terminal screen sizes itself by
    assert.ok(frames.every(frame => frame.binary || JSON.parse(frame.data).type === 'size'));
  } finally { log.close(); }
});

test('a starting thread answers its newest conversation page with 200 pending, never 409', async () => {
  const source = 'pending-source'; workers.push(source);
  assert.equal((await api('/api/sessions', 'POST', { name: source, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  const card = 'pending-start';
  // the same thread while its worker runs but before its agent reported a native session: nothing bound to read yet
  await store.set({ ...store.cards[source], id: card, session: card, resumeId: undefined, sessionId: undefined, segments: undefined } as typeof store.cards[string]);
  await mkdir(protocolDir(store, card), { recursive: true, mode: 0o700 });
  await writeFile(join(protocolDir(store, card), 'state.json'), JSON.stringify({ seq: 0, state: 'busy', model: 'fake-claude', lastSaid: '', partials: {} }));
  await board.refresh();
  assert.equal(board.card(card)?.conversation, false);
  const page = await api(`/api/cards/${card}/conversation?limit=20`);
  assert.equal(page.status, 200);
  assert.deepEqual(page.value, { events: [], before: null, after: null, live: null, pending: true });
  // a protocol thread that ended before its agent reported one has nothing on its way: still 409
  await writeFile(join(protocolDir(store, card), 'state.json'), JSON.stringify({ seq: 0, state: 'gone', model: 'fake-claude', lastSaid: '', partials: {} }));
  await board.refresh();
  assert.equal((await api(`/api/cards/${card}/conversation?limit=20`)).status, 409);
  await rm(protocolDir(store, card), { recursive: true, force: true });
  await store.delete(card);
});

test('a protocol thread opens its terminal without a board pass; an unknown id still asks for one', async () => {
  const card = 'readable-log-now'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(() => board.card(card)?.transport === 'protocol');
  const original = board.refresh;
  let passes = 0;
  board.refresh = async () => { passes++; return original.call(board); };
  const open = (id: string) => new WebSocket(`${base.replace('http', 'ws')}/ws/term?card=${id}`, { headers: { Origin: base } });
  const log = open(card);
  try {
    const [first, binary] = await once(log, 'message');
    assert.equal(binary, false); assert.equal(JSON.parse(first.toString()).type, 'size');
    assert.equal(passes, 0);
    const unknown = open('nobody-here');
    await once(unknown, 'error');
    assert.equal(passes, 1);
  } finally { board.refresh = original; log.close(); }
});

test('D03b: a protocol thread terminal answers with a size first and after every resize, like a tmux one', async () => {
  const card = 'readable-log-size'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'context', transport: 'protocol' })).status, 201);
  const open = (query: string) => { const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/term?card=${card}${query}`, { headers: { Origin: base } }); const frames: { data: string; binary: boolean }[] = []; ws.on('message', (data, binary) => frames.push({ data: data.toString(), binary })); return { ws, frames }; };
  const sizes = (frames: { data: string; binary: boolean }[]) => frames.filter(frame => !frame.binary).map(frame => JSON.parse(frame.data)).filter(frame => frame.type === 'size').map(frame => `${frame.cols}x${frame.rows}`);
  const plain = open('');
  const fit = open('&fit=1&cols=132&rows=41');
  try {
    await Promise.all([plain, fit].map(item => new Promise<void>(resolve => item.ws.once('open', resolve))));
    await until(() => sizes(plain.frames).length > 0 && sizes(fit.frames).length > 0);
    assert.equal(plain.frames[0].binary, false, 'the size comes before the log');
    assert.deepEqual(sizes(plain.frames), ['80x24']);
    assert.deepEqual(sizes(fit.frames), ['132x41']);
    fit.ws.send(JSON.stringify({ type: 'resize', cols: 101, rows: 33 }));
    await until(() => sizes(fit.frames).includes('101x33'));
    fit.ws.send(JSON.stringify({ type: 'resize', cols: 9999, rows: 1 }));
    await until(() => sizes(fit.frames).includes('300x5'));
    await until(() => fit.frames.some(frame => frame.binary && frame.data.includes('> context')));
  } finally { plain.ws.close(); fit.ws.close(); }
});

for (const kind of ['claude', 'codex'] as const) test(`D04: ${kind} protocol status and SSE expose the worker queue through a reload`, async () => {
  const card = `queued-${kind}`; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: kind, model: `fake-${kind}`, account: `${kind}-1`, task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'long answer' })).status, 200);
  await until(async () => (await protocolStatus(store, card))?.state === 'busy');
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'First queued' })).value.queued, true);
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'Second queued' })).value.queued, true);
  const status = await api(`/api/cards/${card}/conversation/status`);
  assert.deepEqual(status.value.queued, ['First queued', 'Second queued']);
  assert.equal(status.value.queuedCount, 2);
  assert.deepEqual((await api(`/api/cards/${card}/conversation/status`)).value.queued, status.value.queued);
  const stream = await events(card);
  try {
    await until(() => stream.frames.some(frame => frame.kind === 'conversation-status'));
    assert.deepEqual(stream.frames.find(frame => frame.kind === 'conversation-status')!.value.queued, status.value.queued);
    await until(async () => (await api(`/api/cards/${card}/conversation/status`)).value.queued?.length === 0, 10000);
    await until(() => stream.frames.some(frame => frame.kind === 'conversation-status' && frame.value.queued?.length === 0));
  } finally { await stream.close(); }
});

test('D05: accepted protocol control acknowledges the worker', async () => {
  const card = 'control-ack'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  const result = await api(`/api/cards/${card}/conversation/control`, 'POST', { op: 'effort', value: 'low' });
  assert.equal(result.status, 200); assert.equal(result.value.accepted, true);
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'Use the new effort' })).status, 200);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  const nativePath = (await protocolStatus(store, card))?.nativePath;
  assert.ok(nativePath);
  const turns = (await readFile(nativePath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(turns.filter(row => row.type === 'turn_context').at(-1)?.payload?.effort, 'low');
});

test('D06: protocol stream settles a native output file without another worker event', async () => {
  const card = 'output-poll'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  const output = join(dir, 'native', 'tasks', 'bgtask.output'); await mkdir(join(dir, 'native', 'tasks'), { recursive: true });
  const at = new Date().toISOString(), id = 'toolu_bg';
  const rows = [
    { seq: 200, at, type: 'item', phase: 'detail', item: { id, type: 'tool_use', name: 'Bash', input: { command: 'sleep 2; printf OK', run_in_background: true } } },
    { seq: 201, at, type: 'task-result', content: [{ tool_use_id: id, type: 'tool_result', content: `Command running in background with ID: bgtask. Output is being written to: ${output}. You will be notified when it completes.` }] },
  ];
  await appendFile(join(dir, 'protocol', card, 'events.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const stream = await events(card);
  try {
    await until(() => stream.frames.some(frame => frame.kind === 'conversation-tasks' && frame.value.running === 1));
    await writeFile(output, 'OK\n[exited with code 0]\n');
    await until(() => stream.frames.some(frame => frame.kind === 'conversation-tasks' && frame.value.running === 0 && frame.value.tasks?.[0]?.status === 'done'), 6000);
  } finally { await stream.close(); }
});

test('N01: a Forge board question on either protocol agent answers through the board once', async () => {
  for (const kind of ['claude', 'codex'] as const) {
    const card = `board-ask-${kind}`; workers.push(card);
    assert.equal((await api('/api/sessions', 'POST', { name: card, agent: kind, model: `fake-${kind}`, account: `${kind}-1`, task: 'context', transport: 'protocol' })).status, 201);
    await until(async () => (await protocolStatus(store, card))?.state === 'idle');
    const question = await board.ask(card, `Continue ${kind}?`, 'Yes', 'The run is ready');
    const answer = await api(`/api/cards/${card}/answer`, 'POST', { questionId: question.id, text: 'Yes', affirm: true });
    assert.equal(answer.status, 200, JSON.stringify(answer.value));
    await until(() => !!store.questions[question.id]?.closedAt, 10000);
    await until(async () => (await api(`/api/cards/${card}/conversation`)).value.events?.some((event: any) => event.k === 'user' && event.text?.includes(`[OWNER] Sobre «Continue ${kind}?»: Yes`)), 10000);
    const page = (await api(`/api/cards/${card}/conversation`)).value;
    assert.equal(page.events.filter((event: any) => event.k === 'user' && event.text?.includes(`[OWNER] Sobre «Continue ${kind}?»: Yes`)).length, 1);
    assert.equal(store.answers.filter(item => item.questionId === question.id).length, 1);
  }
});

test('N06: Claude background shell detail uses the native output once while live', async () => {
  const card = 'shell-live-output'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  const output = join(dir, 'native-shell', 'tasks', 'shell123.output'); await mkdir(join(dir, 'native-shell', 'tasks'), { recursive: true });
  await writeFile(output, 'BGOK\n[exited with code 0]\n');
  const at = new Date().toISOString(), id = 'toolu_shell123';
  const rows = [
    { seq: 300, at, type: 'item', phase: 'detail', item: { id, type: 'tool_use', name: 'Bash', input: { command: 'sleep 2; printf BGOK', run_in_background: true } } },
    { seq: 301, at, type: 'task-result', parentToolUseId: id, content: [{ tool_use_id: id, type: 'tool_result', content: `Command running in background with ID: shell123. Output is being written to: ${output}. You will be notified when it completes.` }], result: { backgroundTaskId: 'shell123' } },
    { seq: 302, at, type: 'task-notification', taskId: 'shell123', status: 'completed', text: 'BGOK' },
  ];
  await appendFile(join(dir, 'protocol', card, 'events.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const detail = await api(`/api/cards/${card}/conversation/tasks/${id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.value.chunk, 'BGOK');
  assert.equal(detail.value.result, undefined);
  assert.equal(detail.value.chunk.includes(output), false);
});

test('N09: Codex terminal composer, board message and owner answer replace old drafts', async () => {
  const card = 'codex-draft';
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'context', transport: 'terminal' })).status, 201);
  await until(() => !!board.pane(card) && board.card(card)?.agentState === 'idle');
  const pane = board.pane(card)!;
  await tmux(config, ['send-keys', '-t', pane.id, '-l', 'OLD-DRAFT']);
  await wait(100);
  const sent = await api(`/api/cards/${card}/send`, 'POST', { text: 'Reply NEW', requireComposer: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.value));
  await until(async () => (await api(`/api/cards/${card}/conversation`)).value.events?.some((event: any) => event.k === 'user' && event.text === 'Reply NEW'));
  const page = (await api(`/api/cards/${card}/conversation`)).value;
  assert.equal(page.events.filter((event: any) => event.k === 'user' && event.text === 'Reply NEW').length, 1);
  assert.equal(page.events.some((event: any) => event.k === 'user' && event.text?.includes('OLD-DRAFT')), false);
  await tmux(config, ['send-keys', '-t', pane.id, '-l', 'BOARD-DRAFT']);
  await wait(100);
  assert.ok((await board.message(card, 'Board note')).thread.some(item => item.from === 'owner' && item.text === 'Board note'));
  await until(async () => (await api(`/api/cards/${card}/conversation`)).value.events?.some((event: any) => event.k === 'user' && event.text === '[OWNER] Board note'));
  const question = await board.ask(card, 'Proceed?', 'Yes');
  await tmux(config, ['send-keys', '-t', pane.id, '-l', 'ANSWER-DRAFT']);
  await wait(100);
  assert.equal((await api(`/api/cards/${card}/answer`, 'POST', { questionId: question.id, text: 'Yes' })).status, 200);
  await until(() => !!store.questions[question.id]?.closedAt);
  const answered = (await api(`/api/cards/${card}/conversation`)).value.events;
  assert.equal(answered.filter((event: any) => event.k === 'user' && event.text === '[OWNER] Sobre «Proceed?»: Yes').length, 1);
  assert.equal(answered.some((event: any) => event.k === 'user' && /(?:BOARD|ANSWER)-DRAFT/.test(event.text || '')), false);
});

// A new chat's first message with its files (docs/ref-api.md §6, "Files for a session not started yet"): uploaded before
// the session exists, the first message carries them exactly as a thread's composer sends them.
async function newUpload(name: string, data: Buffer) {
  const started = await api('/api/uploads', 'POST', { name, size: data.length });
  assert.equal(started.status, 201, JSON.stringify(started.value));
  const put = await fetch(`${base}/api/uploads/${started.value.uploadId}?offset=0`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(data) });
  assert.equal(put.status, 200);
  const finished = await api(`/api/uploads/${started.value.uploadId}/finish`, 'POST', {});
  assert.equal(finished.status, 200, JSON.stringify(finished.value));
  return finished.value as { path: string; uploadId: string };
}
/** The user messages a terminal fake recorded in its native transcript that mention `needle` (an upload's path). */
async function agentInput(home: string, needle: string) {
  const { stdout } = await exec('grep', ['-rlF', needle, home]).catch(() => ({ stdout: '' }));
  const texts: string[] = [];
  for (const file of stdout.split('\n').filter(Boolean)) for (const line of (await readFile(file, 'utf8')).split('\n')) {
    if (!line.includes(needle)) continue;
    const row = JSON.parse(line);
    texts.push(row.type === 'user' ? row.message.content : row.payload.item.content[0].text);
  }
  return texts;
}
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=', 'base64');
for (const kind of ['claude', 'codex'] as const) for (const transport of ['terminal', 'protocol'] as const) test(`new session (${kind}, ${transport}): the first message carries the files attached before it started, in order, once`, async () => {
  const card = `first-files-${kind}-${transport}`;
  if (transport === 'protocol') workers.push(card);
  const home = join(dir, `${kind}-1`);
  await rm(join(home, 'image-received.json'), { force: true }); await rm(join(home, 'file-received.json'), { force: true });
  const image = await newUpload('foto.png', PIXEL), doc = await newUpload('informe de octubre.pdf', Buffer.from('%PDF-1.4 first'));
  assert.match(doc.path, /-informe-de-octubre\.pdf$/);
  const made = await api('/api/sessions', 'POST', { name: card, agent: kind, model: `fake-${kind}`, account: `${kind}-1`, task: 'Revisa estos archivos', transport, uploadIds: [image.uploadId, doc.uploadId] });
  assert.equal(made.status, 201, JSON.stringify(made.value));
  if (transport === 'terminal') {
    // exactly as a thread's composer sends the same files: the same user message as one /send with their upload ids
    const users = async () => (await api(`/api/cards/${card}/conversation`)).value.events?.filter((event: any) => event.k === 'user') || [];
    await until(async () => (await users()).length === 1, 15000);
    await until(() => board.card(card)?.agentState === 'idle');
    const ids: string[] = [];
    for (const [name, data] of [['foto.png', PIXEL], ['informe de octubre.pdf', Buffer.from('%PDF-1.4 first')]] as const) ids.push((await chunkedUpload(base, card, name, data, { composeOnly: true })).data.uploadId);
    assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'Revisa estos archivos', uploadIds: ids, requireComposer: true })).status, 200);
    await until(async () => (await users()).length === 2, 15000);
    const [first, thread] = (await users()).map(({ id: _id, at: _at, ...event }: any) => event);
    assert.deepEqual([first.k, first.text], [thread.k, thread.text], 'the first message is what a thread sends');
    for (const event of [first, thread]) {
      assert.deepEqual(event.attachments.map((item: any) => [item.kind, item.name.replace(/^[0-9a-f-]{36}-/, ''), item.available]), [['image', 'foto.png', true], ['file', 'informe-de-octubre.pdf', true]]);
      assert.deepEqual(Buffer.from(await (await fetch(base + event.attachments[0].url)).arrayBuffer()), PIXEL);
      assert.deepEqual(Buffer.from(await (await fetch(base + event.attachments[1].url)).arrayBuffer()), Buffer.from('%PDF-1.4 first'));
    }
    // and the agent got the paths in order before the text, in its first message
    const raw = await agentInput(home, image.path);
    assert.ok(raw.length >= 1 && raw[0].indexOf(image.path) === 0 && raw[0].indexOf(doc.path) > image.path.length && raw[0].endsWith('Revisa estos archivos'), JSON.stringify(raw));
  } else {
    // the worker's own attachment form: the image as an image, the document as its path
    await until(async () => (await protocolStatus(store, card))?.state === 'idle');
    const images = JSON.parse(await readFile(join(home, 'image-received.json'), 'utf8'));
    assert.ok(kind === 'claude' ? images.some((part: any) => part.type === 'image' && part.media_type === 'image/png' && part.bytes > 0) : images.some((part: any) => part.type === 'localImage' && part.path === image.path), JSON.stringify(images));
    const files = JSON.parse(await readFile(join(home, 'file-received.json'), 'utf8'));
    assert.ok(files.some((part: any) => part.type === 'text' && part.text === `Attached file: ${doc.path}`), JSON.stringify(files));
  }
  // an id goes with one start only
  const again = await api('/api/sessions', 'POST', { name: `${card}-again`, agent: kind, model: `fake-${kind}`, account: `${kind}-1`, task: 'otra', transport, uploadIds: [image.uploadId] });
  assert.equal(again.status, 409, JSON.stringify(again.value));
  assert.ok(!board.card(`${card}-again`));
});

test('new session: files with no text start it, and unknown or malformed upload ids are refused before anything opens', async () => {
  const image = await newUpload('solo.png', PIXEL);
  const made = await api('/api/sessions', 'POST', { name: 'first-files-only', agent: 'codex', model: 'fake-codex', account: 'codex-1', task: '', transport: 'terminal', uploadIds: [image.uploadId] });
  assert.equal(made.status, 201, JSON.stringify(made.value));
  await until(async () => (await agentInput(join(dir, 'codex-1'), image.path)).length === 1, 15000);
  assert.deepEqual(await agentInput(join(dir, 'codex-1'), image.path), [image.path], 'only the file, once');
  for (const uploadIds of [['nope'], 'nope', [image.uploadId, image.uploadId], Array.from({ length: 21 }, (_, i) => `x${i}`)]) {
    const refused = await api('/api/sessions', 'POST', { name: 'first-files-refused', agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'x', transport: 'terminal', uploadIds });
    assert.ok(refused.status === 400 || refused.status === 409, `${JSON.stringify(uploadIds).slice(0, 40)}: ${refused.status}`);
  }
  assert.ok(!board.card('first-files-refused'));
  assert.equal(await tmux(config, ['has-session', '-t', '=first-files-refused']).then(() => true, () => false), false, 'no pane opened');
  // a cancelled upload is gone; an unfinished one cannot start a session
  const started = await api('/api/uploads', 'POST', { name: 'medio.bin', size: 10 });
  assert.equal((await api('/api/sessions', 'POST', { name: 'first-files-refused', agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'x', transport: 'terminal', uploadIds: [started.value.uploadId] })).status, 409);
  assert.equal((await fetch(`${base}/api/uploads/${started.value.uploadId}`, { method: 'DELETE', headers: { 'content-type': 'application/json' } })).status, 204);
  assert.equal((await fetch(`${base}/api/uploads/${started.value.uploadId}?offset=0`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(10) })).status, 404);
});

test('new session: an upload is bound to the identity that sent it', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const secured = { ...config, auth: { mode: 'cloudflare-access' as const, teamDomain: 'test.invalid', audience: 'test-audience', allowServiceTokens: ['svc-one', 'svc-two'] } };
  const secureBoard = new BoardService(secured, store); await secureBoard.refresh();
  const secureHttp = createHttp(secureBoard, async () => publicKey);
  await new Promise<void>(resolve => secureHttp.listen(0, '127.0.0.1', resolve));
  const secureBase = `http://127.0.0.1:${(secureHttp.address() as import('node:net').AddressInfo).port}`;
  const token = (name: string) => new SignJWT({ common_name: name }).setProtectedHeader({ alg: 'RS256' }).setIssuer('https://test.invalid').setAudience('test-audience').setIssuedAt().setExpirationTime('1h').sign(privateKey);
  const [one, two] = [await token('svc-one'), await token('svc-two')];
  try {
    const call = (who: string, path: string, method: string, value?: unknown, raw?: Buffer) => fetch(secureBase + path, { method, headers: { 'cf-access-jwt-assertion': who, 'content-type': raw ? 'application/octet-stream' : 'application/json' }, body: raw ? new Uint8Array(raw) : value ? JSON.stringify(value) : undefined });
    const started = await (await call(one, '/api/uploads', 'POST', { name: 'mio.png', size: PIXEL.length })).json();
    assert.equal((await call(two, `/api/uploads/${started.uploadId}?offset=0`, 'PUT', undefined, PIXEL)).status, 404, 'another identity cannot write it');
    assert.equal((await call(one, `/api/uploads/${started.uploadId}?offset=0`, 'PUT', undefined, PIXEL)).status, 200);
    assert.equal((await call(two, `/api/uploads/${started.uploadId}/finish`, 'POST', {})).status, 404, 'nor finish it');
    assert.equal((await call(one, `/api/uploads/${started.uploadId}/finish`, 'POST', {})).status, 200);
    const other = await call(two, '/api/sessions', 'POST', { name: 'first-files-stolen', agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'x', transport: 'terminal', uploadIds: [started.uploadId] });
    assert.equal(other.status, 409, 'nor start a session with it');
    assert.ok(!secureBoard.card('first-files-stolen'));
  } finally { await stopPolling(secureHttp, secureBoard); }
});

test('N09: real Codex layout distinguishes composer draft, dim placeholder and startup choice', async () => {
  const fixture = (name: string) => readFile(join(root, 'server/test/fixtures/codex-screens', name), 'utf8');
  assert.equal(parseCodexScreen(await fixture('draft.txt')).draft, 'OLD-DRAFT');
  assert.equal(parseCodexScreen(await fixture('placeholder.txt')).draft, '');
  assert.equal(parseCodexScreen(await fixture('startup.txt')).screen.kind, 'unknown');
  assert.equal(parseCodexScreen(await fixture('approval.txt')).screen.kind, 'unknown');
  // a real Codex session: a paste over 1,000 characters shows as one token in the box, and it is Forge's own text
  const token = parseCodexScreen(await fixture('paste-token.txt'));
  assert.deepEqual([token.screen.kind, token.draft], ['composer', '[Pasted Content 1760 chars]']);
  assert.equal(ownTyped(token.draft!, 'Texto largo de prueba '.repeat(80)), true);
  assert.equal(ownTyped(parseCodexScreen(await fixture('wrapped.txt')).draft || '', 'Run this exact command once: FORJA_AGENT_SOCKET=/tmp/scratch/forge-build/run/state/agent.sock node /repo/cli/forge ask --recommendation Yes --context Test "Proceed with terminal?". Then reply ASKED.'), true);
});

test('N02: a terminal send across an unnoticed exit is delivered once or fails visibly', async () => {
  const card = 'codex-exit-race';
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'context', transport: 'terminal' })).status, 201);
  await until(() => !!board.pane(card) && board.card(card)?.agentState === 'idle');
  const pane = board.pane(card)!, source = board.conversationSource(card)!;
  // This fixture respawns the same pane after the agent exits, even with a stock tmux config.
  await tmux(config, ['set-window-option', '-t', pane.id, 'remain-on-exit', 'on']);
  // End the exact fake process immediately; a terminal command can wait behind a busy event loop.
  if (source.pid == null) throw new Error('fake terminal PID missing');
  process.kill(source.pid, 'SIGKILL');
  await until(async () => {
    const status = await readFile(`/proc/${source.pid}/status`, 'utf8').catch(() => null);
    return status === null || /^State:\s+[ZX]/m.test(status);
  }, 3000);
  await tmux(config, ['respawn-pane', '-k', '-t', pane.id, 'bash --noprofile --norc']);
  // The board snapshot can still name the exited process, just like the real browser's stale idle state.
  const sent = await api(`/api/cards/${card}/send`, 'POST', { text: 'Reply WAKEONCE', requireComposer: true });
  if (sent.status === 200) {
    await until(async () => (await api(`/api/cards/${card}/conversation`)).value.events?.some((event: any) => event.k === 'user' && event.text === 'Reply WAKEONCE'), 10000);
    const page = (await api(`/api/cards/${card}/conversation`)).value;
    assert.equal(page.events.filter((event: any) => event.k === 'user' && event.text === 'Reply WAKEONCE').length, 1);
  } else assert.ok(sent.status >= 400, JSON.stringify(sent.value));
});

for (const kind of ['claude', 'codex'] as const) test(`${kind}: opt-in protocol streams, controls, resumes, and leaves terminal cards alone`, async () => {
  const card = `proto-${kind}`; workers.push(card);
  const created = await api('/api/sessions', 'POST', { name: card, agent: kind, model: `fake-${kind}`, account: `${kind}-1`, task: 'context', transport: 'protocol' });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  assert.equal(created.value.transport, 'protocol');
  assert.equal(board.card(card)?.session, card);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  const stream = await events(card);
  const sentAt = Date.now();
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'Count 1 to 20' })).status, 200);
  await until(() => stream.frames.some(item => item.kind === 'conversation-delta'));
  await until(() => stream.frames.some(item => item.kind === 'conversation' && item.value.events?.some((event: any) => event.k === 'text' && event.md?.includes('20'))));
  const deltas = stream.frames.filter(item => item.kind === 'conversation-delta');
  assert.ok(deltas.length >= 2, `got ${deltas.length} coalesced frames`);
  assert.equal(stream.frames.filter(item => item.kind === 'conversation' && item.value.events?.some((event: any) => event.id === deltas[0].value.eventId && event.k === 'text')).length, 1);
  assert.ok(deltas[0].at - sentAt < 3000);
  assert.ok(deltas.every((item, index) => index === 0 || item.value.seq > deltas[index - 1].value.seq));
  const middle = await events(card);
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'long answer' })).status, 200);
  await until(() => stream.frames.filter(item => item.kind === 'conversation-delta').length > deltas.length);
  const mid = await events(card);
  await until(() => mid.frames.some(item => item.kind === 'conversation-delta'));
  assert.equal((await api(`/api/cards/${card}/conversation/control`, 'POST', { op: 'interrupt' })).status, 200);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  await middle.close(); await mid.close();
  const modelChange = await api(`/api/cards/${card}/conversation/control`, 'POST', { op: 'model', value: `fake-${kind}` });
  assert.equal(modelChange.status, 200, JSON.stringify(modelChange.value));
  const approvalSend = await api(`/api/cards/${card}/send`, 'POST', { text: 'approve' });
  assert.equal(approvalSend.status, 200, JSON.stringify(approvalSend.value));
  await until(() => stream.frames.some(item => item.kind === 'conversation' && item.value.events?.some((event: any) => event.k === 'tool' && event.name === 'Permission' && event.status === 'running')));
  assert.equal((await api(`/api/cards/${card}/conversation/control`, 'POST', { op: 'permission', requestId: kind === 'claude' ? 'approval-1' : '101', value: 'yes' })).status, 200);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'question' })).status, 200);
  await until(() => stream.frames.some(item => item.kind === 'conversation' && item.value.events?.some((event: any) => event.k === 'question')));
  assert.equal((await api(`/api/cards/${card}/answer`, 'POST', { questionId: kind === 'claude' ? 'question-1' : '102', text: 'A' })).status, 200);
  await until(async () => (await protocolStatus(store, card))?.lastSaid === 'Answer received.');
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  if (kind === 'claude') {
    assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'question' })).status, 200);
    await until(async () => (await protocolStatus(store, card))?.state === 'waiting');
    assert.equal((await api(`/api/cards/${card}/conversation/control`, 'POST', { op: 'answer', value: '0' })).status, 200);
    await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  }
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'whoami' })).status, 200);
  await until(async () => (await protocolStatus(store, card))?.lastSaid === card);
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'crash' })).status, 200);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  assert.ok((await readFile(join(dir, 'protocol', card, 'events.jsonl'), 'utf8')).includes('reconciled'));
  const before = (await protocolStatus(store, card))!.nativeId;
  assert.equal((await api(`/api/cards/${card}/sleep`, 'POST', {})).status, 200);
  await until(async () => (await protocolStatus(store, card))?.stopped === true);
  assert.equal((await protocolStatus(store, card))?.state, 'gone');
  assert.equal(board.card(card)?.canWake, true);
  // A board pass held until the wake answers (20 s ceiling): a wake that waited for it could not answer first.
  const rebuild = (board as any).rebuild.bind(board);
  let release!: () => void;
  const held = new Promise(resolve => { release = () => resolve(board.state); });
  (board as any).rebuild = () => held;
  const slow = board.refresh();
  const ceiling = setTimeout(() => release(), 20000);
  const wake = api(`/api/cards/${card}/wake`, 'POST', {});
  try { assert.equal(await Promise.race([wake.then(() => 'wake'), held.then(() => 'board pass')]), 'wake'); }
  finally { clearTimeout(ceiling); (board as any).rebuild = rebuild; release(); await slow; }
  assert.equal((await wake).status, 200);
  assert.equal((await protocolStatus(store, card))?.nativeId, before);
  await privateProtocolFiles(card);
  assert.equal((await api(`/api/cards/${card}/send`, 'POST', { text: 'context' })).status, 200);
  await until(async () => (await protocolStatus(store, card))?.lastSaid === 'Context kept.');
  const page = await api(`/api/cards/${card}/conversation`);
  assert.equal(page.status, 200); assert.ok(page.value.events.some((event: any) => event.k === 'user'));
  assert.equal(board.card(card)?.transport, 'protocol');
  await stream.close();
});

test('protocol handoff changes agents and transport while preserving the card and transcript segments', async () => {
  const id = 'proto-claude';
  const first = await api(`/api/cards/${id}/harness`, 'POST', { agent: 'codex', model: 'fake-codex', transport: 'protocol' });
  assert.equal(first.status, 200, JSON.stringify(first.value));
  assert.equal(first.value.agent, 'codex'); assert.equal(first.value.transport, 'protocol');
  assert.equal(first.value.segments?.length, 1, JSON.stringify(first.value));
  await privateProtocolFiles(id);
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  const second = await api(`/api/cards/${id}/harness`, 'POST', { agent: 'claude', model: 'fake-claude', transport: 'terminal' });
  assert.equal(second.status, 200, JSON.stringify(second.value));
  assert.equal(second.value.transport, 'terminal'); assert.ok(board.pane(id));
  const third = await api(`/api/cards/${id}/harness`, 'POST', { agent: 'codex', model: 'fake-codex', transport: 'protocol' });
  assert.equal(third.status, 200, JSON.stringify(third.value));
  assert.equal(third.value.transport, 'protocol'); assert.equal(third.value.segments.length, 3);
  assert.equal(board.pane(id), undefined);
  await privateProtocolFiles(id);
  store.cards[id].agent = 'claude'; await store.save();
  await board.refresh();
  assert.equal(board.card(id)?.agent, 'codex');
  assert.equal(store.cards[id].agent, 'codex');
});

for (const from of ['claude', 'codex'] as const) for (const transport of ['protocol', 'terminal'] as const) test(`asleep ${from} protocol switches to ${transport} and wakes the other agent`, async () => {
  const to = from === 'claude' ? 'codex' : 'claude';
  const id = `sleep-switch-${from}-${transport}`; workers.push(id);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: from, model: `fake-${from}`, account: `${from}-1`, task: 'Original owner request', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  const nativeId = board.store.cards[id].resumeId;
  assert.equal((await api(`/api/cards/${id}/sleep`, 'POST', {})).status, 200);
  const preflight = await api(`/api/cards/${id}/switch/preflight?to=${to}`);
  assert.deepEqual([preflight.status, preflight.value.state, preflight.value.interrupts], [200, 'asleep', false]);
  const switched = await api(`/api/cards/${id}/harness`, 'POST', { agent: to, model: `fake-${to}`, transport });
  assert.equal(switched.status, 200, JSON.stringify(switched.value));
  assert.equal(switched.value.agent, to);
  assert.equal(switched.value.transport, transport);
  assert.equal(switched.value.applied, 'on-wake');
  assert.equal(board.store.cards[id].resumeId, nativeId);
  assert.ok(board.store.cards[id].sleptAt);
  await board.wakeReady(id, 'test');
  assert.equal(board.card(id)?.segments?.[0].id, nativeId);
  assert.equal(board.card(id)?.segments?.[0].interrupted, false);
});

test('an asleep protocol thread opens with its conversation and streams live after the owner message wakes it', async () => {
  const id = 'sleep-open-stream'; workers.push(id);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'First request before sleeping', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  assert.equal((await api(`/api/cards/${id}/sleep`, 'POST', {})).status, 200);
  assert.equal((await protocolStatus(store, id))?.stopped, true);
  const stream = await events(id);
  try {
    await until(() => stream.frames.some(frame => frame.kind === 'conversation' && frame.value.resync && frame.value.events?.some((event: any) => event.k === 'user' && /First request before sleeping/.test(event.text))), 3000);
    assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'Wake and answer' })).status, 200);
    await until(() => stream.frames.some(frame => frame.kind === 'conversation' && frame.value.events?.some((event: any) => event.k === 'user' && event.text === 'Wake and answer')), 8000);
    await until(() => stream.frames.some(frame => frame.kind === 'conversation' && !frame.value.resync && frame.value.events?.some((event: any) => event.k === 'text')), 8000);
  } finally { await stream.close(); }
});

test('asleep protocol model and effort change is stored until the next owner message wakes it', async () => {
  const id = 'sleep-model-effort'; workers.push(id);
  config.agents.claude.models.push('fake-claude-next');
  try {
    assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'Context', transport: 'protocol' })).status, 201);
    await until(async () => (await protocolStatus(store, id))?.state === 'idle');
    assert.equal((await api(`/api/cards/${id}/sleep`, 'POST', {})).status, 200);
    const changed = await api(`/api/cards/${id}/conversation/control`, 'POST', { op: 'model', value: 'fake-claude-next' });
    const effort = await api(`/api/cards/${id}/conversation/control`, 'POST', { op: 'effort', value: 'high' });
    const mode = await api(`/api/cards/${id}/conversation/control`, 'POST', { op: 'permissionMode', value: 'default' });
    assert.deepEqual([changed.status, changed.value.applied, effort.status, effort.value.applied, board.card(id)?.model, board.card(id)?.effort], [200, 'on-wake', 200, 'on-wake', 'fake-claude-next', 'high']);
    assert.deepEqual([mode.status, mode.value.applied, board.card(id)?.permissionMode], [200, 'on-wake', 'default']);
    assert.equal((await protocolStatus(store, id))?.stopped, true);
    assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'Resume now' })).status, 200);
    await until(async () => (await protocolStatus(store, id))?.state === 'idle');
    const actual = await protocolStatus(store, id);
    assert.deepEqual([actual?.model, actual?.effort, actual?.permissionMode, board.card(id)?.model], ['fake-claude-next', 'high', 'default', 'fake-claude-next']);
    const liveMode = await api(`/api/cards/${id}/conversation/control`, 'POST', { op: 'permissionMode', value: 'bypassPermissions' });
    assert.deepEqual([liveMode.status, liveMode.value.applied], [200, 'now']);
    assert.equal((await protocolStatus(store, id))?.permissionMode, 'bypassPermissions');
  } finally { config.agents.claude.models = config.agents.claude.models.filter(model => model !== 'fake-claude-next'); }
});

test('working protocol model, effort and permission changes queue until the gated turn ends', async () => {
  const id = 'working-settings'; workers.push(id);
  config.agents.claude.models.push('fake-claude-next');
  try {
    assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
    await until(async () => (await protocolStatus(store, id))?.state === 'idle');
    assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'model gate' })).status, 200);
    await until(async () => (await protocolStatus(store, id))?.state === 'busy');
    const model = await api(`/api/cards/${id}/conversation/control`, 'POST', { op: 'model', value: 'fake-claude-next' });
    const effort = await api(`/api/cards/${id}/conversation/control`, 'POST', { op: 'effort', value: 'high' });
    const mode = await api(`/api/cards/${id}/conversation/control`, 'POST', { op: 'permissionMode', value: 'default' });
    assert.deepEqual([model.status, model.value.applied, effort.status, effort.value.applied, mode.status, mode.value.applied], [200, 'next-turn', 200, 'next-turn', 200, 'next-turn']);
    assert.equal(board.card(id)?.model, 'fake-claude-next');
    const release = join(dir, 'claude-1', 'native'); await mkdir(release, { recursive: true }); await writeFile(join(release, `${id}-model-release`), 'go');
    await until(async () => { const status = await protocolStatus(store, id); return status?.state === 'idle' && status.model === 'fake-claude-next' && status.effort === 'high' && status.permissionMode === 'default'; });
  } finally { config.agents.claude.models = config.agents.claude.models.filter(model => model !== 'fake-claude-next'); }
});

for (const from of ['claude', 'codex'] as const) test(`gone ${from} terminal without a pane switches to protocol`, async () => {
  const to = from === 'claude' ? 'codex' : 'claude';
  const id = `gone-${from}-to-protocol`; workers.push(id);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: from, model: `fake-${from}`, account: `${from}-1`, task: 'Original owner request', transport: 'terminal' })).status, 201);
  // The HTTP acknowledgement now precedes transcript verification; switching needs the native conversation ID.
  await until(() => !!store.cards[id]?.resumeId && !!board.conversationSource(id)?.id);
  const nativeId = store.cards[id].resumeId;
  await tmux(config, ['kill-session', '-t', id]);
  await board.refresh();
  assert.equal(board.pane(id), undefined);
  assert.equal(board.card(id)?.agentState, 'gone');
  const switched = await api(`/api/cards/${id}/harness`, 'POST', { agent: to, model: `fake-${to}`, transport: 'protocol' });
  assert.equal(switched.status, 200, JSON.stringify(switched.value));
  assert.equal(switched.value.agent, to);
  assert.equal(switched.value.transport, 'protocol');
  assert.equal(switched.value.applied, 'on-wake');
  assert.equal(board.store.cards[id].resumeId, nativeId);
  assert.equal(board.pane(id), undefined);
  await board.wakeReady(id, 'test');
  assert.equal(board.card(id)?.segments?.[0].id, nativeId);
});

for (const from of ['claude', 'codex'] as const) test(`${from} protocol switches through an open permission dialog`, async () => {
  const to = from === 'claude' ? 'codex' : 'claude';
  const id = `dialog-switch-${from}`; workers.push(id);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: from, model: `fake-${from}`, account: `${from}-1`, task: 'Original request', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'approve' })).status, 200);
  await until(async () => (await protocolStatus(store, id))?.state === 'waiting');
  const preflight = await api(`/api/cards/${id}/switch/preflight?to=${to}`);
  assert.deepEqual([preflight.status, preflight.value.state, preflight.value.interrupts], [200, 'dialog', true]);
  const switched = await api(`/api/cards/${id}/harness`, 'POST', { agent: to, model: `fake-${to}`, transport: 'protocol' });
  assert.equal(switched.status, 200, JSON.stringify(switched.value));
  assert.equal(switched.value.agent, to);
  assert.equal(switched.value.segments[0].interrupted, true);
  assert.equal((await api(`/api/cards/${id}/conversation`)).value.events.filter((event: any) => event.kind === 'switched').length, 1);
});

for (const from of ['claude', 'codex'] as const) test(`switch ${from} protocol mid-turn transfers queued owner messages once and in order`, async () => {
  const to = from === 'claude' ? 'codex' : 'claude';
  const id = `switch-queued-${from}`; workers.push(id);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: from, model: `fake-${from}`, account: `${from}-1`, task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'long answer' })).status, 200);
  await until(async () => (await protocolStatus(store, id))?.state === 'busy');
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'queued owner one' })).value.queued, true);
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'queued owner two' })).value.queued, true);
  const preflight = await api(`/api/cards/${id}/switch/preflight?to=${to}&model=fake-${to}`);
  assert.deepEqual([preflight.status, preflight.value.state, preflight.value.interrupts, preflight.value.queued], [200, 'turn', true, 2]);
  const switched = await api(`/api/cards/${id}/harness`, 'POST', { agent: to, model: `fake-${to}`, transport: 'protocol' });
  assert.equal(switched.status, 200, JSON.stringify(switched.value));
  assert.equal(switched.value.segments[0].interrupted, true);
  await until(async () => {
    const page = await api(`/api/cards/${id}/conversation`);
    return page.value.events.filter((event: any) => event.k === 'user' && /^queued owner/.test(event.text || '')).length === 2;
  });
  const page = await api(`/api/cards/${id}/conversation`);
  assert.deepEqual(page.value.events.filter((event: any) => event.k === 'user' && /^queued owner/.test(event.text || '')).map((event: any) => event.text), ['queued owner one', 'queued owner two']);
  assert.equal(page.value.events.filter((event: any) => event.k === 'notice' && event.kind === 'switched' && event.interrupted).length, 1);
  assert.equal((await api(`/api/cards/${id}/harness`, 'POST', { agent: to, model: `fake-${to}`, transport: 'protocol' })).status, 200);
  assert.equal(board.card(id)?.segments?.length, 1);
});

test('a failed target handoff restores the old protocol agent and returns its message for one explicit send', async () => {
  const id = 'switch-auth-rollback'; workers.push(id);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'long answer' })).status, 200);
  await until(async () => (await protocolStatus(store, id))?.state === 'busy');
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'rollback owner message' })).value.queued, true);
  process.env.FAKE_AUTH_FAIL = '1';
  let failed;
  try { failed = await api(`/api/cards/${id}/harness`, 'POST', { agent: 'codex', model: 'fake-codex', transport: 'protocol' }); }
  finally { delete process.env.FAKE_AUTH_FAIL; }
  assert.equal(failed.status, 502, JSON.stringify(failed.value));
  assert.match(failed.value.error, /^handoff:/);
  assert.equal(board.card(id)?.agent, 'claude');
  assert.equal(board.card(id)?.segments?.length || 0, 0);
  const status = (await api(`/api/cards/${id}/conversation/status`)).value;
  assert.deepEqual(status.held.map((m: any) => [m.text, m.state]), [['rollback owner message', 'not_sent']]);
  assert.equal((await api(`/api/cards/${id}/conversation`)).value.events.some((event: any) => event.k === 'user' && event.text === 'rollback owner message'), false);
  assert.equal((await api(`/api/cards/${id}/held`, 'POST', { id: status.held[0].id, action: 'send' })).status, 200);
  await until(async () => {
    const page = await api(`/api/cards/${id}/conversation`);
    return page.value.events.filter((event: any) => event.k === 'user' && event.text === 'rollback owner message').length === 1;
  });
  const page = await api(`/api/cards/${id}/conversation`);
  assert.equal(page.value.events.filter((event: any) => event.k === 'user' && event.text === 'rollback owner message').length, 1);
});

test('worker survives a Forge restart and replays ordered events from a sequence', async () => {
  const id = 'proto-codex', before = (await protocolStatus(store, id))!;
  for (const close of streams.splice(0)) await close();
  await stopPolling(http, board); await new Promise<void>(resolve => socket.close(() => resolve()));
  store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store); await board.refresh();
  assert.equal(board.card(id)?.transport, 'protocol'); assert.equal((await protocolStatus(store, id))?.pid, before.pid);
  socket = await startAgentSocket(board); http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
  const sent = await api(`/api/cards/${id}/send`, 'POST', { text: 'long answer' }); assert.equal(sent.status, 200);
  const queued = await api(`/api/cards/${id}/send`, 'POST', { text: 'context' }); assert.equal(queued.status, 200); assert.equal(queued.value.queued, true);
  await until(async () => (await readFile(join(dir, 'protocol', id, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(event => event.seq > before.seq && event.type === 'turn-end').length >= 2);
  const replayed: any[] = [];
  const unsubscribe = await subscribeProtocol(store, id, before.seq, event => replayed.push(event));
  assert.ok(replayed.some(event => event.type === 'queued'));
  assert.ok(replayed.some(event => event.type === 'delta'));
  assert.ok(replayed.every((event, index) => !index || event.seq > replayed[index - 1].seq));
  unsubscribe();
});

test('service token reads a protocol card but cannot mutate it', async t => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const secured = { ...config, auth: { mode: 'cloudflare-access' as const, teamDomain: 'test.invalid', audience: 'test-audience', allowServiceTokens: ['read-service'] } };
  const secureBoard = new BoardService(secured, store); await secureBoard.refresh();
  const secureHttp = createHttp(secureBoard, async () => publicKey);
  await new Promise<void>(resolve => secureHttp.listen(0, '127.0.0.1', resolve));
  const secureBase = `http://127.0.0.1:${(secureHttp.address() as import('node:net').AddressInfo).port}`;
  const token = await new SignJWT({ common_name: 'read-service' }).setProtectedHeader({ alg: 'RS256' }).setIssuer('https://test.invalid').setAudience('test-audience').setIssuedAt().setExpirationTime('1h').sign(privateKey);
  try {
    const call = (path: string, method = 'GET', value?: unknown) => fetch(secureBase + path, { method, headers: { 'cf-access-jwt-assertion': token, ...(value ? { 'content-type': 'application/json' } : {}) }, body: value ? JSON.stringify(value) : undefined });
    await t.test('an unauthenticated attachment request is refused', async () => { assert.equal((await fetch(secureBase + '/api/cards/proto-codex/attachments/proto-codex~user%3A1/0')).status, 401); });
    await t.test('a service identity cannot read an attachment', async () => { assert.equal((await call('/api/cards/proto-codex/attachments/proto-codex~user%3A1/0')).status, 403); });
    assert.equal((await call('/api/cards/proto-codex/conversation')).status, 200);
    assert.equal((await call('/api/cards/proto-codex/conversation/status')).status, 200);
    assert.equal((await call('/api/cards/proto-codex', 'PATCH', { title: 'forbidden' })).status, 403);
    assert.equal((await call('/api/cards/proto-codex/send', 'POST', { text: 'forbidden' })).status, 403);
    assert.equal((await call('/api/cards/proto-codex/uploads', 'POST', { name: 'forbidden.txt', size: 1 })).status, 403);
    assert.equal((await call('/api/cards/proto-codex/sleep', 'POST', {})).status, 403);
    assert.equal((await call('/api/cards/proto-codex/conversation/control', 'POST', { op: 'interrupt' })).status, 403);
    assert.equal((await call('/api/sessions', 'POST', { name: 'forbidden', agent: 'codex', model: 'fake-codex', task: 'forbidden', transport: 'protocol' })).status, 403);
  } finally { await stopPolling(secureHttp, secureBoard); }
});

test('protocol uploads use the composer IDs and reach each agent as an image', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=', 'base64');
  const made = await api('/api/sessions', 'POST', { name: 'upload-claude', agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'image', transport: 'protocol' });
  assert.equal(made.status, 201); workers.push('upload-claude');
  const codexMade = await api('/api/sessions', 'POST', { name: 'upload-codex', agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'image', transport: 'protocol' });
  assert.equal(codexMade.status, 201); workers.push('upload-codex');
  for (const id of ['upload-claude', 'upload-codex']) {
    const start = await api(`/api/cards/${id}/uploads`, 'POST', { name: 'pixel.png', size: png.length, composeOnly: true });
    assert.equal(start.status, 201, JSON.stringify(start.value));
    const uploadId = start.value.uploadId;
    const chunk = await fetch(`${base}/api/cards/${id}/uploads/${uploadId}?offset=0`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: png });
    assert.equal(chunk.status, 200);
    const finish = await api(`/api/cards/${id}/uploads/${uploadId}/finish`, 'POST', {});
    assert.equal(finish.status, 200, JSON.stringify(finish.value));
    assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'Describe this image', uploadIds: [uploadId] })).status, 200);
    await until(async () => (await protocolStatus(store, id))?.state === 'idle');
    const sent = (await readFile(join(dir, 'protocol', id, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)).reverse().find((event: any) => event.type === 'user' && event.files?.includes(finish.value.path)) as any;
    assert.ok(sent, 'the sent user event keeps its uploaded image');
    const attachmentUrl = `/api/cards/${id}/attachments/${encodeURIComponent(`${id}~user:${sent.seq}`)}/0`;
    const attachmentResponse = await fetch(base + attachmentUrl);
    assert.equal(attachmentResponse.status, 200);
    assert.equal(attachmentResponse.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await attachmentResponse.arrayBuffer()), png);
    assert.equal((await stat(finish.value.path)).size, png.length);
    const received = JSON.parse(await readFile(join(dir, id === 'upload-claude' ? 'claude-1' : 'codex-1', 'image-received.json'), 'utf8'));
    assert.ok(id === 'upload-claude' ? received.some((part: any) => part.type === 'image' && part.media_type === 'image/png' && part.bytes > 0) : received.some((part: any) => part.type === 'localImage' && part.path === finish.value.path));
    const file = Buffer.from('plain text attachment');
    const textStart = await api(`/api/cards/${id}/uploads`, 'POST', { name: 'sample.txt', size: file.length, composeOnly: true });
    assert.equal(textStart.status, 201);
    assert.equal((await fetch(`${base}/api/cards/${id}/uploads/${textStart.value.uploadId}?offset=0`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: file })).status, 200);
    const textFinish = await api(`/api/cards/${id}/uploads/${textStart.value.uploadId}/finish`, 'POST', {});
    assert.equal(textFinish.status, 200);
    assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'Read the file', uploadIds: [textStart.value.uploadId] })).status, 200);
    await until(async () => (await protocolStatus(store, id))?.state === 'idle');
    const fileInput = JSON.parse(await readFile(join(dir, id === 'upload-claude' ? 'claude-1' : 'codex-1', 'file-received.json'), 'utf8'));
    assert.ok(fileInput.some((part: any) => part.type === 'text' && part.text === `Attached file: ${textFinish.value.path}`));
  }
});

test('protocol native image and document blocks remain available on sent user events', async () => {
  const id = 'native-image-claude';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=', 'base64');
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'image', transport: 'protocol' })).status, 201);
  workers.push(id);
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  assert.ok(store.cards[id].resumeId);
  const nativePath = join(dir, 'claude-1', 'projects', 'fake', `${store.cards[id].resumeId}.jsonl`);
  await appendFile(nativePath, JSON.stringify({ uuid: 'protocol-native-image', sessionId: store.cards[id].resumeId, timestamp: '2026-12-03T12:00:00Z', type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Native image block' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } }] } }) + '\n');
  const pdf = Buffer.from('%PDF-1.4\nsample\n');
  await appendFile(nativePath, JSON.stringify({ uuid: 'protocol-native-document', sessionId: store.cards[id].resumeId, timestamp: '2026-12-03T12:00:01Z', type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Native document block' }, { type: 'document', name: 'sample.pdf', source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') } }] } }) + '\n');
  const page = await api(`/api/cards/${id}/conversation`);
  const native = page.value.events.find((event: any) => event.k === 'user' && event.text === 'Native image block');
  assert.equal(native.attachments[0].available, true);
  const response = await fetch(base + native.attachments[0].url);
  assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  const document = page.value.events.find((event: any) => event.k === 'user' && event.text === 'Native document block');
  assert.equal(document.attachments[0].kind, 'file');
  const documentResponse = await fetch(base + document.attachments[0].url);
  assert.equal(documentResponse.status, 200); assert.equal(documentResponse.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await documentResponse.arrayBuffer()), pdf);
});

test('protocol worker events populate task list and detail', async () => {
  for (const id of ['upload-claude', 'proto-codex']) {
    assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'background task gated' })).status, 200);
    await until(async () => (await api(`/api/cards/${id}/conversation/tasks`)).value.tasks.length > 0);
    const listed = await api(`/api/cards/${id}/conversation/tasks`);
    assert.equal(listed.value.tasks[0].status, 'running', 'an accepted background task stays running until completion');
    const detail = await api(`/api/cards/${id}/conversation/tasks/${listed.value.tasks[0].id}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.value));
    assert.equal(detail.value.taskId, listed.value.tasks[0].id);
    assert.equal(detail.value.source, id === 'upload-claude' ? 'taskFile' : 'laneRollout');
    if (id === 'proto-codex') {
      const preflight = await api(`/api/cards/${id}/switch/preflight?to=claude&model=fake-claude`);
      assert.equal(preflight.value.jobs.find((job: any) => job.kind === 'lane')?.survives, true);
    }
    const home = join(dir, id === 'upload-claude' ? 'claude-1' : 'codex-1', 'native');
    await mkdir(home, { recursive: true }); await writeFile(join(home, `${id}-task-release`), 'release');
    await until(async () => (await api(`/api/cards/${id}/conversation/tasks`)).value.tasks[0]?.status === 'done');
    const completed = await api(`/api/cards/${id}/conversation/tasks/${listed.value.tasks[0].id}`);
    assert.equal(completed.value.status, 'done');
    assert.equal(completed.value.result, 'Command done');
  }
});

test('Claude subagent text stays in task detail and out of the parent answer', async () => {
  const id = 'upload-claude';
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'child agent task' })).status, 200);
  await until(async () => (await api(`/api/cards/${id}/conversation/tasks`)).value.tasks.some((task: any) => task.kind === 'agent' && task.status === 'done'));
  const task = (await api(`/api/cards/${id}/conversation/tasks`)).value.tasks.find((item: any) => item.kind === 'agent');
  const detail = await api(`/api/cards/${id}/conversation/tasks/${task.id}`);
  assert.equal(detail.value.source, 'childRollout');
  assert.ok(detail.value.events.some((event: any) => event.md === 'Child step'));
  assert.equal(detail.value.result, 'Child done');
  const journal = (await readFile(join(dir, 'protocol', id, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.ok(!journal.some(event => event.type === 'final' && event.md === 'Child step'));
});

test('protocol identity, owner answer, started note, and wake use worker delivery', async () => {
  const id = 'proto-codex';
  const launch = JSON.parse(await readFile(join(dir, 'protocol', id, 'launch.json'), 'utf8'));
  const env = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, FORJA_SESSION: id, FORJA_SESSION_TOKEN: launch.token, TMUX: '', TMUX_PANE: '' };
  assert.equal((await exec(process.execPath, [join(root, 'cli/forja'), 'whoami'], { env })).stdout.trim(), id);
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'whoami' })).status, 200);
  await until(async () => (await protocolStatus(store, id))?.lastSaid === id);
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'inside ask' })).status, 200);
  await until(async () => Object.values(store.questions).some(question => question.cardId === id && !question.closedAt));
  const questionId = Object.values(store.questions).find(question => question.cardId === id && !question.closedAt)!.id;
  assert.ok(questionId);
  assert.equal((await api(`/api/questions/${questionId}/answer`, 'POST', { text: 'Yes' })).status, 200);
  await until(async () => (await readFile(join(dir, 'protocol', id, 'events.jsonl'), 'utf8')).includes('[OWNER]'));
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'inside note' })).status, 200);
  await until(() => store.cards[id].work === 'Protocol note');
  assert.equal(store.cards[id].work, 'Protocol note');
  const note = await board.note('Protocol task', 'From note');
  await exec(process.execPath, [join(root, 'cli/forja'), 'note', 'start', note.id, '--to', id], { env });
  await until(async () => (await readFile(join(dir, 'protocol', id, 'events.jsonl'), 'utf8')).includes('Protocol task'));
  await until(async () => { await board.refresh(); return (await protocolStatus(store, id))?.state === 'idle' && !board.card(id)?.workActive; });
  assert.equal((await api(`/api/cards/${id}/sleep`, 'POST', {})).status, 200);
  await exec(process.execPath, [join(root, 'cli/forja'), 'wake', id], { env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, TMUX: '', TMUX_PANE: '' } });
  assert.equal((await protocolStatus(store, id))?.state, 'idle');
});

test('a sleeping Claude protocol session wakes on the selected account home', async () => {
  const id = 'protocol-picked-wake'; workers.push(id);
  const originalHome = config.agents.claude.homesGlob;
  const originalHooks = config.hooks;
  const parked = join(dir, 'claude-5.parked-example');
  await mkdir(parked);
  const chooser = join(dir, 'protocol-chooser');
  await writeFile(chooser, `#!/bin/sh\nprintf '%s\\n' '${parked}'\n`);
  await chmod(chooser, 0o755);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => { await board.refresh(); return (await protocolStatus(store, id))?.state === 'idle' && !board.card(id)?.workActive; });
  await board.sleepProtocol(id);
  config.agents.claude.homesGlob = join(dir, 'claude*');
  config.hooks = { ...originalHooks, pickAccount: chooser };
  try {
    await board.wake(id);
    assert.equal(store.cards[id].resumeHome, parked);
    assert.equal(JSON.parse(await readFile(join(dir, 'protocol', id, 'launch.json'), 'utf8')).home, parked);
  } finally {
    config.agents.claude.homesGlob = originalHome;
    config.hooks = originalHooks;
  }
});

test('a Claude protocol session whose account lost its sign-in resumes on the selected account at the next message', async () => {
  const id = 'protocol-signed-out'; workers.push(id);
  const originalHome = config.agents.claude.homesGlob, originalHooks = config.hooks;
  const expired = join(dir, 'claude-7'), current = join(dir, 'claude-8');
  await mkdir(join(expired, 'projects'), { recursive: true }); await mkdir(join(current, 'projects'), { recursive: true });
  const chooser = join(dir, 'signed-out-chooser');
  await writeFile(chooser, `#!/bin/sh\nprintf '%s\\n' '${current}'\n`); await chmod(chooser, 0o755);
  config.agents.claude.homesGlob = join(dir, 'claude*');
  try {
    assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-7', task: 'context', transport: 'protocol' })).status, 201);
    await until(async () => { await board.refresh(); return (await protocolStatus(store, id))?.state === 'idle' && board.card(id)?.lastSaid === 'Context kept.'; });
    const nativeId = (await protocolStatus(store, id))?.nativeId;
    assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'auth prose' })).status, 200);
    await until(async () => { await board.refresh(); return /^Failed to authenticate with the example CRM/.test(board.card(id)?.lastSaid || '') && (await protocolStatus(store, id))?.state === 'idle'; });
    assert.equal(await board.protocolSignInLost(id), false, 'an answer that only starts with the same words is the agent speaking');
    await writeFile(join(expired, 'signed-out'), '');
    assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'context again' })).status, 200);
    await until(async () => { await board.refresh(); return await board.protocolSignInLost(id); });
    assert.equal(board.card(id)?.agentState, 'idle', 'a worker whose login is gone still looks alive');
    config.hooks = { ...originalHooks, pickAccount: chooser };
    assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'context after the move' })).status, 200);
    await until(async () => { await board.refresh(); return board.card(id)?.lastSaid === 'Context kept.'; });
    assert.equal(store.cards[id].resumeHome, current);
    assert.equal(JSON.parse(await readFile(join(dir, 'protocol', id, 'launch.json'), 'utf8')).home, current);
    assert.equal((await protocolStatus(store, id))?.nativeId, nativeId, 'the same conversation continues');
    assert.ok((await readFile(join(dir, 'protocol', id, 'events.jsonl'), 'utf8')).includes('context after the move'));
    assert.equal(await board.protocolSignInLost(id), false, 'the resumed worker does not carry the old error');
  } finally {
    config.agents.claude.homesGlob = originalHome;
    config.hooks = originalHooks;
  }
});

test('a Codex protocol session at its usage limit goes on by itself on the account picked now', async () => {
  const id = 'protocol-codex-limit'; workers.push(id);
  const originalHome = config.agents.codex.homesGlob, originalHooks = config.hooks;
  const full = join(dir, 'codex-7'), free = join(dir, 'codex-8');
  await mkdir(full, { recursive: true }); await mkdir(free, { recursive: true });
  const chooser = join(dir, 'limit-chooser'), picked = join(dir, 'limit-picked');
  await writeFile(picked, full);
  await writeFile(chooser, `#!/bin/sh\ncat '${picked}'\n`); await chmod(chooser, 0o755);
  config.agents.codex.homesGlob = join(dir, 'codex*');
  config.hooks = { ...originalHooks, pickAccount: chooser };
  const events = () => readFile(join(dir, 'protocol', id, 'events.jsonl'), 'utf8');
  try {
    assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'codex', model: 'fake-codex', account: 'codex-7', task: 'context', transport: 'protocol' })).status, 201);
    await until(async () => { await board.refresh(); return (await protocolStatus(store, id))?.state === 'idle' && board.card(id)?.lastSaid === 'Context kept.'; });
    const before = (await protocolStatus(store, id))!;
    await writeFile(join(full, 'limit-reached'), '');
    assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'context at the limit' })).status, 200);
    await until(async () => (await protocolStatus(store, id))?.limit?.agent === 'codex' && (await protocolStatus(store, id))?.state === 'idle');
    await board.refresh();
    assert.equal(await board.protocolAccountLost(id), false, 'without another account the session stays where it is');
    assert.equal((await protocolStatus(store, id))?.pid, before.pid);
    await writeFile(picked, free);
    (board as any).limitMoves.clear();
    await until(async () => { await board.refresh(); return (await protocolStatus(store, id))?.pid !== before.pid && (await protocolStatus(store, id))?.state === 'idle' && (await events()).includes('The account was moved after a usage wall'); });
    await until(async () => { await board.refresh(); const status = await protocolStatus(store, id); return status?.state === 'idle' && !status.limit; });
    const after = (await protocolStatus(store, id))!;
    assert.equal(after.nativeId, before.nativeId, 'the same conversation continues');
    assert.equal(store.cards[id].resumeHome, free);
    assert.ok(after.nativePath!.startsWith(join(free, 'sessions')), 'the conversation lives in the new account');
    const rows = await readFile(after.nativePath!, 'utf8');
    assert.ok(rows.startsWith(await readFile(before.nativePath!, 'utf8')), 'nothing said before was lost');
    assert.equal(board.card(id)?.limit ?? null, null, 'the limit notice goes away once a turn completes');
  } finally {
    config.agents.codex.homesGlob = originalHome;
    config.hooks = originalHooks;
  }
});

test('Claude resumes with the account switch flag only when the installed version has it', async () => {
  for (const [name, help, expected] of [['new', '--allow-account-switch', true], ['old', '--resume', false]] as const) {
    const command = join(dir, `claude-${name}-cli`), seen = join(dir, `claude-${name}-args`);
    await writeFile(command, `#!/bin/sh\nif [ "$1" = --help ]; then echo '  ${help}  help text'; exit 0; fi\nprintf '%s\\n' "$@" > '${seen}'\n`); await chmod(command, 0o755);
    const accountSwitch = await allowsAccountSwitch(command);
    assert.equal(accountSwitch, expected);
    const agent = new WireAgent({ kind: 'claude', command, accountSwitch, cwd: dir, home: dir, homeEnv: 'CLAUDE_CONFIG_DIR', model: 'fake-claude', nativeId: 'kept-id', card: 'flag', token: 'x' }, () => {});
    void agent.start();
    await until(async () => (await readFile(seen, 'utf8').catch(() => '')).endsWith('kept-id\n'));
    assert.equal((await readFile(seen, 'utf8')).includes('--allow-account-switch\n--resume\nkept-id'), expected);
  }
});

test('a Codex conversation moves to another home only when it continues the copy left there', async () => {
  const from = join(dir, 'rollout-from'), to = join(dir, 'rollout-to'), inside = join('sessions', '2026', 'rollout-x.jsonl');
  await mkdir(join(from, 'sessions', '2026'), { recursive: true }); await mkdir(to, { recursive: true });
  await writeFile(join(from, inside), 'one\ntwo\n');
  assert.equal(await copyCodexRollout(join(from, inside), from, to), join(to, inside));
  await writeFile(join(from, inside), 'one\ntwo\nthree\n');
  assert.equal(await copyCodexRollout(join(from, inside), from, to), join(to, inside));
  assert.equal(await readFile(join(to, inside), 'utf8'), 'one\ntwo\nthree\n');
  await writeFile(join(to, inside), 'another conversation\n');
  assert.equal(await copyCodexRollout(join(from, inside), from, to), null);
  assert.equal(await readFile(join(to, inside), 'utf8'), 'another conversation\n', 'a different history is never overwritten');
  await writeFile(join(from, 'outside.jsonl'), 'x');
  assert.equal(await copyCodexRollout(join(from, 'outside.jsonl'), from, to), null);
});

test('a board pass started before terminal handoff cannot publish the old agent after it', async () => {
  const id = 'race-terminal'; workers.push(id);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'Race context' })).status, 201);
  await until(async () => { await board.refresh(); return board.card(id)?.agent === 'claude' && !!board.conversationSource(id)?.id; });
  const oldStop = (board as any).stopSession.bind(board), oldRead = (board as any).readScreen.bind(board);
  let enterStop!: () => void, releaseStop!: () => void, enterRead!: () => void, releaseRead!: () => void;
  const stopped = new Promise<void>(resolve => { enterStop = resolve; }), stopGate = new Promise<void>(resolve => { releaseStop = resolve; });
  const read = new Promise<void>(resolve => { enterRead = resolve; }), readGate = new Promise<void>(resolve => { releaseRead = resolve; });
  let held = false;
  (board as any).stopSession = async (...args: unknown[]) => { enterStop(); await stopGate; return oldStop(...args); };
  try {
    const switchPromise = board.switchHarness(id, 'codex', 'fake-codex', 'protocol');
    await stopped;
    (board as any).readScreen = async (...args: unknown[]) => { if ((args[0] as { id: string }).id === id && !held) { held = true; enterRead(); await readGate; } return oldRead(...args); };
    const pass = board.refresh();
    await read;
    releaseStop();
    await until(() => store.cards[id]?.transport === 'protocol');
    releaseRead();
    const stale = await pass;
    await switchPromise;
    assert.equal(stale.cards.find(card => card.id === id)?.agent, 'codex', JSON.stringify({ stale: stale.cards.find(card => card.id === id), stored: store.cards[id] }));
    assert.equal(stale.cards.find(card => card.id === id)?.transport, 'protocol');
    assert.equal(store.cards[id]?.agent, 'codex');
    assert.equal(board.card(id)?.agent, 'codex');
  } finally { releaseStop(); releaseRead(); (board as any).stopSession = oldStop; (board as any).readScreen = oldRead; }
});

async function crashWorker(id: string, state: 'busy' | 'waiting' | 'idle') {
  workers.push(id);
  const task = { busy: 'long turn', waiting: 'approve', idle: 'context' }[state];
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task, transport: 'protocol' })).status, 201);
  const path = protocolDir(store, id), snapshot = join(path, 'state.json');
  const live = await protocolRequest(store, id, { cmd: 'status' });
  const transcript = join(dir, 'claude-1', 'projects', 'fake', live.nativeId + '.jsonl');
  await until(async () => JSON.parse(await readFile(snapshot, 'utf8')).state === state &&
    (await readFile(transcript, 'utf8').catch(() => '')).includes(task));
  if (state === 'waiting') assert.ok(JSON.parse(await readFile(snapshot, 'utf8')).pending);
  process.kill(live.pid, 'SIGKILL');
  await waitProtocolStopped(store, id);
  return { path, snapshot, transcript, live };
}

async function queueFixture(id: string) {
  workers.push(id);
  const path = protocolDir(store, id), home = join(dir, 'claude-1');
  await mkdir(join(home, 'native'), { recursive: true });
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'model gate', transport: 'protocol' })).status, 201);
  const live = await protocolRequest(store, id, { cmd: 'status' });
  const transcript = join(home, 'projects', 'fake', live.nativeId + '.jsonl');
  await until(async () => (await readFile(transcript, 'utf8').catch(() => '')).includes('model gate'));
  const post = (action: string, value = {}) => api('/api/cards/' + id + '/' + action, 'POST', value);
  const rows = async () => (await readFile(join(path, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { path, home, transcript, live, post, rows };
}

for (const target of ['worker', 'agent']) for (const scenario of ['single', 'twins', 'read']) {
  test(`queue recovery after killing the ${target}: ${scenario}`, async () => {
    const id = 'queue-' + target + '-' + scenario;
    const { home, transcript, live, post, rows } = await queueFixture(id);
    const file = join(dir, id + '.txt');
    await writeFile(file, 'kept');
    const text = scenario === 'read' ? 'approve the change' : 'queued context';
    const keys = scenario === 'single' ? ['queue-one'] : ['queue-one', 'queue-two'];
    const input = (idempotencyKey: string) => ({ idempotencyKey, text, files: [file] });
    for (const key of keys) assert.deepEqual((await post('send', input(key))).value, { queued: true });
    await until(async () => (await rows()).filter(row => row.type === 'queued').length === keys.length);
    const read = Number(scenario === 'read');
    if (read) {
      await writeFile(join(home, 'native', id + '-model-release'), '');
      await until(async () => (await rows()).some(row => row.type === 'permission'));
    }
    if (target === 'worker') {
      process.kill(live.pid, 'SIGKILL');
      await waitProtocolStopped(store, id);
      await board.refresh();
      assert.equal((await post('wake')).status, 200);
    } else {
      process.kill(live.agentPid, 'SIGKILL');
      await until(async () => (await protocolStatus(store, id))?.state === 'idle');
    }
    const current = await protocolRequest(store, id, { cmd: 'status' });
    assert.equal(current.nativeId, live.nativeId);
    assert.equal(current.pid === live.pid, target === 'agent');
    assert.notEqual(current.agentPid, live.agentPid);
    const status = async () => (await api('/api/cards/' + id + '/conversation/status')).value;
    const { held, queued } = await status();
    assert.deepEqual(queued, []);
    assert.deepEqual(held?.map((line: any) => [line.text, line.files, line.state]),
      keys.slice(read).map(() => [text, [id + '.txt'], 'not_sent']));
    assert.equal(board.card(id)?.heldCount, keys.length - read);
    assert.equal(new Set(held.map((line: any) => line.id)).size, held.length);
    const disk = new Store(store.path); await disk.load();
    assert.deepEqual(disk.cards[id].held?.map(line => [line.sendKey, line.files]), keys.slice(read).map(key => [key, [file]]));
    for (const [i, key] of keys.entries()) {
      const receipt = (await api('/api/cards/' + id + '/sends/' + key)).value;
      assert.deepEqual([receipt.state, receipt.held], ['delivered', i < read ? undefined : true]);
      assert.deepEqual((await post('send', input(key))).value, { queued: true });
    }
    const occurrences = async () => (await readFile(transcript, 'utf8')).split(text).length - 1;
    assert.equal(await occurrences(), read);
    for (const line of held) assert.equal((await post('held', { id: line.id, action: scenario === 'single' ? 'send' : 'discard' })).status, 200);
    await until(async () => (await protocolStatus(store, id))?.state === 'idle');
    assert.equal(await occurrences(), read + Number(scenario === 'single'));
    if (scenario === 'single') assert.ok((await readFile(transcript, 'utf8')).includes(file));
    assert.equal((await post('sleep')).status, 200);
    assert.equal((await post('wake')).status, 200);
    assert.equal((await status()).held, undefined);
  });
}

for (const recorded of [false, true]) test('queue recovery across an unacknowledged turn, native record ' + recorded, async () => {
  const id = 'queue-gap-' + recorded, text = recorded ? 'pause after recording' : 'pause before recording';
  workers.push(id);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'approve', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, id))?.state === 'waiting');
  const live = await protocolRequest(store, id, { cmd: 'status' });
  const post = (action: string, value: object) => api('/api/cards/' + id + '/' + action, 'POST', value);
  for (const idempotencyKey of ['first-copy', 'last-copy']) assert.deepEqual((await post('send', { text, idempotencyKey })).value, { queued: true });
  await protocolRequest(store, id, { cmd: 'approve', requestId: live.pending.requestId });
  await until(async () => !!await stat(live.nativePath + '.paused').catch(() => null));
  process.kill(live.agentPid, 'SIGKILL');
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  const receipt = async (key: string) => (await api('/api/cards/' + id + '/sends/' + key)).value.held;
  assert.equal(await receipt('last-copy'), true);
  assert.equal(await receipt('first-copy'), recorded ? undefined : true);
  const held = (await api('/api/cards/' + id + '/conversation/status')).value.held;
  assert.deepEqual(held.map((line: any) => line.state), recorded ? ['not_sent'] : ['uncertain', 'not_sent']);
  if (!recorded) assert.equal((await post('held', { id: held[0].id, action: 'send' })).status, 409);
  assert.equal((await readFile(live.nativePath, 'utf8')).split(text).length - 1, Number(recorded));
});

test('an open page hears that its worker died, with the message that was waiting', async () => {
  const id = 'queue-open-page', text = 'Waiting while it works';
  const { live, post } = await queueFixture(id);
  const stop = new AbortController(), stream = await fetch(base + '/api/events?conversation=' + id, { signal: stop.signal });
  let raw = '';
  void (async () => { for await (const part of stream.body!) raw += Buffer.from(part).toString(); })().catch(() => {});
  try {
    assert.deepEqual((await post('send', { idempotencyKey: 'open-page-1234', text })).value, { queued: true });
    await until(() => raw.includes('event: conversation-status'));
    raw = '';
    process.kill(live.pid, 'SIGKILL');
    // nothing else asks for this thread: only the open page
    await until(() => raw.split('\n\n').some(frame => frame.startsWith('event: conversation-status') && /"held":\[\{[^\]]*"not_sent"/.test(frame) && frame.includes(text)));
  } finally { stop.abort(); }
});

test('queue recovery stops the detached orphan before a send resumes the conversation', async () => {
  const id = 'queue-orphan';
  const { live, post } = await queueFixture(id);
  process.kill(live.pid, 'SIGKILL');
  await waitProtocolStopped(store, id);
  try {
    process.kill(live.agentPid, 0);
    await board.refresh();
    assert.equal((await post('send', { text: 'new context' })).status, 200);
    assert.throws(() => process.kill(live.agentPid, 0), { code: 'ESRCH' });
    assert.equal((await protocolStatus(store, id))?.nativeId, live.nativeId);
  } finally { try { process.kill(live.agentPid, 'SIGKILL'); } catch { /* already stopped */ } }
});

test('queue recovery refuses a saved agent PID belonging to a different thread', async () => {
  const id = 'queue-mismatch', other = await queueFixture('queue-peer');
  const { live, path, post } = await queueFixture(id);
  process.kill(live.agentPid, 'SIGSTOP');
  process.kill(live.pid, 'SIGKILL');
  await waitProtocolStopped(store, id);
  try {
    const file = join(path, 'state.json');
    const snapshot = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...snapshot, agentPid: other.live.agentPid }));
    await board.refresh();
    const response = await post('wake');
    assert.deepEqual([response.status, response.value.error], [409, 'cannot verify previous agent']);
    process.kill(other.live.agentPid, 0);
    assert.equal((await protocolStatus(store, id))?.pid, live.pid);
    // Even the correct PID and group do not authorize a different command.
    await writeFile(file, JSON.stringify({ ...snapshot, agentPid: live.agentPid }));
    await assert.rejects(startProtocol(store, id, { kind: 'claude', command: 'other-fixture', cwd: dir,
      home: join(dir, 'claude-1'), homeEnv: 'CLAUDE_CONFIG_DIR', model: 'fake-claude' }), /cannot verify previous agent/);
    process.kill(live.agentPid, 0);
  } finally { process.kill(live.agentPid, 'SIGKILL'); }
});

test('queue recovery replaces a live gone worker once for two wakes and a send', async () => {
  const id = 'queue-gone';
  const { live, post, rows } = await queueFixture(id);
  for (const text of ['one', 'two']) assert.deepEqual((await post('send', { text })).value, { queued: true });
  await until(async () => (await rows()).filter(row => row.type === 'queued').length === 2);
  // Four consecutive exits exhaust the worker's automatic restart budget.
  let pid = live.agentPid;
  for (let i = 0; i < 4; i++) {
    process.kill(pid, 'SIGKILL');
    if (i < 3) await until(async () => {
      const next = await protocolStatus(store, id);
      if (!next?.agentPid || next.agentPid === pid || next.state !== 'idle') return false;
      pid = next.agentPid; return true;
    });
  }
  await until(async () => (await rows()).filter(row => row.type === 'agent-exit').length === 4);
  await board.refresh();
  assert.equal(board.card(id)?.canWake, true);
  assert.equal((await protocolRequest(store, id, { cmd: 'status' })).pid, live.pid);
  const results = await Promise.all([post('wake'), post('wake'), post('send', { text: 'new context' })]);
  assert.deepEqual(results.map(r => r.status), [200, 200, 200]);
  assert.throws(() => process.kill(live.pid, 0), { code: 'ESRCH' });
  assert.equal((await protocolStatus(store, id))?.nativeId, live.nativeId);
  await until(async () => (await protocolStatus(store, id))?.lastSaid === 'Context kept.');
  assert.equal((await rows()).filter(row => row.type === 'ready').length, 5);
  assert.deepEqual(store.cards[id].held?.map(line => line.text), ['one', 'two']);
  assert.equal((await rows()).filter(row => row.type === 'user' && row.text === 'new context').length, 1);
});

test('worker identity follows a real directory through a symlink', async () => {
  const id = 'queue-link';
  const { path } = await queueFixture(id);
  const alias = join(dir, 'alias');
  await symlink(dir, alias);
  const socket = join(path, 'control.sock');
  await rename(socket, socket + '.away');
  try { assert.equal((await protocolStatus(new Store(join(alias, 'state.json')), id))?.state, 'busy'); }
  finally { await rename(socket + '.away', socket); }
});

test('worker identity checks a reused PID even on EPERM', async t => {
  const id = 'queue-eperm';
  const { snapshot } = await crashWorker(id, 'idle');
  const peer = await queueFixture('queue-eperm-peer');
  await writeFile(snapshot, JSON.stringify({ ...JSON.parse(await readFile(snapshot, 'utf8')), pid: peer.live.pid }));
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid: number, signal: number) => {
    if (pid === peer.live.pid && signal === 0) throw Object.assign(new Error('denied'), { code: 'EPERM' });
    return kill(pid, signal);
  });
  assert.equal((await protocolStatus(store, id))?.state, 'gone');
});

for (const state of ['busy', 'waiting'] as const) test(`dead ${state} worker reconciles once when two wakes race a send`, async () => {
  const id = 'resume-' + state;
  const { path, transcript, live } = await crashWorker(id, state);
  await board.refresh();
  const status = await protocolStatus(store, id);
  assert.deepEqual([status?.state, status?.stopped, status?.pending, board.card(id)?.canWake], ['gone', true, undefined, true]);
  const post = (action: string, data = {}) => api(`/api/cards/${id}/${action}`, 'POST', data);
  const replies = await Promise.all([post('wake'), post('wake'), post('send', { text: 'new context', idempotencyKey: 'resume-once' })]);
  assert.deepEqual(replies.map(r => r.status), [200, 200, 200]);
  await until(async () => (await protocolStatus(store, id))?.lastSaid === 'Context kept.');
  const resumed = await protocolRequest(store, id, { cmd: 'status' });
  assert.equal(resumed.nativeId, live.nativeId);
  assert.notEqual(resumed.worker, live.worker);
  assert.equal(resumed.pending, undefined);
  const journal = (await readFile(join(path, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(journal.filter(row => row.type === 'ready').length, 2);
  assert.deepEqual(journal.filter(row => row.type === 'reconciled').map(row => row.status), ['abandoned']);
  const rows = (await readFile(transcript, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.filter(row => row.type === 'user').map(row => row.message.content), [state === 'busy' ? 'long turn' : 'approve', 'new context']);
});

test('a saved pid reused by a different thread does not block resume', async () => {
  const id = 'reuse', other = 'reuse-other';
  const { snapshot, live } = await crashWorker(id, 'idle');
  workers.push(other);
  assert.equal((await api('/api/sessions', 'POST', { name: other, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  const peer = await protocolRequest(store, other, { cmd: 'status' });
  await writeFile(snapshot, JSON.stringify({ ...JSON.parse(await readFile(snapshot, 'utf8')), pid: peer.pid }));
  await board.refresh();
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'resume' })).status, 200);
  assert.equal((await protocolRequest(store, id, { cmd: 'status' })).nativeId, live.nativeId);
  assert.equal((await protocolRequest(store, other, { cmd: 'status' })).worker, peer.worker);
});

test('a dead waiting worker can switch on wake without stopping a missing listener', async () => {
  const id = 'resume-switch';
  await crashWorker(id, 'waiting');
  await board.refresh();
  const switched = await api(`/api/cards/${id}/harness`, 'POST', { agent: 'codex', model: 'fake-codex', transport: 'protocol' });
  assert.equal(switched.value.applied, 'on-wake');
  await board.wakeReady(id);
  assert.equal(board.card(id)?.agent, 'codex');
  assert.equal((await protocolStatus(store, id))?.pending, undefined);
});

test('a dead busy worker can be archived', async () => {
  const id = 'resume-end';
  const { live } = await crashWorker(id, 'busy');
  await board.refresh();
  assert.equal((await api(`/api/cards/${id}/end`, 'POST', { sessionId: live.nativeId, force: true })).status, 200);
});

test('automatic sleeper ignores cached idle state and a dead worker can resume the same conversation', async () => {
  const id = 'sleep-offline';
  workers.push(id);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  const path = protocolDir(store, id), control = join(path, 'control.sock');
  await until(async () => {
    const status = JSON.parse(await readFile(join(path, 'state.json'), 'utf8'));
    return status.state === 'idle' && status.lastSaid === 'Context kept.';
  });
  const live = await protocolRequest(store, id, { cmd: 'status' });
  assert.ok(live.pid > 1 && live.nativeId);
  let now = Date.now() + 13 * 3600000;
  const sleeper = new BoardService(validate({ ...config, sleeper: { mode: 'on', maxPerPass: 1, idleHours: 100000, sessionIdleHours: { [id]: 12 } } }), store, () => new Date(now));
  const pass = async () => {
    await sleeper.refresh();
    await until(async () => !sleeper['sleeperRunning']);
    now += 300000;
    return sleeper.publicState().sleepy;
  };
  // Losing the socket alone does not mean the worker exited.
  await rename(control, control + '.away');
  let offline: number;
  try {
    offline = await pass();
    assert.equal(sleeper.card(id)?.canWake, false);
    await assert.rejects(wakeProtocol(store, id), { code: 'ENOENT' });
  } finally { await rename(control + '.away', control); }
  process.kill(live.pid, 'SIGKILL');
  await waitProtocolStopped(store, id);
  const first = await pass(), second = await pass();
  assert.deepEqual([offline, first, second], [0, 0, 0]);
  assert.equal(store.cards[id].sleptAt, undefined);
  assert.equal(sleeper.card(id)?.agentState, 'gone');
  assert.equal(sleeper.card(id)?.canWake, true);
  await sleeper.message(id, 'Resume work');
  assert.equal((await protocolRequest(store, id, { cmd: 'status' })).nativeId, live.nativeId);
  await until(async () => (await readFile(join(path, 'events.jsonl'), 'utf8')).includes('[OWNER] Resume work'));
});

test('automatic sleeper skips scheduled protocol work, stops idle worker, and wakes on owner message', async () => {
  for (const id of ['sleep-ready', 'sleep-scheduled']) {
    assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'Sleeper', transport: 'protocol' })).status, 201);
    workers.push(id);
  }
  await until(async () => { await board.refresh(); return ['sleep-ready', 'sleep-scheduled'].every(id => board.card(id)?.agentState === 'idle') && (await protocolStatus(store, 'sleep-ready'))?.state === 'idle' && (await protocolStatus(store, 'sleep-scheduled'))?.state === 'idle'; });
  // Claude may not emit a completion notice for a background command. A stale journal task cannot keep an idle worker awake.
  await appendFile(join(dir, 'protocol', 'sleep-ready', 'events.jsonl'), JSON.stringify({ seq: (await protocolStatus(store, 'sleep-ready'))!.seq + 1, at: new Date().toISOString(), type: 'item', phase: 'start', item: { id: 'stale-shell-1', name: 'Bash', input: { command: 'sleep 1', run_in_background: true } } }) + '\n');
  const scheduled = store.cards['sleep-scheduled'];
  const transcript = join(dir, 'claude-1', 'projects', 'fake', `${scheduled.resumeId}.jsonl`);
  await writeFile(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'future-1', name: 'CronCreate', input: { cron: '0 9 * * *', recurring: true, prompt: 'Later' } }] } }) + '\n', { flag: 'a' });
  // The native transcript index refreshes newly created Claude files at most once per 10 seconds.
  await until(async () => (await transcriptActivity(config, scheduled.resumeHome!, undefined, scheduled.resumeId))?.scheduled.some(item => item.id === 'future-1') || false, 15000);
  const future = Date.now() + 13 * 3600000;
  const sleeperConfig = validate({ ...config, sleeper: { mode: 'on', idleHours: 100000, sessionIdleHours: { 'sleep-ready': 12, 'sleep-scheduled': 12 } } });
  const sleeper = new BoardService(sleeperConfig, store, () => new Date(future));
  await sleeper.refresh();
  await until(async () => (await protocolStatus(store, 'sleep-ready'))?.stopped === true);
  await until(async () => (await readFile(join(dir, 'sleeper.jsonl'), 'utf8')).includes('sleep-scheduled'));
  const log = await readFile(join(dir, 'sleeper.jsonl'), 'utf8');
  const scheduledDecision = log.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(row => row.card === 'sleep-scheduled');
  assert.equal(scheduledDecision?.reason, 'scheduled', JSON.stringify(scheduledDecision));
  assert.notEqual((await protocolStatus(store, 'sleep-scheduled'))?.stopped, true);
  const nativeId = (await protocolStatus(store, 'sleep-ready'))?.nativeId;
  await board.refresh();
  await board.message('sleep-ready', 'Wake up');
  assert.equal((await protocolStatus(store, 'sleep-ready'))?.nativeId, nativeId);
  await until(async () => (await readFile(join(dir, 'protocol', 'sleep-ready', 'events.jsonl'), 'utf8')).includes('[OWNER] Wake up'));
  await until(async () => { await board.refresh(); return !board.card('sleep-ready')?.workActive; });
  const archived = await api('/api/cards/sleep-ready/move', 'POST', { to: 'archived', sessionId: board.card('sleep-ready')?.sessionId });
  assert.equal(archived.status, 200, JSON.stringify(archived.value));
  assert.equal((await stat(join(dir, 'protocol', 'sleep-ready'))).mode & 0o777, 0o700);
  assert.equal((await api('/api/cards/sleep-ready/reopen', 'POST', {})).status, 200);
  assert.equal((await protocolStatus(store, 'sleep-ready'))?.nativeId, nativeId);
});

test('deleting a protocol card retains private files after its worker stops', async () => {
  const id = 'proto-codex';
  await until(async () => { await board.refresh(); return !board.card(id)?.workActive; });
  const path = join(dir, 'protocol', id);
  const status = await protocolStatus(store, id);
  await privateProtocolFiles(id);
  const response = await fetch(`${base}/api/cards/${id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: board.card(id)?.sessionId, sessionCreated: board.card(id)?.sessionCreated }) });
  assert.equal(response.status, 204, await response.text());
  assert.ok((await stat(path)).isDirectory());
  assert.ok(store.cards[id].deletedAt);
  if (status?.pid) assert.throws(() => process.kill(status.pid!, 0), { code: 'ESRCH' });
  store.cards[id].deletedAt = new Date(Date.now() - 31 * 86400000).toISOString();
  await board.refresh();
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

// Owner GO 2026-11-30: a new Claude or Codex thread from `forge thread new` uses Texto en vivo (protocol) unless the caller
// asks for the terminal; `POST /api/sessions` without a transport (notes, automations, lifecycle) stays terminal.
test('forge thread new starts Claude and Codex on protocol by default; --transport terminal and the plain API stay terminal', async () => {
  const env = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, FORJA_STRICT: '1', TMUX: '', TMUX_PANE: '' };
  const threadNew = async (args: string[]) => JSON.parse((await exec(process.execPath, [join(root, 'cli/forge'), 'thread', 'new', ...args, '--json'], { env })).stdout);
  for (const agent of ['claude', 'codex']) {
    const made = await threadNew([`Default live ${agent}`, '--agent', agent]);
    workers.push(made.id);
    assert.equal(made.transport, 'protocol', `${agent}: ${JSON.stringify(made)}`);
    assert.equal(store.cards[made.id].transport, 'protocol');
  }
  const terminal = await threadNew(['Terminal on request', '--agent', 'claude', '--transport', 'terminal']);
  assert.equal(terminal.transport, 'terminal', JSON.stringify(terminal));
  assert.notEqual(store.cards[terminal.id]?.transport, 'protocol');
  const plain = await api('/api/sessions', 'POST', { name: 'plain-api-default', agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'context' });
  assert.equal(plain.status, 201, JSON.stringify(plain.value));
  assert.equal(plain.value.transport ?? 'terminal', 'terminal');
});

test('new session defaults follow the folder for CLI threads and notes and respect overrides', async t => {
  const env = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, FORJA_STRICT: '1', TMUX: '', TMUX_PANE: '' };
  const start = async (...args: string[]) => {
    const card = JSON.parse((await exec(process.execPath, [join(root, 'cli/forge'), ...args, '--json'], { env })).stdout);
    workers.push(card.id);
    return [card.agent, card.model];
  };
  config.boards.push({ ...config.boards[0], id: 'accounts', name: 'Accounts', default: false, customers: true, match: ['^account-'] });
  config.agents.codex.models.push('gpt-6.3-astra');
  config.agents.claude.models.push('claude-sonnet-5-6', 'claude-opus-5-6');
  t.after(() => { config.boards.pop(); config.agents.codex.models.pop(); config.agents.claude.models.splice(-2); });
  const expected = ['claude', 'claude-opus-5-6'];
  assert.deepEqual(await start('thread', 'new', 'Test export', '--folder', 'Work'), expected);
  const note = await board.note('Review export', 'Check totals.');
  assert.deepEqual(await start('note', 'start', note.id, '--transport', 'protocol'), expected);
  assert.deepEqual(await start('thread', 'new', 'Account sample', '--folder', 'Accounts'), ['claude', 'claude-sonnet-5-6']);
  assert.deepEqual(await start('thread', 'new', 'Custom review', '--agent', 'claude'), ['claude', 'fake-claude']);
  assert.deepEqual(await start('thread', 'new', 'Codex review', '--agent', 'codex'), ['codex', 'gpt-6.3-astra']);
  assert.deepEqual(await start('thread', 'new', 'Custom model', '--model', 'fake-codex'), ['codex', 'fake-codex']);
});

test('protocol idempotency key returns the actual acceptance after a disconnect', async () => {
  const card = 'send-once'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  const path = `/api/cards/${card}/send`;
  const input = { text: 'only once', idempotencyKey: 'protocol-once' };
  const controller = new AbortController();
  const original = board.protocolSignInLost.bind(board);
  let release!: () => void, entered = 0;
  const gate = new Promise<void>(resolve => release = resolve);
  board.protocolSignInLost = async id => { entered++; await gate; return original(id); };
  try {
    const first = fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal: controller.signal }).catch(() => null);
    await until(() => entered === 1);
    controller.abort(); await first;
    const second = api(path, 'POST', input);
    await wait(100);
    release();
    assert.deepEqual(await second, { status: 200, value: { queued: false } });
    assert.equal(entered, 1);
    assert.deepEqual(await api(path, 'POST', { ...input, sessionId: 'stale' }), { status: 200, value: { queued: false } });
  } finally { release(); board.protocolSignInLost = original; }
});

test('protocol worker fences late writes and journals the accepted delivery id', async () => {
  const card = 'delivery-fence'; workers.push(card);
  assert.equal((await api('/api/sessions', 'POST', { name: card, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, card))?.state === 'idle');
  const { nativeId, worker } = (await protocolStatus(store, card))!;
  const probe = (deliveryId: string) => protocolRequest(store, card, { cmd: 'delivery', worker, deliveryId });
  const send = (deliveryId: string) => protocolRequest(store, card, { cmd: 'send', worker, nativeId, deliveryId, text: 'Once' });
  assert.equal((await probe('late')).refused, true);
  await assert.rejects(send('late'), /stale delivery/);
  assert.ok(nativeId && worker);
  const path = '/api/cards/' + card + '/sends/inspect-key';
  store.sendKeys[card + '\0inspect-key'] = { at: Date.now(), attempt: {
    transport: 'protocol', nativeId, worker, token: 'fresh', seq: 0, text: 'Once', files: [],
  } };
  assert.equal((await api(path)).value.state, 'uncertain');
  assert.deepEqual(await send('fresh'), { queued: false });
  assert.equal((await api(path)).value.state, 'delivered');
  await assert.rejects(send('fresh'), /stale delivery/);
  assert.equal((await probe('fresh')).queued, false);
  const receipts = async () => (await readFile(join(protocolDir(store, card), 'events.jsonl'), 'utf8')).split('\n').filter(line => line.includes('"deliveryId"'));
  await until(async () => (await receipts()).length > 0);
  assert.deepEqual((await receipts()).map(line => JSON.parse(line).deliveryId), ['fresh']);
});

test('uncertain handoff leaves the new terminal alive', async t => {
  const id = 'uncertain-handoff'; workers.push(id);
  const started = await api('/api/sessions', 'POST', { name: id, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'Original request', transport: 'protocol' });
  assert.equal(started.status, 201);
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  const send = board.sendMessageToPane.bind(board);
  t.mock.method(board, 'sendMessageToPane', async (...args: Parameters<typeof send>) => {
    await send(...args);
    throw new Error('delivery uncertain');
  });
  const result = await api(`/api/cards/${id}/harness`, 'POST', { agent: 'claude', model: 'fake-claude', transport: 'terminal' });
  assert.deepEqual([result.status, result.value.error], [409, 'delivery uncertain']);
  assert.equal(store.cards[id].transport, 'terminal');
  assert.equal((await tmux(config, ['display-message', '-p', '-t', '=' + id + ':', '#{pane_dead}'])).trim(), '0');
});

test('protocol to terminal returns both waiting messages after uncertain handoff', async t => {
  const id = 'handoff-tail'; workers.push(id);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'codex', model: 'fake-codex', account: 'codex-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text: 'long answer' })).status, 200);
  await until(async () => (await protocolStatus(store, id))?.state === 'busy');
  const messages = ['owner one', 'owner two'];
  for (const text of messages) assert.equal((await api(`/api/cards/${id}/send`, 'POST', { text })).value.queued, true);
  const lines: string[] = [];
  t.mock.method(board, 'sendMessageToPane', async (_id: string, line: string) => {
    lines.push(line);
    if (lines.length === 1) throw new Error('delivery uncertain');
  });
  const result = await api(`/api/cards/${id}/harness`, 'POST', { agent: 'claude', model: 'fake-claude', transport: 'terminal' });
  assert.deepEqual([result.status, result.value.error], [409, 'delivery uncertain']);
  assert.match(lines[0], /^\[FORGE_HARNESS_HANDOFF\]/);
  assert.deepEqual(lines.slice(1), []);
  const disk = new Store(store.path); await disk.load();
  assert.deepEqual(disk.cards[id].held?.map(m => [m.text, m.state]), messages.map(text => [text, 'not_sent']));
});

async function waitingWorker(id: string) {
  workers.push(id);
  assert.equal((await api('/api/sessions', 'POST', { name: id, agent: 'claude', model: 'fake-claude', account: 'claude-1', task: 'context', transport: 'protocol' })).status, 201);
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  await protocolRequest(store, id, { cmd: 'send', text: 'long answer' });
  assert.equal((await protocolRequest(store, id, { cmd: 'send', text: 'waiting' })).queued, true);
}

test('legacy prepare and cancel return the queue once and unblock sends', async () => {
  const id = 'switch-queued-legacy';
  await waitingWorker(id);
  const prepared = await protocolRequest(store, id, { cmd: 'prepareSwitch' });
  assert.deepEqual(prepared, { interrupted: true, queued: [{ text: 'waiting', files: [] }] });
  await assert.rejects(protocolRequest(store, id, { cmd: 'send', text: 'too early' }), /switch in progress/);
  await protocolRequest(store, id, { cmd: 'cancelSwitch', queued: prepared.queued });
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  await board.sendThreadMessage(id, 'next');
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  const page = await api('/api/cards/' + id + '/conversation');
  assert.deepEqual(page.value.events.filter((e: any) => e.k === 'user').map((e: any) => e.text).slice(-3), ['long answer', 'waiting', 'next']);
});

test('queue changed leaves delivery with the source and removes the held copy', async t => {
  const id = 'switch-queued-socket';
  await waitingWorker(id);
  const save = store.saveEdit.bind(store);
  let injected = false;
  t.mock.method(store, 'saveEdit', async (edit: Parameters<typeof save>[0]) => {
    await save(edit);
    if (injected || !store.cards[id].held) return;
    injected = true;
    await protocolRequest(store, id, { cmd: 'send', text: 'later' });
  });
  const result = await api('/api/cards/' + id + '/harness', 'POST', { agent: 'codex', transport: 'protocol' });
  assert.ok(injected);
  assert.deepEqual([result.status, result.value.error], [409, 'queue changed']);
  assert.deepEqual((await protocolStatus(store, id))?.queued, ['waiting', 'later']);
  await protocolRequest(store, id, { cmd: 'interrupt' });
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  const page = await api('/api/cards/' + id + '/conversation');
  assert.deepEqual(page.value.events.filter((e: any) => e.k === 'user').map((e: any) => e.text).slice(-3), ['long answer', 'waiting', 'later']);
  const disk = new Store(store.path); await disk.load();
  assert.equal(disk.cards[id].held, undefined);
  assert.equal(board.card(id)?.heldCount, undefined);
});

test('a peer gets a refusal during a switch that fails and can send afterwards', async t => {
  const id = 'switch-queued-peer';
  await waitingWorker(id);
  let refusal = '';
  t.mock.method(board, 'switchPreflight', async () => {
    await board.sendThreadMessage(id, 'too early').catch(error => { refusal = error.message; });
    throw new Error('preflight failed');
  });
  await assert.rejects(board.switchHarness(id, 'codex'), /preflight failed/);
  assert.equal(refusal, 'switch in progress');
  assert.deepEqual((await protocolStatus(store, id))?.queued, ['waiting']);
  await board.sendThreadMessage(id, 'later');
  assert.deepEqual((await protocolStatus(store, id))?.queued, ['waiting', 'later']);
});

test('a queued thread receipt follows the message through a harness switch', async () => {
  const id = 'receipt-switch', key = 'sample-switch';
  workers.push(id);
  await createSession(board, { name: id, agent: 'claude', account: 'claude-1', model: 'fake-claude', task: 'approve', transport: 'protocol' });
  await until(async () => (await protocolStatus(store, id))?.state === 'waiting');
  const call = async (action: string) => JSON.parse((await exec(process.execPath, [join(root, 'cli/forge'), 'thread', action, id,
    ...(action === 'send' ? ['context transfer'] : []), '--key', key, '--json'], {
    env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, FORJA_SESSION: '', TMUX: '', TMUX_PANE: '' },
  })).stdout);
  assert.equal((await call('send')).state, 'received');
  await board.switchHarness(id, 'codex', 'fake-codex');
  await until(async () => (await protocolStatus(store, id))?.state === 'idle');
  assert.equal((await call('status')).state, 'done');
  assert.equal((await call('send')).state, 'done');
  const rows = (await readFile(join(protocolDir(store, id), 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.filter(row => row.type === 'user' && row.text.endsWith('context transfer')).length, 1);
});
