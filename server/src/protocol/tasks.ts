import { open, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../store.js';
import { protocolDir, protocolLaunchKind, protocolRequest } from './client.js';
import { processes, type Process } from '../agents.js';
import { liveOutputOwner, stopVerifiedOutput, stopVerifiedProcess } from '../work-active.js';
import { waitTargetFromCommand } from '../stuck.js';

type Event = { limited?: boolean; reason?: string; state?: string; queuedCount?: number; dequeued?: boolean; deliveryId?: string; files?: string[]; seq: number; at?: string; type: string; phase?: string; item?: Record<string, any>; parentToolUseId?: string; taskId?: string; status?: string; text?: string; result?: Record<string, any>; content?: any[]; threadId?: string };
type Task = { id: string; kind: 'shell' | 'monitor' | 'agent' | 'lane'; toolEventId: string | null; label: string; status: 'running' | 'done' | 'failed' | 'stopped' | 'ended'; startedAt: string | null; endedAt: string | null; durationMs: number | null; elapsedMs: number | null; outputBytes: number | null; quietMs?: number | null; alive?: boolean; childId: string | null; processId?: number; outputPath?: string; outputUpdatedAt?: string; outputText?: string; header: string; result: string; updates: { seq: number; text: string }[]; childThreads: string[]; truncatedRuns: number; startedSeq: number };
const valid = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const title = (item: Record<string, any>) => [item.input?.description, item.description, item.input?.command, item.command, item.input?.prompt, item.prompt, item.input?.name, item.agent_name, typeof item.agentPath === 'string' ? item.agentPath.split('/').filter(Boolean).at(-1) : null].find(value => typeof value === 'string' && value.trim())?.replace(/\s+/g, ' ').trim().slice(0, 60) || '';
type JournalPart = { ino: number; size: number; mtimeMs: number; tail: Buffer; events: Event[] };
const cache = new Map<string, { parts: JournalPart[]; events: Event[] }>();
async function journalPart(path: string, parts: JournalPart[]) {
  const { ino, size, mtimeMs } = await stat(path);
  // Rotation renames the current file to .1. Reuse its parsed rows there.
  const prior = parts.find(part => part.ino === ino);
  if (prior && size === prior.size && mtimeMs === prior.mtimeMs) return prior;
  const previous = prior && size > prior.size ? prior : undefined;
  const from = previous?.size ?? 0;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(size - from);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, from + read);
      if (!bytesRead) return previous;
      read += bytesRead;
    }
    const data = previous?.tail.length ? Buffer.concat([previous.tail, bytes]) : bytes;
    const end = data.lastIndexOf(10) + 1;
    const events = previous ? previous.events.slice() : [];
    for (const line of data.toString('utf8', 0, end).split('\n')) if (line) {
      try { const event = JSON.parse(line); if (Number.isSafeInteger(event.seq)) events.push(event); } catch { /* interrupted write */ }
    }
    return { ino, size, mtimeMs, events, tail: Buffer.from(data.subarray(end)) };
  } finally { await handle.close(); }
}
export async function journal(store: Store, card: string): Promise<Event[]> {
  const dir = protocolDir(store, card), prior = cache.get(dir);
  const files = ['events.jsonl.1', 'events.jsonl'];
  const parts = (await Promise.all(files.map(name => journalPart(join(dir, name), prior?.parts ?? []).catch(() => undefined))))
    .filter((part): part is JournalPart => !!part);
  if (prior && prior.parts.length === parts.length && parts.every((part, i) => part === prior.parts[i])) return prior.events;
  const events = parts.flatMap(part => part.events).sort((a, b) => a.seq - b.seq);
  cache.set(dir, { parts, events });
  return events;
}
type QueuedLine = { seq: number; at?: string; text: string; files?: string[]; deliveryId?: string; dispatch?: string; until?: string };

