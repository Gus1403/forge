#!/usr/bin/env node
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { mkdirSync, appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const home = process.env.CODEX_HOME;
let threadId = '', turnId = '', active = null, path = '';
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const row = (type, payload) => appendFileSync(path, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n');
const finish = (text, status = 'completed', error) => {
  if (!active) return;
  clearInterval(active.timer);
  if (text) { emit({ method: 'item/completed', params: { threadId, item: { id: active.itemId, type: 'agentMessage', text } } }); row('event_msg', { type: 'item_completed', item: { id: active.itemId, type: 'AgentMessage', text } }); }
  emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status, ...(error ? { error } : {}) } } }); active = null;
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const v = JSON.parse(line); if (v.method === 'initialized') return;
  if (v.id !== undefined && !v.method && active?.requestId === v.id) { finish(v.result?.decision === 'decline' ? 'Denied.' : v.result?.answers ? Object.values(v.result.answers).includes('A') ? 'Answer received.' : 'Wrong answer.' : 'Approved.'); return; }
  if (v.method === 'initialize') { setTimeout(() => emit({ id: v.id, result: { userAgent: 'fake' } }), existsSync(join(home, 'slow-start')) ? 700 : 0); return; }
  if (v.method === 'thread/start' || v.method === 'thread/resume') {
    threadId = v.params?.threadId || randomUUID();
    const day = new Date().toISOString().slice(0, 10).split('-'); const dir = join(home, 'sessions', ...day); mkdirSync(dir, { recursive: true });
    path = v.params?.path || join(dir, `rollout-fake-${threadId}.jsonl`);
    emit({ id: v.id, result: { thread: { id: threadId, path } } }); return;
  }
  if (v.method === 'turn/interrupt') { finish('', 'interrupted'); emit({ id: v.id, result: {} }); return; }
  if (v.method !== 'turn/start') return;
  turnId = randomUUID(); const prompt = v.params?.input?.find(item => item.type === 'text')?.text || '';
  row('turn_context', { model: v.params?.model, effort: v.params?.effort });
  if (v.params?.input?.some(item => item.type === 'localImage')) writeFileSync(join(home, 'image-received.json'), JSON.stringify(v.params.input.filter(item => item.type === 'localImage')));
  if (v.params?.input?.some(item => item.type === 'text' && item.text?.startsWith('Attached file: '))) writeFileSync(join(home, 'file-received.json'), JSON.stringify(v.params.input.filter(item => item.type === 'text' && item.text?.startsWith('Attached file: '))));
  if (prompt !== 'pause before recording') row('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: prompt }] } });
  if (/^pause (before|after) recording$/.test(prompt)) { writeFileSync(path + '.paused', ''); return; }
  const itemId = randomUUID(); active = { itemId, timer: null };
  if (process.env.FAKE_AUTH_FAIL === '1' && prompt.startsWith('[FORGE_HARNESS_HANDOFF]')) { emit({ id: v.id, result: { turn: { id: turnId } } }); finish('Failed to authenticate: OAuth session expired and could not be refreshed'); return; }
  emit({ id: v.id, result: { turn: { id: turnId } } }); emit({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
  if (prompt === 'approve with foreign completion') emit({ method: 'turn/completed', params: { threadId, turn: { id: 'previous', status: 'completed' } } });
  if (existsSync(join(home, 'limit-reached'))) { finish('', 'failed', { message: "You've hit your usage limit.", codexErrorInfo: 'usageLimitExceeded' }); return; }
  if (/sample failure/.test(prompt)) { finish('', 'failed', { message: 'test rejection' }); return; }
  if (/crash/.test(prompt) && !existsSync(join(home, 'crashed'))) { writeFileSync(join(home, 'crashed'), '1'); process.exit(7); }
  if (prompt.startsWith('[subswitch]') && existsSync(join(home, 'pause-continuation')) || /approve/.test(prompt) || /question/.test(prompt)) {
    const requestId = /question/.test(prompt) ? 102 : 101; active.requestId = requestId;
    emit({ id: requestId, method: /question/.test(prompt) ? 'item/tool/requestUserInput' : 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId, questions: [{ question: 'Which one?' }] } }); return;
  }
  if (/whoami/.test(prompt)) { const result = spawnSync(process.execPath, [process.env.FORJA_TEST_CLI, 'whoami'], { encoding: 'utf8' }); finish(result.stdout.trim() || result.stderr.trim()); return; }
  if (/inside ask/.test(prompt)) { const result = spawnSync(process.execPath, [process.env.FORJA_TEST_CLI, 'ask', '--recommendation', 'Yes', '--context', 'Protocol delivery', 'Proceed?'], { encoding: 'utf8' }); finish(result.stdout.trim() || result.stderr.trim()); return; }
  if (/inside note/.test(prompt)) { const result = spawnSync(process.execPath, [process.env.FORJA_TEST_CLI, 'card', 'note', '--work', 'Protocol note'], { encoding: 'utf8' }); finish(result.stdout.trim() || result.stderr.trim()); return; }
  if (/background (live|gated)/.test(prompt)) {
    const gated = /background gated/.test(prompt);
    const turnRelease = join(home, 'native', `${process.env.FORJA_SESSION}-turn-release`);
    const taskRelease = join(home, 'native', `${process.env.FORJA_SESSION}-task-release`);
    if (gated) mkdirSync(join(home, 'native'), { recursive: true });
    const item = { id: 'bg-codex-live', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-codex-live', agentPath: '/root/Review live background job' };
    emit({ method: 'item/started', params: { threadId, item } });
    if (gated) {
      const turnTimer = setInterval(() => { if (existsSync(turnRelease)) { clearInterval(turnTimer); finish('Background started.'); } }, 40);
      const taskTimer = setInterval(() => { if (existsSync(taskRelease)) { clearInterval(taskTimer); emit({ method: 'item/started', params: { threadId, item: { ...item, id: 'subagent-completed-child-codex-live', kind: 'completed' } } }); } }, 40);
    } else {
      setTimeout(() => finish('Background started.'), 350);
      setTimeout(() => emit({ method: 'item/started', params: { threadId, item: { ...item, id: 'subagent-completed-child-codex-live', kind: 'completed' } } }), 5000);
    }
    return;
  }
  if (/native shell/.test(prompt)) {
    const child = spawn('/bin/sh', ['-c', 'sleep 60'], { stdio: 'ignore' });
    const item = { id: 'exec-native-live', type: 'commandExecution', command: 'sleep 60', processId: String(child.pid), status: 'inProgress' };
    emit({ method: 'item/started', params: { threadId, item } });
    child.on('exit', code => emit({ method: 'item/completed', params: { threadId, item: { ...item, status: code === 0 ? 'completed' : 'failed' } } }));
    setTimeout(() => finish('Started.'), 350);
    return;
  }
  if (/background task/.test(prompt)) {
    const gated = /background task gated/.test(prompt);
    const taskRelease = join(home, 'native', `${process.env.FORJA_SESSION}-task-release`);
    const item = { id: 'bg-codex-1', type: 'collabAgentToolCall', prompt: 'Run one command', receiverThreadIds: ['child-codex-1'] };
    emit({ method: 'item/started', params: { threadId, item } });
    const complete = () => { emit({ method: 'item/completed', params: { threadId, item: { ...item, status: 'completed', result: 'Command done' } } }); finish('Background started.'); };
    if (gated) { const timer = setInterval(() => { if (existsSync(taskRelease)) { clearInterval(timer); complete(); } }, 40); }
    else setTimeout(complete, 1000);
    return;
  }
  const answer = /context/.test(prompt) ? 'Context kept.' : '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20';
  const chunks = answer.match(/.{1,2}/gs) || []; let index = 0;
  emit({ method: 'item/started', params: { threadId, item: { id: itemId, type: 'agentMessage' } } });
  active.timer = setInterval(() => { if (!active) return; if (index >= chunks.length) { finish(answer); return; } emit({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId, delta: chunks[index++] } }); }, /long/.test(prompt) ? /^(switch-queued-|switch-auth-rollback)/.test(process.env.FORJA_SESSION || '') ? 500 : 100 : 5);
});
