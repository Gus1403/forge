import { test } from 'node:test';
import assert from 'node:assert/strict';
import { column, place, type Facts } from '../src/turns.js';
import type { BoardConfig } from '../src/config.js';

const now = Date.parse('2026-10-17T12:00:00Z');
const ago = (minutes: number) => new Date(now - minutes * 60000).toISOString();
const work: BoardConfig = { id: 'work', name: 'Programs', columns: ['You', 'Working', 'Rest', 'Todo', 'Archived'], groups: ['you', 'working', 'rest', 'todo', 'archived'] };
const clients: BoardConfig = { id: 'clients', name: 'Clients', columns: ['You', 'Working', 'Rest', 'Archived'], groups: ['you', 'working', 'rest', 'archived'], customers: true };
const routines: BoardConfig = { id: 'routines', name: 'Routines', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], routines: true };
const base = (): Facts => ({ now, archived: false, question: null, terminalWaiting: false, screenWorking: false, workedAt: ago(10), workObserved: true, running: true, goneAt: null, delivery: null, seenAt: null, lastSaid: 'Last sentence.', customer: null, routine: null, note: null });

test('Programas rules 1-8 place from measured facts and respect turn boundaries', () => {
  const cases: [string, Partial<Facts>, string, string | null, boolean, string][] = [
    ['1 archived', { archived: true }, 'rest', 'closed', false, 'archived'],
    ['2 closed card stays archived', { question: { text: 'Choose?', at: ago(1) }, archived: true }, 'rest', 'closed', false, 'archived'],
    ['2 question overrides delivery', { question: { text: 'Choose?', at: ago(1) }, delivery: { reason: 'Done', at: ago(2) } }, 'you', 'question', true, 'you'],
    ['2 terminal prompt', { terminalWaiting: true }, 'you', 'question', true, 'you'],
    ['3 screen working', { screenWorking: true }, 'working', null, false, 'working'],
    // No timing grace: a historical work time alone does not keep the card working.
    ['4 a past work timestamp alone does not keep the session working', { workedAt: ago(1) }, 'rest', 'stopped', false, 'rest'],
    ['5 delivered after activity', { delivery: { reason: 'Done', at: ago(1) } }, 'you', 'finished', true, 'you'],
    ['6 stopped at 3 min', { workedAt: ago(3) }, 'rest', 'stopped', false, 'rest'],
    ['6 the owner\'s turn the moment the working line goes', { workedAt: ago(0.1) }, 'rest', 'stopped', false, 'rest'],
    ['6 an idle new or woken session never seen working is not working', { workedAt: ago(1), workObserved: false }, 'rest', 'stopped', false, 'rest'],
    ['6 opening the card while it worked does not swallow the stop that came after', { workedAt: ago(1), seenAt: ago(2) }, 'rest', 'stopped', false, 'rest'],
    ['6 opened after it stopped is seen', { workedAt: ago(4), seenAt: ago(3.5) }, 'rest', 'stopped', false, 'rest'],
    ['6 never seen working and opened: a status line redraw does not bring the dot back', { workedAt: ago(1), workObserved: false, seenAt: ago(5) }, 'rest', 'stopped', false, 'rest'],
    ['7 a program gone after the owner looked at it still gets its dot', { running: false, workedAt: ago(20), goneAt: ago(20), goneNoticedAt: ago(1), seenAt: ago(5) }, 'rest', 'closed', false, 'rest'],
    ['7 gone', { running: false, goneAt: ago(1) }, 'rest', 'closed', false, 'rest'],
    ['8 archived after week', { archived: true, workedAt: ago(8 * 24 * 60) }, 'rest', 'closed', false, 'archived'],
  ];
  for (const [name, facts, turn, why, dot, group] of cases) {
    const result = place('session', work, { ...base(), ...facts });
    assert.deepEqual([result.turn, result.why, result.dot, result.group], [turn, why, dot, group], name);
    assert.equal(column(work, result.group), work.groups.indexOf(group as typeof work.groups[number]), name);
  }
  assert.equal(place('session', work, { ...base(), workedAt: ago(3) }).line, 'Last sentence.');
  assert.equal(place('session', work, { ...base(), delivery: { reason: 'Done', at: ago(1) } }).line, 'Done');
});

test('seen clears finished, stopped and closed dots, while an open question stays in your turn', () => {
  for (const facts of [{ delivery: { reason: 'Done', at: ago(5) } }, { workedAt: ago(10) }, { running: false, goneAt: ago(5) }]) {
    const placed = place('session', work, { ...base(), ...facts, seenAt: ago(1) });
    assert.equal(placed.turn, 'rest'); assert.equal(placed.group, 'rest'); assert.equal(placed.dot, false);
  }
  const question = place('session', work, { ...base(), question: { text: 'Choose?', at: ago(5) }, seenAt: ago(1) });
  assert.deepEqual([question.turn, question.why, question.dot], ['you', 'question', true]);
});

