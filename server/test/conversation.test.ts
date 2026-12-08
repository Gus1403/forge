import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, writeFile, appendFile, rename, rm, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { tmux, key } from '../src/tmux.js';
import { liveText, shadowMath } from '../src/conversation.js';
import { parseClaudeScreen } from '../src/conversation-parity.js';
import { procStart } from '../src/agents.js';
import { normalizeClaude, normalizeCodex } from '../../shared/transcript.mjs';
import { chunkedUpload } from './upload.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-conversation-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const line = (row: object) => JSON.stringify(row) + '\n';
const sessionTwo = `session-two-${randomUUID()}`;
const user = (n: number) => ({ type: 'user', uuid: `u-${n}`, timestamp: new Date(1730000000000 + n * 1000).toISOString(), message: { content: `Turno ${n}` } });
const assistant = (n: number, value = `Respuesta ${n}`) => ({ type: 'assistant', uuid: `a-${n}`, timestamp: new Date(1730000000000 + n * 1000 + 500).toISOString(), message: { id: `msg-${n}`, content: [{ type: 'text', text: value }] } });
let dir: string, home: string, file: string, config: Config, board: BoardService, server: ReturnType<typeof createHttp>, base: string;
async function api(path: string, method = 'GET', body?: object) {
  const result = await fetch(base + path, { method, headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: result.status, data: await result.json() };
}
async function nextFrame(reader: ReadableStreamDefaultReader<Uint8Array>, match: string, timeout = 5000) {
  const deadline = Date.now() + timeout;
  let raw = '';
  while (Date.now() < deadline) {
    const value = await Promise.race([reader.read(), wait(Math.max(1, deadline - Date.now())).then(() => { throw new Error('SSE timeout'); })]);
    if (value.done) throw new Error('SSE closed');
    raw += Buffer.from(value.value).toString();
    const frames = raw.split('\n\n');
    raw = frames.pop() || '';
    for (const frame of frames) if (frame.includes(match)) return frame;
  }
  throw new Error('SSE timeout');
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-conversation-'));
  home = join(dir, '.claude-7');
  await mkdir(join(home, 'sessions'), { recursive: true });
  await mkdir(join(home, 'projects', 'sample'), { recursive: true });
  const fake = join(dir, 'fakeclaude');
  await writeFile(fake, `#!${process.execPath}\n` + await readFile(join(import.meta.dirname, 'fixtures', 'fake-claude.mjs'), 'utf8'));
  await chmod(fake, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: fake, workingPattern: 'esc to interrupt' },
      codex: { label: 'Codex', process: 'fakecodex', models: ['test'], homesGlob: join(dir, '.codex-none'), homeEnv: 'CODEX_HOME', launch: join(dir, 'fakecodex'), workingPattern: 'esc to interrupt' } }, sessionCwd: dir });
  await writeFile(join(dir, 'fakecodex'), '#!/bin/sh\nwhile IFS= read -r line; do printf "%s\\n" "$line"; done\n');
  await chmod(join(dir, 'fakecodex'), 0o755);
  await tmux(config, ['new-session', '-d', '-s', 'convo', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' FAKE_CLAUDE_LOG='${join(dir, 'convo.keys')}' '${fake}'`]);
  const store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store); await board.refresh();
  const pid = board.conversationSource('convo')?.pid;
  assert.ok(pid);
  await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: 'session-one' }));
  file = join(home, 'projects', 'sample', 'session-one.jsonl');
  await writeFile(file, Array.from({ length: 5 }, (_, i) => line(user(i + 1)) + line(assistant(i + 1))).join(''));
  server = createHttp(board);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>(resolve => server?.close(() => resolve()));
  await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('normalizer covers redacted Claude kinds and keeps the Codex path', () => {
  const at = '2026-10-19T00:00:00Z';
  const records: any[] = [
    { type: 'user', uuid: 'meta', isMeta: true, timestamp: at, message: { content: 'hidden' } },
    { type: 'user', uuid: 'u1', timestamp: at, message: { content: 'Hola user@example.com' } },
    { type: 'assistant', uuid: 'a1', timestamp: at, message: { id: 'm1', content: [{ type: 'thinking', thinking: 'private thought' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: at, message: { id: 'm1', content: [{ type: 'text', text: 'Respuesta' }] } },
    { type: 'assistant', uuid: 'a3', timestamp: at, message: { id: 'm1', content: [{ type: 'tool_use', id: 'tool1', name: 'Bash', input: { description: 'Listar' } }] } },
    { type: 'user', uuid: 'r1', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'tool1', content: 'ok', is_error: false }] } },
    { type: 'assistant', uuid: 'a4', timestamp: at, message: { content: [{ type: 'tool_use', id: 'tool2', name: 'Edit', input: { file_path: 'demo.txt', old_string: 'old', new_string: 'new' } }] } },
    { type: 'user', uuid: 'r2', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'tool2', content: 'done' }] }, toolUseResult: { structuredPatch: [{ oldStart: 1, newStart: 1, lines: ['-old', '+new'] }] } },
    { type: 'assistant', uuid: 'a5', timestamp: at, message: { content: [{ type: 'tool_use', id: 'tool3', name: 'AskUserQuestion', input: { questions: [{ question: '¿Sí?', options: [{ label: 'Sí' }] }] } }] } },
    { type: 'user', uuid: 'r3', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'tool3', content: 'Sí' }] }, toolUseResult: { answers: { '¿Sí?': 'Sí' } } },
    { type: 'assistant', uuid: 'a6', timestamp: at, message: { content: [{ type: 'tool_use', id: 'tool4', name: 'Agent', input: { description: 'Investigar' } }] } },
    { type: 'user', uuid: 'r4', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'tool4', content: 'Hecho' }] } },
    { type: 'system', uuid: 'compact', timestamp: at, subtype: 'compact_boundary' },
    { type: 'user', uuid: 'summary', timestamp: at, isCompactSummary: true, message: { content: 'hidden summary' } },
    { type: 'assistant', uuid: 'error', timestamp: at, isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API failed' }] } },
  ];
  const events = normalizeClaude(records).events;
  assert.deepEqual(events.map(event => event.k), ['user', 'thinking', 'text', 'tool', 'edit', 'question', 'agent', 'compact', 'error']);
  assert.ok(!JSON.stringify(events).includes('user@example.com'));
  assert.deepEqual((events.find(event => event.k === 'edit')?.hunks as any[])[0].lines, ['-old', '+new']);
  assert.deepEqual(events.find(event => event.k === 'question')?.answers, { '¿Sí?': 'Sí' });
  assert.equal(events.find(event => event.k === 'agent')?.status, 'done');
  assert.deepEqual(normalizeClaude(records).events.map(event => event.id), events.map(event => event.id));
  assert.equal(normalizeCodex([{ type: 'event_msg', timestamp: at, payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'codex1', content: [{ type: 'text', text: 'Hola' }] } } }]).events[0].k, 'user');
});

