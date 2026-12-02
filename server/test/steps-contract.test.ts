import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeClaude, normalizeCodex, redact, lastTurns } from '../../shared/transcript.mjs';

const at = '2026-11-30T00:47:47Z';
const user = (id: string, content: string) => ({ type: 'user', uuid: id, timestamp: at, message: { content } });
const call = (id: string, name: string, input: object) => ({ type: 'assistant', uuid: `a-${id}`, timestamp: at, message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string, content: string, is_error = false) => ({ type: 'user', uuid: `r-${id}`, timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });
const item = (id: string, type: string, extra: object, phase = 'item_completed') => ({ type: 'event_msg', timestamp: at, payload: { type: phase, item: { id, type, ...extra } } });

test('Claude tool detail is bounded, redacted, and parallel calls all remain running', () => {
  const rows = [call('a', 'Bash', { command: 'echo hello\ntoken=abcdefg' }), call('b', 'WebSearch', { query: 'editor de código' }), call('c', 'WebFetch', { url: 'https://example.org/page' })];
  const running = normalizeClaude(rows).events;
  assert.deepEqual(running.map(e => e.status), ['running', 'running', 'running']);
  assert.ok(String(running[0].cmd).includes('echo hello'));
  assert.equal(running[1].query, 'editor de código');
  assert.equal(running[2].url, 'https://example.org/page');
  const out = 'x'.repeat(1700) + 'token=abcdefg' + 'y'.repeat(2700);
  const done = normalizeClaude([...rows, result('a', out), result('b', '[Title](https://example.org/a)\n[Second](https://example.org/b)'), result('c', 'PAGE'.repeat(500))]).events;
  assert.equal(done[0].status, 'done');
  assert.ok(String(done[0].out).startsWith('x'.repeat(1500)));
  assert.ok(String(done[0].out).endsWith('y'.repeat(2400)));
  assert.ok(String(done[0].out).length <= 4000);
  assert.ok(!String(done[0].out).includes('abcdefg'));
  assert.deepEqual(done[1].results, [{ title: 'Title', url: 'https://example.org/a' }, { title: 'Second', url: 'https://example.org/b' }]);
  const nativeSearch = normalizeClaude([call('links', 'WebSearch', { query: 'sample' }), result('links', 'Web search results\nLinks: [{"title":"Native title","url":"https://example.org/native"}]\nSummary')]).events[0];
  assert.deepEqual(nativeSearch.results, [{ title: 'Native title', url: 'https://example.org/native' }]);
  assert.ok(String(done[2].out).length <= 1500);
  assert.equal(done[0].ms, 0);
  const clipped = normalizeClaude([call('long', 'Bash', { command: 'x'.repeat(2500) }), result('long', 'done'), call('grep', 'Grep', { pattern: 'needle' }), result('grep', 'z'.repeat(2000)), call('glob', 'Glob', { pattern: '*.ts' }), result('glob', 'q'.repeat(2000))]).events;
  assert.ok(String(clipped[0].cmd).length <= 2000);
  assert.equal(String(clipped[1].out).length, 1500);
  assert.equal(String(clipped[2].out).length, 1500);
});

test('generic event tags become events and pasted wrappers are unwrapped', () => {
  const rows = [user('request', '\n<pasted_content id="x">\n[NEW-REQUEST] Please review the sample room\n</pasted_content>'), user('waiting', '[WAITING] A sample answer is pending'), user('owner', '[OWNER] Review this'), user('name', '[king 21:07Z] Reviewed')];
  const events = normalizeClaude(rows).events;
  assert.deepEqual(events.map(e => e.k), ['event', 'event', 'user', 'user']);
  assert.equal(events[0].tag, 'NEW-REQUEST');
  assert.equal(events[0].who, undefined);
  assert.equal(events[0].body, 'Please review the sample room');
  assert.ok(!String(events[0].text).includes('pasted_content'));
  assert.equal(events[1].tag, 'WAITING');
  assert.equal(events[1].from, undefined);
  assert.equal(events[2].from, 'owner');
  assert.equal(events[3].from, 'king');
  assert.equal(lastTurns(events, 2)[0].id, events[2].id);
});

test('generic event cards preserve body and optional stage without inferring a person', () => {
  const rows = [user('one', '[PROJECT-UPDATE] Choice recorded stage=review'), user('two', '[WAITING] Response pending'), user('three', '[FOLLOW-UP] Send the sample brief')];
  const events = normalizeClaude(rows).events;
  assert.deepEqual(events.map(e => ({ tag: e.tag, who: e.who, body: e.body, stage: e.stage })), [
    { tag: 'PROJECT-UPDATE', who: undefined, body: 'Choice recorded', stage: 'review' },
    { tag: 'WAITING', who: undefined, body: 'Response pending', stage: undefined },
    { tag: 'FOLLOW-UP', who: undefined, body: 'Send the sample brief', stage: undefined },
  ]);
});

test('a generic event can quote a later line without treating it as the owner', () => {
  const rows = [user('outer', '[NEW-REQUEST] Original request\n[PROJECT-UPDATE] More detail'), user('owner', '[OWNER] A direct message')];
  const events = normalizeClaude(rows).events;
  assert.deepEqual(events.map(e => e.k), ['event', 'user']);
  assert.equal(events[0].tag, 'NEW-REQUEST');
  assert.ok(String(events[0].text).includes('[PROJECT-UPDATE] More detail'));
  assert.equal(events[1].from, 'owner');
});

test('WhatsApp conversation ids survive redaction while mail addresses do not', () => {
  const ids = ['99900000001@s.whatsapp.net', '12345678901@g.us', '12345678901@lid', '12345678901@newsletter', '12345678901@broadcast'];
  const value = redact(ids.join(' ') + ' reader@example.com');
  for (const id of ids) assert.ok(value.includes(id), id);
  assert.ok(value.endsWith('[correo]'));
});

test('interrupted Claude agents become failed, including internal missing result', () => {
  const interrupted = normalizeClaude([call('agent', 'Agent', { description: 'Fetch pages', run_in_background: true }), user('stop', '[Request interrupted by user]')]).events;
  assert.equal(interrupted[0].status, 'failed');
  const missing = normalizeClaude([call('agent', 'Agent', { description: 'Fetch pages', run_in_background: true }), result('agent', 'Tool result missing due to internal error', true)]).events;
  assert.equal(missing[0].status, 'failed');
  // a foreground subagent cut by a new message: its only result is in the CLI's api-request-blob copy (measured 2026-11-30)
  const blob = normalizeClaude([call('fg', 'Agent', { description: 'Fetch pages' }), { type: 'api-request-blob', sessionId: 's', hash: 'h', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'fg', is_error: true, content: '[Tool result missing due to internal error]' }] } }, user('next', '[TAREA] Hola')]).events;
  assert.deepEqual(blob.map(e => [e.k, e.k === 'agent' ? e.status : '']), [['agent', 'failed'], ['event', '']]);
  // a blob never changes a step that has its own result
  const kept = normalizeClaude([call('ok', 'Bash', { command: 'true' }), result('ok', 'fine'), { type: 'api-request-blob', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ok', is_error: true, content: '[Tool result missing due to internal error]' }] } }]).events;
  assert.equal(kept[0].status, 'done');
});

test('Codex command, web and MCP steps expose detail and running status', () => {
  const rows = [item('cmd', 'CommandExecution', { command: ['echo hi'] }, 'item_started'), item('web', 'Extension', { kind: 'web.search', query: 'sample' }, 'item_started'), item('mcp', 'McpToolCall', { server: 'docs', tool: 'read' }, 'item_started')];
  assert.deepEqual(normalizeCodex(rows).events.map(e => e.status), ['running', 'running', 'running']);
  const done = normalizeCodex([...rows, item('cmd', 'CommandExecution', { command: ['echo hi'], aggregated_output: 'done' }), item('web', 'Extension', { kind: 'web.search', query: 'sample', results: [{ type: 'search_result', title: 'Page', url: 'https://example.org' }] }), item('mcp', 'McpToolCall', { server: 'docs', tool: 'read', result: 'body' })]).events;
  assert.equal(done[0].cmd, 'echo hi');
  assert.equal(done[0].out, 'done');
  assert.equal(done[1].query, 'sample');
  assert.deepEqual(done[1].results, [{ title: 'Page', url: 'https://example.org' }]);
  assert.equal(done[2].out, 'body');
});

test('invented review, program, and Codex transcripts preserve one public event per raw step', () => {
  const fixtures = [
    { name: 'review', rows: [user('review', '<pasted_content id="x">[TAREA] project=sample Ready | 30-Nov 00:00 UTC Ada Demo <reviewer@example.com></pasted_content>'), { type: 'assistant', uuid: 'thought', timestamp: at, message: { content: [{ type: 'thinking', thinking: 'checking' }, { type: 'text', text: 'Busco.' }] } }, call('search', 'WebSearch', { query: 'example' }), result('search', '[Result](https://example.org)')], expected: { event: 1, thinking: 1, text: 1, tool: 1 } },
    { name: 'program', rows: [user('start', '[TAREA] Revisar programa'), call('child', 'Agent', { description: 'Research', run_in_background: true }), call('web', 'WebSearch', { query: 'docs' }), result('web', '[Docs](https://example.org)'), result('child', 'Tool result missing due to internal error', true), { type: 'attachment', uuid: 'queued', timestamp: at, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'Sigue' } }, { type: 'assistant', uuid: 'answer', timestamp: at, message: { content: [{ type: 'text', text: 'Hecho.' }] } }], expected: { event: 1, agent: 1, tool: 1, user: 1, text: 1 } },
    { name: 'codex', codex: true, rows: [item('user', 'UserMessage', { content: [{ type: 'text', text: 'Go' }] }), item('think', 'Reasoning', {}), item('cmd', 'CommandExecution', { command: ['pwd'], aggregated_output: '/tmp' }), item('web', 'Extension', { kind: 'web.search', query: 'docs', results: [{ title: 'Docs', url: 'https://example.org' }] }), item('answer', 'AgentMessage', { content: [{ type: 'text', text: 'Step one.' }, { type: 'text', text: 'Done.' }] })], expected: { user: 1, thinking: 1, tool: 2, text: 2 } },
  ];
  for (const fixture of fixtures) {
    const events = (fixture.codex ? normalizeCodex(fixture.rows) : normalizeClaude(fixture.rows)).events;
    const counts = Object.fromEntries(Object.entries(fixture.expected).map(([kind]) => [kind, events.filter(e => e.k === kind).length]));
    assert.deepEqual(counts, fixture.expected, fixture.name);
  }
});
