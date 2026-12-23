import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { writeFault } from './write-fault.js';
import { createConnection, createServer } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startAgentSocket } from '../src/agent-socket.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BoardService } from '../src/cards.js';
import type { Config } from '../src/config.js';
import { forgeThreadRequest, findThreads } from '../src/forge-threads.js';
import { createHttp } from '../src/http.js';
import { Store } from '../src/store.js';
import { panes, tmux } from '../src/tmux.js';
import { protocolDir } from '../src/protocol/client.js';
import type { StoredCard } from '../src/types.js';

process.env.FORJA_TMUX_SOCKET = `test-thread-life-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const start = '2026-01-01T00:00:00.000Z';
const day = 86400000;
async function fixture(t: TestContext, fields: Partial<StoredCard> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'life-'));
  const config: Config = { agentSocket: join(dir, 'agent.sock'), listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, timezone: 'UTC',
    boards: [{ id: 'work', name: 'Work', groups: ['you', 'working', 'rest', 'archived'], columns: ['You', 'Working', 'Rest', 'Archive'], default: true }],
    agents: { claude: { label: 'Test', process: 'fixture', models: ['test'], homesGlob: dir, homeEnv: 'FIXTURE', launch: 'false', resume: 'false {id}' } } };
  let now = Date.parse(start);
  const store = new Store(join(dir, 'state.json'));
  const clock = () => new Date(now);
  const board = new BoardService(config, store, clock);
  t.after(async () => { await tmux(config, ['kill-server']).catch(() => {}); await rm(dir, { recursive: true, force: true }); });
  const file = join(dir, 'projects', 'sample', 'example.jsonl');
  await mkdir(join(dir, 'projects', 'sample'), { recursive: true });
  await writeFile(file, '{}');
  store.cards.sample = { id: 'sample', kind: 'session', board: 'work', name: 'Example', agent: 'claude', resumeId: 'example',
    resumeHome: dir, resumeCwd: dir, updatedAt: start, goneSince: start, transport: 'terminal', pinned: true,
    pending: [{ noteId: 'job', title: 'Build', at: start, by: 'owner' }], pendingBriefs: { job: 'private brief' },
    links: [{ title: 'Example', url: 'https://example.org', at: start }], work: 'Notes', ...fields };
  store.cards.other = { id: 'other', kind: 'session', updatedAt: start, pinned: true, goneSince: start };
  store.order['list:pinned'] = ['sample', 'other'];
  const protocol = protocolDir(store, 'sample');
  if (fields.transport === 'protocol') {
    await mkdir(protocol, { recursive: true });
    await writeFile(join(protocol, 'state.json'), JSON.stringify({ nativeId: 'example', stopped: true, state: 'gone' }));
  }
  await board.refresh();
  return { store, board, config, clock, file, protocol, advance: (ms: number) => now += ms };
}

for (const [label, fields] of Object.entries<Partial<StoredCard>>({
  idle: {}, archived: { closedAt: start }, asleep: { sleptAt: start }, protocol: { transport: 'protocol' },
})) test(`${label} delete, restart and restore keep work, identity and order without opening questions or a pane`, async t => {
  const { board, store, config, clock } = await fixture(t, fields);
  store.cards.sample.held = [{ id: 'unsent-1', text: 'Keep', state: 'not_sent', at: start }];
  store.questions.q = { id: 'q', cardId: 'sample', session: 'sample', text: 'Ready?', askedAt: start, via: 'board' };
  await board.refresh();
  if (fields.closedAt) await board.endCard('sample');
  await board.deleteCard('sample');
  await board.deleteCard('sample');
  assert.equal(board.card('sample'), undefined);
  assert.equal(board.conversationSource('sample'), null);
  assert.deepEqual(findThreads(board, 'sample'), []);
  assert.equal(board.publicState().inbox.length, 0);
  assert.equal(store.questions.q.closeReason, fields.closedAt ? 'closed' : 'deleted');
  const disk = new Store(store.path); await disk.load();
  const next = new BoardService(config, disk, clock);
  await next.refresh();
  assert.equal(next.card('sample'), undefined);
  assert.equal(next.availableName('sample'), 'sample-2');
  assert.equal(next.availableName('example'), 'example-2');
  assert.equal(disk.cards.sample.deletedAt, start);
  assert.deepEqual((await forgeThreadRequest(next, 'list', { deleted: true })).data, [
    { id: 'sample', name: 'Example', board: 'work', agent: 'claude', wasArchived: !!fields.closedAt,
      deletedAt: start, purgeAt: '2026-01-31T00:00:00.000Z', conversationKept: true },
  ]);
  await forgeThreadRequest(next, 'restore', { ref: 'Example' });
  const restored = await next.restoreCard('sample');
  assert.equal(restored.column, fields.closedAt ? 3 : 2);
  assert.equal(restored.asleep, true);
  assert.equal(restored.questionsOpen, 0);
  assert.equal(restored.heldCount, 1);
  assert.deepEqual(disk.cards.sample.held, store.cards.sample.held);
  assert.equal('held' in restored, false);
  assert.equal(restored.work, 'Notes');
  assert.deepEqual(restored.links, store.cards.sample.links);
  assert.deepEqual(restored.pending, store.cards.sample.pending);
  assert.deepEqual(disk.cards.sample.pendingBriefs, { job: 'private brief' });
  assert.ok(!JSON.stringify(restored).includes('private brief'));
  await next.refresh();
  assert.equal(next.card('sample')?.asleep, true);
  assert.deepEqual(next.state.lists?.pinned, fields.closedAt ? ['other'] : ['sample', 'other']);
  assert.deepEqual(await panes(config), []);
});

test('working protocol requires force and deleting its parent leaves a running child alone', async t => {
  const { board, store, config, protocol } = await fixture(t, { transport: 'protocol' });
  let stops = 0;
  const worker = createServer(socket => {
    socket.once('data', chunk => {
      const request = JSON.parse(chunk.toString());
      if (request.cmd === 'stop') stops++;
      const result = { nativeId: 'example', stopped: stops > 0, state: stops ? 'gone' : 'busy' };
      socket.end(JSON.stringify({ id: request.id, result }) + '\n');
    });
  });
  await new Promise<void>(resolve => worker.listen(join(protocol, 'control.sock'), resolve));
  t.after(() => worker.close());
  await tmux(config, ['new-session', '-d', '-s', 'child', 'sleep 60']);
  store.cards.child = { id: 'child', kind: 'session', startedBy: 'sample', updatedAt: start };
  await board.refresh();
  const pid = board.pane('child')!.pid;
  await assert.rejects(board.deleteCard('sample'), /working/);
  assert.equal(stops, 0);
  await board.deleteCard('sample', true);
  assert.equal(stops, 1);
  await board.refresh();
  assert.equal(board.pane('child')?.pid, pid);
  assert.equal(board.card('child')?.startedBy, 'sample');
  assert.equal((await board.restoreCard('sample')).turn, 'rest');
});

test('expiry removes only the retained protocol directory and record at 30 days', async t => {
  const { board, store, file, protocol, advance } = await fixture(t, { transport: 'protocol' });
  await board.deleteCard('sample');
  advance(30 * day - 1); await board.refresh();
  assert.ok((await stat(protocol)).isDirectory());
  assert.equal((await board.deletedCards()).length, 1);
  advance(1); await board.refresh();
  assert.equal(store.cards.sample, undefined);
  await assert.rejects(stat(protocol), { code: 'ENOENT' });
  assert.equal(await readFile(file, 'utf8'), '{}');
  await assert.rejects(board.restoreCard('sample'), /not found/);
});

for (const action of ['pin', 'rename', 'unread', 'seen', 'archive', 'delete', 'restore', 'place', 'order']) {
  test(`${action} finishes during a suspended refresh and survives its publication`, async t => {
    const { board } = await fixture(t);
    if (action === 'restore') await board.deleteCard('sample');
    if (action === 'seen') await board.unread('sample');
    const original = (board as any).harnessFacts.bind(board);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => release = resolve);
    const ready = new Promise<void>(resolve => entered = resolve);
    (board as any).harnessFacts = async (...args: unknown[]) => { entered(); await gate; return original(...args); };
    const pass = board.refresh();
    await ready;
    const run = () => {
      switch (action) {
        case 'pin': return board.patch('sample', { pinned: false });
        case 'rename': return board.patch('sample', { name: 'Renamed' });
        case 'unread': return board.unread('sample');
        case 'seen': return board.seen('sample');
        case 'archive': return board.endCard('sample');
        case 'delete': return board.deleteCard('sample');
        case 'restore': return board.restoreCard('sample');
        case 'place': return board.placeInList('sample', { position: 'bottom' });
        default: return board.order('sample', 'other');
      }
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([run(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('waited for refresh')), 1000); })]);
    } finally { clearTimeout(timer); release(); await pass; }
    const check = () => {
      const card = board.card('sample');
      switch (action) {
        case 'pin': assert.equal(card?.pinned, false); break;
        case 'rename': assert.equal(card?.name, 'Renamed'); break;
        case 'unread':
          assert.equal(card?.dot, true); assert.equal(board.state.inbox.length, 0); assert.equal(card.turn, 'rest');
          assert.equal(card.markedUnread, true); break;
        case 'seen': assert.equal(card?.dot, false); assert.equal(card?.markedUnread, undefined); break;
        case 'archive': assert.equal(card?.column, 3); break;
        case 'delete': assert.equal(card, undefined); break;
        case 'restore': assert.equal(card?.asleep, true); break;
        case 'place': assert.deepEqual(board.state.lists?.pinned, ['other', 'sample']); break;
        case 'order': assert.equal(board.state.cards[0].id, 'sample'); break;
      }
    };
    check();
    await board.refresh();
    check();
    if (action === 'unread') {
      await board.seen('sample'); await board.refresh();
      assert.equal(board.card('sample')?.dot, false);
      assert.equal(board.card('sample')?.markedUnread, undefined);
    }
  });
}

test('a silent manual dot gives way to a new result until seen', async t => {
  const { board, advance } = await fixture(t);
  const unread = await board.unread('sample');
  assert.equal(unread.markedUnread, true);
  assert.equal(unread.dot, true);
  assert.equal(board.state.inbox.length, 0);
  advance(1000);
  await board.deliver('sample', 'Ready');
  await board.refresh();
  assert.equal(board.card('sample')?.markedUnread, undefined);
  assert.equal(board.card('sample')?.dot, true);
  assert.equal(board.state.inbox[0]?.why, 'finished');
  await board.seen('sample');
  assert.equal(board.card('sample')?.dot, false);
});

test('finishing a protocol turn replaces a manual dot even if the answer text repeats', async t => {
  const { board, protocol } = await fixture(t, { transport: 'protocol' });
  const status = (state: string) => writeFile(join(protocol, 'state.json'), JSON.stringify({ nativeId: 'example', lastSaid: 'Done', state }));
  await status('idle');
  await board.refresh();
  await board.unread('sample');
  await status('busy');
  await board.refresh();
  assert.equal(board.card('sample')?.markedUnread, true);
  await status('idle');
  await board.refresh();
  await board.refresh();
  assert.equal(board.card('sample')?.markedUnread, undefined);
  assert.equal(board.card('sample')?.dot, true);
  await board.seen('sample');
  assert.equal(board.card('sample')?.dot, false);
});

test('HTTP refuses missing conversations before spawn and exposes delete, restore and unread', async t => {
  const { board, config, file } = await fixture(t, { closedAt: start });
  const http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  const base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}/api/`;
  const post = (action: string, method = 'POST') => fetch(base + 'cards/sample' + action, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(method === 'DELETE' ? { force: true } : { text: 'test' }),
  });
  assert.equal(board.card('sample')?.conversationKept, true);
  await rm(file);
  for (const action of ['reopen', 'wake', 'message', 'send']) {
    const response = await post('/' + action);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'conversation gone' });
    assert.deepEqual(await panes(config), []);
  }
  await board.refresh();
  assert.equal(board.card('sample')?.canWake, false);
  assert.equal(board.card('sample')?.conversationKept, false);
  for (const action of ['reopen', 'wake', 'message', 'send']) {
    const response = await post('/' + action);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'conversation gone' });
  }
  assert.deepEqual(await panes(config), []);
  assert.equal((await post('', 'DELETE')).status, 204);
  assert.equal((await post('', 'DELETE')).status, 204);
  assert.equal((await (await fetch(base + 'deleted')).json()).items[0].conversationKept, false);
  assert.equal((await post('/restore')).status, 200);
  assert.equal((await post('/restore')).status, 200);
  assert.equal((await post('/unread')).status, 200);
  assert.equal((await post('/seen')).status, 200);
  assert.equal((await fetch(base + 'cards/unknown/restore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404);
});

test('live terminal identity and measured work guard deletion, force stops it and restore stays asleep', async t => {
  const { board, store, config } = await fixture(t);
  const dir = store.cards.sample.resumeHome!;
  const script = join(dir, 'fixture');
  await writeFile(script, '#!/bin/sh\necho RUNNING\nwhile read line; do [ "$line" = /exit ] && exit 0; done\n', { mode: 0o700 });
  config.agents.fixture = { ...config.agents.claude, workingPattern: 'RUNNING', launch: script, process: 'fixture' };
  delete config.agents.claude;
  await tmux(config, ['new-session', '-d', '-s', 'sample', '-c', dir, `exec '${script}'`]);
  await board.refresh();
  const card = board.card('sample')!;
  const identity = { sessionId: card.sessionId!, sessionCreated: card.sessionCreated! };
  assert.equal(card.workActive, true);
  await assert.rejects(board.deleteCard('sample', true, { ...identity, sessionId: 'stale' }), /stale session/);
  await assert.rejects(board.deleteCard('sample', false, identity), /working/);
  await board.deleteCard('sample', true, identity);
  assert.deepEqual(await panes(config), []);
  const restored = await board.restoreCard('sample');
  assert.equal(restored.asleep, true);
  assert.equal(restored.workActive, false);
  assert.deepEqual(await panes(config), []);
});

test('CLI delete announces recovery, lists only on request, and restores by name', async t => {
  const { board, config, store } = await fixture(t);
  config.agentSocket = join(store.cards.sample.resumeHome!, 'agent.sock');
  const socket = await startAgentSocket(board);
  t.after(() => new Promise<void>(resolve => socket.close(() => resolve())));
  const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, [join(import.meta.dirname, '../../cli/forge'), 'thread', ...args],
    { env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, TMUX: '', TMUX_PANE: '' } })).stdout;
  assert.match(await cli('delete', 'sample', '--yes'), /30 days/);
  assert.doesNotMatch(await cli('list'), /sample/);
  assert.equal(JSON.parse(await cli('list', '--deleted', '--json'))[0].id, 'sample');
  assert.equal(JSON.parse(await cli('restore', 'Example', '--json')).asleep, true);
  assert.deepEqual(JSON.parse(await cli('list', '--deleted', '--json')), []);
});

