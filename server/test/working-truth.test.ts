// Iteration 14: placement follows the session's live work, including shells it owns after its turn ends.
// Real tmux on a private socket and the opt-in fake Claude fixture.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { processes } from '../src/agents.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { tmux } from '../src/tmux.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-working-truth-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';

let dir: string, home: string, fake: string, config: Config, board: BoardService;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await sleep(100); }
  throw new Error(`${label} timed out`);
}
async function launch(name: string, children: string[][] = [], workMs = 2000) {
  const command = `exec env CLAUDE_CONFIG_DIR=${quote(home)} FAKE_SESSION_ID=${quote(`conv-${name}`)} FAKE_CHILDREN=${quote(JSON.stringify(children))} ${quote(fake)} --work ${workMs}`;
  await tmux(config, ['new-session', '-d', '-s', name, '-x', '120', '-y', '40', '-c', dir, command]);
  await until(async () => (await tmux(config, ['capture-pane', '-p', '-t', `=${name}:`])).includes('Opus 5.5'), `${name} drawn`);
  const pid = Number((await tmux(config, ['display-message', '-p', '-t', `=${name}:`, '#{pane_pid}'])).trim());
  return pid;
}
async function refreshUntil(id: string, check: (card: NonNullable<ReturnType<BoardService['card']>>) => boolean, label: string) {
  await until(async () => { await board.refresh(); const card = board.card(id); return !!card && check(card); }, label);
  return board.card(id)!;
}
async function send(name: string, line: string) { await tmux(config, ['send-keys', '-t', `=${name}:`, line, 'Enter']); }

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-working-truth-'));
  home = join(dir, 'home'); await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'p'), { recursive: true });
  fake = join(dir, 'fakeclaude');
  await writeFile(fake, `#!${process.execPath}\n` + await readFile(join(import.meta.dirname, 'fixtures', 'fake-claude.mjs'), 'utf8'));
  await chmod(fake, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Programas', columns: ['Para ti', 'Trabajando', 'En reposo'], groups: ['you', 'working', 'rest'], default: true },
      { id: 'customers', name: 'Clientes', columns: ['Para ti', 'Trabajando', 'En reposo'], groups: ['you', 'working', 'rest'], customers: true, match: ['^customer-'] },
      { id: 'routines', name: 'Rutinas', columns: ['Para ti', 'Trabajando', 'En reposo'], groups: ['you', 'working', 'rest'], routines: true }],
    routines: [{ id: 'seo', name: 'SEO diario', cadence: 'daily', session: 'routine-seo', agent: 'claude', model: 'test', prompt: 'RUN' }],
    agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: fake, workingPattern: 'esc to interrupt' } },
    sessionCwd: dir });
  const store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store); await board.refresh();
});
after(async () => { if (config) await tmux(config, ['kill-server']).catch(() => {}); if (dir) await rm(dir, { recursive: true, force: true }); });

test('routine conversation works outside a formal run and then returns to rest or the owner', async () => {
  await board.routine('done', 'seo', 'ok', 'Último resumen', undefined);
  await launch('routine-seo', [], 3000);
  await board.refresh();
  assert.equal(board.card('routine-seo')?.runningSince, null);
  await send('routine-seo', 'revisa SEO');
  const active = await refreshUntil('routine-seo', card => card.turn === 'working', 'routine working');
  assert.equal(active.line, 'Último resumen');
  assert.equal(active.background, 0);
  const stopped = await refreshUntil('routine-seo', card => card.turn !== 'working', 'routine stopped');
  assert.ok(stopped.turn === 'rest' || stopped.turn === 'you');
  assert.equal(stopped.line, 'Último resumen');
});