// A new agent never inherits a memory queue. A user row can consume only
// the head of its own generation, even when two submissions are identical.
export function interruptedQueue(rows: Event[], through: number, deadAt?: number) {
  const pending: QueuedLine[] = [], lost: QueuedLine[] = [];
  let ended = false;
  const retire = (at?: string) => {
    for (const line of pending) lost.push({ ...line, until: at });
    pending.length = 0;
    ended = false;
  };
  for (const row of rows) {
    if (row.seq <= through) continue;
    if (row.type === 'ready' || row.type === 'agent-exit') {
      retire(row.at);
      if (deadAt !== undefined && row.seq > deadAt) deadAt = undefined; // a concurrent wake
    }
    // A switch saves its own snapshot before stopping the worker.
    if (row.type === 'status' && row.state === 'gone' && !row.queuedCount) pending.length = 0;
    if (row.type === 'queued' && typeof row.text === 'string') pending.push({ ...row, text: row.text });
    const head = pending[0];
    if (!head) continue;
    if (row.type === 'turn-end') ended = true;
    // Older workers had no dequeue marker and stripped the delivery ID
    // on drain. Their next busy status after turn-end starts the dispatch.
    if (row.type === 'status' && row.state === 'busy' && (row.dequeued || ended)) head.dispatch ??= row.at;
    if (row.type !== 'user' || row.deliveryId && row.deliveryId !== head.deliveryId) continue;
    const prefix = head.text ? head.text + '\n' : '';
    if (row.text === head.text || row.files?.length && row.text?.startsWith(prefix + 'Attached file: ')) {
      pending.shift();
      ended = false;
    }
  }
  if (deadAt !== undefined) retire(new Date().toISOString());
  return { lost, pending };
}

