import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { stopPolling } from './stop-polling.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
import { validate, type Config } from '../src/config.js';
import { createSession } from '../src/sessions.js';
import { ConversationService, conversationText } from '../src/conversation.js';
import { createHttp } from '../src/http.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { tmux } from '../src/tmux.js';
import { exitStopsTasks } from '../src/claude-screen.js';
import { send } from '../src/tmux.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-test-harness-${process.pid}`;
const exec = promisify(execFile);
let dir: string, config: Config, board: BoardService, server: ReturnType<typeof createHttp>, socket: Awaited<ReturnType<typeof startAgentSocket>>, base: string;
const cli = join(import.meta.dirname, '../../cli/forja');
const api = async (path: string, init?: RequestInit) => { const r = await fetch(base + path, init); return { status: r.status, data: await r.json() }; };
const post = (path: string, data: object) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
async function until(check: () => Promise<boolean> | boolean, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise(resolve => setTimeout(resolve, 50)); } return false; }
/** The fake agent's log lines once `count` of them match: it writes a line just after the send that brought it returned. */
async function agentLog(kind: string, match: (line: string) => boolean, count = 1) {
  const read = async () => (await readFile(join(dir, `${kind}.log`), 'utf8')).split('\n');
  await until(async () => (await read().catch(() => [] as string[])).filter(match).length >= count);
  return read();
}
async function launchFakeKind(name: string, kind: 'claude' | 'codex', extra: string) {
  await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `exec env FAKE_KIND=${kind} ${kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'}='${join(dir, `.${kind}`)}' ${extra} '${join(dir, `fake${kind}`)}' --model ${kind}-test`]);
  assert.ok(await until(async () => { await board.refresh(); return board.card(name)?.agent === kind; }));
}
const launchFake = (name: string, extra: string) => launchFakeKind(name, 'claude', extra);

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-harness-'));
  const source = await readFile(join(import.meta.dirname, 'fixtures', 'fake-switch.mjs'), 'utf8');
  for (const kind of ['claude', 'codex']) {
    await mkdir(join(dir, `.${kind}`), { recursive: true });
    const script = join(dir, `fake${kind}`);
    await writeFile(script, `#!${process.execPath}\n${source}`); await chmod(script, 0o755);
  }
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: Object.fromEntries(['claude', 'codex'].map(kind => [kind, { label: kind, process: `fake${kind}`, models: [`${kind}-test`], homesGlob: join(dir, `.${kind}`), homeEnv: kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME', launch: `env FAKE_KIND=${kind} FAKE_LOG='${join(dir, `${kind}.log`)}' '${join(dir, `fake${kind}`)}' --model {model}`, resume: `env FAKE_KIND=${kind} FAKE_LOG='${join(dir, `${kind}.log`)}' '${join(dir, `fake${kind}`)}' --resume {id} --model {model}`, readyPattern: 'READY', workingPattern: kind === 'claude' ? 'Working…' : 'esc to interrupt' }])),
    sessionCwd: dir, agentSocket: join(dir, 'agent.sock') });
  const store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store); await board.refresh();
  server = createHttp(board); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  socket = await startAgentSocket(board);
});
after(async () => {
  if (server) await stopPolling(server, board);
  if (socket) await new Promise<void>(resolve => socket.close(() => resolve()));
  await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('Claude to Codex and back preserves one card and pages both native histories', async () => {
  const oldLaunch = config.agents.codex.launch;
  config.agents.codex.launch = oldLaunch.replace('FAKE_KIND=codex', 'FAKE_KIND=codex FAKE_PLACEHOLDER_NESTED=1');
  await createSession(board, { name: 'switch-both', task: 'First owner turn', agent: 'claude', model: 'claude-test', account: 'auto' });
  await board.patch('switch-both', { name: 'The thread', pinned: true });
  const question = await board.ask('switch-both', 'Decision?', undefined, undefined, undefined, undefined, { silent: true });
  const before = board.card('switch-both')!;
  assert.equal(before.harness?.canSwitch, true);
  const first = await post('/api/cards/switch-both/harness', { agent: 'codex', model: 'codex-test' });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.agent, 'codex'); assert.equal(first.data.id, before.id); assert.equal(first.data.sessionId, before.sessionId);
  assert.equal(first.data.name, 'The thread'); assert.equal(first.data.pinned, true); assert.deepEqual(first.data.questions.map((q: { id: string }) => q.id), [question.id]);
  assert.equal(first.data.segments.length, 1); assert.equal(first.data.segments[0].agent, 'claude');
  const handoff = join(dir, 'handoffs', 'switch-both-1.md');
  assert.equal((await stat(handoff)).mode & 0o777, 0o600);
  assert.match(await readFile(handoff, 'utf8'), /user: First owner turn/);
  assert.match(await readFile(handoff, 'utf8'), /wait for the next owner message/);
  const codexLog = await agentLog('codex', line => line.startsWith('[FORGE_HARNESS_HANDOFF]'));
  assert.equal(codexLog.filter(line => line.startsWith('[FORGE_HARNESS_HANDOFF]')).length, 1);
  assert.match(codexLog.find(line => line.startsWith('[FORGE_HARNESS_HANDOFF]'))!, /wait for the next owner message/);
  const conversation = new ConversationService(board, false);
  const pages = [] as { events: { k: string; text?: string; from?: string; to?: string; model?: string; at?: string }[]; before: string | null }[];
  let cursor: string | null = null;
  do { const page = await conversation.page('switch-both', cursor, 1); pages.push(page); cursor = page.before; } while (cursor && pages.length < 10);
  const notices = pages.flatMap(page => page.events).filter(event => event.k === 'notice' && event.from === 'claude' && event.to === 'codex');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].model, 'codex-test'); assert.match(notices[0].at || '', /^\d{4}-\d\d-\d\dT/);
  assert.equal(notices[0].text, 'claude → codex');
  assert.ok(!JSON.stringify(pages).includes('FORGE_HARNESS_HANDOFF'));
  conversation.close();
  await post('/api/cards/switch-both/message', { text: 'Second owner turn' });
  const back = await post('/api/cards/switch-both/harness', { agent: 'claude' });
  assert.equal(back.status, 200, JSON.stringify(back.data));
  assert.equal(back.data.agent, 'claude'); assert.equal(back.data.sessionId, before.sessionId); assert.equal(back.data.segments.length, 2);
  config.agents.codex.launch = oldLaunch;
  const text = await conversationText(board, 'switch-both', 204800);
  assert.match(text, /First owner turn/); assert.match(text, /Second owner turn/); assert.doesNotMatch(text, /FORGE_HARNESS_HANDOFF/);
  const secondHandoff = await readFile(join(dir, 'handoffs', 'switch-both-2.md'), 'utf8');
  assert.match(secondHandoff, /First owner turn/); assert.match(secondHandoff, /Second owner turn/);
  assert.equal((await readdir(join(dir, 'handoffs'))).filter(name => name.startsWith('switch-both-')).length, 2);
  for (let n = 0; n < 5; n++) {
    const next = await post('/api/cards/switch-both/harness', { agent: n % 2 === 0 ? 'codex' : 'claude' });
    assert.equal(next.status, 200, JSON.stringify(next.data));
  }
  assert.deepEqual((await readdir(join(dir, 'handoffs'))).filter(name => name.startsWith('switch-both-')).sort(), ['switch-both-3.md', 'switch-both-4.md', 'switch-both-5.md', 'switch-both-6.md', 'switch-both-7.md']);
});

