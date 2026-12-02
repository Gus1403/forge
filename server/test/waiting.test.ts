import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { tmux } from '../src/tmux.js';

// Card.waiting (docs/ref-api.md): the open questions other cards ask about work a card gave them, shown on the card that gave it.
delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-waiting-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
let dir: string, config: Config;
const now = new Date('2026-10-31T12:00:00Z');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-waiting-'));
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    boards: [{ id: 'programas', name: 'Programas', columns: ['Para ti', 'Trabajando', 'En reposo', 'Archivadas'], groups: ['you', 'working', 'rest', 'archived'], default: true },
      { id: 'clientes', name: 'Clientes', columns: ['Para ti', 'Trabajando', 'En reposo', 'Archivadas'], groups: ['you', 'working', 'rest', 'archived'], customers: true, match: ['^customer-'] }],
    agents: {}, sessionCwd: dir });
});
after(async () => { await tmux(config, ['kill-server']).catch(() => {}); if (dir) await rm(dir, { recursive: true, force: true }); });

test('a card shows the questions other cards say are about its work, and nothing else moves', async () => {
  const store = new Store(join(dir, 'state.json')); await store.load();
  let clock = now;
  const board = new BoardService(config, store, () => clock);
  const at = new Date(now.getTime() - 3600000).toISOString();
  const owes = (by: string) => [{ noteId: `n-${by}`, title: 'Encargo', at, by }];
  await store.set({ id: 'customer-001', kind: 'session', board: 'clientes', title: 'Módulo Alfa', updatedAt: at });
  await store.set({ id: 'customer-028', kind: 'session', board: 'clientes', title: 'Módulo Beta', updatedAt: at });
  // a session started for the customer's note (through an old session name, an alias) asks without --for;
  // a long-lived program owes the customer work and says so with --for; another one first asked by the customer
  // (requestedBy) now owes the other card and does not say whose work its question is about
  store.sessionAliases['customer-002'] = 'customer-001';
  await store.set({ id: 'prog-parser', kind: 'session', board: 'programas', title: 'Parser', startedBy: 'customer-002', pending: owes('customer-002'), updatedAt: at });
  await store.set({ id: 'prog-build', kind: 'session', board: 'programas', title: 'Build', pending: owes('customer-001'), updatedAt: at });
  await store.set({ id: 'prog-solo', kind: 'session', board: 'programas', title: 'Solo', updatedAt: at });
  await store.set({ id: 'prog-viejo', kind: 'session', board: 'programas', title: 'Viejo', requestedBy: 'customer-001', startedBy: 'customer-001', pending: owes('customer-028'), updatedAt: at });
  await board.refresh();
  const before = board.card('customer-001')!;
  assert.deepEqual(before.waiting, []);

  const html = join(dir, 'parser.html'); await writeFile(html, '<h1>Parser</h1>');
  const page = await board.ask('prog-parser', '¿Apruebas el cambio del parser?', 'Sí', undefined, html);
  const plain = await board.ask('prog-build', '¿Compilo con el perfil de pruebas?', undefined, undefined, undefined, undefined, { for: 'customer-001' });
  const guess = await board.ask('prog-build', '¿Y el resultado de la prueba?');
  const solo = await board.ask('prog-solo', '¿Algo sin cliente?');
  const other = await board.ask('prog-viejo', '¿Algo del otro cliente?');
  const own = await board.ask('customer-001', '¿Activo el modo por lotes?');
  await assert.rejects(board.ask('prog-solo', '¿Para nadie?', undefined, undefined, undefined, undefined, { for: 'customer-025' }), /invalid for/);
  await assert.rejects(board.ask('prog-solo', '¿Para mí?', undefined, undefined, undefined, undefined, { for: 'prog-solo' }), /invalid for/);
  await board.refresh();

  const customer = board.card('customer-001')!;
  const waiting = customer.waiting!;
  assert.deepEqual(waiting.map(q => [q.cardId, q.id]).sort(), [['prog-build', plain.id], ['prog-parser', page.id]].sort());
  // the same public question the asking card carries, page included, plus who asks
  const parser = board.card('prog-parser')!;
  assert.deepEqual(waiting.find(q => q.id === page.id), { ...parser.questions[0], cardId: 'prog-parser' });
  assert.equal(waiting.find(q => q.id === page.id)!.page?.state, 'tablero');
  // never guessed: not a question without --for from a long-lived program, not the first requester's, not the card's own
  assert.ok(!waiting.some(q => [own.id, solo.id, other.id, guess.id].includes(q.id)));
  assert.deepEqual(board.card('customer-028')!.waiting, []);
  assert.deepEqual(customer.questions.map(q => q.id), [own.id]);
  assert.deepEqual(board.card('prog-parser')!.waiting, []);
  // the customer card is placed by its own question only, and Para ti has each question once
  assert.equal(customer.questionsOpen, 1);
  assert.equal(board.state.inbox.find(item => item.cardId === 'customer-001')!.questions.length, 1);
  const inboxIds = board.state.inbox.flatMap(item => item.questions.map(q => q.id));
  assert.equal(inboxIds.filter(id => id === page.id).length, 1);
  assert.equal(inboxIds.filter(id => id === plain.id).length, 1);
  assert.equal(board.state.inbox.find(item => item.questions.some(q => q.id === page.id))!.cardId, 'prog-parser');

  // with its own question closed the customer card goes back to where it was: waiting questions do not move it
  await board.closeQuestion(own.id, 'obsolete'); await board.refresh();
  const quiet = board.card('customer-001')!;
  assert.equal(quiet.column, before.column); assert.equal(quiet.dot, before.dot); assert.equal(quiet.questionsOpen, 0);
  assert.equal(quiet.waiting!.length, 2);
  assert.ok(!board.state.inbox.some(item => item.cardId === 'customer-001'));

  // a closed question and an answered one (waiting for delivery) leave the list
  await board.closeQuestion(plain.id, 'obsolete');
  await board.answerQuestion(page.id, 'Sí');
  await board.refresh();
  assert.ok(store.questions[page.id].pendingAnswer || store.questions[page.id].closedAt);
  assert.deepEqual(board.card('customer-001')!.waiting, []);
  // derived only: never written to the state file
  assert.ok(!('waiting' in store.cards['customer-001']));

  // "Pedida por" follows the live work: a note given by another card points it there, a delivery that leaves nothing clears it
  const note = await board.note('Otro encargo', 'Haz esto');
  await board.addPending('prog-viejo', note, 'customer-001');
  assert.equal(board.card('prog-viejo')!.requestedBy, 'customer-001');
  clock = new Date(now.getTime() + 60000);
  await board.deliver('prog-viejo', 'Listo');
  assert.equal(board.card('prog-viejo')!.requestedBy, null);
});