export async function protocolUserAttachment(store: Store, card: string, eventId: string, index: number): Promise<string | null> {
  if (!/^user:\d+$/.test(eventId) || !Number.isInteger(index) || index < 0) return null;
  const seq = Number(eventId.slice(5));
  const event = (await journal(store, card)).find(item => item.seq === seq && item.type === 'user');
  const files = (event as any)?.files;
  return Array.isArray(files) && typeof files[index] === 'string' ? files[index] : null;
}
/** A completed turn is reaction evidence even if it began and ended between board refreshes. */
export async function protocolLastTurnAt(store: Store, card: string): Promise<string | null> {
  return (await journal(store, card)).filter(event => event.type === 'turn-end' && event.at).at(-1)?.at || null;
}
/** How the worker's last turn ended ('completed', 'failed', …), or null before any. */
export async function protocolLastTurn(store: Store, card: string) {
  return (await journal(store, card)).filter(event => event.type === 'turn-end').at(-1);
}
export async function protocolLastTurnStatus(store: Store, card: string): Promise<string | null> {
  const last = await protocolLastTurn(store, card);
  return typeof last?.status === 'string' ? last.status : null;
}
/** Conversation blocks share the task inventory's native item ids, including completion notifications with new ids. */
export async function protocolAgentEvents(store: Store, card: string) {
  const agents = new Map<string, { id: string; k: 'agent'; at: string; description: string; subagent: 'agent'; status: 'running' | 'done'; ms?: number }>();
  for (const event of await journal(store, card)) {
    if (event.type !== 'item' || event.phase !== 'start' || event.item?.type !== 'subAgentActivity' || !valid(event.item.agentThreadId)) continue;
    const item = event.item, child = item.agentThreadId;
    if (item.kind === 'started' && valid(item.id) && event.at) agents.set(child, { id: item.id, k: 'agent', at: event.at, description: String(item.agentPath || '').split('/').filter(Boolean).at(-1) || 'Agente', subagent: 'agent', status: 'running' });
    if (item.kind === 'completed') {
      const agent = agents.get(child);
      if (agent) { agent.status = 'done'; agent.ms = Math.max(0, Date.parse(event.at || agent.at) - Date.parse(agent.at)); }
    }
  }
  return [...agents.values()];
}
async function inventory(store: Store, card: string, snapshot?: Process[], outputOwners?: Map<string, number[]>) {
  const events = await journal(store, card), kind = await protocolLaunchKind(store, card), tasks = new Map<string, Task>(), aliases = new Map<string, string>(), starts = new Map<string, string>();
  const nativeOutput = new Map<string, { text: string; at: string }>();
  let lastTurnEndSeq = 0;
  const find = (id: unknown) => valid(id) ? tasks.get(aliases.get(id) || id) : undefined;
  for (const event of events) {
    if (event.type === 'turn-end') lastTurnEndSeq = event.seq;
    if (event.type === 'item' && event.phase === 'end' && event.threadId && event.item && event.item.type !== 'subAgentActivity') {
      const item = event.item;
      const step = String(item.aggregatedOutput || item.text || item.command || item.name || item.type || '').trim();
      if (step) for (const task of tasks.values()) if (task.childThreads.includes(event.threadId)) task.updates.push({ seq: event.seq, text: step.slice(0, 65536) });
    }
    if (event.type === 'item' && event.phase === 'start' && valid(event.item?.id) && event.at) starts.set(event.item.id, event.at);
    if (event.type === 'item' && (event.phase === 'start' || event.phase === 'detail') && event.item && valid(event.item.id)) {
      const item = event.item, name = String(item.name || item.type || '');
      if (name === 'commandExecution' && event.at) {
        const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '';
        const priorOutput = nativeOutput.get(item.id);
        if (!priorOutput || output && output !== priorOutput.text) nativeOutput.set(item.id, { text: output, at: event.at });
      }
      const activity = name === 'subAgentActivity';
      if (activity && item.kind !== 'started') {
        if (item.kind === 'completed' && valid(item.agentThreadId)) {
          const task = [...tasks.values()].find(task => task.childId === item.agentThreadId && task.kind === 'agent');
          if (task) { task.status = 'done'; task.endedAt = event.at || null; }
        }
        continue;
      }
      if (activity && event.phase !== 'start') continue;
      const isAgent = /^(Agent|Task)$/i.test(name) || /collab|sub.?agent/i.test(name);
      const nativePid = /^\d+$/.test(String(item.processId || '')) ? Number(item.processId) : 0;
      const nativeCommand = kind === 'codex' && name === 'commandExecution' && Number.isSafeInteger(nativePid) && nativePid > 0;
      const isShell = /^(Bash|Shell)$/i.test(name) && !!item.input?.run_in_background || nativeCommand;
      const isMonitor = /^Monitor$/i.test(name);
      if (!isAgent && !isShell && !isMonitor) continue;
      const childThreads = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.filter(valid) : valid(item.agentThreadId) ? [item.agentThreadId] : [];
      const label = title(item); if (!label) continue;
      const prior = event.phase === 'detail' ? tasks.get(item.id) : undefined;
      tasks.set(item.id, { id: item.id, kind: isAgent ? kind === 'codex' && !activity ? 'lane' : 'agent' : isMonitor ? 'monitor' : 'shell', toolEventId: item.id, label, status: prior?.status || 'running', startedAt: prior?.startedAt || starts.get(item.id) || event.at || null, endedAt: prior?.endedAt || null, durationMs: null, elapsedMs: null, outputBytes: null, childId: prior?.childId || childThreads[0] || null, ...(nativeCommand || prior?.processId ? { processId: nativeCommand ? nativePid : prior!.processId } : {}), header: String(item.input?.prompt || item.prompt || item.command || ''), result: prior?.result || '', updates: prior?.updates || [], childThreads: prior?.childThreads.length ? prior.childThreads : childThreads, truncatedRuns: event.phase === 'start' ? (tasks.get(item.id)?.truncatedRuns || 0) + (tasks.has(item.id) ? 1 : 0) : prior?.truncatedRuns || 0, startedSeq: prior?.startedSeq || event.seq });
      continue;
    }
    if (event.type === 'task-result') {
      const task = find(event.parentToolUseId || event.content?.find(part => part?.tool_use_id)?.tool_use_id);
      if (!task) continue;
      const result = event.result || {}, text = event.content?.map(part => typeof part.content === 'string' ? part.content : '').filter(Boolean).join('\n') || '';
      const nativeId = result.backgroundTaskId || result.agentId || result.taskId || /Command running in background with ID: ([A-Za-z0-9_-]+)/.exec(text)?.[1];
      if (valid(nativeId) && nativeId !== task.id) { aliases.set(nativeId, task.id); task.childId = task.kind === 'agent' ? nativeId : null; }
      if (task.kind === 'shell' && valid(nativeId)) {
        const path = /Output is being written to: (\S+)/.exec(text)?.[1]?.replace(/\.$/, '');
        if (path?.startsWith('/') && path.endsWith(`/tasks/${nativeId}.output`) && !path.split('/').includes('..')) task.outputPath = path;
      }
      if (result.status === 'completed' || result.status === 'failed' || result.status === 'killed') { task.status = result.status === 'completed' ? 'done' : result.status === 'killed' ? 'stopped' : 'failed'; task.endedAt = event.at || null; }
      if (event.content?.some(part => part?.is_error)) { task.status = 'failed'; task.endedAt = event.at || null; }
      if (text && (task.kind !== 'shell' || !/Command running in background with ID:/.test(text))) task.updates.push({ seq: event.seq, text });
      continue;
    }
    if (event.type === 'task-notification') {
      const task = find(event.taskId); if (!task) continue;
      task.status = event.status === 'completed' ? 'done' : event.status === 'failed' ? 'failed' : event.status === 'killed' || event.status === 'stopped' ? 'stopped' : task.status;
      if (task.status !== 'running') task.endedAt = event.at || null;
      task.result = String(event.text || ''); if (task.result && task.kind !== 'shell') task.updates.push({ seq: event.seq, text: task.result });
      continue;
    }
    if (event.type === 'task-child') {
      const task = find(event.parentToolUseId); if (!task) continue;
      const text = event.content?.filter(part => part?.type === 'text').map(part => String(part.text || '')).join('\n');
      if (text) task.updates.push({ seq: event.seq, text });
      continue;
    }
    if (event.type === 'item' && event.phase === 'end') {
      if (event.item?.type === 'subAgentActivity') continue;
      const task = find(event.item?.id); if (!task || kind === 'claude') continue;
      task.status = event.item?.status === 'failed' || event.item?.error ? 'failed' : 'done'; task.endedAt = event.at || null;
      task.result = String(event.item?.result || event.item?.summary || '');
      if (task.result) task.updates.push({ seq: event.seq, text: task.result });
      continue;
    }
  }
  // A journal is historical. A Codex tool item still open in the current turn can be verified against its live
  // worker and native process. Claude background shells and agents lack a task-specific PID on this transport.
  const live = await protocolRequest(store, card, { cmd: 'status' }, 500).catch(() => null);
  const all = snapshot || (live?.agentPid ? await processes([live.agentPid]) : []);
  const byPid = new Map(all.map(proc => [proc.pid, proc]));
  const owned = (pid: number) => { for (let i = 0; i < 64 && pid; i++) { if (pid === live?.agentPid) return true; pid = byPid.get(pid)?.ppid || 0; } return false; };
  const normalized = (value: string) => value.replace(/["']/g, '').replace(/\s+/g, ' ').trim();
  const matchingChild = (command: string) => {
    const expected = normalized(command);
    const payload = expected.replace(/^\S+\s+-(?:l?c)\s+/, '');
    return all.filter(proc => {
      if (proc.pid === live?.agentPid || !owned(proc.pid)) return false;
      const args = normalized(proc.args);
      return args.length >= 8 && (expected.includes(args) || payload.length >= 8 && args.includes(payload));
    }).sort((a, b) => normalized(b.args).length - normalized(a.args).length)[0];
  };
  const nativeAlive = live?.state === 'busy' && live?.agentPid > 0 && byPid.has(live.agentPid);
  for (const task of tasks.values()) if (task.kind === 'shell' && task.outputPath) {
    let handle;
    try {
      handle = await open(task.outputPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await handle.stat(); task.outputBytes = info.size; task.quietMs = Math.max(0, Date.now() - info.mtimeMs);
      const start = Math.max(0, info.size - 65536), bytes = Buffer.alloc(info.size - start);
      await handle.read(bytes, 0, bytes.length, start);
      const output = bytes.toString('utf8');
      const exit = /\[exited with code (-?\d+)\]\s*$/.exec(output);
      task.outputText = output.slice(0, exit?.index ?? output.length).trim();
      if (exit && task.status === 'running') {
        task.status = Number(exit[1]) === 0 ? 'done' : 'failed'; task.endedAt = info.mtime.toISOString();
        task.result = task.outputText;
      }
    } catch { /* The native task may not have written its output yet. */ }
    finally { await handle?.close(); }
  }
  const descendants = all;
  for (const task of tasks.values()) if (kind === 'codex' && task.processId && !task.outputPath) {
    const output = nativeOutput.get(task.id);
    task.outputUpdatedAt = output?.text ? output.at : undefined;
    task.quietMs = Math.max(0, Date.now() - Date.parse(task.outputUpdatedAt || task.startedAt || new Date().toISOString()));
  }
  for (const task of tasks.values()) if (task.status === 'running' && (task.kind === 'shell' || task.kind === 'monitor')) {
    if (task.outputPath) task.alive = !!live?.agentPid && (outputOwners ? (outputOwners.get(task.outputPath) || []).some(owned) : await liveOutputOwner(live.agentPid, task.outputPath));
    else if (task.processId) {
      task.alive = descendants.some(proc => proc.pid === task.processId && owned(proc.pid));
      if (!task.alive && kind === 'codex') {
        const child = matchingChild(task.header);
        if (child) { task.processId = child.pid; task.alive = true; }
      }
    }
  }
  for (const task of tasks.values()) if (task.status === 'running') {
    const exit = events.find(event => event.seq > task.startedSeq && event.type === 'agent-exit');
    if (exit) { task.status = 'ended'; task.endedAt = exit.at || null; }
  }
  for (const task of tasks.values()) if (task.status === 'running' && !(task.kind === 'agent' && task.childId || task.kind === 'shell' && (task.processId ? task.alive : [...aliases.values()].includes(task.id)) || task.kind === 'lane' && nativeAlive && task.startedSeq > lastTurnEndSeq)) task.status = 'ended';
  for (const task of tasks.values()) task.durationMs = task.startedAt && task.endedAt ? Math.max(0, Date.parse(task.endedAt) - Date.parse(task.startedAt)) : null;
  return [...tasks.values()];
}
export async function protocolTasks(store: Store, card: string, page = 0, forActivity = false, snapshot?: Process[], outputOwners?: Map<string, number[]>) {
  if (!Number.isInteger(page) || page < 0 || page > 10000) throw new Error('invalid page');
  const all = await inventory(store, card, snapshot, outputOwners), running = all.filter(task => task.status === 'running').reverse(), finished = all.filter(task => task.status !== 'running').reverse();
  const shown = [...(page === 0 ? running : []), ...finished.slice(page * 50, (page + 1) * 50)];
  const now = Date.now();
  return { tasks: shown.map(({ header, result, updates, childThreads, truncatedRuns, startedSeq, outputPath, outputUpdatedAt, outputText, processId, ...task }) => ({ ...task, ...(forActivity ? { outputPath, outputUpdatedAt, processId, waitTarget: waitTargetFromCommand(header) } : {}), elapsedMs: task.status === 'running' && task.startedAt ? Math.max(0, now - Date.parse(task.startedAt)) : task.durationMs })), running: running.length, finishedTotal: finished.length, nextPage: (page + 1) * 50 < finished.length ? page + 1 : null, observedAt: new Date().toISOString() };
}
export async function stopProtocolTask(store: Store, card: string, id: string) {
  if (!valid(id)) throw new Error('task not found');
  const task = (await inventory(store, card)).find(item => item.id === id);
  if (!task) throw new Error('task not found');
  const status = await protocolRequest(store, card, { cmd: 'status' }, 500).catch(() => null);
  if (!status?.agentPid || !['shell', 'monitor'].includes(task.kind) || task.status !== 'running') throw new Error('task not running');
  if (task.processId) return stopVerifiedProcess(status.agentPid, task.processId);
  if (!task.outputPath || !await liveOutputOwner(status.agentPid, task.outputPath)) throw new Error('task not running');
  return stopVerifiedOutput(status.agentPid, task.outputPath);
}
export async function protocolTask(store: Store, card: string, id: string, after: string | null, before: string | null, limitEvents = 60) {
  if (!valid(id)) throw new Error('task not found');
  if (!Number.isInteger(limitEvents) || limitEvents < 1 || limitEvents > 200) throw new Error('invalid limitEvents');
  const task = (await inventory(store, card)).find(item => item.id === id); if (!task) throw new Error('task not found');
  if (after && (!/^\d+$/.test(after) || before)) throw new Error('invalid after');
  if (before && !/^\d+$/.test(before)) throw new Error('invalid before');
  if (task.kind === 'shell' && task.outputText !== undefined) {
    const start = Math.min(Number(after || 0), task.outputText.length), chunk = task.outputText.slice(start);
    return { taskId: id, source: 'taskFile', chunk, truncatedRuns: task.truncatedRuns, header: task.header || undefined, after: String(task.outputText.length), before: null, hasMore: false, eof: task.status !== 'running', truncated: false, status: task.status, observedAt: new Date().toISOString() };
  }
  const eligible = task.updates.filter(item => before ? item.seq < Number(before) : after ? item.seq > Number(after) : true);
  const updates = after ? eligible.slice(0, limitEvents) : eligible.slice(-limitEvents);
  const source = task.kind === 'agent' ? 'childRollout' : task.kind === 'lane' ? 'laneRollout' : 'taskFile';
  const oldest = updates[0]?.seq, last = updates.at(-1)?.seq || Number(after || 0), hasMore = !!oldest && task.updates.some(item => item.seq < oldest);
  return { taskId: id, source, ...(source === 'taskFile' ? { chunk: updates.map(item => item.text).join('\n'), truncatedRuns: task.truncatedRuns } : { events: updates.map(item => ({ id: `task-${id}-${item.seq}`, k: 'text', md: item.text, at: task.startedAt })) }), header: task.header || undefined, result: task.status === 'running' || task.kind === 'shell' && !!task.outputPath ? undefined : task.result || undefined, after: String(last), before: hasMore ? String(oldest) : null, hasMore, eof: task.status !== 'running', truncated: false, status: task.status, observedAt: new Date().toISOString() };
}