test('Codex rollout presence and disappearance are checked independently of unknown accounts', async t => {
  const id = '10000000-0000-4000-8000-000000000001';
  const { board, store } = await fixture(t, { agent: 'codex', resumeId: id });
  assert.equal(board.card('sample')?.conversationKept, true);
  const dir = join(store.cards.sample.resumeHome!, 'sessions', '2026', '01', '01');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `rollout-example-${id}.jsonl`);
  await writeFile(path, '{}');
  await board.refresh();
  assert.equal(board.card('sample')?.conversationKept, true);
  await rm(path);
  await assert.rejects(board.wake('sample'), /conversation gone/);
  await board.refresh();
  assert.equal(board.card('sample')?.conversationKept, false);
});

test('concurrent deletes and restores converge on one copy and reserve occupied suffixes', async t => {
  const { board, store } = await fixture(t);
  await Promise.all([board.deleteCard('sample'), board.deleteCard('sample', true)]);
  assert.equal((await board.deletedCards()).length, 1);
  store.cards['sample-2'] = { id: 'sample-2', kind: 'session', updatedAt: start };
  assert.equal(board.availableName('sample'), 'sample-3');
  assert.equal((await board.patch('other', { name: 'Example' })).name, 'Example 2');
  await Promise.all([board.restoreCard('sample'), board.restoreCard('sample')]);
  assert.equal(board.state.cards.filter(card => card.id === 'sample').length, 1);
  assert.equal((await board.deletedCards()).length, 0);
});