test('owner user bubbles show uploaded filenames and image counts, never upload paths', () => {
  const path = '/tmp/example/state/uploads/20261113/123e4567-8a61-4d28-8e8e-0e91604ad434-note.txt';
  const prompt = `${path}\nRead the attached text file.`;
  const claude = normalizeClaude([{ type: 'user', uuid: 'upload-1', timestamp: '2026-11-13T02:00:00Z', message: { content: [{ type: 'text', text: prompt }, { type: 'image', source: { type: 'base64', data: 'ignored' } }] } }]).events.find(event => event.k === 'user');
  const codex = normalizeCodex([{ type: 'event_msg', timestamp: '2026-11-13T02:00:00Z', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'upload-2', content: [{ type: 'text', text: prompt }, { type: 'localImage', path }] } } }]).events.find(event => event.k === 'user');
  for (const event of [claude, codex]) { assert.ok(event); assert.match(String(event.text), /note\.txt/); assert.match(String(event.text), /Read the attached/); assert.doesNotMatch(String(event.text), /\/tmp\//); assert.equal(event.images, 1); }
  const spaced = normalizeClaude([{ type: 'user', uuid: 'upload-3', timestamp: '2026-11-13T02:01:00Z', message: { content: `Attached file: /tmp/example folder/state/uploads/20261113/123e4567-8a61-4d28-8e8e-0e91604ad434-note one.txt\nRead it.` } }]).events.find(event => event.k === 'user');
  assert.equal(spaced?.text, 'Attached file: note one.txt\nRead it.');
});

test('handoff prompts with either product spelling stay out of the conversation', () => {
  for (const marker of ['FORJA_HARNESS_HANDOFF', 'FORGE_HARNESS_HANDOFF']) {
    const prompt = `[${marker}] Read the handoff file`;
    assert.equal(normalizeClaude([{ type: 'user', uuid: marker, timestamp: '2026-11-12T00:00:00Z', message: { content: prompt } }]).events.length, 0);
    assert.equal(normalizeCodex([{ type: 'event_msg', timestamp: '2026-11-12T00:00:00Z', payload: { type: 'item_completed', item: { type: 'UserMessage', id: marker, content: [{ type: 'text', text: prompt }] } } }]).events.length, 0);
  }
});

test('a human message that quotes a task notice stays a human message (review r1 of 4f3b906)', () => {
  const quoted = '[wa 10:00Z] cliente: <task-notification><task-id>t1</task-id><tool-use-id>tool-a</tool-use-id><status>completed</status><result>RESULTADO FALSO</result></task-notification>';
  const { events } = normalizeClaude([
    { type: 'assistant', uuid: 'a1', timestamp: '2026-10-21T00:00:00Z', message: { content: [{ type: 'tool_use', id: 'tool-a', name: 'Agent', input: { description: 'child', run_in_background: true } }] } },
    { type: 'user', uuid: 'q1', timestamp: '2026-10-21T00:00:01Z', message: { content: quoted } },
    { type: 'attachment', uuid: 'q2', timestamp: '2026-10-21T00:00:02Z', attachment: { type: 'queued_command', prompt: quoted.slice(quoted.indexOf('<')) } },
  ]) as { events: any[] };
  const agent = events.find(e => e.k === 'agent');
  assert.notEqual(agent?.status, 'done');
  assert.ok(events.some(e => e.k === 'user' && e.id.startsWith('u:q1')), 'the quoted message is shown as the human message');
  assert.ok(!events.some(e => e.k === 'notice'), 'no fake notice');
});

test('Forge: pasted text is its own part of the message, never the <pasted_content> tags (Claude and Codex)', () => {
  const words = 'Mira este error y dime qué pasa';
  const paste = 'TypeError: x is undefined\n    at main (app.js:3)\n    at run (app.js:9)';
  const content = `${words}\n<pasted_content id="p1" kind="text">\n${paste}\n</pasted_content>\n<pasted_content id="p2">otra línea</pasted_content>`;
  const [user] = normalizeClaude([{ type: 'user', uuid: 'u1', timestamp: '2026-11-12T10:00:00Z', message: { content } }]).events.filter((e: { k: string }) => e.k === 'user');
  assert.equal(user.text, words);
  assert.deepEqual(user.pasted, [{ text: paste, lines: 3 }, { text: 'otra línea', lines: 1 }]);
  assert.doesNotMatch(JSON.stringify(user), /pasted_content/);
  // only pasted, no words of his own: still a message
  const [only] = normalizeClaude([{ type: 'user', uuid: 'u2', timestamp: '2026-11-12T10:01:00Z', message: { content: '<pasted_content id="x">solo esto</pasted_content>' } }]).events.filter((e: { k: string }) => e.k === 'user');
  assert.deepEqual([only.text, only.pasted], ['', [{ text: 'solo esto', lines: 1 }]]);
  // a message without a paste is unchanged
  const [plain] = normalizeClaude([{ type: 'user', uuid: 'u3', timestamp: '2026-11-12T10:02:00Z', message: { content: 'sin pegar nada\ndos líneas' } }]).events.filter((e: { k: string }) => e.k === 'user');
  assert.equal(plain.text, 'sin pegar nada\ndos líneas');
  assert.equal(plain.pasted, undefined);
  const codex = normalizeCodex([{ type: 'event_msg', timestamp: '2026-11-12T10:03:00Z', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'cu1', content: [{ type: 'text', text: content }] } } }]).events.filter((e: { k: string }) => e.k === 'user');
  assert.equal(codex[0].text, words);
  assert.equal((codex[0].pasted as unknown[]).length, 2);
  // Claude Code closes the block with the id inside the closing tag
  const [closed] = normalizeClaude([{ type: 'user', uuid: 'u3', timestamp: '2026-11-12T10:02:00Z', message: { content: 'antes\n<pasted_content id="9061">\ntexto pegado\n</pasted_content id="9061">\n\n después' } }]).events.filter((e: { k: string }) => e.k === 'user');
  assert.doesNotMatch(JSON.stringify(closed), /pasted_content/);
  assert.equal((closed.pasted as unknown[]).length, 1);
  assert.match(String(closed.text), /antes[\s\S]*después/);
});

