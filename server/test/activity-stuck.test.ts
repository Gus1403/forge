import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActivitySampler } from '../src/activity-sampler.js';
import { classifyActivity, type ActivityTask } from '../src/activity.js';
import { stuckFromTasks, waitTargetFromCommand } from '../src/stuck.js';
import { StuckCounter } from '../src/stuck-counter.js';
import type { Activity, Card } from '../src/types.js';

const epoch = Date.parse('2026-11-14T00:00:00Z');
const at = (ms: number) => new Date(epoch + ms).toISOString();
const shell = (overrides: Partial<ActivityTask> = {}): ActivityTask => ({ id: 'shell-a', label: 'Run tests', kind: 'shell', status: 'running', startedAt: at(0), quietMs: 900000, alive: true, ...overrides });
const card = (overrides: Partial<Card> = {}) => ({ id: 'work', kind: 'session', activity: { state: 'background' }, asleep: false, questions: [], thread: [], title: 'Work', ...overrides } as Card);
const job: Activity['job'] = { label: 'Run tests', kind: 'shell', since: at(0), alive: true, quietMs: 900000, cpuPct: 0 };

test('CPU rate uses the whole verified tree: tests run, poll loop waits, young work waits for ten seconds', () => {
  const sample = new ActivitySampler(), owners = new Map([['/private/task.output', [2]]]);
  const task = shell({ outputPath: '/private/task.output' });
  const procs = (ticks: number) => [
    { pid: 2, ppid: 1, comm: 'sh', args: 'sh', cpuTicks: 0, startedTicks: 1 },
    { pid: 3, ppid: 2, comm: 'node', args: 'node test', cpuTicks: ticks, startedTicks: 2 },
  ];
  const first = sample.observe('test', task, procs(0), owners, epoch);
  const young = sample.observe('test', task, procs(15), owners, epoch + 9000);
  assert.equal(classifyActivity(false, [first], undefined, epoch).state, 'background');
  assert.equal(classifyActivity(false, [young], undefined, epoch + 9000).state, 'background');
  const running = sample.observe('test', task, procs(600), owners, epoch + 120000);
  assert.equal(Math.round(running.cpuPct!), 5);
  assert.deepEqual([classifyActivity(false, [running], undefined, epoch + 120000).state, classifyActivity(false, [running], undefined, epoch + 120000).job?.cpuPct], ['command', 5]);
  const poll = new ActivitySampler(); poll.observe('poll', task, procs(0), owners, epoch);
  const waiting = poll.observe('poll', task, procs(30), owners, epoch + 120000);
  assert.equal(Math.round(waiting.cpuPct! * 100) / 100, 0.25);
  assert.equal(classifyActivity(false, [waiting], undefined, epoch + 120000).state, 'background');
  const quiet = new ActivitySampler(); quiet.observe('silent', shell({ quietMs: 0 }), procs(0), owners, epoch);
  const thirty = quiet.observe('silent', shell({ quietMs: 1800000 }), procs(0), owners, epoch + 1800000);
  assert.equal(stuckFromTasks(card(), [thirty], undefined, undefined, epoch + 1800000)?.code, 'silent');
  const written = shell({ outputPath: '/private/task.output', quietMs: 1000, cpuPct: 0, cpuWindowMs: 120000 });
  assert.equal(classifyActivity(false, [written], undefined, epoch + 120000).state, 'command');
  assert.equal(classifyActivity(false, [shell({ quietMs: 1000, cpuPct: 0, cpuWindowMs: 120000 })], undefined, epoch + 120000).state, 'background', 'a native command with no output file is not active just because it started');
  assert.equal(classifyActivity(false, [shell({ outputUpdatedAt: at(119000), cpuPct: 0, cpuWindowMs: 120000 })], undefined, epoch + 120000).state, 'command', 'a native output update is work');
  assert.equal(classifyActivity(false, [shell({ outputUpdatedAt: at(0), cpuPct: 0, cpuWindowMs: 120000 })], undefined, epoch + 120000).state, 'background');
  const detached = new ActivitySampler(), detachedOwners = new Map([['/private/detached.output', [50]]]);
  const detachedTask = shell({ id: 'detached', outputPath: '/private/detached.output' });
  const detachedProcs = (ticks: number) => [{ pid: 50, ppid: 1, comm: 'sh', args: 'sh', cpuTicks: 0, startedTicks: 50 }, { pid: 51, ppid: 50, comm: 'node', args: 'test', cpuTicks: ticks, startedTicks: 51 }];
  detached.observe('detached', detachedTask, detachedProcs(0), detachedOwners, epoch);
  assert.equal(classifyActivity(false, [detached.observe('detached', detachedTask, detachedProcs(240), detachedOwners, epoch + 120000)], undefined, epoch + 120000).state, 'command');
});

test('turn and delegated work outrank command; active command outranks a sleeping watcher', () => {
  const lane = shell({ id: 'cx-review', kind: 'lane', label: 'cx-review' });
  const command = shell({ cpuPct: 4, cpuWindowMs: 120000 });
  const watcher = shell({ id: 'wait', label: 'Wait for result', quietMs: 900000, cpuPct: 0.1, cpuWindowMs: 120000 });
  assert.equal(classifyActivity(true, [lane, command], undefined, epoch + 120000).state, 'turn');
  assert.deepEqual([classifyActivity(false, [lane, command], undefined, epoch + 120000).state, classifyActivity(false, [lane, command], undefined, epoch + 120000).count], ['agents', 1]);
  assert.equal(classifyActivity(false, [watcher, command], undefined, epoch + 120000).job?.label, 'Run tests');
  assert.equal(classifyActivity(false, [shell({ status: 'ended', alive: false })], job, epoch + 120000).state, 'none');
});

