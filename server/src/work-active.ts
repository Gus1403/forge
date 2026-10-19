import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, readdir, readFile, readlink } from 'node:fs/promises';
import { processes, type Process } from './agents.js';
import { transcriptLaunchedUnits } from './links.js';
import type { Config } from './config.js';

const execFileAsync = promisify(execFile);
// Any spinner glyph (✻ ✽ ✶ ✳ ✢ · * …), a present-tense verb with an ellipsis and a running timer. A finished turn reads
// "✻ Churned for 26s · done 1:09 AM" (no ellipsis, no timer in parentheses) and never matches.
const statusLine = /^[ \t]*[^\w\s]\s+[A-Z][A-Za-z-]*…\s+\(\d+[hms]\b/m;
const waitingLine = /^[ \t]*(?:[^\w\s]\s+)?Waiting for \d+ background agents? to finish\b/m;

// Only the current status block describes the turn: the few lines just above the input box (Claude draws its live
// status line there, followed by tips) and everything below it. Older output further up can contain the same words.
export function screenWork(text: string, pattern?: string) {
  const lines = text.trimEnd().split('\n');
  let prompt = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*(?:❯|›|>)\s*(?:$|[^>])/.test(lines[i])) { prompt = i; break; }
  let start = Math.max(0, lines.length - 18);
  if (prompt >= 0) {
    // the box's top border, then up to 6 lines above it, stopping at the previous message or prompt
    let top = prompt;
    if (top > 0 && /^\s*─{3,}/.test(lines[top - 1])) top--;
    start = top;
    for (let i = top - 1; i >= Math.max(0, top - 6); i--) {
      if (/^\s*(?:●|❯|›)/.test(lines[i])) break;
      start = i;
    }
  }
  const bottom = lines.slice(start).join('\n');
  return statusLine.test(bottom) || waitingLine.test(bottom) || !!(pattern && new RegExp(pattern).test(bottom));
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
    const { stdout } = await execFileAsync(process.env.FORJA_SYSTEMCTL_BIN || 'systemctl', ['--user', 'show', `${unit}.service`, '-p', 'ActiveState', '-p', 'MainPID', '-p', 'ControlGroup'], { timeout: 1200, maxBuffer: 4096 });
    const values = Object.fromEntries(stdout.trim().split('\n').map(line => line.split('=', 2)));
    const main = Number(values.MainPID);
    if (values.ActiveState !== 'active') return false;
    const cgroup = values.ControlGroup;
    let roots: number[] = [];
    if (cgroup?.startsWith('/') && !cgroup.includes('..')) {
      const raw = await readFile(`/sys/fs/cgroup${cgroup}/cgroup.procs`, 'utf8').catch(() => '');
      roots = raw.split(/\s+/).map(Number).filter(pid => pid > 0);
    }
    if (main > 0) roots.push(main);
    return roots.length > 0 && (await processes([...new Set(roots)])).some(proc => proc.comm === 'codex');
  } catch { return false; }
}

export async function ownedLaneActive(agentPid: number, _all: Process[], checked = new Map<string, Promise<boolean>>(), config?: Config, home?: string | null) {
  if (!config || !home) return false;
  for (const unit of await transcriptLaunchedUnits(config, home, agentPid)) {
    if (!checked.has(unit)) checked.set(unit, activeUnit(unit));
    if (await checked.get(unit)) return true;
  }
  return false;
}
