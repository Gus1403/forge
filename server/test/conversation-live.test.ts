// Review of the live conversation server (iteration 9): one regression test per finding, plus the web client's requests.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, writeFile, appendFile, rm, readFile, stat, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/cards.js';
import { validate, type Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { tmux } from '../src/tmux.js';
import { ConversationService, liveText } from '../src/conversation.js';
import { normalizeClaude, redact } from '../../shared/transcript.mjs';

delete process.env.TMUX; delete process.env.TMUX_PANE;
process.env.FORJA_TMUX_SOCKET = `forja-test-conversation-live-${process.pid}`;
process.env.FORJA_ALLOW_NO_AUTH = '1';
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const line = (row: object) => JSON.stringify(row) + '\n';
let clock = 1730000000000;
const ts = () => new Date(clock += 1000).toISOString();
const user = (n: number | string, text = `Turno ${n}`) => ({ type: 'user', uuid: `u-${n}`, timestamp: ts(), message: { content: text } });
const assistant = (n: number | string, value = `Respuesta ${n}`) => ({ type: 'assistant', uuid: `a-${n}`, timestamp: ts(), message: { id: `msg-${n}`, content: [{ type: 'text', text: value }] } });
const queued = (n: number | string, prompt: string, mode = 'prompt') => ({ type: 'attachment', uuid: `q-${n}`, timestamp: ts(), attachment: { type: 'queued_command', commandMode: mode, prompt, origin: { kind: mode === 'prompt' ? 'human' : 'task-notification' }, ...(mode === 'prompt' ? { humanTurn: true } : {}) } });
let dir: string, home: string, config: Config, board: BoardService, server: ReturnType<typeof createHttp>, base: string, pid: number;
const services = new Set<ConversationService>();
const originalWatch = ConversationService.prototype.watch;
ConversationService.prototype.watch = function (this: ConversationService, ...args: Parameters<ConversationService['watch']>) { services.add(this); return originalWatch.apply(this, args); };
const service = (owner?: unknown) => [...services].find(item => !owner || (item as any).board === owner) as any;
const transcript = (session: string) => join(home, 'projects', 'sample', `${session}.jsonl`);
const useSession = (session: string) => writeFile(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: session }));
async function api(path: string, method = 'GET', body?: object, url = base) {
  const result = await fetch(url + path, { method, headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: result.status, data: await result.json() };
}
function collect(response: Response) {
  const frames: string[] = []; let raw = ''; const reader = response.body!.getReader();
  void (async () => { try { for (;;) { const value = await reader.read(); if (value.done) return; raw += Buffer.from(value.value).toString(); const parts = raw.split('\n\n'); raw = parts.pop() || ''; frames.push(...parts); } } catch { /* cancelled */ } })();
  return { frames, cancel: () => reader.cancel().catch(() => {}) };
}
async function until(check: () => boolean, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (check()) return true; await wait(50); }
  return check();
}
const data = (frame: string) => JSON.parse(frame.slice(frame.indexOf('data: ') + 6));
const frameKind = (frame: string) => /^event: (\S+)/.exec(frame)?.[1];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forja-conversation-live-'));
  home = join(dir, '.claude-7');
  await mkdir(join(home, 'sessions'), { recursive: true });
  await mkdir(join(home, 'projects', 'sample'), { recursive: true });
  const fake = join(dir, 'fakeclaude');
  await writeFile(fake, '#!/bin/sh\nwhile IFS= read -r line; do printf "%s\\n" "$line"; done\n');
  await chmod(fake, 0o755);
  config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: { claude: { label: 'Claude', process: 'fakeclaude', models: ['test'], homesGlob: home, homeEnv: 'CLAUDE_CONFIG_DIR', launch: fake, workingPattern: 'esc to interrupt' } }, sessionCwd: dir });
  await tmux(config, ['new-session', '-d', '-s', 'live', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' '${fake}'`]);
  const store = new Store(join(dir, 'state.json')); await store.load();
  board = new BoardService(config, store); await board.refresh();
  pid = board.conversationSource('live')!.pid!;
  assert.ok(pid);
  await useSession('live-one');
  await writeFile(transcript('live-one'), Array.from({ length: 5 }, (_, i) => line(user(i + 1)) + line(assistant(i + 1))).join(''));
  server = createHttp(board);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  assert.equal(board.card('live')?.conversation, true);
});
after(async () => {
  ConversationService.prototype.watch = originalWatch;
  await new Promise<void>(resolve => server?.close(() => resolve()));
  await tmux(config, ['kill-server']).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('P1-1 a client that leaves while the watch starts frees its watcher and its SSE slot', async () => {
  const slow = ConversationService.prototype.watch;
  ConversationService.prototype.watch = async function (this: ConversationService, ...args: Parameters<ConversationService['watch']>) { await wait(400); return slow.apply(this, args); };
  config.maxSseClients = 1;
  try {
    const abort = new AbortController();
    const pending = fetch(base + '/api/events?conversation=live', { signal: abort.signal }).catch(() => null);
    await wait(100); abort.abort(); await pending;
    await wait(1500);
    ConversationService.prototype.watch = slow;
    assert.equal(service(board)?.tails.size ?? 0, 0, 'no tail is left running for a client that is gone');
    const next = await fetch(base + '/api/events?conversation=live');
    assert.equal(next.status, 200, 'the slot of the aborted client is free again');
    await next.body?.cancel();
  } finally { ConversationService.prototype.watch = slow; config.maxSseClients = undefined; }
  await until(() => (service(board)?.tails.size ?? 0) === 0, 3000);
  assert.equal(service(board).tails.size, 0);
});

test('P1-2 live text comes only from the live status line just above the input box', () => {
  const box = '\n──────────────────────────────\n❯ \n──────────────────────────────\n  Opus 5.5 | ctx: 45.2k/200.0k (23%)\n  ⏵⏵ bypass permissions on';
  const working = `  Respuesta anterior.\n\n✻ Churned for 41s · done 9:12 PM\n\n● Escribo el plan.\n  Segunda línea.\n\n✽ Elucidating… (9m 54s · ↓ 10.7k tokens · thought for 7s)\n  ⎿  Tip: Use /btw to ask a quick side question\n${box}`;
  assert.equal(liveText(working), 'Escribo el plan.\nSegunda línea.');
  const commandProgress = `● Printing 1-1000, waiting 40 seconds, writing the marker file · 18s\n  ⎿  $ seq 1 1000; sleep 40; echo DONE\n\n✽ Elucidating… (18s)\n${box}`;
  assert.equal(liveText(commandProgress), null, 'a command timer is a tool step, not assistant text');
  assert.equal(liveText(commandProgress.replace(' · 18s', '')), null, 'the tool is still a step before its timer appears');
  for (const glyph of ['·', '✢', '✶', '✻']) assert.equal(liveText(`● Bloque.\n\n${glyph} Pondering… (3s)\n${box}`), 'Bloque.', glyph);
  for (const idle of [
    // a finished turn just above the box (the common idle screen)
    `● El resumen terminó.\n  Con una segunda línea.\n\n✻ Churned for 26s · done 1:09 AM\n${box}`,
    // a finished line after the last ●: that block belongs to an earlier turn
    `● Bloque viejo.\n\n✻ Churned for 3s\n\n✢ Pondering… (2s)\n${box}`,
    // waiting for agents is work, but nothing is being written
    `● Lancé dos agentes.\n\n✻ Waiting for 2 background agents to finish\n${box}`,
    // an answer that quotes a status line is indented under its ●
    `● Revisé el panel:\n  ✻ Working… (3s)\n${box}`,
    // a plain idle box
    `● Listo.\n${box}`,
  ]) assert.equal(liveText(idle), null, idle);
});

test('P1-3 messages queued while busy become user events, deduped, and count as human turns', async () => {
  const at = '2026-10-19T00:00:00Z';
  const records: any[] = [
    { type: 'user', uuid: 'u1', timestamp: at, message: { content: 'Hola' } },
    { type: 'assistant', uuid: 'a1', timestamp: at, message: { content: [{ type: 'tool_use', id: 'agent1', name: 'Agent', input: { description: 'Investigar', run_in_background: true } }] } },
    { type: 'user', uuid: 'r1', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'agent1', content: 'launched' }] }, toolUseResult: { status: 'async_launched' } },
    { type: 'attachment', uuid: 'q1', timestamp: at, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'Mientras tanto revisa el plan', origin: { kind: 'human' }, humanTurn: true } },
    { type: 'attachment', uuid: 'q2', timestamp: at, attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: '<task-notification><tool-use-id>agent1</tool-use-id><status>completed</status><result>Hecho</result></task-notification>', origin: { kind: 'task-notification' } } },
    { type: 'assistant', uuid: 'a2', timestamp: at, message: { content: [{ type: 'text', text: 'Revisado' }] } },
    // Claude can record the same prompt again as a user row: it must not show twice
    { type: 'user', uuid: 'u2', timestamp: at, message: { content: 'Mientras tanto revisa el plan' } },
  ];
  const events = normalizeClaude(records).events;
  assert.deepEqual(events.filter(event => event.k === 'user').map(event => [event.id, event.text]), [['u:u1:0', 'Hola'], ['u:q1:0', 'Mientras tanto revisa el plan']]);
  assert.equal(events.find(event => event.k === 'agent')?.status, 'done');
  assert.deepEqual(normalizeClaude(records).events.map(event => event.id), events.map(event => event.id));
  // paging counts the queued message as the newest human turn
  await writeFile(transcript('queued-one'), line(user(1)) + line(assistant(1)) + line(user(2)) + line(assistant(2)) + line(queued(3, 'Mensaje en cola')) + line(assistant(3)));
  await useSession('queued-one');
  try {
    const page = await api('/api/cards/live/conversation?limit=1');
    assert.equal(page.status, 200);
    assert.deepEqual(page.data.events.filter((event: any) => event.k === 'user').map((event: any) => event.text), ['Mensaje en cola']);
    const older = await api(`/api/cards/live/conversation?limit=1&before=${encodeURIComponent(page.data.before)}`);
    assert.deepEqual(older.data.events.filter((event: any) => event.k === 'user').map((event: any) => event.text), ['Turno 2']);
  } finally { await useSession('live-one'); }
});

