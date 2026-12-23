import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSession, waitForSessionReady } from '../src/sessions.js';
import { panes, tmux } from '../src/tmux.js';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';

test('a new Codex thread accepts its folder trust prompt and reaches the composer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-codex-trust-'));
  const prior = process.env.FORJA_TMUX_SOCKET;
  process.env.FORJA_TMUX_SOCKET = `forja-codex-trust-${process.pid}`;
  const config = { agents: { codex: { process: 'codex' } } } as unknown as Config;
  try {
    const fake = join(dir, 'fake.mjs');
    await writeFile(fake, `process.stdout.write('Trust this folder? Codex can read, edit, and run files here.\\n' + Array.from({length:15}, (_, n) => '  explanation ' + n + '\\n').join('') + '› 1. Trust and continue\\n  2. Do not trust\\nenter continue · esc skip\\n'); process.stdin.once('data', () => { process.stdout.write('\\x1b[2J\\x1b[H› Ask Codex to do anything\\n'); }); setInterval(() => {}, 1000);`);
    await tmux(config, ['new-session', '-d', '-s', 'trust', '-x', '100', '-y', '30', '-c', dir, `exec node '${fake}'`]);
    const pane = (await panes(config)).find(item => item.session === 'trust');
    assert.ok(pane);
    const card = { agent: 'codex', agentState: 'idle' };
    const board = { config, pane: () => pane, card: () => card, refresh: async () => {} } as unknown as BoardService;
    assert.equal(await waitForSessionReady(board, 'trust', 'codex'), card);
  } finally {
    await tmux(config, ['kill-server']).catch(() => {});
    if (prior === undefined) delete process.env.FORJA_TMUX_SOCKET; else process.env.FORJA_TMUX_SOCKET = prior;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a created Claude pane reaches its composer while a board inventory is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-claude-startup-'));
  const prior = process.env.FORJA_TMUX_SOCKET;
  process.env.FORJA_TMUX_SOCKET = `forja-claude-startup-${process.pid}`;
  const config = { agents: { claude: { process: 'claude' } } } as unknown as Config;
  try {
    const screen = await readFile(new URL('./fixtures/claude-screens/composer-default.txt', import.meta.url));
    const fake = join(dir, 'fake.mjs');
    await writeFile(fake, `process.stdout.write(Buffer.from('${screen.toString('base64')}', 'base64')); setInterval(() => {}, 1000);`);
    await tmux(config, ['new-session', '-d', '-s', 'startup', '-x', '120', '-y', '36', '-c', dir, `exec node '${fake}'`]);
    const card = { agent: 'claude', agentState: null };
    const board = { config, pane: () => undefined, card: () => card, refresh: async () => {} } as unknown as BoardService;
    assert.equal(await waitForSessionReady(board, 'startup', 'claude'), card);
  } finally {
    await tmux(config, ['kill-server']).catch(() => {});
    if (prior === undefined) delete process.env.FORJA_TMUX_SOCKET; else process.env.FORJA_TMUX_SOCKET = prior;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a resumed Claude thread answers the stale-resume dialog with its recommended summary and reaches the composer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-claude-resume-'));
  const prior = process.env.FORJA_TMUX_SOCKET;
  process.env.FORJA_TMUX_SOCKET = `forja-claude-resume-${process.pid}`;
  const config = { agents: { claude: { process: 'claude' } } } as unknown as Config;
  try {
    const dialog = await readFile(new URL('./fixtures/claude-screens/resume-from-summary.txt', import.meta.url));
    const composer = await readFile(new URL('./fixtures/claude-screens/composer-default.txt', import.meta.url));
    const keys = join(dir, 'keys');
    const fake = join(dir, 'fake.mjs');
    await writeFile(fake, `import { appendFileSync } from 'node:fs';
process.stdout.write(Buffer.from('${dialog.toString('base64')}', 'base64'));
process.stdin.setRawMode(true); process.stdin.resume();
process.stdin.on('data', data => { appendFileSync('${keys}', data); if (data.includes(13)) process.stdout.write('\\x1b[2J\\x1b[H' + Buffer.from('${composer.toString('base64')}', 'base64')); });`);
    await tmux(config, ['new-session', '-d', '-s', 'resume', '-x', '170', '-y', '46', '-c', dir, `exec node '${fake}'`]);
    const pane = (await panes(config)).find(item => item.session === 'resume');
    assert.ok(pane);
    const card = { agent: 'claude', agentState: 'idle' };
    const board = { config, pane: () => pane, card: () => card, refresh: async () => {} } as unknown as BoardService;
    assert.equal(await waitForSessionReady(board, 'resume', 'claude'), card);
    assert.equal(await readFile(keys, 'utf8'), '\r', 'one Enter on the selected "Resume from summary", nothing else');
  } finally {
    await tmux(config, ['kill-server']).catch(() => {});
    if (prior === undefined) delete process.env.FORJA_TMUX_SOCKET; else process.env.FORJA_TMUX_SOCKET = prior;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a resumed thread that belongs to another account is copied to the signed-in account and reaches the composer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-claude-owner-'));
  const prior = process.env.FORJA_TMUX_SOCKET;
  process.env.FORJA_TMUX_SOCKET = `forja-claude-owner-${process.pid}`;
  const config = { agents: { claude: { process: 'claude' } } } as unknown as Config;
  try {
    const composer = await readFile(new URL('./fixtures/claude-screens/composer-default.txt', import.meta.url));
    const keys = join(dir, 'keys');
    const fake = join(dir, 'fake.mjs');
    // The layout Claude draws (2.1.341): a title, the two accounts, three choices with "Exit" selected; then a confirm
    // screen with "Go Back" selected.
    await writeFile(fake, `import { appendFileSync } from 'node:fs';
const rule = '▔'.repeat(60);
const owner = ['Exit Claude Code', 'Change login', 'Copy to ops@example.com and continue'];
const confirm = ['Continue', 'Go Back'];
let screen = 'owner', at = 0;
const rows = (list, sel) => list.map((row, i) => (i === sel ? '  ❯ ' : '    ') + row).join('\\n');
function draw() {
  if (screen === 'composer') { process.stdout.write('\\x1b[2J\\x1b[H' + Buffer.from('${composer.toString('base64')}', 'base64')); return; }
  const body = screen === 'owner'
    ? ['', rule, '  This session belongs to another account', '', '  Started as    another account', '  Logged in as  ops@example.com', '', rows(owner, at), '', '  enter to confirm · esc to exit']
    : ['', rule, '  Copy this session to ops@example.com?', '  Continuing this conversation in a new account shares its history with that account.', '', rows(confirm, at), '', '  enter to confirm · esc to cancel'];
  process.stdout.write('\\x1b[2J\\x1b[H' + body.join('\\n'));
}
draw();
process.stdin.setRawMode(true); process.stdin.resume();
process.stdin.on('data', data => {
  appendFileSync('${keys}', data);
  const s = data.toString();
  const list = screen === 'owner' ? owner : confirm;
  if (/\\x1b[\\[O]B/.test(s)) at = Math.min(at + 1, list.length - 1);
  else if (/\\x1b[\\[O]A/.test(s)) at = Math.max(at - 1, 0);
  else if (s.includes('\\r')) {
    if (screen === 'owner' && at === 2) { screen = 'confirm'; at = 1; }
    else if (screen === 'confirm' && at === 0) screen = 'composer';
    else process.exit(3);
  }
  draw();
});`);
    await tmux(config, ['new-session', '-d', '-s', 'owner', '-x', '170', '-y', '46', '-c', dir, `exec node '${fake}'`]);
    const pane = (await panes(config)).find(item => item.session === 'owner');
    assert.ok(pane);
    const card = { agent: 'claude', agentState: 'idle' };
    const board = { config, pane: () => pane, card: () => card, refresh: async () => {} } as unknown as BoardService;
    assert.equal(await waitForSessionReady(board, 'owner', 'claude'), card);
    const pressed = (await readFile(keys, 'utf8')).replace(/\x1b[[O]B/g, 'D').replace(/\x1b[[O]A/g, 'U').replace(/\r/g, 'E');
    assert.equal(pressed, 'DDEUE', 'down to "Copy … and continue", confirm, up to "Continue", confirm: never Exit or Go Back');
  } finally {
    await tmux(config, ['kill-server']).catch(() => {});
    if (prior === undefined) delete process.env.FORJA_TMUX_SOCKET; else process.env.FORJA_TMUX_SOCKET = prior;
    await rm(dir, { recursive: true, force: true });
  }
});

test('the account choice is only walked on its own screen, toward copying, never to exit', async () => {
  const { ownerMoveKey } = await import('../src/claude-screen.js');
  const owner = (sel: number, copy = 'Copy to ops@example.com and continue') => ['  This session belongs to another account', '  Logged in as  ops@example.com',
    ...['Exit Claude Code', 'Change login', copy].map((row, i) => (i === sel ? '  ❯ ' : '    ') + row), '  enter to confirm · esc to exit'].join('\n');
  assert.deepEqual([0, 1, 2].map(sel => ownerMoveKey(owner(sel))), ['Down', 'Down', 'Enter']);
  assert.equal(ownerMoveKey(owner(0, 'Use another login')), null, 'no copy choice: nothing to walk toward');
  assert.equal(ownerMoveKey('❯ the customer wrote: This session belongs to another account\n● Noted.'), null, 'quoted text is no dialog');
  assert.equal(ownerMoveKey('  Copy this session to ops@example.com?\n    Continue\n  ❯ Go Back'), 'Up');
});

test('the stale-resume choice is answered with the lower-case hint of newer Claude versions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-claude-resume-lc-'));
  const prior = process.env.FORJA_TMUX_SOCKET;
  process.env.FORJA_TMUX_SOCKET = `forja-claude-resume-lc-${process.pid}`;
  const config = { agents: { claude: { process: 'claude' } } } as unknown as Config;
  try {
    const dialog = Buffer.from((await readFile(new URL('./fixtures/claude-screens/resume-from-summary.txt', import.meta.url), 'utf8')).replace('Enter to confirm \u00b7 Esc to cancel', 'enter to confirm \u00b7 esc to cancel'));
    assert.ok(dialog.toString().includes('enter to confirm'));
    const composer = await readFile(new URL('./fixtures/claude-screens/composer-default.txt', import.meta.url));
    const keys = join(dir, 'keys');
    const fake = join(dir, 'fake.mjs');
    await writeFile(fake, `import { appendFileSync } from 'node:fs';
process.stdout.write(Buffer.from('${dialog.toString('base64')}', 'base64'));
process.stdin.setRawMode(true); process.stdin.resume();
process.stdin.on('data', data => { appendFileSync('${keys}', data); if (data.includes(13)) process.stdout.write('\\x1b[2J\\x1b[H' + Buffer.from('${composer.toString('base64')}', 'base64')); });`);
    await tmux(config, ['new-session', '-d', '-s', 'resume-lc', '-x', '170', '-y', '46', '-c', dir, `exec node '${fake}'`]);
    const pane = (await panes(config)).find(item => item.session === 'resume-lc');
    assert.ok(pane);
    const card = { agent: 'claude', agentState: 'idle' };
    const board = { config, pane: () => pane, card: () => card, refresh: async () => {} } as unknown as BoardService;
    assert.equal(await waitForSessionReady(board, 'resume-lc', 'claude'), card);
    assert.equal(await readFile(keys, 'utf8'), '\r');
  } finally {
    await tmux(config, ['kill-server']).catch(() => {});
    if (prior === undefined) delete process.env.FORJA_TMUX_SOCKET; else process.env.FORJA_TMUX_SOCKET = prior;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a ready terminal start delivers through its created pane when a board pass drops the binding', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-start-delivery-'));
  const prior = process.env.FORJA_TMUX_SOCKET;
  const priorAuth = process.env.FORJA_ALLOW_NO_AUTH;
  process.env.FORJA_TMUX_SOCKET = `forja-start-delivery-${process.pid}`;
  process.env.FORJA_ALLOW_NO_AUTH = '1';
  try {
    const home = join(dir, '.claude');
    const fake = join(dir, 'fakeclaude');
    const received = join(dir, 'received.txt');
    await mkdir(home);
    await writeFile(fake, `#!${process.execPath}\n` + await readFile(new URL('./fixtures/fake-claude.mjs', import.meta.url), 'utf8'));
    await chmod(fake, 0o755);
    const config = validate({
      listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
      boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Archive'], groups: ['you', 'working', 'rest', 'archived'], default: true }],
      agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: `env FAKE_CLAUDE_LOG='${received}' '${fake}'`, readyPattern: '❯' } },
      sessionCwd: dir,
    });
    const store = new Store(join(dir, 'state.json')); await store.load();
    const board = new BoardService(config, store);
    board.pane = () => undefined;
    const card = await createSession(board, { name: 'binding-race', task: 'hello once', agent: 'claude', model: 'test' }, undefined, undefined, () => {});
    assert.equal(card.id, 'binding-race');
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !(await readFile(received, 'utf8').catch(() => '')).includes('hello once')) await new Promise(resolve => setTimeout(resolve, 20));
    assert.match(await readFile(received, 'utf8'), /hello once/);
    assert.deepEqual((await readFile(received, 'utf8')).split('\n').filter(line => line.startsWith('line:')), ['line:hello once']);
  } finally {
    await tmux({} as Config, ['kill-server']).catch(() => {});
    if (prior === undefined) delete process.env.FORJA_TMUX_SOCKET; else process.env.FORJA_TMUX_SOCKET = prior;
    if (priorAuth === undefined) delete process.env.FORJA_ALLOW_NO_AUTH; else process.env.FORJA_ALLOW_NO_AUTH = priorAuth;
    await rm(dir, { recursive: true, force: true });
  }
});
