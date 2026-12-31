// Iteration 12 (docs/ref-api.md): the sleeper's decisions and every skip reason, its "on" mode, waking on what arrives
// (board message, give, note start --to, a pending [OWNER] answer), `forge wake`, and a routine run that resumes.
// Real tmux on a private socket and the fake Claude pane (fixtures/fake-claude.mjs).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BoardService } from '../src/cards.js';
import { handleAgentRequest, startAgentSocket } from '../src/agent-socket.js';
import { createHttp } from '../src/http.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { tmux } from '../src/tmux.js';
import { processes } from '../src/agents.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-sleeper-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_DRAFT_WAIT_MS = '3000';
const exec = promisify(execFile);
const cli = join(import.meta.dirname, '..', '..', 'cli', 'forja');
const HOUR = 3600000;
let dir: string, home: string, fake: string, config: Config;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, timeout = 20000, what = 'condition') {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await sleep(100); }
  throw new Error(`${what} timed out`);
}
const iso = (ms: number) => new Date(ms).toISOString();
const user = (text: string, at: number) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: text } });
const said = (text: string, at: number) => ({ type: 'assistant', timestamp: iso(at), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const call = (id: string, name: string, input: object, at: number) => ({ type: 'assistant', timestamp: iso(at), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string, text: string, at: number) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
async function transcript(id: string, rows: object[]) { await writeFile(join(home, 'projects', 'p', `${id}.jsonl`), rows.map(row => JSON.stringify(row) + '\n').join('')); }
/** A fake Claude for conversation `id` in its own tmux session; `shell` keeps the pane at a shell after it exits. */
async function launch(name: string, id: string, envs = '', flags = '', shell = false) {
  const run = `env CLAUDE_CONFIG_DIR='${home}' FAKE_SESSION_ID='${id}' FAKE_CLAUDE_LOG='${join(dir, `${name}.log`)}' ${envs} '${fake}' ${flags}`;
  await tmux(config, ['new-session', '-d', '-s', name, '-x', '120', '-y', '40', '-c', dir, shell ? `${run}; exec bash --norc --noprofile` : `exec ${run}`]);
  // the fake writes its session registry before it draws: the board's first look already finds the conversation
  await until(async () => /\S/.test(await tmux(config, ['capture-pane', '-p', '-t', `=${name}:`]).catch(() => '')), 10000, `${name} drawn`);
}
async function seen(board: BoardService, name: string, id = name) { await until(async () => { await board.refresh(); return !!board.store.cards[id]?.resumeId && board.card(id)?.agent === 'claude' && board.card(id)?.agentState !== 'gone'; }, 20000, `${name} on the board`); }
async function gone(board: BoardService, id: string) { await until(async () => { await board.refresh(); const card = board.card(id); return !!card?.canWake && (!board.pane(id) || card.agentState === 'gone'); }, 20000, `${id} gone`); }
const resumedLog = (id: string) => readFile(join(dir, `${id}.resumed.log`), 'utf8').catch(() => '');
const times = (log: string, line: string) => log.split('\n').filter(item => item === `line:${line}`).length;
const starts = (log: string, line: string) => log.split('\n').filter(item => item.startsWith(`line:${line}`)).length;
const startCommand = (name: string) => tmux(config, ['display-message', '-p', '-t', `=${name}:`, '#{pane_start_command}']);
const kill = (name: string) => tmux(config, ['kill-session', '-t', `=${name}:`]).catch(() => {});
async function makeBoard(name: string, overrides: Partial<Config> = {}, clock: () => Date = () => new Date()) {
  const store = new Store(join(dir, name, 'state.json')); await store.load();
  return new BoardService(validate({ ...config, ...overrides }), store, clock);
}
async function decisions(board: BoardService) {
  return (await readFile(join(dirname(board.store.path), 'sleeper.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-sleeper-'));
  home = join(dir, '.claude-1');
  await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'p'), { recursive: true });
  fake = join(dir, 'fakeclaude');
  await writeFile(fake, `#!${process.execPath}\n` + await readFile(join(import.meta.dirname, 'fixtures', 'fake-claude.mjs'), 'utf8')); await chmod(fake, 0o755);
  const wakeHook = join(dir, 'wake-customer');
  await writeFile(wakeHook, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${join(dir, 'wake-customer.log')}'\n`); await chmod(wakeHook, 0o755);
  config = validate({
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'programas', name: 'Programas', columns: ['Para ti', 'Trabajando', 'En reposo', 'Archivadas'], groups: ['you', 'working', 'rest', 'archived'], default: true },
      { id: 'clientes', name: 'Clientes', columns: ['Para ti', 'Trabajando', 'En reposo', 'Archivadas'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] },
      { id: 'rutinas', name: 'Rutinas', columns: ['Para ti', 'Trabajando', 'En reposo'], groups: ['you', 'working', 'rest'], routines: true }],
    routines: [{ id: 'zz', name: 'ZZ', cadence: 'daily', session: 'rutina-zz', agent: 'claude', model: 'test', prompt: 'RUN-ZZ' }],
    agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: fake, workingPattern: 'esc to interrupt', resume: `env FAKE_CLAUDE_LOG='${dir}/'{id}.resumed.log '${fake}' --resume {id}` } },
    hooks: { wakeCustomer: wakeHook }, agentSocket: join(dir, 'agent.sock'), sessionCwd: dir,
  });
  // written before any board reads them (a transcript index is cached for up to 2 minutes)
  const at = Date.now() - 13 * HOUR;
  // Registry-only fakes need the native files a real resume would open.
  for (const id of ['conv-msg', 'conv-retry', 'conv-cli', 'conv-dead', 'conv-rt', 'conv-acct', 'conv-acct-both', 'conv-acct-left', 'conv-acct-customer']) await transcript(id, [user('test', at)]);
  await transcript('conv-zz-on', [user('termina', at), said('Terminado.', at + 1000)]);
  await transcript('conv-zz-on-2', [user('termina', at), said('Terminado.', at + 1000)]);
  await transcript('conv-zz-on-busy', [user('termina', at)]);
  await tmux(config, ['new-session', '-d', '-s', 'keepalive', 'sleep 900']);
});
after(async () => { await tmux(config, ['kill-server']).catch(() => {}); if (dir) await rm(dir, { recursive: true, force: true }); });