test('CLI queue survives a fresh status read and leaves in native operation order', async () => {
  const fixture = (await readFile(join(import.meta.dirname, 'fixtures', 'claude-queue.jsonl'), 'utf8')).trimEnd().split('\n');
  await writeFile(transcript('queue-operations'), line(user('start', 'Turno activo')) + fixture.slice(0, 2).join('\n') + '\n');
  await useSession('queue-operations');
  try {
    const status = await api('/api/cards/live/conversation/status');
    assert.equal(status.status, 200);
    assert.deepEqual(status.data.queued, ['Primero en cola.', 'Segundo en cola.']);
    assert.equal(status.data.queuedCount, 2);
    // A browser reload reads status again while the server and CLI keep running.
    assert.deepEqual((await api('/api/cards/live/conversation/status')).data.queued, status.data.queued);
    const stream = collect(await fetch(base + '/api/events?conversation=live&only=conversation'));
    try {
      assert.ok(await until(() => stream.frames.some(frame => frameKind(frame) === 'conversation-status')));
      assert.deepEqual(data(stream.frames.find(frame => frameKind(frame) === 'conversation-status')!).queued, status.data.queued);
      await appendFile(transcript('queue-operations'), fixture[2] + '\n');
      assert.deepEqual((await api('/api/cards/live/conversation/status')).data.queued, ['Segundo en cola.']);
      await appendFile(transcript('queue-operations'), fixture[3] + '\n');
      assert.deepEqual((await api('/api/cards/live/conversation/status')).data.queued, []);
    } finally { stream.cancel(); }
  } finally { await useSession('live-one'); }
});

