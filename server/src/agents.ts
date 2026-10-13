import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Config } from './config.js';
import type { AgentState } from './types.js';
const execFileAsync = promisify(execFile);

interface Process { pid: number; ppid: number; comm: string; args: string }
export interface Detected { kind: string; pid: number; args: string; home: string | null; model: string | null; account: string | null; state: AgentState }
const claudeCache = new Map<string, { at: number; byPid: Map<number, AgentState> }>();

export async function processes(): Promise<Process[]> {
  const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,comm=,args='], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
  return stdout.split('\n').flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), comm: match[3], args: match[4] }] : [];
  });
}
function isAgent(proc: Process, expected: string) {
  const first = proc.args.trim().split(/\s+/).slice(0, 2).map(part => basename(part));
  return basename(proc.comm) === expected || first.includes(expected);
}
export async function agentHome(pid: number, key: string): Promise<string | null> {
  try {
    const env = await readFile(`/proc/${pid}/environ`);
    const prefix = `${key}=`;
    const entry = env.toString().split('\0').find(part => part.startsWith(prefix));
    return entry?.slice(prefix.length) || null;
  } catch { return null; }
}
export function accountLabel(home: string | null) {
  if (!home) return null;
  const match = basename(home).match(/-(\d+)/);
  return match ? `cuenta ${Number(match[1])}` : 'principal';
}
function modelFromArgs(args: string) { return args.match(/(?:^|\s)(?:--model|-m)(?:=|\s+)([^\s]+)/)?.[1] || null; }
async function claudeStates(home: string): Promise<Map<number, AgentState>> {
  const cached = claudeCache.get(home);
  if (cached && Date.now() - cached.at < 10000) return cached.byPid;
  const byPid = new Map<number, AgentState>();
  try {
    const { stdout } = await execFileAsync('claude', ['agents', '--json'], { env: { ...process.env, CLAUDE_CONFIG_DIR: home }, timeout: 8000, maxBuffer: 1024 * 1024 });
    const parsed = JSON.parse(stdout);
    const agents = Array.isArray(parsed) ? parsed : Array.isArray(parsed.agents) ? parsed.agents : [];
    for (const agent of agents) {
      const pid = Number(agent.pid);
      const raw = String(agent.state || agent.status || '').toLowerCase();
      const state: AgentState = raw.includes('wait') || raw.includes('ask') ? 'waiting' : raw.includes('busy') || raw.includes('work') ? 'busy' : raw.includes('idle') ? 'idle' : null;
      if (pid && state) byPid.set(pid, state);
    }
  } catch { /* Unknown state is normal when the command is unavailable. */ }
  claudeCache.set(home, { at: Date.now(), byPid });
  return byPid;
}
export async function detectAgents(config: Config, paneRoots: { pid: number; command: string }[], all: Process[]): Promise<Map<number, Detected>> {
  const children = new Map<number, Process[]>();
  const byPid = new Map(all.map(proc => [proc.pid, proc]));
  for (const proc of all) { const list = children.get(proc.ppid) || []; list.push(proc); children.set(proc.ppid, list); }
  const found = new Map<number, Detected>();
  for (const root of paneRoots) {
    const queue = [root.pid]; const seen = new Set<number>(); let detected: { proc: Process; kind: string } | null = null;
    while (queue.length) {
      const pid = queue.shift()!; if (seen.has(pid)) continue; seen.add(pid);
      const proc = byPid.get(pid);
      if (proc) for (const [kind, agent] of Object.entries(config.agents)) if (isAgent(proc, agent.process)) { detected = { proc, kind }; break; }
      queue.push(...(children.get(pid) || []).map(item => item.pid));
    }
    if (!detected) {
      const entry = Object.entries(config.agents).find(([, agent]) => root.command === agent.process);
      if (entry && byPid.get(root.pid)) detected = { proc: byPid.get(root.pid)!, kind: entry[0] };
    }
    if (!detected) continue;
    const { proc, kind } = detected;
    const home = await agentHome(proc.pid, config.agents[kind].homeEnv);
    const state = kind === 'claude' && home ? (await claudeStates(home)).get(proc.pid) || null : null;
    found.set(root.pid, { kind, pid: proc.pid, args: proc.args, home, model: modelFromArgs(proc.args), account: accountLabel(home), state });
  }
  return found;
}
