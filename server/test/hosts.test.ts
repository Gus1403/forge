import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHttp } from '../src/http.js';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { protocolRequest, waitProtocolStopped } from '../src/protocol/client.js';
import { forgeThreadRequest } from '../src/forge-threads.js';
import WebSocket from 'ws';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const command = promisify(execFile);
async function waitFree(port: number) {
  await until(async () => new Promise<boolean>(resolve => { const probe = createServer(); probe.once('error', () => resolve(false)); probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true))); }), 120000);
}
async function until<T>(read: () => Promise<T | false>, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { const value = await read(); if (value) return value; await wait(50); } throw new Error('timed out'); }
const dir = await mkdtemp(join(tmpdir(), 'forja-hosts-'));
const fixture = join(import.meta.dirname, 'fixtures/fake-host-agent.mjs');
const tokenFile = join(dir, 'token'); const token = randomBytes(32).toString('hex');
await writeFile(tokenFile, token, { mode: 0o600 }); await chmod(fixture, 0o755);
process.env.FORJA_ALLOW_NO_AUTH = '1'; process.env.FORJA_PROTOCOL_NO_SYSTEMD = '1';
const boardConfig = (root: string): Omit<Config, 'listen' | 'auth'> => ({
  conversation: { enabled: true }, naming: { enabled: false }, sessionCwd: join(root, 'work'),
  boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], default: true, namePrefix: 'prog-' }, { id: 'customers', name: 'Customers', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], customers: true }],
  agents: { claude: { label: 'Claude', process: fixture, models: ['fake'], homesGlob: join(root, '.claude'), homeEnv: 'CLAUDE_CONFIG_DIR', launch: fixture, resume: `${fixture} --resume {id}` } },
});
const remoteRoot = join(dir, 'remote'), primaryRoot = join(dir, 'primary');
await mkdir(join(remoteRoot, '.claude', 'projects'), { recursive: true }); await mkdir(join(primaryRoot, '.claude', 'projects'), { recursive: true });
await mkdir(join(remoteRoot, 'work'), { recursive: true }); await mkdir(join(primaryRoot, 'work'), { recursive: true });
await writeFile(join(remoteRoot, 'work', 'same.txt'), 'same'); await writeFile(join(primaryRoot, 'work', 'same.txt'), 'same');
const remoteConfig = validate({ ...boardConfig(remoteRoot), listen: { host: '127.0.0.1', port: 4796 }, auth: { mode: 'none' }, hostMode: { id: 'vps', tokenFile } });
const remoteStore = new Store(join(remoteRoot, 'state.json')); await remoteStore.load(); const remoteBoard = new BoardService(remoteConfig, remoteStore); await remoteBoard.refresh();
await waitFree(4795); await waitFree(4796);
const remoteHttp = createHttp(remoteBoard); await new Promise<void>(resolve => remoteHttp.listen(4796, '127.0.0.1', resolve));
const primaryConfig = validate({ ...boardConfig(primaryRoot), listen: { host: '127.0.0.1', port: 4795 }, auth: { mode: 'none' }, hosts: [{ id: 'vps', label: 'VPS', url: 'http://127.0.0.1:4796/', tokenFile, homeMap: { local: primaryRoot, remote: remoteRoot } }] });
const primaryStore = new Store(join(primaryRoot, 'state.json')); await primaryStore.load(); const primaryBoard = new BoardService(primaryConfig, primaryStore); await primaryBoard.refresh();
const primaryHttp = createHttp(primaryBoard); await new Promise<void>(resolve => primaryHttp.listen(4795, '127.0.0.1', resolve));
const workers = [['remote', 'host-first'], ['primary', 'host-first-on-local']];
test('registry accepts only Tailscale host addresses and private host mode', () => {
  assert.doesNotThrow(() => validate({ ...boardConfig(primaryRoot), listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, hosts: [{ id: 'mac', label: 'Mac', url: 'http://100.64.1.2:4796/', tokenFile, homeMap: { local: primaryRoot, remote: remoteRoot } }] }));
  assert.throws(() => validate({ ...boardConfig(primaryRoot), listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, hosts: [{ id: 'mac', label: 'Mac', url: 'http://100.128.1.2:4796/', tokenFile }] }), /Host URL/);
  assert.throws(() => validate({ ...boardConfig(remoteRoot), listen: { host: '0.0.0.0', port: 4796 }, auth: { mode: 'none' }, hostMode: { id: 'mac', tokenFile } }), /Tailscale/);
});
async function api(path: string, method = 'GET', value?: unknown, auth?: string) {
  const response = await fetch(`http://127.0.0.1:4795${path}`, { method, headers: { ...(value === undefined ? {} : { 'content-type': 'application/json' }), ...(auth ? { authorization: auth } : {}) }, body: value === undefined ? undefined : JSON.stringify(value) });
  return { status: response.status, data: await response.json() };
}
after(async () => {
  for (const [side, id] of workers) { const store = side === 'remote' ? remoteStore : primaryStore; await protocolRequest(store, id, { cmd: 'stop' }).catch(() => {}); await waitProtocolStopped(store, id).catch(() => {}); }
  await new Promise<void>(resolve => primaryHttp.close(() => resolve()));
  await new Promise<void>(resolve => remoteHttp.close(() => resolve()));
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('host bearer auth, remembered creation, forwarded conversation and native-id move', async () => {
  const direct = await fetch('http://127.0.0.1:4796/api/state'); assert.equal(direct.status, 401);
  const wrong = await fetch('http://127.0.0.1:4796/api/state', { headers: { authorization: `Bearer ${'0'.repeat(64)}` } }); assert.equal(wrong.status, 401);
  const registry = await api('/api/hosts'); assert.deepEqual(registry.data.hosts.map((host: { id: string }) => host.id), ['local', 'vps']);
  const created = await api('/api/sessions', 'POST', { name: 'host-first', agent: 'claude', model: 'fake', task: 'first', transport: 'protocol', host: 'vps' });
  assert.equal(created.status, 201); assert.equal(created.data.host, 'vps');
  const nativeId = created.data.sessionId;
  await until(async () => { const state = await api('/api/state'); return state.data.cards.some((card: { id: string; host: string }) => card.id === 'host-first' && card.host === 'vps'); });
  await until(async () => (await api('/api/cards/host-first/conversation')).data.events?.some((event: { md?: string }) => event.md === 'seen:first'));
  assert.equal((await api('/api/hosts')).data.default, 'vps');
  assert.equal((await api('/api/cards/host-first/send', 'POST', { text: 'second', idempotencyKey: 'move-message' })).status, 200);
  await until(async () => (await api('/api/cards/host-first/conversation')).data.events?.some((event: { md?: string }) => event.md === 'seen:first|second'));
  const stream = await fetch('http://127.0.0.1:4795/api/events?conversation=host-first&only=conversation');
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader(); const firstFrame = await reader.read(); assert.match(Buffer.from(firstFrame.value || []).toString(), /event: conversation/);
  await reader.cancel().catch(() => {});
  const terminal = new WebSocket('ws://127.0.0.1:4795/ws/term?card=host-first', { origin: 'http://127.0.0.1:4795' });
  // a protocol thread's terminal sends its size first (a text frame), then the readable log (binary)
  const terminalText = await new Promise<string>((resolve, reject) => { terminal.on('message', (data, binary) => { if (binary) resolve(data.toString()); }); terminal.once('error', reject); });
  assert.match(terminalText, /seen:first/); terminal.close();
  await until(async () => { await remoteBoard.refresh(); return remoteBoard.card('host-first')?.activity.state === 'none'; });
  const moved = await api('/api/cards/host-first/move', 'POST', { host: 'local' });
  assert.equal(moved.status, 200, JSON.stringify(moved.data)); assert.equal(moved.data.newId, 'host-first-on-local');
  assert.equal(primaryBoard.store.cards['host-first-on-local'].resumeId, nativeId);
  assert.deepEqual(remoteBoard.store.cards['host-first'].movedTo, { host: 'local', id: 'host-first-on-local' });
  assert.equal((await api('/api/cards/host-first-on-local/send', 'POST', { text: 'third' })).status, 200);
  await until(async () => (await api('/api/cards/host-first-on-local/conversation')).data.events?.some((event: { md?: string }) => event.md === 'seen:first|second|third'));
  for (const id of ['host-first', 'host-first-on-local']) {
    const status = await api('/api/cards/' + id + '/sends/move-message');
    assert.equal(status.status, 200);
    assert.equal(status.data.state, 'delivered');
    assert.ok(Date.parse(status.data.keysSince));
  }
  const all = await api('/api/hosts/vps/move-all', 'POST', { to: 'local' }); assert.equal(all.status, 200); assert.equal(all.data.results.length, 0);
});

test('remembered host, failed copy rollback, and serial move-all', async () => {
  const created = await api('/api/sessions', 'POST', { name: 'rollback-one', agent: 'claude', model: 'fake', task: 'before', transport: 'protocol' });
  assert.equal(created.status, 201); assert.equal(created.data.host, 'vps'); workers.push(['remote', 'rollback-one'], ['primary', 'rollback-one-on-local']);
  await until(async () => (await api('/api/cards/rollback-one/conversation')).data.events?.some((event: { md?: string }) => event.md === 'seen:before'));
  await until(async () => { await remoteBoard.refresh(); return remoteBoard.card('rollback-one')?.activity.state === 'none'; });
  const id = created.data.sessionId;
  const beforeSleep = remoteBoard.store.cards['rollback-one'].sleptAt;
  const collision = join(primaryRoot, '.claude', 'projects', join(primaryRoot, 'work').replaceAll('/', '-'), `${id}.jsonl`);
  await mkdir(join(primaryRoot, '.claude', 'projects', join(primaryRoot, 'work').replaceAll('/', '-')), { recursive: true });
  await writeFile(collision, 'different content', { mode: 0o600 });
  const failed = await api('/api/cards/rollback-one/move', 'POST', { host: 'local' }); assert.equal(failed.status, 409);
  assert.equal(remoteBoard.store.cards['rollback-one'].resumeId, id);
  assert.equal(remoteBoard.store.cards['rollback-one'].sleptAt, beforeSleep);
  await until(async () => { await remoteBoard.refresh(); return remoteBoard.card('rollback-one')?.agentState === 'idle'; });
  await rm(collision);
  const moved = await api('/api/hosts/vps/move-all', 'POST', { to: 'local' });
  assert.equal(moved.status, 200); assert.deepEqual(moved.data.results.map((item: { id: string; ok: boolean }) => [item.id, item.ok]), [['rollback-one', true]]);
  assert.equal(primaryBoard.store.cards['rollback-one-on-local'].resumeId, id);
});

test('move-all reports a working thread without stopping it', async () => {
  const created = await api('/api/sessions', 'POST', { name: 'busy-one', agent: 'claude', model: 'fake', task: 'hold', transport: 'protocol', host: 'vps' });
  assert.equal(created.status, 201); workers.push(['remote', 'busy-one'], ['primary', 'busy-one-on-local']);
  await until(async () => { await remoteBoard.refresh(); return remoteBoard.card('busy-one')?.activity.state === 'turn'; });
  const all = await api('/api/hosts/vps/move-all', 'POST', { to: 'local' });
  assert.equal(all.status, 200);
  assert.deepEqual(all.data.results.map((item: { id: string; ok: boolean; error?: string }) => [item.id, item.ok, item.error]), [['busy-one', false, 'agent working']]);
  assert.equal(remoteBoard.card('busy-one')?.agentState, 'busy');
});

test('forge thread new and move use the chosen host', async () => {
  const created = await forgeThreadRequest(primaryBoard, 'new', { text: 'cli first', name: 'cli-host', agent: 'claude', host: 'vps' });
  assert.equal((created.data as { host: string }).host, 'vps');
  assert.equal((created.data as { name: string }).name, 'cli-host');
  assert.equal((created.data as { transport: string }).transport, 'protocol');
  workers.push(['remote', 'prog-cli-host'], ['primary', 'prog-cli-host-on-local']);
  await until(async () => (await api('/api/cards/prog-cli-host/conversation')).data.events?.some((event: { md?: string }) => event.md === 'seen:cli first'));
  await until(async () => { await remoteBoard.refresh(); return remoteBoard.card('prog-cli-host')?.activity.state === 'none'; });
  const moved = await forgeThreadRequest(primaryBoard, 'move', { ref: 'prog-cli-host', host: 'local' });
  assert.equal((moved.data as { newId: string }).newId, 'prog-cli-host-on-local');
  const shown = await forgeThreadRequest(primaryBoard, 'show', { ref: 'prog-cli-host-on-local' });
  assert.equal((shown.data as { host: string }).host, 'local');
});

test('moving a linked Git worktree keeps its branch and uncommitted work usable', async () => {
  const repository = join(remoteRoot, 'git-main'), cwd = join(remoteRoot, 'git-work');
  await mkdir(repository);
  await command('git', ['init', '-q', repository]);
  await writeFile(join(repository, 'tracked.txt'), 'original');
  await command('git', ['-C', repository, 'add', 'tracked.txt']);
  await command('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'first']);
  await command('git', ['-C', repository, 'worktree', 'add', '-q', '-b', 'move-branch', cwd]);
  await writeFile(join(cwd, 'tracked.txt'), 'changed');
  const previous = remoteBoard.config.sessionCwd;
  remoteBoard.config.sessionCwd = cwd;
  try {
    const created = await api('/api/sessions', 'POST', { name: 'git-worktree', agent: 'claude', model: 'fake', task: 'git first', transport: 'protocol', host: 'vps' });
    assert.equal(created.status, 201);
    workers.push(['remote', 'git-worktree'], ['primary', 'git-worktree-on-local']);
    await until(async () => (await api('/api/cards/git-worktree/conversation')).data.events?.some((event: { md?: string }) => event.md === 'seen:git first'));
    await until(async () => { await remoteBoard.refresh(); return remoteBoard.card('git-worktree')?.activity.state === 'none'; });
    const moved = await api('/api/cards/git-worktree/move', 'POST', { host: 'local' });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    const target = join(primaryRoot, 'git-work');
    assert.equal((await command('git', ['-C', target, 'rev-parse', '--show-toplevel'])).stdout.trim(), target);
    assert.equal((await command('git', ['-C', target, 'branch', '--show-current'])).stdout.trim(), 'move-branch');
    assert.match((await command('git', ['-C', target, 'status', '--porcelain'])).stdout, / M tracked\.txt/);
  } finally { remoteBoard.config.sessionCwd = previous; }
});

test('move-all leaves archived threads closed where they are and reports them', async () => {
  for (const name of ['archived-one', 'resting-one']) {
    const created = await api('/api/sessions', 'POST', { name, agent: 'claude', model: 'fake', task: 'before', transport: 'protocol', host: 'vps' });
    assert.equal(created.status, 201); workers.push(['remote', name], ['primary', `${name}-on-local`]);
    await until(async () => (await api(`/api/cards/${name}/conversation`)).data.events?.some((event: { md?: string }) => event.md === 'seen:before'));
    await until(async () => { await remoteBoard.refresh(); return remoteBoard.card(name)?.activity.state === 'none'; });
  }
  await remoteBoard.closeCard('archived-one');
  const before = { ...remoteBoard.store.cards['archived-one'] };
  assert.ok(before.closedAt);
  const all = await api('/api/hosts/vps/move-all', 'POST', { to: 'local' });
  assert.equal(all.status, 200);
  const rows = Object.fromEntries(all.data.results.map((item: { id: string }) => [item.id, item]));
  assert.equal(rows['resting-one'].ok, true, JSON.stringify(rows['resting-one']));
  assert.deepEqual(rows['archived-one'], { id: 'archived-one', ok: false, skipped: true, error: 'archived' });
  await remoteBoard.refresh(); await primaryBoard.refresh();
  assert.deepEqual(remoteBoard.store.cards['archived-one'], before);
  assert.equal(remoteBoard.card('archived-one')?.agentState, 'gone');
  assert.equal(primaryBoard.store.cards['archived-one-on-local'], undefined);
});

test('move-all leaves a quiet customer thread that the board shows archived', async () => {
  const hook = join(dir, 'customer-status');
  const lastAt = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
  await writeFile(hook, `#!/bin/sh\necho '${JSON.stringify({ sessions: { 'quiet-one': { name: 'Quiet', lastFrom: 'us', lastAt, lastText: 'bye' } } })}'\n`, { mode: 0o755 });
  const previous = remoteBoard.config.hooks;
  remoteBoard.config.hooks = { customerStatus: hook };
  try {
    const created = await api('/api/sessions', 'POST', { name: 'quiet-one', agent: 'claude', model: 'fake', task: 'before', transport: 'protocol', host: 'vps' });
    assert.equal(created.status, 201); workers.push(['remote', 'quiet-one'], ['primary', 'quiet-one-on-local']);
    const quiet = await until(async () => { await remoteBoard.refresh(); const card = remoteBoard.card('quiet-one'); return card?.agentState === 'idle' && card.activity.state === 'none' && card.column === 3 && card; });
    assert.equal(quiet.board, 'customers'); assert.ok(!quiet.closedAt);
    const all = await api('/api/hosts/vps/move-all', 'POST', { to: 'local' });
    assert.deepEqual(all.data.results.find((item: { id: string }) => item.id === 'quiet-one'), { id: 'quiet-one', ok: false, skipped: true, error: 'archived' });
    assert.equal(primaryBoard.store.cards['quiet-one-on-local'], undefined);
    assert.equal(remoteBoard.card('quiet-one')?.agentState, 'idle');
  } finally { remoteBoard.config.hooks = previous; }
});

test('move-all skips a thread archived while an earlier one was moving', async () => {
  for (const name of ['serial-first', 'serial-second']) {
    const created = await api('/api/sessions', 'POST', { name, agent: 'claude', model: 'fake', task: 'before', transport: 'protocol', host: 'vps' });
    assert.equal(created.status, 201); workers.push(['remote', name], ['primary', `${name}-on-local`]);
    await until(async () => { await remoteBoard.refresh(); return remoteBoard.card(name)?.agentState === 'idle' && remoteBoard.card(name)?.activity.state === 'none'; });
  }
  const all = api('/api/hosts/vps/move-all', 'POST', { to: 'local' });
  const taken = await until(async () => ['serial-first', 'serial-second'].find(id => remoteBoard.store.cards[id].sleptAt) || false);
  const other = taken === 'serial-first' ? 'serial-second' : 'serial-first';
  await remoteBoard.closeCard(other);
  const rows = Object.fromEntries((await all).data.results.map((item: { id: string }) => [item.id, item]));
  assert.equal(rows[taken].ok, true, JSON.stringify(rows[taken]));
  assert.deepEqual(rows[other], { id: other, ok: false, skipped: true, error: 'archived' });
  assert.ok(remoteBoard.store.cards[other].closedAt);
  assert.equal(primaryBoard.store.cards[`${other}-on-local`], undefined);
});

test('remote thread send and status share one attributed receipt', async () => {
  const created = await forgeThreadRequest(primaryBoard, 'new', { text: 'ready', name: 'parcel', agent: 'claude', host: 'vps' });
  const ref = (created.data as { id: string }).id, key = 'parcel-1234';
  workers.push(['remote', ref]);
  const sender = { ...primaryBoard.card(ref)!, id: 'source', name: 'Source' };
  const call = (action: string) => forgeThreadRequest(primaryBoard, action, { ref, key, text: 'inspect' }, sender.id, sender);
  await call('send');
  await call('send');
  await until(async () => ((await call('status')).data as { state: string }).state === 'done');
  const log = await readFile(join(remoteRoot, 'protocol', ref, 'events.jsonl'), 'utf8');
  assert.equal(log.split('\n').filter(line => line && JSON.parse(line).type === 'user' && JSON.parse(line).text === '[de Source (source)] inspect').length, 1);
});
