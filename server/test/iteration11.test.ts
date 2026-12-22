import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { handleAgentRequest } from '../src/agent-socket.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { tmux } from '../src/tmux.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-it11-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
let dir: string, home: string, script: string, config: Config;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await sleep(100); }
  throw new Error('condition timed out');
}
async function makeBoard(name: string, mode: 'log' | 'on' | undefined, clock: () => Date) {
  const store = new Store(join(dir, name, 'state.json')); await store.load();
  const board = new BoardService({ ...config, waker: mode ? { mode } : undefined }, store, clock);
  await board.refresh(); return board;
}
async function decisions(board: BoardService) {
  return (await readFile(join(dirname(board.store.path), 'waker.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}
async function pane(name: string) { return tmux(config, ['capture-pane', '-p', '-J', '-t', `=${name}:`]); }
async function launch(name: string, working = false) { await tmux(config, ['new-session', '-d', '-s', name, '-c', dir, `exec env FAKE_HOME='${home}' FAKE_WORKING=${working ? 1 : 0} '${script}'`]); }
const old = (now: number) => new Date(now - 49 * 3600000).toISOString();

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-it11-')); home = join(dir, 'home'); script = join(dir, 'fakeagent');
  await mkdir(home); await writeFile(script, '#!/bin/sh\nprintf "READY\\n"\nif [ "$FAKE_WORKING" = 1 ]; then printf "WORKING\\n"; fi\nwhile IFS= read -r line; do printf "ECHO:%s\\n" "$line"; done\n'); await chmod(script, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards: [{ id: 'programas', name: 'Programas', columns: ['Para ti', 'Trabajando', 'En reposo', 'Por hacer', 'Archivadas'], groups: ['you', 'working', 'rest', 'todo', 'archived'], default: true }], agents: { fake: { label: 'Fake', process: 'fakeagent', models: ['test'], homesGlob: home, homeEnv: 'FAKE_HOME', launch: `'${script}'`, resume: `'${script}' --resume {id}`, readyPattern: 'READY' } }, sessionCwd: dir });
});
after(async () => { await tmux(config, ['kill-server']).catch(() => {}); if (dir) await rm(dir, { recursive: true, force: true }); });

test('old todo config is served without a todo column and no note occupies a column', async () => {
  const board = await makeBoard('columns', 'log', () => new Date());
  assert.deepEqual(board.state.boards[0].groups, ['you', 'working', 'rest', 'archived']);
  assert.deepEqual(board.state.boards[0].columns, ['Para ti', 'Trabajando', 'En reposo', 'Archivadas']);
  const note = await board.note('Await route');
  assert.ok(!board.state.cards.some(card => card.id === note.id));
  await assert.rejects(board.move(note.id, 'working'), /invalid move/);
});

test('default log mode counts a gone card and records one decision without starting a session', async () => {
  let now = Date.now(); const board = await makeBoard('log', undefined, () => new Date(now));
  await board.store.set({ id: 'lost', kind: 'session', updatedAt: old(now), activityAt: old(now), pending: [{ noteId: 'n', title: 'Approved', at: old(now), by: 'owner' }], pendingBriefs: { n: 'Tarea: Approved\nFull brief' } });
  await board.refresh();
  assert.equal(board.state.stuck, 1);
  assert.equal(board.card('lost')?.stuck?.code, 'gone'); // the web lists cards by this mark, never by its own rule
  await until(async () => (await decisions(board)).length === 1);
  assert.deepEqual((await decisions(board))[0], { at: new Date(now).toISOString(), card: 'lost', reason: 'gone', action: 'escalate', mode: 'log', pending: ['n'], outcome: 'logged' });
  assert.equal(board.card('lost-2'), undefined);
  await board.refresh(); assert.equal((await decisions(board)).length, 1);
});

test('log mode records a live-pane message decision without sending it', async () => {
  let now = Date.now(); const board = await makeBoard('log-live', 'log', () => new Date(now));
  await launch('it11-log-live'); await until(async () => { await board.refresh(); return !!board.card('it11-log-live')?.sessionId; });
  await board.store.set({ ...board.store.cards['it11-log-live'], pending: [{ noteId: 'n', title: 'Approved live', at: old(now), by: 'owner' }] });
  const before = await pane('it11-log-live'); now += 49 * 3600000; await board.refresh();
  await until(async () => (await decisions(board)).length === 1);
  assert.equal((await decisions(board))[0].action, 'message');
  assert.equal(await pane('it11-log-live'), before);
});

test('a routine finding starts from --from and a board give records pending', async () => {
  const routineConfig = validate({ ...config, boards: [...config.boards, { id: 'routines', name: 'Routines', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true }], routines: [{ id: 'daily', name: 'Daily', cadence: 'daily', session: 'routine-daily', agent: 'fake', model: 'test', prompt: 'Check' }] });
  const store = new Store(join(dir, 'routine', 'state.json')); await store.load();
  const board = new BoardService(routineConfig, store); await board.refresh();
  const started = await handleAgentRequest(board, { cmd: 'note-add', args: { title: 'Routine finding', work: 'Approved finding', from: 'daily' } });
  assert.equal(started.card?.kind, 'session'); assert.equal(started.card?.pending?.[0].title, 'Routine finding');
  assert.equal(started.card?.startedBy, 'routine-daily');
  const note = await board.note('Owner give', 'Board brief');
  const given = await board.give(note.id, started.card!.id);
  assert.equal(given.givenTo, started.card!.id);
  assert.equal(board.card(started.card!.id)?.pending?.at(-1)?.noteId, note.id);
});

test('on mode messages a live pane once and a closed program resumes before the line', async () => {
  let now = Date.now(); const board = await makeBoard('on-live', 'on', () => new Date(now));
  await launch('it11-live'); await until(async () => { await board.refresh(); return !!board.card('it11-live')?.sessionId; });
  await board.store.set({ ...board.store.cards['it11-live'], pending: [{ noteId: 'live-note', title: 'Live task', at: old(now), by: 'owner' }] });
  now += 49 * 3600000; await board.refresh();
  await until(async () => (await pane('it11-live')).includes('ECHO:[FORGE] Trabajo aprobado pendiente: Live task.'));
  const first = await pane('it11-live'); now += 120000; await board.refresh(); assert.equal((await pane('it11-live')).split('[FORGE]').length, first.split('[FORGE]').length);
  await launch('it11-closed'); await until(async () => { await board.refresh(); return !!board.card('it11-closed')?.sessionId; });
  await board.store.set({ ...board.store.cards['it11-closed'], resumeId: 'conversation-123', resumeHome: home, resumeCwd: dir, pending: [{ noteId: 'closed-note', title: 'Closed task', at: old(now), by: 'owner' }] });
  await tmux(config, ['kill-session', '-t', '=it11-closed:']); await board.refresh();
  assert.equal(board.card('it11-closed')?.canWake, true);
  now += 120000; await board.refresh();
  await until(async () => (await pane('it11-closed').catch(() => '')).includes('[FORGE] Trabajo aprobado pendiente: Closed task.'));
  assert.equal((await decisions(board)).at(-1)?.action, 'wake');
});

test('only an explicit note start creates a replacement with the full brief and moves pending', async () => {
  let now = Date.now(); const board = await makeBoard('on-create', 'on', () => new Date(now));
  await board.store.set({ id: 'n', kind: 'note', title: 'Full task', work: 'Full brief survives', updatedAt: old(now) });
  await board.store.set({ id: 'unwakeable', kind: 'session', updatedAt: old(now), activityAt: old(now), pending: [{ noteId: 'n', title: 'Full task', at: old(now), by: 'owner' }], pendingBriefs: { n: 'Tarea: Full task\nFull brief survives' } });
  await board.refresh();
  await until(async () => (await decisions(board)).length === 1);
  assert.deepEqual((await decisions(board))[0], { at: new Date(now).toISOString(), card: 'unwakeable', reason: 'gone', action: 'escalate', mode: 'on', pending: ['n'], outcome: 'logged' });
  assert.equal(board.card('unwakeable-2'), undefined);
  assert.deepEqual(board.card('unwakeable')?.pending?.map(item => item.noteId), ['n']);
  assert.match(board.store.cards.unwakeable.pendingBriefs!.n, /Full brief survives/);
  await handleAgentRequest(board, { cmd: 'note-start', args: { noteId: 'n', name: 'unwakeable-2' } });
  await until(async () => !!board.card('unwakeable-2')?.pending?.length, 30000);
  assert.deepEqual(board.card('unwakeable')?.pending, []);
  assert.equal(board.card('unwakeable-2')?.pending?.[0].noteId, 'n');
  await until(async () => (await pane('unwakeable-2')).includes('Full brief survives'));
  assert.equal((await decisions(board))[0].action, 'escalate');
});

test('an asleep customer is woken through messageSession with only the Forge line', async () => {
  let now = Date.now(); const hookLog = join(dir, 'customer-hook.log'); const hook = join(dir, 'customer-hook');
  await writeFile(hook, `#!/bin/sh\nprintf '%s\\n' "$1|$2" >> '${hookLog}'\n`); await chmod(hook, 0o755);
  const customerConfig = validate({ ...config, boards: [...config.boards, { id: 'customers', name: 'Customers', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] }], hooks: { messageSession: hook }, waker: { mode: 'on' } });
  const store = new Store(join(dir, 'customer-waker', 'state.json')); await store.load();
  const board = new BoardService(customerConfig, store, () => new Date(now));
  await store.set({ id: 'customer-007', kind: 'session', updatedAt: old(now), activityAt: old(now), pending: [{ noteId: 'n', title: 'Customer task', at: old(now), by: 'owner' }] });
  await board.refresh(); await until(async () => (await readFile(hookLog, 'utf8').catch(() => '')).includes('[FORGE] Trabajo aprobado pendiente: Customer task.'));
  assert.equal(board.card('customer-007')?.asleep, true);
  assert.equal((await decisions(board))[0].action, 'messageSession');
  assert.equal((await decisions(board))[0].reason, 'asleep');
  assert.match(await readFile(hookLog, 'utf8'), /^customer-007\|\[FORGE\]/);
});

