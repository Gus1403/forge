import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { BoardService } from '../src/cards.js';
import type { Config } from '../src/config.js';
import { Store } from '../src/store.js';

process.env.FORJA_TMUX_SOCKET = `quick-actions-${process.pid}`;
const now = '2026-02-01T00:00:00.000Z';
const clock = () => new Date(now);
const config = (): Config => ({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, timezone: 'UTC',
  boards: [{ id: 'work', name: 'Work', groups: ['you', 'working', 'rest', 'archived'], columns: ['You', 'Working', 'Rest', 'Archive'], default: true }],
  agents: {}, cleanup: { finished: 'off', empty: 'off' } });
const actions = {
  pin: (b: BoardService, id: string) => b.patch(id, { pinned: true }),
  unpin: (b: BoardService, id: string) => b.patch(id, { pinned: false }),
  rename: (b: BoardService, id: string, second: boolean) => b.patch(id, { name: second ? 'Two' : 'One' }),
  archive: (b: BoardService, id: string) => b.endCard(id),
  reopen: (b: BoardService, id: string) => b.reopenCard(id),
  delete: (b: BoardService, id: string) => b.deleteCard(id),
  restore: (b: BoardService, id: string) => b.restoreCard(id),
  place: (b: BoardService, id: string, second: boolean) => b.placeInList(id, { position: second && id === 'd' ? 'bottom' : 'top' }),
  order: (b: BoardService, id: string, second: boolean) => b.order(id, second && id === 'd' ? null : 'a'),
  unread: (b: BoardService, id: string) => b.unread(id),
};
type Action = keyof typeof actions;
const names = Object.keys(actions) as Action[];
const moves = ['place', 'order'] as const;

test('100 same-thread pairs and four two-thread moves match sequential replies, board and disk', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quick-'));
  const write = fs.writeFile;
  const slow = new Map<string, () => void>();
  fs.writeFile = async (path, data, options) => {
    for (const [prefix, started] of slow) if (String(path).startsWith(prefix)) {
      slow.delete(prefix);
      started();
      await wait(300);
      break;
    }
    return write(path, data, options);
  };
  syncBuiltinESMExports();
  t.after(async () => { fs.writeFile = write; syncBuiltinESMExports(); await rm(dir, { recursive: true, force: true }); });

  async function pair(first: Action, second: Action, target: string, overlap: boolean) {
    const store = new Store(join(dir, [first, second, target, overlap].join('-')), clock().getTime());
    const board = new BoardService(config(), store, clock);
    for (const id of ['a', 'b', 'c', 'd']) store.cards[id] = { id, board: 'work', kind: 'session', updatedAt: now, goneSince: now };
    await board.refresh();
    await board.setListMode('work', 'manual', ['a', 'b', 'c', 'd']);
    if (first === 'restore') await board.deleteCard('d');
    if (first === 'reopen') await board.endCard('d');
    if (first === 'unpin') await board.patch('d', { pinned: true });
    const run = async (action: Action, id: string, last: boolean) => {
      try { return { ok: structuredClone(await actions[action](board, id, last)) }; }
      catch (error) { return { error: (error as Error).message }; }
    };
    const started = new Promise<void>(resolve => slow.set(store.path + '.', resolve));
    let finished = false;
    const one = run(first, 'd', false).finally(() => { finished = true; });
    await Promise.race([started, one]);
    assert.equal(finished, false, first + ' must reach the slow write');
    if (overlap) await wait(150);
    else await one;
    assert.equal(finished, !overlap);
    const two = run(second, target, true);
    if (overlap) {
      // Neither the owner view nor access to another card needs the writer.
      assert.ok(board.publicState().cards.some(card => card.id === 'b'));
      assert.equal(board.card('b')?.id, 'b');
      assert.deepEqual(await board.screen('b'), { text: '', at: null });
      assert.equal(finished, false);
    }
    const replies = await Promise.all([one, two]);
    assert.ok('ok' in replies[0]);
    const disk = JSON.parse(await readFile(store.path, 'utf8'));
    return { replies, state: board.publicState(), disk };
  }

  const cases: [Action, Action, string][] = [];
  for (const first of names) for (const second of names) cases.push([first, second, 'd']);
  for (const first of moves) for (const second of moves) cases.push([first, second, 'c']);
  const failures: string[] = [];
  for (let i = 0; i < cases.length; i += 6) {
    await Promise.all(cases.slice(i, i + 6).map(async args => {
      const [expected, actual] = await Promise.all([pair(...args, false), pair(...args, true)]);
      try { assert.deepEqual(actual, expected); }
      catch (error) { failures.push(args.join(' ') + ' ' + (error as Error).message); }
    }));
  }
  assert.deepEqual(failures, []);
});

test('reopen observes a simultaneous archive even before its pane check reaches the writer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quick-'));
  const store = new Store(join(dir, 'state.json'));
  const board = new BoardService(config(), store, clock);
  for (const id of ['a', 'b']) store.cards[id] = { id, board: 'work', kind: 'session', updatedAt: now, goneSince: now };
  await board.refresh();
  const write = fs.writeFile;
  fs.writeFile = async (path, data, options) => {
    if (String(path).startsWith(store.path + '.')) await wait(100);
    return write(path, data, options);
  };
  syncBuiltinESMExports();
  t.after(async () => { fs.writeFile = write; syncBuiltinESMExports(); await rm(dir, { recursive: true, force: true }); });
  const stop = board['stopSession'].bind(board);
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  board['stopSession'] = async (...args) => { await gate; return stop(...args); };
  const pair = Promise.all([board.endCard('a'), board.reopenCard('a')]);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([board.patch('b', { name: 'Other' }), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('unrelated edit blocked')), 2000);
    })]);
    assert.equal(JSON.parse(await readFile(store.path, 'utf8')).cards.b.name, 'Other');
    assert.equal(board.publicState().cards.find(card => card.id === 'b')?.name, 'Other');
  } finally { clearTimeout(timer); release(); }
  const [closed, opened] = await pair;
  assert.ok(closed.closedAt);
  assert.equal(opened.closedAt, null);
  assert.equal(board.card('a')?.closedAt, null);
  assert.equal(JSON.parse(await readFile(store.path, 'utf8')).cards.a.closedAt, null);
});
