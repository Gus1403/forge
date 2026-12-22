import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, chmod, mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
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
process.env.FORJA_TMUX_SOCKET = `forja-test-forge-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const run = promisify(execFile);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let dir: string, home: string, fake: string, stateFile: string, config: Config, board: BoardService;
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
  return { status: response.status, body, headers: response.headers };
}
async function launch(name: string) {
  const id = `conv-${name}`;
  const workMs = name === 'actor' ? 8000 : 1300; // Longer than a loaded board pass, so the restart assertion observes the same turn.
  await tmux(config, ['new-session', '-d', '-s', name, '-x', '120', '-y', '40', '-c', dir, `exec env CLAUDE_CONFIG_DIR=${quote(home)} FAKE_SESSION_ID=${quote(id)} ${quote(fake)} --work ${workMs}`]);
  await until(async () => { await board.refresh(); return !!board.card(name)?.sessionId; }, `${name} seen`);
  // This fixture does not always write a transcript before the first board read; seed its known test conversation.
  await writeFile(join(home, 'projects', 'p', id + '.jsonl'), '{}\n', { flag: 'a' });
  await board.store.set({ ...board.store.cards[name], resumeId: id, resumeHome: home, resumeCwd: dir });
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
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-forge-api-'));
  home = join(dir, '.claude-1'); await mkdir(join(home, 'sessions'), { recursive: true }); await mkdir(join(home, 'projects', 'p'), { recursive: true });
  fake = join(dir, 'fakeclaude');
  await writeFile(fake, `#!${process.execPath}\n` + await readFile(join(import.meta.dirname, 'fixtures/fake-claude.mjs'), 'utf8'));
  await chmod(fake, 0o755);
  stateFile = join(dir, 'subswitch-state.json');
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Programas', columns: ['Para ti', 'Trabajando', 'Reposo', 'Archivado'], groups: ['you', 'working', 'rest', 'archived'], default: true }],
    agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test', 'claude-sonnet-5-5', 'claude-opus-5-5'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: fake, workingPattern: 'esc to interrupt', resume: `${quote(fake)} --resume {id}` } },
    accounts: { stateFile }, sessionCwd: dir, agentSocket: join(dir, 'agent.sock'), sleeper: { mode: 'log', idleHours: 10000 } });
  const store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store);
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

test('POST /sleep stops an idle terminal thread and keeps it available to wake', async () => {
  await launch('sleep-target');
  await until(async () => { await board.refresh(); return board.card('sleep-target')?.agentState === 'idle' && !board.card('sleep-target')?.workActive; }, 'idle terminal');
  const result = await api('/api/cards/sleep-target/sleep', 'POST', {});
  assert.equal(result.status, 200);
  assert.equal(board.card('sleep-target')?.asleep, true);
  assert.equal(board.card('sleep-target')?.canWake, true);
  await assert.rejects(tmux(config, ['has-session', '-t', '=sleep-target:']));
});

test('PATCH names and pins persist through refresh, wake, archive and reopen without changing title', async () => {
  assert.deepEqual([board.card('other')?.pinned, board.card('other')?.name], [false, null]);
  assert.equal((await api('/api/cards/other', 'PATCH', { pinned: true, name: '  Mi hilo  ' })).status, 200);
  await board.refresh(); assert.deepEqual([board.card('other')?.pinned, board.card('other')?.name, board.card('other')?.title], [true, 'Mi hilo', 'other']);
  for (const name of ['x'.repeat(81), 'bad\nname', '\nname', 123]) assert.equal((await api('/api/cards/other', 'PATCH', { name })).status, 400);
  assert.equal((await api('/api/cards/other', 'PATCH', { pinned: 'yes' })).status, 400);
  assert.equal((await api('/api/cards/other', 'PATCH', { name: '' })).body.name, null);
  assert.equal((await api('/api/cards/other', 'PATCH', { name: 'Owner' })).status, 200);
  await tmux(config, ['kill-session', '-t', '=other']);
  await board.refresh();
  assert.equal((await api('/api/cards/other/wake', 'POST', {})).status, 200);
  assert.deepEqual([board.card('other')?.pinned, board.card('other')?.name], [true, 'Owner']);
  const expected = board.card('other')!;
  assert.equal((await api('/api/cards/other/move', 'POST', { to: 'archived', sessionId: expected.sessionId, sessionCreated: expected.sessionCreated })).status, 200);
  assert.deepEqual([board.card('other')?.pinned, board.card('other')?.name], [true, 'Owner']);
  assert.equal((await api('/api/cards/other/reopen', 'POST', {})).status, 200);
  assert.deepEqual([board.card('other')?.pinned, board.card('other')?.name], [true, 'Owner']);
});