test('a different placement preserves the invisible slot and an old write cannot resurface it', async t => {
  const { board, store } = await fixture(t);
  const old = store.cards.sample;
  await board.deleteCard('sample');
  await board.placeInList('other', { position: 'bottom' });
  assert.deepEqual(board.state.lists?.pinned, ['other']);
  await assert.rejects(async () => store.set(old), /card not found/);
  await board.restoreCard('sample');
  assert.deepEqual(board.state.lists?.pinned, ['sample', 'other']);
});

test('the primary lists and restores a remote deletion after it has left the board', async t => {
  const { board, store, config } = await fixture(t);
  const remoteStore = new Store(join(store.cards.sample.resumeHome!, 'remote.json'));
  remoteStore.cards.away = { id: 'away', kind: 'session', board: 'work', updatedAt: start, goneSince: start };
  const remote = new BoardService({ ...config }, remoteStore);
  await remote.refresh();
  await remote.deleteCard('away');
  const service = createHttp(remote);
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const primary = createHttp(board);
  t.after(() => primary.close());
  config.hosts = [{ id: 'remote', label: 'Remote', url: `http://127.0.0.1:${(service.address() as import('node:net').AddressInfo).port}`, tokenFile: '' }];
  board.hosts!.token = async () => 'fixture';
  assert.deepEqual((await board.deletedCards()).map(item => item.id), ['away']);
  assert.equal(board.availableName('away'), 'away-2');
  const restored = await board.restoreCard('away');
  assert.equal(restored.host, 'remote');
  assert.equal(remote.card('away')?.asleep, true);
  assert.deepEqual(await board.deletedCards(), []);
});