test('stuck reasons use completion, reaction, CPU and attributed live targets', () => {
  const now = epoch + 3600000;
  const died = shell({ status: 'ended', alive: false, endedAt: null });
  assert.equal(stuckFromTasks(card(), [died], job, at(0), now, at(1000))?.code, 'job-died');
  assert.equal(stuckFromTasks(card(), [died], job, at(2000), now, at(1000)), null);
  const done = shell({ status: 'done', alive: false, endedAt: at(300000) });
  assert.equal(stuckFromTasks(card(), [done], job, at(0), now)?.code, 'job-finished-idle');
  const secondary = shell({ id: 'shell-b', label: 'Secondary job', status: 'done', alive: false, endedAt: at(300000) });
  assert.deepEqual(stuckFromTasks(card(), [secondary], undefined, at(0), now, undefined, [shell({ id: 'shell-b', label: 'Secondary job' })])?.code, 'job-finished-idle');
  assert.equal(stuckFromTasks(card({ repliedAt: at(400000) }), [done], job, at(0), now), null);
  assert.equal(stuckFromTasks(card({ asleep: true }), [done], job, at(0), now), null);
  assert.equal(stuckFromTasks(card({ kind: 'routine' }), [done], job, at(0), now)?.code, 'job-finished-idle');
  assert.equal(stuckFromTasks(card({ kind: 'routine', history: [{ date: '2026-11-14', status: 'ok', summary: 'Reported', result: '', startedAt: at(0), endedAt: at(360000) }] }), [done], job, at(0), now), null);
  assert.equal(stuckFromTasks(card(), [done, shell({ id: 'active', label: 'active', outputPath: '/private/task.output', quietMs: 1000 })], job, at(0), now), null);
  const silent = shell({ quietMs: 3600000, cpuPct: 0.1, cpuWindowMs: 120000, belowSince: epoch });
  assert.equal(stuckFromTasks(card(), [silent], undefined, undefined, now)?.code, 'silent');
  assert.equal(stuckFromTasks(card(), [{ ...silent, cpuPct: 3, belowSince: null }], undefined, undefined, now), null);
  assert.equal(stuckFromTasks(card(), [{ ...silent, quietMs: 1000 }], undefined, undefined, now), null);
  const waiter = { ...silent, label: 'Wait for lane', waitTarget: waitTargetFromCommand('until systemctl --user is-active cx-review; do sleep 30; done') };
  const lane = shell({ id: 'cx-review', kind: 'lane', label: 'cx-review' });
  assert.equal(stuckFromTasks(card({ activity: { state: 'agents' } }), [waiter, lane], undefined, undefined, now), null);
  assert.equal(stuckFromTasks(card(), [waiter], undefined, undefined, now)?.code, 'silent');
  const pidWaiter = { ...silent, id: 'pid-waiter', waitTarget: waitTargetFromCommand('while kill -0 4182; do sleep 30; done') };
  assert.equal(waitTargetFromCommand('wait 4182'), 'pid:4182');
  const busyTarget = shell({ id: 'target', processIds: [4182], cpuPct: 2, cpuWindowMs: 120000 });
  assert.equal(stuckFromTasks(card(), [pidWaiter, busyTarget], undefined, undefined, now), null);
  assert.equal(stuckFromTasks(card(), [pidWaiter, { ...busyTarget, cpuPct: 0.1 }], undefined, undefined, now)?.code, 'silent');
});

test('stuck counter records transitions and nudge, summarizes seven days, and rotates at five MB', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-stuck-counter-'));
  try {
    const path = join(root, 'stuck.jsonl'), counter = new StuckCounter(join(root, 'state.json'));
    const mark = { code: 'silent' as const, label: 'Run tests', since: at(0) };
    await counter.sync([{ id: 'work', mark, state: 'background' }], at(120000));
    await counter.nudge('work', 'silent', at(130000));
    const restarted = new StuckCounter(join(root, 'state.json'));
    await restarted.sync([{ id: 'work', mark: null, state: 'turn' }], at(140000));
    const health = await restarted.health(new Date(at(150000)));
    assert.deepEqual(health.today, { entered: 1, cleared: 1, nudges: 1, medianDetectMs: 120000 });
    assert.equal(health.last7.at(-1)?.entered, 1);
    const lines = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lines.map(row => [row.code, row.nudge || row.by || 'entered']), [['silent', 'entered'], ['silent', true], ['silent', 'nudge']]);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await writeFile(path, 'x'.repeat(5 * 1024 * 1024));
    await restarted.sync([{ id: 'work', mark, state: 'background' }], at(160000));
    assert.equal((await stat(`${path}.1`)).size, 5 * 1024 * 1024);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a stale nudge is counted once without claiming it cleared a different warning', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-stale-nudge-'));
  try {
    const counter = new StuckCounter(join(root, 'state.json'));
    await counter.sync([{ id: 'work', mark: { code: 'silent', label: 'Wait', since: at(0) }, state: 'background' }], at(120000));
    await counter.nudge('work', 'job-died', at(130000));
    await counter.sync([{ id: 'work', mark: null, state: 'turn' }], at(140000));
    const rows = (await readFile(join(root, 'stuck.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(rows.map(row => row.nudge ? 'nudge' : row.by || 'entered'), ['entered', 'nudge', 'turn']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