test('first Codex task waits through folder trust and is delivered once', async () => {
  const oldLaunch = config.agents.codex.launch;
  const oldReady = config.agents.codex.readyPattern;
  config.agents.codex.launch = oldLaunch.replace('FAKE_KIND=codex', 'FAKE_KIND=codex FAKE_TRUST=1');
  config.agents.codex.readyPattern = 'Do you trust';
  try {
    const card = await createSession(board, { name: 'startup-trust', task: 'Reply READY.', agent: 'codex', model: 'codex-test', account: 'auto' });
    assert.equal(card.agent, 'codex');
    const lines = (await agentLog('codex', line => line === 'Reply READY.')).filter(line => line === 'Reply READY.');
    assert.equal(lines.length, 1);
    assert.match(await conversationText(board, 'startup-trust', 65536), /user: Reply READY\./);
  } finally { config.agents.codex.launch = oldLaunch; config.agents.codex.readyPattern = oldReady; }
});

test('Claude to Codex sends the handoff before Codex has opened its rollout', async () => {
  const oldLaunch = config.agents.codex.launch;
  config.agents.codex.launch = oldLaunch.replace('FAKE_KIND=codex', 'FAKE_KIND=codex FAKE_DELAY_ROLLOUT=1');
  try {
    await createSession(board, { name: 'switch-delayed-source', task: 'Remember willow.', agent: 'claude', model: 'claude-test', account: 'auto' });
    const switched = await post('/api/cards/switch-delayed-source/harness', { agent: 'codex', model: 'codex-test' });
    assert.equal(switched.status, 200, JSON.stringify(switched.data));
    assert.equal(switched.data.agent, 'codex');
    assert.match(await conversationText(board, 'switch-delayed-source', 65536), /Remember willow/);
    const handoffs = (await agentLog('codex', line => line.startsWith('[FORGE_HARNESS_HANDOFF]') && line.includes('switch-delayed-source-1.md'))).filter(line => line.startsWith('[FORGE_HARNESS_HANDOFF]') && line.includes('switch-delayed-source-1.md'));
    assert.equal(handoffs.length, 1);
  } finally { config.agents.codex.launch = oldLaunch; }
});

test('switch accepts the same model and clears a draft, but refuses invalid targets and an unresponsive old agent', async () => {
  await createSession(board, { name: 'switch-guards', task: 'Guard turn', agent: 'claude', model: 'claude-test', account: 'auto' });
  const sessionId = board.card('switch-guards')!.sessionId;
  assert.equal((await post('/api/cards/switch-guards/harness', { agent: 'claude' })).status, 200);
  assert.equal((await post('/api/cards/switch-guards/harness', { agent: 'absent' })).status, 400);
  assert.equal((await post('/api/cards/switch-guards/harness', { agent: 'codex', model: 'other' })).status, 400);
  assert.equal((await post('/api/cards/missing/harness', { agent: 'codex' })).status, 404);
  const pane = board.pane('switch-guards')!;
  await tmux(config, ['send-keys', '-t', pane.id, '-l', 'draft']); await board.refresh();
  assert.equal((await post('/api/cards/switch-guards/harness', { agent: 'codex' })).status, 200);
  assert.equal(board.card('switch-guards')?.sessionId, sessionId);
  assert.equal(board.card('switch-guards')?.agent, 'codex');
  assert.ok(!(await readFile(join(dir, 'codex.log'), 'utf8')).includes('draft'));
  await launchFake('switch-busy', 'FAKE_BUSY=1');
  const busy = await post('/api/cards/switch-busy/harness', { agent: 'codex' });
  assert.equal(busy.status, 409); assert.match(busy.data.error, /^interrupt:/);
  await launchFake('switch-dialog', 'FAKE_DIALOG=1');
  const dialog = await post('/api/cards/switch-dialog/harness', { agent: 'codex' });
  assert.equal(dialog.status, 409); assert.equal(dialog.data.error, 'dismiss: dialog open');
  await launchFake('switch-question', 'FAKE_QUESTION=1');
  const question = await post('/api/cards/switch-question/harness', { agent: 'codex' });
  assert.equal(question.status, 409); assert.equal(question.data.error, 'dismiss: dialog open');
  const note = await board.note('Not a thread');
  assert.equal((await post(`/api/cards/${note.id}/harness`, { agent: 'codex' })).status, 409);
});