test('customer wake delegates even with a missing conversation', async t => {
  const { config, board, store, file } = await fixture(t, { sleptAt: start });
  const dir = store.cards.sample.resumeHome!;
  await rm(file);
  config.boards[0].customers = true;
  const hook = join(dir, 'wake');
  await writeFile(hook, `#!/bin/sh\necho "$1" > '${dir}/called'\ntmux -L "$FORJA_TMUX_SOCKET" new-session -d -s "$1" 'sleep 60'\n`, { mode: 0o700 });
  config.hooks = { wakeCustomer: hook };
  await board.refresh();
  assert.equal(board.card('sample')?.canWake, true);
  assert.equal(board.card('sample')?.conversationKept, true);
  await board.wake('sample');
  assert.equal((await readFile(join(dir, 'called'), 'utf8')).trim(), 'sample');
  await board.refresh();
});

test('protocol inventory follows launch agent and home over a stale saved binding', async t => {
  const { board, store, protocol } = await fixture(t, { transport: 'protocol', agent: 'codex' });
  const home = join(protocol, 'account');
  await mkdir(join(home, 'projects', 'test'), { recursive: true });
  await writeFile(join(protocol, 'launch.json'), JSON.stringify({ kind: 'claude', home }));
  await board.refresh();
  assert.equal(board.card('sample')?.conversationKept, false);
  assert.equal(store.cards.sample.resumeHome, home);
  await writeFile(join(home, 'projects', 'test', 'example.jsonl'), '{}');
  await board.refresh();
  assert.equal(board.card('sample')?.conversationKept, true);
});

test('reused name stays visible and separate through CLI restore and rename', async t => {
  const { board, store, config } = await fixture(t);
  config.agentSocket = join(store.cards.sample.resumeHome!, 'agent.sock');
  const socket = await startAgentSocket(board);
  t.after(() => new Promise<void>(resolve => socket.close(() => resolve())));
  await board.deleteCard('sample');
  await tmux(config, ['new-session', '-d', '-s', 'sample', 'sleep 60']);
  const pane = (await panes(config))[0];
  const cli = (inside: boolean, ...args: string[]) => promisify(execFile)(process.execPath, [join(import.meta.dirname, '../../cli/forge'), ...args],
    { env: { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, TMUX: inside ? `private,1,${pane.sessionId.slice(1)}` : '', TMUX_PANE: inside ? pane.id : '' } });
  await board.refresh();
  assert.deepEqual(board.state.others, [{ session: 'sample' }]);
  assert.equal(board.card('sample'), undefined);
  const update = () => cli(true, 'card', 'note', '--work', 'Wrong thread');
  await assert.rejects(update(), /reserved.*rename/i);
  const result = await cli(false, 'thread', 'restore', 'sample');
  assert.match(result.stdout, /session.*running.*rename/i);
  await board.refresh();
  assert.deepEqual(board.state.others, [{ session: 'sample' }]);
  assert.equal(board.pane('sample'), undefined);
  assert.equal(board.card('sample')?.canWake, false);
  assert.equal(board.card('sample')?.canMessage, false);
  await assert.rejects(board.wake('sample'), /session running.*rename/);
  await assert.rejects(update(), /reserved.*rename/i);
  assert.equal(board.card('sample')?.work, 'Notes');
  assert.equal((await panes(config))[0].pid, pane.pid);
  await tmux(config, ['rename-session', '-t', 'sample', 'separate']);
  await board.refresh();
  assert.equal(board.card('sample')?.canWake, true);
  assert.equal(board.card('sample')?.work, 'Notes');
});

test('seen while reading a working pane survives the same refresh', async t => {
  const { board, store, config } = await fixture(t);
  await tmux(config, ['new-session', '-d', '-s', 'sample', 'sleep 60']);
  await board.refresh();
  await board.unread('sample');
  board.card('sample')!.turn = 'working';
  let entered = false;
  (board as any).readScreen = async () => {
    entered = true;
    await board.seen('sample');
    return { working: true, captured: true };
  };
  store.cards.sample.lastSeenAt = undefined;
  await board.refresh();
  assert.ok(entered);
  assert.equal(store.cards.sample.unreadReason, undefined);
  assert.equal(board.card('sample')?.dot, false);
});

