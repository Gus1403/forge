import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { glob, readFile, readdir, stat } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { expand, homes, type Config } from './config.js';
import type { AgentState } from './types.js';
const execFileAsync = promisify(execFile);

export interface Process { pid: number; ppid: number; comm: string; args: string; cpuTicks?: number; startedTicks?: number }
export interface Detected { kind: string; pid: number; args: string; home: string | null; model: string | null; account: string | null; state: AgentState }

/** Add CPU counters for the pane trees and independently attributed output holders, once per refresh. */
export async function sampleCpu(all: Process[], roots: number[]) {
  const byPid = new Map(all.map(proc => [proc.pid, proc]));
  const children = new Map<number, number[]>();
  for (const proc of all) { const row = children.get(proc.ppid) || []; row.push(proc.pid); children.set(proc.ppid, row); }
  const seen = new Set<number>(), pending = roots.slice();
  while (pending.length) { const pid = pending.pop()!; if (seen.has(pid)) continue; seen.add(pid); pending.push(...(children.get(pid) || [])); }
  const ids = [...seen].filter(pid => byPid.has(pid));
  for (let i = 0; i < ids.length; i += 128) await Promise.all(ids.slice(i, i + 128).map(async pid => {
    try {
      const line = await readFile(`/proc/${pid}/stat`, 'utf8');
      const fields = line.slice(line.lastIndexOf(')') + 2).split(' ');
      const proc = byPid.get(pid)!;
      if (fields[0] === 'Z' || fields[0] === 'X' || Number(fields[19]) <= 0) return;
      proc.cpuTicks = Number(fields[11]) + Number(fields[12]); proc.startedTicks = Number(fields[19]);
    } catch { /* process exited during the snapshot */ }
  }));
}

export async function processes(roots?: number[]): Promise<Process[]> {
  if (roots) {
    // macOS has no /proc. Keep the same root-scoped result using its ps snapshot.
    if (process.platform === 'darwin') {
      const all = await processes();
      const byPid = new Map(all.map(proc => [proc.pid, proc]));
      const children = new Map<number, Process[]>();
      for (const proc of all) children.set(proc.ppid, [...(children.get(proc.ppid) || []), proc]);
      const found: Process[] = [], seen = new Set<number>(), pending = [...roots];
      while (pending.length) {
        const pid = pending.pop()!;
        if (seen.has(pid)) continue;
        seen.add(pid);
        const proc = byPid.get(pid);
        if (proc) found.push(proc);
        pending.push(...(children.get(pid) || []).map(item => item.pid));
      }
      return found;
    }
    const found: Process[] = [], seen = new Set<number>();
    let pending = roots.filter(pid => pid > 0);
    while (pending.length) {
      const batch = [...new Set(pending.filter(pid => !seen.has(pid)))];
      pending = [];
      for (const pid of batch) seen.add(pid);
      const rows = await Promise.all(batch.map(async pid => {
        try {
          const [stat, command, threads] = await Promise.all([
            readFile(`/proc/${pid}/stat`, 'utf8'), readFile(`/proc/${pid}/cmdline`), readdir(`/proc/${pid}/task`),
          ]);
          const end = stat.lastIndexOf(')');
          const fields = stat.slice(end + 2).split(' ');
          if (fields[0] === 'Z' || fields[0] === 'X') return null;
          const children = (await Promise.all(threads.map(tid => readFile(`/proc/${pid}/task/${tid}/children`, 'utf8').catch(() => ''))))
            .flatMap(line => line.trim().split(/\s+/).map(Number).filter(Boolean));
          return { proc: { pid, ppid: Number(fields[1]), comm: stat.slice(stat.indexOf('(') + 1, end), args: command.toString().replaceAll('\0', ' ').trim(), cpuTicks: Number(fields[11]) + Number(fields[12]), startedTicks: Number(fields[19]) } as Process, children };
        } catch { return null; }
      }));
      for (const row of rows) if (row) { found.push(row.proc); pending.push(...row.children); }
    }
    return found;
  }
  return processList();
}

