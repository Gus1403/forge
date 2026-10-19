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
  const bottom = scanned.join('\n');
  return statusLine.test(bottom) || waitingLine.test(bottom) || !!(pattern && new RegExp(pattern).test(bottom));
}

/** Index of the live spinner status line (verb, ellipsis, running timer) just above the input box, or -1. */
export function liveStatusIndex(lines: string[]) {
  const { status } = boxAndStatus(lines);
  return status >= 0 && statusLine.test(lines[status]) ? status : -1;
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
