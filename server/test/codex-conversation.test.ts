import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, writeFile, readFile, appendFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
import { validate } from '../src/config.js';
import { createHttp } from '../src/http.js';
import { conversationText } from '../src/conversation.js';
import { tmux } from '../src/tmux.js';
import { parseCodexScreen } from '../src/codex-screen.js';
import { normalizeCodex } from '../../shared/transcript.mjs';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-codex-conversation-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const row = (item: object) => JSON.stringify(item) + '\n';
const item = (type: string, id: string, fields: object = {}, state = 'item_completed') => ({ type: 'event_msg', timestamp: '2026-11-12T00:00:00Z', payload: { type: state, item: { type, id, ...fields } } });
const user = (id: string, text: string) => item('UserMessage', id, { content: [{ type: 'text', text }] });
const answer = (id: string, text: string) => item('AgentMessage', id, { content: [{ type: 'text', text }] });
let dir: string, home: string, file: string, next: string, latestRollout: string, config: ReturnType<typeof validate>, board: BoardService, server: ReturnType<typeof createHttp>, base: string;
const api = async (path: string, init?: RequestInit) => { const r = await fetch(base + path, init); return { status: r.status, data: await r.json() }; };
async function until(check: () => Promise<boolean> | boolean, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await wait(50); } return false; }

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-codex-conversation-'));
  home = join(dir, '.codex');
  const folder = join(home, 'sessions', '2026', '11', '12'); await mkdir(folder, { recursive: true });
  file = join(folder, `rollout-2026-11-12T00-00-00-${randomUUID()}.jsonl`);
  next = join(folder, `rollout-2026-11-12T00-01-00-${randomUUID()}.jsonl`);
  await writeFile(file, [user('u1', 'Primero'), answer('a1', 'Uno'), user('u2', 'Segundo'), answer('a2', 'Dos'), user('u3', '[OWNER] Tercero'), answer('a3', 'Tres')].map(row).join(''));
  await writeFile(next, row(user('u4', 'Nueva sesión')) + row(answer('a4', 'Nueva respuesta')));
  const fake = join(dir, 'fakecodex');
  await writeFile(fake, `#!${process.execPath}\n` + await readFile(join(import.meta.dirname, 'fixtures', 'fake-codex.mjs'), 'utf8'));
  await chmod(fake, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: { codex: { label: 'Codex', process: 'fakecodex', models: ['test'], homesGlob: home, homeEnv: 'CODEX_HOME', launch: fake, workingPattern: 'esc to interrupt' },
      claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: join(dir, '.claude'), homeEnv: 'CLAUDE_CONFIG_DIR', launch: join(dir, 'fakeclaude'), workingPattern: 'esc to interrupt' } }, sessionCwd: dir });
  await tmux(config, ['new-session', '-d', '-s', 'codex-conv', '-c', dir, `exec env CODEX_HOME='${home}' FAKE_CODEX_ROLLOUT='${file}' '${fake}'`]);
  const store = new Store(join(dir, 'state.json')); await store.load(); board = new BoardService(config, store);
  assert.ok(await until(async () => { await board.refresh(); return board.card('codex-conv')?.agent === 'codex' && board.card('codex-conv')?.conversation === true; }));
  server = createHttp(board); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});
after(async () => { await new Promise<void>(resolve => server?.close(() => resolve())); await tmux(config, ['kill-server']).catch(() => {}); if (dir) await rm(dir, { recursive: true, force: true }); });

test('Codex rows use shared kinds, hide reasoning text and redact bounded tool output', () => {
  const events = normalizeCodex([
    user('u', 'Hola secret=abcdefg'),
    item('Reasoning', 'r', { raw_content: [{ text: 'private reasoning' }], summary_text: [{ text: 'private summary' }] }),
    item('CommandExecution', 'c', { command: ['printf ok'] }, 'item_started'),
    item('CommandExecution', 'c', { command: ['printf ok'], aggregated_output: 'token=abcdefg', exit_code: 1, status: 'failed' }),
    item('FileChange', 'f', { changes: { 'demo.txt': { type: 'add', content: 'new\n' } } }),
    item('ContextCompaction', 'x'),
    answer('a', 'Hecho'),
    { type: 'event_msg', timestamp: '2026-11-12T00:00:01Z', payload: { type: 'task_complete', duration_ms: 100 } },
  ]).events;
  assert.deepEqual(events.map(e => e.k), ['user', 'thinking', 'tool', 'edit', 'compact', 'text', 'turn']);
  assert.ok(!JSON.stringify(events).includes('private reasoning'));
  assert.ok(!JSON.stringify(events).includes('private summary'));
  assert.ok(!JSON.stringify(events).includes('abcdefg'));
  assert.equal(events.find(e => e.k === 'tool')?.error, true);
  assert.equal(normalizeCodex([item('CommandExecution', 'pending', { command: ['printf ok'] }, 'item_started')]).events[0].ms, undefined);
});