test('item 1, log mode: one decision per idle candidate, each hard skip named, handoffs not activity, a counter', async () => {
  const real = Date.now(); let now = real;
  const old = real - 13 * HOUR;
  const plain = [user('haz el informe', old), said('Listo, el informe está hecho.', old + 1000)];
  const ctl = join(dir, 'systemctl');
  const unitStart = Math.floor((old + 2000) / 1000);
  await writeFile(ctl, `#!/bin/sh\nprintf 'ActiveState=active\\nMainPID=0\\nControlGroup=\\nExecMainStartTimestamp=@${unitStart}\\nResult=success\\n'\n`); await chmod(ctl, 0o755);
  process.env.FORJA_SYSTEMCTL_BIN = ctl;
  const scenarios: Record<string, { rows: object[]; envs?: string; flags?: string; expect: string | null }> = {
    'zz-plain': { rows: plain, expect: 'sleep' },
    'zz-suggest': { rows: plain, envs: `FAKE_SUGGEST='Try "fix lint errors"'`, expect: 'sleep' },
    'zz-mcp': { rows: plain, envs: `FAKE_CHILDREN='[["node","-e","setInterval(()=>{},1000)"]]'`, expect: 'sleep' },
    'zz-handoff': { rows: [...plain, user('The account was moved after a usage wall. Background shells, monitors, and subagents from the old Claude process died.', real - HOUR), said('Sigo donde iba.', real - HOUR + 1000)], expect: 'sleep' },
    'zz-fired': { rows: [user('vigila', old - 2000), call('w1', 'ScheduleWakeup', { delaySeconds: 60, prompt: 'revisa otra vez' }, old - 1000), result('w1', 'Scheduled wakeup', old - 900), user('revisa otra vez', old), said('Nada nuevo.', old + 1000)], expect: 'sleep' },
    'zz-recent': { rows: [user('una pregunta reciente', real - HOUR)], expect: null },
    'zz-draft': { rows: plain, expect: 'draft' },
    'zz-screen': { rows: plain, envs: 'FAKE_START_PERMISSION=1', expect: 'screen' },
    'zz-busy': { rows: plain, envs: 'FAKE_REGISTRY_STATUS=busy', expect: 'busy' },
    'zz-waiting': { rows: plain, envs: 'FAKE_REGISTRY_STATUS=waiting', expect: 'waiting' },
    'zz-work': { rows: plain, flags: '--work 600000', expect: 'workActive' },
    'zz-question': { rows: plain, expect: 'question' },
    'zz-children': { rows: plain, envs: `FAKE_CHILDREN='[["bash","-c","sleep 120; true"]]'`, expect: 'workActive' },
    'zz-lane': { rows: [...plain, call('l1', 'Bash', { command: 'systemd-run --user --unit=cx-zz-lane -- codex exec' }, old + 2000), result('l1', 'Running as unit: cx-zz-lane.service', old + 3000)], expect: 'lane' },
    'zz-scheduled': { rows: [...plain, call('c1', 'CronCreate', { cron: '0 9 * * *', prompt: 'revisa el tablero', recurring: true }, old + 2000), result('c1', 'Scheduled recurring job job-1', old + 3000)], expect: 'scheduled' },
    'customer-040': { rows: plain, expect: null },
  };
  const board = await makeBoard('log', { sleeper: { idleHours: 12 } }, () => new Date(now));
  await board.refresh(); // its first pass runs before any session exists; the next one is due in 5 minutes
  try {
    for (const [name, item] of Object.entries(scenarios)) { await transcript(`conv-${name}`, item.rows); await launch(name, `conv-${name}`, item.envs, item.flags); }
    for (const name of Object.keys(scenarios)) await seen(board, name);
    await tmux(config, ['send-keys', '-t', '=zz-draft:', '-l', 'borrador a medias']);
    await tmux(config, ['send-keys', '-t', '=zz-work:', '-l', 'trabaja']); await tmux(config, ['send-keys', '-t', '=zz-work:', 'Enter']);
    await board.ask('zz-question', '¿Lo publico?');
    await until(async () => { await board.refresh(); return board.card('zz-work')?.turn === 'working'; }, 10000, 'zz-work working');
    now += 5 * 60000; await board.refresh();
    const expected = Object.entries(scenarios).filter(([, item]) => item.expect);
    await until(async () => (await decisions(board)).length >= expected.length, 30000, 'decisions');
    await until(async () => !(board as any).sleeperRunning, 10000, 'pass end');
    const rows = await decisions(board);
    for (const [name, item] of Object.entries(scenarios)) {
      const mine = rows.filter(row => row.card === name);
      if (!item.expect) { assert.deepEqual(mine, [], `${name} is no candidate`); continue; }
      assert.equal(mine.length, 1, `${name} one decision`);
      assert.equal(mine[0].session, name);
      assert.ok(mine[0].idleHours >= 12 && mine[0].idleHours < 14, `${name} idle ${mine[0].idleHours}`);
      if (item.expect === 'sleep') { assert.equal(mine[0].action, 'sleep', `${name}: ${JSON.stringify(mine[0])}`); assert.deepEqual(mine[0].checks, ['busy', 'waiting', 'workActive', 'screen', 'draft', 'question', 'children', 'lane', 'scheduled']); }
      else assert.deepEqual({ action: mine[0].action, reason: mine[0].reason }, { action: 'skip', reason: item.expect }, name);
    }
    assert.deepEqual(Object.keys(rows.find(row => row.card === 'zz-plain')).sort(), ['action', 'at', 'card', 'checks', 'idleHours', 'session']);
    assert.equal(board.state.sleepy, 5);
    // log mode acts on nothing
    for (const name of Object.keys(scenarios)) assert.equal(board.card(name)?.agentState === 'gone', false, `${name} still running`);
    // the same decision is written once a day: a pass 5 minutes later adds nothing, one a day later adds them again
    now += 5 * 60000; await board.refresh(); await sleep(300); await until(async () => !(board as any).sleeperRunning);
    assert.equal((await decisions(board)).length, rows.length);
    now += 24 * HOUR; await board.refresh(); await sleep(300);
    await until(async () => (await decisions(board)).filter(row => row.card === 'zz-plain').length === 2, 30000, 'next day');
  } finally {
    delete process.env.FORJA_SYSTEMCTL_BIN;
    for (const name of Object.keys(scenarios)) await kill(name);
  }
});

