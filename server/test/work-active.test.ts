import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, chmod, appendFile, readdir, readlink, symlink, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeRegistry, procStart, type Process } from '../src/agents.js';
import { openCodexTurn, ownedLaneActive, screenWork } from '../src/work-active.js';
import { validate } from '../src/config.js';
import { processes } from '../src/agents.js';
import { transcriptLaunchedUnits } from '../src/links.js';

process.env.FORJA_ALLOW_NO_AUTH = '1';

test('a background Bash receipt attributes its detached lane after the Claude process exits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forja-background-lane-'));
  const id = 'bg-unit-session', home = join(root, 'home');
  const project = join(home, 'projects', 'sample');
  const taskRoot = join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', id, 'tasks');
  const output = join(taskRoot, 'bg-unit-task.output');
  try {
    await mkdir(project, { recursive: true }); await mkdir(taskRoot, { recursive: true });
    const at = new Date().toISOString();
    const rows = [
      { type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id: 'tool-bg', name: 'Bash', input: { command: 'systemd-run --user --unit=cx-background /bin/true', run_in_background: true } }] } },
      { type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'tool-bg', content: `Command running in background with ID: bg-unit-task. Output is being written to: ${output}.` }] }, toolUseResult: { backgroundTaskId: 'bg-unit-task', outputFile: output } },
    ];
    await writeFile(join(project, `${id}.jsonl`), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const config = validate({ listen: { host: '127.0.0.1', port: 4797 }, auth: { mode: 'none' }, boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents: {} });
    await writeFile(output, 'Starting…\n');
    assert.deepEqual(await transcriptLaunchedUnits(config, home, undefined, true, id), []);
    await appendFile(output, 'Running as unit: cx-background.service\n' + 'log line\n'.repeat(12000));
    const launches = await transcriptLaunchedUnits(config, home, undefined, true, id);
    assert.deepEqual(launches.map(item => item.unit), ['cx-background']);
    assert.ok(launches[0].calledAt <= launches[0].answeredAt);
  } finally { await rm(root, { recursive: true, force: true }); await rm(join('/tmp', `claude-${process.getuid?.() ?? 0}`, 'sample', id), { recursive: true, force: true }); }
});

test('current status is work; completed status and old rows are not', () => {
  for (const text of [
    '❯\n✻ Working… (7s · ↓ 903 tokens)',
    '❯\n✶ Compacting… (2m 5s)',
    '❯\n✢ Churning… (3s)',
    '❯\n✻ Waiting for 2 background agents to finish',
    '❯\nWaiting for 1 background agent to finish',
    // Claude draws the live status line just above the input box, any spinner glyph (2026-10-19, live pane):
    '● Hecho.\n\n✽ Elucidating… (9m 54s · ↓ 10.7k tokens · thought for 7s)\n  ⎿  Tip: Use /btw to ask a quick side question\n\n──────────\n❯ \n──────────\n  Opus 5.5 | ctx: 598.8k/1000.0k (60%)\n  ⏵⏵ bypass permissions on',
    '✻ Working… (7s)\n❯\n2 monitors',
    '✻ Waiting for 2 background agents to finish\n❯\n1 shell',
    // any number of indented tips or todos between the live status and the box (r8)
    `● Hecho.\n\n✽ Elucidating… (7s)\n${'  ⎿  ☐ paso\n'.repeat(7)}\n──────────\n❯ \n──────────`,
    // round 3: the status line carries any phrase before the ellipsis (a TaskCreate activeForm or subject, compaction)
    '● Hecho.\n\n✻ Running the ready gate… (2m 56s · ↓ 1.7k tokens)\n\n──────────\n❯ \n──────────\n  ⏵⏵ bypass permissions on',
    '● Hecho.\n\n✻ Compacting conversation… (12s)\n\n──────────\n❯ \n──────────\n  ⏵⏵ bypass permissions on',
    '● Hecho.\n\n✶ fix the flaky test in cards.ts… (3s)\n\n──────────\n❯ \n──────────',
    // the first seconds of a turn draw no timer yet (real capture live-bypass-running-shells.txt)
    '● Hecho.\n\n* Befuddling… \n\n──────────\n❯ \n──────────\n  ⏵⏵ bypass permissions on',
  ]) assert.equal(screenWork(text), true, text);
  for (const text of [
    '✻ Churned for 26s · done 1:09 AM\n❯',
    '❯\n1 shell, 3 monitors\n◯ [subagent] 8m 45s',
    '❯\n2 monitors',
    `${'old output\n'.repeat(20)}✻ Working… (3s)\n${'quiet\n'.repeat(20)}❯`,
    // a finished turn just above the box, and an old status line followed by a later message
    '● Hecho.\n\n✻ Churned for 26s · done 1:09 AM\n\n──────────\n❯ \n──────────\n  Opus 5.5 | ctx: 26%',
    '● Uno.\n\n✻ Working… (3s)\n\n● Dos, más tarde.\n\n──────────\n❯ \n──────────',
    // a finished answer that quotes another pane's status: answer text is indented under its ● (r8)
    '● Revisé el panel:\n  ✻ Working… (3s)\n  Waiting for 2 background agents to finish\n\n──────────\n❯ \n──────────',
    // an answer line under the "●" bullet is never a status, whatever it says
    '● Perfecto… ya quedó.\n\n──────────\n❯ \n──────────\n  ⏵⏵ bypass permissions on',
    '● Revisando… (3s)\n\n──────────\n❯ \n──────────',
    // a sentence that goes on after its ellipsis is not a status line
    '✻ Listo… y algo más\n\n──────────\n❯ \n──────────',
  ]) assert.equal(screenWork(text), false, text);
});

