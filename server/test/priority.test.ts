import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { startAgentSocket } from '../src/agent-socket.js';
import { createHttp } from '../src/http.js';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-priority-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
let dir: string;
const clock = { at: new Date('2026-12-01T12:00:00Z') };
const config = (extra: Partial<Config> = {}) => validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, boards: [{ id: 'programas', name: 'Programas', columns: ['Para ti', 'Trabajo', 'Reposo', 'Archivo'], groups: ['you', 'working', 'rest', 'archived'], default: true }, { id: 'clientes', name: 'Clientes', columns: ['Para ti', 'Trabajo', 'Reposo', 'Archivo'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer$'] }], agents: {}, staleRecheck: { mode: 'off' }, ...extra } as Config);
// The customer's chat as the customer-status hook reports it (a customer waits only while her last message is
// unanswered): a time is since when she waits; `null` reports our message as the last one; undefined, no chat at all.
async function setup(name: string, extra: Partial<Config> = {}, waitingSince?: string | null) {
  const store = new Store(join(dir, `${name}.json`)); await store.load();
  let hooks = {};
  if (waitingSince !== undefined) {
    const status = join(dir, `${name}.customer.json`), hook = join(dir, `${name}.customer-status`);
    const last = waitingSince ?? new Date(clock.at.getTime() - 3600000).toISOString();
    await writeFile(status, JSON.stringify({ sessions: { customer: { name: 'customer', lastFrom: waitingSince ? 'customer' : 'us', lastAt: last, lastText: 'Hola', ...(waitingSince ? { waitingSince } : {}) } } }));
    await writeFile(hook, `#!/bin/sh\ncat '${status}'\n`); await chmod(hook, 0o755);
    hooks = { hooks: { customerStatus: hook } };
  }
  const board = new BoardService(config({ ...hooks, ...extra }), store, () => clock.at);
  for (const id of ['a', 'b', 'c', 'd']) await store.set({ id, kind: 'session', board: 'programas', title: id, updatedAt: clock.at.toISOString() });
  await store.set({ id: 'customer', kind: 'session', board: 'clientes', title: 'customer', updatedAt: clock.at.toISOString() });
  await board.refresh(); return { board, store };
}
const due = (hours: number) => new Date(clock.at.getTime() + hours * 3600000).toISOString();
before(async () => { dir = await mkdtemp(join(tmpdir(), 'forja-priority-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

for (const [name, card, facts, expected, code] of [
  ['customer now', 'customer', {}, 'urgent', 'customer_waiting_now'],
  ['due in 24 h', 'a', { due: '2026-12-02T11:00:00Z' }, 'urgent', 'due_24h'],
  ['overdue', 'a', { due: '2026-11-30T12:00:00Z' }, 'urgent', 'due_overdue'],
  ['money in 7 days', 'a', { impact: 'money', due: '2026-12-05T12:00:00Z' }, 'urgent', 'money_7d'],
  ['production', 'a', { impact: 'production' }, 'urgent', 'production'],
  // 2026-12-01 owner session: affecting a customer is important; only a customer waiting now is urgent (agreed design).
  ['customer impact without date', 'a', { impact: 'customer' }, 'important', 'customer_impact'],
  ['missed more than 48 h ago', 'a', { due: '2026-11-29T11:00:00Z' }, 'important', 'due_overdue'],
  ['money missed more than 48 h ago', 'a', { impact: 'money', due: '2026-11-28T12:00:00Z' }, 'important', 'due_overdue'],
  ['due in 7 days', 'a', { due: '2026-12-05T12:00:00Z' }, 'important', 'due_7d'],
  ['customer impact dated later', 'a', { impact: 'customer', due: '2026-12-20T12:00:00Z' }, 'important', 'customer_impact'],
  ['money impact', 'a', { impact: 'money' }, 'important', 'money_impact'],
  ['internal without date', 'a', { impact: 'internal' }, 'later', 'no_deadline'],
] as const) test(`priority criterion: ${name}`, async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board } = await setup(`criterion-${name.replaceAll(' ', '-')}`, {}, card === 'customer' ? new Date(clock.at.getTime() - 3600000).toISOString() : undefined);
  const q = await board.ask(card, `Question ${name}?`, undefined, undefined, undefined, undefined, facts);
  const priority = board.card(card)!.questions.find(item => item.id === q.id)?.priority;
  assert.equal(priority?.level, expected);
  assert.equal(priority?.reason.code, code);
});

test('dated, amount, customer age, askedAt and id determine order; clock raises a level', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board } = await setup('order', { priorityCurrencyWeights: { USD: 18 } });
  await board.ask('a', 'A?', undefined, undefined, undefined, undefined, { due: due(100), amount: '100 MXN' });
  await board.ask('b', 'B?', undefined, undefined, undefined, undefined, { due: due(100), amount: '10 USD' });
  await board.ask('c', 'C?', undefined, undefined, undefined, undefined, { due: due(80) });
  assert.deepEqual(board.state.inbox.filter(item => item.priority === 'decision').map(item => item.cardId).slice(0, 3), ['c', 'b', 'a']);
  clock.at = new Date('2026-12-04T12:00:00Z'); await board.refresh();
  assert.equal(board.card('c')!.questions[0].priority.level, 'urgent');
});

test('configured USD conversion changes the amount tie break', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board } = await setup('exchange', { priorityCurrencyWeights: { USD: 5 } });
  await board.ask('b', 'USD?', undefined, undefined, undefined, undefined, { due: due(100), amount: '10 USD', askedAt: new Date(clock.at.getTime() - 3600000).toISOString() });
  await board.ask('a', 'MXN?', undefined, undefined, undefined, undefined, { due: due(100), amount: '100 MXN' });
  assert.deepEqual(board.state.inbox.filter(item => ['a', 'b'].includes(item.cardId || '')).map(item => item.cardId), ['a', 'b']);
});

test('a customer waiting over 24 hours is important', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  // her message has been unanswered for 25 h (the hook's waitingSince), whenever the session asked
  const { board } = await setup('customer-long', {}, new Date(clock.at.getTime() - 25 * 3600000).toISOString());
  const old = await board.ask('customer', 'Customer?', undefined, undefined, undefined, undefined);
  assert.equal(board.card('customer')!.questions.find(q => q.id === old.id)?.priority.level, 'important');
  assert.equal(board.card('customer')!.questions.find(q => q.id === old.id)?.priority.reason.code, 'customer_waiting_long');
});