test('terminal inventory uses the agent owning the resume home', async t => {
  const { board, store, config, file } = await fixture(t);
  const id = '10000000-0000-4000-8000-000000000001';
  const home = store.cards.sample.resumeHome!;
  await mkdir(join(home, 'sessions'));
  await writeFile(join(home, 'projects', 'sample', id + '.jsonl'), '{}');
  config.agents.codex = { ...config.agents.claude, homesGlob: join(home, 'other') };
  store.cards.sample = { ...store.cards.sample, resumeId: id, agent: 'codex' };
  await board.refresh();
  assert.equal(board.card('sample')?.conversationKept, true);
  await rm(file);
  await rm(join(home, 'projects', 'sample', id + '.jsonl'));
  await board.refresh();
  assert.equal(board.card('sample')?.conversationKept, false);
});

test('customer messages use the delivery hook even with a missing conversation', async t => {
  const { config, board, store, file } = await fixture(t, { sleptAt: start });
  const dir = store.cards.sample.resumeHome!;
  await rm(file);
  config.boards[0].customers = true;
  const hook = join(dir, 'message');
  await writeFile(hook, `#!/bin/sh\necho "$1 $2" >> '${dir}/delivered'\n`, { mode: 0o700 });
  config.hooks = { messageSession: hook };
  await board.refresh();
  await board.message('sample', 'hello');
  assert.match(await readFile(join(dir, 'delivered'), 'utf8'), /^sample .*hello\n$/);
});

test('pane inventory rechecks a tmux shutdown race before deciding a name is free', async t => {
  const { config, store } = await fixture(t);
  const dir = store.cards.sample.resumeHome!;
  await tmux(config, ['new-session', '-d', '-s', 'sample', 'sleep 60']);
  const path = process.env.PATH;
  await writeFile(join(dir, 'tmux'), `#!/bin/sh
if [ ! -e '${dir}/attempt' ]; then
  touch '${dir}/attempt'
  echo 'server exited unexpectedly' >&2
  exit 1
fi
PATH='${path}' exec tmux "$@"
`, { mode: 0o700 });
  process.env.PATH = dir + ':' + path;
  try { assert.equal((await panes(config))[0].session, 'sample'); }
  finally { process.env.PATH = path; }
});

test('restart between restored tmux creation and card save adopts only the marked session', async t => {
  const { config, board, store, clock } = await fixture(t);
  config.agents.claude.resume = 'sleep 60';
  await board.deleteCard('sample');
  await board.restoreCard('sample');
  const save = store.save.bind(store);
  store.save = async () => {
    if ((await panes(config)).some(p => p.session === 'sample')) throw new Error('simulated restart');
    await save();
  };
  await assert.rejects(board.wake('sample'), /simulated restart/);
  const disk = new Store(store.path); await disk.load();
  const next = new BoardService(config, disk, clock);
  await next.refresh();
  const pane = (await panes(config))[0];
  assert.equal(next.pane('sample')?.pid, pane.pid);
  assert.equal(next.card('sample')?.work, 'Notes');
  assert.equal(next.reservedSession('sample'), false);
  assert.deepEqual(next.state.others, []);
  const again = new Store(store.path); await again.load();
  assert.equal(again.cards.sample.sessionId, pane.sessionId);
  assert.equal(again.cards.sample.restoredAt, undefined);
});

test('a different wake marker cannot claim an interrupted restoration', async t => {
  const { config, board, store, clock } = await fixture(t);
  await board.deleteCard('sample');
  await board.restoreCard('sample');
  store.restoredWakes.sample = { token: 'expected', home: store.cards.sample.resumeHome! };
  await store.save();
  await tmux(config, ['new-session', '-d', '-e', 'FORGE_WAKE_TOKEN=another', '-s', 'sample', 'sleep 60']);
  const disk = new Store(store.path); await disk.load();
  const next = new BoardService(config, disk, clock);
  await next.refresh();
  assert.equal(next.pane('sample'), undefined);
  assert.deepEqual(next.state.others, [{ session: 'sample' }]);
  await assert.rejects(next.wake('sample'), /session running.*rename/);
  assert.equal(next.card('sample')?.work, 'Notes');
});

test('failed save leaves the board and the next unrelated write intact', async t => {
  const { store, board } = await fixture(t, { sleptAt: start });
  store.questions.q = { id: 'q', cardId: 'sample', session: 'sample', text: 'Ready?', askedAt: start, via: 'board' };
  const note = await board.note('Keep', '', 'work');
  const fault = writeFault(t, store);
  const fail = async (action: () => Promise<unknown>) => {
    const before = structuredClone(board.publicState());
    const row = store.cards.sample, question = store.questions.q;
    const saved = JSON.parse(await readFile(store.path, 'utf8'));
    let frame;
    const unsubscribe = board.subscribe(state => { frame = state; });
    fault.fail();
    await assert.rejects(action(), { code: 'EISDIR' });
    unsubscribe();
    assert.deepEqual(board.publicState(), before);
    assert.deepEqual(frame, before);
    assert.equal(store.cards.sample, row);
    assert.equal(store.questions.q, question);
    await board.patch('other', { name: board.card('other')!.name === 'One' ? 'Two' : 'One' });
    const disk = JSON.parse(await readFile(store.path, 'utf8'));
    assert.notEqual(disk.cards.other.name, saved.cards.other.name);
    Object.assign(saved.cards.other, { name: disk.cards.other.name, nameSource: 'owner', updatedAt: disk.cards.other.updatedAt });
    assert.deepEqual(disk, saved);
  };
  await fail(() => board.deleteCard('sample'));
  await fail(() => board.endCard('sample'));
  await fail(() => board.patch('sample', { pinned: false, name: 'New' }));
  await fail(() => board.unread('sample'));
  await fail(() => board.placeInList('sample', { list: 'work' }));
  await fail(() => board.order('sample', null));
  await fail(() => board.setListMode('work', 'manual'));
  await fail(() => board.placeInbox({ id: 'c:sample', position: 'top' }));
  await fail(() => board.note('Another', '', 'work'));
  await fail(() => board.patch(note.id, { work: 'Changed' }));
  await fail(() => board.closeNote(note.id, 'Done'));
  await fail(() => board.removeNote(note.id));
  await board.deleteCard('sample');
  await fail(() => board.restoreCard('sample'));
});