test('workingSince starts once, survives refresh and a new service, then clears', async () => {
  await tmux(config, ['send-keys', '-t', '=actor:', 'work now', 'Enter']);
  await until(async () => { await board.refresh(); return board.card('actor')?.turn === 'working'; }, 'working');
  const since = board.card('actor')!.workingSince;
  assert.ok(since); await sleep(120); await board.refresh(); assert.equal(board.card('actor')?.workingSince, since);
  const store = new Store(board.store.path); await store.load(); const restarted = new BoardService(config, store); await restarted.refresh();
  assert.equal(restarted.card('actor')?.workingSince, since);
  await until(async () => { await board.refresh(); return board.card('actor')?.turn !== 'working'; }, 'stopped');
  assert.equal(board.card('actor')?.workingSince, null);
});

test('CLI works on own and another card in tmux, and delete requires --yes', async () => {
  assert.equal(JSON.parse((await cli('actor', 'card', 'pin')).out).pinned, true);
  assert.equal(JSON.parse((await cli('actor', 'card', 'pin', '--card', 'other', '--off')).out).pinned, false);
  assert.equal(JSON.parse((await cli('actor', 'card', 'rename', 'Mine')).out).name, 'Mine');
  assert.equal(JSON.parse((await cli('actor', 'card', 'rename', 'Theirs', '--card', 'other')).out).name, 'Theirs');
  const refused = await cli('actor', 'card', 'delete'); assert.notEqual(refused.code, 0); assert.match(refused.err, /--yes/);
  const another = await board.note('other note');
  assert.equal((await cli('actor', 'card', 'delete', '--card', another.id, '--yes')).out, `deleted ${another.id}`);
  const archived = await cli('actor', 'card', 'archive', '--card', 'other'); assert.equal(JSON.parse(archived.out).closedAt !== null, true);
  const reopened = await cli('actor', 'card', 'reopen', '--card', 'other'); assert.equal(JSON.parse(reopened.out).closedAt, null);
  assert.equal(JSON.parse((await cli('actor', 'card', 'reopen')).out).id, 'actor');
});

test('a closed stored page is readable but cannot answer or draft', async () => {
  const html = join(dir, 'decision.html'); await writeFile(html, '<h1>Keep this page</h1><script>window.pageSync={}</script>');
  const q = await board.ask('actor', 'Keep page?', undefined, undefined, html, 'Decision', { silent: true });
  assert.equal((await api(`/api/pages/${q.id}`)).body.state, 'open');
  await board.closeQuestion(q.id, 'obsolete', 'session');
  const content = await api(`/pages/${q.id}`); assert.equal(content.status, 200); assert.match(content.body, /Keep this page/); assert.equal(content.headers.get('x-forja-page-state'), 'closed');
  assert.equal((await api(`/api/pages/${q.id}`)).body.state, 'closed');
  assert.equal((await api(`/api/pages/${q.id}/answers`, 'POST', { text: 'Late' })).status, 409);
  assert.equal((await api(`/api/pages/${q.id}/draft`, 'POST', { text: 'Late' })).status, 409);
  const answeredPage = join(dir, 'answered.html'); await writeFile(answeredPage, '<h1>Answered page</h1>');
  const a = await board.ask('actor', 'Answer?', undefined, undefined, answeredPage, 'Answered', { silent: true });
  await board.answerPage(a.id, 'Yes');
  assert.equal((await api(`/api/pages/${a.id}`)).body.state, 'answered');
  assert.equal((await api(`/pages/${a.id}`)).headers.get('x-forja-page-state'), 'answered');
});