test('a customer card whose last message is ours has no customer waiting: the session waits on the owner', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board } = await setup('customer-answered', {}, null);
  const q = await board.ask('customer', 'Follow up?', undefined, undefined, undefined, undefined, { askedAt: new Date(clock.at.getTime() - 25 * 3600000).toISOString() });
  const shown = board.card('customer')!.questions.find(item => item.id === q.id)!;
  assert.equal(shown.waits?.who, 'session');
  assert.deepEqual([shown.priority.level, shown.priority.reason.code], ['later', 'no_deadline']);
  const facts = await board.ask('customer', 'Follow up with impact?', undefined, undefined, undefined, undefined, { impact: 'customer' });
  assert.equal(board.card('customer')!.questions.find(item => item.id === facts.id)?.priority.reason.code, 'customer_impact', 'the session states the impact');
});

test('a work-giver card waiting is important', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board } = await setup('giver-wait');
  const given = await board.ask('a', 'Giver?', undefined, undefined, undefined, undefined, { for: 'b' });
  assert.equal(board.card('a')!.questions.find(q => q.id === given.id)?.priority.level, 'important');
  assert.equal(board.card('a')!.questions.find(q => q.id === given.id)?.priority.reason.code, 'card_waiting');
});

test('finished notices sit after important decisions and before later decisions', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board } = await setup('notices');
  await board.ask('a', 'Important?', undefined, undefined, undefined, undefined, { due: due(100) });
  await board.ask('c', 'Later?', undefined, undefined, undefined, undefined, { impact: 'internal' });
  await board.deliver('b', 'Finished');
  assert.deepEqual(board.state.inbox.filter(item => ['a', 'b', 'c'].includes(item.cardId || '')).map(item => item.cardId), ['a', 'b', 'c']);
});