test('failed save cannot leak into a queued write or erase a different field', async t => {
  const { store, board } = await fixture(t);
  const row = store.cards.sample;
  const fault = writeFault(t, store);
  fault.fail();
  const failed = board.patch('sample', { name: 'Discard' });
  const queued = store.save().then(() => readFile(store.path, 'utf8'));
  const pin = board.patch('sample', { pinned: false });
  await assert.rejects(failed, { code: 'EISDIR' });
  const [snapshot] = await Promise.all([queued, pin]);
  assert.equal(JSON.parse(snapshot).cards.sample.name, 'Example');
  assert.equal(store.cards.sample, row);
  const disk = new Store(store.path); await disk.load();
  for (const card of [disk.cards.sample, row, board.card('sample')!]) {
    assert.equal(card.name, 'Example');
    assert.equal(card.pinned, false);
  }
  assert.deepEqual(disk.order['list:pinned'], ['other']);
});

test('failed save on HTTP delete returns 503 and keeps the thread visible after a pin', async t => {
  const { board, store } = await fixture(t, { sleptAt: start });
  const http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  const base = 'http://127.0.0.1:' + (http.address() as import('node:net').AddressInfo).port;
  const fault = writeFault(t, store);
  fault.fail(Infinity);
  const response = await fetch(base + '/api/cards/sample', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 503);
  assert.ok(fault.failures() > 0);
  assert.ok(board.publicState().cards.some(card => card.id === 'sample'));
  fault.reset();
  await board.patch('other', { pinned: false });
  const disk = new Store(store.path); await disk.load();
  assert.equal(disk.cards.sample.deletedAt, undefined);
  assert.equal(disk.cards.other.pinned, false);
});

test('write failure after stopping a live session keeps the closure and tombstone', async t => {
  const { board, store, config } = await fixture(t);
  const dir = store.cards.sample.resumeHome!;
  const script = join(dir, 'fixture');
  await writeFile(script, '#!/bin/sh\nwhile read line; do [ "$line" = /exit ] && exit 0; done\n', { mode: 0o700 });
  config.agents.fixture = { ...config.agents.claude, launch: script, process: 'fixture' };
  delete config.agents.claude;
  await tmux(config, ['new-session', '-d', '-s', 'sample', '-c', dir, `exec '${script}'`]);
  await board.refresh();
  const card = board.card('sample')!;
  const fault = writeFault(t, store);
  fault.fail(Infinity);
  await assert.rejects(board.endCard('sample', true, { sessionId: card.sessionId!, sessionCreated: card.sessionCreated! }), { code: 'EISDIR' });
  assert.deepEqual(await panes(config), []);
  assert.equal(board.card('sample')?.closedAt, start);
  assert.equal(store.tombstones.sample.sessionId, card.sessionId);
  fault.reset();
  await board.patch('other', { pinned: false });
  const disk = new Store(store.path); await disk.load();
  assert.equal(disk.cards.sample.closedAt, start);
  assert.deepEqual(disk.tombstones.sample, store.tombstones.sample);
});

test('the first refresh after exit keeps the last screen while updating the same row', async t => {
  const { board, store, config, clock } = await fixture(t);
  const row = store.cards.sample;
  delete row.goneSince;
  const screen = { text: 'Finished', at: start };
  board['screens'].set('sample', screen);
  await board.refresh();
  assert.equal(store.cards.sample, row);
  assert.equal(row.goneSince, start);
  const next = new BoardService(config, store, clock);
  await next.refresh();
  const end = Date.now() + 2000;
  while (!(await next.screen('sample')).text && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await next.screen('sample'), screen);
});

for (const action of ['automation', 'ask', 'page ask', 'close']) test(`failed ${action} cannot land in a later save`, async t => {
  const { board, store, config } = await fixture(t);
  config.boards.push({ id: 'jobs', name: 'Jobs', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true });
  const dir = join(store.path, '..');
  const page = join(dir, 'example.html');
  await writeFile(page, '<p>Example</p>');
  const previous = await board.ask('sample', 'Keep this question?');
  const row = store.questions[previous.id];
  const before = structuredClone(row);
  const input = { name: 'Inspect', schedule: { kind: 'manual' }, agent: 'claude', model: 'test', instructions: 'Inspect' };
  const fault = writeFault(t, store);
  const http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (http.address() as import('node:net').AddressInfo).port;
  try {
    fault.fail(Infinity);
    if (action.endsWith('ask')) {
      await assert.rejects(board.ask('sample', 'Discard?', undefined, undefined, action === 'page ask' ? page : undefined), { code: 'EISDIR' });
    } else {
      const path = action === 'automation' ? '/api/automations' : '/api/questions/' + previous.id + '/dismiss';
      const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
      assert.equal(response.status, 503);
    }
    assert.ok(fault.failures() > 0);
  } finally {
    fault.reset();
    await new Promise<void>(resolve => http.close(() => resolve()));
  }
  await board.patch('other', { pinned: false });
  const disk = new Store(store.path); await disk.load();
  assert.equal(disk.cards.other.pinned, false);
  assert.equal(store.questions[previous.id], row);
  for (const saved of [disk, store]) {
    assert.deepEqual(Object.keys(saved.automations), []);
    assert.deepEqual(Object.keys(saved.automationRuns), []);
    assert.deepEqual(Object.keys(saved.questions), [previous.id]);
    assert.deepEqual(JSON.parse(JSON.stringify(saved.questions[previous.id])), JSON.parse(JSON.stringify(before)));
  }
  assert.deepEqual(board.card('sample')?.questions.map(q => q.id), [previous.id]);
  if (action === 'page ask') assert.deepEqual(await readdir(join(dir, 'pages')), []);
  if (action === 'automation') assert.equal((await board.automations.create(input)).id, 'inspect');
});