test('accounts mask emails, use the file mtime, and return empty on missing file', async () => {
  const fixture = { updatedAt: 1800000000, claudeAutoResumes: 3, claudeIdentities: { '4': { email: 'tester@example.test' } }, claudeKeepaliveRefreshes: { '/fixture/.claude-4': { reason: 'token-expiry', status: 'requested', expiryWindowAt: 1800007200 } }, snapshots: { claude: { active_account_id: '4', accounts: [{ account_id: '4', credential_usable: true, valid_observation: true, windows: [{ kind: 'five_hour', used_percent: 12, resets_at: 1800003600 }] }, { account_id: '5', error: 'login tester@example.test', windows: [] }, { account_id: '6', credential_usable: false, valid_observation: true, windows: [{ kind: 'five_hour', used_percent: 12 }] }] } } };
  await writeFile(stateFile, JSON.stringify(fixture));
  const fixed = new Date('2026-11-12T00:00:00Z'); await utimes(stateFile, fixed, fixed);
  const first = (await api('/api/accounts')).body;
  assert.equal(first.providers[0].accounts[0].email, 'te•••@example.test');
  assert.equal(first.autoResumes, 3); assert.equal(first.providers[0].accounts[0].windows[0].usedPercent, 12);
  assert.equal(first.providers[0].accounts[2].usable, false);
  assert.equal(JSON.stringify(first).includes('tester@example.test'), false);
  assert.equal(first.providers[0].accounts[0].loginExpiresAt, '2027-01-15T10:00:00.000Z');
  const original = await stat(stateFile);
  await writeFile(stateFile, JSON.stringify({ ...fixture, updatedAt: 1800000100 }));
  await utimes(stateFile, original.atime, original.mtime);
  assert.equal((await api('/api/accounts')).body.observedAt, first.observedAt);
  await utimes(stateFile, original.atime, new Date(original.mtimeMs + 1000));
  const second = (await api('/api/accounts')).body; assert.notEqual(second.observedAt, first.observedAt);
  await rm(stateFile); assert.deepEqual((await api('/api/accounts')).body.providers, []);
});

test('health counts known terminal opens and ignores unknown cards', async () => {
  const checkedAt = new Date().toISOString();
  board.auditReport = { checkedAt, mismatches: [], counted: [{ at: Date.now(), count: 2 }] };
  const before = (await api('/api/health')).body;
  assert.equal(before.terminal.opens7d, 0); assert.deepEqual(before.state, { checkedAt, mismatches24h: 2 });
  assert.equal((await api('/api/metrics/terminal-open', 'POST', { cardId: 'absent' })).status, 200);
  await api('/api/metrics/terminal-open', 'POST', { cardId: 'actor' });
  await appendFile(join(dir, 'terminal-opens.jsonl'), JSON.stringify({ at: new Date(Date.now() - 8 * 86400000).toISOString(), card: 'actor' }) + '\n');
  const after = (await api('/api/health')).body;
  assert.equal(after.terminal.opens7d, 1); assert.equal(after.state.mismatches24h, 2);
  assert.equal((await stat(join(dir, 'terminal-opens.jsonl'))).mode & 0o777, 0o600);
});

test('CLI archives and deletes its own live card', async () => {
  await launch('archiver'); await launch('deleter');
  const archived = await cli('archiver', 'card', 'archive'); assert.equal(archived.code, 0, archived.err); assert.equal(JSON.parse(archived.out).closedAt !== null, true);
  assert.equal((await cli('deleter', 'card', 'delete', '--yes')).out, 'deleted deleter');
  assert.equal(board.card('deleter'), undefined);
});

test('state, thread API and CLI follow a session-only model change after launch', async () => {
  const id = 'model-switch', nativeId = 'conv-model-switch';
  const transcript = join(home, 'projects', 'p', `${nativeId}.jsonl`);
  await writeFile(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'First answer' }] }, effort: 'medium' }) + '\n');
  await tmux(config, ['new-session', '-d', '-s', id, '-x', '120', '-y', '40', '-c', dir,
    `exec env CLAUDE_CONFIG_DIR=${quote(home)} FAKE_SESSION_ID=${quote(nativeId)} FAKE_START_MODEL=${quote('Sonnet 5.5')} ${quote(fake)} --model claude-sonnet-5-5`]);
  await until(async () => { await board.refresh(); return board.card(id)?.model === 'claude-sonnet-5-5'; }, 'launch model');
  await appendFile(transcript, JSON.stringify({ type: 'user', message: { content: '<local-command-stdout>Set model to `Opus 5.5` for this session only with `high` effort</local-command-stdout>' } }) + '\n');
  await board.refresh();
  const state = (await api('/api/state')).body;
  const card = state.cards.find((item: { id: string }) => item.id === id);
  const list = (await cli(id, 'thread', 'list')).out;
  const show = (await cli(id, 'thread', 'show', id)).out;
  assert.deepEqual({ card: [card.model, card.effort], list: /model-switch[^\n]*claude·claude-opus-5-5·high/.test(list), show: /claude·claude-opus-5-5·high/.test(show), stale: show.includes('claude-sonnet-5-5') },
    { card: ['claude-opus-5-5', 'high'], list: true, show: true, stale: false });
});