test('owned work stays in Trabajando while an open decision remains actionable', () => {
  const placed = place('session', work, { ...base(), workActive: true, question: { text: 'Proceed?', at: ago(1) } });
  assert.deepEqual([placed.turn, placed.group, placed.dot], ['working', 'working', false]);
  const customer = place('session', clients, { ...base(), workActive: true, question: { text: 'Reply?', at: ago(1) } });
  assert.deepEqual([customer.turn, customer.group, customer.dot], ['working', 'working', false]);
  const routine = place('routine', routines, { ...base(), workActive: true, question: { text: 'Proceed?', at: ago(1) }, routine: { running: true, status: null, today: true, at: ago(1), summary: 'Running' } });
  assert.deepEqual([routine.turn, routine.group, routine.dot], ['working', 'working', false]);
});

test('a routine with live session work outside its formal run keeps its summary and question rule', () => {
  const routine = { running: false, status: 'ok' as const, today: true, at: ago(3), summary: 'Último resumen' };
  const working = place('routine', routines, { ...base(), routine, workActive: true });
  assert.deepEqual([working.turn, working.line, working.group], ['working', 'Último resumen', 'working']);
  const question = place('routine', routines, { ...base(), routine, workActive: false, question: { text: '¿Seguimos?', at: ago(1) } });
  assert.deepEqual([question.turn, question.why, question.line], ['you', 'question', '¿Seguimos?']);
});

test('pane agent identity stays with the outer CLI when it launches another agent', async () => {
  const { detectAgents } = await import('../src/agents.js');
  const { readFileSync } = await import('node:fs');
  const config = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  const found = await detectAgents(config, [{ pid: 101, command: 'bash' }], [
    { pid: 101, ppid: 1, comm: 'bash', args: 'bash' },
    { pid: 102, ppid: 101, comm: 'claude', args: 'claude --model outer' },
    { pid: 103, ppid: 102, comm: 'claude', args: 'claude --model nested' },
  ]);
  assert.equal(found.get(101)?.pid, 102);
});

test('a CLI started through a launcher is identified by its native process, which holds its files', async () => {
  const { detectAgents } = await import('../src/agents.js');
  const { readFileSync } = await import('node:fs');
  const config = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  const found = await detectAgents(config, [{ pid: 201, command: 'node' }], [
    { pid: 201, ppid: 1, comm: 'node', args: 'node /usr/bin/codex -m gpt-6-sol' },
    { pid: 202, ppid: 201, comm: 'codex', args: '/usr/lib/node_modules/@openai/codex/vendor/bin/codex -m gpt-6-sol' },
    { pid: 203, ppid: 202, comm: 'codex', args: 'codex exec nested' },
  ]);
  assert.deepEqual([found.get(201)?.kind, found.get(201)?.pid, found.get(201)?.model], ['codex', 202, 'gpt-6-sol']);
});

test('Clientes rules 1-4 use unanswered chat age and keep its dot after seen', () => {
  const customer = (minutes: number, lastFrom: 'customer' | 'us' = 'customer') => ({ lastFrom, lastAt: ago(minutes), lastText: 'Can you help?', waitingSince: ago(minutes) });
  const cases: [string, Partial<Facts>, string, string | null, boolean, string][] = [
    ['1 question', { question: { text: 'Decision?', at: ago(5) } }, 'you', 'question', true, 'you'],
    ['2 waiting ten minutes', { customer: customer(10), seenAt: ago(1), workedAt: ago(30) }, 'you', 'customer', true, 'you'],
    ['2 owner moved that waiting message to rest', { customer: customer(10), dismissedCustomerAt: ago(10), workedAt: ago(30) }, 'rest', null, false, 'rest'],
    ['2 a newer customer message waits again', { customer: customer(10), dismissedCustomerAt: ago(20), workedAt: ago(30) }, 'you', 'customer', true, 'you'],
    ['2 the session worked after the message (it read it and chose)', { customer: customer(10), workedAt: ago(5) }, 'rest', null, false, 'rest'],
    ['2 waiting nine minutes', { customer: customer(9) }, 'rest', null, false, 'rest'],
    ['2 no recent unanswered message (hook gave no waitingSince) is not waiting', { customer: { lastFrom: 'customer' as const, lastAt: ago(8 * 24 * 60), lastText: '(message)' }, workedAt: null }, 'rest', null, false, 'archived'],
    ['2 answered', { customer: customer(12, 'us') }, 'rest', null, false, 'rest'],
    ['3 working', { screenWorking: true, customer: customer(1, 'us') }, 'working', null, false, 'working'],
    ['4 dormant', { customer: customer(3 * 24 * 60, 'us') }, 'rest', null, false, 'archived'],
    ['4 recent', { customer: customer(3 * 24 * 60 - 1, 'us') }, 'rest', null, false, 'rest'],
  ];
  for (const [name, facts, turn, why, dot, group] of cases) {
    const placed = place('session', clients, { ...base(), ...facts });
    assert.deepEqual([placed.turn, placed.why, placed.dot, placed.group], [turn, why, dot, group], name);
  }
});

