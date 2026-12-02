import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { ConversationParity } from '../src/conversation-parity.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';

const config: Config = { listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, timezone: 'UTC', boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents: {} };

async function withBoard(run: (board: BoardService, store: Store) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'forja-speed-'));
  try { const store = new Store(join(dir, 'state.json')); await run(new BoardService(config, store), store); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test('seen and dismiss answer while a board pass never finishes', async () => withBoard(async (board, store) => {
  store.cards.x = { id: 'x', kind: 'session', board: 'work', updatedAt: new Date().toISOString() };
  store.questions.q = { id: 'q', cardId: 'x', session: 'x', text: 'Question?', askedAt: new Date().toISOString(), via: 'board' };
  const card = { ...store.cards.x, session: 'x', agent: 'claude', agentState: 'idle', background: 0, activity: { state: 'none' }, thread: [], seenAt: null, questions: [], questionsOpen: 0 } as any;
  // The last pass placed it: alive, idle, with the open question.
  (board as any).placeCard(card, { running: true, screenWorking: false, terminalWaiting: false, goneAt: null });
  board.state.cards = [card];
  assert.equal(card.questionsOpen, 1); assert.equal(card.dot, true);
  // The pass is held until the mutations answer (or a ceiling far above any honest answer): a mutation that waits for
  // it cannot finish first, however loaded the host.
  let release!: () => void;
  const held = new Promise(resolve => { release = () => resolve(board.state); });
  (board as any).rebuild = () => held;
  const pass = board.refresh();
  const ceiling = setTimeout(() => release(), 20000);
  const winner = await Promise.race([
    Promise.all([board.seen('x'), board.closeQuestion('q', 'dismissed', 'owner')]).then(() => 'mutations'),
    held.then(() => 'board pass'),
  ]);
  clearTimeout(ceiling); release(); await pass;
  assert.equal(winner, 'mutations');
  assert.ok(store.cards.x.seenAt);
  assert.equal(store.questions.q.closeReason, 'dismissed');
  // The board shows both at once: no open question, no dot.
  assert.equal(board.card('x')?.questionsOpen, 0);
  assert.equal(board.card('x')?.dot, false);
}));

test('a board pass reads at most three terminal task inventories, and every card gets its turn', async () => withBoard(async (board, store) => {
  const ids = Array.from({ length: 10 }, (_, index) => `t${index}`);
  for (const id of ids) store.cards[id] = { id, kind: 'session', board: 'work', updatedAt: new Date().toISOString() };
  // Ten sessions with background shells running: each one's inventory reads its transcript (seconds under load).
  board.state.cards = ids.map(id => ({ ...store.cards[id], session: id, conversation: true, transport: 'terminal', activity: { state: 'none' }, background: 1, workActive: false, questions: [], questionsOpen: 0, turn: 'rest' } as any));
  const original = ConversationParity.prototype.tasks;
  const read: string[] = [];
  ConversationParity.prototype.tasks = async function (id: string) {
    read.push(id);
    return { tasks: [{ id: `job-${id}`, kind: 'shell', toolEventId: null, label: 'tests', status: 'running', startedAt: new Date().toISOString(), elapsedMs: 0, outputBytes: null, childId: null }], running: 1, finishedTotal: 0, nextPage: null, observedAt: new Date().toISOString() } as any;
  };
  try {
    const perPass: number[] = [];
    for (let pass = 0; pass < 5; pass++) { const before = read.length; await (board as any).enrichActivity(); perPass.push(read.length - before); }
    assert.deepEqual(perPass, [3, 3, 3, 1, 0]);
    assert.deepEqual([...new Set(read)].sort(), [...ids].sort());
    assert.equal((board as any).taskListings.get('t9')[0].label, 'tests');
  } finally { ConversationParity.prototype.tasks = original; }
}));

test('an unchanged transcript counts as the card\'s sample, so it does not hold the head of the line', async () => withBoard(async (board, store) => {
  const ids = Array.from({ length: 6 }, (_, index) => `s${index}`);
  const job = { label: 'tests', since: new Date(Date.now() - 60000).toISOString() };
  for (const id of ids) store.cards[id] = { id, kind: 'session', board: 'work', updatedAt: new Date().toISOString(), activityJob: job } as any;
  board.state.cards = ids.map(id => ({ ...store.cards[id], session: id, conversation: true, transport: 'terminal', activity: { state: 'none' }, background: 0, workActive: false, questions: [], questionsOpen: 0, turn: 'rest' } as any));
  for (const id of ids) {
    (board as any).taskFacts.set(id, [{ id: 'done', label: 'tests', startedAt: job.since, kind: 'shell', status: 'done' }]);
    (board as any).activityCache.set(id, { files: [], stamp: '' });
  }
  const original = ConversationParity.prototype.tasks;
  ConversationParity.prototype.tasks = async () => { throw new Error('an unchanged transcript is not read again'); };
  try {
    await (board as any).enrichActivity();
    await (board as any).enrichActivity();
    assert.deepEqual([...(board as any).taskSampleAt.keys()].sort(), ids);
  } finally { ConversationParity.prototype.tasks = original; }
}));