test('an open Claude terminal permission dialog is dismissed before switching', async () => {
  const id = 'switch-dismiss-dialog';
  await launchFake(id, 'FAKE_DIALOG=1 FAKE_DIALOG_DISMISS=1');
  const preflight = await api(`/api/cards/${id}/switch/preflight?to=codex`);
  assert.deepEqual([preflight.status, preflight.data.state, preflight.data.interrupts], [200, 'dialog', true]);
  const switched = await post(`/api/cards/${id}/harness`, { agent: 'codex', model: 'codex-test' });
  assert.equal(switched.status, 200, JSON.stringify(switched.data));
  assert.equal(switched.data.agent, 'codex');
  assert.equal(switched.data.segments[0].interrupted, true);
});

test('idle Codex terminal applies same-agent model and effort on the same native thread', async () => {
  config.agents.codex.models.push('codex-next');
  try {
    await createSession(board, { name: 'codex-setting', task: 'Initial Codex turn', agent: 'codex', model: 'codex-test', account: 'auto' });
    const nativeId = board.store.cards['codex-setting'].resumeId;
    const result = await post('/api/cards/codex-setting/harness', { agent: 'codex', model: 'codex-next', effort: 'high' });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.applied, 'now');
    assert.equal(result.data.model, 'codex-next');
    assert.equal(board.store.cards['codex-setting'].resumeId, nativeId);
    assert.equal(result.data.segments?.length || 0, 0);
    const source = board.conversationSource('codex-setting');
    assert.ok(source?.pid);
    const argv = await readFile(`/proc/${source.pid}/cmdline`, 'utf8');
    assert.match(argv, /--model\0codex-next/);
    assert.match(argv, /model_reasoning_effort=high/);
    await post('/api/cards/codex-setting/message', { text: 'After model change' });
    assert.ok(await until(async () => (await readFile(join(dir, 'codex.log'), 'utf8')).split('\n').some(line => line.includes('After model change'))));
  } finally { config.agents.codex.models.pop(); }
});

test('working Codex terminal applies a queued model and effort at the next idle boundary', async () => {
  config.agents.codex.models.push('codex-next');
  try {
    await launchFakeKind('codex-setting-working', 'codex', 'FAKE_BUSY=1 FAKE_INTERRUPTIBLE=1');
    const result = await post('/api/cards/codex-setting-working/harness', { agent: 'codex', model: 'codex-next', effort: 'high' });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.applied, 'next-turn');
    const pane = board.pane('codex-setting-working')!;
    await tmux(config, ['send-keys', '-t', pane.id, 'Escape']);
    assert.ok(await until(async () => {
      await board.refresh();
      const source = board.conversationSource('codex-setting-working');
      if (!source?.pid) return false;
      const argv = await readFile(`/proc/${source.pid}/cmdline`, 'utf8').catch(() => '');
      return argv.includes('--model\0codex-next') && argv.includes('model_reasoning_effort=high');
    }, 12000));
    assert.equal(board.card('codex-setting-working')?.model, 'codex-next');
  } finally { config.agents.codex.models.pop(); }
});

test('reload during a switch shares one server operation and another target gets 409', async () => {
  const id = 'switch-reload';
  await createSession(board, { name: id, task: 'Keep this request', agent: 'claude', model: 'claude-test', account: 'auto' });
  const body = JSON.stringify({ agent: 'codex', model: 'codex-test' });
  const controller = new AbortController();
  const abandoned = fetch(base + `/api/cards/${id}/harness`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: controller.signal }).catch(() => null);
  await new Promise(resolve => setTimeout(resolve, 100));
  const resumed = post(`/api/cards/${id}/harness`, { agent: 'codex', model: 'codex-test' });
  const conflict = post(`/api/cards/${id}/harness`, { agent: 'claude', model: 'claude-test' });
  controller.abort(); await abandoned;
  const [same, other] = await Promise.all([resumed, conflict]);
  assert.equal(other.status, 409, JSON.stringify(other.data));
  assert.equal(other.data.error, 'switch in progress');
  assert.equal(same.status, 200, JSON.stringify(same.data));
  assert.equal(same.data.agent, 'codex');
  assert.equal(same.data.segments.length, 1);
  const handoffs = (await agentLog('codex', line => line.startsWith('[FORGE_HARNESS_HANDOFF]') && line.includes('switch-reload-1.md'))).filter(line => line.startsWith('[FORGE_HARNESS_HANDOFF]') && line.includes('switch-reload-1.md'));
  assert.equal(handoffs.length, 1);
});

test('Claude limit wall is a pane fact and offers an explicit switch', async () => {
  await launchFake('switch-limit', 'FAKE_WALL=1');
  assert.ok(await until(async () => { await board.refresh(); return board.card('switch-limit')?.limit?.agent === 'claude'; }));
  const wall = board.card('switch-limit')!;
  assert.deepEqual(wall.limit, { agent: 'claude', resetsAt: '2026-11-13T00:00:00Z' });
  assert.equal(wall.harness?.canSwitch, true);
  const switched = await post('/api/cards/switch-limit/harness', { agent: 'codex' });
  assert.equal(switched.status, 200, JSON.stringify(switched.data));
  assert.equal(switched.data.limit, null);
});