test('an idle composer with a shell and its subtree stays working, including a customer card, and stops in one pass', async () => {
  const pid = await launch('prog-shell', [['bash', '-c', 'sleep 120 & wait']]);
  await until(async () => (await processes([pid])).some(p => p.ppid === pid && p.comm === 'bash'), 'shell spawned');
  const tree = await processes([pid]);
  const shell = tree.find(p => p.ppid === pid && p.comm === 'bash')!;
  const child = tree.find(p => p.ppid === shell.pid && p.comm === 'sleep');
  assert.ok(child, 'the shell owns a live subtree');
  const card = await refreshUntil('prog-shell', c => c.background === 1, 'program shell counted');
  assert.deepEqual([card.turn, card.workActive, card.background], ['working', true, 1]);
  assert.match((await tmux(config, ['capture-pane', '-p', '-t', '=prog-shell:'])), /❯/);
  const customerPid = await launch('customer-033', [['bash', '-c', 'sleep 120 & wait']]);
  const customer = await refreshUntil('customer-033', c => c.background === 1, 'customer shell counted');
  assert.deepEqual([customer.turn, customer.workActive, customer.background], ['working', true, 1]);
  const customerTree = await processes([customerPid]);
  for (const proc of customerTree.filter(p => p.pid !== customerPid).reverse()) { try { process.kill(proc.pid, 'SIGTERM'); } catch {} }
  process.kill(child!.pid, 'SIGTERM');
  const stopped = await refreshUntil('prog-shell', c => c.background === 0, 'shell exit reflected');
  assert.notEqual(stopped.turn, 'working');
  assert.equal(stopped.workActive, false);
});

test('a direct non-shell MCP-like process does not count as background work', async () => {
  const pid = await launch('prog-mcp', [['sleep', '120']]);
  await until(async () => (await processes([pid])).some(p => p.ppid === pid && p.comm === 'sleep'), 'MCP-like child spawned');
  const card = await refreshUntil('prog-mcp', c => c.agent === 'claude', 'MCP-like card seen');
  assert.equal(card.background, 0);
  assert.equal(card.workActive, false);
  assert.notEqual(card.turn, 'working');
  for (const proc of (await processes([pid])).filter(p => p.ppid === pid)) { try { process.kill(proc.pid, 'SIGTERM'); } catch {} }
});

test('an open question keeps its existing placement with and without owned work', async () => {
  const pid = await launch('prog-question', [['bash', '-c', 'sleep 120 & wait']]);
  await refreshUntil('prog-question', c => c.background === 1, 'question shell counted');
  await board.ask('prog-question', '¿Publicamos?');
  await board.refresh();
  assert.deepEqual([board.card('prog-question')?.turn, board.card('prog-question')?.questionsOpen], ['working', 1]);
  assert.ok(board.state.inbox.some(item => item.cardId === 'prog-question'));
  const tree = await processes([pid]);
  for (const proc of tree.filter(p => p.pid !== pid).reverse()) { try { process.kill(proc.pid, 'SIGTERM'); } catch {} }
  const stopped = await refreshUntil('prog-question', c => c.background === 0, 'question shell stopped');
  assert.deepEqual([stopped.turn, stopped.why, stopped.questionsOpen], ['you', 'question', 1]);
});

test('audit refreshes a changed screen before counting a mismatch', async () => {
  await launch('prog-audit', [], 6000);
  await send('prog-audit', 'revisa auditoría');
  assert.ok(!(await board.audit()).mismatches.some(item => item.cardId === 'prog-audit'), 'the fresh pass should settle the race');
  assert.equal(board.card('prog-audit')?.activity.state, 'turn');
  assert.equal(board.card('prog-audit')?.turn, 'working');
  const pid = await launch('prog-audit-shell', [['bash', '-c', 'sleep 120 & wait']]);
  const background = await refreshUntil('prog-audit-shell', c => c.background === 1, 'audit shell counted');
  assert.ok(!(await board.audit()).mismatches.some(item => item.cardId === 'prog-audit-shell'));
  background.workedAt = new Date(Date.now() - 120000).toISOString();
  background.agentState = 'idle';
  assert.ok(!(await board.audit()).mismatches.some(item => item.cardId === 'prog-audit-shell'));
  for (const proc of (await processes([pid])).filter(p => p.pid !== pid).reverse()) { try { process.kill(proc.pid, 'SIGTERM'); } catch {} }
});