test('item 1, on mode: at most maxPerPass idle sessions are stopped per pass, their cards are asleep with Despertar, and a message wakes one with a logged wake', async () => {
  let now = Date.now();
  await launch('zz-on', 'conv-zz-on');
  await launch('zz-on-2', 'conv-zz-on-2');
  await launch('zz-on-busy', 'conv-zz-on-busy', 'FAKE_REGISTRY_STATUS=busy');
  const board = await makeBoard('on', { sleeper: { mode: 'on', maxPerPass: 1, idleHours: 1000, sessionIdleHours: { 'zz-on': 12, 'zz-on-2': 12, 'zz-on-busy': 12 } } }, () => new Date(now));
  const slept = async () => (await decisions(board)).filter(row => row.action === 'slept').map(row => row.card).sort();
  try {
    await seen(board, 'zz-on'); await seen(board, 'zz-on-2'); await seen(board, 'zz-on-busy');
    now += 5 * 60000; await board.refresh();
    // one per pass: the first pass stops one of the two idle sessions, the next pass the other
    await until(async () => { await board.refresh(); return (await slept()).length === 1; }, 30000, 'one slept');
    await sleep(1500); assert.equal((await slept()).length, 1, 'never more than maxPerPass in one pass');
    now += 5 * 60000;
    await until(async () => { await board.refresh(); return (await slept()).length === 2; }, 30000, 'the other slept on the next pass');
    assert.deepEqual(await slept(), ['zz-on', 'zz-on-2']);
    await until(async () => { await board.refresh(); return board.card('zz-on')?.asleep === true; }, 30000, 'asleep');
    const card = board.card('zz-on')!;
    assert.equal(card.agentState, 'gone'); assert.equal(card.canWake, true); assert.equal(card.canMessage, true);
    assert.equal(card.column, board.state.boards[0].groups.indexOf('rest'), 'a slept card rests, no dot'); assert.equal(card.dot, false);
    await assert.rejects(tmux(config, ['has-session', '-t', '=zz-on']));
    assert.equal(board.card('zz-on-busy')?.agentState, 'busy');
    assert.ok(board.pane('zz-on-busy'), 'a busy session is never stopped');
    assert.equal((await decisions(board)).find(row => row.card === 'zz-on')?.action, 'sleep');
    await board.message('zz-on', 'despierta');
    assert.match(await startCommand('zz-on'), /--resume 'conv-zz-on'/);
    await until(async () => times(await resumedLog('conv-zz-on'), '[OWNER] despierta') === 1, 10000, 'delivered');
    await board.refresh(); assert.equal(board.card('zz-on')?.asleep, false);
    // the wake is logged: what woke it, that the sleeper had put it to sleep, how long until ready
    await until(async () => (await decisions(board)).some(row => row.action === 'wake' && row.card === 'zz-on'), 5000, 'wake logged');
    const wake = (await decisions(board)).find(row => row.action === 'wake' && row.card === 'zz-on');
    assert.equal(wake.ok, true); assert.equal(wake.slept, true); assert.match(wake.reason, /^mensaje: \[OWNER] despierta/); assert.ok(wake.ms >= 0);
    // a wake is activity: on the next pass the woken session, with no new turn in its transcript, stays awake
    now += 5 * 60000; await board.refresh();
    const sleptAgain = async () => (await decisions(board)).filter(row => row.action === 'slept' && row.card === 'zz-on').length > 1;
    for (let i = 0; i < 40 && !await sleptAgain(); i++) { await sleep(200); await board.refresh(); }
    assert.equal(await sleptAgain(), false, 'a woken session is not put back to sleep on the next pass');
    assert.ok(board.pane('zz-on')); assert.ok(board.store.cards['zz-on'].wokeAt);
  } finally { await kill('zz-on'); await kill('zz-on-2'); await kill('zz-on-busy'); }
});