test('other rollout item kinds map to existing events while internal rows stay hidden', () => {
  const rows = [
    { type: 'session_meta', payload: { id: randomUUID() } },
    { type: 'turn_context', payload: { model: 'test-model', effort: 'high' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'duplicate answer' }] } },
    { type: 'world_state', payload: { state: 'private' } },
    { type: 'token_usage_record', payload: { usage: 100 } },
    { type: 'compacted', payload: { message: 'internal summary' } },
    item('UserMessage', 'image-user', { content: [{ type: 'text', text: 'Foto <system-reminder>hidden</system-reminder>' }, { type: 'image' }] }),
    item('AgentMessage', 'question', { content: [], questions: [{ title: '¿Qué sigue?', options: ['Uno', 'Dos'] }] }),
    item('McpToolCall', 'mcp', { server: 'clock', tool: 'read', result: 'ok', status: 'completed' }),
    item('McpToolCall', 'child', { server: 'collaboration', tool: 'spawn_agent', arguments: { task_name: 'review' }, status: 'completed' }),
    item('Extension', 'sleep', { kind: 'clock.sleep', durationMs: 10 }),
    item('Extension', 'search', { kind: 'web.search', query: 'docs' }),
    item('ImageView', 'image', { path: '/tmp/example.png' }),
    item('FileChange', 'patch', { changes: { 'demo.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new' } }, status: 'completed' }),
    { type: 'event_msg', timestamp: '2026-11-12T00:00:02Z', payload: { type: 'turn_aborted' } },
    { type: 'event_msg', timestamp: '2026-11-12T00:00:03Z', payload: { type: 'task_complete', error: { message: 'Failed' } } },
  ];
  const events = normalizeCodex(rows).events;
  assert.deepEqual(events.map(e => e.k), ['user', 'question', 'tool', 'agent', 'tool', 'tool', 'tool', 'edit', 'notice', 'error', 'turn']);
  assert.equal(events[0].images, 1);
  assert.equal(events[0].text, 'Foto');
  assert.deepEqual((events.find(e => e.k === 'edit')?.hunks as any[])[0].lines, ['-old', '+new']);
  assert.ok(!JSON.stringify(events).includes('duplicate answer'));
  assert.ok(!JSON.stringify(events).includes('internal summary'));
});

test('Codex native status panel reveals the current model and effort without a turn', () => {
  const screen = '╭────────────────────────────────────────────────╮\n│                                                │\n│ model:       GPT-6-Sol high   /model to change │\n╰────────────────────────────────────────────────╯';
  const status = parseCodexScreen(screen);
  assert.equal(status.model, 'gpt-6-sol');
  assert.equal(status.effort, 'high');
});

test('Codex card pages by turns, sends once, and follows a new rollout on the same pane', async () => {
  assert.equal(board.card('codex-conv')?.conversation, true);
  const first = await api('/api/cards/codex-conv/conversation?limit=2');
  assert.equal(first.status, 200);
  assert.deepEqual(first.data.events.filter((e: any) => e.k === 'user').map((e: any) => e.text), ['Segundo', '[OWNER] Tercero']);
  const older = await api(`/api/cards/codex-conv/conversation?limit=2&before=${encodeURIComponent(first.data.before)}`);
  assert.deepEqual(older.data.events.filter((e: any) => e.k === 'user').map((e: any) => e.text), ['Primero']);
  assert.ok((await conversationText(board, 'codex-conv', 300)).includes('user: [OWNER] Tercero'));
  const sent = await api('/api/cards/codex-conv/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Desde compositor', requireComposer: true }) });
  assert.equal(sent.status, 200);
  assert.ok(await until(async () => (await api('/api/cards/codex-conv/conversation')).data.events.filter((e: any) => e.k === 'user' && e.text === 'Desde compositor').length === 1));
  const pane = board.pane('codex-conv')!;
  await tmux(config, ['send-keys', '-t', pane.id, `:switch ${next}`, 'Enter']);
  assert.ok(await until(async () => (await api('/api/cards/codex-conv/conversation')).data.events.some((e: any) => e.text === 'Nueva sesión')));
});