test('Claude busy comes only from a live registry entry for this pane and process start', async () => {
  const home = await mkdtemp(join(tmpdir(), 'forja-registry-'));
  await mkdir(join(home, 'sessions'));
  const pid = process.pid;
  const file = join(home, 'sessions', `${pid}.json`);
  const entry = { pid, procStart: await procStart(pid), tmux: 'owned:@1.%2', status: 'busy' };
  await writeFile(file, JSON.stringify(entry));
  assert.equal(await claudeRegistry(home, pid, { session: 'owned', id: '%2' }), 'busy');
  await writeFile(file, JSON.stringify({ ...entry, procStart: '1' }));
  assert.equal(await claudeRegistry(home, pid, { session: 'owned', id: '%2' }), null);
  // the session was renamed after Claude started (live 2026-10-19: registry 'prog-tablero:@2.%2', tmux 'customer-043'): same pane, valid
  await writeFile(file, JSON.stringify({ ...entry, tmux: 'other:@1.%2' }));
  assert.equal(await claudeRegistry(home, pid, { session: 'owned', id: '%2' }), 'busy');
  await writeFile(file, JSON.stringify({ ...entry, tmux: 'owned:@1.%9' }));
  assert.equal(await claudeRegistry(home, pid, { session: 'owned', id: '%2' }), null);
  assert.equal(await claudeRegistry(home, 99999999, { session: 'owned', id: '%2' }), null);
});