test('one inbox item shows its most urgent question first and carries that reason', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board } = await setup('item-max');
  await board.ask('a', 'Internal?', undefined, undefined, undefined, undefined, { impact: 'internal' });
  const urgent = await board.ask('a', 'Production?', undefined, undefined, undefined, undefined, { impact: 'production' });
  const item = board.state.inbox.find(row => row.cardId === 'a')!;
  assert.equal(item.questions[0].id, urgent.id);
  assert.equal(item.computedPriority.level, 'urgent');
  assert.equal(item.computedPriority.reason.code, 'production');
  assert.equal(item.line, 'Production?');
});

test('manual inbox placement and customer grouping persist across recomputation and restart', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board, store } = await setup('manual');
  await board.ask('a', 'A?', undefined, undefined, undefined, undefined, { due: due(10) });
  await board.ask('b', 'B?', undefined, undefined, undefined, undefined, { impact: 'internal' });
  const a = board.state.inbox.find(item => item.cardId === 'a')!, b = board.state.inbox.find(item => item.cardId === 'b')!;
  await board.placeInbox({ id: b.id, before: a.id, shown: board.state.inbox.map(item => item.id) });
  assert.equal(board.state.inbox[0].id, b.id);
  await store.set({ ...store.cards.a, customer: { name: 'Same', lastFrom: 'us', lastAt: clock.at.toISOString(), lastText: '' } });
  await store.set({ ...store.cards.b, customer: { name: 'Same', lastFrom: 'us', lastAt: clock.at.toISOString(), lastText: '' } });
  await board.refresh();
  assert.equal(board.state.inbox.find(item => item.cardId === 'a')!.group.key, board.state.inbox.find(item => item.cardId === 'b')!.group.key);
  const againStore = new Store(store.path); await againStore.load(); const restarted = new BoardService(config(), againStore, () => clock.at); await restarted.refresh();
  assert.equal(restarted.state.inbox[0].id, b.id);
});

test('a placement holds the top, moves with others, returns to automatic and ends with what was placed', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board, store } = await setup('place-rules');
  const ids: Record<string, string> = {};
  for (const id of ['a', 'b', 'c', 'd']) ids[id] = (await board.ask(id, `${id}?`, undefined, undefined, undefined, undefined, { impact: 'internal' })).id;
  const order = () => board.state.inbox.map(item => item.cardId).join('');
  const marks = () => board.state.inbox.filter(item => item.placed).map(item => item.cardId).join('');
  assert.deepEqual([order().length, marks()], [4, '']);
  await board.placeInbox({ id: 'c:d', position: 'top' });
  await board.placeInbox({ id: 'c:c', after: 'c:d' });
  assert.equal(order().slice(0, 2), 'dc', 'the second placement does not pull the first one down');
  // an urgent question asked later does not pass what the owner put at the top, and passes the rest
  await board.ask('b', 'urgent?', undefined, undefined, undefined, undefined, { impact: 'production' });
  assert.equal(order(), 'dcba');
  assert.equal(marks(), 'dc');
  // a group moves as one block
  await board.placeInbox({ ids: ['c:b', 'c:a'], position: 'top', shown: board.state.inbox.map(item => item.id) });
  assert.equal(order(), 'badc');
  await assert.rejects(() => board.placeInbox({ ids: ['c:b', 'c:nope'], position: 'top' }), /inbox item not found/);
  await assert.rejects(() => board.placeInbox({ ids: ['c:b', 'c:b'], position: 'top' }), /inbox item not found/);
  await assert.rejects(() => board.placeInbox({ ids: [], position: 'top' }), /inbox item not found/);
  // back to automatic: only the ones named
  await board.placeInbox({ ids: ['c:b', 'c:a', 'c:c'], position: 'auto' });
  assert.deepEqual([order().slice(0, 2), marks()], ['db', 'd']);
  // the bottom stays the bottom
  await board.placeInbox({ id: 'c:b', position: 'bottom' });
  assert.equal(order().at(-1), 'b');
  // the answered question takes its placement with it: the next one on that card is computed
  await board.closeQuestion(ids.d, 'done', 'owner');
  clock.at = new Date(clock.at.getTime() + 60_000);
  await board.ask('d', 'again?', undefined, undefined, undefined, undefined, { impact: 'internal' });
  assert.equal(marks(), 'b');
  const againStore = new Store(store.path); await againStore.load(); const restarted = new BoardService(config(), againStore, () => clock.at); await restarted.refresh();
  assert.deepEqual(restarted.state.inbox.map(item => item.cardId).join(''), order());
});