test('Claude interrupt drains queued texts through the CLI dequeue records', async () => {
  const fixture = (await readFile(join(import.meta.dirname, 'fixtures', 'claude-queue-interrupt.jsonl'), 'utf8')).trimEnd().split('\n');
  await writeFile(transcript('queue-interrupt'), line(user('interrupt-start', 'Turno activo')) + fixture.slice(0, 2).join('\n') + '\n');
  await useSession('queue-interrupt');
  try {
    assert.deepEqual((await api('/api/cards/live/conversation/status')).data.queued, ['Interrupt one.', 'Interrupt two.']);
    await appendFile(transcript('queue-interrupt'), fixture.slice(2).join('\n') + '\n');
    assert.deepEqual((await api('/api/cards/live/conversation/status')).data.queued, []);
  } finally { await useSession('live-one'); }
});

test('queued status uses owner-facing names and text without private paths or internal markers', async () => {
  const content = 'Attached file: /tmp/work/uploads/20261113/123e4567-e89b-12d3-a456-426614174000-report.pdf\n<pasted_content source="paste">\nPasted lines\n</pasted_content>\ntoken=abcdefg';
  const operation = (value: string) => line({ type: 'queue-operation', operation: 'enqueue', timestamp: ts(), sessionId: 'fixture', content: value });
  await writeFile(transcript('queue-text'), line(user('queue-text-start', 'Turno activo')) + operation(content) + operation('<task-notification>internal</task-notification>'));
  await useSession('queue-text');
  try {
    const queued = (await api('/api/cards/live/conversation/status')).data.queued;
    assert.equal(queued.length, 1);
    assert.ok(queued[0].includes('report.pdf') && queued[0].includes('Pasted lines'));
    assert.ok(!queued[0].includes('/tmp/') && !queued[0].includes('<pasted_content') && !queued[0].includes('abcdefg'));
  } finally { await useSession('live-one'); }
});