for (const from of ['claude', 'codex'] as const) test(`terminal ${from} mid-turn switch transfers two queued owner messages exactly once`, async () => {
  const to = from === 'claude' ? 'codex' : 'claude';
  const id = `queued-terminal-${from}`;
  await launchFakeKind(id, from, 'FAKE_BUSY=1 FAKE_INTERRUPTIBLE=1');
  const pane = board.pane(id)!;
  const messages = [`${id} owner one`, `${id} owner two`];
  for (const message of messages) await send(config, pane.id, message);
  const before = await api(`/api/cards/${id}/switch/preflight?to=${to}&model=${to}-test`);
  assert.deepEqual([before.status, before.data.state, before.data.queued], [200, 'turn', 2], JSON.stringify(before));
  const result = await post(`/api/cards/${id}/harness`, { agent: to, model: `${to}-test` });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.segments[0].interrupted, true);
  assert.match((await agentLog(to, line => line.startsWith('[FORGE_HARNESS_HANDOFF]') && line.includes(id))).find(line => line.startsWith('[FORGE_HARNESS_HANDOFF]') && line.includes(id))!, /Continue the interrupted owner request/);
  const lines = (await agentLog(to, line => messages.includes(line), 2)).filter(line => messages.includes(line));
  assert.deepEqual(lines, messages);
  const conversation = new ConversationService(board, false);
  try {
    const page = await conversation.page(id, null, 60);
    for (const message of messages) assert.equal(page.events.filter(event => event.k === 'user' && event.text === message).length, 1, message);
  } finally { conversation.close(); }
});

test('terminal switch interrupts the queued Claude turn that starts after the first Escape', async () => {
  const id = 'queued-turn-claude';
  await launchFakeKind(id, 'claude', 'FAKE_BUSY=1 FAKE_INTERRUPTIBLE=1 FAKE_QUEUE_TURN=1 FAKE_QUEUE_DRAFT=1 FAKE_CLEAR_DELAY=6');
  const pane = board.pane(id)!;
  const message = 'Owner message still needs the new agent';
  await send(config, pane.id, message);
  const before = await api(`/api/cards/${id}/switch/preflight?to=codex&model=codex-test`);
  assert.deepEqual([before.status, before.data.state, before.data.queued], [200, 'turn', 1]);
  const switched = await post(`/api/cards/${id}/harness`, { agent: 'codex', model: 'codex-test' });
  assert.equal(switched.status, 200, JSON.stringify(switched.data));
  const lines = (await agentLog('codex', line => line === message)).filter(line => line === message);
  assert.deepEqual(lines, [message]);
  const conversation = new ConversationService(board, false);
  try {
    const page = await conversation.page(id, null, 60);
    assert.equal(page.events.filter(event => event.k === 'user' && event.text === message).length, 1);
  } finally { conversation.close(); }
});

test('Claude startup chooses trust instead of the new default exit option', async () => {
  const launch = config.agents.claude.launch;
  config.agents.claude.launch = `env FAKE_TRUST=1 FAKE_TRUST_DEFAULT_NO=1 ${launch}`;
  try {
    const card = await createSession(board, { name: 'trust-default-no', task: 'Trusted first message', agent: 'claude', model: 'claude-test', account: 'auto' });
    assert.equal(card.agent, 'claude');
    assert.ok((await agentLog('claude', line => line === 'Trusted first message')).includes('Trusted first message'));
  } finally { config.agents.claude.launch = launch; }
});

test('failed target launch resumes previous native id in the same session', async () => {
  await createSession(board, { name: 'switch-rollback', task: 'Before failure', agent: 'claude', model: 'claude-test', account: 'auto' });
  const original = board.card('switch-rollback')!;
  const id = board.store.cards['switch-rollback'].resumeId;
  const launch = config.agents.codex.launch;
  config.agents.codex.launch = `env FAKE_FAIL=1 ${launch}`;
  try { assert.equal((await post('/api/cards/switch-rollback/harness', { agent: 'codex' })).status, 502); }
  finally { config.agents.codex.launch = launch; }
  assert.equal(board.card('switch-rollback')?.agent, 'claude');
  assert.equal(board.card('switch-rollback')?.sessionId, original.sessionId);
  assert.equal(board.store.cards['switch-rollback'].resumeId, id);
  assert.equal(board.card('switch-rollback')?.segments?.length || 0, 0);
  const resumed = JSON.parse(await readFile(join(dir, '.claude', 'sessions', `${board.pane('switch-rollback')!.pid}.json`), 'utf8'));
  assert.equal(resumed.sessionId, id);
});

test('CLI resolves --card through the agent socket and returns the switched card', async () => {
  await createSession(board, { name: 'switch-cli', task: 'CLI owner turn', agent: 'codex', model: 'codex-test', account: 'auto' });
  const result = await exec(cli, ['card', 'harness', 'claude', '--model', 'claude-test', '--card', 'switch-cli'], { env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket } });
  assert.equal(JSON.parse(result.stdout).agent, 'claude'); assert.equal(JSON.parse(result.stdout).model, 'claude-test');
  assert.equal(board.card('switch-cli')?.agent, 'claude');
});

test('a switched Codex thread wakes by its current native id', async () => {
  await createSession(board, { name: 'switch-wake', task: 'Wake turn', agent: 'claude', model: 'claude-test', account: 'auto' });
  assert.equal((await post('/api/cards/switch-wake/harness', { agent: 'codex' })).status, 200);
  const id = board.store.cards['switch-wake'].resumeId;
  assert.ok(id);
  await send(config, board.pane('switch-wake')!.id, '/exit');
  assert.ok(await until(async () => { await board.refresh(); return !!board.pane('switch-wake')?.dead && !!board.card('switch-wake')?.canWake; }));
  await board.wakeReady('switch-wake', 'test');
  assert.equal(board.card('switch-wake')?.agent, 'codex');
  assert.equal(board.store.cards['switch-wake'].resumeId, id);
  assert.equal(board.card('switch-wake')?.segments?.length, 1);
  await send(config, board.pane('switch-wake')!.id, '/exit');
  assert.ok(await until(async () => { await board.refresh(); return !!board.pane('switch-wake')?.dead; }));
  const asleepSwitch = await post('/api/cards/switch-wake/harness', { agent: 'claude' });
  assert.equal(asleepSwitch.status, 200, JSON.stringify(asleepSwitch.data));
  assert.equal(asleepSwitch.data.agent, 'claude');
  assert.equal(asleepSwitch.data.applied, 'on-wake');
  assert.equal(asleepSwitch.data.segments.length, 1);
  await board.wakeReady('switch-wake', 'test');
  assert.equal(board.card('switch-wake')?.segments?.length, 2);
});