test('only a transcript-launched unit with a live Codex child counts as owned work', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-unit-'));
  const script = join(dir, 'systemctl');
  const state = join(dir, 'state');
  const codex = join(dir, 'codex');
  const home = join(dir, 'home');
  await mkdir(join(home, 'sessions'), { recursive: true });
  await mkdir(join(home, 'projects', 'one'), { recursive: true });
  await writeFile(join(home, 'sessions', '100.json'), JSON.stringify({ sessionId: 'owned-session' }));
  const transcript = join(home, 'projects', 'one', 'owned-session.jsonl');
  // A launch is the session's own systemd-run call AND systemd's answer to that same call.
  // The unit (fake systemctl below) started at 1000 s; a call is the launch only when the unit started while it ran.
  const started = 1000;
  const at = (seconds: number) => new Date(seconds * 1000).toISOString();
  const call = (id: string, command: string, when = started - 1) => JSON.stringify({ type: 'assistant', timestamp: at(when), message: { content: [{ type: 'tool_use', id, input: { command } }] } });
  const answer = (id: string, text: string, when = started + 1) => JSON.stringify({ type: 'user', timestamp: at(when), message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
  const launch = `${call('t1', 'systemd-run --user --unit cx-owned /bin/sh')}\n${answer('t1', 'Running as unit: cx-owned.service; invocation ID: abc')}`;
  await writeFile(transcript, `${launch}\n`);
  const config = validate({ listen: { host: '127.0.0.1', port: 4797 }, auth: { mode: 'none' }, boards: [{ id: 'work', name: 'Work', columns: ['For you', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }], agents: {}, timezone: 'UTC' });
  await symlink('/bin/sleep', codex);
  const holder = spawn('/bin/sh', ['-c', `"${codex}" 120 & wait`], { stdio: 'ignore' });
  let child = 0;
  for (let attempt = 0; attempt < 40 && !child; attempt++) {
    child = Number((await readFile(`/proc/${holder.pid}/task/${holder.pid}/children`, 'utf8').catch(() => '')).trim().split(' ')[0]) || 0;
    if (!child) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(child);
  await writeFile(script, `#!/bin/sh\ncase "$*" in *cx-owned.service*) printf 'ActiveState=%s\\nMainPID=${holder.pid}\\nActiveEnterTimestamp=@${started}\\n' "$(cat '${state}')";; esac\n`);
  await chmod(script, 0o755);
  const previous = process.env.FORJA_SYSTEMCTL_BIN;
  process.env.FORJA_SYSTEMCTL_BIN = script;
  const procs: Process[] = [
    { pid: 100, ppid: 1, comm: 'claude', args: 'claude' },
    { pid: 101, ppid: 100, comm: 'sh', args: "sh -c while systemctl --user is-active cx-owned; do sleep 1; done" },
  ];
  try {
    await writeFile(state, 'active');
    assert.ok((await processes([holder.pid!])).some(proc => proc.comm === 'codex'));
    assert.equal(await ownedLaneActive(100, procs, new Map(), config, home), true);
    assert.equal(await ownedLaneActive(100, [procs[0]], new Map(), config, home), true);
    await writeFile(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', input: { command: 'echo systemd-run --user --unit=cx-owned' } }, { type: 'text', text: 'systemd-run --user --unit=cx-owned' }] } }) + '\n');
    assert.equal(await ownedLaneActive(100, procs, new Map(), config, home), false);
    // the call alone (no systemd answer), a failed launch, and a launch written inside a here-document are not ownership
    await writeFile(transcript, `${call('t2', 'systemd-run --user --unit cx-owned /bin/sh')}\n`);
    assert.equal(await ownedLaneActive(100, procs, new Map(), config, home), false);
    await writeFile(transcript, `${call('t3', 'systemd-run --user --unit cx-owned /bin/sh')}\n${answer('t3', 'Failed to start transient service unit: Unit cx-owned.service already exists.')}\n`);
    assert.equal(await ownedLaneActive(100, procs, new Map(), config, home), false);
    await writeFile(transcript, `${call('t4', "cat > /tmp/notes <<'EOF'\nsystemd-run --user --unit=cx-owned /bin/true\nEOF")}\n${answer('t4', 'Running as unit: cx-owned.service')}\n`);
    assert.equal(await ownedLaneActive(100, procs, new Map(), config, home), false);
    // a launch after a here-document opener on the same line does run (r8)
    await writeFile(transcript, `${call('t5', "cat <<EOF; systemd-run --user --unit=cx-owned /bin/sh\nnotes\nEOF")}\n${answer('t5', 'notes\nRunning as unit: cx-owned.service')}\n`);
    assert.equal(await ownedLaneActive(100, procs, new Map(), config, home), true);
    // a failed launch that echoes another session's old success line, and an old launch whose name was reused later:
    // the unit running now did not start during that call (r8)
    await writeFile(transcript, `${call('t6', 'systemd-run --user --unit=cx-owned /bin/true; cat /tmp/other.log', started + 60)}\n${answer('t6', 'Failed to start transient service unit: Unit cx-owned.service already exists.\nRunning as unit: cx-owned.service', started + 61)}\n`);
    assert.equal(await ownedLaneActive(100, procs, new Map(), config, home), false);
    await writeFile(transcript, `${call('t7', 'systemd-run --user --unit cx-owned /bin/sh', started - 3600)}\n${answer('t7', 'Running as unit: cx-owned.service', started - 3599)}\n`);
    assert.equal(await ownedLaneActive(100, procs, new Map(), config, home), false);
    await writeFile(transcript, `${launch}\n`);
    await writeFile(state, 'inactive');
    assert.equal(await ownedLaneActive(100, procs, new Map(), config, home), false);
    await writeFile(state, 'active');
    process.kill(child); holder.kill(); await new Promise(resolve => holder.once('exit', resolve));
    assert.equal(await ownedLaneActive(100, procs, new Map(), config, home), false);
  } finally {
    try { process.kill(child); } catch {}
    holder.kill();
    if (previous === undefined) delete process.env.FORJA_SYSTEMCTL_BIN;
    else process.env.FORJA_SYSTEMCTL_BIN = previous;
  }
});

test('an open Codex rollout counts from task start through completion, then stops', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-rollout-'));
  const path = join(dir, 'rollout-test.jsonl');
  const event = (type: string) => JSON.stringify({ type: 'event_msg', payload: { type } }) + '\n';
  await writeFile(path, event('task_started'));
  const holder = spawn(process.execPath, ['-e', 'require("node:fs").openSync(process.argv[1], "r"); setInterval(() => {}, 1000)', path], { stdio: 'ignore' });
  try {
    let ready = false;
    for (let i = 0; i < 30 && !ready; i++) {
      ready = (await Promise.all((await readdir(`/proc/${holder.pid}/fd`).catch(() => [])).map(fd => readlink(`/proc/${holder.pid}/fd/${fd}`).catch(() => '')))).includes(path);
      if (!ready) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(ready, true);
    assert.equal(await openCodexTurn(holder.pid!), true);
    await appendFile(path, event('task_complete'));
    assert.equal(await openCodexTurn(holder.pid!), false);
    await appendFile(path, event('task_started'));
    assert.equal(await openCodexTurn(holder.pid!), true);
    await appendFile(path, event('turn_aborted'));
    assert.equal(await openCodexTurn(holder.pid!), false);
  } finally { holder.kill(); }
});
