#!/usr/bin/env node
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { mkdirSync, appendFileSync, existsSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const home = process.env.CLAUDE_CONFIG_DIR, id = process.env.FORJA_NATIVE_ID;
const dir = join(home, 'projects', 'fake'); mkdirSync(dir, { recursive: true });
const transcript = join(dir, `${id}.jsonl`);
const promptTarget = process.argv[process.argv.indexOf('--permission-prompts') + 1];
let active = null, request = null, silentInterrupt = false;
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const row = value => appendFileSync(transcript, JSON.stringify({ uuid: randomUUID(), sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString(), ...value }) + '\n');
const finish = (text, error = false) => {
  if (!active) return;
  clearInterval(active.timer);
  if (text) { emit({ type: 'assistant', message: { id: active.messageId, content: [{ type: 'text', text }] } }); row({ type: 'assistant', message: { id: active.messageId, role: 'assistant', content: [{ type: 'text', text }] } }); }
  emit({ type: 'result', is_error: error, session_id: id, ...(error ? { result: text } : {}) }); active = null;
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const v = JSON.parse(line);
  if (v.type === 'control_response' && request) { const pending = request; request = null; if (v.response?.response?.behavior === 'deny') finish('Denied.'); else if (pending === 'question') finish(Object.values(v.response?.response?.updatedInput?.answers || {}).includes('A') ? 'Answer received.' : 'Wrong answer.'); else finish('Approved.'); return; }
  if (v.type === 'control_request' && v.request?.subtype === 'interrupt') {
    if (silentInterrupt) return;
    if (request !== 'background') finish('', true);
    emit({ type: 'control_response', response: { subtype: 'success', request_id: v.request_id } });
    if (request === 'background') finish('', true);
    return;
  }
  if (v.type !== 'user') return;
  if (request === 'background') finish('Background finished.');
  const content = v.message?.content, prompt = typeof content === 'string' ? content : content?.map(part => part.text || '').join('\n') || '';
  if (Array.isArray(content) && content.some(part => part.type === 'image')) writeFileSync(join(home, 'image-received.json'), JSON.stringify(content.map(part => ({ type: part.type, media_type: part.source?.media_type, bytes: part.source?.data?.length || 0 }))));
  if (Array.isArray(content) && content.some(part => part.type === 'text' && part.text?.startsWith('Attached file: '))) writeFileSync(join(home, 'file-received.json'), JSON.stringify(content.filter(part => part.type === 'text' && part.text?.startsWith('Attached file: '))));
  // like the real CLI, a message with an image or document keeps its blocks in the transcript (text alone stays a string)
  row({ type: 'user', message: { role: 'user', content: Array.isArray(content) && content.some(part => part.type !== 'text') ? content : prompt } });
  const messageId = `msg-${randomUUID()}`;
  active = { messageId, timer: null };
  if (existsSync(join(home, 'limit-reached'))) { finish("You've hit your usage limit.", true); return; }
  if (prompt.startsWith('stray assistant')) {
    silentInterrupt = prompt.endsWith('silent');
    finish('Task started.');
    emit({ type: 'assistant', message: { id: randomUUID(), content: [] } });
    return;
  }
  if (prompt === 'start notification' || prompt === 'notice only') {
    finish('Task started.');
    emit({ type: 'user', message: { content: [{ type: 'text', text: '<task-notification><task-id>sample</task-id></task-notification>' }] } });
    if (prompt === 'notice only') return;
    active = { messageId: randomUUID(), timer: null };
    emit({ type: 'stream_event', event: { type: 'message_start', message: { id: active.messageId } } });
    request = 'background';
    emit({ type: 'control_request', request_id: 'background', request: { subtype: 'can_use_tool', tool_name: 'Write' } });
    return;
  }
  if (/sample failure/.test(prompt)) { finish('test rejection', true); return; }
  if (/auth prose/.test(prompt)) { finish('Failed to authenticate with the example CRM: its key was rejected.'); return; }
  // An account home whose sign-in is gone answers every turn the way the CLI does.
  if (existsSync(join(home, 'signed-out'))) { finish('Failed to authenticate: this login reached its time limit and cannot be renewed.', true); return; }
  if (process.env.FAKE_AUTH_FAIL === '1' && prompt.startsWith('[FORGE_HARNESS_HANDOFF]')) { finish('Failed to authenticate: OAuth session expired and could not be refreshed', true); return; }
  if (/crash/.test(prompt) && !existsSync(join(dir, 'crashed'))) { writeFileSync(join(dir, 'crashed'), '1'); process.exit(7); }
  if (prompt.startsWith('[subswitch]') && existsSync(join(home, 'pause-continuation')) || /approve/.test(prompt)) { request = 'permission'; emit({ type: 'control_request', request_id: 'approval-1', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: join(process.cwd(), 'proof.txt'), content: 'ok' } } }); return; }
  if (/question/.test(prompt)) { if (promptTarget !== 'host') { finish('AskUserQuestion unavailable.'); return; } request = 'question'; emit({ type: 'control_request', request_id: 'question-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }] } } }); return; }
  if (/whoami/.test(prompt)) { const cli = process.env.FORJA_TEST_CLI; const result = spawnSync(process.execPath, [cli, 'whoami'], { encoding: 'utf8' }); finish(result.stdout.trim() || result.stderr.trim()); return; }
  if (/background (live|gated|stop)/.test(prompt)) {
    const gated = /background gated/.test(prompt), stop = /background stop/.test(prompt);
    const turnRelease = join(home, 'native', `${process.env.FORJA_SESSION}-turn-release`);
    const taskRelease = join(home, 'native', `${process.env.FORJA_SESSION}-task-release`);
    const taskId = 'shell-claude-live', toolId = 'bg-claude-live';
    const output = join(home, 'native', 'tasks', `${taskId}.output`); mkdirSync(join(home, 'native', 'tasks'), { recursive: true }); writeFileSync(output, '');
    const fd = openSync(output, 'a');
    const child = spawn('/bin/sh', gated ? ['-c', 'while [ ! -f "$1" ]; do sleep .05; done', 'sh', taskRelease] : ['-c', stop ? 'sleep 30' : 'sleep 5'], { stdio: ['ignore', fd, fd], detached: true }); closeSync(fd);
    child.on('exit', code => { appendFileSync(output, `\n[exited with code ${code ?? -1}]\n`); emit({ type: 'task_notification', task_id: taskId, status: code === 0 ? 'completed' : 'failed', summary: 'Background finished' }); });
    const task = { type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'sleep 5', description: 'Review live background job', run_in_background: true } };
    emit({ type: 'assistant', message: { id: messageId, content: [task] } });
    emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: `Command running in background with ID: ${taskId}. Output is being written to: ${output}.` }] } });
    if (gated) { const timer = setInterval(() => { if (existsSync(turnRelease)) { clearInterval(timer); finish('Background started.'); } }, 40); }
    else setTimeout(() => finish('Background started.'), 350);
    return;
  }
  if (/background task/.test(prompt)) {
    const gated = /background task gated/.test(prompt);
    const taskRelease = join(home, 'native', `${process.env.FORJA_SESSION}-task-release`);
    const task = { type: 'tool_use', id: 'bg-claude-1', name: 'Bash', input: { command: 'sleep 1', description: 'Background command', run_in_background: true } };
    emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { ...task, input: {} } } });
    emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
    emit({ type: 'assistant', message: { id: messageId, content: [task] } });
    emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'bg-claude-1', content: 'Command running in background with ID: shell-claude-1. Output is being written to: /tmp/shell-claude-1.output.' }] } });
    const complete = () => { emit({ type: 'task_notification', task_id: 'shell-claude-1', status: 'completed', summary: 'Command done' }); finish('Background started.'); };
    if (gated) { const timer = setInterval(() => { if (existsSync(taskRelease)) { clearInterval(timer); complete(); } }, 40); }
    else setTimeout(complete, 1000);
    return;
  }
  if (/child agent task/.test(prompt)) {
    const task = { type: 'tool_use', id: 'child-claude-1', name: 'Agent', input: { prompt: 'Inspect', description: 'Child task' } };
    emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { ...task, input: {} } } });
    emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
    emit({ type: 'assistant', message: { id: messageId, content: [task] } });
    emit({ type: 'assistant', parent_tool_use_id: task.id, message: { id: `child-${messageId}`, content: [{ type: 'text', text: 'Child step' }] } });
    emit({ type: 'task_notification', task_id: task.id, status: 'completed', summary: 'Child done' });
    finish('Parent done.');
    return;
  }
  if (/model gate/.test(prompt)) {
    const release = join(home, 'native', `${process.env.FORJA_SESSION}-model-release`);
    active.timer = setInterval(() => { if (existsSync(release)) finish('Gate finished.'); }, 40);
    return;
  }
  const answer = /context/.test(prompt) ? 'Context kept.' : '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20';
  const chunks = answer.match(/.{1,2}/gs) || [];
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: messageId } } });
  emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } });
  let index = 0;
  active.timer = setInterval(() => {
    if (!active) return;
    if (index >= chunks.length) { finish(answer); return; }
    emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: chunks[index++] } } });
  }, /long/.test(prompt) ? /^(switch-queued-|switch-auth-rollback)/.test(process.env.FORJA_SESSION || '') ? 500 : 100 : 5);
});