test('an item placed in the middle keeps its neighbour and does not become the top when the one above is answered', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board } = await setup('place-middle');
  const ids: Record<string, string> = {};
  for (const [id, hours] of [['a', 30], ['b', 40], ['c', 50]] as const) ids[id] = (await board.ask(id, `${id}?`, undefined, undefined, undefined, undefined, { due: due(hours) })).id;
  const order = () => board.state.inbox.map(item => item.cardId).join('');
  await board.placeInbox({ id: 'c:c', before: 'c:b' });
  assert.equal(order(), 'acb');
  await board.closeQuestion(ids.a, 'done', 'owner');
  await board.ask('d', 'urgent?', undefined, undefined, undefined, undefined, { impact: 'production' });
  assert.equal(order(), 'dcb');
});

test('facts edit validates strictly, clears and records the setter', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board, store } = await setup('facts');
  const q = await board.ask('a', 'A?');
  await assert.rejects(() => board.setQuestionFacts(q.id, { amount: '-1 MXN' }, 'actor'), /invalid amount/);
  await assert.rejects(() => board.setQuestionFacts(q.id, { amount: { value: 0.291, currency: 'MXN' } }, 'actor'), /invalid amount/);
  await assert.rejects(() => board.setQuestionFacts(q.id, { due: '2026-02-31' }, 'actor'), /invalid due/);
  await board.setQuestionFacts(q.id, { due: '2026-12-02', amount: '10 USD', impact: 'money' }, 'actor');
  assert.equal(store.questions[q.id].factsBy, 'actor');
  await board.setQuestionFacts(q.id, { amount: { value: 0.29, currency: 'USD' } }, 'actor');
  assert.equal(store.questions[q.id].amount?.value, 0.29);
  assert.equal(board.card('a')!.questions[0].priority.level, 'urgent');
  await board.setQuestionFacts(q.id, { due: '2026-12-02T10:00-05:00' }, 'actor');
  assert.equal(store.questions[q.id].due, '2026-12-02T15:00:00.000Z');
  await board.setQuestionFacts(q.id, { due: null, amount: null, impact: null }, 'actor');
  assert.equal(board.card('a')!.questions[0].priority.level, 'later');
});

test('stale recheck waits five days, delivers once, and counts outcomes; shadow sends nothing', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board, store } = await setup('recheck', { staleRecheck: { mode: 'live', days: 5 } });
  const sent: string[] = [];
  (board as unknown as { messageToSession: (id: string, line: string) => Promise<void> }).messageToSession = async (_id, line) => { sent.push(line); };
  const q = await board.ask('a', 'Old fact?', undefined, undefined, undefined, 'Old title', { askedAt: new Date(clock.at.getTime() - 4 * 86400000).toISOString() });
  while ((board as unknown as { recheckRunning: boolean }).recheckRunning) await new Promise(resolve => setTimeout(resolve, 5));
  await (board as unknown as { staleRecheckPass: () => Promise<void> }).staleRecheckPass();
  assert.equal(sent.length, 0);
  clock.at = new Date(clock.at.getTime() + 86400000);
  await (board as unknown as { staleRecheckPass: () => Promise<void> }).staleRecheckPass();
  assert.match(sent[0], /^\[STALE-QUESTION\] id=.* open=5d due=— title=Old title$/);
  await (board as unknown as { staleRecheckPass: () => Promise<void> }).staleRecheckPass();
  assert.equal(sent.length, 1);
  await board.closeQuestion(q.id, 'done', 'session');
  await (board as unknown as { staleRecheckPass: () => Promise<void> }).staleRecheckPass();
  assert.equal(board.auditSummary().staleRecheck.sessionClosed, 1);
  assert.equal(store.recheckEvents[0].outcome, 'session_closed');

  const shadow = await setup('shadow', { staleRecheck: { mode: 'shadow', days: 5 } });
  await shadow.board.ask('b', 'Past due?', undefined, undefined, undefined, undefined, { due: new Date(clock.at.getTime() - 3600000).toISOString() });
  while ((shadow.board as unknown as { recheckRunning: boolean }).recheckRunning) await new Promise(resolve => setTimeout(resolve, 5));
  await (shadow.board as unknown as { staleRecheckPass: () => Promise<void> }).staleRecheckPass();
  assert.equal(shadow.board.auditSummary().staleRecheck.shadow, 1);
  assert.equal(Object.values(shadow.store.questions)[0].recheckedAt, undefined);

  const markedOld = await setup('marked-old', { staleRecheck: { mode: 'shadow', days: 5 }, externalMaxAgeDays: 2 });
  await markedOld.board.ask('c', 'Already old?', undefined, undefined, undefined, undefined, { askedAt: new Date(clock.at.getTime() - 3 * 86400000).toISOString() });
  while ((markedOld.board as unknown as { recheckRunning: boolean }).recheckRunning) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(markedOld.board.auditSummary().staleRecheck.shadow, 1);
});