test('an asleep Claude terminal switches to Codex and wakes the target', async () => {
  const id = 'sleep-claude-switch';
  await createSession(board, { name: id, task: 'Original request', agent: 'claude', model: 'claude-test', account: 'auto' });
  const nativeId = board.store.cards[id].resumeId;
  await tmux(config, ['set-option', '-w', '-t', board.pane(id)!.id, 'remain-on-exit', 'on']);
  await send(config, board.pane(id)!.id, '/exit');
  assert.ok(await until(async () => { await board.refresh(); return !!board.pane(id)?.dead; }));
  const preflight = await api(`/api/cards/${id}/switch/preflight?to=codex`);
  assert.deepEqual([preflight.status, preflight.data.state, preflight.data.interrupts], [200, 'asleep', false]);
  const switched = await post(`/api/cards/${id}/harness`, { agent: 'codex', model: 'codex-test' });
  assert.equal(switched.status, 200, JSON.stringify(switched.data));
  assert.equal(switched.data.agent, 'codex');
  assert.equal(switched.data.applied, 'on-wake');
  assert.equal(board.pane(id)?.dead, true);
  await board.wakeReady(id, 'test');
  assert.equal(board.card(id)?.segments?.[0].id, nativeId);
  assert.equal(board.card(id)?.segments?.[0].interrupted, false);
});

for (const from of ['claude', 'codex'] as const) test(`a gone ${from} terminal without a pane switches and wakes the other agent`, async () => {
  const to = from === 'claude' ? 'codex' : 'claude';
  const id = `gone-${from}-switch`;
  await createSession(board, { name: id, task: 'Original request', agent: from, model: `${from}-test`, account: 'auto' });
  const nativeId = board.store.cards[id].resumeId;
  await tmux(config, ['kill-session', '-t', id]);
  await board.refresh();
  assert.equal(board.pane(id), undefined);
  assert.equal(board.card(id)?.agentState, 'gone');
  const switched = await post(`/api/cards/${id}/harness`, { agent: to, model: `${to}-test` });
  assert.equal(switched.status, 200, JSON.stringify(switched.data));
  assert.equal(switched.data.agent, to);
  assert.equal(switched.data.applied, 'on-wake');
  assert.equal(board.pane(id), undefined);
  await board.wakeReady(id, 'test');
  assert.equal(board.card(id)?.segments?.[0].id, nativeId);
  assert.ok(board.pane(id));
});

test('a failed switch from a gone terminal leaves the old thread ready to wake', async () => {
  const id = 'gone-rollback';
  await createSession(board, { name: id, task: 'Original request', agent: 'claude', model: 'claude-test', account: 'auto' });
  const nativeId = board.store.cards[id].resumeId;
  await tmux(config, ['kill-session', '-t', id]);
  await board.refresh();
  const launch = config.agents.codex.launch;
  config.agents.codex.launch = 'false';
  try {
    const deferred = await post(`/api/cards/${id}/harness`, { agent: 'codex', model: 'codex-test' });
    assert.equal(deferred.status, 200, JSON.stringify(deferred.data));
    await assert.rejects(board.wakeReady(id, 'test'));
    assert.equal(board.card(id)?.agent, 'codex');
    assert.equal(board.store.cards[id].resumeId, nativeId);
    assert.equal(board.pane(id), undefined);
    config.agents.codex.launch = launch;
    const wake = await post(`/api/cards/${id}/wake`, {});
    assert.equal(wake.status, 200, JSON.stringify(wake.data));
    assert.equal(board.card(id)?.agent, 'codex');
    assert.ok(board.pane(id));
  } finally { config.agents.codex.launch = launch; }
});