test('item 1: a board pass that looked at the processes before the sleep does not clear the sleep mark; a later one that sees the agent alive does', async () => {
  const board = await makeBoard('slept-race');
  try {
    await launch('zz-race', 'conv-race'); await seen(board, 'zz-race');
    // the sleeper stamped the card after this pass's snapshot: the agent the pass saw alive may be gone already
    const later = new Date(Date.now() + 60000).toISOString();
    await board.store.set({ ...board.store.cards['zz-race'], sleptAt: later });
    await board.refresh(); await board.refresh();
    assert.equal(board.store.cards['zz-race'].sleptAt, later);
    // stamped before the snapshot and the agent is alive: it was woken some other way, the mark goes
    await board.store.set({ ...board.store.cards['zz-race'], sleptAt: new Date(Date.now() - 60000).toISOString(), lastSeenAt: undefined });
    await board.refresh();
    assert.equal(board.store.cards['zz-race'].sleptAt, undefined);
  } finally { await kill('zz-race'); }
});

test('item 2: a gone program wakes on a board message and a pending answer at once (one wake), a give and note start --to', async () => {
  const board = await makeBoard('wake-message');
  try {
    await launch('zz-msg', 'conv-msg'); await seen(board, 'zz-msg');
    const question = await board.ask('zz-msg', '¿Sigo con la versión 2?');
    await kill('zz-msg'); await gone(board, 'zz-msg');
    assert.equal(board.card('zz-msg')?.canMessage, true);
    assert.equal(board.card('zz-msg')?.questions[0]?.answerable, true);
    // the owner's message and his answer arrive together: one wake, each line exactly once
    await Promise.all([board.message('zz-msg', 'hola'), board.answerQuestion(question.id, 'si')]);
    await until(async () => times(await resumedLog('conv-msg'), '[OWNER] Sobre «¿Sigo con la versión 2?»: si') === 1, 20000, 'answer delivered');
    assert.equal(times(await resumedLog('conv-msg'), '[OWNER] hola'), 1);
    assert.match(await startCommand('zz-msg'), /--resume 'conv-msg'/);
    await until(() => !!board.store.questions[question.id].closedAt);
    assert.equal(board.store.questions[question.id].closeReason, 'answered');
    await sleep(1500); assert.equal(times(await resumedLog('conv-msg'), '[OWNER] hola'), 1, 'never twice');
    // a note given from the board
    await kill('zz-msg'); await gone(board, 'zz-msg');
    const note = await board.note('Revisar el informe', 'Los totales.');
    await board.give(note.id, 'zz-msg');
    await until(async () => starts(await resumedLog('conv-msg'), '[OWNER] Tarea: Revisar el informe') === 1, 20000, 'give delivered');
    // forge note start --to from another session
    await kill('zz-msg'); await gone(board, 'zz-msg');
    const second = await board.note('Subir el cambio', 'Al canal.');
    const started = await handleAgentRequest(board, { cmd: 'note-start', args: { noteId: second.id, to: 'zz-msg' }, session: 'zz-source' });
    assert.equal(started.ok, true);
    await until(async () => starts(await resumedLog('conv-msg'), '[NOTA de zz-source] Tarea: Subir el cambio') === 1, 20000, 'note start delivered');
  } finally { await kill('zz-msg'); }
});

