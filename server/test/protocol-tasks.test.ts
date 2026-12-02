import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { protocolAgentEvents, protocolTask, protocolTasks, stopProtocolTask } from '../src/protocol/tasks.js';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';

const eventTexts = (page: Awaited<ReturnType<typeof protocolTask>>) => 'events' in page ? page.events.map(event => event.md) : [];

test('protocol child detail pages older steps and advances after without dropping steps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-protocol-tasks-'));
  try {
    const dir = join(root, 'protocol', 'child');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'launch.json'), JSON.stringify({ kind: 'claude' }));
    const rows: Record<string, unknown>[] = [{ seq: 1, at: new Date().toISOString(), type: 'item', phase: 'start', item: { type: 'tool_use', id: 'agent-1', name: 'Agent', input: { prompt: 'Work' } } }];
    for (let n = 2; n <= 76; n++) rows.push({ seq: n, at: new Date().toISOString(), type: 'task-child', parentToolUseId: 'agent-1', content: [{ type: 'text', text: `Step ${n}` }] });
    await writeFile(join(dir, 'events.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const store = new Store(join(root, 'state.json'));
    const newest = await protocolTask(store, 'child', 'agent-1', null, null, 10);
    assert.deepEqual(eventTexts(newest), Array.from({ length: 10 }, (_, n) => `Step ${n + 67}`));
    assert.equal(newest.hasMore, true);
    const older = await protocolTask(store, 'child', 'agent-1', null, newest.before, 10);
    assert.deepEqual(eventTexts(older), Array.from({ length: 10 }, (_, n) => `Step ${n + 57}`));
    const after = await protocolTask(store, 'child', 'agent-1', '60', null, 5);
    assert.deepEqual(eventTexts(after), ['Step 61', 'Step 62', 'Step 63', 'Step 64', 'Step 65']);
    assert.equal(after.after, '65');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('real Claude background output settles a running shell with fixed duration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-protocol-shell-'));
  try {
    const dir = join(root, 'protocol', 'shell'); await mkdir(dir, { recursive: true });
    const output = join(root, 'native', 'tasks', 'btoz6vw2h.output'); await mkdir(join(root, 'native', 'tasks'), { recursive: true });
    await writeFile(join(dir, 'launch.json'), JSON.stringify({ kind: 'claude' }));
    const rows: Record<string, unknown>[] = [
      { seq: 68, at: '2026-11-13T02:47:20.500Z', type: 'item', phase: 'start', item: { type: 'tool_use', id: 'toolu_abc', name: 'Bash', input: {} } },
      { seq: 69, at: '2026-11-13T02:47:20.516Z', type: 'item', phase: 'detail', item: { type: 'tool_use', id: 'toolu_abc', name: 'Bash', input: { command: 'sleep 15; printf OK', description: 'Background check', run_in_background: true } } },
      { seq: 70, at: '2026-11-13T02:47:20.540Z', type: 'item', phase: 'end', item: { type: 'tool_use', id: 'toolu_abc', name: 'Bash', input: {} } },
      { seq: 71, at: '2026-11-13T02:47:20.579Z', type: 'task-result', parentToolUseId: null, content: [{ tool_use_id: 'toolu_abc', type: 'tool_result', content: `Command running in background with ID: btoz6vw2h. Output is being written to: ${output}. You will be notified when it completes.` }] },
      { seq: 74, at: '2026-11-13T02:47:21.000Z', type: 'turn-end', status: 'completed' },
    ];
    const file = join(dir, 'events.jsonl'); await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const store = new Store(join(root, 'state.json'));
    const active = await protocolTasks(store, 'shell'); assert.equal(active.running, 1); assert.equal(active.tasks[0].status, 'running');
    await writeFile(output, 'OK\n[exited with code 0]\n'); await utimes(output, new Date('2026-11-13T02:47:35.500Z'), new Date('2026-11-13T02:47:35.500Z'));
    const ended = await protocolTasks(store, 'shell'); assert.equal(ended.running, 0); assert.equal(ended.tasks[0].status, 'done'); assert.equal(ended.tasks[0].durationMs, 15000);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Codex subAgentActivity uses agentPath and child thread for one running row', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-protocol-child-'));
  try {
    const dir = join(root, 'protocol', 'child'); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'launch.json'), JSON.stringify({ kind: 'codex' }));
    const rows = [
      { seq: 132, at: '2026-11-13T02:47:37.792Z', type: 'item', phase: 'start', item: { type: 'subAgentActivity', id: 'call_abc', kind: 'started', agentThreadId: 'thread-child', agentPath: '/root/background_sleep' }, threadId: 'thread-parent' },
      { seq: 133, at: '2026-11-13T02:47:37.792Z', type: 'item', phase: 'end', item: { type: 'subAgentActivity', id: 'call_abc', kind: 'started', agentThreadId: 'thread-child', agentPath: '/root/background_sleep' }, threadId: 'thread-parent' },
      { seq: 134, at: '2026-11-13T02:47:38.000Z', type: 'turn-end', status: 'completed' },
      { seq: 135, at: '2026-11-13T02:47:45.000Z', type: 'item', phase: 'end', item: { type: 'commandExecution', id: 'exec-abc', command: 'sleep 15; printf OK', aggregatedOutput: 'OK', status: 'completed' }, threadId: 'thread-child' },
    ];
    const file = join(dir, 'events.jsonl'); await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const store = new Store(join(root, 'state.json'));
    const active = await protocolTasks(store, 'child'); assert.equal(active.running, 1); assert.equal(active.tasks[0].label, 'background_sleep'); assert.equal(active.tasks[0].childId, 'thread-child');
    assert.deepEqual((await protocolAgentEvents(store, 'child')).map(event => [event.id, event.status]), [['call_abc', 'running']]);
    const detail = await protocolTask(store, 'child', 'call_abc', null, null); assert.ok('events' in detail); assert.ok(detail.events.some(event => event.md === 'OK'));
    rows.push({ seq: 169, at: '2026-11-13T02:48:00.434Z', type: 'item', phase: 'start', item: { type: 'subAgentActivity', id: 'completed-abc', kind: 'completed', agentThreadId: 'thread-child', agentPath: '/root/background_sleep' }, threadId: 'thread-parent' });
    await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const ended = await protocolTasks(store, 'child'); assert.equal(ended.running, 0); assert.equal(ended.tasks.length, 1); assert.equal(ended.tasks[0].status, 'done'); assert.equal(ended.tasks[0].durationMs, 22642);
    assert.deepEqual((await protocolAgentEvents(store, 'child')).map(event => [event.id, event.status, event.ms]), [['call_abc', 'done', 22642]]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a native Codex command still running after turn end is listed and can be stopped by verified process ownership', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-native-command-'));
  const child = spawn('sleep', ['30']);
  let server: ReturnType<typeof createServer> | undefined;
  try {
    const dir = join(root, 'protocol', 'native'); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'launch.json'), JSON.stringify({ kind: 'codex' }));
    await writeFile(join(dir, 'events.jsonl'), [
      { seq: 1, at: '2026-11-13T02:47:20.000Z', type: 'item', phase: 'start', item: { type: 'commandExecution', id: 'exec-live', command: 'sleep 30', status: 'inProgress' } },
      { seq: 2, at: '2026-11-13T02:47:20.100Z', type: 'item', phase: 'detail', item: { type: 'commandExecution', id: 'exec-live', command: 'sleep 30', processId: String(child.pid), status: 'inProgress' } },
      { seq: 3, at: '2026-11-13T02:47:21.000Z', type: 'turn-end', status: 'completed' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    server = createServer(socket => socket.on('data', () => socket.end(JSON.stringify({ id: 1, result: { agentPid: process.pid, state: 'idle' } }) + '\n')));
    await new Promise<void>(resolve => server!.listen(join(dir, 'control.sock'), resolve));
    const store = new Store(join(root, 'state.json'));
    const listed = await protocolTasks(store, 'native');
    assert.deepEqual([listed.running, listed.tasks[0].label, listed.tasks[0].alive], [1, 'sleep 30', true]);
    assert.equal(await stopProtocolTask(store, 'native', 'exec-live'), 'stopped');
    await new Promise<void>(resolve => child.once('exit', () => resolve()));
    const ended = await protocolTasks(store, 'native');
    assert.deepEqual([ended.running, ended.tasks[0].status], [0, 'ended']);
  } finally {
    if (child.exitCode === null) child.kill();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('a native Codex command keeps its owned child when the reported wrapper PID exited', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-native-child-'));
  let server: ReturnType<typeof createServer> | undefined;
  try {
    const dir = join(root, 'protocol', 'native'); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'launch.json'), JSON.stringify({ kind: 'codex' }));
    await writeFile(join(dir, 'events.jsonl'), [
      { seq: 1, at: '2026-11-14T02:00:00Z', type: 'item', phase: 'start', item: { type: 'commandExecution', id: 'exec-child', command: '/bin/bash -lc "timeout 180 sh -c \'yes > /dev/null\'"', processId: '999999', status: 'inProgress' } },
      { seq: 2, at: '2026-11-14T02:00:01Z', type: 'turn-end', status: 'completed' },
      { seq: 3, at: '2026-11-14T02:00:02Z', type: 'item', phase: 'start', item: { type: 'commandExecution', id: 'exec-sleep', command: "/bin/bash -lc 'sleep 45; echo done'", processId: '999998', status: 'inProgress' } },
      { seq: 4, at: '2026-11-14T02:00:05Z', type: 'item', phase: 'detail', item: { type: 'commandExecution', id: 'exec-sleep', command: "/bin/bash -lc 'sleep 45; echo done'", processId: '999998', aggregatedOutput: 'connecting', status: 'inProgress' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    server = createServer(socket => socket.on('data', () => socket.end(JSON.stringify({ id: 1, result: { agentPid: 100, state: 'idle' } }) + '\n')));
    await new Promise<void>(resolve => server!.listen(join(dir, 'control.sock'), resolve));
    const snapshot = [
      { pid: 100, ppid: 1, comm: 'codex', args: 'codex' },
      { pid: 200, ppid: 100, comm: 'timeout', args: 'timeout 180 sh -c yes > /dev/null' },
      { pid: 201, ppid: 200, comm: 'yes', args: 'yes' },
      { pid: 300, ppid: 100, comm: 'bash', args: 'bash -c sleep 45; echo done' },
      { pid: 301, ppid: 300, comm: 'sleep', args: 'sleep 45' },
    ];
    const listed = await protocolTasks(new Store(join(root, 'state.json')), 'native', 0, true, snapshot);
    assert.equal(listed.running, 2);
    assert.deepEqual(listed.tasks.map(task => [task.id, task.alive, task.processId]), [['exec-sleep', true, 300], ['exec-child', true, 200]]);
    assert.equal(listed.tasks[0].outputUpdatedAt, '2026-11-14T02:00:05Z');
    assert.equal(listed.tasks[1].outputUpdatedAt, undefined);
    assert.ok(listed.tasks.every(task => typeof task.quietMs === 'number' && task.quietMs >= 0), 'native commands expose time without output');
  } finally { server?.close(); await rm(root, { recursive: true, force: true }); }
});

test('a protocol journal cannot call an unverified worker task running', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-protocol-truth-'));
  try {
    const dir = join(root, 'protocol', 'truth');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'launch.json'), JSON.stringify({ kind: 'claude' }));
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    await writeFile(join(dir, 'events.jsonl'), JSON.stringify({ seq: 1, at: startedAt, type: 'item', phase: 'start', item: { id: 'shell-1', name: 'Bash', input: { command: 'sleep 1', run_in_background: true } } }) + '\n');
    const store = new Store(join(root, 'state.json'));
    const list = await protocolTasks(store, 'truth');
    assert.equal(list.tasks[0].status, 'ended');
    assert.equal(list.running, 0);
    assert.equal(list.finishedTotal, 1);
    assert.equal(list.tasks[0].label, 'sleep 1');
    assert.equal(list.tasks[0].durationMs, null, 'without an exit record, the end time is unknown');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('protocol detail resets output when a shell id is reused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-protocol-runs-'));
  try {
    const dir = join(root, 'protocol', 'runs');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'launch.json'), JSON.stringify({ kind: 'claude' }));
    const at = new Date().toISOString();
    const rows = [
      { seq: 1, at, type: 'item', phase: 'start', item: { id: 'reused', name: 'Bash', input: { command: 'printf first', run_in_background: true } } },
      { seq: 2, at, type: 'task-result', parentToolUseId: 'reused', content: [{ content: 'FIRST RUN' }] },
      { seq: 3, at, type: 'task-notification', taskId: 'reused', status: 'completed' },
      { seq: 4, at, type: 'item', phase: 'start', item: { id: 'reused', name: 'Bash', input: { command: 'printf second', run_in_background: true } } },
      { seq: 5, at, type: 'task-result', parentToolUseId: 'reused', content: [{ content: 'SECOND RUN' }] },
    ];
    await writeFile(join(dir, 'events.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const store = new Store(join(root, 'state.json'));
    const detail = await protocolTask(store, 'runs', 'reused', null, null);
    assert.ok('chunk' in detail);
    assert.equal(detail.chunk, 'SECOND RUN');
    assert.equal(detail.truncatedRuns, 1);
    assert.equal(detail.status, 'ended');
  } finally { await rm(root, { recursive: true, force: true }); }
});
