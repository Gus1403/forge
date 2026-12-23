import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { tmux } from '../src/tmux.js';
import { processes } from '../src/agents.js';
import { validTitle } from '../src/naming.js';
import { classifyActivity, type ActivityTask } from '../src/activity.js';
import type { Activity } from '../src/types.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-test-ten-${process.pid}`;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
let dir: string, home: string, fake: string, config: Config, board: BoardService, http: ReturnType<typeof createHttp>, base: string;
async function until(check: () => boolean | Promise<boolean>, label: string) { const deadline = Date.now() + 10000; while (Date.now() < deadline) { if (await check()) return; await wait(100); } throw new Error(`${label} timed out`); }
async function api(path: string, method = 'GET', body?: unknown) { const response = await fetch(base + path, { method, headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) }); return { status: response.status, value: await response.json() }; }
async function launch(name: string, taskId?: string, record = false) {
  const id = `conv-${name}`;
  const transcript = join(home, 'projects', 'p', `${id}.jsonl`);
  const output = taskId ? join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'p', id, 'tasks', `${taskId}.output`) : '';
  if (taskId) {
    await mkdir(join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'p', id, 'tasks'), { recursive: true });
    await writeFile(output, '');
    const at = new Date().toISOString();
    const rows = [
      { type: 'assistant', uuid: `${name}-call`, timestamp: at, message: { content: [{ type: 'tool_use', id: `${name}-tool`, name: 'Bash', input: { command: 'sleep 120', description: 'Review campaign results', run_in_background: true } }] } },
      { type: 'user', uuid: `${name}-result`, timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: `${name}-tool`, content: `Command running in background with ID: ${taskId}. Output is being written to: ${output}.` }] }, toolUseResult: { backgroundTaskId: taskId, outputFile: output } },
    ];
    await writeFile(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  } else await writeFile(transcript, JSON.stringify({ type: 'user', uuid: `${name}-initial`, timestamp: new Date().toISOString(), message: { content: 'Start this work' } }) + '\n');
  const env = (taskId ? ` FAKE_BACKGROUND_OUTPUT=${quote(output)} FAKE_BACKGROUND_CMD=${quote('sleep 120')}` : '') + (record ? ` FAKE_CLAUDE_TRANSCRIPT=${quote(transcript)}` : '');
  await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `exec env CLAUDE_CONFIG_DIR=${quote(home)} FAKE_SESSION_ID=${quote(id)}${env} ${quote(fake)} --work 2200`]);
  await until(async () => { await board.refresh(); return !!board.card(name)?.sessionId; }, `${name} seen`);
  // a loaded host starts the agent late: type only once its input box is drawn, or the keys reach a terminal not yet reading them
  await until(async () => (await tmux(config, ['capture-pane', '-p', '-t', `=${name}:`])).includes('❯'), `${name} ready`);
  return { id, output, transcript };
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-ten-'));
  home = join(dir, 'home'); await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'p'), { recursive: true });
  fake = join(dir, 'fakeclaude'); await writeFile(fake, `#!${process.execPath}\n` + await readFile(join(import.meta.dirname, 'fixtures/fake-claude.mjs'), 'utf8')); await chmod(fake, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true }, naming: { enabled: false },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true },
      { id: 'customers', name: 'Customers', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], customers: true, match: ['^customer-'] }],
    agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: fake, workingPattern: 'esc to interrupt' } } });
  const store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store); await board.refresh();
  http = createHttp(board); await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
});
after(async () => { await new Promise<void>(resolve => http?.close(() => resolve())); if (config) await tmux(config, ['kill-server']).catch(() => {}); if (dir) await rm(dir, { recursive: true, force: true }); });

