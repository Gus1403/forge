import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstRunHint } from '../src/sessions.js';

test('a Claude first-run or login screen is reported as not logged in', () => {
  assert.match(firstRunHint('claude', " Let's get started.\n Choose the text style that looks best with your terminal\n ❯ ✔ Auto (match terminal)\n") || '', /^not logged in$/);
  assert.match(firstRunHint('claude', 'Select login method:\n ❯ 1. Claude account with subscription\n') || '', /^not logged in$/);
});

test('a Codex sign-in screen is reported as not logged in', () => {
  assert.match(firstRunHint('codex', '  Welcome to Codex\n> 1. Sign in with ChatGPT\n  2. Sign in with Device Code\n  Press enter to continue\n') || '', /^not logged in$/);
});

test('an ordinary screen or another agent gets no hint', () => {
  assert.equal(firstRunHint('claude', '❯ \n  ? for shortcuts\n'), null);
  assert.equal(firstRunHint('codex', '› Ask Codex to do anything\n'), null);
  assert.equal(firstRunHint('shell', 'Sign in with ChatGPT'), null);
});

test('a new session with no account home answers its reason, so the web app can say how to log in', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { validate } = await import('../src/config.js');
  const { Store } = await import('../src/store.js');
  const { BoardService } = await import('../src/cards.js');
  const { createHttp } = await import('../src/http.js');
  const { tmux } = await import('../src/tmux.js');
  const dir = await mkdtemp(join(tmpdir(), 'forja-no-home-'));
  const prior = { socket: process.env.FORJA_TMUX_SOCKET, auth: process.env.FORJA_ALLOW_NO_AUTH };
  process.env.FORJA_TMUX_SOCKET = `forja-no-home-${process.pid}`;
  process.env.FORJA_ALLOW_NO_AUTH = '1';
  const config = validate({
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Work', columns: ['For you', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], default: true }],
    agents: { fake: { label: 'Fake', process: 'sh', models: ['test'], homesGlob: join(dir, 'homes', '*'), homeEnv: 'FAKE_HOME', launch: 'sh' } },
    sessionCwd: dir,
  });
  const board = new BoardService(config, new Store(join(dir, 'state.json')));
  const server = createHttp(board);
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const response = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'first-task', agent: 'fake', model: 'test', task: 'hello', board: 'work' }) });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'no account home' });
  } finally {
    server.close();
    await tmux(config, ['kill-server']).catch(() => {});
    if (prior.socket === undefined) delete process.env.FORJA_TMUX_SOCKET; else process.env.FORJA_TMUX_SOCKET = prior.socket;
    if (prior.auth === undefined) delete process.env.FORJA_ALLOW_NO_AUTH; else process.env.FORJA_ALLOW_NO_AUTH = prior.auth;
    await rm(dir, { recursive: true, force: true });
  }
});
