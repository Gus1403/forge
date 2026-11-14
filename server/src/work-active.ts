import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, readdir, readFile, readlink } from 'node:fs/promises';
import { processes, type Process } from './agents.js';
import { transcriptLaunchedUnits } from './links.js';
import type { Config } from './config.js';
import { isLiveStatus, livePhrase } from './live-status.js';

const execFileAsync = promisify(execFile);

// Only the current status block describes the turn: the line Claude draws just above the input box and everything
// below the box. Older output further up can contain the same words.
function boxAndStatus(lines: string[]) {
  let prompt = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*(?:❯|›|>)\s*(?:$|[^>])/.test(lines[i])) { prompt = i; break; }
  if (prompt < 0) return { prompt, status: -1 };
  // The live status line starts at column 0; between it and the box's top border there are only blank lines and
  // indented tips or todos, however many. Answer text is indented under its ●, so a status quoted inside an answer
  // is skipped, and the first column-0 line above it (the ● itself) is not a status.
  let top = prompt;
  if (top > 0 && /^\s*─{3,}/.test(lines[top - 1])) top--;
  let status = -1;
  for (let i = top - 1; i >= 0; i--) if (lines[i].trim() && !/^\s/.test(lines[i])) { status = i; break; }
  return { prompt, status };
}

export function screenWork(text: string, pattern?: string) {
  const lines = text.trimEnd().split('\n');
  const { prompt, status } = boxAndStatus(lines);
  const scanned = prompt >= 0 ? [status >= 0 ? lines[status] : '', ...lines.slice(prompt)] : lines.slice(Math.max(0, lines.length - 18));
  // the live status line (live-status.ts: column 0, spinner glyph, any phrase, ellipsis, timer)
  return scanned.some(isLiveStatus) || !!(pattern && new RegExp(pattern).test(scanned.join('\n')));
}

/** Index of the live spinner status line (live-status.ts) just above the input box, or -1. */
export function liveStatusIndex(lines: string[]) {
  const { status } = boxAndStatus(lines);
  return status >= 0 && livePhrase(lines[status]) !== null ? status : -1;
}

// A rollout must still be held open by this very Codex process. Its last task event determines whether the turn ended.
export async function openCodexTurn(pid: number): Promise<boolean> {
  try {
    for (const fd of await readdir(`/proc/${pid}/fd`)) {
      const path = `/proc/${pid}/fd/${fd}`;
      const target = await readlink(path).catch(() => '');
      if (!/\/rollout-[^/]+\.jsonl$/.test(target)) continue;
      let handle;
      try {
        handle = await open(path, 'r');
        let end = (await handle.stat()).size;
        let carry = '';
        let latest: string | null = null;
        while (end > 0 && !latest) {
          const start = Math.max(0, end - 65536);
          const buffer = Buffer.alloc(end - start);
          let offset = 0;
          while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          const lines = (buffer.subarray(0, offset).toString('utf8') + carry).split('\n');
          carry = start ? lines.shift() || '' : '';
          for (const line of lines.reverse()) {
            let event: any; try { event = JSON.parse(line); } catch { continue; }
            if (event?.type !== 'event_msg') continue;
            const type = event.payload?.type;
            if (type === 'task_started' || type === 'task_complete' || type === 'turn_aborted') { latest = type; break; }
          }
          end = start;
        }
        if (latest === 'task_started') return true;
      } catch { /* The fd can disappear between discovery and read. */ }
      finally { await handle?.close(); }
    }
  } catch { /* The process or fd closed during this pass. */ }
  return false;
}

// The start time (ms) of the unit when it is active with a live Codex process in it, otherwise null.
async function activeUnit(unit: string): Promise<number | null> {
  try {
    // The override lets isolated tests use a fake unit list without touching the real user manager.
    const { stdout } = await execFileAsync(process.env.FORJA_SYSTEMCTL_BIN || 'systemctl', ['--user', 'show', `${unit}.service`, '-p', 'ActiveState', '-p', 'MainPID', '-p', 'ControlGroup', '-p', 'ActiveEnterTimestamp', '--timestamp=unix'], { timeout: 1200, maxBuffer: 4096 });
    const values = Object.fromEntries(stdout.trim().split('\n').map(line => line.split('=', 2)));
    const main = Number(values.MainPID);
    const startedAt = Number(/^@(\d+)$/.exec(values.ActiveEnterTimestamp || '')?.[1]) * 1000;
    if (values.ActiveState !== 'active' || !startedAt) return null;
    const cgroup = values.ControlGroup;
    let roots: number[] = [];
    if (cgroup?.startsWith('/') && !cgroup.includes('..')) {
      const raw = await readFile(`/sys/fs/cgroup${cgroup}/cgroup.procs`, 'utf8').catch(() => '');
      roots = raw.split(/\s+/).map(Number).filter(pid => pid > 0);
    }
    if (main > 0) roots.push(main);
    return roots.length > 0 && (await processes([...new Set(roots)])).some(proc => proc.comm === 'codex') ? startedAt : null;
  } catch { return null; }
}