for (const by of ['session', 'owner', 'archive'] as const) test('answer during close by ' + by + ' is refused even when the close write fails', async t => {
  const { board, store } = await fixture(t);
  const { id } = await board.ask('sample', 'Continue?', undefined, undefined, undefined, undefined, { silent: true });
  const fault = writeFault(t, store), write = fs.writeFile;
  let writing: (() => void) | undefined, release!: () => void;
  fs.writeFile = async (path, data, options) => {
    if (writing && String(path).startsWith(store.path + '.')) { writing(); writing = undefined; await new Promise<void>(resolve => release = resolve); }
    return write(path, data, options);
  };
  syncBuiltinESMExports();
  for (const fail of [true, false]) {
    const started = new Promise<void>(resolve => writing = resolve);
    if (fail) fault.fail();
    const closing = by === 'archive' ? board.endCard('sample') : board.closeQuestion(id, 'done', by);
    await started;
    const answer = assert.rejects(board.answerQuestion(id, 'Continue'), /question already answered/);
    release();
    if (fail) await assert.rejects(closing, { code: 'EISDIR' });
    else await closing;
    await answer;
    assert.equal(!!store.questions[id].closedAt, !fail);
    assert.equal(store.questions[id].pendingAnswer, undefined);
  }
});

test('restore, delete, restore in one tick leaves one visible copy on disk', async t => {
  const { board, store } = await fixture(t);
  await board.deleteCard('sample');
  await Promise.all([board.restoreCard('sample'), board.deleteCard('sample'), board.restoreCard('sample')]);
  const disk = new Store(store.path); await disk.load();
  assert.equal(disk.cards.sample.deletedAt, undefined);
  assert.equal(board.publicState().cards.filter(card => card.id === 'sample').length, 1);
});

test('restore, delete, restore during the first write preserves all three transitions', async t => {
  const { board, store } = await fixture(t);
  await board.deleteCard('sample');
  const write = fs.writeFile;
  let writing!: () => void;
  const started = new Promise<void>(resolve => writing = resolve);
  const changes: boolean[] = [];
  fs.writeFile = async (path, data, options) => {
    if (String(path).startsWith(store.path + '.')) {
      changes.push(!!JSON.parse(String(data)).cards.sample.deletedAt);
      writing();
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    return write(path, data, options);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.writeFile = write; syncBuiltinESMExports(); });
  const first = board.restoreCard('sample');
  await started;
  const second = board.deleteCard('sample');
  await new Promise(resolve => setTimeout(resolve, 5));
  await Promise.all([first, second, board.restoreCard('sample')]);
  const disk = new Store(store.path); await disk.load();
  assert.equal(disk.cards.sample.deletedAt, undefined);
  assert.deepEqual(changes, [false, true, false]);
  assert.ok(board.card('sample'));
});

test('a stalled removal probe does not hold a rename, note, unread or order', { timeout: 5000 }, async t => {
  const { board } = await fixture(t);
  let release!: () => void;
  const stalled = new Promise<void>(resolve => release = resolve);
  board['stopSession'] = () => stalled;
  const ending = board.endCard('sample');
  const timeout = setTimeout(release, 3000);
  try {
    await board.patch('sample', { name: 'Renamed' });
    await board.patch('sample', { work: 'Next task' });
    await board.unread('sample');
    await board.order('sample', null);
    await board.placeInList('sample', { position: 'top' });
    assert.equal(board.card('sample')?.name, 'Renamed');
    assert.ok(!board.card('sample')?.closedAt);
  } finally { clearTimeout(timeout); release(); await ending; }
});

test('agent socket acknowledges a saved ask if subsequent state writes fail', async t => {
  const { board, store, config } = await fixture(t);
  const server = await startAgentSocket(board);
  t.after(() => server.close());
  const write = fs.writeFile;
  let writes = 0, notices = 0;
  board['notifyQuestion'] = async () => { notices++; };
  fs.writeFile = async (path, data, options) => write(String(path).startsWith(store.path + '.') && ++writes > 1 ? join(store.path, '..') : path, data, options);
  syncBuiltinESMExports();
  t.after(() => { fs.writeFile = write; syncBuiltinESMExports(); });
  const reply = await new Promise<string>((resolve, reject) => {
    const socket = createConnection(config.agentSocket!);
    let response = '';
    socket.on('error', reject).on('data', chunk => response += chunk).on('end', () => resolve(response));
    socket.write(JSON.stringify({ cmd: 'ask', session: 'sample', args: { text: 'Proceed?' } }) + '\n');
  });
  const disk = new Store(store.path); await disk.load();
  assert.deepEqual(JSON.parse(reply), { ok: true, questionId: Object.keys(disk.questions)[0] });
  assert.equal(Object.keys(disk.questions).length, 1);
  assert.ok(writes > 1);
  assert.equal(notices, 1);
});

async function localApi(t: TestContext, board: BoardService) {
  const http = createHttp(board);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  return 'http://127.0.0.1:' + (http.address() as import('node:net').AddressInfo).port + '/api/';
}