test('stale recheck counts re-asked, answered or decided, and no action after 24 hours', async () => {
  for (const outcome of ['reasked', 'answered', 'decided', 'noAction'] as const) {
    clock.at = new Date('2026-12-01T12:00:00Z');
    const { board, store } = await setup(`outcome-${outcome}`, { staleRecheck: { mode: 'live', days: 5 } });
    (board as unknown as { messageToSession: (id: string, line: string) => Promise<void>; deliverLine: (q: unknown, line: string, text: string) => Promise<void> }).messageToSession = async () => {};
    const q = await board.ask('a', 'Old?', undefined, undefined, undefined, undefined, { askedAt: new Date(clock.at.getTime() - 6 * 86400000).toISOString() });
    while ((board as unknown as { recheckRunning: boolean }).recheckRunning) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(store.recheckEvents.length, 1);
    if (outcome === 'reasked') { clock.at = new Date(clock.at.getTime() + 1000); await board.ask('a', 'New question?'); }
    if (outcome === 'answered') {
      (board as unknown as { deliverLine: (q: unknown, line: string, text: string) => Promise<void> }).deliverLine = async () => {};
      await board.answerQuestion(q.id, 'Yes');
      for (let i = 0; i < 50 && !store.questions[q.id].closedAt; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(store.questions[q.id].closeReason, 'answered');
    }
    if (outcome === 'decided') await board.closeQuestion(q.id, 'dismissed', 'owner');
    if (outcome === 'noAction') clock.at = new Date(clock.at.getTime() + 86400000 + 1000);
    await (board as unknown as { staleRecheckPass: () => Promise<void> }).staleRecheckPass();
    assert.equal(board.auditSummary().staleRecheck[outcome === 'decided' ? 'answered' : outcome], 1, outcome);
  }
});

test('a sleeping session stale recheck uses the normal wake delivery route', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board, store } = await setup('sleeping', { staleRecheck: { mode: 'live', days: 5 } });
  const card = board.card('a')!; card.agentState = 'gone'; card.canWake = true;
  let wakes = 0, delivered = '';
  const wired = board as unknown as { wakeReady: (id: string, reason: string) => Promise<void>; sendMessageToPane: (id: string, line: string) => Promise<void>; staleRecheckPass: () => Promise<void>; recheckRunning: boolean };
  wired.wakeReady = async () => { wakes++; };
  wired.sendMessageToPane = async (_id, line) => { delivered = line; };
  const q = await board.ask('a', 'Old?', undefined, undefined, undefined, undefined, { askedAt: new Date(clock.at.getTime() - 6 * 86400000).toISOString() });
  while (wired.recheckRunning) await new Promise(resolve => setTimeout(resolve, 5));
  // `ask` refreshes card facts; mark it asleep for this delivery and retry the pass.
  delete store.questions[q.id].recheckedAt; store.recheckEvents.length = 0;
  board.card('a')!.agentState = 'gone'; board.card('a')!.canWake = true;
  await wired.staleRecheckPass();
  assert.equal(wakes, 1);
  assert.match(delivered, /^\[STALE-QUESTION\]/);
});