test('Claude wake follows the account chooser and persists the home actually used; Codex keeps its saved home', async () => {
  const claudeParked = join(dir, '.claude-5.parked-example');
  const claudeSaved = join(dir, '.claude-2');
  const codexOther = join(dir, '.codex-2');
  await Promise.all([mkdir(claudeParked), mkdir(claudeSaved), mkdir(codexOther)]);
  const chooser = join(dir, 'wake-chooser');
  await writeFile(chooser, `#!/bin/sh\ncase "$1" in claude) printf '%s\\n' '${claudeParked}';; codex) printf '%s\\n' '${codexOther}';; esac\n`);
  await chmod(chooser, 0o755);
  const oldHooks = config.hooks;
  const oldClaudeGlob = config.agents.claude.homesGlob;
  const oldCodexGlob = config.agents.codex.homesGlob;
  config.hooks = { ...oldHooks, pickAccount: chooser };
  config.agents.claude.homesGlob = join(dir, '.claude*');
  config.agents.codex.homesGlob = join(dir, '.codex*');
  try {
    const cases = [
      { kind: 'claude', name: 'wake-account-claude', savedHome: join(dir, '.claude'), expected: claudeParked },
      { kind: 'claude', name: 'wake-account-claude-fallback', savedHome: claudeSaved, expected: claudeSaved },
      { kind: 'codex', name: 'wake-account-codex', savedHome: join(dir, '.codex'), expected: join(dir, '.codex') },
    ] as const;
    for (const { kind, name, savedHome, expected } of cases) {
      if (name.endsWith('fallback')) await writeFile(chooser, "#!/bin/sh\nprintf '%s\\n' '/missing-account-home'\n");
      if (kind === 'codex') await writeFile(chooser, `#!/bin/sh\nprintf '%s\\n' '${codexOther}'\n`);
      await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `exec env FAKE_KIND=${kind} ${config.agents[kind].homeEnv}='${savedHome}' '${join(dir, `fake${kind}`)}' --model ${kind}-test`]);
      assert.ok(await until(async () => { await board.refresh(); return board.card(name)?.agent === kind; }));
      if (kind === 'claude') {
        await mkdir(join(savedHome, 'projects', 'sample'), { recursive: true });
        await writeFile(join(savedHome, 'projects', 'sample', 'wake-claude.jsonl'), '{}\n');
      }
      await board.store.set({ ...board.store.cards[name], resumeId: `wake-${kind}`, resumeHome: savedHome, resumeCwd: dir });
      await tmux(config, ['kill-session', '-t', `=${name}:`]);
      assert.ok(await until(async () => { await board.refresh(); return board.card(name)?.canWake === true; }));
      await board.wake(name);
      assert.equal(board.store.cards[name].resumeHome, expected);
      assert.ok(await until(async () => { await board.refresh(); return board.card(name)?.agent === kind && board.card(name)?.agentState !== 'gone'; }));
      assert.equal(board.card(name)?.account, expected === claudeParked ? 'cuenta 5' : expected === claudeSaved ? 'cuenta 2' : 'principal');
    }
  } finally {
    config.hooks = oldHooks;
    config.agents.claude.homesGlob = oldClaudeGlob;
    config.agents.codex.homesGlob = oldCodexGlob;
  }
});

test('a bound routine switches in its persistent card and pane', async () => {
  const routines = config.routines;
  const boards = config.boards;
  config.boards = [...boards, { id: 'routines', name: 'Routines', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true }];
  config.routines = [{ id: 'switch', name: 'Switch routine', cadence: 'daily', session: 'routine-switch', agent: 'claude', model: 'claude-test', prompt: 'Routine' }];
  try {
    await launchFake('routine-switch', '');
    const before = board.card('routine-switch')!;
    assert.equal(before.kind, 'routine');
    const result = await post('/api/cards/routine-switch/harness', { agent: 'codex' });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.kind, 'routine');
    assert.equal(result.data.sessionId, before.sessionId);
    assert.equal(result.data.agent, 'codex');
    assert.equal(result.data.segments.length, 1);
    // Asleep it has no tmux session. The switch waits for the next message and starts the other agent then.
    await board.store.set({ ...board.store.cards['routine-switch'], sleptAt: new Date().toISOString() });
    await tmux(config, ['kill-session', '-t', 'routine-switch']);
    await board.refresh();
    assert.equal(board.card('routine-switch')?.asleep, true);
    const asleep = await post('/api/cards/routine-switch/harness', { agent: 'claude', model: 'claude-test' });
    assert.equal(asleep.data.applied, 'on-wake', JSON.stringify(asleep.data));
    await board.wakeReady('routine-switch', 'test');
    assert.equal(board.card('routine-switch')?.agent, 'claude');
    assert.equal(board.card('routine-switch')?.segments?.length, 2);
    assert.equal(board.pane('routine-switch')?.session, 'routine-switch');
  } finally {
    config.routines = routines;
    config.boards = boards;
    await board.refresh();
  }
});

test('first Codex prompt starting with No reaches its new thread once', async () => {
  const task = 'No changes needed';
  await createSession(board, { name: 'first-no', task, agent: 'codex', model: 'codex-test' });
  assert.equal((await agentLog('codex', line => line === task)).filter(line => line === task).length, 1);
  assert.ok(board.pane('first-no'));
});

test('first prompt survives a blank redraw after submission', async () => {
  const agent = config.agents.claude, launch = agent.launch;
  agent.launch = launch.replace('FAKE_KIND=claude', 'FAKE_KIND=claude FAKE_BLANK=600');
  try {
    await createSession(board, { name: 'first-blank', task: 'Start blank', agent: 'claude', model: 'claude-test' });
    assert.equal((await agentLog('claude', line => line === 'Start blank')).filter(line => line === 'Start blank').length, 1);
    assert.ok(board.pane('first-blank'));
  } finally { agent.launch = launch; }
});

test('a new thread stays open when his second message arrives before the first is confirmed', async () => {
  const agent = config.agents.claude, { launch, process: name } = agent, refresh = board.refresh, script = join(dir, 'claude');
  await writeFile(script, await readFile(join(dir, 'fakeclaude'), 'utf8')); await chmod(script, 0o755);
  agent.process = 'claude'; agent.launch = launch.replaceAll(join(dir, 'fakeclaude'), script);
  try {
    let second: Promise<void> | undefined;
    await createSession(board, { name: 'quick-second', task: 'First words', agent: 'claude', model: 'claude-test' }, undefined, undefined, card => {
      const pane = board.pane(card.id)!.id;
      second = (async () => {
        await agentLog('claude', line => line === 'First words');
        await send(config, pane, 'Second words');
        await agentLog('claude', line => line === 'Second words');
      })();
      board.refresh = async (...args) => { await second; return refresh.apply(board, args); };
    });
    board.refresh = refresh;
    assert.ok(second); assert.ok(board.pane('quick-second'));
  } finally { board.refresh = refresh; agent.process = name; agent.launch = launch; }
});