// One machine-wide process listing at a time, and the last good one kept for a short while. On a loaded Mac a full `ps`
// took 3–5.5 s inside launchd (measured 2026-12-01, load ~800 on 16 cores): a 5 s limit killed it, and every board pass
// and session start failed with it. Concurrent callers share one call; a failed or slow call answers with the last
// listing of the last minute instead of failing, and an older or absent listing still fails as before.
const PS_TIMEOUT_MS = Number(process.env.FORJA_PS_TIMEOUT_MS) || (process.platform === 'darwin' ? 20000 : 5000);
const PS_STALE_MS = 60000;
let psRunning: Promise<Process[]> | null = null;
let psLast: { at: number; list: Process[] } | null = null;
export const psCounters = { calls: 0, shared: 0, staleServed: 0, failed: 0 };
function processList(): Promise<Process[]> {
  if (psRunning) { psCounters.shared++; return psRunning; }
  psCounters.calls++;
  psRunning = execFileAsync('ps', ['-eo', 'pid=,ppid=,stat=,comm=,args='], { timeout: PS_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 })
    .then(({ stdout }) => {
      const list = stdout.split('\n').flatMap(line => {
        const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
        return match && !/^[ZX]/.test(match[3]) ? [{ pid: Number(match[1]), ppid: Number(match[2]), comm: match[4], args: match[5] }] : [];
      });
      psLast = { at: Date.now(), list };
      return list;
    })
    .catch(error => {
      if (psLast && Date.now() - psLast.at <= PS_STALE_MS) { psCounters.staleServed++; console.error(`process listing failed; using the one from ${Math.round((Date.now() - psLast.at) / 1000)} s ago`); return psLast.list; }
      psCounters.failed++;
      throw error;
    })
    .finally(() => { psRunning = null; });
  return psRunning;
}
/** Tests only: forget the shared listing state. */
export function resetProcessList() { psRunning = null; psLast = null; Object.assign(psCounters, { calls: 0, shared: 0, staleServed: 0, failed: 0 }); }
function isAgent(proc: Process, expected: string) {
  const first = proc.args.trim().split(/\s+/).slice(0, 2).map(part => basename(part));
  // The macOS native Claude installer executes a version-named binary.
  const nativeClaude = process.platform === 'darwin' && expected === 'claude' && /^\S*\/\.local\/share\/claude\/versions\/[^/\s]+(?:\s|$)/.test(proc.args);
  return basename(proc.comm) === expected || first.includes(expected) || nativeClaude;
}
/** The agent's home: its `homeEnv` variable, else the CLI's own default home (`defaultHome`, e.g. Claude Code uses
 * ~/.claude when CLAUDE_CONFIG_DIR is unset), so a session started without the variable still has its transcript. */
