import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActivitySampler } from '../src/activity-sampler.js';
import { classifyActivity, type ActivityTask } from '../src/activity.js';
import { nudgeLine, stuckFromTasks, stuckShown, waitTargetFromCommand } from '../src/stuck.js';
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
  // owner 2026-12-07: a job that is only quiet is waiting (the clock), never stuck
  assert.equal(stuckFromTasks(card(), [thirty], undefined, undefined, epoch + 1800000), null);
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
  // owner 2026-12-07: an hour of quiet, a waiter on a lane or a pid, a timer: all waiting, none stuck
  const quiet = shell({ quietMs: 3600000, cpuPct: 0.1, cpuWindowMs: 120000, belowSince: epoch });
  assert.equal(stuckFromTasks(card(), [quiet], undefined, undefined, now), null);
  const waiter = { ...quiet, label: 'Wait for lane', waitTarget: waitTargetFromCommand('until systemctl --user is-active cx-review; do sleep 30; done') };
  assert.equal(waiter.waitTarget, 'cx-review');
  assert.equal(stuckFromTasks(card(), [waiter], undefined, undefined, now), null);
  const pidWaiter = { ...quiet, id: 'pid-waiter', waitTarget: waitTargetFromCommand('while kill -0 4182; do sleep 30; done') };
  assert.equal(waitTargetFromCommand('wait 4182'), 'pid:4182');
  assert.equal(stuckFromTasks(card(), [pidWaiter, shell({ id: 'target', processIds: [4182], cpuPct: 0.1, cpuWindowMs: 120000 })], undefined, undefined, now), null);
});

test('stuck counter records transitions and nudge, summarizes seven days, and rotates at five MB', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-stuck-counter-'));
  try {
    const path = join(root, 'stuck.jsonl'), counter = new StuckCounter(join(root, 'state.json'));
    const mark = { code: 'job-died' as const, label: 'Run tests', since: at(0) };
    await counter.sync([{ id: 'work', mark, state: 'background' }], at(120000));
    await counter.nudge('work', 'job-died', at(130000));
    const restarted = new StuckCounter(join(root, 'state.json'));
    assert.equal((await restarted.health(new Date(at(135000)))).today.nudges, 1);
    assert.equal(restarted.entry('work')?.nudgedAt, Date.parse(at(130000)), 'a restart keeps when the mark was nudged and by whom');
    assert.equal(restarted.entry('work')?.nudgedBy, 'owner');
    await restarted.sync([{ id: 'work', mark: null, state: 'turn' }], at(140000));
    const health = await restarted.health(new Date(at(150000)));
    assert.deepEqual(health.today, { entered: 1, cleared: 1, nudges: 1, autoNudges: 0, autoCleared: 0, medianDetectMs: 120000 });
    assert.equal(health.last7.at(-1)?.entered, 1);
    const lines = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lines.map(row => [row.code, row.nudge || row.by || 'entered', row.nudged || null, row.afterNudgeMs ?? null]), [['job-died', 'entered', null, null], ['job-died', true, null, null], ['job-died', 'turn', 'owner', 10000]]);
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
    await counter.sync([{ id: 'work', mark: { code: 'job-finished-idle', label: 'Wait', since: at(0) }, state: 'background' }], at(120000));
    await counter.nudge('work', 'job-died', at(130000));
    assert.equal(counter.entry('work')?.nudgedAt, undefined);
    await counter.sync([{ id: 'work', mark: null, state: 'turn' }], at(140000));
    const rows = (await readFile(join(root, 'stuck.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(rows.map(row => row.nudge ? 'nudge' : row.by || 'entered'), ['entered', 'nudge', 'turn']);
    assert.equal(rows[2].nudged, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('auto nudges count apart from the owner\'s and say whether the mark cleared after them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-auto-nudge-'));
  try {
    const counter = new StuckCounter(join(root, 'state.json'));
    await counter.sync([{ id: 'a', mark: { code: 'job-finished-idle', label: 'Build', since: at(0) }, state: 'none' }], at(60000));
    await counter.nudge('a', 'job-finished-idle', at(120000), 'auto');
    assert.deepEqual([counter.entry('a')?.nudgedBy, counter.entry('a')?.nudgedAt], ['auto', Date.parse(at(120000))]);
    await counter.sync([{ id: 'a', mark: null, state: 'turn' }], at(150000));
    const health = await counter.health(new Date(at(160000)));
    assert.deepEqual([health.today.nudges, health.today.autoNudges, health.today.autoCleared, health.last7.at(-1)?.nudges], [0, 1, 1, 1]);
    const rows = (await readFile(join(root, 'stuck.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual([rows[1].auto, rows[2].nudged, rows[2].afterNudgeMs], [true, 'auto', 30000]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rows of the removed quiet mark are history: never reopened, never counted today', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-old-silent-'));
  try {
    await writeFile(join(root, 'stuck.jsonl'), [
      { at: at(1000), card: 'old', code: 'silent', label: 'Wait for lane', since: at(0) },
      { at: at(2000), card: 'old', code: 'silent', nudge: true },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const counter = new StuckCounter(join(root, 'state.json'));
    assert.equal((await counter.health(new Date(at(3000)))).today.entered, 0);
    assert.equal(counter.entry('old'), null);
    await counter.sync([{ id: 'old', mark: null, state: 'background' }], at(4000));
    const rows = (await readFile(join(root, 'stuck.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(rows.length, 2, 'no clearing row is written for a mark the current rule never had');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a job warning shows only after its hold; the nudge line has no add-on words by default', () => {
  const now = epoch + 600000;
  assert.equal(stuckShown({ stuck: null }, now), false);
  assert.equal(stuckShown({ stuck: { code: 'gone', label: 'Note', since: at(0) } }, now), true);
  assert.equal(stuckShown({ stuck: { code: 'job-died', label: 'Build', since: at(0), showAt: at(600001) } }, now), false);
  assert.equal(stuckShown({ stuck: { code: 'job-died', label: 'Build', since: at(0), showAt: at(600000) } }, now), true);
  assert.equal(nudgeLine('job-died', 'npm test'), '[FORGE] Your job “npm test” died before finishing. Check what happened and continue.');
  assert.equal(nudgeLine('job-finished-idle', 'npm test'), '[FORGE] Your job “npm test” finished. Check its result and continue.');
});
