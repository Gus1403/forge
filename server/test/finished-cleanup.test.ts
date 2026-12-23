import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
import { finishedCardDecision } from '../src/finished-cleanup.js';
import { validate, type Config } from '../src/config.js';
import type { Card, StoredCard, StoredQuestion } from '../src/types.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';
process.env.FORJA_TMUX_SOCKET = `forja-test-finished-${process.pid}`;
const old = new Date(Date.now() - 4 * 86400000).toISOString();
const recent = new Date(Date.now() - 2 * 86400000).toISOString();
const config = (mode: 'off' | 'log' | 'on'): Config => validate({
  listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, cleanup: { empty: 'off', finished: mode },
  boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], default: true },
    { id: 'customers', name: 'Customers', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] }],
  agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: '/tmp/no-such-forja-home', homeEnv: 'FAKE_HOME', launch: 'fakeclaude', resume: 'fakeclaude --resume {id}' } },
});
const saved = (id = 'finished'): StoredCard => ({ id, kind: 'session', title: id, board: 'work', updatedAt: old, goneSince: old, lastTurnAt: old, lastSaid: 'Work was delivered', work: 'Completed task', closedAt: null, agent: 'claude' });
const publicCard = (card: StoredCard): Card => ({ ...card, kind: 'session', id: card.id, board: card.board || 'work', title: card.title || card.id, session: null, column: 2, pinned: false, name: null, nameSource: 'first-words', workingSince: null, activity: { state: 'none' }, conversation: true, conversationKept: true, work: card.work || '', touches: [], crosses: [], requestedBy: card.requestedBy || null, agent: card.agent || null, model: null, account: null, agentState: 'gone', background: 0, need: card.need || null, needReason: '', questions: [], questionsOpen: 0, thread: card.thread || [], awaitingReply: card.awaitingReply || false, summary: '', contextPct: null, activityAt: null, size: null, updatedAt: card.updatedAt, delivery: card.delivery || null, closedAt: card.closedAt || null, customer: card.customer || null, links: [], turn: 'rest', dot: false, why: null, line: '', since: null, lastSaid: card.lastSaid || '', asleep: false, canWake: false, canMessage: false, seenAt: null });

test('finished cards require absence, no wake route, no obligation, and three quiet days', () => {
  const cfg = config('on');
  const decide = (extra: Partial<StoredCard> = {}, publicExtra: Partial<Card> = {}, questions: Record<string, StoredQuestion> = {}, notes: StoredCard[] = [], automated = false, pane = false) => {
    const item = { ...saved(), ...extra };
    return finishedCardDecision(cfg, { ...publicCard(item), ...publicExtra }, item, { [item.id]: item, ...Object.fromEntries(notes.map(note => [note.id, note])) }, questions, Date.now(), pane, automated);
  };
  assert.equal(decide().archive, true);
  for (const [stored, visible] of [
    [{ held: [{ id: 'unsent-1', text: 'Keep', at: old, state: 'not_sent' as const }] }, {}], [{ pinned: true }, { pinned: true }], [{ sleptAt: old }, {}], [{ resumeId: 'native' }, { canWake: true }],
    [{ pending: [{ noteId: 'n', title: 'Approved', at: old, by: 'owner' }] }, {}], [{ pendingBriefs: { n: 'Approved' } }, {}],
    [{ requestedBy: 'owner' }, {}], [{ awaitingReply: true }, {}], [{ need: 'ask' }, { need: 'ask' }],
  ] as [Partial<StoredCard>, Partial<Card>][]) assert.equal(decide(stored, visible).archive, false, JSON.stringify(stored));
  assert.equal(decide({}, { agentState: 'idle' }).archive, false);
  assert.equal(decide({}, {}, {}, [], false, true).archive, false);
  assert.equal(decide({}, {}, {}, [], true).archive, false);
  assert.equal(decide({}, {}, { q: { id: 'q', cardId: 'finished', session: 'finished', text: 'Answer?', askedAt: old, via: 'board' } }).archive, false);
  const note = { id: 'note', kind: 'note', title: 'Assigned', board: 'work', updatedAt: old, givenTo: 'finished' } as StoredCard;
  assert.equal(decide({}, {}, {}, [note]).archive, false);
  for (const extra of [
    { goneSince: recent }, { lastTurnAt: recent }, { delivery: { reason: 'Done', at: recent } },
    { thread: [{ from: 'owner' as const, text: 'Follow up', at: recent }] },
    { lines: [{ by: 'owner', text: 'A note', at: recent }] }, { reopenedAt: recent },
  ]) assert.equal(decide(extra).archive, false, JSON.stringify(extra));
  assert.equal(decide({ board: 'customers' }, { board: 'customers' }).archive, true);
});

