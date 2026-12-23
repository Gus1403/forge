import { writeFault } from './write-fault.js';
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../src/config.js';
import { validate } from '../src/config.js';
import { Store } from '../src/store.js';
import { BoardService } from '../src/cards.js';
import { createHttp, STAMPS_MS } from '../src/http.js';
import type { Card, State } from '../src/types.js';

// The board's state stream sends a whole state only when something other than the moments a working session was last
// seen changed; those moments alone go out at most every STAMPS_MS (measured 2026-10-23: a 359 KB frame about every
// second on the live board, with only activityAt, since, workedAt and now different between frames).
process.env.FORJA_TMUX_SOCKET = `forja-frames-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let dir: string, board: BoardService, server: ReturnType<typeof createHttp>, base: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-frames-'));
  const config: Config = validate({
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'work', name: 'Work', columns: ['For you', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: { fake: { label: 'Fake', process: 'fakeagent', models: ['m'], homesGlob: join(dir, 'none-*'), homeEnv: 'FAKE_HOME', launch: 'true' } },
    agentSocket: join(dir, 'agent.sock'),
  } as Config);
  const store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store);
  // The passes are driven by the test: the server's poll gets the state as it is.
  board.refresh = async () => board.state;
  board.state = { ...board.state, cards: [card({})] };
  server = createHttp(board);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});
after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });

function card(patch: Partial<Card>): Card {
  return { id: 'prog-busy', kind: 'session', session: 'prog-busy', board: 'work', column: 1, turn: 'working', dot: false, why: null, line: 'Working on the report', since: '2026-10-23T17:13:00.000Z', activityAt: '2026-10-23T17:13:00.000Z', workedAt: '2026-10-23T17:13:00.000Z', updatedAt: '2026-10-23T17:00:00.000Z', ...patch } as Card;
}
const publish = (state: State) => { board.state = state; (board as unknown as { publish(): void }).publish(); };
const stamped = (at: string, patch: Partial<Card> = {}) => ({ ...board.state, now: at, cards: [card({ since: at, activityAt: at, workedAt: at, ...patch })] });

async function stream() {
  const controller = new AbortController();
  const response = await fetch(base + '/api/events', { signal: controller.signal });
  assert.equal(response.status, 200);
  const frames: State[] = [];
  const reader = response.body!.getReader(); const decoder = new TextDecoder(); let buffer = '';
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read(); if (done) return;
        buffer += decoder.decode(value, { stream: true });
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const data = block.split('\n').find(line => line.startsWith('data: '));
          if (block.startsWith('event: state') && data) frames.push(JSON.parse(data.slice(6)));
        }
      }
    } catch { /* aborted */ }
  })();
  const until = async (n: number) => { for (let i = 0; i < 50 && frames.length < n; i++) await sleep(20); };
  return { frames, until, close: () => controller.abort() };
}

test('a pass that only moves activity times sends no state; a real change sends one with the latest times', async () => {
  const s = await stream();
  await s.until(1);
  assert.equal(s.frames.length, 1, 'the first state on connect');
  for (const second of ['01', '02', '03', '04', '05']) publish(stamped(`2026-10-23T17:13:${second}.000Z`));
  await sleep(300);
  assert.equal(s.frames.length, 1, 'timestamp-only passes send nothing');
  publish(stamped('2026-10-23T17:13:06.000Z', { line: 'Writing the totals' }));
  await s.until(2);
  assert.equal(s.frames.length, 2, 'a real change sends the state');
  assert.equal(s.frames[1].cards[0].line, 'Writing the totals');
  assert.equal(s.frames[1].cards[0].since, '2026-10-23T17:13:06.000Z', 'with the times of that pass');
  // what a tile shows goes out at once, there and back
  const changes: Partial<Card>[] = [{ turn: 'rest' }, { dot: true }, { column: 2 }];
  for (const change of changes) for (const patch of [change, {}]) {
    const n: number = s.frames.length + 1;
    publish(stamped('2026-10-23T17:13:07.000Z', { line: 'Writing the totals', ...patch }));
    await s.until(n);
    assert.equal(s.frames.length, n, `${JSON.stringify(patch)} goes out at once`);
  }
  s.close();
});

test('times alone go out at most every STAMPS_MS, and one serialization serves every page', async () => {
  publish(stamped('2026-10-23T17:14:00.000Z'));
  const a = await stream(), b = await stream();
  await a.until(1); await b.until(1);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const stringify = mock.method(JSON, 'stringify');
    publish(stamped('2026-10-23T17:14:01.000Z'));
    await sleep(100);
    assert.deepEqual([a.frames.length, b.frames.length], [1, 1], 'not before STAMPS_MS');
    mock.timers.tick(STAMPS_MS);
    stringify.mock.resetCalls();
    publish(stamped('2026-10-23T17:14:16.000Z'));
    await a.until(2); await b.until(2);
    assert.deepEqual([a.frames.length, b.frames.length], [2, 2], 'the moved times reach every page after STAMPS_MS');
    assert.equal(a.frames[1].cards[0].activityAt, '2026-10-23T17:14:16.000Z');
    // the change key, the times key and one frame for both pages
    assert.equal(stringify.mock.callCount(), 3);
    stringify.mock.restore();
    mock.timers.tick(STAMPS_MS);
    publish(stamped('2026-10-23T17:14:16.000Z'));
    await sleep(100);
    assert.deepEqual([a.frames.length, b.frames.length], [2, 2], 'nothing moved: nothing sent, however long it has been');
  } finally { mock.timers.reset(); a.close(); b.close(); }
});

test('opening a working card writes nothing and waits for no pass', async () => {
  publish(stamped('2026-10-23T17:15:00.000Z'));
  const refresh = board.refresh; let passes = 0;
  board.refresh = async () => { passes++; return board.state; };
  try {
    assert.equal((await board.seen('prog-busy')).turn, 'working');
    assert.equal(passes, 0);
    assert.equal(board.store.cards['prog-busy']?.seenAt ?? null, null);
  } finally { board.refresh = refresh; }
});

test('failed save sends the unchanged state to optimistic clients immediately', async t => {
  publish(stamped('2026-10-23T17:16:00.000Z', { questions: [], thread: [], touches: [], activity: { state: 'none' }, name: 'Keep' }));
  const s = await stream();
  try {
    await s.until(1);
    const fault = writeFault(t, board.store);
    fault.fail();
    await assert.rejects(board.patch('prog-busy', { name: 'Discard' }), { code: 'EISDIR' });
    await s.until(2);
    assert.equal(s.frames.length, 2);
    assert.deepEqual(s.frames[1], s.frames[0]);
  } finally { s.close(); }
});