for (const [name, zone, raw, expected] of [
  ['a date alone lasts until that day ends in the configured zone', 'America/Mexico_City', '2026-12-02', '2026-12-03T05:59:59.999Z'],
  ['a time without an offset is local', 'America/Mexico_City', '2026-12-02T10:00', '2026-12-02T16:00:00.000Z'],
  ['seconds without an offset are local', 'America/Mexico_City', '2026-12-02T10:00:30', '2026-12-02T16:00:30.000Z'],
  ['an explicit offset is kept', undefined, '2026-12-02T10:00-05:00', '2026-12-02T15:00:00.000Z'],
  ['Z is kept', undefined, '2026-12-02T10:00Z', '2026-12-02T10:00:00.000Z'],
  ['a 23 hour day', 'America/New_York', '2026-03-08', '2026-03-09T03:59:59.999Z'],
  ['the day before it', 'America/New_York', '2026-03-07', '2026-03-08T04:59:59.999Z'],
  ['a 25 hour day', 'America/New_York', '2026-11-01', '2026-11-02T04:59:59.999Z'],
  ['a local time after the change', 'America/New_York', '2026-03-08T10:00', '2026-03-08T14:00:00.000Z'],
  ['a local time the clock skips', 'America/New_York', '2026-03-08T02:30', '2026-03-08T07:30:00.000Z'],
  ['a local time that happens twice', 'America/New_York', '2026-11-01T01:30', '2026-11-01T05:30:00.000Z'],
  ['a day that ends where midnight is skipped', 'America/Santiago', '2026-09-05', '2026-09-06T03:59:59.999Z'],
  ['a day whose last hour repeats', 'America/Santiago', '2026-04-04', '2026-04-05T03:59:59.999Z'],
  ['a zone ahead of UTC', 'Asia/Tokyo', '2026-12-02', '2026-12-02T14:59:59.999Z'],
] as const) test(`due: ${name}`, async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board, store } = await setup(`due-${name.replaceAll(' ', '-')}`, zone ? { ownerTimeZone: zone } : {});
  const asked = await board.ask('a', 'Asked?', undefined, undefined, undefined, undefined, { due: raw });
  assert.equal(store.questions[asked.id].due, expected);
  const edited = await board.ask('b', 'Edited?');
  await board.setQuestionFacts(edited.id, { due: raw }, 'actor');
  assert.equal(store.questions[edited.id].due, expected);
});

test('a question due today by date alone is not overdue until the owner\'s day ends', async () => {
  clock.at = new Date('2026-12-03T05:00:00Z'); // 23:00 on Dec 2 in Mexico City
  const { board } = await setup('due-today', { ownerTimeZone: 'America/Mexico_City' });
  await board.ask('a', 'Today?', undefined, undefined, undefined, undefined, { due: '2026-12-02' });
  assert.equal(board.card('a')!.questions[0].priority.reason.code, 'due_24h');
  clock.at = new Date('2026-12-03T06:00:00Z'); await board.refresh();
  assert.equal(board.card('a')!.questions[0].priority.reason.code, 'due_overdue');
});

test('ownerTimeZone must be a known zone', () => {
  for (const ownerTimeZone of ['Nowhere/City', '', 5]) assert.throws(() => config({ ownerTimeZone } as Partial<Config>), /ownerTimeZone/);
  assert.equal(config({ ownerTimeZone: 'America/New_York' }).ownerTimeZone, 'America/New_York');
});

/** Questions by name, asked a minute apart (so the older one ranks first among equals). */
async function asker(name: string) {
  const at = new Date('2026-12-01T12:00:00Z').getTime() - 3600000;
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board, store } = await setup(name);
  const names = new Map<string, string>();
  const ask = async (key: string, card: string, facts: Record<string, unknown> = {}) => { const q = await board.ask(card, `${key}?`, undefined, undefined, undefined, undefined, { impact: 'internal', askedAt: new Date(at + names.size * 60000).toISOString(), ...facts }); names.set(q.id, key); return q; };
  return { board, store, ask, order: (ids: string[] = board.state.inboxQuestionOrder) => ids.map(id => names.get(id) ?? id).join(' '), items: () => board.state.inbox.map(item => item.cardId).join('') };
}