test('HTTP edits wait for a pending restore on the same thread', async t => {
  const { board, store } = await fixture(t, { deletedAt: start, pinned: false });
  const base = await localApi(t, board) + 'cards/sample';
  const write = fs.writeFile;
  let entered!: () => void, release!: () => void;
  const writing = new Promise<void>(resolve => entered = resolve);
  const gate = new Promise<void>(resolve => release = resolve);
  fs.writeFile = async (path, data, options) => {
    if (String(path).startsWith(store.path + '.')) { entered(); await gate; }
    return write(path, data, options);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.writeFile = write; syncBuiltinESMExports(); });
  const headers = { 'content-type': 'application/json' };
  const restore = fetch(base + '/restore', { method: 'POST', headers, body: '{}' });
  await writing;
  const pin = fetch(base, { method: 'PATCH', headers, body: '{"pinned":true}' });
  const unread = fetch(base + '/unread', { method: 'POST', headers, body: '{}' });
  await Promise.race([pin, unread, new Promise(resolve => setTimeout(resolve, 150))]);
  release();
  assert.deepEqual((await Promise.all([restore, pin, unread])).map(r => r.status), [200, 200, 200]);
  const disk = new Store(store.path); await disk.load();
  assert.equal(disk.cards.sample.pinned, true);
  assert.equal(disk.cards.sample.unreadReason, 'manual');
});

for (const action of ['undo', 'reopen']) test('failed question edit stays failed after another save: ' + action, async t => {
  const { board, store } = await fixture(t);
  const q = store.questions.q = { id: 'q', cardId: 'sample', session: 'sample', text: 'Ready?', askedAt: start, via: 'board',
    ...action === 'undo' ? { pendingAnswer: { text: 'Wait', at: start, uncertain: true, via: 'board' } }
      : { closedAt: start, closedBy: 'session' as const, closeReason: 'Done' } };
  await board.refresh();
  const expected = structuredClone(q);
  const base = await localApi(t, board);
  const fault = writeFault(t, store);
  fault.fail(Infinity);
  const response = await fetch(base + 'questions/q/' + action, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 503);
  fault.reset();
  await board.patch('other', { pinned: false });
  const disk = new Store(store.path); await disk.load();
  assert.deepEqual(disk.questions.q, expected);
  assert.equal(store.questions.q, q);
  assert.deepEqual(q, expected);
});

for (const action of ['options', 'facts', 'draft', 'answer']) test('failed question fields stay out of the next save: ' + action, async t => {
  const { board, store } = await fixture(t);
  store.questions.q = { id: 'q', cardId: 'sample', session: 'sample', text: 'Ready?', askedAt: start, via: 'board', storedPage: true, pageId: 'sample' };
  store.walkPages.sample = { id: 'sample', erpId: 'sample', copiedAt: start, savedAnswers: 'old' };
  const expected = structuredClone(store.questions.q);
  const fault = writeFault(t, store);
  fault.fail(Infinity);
  await assert.rejects(action === 'options' ? board.setQuestionOptions('q', { options: [{ label: 'First' }, { label: 'Second' }] }, 'owner')
    : action === 'facts' ? board.setQuestionFacts('q', { impact: 'money' }, 'owner')
    : action === 'draft' ? board.draftPage('q', 'new') : board.answerQuestion('q', 'new', undefined, 'page'), { code: 'EISDIR' });
  fault.reset();
  await store.save();
  const disk = new Store(store.path); await disk.load();
  assert.deepEqual(disk.questions.q, expected);
  assert.equal(disk.walkPages.sample.savedAnswers, 'old');
});

for (const action of ['delete', 'end']) test('HTTP live stop reports unsaved removal and keeps it for the next save: ' + action, async t => {
  const { board, store, config } = await fixture(t);
  const dir = store.cards.sample.resumeHome!;
  const script = join(dir, 'fixture');
  await writeFile(script, '#!/bin/sh\nwhile read line; do [ "$line" = /exit ] && exit 0; done\n', { mode: 0o700 });
  config.agents.fixture = { ...config.agents.claude, launch: script, process: 'fixture' };
  delete config.agents.claude;
  await tmux(config, ['new-session', '-d', '-s', 'sample', '-c', dir, `exec '${script}'`]);
  await board.refresh();
  const { sessionId, sessionCreated } = board.card('sample')!;
  const base = await localApi(t, board);
  const fault = writeFault(t, store);
  fault.fail(Infinity);
  const response = await fetch(base + 'cards/sample' + (action === 'end' ? '/end' : ''), {
    method: action === 'end' ? 'POST' : 'DELETE', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ force: true, sessionId, sessionCreated }),
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await panes(config), []);
  assert.deepEqual(await response.json(), { error: 'stopped, but not saved yet' });
  fault.reset();
  await board.patch('other', { pinned: false });
  const disk = new Store(store.path); await disk.load();
  assert.equal(disk.cards.sample[action === 'end' ? 'closedAt' : 'deletedAt'], start);
  assert.deepEqual(disk.tombstones.sample, store.tombstones.sample);
});

test('archive through the move route also waits on a restore', async t => {
  const { board, store } = await fixture(t, { deletedAt: start, pinned: false });
  const base = await localApi(t, board) + 'cards/sample';
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  const write = store.saveEdit.bind(store);
  t.mock.method(store, 'saveEdit', async (prepare: Parameters<typeof write>[0]) => { await gate; await write(prepare); });
  const restore = board.restoreCard('sample');
  const move = fetch(base + '/move', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"to":"archived"}' });
  await Promise.race([move, new Promise(resolve => setTimeout(resolve, 150))]);
  release();
  await restore;
  assert.equal((await move).status, 200);
  const disk = new Store(store.path); await disk.load();
  assert.equal(disk.cards.sample.closedAt, start);
});