test('Stop interrupts the current Codex terminal turn through the guarded control route', async () => {
  const pane = board.pane('codex-conv')!;
  await tmux(config, ['send-keys', '-t', pane.id, ':run', 'Enter']);
  assert.ok(await until(async () => (await api('/api/cards/codex-conv/conversation/status')).data.screen.kind === 'running'));
  const status = (await api('/api/cards/codex-conv/conversation/status')).data;
  const stopped = await api('/api/cards/codex-conv/conversation/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'interrupt', expectedSessionId: status.sessionId, expectedScreenNonce: status.screen.nonce }) });
  assert.equal(stopped.status, 200);
  assert.ok(await until(async () => (await api('/api/cards/codex-conv/conversation/status')).data.screen.kind === 'composer'));
  assert.match(await readFile(next, 'utf8'), /"type":"turn_aborted"/);
});

test('malformed and oversized lines do not displace a later Codex turn', async () => {
  await appendFile(next, '{bad json\n' + 'x'.repeat(20 * 1024 * 1024 + 1) + '\n' + row(user('u5', 'Después del daño')));
  const page = await api('/api/cards/codex-conv/conversation');
  assert.equal(page.status, 200);
  assert.ok(page.data.events.some((e: any) => e.k === 'user' && e.text === 'Después del daño'));
});

test('Codex stream emits status and resets when its process opens another rollout', async () => {
  await appendFile(next, row({ type: 'event_msg', timestamp: '2026-11-12T00:00:00Z', payload: { type: 'task_started' } }));
  assert.equal((await api('/api/cards/codex-conv/conversation/status')).data.screen.kind, 'running');
  await appendFile(next, row({ type: 'event_msg', timestamp: '2026-11-12T00:00:01Z', payload: { type: 'task_complete' } }));
  const status = await api('/api/cards/codex-conv/conversation/status');
  assert.equal(status.status, 200);
  assert.equal(status.data.agent, 'codex');
  assert.equal(status.data.screen.kind, 'composer');
  const stream = await fetch(base + '/api/events?conversation=codex-conv&only=conversation');
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  let seen = '';
  const receive = async (needle: string) => {
    const end = Date.now() + 5000;
    while (!seen.includes(needle) && Date.now() < end) {
      const chunk = await Promise.race([reader.read(), wait(Math.max(1, end - Date.now())).then(() => { throw new Error('SSE timeout'); })]);
      if (chunk.done) break;
      seen += Buffer.from(chunk.value).toString();
    }
    assert.ok(seen.includes(needle), needle);
  };
  try {
    await receive('event: conversation-status');
    const third = join(home, 'sessions', '2026', '11', '12', `rollout-2026-11-12T00-02-00-${randomUUID()}.jsonl`);
    latestRollout = third;
    await writeFile(third, row(user('u6', 'Tras cambio')));
    const pane = board.pane('codex-conv')!;
    await tmux(config, ['send-keys', '-t', pane.id, `:switch ${third}`, 'Enter']);
    await receive('event: conversation-reset');
    await receive('Tras cambio');
  } finally { await reader.cancel(); }
});

test('Codex status reflects home effort and a TUI model change before another turn', async () => {
  await writeFile(join(home, 'config.toml'), 'model = "gpt-6-sol"\nmodel_reasoning_effort = "high"\n');
  const first = await api('/api/cards/codex-conv/conversation/status');
  assert.equal(first.data.effort, 'high');
  await tmux(config, ['send-keys', '-t', board.pane('codex-conv')!.id, ':model gpt-6-astra', 'Enter']);
  assert.ok(await until(async () => (await api('/api/cards/codex-conv/conversation/status')).data.model.configured === 'gpt-6-astra'));
  const changed = await api('/api/cards/codex-conv/conversation/status');
  assert.equal(changed.data.model.configured, 'gpt-6-astra');
  assert.equal(changed.data.effort, 'high');
});

test('Codex terminal status reads the native on-screen queue that rollout omits', async () => {
  const fixture = join(import.meta.dirname, 'fixtures', 'codex-queued-screen.txt');
  await appendFile(latestRollout || file, row({ type: 'event_msg', timestamp: '2026-11-12T00:01:00Z', payload: { type: 'task_started' } }));
  await tmux(config, ['send-keys', '-t', board.pane('codex-conv')!.id, `:screen ${fixture}`, 'Enter']);
  assert.ok(await until(async () => (await tmux(config, ['capture-pane', '-p', '-t', board.pane('codex-conv')!.id])).includes('Second queued text.')));
  const status = await api('/api/cards/codex-conv/conversation/status');
  assert.deepEqual(status.data.queued, ['First queued text.', 'Second queued text.']);
  assert.equal(status.data.queuedCount, 2);
});

test('plain-text handoff derives bounded turns from Claude and Codex native files', async t => {
  const claudeHome = join(dir, '.claude');
  await mkdir(join(claudeHome, 'sessions'), { recursive: true });
  await mkdir(join(claudeHome, 'projects', 'sample'), { recursive: true });
  const fake = join(dir, 'fakeclaude');
  await writeFile(fake, `#!${process.execPath}\n` + `for await (const _ of (await import('node:readline')).createInterface({input:process.stdin})) {}\n`);
  await chmod(fake, 0o755);
  await tmux(config, ['new-session', '-d', '-s', 'claude-conv', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${claudeHome}' '${fake}'`]);
  try {
    assert.ok(await until(async () => { await board.refresh(); return !!board.conversationSource('claude-conv')?.pid; }));
    const pid = board.conversationSource('claude-conv')!.pid!;
    await writeFile(join(claudeHome, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: 'claude-test' }));
    const rows = [
      { type: 'user', uuid: 'cu1', timestamp: '2026-11-12T00:00:00Z', message: { content: 'Hola' } },
      { type: 'assistant', uuid: 'ca1', timestamp: '2026-11-12T00:00:01Z', message: { content: [{ type: 'text', text: 'Respuesta Claude' }] } },
      { type: 'user', uuid: 'cu2', timestamp: '2026-11-12T00:00:02Z', message: { content: 'Otra pregunta' } },
      { type: 'assistant', uuid: 'ca2', timestamp: '2026-11-12T00:00:03Z', message: { content: [{ type: 'text', text: 'Otra respuesta' }] } },
    ];
    await writeFile(join(claudeHome, 'projects', 'sample', 'claude-test.jsonl'), rows.map(row => JSON.stringify(row) + '\n').join(''));
    const claude = await conversationText(board, 'claude-conv', 200);
    assert.ok(claude.includes('user: Hola'));
    assert.ok(claude.includes('assistant: Otra respuesta'));
    assert.equal(await conversationText(board, 'claude-conv', 60), 'user: Otra pregunta\nassistant: Otra respuesta');
    await appendFile(latestRollout, row(item('CommandExecution', 'call', { command: ['echo token=abcdefg'], aggregated_output: 'token=abcdefg', exit_code: 0, status: 'completed', duration: { secs: 1, nanos: 0 } })));
    await appendFile(latestRollout, row(item('FileChange', 'edit', { changes: { 'demo.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new' } }, status: 'completed' })));
    const codex = await conversationText(board, 'codex-conv', 200);
    assert.ok(codex.includes('user: Tras cambio'));
    assert.ok(codex.includes('tool: echo token=[oculto]'));
    assert.ok(!codex.includes('abcdefg'));
    const page = await api('/api/cards/codex-conv/conversation');
    assert.ok(!JSON.stringify(page.data).includes('abcdefg'));
    const tool = page.data.events.find((event: any) => event.k === 'tool');
    const edit = page.data.events.find((event: any) => event.k === 'edit');
    const expanded = await api(`/api/cards/codex-conv/conversation/${encodeURIComponent(tool.id)}/expand`);
    assert.equal(expanded.status, 200);
    assert.ok(expanded.data.output.includes('[oculto]'));
    assert.ok(!JSON.stringify(expanded.data).includes('abcdefg'));
    const changed = await api(`/api/cards/codex-conv/conversation/${encodeURIComponent(edit.id)}/expand`);
    assert.equal(changed.status, 200);
    assert.ok(changed.data.diff.includes('+new'));
    config.conversation!.enabled = false;
    await board.refresh();
    try { assert.ok((await conversationText(board, 'codex-conv', 200)).includes('user: Tras cambio')); }
    finally { config.conversation!.enabled = true; await board.refresh(); }
    assert.ok(!codex.includes('Primero'));
    await t.test('Claude native base64 image block remains readable from its sent event', async () => {
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=', 'base64');
      await appendFile(join(claudeHome, 'projects', 'sample', 'claude-test.jsonl'), row({ type: 'user', uuid: 'claude-image', timestamp: '2026-11-12T00:00:04Z', message: { content: [{ type: 'text', text: 'Image from Claude' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } }] } }));
      const page = await api('/api/cards/claude-conv/conversation');
      const sent = page.data.events.find((event: any) => event.k === 'user' && event.text === 'Image from Claude');
      assert.equal(sent.attachments[0].available, true);
      const response = await fetch(base + sent.attachments[0].url);
      assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
    });
  } finally { await tmux(config, ['kill-session', '-t', 'claude-conv']).catch(() => {}); await board.refresh(); }
});