test('the question order crosses cards: a card\'s later question goes after another card\'s important one', async () => {
  const { board, ask, order, items } = await asker('global');
  await ask('c-later', 'c');
  await ask('a-later', 'a');
  await ask('a-urgent', 'a', { impact: 'production' });
  await ask('b-important', 'b', { due: due(100) });
  await ask('b-urgent', 'b', { due: due(5) });
  await board.deliver('d', 'Finished');
  assert.equal(items(), 'badc');
  assert.equal(order(), 'b-urgent a-urgent b-important c-later a-later');
});

test('the order of equal questions of one card is the card\'s own (the newest first), in that card\'s places', async () => {
  const { board, ask, order } = await asker('global-ties');
  await ask('a1', 'a'); await ask('b1', 'b'); await ask('a2', 'a');
  assert.deepEqual(board.state.inbox[0].questions.map(q => q.text), ['a2?', 'a1?']);
  assert.equal(order(), 'a2 b1 a1');
});

test('all the questions of a placed item keep the item\'s place in the question order', async () => {
  const { board, ask, order, items } = await asker('global-placed');
  await ask('a-urgent', 'a', { impact: 'production' }); await ask('a-later', 'a');
  await ask('b-important', 'b', { due: due(100) }); await ask('b-later', 'b');
  await ask('c-later', 'c'); await ask('c-important', 'c', { due: due(120) });
  await ask('d-later', 'd');
  assert.equal(items(), 'abcd');
  assert.equal(order(), 'a-urgent b-important c-important a-later b-later c-later d-later');
  await board.placeInbox({ id: 'c:d', position: 'top' });
  assert.equal(order(), 'd-later a-urgent b-important c-important a-later b-later c-later');
  await board.placeInbox({ id: 'c:c', before: 'c:b' });
  assert.equal(items(), 'dacb');
  assert.equal(order(), 'd-later a-urgent c-important c-later b-important a-later b-later');
  await board.placeInbox({ id: 'c:a', position: 'bottom' });
  assert.equal(items(), 'dcba');
  assert.equal(order(), 'd-later c-important c-later b-important b-later a-urgent a-later');
  await board.placeInbox({ ids: ['c:a', 'c:c', 'c:d'], position: 'auto' });
  assert.equal(order(), 'a-urgent b-important c-important a-later b-later c-later d-later');
});

test('questions of another machine take their place in the same order, and move like the rest', async () => {
  const { board, ask, order, items } = await asker('global-remote');
  await ask('a-urgent', 'a', { impact: 'production' }); await ask('b-later', 'b');
  const remote = await asker('global-remote-other');
  await remote.ask('c-important', 'c', { due: due(100) }); await remote.ask('c-later', 'c');
  const far = remote.board.state.inboxQuestionOrder;
  board.setRemoteState('far', remote.board.state);
  const state = () => board.publicState();
  assert.deepEqual(state().inbox.map(item => item.cardId), ['a', 'c', 'b']);
  assert.equal(order(state().inboxQuestionOrder), `a-urgent ${far[0]} b-later ${far[1]}`);
  const moved = await board.placeInbox({ id: 'c:c', position: 'top' });
  assert.deepEqual(moved.inbox.map(item => item.cardId), ['c', 'a', 'b']);
  assert.equal(order(moved.inboxQuestionOrder), `${far[0]} ${far[1]} a-urgent b-later`);
  assert.equal(items(), 'ab');
  assert.deepEqual(state().inbox.map(item => !!item.placed), [true, false, false]);
  await board.placeInbox({ id: 'c:c', position: 'auto' });
  assert.deepEqual(state().inbox.map(item => [item.cardId, !!item.placed]), [['a', false], ['c', false], ['b', false]]);
});