test('open questions are excluded and the injected clock enforces two minutes, ten per hour, and a day per card', async () => {
  let now = Date.now(); const board = await makeBoard('limits', 'log', () => new Date(now));
  for (let i = 0; i < 12; i++) await board.store.set({ id: `card-${i}`, kind: 'session', updatedAt: old(now), activityAt: old(now), pending: [{ noteId: `n-${i}`, title: `Task ${i}`, at: old(now), by: 'owner' }] });
  board.store.questions.q = { id: 'q', cardId: 'card-0', session: 'card-0', text: 'Decision?', askedAt: old(now), via: 'board', notifyError: 'silent migration' };
  await board.store.save(); await board.refresh();
  assert.equal(board.state.stuck, 11);
  await until(async () => (await decisions(board)).length === 1);
  assert.notEqual((await decisions(board))[0].card, 'card-0');
  now += 119999; await board.refresh(); assert.equal((await decisions(board)).length, 1);
  for (let i = 2; i <= 10; i++) { now += i === 2 ? 1 : 120000; await board.refresh(); await until(async () => (await decisions(board)).length === i); }
  now += 120000; await board.refresh(); assert.equal((await decisions(board)).length, 10);
  assert.equal(new Set((await decisions(board)).map(row => row.card)).size, 10);
});

