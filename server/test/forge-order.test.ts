// Forge round 4 (docs/ref-api.md "Iteración 16"): the owner's order of the thread list. Fijados in the owner's order,
// a folder's sort mode (Prioridad / Manual) and its manual order, persisted on the server; HTTP and the agent CLI.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { tmux } from '../src/tmux.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-order-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const run = promisify(execFile);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let dir: string, home: string, fake: string, config: Config, board: BoardService;
let http: ReturnType<typeof createHttp>, socket: Awaited<ReturnType<typeof startAgentSocket>>, base: string;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
async function until(check: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 12000;
  while (Date.now() < end) { if (await check()) return; await sleep(100); }
  throw new Error(`${label} timed out`);
}
async function api(path: string, method = 'GET', value?: unknown) {
  const response = await fetch(base + path, { method, headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' }, body: value === undefined ? undefined : JSON.stringify(value) });
  const body = response.headers.get('content-type')?.includes('json') ? await response.json() : await response.text();
  return { status: response.status, body };
}
async function launch(name: string) {
  await tmux(config, ['new-session', '-d', '-s', name, '-x', '120', '-y', '40', '-c', dir, `exec env CLAUDE_CONFIG_DIR=${quote(home)} ${quote(fake)} --work 2500`]);
  await until(async () => { await board.refresh(); return !!board.card(name)?.sessionId; }, `${name} seen`);
}
async function cli(from: string, ...args: string[]) {
  const target = await tmux(config, ['display-message', '-p', '-t', `=${from}:`, '#{socket_path},#{pid},#{session_id}']);
  try {
    const result = await run(process.execPath, [join(import.meta.dirname, '../../cli/forja'), ...args], { env: { ...process.env, TMUX: target.trim(), FORJA_AGENT_SOCKET: config.agentSocket!, FORJA_STRICT: '1' } });
    return { code: 0, out: result.stdout.trim(), err: result.stderr.trim() };
  } catch (error) {
    const e = error as Error & { code?: number; stdout?: string; stderr?: string };
    return { code: e.code || 1, out: e.stdout?.trim() || '', err: e.stderr?.trim() || '' };
  }
}
const lists = () => board.state.lists!;
const folder = (id = 'work') => lists().folders[id];
const notes: string[] = [];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-order-'));
  home = join(dir, '.claude-1'); await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'p'), { recursive: true });
  fake = join(dir, 'fakeclaude');
  await writeFile(fake, `#!${process.execPath}\n` + await readFile(join(import.meta.dirname, 'fixtures/fake-claude.mjs'), 'utf8'));
  await chmod(fake, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [
      { id: 'work', name: 'Programas', columns: ['Para ti', 'Trabajando', 'Reposo', 'Archivado'], groups: ['you', 'working', 'rest', 'archived'], default: true },
      { id: 'clientes', name: 'Clientes', columns: ['Para ti', 'Trabajando', 'Reposo', 'Archivado'], groups: ['you', 'working', 'rest', 'archived'], customers: true },
    ],
    agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: fake, workingPattern: 'esc to interrupt', resume: `${quote(fake)} --resume {id}` } },
    sessionCwd: dir, agentSocket: join(dir, 'agent.sock'), sleeper: { mode: 'log', idleHours: 10000 } });
  const store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store);
  // (session threads: a note only lives in the list while it is owed, see note-start)
  for (const name of ['uno', 'dos', 'tres', 'cuatro']) { await launch(name); notes.push(name); }
  await launch('actor'); await launch('other');
  socket = await startAgentSocket(board); http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>(resolve => http?.close(() => resolve()));
  await new Promise<void>(resolve => socket?.close(() => resolve()));
  if (config) await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('Fijados keeps the owner order: a new pin goes last, place reorders, and it survives a restart', async () => {
  const [a, b, c] = notes;
  for (const id of [a, b, c]) assert.equal((await api(`/api/cards/${id}`, 'PATCH', { pinned: true })).status, 200);
  assert.deepEqual(lists().pinned, [a, b, c]);
  const moved = await api(`/api/cards/${c}/place`, 'POST', { before: a });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(lists().pinned, [c, a, b]);
  assert.equal((await api(`/api/cards/${a}/place`, 'POST', { position: 'bottom' })).status, 200);
  assert.deepEqual(lists().pinned, [c, b, a]);
  // the state every client reads carries it, and a new service on the same state file keeps it
  assert.deepEqual((await api('/api/state')).body.lists.pinned, [c, b, a]);
  const store = new Store(board.store.path); await store.load(); const restarted = new BoardService(config, store); await restarted.refresh();
  assert.deepEqual(restarted.state.lists!.pinned, [c, b, a]);
  // unpinning removes it; pinning again puts it last
  assert.equal((await api(`/api/cards/${b}`, 'PATCH', { pinned: false })).status, 200);
  assert.deepEqual(lists().pinned, [c, a]);
  assert.equal((await api(`/api/cards/${b}`, 'PATCH', { pinned: true })).status, 200);
  assert.deepEqual(lists().pinned, [c, a, b]);
});