test('P2 per-watcher state stays bounded to the window while thousands of rows arrive', async () => {
  await writeFile(transcript('growth-one'), line(user(1)) + line(assistant(1)));
  await useSession('growth-one');
  const stream = collect(await fetch(base + '/api/events?conversation=live'));
  try {
    assert.ok(await until(() => stream.frames.some(frame => frameKind(frame) === 'conversation')));
    for (let batch = 0; batch < 10; batch++) {
      await appendFile(transcript('growth-one'), Array.from({ length: 500 }, (_, i) => line(assistant(`g-${batch}-${i}`, `Bloque ${batch}-${i} ${'x'.repeat(200)}`))).join(''));
      await wait(700);
    }
    assert.ok(await until(() => stream.frames.some(frame => frame.includes('Bloque 9-499'))), 'the last row arrived');
    const tail = service(board).tails.get('live').tail;
    const sizes: Record<string, number> = {};
    const measure = (owner: Record<string, unknown>, prefix: string) => {
      for (const [name, value] of Object.entries(owner)) {
        if (value instanceof Map || value instanceof Set) sizes[prefix + name] = value.size;
        else if (Array.isArray(value)) sizes[prefix + name] = value.length;
        else if (value && typeof value === 'object' && !prefix && !(value instanceof Buffer) && name !== 'service' && name !== 'source' && name !== 'watcher' && name !== 'timer' && name !== 'liveTimer') measure(value as Record<string, unknown>, name + '.');
      }
    };
    measure(tail, '');
    const over = Object.entries(sizes).filter(([, size]) => size > 3000);
    assert.deepEqual(over, [], `collections over the window: ${JSON.stringify(sizes)}`);
  } finally { stream.cancel(); await useSession('live-one'); }
});