test('a sleeping Codex card keeps its saved native conversation', async () => {
  await board.refresh();
  await tmux(config, ['kill-session', '-t', 'codex-conv']);
  await board.refresh();
  assert.equal(board.card('codex-conv')?.conversation, true);
  assert.equal((await api('/api/cards/codex-conv/conversation/status')).data.screen.kind, 'unknown');
  const page = await api('/api/cards/codex-conv/conversation');
  assert.equal(page.status, 200);
  assert.ok(page.data.events.some((e: any) => e.k === 'user' && e.text === 'Tras cambio'));
});

test('sent terminal paths and Codex image inputs expose private attachments', async t => {
  const uploads = join(dir, 'uploads', '20261203'); await mkdir(uploads, { recursive: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=', 'base64');
  const image = join(uploads, `${randomUUID()}-pixel.png`); await writeFile(image, png);
  const outside = join(dir, 'outside.png'); await writeFile(outside, png);
  const escape = join(uploads, 'escape.png'); await symlink(outside, escape);
  await appendFile(latestRollout, row(user('uploaded-path', `See ${image}`)));
  await appendFile(latestRollout, row(item('UserMessage', 'native-image', { content: [{ type: 'text', text: 'Native image' }, { type: 'localImage', path: image }] })));
  await appendFile(latestRollout, row(user('outside-path', `[Image: source: ${outside}]`)));
  await appendFile(latestRollout, row(user('symlink-path', `[Image: source: ${escape}]`)));
  const page = await api('/api/cards/codex-conv/conversation');
  const pathEvent = page.data.events.find((event: any) => event.k === 'user' && event.text.startsWith('See'));
  const nativeEvent = page.data.events.find((event: any) => event.k === 'user' && event.text === 'Native image');
  const outsideEvent = page.data.events.find((event: any) => event.k === 'user' && event.text.includes('outside'));
  const escapeEvent = page.data.events.find((event: any) => event.k === 'user' && event.text.includes('escape'));
  assert.equal(pathEvent.attachments[0].available, true);
  assert.equal(pathEvent.attachments[0].thumbUrl, pathEvent.attachments[0].url);
  assert.equal(nativeEvent.attachments[0].kind, 'image');
  for (const event of [pathEvent, nativeEvent]) {
    const response = await fetch(base + event.attachments[0].url);
    assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('cache-control'), 'private, max-age=86400');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-disposition') || '', /^inline; filename="[\w. -]+"$/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  }
  assert.equal((await fetch(base + pathEvent.attachments[0].thumbUrl + '?thumb=1')).status, 200);
  const unavailable = (event: any) => `/api/cards/codex-conv/attachments/${encodeURIComponent(`codex-conv~${event.id}`)}/0`;
  await t.test('an outside path has no URL and its route refuses it', async () => { assert.equal(outsideEvent.attachments[0].available, false); assert.equal((await fetch(base + unavailable(outsideEvent))).status, 404); });
  await t.test('a symlink escaping uploads has no URL and its route refuses it', async () => { assert.equal(escapeEvent.attachments[0].available, false); assert.equal((await fetch(base + unavailable(escapeEvent))).status, 404); });
  await t.test('an out-of-range block index is refused', async () => { assert.equal((await fetch(base + pathEvent.attachments[0].url.replace(/\/0$/, '/9'))).status, 404); });
  await t.test('an event token addressed to another card is refused', async () => { assert.equal((await fetch(base + pathEvent.attachments[0].url.replace('codex-conv~', 'other-card~'))).status, 404); });
  await t.test('a removed upload becomes unavailable', async () => { await rm(image); const removed = await api('/api/cards/codex-conv/conversation'); assert.equal(removed.data.events.find((event: any) => event.id === pathEvent.id).attachments[0].available, false); assert.equal((await fetch(base + pathEvent.attachments[0].url)).status, 404); });
});