export async function laneUnitEvidence(unit: string) {
  if (!/^cx-[A-Za-z0-9][A-Za-z0-9_-]*$/.test(unit)) return null;
  try {
    const { stdout } = await execFileAsync(process.env.FORJA_SYSTEMCTL_BIN || 'systemctl', ['--user', 'show', `${unit}.service`, '-p', 'ActiveState', '-p', 'MainPID', '-p', 'ControlGroup', '-p', 'ActiveEnterTimestamp', '-p', 'ExecMainStartTimestamp', '-p', 'ExecMainExitTimestamp', '-p', 'Result', '--timestamp=unix'], { timeout: 1200, maxBuffer: 4096 });
    const values = Object.fromEntries(stdout.trim().split('\n').map(line => line.split('=', 2)));
    const startedAt = Number(/^@(\d+)$/.exec(values.ExecMainStartTimestamp || values.ActiveEnterTimestamp || '')?.[1]) * 1000;
    if (!startedAt) return null;
    const main = Number(values.MainPID);
    let roots: number[] = [];
    const cgroup = values.ControlGroup;
    if (values.ActiveState === 'active' && cgroup?.startsWith('/') && !cgroup.includes('..')) {
      const raw = await readFile(`/sys/fs/cgroup${cgroup}/cgroup.procs`, 'utf8').catch(() => '');
      roots = raw.split(/\s+/).map(Number).filter(pid => pid > 0);
    }
    if (values.ActiveState === 'active' && main > 0) roots.push(main);
    const codex = roots.length ? (await processes([...new Set(roots)])).find(proc => proc.comm === 'codex') : undefined;
    let rollout: string | null = null;
    if (codex) for (const fd of await readdir(`/proc/${codex.pid}/fd`).catch(() => [])) {
      const target = await readlink(`/proc/${codex.pid}/fd/${fd}`).catch(() => '');
      if (/\/rollout-[^/]+\.jsonl$/.test(target)) { rollout = target; break; }
    }
    const endedAt = Number(/^@(\d+)$/.exec(values.ExecMainExitTimestamp || '')?.[1]) * 1000 || null;
    return { startedAt, endedAt, active: values.ActiveState === 'active', codexPid: codex?.pid || null, rollout,
      failed: values.Result !== 'success' && values.Result !== '' };
  } catch { return null; }
}

// systemctl reports whole seconds and the transcript stamps the call when it is written, so allow a little slack.
const LAUNCH_SLACK_MS = 5000;
export async function ownedLaneActive(agentPid: number, _all: Process[], checked = new Map<string, Promise<number | null>>(), config?: Config, home?: string | null) {
  if (!config || !home) return false;
  for (const { unit, calledAt, answeredAt } of await transcriptLaunchedUnits(config, home, agentPid)) {
    if (!checked.has(unit)) checked.set(unit, activeUnit(unit));
    // The unit running now is the one this call started only if it started while the call ran.
    const startedAt = await checked.get(unit);
    if (startedAt && startedAt >= calledAt - LAUNCH_SLACK_MS && startedAt <= answeredAt + LAUNCH_SLACK_MS) return true;
  }
  return false;
}
/** A `cx-*` unit this conversation launched (its own systemd-run call and systemd's answer) that is active now, with or
 * without a Codex process in it (the sleeper's `lane` check, docs/ref-api.md iteration 12). */
export async function ownedUnitLive(agentPid: number, config: Config, home: string): Promise<string | null> {
  for (const { unit, calledAt, answeredAt } of await transcriptLaunchedUnits(config, home, agentPid)) {
    const evidence = await laneUnitEvidence(unit);
    if (evidence?.active && evidence.startedAt >= calledAt - LAUNCH_SLACK_MS && evidence.startedAt <= answeredAt + LAUNCH_SLACK_MS) return unit;
  }
  return null;
}
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh']);
/** Top-level shells under an agent in an existing board process snapshot. */
export function backgroundShells(agentPid: number, all: Process[]): Process[] {
  return all.filter(proc => proc.ppid === agentPid && SHELLS.has(proc.comm));
}
/** The live processes under the Claude process other than its MCP servers: Claude runs every tool call, background shell
 * and Monitor through a shell, and an MCP server as its own program. So a direct child that is a shell, and everything
 * under it, is work; a direct child that is not a shell is an MCP server, ignored with its subtree. */