test('a Claude terminal with background work confirms its exit and switches', async () => {
  const name = 'exit-with-tasks', log = join(dir, name + '.log');
  await launchFake(name, `FAKE_EXIT_TASKS=1 FAKE_LOG='${log}'`);
  await send(config, board.pane(name)!.id, 'Ready for exit');
  await board.refresh();
  const reply = await post(`/api/cards/${name}/harness`, { agent: 'codex' });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.equal(board.card(name)?.agent, 'codex');
  // One Enter: the exit question takes it, and nothing else is typed into the old agent.
  assert.deepEqual((await readFile(log, 'utf8')).split('\n').filter(line => line === '/exit').length, 1);
});

test('only the exit question with its stop option selected is confirmed', () => {
  const ask = (first: string, second: string, end = 'enter to confirm · esc to cancel') => ['Done.', '────', '  Background work is running', '  The following will stop when you exit:', '  shell · Watch a build', first, second, '    3. Stay', '', `  ${end}`, ''].join('\n');
  assert.equal(exitStopsTasks(ask('  \x1b[1m❯ 1. Exit and stop tasks\x1b[0m', '    2. Move to background and exit')), true);
  assert.equal(exitStopsTasks(ask('    1. Exit and stop tasks', '  ❯ 2. Move to background and exit')), false);
  assert.equal(exitStopsTasks(ask('  ❯ 1. Exit and stop tasks', '    2. Move to background and exit', '❯ next message')), false);
  assert.equal(exitStopsTasks('Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel'), false);
});

for (const action of ['archive', 'switch']) test('slow Claude /exit during ' + action, async () => {
  const name = 'slow-' + action, log = join(dir, name + '.log');
  await launchFake(name, `FAKE_BLANK=2400 FAKE_LOG='${log}'`);
  const pane = board.pane(name)!;
  await send(config, pane.id, 'Ready for exit');
  await board.refresh();
  if (action === 'switch') {
    const reply = await post(`/api/cards/${name}/harness`, { agent: 'codex' });
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
    assert.equal(board.card(name)?.agent, 'codex');
  } else {
    const group = config.boards[0].groups;
    group.push('archived');
    try {
      await board.endCard(name, false, pane);
      assert.ok(board.store.cards[name].closedAt);
    } finally { group.pop(); }
  }
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['Ready for exit', '/exit']);
});

test('existing Codex thread accepts an option-like draft', async () => {
  const name = 'codex-draft';
  await createSession(board, { name, task: 'Ready to review', agent: 'codex', model: 'codex-test' });
  const text = 'Continue the review';
  const reply = await post(`/api/cards/${name}/send`, { text, requireComposer: true, idempotencyKey: 'draft-1234' });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.equal((await agentLog('codex', line => line === text)).filter(line => line === text).length, 1);
});

for (const from of ['claude', 'codex'] as const) test(from + ' switch persists each step and hands the uncertain tail back to the owner', async t => {
  const id = 'uncertain-' + from, to = from === 'claude' ? 'codex' : 'claude', path = '/api/cards/' + id;
  await launchFakeKind(id, from, 'FAKE_BUSY=1 FAKE_INTERRUPTIBLE=1');
  const messages = ['first', 'second', 'third'].map(word => id + ' ' + word);
  for (const message of messages) await send(config, board.pane(id)!.id, message);
  const loaded = async () => { const disk = new Store(board.store.path); await disk.load(); return disk.cards[id].held!; };
  const stop = board['stopSession'].bind(board);
  board['stopSession'] = async (...args) => {
    assert.deepEqual((await loaded()).map(m => [m.text, m.state]), messages.map(text => [text, 'not_sent']));
    return stop(...args);
  };
  const deliver = board.sendMessageToPane.bind(board);
  t.mock.method(board, 'sendMessageToPane', async (...args: Parameters<typeof deliver>) => {
    if (args[1] === messages[1]) {
      assert.deepEqual((await loaded()).map(m => m.text), messages.slice(1));
      throw new Error('delivery uncertain');
    }
    await deliver(...args);
  });
  const result = await post(path + '/harness', { agent: to });
  board['stopSession'] = stop;
  assert.deepEqual([result.status, result.data.error], [409, 'delivery uncertain']);
  const held = await loaded();
  assert.deepEqual(held.map(m => m.state), ['uncertain', 'not_sent']);
  assert.ok(held[0].attempt?.home && held[0].attempt.id && held[0].attempt.at);
  const matches = (line: string) => messages.includes(line);
  await board.refresh();
  assert.deepEqual((await agentLog(to, matches)).filter(matches), [messages[0]]);
  assert.equal(board.card(id)?.heldCount, 2);
  assert.equal((await post(path + '/held', { id: held[0].id, action: 'send' })).status, 409);
  for (const m of held) assert.equal((await post(path + '/held', { id: m.id, action: 'send', again: true })).status, 200);
  assert.deepEqual((await agentLog(to, matches, 3)).filter(matches), messages);
  assert.equal(await loaded(), undefined);
});

test('held messages stay separate from the live queue through a switch and back', async () => {
  const id = 'blocked-switch', path = '/api/cards/' + id;
  await launchFake(id, '');
  const messages = ['held first', 'held second'];
  const held = board.store.cards[id].held = messages.map((text, i) => ({ id: 'held-line-' + i, text, state: 'not_sent' as const, at: new Date().toISOString() }));
  const status = async () => (await api(path + '/conversation/status')).data;
  for (const agent of ['codex', 'claude']) {
    assert.deepEqual((await status()).held, held);
    const result = await post(path + '/harness', { agent });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    const data = await status();
    assert.deepEqual(data.held, held);
    assert.deepEqual([data.queued, data.queuedCount], [[], 0]);
  }
  await board.refresh();
  for (const line of held) assert.equal((await post(path + '/held', { id: line.id, action: 'send' })).status, 200);
  const matches = (line: string) => messages.includes(line);
  assert.deepEqual((await agentLog('claude', matches, 2)).filter(matches), messages);
  assert.equal((await status()).held, undefined);
});