test('item 2: a [OWNER] answer pending for a gone card is delivered by its retry, which wakes the session', async () => {
  let now = Date.now(); const board = await makeBoard('wake-retry', {}, () => new Date(now));
  try {
    await launch('zz-retry', 'conv-retry'); await seen(board, 'zz-retry');
    const question = await board.ask('zz-retry', '¿Lo mando?');
    await kill('zz-retry'); await gone(board, 'zz-retry');
    // the answer was accepted earlier and its delivery is due (as after a restart or a failed attempt)
    board.store.questions[question.id].pendingAnswer = { text: 'mándalo', at: new Date(now).toISOString(), via: 'board', attempts: 3, nextAt: new Date(now - 1000).toISOString() };
    await board.store.save(); await board.refresh();
    await until(async () => times(await resumedLog('conv-retry'), '[OWNER] Sobre «¿Lo mando?»: mándalo') === 1, 20000, 'retry delivered');
    await until(() => !!board.store.questions[question.id].closedAt);
    assert.match(await startCommand('zz-retry'), /--resume 'conv-retry'/);
  } finally { await kill('zz-retry'); }
});

test('Conversación on a sleeping card: its saved transcript is read, `conversation` only with one, and /wake {ready} then the composer send arrive once (one wake for two asks)', async () => {
  const board = await makeBoard('conv-asleep', { conversation: { enabled: true } });
  const server = createHttp(board);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const post = (path: string, body: object, headers: Record<string, string> = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    await transcript('conv-nap', [user('primera', Date.now() - HOUR), said('NAP-DICHO', Date.now() - HOUR + 1000)]);
    await launch('zz-nap', 'conv-nap'); await seen(board, 'zz-nap');
    await kill('zz-nap'); await gone(board, 'zz-nap');
    assert.deepEqual([board.card('zz-nap')?.session, board.card('zz-nap')?.conversation], [null, true], 'no session, its conversation');
    const page = await (await fetch(`${base}/api/cards/zz-nap/conversation?limit=20`)).json();
    assert.ok(page.events.some((event: any) => event.k === 'text' && event.md.includes('NAP-DICHO')), 'the saved transcript is read');
    // a Claude card with nothing saved has no conversation (one clear line in the web), and nothing to wake
    await board.store.set({ id: 'zz-bare', kind: 'session', updatedAt: new Date().toISOString(), agent: 'claude' });
    await board.refresh();
    assert.equal(board.card('zz-bare')?.conversation, false);
    assert.equal((await fetch(`${base}/api/cards/zz-bare/conversation`)).status, 409);
    assert.equal((await post('/api/cards/zz-bare/wake', { ready: true })).status, 404);
    assert.equal((await post('/api/cards/zz-nap/wake', { ready: 'yes' })).status, 400);
    // two asks at once (two tabs) share one wake; each answers once the session takes input, with its new identity
    const [a, b] = await Promise.all([post('/api/cards/zz-nap/wake', { ready: true }), post('/api/cards/zz-nap/wake', { ready: true })]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    const woken = await a.json();
    assert.equal(woken.session, 'zz-nap'); assert.notEqual(woken.agentState, 'gone'); assert.equal(woken.sessionId, board.pane('zz-nap')!.sessionId);
    assert.match(await startCommand('zz-nap'), /--resume 'conv-nap'/);
    // the composer's send right after, with the identity the wake answered: the line once, as typed
    assert.equal((await post('/api/cards/zz-nap/send', { text: 'DESPIERTA', requireComposer: true }, { 'X-Forja-Session-Id': woken.sessionId })).status, 200);
    await until(async () => times(await resumedLog('conv-nap'), 'DESPIERTA') === 1, 10000, 'delivered');
    await sleep(1000); assert.equal(times(await resumedLog('conv-nap'), 'DESPIERTA'), 1, 'never twice');
    await until(async () => (await decisions(board)).some(row => row.action === 'wake' && row.card === 'zz-nap'), 5000, 'wake logged');
    assert.deepEqual((await decisions(board)).filter(row => row.action === 'wake' && row.card === 'zz-nap').map(row => [row.reason, row.ok]), [['conversación', true]], 'one wake');
    // already running: the card at once, nothing started
    const pid = board.pane('zz-nap')!.pid;
    assert.equal((await post('/api/cards/zz-nap/wake', { ready: true })).status, 200);
    assert.equal(board.pane('zz-nap')!.pid, pid);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await kill('zz-nap'); }
});

/** `request` must answer while a board pass is held (released after it answers, or at a 20 s ceiling). */
async function answersBeforePass<T>(board: BoardService, request: () => Promise<T>): Promise<T> {
  const original = (board as any).rebuild.bind(board);
  let release!: () => void;
  const held = new Promise(resolve => { release = () => resolve(board.state); });
  (board as any).rebuild = () => held;
  const pass = board.refresh();
  const ceiling = setTimeout(() => release(), 20000);
  const answer = request();
  try { assert.equal(await Promise.race([answer.then(() => 'answer'), held.then(() => 'board pass')]), 'answer'); }
  finally { clearTimeout(ceiling); (board as any).rebuild = original; release(); await pass; }
  return answer;
}

test('opening a sleeping thread or automation answers with its live pane without waiting for a board pass; one that cannot wake says why at once', async () => {
  const board = await makeBoard('wake-promptly', { conversation: { enabled: true } });
  const server = createHttp(board);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const post = (id: string) => fetch(`${base}/api/cards/${id}/wake`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  try {
    await transcript('conv-quick', [user('work', Date.now() - HOUR), said('Done.', Date.now() - HOUR + 1000)]);
    await transcript('conv-rt-quick', [user('rutina', Date.now() - HOUR), said('Hecho.', Date.now() - HOUR + 1000)]);
    await board.refresh();
    // An automation whose conversation was never saved cannot resume: the reason comes back at once.
    const failed = await answersBeforePass(board, () => post('routine-zz'));
    assert.equal(failed.status, 404);
    assert.match((await failed.json()).error, /cannot wake/);
    // A sleeping session: its tmux pane is there when the answer arrives.
    await launch('zz-quick', 'conv-quick'); await seen(board, 'zz-quick'); await kill('zz-quick'); await gone(board, 'zz-quick');
    const response = await answersBeforePass(board, () => post('zz-quick'));
    assert.equal(response.status, 200);
    const card = await response.json();
    assert.equal(card.session, 'zz-quick');
    assert.equal(card.sessionId, board.pane('zz-quick')?.sessionId);
    // The screenshot's case: an automation thread whose session is gone, with no saved screen.
    await launch('rutina-zz', 'conv-rt-quick'); await seen(board, 'rutina-zz', 'routine-zz'); await kill('rutina-zz'); await gone(board, 'routine-zz');
    const routine = await answersBeforePass(board, () => post('routine-zz'));
    assert.equal(routine.status, 200);
    assert.equal((await routine.json()).session, 'rutina-zz');
    assert.match(await startCommand('rutina-zz'), /--resume 'conv-rt-quick'/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await kill('zz-quick'); await kill('rutina-zz'); await until(() => !board.refreshing(), 5000); await sleep(200); }
});

test('item 3: forge wake resumes a gone session and prints its card; unknown, running and customer cards', async () => {
  const board = await makeBoard('wake-cli');
  const socket = await startAgentSocket(board);
  const env = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket };
  try {
    await launch('zz-cli', 'conv-cli'); await seen(board, 'zz-cli');
    await kill('zz-cli'); await gone(board, 'zz-cli');
    const woken = JSON.parse((await exec('node', [cli, 'wake', 'zz-cli'], { env })).stdout);
    assert.equal(woken.id, 'zz-cli'); assert.notEqual(woken.agentState, 'gone'); assert.equal(woken.agent, 'claude');
    assert.match(await startCommand('zz-cli'), /--resume 'conv-cli'/);
    const pid = board.pane('zz-cli')!.pid;
    // already running: the card, nothing started
    assert.equal(JSON.parse((await exec('node', [cli, 'wake', 'zz-cli'], { env })).stdout).id, 'zz-cli');
    assert.equal(board.pane('zz-cli')!.pid, pid);
    await assert.rejects(exec('node', [cli, 'wake', 'zz-nobody'], { env }), (error: any) => error.code === 1 && /card not found/.test(error.stderr));
    // a customer card goes through the customer hook
    await board.store.set({ id: 'customer-041', kind: 'session', updatedAt: new Date().toISOString(), agent: 'claude' });
    await board.refresh();
    const customer = JSON.parse((await exec('node', [cli, 'wake', 'customer-041'], { env })).stdout);
    assert.equal(customer.id, 'customer-041');
    assert.match(await readFile(join(dir, 'wake-customer.log'), 'utf8'), /^customer-041$/m);
    // a missing socket fails loudly
    await assert.rejects(exec('node', [cli, 'wake', 'zz-cli'], { env: { ...env, FORJA_AGENT_SOCKET: join(dir, 'missing.sock') } }), (error: any) => error.code === 1);
  } finally { await new Promise<void>(resolve => socket.close(() => resolve())); await kill('zz-cli'); }
});

test('item 3: an exited program that nobody reaped (a zombie) is not a live process', async () => {
  const { spawn } = await import('node:child_process');
  // `sleep 0` exits at once and its parent, now `sleep 5`, never reaps it
  const parent = spawn('sh', ['-c', 'sleep 0 & exec sleep 5'], { stdio: 'ignore' });
  try {
    let zombie = 0;
    await until(async () => {
      const kids = (await readFile(`/proc/${parent.pid}/task/${parent.pid}/children`, 'utf8').catch(() => '')).trim().split(/\s+/).filter(Boolean).map(Number);
      for (const pid of kids) if ((await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')).split(') ')[1]?.startsWith('Z')) zombie = pid;
      return zombie > 0;
    }, 5000, 'zombie child');
    const found = await processes([parent.pid!]);
    assert.ok(found.some(proc => proc.pid === parent.pid));
    assert.ok(!found.some(proc => proc.pid === zombie));
  } finally { parent.kill(); }
});

// Claude shows this choice with "Exit" selected: left there, the next Enter closes the thread.
const COPIED = ['account:Copy to ops@example.com and continue', 'account:Continue'];
const choices = (log: string) => log.split('\n').filter(line => line.startsWith('account:'));
const askingAccount = () => ({ agents: { claude: { ...config.agents.claude, resume: `env FAKE_ACCOUNT_CHOICE=1 ${config.agents.claude.resume}` } } });

test('Despertar takes a thread resumed under another account past its choice, though nobody waits for it', async () => {
  const board = await makeBoard('wake-account', askingAccount());
  const server = createHttp(board);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await launch('zz-acct', 'conv-acct'); await seen(board, 'zz-acct');
    await kill('zz-acct'); await gone(board, 'zz-acct');
    const answer = await fetch(`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/api/cards/zz-acct/wake`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(answer.status, 200);
    await until(async () => choices(await resumedLog('conv-acct')).length >= 2, 15000, 'account choice answered');
    await sleep(2500);
    assert.deepEqual(choices(await resumedLog('conv-acct')), COPIED);
    assert.match(await tmux(config, ['capture-pane', '-p', '-t', '=zz-acct:']), /accept edits on/, 'on its composer');
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await kill('zz-acct'); }
});

test('Despertar and a message at once press one set of keys on the account choice, and the line arrives once', async () => {
  const board = await makeBoard('wake-account-both', askingAccount());
  try {
    await launch('zz-acct-both', 'conv-acct-both'); await seen(board, 'zz-acct-both');
    await kill('zz-acct-both'); await gone(board, 'zz-acct-both');
    await Promise.all([board.wake('zz-acct-both'), board.message('zz-acct-both', 'sigue')]);
    await until(async () => times(await resumedLog('conv-acct-both'), '[OWNER] sigue') === 1, 20000, 'message delivered');
    await sleep(1500);
    const log = await resumedLog('conv-acct-both');
    assert.deepEqual(choices(log), COPIED);
    assert.equal(log.split('\n').filter(line => line === 'key:"\\u001b[B"').length, 2, 'two steps down, no more');
    assert.equal(times(log, '[OWNER] sigue'), 1, 'never twice');
  } finally { await kill('zz-acct-both'); }
});

test('a message to a running thread that someone else left on the account choice takes it to its composer first; a customer is left to its own hook', async () => {
  const board = await makeBoard('left-on-account');
  const log = (name: string) => readFile(join(dir, `${name}.log`), 'utf8').catch(() => '');
  try {
    await launch('zz-acct-left', 'conv-acct-left', 'FAKE_ACCOUNT_CHOICE=1'); await seen(board, 'zz-acct-left');
    await board.message('zz-acct-left', 'hola');
    await until(async () => times(await log('zz-acct-left'), '[OWNER] hola') === 1, 20000, 'message delivered');
    assert.deepEqual(choices(await log('zz-acct-left')), COPIED);
    await launch('customer-acct', 'conv-acct-customer', 'FAKE_ACCOUNT_CHOICE=1'); await seen(board, 'customer-acct');
    await board.ensureLiveTerminal('customer-acct');
    await sleep(1000);
    assert.equal((await log('customer-acct')).includes('key:'), false);
  } finally { await kill('zz-acct-left'); await kill('customer-acct'); }
});

test('item 3: a program that exited in a pane kept open (remain-on-exit) wakes in that same pane', async () => {
  const board = await makeBoard('wake-dead');
  try {
    await launch('zz-dead', 'conv-dead'); await seen(board, 'zz-dead');
    await tmux(config, ['set-option', '-w', '-t', '=zz-dead:', 'remain-on-exit', 'on']);
    const sessionId = board.card('zz-dead')!.sessionId;
    const agent = (await processes([board.pane('zz-dead')!.pid])).find(proc => proc.comm === 'fakeclaude')!;
    process.kill(agent.pid, 'SIGTERM');
    await until(async () => (await tmux(config, ['display-message', '-p', '-t', '=zz-dead:', '#{pane_dead}'])).trim() === '1', 10000, 'pane dead');
    await gone(board, 'zz-dead');
    const woken = await board.wake('zz-dead');
    assert.notEqual(woken.agentState, 'gone');
    assert.equal((await tmux(config, ['display-message', '-p', '-t', '=zz-dead:', '#{pane_dead}'])).trim(), '0');
    assert.match(await startCommand('zz-dead'), /--resume 'conv-dead'/);
    assert.equal(board.card('zz-dead')!.sessionId, sessionId);
  } finally { await kill('zz-dead'); }
});

test('item 4: forge routine run resumes the routine conversation when its pane is at a shell and when its session is gone', async () => {
  const board = await makeBoard('routine-resume');
  try {
    await launch('rutina-zz', 'conv-rt', '', '', true);
    await seen(board, 'rutina-zz', 'routine-zz');
    assert.equal(board.store.cards['routine-zz'].resumeId, 'conv-rt');
    // the agent exits and its pane stays at a shell
    const agent = (await processes([board.pane('routine-zz')!.pid])).find(proc => proc.comm === 'fakeclaude')!;
    process.kill(agent.pid, 'SIGTERM');
    await gone(board, 'routine-zz');
    assert.equal(board.card('routine-zz')?.canMessage, true);
    const first = await handleAgentRequest(board, { cmd: 'routine', args: { action: 'run', id: 'zz' } });
    assert.ok(first.card?.runningSince);
    await until(async () => times(await resumedLog('conv-rt'), 'RUN-ZZ') === 1, 20000, 'run delivered in the pane');
    const resumed = (await processes([board.pane('routine-zz')!.pid])).find(proc => proc.comm === 'fakeclaude');
    assert.match(resumed!.args, /--resume conv-rt/);
    // the session is gone: a new tmux session resumes the same conversation
    await board.routine('done', 'zz', 'ok', 'hecho', undefined);
    await kill('rutina-zz'); await gone(board, 'routine-zz');
    await handleAgentRequest(board, { cmd: 'routine', args: { action: 'run', id: 'zz', context: 'segunda vuelta' } });
    assert.match(await startCommand('rutina-zz'), /--resume 'conv-rt'/);
    await until(async () => times(await resumedLog('conv-rt'), 'RUN-ZZ segunda vuelta') === 1 || times(await resumedLog('conv-rt'), 'RUN-ZZ') === 2, 20000, 'run delivered after resume');
  } finally { await kill('rutina-zz'); }
});

test('a stop spanning a poll boundary keeps the next sleep batch apart', async () => {
  let now = Date.now();
  const board = await makeBoard('batch-spacing', { sleeper: { mode: 'on', maxPerPass: 1 } }, () => new Date(now));
  const stop = board['stopSession'].bind(board);
  let stops = 0;
  board['stopSession'] = async card => {
    if (++stops === 1) now += 300000;
    await stop(card);
  };
  try {
    await launch('batch-first', 'conv-zz-on');
    await launch('batch-next', 'conv-zz-on-2');
    await board.refresh();
    await until(async () => !board['sleeperRunning']);
    assert.equal(stops, 1);
    await board.refresh();
    await until(async () => !board['sleeperRunning']);
    assert.equal(stops, 1);
    now += 300000;
    await board.refresh();
    await until(async () => !board['sleeperRunning']);
    assert.equal(stops, 2);
  } finally { await kill('batch-first'); await kill('batch-next'); }
});