test('Rutinas working, needs, failed, missed, done and rest have one signal each', () => {
  const rows: [boolean, NonNullable<Facts['routine']>['status'], boolean, string, string | null, boolean][] = [
    [true, null, true, 'working', null, false],
    [false, 'needs', true, 'you', 'done', true],
    [false, 'failed', true, 'rest', 'failed', false],
    [false, 'missed', true, 'rest', 'missed', false],
    [false, 'ok', true, 'you', 'done', true],
    [false, 'ok', false, 'rest', null, false],
  ];
  for (const [running, status, today, turn, why, dot] of rows) {
    const placed = place('routine', routines, { ...base(), routine: { running, status, today, at: ago(1), summary: 'Daily result' } });
    assert.deepEqual([placed.turn, placed.why, placed.dot], [turn, why, dot]);
  }
  const seen = place('routine', routines, { ...base(), seenAt: new Date(now).toISOString(), routine: { running: false, status: 'ok', today: true, at: ago(1), summary: 'Done' } });
  assert.equal(seen.dot, false);
});

test('notes have no owner signal while awaiting a route', () => {
  const note = { title: 'Investigate', createdAt: ago(5) };
  const newNote = place('note', work, { ...base(), note });
  assert.deepEqual([newNote.turn, newNote.group, newNote.dot, newNote.why], ['rest', 'rest', false, 'note']);
  const seenNote = place('note', work, { ...base(), note, seenAt: ago(1) });
  assert.deepEqual([seenNote.turn, seenNote.group, seenNote.dot, seenNote.why], ['rest', 'rest', false, 'note']);
});

test('Claude working pattern in the example config matches the 2.1.30x working line, not the done line', async () => {
  const { readFileSync } = await import('node:fs');
  const example = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  const pattern = new RegExp(example.agents.claude.workingPattern);
  for (const line of ['✶ Incubating… (17s · ↓ 903 tokens)', '✻ Channeling… (4m 2s · ↓ 17.3k tokens)', 'earlier text\n  ✢ Clauding… (1m 13s · thinking)']) assert.ok(pattern.test(line), line);
  for (const line of ['✻ Churned for 1m 45s · done 3:01 PM', '● Ya tengo el estado… (ver abajo)', '  ◯ general-purpose  Summarizing samples 9m 1']) assert.ok(!pattern.test(line), line);
});

// The card reads the end of the session's last message, where it asks.
test('the card reads the end of the last message above the prompt, never the agent list or a notice', async () => {
  const { paneHints } = await import('../src/cards.js');
  const screen = ['● Bash(npm test)', '● The report is ready. Details below.', '● Compacted while idle, before the prompt cache expired', '──────', '❯ ', '──────', '  Opus 5.5 | ctx: 10k/1000k (1%)', '  ● main', '  ◯ general-purpose  Reviewing 9m'].join('\n');
  assert.equal(paneHints(screen, 'claude').said, 'The report is ready. Details below.');
  // A long wrapped message ends with its request; the parser must keep that ending.
  const asks = ['● Tarjeta del tablero anotada; el cambio del parser está listo para revisar.', '  Sigue abierto el caso de prueba para archivos grandes y rutas con espacios.', '  Es un cambio en el módulo de importación y necesita una corrida de pruebas,', '  así que ejecuta la prueba con el perfil sintético y comparte el resultado.', '✻ Crunched for 12s · done 1:17 AM', '❯ '].join('\n');
  // A spinner line under the message is not part of it.
  assert.equal(paneHints(['● Listo, ya quedó.', '', '· Stewing… (3s)', '❯ '].join('\n'), 'claude').said, 'Listo, ya quedó.');
  assert.equal(paneHints(asks, 'claude').said, 'Es un cambio en el módulo de importación y necesita una corrida de pruebas, así que ejecuta la prueba con el perfil sintético y comparte el resultado.');
  const { lastSentence } = await import('../src/links.js');
  assert.equal(lastSentence('Listo, ya quedó.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n¿Te parece? Si sí, dame GO y lo hago completo.'), '¿Te parece? Si sí, dame GO y lo hago completo.');
  assert.equal(lastSentence('Hecho:\n- uno\n- **dos**, con detalle'), 'dos, con detalle');
  // review 2d2acdb: a long ending keeps its URL and decimal whole; a table-only message says its last row; code is skipped
  const long = 'x'.repeat(210);
  assert.equal(lastSentence(`${long}. Abre https://example.com/w/abc`), 'Abre https://example.com/w/abc');
  assert.equal(lastSentence(`${long}. El monto es 39.99 USD.`), 'El monto es 39.99 USD.');
  assert.equal(lastSentence('| a | b |\n|---|---|\n| 1 | 2 |'), '1 · 2');
  assert.equal(lastSentence('Listo.\n\n```sh\nnpm test\n```'), 'Listo.');
  const { pageAsk } = await import('../src/cards.js');
  assert.deepEqual(pageAsk('sample-quality: https://erp.example.com/w/abc'), { text: 'Página para decidir: sample quality', url: 'https://erp.example.com/w/abc' });
  assert.deepEqual(pageAsk('Tablero: todo lo que está en curso: https://erp.example.com/w/x'), { text: 'Página para decidir: Tablero: todo lo que está en curso', url: 'https://erp.example.com/w/x' });
  // a long description before the link (real ask, 17-oct) is still the page's name
  const described = 'Subir una imagen a la Biblioteca tarda hasta 24 s y a veces falla. Propuesta con la pantalla real (Hoy / Propuesta), 3 filas, Si / No / Cambiar';
  assert.deepEqual(pageAsk(`${described}: https://erp.example.com/w/q`), { text: `Página para decidir: ${described}`, url: 'https://erp.example.com/w/q' });
  assert.deepEqual(pageAsk('¿Lo mando? Ver https://a.example/x y https://b.example/y'), { text: '¿Lo mando? Ver https://a.example/x y https://b.example/y' });
});