test('every Claude session card has the conversation, the general switch gates it, and it pages by human turns without repeated ids', async () => {
  // no per-card switch: a Claude session card has the view from the start, and the old switch route is gone
  assert.equal(board.card('convo')?.conversation, true);
  assert.equal((await api('/api/cards/convo/conversation', 'POST', { on: false })).status, 404);
  assert.equal(board.card('convo')?.conversation, true);
  await appendFile(file, line({ type: 'assistant', uuid: 'tool-private', timestamp: '2026-10-19T00:00:00Z', message: { content: [{ type: 'tool_use', id: 'tool-private', name: 'Bash', input: { description: 'Verificar' } }] } })
    + line({ type: 'user', uuid: 'result-private', timestamp: '2026-10-19T00:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-private', content: 'token=SYNTHETIC_TEST_VALUE', is_error: false }] } })
    + line({ type: 'assistant', uuid: 'thinking-private', timestamp: '2026-10-19T00:00:02Z', message: { content: [{ type: 'thinking', thinking: 'private thought' }] } }));
  const first = await api('/api/cards/convo/conversation?limit=2');
  assert.equal(first.status, 200);
  const tool = first.data.events.find((event: any) => event.k === 'tool');
  assert.equal(tool.status, 'done');
  assert.equal(tool.out, 'token=[oculto]'); // public detail is redacted before delivery
  assert.ok(!JSON.stringify(first.data).includes('SYNTHETIC_TEST_VALUE'));
  assert.equal(first.data.events.find((event: any) => event.k === 'thinking')?.text, undefined);
  assert.deepEqual(first.data.events.filter((event: any) => event.k === 'user').map((event: any) => event.text), ['Turno 4', 'Turno 5']);
  assert.ok(first.data.before);
  const second = await api(`/api/cards/convo/conversation?limit=2&before=${encodeURIComponent(first.data.before)}`);
  assert.deepEqual(second.data.events.filter((event: any) => event.k === 'user').map((event: any) => event.text), ['Turno 2', 'Turno 3']);
  assert.equal(new Set([...first.data.events, ...second.data.events].map((event: any) => event.id)).size, first.data.events.length + second.data.events.length);
  const third = await api(`/api/cards/convo/conversation?limit=2&before=${encodeURIComponent(second.data.before)}`);
  assert.deepEqual(third.data.events.filter((event: any) => event.k === 'user').map((event: any) => event.text), ['Turno 1']);
  assert.equal(third.data.before, null);
  config.conversation!.enabled = false;
  await board.refresh();
  assert.equal(board.card('convo')?.conversation, false);
  assert.equal((await api('/api/cards/convo/conversation')).status, 409);
  assert.equal((await fetch(base + '/api/events?conversation=convo')).status, 409);
  config.conversation!.enabled = true;
  await board.refresh();
  await board.refresh();
  // back with the general switch, by the rule alone
  assert.equal(board.card('convo')?.conversation, true);
  assert.equal((await api('/api/cards/convo/conversation')).status, 200);
  assert.equal((await api('/api/cards/missing/conversation')).status, 404);
  // a state file from before keeps an old "off" preference on the card: the rule ignores it
  await board.store.set({ ...board.store.cards.convo!, conversation: false });
  await board.refresh();
  assert.equal(board.card('convo')?.conversation, true);
  // a name reused by a new session (a session that slept and woke) has it too: the identity reset drops nothing it needs
  const fake = join(dir, 'fakeclaude');
  await tmux(config, ['new-session', '-d', '-s', 'reuse', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' '${fake}'`]);
  try {
    for (let i = 0; i < 40 && !board.card('reuse')?.sessionId; i++) { await board.refresh(); await wait(100); }
    const firstId = board.card('reuse')?.sessionId;
    assert.equal(board.card('reuse')?.conversation, true);
    await tmux(config, ['kill-session', '-t', 'reuse']);
    await tmux(config, ['new-session', '-d', '-s', 'reuse', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' '${fake}'`]);
    for (let i = 0; i < 40 && !(board.card('reuse')?.sessionId && board.card('reuse')?.sessionId !== firstId && board.card('reuse')?.agent === 'claude'); i++) { await board.refresh(); await wait(100); }
    assert.notEqual(board.card('reuse')?.sessionId, firstId);
    assert.equal(board.card('reuse')?.conversation, true);
  } finally { await tmux(config, ['kill-session', '-t', 'reuse']).catch(() => {}); await board.refresh(); }
  // a Codex session card has only its terminal
  await tmux(config, ['new-session', '-d', '-s', 'cdx', '-c', dir, `exec '${join(dir, 'fakecodex')}'`]);
  try {
    for (let i = 0; i < 40 && board.card('cdx')?.agent !== 'codex'; i++) { await board.refresh(); await wait(100); }
    assert.equal(board.card('cdx')?.agent, 'codex');
    assert.equal(board.card('cdx')?.conversation, false);
    assert.equal((await api('/api/cards/cdx/conversation')).status, 409);
    assert.equal((await api('/api/cards/cdx/conversation/status')).status, 409);
    assert.equal((await fetch(base + '/api/events?conversation=cdx')).status, 409);
  } finally { await tmux(config, ['kill-session', '-t', 'cdx']).catch(() => {}); await board.refresh(); }
});

test('a running session whose transcript is not written yet answers an empty pending page, then its turns', async () => {
  const fake = join(dir, 'fakeclaude');
  await tmux(config, ['new-session', '-d', '-s', 'convo-new', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' '${fake}'`]);
  try {
    let pid: number | undefined;
    for (let i = 0; i < 100 && !pid; i++) { await board.refresh(); pid = board.conversationSource('convo-new')?.pid; if (!pid) await wait(50); }
    assert.ok(pid);
    const session = `session-new-${randomUUID()}`;
    await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: session }));
    await board.refresh();
    const empty = await api('/api/cards/convo-new/conversation?limit=20');
    assert.equal(empty.status, 200, JSON.stringify(empty.data));
    assert.deepEqual(empty.data, { events: [], before: null, after: null, live: null, pending: true });
    await writeFile(join(home, 'projects', 'sample', `${session}.jsonl`), line(user(1)) + line(assistant(1)));
    const page = await api('/api/cards/convo-new/conversation?limit=20');
    assert.equal(page.status, 200);
    assert.deepEqual(page.data.events.filter((event: any) => event.k === 'user').map((event: any) => event.text), ['Turno 1']);
    assert.equal(page.data.pending, undefined);
  } finally { await tmux(config, ['kill-session', '-t', '=convo-new:']).catch(() => {}); await board.refresh(); }
});

test('a watcher opened on an existing partial line completes that same event', async () => {
  await appendFile(file, line(assistant(12, 'Ya estaba incompleta')).slice(0, -1));
  const stream = await fetch(base + '/api/events?conversation=convo');
  const reader = stream.body!.getReader();
  await nextFrame(reader, 'event: state');
  await appendFile(file, '\n');
  assert.ok((await nextFrame(reader, 'Ya estaba incompleta')).includes('event: conversation'));
  await reader.cancel();
});

test('SSE waits for a newline, pushes within a second, handles replacement and skips an oversized line', async () => {
  const stream = await fetch(base + '/api/events?conversation=convo');
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  await nextFrame(reader, 'event: state');
  const partial = line(assistant(6, 'Bloque nuevo'));
  await appendFile(file, partial.slice(0, -1));
  await wait(650);
  const started = Date.now();
  await appendFile(file, '\n');
  const frame = await nextFrame(reader, 'Bloque nuevo');
  assert.ok(frame.includes('event: conversation'));
  assert.ok(Date.now() - started < 1000, `append latency ${Date.now() - started}ms`);
  const latencies: number[] = [];
  for (let index = 0; index < 20; index++) {
    const at = Date.now();
    await appendFile(file, line(assistant(100 + index, `Pulso ${index}`)));
    await nextFrame(reader, `Pulso ${index}`);
    latencies.push(Date.now() - at);
  }
  const sorted = [...latencies].sort((a, b) => a - b);
  const p95 = sorted[Math.ceil(sorted.length * .95) - 1];
  console.log(`CONVERSATION_LATENCY_MS n=${latencies.length} p50=${sorted[9]} p95=${p95} max=${sorted.at(-1)}`);
  assert.ok(p95 < 1000, `append p95 ${p95}ms`);
  await rename(file, file + '.old');
  await writeFile(file, line(assistant(7, 'Tras reemplazo')));
  assert.ok((await nextFrame(reader, 'Tras reemplazo')).includes('conversation'));
  await appendFile(file, 'x'.repeat(20 * 1024 * 1024 + 1) + '\n' + line(assistant(8, 'Después de línea grande')));
  assert.ok((await nextFrame(reader, 'Después de línea grande', 12000)).includes('conversation'));
  await reader.cancel();
  const again = await fetch(base + '/api/events?conversation=convo');
  const secondReader = again.body!.getReader();
  await nextFrame(secondReader, 'event: state');
  await appendFile(file, line(assistant(8, 'Después de línea grande')) + line(assistant(9, 'Solo una vez')));
  const newFrame = await nextFrame(secondReader, 'Solo una vez');
  const pushed = JSON.parse(newFrame.split('data: ')[1]);
  assert.deepEqual(pushed.events.map((event: any) => event.md), ['Solo una vez']);
  await secondReader.cancel();
});

test('explicit continued-in files preserve paging across the boundary', async () => {
  await appendFile(file, line(user(9)) + line(assistant(11)) + line({ type: 'continued-in', continuedInSessionId: sessionTwo }));
  await writeFile(join(home, 'projects', 'sample', `${sessionTwo}.jsonl`), line(user(10)) + line(assistant(10)));
  const newest = await api('/api/cards/convo/conversation?limit=1');
  assert.deepEqual(newest.data.events.filter((event: any) => event.k === 'user').map((event: any) => event.text), ['Turno 10']);
  assert.ok(newest.data.before);
  const older = await api(`/api/cards/convo/conversation?limit=1&before=${encodeURIComponent(newest.data.before)}`);
  assert.deepEqual(older.data.events.filter((event: any) => event.k === 'user').map((event: any) => event.text), ['Turno 9']);
});

test('only the owner identity reads the conversation parity routes', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey); jwk.kid = 'test';
  const authConfig: Config = { ...config, auth: { mode: 'cloudflare-access', teamDomain: 'access.example.test', audience: 'audience', allowEmails: ['owner@example.test'], allowServiceTokens: ['service-one'] } };
  const ownerBoard = new BoardService(authConfig, board.store); await ownerBoard.refresh();
  const secure = createHttp(ownerBoard, createLocalJWKSet({ keys: [jwk] }));
  await new Promise<void>(resolve => secure.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(secure.address() as import('node:net').AddressInfo).port}`;
  try {
    const token = async (claims: Record<string, unknown>) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer('https://access.example.test').setAudience('audience').setExpirationTime('5m').sign(privateKey);
    const ownerJwt = await token({ email: 'owner@example.test' });
    const serviceJwt = await token({ common_name: 'service-one' });
    assert.equal((await fetch(url + '/api/cards/convo/conversation/status', { headers: { 'cf-access-jwt-assertion': serviceJwt } })).status, 403);
    assert.equal((await fetch(url + '/api/cards/convo/conversation/tasks', { headers: { 'cf-access-jwt-assertion': serviceJwt } })).status, 403);
    assert.equal((await fetch(url + '/api/cards/convo/conversation/status', { headers: { 'cf-access-jwt-assertion': ownerJwt } })).status, 200);
  } finally { await new Promise<void>(resolve => secure.close(() => resolve())); }
});

test('live pane extraction and shadow math use observable signals', async () => {
  assert.equal(liveText(await readFile(join(import.meta.dirname, 'fixtures', 'claude-working-screen.txt'), 'utf8')), 'Preparé el resumen.\nSigue la segunda línea mientras el bloque está en curso.');
  assert.equal(liveText(await readFile(join(import.meta.dirname, 'fixtures', 'claude-idle-screen.txt'), 'utf8')), null);
  assert.deepEqual(shadowMath(new Set(['a', 'b', 'c']), ['a', 'b', 'b']), { eventsEmitted: 3, eventsInTranscript: 3, lost: 1, duplicated: 1 });
});

test('status parser reads the custom line under the real input box and preserves unknown fields', () => {
  // the layout of Claude Code 2.1.303 (fixtures/claude-screens/): rule, prompt, rule, then the status line and the mode
  const rule = '─'.repeat(60);
  const box = (footer: string[], above = '') => [above, rule, '❯ ', rule, ...footer].join('\n');
  const full = box(['  Claude Opus 5.5 | ctx: 45.2k/200.0k (23%) | chat-live | 5h 12% · 7d 45%', '  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt'], '✻ Working… (2s · ↓ 1.2k tokens)');
  const parsed = parseClaudeScreen(full);
  assert.equal(parsed.model, 'Claude Opus 5.5');
  assert.deepEqual(parsed.context, { usedTokens: 45200, sizeTokens: 200000, usedPercent: 23 });
  assert.deepEqual(parsed.usage, { fiveHourPercent: 12, sevenDayPercent: 45 });
  assert.equal(parsed.branch, 'chat-live');
  assert.equal(parsed.permissionMode, 'acceptEdits');
  assert.deepEqual(parsed.working, { verb: 'Working', elapsedMs: 2000, tokens: 1200 });
  const wrapped = parseClaudeScreen(box(['  Claude Sonnet | ctx: 5.0k/100.0k', '  | 5h 3%', '  ⏸ manual mode on · ? for shortcuts']));
  assert.equal(wrapped.model, 'Claude Sonnet');
  assert.equal(wrapped.context.usedPercent, null);
  assert.equal(wrapped.usage.fiveHourPercent, 3);
  assert.equal(wrapped.permissionMode, 'default');
  const unknown = parseClaudeScreen(box(['  ctx: ?']));
  assert.deepEqual(unknown.context, { usedTokens: null, sizeTokens: null, usedPercent: null });
  assert.equal(unknown.permissionMode, null, 'no mode line: unknown, never guessed');
  assert.equal(parseClaudeScreen(box(['  ⏵⏵ bypass permissions on'])).permissionMode, 'bypassPermissions');
  // a status line quoted in the answer above the box, or a footer outside a box, is not read
  assert.equal(parseClaudeScreen('Claude Opus | ctx: 1.0k/100.0k (1%)\n⏵⏵ bypass permissions on').screen.kind, 'unknown');
  assert.equal(parseClaudeScreen(box(['  ● high · /effort', '  ⏸ manual mode on · ? for shortcuts'])).effort, 'high');
});

test('status follows Claude local effort commands before another assistant turn', async () => {
  const pid = board.conversationSource('convo')!.pid!;
  const registry = join(home, 'sessions', `${pid}.json`);
  const settings = join(home, 'settings.json');
  const prior = await readFile(registry, 'utf8');
  const session = randomUUID(), path = join(home, 'projects', 'sample', `${session}.jsonl`);
  try {
    await writeFile(registry, JSON.stringify({ sessionId: session }));
    await writeFile(path, line({ type: 'assistant', uuid: 'old-effort', effort: 'xhigh', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Old answer' }] } }));
    await board.refresh();
    assert.equal((await api('/api/cards/convo/conversation/status')).data.effort, 'xhigh');
    await appendFile(path, line({ type: 'user', uuid: 'effort-command', message: { content: '<local-command-stdout>Set effort level to high (saved as your default for new sessions)</local-command-stdout>' } }));
    const status = await api('/api/cards/convo/conversation/status');
    assert.equal(status.status, 200);
    assert.equal(status.data.effort, 'high');
    assert.equal(status.data.model.actual, 'claude-opus-5-5');
    await appendFile(path, line({ type: 'assistant', uuid: 'another-old-effort', effort: 'xhigh', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Before model choice' }] } }));
    await writeFile(settings, JSON.stringify({ effortLevel: 'high' }));
    await appendFile(path, line({ type: 'user', uuid: 'model-command', message: { content: '<local-command-stdout>Set model to `Opus 5.5` and saved as your default for new sessions</local-command-stdout>' } }));
    assert.equal((await api('/api/cards/convo/conversation/status')).data.effort, 'high', 'a model choice invalidates the last turn effort');
    await appendFile(path, line({ type: 'user', uuid: 'model-session-command', message: { content: '<local-command-stdout>Set model to `Opus 5.5` for this session only with `medium` effort</local-command-stdout>' } }));
    assert.equal((await api('/api/cards/convo/conversation/status')).data.effort, 'medium');
  } finally { await writeFile(registry, prior); await rm(settings, { force: true }); await board.refresh(); }
});

test('status, task linkage, bounded tail, expansion and stale control are guarded by the general switch', async () => {
  const basePath = '/api/cards/convo/conversation';
  const status = await api(basePath + '/status');
  assert.equal(status.status, 200);
  assert.equal(status.data.sessionId, sessionTwo);
  assert.ok(status.data.screen.nonce);
  const taskDir = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', sessionTwo, 'tasks');
  const childDir = join(home, 'projects', 'sample', sessionTwo, 'subagents');
  await mkdir(taskDir, { recursive: true });
  await mkdir(childDir, { recursive: true });
  await writeFile(join(taskDir, 'bsynthetic.output'), 'first\ntoken=SYNTHETIC_TEST_VALUE\nlast\n');
  const orphanId = `borphan${process.pid}`;
  await writeFile(join(taskDir, `${orphanId}.output`), 'orphan output\n');
  await writeFile(join(childDir, 'agent-asynth.jsonl'), line(assistant(201, 'Child step')));
  await appendFile(join(home, 'projects', 'sample', `${sessionTwo}.jsonl`), line({ type: 'assistant', uuid: 'bg-call', timestamp: '2026-10-19T00:00:00Z', message: { content: [{ type: 'tool_use', id: 'tool-bg', name: 'Bash', input: { description: 'Synthetic task', command: 'printf hello', run_in_background: true } }] } })
    + line({ type: 'user', uuid: 'bg-result', timestamp: '2026-10-19T00:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-bg', content: 'launched' }] }, toolUseResult: { backgroundTaskId: 'bsynthetic' } })
    + line({ type: 'assistant', uuid: 'agent-call', timestamp: '2026-10-19T00:00:02Z', message: { content: [{ type: 'tool_use', id: 'tool-agent', name: 'Agent', input: { description: 'Child task', run_in_background: true } }] } })
    + line({ type: 'user', uuid: 'agent-result', timestamp: '2026-10-19T00:00:03Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-agent', content: 'launched' }] }, toolUseResult: { agentId: 'asynth', status: 'async_launched' } })
    + line({ type: 'user', uuid: 'bg-done', timestamp: '2026-10-19T00:00:04Z', message: { content: '<task-notification><task-id>bsynthetic</task-id><status>completed</status></task-notification>' } }));
  const tasks = await api(basePath + '/tasks');
  assert.equal(tasks.status, 200);
  assert.equal(tasks.data.tasks.find((task: any) => task.id === 'bsynthetic')?.status, 'done');
  assert.equal(tasks.data.tasks.find((task: any) => task.id === 'asynth')?.kind, 'agent');
  assert.equal(tasks.data.tasks.find((task: any) => task.id === orphanId), undefined, 'an output file without a call has no task');
  assert.equal((await api(basePath + `/tasks/${orphanId}`)).status, 404);
  const tail = await api(basePath + '/tasks/bsynthetic?limitBytes=64');
  assert.equal(tail.status, 200);
  assert.ok(tail.data.chunk.includes('[oculto]'));
  assert.ok(!tail.data.chunk.includes('SYNTHETIC_TEST_VALUE'));
  const next = await api(basePath + `/tasks/bsynthetic?after=${encodeURIComponent(tail.data.after)}&limitBytes=8`);
  assert.equal(next.status, 200);
  assert.equal(next.data.chunk, '');
  const child = await api(basePath + '/tasks/asynth');
  assert.equal(child.status, 200);
  assert.equal(child.data.source, 'childRollout');
  const expand = await api(basePath + '/c:bg-call:0/expand');
  assert.equal(expand.status, 200);
  assert.equal(expand.data.command, 'printf hello');
  assert.equal((await api(basePath + '/tasks/%2E%2E')).status, 404);
  const symlinkId = `bsymlink${process.pid}`;
  await symlink(join(taskDir, 'bsynthetic.output'), join(taskDir, `${symlinkId}.output`));
  await appendFile(join(home, 'projects', 'sample', `${sessionTwo}.jsonl`), line({ type: 'assistant', uuid: 'link-call', timestamp: '2026-10-19T00:00:05Z', message: { content: [{ type: 'tool_use', id: 'tool-link', name: 'Bash', input: { description: 'Symlink task', run_in_background: true } }] } })
    + line({ type: 'user', uuid: 'link-result', timestamp: '2026-10-19T00:00:06Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-link', content: 'launched' }] }, toolUseResult: { backgroundTaskId: symlinkId } }));
  assert.equal((await api(basePath + `/tasks/${symlinkId}`)).status, 410);
  assert.equal((await api(basePath + '/control', 'POST', { op: 'interrupt', expectedSessionId: 'wrong', expectedScreenNonce: status.data.screen.nonce })).status, 409);
  assert.equal((await api(basePath + '/control', 'POST', { op: 'interrupt', expectedSessionId: sessionTwo, expectedScreenNonce: 'wrong' })).status, 409);
  config.conversation!.enabled = false;
  await board.refresh();
  try {
    assert.equal((await api(basePath + '/status')).status, 409);
    assert.equal((await api(basePath + '/tasks')).status, 409);
  } finally { config.conversation!.enabled = true; await board.refresh(); }
});

test('task status follows notice shapes, stop results, and the current Claude process', async () => {
  const pid = board.conversationSource('convo')?.pid;
  const pane = board.pane('convo')?.id;
  assert.ok(pid && pane);
  const startedAt = Date.now() - 30_000;
  await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, procStart: await procStart(pid), tmux: `convo:@1.${pane}`, startedAt, sessionId: 'session-task-status' }));
  const transcript = join(home, 'projects', 'sample', 'session-task-status.jsonl');
  await writeFile(transcript, '');
  const taskDir = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 'session-task-status', 'tasks');
  await mkdir(taskDir, { recursive: true });
  const at = (ms: number) => new Date(startedAt + ms).toISOString();
  const call = (name: string, ms: number) => line({ type: 'assistant', uuid: `call-${name}`, timestamp: at(ms), message: { content: [{ type: 'tool_use', id: `tool-${name}`, name: 'Bash', input: { description: name, run_in_background: true } }] } })
    + line({ type: 'user', uuid: `result-${name}`, timestamp: at(ms + 1), message: { content: [{ type: 'tool_result', tool_use_id: `tool-${name}`, content: 'launched' }] }, toolUseResult: { backgroundTaskId: `task-${name}` } });
  const notice = (name: string, status = 'completed', id = `task-${name}`) => `<task-notification><task-id>${id}</task-id><tool-use-id>tool-${name}</tool-use-id><status>${status}</status></task-notification>`;
  for (const name of ['attachment', 'string', 'array', 'prefixed', 'toolid', 'stopped', 'killed', 'old', 'live', 'mon']) await writeFile(join(taskDir, `task-${name}.output`), 'synthetic\n');
  await appendFile(transcript,
    call('attachment', 1000) + line({ type: 'attachment', uuid: 'notice-attachment', timestamp: at(2000), attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: notice('attachment') } })
    + call('string', 3000) + line({ type: 'user', uuid: 'notice-string', timestamp: at(4000), message: { content: notice('string') } })
    + call('array', 5000) + line({ type: 'user', uuid: 'notice-array', timestamp: at(6000), message: { content: [{ type: 'text', text: notice('array') }] } })
    + call('prefixed', 7000) + line({ type: 'user', uuid: 'notice-prefixed', timestamp: at(8000), message: { content: `Queued: ${notice('prefixed')}` } })
    + call('toolid', 9000) + line({ type: 'attachment', uuid: 'notice-toolid', timestamp: at(10000), attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: notice('toolid', 'failed', 'missing-task') } })
    // a queued human message that is (or quotes) a notice is not one (review r1 of 4f3b906)
    + line({ type: 'attachment', uuid: 'quoted-queued', timestamp: at(10001), attachment: { type: 'queued_command', prompt: notice('prefixed', 'completed') } })
    + call('stopped', 11000) + line({ type: 'assistant', uuid: 'stop-call', timestamp: at(12000), message: { content: [{ type: 'tool_use', id: 'stop-use', name: 'TaskStop', input: { task_id: 'task-stopped' } }] } })
    + line({ type: 'user', uuid: 'stop-result', timestamp: at(13000), message: { content: [{ type: 'tool_result', tool_use_id: 'stop-use', content: 'stopped' }] } })
    + call('killed', 13001) + line({ type: 'assistant', uuid: 'kill-call', timestamp: at(13002), message: { content: [{ type: 'tool_use', id: 'kill-use', name: 'KillShell', input: { shell_id: 'task-killed' } }] } })
    + line({ type: 'user', uuid: 'kill-result', timestamp: at(13003), message: { content: [{ type: 'tool_result', tool_use_id: 'kill-use', content: 'stopped' }] } })
    + call('old', -1000) + call('live', 14000)
    // a Monitor has no run_in_background flag and its result names the task as taskId (review r1 of 4f3b906)
    + line({ type: 'assistant', uuid: 'call-mon', timestamp: at(15000), message: { content: [{ type: 'tool_use', id: 'tool-mon', name: 'Monitor', input: { description: 'mon' } }] } })
    + line({ type: 'user', uuid: 'result-mon', timestamp: at(15001), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-mon', content: 'monitor started' }] }, toolUseResult: { taskId: 'task-mon' } }));
  const tasks = (await api('/api/cards/convo/conversation/tasks')).data.tasks as { id: string; status: string; kind?: string }[];
  const status = (name: string) => tasks.find(task => task.id === `task-${name}`)?.status;
  assert.deepEqual(['attachment', 'string', 'array'].map(status), ['done', 'done', 'done']);
  // text that only quotes a notice (e.g. a relayed customer message) never changes a task (review r1 of 4f3b906)
  assert.equal(status('prefixed'), 'ended');
  assert.equal(status('toolid'), 'failed');
  assert.equal(status('stopped'), 'stopped');
  assert.equal(status('killed'), 'stopped');
  assert.equal(status('old'), 'ended');
  assert.equal(status('live'), 'ended');
  assert.equal(status('mon'), 'ended');
  assert.equal((tasks.find(task => task.id === 'task-mon') as { kind?: string } | undefined)?.kind, 'monitor');

  const childDir = join(home, 'projects', 'sample', 'session-task-status', 'subagents');
  await mkdir(childDir, { recursive: true });
  await writeFile(join(childDir, 'agent-child-interrupted.jsonl'), line({ type: 'user', isSidechain: true, timestamp: at(17000), message: { content: '[Request interrupted by user]' } }));
  await appendFile(transcript, line({ type: 'assistant', uuid: 'child-interrupted-call', timestamp: at(16000), message: { content: [{ type: 'tool_use', id: 'tool-child-interrupted', name: 'Agent', input: { description: 'Fetch pages', run_in_background: true } }] } })
    + line({ type: 'user', uuid: 'child-interrupted-result', timestamp: at(16001), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-child-interrupted', content: 'launched' }] }, toolUseResult: { agentId: 'child-interrupted', status: 'async_launched' } }));
  const childTasks = (await api('/api/cards/convo/conversation/tasks')).data;
  assert.equal(childTasks.tasks.find((task: any) => task.id === 'child-interrupted')?.status, 'failed');
  assert.equal(childTasks.running, 0);

  await appendFile(transcript, line({ type: 'assistant', uuid: 'parent-interrupted-call', timestamp: at(18000), message: { content: [{ type: 'tool_use', id: 'tool-parent-interrupted', name: 'Agent', input: { description: 'Fetch more', run_in_background: true } }] } })
    + line({ type: 'user', uuid: 'parent-interrupted-notice', timestamp: at(18001), message: { content: '[Request interrupted by user]' } }));
  const parentTasks = (await api('/api/cards/convo/conversation/tasks')).data;
  assert.equal(parentTasks.tasks.find((task: any) => task.id === 'tool-parent-interrupted')?.status, 'failed');
  assert.equal(parentTasks.running, 0);

  // Real shapes (measured 2026-11-30): a foreground subagent cut by a new message has its only result in the CLI's
  // api-request-blob copy ("[Tool result missing due to internal error]", is_error, no timestamp); a background one's
  // sidechain ends with the interruption as a text block
  await appendFile(transcript, line({ type: 'assistant', uuid: 'fg-call', timestamp: at(19000), message: { content: [{ type: 'tool_use', id: 'tool-fg', name: 'Agent', input: { description: 'Fetch in front' } }] } })
    + line({ type: 'api-request-blob', sessionId: 'session-task-status', hash: 'h', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-fg', is_error: true, content: '[Tool result missing due to internal error]' }] } }));
  await writeFile(join(childDir, 'agent-child-array.jsonl'), line({ type: 'user', isSidechain: true, timestamp: at(21000), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }));
  await appendFile(transcript, line({ type: 'assistant', uuid: 'array-call', timestamp: at(20000), message: { content: [{ type: 'tool_use', id: 'tool-array', name: 'Agent', input: { description: 'Fetch behind', run_in_background: true } }] } })
    + line({ type: 'user', uuid: 'array-result', timestamp: at(20001), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-array', content: 'launched' }] }, toolUseResult: { agentId: 'child-array', status: 'async_launched' } }));
  const realTasks = (await api('/api/cards/convo/conversation/tasks')).data;
  assert.equal(realTasks.tasks.find((task: any) => task.id === 'tool-fg')?.status, 'failed');
  assert.equal(realTasks.tasks.find((task: any) => task.id === 'child-array')?.status, 'failed');
  assert.equal(realTasks.running, 0);

  // The first index pass sees only the last 8 MiB; a saved output file cannot prove an earlier task still runs.
  await writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, procStart: await procStart(pid), tmux: `convo:@1.${pane}`, startedAt, sessionId: 'session-tail-edge' }));
  const edgeDir = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 'session-tail-edge', 'tasks');
  await mkdir(edgeDir, { recursive: true });
  await writeFile(join(edgeDir, 'task-edge.output'), 'synthetic\n');
  await writeFile(join(home, 'projects', 'sample', 'session-tail-edge.jsonl'), call('edge', 1000) + line({ type: 'user', uuid: 'notice-edge', timestamp: at(2000), message: { content: notice('edge') } }) + ' '.repeat(9 * 1024 * 1024) + '\n');
  const edge = (await api('/api/cards/convo/conversation/tasks')).data.tasks as { id: string; status: string }[];
  assert.equal(edge.find(task => task.id === 'task-edge'), undefined, 'the bounded index has no call to identify this output');
});

test('new key names are delivered to a private tmux pane in order', async () => {
  await tmux(config, ['new-session', '-d', '-s', 'key-fixture', "sh -c 'stty -ixon; exec cat -v'"]);
  try {
    const pane = (await tmux(config, ['display-message', '-p', '-t', '=key-fixture:', '#{pane_id}'])).trim();
    for (const name of ['BTab', 'C-o', 'C-t', 'C-b', 'C-x C-s']) await key(config, pane, name);
    const text = await tmux(config, ['capture-pane', '-p', '-t', pane]);
    assert.ok(text.includes('^[[Z'));
    assert.ok(text.includes('^O'));
    assert.ok(text.includes('^T'));
    assert.ok(text.includes('^B'));
    assert.ok(text.includes('^X^S'));
  } finally { await tmux(config, ['kill-session', '-t', '=key-fixture:']); }
});

test('compose-only uploads preserve UI order in one send and cannot be reused', async () => {
  const upload = async (name: string) => {
    const response = await chunkedUpload(base, 'convo', name, Buffer.from('synthetic'), { composeOnly: true });
    assert.equal(response.status, 200);
    return response.data as { path: string; uploadId: string; composed: boolean };
  };
  const first = await upload('first.txt');
  const second = await upload('second.bin');
  assert.equal(first.composed, false);
  assert.equal(second.composed, false);
  const sent = await api('/api/cards/convo/send', 'POST', { text: 'Read both', uploadIds: [second.uploadId, first.uploadId] });
  assert.equal(sent.status, 200);
  const delivered = await readFile(join(dir, 'convo.keys'), 'utf8');
  assert.ok(delivered.indexOf('second.bin') >= 0 && delivered.indexOf('second.bin') < delivered.indexOf('first.txt'));
  assert.ok(delivered.includes('Read both'));
  assert.equal((await api('/api/cards/convo/send', 'POST', { text: 'again', uploadIds: [first.uploadId] })).status, 409);
});

test('images go ahead of other uploads in one send, each kind in UI order', async () => {
  // Claude Code 2.1.282 drops an image chip typed after another line (a file path): images are composed first
  const upload = async (name: string) => (await chunkedUpload(base, 'convo', name, Buffer.from('synthetic'), { composeOnly: true })).data as { uploadId: string };
  const doc = await upload('presupuesto.pdf');
  const shot = await upload('captura.png');
  const notes = await upload('notas.txt');
  const photo = await upload('foto.JPG');
  const sent = await api('/api/cards/convo/send', 'POST', { text: 'Revisa todo', uploadIds: [doc.uploadId, shot.uploadId, notes.uploadId, photo.uploadId] });
  assert.equal(sent.status, 200);
  const delivered = await readFile(join(dir, 'convo.keys'), 'utf8');
  const tail = delivered.slice(delivered.lastIndexOf('captura.png') - 200);
  const at = (name: string) => tail.indexOf(name);
  assert.ok(at('captura.png') >= 0 && at('captura.png') < at('foto.JPG'), 'images in UI order');
  assert.ok(at('foto.JPG') < at('presupuesto.pdf'), 'images before files');
  assert.ok(at('presupuesto.pdf') < at('notas.txt'), 'files in UI order');
  assert.ok(at('notas.txt') < at('Revisa todo'), 'the text last');
});

test('public conversation page keeps clipped command and output detail and lifecycle events', async () => {
  const stamp = new Date().toISOString();
  const transcript = join(home, 'projects', 'sample', 'session-tail-edge.jsonl');
  await appendFile(transcript, line({ type: 'user', uuid: 'steps-public-event', timestamp: stamp, message: { content: '<pasted_content id="x">[TAREA] Check output</pasted_content>' } })
    + line({ type: 'assistant', uuid: 'steps-public-call', timestamp: stamp, message: { content: [{ type: 'tool_use', id: 'steps-public-tool', name: 'Bash', input: { command: 'echo token=abcdefg' } }] } })
    + line({ type: 'user', uuid: 'steps-public-result', timestamp: stamp, message: { content: [{ type: 'tool_result', tool_use_id: 'steps-public-tool', content: 'ok token=abcdefg' }] } }));
  const page = await api('/api/cards/convo/conversation?limit=1');
  assert.equal(page.status, 200);
  const event = page.data.events.find((row: any) => row.k === 'event' && row.tag === 'TAREA');
  const tool = page.data.events.find((row: any) => row.k === 'tool' && String(row.id).includes('steps-public-call'));
  assert.equal(event.body, 'Check output');
  assert.equal(tool.cmd, 'echo token=[oculto]');
  assert.equal(tool.out, 'ok token=[oculto]');
  assert.equal(tool.status, 'done');
});