test('shadow log, on archive, off silence, and reopening a nonwakeable thread', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-finished-'));
  try {
    for (const mode of ['off', 'log', 'on'] as const) {
      const folder = join(dir, mode); await mkdir(folder);
      const store = new Store(join(folder, 'state.json'));
      await store.set(saved());
      const cfg = config(mode);
      if (mode === 'log') delete cfg.cleanup?.finished; // default shadow mode
      let now = Date.now();
      const board = new BoardService(cfg, store, () => new Date(now));
      await board.refresh(); await board.refresh();
      const log = await readFile(join(folder, 'audit.log'), 'utf8').catch(() => '');
      const rows = log.split('\n').filter(row => row.includes('finished session'));
      assert.equal(rows.length, mode === 'off' ? 0 : 1, mode);
      assert.equal(!!store.cards.finished.closedAt, mode === 'on', mode);
      if (mode !== 'on') continue;
      assert.equal(board.card('finished')?.closedAt, store.cards.finished.closedAt);
      assert.equal(board.card('finished')?.work, 'Completed task');
      const reopened = await board.reopenCard('finished');
      assert.equal(reopened.closedAt, null);
      assert.equal(reopened.agentState, 'gone');
      await board.refresh();
      assert.equal(store.cards.finished.closedAt, null);
      assert.ok(store.cards.finished.reopenedAt);
      now += 3 * 86400000 - 1000;
      await board.refresh();
      assert.equal(store.cards.finished.closedAt, null);
      now += 2000;
      await board.refresh();
      assert.ok(store.cards.finished.closedAt);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const mode of ['empty', 'finished'] as const) {
  for (const action of ['pin', 'rename', 'seen']) test(`${mode} cleanup yields to ${action} during the audit write`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'cleanup-'));
    const store = new Store(join(dir, 'state.json'));
    const cfg = config('off');
    const board = new BoardService(cfg, store);
    await store.set(mode === 'finished' ? saved() : { id: 'finished', kind: 'session', board: 'work', updatedAt: old, goneSince: old });
    await board.refresh();
    cfg.cleanup![mode] = 'on';
    const append = fs.appendFile;
    let edited = false;
    fs.appendFile = async (path, data, options) => {
      if (path === join(dir, 'audit.log')) {
        const before = store.cards.finished;
        if (action === 'seen') await board.seen('finished');
        else await board.patch('finished', action === 'pin' ? { pinned: true } : { name: 'Keep' });
        assert.equal(before, store.cards.finished);
        edited = true;
      }
      return append(path, data, options);
    };
    syncBuiltinESMExports();
    t.after(async () => { fs.appendFile = append; syncBuiltinESMExports(); await rm(dir, { recursive: true, force: true }); });
    await board.refresh();
    assert.equal(edited, true);
    assert.match(await readFile(join(dir, 'audit.log'), 'utf8'), /finished/);
    const disk = new Store(store.path); await disk.load();
    for (const row of [board.card('finished'), store.cards.finished, disk.cards.finished]) {
      assert.ok(row);
      assert.ok(!row.closedAt);
      if (action === 'pin') assert.equal(row.pinned, true);
      if (action === 'rename') assert.equal(row.name, 'Keep');
      if (action === 'seen') assert.ok(row.seenAt);
    }
  });
}
