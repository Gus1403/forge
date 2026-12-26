import { writeFault } from './write-fault.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateKeyPair, SignJWT } from 'jose';
import { nextRunAt, validateSchedule } from '../src/automation-schedule.js';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { tmux } from '../src/tmux.js';
import { signedOutScreen } from '../src/claude-screen.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-auto-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const exec = promisify(execFile);
const cli = join(import.meta.dirname, '..', '..', 'cli', 'forja');
let root: string, fake: string, account: string;
const wait = async (predicate: () => boolean | Promise<boolean>) => { for (let i = 0; i < 100; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 50)); } throw new Error('timed out'); };

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'forja-auto-'));
  account = join(root, 'accounts', 'fakeagent-1'); await mkdir(account, { recursive: true });
  fake = join(root, 'fakeagent');
  await writeFile(fake, '#!/bin/sh\nprintf "READY\\n"\nwhile IFS= read -r line; do printf "ECHO:%s\\n" "$line"; done\n'); await chmod(fake, 0o755);
});
after(async () => { await exec('tmux', ['-L', process.env.FORJA_TMUX_SOCKET!, 'kill-server']).catch(() => {}); if (root) await rm(root, { recursive: true, force: true }); });

async function fixture(name: string, mode: 'off' | 'log' | 'on' = 'off') {
  const dir = join(root, name); await mkdir(dir, { recursive: true });
  let at = '2026-11-12T12:00:00.000Z';
  const config: Config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, automations: { scheduler: mode, dataDir: dir },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }, { id: 'routines', name: 'Automatizaciones', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true }],
    agents: { fake: { label: 'Fake', process: 'fakeagent', models: ['test'], homesGlob: join(root, 'accounts', '*'), homeEnv: 'FAKE_HOME', launch: `${fake} --model {model}` } },
    agentSocket: join(dir, 'agent.sock'), sessionCwd: dir, timezone: 'UTC' });
  const store = new Store(join(dir, 'state.json')); await store.load();
  const board = new BoardService(config, store, () => new Date(at)); await board.refresh();
  return { board, config, dir, set: (value: string) => { at = value; } };
}
const input = (name: string, schedule: object = { kind: 'manual' }) => ({ name, schedule, agent: 'fake', model: 'test', instructions: `Do ${name}.` });

async function blockedScheduled(name: string, maxRunMinutes = 20, mode: 'on' | 'log' = 'on') {
  const f = await fixture(name, mode);
  const item = await f.board.automations.create({ ...input(name, { kind: 'cron', cron: '1 12 * * *', timezone: 'UTC' }), maxRunMinutes });
  await f.board.automations.run(item.id);
  await f.board.automations.done(item.id, 'ok', 'Primed');
  await f.board.automations.edit(item.id, { threadMode: 'new' });
  f.board.card(`routine-${item.id}`)!.agent = 'claude';
  return { ...f, item };
}

test('scheduled screen block waits, retries on a later tick and keeps the original slot', async () => {
  const f = await blockedScheduled('retry-start');
  f.set('2026-11-12T12:01:00.000Z'); await f.board.automations.tick();
  const row = f.board.store.automations[f.item.id].lastRun!;
  assert.equal(row.status, 'waiting');
  assert.equal(row.scheduledAt, '2026-11-12T12:01:00.000Z');
  assert.equal(row.summary, 'Esperando a que la sesión esté libre');
  assert.equal(f.board.card(`routine-${f.item.id}`)?.lastSummary, row.summary);
  assert.equal(f.board.card(`routine-${f.item.id}`)?.waitingSince, row.scheduledAt);
  assert.equal(f.board.store.automations[f.item.id].nextRunAt, '2026-11-13T12:01:00.000Z');
  f.set('2026-11-12T12:09:00.000Z'); await f.board.automations.tick();
  assert.equal(row.status, 'waiting');
  // A free composer lets the same scheduled row start on the next eligible tick.
  f.board.store.automations[f.item.id].threadMode = 'same';
  f.board.card(`routine-${f.item.id}`)!.agent = 'fake';
  f.set('2026-11-12T12:11:00.000Z'); await f.board.automations.tick();
  assert.equal(row.status, 'running');
  assert.equal(f.board.card(`routine-${f.item.id}`)?.waitingSince, null);
  assert.equal(row.scheduledAt, '2026-11-12T12:01:00.000Z');
  assert.equal(f.board.store.automationRuns[f.item.id].length, 2);
  assert.equal(f.board.store.automations[f.item.id].nextRunAt, '2026-11-13T12:01:00.000Z');
});

test('a blocked Claude retry returns from tick and lets the next due automation start', async () => {
  const f = await blockedScheduled('nonblocking-retry', 20);
  const next = await f.board.automations.create(input('next-due', { kind: 'cron', cron: '11 12 * * *', timezone: 'UTC' }));
  f.board.card(`routine-${f.item.id}`)!.agent = 'claude';
  f.set('2026-11-12T12:01:00.000Z'); await f.board.automations.tick();
  const pending = f.board.store.automations[f.item.id].lastRun!;
  assert.equal(pending.status, 'waiting');
  f.board.store.automations[f.item.id].threadMode = 'same';
  f.board.card(`routine-${f.item.id}`)!.agent = 'claude';
  f.board.config.routines!.find(routine => routine.id === f.item.id)!.agent = 'claude';
  const previous = process.env.FORJA_DRAFT_WAIT_MS;
  process.env.FORJA_DRAFT_WAIT_MS = '10000';
  try {
    f.set('2026-11-12T12:11:00.000Z');
    const started = Date.now();
    await f.board.automations.tick();
    assert.ok(Date.now() - started < 8000, `a blocked retry must not wait for the draft timeout (${Date.now() - started} ms)`);
    assert.equal(pending.status, 'waiting');
    assert.equal(f.board.store.automations[next.id].lastRun?.status, 'running');
  } finally {
    if (previous === undefined) delete process.env.FORJA_DRAFT_WAIT_MS;
    else process.env.FORJA_DRAFT_WAIT_MS = previous;
  }
});

test('a retried run types the same prompt as its first attempt, so the text a lost Enter left in the box is its own', async () => {
  const f = await blockedScheduled('stable-prompt', 60);
  const routine = () => f.board.config.routines!.find(item => item.id === f.item.id)!;
  const attempt = async (at: string) => {
    f.board.card(`routine-${f.item.id}`)!.agent = 'claude'; routine().agent = 'claude';
    f.set(at); await f.board.automations.tick();
    assert.equal(f.board.store.automations[f.item.id].lastRun?.status, 'waiting');
    return routine().prompt;
  };
  await attempt('2026-11-12T12:01:00.000Z');
  f.board.store.automations[f.item.id].threadMode = 'same';
  const previous = process.env.FORJA_DRAFT_WAIT_MS;
  process.env.FORJA_DRAFT_WAIT_MS = '0';
  try {
    const first = await attempt('2026-11-12T12:11:00.000Z');
    assert.match(first ?? '', /Ejecución 2 · 2026-11-12T12:01:00\.000Z/);
    assert.equal(await attempt('2026-11-12T12:21:00.000Z'), first);
  } finally {
    if (previous === undefined) delete process.env.FORJA_DRAFT_WAIT_MS;
    else process.env.FORJA_DRAFT_WAIT_MS = previous;
  }
});

test('blocked scheduled start fails only after its original max-run window and counts once per expired slot', async () => {
  const f = await blockedScheduled('retry-expiry', 20);
  for (let day = 12; day <= 14; day++) {
    f.board.card(`routine-${f.item.id}`)!.agent = 'claude';
    f.set(`2026-11-${day}T12:01:00.000Z`); await f.board.automations.tick();
    assert.equal(f.board.store.automations[f.item.id].lastRun?.status, 'waiting');
    f.set(`2026-11-${day}T12:21:01.000Z`); await f.board.automations.tick();
    assert.equal(f.board.store.automations[f.item.id].lastRun?.status, 'failed');
    assert.equal(f.board.store.automations[f.item.id].lastRun?.summary, 'No inició: la sesión quedó en una pantalla que no es el chat');
    assert.equal(f.board.store.automations[f.item.id].consecutiveFailures, day - 11);
    assert.equal(f.board.store.automations[f.item.id].enabled, day < 14);
    assert.equal(f.board.card(`routine-${f.item.id}`)?.need, 'stuck');
  }
  assert.equal(f.board.store.automations[f.item.id].nextRunAt, null);
});