export async function liveChildren(agentPid: number): Promise<Process[]> {
  const all = await processes([agentPid]);
  const children = new Map<number, Process[]>();
  for (const proc of all) children.set(proc.ppid, [...(children.get(proc.ppid) || []), proc]);
  const found: Process[] = [];
  const queue = backgroundShells(agentPid, all);
  while (queue.length) { const proc = queue.shift()!; found.push(proc); queue.push(...(children.get(proc.pid) || [])); }
  return found;
}

/** Stop one task whose output descriptor is held by a descendant of this exact agent process. */
export async function stopVerifiedOutput(agentPid: number, outputPath: string): Promise<'stopped'> {
  const descendants = (await processes([agentPid])).filter(item => item.pid !== agentPid);
  const matching: Process[] = [];
  for (const child of descendants) for (const fd of ['1', '2']) {
    if (await readlink(`/proc/${child.pid}/fd/${fd}`).catch(() => '') === outputPath) { matching.push(child); break; }
  }
  if (!matching.length) throw new Error('task not running');
  const groupOf = async (pid: number) => {
    const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
    return Number(raw.slice(raw.lastIndexOf(')') + 2).split(' ')[2]);
  };
  const group = await groupOf(matching[0].pid).catch(() => 0);
  const agentGroup = await groupOf(agentPid).catch(() => 0);
  if (!group || group === agentGroup || matching.some(child => child.pid === group && child.pid === agentPid)) throw new Error('task group not isolated');
  for (const child of descendants) if (await groupOf(child.pid).catch(() => 0) === group && !matching.some(item => item.pid === child.pid)) {
    const links = await Promise.all(['1', '2'].map(fd => readlink(`/proc/${child.pid}/fd/${fd}`).catch(() => '')));
    if (!links.includes(outputPath)) throw new Error('task group not isolated');
  }
  // Recheck immediately before the signal so a PID recycled during discovery cannot turn into a different group.
  if (await groupOf(matching[0].pid).catch(() => 0) !== group || !(await processes([agentPid])).some(item => item.pid === matching[0].pid)) throw new Error('task not running');
  process.kill(-group, 'SIGTERM');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!(await processes([agentPid])).some(item => item.pid !== agentPid && matching.some(match => match.pid === item.pid))) return 'stopped';
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if ((await processes([agentPid])).some(item => item.pid !== agentPid && matching.some(match => match.pid === item.pid))) process.kill(-group, 'SIGKILL');
  return 'stopped';
}

export async function liveOutputOwner(agentPid: number, outputPath: string): Promise<boolean> {
  for (const child of await processes([agentPid])) {
    if (child.pid === agentPid) continue;
    for (const fd of ['1', '2']) if (await readlink(`/proc/${child.pid}/fd/${fd}`).catch(() => '') === outputPath) return true;
  }
  return false;
}

/** Stop only a command still descended from this exact protocol agent. Never signal the agent's process group. */
export async function stopVerifiedProcess(agentPid: number, taskPid: number): Promise<'stopped'> {
  const all = await processes([agentPid]);
  if (taskPid === agentPid || !all.some(proc => proc.pid === taskPid)) throw new Error('task not running');
  const identity = new Map(all.map(proc => [proc.pid, proc.startedTicks]));
  const children = new Map<number, number[]>();
  for (const proc of all) children.set(proc.ppid, [...(children.get(proc.ppid) || []), proc.pid]);
  const tree: number[] = [];
  const visit = (pid: number) => { for (const child of children.get(pid) || []) visit(child); tree.push(pid); };
  visit(taskPid);
  // Recheck ownership immediately before signaling; a recycled PID must not become a new target.
  const current = new Map((await processes([agentPid])).map(proc => [proc.pid, proc.startedTicks]));
  if (!identity.get(taskPid) || current.get(taskPid) !== identity.get(taskPid)) throw new Error('task not running');
  for (const pid of tree) if (identity.get(pid) && current.get(pid) === identity.get(pid)) try { process.kill(pid, 'SIGTERM'); } catch { /* child exited */ }
  return 'stopped';
}