// 17-oct: homes 2 to 6 link their projects folder to ~/.claude/projects; the board refused it, so 22 cards had no
// transcript (no last message, no resume id for Despertar). A link to another configured home's real folder is read;
// a link anywhere else is still refused.
test('a home whose conversations folder links to another configured home is read; any other link is refused', async () => {
  const { mkdtemp, mkdir, writeFile, symlink, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { transcriptFacts } = await import('../src/links.js');
  const base = await mkdtemp(join(tmpdir(), 'forja-homes-'));
  try {
    const main = join(base, '.fake'), shared = join(base, '.fake-3'), stray = join(base, '.fake-4'), elsewhere = join(base, 'elsewhere');
    await mkdir(join(main, 'projects', 'p'), { recursive: true }); await mkdir(join(elsewhere, 'p'), { recursive: true });
    for (const home of [shared, stray]) await mkdir(join(home, 'sessions'), { recursive: true });
    await symlink(join(main, 'projects'), join(shared, 'projects')); await symlink(elsewhere, join(stray, 'projects'));
    const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Listo. ¿Lo publico?' }] } }) + '\n';
    await writeFile(join(main, 'projects', 'p', 'conv-3.jsonl'), line); await writeFile(join(elsewhere, 'p', 'conv-4.jsonl'), line);
    await writeFile(join(shared, 'sessions', '101.json'), JSON.stringify({ sessionId: 'conv-3' })); await writeFile(join(stray, 'sessions', '102.json'), JSON.stringify({ sessionId: 'conv-4' }));
    const config = { agents: { fake: { label: 'Fake', process: 'fake', models: [], homesGlob: join(base, '.fake*'), homeEnv: 'FAKE_HOME', launch: 'fake' } }, linkHosts: [], fileRoots: [] } as never;
    assert.deepEqual(await transcriptFacts(config, shared, 101).then(f => [f.id, f.lastText]), ['conv-3', 'Listo. ¿Lo publico?']);
    assert.equal((await transcriptFacts(config, stray, 102)).lastText, '');
  } finally { await rm(base, { recursive: true, force: true }); }
});

// 17-oct: an id the cached index did not know returned nothing for up to 2 min (a new or resumed conversation);
// now it rebuilds the index, at most every 10 s.
test('a conversation created after the index was built is found on the next read after 10 s, not 2 min', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { transcriptById } = await import('../src/links.js');
  const home = await mkdtemp(join(tmpdir(), 'forja-index-'));
  try {
    await mkdir(join(home, 'projects', 'p'), { recursive: true });
    const say = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n';
    await writeFile(join(home, 'projects', 'p', 'old-1.jsonl'), say('Old.'));
    const config = { agents: {}, linkHosts: [], fileRoots: [] } as never;
    assert.equal((await transcriptById(config, home, 'old-1')).lastText, 'Old.');
    await writeFile(join(home, 'projects', 'p', 'new-1.jsonl'), say('New one.'));
    await new Promise(resolve => setTimeout(resolve, 10100));
    assert.equal((await transcriptById(config, home, 'new-1')).lastText, 'New one.');
  } finally { await rm(home, { recursive: true, force: true }); }
});
