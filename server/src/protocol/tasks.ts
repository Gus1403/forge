import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from '../store.js';
import { protocolDir, protocolLaunchKind, protocolRequest } from './client.js';
import { processes } from '../agents.js';

type Event = { seq: number; at?: string; type: string; phase?: string; item?: Record<string, any>; parentToolUseId?: string; taskId?: string; status?: string; text?: string; result?: Record<string, any>; content?: any[]; threadId?: string };
type Task = { id: string; kind: 'shell' | 'monitor' | 'agent' | 'lane'; toolEventId: string | null; label: string; status: 'running' | 'done' | 'failed' | 'stopped' | 'ended'; startedAt: string | null; endedAt: string | null; durationMs: number | null; elapsedMs: number | null; outputBytes: number | null; childId: string | null; header: string; result: string; updates: { seq: number; text: string }[]; childThreads: string[]; truncatedRuns: number; startedSeq: number };
const valid = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const title = (item: Record<string, any>) => [item.input?.description, item.description, item.input?.command, item.input?.prompt, item.prompt, item.input?.name, item.agent_name].find(value => typeof value === 'string' && value.trim())?.replace(/\s+/g, ' ').trim().slice(0, 60) || '';
const cache = new Map<string, { stamp: string; events: Event[] }>();
async function journal(store: Store, card: string): Promise<Event[]> {
  const dir = protocolDir(store, card), files = ['events.jsonl.1', 'events.jsonl'].map(name => join(dir, name));
  const info = await Promise.all(files.map(path => stat(path).catch(() => null)));
  const stamp = info.map(value => value ? `${value.ino}:${value.size}:${value.mtimeMs}` : '-').join('|');
  const prior = cache.get(dir);
  if (prior?.stamp === stamp) return prior.events;
  const events: Event[] = [];
  for (const file of files) for (const line of (await readFile(file, 'utf8').catch(() => '')).split('\n')) if (line) {
    try { const event = JSON.parse(line); if (Number.isSafeInteger(event.seq)) events.push(event); } catch { /* interrupted last write */ }
  }
  events.sort((a, b) => a.seq - b.seq);
  cache.set(dir, { stamp, events });
  return events;
}
async function inventory(store: Store, card: string) {
  const events = await journal(store, card), kind = await protocolLaunchKind(store, card), tasks = new Map<string, Task>(), aliases = new Map<string, string>();
  let lastTurnEndSeq = 0;
  const find = (id: unknown) => valid(id) ? tasks.get(aliases.get(id) || id) : undefined;
  for (const event of events) {
    if (event.type === 'turn-end') lastTurnEndSeq = event.seq;
    if (event.type === 'item' && (event.phase === 'start' || event.phase === 'detail') && event.item && valid(event.item.id)) {
      const item = event.item, name = String(item.name || item.type || '');
      const isAgent = /^(Agent|Task)$/i.test(name) || /collab|sub.?agent/i.test(name);
      const isShell = /^(Bash|Shell)$/i.test(name) && !!item.input?.run_in_background;
      const isMonitor = /^Monitor$/i.test(name);
      if (!isAgent && !isShell && !isMonitor) continue;
      const childThreads = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.filter(valid) : [];
      const label = title(item); if (!label) continue;
      const prior = event.phase === 'detail' ? tasks.get(item.id) : undefined;
      tasks.set(item.id, { id: item.id, kind: isAgent ? kind === 'codex' ? 'lane' : 'agent' : isMonitor ? 'monitor' : 'shell', toolEventId: item.id, label, status: prior?.status || 'running', startedAt: prior?.startedAt || event.at || null, endedAt: prior?.endedAt || null, durationMs: null, elapsedMs: null, outputBytes: null, childId: prior?.childId || childThreads[0] || null, header: String(item.input?.prompt || item.prompt || item.input?.command || ''), result: prior?.result || '', updates: prior?.updates || [], childThreads: prior?.childThreads.length ? prior.childThreads : childThreads, truncatedRuns: event.phase === 'start' ? (tasks.get(item.id)?.truncatedRuns || 0) + (tasks.has(item.id) ? 1 : 0) : prior?.truncatedRuns || 0, startedSeq: prior?.startedSeq || event.seq });
      continue;
    }
    if (event.type === 'task-result') {
      const task = find(event.parentToolUseId || event.content?.find(part => part?.tool_use_id)?.tool_use_id);
      if (!task) continue;
      const result = event.result || {}, text = event.content?.map(part => typeof part.content === 'string' ? part.content : '').filter(Boolean).join('\n') || '';
      const nativeId = result.backgroundTaskId || result.agentId || result.taskId || /Command running in background with ID: ([A-Za-z0-9_-]+)/.exec(text)?.[1];
      if (valid(nativeId) && nativeId !== task.id) { aliases.set(nativeId, task.id); task.childId = task.kind === 'agent' ? nativeId : null; }
      if (result.status === 'completed' || result.status === 'failed' || result.status === 'killed') { task.status = result.status === 'completed' ? 'done' : result.status === 'killed' ? 'stopped' : 'failed'; task.endedAt = event.at || null; }
      if (event.content?.some(part => part?.is_error)) { task.status = 'failed'; task.endedAt = event.at || null; }
      if (text) task.updates.push({ seq: event.seq, text });
      continue;
    }
    if (event.type === 'task-notification') {
      const task = find(event.taskId); if (!task) continue;
      task.status = event.status === 'completed' ? 'done' : event.status === 'failed' ? 'failed' : event.status === 'killed' || event.status === 'stopped' ? 'stopped' : task.status;
      if (task.status !== 'running') task.endedAt = event.at || null;
      task.result = String(event.text || ''); if (task.result) task.updates.push({ seq: event.seq, text: task.result });
      continue;
    }
    if (event.type === 'task-child') {
      const task = find(event.parentToolUseId); if (!task) continue;
      const text = event.content?.filter(part => part?.type === 'text').map(part => String(part.text || '')).join('\n');
      if (text) task.updates.push({ seq: event.seq, text });
      continue;
    }
    if (event.type === 'item' && event.phase === 'end') {
      const task = find(event.item?.id); if (!task || kind === 'claude') continue;
      task.status = event.item?.status === 'failed' || event.item?.error ? 'failed' : 'done'; task.endedAt = event.at || null;
      task.result = String(event.item?.result || event.item?.summary || '');
      if (task.result) task.updates.push({ seq: event.seq, text: task.result });
      continue;
    }
    if (event.type === 'item' && event.threadId) for (const task of tasks.values()) if (task.childThreads.includes(event.threadId) && event.item) {
      task.updates.push({ seq: event.seq, text: String(event.item.text || event.item.name || event.item.type || '') });
    }
  }
  // A journal is historical. A Codex tool item still open in the current turn can be verified against its live
  // worker and native process. Claude background shells and agents lack a task-specific PID on this transport.
  const live = await protocolRequest(store, card, { cmd: 'status' }, 500).catch(() => null);
  const nativeAlive = live?.state === 'busy' && live?.agentPid > 0 && (await processes([live.agentPid])).some(proc => proc.pid === live.agentPid);
  for (const task of tasks.values()) if (task.status === 'running' && !(task.kind === 'lane' && nativeAlive && task.startedSeq > lastTurnEndSeq)) task.status = 'ended';
  for (const task of tasks.values()) task.durationMs = task.startedAt && task.endedAt ? Math.max(0, Date.parse(task.endedAt) - Date.parse(task.startedAt)) : null;
  return [...tasks.values()];
}
export async function protocolTasks(store: Store, card: string, page = 0) {
  if (!Number.isInteger(page) || page < 0 || page > 10000) throw new Error('invalid page');
  const all = await inventory(store, card), running = all.filter(task => task.status === 'running').reverse(), finished = all.filter(task => task.status !== 'running').reverse();
  const shown = [...(page === 0 ? running : []), ...finished.slice(page * 50, (page + 1) * 50)];
  const now = Date.now();
  return { tasks: shown.map(({ header, result, updates, childThreads, truncatedRuns, startedSeq, ...task }) => ({ ...task, elapsedMs: task.status === 'running' && task.startedAt ? Math.max(0, now - Date.parse(task.startedAt)) : task.durationMs })), running: running.length, finishedTotal: finished.length, nextPage: (page + 1) * 50 < finished.length ? page + 1 : null, observedAt: new Date().toISOString() };
}
export async function protocolTask(store: Store, card: string, id: string, after: string | null, before: string | null, limitEvents = 60) {
  if (!valid(id)) throw new Error('task not found');
  if (!Number.isInteger(limitEvents) || limitEvents < 1 || limitEvents > 200) throw new Error('invalid limitEvents');
  const task = (await inventory(store, card)).find(item => item.id === id); if (!task) throw new Error('task not found');
  if (after && (!/^\d+$/.test(after) || before)) throw new Error('invalid after');
  if (before && !/^\d+$/.test(before)) throw new Error('invalid before');
  const eligible = task.updates.filter(item => before ? item.seq < Number(before) : after ? item.seq > Number(after) : true);
  const updates = after ? eligible.slice(0, limitEvents) : eligible.slice(-limitEvents);
  const source = task.kind === 'agent' ? 'childRollout' : task.kind === 'lane' ? 'laneRollout' : 'taskFile';
  const oldest = updates[0]?.seq, last = updates.at(-1)?.seq || Number(after || 0), hasMore = !!oldest && task.updates.some(item => item.seq < oldest);
  return { taskId: id, source, ...(source === 'taskFile' ? { chunk: updates.map(item => item.text).join('\n'), truncatedRuns: task.truncatedRuns } : { events: updates.map(item => ({ id: `task-${id}-${item.seq}`, k: 'text', md: item.text, at: task.startedAt })) }), header: task.header || undefined, result: task.status === 'running' ? undefined : task.result || undefined, after: String(last), before: hasMore ? String(oldest) : null, hasMore, eof: task.status !== 'running', truncated: false, status: task.status, observedAt: new Date().toISOString() };
}