export async function agentHome(pid: number, key: string, fallback?: string): Promise<string | null> {
  try {
    const env = await readFile(`/proc/${pid}/environ`);
    const prefix = `${key}=`;
    const entry = env.toString().split('\0').find(part => part.startsWith(prefix));
    return entry?.slice(prefix.length) || (fallback ? expand(fallback) : null);
  } catch { return process.platform === 'darwin' && fallback ? expand(fallback) : null; }
}
export async function claudeBypassEnabled(pid: number): Promise<boolean> {
  const env = await readFile(`/proc/${pid}/environ`).catch(() => null);
  return !!env?.toString().split('\0').includes('CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1');
}
export function accountLabel(home: string | null) {
  if (!home) return null;
  const match = basename(home).match(/-(\d+)/);
  return match ? `cuenta ${Number(match[1])}` : 'principal';
}
function modelFromArgs(args: string) { return args.match(/(?:^|\s)(?:--model|-m)(?:=|\s+)([^\s]+)/)?.[1] || null; }
export async function procStart(pid: number): Promise<string | null> {
  try {
    const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
    return raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19] || null;
  } catch { return null; }
}
async function validatedClaudeRegistry(home: string, pid: number, pane: { session?: string; id?: string }) {
  try {
    const raw = await readFile(join(home, 'sessions', `${pid}.json`), 'utf8');
    if (raw.length > 65536) return null;
    const entry = JSON.parse(raw);
    if (Number(entry.pid) !== pid || String(entry.procStart) !== await procStart(pid)) return null;
    // The pane id (%N) is unique on the tmux server; a session can be renamed after the agent started, so its name is not checked.
    if (pane.id && !String(entry.tmux || '').endsWith(`.${pane.id}`)) return null;
    return entry;
  } catch { return null; }
}
export async function claudeRegistry(home: string, pid: number, pane: { session?: string; id?: string }): Promise<AgentState> {
  const entry = await validatedClaudeRegistry(home, pid, pane);
  const status = String(entry?.status || '').toLowerCase();
  return status === 'busy' ? 'busy' : status === 'waiting' ? 'waiting' : status === 'idle' || status === 'shell' ? 'idle' : null;
}
/** Wall-clock start of this verified Claude process, or null when identity is not proven. */
export async function claudeRegistryStartedAt(home: string, pid: number, paneId: string): Promise<number | null> {
  const entry = await validatedClaudeRegistry(home, pid, { id: paneId });
  const startedAt = Number(entry?.startedAt);
  return Number.isSafeInteger(startedAt) && startedAt > 0 ? startedAt : null;
}
/** Verified process and current turn, used to avoid treating an old child as live work. */
export async function claudeRegistryActivity(home: string, pid: number, paneId: string) {
  const entry = await validatedClaudeRegistry(home, pid, { id: paneId });
  if (!entry) return null;
  return { startedAt: Number(entry.startedAt) || 0, status: String(entry.status || '').toLowerCase(), statusUpdatedAt: Number(entry.statusUpdatedAt) || 0 };
}
export async function detectAgents(config: Config, paneRoots: { pid: number; command: string; session?: string; id?: string }[], all: Process[]): Promise<Map<number, Detected>> {
  const children = new Map<number, Process[]>();
  const byPid = new Map(all.map(proc => [proc.pid, proc]));
  for (const proc of all) { const list = children.get(proc.ppid) || []; list.push(proc); children.set(proc.ppid, list); }
  const found = new Map<number, Detected>();
  for (const root of paneRoots) {
    const queue = [root.pid]; const seen = new Set<number>(); let detected: { proc: Process; kind: string } | null = null;
    while (queue.length) {
      const pid = queue.shift()!; if (seen.has(pid)) continue; seen.add(pid);
      const proc = byPid.get(pid);
      if (proc && !detected) for (const [kind, agent] of Object.entries(config.agents)) if (isAgent(proc, agent.process)) { detected = { proc, kind }; break; }
      queue.push(...(children.get(pid) || []).map(item => item.pid));
    }
    if (!detected) {
      const entry = Object.entries(config.agents).find(([, agent]) => root.command === agent.process);
      if (entry && byPid.get(root.pid)) detected = { proc: byPid.get(root.pid)!, kind: entry[0] };
    }
    if (!detected) continue;
    // A launcher (npm's node shim, a shell) matches by its arguments, but the native CLI under it is the process that
    // holds the transcript and the turn: identify the agent by that one.
    const expected = config.agents[detected.kind].process;
    const native = basename(detected.proc.comm) === expected ? null : (children.get(detected.proc.pid) || []).find(item => basename(item.comm) === expected);
    if (native) detected = { proc: native, kind: detected.kind };
    const { proc, kind } = detected;
    const home = await agentHome(proc.pid, config.agents[kind].homeEnv, config.agents[kind].defaultHome);
    const state = kind === 'claude' && home ? await claudeRegistry(home, proc.pid, root) : null;
    found.set(root.pid, { kind, pid: proc.pid, args: proc.args, home, model: modelFromArgs(proc.args), account: accountLabel(home), state });
  }
  return found;
}

/** The account home selected by the configured chooser, else the caller's fallback or the first listed home. */
export function pickHome(config: Config, kind: string, fallbackHome: string): Promise<string>;
export function pickHome(config: Config, kind: string): Promise<string | undefined>;
export async function pickHome(config: Config, kind: string, fallbackHome?: string): Promise<string | undefined> {
  if (config.hooks?.pickAccount) {
    try {
      const { stdout } = await execFileAsync('/bin/sh', ['-c', 'exec ' + config.hooks.pickAccount + ' "$1"', 'forja-pick', kind], { timeout: 10000 });
      const picked = stdout.trim();
      if (isAbsolute(picked)) for await (const path of glob(expand(config.agents[kind].homesGlob))) {
        if (path === picked && (await stat(path)).isDirectory()) return picked;
      }
    } catch { /* A missing or unavailable chooser uses the caller's fallback. */ }
  }
  return fallbackHome ?? (await homes(config.agents[kind].homesGlob))[0];
}