// Another program (an account mover) resumes a routine's Claude in its own pane under another account: Claude then asks
// to trust the folder, or whose account the thread is. The run answers both the way a wake does and goes on to send.
test('a routine left on the folder-trust or account choice is walked to its composer and its run goes on', async () => {
  const trust = await readFile(new URL('./fixtures/claude-screens/folder-trust.txt', import.meta.url));
  const composer = await readFile(new URL('./fixtures/claude-screens/composer-default.txt', import.meta.url));
  // The real prompt's text above its two choices (Claude 2.1.352, "No, exit" selected first).
  const plain = trust.toString().replace(/\x1b\][^\x1b]*\x1b\\/g, '').replace(/\x1b\[[0-9;]*m/g, '').split('\n');
  const head = plain.slice(0, plain.findIndex(line => line.includes('No, exit')));
  const fakeClaude = (keys: string, start: 'trust' | 'owner') => `import { appendFileSync } from 'node:fs';
const rule = '▔'.repeat(60);
const owner = ['Exit Claude Code', 'Change login', 'Copy to ops@example.com and continue'];
const confirm = ['Continue', 'Go Back'];
let screen = '${start}', at = 0;
const rows = (list, sel) => list.map((row, i) => (i === sel ? '  ❯ ' : '    ') + row).join('\\n');
function draw() {
  process.stdout.write('\\x1b[2J\\x1b[H');
  if (screen === 'composer') return process.stdout.write(Buffer.from('${composer.toString('base64')}', 'base64'));
  const body = screen === 'trust' ? [...${JSON.stringify(head)}, rows(['No, exit', 'Yes, I trust this folder'], at), '', '  enter to confirm · esc to cancel']
    : screen === 'owner'
    ? ['', rule, '  This session belongs to another account', '', '  Started as    another account', '  Logged in as  ops@example.com', '', rows(owner, at), '', '  enter to confirm · esc to exit']
    : ['', rule, '  Copy this session to ops@example.com?', '', rows(confirm, at), '', '  enter to confirm · esc to cancel'];
  process.stdout.write(body.join('\\n'));
}
draw();
process.stdin.setRawMode(true); process.stdin.resume();
process.stdin.on('data', data => {
  if (screen === 'composer') return;
  appendFileSync('${keys}', data);
  const s = data.toString(), list = screen === 'trust' ? ['No, exit', 'Yes, I trust this folder'] : screen === 'owner' ? owner : confirm;
  if (/\\x1b[\\[O]B/.test(s)) at = Math.min(at + 1, list.length - 1);
  else if (/\\x1b[\\[O]A/.test(s)) at = Math.max(at - 1, 0);
  else if (s.includes('\\r')) {
    if (screen === 'trust' && at === 1 || screen === 'confirm' && at === 0) screen = 'composer';
    else if (screen === 'owner' && at === 2) { screen = 'confirm'; at = 1; }
    else process.exit(3);
  }
  draw();
});`;
  for (const [start, expected, replaced] of [['trust', 'DE', false], ['owner', 'DDEUE', false], ['trust', 'DE', true]] as const) {
    const f = await blockedScheduled(`walk-${start}${replaced ? '-replaced' : ''}`, 60);
    f.config.agents.claude = { ...f.config.agents.fake, process: 'claude' };
    f.board.store.automations[f.item.id].threadMode = 'same';
    const routine = f.board.config.routines!.find(item => item.id === f.item.id)!;
    let pane = f.board.pane(`routine-${f.item.id}`)!.id;
    const keys = join(f.dir, 'keys'), script = join(f.dir, 'claude');
    await writeFile(keys, ''); await writeFile(script, `#!${process.execPath}\n` + fakeClaude(keys, start)); await chmod(script, 0o755);
    if (replaced) { // the whole session is new, and the board has not looked since
      const gone = pane;
      await tmux(f.config, ['new-session', '-d', '-s', `${f.item.session}-next`, '-x', '170', '-y', '46', `exec '${script}'`]);
      await tmux(f.config, ['kill-session', '-t', `=${f.item.session}`]); await tmux(f.config, ['rename-session', '-t', `=${f.item.session}-next`, f.item.session]);
      pane = (await tmux(f.config, ['display-message', '-p', '-t', `=${f.item.session}:`, '#{pane_id}'])).trim(); assert.notEqual(pane, gone);
    } else {
      await tmux(f.config, ['resize-window', '-t', pane, '-x', '170', '-y', '46']);
      await tmux(f.config, ['respawn-pane', '-k', '-t', pane, `exec '${script}'`]);
    }
    await wait(async () => /enter to confirm/.test(await tmux(f.config, ['capture-pane', '-p', '-t', pane])));
    f.board.store.automations[f.item.id].agent = 'claude'; f.board.card(`routine-${f.item.id}`)!.agent = 'claude'; routine.agent = 'claude';
    f.set('2026-11-12T12:01:00.000Z'); await f.board.automations.tick();
    const pressed = (await readFile(keys, 'utf8')).replace(/\x1b[[O]B/g, 'D').replace(/\x1b[[O]A/g, 'U').replace(/\r/g, 'E');
    assert.equal(pressed, expected, 'trust: down to "Yes, I trust this folder" and confirm; account: copy and continue; never exit');
    const item = f.board.automations.get(f.item.id);
    assert.notEqual(item.lastRun?.status, 'failed', item.lastRun?.summary);
    assert.equal(item.consecutiveFailures, 0);
  }
});

test('a pending run keeps the next regular slot and records overlap without losing its retry', async () => {
  const f = await blockedScheduled('retry-overlap', 1800);
  f.set('2026-11-12T12:01:00.000Z'); await f.board.automations.tick();
  f.board.card(`routine-${f.item.id}`)!.agent = 'claude';
  f.set('2026-11-13T12:01:00.000Z'); await f.board.automations.tick();
  assert.deepEqual(f.board.store.automationRuns[f.item.id].slice(-2).map(row => row.status), ['waiting', 'skipped']);
  assert.equal(f.board.store.automations[f.item.id].nextRunAt, '2026-11-14T12:01:00.000Z');
  assert.equal(f.board.card(`routine-${f.item.id}`)?.waitingSince, '2026-11-12T12:01:00.000Z');
  f.board.store.automations[f.item.id].threadMode = 'same';
  f.board.card(`routine-${f.item.id}`)!.agent = 'fake';
  f.set('2026-11-13T12:11:00.000Z'); await f.board.automations.tick();
  assert.equal(f.board.store.automationRuns[f.item.id][1].status, 'running');
  assert.equal(f.board.store.automationRuns[f.item.id][1].scheduledAt, '2026-11-12T12:01:00.000Z');
  assert.ok((await tmux(f.config, ['capture-pane', '-p', '-t', `=${f.item.session}:`])).includes('Ejecución 2'));
});

test('the daily wrapper retries a blocked agent run in log mode after restart with its context', async () => {
  const f = await blockedScheduled('wrapper-retry', 20, 'log');
  await assert.rejects(f.board.automations.run(f.item.id, 'agent', null, 'wrapper evidence context'), /screen blocked/);
  assert.equal(f.board.store.automations[f.item.id].lastRun?.status, 'waiting');
  assert.equal(f.board.store.automations[f.item.id].lastRun?.scheduledAt, null);
  assert.equal('retryContext' in (await f.board.automations.detail(f.item.id)).runs[0], false);
  const saved = new Store(join(f.dir, 'state.json')); await saved.load();
  let at = '2026-11-12T12:09:00.000Z';
  const board = new BoardService(f.config, saved, () => new Date(at)); await board.refresh();
  await board.automations.tick();
  assert.equal(saved.automations[f.item.id].lastRun?.status, 'waiting');
  saved.automations[f.item.id].threadMode = 'same';
  board.card(`routine-${f.item.id}`)!.agent = 'fake';
  at = '2026-11-12T12:11:00.000Z';
  await wait(async () => { await board.automations.tick(); return saved.automations[f.item.id].lastRun?.status === 'running'; });
  const row = saved.automations[f.item.id].lastRun!;
  assert.equal(row.status, 'running'); assert.equal(row.trigger, 'agent'); assert.equal(row.scheduledAt, null);
  assert.equal(saved.automations[f.item.id].consecutiveFailures, 0);
  assert.ok((await tmux(f.config, ['capture-pane', '-p', '-t', `=${f.item.session}:`])).includes('wrapper evidence context'));
});

test('a blocked wrapper start counts once at expiry toward auto-pause', async () => {
  const f = await blockedScheduled('wrapper-expiry', 20, 'log');
  for (let day = 12; day <= 14; day++) {
    f.board.card(`routine-${f.item.id}`)!.agent = 'claude';
    f.set(`2026-11-${day}T12:00:00.000Z`);
    await assert.rejects(f.board.automations.run(f.item.id, 'agent', null, `day ${day}`), /screen blocked/);
    assert.equal(f.board.store.automations[f.item.id].lastRun?.status, 'waiting');
    f.set(`2026-11-${day}T12:21:00.000Z`); await f.board.automations.tick();
    assert.equal(f.board.store.automations[f.item.id].lastRun?.status, 'failed');
    assert.equal(f.board.store.automations[f.item.id].consecutiveFailures, day - 11);
    assert.equal(f.board.store.automations[f.item.id].enabled, day < 14);
    assert.equal(f.board.card(`routine-${f.item.id}`)?.need, 'stuck');
  }
});

test('cron computes civil time across DST, month ends, lists, ranges and steps', () => {
  const cases: [string, string, string, string][] = [
    ['30 2 * * *', 'America/New_York', '2026-03-07T07:30:00Z', '2026-03-08T07:00:00.000Z'],
    ['30 1 * * *', 'America/New_York', '2026-11-01T05:30:00Z', '2026-11-02T06:30:00.000Z'],
    ['30 2 * * *', 'America/Mexico_City', '2026-03-07T08:30:00Z', '2026-03-08T08:30:00.000Z'],
    ['0 0 31 * *', 'UTC', '2026-04-30T00:00:00Z', '2026-05-31T00:00:00.000Z'],
    ['*/15 9-10 * * 1,3,5', 'UTC', '2026-11-11T09:00:00Z', '2026-11-11T09:15:00.000Z'],
  ];
  for (const [cron, timezone, after, expected] of cases) assert.equal(nextRunAt(validateSchedule({ kind: 'cron', cron, timezone }), new Date(after)), expected, cron);
  assert.throws(() => validateSchedule({ kind: 'cron', cron: '*/0 * * * *', timezone: 'UTC' }), /invalid cron/);
});

test('API CRUD persists file instructions, gives list length, preserves legacy card shape, archives directory', async () => {
  const f = await fixture('crud');
  const http = createHttp(f.board); await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const api = async (path: string, method = 'GET', value?: object) => { const res = await fetch(url + path, { method, headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: value ? JSON.stringify(value) : undefined }); return { status: res.status, data: res.status === 204 ? null : await res.json() }; };
  try {
    const created = await api('/api/automations', 'POST', input('Daily report'));
    assert.equal(created.status, 201); const { id, dir } = created.data;
    assert.equal(await readFile(join(dir, 'instructions.md'), 'utf8'), 'Do Daily report.');
    assert.equal(await readFile(join(dir, 'notes.md'), 'utf8'), '');
    assert.equal((await stat(join(dir, 'runs'))).isDirectory(), true);
    const listed = (await api('/api/automations')).data.automations[0];
    assert.equal(listed.instructionsLength, Buffer.byteLength('Do Daily report.')); assert.equal('instructions' in listed, false);
    assert.equal(f.board.card(`routine-${id}`)?.kind, 'routine'); assert.equal(f.board.card(`routine-${id}`)?.title, 'Daily report');
    assert.equal(f.board.state.boards.find(board => board.routines)?.name, 'Automatizaciones');
    const edited = await api(`/api/automations/${id}`, 'PATCH', { instructions: 'New body', name: 'Morning report' });
    assert.equal(edited.data.instructions, 'New body'); assert.equal((await api(`/api/automations/${id}`)).data.instructions, 'New body');
    assert.equal((await api(`/api/automations/${id}/pause`, 'POST')).data.enabled, false);
    assert.equal((await api(`/api/automations/${id}/resume`, 'POST')).data.enabled, true);
    assert.equal((await api(`/api/automations/${id}`, 'DELETE')).status, 204);
    assert.equal((await api(`/api/automations/${id}`)).status, 404);
    const deleted = join(f.dir, 'automations', '.deleted');
    assert.ok((await readdir(deleted)).some(entry => entry.startsWith(id + '-')));
  } finally { await new Promise<void>(resolve => http.close(() => resolve())); }
});

test('log scheduler records due instant once and starts no agent; overlap skips and timeout leaves pane alone', async () => {
  const shadow = await fixture('shadow', 'log');
  const item = await shadow.board.automations.create(input('Shadow', { kind: 'cron', cron: '1 12 * * *', timezone: 'UTC' }));
  shadow.set('2026-11-12T12:01:00.000Z'); await shadow.board.automations.tick(); await shadow.board.automations.tick();
  const lines = (await readFile(join(shadow.dir, 'automations.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1); assert.equal(JSON.parse(lines[0]).id, item.id); assert.equal(shadow.board.store.automationRuns[item.id].length, 0);
  assert.equal(shadow.board.card(`routine-${item.id}`)?.session, null);
  const f = await fixture('overlap', 'on');
  const active = await f.board.automations.create({ ...input('Active', { kind: 'cron', cron: '* * * * *', timezone: 'UTC' }), maxRunMinutes: 1 });
  await f.board.automations.start(active.id);
  f.set('2026-11-12T12:01:00.000Z'); await f.board.automations.tick();
  assert.deepEqual(f.board.store.automationRuns[active.id].map(row => row.status), ['running', 'skipped']);
  f.set('2026-11-12T12:01:01.000Z'); await f.board.automations.tick();
  assert.equal(f.board.store.automationRuns[active.id][0].status, 'timeout');
  assert.equal(f.board.store.automations[active.id].consecutiveFailures, 1);
  assert.equal(f.board.card(`routine-${active.id}`)?.lastStatus, 'failed');
  const long = await fixture('long-overlap', 'on');
  const lasting = await long.board.automations.create({ ...input('Lasting', { kind: 'cron', cron: '* * * * *', timezone: 'UTC' }), maxRunMinutes: 180 });
  await long.board.automations.start(lasting.id);
  for (let n = 1; n <= 101; n++) { long.set(new Date(Date.parse('2026-11-12T12:00:00Z') + n * 60000).toISOString()); await long.board.automations.tick(); }
  assert.equal(long.board.store.automationRuns[lasting.id].length, 100);
  assert.ok(long.board.store.automationRuns[lasting.id].some(row => row.status === 'running'));
  await long.board.automations.done(lasting.id, 'ok', 'Finished');
});

test('failed scheduled starts count to three then pause with a visible reason', async () => {
  const f = await fixture('failures', 'on');
  f.config.agents.fake.homesGlob = join(f.dir, 'missing', '*');
  const item = await f.board.automations.create(input('Failure', { kind: 'cron', cron: '* * * * *', timezone: 'UTC' }));
  for (let n = 1; n <= 3; n++) {
    f.set(`2026-11-12T12:0${n}:00.000Z`); await f.board.automations.tick();
    assert.equal(f.board.store.automations[item.id].consecutiveFailures, n);
  }
  assert.equal(f.board.store.automations[item.id].enabled, false);
  assert.match(f.board.store.automations[item.id].pausedReason || '', /Tres ejecuciones/);
  assert.deepEqual(f.board.store.automationRuns[item.id].map(row => row.status), ['failed', 'failed', 'failed']);
  assert.equal(f.board.card(`routine-${item.id}`)?.lastStatus, 'failed');
});

test('scheduler starts one due fake-agent run with its scheduled instant', async () => {
  const f = await fixture('scheduled-start', 'on');
  const item = await f.board.automations.create(input('Scheduled', { kind: 'cron', cron: '1 12 * * *', timezone: 'UTC' }));
  f.set('2026-11-12T12:01:00.000Z'); await f.board.automations.tick();
  const run = f.board.store.automationRuns[item.id][0];
  assert.equal(run.trigger, 'schedule'); assert.equal(run.scheduledAt, '2026-11-12T12:01:00.000Z'); assert.equal(run.status, 'running');
  assert.equal(f.board.card(`routine-${item.id}`)?.session, item.session);
  assert.ok((await tmux(f.config, ['capture-pane', '-p', '-t', `=${item.session}:`])).includes('instructions.md'));
  await f.board.automations.done(item.id, 'ok', 'Scheduled done');
});

test('the scheduler starts its own automations and only logs the ones another timer starts', async () => {
  const f = await fixture('external', 'on');
  const own = await f.board.automations.create(input('Own', { kind: 'cron', cron: '1 12 * * *', timezone: 'UTC' }));
  const timed = await f.board.automations.create(input('Timed', { kind: 'cron', cron: '1 12 * * *', timezone: 'UTC' }));
  f.config.automations = validate({ ...f.config, routines: undefined, automations: { scheduler: 'on', external: [timed.id], dataDir: f.dir } }).automations;
  f.set('2026-11-12T12:01:00.000Z'); await f.board.automations.tick();
  assert.deepEqual(f.board.store.automationRuns[own.id].map(run => [run.trigger, run.status]), [['schedule', 'running']]);
  assert.equal(f.board.store.automationRuns[timed.id].length, 0);
  assert.equal(f.board.store.automations[timed.id].nextRunAt, '2026-11-13T12:01:00.000Z');
  const rows = (await readFile(join(f.dir, 'automations.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => [row.id, row.action]), [[timed.id, 'would-start']]);
  await f.board.automations.run(timed.id, 'agent');
  assert.equal(f.board.store.automationRuns[timed.id][0].status, 'running', 'its own timer still starts it');
  await f.board.automations.done(own.id); await f.board.automations.done(timed.id);
  for (const external of ['timed', [1], ['']]) assert.throws(() => validate({ ...f.config, routines: undefined, automations: { external: external as string[] } }), /Invalid automations config/);
});

test('a run that reports its result before its start returns keeps that result', async () => {
  for (const moment of ['before the card is marked started', 'being written as the start ends', 'while it is being marked']) {
    const f = await fixture(`early-${moment.length}`, 'on');
    const item = await f.board.automations.create(input(`Early ${moment.slice(0, 6)}`, { kind: 'cron', cron: '1 12 * * *', timezone: 'UTC' }));
    await f.board.ask(`routine-${item.id}`, 'Ready?');
    let reported: Promise<unknown> = Promise.resolve();
    const report = () => reported = f.board.automations.done(item.id, 'needs', 'Listo');
    const start = f.board.startRoutineSession.bind(f.board), routine = f.board.routine.bind(f.board);
    if (moment.startsWith('before')) f.board.startRoutineSession = async (...args) => { const card = await start(...args); await report(); return card; };
    else if (moment.startsWith('being')) f.board.startRoutineSession = async (...args) => { const card = await start(...args); void report(); return card; };
    else f.board.routine = async (...args) => { const card = await routine(...args); if (args[0] === 'start') await report(); return card; };
    f.set('2026-11-12T12:01:00.000Z'); await f.board.automations.tick(); await reported;
    const run = f.board.store.automationRuns[item.id][0], card = f.board.card(`routine-${item.id}`);
    assert.deepEqual([run.status, run.summary, run.trigger], ['needs', 'Listo', 'schedule'], moment);
    assert.deepEqual([card?.runningSince, card?.need, card?.needReason], [null, 'ask', 'Listo'], moment);
    f.set('2026-11-13T12:01:00.000Z'); await f.board.automations.tick();
    assert.equal(f.board.store.automationRuns[item.id].length, 2);
    assert.notEqual(f.board.store.automationRuns[item.id][1].status, 'skipped', 'the next slot is not blocked');
  }
});

test('a slot skipped while a run starts does not pass for that run\'s result', async () => {
  const f = await fixture('skip-during-start', 'on');
  const item = await f.board.automations.create(input('Skip during start', { kind: 'cron', cron: '1 12 * * *', timezone: 'UTC' }));
  const start = f.board.startRoutineSession.bind(f.board);
  f.board.startRoutineSession = async (...args) => { const card = await start(...args); f.set('2026-11-12T12:01:00.000Z'); await f.board.automations.tick(); return card; };
  await f.board.automations.run(item.id);
  assert.deepEqual(f.board.store.automationRuns[item.id].map(run => run.status), ['running', 'skipped']);
  assert.ok(f.board.card(`routine-${item.id}`)?.runningSince, 'the card shows the run that did start');
});

test('only Claude\'s own sign-in message at the bottom of the screen counts as signed out', () => {
  const box = ['─'.repeat(40), '❯ Once fixed, resend your message', '─'.repeat(40), '  Opus 5.5 | ctx: 84k/200k (42%)', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];
  assert.equal(signedOutScreen(['∷ Login reached its time limit · Please run /login', ...box].join('\n')), true);
  assert.equal(signedOutScreen(['∷ Login expired · Sign in again to continue', '  Login', '  Your login expired. Sign in again to continue.', '  Select login method:', '  ❯ 1. Claude account with subscription', '    2. Anthropic Console account', '    3. 3rd-party platform', '  esc to cancel'].join('\n')), true);
  assert.equal(signedOutScreen(['● It failed with:', '  ∷ Login expired · Please run /login', ...box].join('\n')), false, 'quoted in an answer');
  assert.equal(signedOutScreen(['● The screen said "Login expired · Please run /login" and Select login method: 1.', ...box].join('\n')), false);
  assert.equal(signedOutScreen(['∷ Login expired · Please run /login', '● Back on another account.', '  Done.', '  All good.', ...box].join('\n')), false);
});

/** A run of a fake Claude automation whose account (home-a) lost its sign-in: it sits on the login dialog. */
async function signedOut(name: string, threadMode: 'same' | 'new' = 'same', shows: '' | 'line' = '') {
  const f = await fixture(`signed-out-${name}`, 'on');
  const homes = ['home-a', 'home-b'].map(home => join(f.dir, home)), picked = join(f.dir, 'picked'), chooser = join(f.dir, 'chooser'), claude = join(f.dir, 'fakeclaude');
  for (const home of homes) { await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'p'), { recursive: true }); await writeFile(join(home, 'projects', 'p', 'conv-1.jsonl'), JSON.stringify({ type: 'user', timestamp: '2026-11-12T11:00:00.000Z', message: { role: 'user', content: 'hola' } }) + '\n'); }
  await writeFile(claude, `#!${process.execPath}\n` + await readFile(join(import.meta.dirname, 'fixtures', 'fake-claude.mjs'), 'utf8')); await chmod(claude, 0o755);
  await writeFile(chooser, `#!/bin/sh\ncat '${picked}'\n`); await chmod(chooser, 0o755);
  await writeFile(picked, homes[0]); await writeFile(join(homes[0], 'signed-out'), shows);
  f.config.agents.claude = { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: join(f.dir, 'home-*'), homeEnv: 'CLAUDE_CONFIG_DIR', workingPattern: 'esc to interrupt',
    launch: `env FAKE_SESSION_ID=conv-1 FAKE_CLAUDE_LOG='${join(f.dir, 'first.log')}' '${claude}'`, resume: `env FAKE_CLAUDE_LOG='${join(f.dir, 'resumed.log')}' '${claude}' --resume {id}` };
  f.config.hooks = { pickAccount: chooser };
  const id = (await f.board.automations.create({ ...input(`Out ${name}`, { kind: 'cron', cron: '1 12 * * *', timezone: 'UTC' }), agent: 'claude', threadMode })).id;
  await f.board.automations.run(id, 'agent', null, 'informe del dia');
  const card = `routine-${id}`, runs = () => f.board.store.automationRuns[id];
  const shown = () => tmux(f.config, ['capture-pane', '-p', '-t', `=${f.board.store.automations[id].session}:`]);
  await wait(async () => signedOutScreen(await shown()));
  await wait(async () => { await f.board.refresh(); return f.board.conversationSource(card)?.id === 'conv-1' && f.board.conversationSource(card)?.home === homes[0]; });
  // tmux numbers sessions from zero again once its last one closes: the process tells one from another. The board's own
  // pass ticks too, so whichever sees the dialog first moves the session.
  const pid = () => f.board.pane(card)?.pid, first = pid();
  const moved = async () => { const end = Date.now() + 20000; while (!pid() || pid() === first || runs().at(-1)!.lastAttemptAt) { if (Date.now() > end) throw new Error('not moved'); await f.board.refresh(); await f.board.automations.tick(); await new Promise(resolve => setTimeout(resolve, 100)); } };
  return { ...f, id, card, runs, shown, homes, picked, chooser, pid, first, moved, resumed: () => readFile(join(f.dir, 'resumed.log'), 'utf8').catch(() => '') };
}

test('a routine whose account lost its sign-in goes on under the account picked now, with the same run and context', async () => {
  for (const when of ['during', 'before', 'new-thread'] as const) {
    const s = await signedOut(when, when === 'new-thread' ? 'new' : 'same');
    await s.board.automations.tick();
    assert.equal(s.pid(), s.first, 'with no other account there is nowhere to go');
    await writeFile(s.picked, s.homes[1]);
    if (when === 'before') { await s.board.automations.done(s.id, 'failed', 'Sin login'); await s.board.automations.run(s.id, 'agent', null, 'informe del dia'); }
    else await s.moved();
    assert.equal(s.runs().at(-1)!.status, 'running', JSON.stringify(s.runs().at(-1)));
    const log = await s.resumed();
    assert.equal(log.split('Automatización: ').length - 1, 1, `${when}: the same conversation gets the prompt once`);
    assert.ok(log.includes(`Ejecución ${when === 'before' ? 2 : 1} · `) && log.includes('informe del dia'), log);
    assert.equal(s.runs().length, when === 'before' ? 2 : 1);
    assert.equal(s.board.store.cards[s.card].resumeHome, s.homes[1]); assert.equal(s.board.store.cards[s.card].resumeId, 'conv-1');
    assert.ok(s.board.card(s.card)?.runningSince);
    await s.board.automations.done(s.id, 'ok', 'Listo');
    assert.deepEqual(['retryContext', 'leftHomes'].filter(key => key in s.runs().at(-1)!), []);
  }
});

test('a signed-out run moves once, waits on disk while it moves, and never after its result came in', async () => {
  const s = await signedOut('back-and-forth');
  await writeFile(join(s.homes[1], 'signed-out'), ''); await writeFile(s.picked, s.homes[1]);
  let saved: { status: string } | undefined;
  const refresh = s.board.refresh.bind(s.board);
  s.board.refresh = async (...args) => { if (!saved && s.runs()[0].leftHomes) saved = JSON.parse(await readFile(join(s.dir, 'state.json'), 'utf8')).automationRuns[s.id][0]; return refresh(...args); };
  await s.moved();
  assert.equal(saved?.status, 'waiting', 'a server that stops before the wake finds a run to retry');
  await writeFile(s.picked, s.homes[0]);
  await wait(async () => signedOutScreen(await s.shown())); await s.board.refresh();
  const second = s.pid(); await s.board.automations.tick(); await s.board.refresh(); await s.board.automations.tick();
  assert.equal(s.pid(), second, 'it does not go back to the account it left');
  await s.board.automations.done(s.id, 'failed', 'Sin login');

  const late = await signedOut('late');
  // The binding refresh above starts its own chooser check.
  await wait(() => !late.board.automations['passing']);
  await writeFile(late.chooser, `#!/bin/sh\ntouch '${join(late.dir, 'asked')}'\nsleep 1\nprintf '%s\\n' '${late.homes[1]}'\n`);
  const tick = late.board.automations.tick();
  await wait(() => readFile(join(late.dir, 'asked')).then(() => true, () => false));
  await late.board.automations.done(late.id, 'ok', 'Cerrada a mano');
  await tick; await new Promise(resolve => setTimeout(resolve, 1500)); await late.board.refresh();
  assert.deepEqual([late.runs()[0].status, late.runs()[0].summary, late.pid(), await late.resumed()], ['ok', 'Cerrada a mano', late.first, '']);
});

test('a move cut short after the session closed is retried in any scheduler mode, whoever started the run', async () => {
  const s = await signedOut('cut-short');
  s.config.automations!.scheduler = 'log'; s.runs()[0].trigger = 'manual';
  const refresh = s.board.refresh.bind(s.board); let cut = false;
  s.board.refresh = async (...args) => { if (!cut && s.runs()[0].leftHomes) { cut = true; throw new Error('server stopped'); } return refresh(...args); };
  await writeFile(s.picked, s.homes[1]);
  const end = Date.now() + 10000; while (!cut && Date.now() < end) { await s.board.automations.tick(); await new Promise(resolve => setTimeout(resolve, 50)); }
  assert.deepEqual([cut, s.runs()[0].status, await s.resumed()], [true, 'waiting', '']);
  await s.board.refresh(); s.set('2026-11-12T12:11:00.000Z');
  await s.moved();
  const log = await s.resumed();
  assert.deepEqual([s.runs().map(run => run.status), log.split('Automatización: ').length - 1, log.includes('informe del dia')], [['running'], 1, true]);
  await s.board.automations.done(s.id, 'ok', 'Listo');
});

test('a session that works again under its old sign-in error is left alone until it is idle', async () => {
  const s = await signedOut('busy-again', 'same', 'line');
  const registry = join(s.homes[0], 'sessions', `${s.board.conversationSource(s.card)!.pid}.json`), entry = JSON.parse(await readFile(registry, 'utf8'));
  const says = async (status: string) => { await writeFile(registry, JSON.stringify({ ...entry, status })); await wait(async () => { await s.board.refresh(); return s.board.card(s.card)?.agentState === status; }); };
  await says('busy');
  await writeFile(s.picked, s.homes[1]);
  for (let pass = 0; pass < 3; pass++) { await s.board.refresh(); await s.board.automations.tick(); }
  assert.deepEqual([s.pid(), s.runs()[0].leftHomes], [s.first, undefined]);
  await writeFile(registry, JSON.stringify({ ...entry, status: 'idle' }));
  await s.moved();
  assert.ok((await s.resumed()).includes('informe del dia'));
  await s.board.automations.done(s.id, 'ok', 'Listo');
});

test('a login dialog that opens right after the folder is trusted moves the run in the same attempt', async () => {
  const s = await signedOut('after-trust');
  await s.board.automations.done(s.id, 'failed', 'Sin login');
  const script = join(s.dir, 'moved', 'fakeclaude'), session = s.board.store.automations[s.id].session; await mkdir(join(s.dir, 'moved'));
  const trust = [' Trust this folder?', ' /srv/example', '', ' ❯ No, exit', '   Yes, I trust this folder', '', ' enter to confirm · esc to cancel'];
  const login = ['  Login', '  Your login expired. Sign in again to continue.', '  Select login method:', '  ❯ 1. Claude account with subscription', '    2. Anthropic Console account', '  esc to cancel'];
  await writeFile(script, `#!${process.execPath}\nlet down = false; const draw = lines => process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\r\\n'));\ndraw(${JSON.stringify(trust)});\nprocess.stdin.setRawMode(true); process.stdin.on('data', data => { const key = data.toString(); if (/B$/.test(key)) { down = true; draw(${JSON.stringify(trust.map(line => line.includes('No, exit') ? '   No, exit' : line.includes('Yes,') ? ' ❯ Yes, I trust this folder' : line))}); } else if (key.includes('\\r')) { if (!down) process.exit(3); draw(${JSON.stringify(login)}); } });\n`); await chmod(script, 0o755);
  await tmux(s.config, ['kill-session', '-t', `=${session}`]);
  await tmux(s.config, ['new-session', '-d', '-s', session, '-x', '120', '-y', '40', '-c', s.dir, `exec env CLAUDE_CONFIG_DIR='${s.homes[0]}' '${script}'`]);
  await wait(async () => (await s.shown()).includes('Yes, I trust this folder'));
  await writeFile(s.picked, s.homes[1]);
  await s.board.automations.run(s.id, 'agent', null, 'informe del dia', undefined, 0);
  const log = await s.resumed();
  assert.deepEqual([s.runs()[1].status, log.split('Automatización: ').length - 1, s.board.store.cards[s.card].resumeHome, s.board.store.cards[s.card].resumeId], ['running', 1, s.homes[1], 'conv-1']);
  await s.board.automations.done(s.id, 'ok', 'Listo');
});

test('fake agent gets one prompt and same thread persists; new mode rotates an owned session', async () => {
  const f = await fixture('threads', 'off');
  const same = await f.board.automations.create(input('Same'));
  const fresh = await f.board.automations.create({ ...input('Fresh'), threadMode: 'new' });
  await f.board.automations.run(same.id);
  assert.equal(f.board.card(`routine-${same.id}`)?.session, same.session);
  const firstSame = f.board.card(`routine-${same.id}`)?.sessionId;
  assert.ok((await tmux(f.config, ['capture-pane', '-p', '-t', `=${same.session}:`])).includes('instructions.md'));
  await f.board.automations.done(same.id, 'ok', 'Done');
  await f.board.automations.run(same.id); assert.equal(f.board.card(`routine-${same.id}`)?.sessionId, firstSame);
  await f.board.automations.done(same.id);
  await f.board.automations.run(fresh.id); const firstFresh = f.board.store.automations[fresh.id].session;
  await f.board.automations.done(fresh.id);
  f.config.agents.fake.resume = `${fake} --resume {id}`;
  await f.board.store.set({ ...f.board.store.cards[`routine-${fresh.id}`], resumeId: 'old-thread', resumeHome: account, resumeCwd: f.dir });
  await f.board.refresh();
  await f.board.automations.run(fresh.id); const secondFresh = f.board.store.automations[fresh.id].session;
  assert.notEqual(secondFresh, firstFresh);
  assert.notEqual(f.board.store.cards[`routine-${fresh.id}`].resumeId, 'old-thread');
  assert.equal(await tmux(f.config, ['has-session', '-t', `=${firstFresh}:`]).then(() => true, () => false), false);
  await f.board.automations.done(fresh.id);
});

test('CLI verbs, nested creation refusal, routine aliases and pagination use the socket contract', async () => {
  const f = await fixture('cli', 'off');
  const socket = await startAgentSocket(f.board); const env = { ...process.env, FORJA_AGENT_SOCKET: f.config.agentSocket! };
  try {
    const created = JSON.parse((await exec(cli, ['automation', 'create', '--name', 'CLI report', '--schedule', 'manual', '--instructions', 'Run.'], { env })).stdout);
    const id = created.id;
    assert.equal(created.createdBy, 'agent');
    assert.equal((await exec(cli, ['automation', 'dir', id], { env })).stdout.trim(), created.dir);
    assert.equal(JSON.parse((await exec(cli, ['automation', 'list', '--json'], { env })).stdout).automations.length, 1);
    await exec(cli, ['automation', 'edit', id, '--name', 'Edited', '--instructions', 'Updated.'], { env });
    assert.equal((await readFile(join(created.dir, 'instructions.md'), 'utf8')), 'Updated.');
    await exec(cli, ['routine', 'run', id], { env });
    const sessionId = (await tmux(f.config, ['display-message', '-p', '-t', `=${created.session}:`, '#{session_id}'])).trim();
    const inside = { ...env, TMUX: `/tmp/private,123,${sessionId}` };
    await assert.rejects(exec(cli, ['automation', 'create', '--name', 'Nested', '--schedule', 'manual', '--instructions', 'No.'], { env: inside }), /cannot create another automation/);
    await exec(cli, ['routine', 'done', '--status', 'ok', '--summary', 'Done'], { env: inside });
    await assert.rejects(exec(cli, ['automation', 'create', '--name', 'Still nested', '--schedule', 'manual', '--instructions', 'No.'], { env: inside }), /cannot create another automation/);
    assert.equal(JSON.parse((await exec(cli, ['automation', 'show', '--json'], { env: inside })).stdout).id, id);
    await exec(cli, ['automation', 'edit', '--name', 'Self edited'], { env: inside });
    assert.equal(f.board.store.automations[id].name, 'Self edited');
    assert.equal(JSON.parse((await exec(cli, ['automation', 'runs', '--json'], { env: inside })).stdout).runs.length, 1);
    await exec(cli, ['automation', 'run', id], { env });
    await exec(cli, ['automation', 'done', id, '--status', 'ok', '--summary', 'Second'], { env });
    assert.equal(f.board.store.automationRuns[id][0].status, 'ok');
    await exec(cli, ['automation', 'start', id], { env: inside });
    await exec(cli, ['ask', 'Ready?'], { env: inside });
    await exec(cli, ['automation', 'done', '--status', 'needs', '--summary', 'Review'], { env: inside });
    assert.deepEqual(JSON.parse((await exec(cli, ['automation', 'runs', id, '--json'], { env })).stdout).runs.map((row: { status: string }) => row.status), ['needs', 'ok', 'ok']);
    assert.deepEqual(f.board.automations.runs(id, 2).map(row => row.n), [1]);
    await exec(cli, ['automation', 'pause', id], { env }); await exec(cli, ['automation', 'resume', id], { env });
    await exec(cli, ['automation', 'delete', id, '--yes'], { env });
  } finally { await new Promise<void>(resolve => socket.close(() => resolve())); }
});

test('service token reads automation detail and is forbidden on every automation mutation', async () => {
  const f = await fixture('service');
  const item = await f.board.automations.create(input('Read only'));
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  f.config.auth = { mode: 'cloudflare-access', teamDomain: 'test.example', audience: 'forge', allowServiceTokens: ['service-token'] };
  const token = await new SignJWT({ common_name: 'service-token' }).setProtectedHeader({ alg: 'RS256' }).setIssuer('https://test.example').setAudience('forge').setExpirationTime('1h').sign(privateKey);
  const http = createHttp(f.board, async () => publicKey); await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const call = (path: string, method = 'GET', body?: object) => fetch(url + path, { method, headers: { 'cf-access-jwt-assertion': token, ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  try {
    assert.equal((await call(`/api/automations/${item.id}`)).status, 200);
    for (const [path, method, body] of [['/api/automations', 'POST', input('Denied')], [`/api/automations/${item.id}`, 'PATCH', { name: 'Denied' }], [`/api/automations/${item.id}`, 'DELETE', undefined], [`/api/automations/${item.id}/run`, 'POST', undefined], [`/api/automations/${item.id}/pause`, 'POST', undefined], [`/api/automations/${item.id}/resume`, 'POST', undefined]] as const) assert.equal((await call(path, method, body)).status, 403);
  } finally { await new Promise<void>(resolve => http.close(() => resolve())); }
});

test('the schedule reads in plain words', async () => {
  const { cadence } = await import('../src/automations.js');
  assert.equal(cadence({ kind: 'cron', cron: '0 15,22 * * 1,2,3,4,5,6,0', timezone: 'UTC' }), 'Todos los días · 15:00 y 22:00 · UTC');
  assert.equal(cadence({ kind: 'cron', cron: '0 21 * * 1,5', timezone: 'UTC' }), 'lun, vie · 21:00 · UTC');
  assert.equal(cadence({ kind: 'cron', cron: '0 9 * * *', timezone: 'America/New_York' }), 'Todos los días · 09:00 · New York');
  assert.equal(cadence({ kind: 'cron', cron: '30 8 * * 1-5', timezone: 'America/Mexico_City' }), 'Lunes a viernes · 08:30 · Mexico City');
  assert.equal(cadence({ kind: 'manual' }), 'Manual');
});

test('detail carries what the automation session wrote in notes.md (empty when the file is gone)', async () => {
  const f = await fixture('notes');
  const created = await f.board.automations.create(input('Notes report'));
  assert.equal((await f.board.automations.detail(created.id)).notes, '');
  await writeFile(join(created.dir, 'notes.md'), 'Último corte: 12 nov.\n');
  assert.equal((await f.board.automations.detail(created.id)).notes, 'Último corte: 12 nov.\n');
  await rm(join(created.dir, 'notes.md'));
  assert.equal((await f.board.automations.detail(created.id)).notes, '');
});

const daily = { kind: 'cron', cron: '1 12 * * *', timezone: 'UTC' };
const atMinute = (minute: string) => `2026-11-12T12:${minute}:00.000Z`;
function captureStart(board: BoardService, prompts: string[]) {
  board.startRoutineSession = async (id, prompt) => {
    prompts.push(prompt);
    return board.card(`routine-${id}`)!;
  };
}

test('life: only local config accepts absolute bounded preparation and escalation', async () => {
  const { config, board } = await fixture('settings');
  const spec = { command: '/opt/example/report', timeoutMs: 2000 };
  const automations = { ...config.automations, prepare: { daily: spec }, escalateTo: 'inbox' };
  validate({ ...config, automations });
  for (const invalid of [{ command: 'report' }, { timeoutMs: 0 }, { timeoutMs: 1.5 }, { timeoutMs: 2 ** 31 }, { shell: true }]) {
    assert.throws(() => validate({ ...config, automations: { ...automations, prepare: { daily: { ...spec, ...invalid } } } }), /Invalid automations/);
  }
  const { id } = await board.automations.create(input('Settings'));
  await assert.rejects(board.automations.edit(id, { prepare: spec }), /invalid automation field/);
  await assert.rejects(board.automations.create({ ...input('Other'), prepare: spec }), /invalid automation field/);
});

for (const [name, script, expected] of [
  ['many', "yes discarded | head -n 90000; printf 'last line\\n'", /last line$/],
  ['bounded', "printf 'discarded\\n'; yes x | head -n 8000 | tr -d '\\n'", /x{1000}$/],
  ['failure', "echo private >&2; exit 17", /prepar.*17/i],
  ['hanging', "sleep 20", /prepar.*timed out/i],
] as const) test(`life: prepare ${name} before delivery`, async () => {
  const f = await fixture(`prepare-${name}`, 'on'), prompts: string[] = [];
  const { id } = await f.board.automations.create(input(`prepare ${name}`, daily));
  const command = join(f.dir, 'make report; literal');
  await writeFile(command, '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
  f.config.automations!.prepare = { [id]: { command, timeoutMs: name === 'hanging' ? 100 : 3000 } };
  captureStart(f.board, prompts);
  const started = Date.now();
  if (name === 'many') { f.set(atMinute('01')); await f.board.automations.tick(); }
  else await f.board.automations.run(id);
  assert.ok(Date.now() - started < 5000);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].split('\n').at(-1)!, expected);
  assert.doesNotMatch(prompts[0], /discarded|private/);
  assert.ok(prompts[0].split('\n').at(-1)!.length <= 1000);
  assert.equal(f.board.store.automations[id].lastRun?.status, 'running');
});

test('life: a paused timer exits before prepare but a page run still prepares', async () => {
  const f = await fixture('paused'), prompts: string[] = [];
  const { id } = await f.board.automations.create(input('Paused'));
  const command = join(f.dir, 'prepare');
  await writeFile(command, '#!/bin/sh\necho prepared\n', { mode: 0o700 });
  f.config.automations!.prepare = { [id]: { command, timeoutMs: 1000 } };
  captureStart(f.board, prompts);
  await f.board.automations.pause(id);
  const socket = await startAgentSocket(f.board), env = { ...process.env, FORJA_AGENT_SOCKET: f.config.agentSocket! };
  try {
    for (const noun of ['routine', 'automation']) await assert.rejects(exec(cli, [noun, 'run', id], { env }), { code: 4, stderr: /automation paused/ });
    assert.equal(f.board.automations.runs(id).length, 0);
    await f.board.automations.run(id, 'manual');
    assert.match(prompts[0], /prepared$/);
    assert.equal(f.board.automations.get(id).enabled, false);
  } finally { socket.close(); }
});

test('life: CLI edit binds a dedicated session and refuses prepare', async () => {
  const f = await fixture('dedicated');
  const { id } = await f.board.automations.create(input('Isolated'));
  const socket = await startAgentSocket(f.board), env = { ...process.env, FORJA_AGENT_SOCKET: f.config.agentSocket! };
  try {
    await exec(cli, ['automation', 'edit', id, '--session', 'daily-solo'], { env });
    assert.equal(f.config.routines!.find(r => r.id === id)?.session, 'daily-solo');
    await assert.rejects(exec(cli, ['automation', 'edit', id, '--prepare', '/bin/false'], { env }), /config/);
    // from inside a thread too: the option names the automation's session, not the thread that asks
    await tmux(f.config, ['new-session', '-d', '-s', 'asker', 'sleep 60']);
    const pane = (await tmux(f.config, ['display-message', '-p', '-t', '=asker:', '#{pane_id}'])).trim(), where = (await tmux(f.config, ['display-message', '-p', '-t', '=asker:', '#{socket_path},#{pid},0'])).trim();
    await exec(cli, ['automation', 'edit', id, '--session', 'daily-inside'], { env: { ...env, TMUX: where, TMUX_PANE: pane } });
    assert.equal(f.config.routines!.find(r => r.id === id)?.session, 'daily-inside');
    await assert.rejects(exec(cli, ['thread', 'new', 'a-name', '--message', 'the first message'], { env }), /usage: forge thread new/);
  } finally { socket.close(); }
});

test('life: a missing saved conversation starts fresh and forgets the stale binding', async () => {
  const f = await fixture('vanished'), prompts: string[] = [];
  f.config.agents.claude = { ...f.config.agents.fake, resume: 'unused {id}' };
  const { id } = await f.board.automations.create({ ...input('Vanished'), agent: 'claude' });
  const card = `routine-${id}`;
  await f.board.store.set({ ...f.board.store.cards[card], agent: 'claude', resumeHome: f.dir, resumeId: 'old', resumeCwd: f.dir });
  f.board.wakeReady = async () => assert.fail('must not try to resume a missing file');
  captureStart(f.board, prompts);
  await f.board.automations.run(id);
  assert.equal(prompts.length, 1);
  assert.equal(f.board.store.cards[card].resumeId, undefined);
});

test('life: needs requires a question on the same card through either CLI verb', async () => {
  const f = await fixture('questions');
  const { id } = await f.board.automations.create(input('Decide'));
  const other = await f.board.automations.create(input('Elsewhere'));
  const socket = await startAgentSocket(f.board), env = { ...process.env, FORJA_AGENT_SOCKET: f.config.agentSocket! };
  try {
    await f.board.automations.start(id);
    await f.board.ask(`routine-${other.id}`, 'Which?');
    for (const noun of ['routine', 'automation']) await assert.rejects(exec(cli, [noun, 'done', id, '--status', 'needs'], { env }), /forge ask.*ok/);
    const card = `routine-${id}`, q = await f.board.ask(card, 'Which one?');
    await exec(cli, ['routine', 'done', id, '--status', 'needs'], { env });
    assert.equal(f.board.card(card)?.why, 'question');
    assert.equal((await f.board.automations.detail(id)).lastRun?.status, 'needs');
    await f.board.closeQuestion(q.id, 'resolved');
    assert.equal((await f.board.automations.detail(id)).lastRun?.status, 'ok');
    assert.equal(f.board.card(card)?.need, null);
    assert.equal(f.board.card(card)?.turn, 'rest');
    assert.equal(f.board.state.inbox.some(entry => entry.cardId === card), false);
  } finally { socket.close(); }
});

test('life: a question opened and closed during the run qualifies only for history', async () => {
  const f = await fixture('answered');
  const { id } = await f.board.automations.create(input('Answered'));
  await f.board.automations.start(id);
  const card = `routine-${id}`, q = await f.board.ask(card, 'Ready?');
  await f.board.closeQuestion(q.id, 'answered');
  await f.board.automations.done(id, 'needs');
  assert.equal(f.board.automations.runs(id)[0].status, 'needs');
  assert.equal(f.board.card(card)?.turn, 'rest');
  assert.equal(f.board.card(card)?.need, null);
  f.set(atMinute('02'));
  await f.board.automations.start(id);
  await assert.rejects(f.board.automations.done(id, 'needs'), /forge ask.*ok/);
});

test('life: restart before and after the retry preserves one escalation per streak and the next schedule', async () => {
  const f = await fixture('recover', 'on'), prompts: string[] = [];
  const target = await f.board.automations.create(input('Inbox'));
  const card = `routine-${target.id}`;
  f.config.automations!.escalateTo = card;
  const { id } = await f.board.automations.create(input('Recover', daily));
  await f.board.automations.start(id);
  f.set(atMinute('01'));
  await f.board.automations.tick(); // the regular slot overlaps
  await f.board.automations.done(id, 'failed', 'Broken');
  const restart = async () => {
    const store = new Store(f.board.store.path); await store.load();
    const board = new BoardService(f.config, store, () => f.board.now());
    captureStart(board, prompts); await board.refresh();
    return board;
  };
  let board = await restart();
  f.set(atMinute('30')); await board.automations.tick(); assert.equal(prompts.length, 0);
  f.set(atMinute('31')); await board.automations.tick(); assert.equal(prompts.length, 1);
  await board.automations.done(id, 'failed', 'Still broken');
  assert.equal(board.card(card)?.lines?.length, 1);
  assert.match(board.card(card)!.lines![0].text, /Recover.*Still broken/);
  board = await restart();
  f.set('2026-11-12T13:02:00Z'); await board.automations.tick(); assert.equal(prompts.length, 1);
  f.set('2026-11-13T12:01:00Z'); await board.automations.tick(); assert.equal(prompts.length, 2);
  await board.automations.done(id, 'failed');
  f.set('2026-11-13T12:31:00Z'); await board.automations.tick();
  await board.automations.done(id, 'failed');
  assert.equal(board.card(card)?.lines?.length, 1);
  assert.equal(board.automations.get(id).enabled, true);
  await board.automations.start(id); await board.automations.done(id, 'ok');
  await board.automations.start(id); await board.automations.done(id, 'failed');
  f.set('2026-11-13T13:01:00Z'); await board.automations.tick(); await board.automations.done(id, 'failed');
  assert.equal(board.card(card)?.lines?.length, 2);
});

for (const cause of ['timeout', 'start', 'waiting'] as const) test(`life: retry after ${cause} failure`, async () => {
  const f = await fixture(`retry-${cause}`, 'on'), prompts: string[] = [];
  const { id } = await f.board.automations.create({ ...input(`Retry ${cause}`, daily), maxRunMinutes: 1 });
  if (cause === 'timeout') captureStart(f.board, prompts);
  else f.board.startRoutineSession = async () => { throw new Error(cause === 'waiting' ? 'agent working' : 'no account home'); };
  f.set(atMinute('01')); await f.board.automations.tick();
  f.set(atMinute('03')); await f.board.automations.tick();
  assert.equal(f.board.automations.get(id).lastRun?.status, cause === 'timeout' ? 'timeout' : 'failed');
  captureStart(f.board, prompts);
  f.set(atMinute('33')); await f.board.automations.tick();
  assert.equal(f.board.automations.get(id).lastRun?.status, 'running');
  assert.equal(f.board.automations.runs(id).length, 2);
});

test('life: a retry at the next slot yields to that slot', async () => {
  const f = await fixture('collision', 'on'), prompts: string[] = [];
  const { id } = await f.board.automations.create(input('Collision', { ...daily, cron: '1,31 12 * * *' }));
  captureStart(f.board, prompts);
  f.set(atMinute('01')); await f.board.automations.tick(); await f.board.automations.done(id, 'failed');
  f.set(atMinute('31')); await f.board.automations.tick();
  assert.equal(f.board.automations.get(id).lastRun?.scheduledAt, atMinute('31'));
  await f.board.automations.done(id, 'failed');
  f.set('2026-11-12T13:01:00Z'); await f.board.automations.tick();
  assert.equal(prompts.length, 3);
  assert.equal(f.board.automations.runs(id).length, 3);
});

test('life: a slow preparation lets other slots start and pause cancels its delivery', async () => {
  const f = await fixture('parallel', 'on'), prompts: string[] = [];
  const first = await f.board.automations.create(input('Slow', daily));
  await f.board.automations.create(input('Quick', daily));
  const command = join(f.dir, 'slow');
  await writeFile(command, '#!/bin/sh\nsleep 15\n', { mode: 0o700 });
  f.config.automations!.prepare = { [first.id]: { command, timeoutMs: 12000 } };
  captureStart(f.board, prompts);
  f.set(atMinute('01'));
  const tick = f.board.automations.tick();
  try {
    await wait(() => prompts.some(text => text.includes('Quick')));
    assert.equal(prompts.length, 1);
    assert.equal(f.board.automations.get(first.id).lastRun?.status, 'running');
  } finally { await f.board.automations.pause(first.id); await tick; }
  assert.equal(f.board.automations.get(first.id).lastRun?.status, 'skipped');
  assert.equal(prompts.length, 1);
});

test('life: blocked delivery reuses one preparation and preserves caller context', async () => {
  const f = await fixture('repeat', 'on'), prompts: string[] = [];
  const { id } = await f.board.automations.create(input('Repeat'));
  const command = join(f.dir, 'make'), count = join(f.dir, 'count');
  await writeFile(command, `#!/bin/sh\necho once >> '${count}'\necho final\n`, { mode: 0o700 });
  f.config.automations!.prepare = { [id]: { command, timeoutMs: 1000 } };
  f.board.startRoutineSession = async () => { throw new Error('agent working'); };
  await assert.rejects(f.board.automations.run(id, 'agent', null, 'extra'), /agent working/);
  assert.doesNotMatch(JSON.stringify(await f.board.automations.detail(id)), /extra|final/);
  captureStart(f.board, prompts);
  f.set(atMinute('10')); await f.board.automations.tick();
  assert.match(prompts[0], /extra final$/);
  assert.equal(await readFile(count, 'utf8'), 'once\n');
});

test('life: a retry still waiting for a free session yields to the next regular run', async () => {
  const f = await fixture('expiry', 'on'), prompts: string[] = [];
  const { id } = await f.board.automations.create(input('Expiry', { ...daily, cron: '1,45 12 * * *' }));
  captureStart(f.board, prompts);
  f.set(atMinute('01')); await f.board.automations.tick();
  await f.board.automations.done(id, 'failed');
  f.board.startRoutineSession = async () => { throw new Error('agent working'); };
  f.set(atMinute('31')); await f.board.automations.tick();
  assert.equal(f.board.automations.get(id).lastRun?.status, 'waiting');
  captureStart(f.board, prompts);
  f.set(atMinute('45')); await f.board.automations.tick();
  assert.deepEqual(f.board.automations.runs(id).map(run => run.status), ['running', 'failed', 'failed']);
  assert.match(prompts[1], /12:45:00/);
});

test('life: legacy routine done rejects needs until a question is asked', async () => {
  const f = await fixture('older');
  f.config.routines = [{ id: 'legacy', name: 'Legacy', cadence: 'daily' }];
  await f.board.refresh();
  const socket = await startAgentSocket(f.board), env = { ...process.env, FORJA_AGENT_SOCKET: f.config.agentSocket! };
  try {
    const done = () => exec(cli, ['routine', 'done', 'legacy', '--status', 'needs'], { env });
    await assert.rejects(done(), /forge ask.*ok/);
    const question = await f.board.ask('routine-legacy', 'Proceed?');
    await done();
    assert.equal(f.board.card('routine-legacy')?.why, 'question');
    await f.board.closeQuestion(question.id, 'resolved');
    assert.equal(f.board.card('routine-legacy')?.turn, 'rest');
  } finally { socket.close(); }
});

test('life: timer and edit help document pause, session and needs', async () => {
  for (const noun of ['automation', 'routine']) {
    const { stdout } = await exec(cli, [noun, '--help']);
    assert.match(stdout, /paused.*4/);
    assert.match(stdout, /forge ask.*ok/);
    if (noun === 'automation') assert.match(stdout, /edit <id> --session <name>/);
  }
});

test('life: missing Codex rollout starts fresh and an existing rollout still resumes', async () => {
  const f = await fixture('rollouts'), prompts: string[] = [];
  f.config.agents.codex = { ...f.config.agents.fake, resume: 'unused {id}' };
  const resumeId = '00000000-0000-0000-0000-000000000001';
  const dir = join(f.dir, 'sessions', '2026', '11', '12');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `rollout-example-${resumeId}.jsonl`);
  await writeFile(file, '{}\n');
  let wakes = 0;
  captureStart(f.board, prompts);
  f.board.wakeReady = async () => { wakes++; throw new Error('resume requested'); };
  for (const exists of [true, false]) {
    const { id } = await f.board.automations.create({ ...input(`Rollout ${exists}`), agent: 'codex' });
    const card = `routine-${id}`;
    await f.board.store.set({ ...f.board.store.cards[card], agent: 'codex', resumeHome: f.dir, resumeId });
    if (exists) await assert.rejects(f.board.automations.run(id), /resume requested/);
    else await f.board.automations.run(id);
    assert.equal(wakes, 1);
    if (exists) await rm(file);
  }
  assert.equal(prompts.length, 1);
});

test('life: a submitted answer stops counting immediately even while delivery is pending', async () => {
  const f = await fixture('reply');
  const { id } = await f.board.automations.create(input('Reply'));
  const card = `routine-${id}`;
  await f.board.automations.start(id);
  const question = await f.board.ask(card, 'Which?');
  await f.board.automations.done(id, 'needs');
  f.board.startRoutineSession = async () => { throw new Error('session not running'); };
  await f.board.answerQuestion(question.id, 'First');
  assert.equal(f.board.card(card)?.turn, 'rest');
  assert.equal(f.board.card(card)?.need, null);
  assert.deepEqual(f.board.state.inbox.filter(entry => entry.cardId === card).map(entry => [entry.priority, entry.why]), [['notice', 'replied']]);
  assert.equal(f.board.card(card)?.questionsOpen, 0);
  await f.board.refresh();
});

test('life: pause cancels a durable retry and resume does not resurrect it', async () => {
  const f = await fixture('cancel', 'on'), prompts: string[] = [];
  const { id } = await f.board.automations.create(input('Cancel'));
  captureStart(f.board, prompts);
  await f.board.automations.start(id);
  await f.board.automations.done(id, 'failed');
  assert.equal(f.board.automations.runs(id)[0].retryAt, atMinute('30'));
  await f.board.automations.pause(id);
  assert.equal(f.board.automations.runs(id)[0].retryAt, undefined);
  await f.board.automations.resume(id);
  f.set(atMinute('31')); await f.board.automations.tick();
  assert.equal(prompts.length, 0);
});

for (const state of ['missing', 'dead', 'shell', 'replaced']) test(`fresh automation after lost rollout with ${state} pane`, async () => {
  const { config, board, dir } = await fixture('fresh-' + state);
  config.agents.codex = { ...config.agents.fake, readyPattern: 'READY', resume: 'false {id}' };
  config.agents.fake.process = 'different';
  const { id, session } = await board.automations.create({ ...input('Fresh ' + state), agent: 'codex' });
  const card = 'routine-' + id;
  if (state !== 'missing') {
    await tmux(config, ['new-session', '-d', '-s', session, 'sh']);
    if (state === 'dead') {
      await tmux(config, ['set-option', '-t', session, 'remain-on-exit', 'on']);
      await tmux(config, ['send-keys', '-t', session, 'exit', 'Enter']);
      await wait(async () => (await tmux(config, ['display-message', '-p', '-t', session, '#{pane_dead}'])).trim() === '1');
    }
    await board.refresh();
  }
  await mkdir(join(dir, 'sessions'));
  await board.store.set({ ...board.store.cards[card], agent: 'codex', resumeHome: dir, resumeId: '00000000-0000-0000-0000-000000000001' });
  if (state === 'replaced') {
    const chooser = join(dir, 'chooser');
    await writeFile(chooser, `#!/bin/sh\ntmux -L "$FORJA_TMUX_SOCKET" respawn-pane -k -t '=${session}:' '${fake}'\nsleep 0.5\necho '${account}'\n`, { mode: 0o755 });
    config.hooks = { pickAccount: chooser };
    const result = await board.automations.run(id).catch(error => error);
    const screen = await tmux(config, ['capture-pane', '-p', '-J', '-t', session]);
    assert.doesNotMatch(screen, /exec env/);
    assert.match(screen, /READY/);
    assert.match(String(result), /screen blocked/);
    return;
  }
  await board.automations.run(id);
  assert.equal(board.store.cards[card].resumeId, undefined);
  // (-J: a word that the pane's edge wrapped is still that word)
  assert.match(await tmux(config, ['capture-pane', '-p', '-J', '-t', session]), /ECHO:Automatización/);
});

test('fixed automation binding survives a deleted display name', async () => {
  const { board } = await fixture('fixed-binding');
  const item = await board.automations.create({ ...input('Fixed'), session: 'fixed-review' });
  board.store.cards.past = { id: 'past', kind: 'session', name: 'Fixed review', updatedAt: atMinute('00'), deletedAt: atMinute('00') };
  await board.automations.run(item.id);
  assert.equal(board.pane('routine-' + item.id)?.session, item.session);
});

test('automation edit refuses a deleted thread id and preserves restore', async () => {
  const { board } = await fixture('reserved');
  const item = await board.automations.create(input('Reserved'));
  board.store.cards.reserved = { id: 'reserved', kind: 'session', updatedAt: atMinute('00'), deletedAt: atMinute('00') };
  await assert.rejects(board.automations.edit(item.id, { session: 'reserved' }), /session exists/);
  await board.restoreCard('reserved');
  await board.refresh();
  assert.equal(board.card('reserved')?.kind, 'session');
});

test('retry does not advance the three-slot pause counter', async () => {
  const f = await fixture('three-slots', 'on');
  const { id } = await f.board.automations.create(input('Three slots', daily));
  captureStart(f.board, []);
  for (let day = 1; day <= 3; day++) {
    for (const minute of day === 3 ? ['01'] : ['01', '31']) {
      f.set(`2026-11-${11 + day}T12:${minute}:00Z`);
      await f.board.automations.tick();
      await f.board.automations.done(id, 'failed');
      assert.equal(f.board.automations.get(id).consecutiveFailures, day);
      assert.equal(f.board.automations.get(id).enabled, day < 3);
    }
  }
});

async function withBackgroundWork(f: Awaited<ReturnType<typeof fixture>>) {
  const agent = join(f.dir, 'fakeagent');
  await writeFile(agent, (await readFile(fake, 'utf8')).replace('while IFS', "sh -c 'sleep 300; :' &\nwhile IFS"), { mode: 0o700 });
  f.config.agents.fake.launch = agent;
}

test('overdue live run escalates once, survives restart and accepts late done', async () => {
  const f = await fixture('overdue', 'on');
  const target = await f.board.automations.create(input('Monitor'));
  const card = 'routine-' + target.id;
  f.config.automations!.escalateTo = card;
  await withBackgroundWork(f);
  const { id } = await f.board.automations.create({ ...input('Late', daily), maxRunMinutes: 800 });
  f.set(atMinute('01')); await f.board.automations.tick();
  f.set('2026-11-13T02:00:00Z'); await f.board.automations.tick();
  const store = new Store(f.board.store.path); await store.load();
  const board = new BoardService(f.config, store, () => f.board.now());
  await board.refresh();
  // refresh starts a background tick that may still be checking tmux.
  await wait(() => !board.automations['passing']);
  f.set('2026-11-13T03:00:00Z'); await board.automations.tick();
  assert.equal(board.automations.runs(id).length, 1);
  assert.equal(board.card(card)?.lines?.length, 1);
  f.set('2026-11-13T12:01:00Z'); await board.automations.tick();
  assert.equal(board.automations.runs(id)[0].status, 'skipped');
  assert.equal(board.automations.runs(id)[1].status, 'timeout');
  await board.automations.done(id, 'ok', 'Late result', '', 1);
  assert.equal(board.automations.runs(id).find(run => run.n === 1)?.status, 'ok');
  assert.equal(board.card(card)?.lines?.length, 1);
  assert.equal(board.automations.get(id).consecutiveFailures, 0);
});

test('overdue run becomes retryable only once the session disappears', async () => {
  const f = await fixture('gone-late', 'on');
  await withBackgroundWork(f);
  const { id, session } = await f.board.automations.create({ ...input('Gone late', daily), maxRunMinutes: 2 });
  f.set(atMinute('01')); await f.board.automations.tick();
  f.set('2026-11-12T12:03:30Z'); await f.board.automations.tick();
  assert.equal(f.board.automations.runs(id)[0].status, 'running');
  assert.equal(f.board.automations.runs(id)[0].retryAt, undefined);
  await tmux(f.config, ['kill-session', '-t', session]);
  f.set(atMinute('04')); await f.board.automations.tick();
  assert.equal(f.board.automations.runs(id)[0].retryAt, atMinute('34'));
  f.set(atMinute('34')); await f.board.automations.tick();
  assert.equal(f.board.automations.runs(id)[0].retryOf, 1);
});

for (const state of ['idle', 'shell', 'dead', 'question', 'blocked', 'codex', 'working', 'background']) {
  test('14 days without a stranded run: ' + state, async t => {
    const original = process.env.FORJA_TMUX_SOCKET!;
    process.env.FORJA_TMUX_SOCKET = original + '-' + state;
    t.after(async () => {
      await exec('tmux', ['-L', process.env.FORJA_TMUX_SOCKET!, 'kill-server']).catch(() => {});
      process.env.FORJA_TMUX_SOCKET = original;
    });
    const f = await fixture('fortnight-' + state, 'log');
    const active = state === 'working' || state === 'background';
    const kind = state === 'codex' ? 'codex' : 'fake';
    const path = join(f.dir, 'watch-' + state);
    f.config.agents[kind] = { ...f.config.agents.fake, process: 'watch-' + state, workingPattern: '^ACTIVE$' };
    const { id, session } = await f.board.automations.create({ ...input('Watch ' + state, daily), agent: kind, maxRunMinutes: 2 });
    const text = state === 'working' ? 'ACTIVE' : state === 'blocked' ? 'Enter to confirm' : 'Ready';
    await writeFile(path, '#!/bin/sh\necho "' + text + '"\n' + (state === 'background' ? "sh -c 'sleep 300; : ' &\n" : '') + 'read -r line\n', { mode: 0o700 });
    await tmux(f.config, ['new-session', '-d', '-s', session, state === 'shell' ? 'sh' : path]);
    if (state === 'dead') {
      await tmux(f.config, ['set-option', '-w', '-t', session, 'remain-on-exit', 'on']);
      await tmux(f.config, ['send-keys', '-t', session, 'Enter']);
      await wait(async () => (await tmux(f.config, ['display-message', '-p', '-t', session, '#{pane_dead}'])).trim() === '1');
    }
    await f.board.refresh();
    if (state === 'question') await f.board.ask('routine-' + id, 'Ready?');
    const a = f.board.automations;
    for (let day = 0; day < 14; day++) {
      const now = Date.parse(atMinute('02')) + day * 86400000;
      f.set(new Date(now).toISOString());
      if (!a.get(id).enabled) await a.resume(id);
      await a.tick();
      await a.start(id);
      f.set(new Date(now + 121000).toISOString());
      await a.tick();
      assert.equal(a.runs(id)[0].status, active ? 'running' : 'timeout', state + ' day ' + day);
      if (active) {
        await assert.rejects(a.run(id), /running.*until/i);
        f.set(new Date(now + 240000).toISOString());
        await a.tick();
        assert.equal(a.runs(id)[0].status, 'timeout');
        assert.equal(a.runs(id)[0].retryAt, undefined);
      }
    }
    assert.equal(a.runs(id).filter(row => row.status === 'timeout').length, 14);
    await a.pause(id);
    // Editing refreshes the board and can start the new session for a stale question.
    const prompts: string[] = [];
    captureStart(f.board, prompts);
    await a.edit(id, { session: 'fresh-' + state });
    await a.run(id);
    assert.equal(a.runs(id)[0].status, 'running');
    assert.equal(prompts.filter(prompt => prompt.startsWith('Automatización: Watch ' + state)).length, 1);
    console.log(state, '14 timeouts, pause + session change + manual start OK');
  });
}

test('overdue manual recovery and a numbered late result leave a newer run intact', async () => {
  const f = await fixture('late-number');
  const a = f.board.automations;
  const { id } = await a.create({ ...input('Bound result'), maxRunMinutes: 1 });
  captureStart(f.board, []);
  await a.run(id);
  f.set(atMinute('03'));
  await a.run(id);
  const socket = await startAgentSocket(f.board);
  try {
    const done = (...extra: string[]) => exec(cli, ['automation', 'done', id, '--summary', 'Old result', ...extra], { env: { ...process.env, FORJA_AGENT_SOCKET: f.config.agentSocket } });
    await assert.rejects(done(), /--run/);
    await done('--run', '1');
    assert.deepEqual(a.runs(id).map(row => [row.n, row.status, row.summary]), [[2, 'running', ''], [1, 'ok', 'Old result']]);
    assert.ok(f.board.card('routine-' + id)?.runningSince);
    assert.equal(a.get(id).lastRun?.n, 2);
    assert.equal(a.get(id).consecutiveFailures, 1);
    await done('--run', '2');
    assert.equal(a.runs(id)[0].status, 'ok');
  } finally { socket.close(); }
});

test('a live Codex turn ends grace on completion and a replacement in the same pane cannot inherit it', async () => {
  const f = await fixture('rollout-turn', 'log');
  const program = join(f.dir, 'rollout-agent'), rollout = join(f.dir, 'rollout-test.jsonl');
  f.config.agents.codex = { ...f.config.agents.fake, process: 'rollout-agent' };
  const a = f.board.automations;
  const { id, session } = await a.create({ ...input('Turn'), agent: 'codex', maxRunMinutes: 2 });
  await writeFile(program, `#!/bin/sh\nexec 3<'${rollout}'\nread -r line\n`, { mode: 0o700 });
  const event = (type: string) => JSON.stringify({ type: 'event_msg', payload: { type } }) + '\n';
  await writeFile(rollout, event('task_started'));
  await tmux(f.config, ['new-session', '-d', '-s', session, program]);
  await f.board.refresh();
  await a.start(id);
  f.set(atMinute('03')); await a.tick();
  assert.ok(a.runs(id)[0].overdueAt);
  await writeFile(rollout, event('task_started') + event('task_complete'));
  await a.tick();
  assert.equal(a.runs(id)[0].status, 'timeout');
  await a.start(id);
  await writeFile(rollout, event('task_started'));
  await tmux(f.config, ['respawn-pane', '-k', '-t', session, program]);
  f.set(atMinute('06')); await a.tick();
  assert.equal(a.runs(id)[0].status, 'timeout');
  assert.equal(a.runs(id)[0].overdueAt, undefined);
});

for (const action of ['edit', 'pause', 'resume'] as const) test('failed idle automation edit stays out of the next save: ' + action, async t => {
  const { board } = await fixture('idle-' + action);
  const { id } = await board.automations.create({ ...input('Clock'), enabled: action !== 'resume' });
  const row = board.store.automations[id];
  const before = JSON.parse(await readFile(board.store.path, 'utf8')).automations[id];
  const fault = writeFault(t, board.store);
  fault.fail(Infinity);
  await assert.rejects(action === 'edit' ? board.automations.edit(id, { name: 'Updated' }) : board.automations[action](id), { code: 'EISDIR' });
  fault.reset();
  await board.store.save();
  assert.equal(board.store.automations[id], row);
  assert.deepEqual(JSON.parse(await readFile(board.store.path, 'utf8')).automations[id], before);
});