test('a note given on releases the card that owed it and keeps its other pending work', async () => {
  const now = Date.now();
  const board = await makeBoard('moved', 'log', () => new Date(now));
  await launch('it11-new-owner');
  await until(async () => { await board.refresh(); return !!board.card('it11-new-owner'); });
  const note = await board.note('Moved task', 'Moved brief');
  await board.store.set({ id: 'old-owner', kind: 'session', updatedAt: old(now), activityAt: old(now), closedAt: old(now), pending: [{ noteId: note.id, title: 'Moved task', at: old(now), by: 'owner' }, { noteId: 'kept', title: 'Kept task', at: old(now), by: 'owner' }], pendingBriefs: { [note.id]: 'Tarea: Moved task', kept: 'Tarea: Kept task' } });
  await board.give(note.id, 'it11-new-owner', 'rutina-pendientes');
  assert.deepEqual(board.store.cards['old-owner'].pending?.map(item => item.noteId), ['kept']);
  assert.deepEqual(Object.keys(board.store.cards['old-owner'].pendingBriefs || {}), ['kept']);
  assert.equal(board.card('it11-new-owner')?.pending?.at(-1)?.noteId, note.id);
});

test('a socket command on a card already on the board does not wait for a board pass; an unknown card waits for one', async () => {
  const board = await makeBoard('socket-fast', 'log', () => new Date());
  await launch('it11-socket');
  await until(async () => { await board.refresh(); return !!board.card('it11-socket'); });
  let passes = 0; const real = board.refresh.bind(board);
  board.refresh = async () => { passes++; await sleep(1500); return real(); };
  try {
    const started = Date.now();
    assert.equal((await handleAgentRequest(board, { cmd: 'whoami', args: { card: 'it11-socket' } })).cardId, 'it11-socket');
    const linked = await handleAgentRequest(board, { cmd: 'link', args: { card: 'it11-socket', title: 'Informe', url: 'https://example.test/#/x' } });
    assert.equal(linked.card?.links[0].title, 'Informe');
    assert.ok(Date.now() - started < 1000, `answered in ${Date.now() - started} ms`);
    const before = passes;
    await assert.rejects(handleAgentRequest(board, { cmd: 'link', args: { card: 'it11-not-yet', title: 'Informe', url: 'https://example.test/' } }), /card not found/);
    assert.ok(passes > before, 'an unknown card waits for a board pass');
  } finally { board.refresh = real; }
});

test('a working card with approved pending is not stuck', async () => {
  let now = Date.now(); config.agents.fake.workingPattern = 'WORKING';
  try {
    const board = await makeBoard('working', 'log', () => new Date(now));
    await launch('it11-working', true);
    await until(async () => { await board.refresh(); return board.card('it11-working')?.turn === 'working'; });
    await board.store.set({ ...board.store.cards['it11-working'], pending: [{ noteId: 'n', title: 'Approved', at: old(now), by: 'owner' }] });
    now += 49 * 3600000; await board.refresh();
    assert.equal(board.card('it11-working')?.turn, 'working');
    assert.equal(board.state.stuck, 0);
    assert.deepEqual(await decisions(board), []);
  } finally { delete config.agents.fake.workingPattern; }
});