test('dropping into Fijados pins at the drop place; dropping into its folder unpins it there and makes the folder manual', async () => {
  const [, , , d] = notes;
  const [c, a, b] = lists().pinned;
  assert.equal(folder().mode, 'priority');
  const pinned = await api(`/api/cards/${d}/place`, 'POST', { list: 'pinned', after: c });
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  assert.equal(pinned.body.pinned, true);
  assert.deepEqual(lists().pinned, [c, d, a, b]);
  // back to its folder, before another of its rows, as the owner sees the folder: that folder is manual now
  const shown = board.state.cards.filter(card => card.board === 'work' && !card.pinned && card.id !== d).map(card => card.id);
  const out = await api(`/api/cards/${d}/place`, 'POST', { list: 'work', before: shown[0], shown });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.pinned, false);
  assert.deepEqual(lists().pinned, [c, a, b]);
  assert.deepEqual(folder(), { mode: 'manual', ids: [d, ...shown] });
  // a folder never takes another folder's thread, and anchors must be in the list
  assert.equal((await api(`/api/cards/${d}/place`, 'POST', { list: 'clientes' })).status, 409);
  assert.equal((await api(`/api/cards/${d}/place`, 'POST', { before: c })).status, 409);
  assert.equal((await api(`/api/cards/${d}/place`, 'POST', { position: 'middle' })).status, 400);
  assert.equal((await api(`/api/cards/${d}/place`, 'POST', { before: shown[0], after: shown[1] })).status, 400);
  assert.equal((await api('/api/cards/nope/place', 'POST', { position: 'top' })).status, 404);
});

test('a folder sort mode: manual keeps the order and places new rows last (top when they start working); priority clears it', async () => {
  const manual = folder().ids;
  // a row not placed yet goes last; one that starts working for the first time goes to the top, and stays there
  await launch('worker');
  await board.refresh();
  assert.deepEqual(folder().ids, [...manual, 'worker'], 'a row not placed yet goes last');
  await tmux(config, ['send-keys', '-t', '=worker:', 'work now', 'Enter']);
  await until(async () => { await board.refresh(); return board.card('worker')?.turn === 'working'; }, 'working');
  assert.equal(folder().ids[0], 'worker');
  await until(async () => { await board.refresh(); return board.card('worker')?.turn !== 'working'; }, 'stopped');
  assert.equal(folder().ids[0], 'worker');
  // the mode is the owner's per folder; Prioridad drops the manual order, Manual takes the order the owner sees
  assert.equal((await api('/api/lists/work/mode', 'POST', { mode: 'priority' })).status, 200);
  assert.deepEqual(folder(), { mode: 'priority', ids: [] });
  const seen = [...manual].reverse();
  const back = await api('/api/lists/work/mode', 'POST', { mode: 'manual', shown: seen });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.deepEqual(folder().ids.slice(0, seen.length), seen);
  assert.equal((await api('/api/lists/work/mode', 'POST', { mode: 'random' })).status, 400);
  assert.equal((await api('/api/lists/nope/mode', 'POST', { mode: 'manual' })).status, 404);
  assert.equal((await api('/api/lists/pinned/mode', 'POST', { mode: 'priority' })).status, 400);
  const store = new Store(board.store.path); await store.load(); const restarted = new BoardService(config, store); await restarted.refresh();
  assert.deepEqual(restarted.state.lists!.folders.work.ids.slice(0, seen.length), seen);
});

test('forge card move: --top, --bottom, --before, --after (an id or a session), --card; a column is not a place', async () => {
  const top = await cli('actor', 'card', 'move', '--top');
  assert.equal(top.code, 0, top.err);
  assert.equal(JSON.parse(top.out).id, 'actor');
  assert.equal(folder().ids[0], 'actor');
  assert.equal((await cli('actor', 'card', 'move', '--after', 'other')).code, 0);
  assert.equal(folder().ids.indexOf('actor'), folder().ids.indexOf('other') + 1);
  assert.equal((await cli('actor', 'card', 'move', '--before', notes[3])).code, 0);
  assert.equal(folder().ids.indexOf('actor') + 1, folder().ids.indexOf(notes[3]));
  assert.equal((await cli('actor', 'card', 'move', '--bottom', '--card', 'other')).code, 0);
  assert.equal(folder().ids.at(-1), 'other');
  // in Fijados the same verb orders the pins
  const [first] = lists().pinned;
  assert.equal((await cli('actor', 'card', 'move', '--bottom', '--card', first)).code, 0);
  assert.equal(lists().pinned.at(-1), first);
  // usage: one place, and a column name is not one
  for (const args of [['card', 'move', 'Trabajando'], ['card', 'move'], ['card', 'move', '--top', '--bottom'], ['card', 'move', '--before', 'other', '--top']]) {
    const bad = await cli('actor', ...args);
    assert.notEqual(bad.code, 0, args.join(' '));
  }
  const elsewhere = await cli('actor', 'card', 'move', '--before', lists().pinned[0]);
  assert.notEqual(elsewhere.code, 0);
  assert.match(elsewhere.err, /different folder/);
});
