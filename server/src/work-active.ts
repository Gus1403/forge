import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, readdir, readlink } from 'node:fs/promises';
import { processes, type Process } from './agents.js';

const execFileAsync = promisify(execFile);
const statusLine = /^[ \t]*[✻✶✳✢·*]\s+[A-Z][A-Za-z-]*…\s+\(\d+[hms]\b/m;
const waitingLine = /^[ \t]*(?:[✻✶✳✢·*]\s+)?Waiting for \d+ background agents? to finish\b/m;

// Only the bottom of the selected pane describes its current turn. Older output can contain the same words.
export function screenWork(text: string, pattern?: string) {
  const bottom = text.trimEnd().split('\n').slice(-18).join('\n');
  return statusLine.test(bottom) || waitingLine.test(bottom) || !!(pattern && new RegExp(pattern).test(bottom));
}

function descendants(root: number, all: Process[]) {
  const children = new Map<number, Process[]>();
  for (const proc of all) children.set(proc.ppid, [...(children.get(proc.ppid) || []), proc]);
  const result: Process[] = []; const queue = [root]; const seen = new Set<number>();
  while (queue.length) {
    const pid = queue.shift()!; if (seen.has(pid)) continue; seen.add(pid);
    const proc = all.find(p => p.pid === pid); if (proc) result.push(proc);
    queue.push(...(children.get(pid) || []).map(p => p.pid));
  }
  return result;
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

async function activeUnit(unit: string): Promise<boolean> {
  try {
    // The override lets isolated tests use a fake unit list without touching the real user manager.
    const { stdout } = await execFileAsync(process.env.FORJA_SYSTEMCTL_BIN || 'systemctl', ['--user', 'show', `${unit}.service`, '-p', 'ActiveState', '-p', 'MainPID'], { timeout: 1200, maxBuffer: 4096 });
    const values = Object.fromEntries(stdout.trim().split('\n').map(line => line.split('=', 2)));
    const main = Number(values.MainPID);
    return values.ActiveState === 'active' && main > 0 && (await processes([main])).some(proc => proc.comm === 'codex');
  } catch { return false; }
}

export async function ownedLaneActive(agentPid: number, all: Process[], checked = new Map<string, Promise<boolean>>()) {
  for (const proc of descendants(agentPid, all).slice(1)) {
    // A shell/Monitor must belong to this agent and name the exact unit it is waiting for.
    if (!/(?:systemctl\s+--user\s+(?:is-active|show)|journalctl\s+--user\s+-u|\bMonitor\b)/.test(proc.args)) continue;
    for (const match of proc.args.matchAll(/\bcx-[a-zA-Z0-9][a-zA-Z0-9_-]*/g)) {
      const unit = match[0];
      if (!checked.has(unit)) checked.set(unit, activeUnit(unit));
      if (await checked.get(unit)) return true;
    }
  }
  return false;
}