test('P2 a switch to a large existing transcript reads a bounded tail and tells the client to reset', async () => {
  const big = transcript('big-one');
  const handle = await open(big, 'w');
  let chunk = line(user('big-start'));
  for (let i = 0; i < 200000; i++) { chunk += line(assistant(`big-${i}`, `fila ${i}`)); if (chunk.length > 1 << 20) { await handle.write(chunk); chunk = ''; } }
  await handle.write(chunk + line(user('big-last', 'Último turno')) + line(assistant('big-last', 'Fin del archivo grande'))); await handle.close();
  const size = (await stat(big)).size;
  await useSession('live-one');
  const stream = collect(await fetch(base + '/api/events?conversation=live'));
  try {
    assert.ok(await until(() => stream.frames.some(frame => frameKind(frame) === 'conversation')));
    await useSession('big-one');
    assert.ok(await until(() => stream.frames.some(frame => frame.includes('Fin del archivo grande')), 12000), 'the new transcript reaches the client');
    const reset = stream.frames.findIndex(frame => frameKind(frame) === 'conversation-reset');
    assert.ok(reset >= 0, 'a conversation-reset frame was sent');
    assert.equal(data(stream.frames[reset]).sessionId, 'big-one');
    const tail = service(board).tails.get('live').tail;
    assert.equal(tail.offset, size);
    assert.ok(tail.normalizer.events.length <= 3000);
    await appendFile(big, line(assistant('big-after', 'Tras el cambio')));
    assert.ok(await until(() => stream.frames.some(frame => frame.includes('Tras el cambio'))), 'appends after the switch still arrive');
  } finally { stream.cancel(); await useSession('live-one'); }
});

test('P2 a block appended between the page and the stream is delivered, and `after` resumes exactly', async () => {
  await writeFile(transcript('gap-one'), line(user(1)) + line(assistant(1)) + line(user(2)) + line(assistant(2)));
  await useSession('gap-one');
  try {
    await until(() => (service(board)?.tails.size ?? 0) === 0, 3000);
    const page = await api('/api/cards/live/conversation?limit=5');
    assert.equal(page.status, 200);
    await appendFile(transcript('gap-one'), line(assistant('gap', 'Entre página y stream')));
    let stream = collect(await fetch(base + '/api/events?conversation=live'));
    assert.ok(await until(() => stream.frames.some(frame => frame.includes('Entre página y stream'))), 'the block appended before the stream opened arrives');
    stream.cancel();
    await until(() => (service(board)?.tails.size ?? 0) === 0, 3000);
    // three whole turns between the page and the stream: `after` covers them, not only the last two turns
    const resume = await api('/api/cards/live/conversation?limit=5');
    assert.ok(resume.data.after);
    await appendFile(transcript('gap-one'), [3, 4, 5].map(n => line(user(n)) + line(assistant(`gap-${n}`, `Turno perdido ${n}`))).join(''));
    stream = collect(await fetch(base + `/api/events?conversation=live&after=${encodeURIComponent(resume.data.after)}`));
    assert.ok(await until(() => stream.frames.some(frame => frameKind(frame) === 'conversation')));
    const first = stream.frames.find(frame => frameKind(frame) === 'conversation')!;
    assert.equal(data(first).resync, true);
    for (const n of [3, 4, 5]) assert.ok(first.includes(`Turno perdido ${n}`), `turn ${n} in the first frame`);
    assert.ok(!stream.frames.some(frame => frameKind(frame) === 'conversation-reset'));
    stream.cancel();
    // a cursor from another transcript cannot be honoured: the client is told to reset
    await writeFile(transcript('gap-two'), line(user(9)) + line(assistant(9)));
    await useSession('gap-two');
    await until(() => (service(board)?.tails.size ?? 0) === 0, 3000);
    stream = collect(await fetch(base + `/api/events?conversation=live&after=${encodeURIComponent(resume.data.after)}`));
    assert.ok(await until(() => stream.frames.some(frame => frameKind(frame) === 'conversation-reset')));
    stream.cancel();
  } finally { await useSession('live-one'); }
});