test('terminal turn, live background shell, stopped shell and dead shell have distinct activity', async () => {
  await launch('turn-case');
  assert.equal(board.card('turn-case')?.activity.state, 'none');
  await tmux(config, ['send-keys', '-t', '=turn-case:', 'Inspect now', 'Enter']);
  await until(async () => { await board.refresh(); return board.card('turn-case')?.activity.state === 'turn'; }, 'turn visible');
  assert.equal(board.state.activityCounts?.turn, 1);
  await until(async () => { await board.refresh(); return board.card('turn-case')?.activity.state === 'none'; }, 'turn ended');
  await launch('job-case', 'job-a');
  await until(async () => { await board.refresh(); return board.card('job-case')?.activity.state === 'command'; }, 'job visible');
  const job = board.card('job-case')!.activity.job!;
  assert.deepEqual([job.label, job.kind, job.alive], ['Review campaign results', 'shell', true]);
  assert.equal(board.card('job-case')?.turn, 'working', 'placement remains unchanged');
  assert.equal(board.state.activityCounts?.command, 1);
  const tally = (id: string) => board.state.cards.filter(card => card.board === id).reduce((counts, card) => {
    if (card.activity.state !== 'none') counts[card.activity.state]++;
    return counts;
  }, { turn: 0, agents: 0, command: 0, background: 0 });
  assert.deepEqual(board.state.activityCountsByBoard?.work, tally('work'), 'folder counts match its visible cards');
  await launch('customer-009', 'job-c');
  await until(async () => { await board.refresh(); return board.card('customer-009')?.activity.state === 'command'; }, 'customer job visible');
  assert.deepEqual(board.state.activityCountsByBoard?.work, tally('work'));
  assert.deepEqual(board.state.activityCountsByBoard?.customers, tally('customers'));
  assert.equal(board.state.activityCounts?.command, board.state.activityCountsByBoard!.work.command + board.state.activityCountsByBoard!.customers.command);
  assert.equal((await api('/api/cards/job-case/conversation/tasks/job-a/stop', 'POST')).status, 200);
  assert.equal((await api('/api/cards/job-case/conversation/tasks/job-a/stop', 'POST')).status, 409);
  await launch('dead-case', 'job-b');
  await until(async () => { await board.refresh(); return board.card('dead-case')?.activity.state === 'command'; }, 'second job visible');
  const panePid = Number((await tmux(config, ['display-message', '-p', '-t', '=dead-case:', '#{pane_pid}'])).trim());
  const tree = await processes([panePid]); const shell = tree.find(proc => proc.ppid === panePid && proc.comm === 'sh');
  assert.ok(shell); process.kill(shell.pid, 'SIGKILL');
  await until(async () => { await board.refresh(); return board.card('dead-case')?.stuck?.code === 'job-died'; }, 'dead job reported');
  const persisted = new Store(board.store.path); await persisted.load(); const restarted = new BoardService(config, persisted); await restarted.refresh();
  assert.deepEqual([restarted.card('dead-case')?.activity.state, restarted.card('dead-case')?.stuck?.code], ['none', 'job-died']);
});