test('a board message wakes a sleeping thread without sending held lines', async () => {
  const id = 'wake-queue';
  await createSession(board, { name: id, task: 'Original request', agent: 'claude', model: 'claude-test', account: 'auto' });
  await tmux(config, ['kill-session', '-t', id]);
  await board.refresh();
  assert.equal(board.card(id)?.agentState, 'gone');
  assert.equal(board.pane(id), undefined);
  const older = 'wake-queue older', newer = 'wake-queue newer';
  board.store.cards[id].held = [{ id: 'held-line', text: older, at: new Date().toISOString(), state: 'not_sent' }];
  await board.store.save();
  const result = await post('/api/cards/' + id + '/message', { text: newer });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.ok(board.pane(id));
  await board.sendThreadMessage(id, '[de sample] wake-queue other');
  const matches = (line: string) => line.includes('wake-queue ');
  assert.deepEqual((await agentLog('claude', matches, 2)).filter(matches), ['[OWNER] ' + newer, '[de sample] wake-queue other']);
  assert.equal(board.store.cards[id].held?.[0].text, older);
});

test('switch teardown drains an active poll writing state', async t => {
  const store = new Store(join(dir, 'poll.json'));
  const polling = new BoardService(config, store);
  const http = createHttp(polling);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const write = fs.writeFile;
  let writing!: () => void;
  const started = new Promise<void>(resolve => writing = resolve);
  fs.writeFile = async (path, data, options) => {
    if (String(path).startsWith(store.path + '.')) {
      writing();
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    return write(path, data, options);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.writeFile = write; syncBuiltinESMExports(); });
  // Pruning a stale column order makes this pass write the state file.
  store.order['work:2'] = ['absent'];
  const pass = polling.refresh();
  try {
    await Promise.race([pass, started]);
    assert.equal(polling.refreshing(), true);
    await stopPolling(http, polling);
    assert.equal(polling.refreshing(), false);
    assert.equal(polling['sleeperRunning'], false);
    assert.deepEqual(JSON.parse(await readFile(store.path, 'utf8')).order, {});
  } finally {
    if (http.listening) await stopPolling(http, polling);
    await pass;
  }
});

for (const transport of ['protocol', 'terminal']) test('a terminal that keeps its queue on failed switch to ' + transport + ' leaves no held copy', async t => {
  const id = 'source-keeps-' + transport;
  await launchFake(id, 'FAKE_BUSY=1 FAKE_INTERRUPTIBLE=1');
  await send(config, board.pane(id)!.id, 'still queued');
  assert.ok(await until(async () => (await board.switchPreflight(id, 'codex')).queued === 1));
  const previous = { id: 'previous', at: new Date().toISOString(), text: 'still queued', state: 'not_sent' as const };
  board.store.cards[id].held = [previous];
  await board.store.save();
  await tmux(config, ['set-option', '-t', id, '@forja_created', '1']);
  t.mock.method(board as any, 'stopSession', async () => {
    const disk = new Store(board.store.path); await disk.load();
    assert.equal(disk.cards[id].held?.length, 2);
    throw new Error('stop refused');
  });
  await assert.rejects(board.switchHarness(id, 'codex', undefined, transport), /stop refused/);
  assert.equal((await board.switchPreflight(id, 'codex')).queued, 1);
  const disk = new Store(board.store.path); await disk.load();
  assert.deepEqual(disk.cards[id].held, [previous]);
  assert.equal(board.card(id)?.heldCount, 1);
});

test('failed terminal stop leaves only the interrupted line held', async t => {
  const id = 'partly-drained';
  await launchFake(id, 'FAKE_BUSY=1 FAKE_INTERRUPTIBLE=1 FAKE_QUEUE_TURN=1');
  for (const line of ['first', 'second']) await send(config, board.pane(id)!.id, line);
  assert.ok(await until(async () => (await board.switchPreflight(id, 'codex')).queued === 2));
  await tmux(config, ['set-option', '-t', id, '@forja_created', '1']);
  t.mock.method(board as any, 'stopSession', async () => { throw new Error('stop refused'); });
  await assert.rejects(board.switchHarness(id, 'codex'), /stop refused/);
  assert.equal((await board.switchPreflight(id, 'codex')).queued, 1);
  const disk = new Store(board.store.path); await disk.load();
  assert.deepEqual(disk.cards[id].held?.map(line => line.text), ['first']);
  assert.equal(board.card(id)?.heldCount, 1);
});

test('completion notice waits for a running switch, even when it fails', async t => {
  const id = 'waiting-notice';
  await launchFake(id, '');
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  t.mock.method(board, 'switchPreflight', async () => { await gate; throw new Error('preflight failed'); });
  const result = assert.rejects(board.switchHarness(id, 'codex'), /preflight failed/);
  const send = t.mock.method(board, 'sendMessageToPane', async () => {});
  board['tellRequester']({ ...board.card(id)!, id: 'sender' }, id, 'done');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(send.mock.callCount(), 0);
  release();
  await result;
  assert.ok(await until(() => send.mock.callCount() === 1));
  assert.equal(send.mock.calls[0].arguments[1], '[FORGE] sender terminó lo que pediste: done');
});

test('thread hides the switch offer when Codex has resumed past a limit', async () => {
  const id = 'switch-resumed';
  await launchFakeKind(id, 'codex', 'FAKE_WALL=1 FAKE_BUSY=1 FAKE_INTERRUPTIBLE=1');
  assert.ok(await until(async () => { await board.refresh(); return !!board.card(id)?.workActive; }));
  const card = board.card(id)!;
  assert.deepEqual([card.harness?.canSwitch, card.limit], [false, null]);
});