test('P2 the shadow counter never pushes frames to a watcher', async () => {
  const shadowConfig: Config = { ...config, conversation: { enabled: true, shadow: true } };
  const shadowBoard = new BoardService(shadowConfig, board.store); await shadowBoard.refresh();
  const shadowServer = createHttp(shadowBoard);
  await new Promise<void>(resolve => shadowServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(shadowServer.address() as import('node:net').AddressInfo).port}`;
  try {
    await useSession('live-one');
    // the shadow tails start on their own; the watcher opens once one exists
    const probe = collect(await fetch(url + '/api/events?conversation=live'));
    assert.ok(await until(() => (service(shadowBoard)?.shadowTails.size ?? 0) > 0, 12000), 'a shadow tail runs');
    probe.cancel();
    await wait(300);
    const stream = collect(await fetch(url + '/api/events?conversation=live'));
    assert.ok(await until(() => stream.frames.some(frame => frameKind(frame) === 'conversation')));
    await appendFile(transcript('live-one'), line(assistant('shadow', 'Una sola vez con sombra')));
    await wait(2500);
    stream.cancel();
    assert.equal(stream.frames.filter(frame => frame.includes('Una sola vez con sombra')).length, 1);
  } finally { await new Promise<void>(resolve => shadowServer.close(() => resolve())); }
});

test('P2 redaction hides more secret shapes without hiding ordinary hashes', () => {
  const hex32 = 'd3b07384d113edec49eaa6238ad5ff00';
  const aws = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCY' + 'EXAMPLEKEY';
  for (const [secret, text] of [[hex32, `app secret ${hex32}`], [hex32, `Twilio token is ${hex32}`], [aws, `aws ${aws}`], ['S3cr3tPass', 'mysql -uroot -pS3cr3tPass db'], ['S3cr3tPass', "mysqldump -p'S3cr3tPass' db"], ['hunter22x', 'sshpass -p hunter22x ssh host'], ['abc12', 'login --password=abc12'], ['abc', 'password=abc']]) {
    assert.ok(!redact(text).includes(secret), text);
  }
  for (const text of ['commit 3f2a1b9 fixed it', 'checksum d41d8cd98f00b204e9800998ecf8427e of the file', 'id 123e4567-e89b-12d3-a456-426614174000', 'mkdir -p /tmp/x', 'mysql -P3306 -h db -u root', 'frontend/src/components/AppShellLayout42', 'the password is required here']) {
    assert.equal(redact(text), text, text);
  }
});

test('P2 each tick normalizes only the rows that arrived', async () => {
  await useSession('live-one');
  const stream = collect(await fetch(base + '/api/events?conversation=live'));
  try {
    assert.ok(await until(() => stream.frames.some(frame => frameKind(frame) === 'conversation')));
    const tail = service(board).tails.get('live').tail;
    await wait(700);
    const start = tail.rowsNormalized;
    assert.equal(typeof start, 'number');
    await appendFile(transcript('live-one'), line(assistant('inc-1', 'Incremental uno')) + line(assistant('inc-2', 'Incremental dos')) + line(assistant('inc-3', 'Incremental tres')));
    assert.ok(await until(() => stream.frames.some(frame => frame.includes('Incremental tres'))));
    assert.equal(tail.rowsNormalized - start, 3);
  } finally { stream.cancel(); }
});

test('web requests: features flag, conversation-only stream, initial status and tasks frames', async () => {
  await useSession('live-one');
  assert.deepEqual((await api('/api/state')).data.features, { conversation: true });
  assert.equal((await fetch(base + '/api/events?only=conversation')).status, 400);
  const stream = collect(await fetch(base + '/api/events?conversation=live&only=conversation'));
  try {
    assert.ok(await until(() => stream.frames.some(frame => frameKind(frame) === 'conversation-status') && stream.frames.some(frame => frameKind(frame) === 'conversation-tasks'), 5000));
    assert.equal(stream.frames.filter(frame => frameKind(frame) === 'conversation-status').length, 1);
    assert.equal(stream.frames.filter(frame => frameKind(frame) === 'conversation-tasks').length, 1);
    assert.equal(frameKind(stream.frames[0]), 'conversation');
    assert.ok(!stream.frames.some(frame => frameKind(frame) === 'state'));
  } finally { stream.cancel(); }
  config.conversation!.enabled = false; await board.refresh();
  try { assert.deepEqual((await api('/api/state')).data.features, { conversation: false }); }
  finally { config.conversation!.enabled = true; await board.refresh(); }
});

test('web requests: a task subscription streams conversation-task chunks', async () => {
  await writeFile(transcript('task-one'), line(user(1)) + line({ type: 'assistant', uuid: 'bg-call-live', timestamp: ts(), message: { content: [{ type: 'tool_use', id: 'tool-bg-live', name: 'Bash', input: { description: 'Tarea sintética', command: 'printf hola', run_in_background: true } }] } })
    + line({ type: 'user', uuid: 'bg-result-live', timestamp: ts(), message: { content: [{ type: 'tool_result', tool_use_id: 'tool-bg-live', content: 'launched' }] }, toolUseResult: { backgroundTaskId: 'blivetask' } }));
  const taskDir = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 'task-one', 'tasks');
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'blivetask.output'), 'primera línea\n');
  await useSession('task-one');
  const stream = collect(await fetch(base + '/api/events?conversation=live&task=blivetask'));
  try {
    assert.ok(await until(() => stream.frames.some(frame => frameKind(frame) === 'conversation-task' && frame.includes('primera línea'))));
    await appendFile(join(taskDir, 'blivetask.output'), 'segunda línea\n');
    assert.ok(await until(() => stream.frames.some(frame => frameKind(frame) === 'conversation-task' && frame.includes('segunda línea'))));
    const chunks = stream.frames.filter(frame => frameKind(frame) === 'conversation-task').map(frame => data(frame));
    assert.ok(chunks.every(chunk => chunk.taskId === 'blivetask'));
  } finally { stream.cancel(); await rm(join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', 'task-one'), { recursive: true, force: true }); await useSession('live-one'); }
});

test('web requests: answer and permission controls check the prompt and send the keys in one step', async () => {
  const fake = join(dir, 'menu', 'fakeclaude');
  const log = join(dir, 'menu', 'keys.log');
  await mkdir(join(dir, 'menu'), { recursive: true });
  // the real AskUserQuestion layout (fixtures/claude-screens/question.txt), stable; keys are logged without echo
  const screen = join(import.meta.dirname, 'fixtures', 'claude-screens', 'question.txt');
  await writeFile(fake, `#!/bin/sh\ncat '${screen}'\nstty raw -echo\ncat -v > '${log}'\n`);
  await chmod(fake, 0o755);
  await tmux(config, ['new-session', '-d', '-s', 'menu-fixture', '-x', '120', '-y', '40', '-c', dir, `exec env CLAUDE_CONFIG_DIR='${home}' '${fake}'`]);
  try {
    let menuPid: number | undefined;
    for (let i = 0; i < 40 && !(menuPid = board.conversationSource('menu-fixture')?.pid); i++) { await board.refresh(); await wait(100); }
    assert.ok(menuPid);
    await writeFile(join(home, 'sessions', `${menuPid}.json`), JSON.stringify({ sessionId: 'session-menu' }));
    await writeFile(transcript('session-menu'), line(user('menu')));
    let status: any;
    let last: unknown;
    for (let i = 0; i < 60; i++) { const r = await api('/api/cards/menu-fixture/conversation/status'); last = [r.status, r.data?.screen?.kind ?? r.data?.error]; if (r.status === 200 && r.data.screen.kind === 'question') { status = r.data; break; } await wait(100); }
    assert.equal(status?.screen.kind, 'question', `last status ${JSON.stringify(last)}`);
    const route = '/api/cards/menu-fixture/conversation/control';
    const expected = { expectedSessionId: status.sessionId, expectedScreenNonce: status.screen.nonce };
    assert.equal((await api(route, 'POST', { op: 'answer', value: '2', ...expected, expectedScreenNonce: 'stale' })).status, 409);
    assert.equal((await api(route, 'POST', { op: 'unknown-op', ...expected })).status, 409, 'an unknown op on a question screen');
    assert.equal((await api(route, 'POST', { op: 'permission', value: 'yes', ...expected })).status, 409, 'a permission answer on a question screen');
    assert.equal((await api(route, 'POST', { op: 'answer', value: 'dos', ...expected })).status, 400);
    assert.equal((await readFile(log, 'utf8').catch(() => '')), '', 'nothing reached the pane');
    assert.equal((await api(route, 'POST', { op: 'answer', value: '2', ...expected })).status, 200);
    assert.ok(await until(() => true));
    await wait(300);
    const keys = await readFile(log, 'utf8');
    assert.match(keys, /^(?:\^\[\[B|\^\[OB){2}\^M$/, 'two Down then Enter');
  } finally { await tmux(config, ['kill-session', '-t', '=menu-fixture:']).catch(() => {}); }
});