test('a died job is told to its session once by Forge after the grace, and the warning waits for the hold', async () => {
  config.stuck = { graceMs: 0, holdMs: 600000 };
  try {
    const { transcript } = await launch('nudge-case', 'job-n', true);
    await until(async () => { await board.refresh(); return board.card('nudge-case')?.activity.state === 'command'; }, 'nudge job visible');
    const panePid = Number((await tmux(config, ['display-message', '-p', '-t', '=nudge-case:', '#{pane_pid}'])).trim());
    const shell = (await processes([panePid])).find(proc => proc.ppid === panePid && proc.comm === 'sh');
    assert.ok(shell); process.kill(shell.pid, 'SIGKILL');
    await until(async () => { await board.refresh(); return board.card('nudge-case')?.stuck?.code === 'job-died'; }, 'dead job marked');
    const told = () => board.card('nudge-case')?.stuck?.nudgedBy === 'auto' || board.card('nudge-case')?.activity.state === 'turn';
    await until(async () => { await board.refresh(); return told(); }, 'session told');
    await until(async () => (await readFile(transcript, 'utf8')).includes('[FORGE] Your job'), 'nudge reached the session');
    const said = (await readFile(transcript, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(row => row.type === 'user' && typeof row.message?.content === 'string').map(row => row.message.content);
    assert.match(said.at(-1), /\[FORGE\] Your job “Review campaign results” died before finishing\. Check what happened and continue\./);
    const mark = board.card('nudge-case')?.stuck;
    if (mark) {
      assert.ok(mark.showAt && Date.parse(mark.showAt) - Date.parse(mark.nudgedAt!) === 600000, 'the warning shows only if nothing moved for the hold');
      assert.equal(board.state.cards.filter(card => card.id === 'nudge-case' && card.stuck && Date.parse(card.stuck.showAt || '0') <= Date.now()).length, 0);
    }
    const rows = async () => (await readFile(join(dir, 'stuck.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(row => row.card === 'nudge-case');
    await until(async () => (await rows()).some(row => row.nudge && row.auto), 'auto nudge counted');
    assert.match(await readFile(join(dir, 'audit.log'), 'utf8'), /stuck auto-nudge nudge-case job-died/);
    for (let i = 0; i < 5; i++) { await board.refresh(); await wait(100); }
    assert.equal((await rows()).filter(row => row.nudge).length, 1, 'one nudge per mark');
  } finally { delete config.stuck; }
});

test('owner interrupts write one persistent stopped notice and owner naming wins', async () => {
  await launch('stop-case');
  await tmux(config, ['send-keys', '-t', '=stop-case:', 'Long answer', 'Enter']);
  await until(async () => { await board.refresh(); return board.card('stop-case')?.activity.state === 'turn'; }, 'turn to interrupt');
  const current = (await api('/api/cards/stop-case/conversation/status')).value;
  const stopped = await api('/api/cards/stop-case/conversation/control', 'POST', { op: 'interrupt', expectedSessionId: current.sessionId, expectedScreenNonce: current.screen.nonce });
  assert.equal(stopped.status, 200);
  await board.refresh();
  const notices = board.store.cards['stop-case'].stoppedNotices || [];
  assert.equal(notices.length, 1); assert.equal(notices[0].kind, 'stopped');
  const persisted = new Store(board.store.path); await persisted.load(); assert.equal(persisted.cards['stop-case'].stoppedNotices?.length, 1);
  const page = await api('/api/cards/stop-case/conversation');
  assert.equal(page.value.events.filter((event: any) => event.kind === 'stopped' && event.by === 'owner').length, 1);
  assert.equal((await api('/api/cards/stop-case', 'PATCH', { name: 'Owner chose this title' })).value.nameSource, 'owner');
  assert.equal(board.card('stop-case')?.name, 'Owner chose this title');
  await launch('send-now-case');
  await tmux(config, ['send-keys', '-t', '=send-now-case:', 'Read queued message', 'Enter']);
  await until(async () => { await board.refresh(); return board.card('send-now-case')?.activity.state === 'turn'; }, 'send-now turn');
  const now = (await api('/api/cards/send-now-case/conversation/status')).value;
  assert.equal((await api('/api/cards/send-now-case/conversation/control', 'POST', { op: 'interrupt', sendNow: true, expectedSessionId: now.sessionId, expectedScreenNonce: now.screen.nonce })).status, 200);
  assert.equal((board.store.cards['send-now-case'].stoppedNotices || []).length, 0);
});

test('automatic titles reject non-titles and keep sentence case', () => {
  assert.equal(validTitle('Review campaign results'), 'Review campaign results');
  for (const bad of ['Review Campaign Results', 'Review campaign and', '"Review campaign results"', 'Review campaign results.', 'Two words']) assert.equal(validTitle(bad), null, bad);
});

test('sanitized census shapes distinguish delegated work from watchers and turns', async () => {
  const shapes = JSON.parse(await readFile(join(import.meta.dirname, 'fixtures/ten-activity-shapes.json'), 'utf8')) as { case: string; inTurn: boolean; tasks: ActivityTask[]; previous?: Activity['job']; expected: Activity['state']; job?: string; count?: number }[];
  for (const shape of shapes) {
    const activity = classifyActivity(shape.inTurn, shape.tasks, shape.previous);
    assert.equal(activity.state, shape.expected, shape.case);
    assert.equal(activity.job?.label, shape.expected === 'turn' || shape.expected === 'none' ? undefined : shape.job || shape.tasks[0].label, shape.case);
    assert.equal(activity.count, shape.count ?? (shape.expected === 'agents' ? 1 : undefined), shape.case);
    if (shape.previous) assert.equal(activity.state, 'none', shape.case);
  }
});

test('a new answered session receives one automatic name, while an owner rename is final', async () => {
  const cli = join(dir, 'claude');
  // it ends only when its input ends, and says which account it was given
  await writeFile(cli, `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' "$CLAUDE_CONFIG_DIR" >> '${join(dir, 'namer-home')}'\nprintf '%s\\n' '{"result":"Review campaign results"}'\n`); await chmod(cli, 0o755);
  const oldPath = process.env.PATH; process.env.PATH = `${dir}:${oldPath}`;
  config.naming = { enabled: true, agent: 'claude', model: 'haiku' };
  try {
    const auto = await launch('auto-case');
    await appendFile(auto.transcript, JSON.stringify({ type: 'assistant', uuid: 'auto-answer', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: 'I will review campaign results now.' }] } }) + '\n');
    board.store.cards['auto-case'].createdAt = new Date().toISOString(); await board.store.save();
    await until(async () => { await board.refresh(); return board.card('auto-case')?.nameSource === 'auto'; }, 'automatic name');
    assert.equal(board.card('auto-case')?.name, 'Review campaign results');
    assert.equal(await readFile(join(dir, 'namer-home'), 'utf8'), home + '\n');
    await board.patch('auto-case', { name: 'Late first words', provisional: true });
    assert.equal(board.card('auto-case')?.name, 'Review campaign results');
    const owner = await launch('owner-case');
    await appendFile(owner.transcript, JSON.stringify({ type: 'assistant', uuid: 'owner-answer', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: 'I will check now.' }] } }) + '\n');
    board.store.cards['owner-case'].createdAt = new Date().toISOString(); await board.store.save();
    await board.patch('owner-case', { name: 'My chosen name' });
    await board.patch('owner-case', { name: 'Late first words', provisional: true });
    await board.refresh(); assert.deepEqual([board.card('owner-case')?.name, board.card('owner-case')?.nameSource], ['My chosen name', 'owner']);
    const provisional = await launch('provisional-case');
    assert.equal((await api('/api/cards/provisional-case', 'PATCH', { name: 'First words title', provisional: true })).status, 200);
    assert.deepEqual([board.card('provisional-case')?.name, board.card('provisional-case')?.nameSource], ['First words title', 'first-words']);
    await appendFile(provisional.transcript, JSON.stringify({ type: 'assistant', uuid: 'provisional-answer', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: 'I will review campaign results now.' }] } }) + '\n');
    board.store.cards['provisional-case'].createdAt = new Date().toISOString(); await board.store.save();
    await until(async () => { await board.refresh(); return board.card('provisional-case')?.nameSource === 'auto'; }, 'provisional automatic name');
    assert.equal(board.card('provisional-case')?.name, 'Review campaign results');
    const marker = join(dir, 'namer-entered'), release = join(dir, 'namer-release');
    await writeFile(cli, `#!/bin/sh\n: > '${marker}'\nwhile [ ! -f '${release}' ]; do sleep .05; done\nprintf '%s\\n' '{"result":"Review campaign results"}'\n`); await chmod(cli, 0o755);
    const racing = await launch('race-case');
    await board.patch('race-case', { name: 'First words title', provisional: true });
    await appendFile(racing.transcript, JSON.stringify({ type: 'assistant', uuid: 'race-answer', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: 'I will review campaign results now.' }] } }) + '\n');
    board.store.cards['race-case'].createdAt = new Date().toISOString(); await board.store.save();
    await until(async () => { await board.refresh(); return !!(await stat(marker).catch(() => null)); }, 'namer entered');
    await board.patch('race-case', { name: 'Owner after naming starts' });
    await writeFile(release, 'go');
    await until(async () => (await readFile(join(dir, 'naming.jsonl'), 'utf8')).includes('"card":"race-case"'), 'namer finished');
    assert.deepEqual([board.card('race-case')?.name, board.card('race-case')?.nameSource], ['Owner after naming starts', 'owner']);
    const counters = (await readFile(join(dir, 'naming.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(counters.filter(row => row.card === 'auto-case').length, 1);
    assert.equal(counters.some(row => row.card === 'owner-case'), false);
  } finally { process.env.PATH = oldPath; config.naming = { enabled: false }; }
});