test('CLI validates missing fact flags before contacting the socket', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  await assert.rejects(() => run(process.execPath, [join(import.meta.dirname, '../../cli/forja'), 'ask', '--facts', 'id']), /ask --facts needs/);
  const help = await run(process.execPath, [join(import.meta.dirname, '../../cli/forja'), 'ask', '--help']);
  assert.match(help.stdout, /--due/); assert.match(help.stdout, /--amount/); assert.match(help.stdout, /--impact/);
  assert.match(help.stdout, /owner's time zone/);
});

test('CLI ask flags reach the socket and --facts edits an open question', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const socketPath = join(dir, 'cli.sock');
  const { board, store } = await setup('cli-facts', { agentSocket: socketPath, ownerTimeZone: 'America/Mexico_City' });
  const socket = await startAgentSocket(board);
  const http = createHttp(board); await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(http.address() as import('node:net').AddressInfo).port}`;
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const command = (...args: string[]) => run(process.execPath, [join(import.meta.dirname, '../../cli/forja'), 'ask', ...args], { env: { ...process.env, FORJA_AGENT_SOCKET: socketPath, FORJA_STRICT: '1' } });
  try {
    await assert.rejects(() => command('--session', 'a', '--amount', '-2 MXN', 'Bad?'), /invalid amount/);
    const created = await command('--session', 'a', '--due', '2026-12-02', '--amount', '10', 'USD', '--impact', 'money', 'Invoice?');
    const id = created.stdout.trim();
    assert.equal(store.questions[id].amount?.currency, 'USD');
    assert.equal(store.questions[id].due, '2026-12-03T05:59:59.999Z');
    await command('--session', 'a', '--facts', id, '--due', '', '--impact', 'internal');
    assert.equal(store.questions[id].due, undefined);
    assert.equal(store.questions[id].impact, 'internal');
    const changed = await fetch(`${base}/api/questions/${id}/facts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ due: '2026-12-03' }) });
    assert.equal(changed.status, 200);
    assert.equal((await changed.json()).due, '2026-12-04T05:59:59.999Z');
    const moved = await fetch(`${base}/api/inbox/place`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'c:a', position: 'top', shown: board.state.inbox.map(item => item.id) }) });
    assert.equal(moved.status, 200);
    const order = await moved.json();
    assert.equal(order.inbox[0].id, 'c:a');
    assert.deepEqual(order.inboxQuestionOrder, [id]);
    assert.deepEqual((await (await fetch(`${base}/api/state`)).json()).inboxQuestionOrder, [id]);
  } finally { await new Promise<void>(resolve => http.close(() => resolve())); await new Promise<void>(resolve => socket.close(() => resolve())); }
});

test('stale recheck is paced: at most perHour live deliveries per rolling hour, oldest first', async () => {
  clock.at = new Date('2026-12-01T12:00:00Z');
  const { board } = await setup('paced', { staleRecheck: { mode: 'live', days: 5, perHour: 2 } });
  const sent: string[] = [];
  (board as unknown as { messageToSession: (id: string, line: string) => Promise<void> }).messageToSession = async (_id, line) => { sent.push(line); };
  for (const [card, days] of [['a', 9], ['b', 7], ['c', 8]] as const) await board.ask(card, `Stale ${card}?`, undefined, undefined, undefined, `Stale ${card}`, { askedAt: new Date(clock.at.getTime() - days * 86400000).toISOString() });
  while ((board as unknown as { recheckRunning: boolean }).recheckRunning) await new Promise(resolve => setTimeout(resolve, 5));
  const pass = () => (board as unknown as { staleRecheckPass: () => Promise<void> }).staleRecheckPass();
  sent.length = 0; await pass();
  // The pass that already ran on ask may have used the budget; within one hour never more than two in total.
  const firstHour = board.auditSummary().staleRecheck.delivered;
  assert.equal(firstHour, 2);
  assert.ok(sent.length <= 2);
  clock.at = new Date(clock.at.getTime() + 30 * 60000); await pass();
  assert.equal(board.auditSummary().staleRecheck.delivered, 2, 'no third delivery inside the same hour');
  clock.at = new Date(clock.at.getTime() + 31 * 60000); await pass();
  assert.equal(board.auditSummary().staleRecheck.delivered, 3, 'the third goes out once the hour has passed');
});
