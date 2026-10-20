import { constants } from 'node:fs';
import { open, lstat, realpath, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { getuid } from 'node:process';
import type { BoardService } from './cards.js';
import type { Config } from './config.js';
import { conversationFiles } from './links.js';
import { guardedKey, guardedKeys, paneScreen, paneStep, tmux, type PaneIo } from './tmux.js';
import { claudeRegistry, claudeRegistryStartedAt } from './agents.js';
import { normalizeClaude, claudeTaskNotice, clip, redact } from '../../shared/transcript.mjs';
import { parseClaudeScreen, type ClaudeScreen, type PermissionMode } from './claude-screen.js';

export { parseClaudeScreen } from './claude-screen.js';

const MAX_ROW = 20 * 1024 * 1024;
const MAX_DETAIL = 64 * 1024;
/** Bytes of a transcript read when it is first indexed; later passes read only what was appended. */
const TAIL = 8 * 1024 * 1024;
const STEP = 4 * 1024 * 1024;
/** Tool calls and results whose byte offsets are kept for expand. */
const INDEXED = 20000;
/** Finished tasks per page; running tasks are always listed. */
export const TASK_PAGE = 50;
/** A task output line longer than this is redacted as far as this and the rest of it is skipped. */
const LONG_LINE = 1024 * 1024;
type Row = Record<string, any>;
type Bound = { sessionId: string; path: string; home: string; pid?: number; paneId?: string };
type Spot = { offset: number; length: number };
const clean = (value: unknown, limit = MAX_DETAIL) => clip(String(value ?? ''), limit, limit);
const validId = (value: string) => /^[A-Za-z0-9_-]{1,100}$/.test(value);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const DIALOGS = ['menu', 'permission', 'question', 'planApproval'];
/** The only screens a message may be typed into: the input box idle, or while a turn runs (the CLI queues it). */
const SENDABLE = ['composer', 'running'];
/** How long a typed /model may take to open its picker, and how long a picker that did not open in time is still
 * watched so it can be closed when it opens late. */
const PICKER_OPEN_MS = 6000;
const PICKER_LATE_MS = 4000;
/** How long a Shift+Tab may take to redraw the footer (a real 2.1.303 session redraws in well under a second). */
const MODE_REDRAW_MS = 4000;
/** How long the screen above an idle input box must hold still before a control opens a picker or presses Shift+Tab. */
const STILL_MS = 300;
/** How long a pasted text may take to show in the input box before Enter. */
const PASTE_SHOW_MS = 1500;
// The CLI shows a long paste, an image path or a truncated paste as one of these tokens instead of the text.
const PASTE_TOKEN = /\[(?:Pasted text #\d+(?: \+\d+ lines)?|Image #\d+|\.\.\.Truncated text #\d+ \+\d+ lines\.\.\.)\]/;

/** The pane's screen. A composer while the session's own registry (validated: pid, process start, pane) says busy is
 * a running turn whose status line Claude hides while text streams (claude-screen.ts). */
async function readScreen(config: Config, pane: string, source?: { home: string; pid?: number } | null) {
  const [text, state] = await Promise.all([paneScreen(config, pane), source?.pid ? claudeRegistry(source.home, source.pid, { id: pane }) : null]);
  return parseClaudeScreen(text, { busy: state === 'busy' });
}

/** Run right before the Enter that submits a pasted text: the screen must still be one that takes a message and show
 * what was pasted at the end of the input box. A dialog that opened meanwhile gets no key at all (any key would answer
 * it); a box that shows something else is cleared with the CLI's own Ctrl+U (delete to line start, then the newline)
 * when it was empty before the paste. Either way the Enter is not pressed. */
async function confirmTyped(config: Config, pane: string, source: { home: string; pid?: number } | null | undefined, text: string, prior: string, kinds = SENDABLE) {
  const squash = (value: string) => value.replace(/\s+/g, '');
  const landed = (screen: ClaudeScreen) => !!screen.draft && (PASTE_TOKEN.test(screen.draft) || squash(screen.draft).endsWith(squash(text)));
  const deadline = Date.now() + PASTE_SHOW_MS;
  let screen = await readScreen(config, pane, source);
  while (kinds.includes(screen.screen.kind) && !landed(screen) && Date.now() < deadline) { await wait(50); screen = await readScreen(config, pane, source); }
  if (!kinds.includes(screen.screen.kind)) throw new Error('screen blocked');
  if (landed(screen)) return;
  if (prior === '') {
    for (let i = 0; i < 2 * (screen.draft || '').split('\n').length + 4 && screen.draft && kinds.includes(screen.screen.kind); i++) {
      await tmux(config, ['send-keys', '-t', pane, 'C-u']);
      await wait(60);
      screen = await readScreen(config, pane, source);
    }
  }
  throw new Error('screen blocked');
}

async function startedWithBypass(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(256 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    for (const line of buffer.subarray(0, bytesRead).toString('utf8').split('\n')) {
      let row: Row; try { row = JSON.parse(line); } catch { continue; }
      if (row.type === 'permission-mode') return row.permissionMode === 'bypassPermissions';
    }
    return false;
  } finally { await handle.close(); }
}

async function bound(board: BoardService, id: string): Promise<Bound> {
  const card = board.card(id);
  if (!card) throw new Error('card not found');
  if (!card.conversation || card.agent !== 'claude') throw new Error('conversation unavailable');
  const source = board.conversationSource(id);
  if (!source) throw new Error('conversation unavailable');
  const files = await conversationFiles(board.config, source.home, source.pid, source.id);
  const file = files.at(-1);
  if (!file) throw new Error('conversation unavailable');
  return { sessionId: file.id, path: file.path, home: source.home, pid: source.pid, paneId: board.pane(id)?.id };
}
async function safeFile(path: string, root: string) {
  if (!path.startsWith(root + '/')) return null;
  const parts = path.split('/').filter(Boolean);
  let cursor = '';
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    for (const part of parts) { cursor += '/' + part; if ((await lstat(cursor)).isSymbolicLink()) return null; }
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!(await handle.stat()).isFile() || await realpath(`/proc/self/fd/${handle.fd}`) !== path) { await handle.close(); return null; }
    return handle;
  } catch { await handle?.close(); return null; }
}
function taskRoot(file: Bound) { return join('/tmp', `claude-${getuid?.() ?? 0}`, basename(dirname(file.path)), file.sessionId, 'tasks'); }
function childRoot(file: Bound) { return join(dirname(file.path), file.sessionId, 'subagents'); }
function taskIdFrom(raw: unknown) { return typeof raw === 'string' && validId(raw) ? raw : null; }
function toolsIn(row: Row): { part: Row; eventId: string | null }[] {
  const parts = (row.message?.content || []).filter((part: Row) => part?.type === 'tool_use');
  if (!parts.length) return [];
  const events = normalizeClaude([row]).events.filter(item => ['tool', 'edit', 'agent', 'question'].includes(item.k));
  return parts.map((part: Row, index: number) => ({ part, eventId: events[index]?.id || null }));
}
const remember = <K, V>(map: Map<K, V>, key: K, value: V) => { map.delete(key); map.set(key, value); if (map.size > INDEXED) map.delete(map.keys().next().value as K); };

type Task = { id: string; kind: 'shell' | 'monitor' | 'agent'; toolEventId: string | null; label: string; status: 'running' | 'done' | 'failed' | 'stopped' | 'unknown'; startedAt: string | null; elapsedMs: number | null; outputBytes: number | null; childId: string | null; outputFile?: string };
type Entry = { mtimeMs: number; size: number };

/**
 * What the parity routes need from one transcript, kept up to date by reading only the bytes appended since the last
 * pass (the first pass reads the last 8 MiB): actual model, effort, queued count, the background tasks and the byte
 * offsets of tool calls and results. Task directories are listed again only when their mtime changes, and each new
 * file is checked once.
 */
class TranscriptIndex {
  dev = -1; ino = -1; start = 0; offset = 0;
  model: string | null = null; effort: string | null = null; queue = 0;
  tasks = new Map<string, Task>();
  calls = new Map<string, { id: string; eventId: string }>();
  stops = new Map<string, string>();
  events = new Map<string, Spot>();
  results = new Map<string, Spot>();
  dirs = new Map<string, { mtimeMs: number; entries: Map<string, Entry> }>();
  private busy: Promise<void> | null = null;
  constructor(readonly path: string) {}

  update() { if (!this.busy) this.busy = this.read().finally(() => { this.busy = null; }); return this.busy; }

  private reset(dev: number, ino: number, size: number) {
    Object.assign(this, { dev, ino, start: Math.max(0, size - TAIL), model: null, effort: null, queue: 0 });
    this.offset = this.start;
    this.tasks.clear(); this.calls.clear(); this.stops.clear(); this.events.clear(); this.results.clear();
  }

  private async read() {
    const handle = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error('invalid transcript');
      if (info.dev !== this.dev || info.ino !== this.ino || info.size < this.offset) {
        this.reset(info.dev, info.ino, info.size);
        if (this.start > 0) {
          // start at the first whole record of the tail
          const probe = Buffer.alloc(Math.min(STEP, info.size - this.start));
          const { bytesRead } = await handle.read(probe, 0, probe.length, this.start);
          const nl = probe.subarray(0, bytesRead).indexOf(10);
          this.offset = nl < 0 ? info.size : this.start + nl + 1;
        }
      }
      while (this.offset < info.size) {
        const length = Math.min(STEP, info.size - this.offset);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, this.offset);
        let pos = 0;
        for (let nl = buffer.indexOf(10, 0); nl >= 0 && nl < bytesRead; nl = buffer.indexOf(10, pos)) {
          this.line(buffer.subarray(pos, nl), this.offset + pos);
          pos = nl + 1;
        }
        if (pos === 0) {
          // one record longer than a read: find its end, parse it when it is not oversized
          const end = await lineEnd(handle, this.offset + bytesRead, info.size);
          if (end < 0) break; // still being written
          if (end - this.offset <= MAX_ROW) {
            const whole = Buffer.alloc(end - this.offset);
            await handle.read(whole, 0, whole.length, this.offset);
            this.line(whole, this.offset);
          }
          this.offset = end + 1;
          continue;
        }
        this.offset += pos;
        if (bytesRead < length) break;
      }
    } finally { await handle.close(); }
  }

  private line(bytes: Buffer, offset: number) {
    if (!bytes.length) return;
    let row: Row; try { row = JSON.parse(bytes.toString('utf8')); } catch { return; }
    if (!row || typeof row !== 'object') return;
    const spot = { offset, length: bytes.length };
    if (typeof row.effort === 'string') this.effort = row.effort;
    if (row.type === 'queue-operation') this.queue = row.operation === 'enqueue' ? this.queue + 1 : row.operation === 'dequeue' || row.operation === 'remove' ? Math.max(0, this.queue - 1) : this.queue;
    if (row.type === 'assistant') {
      const model = row.message?.model;
      if (typeof model === 'string' && model !== '<synthetic>') this.model = model;
      for (const { part, eventId } of toolsIn(row)) {
        if (!eventId) continue;
        remember(this.events, eventId, spot);
        if (part.name === 'TaskStop' || part.name === 'KillShell') {
          const target = taskIdFrom(part.input?.task_id || part.input?.shell_id);
          const stopId = taskIdFrom(part.id);
          if (target && stopId) remember(this.stops, stopId, target);
          continue;
        }
        if (!['Bash', 'Monitor', 'Agent', 'Task'].includes(part.name)) continue;
        const id = taskIdFrom(part.id); if (!id) continue;
        remember(this.calls, id, { id, eventId });
        // a Monitor always runs in the background (its input has no run_in_background flag)
        if (part.name === 'Agent' || part.name === 'Task' || part.name === 'Monitor' || part.input?.run_in_background) this.tasks.set(id, { id, kind: part.name === 'Agent' || part.name === 'Task' ? 'agent' : part.name === 'Monitor' ? 'monitor' : 'shell', toolEventId: eventId, label: clean(part.input?.description || part.name, 140), status: 'running', startedAt: row.timestamp || null, elapsedMs: null, outputBytes: null, childId: null });
      }
    }
    if (row.type === 'user') for (const part of Array.isArray(row.message?.content) ? row.message.content : []) if (part?.type === 'tool_result') {
      if (typeof part.tool_use_id === 'string') remember(this.results, part.tool_use_id, spot);
      const stopped = this.stops.get(part.tool_use_id);
      if (stopped && !part.is_error) {
        const target = this.tasks.get(stopped);
        if (target) target.status = 'stopped';
      }
      const call = this.calls.get(part.tool_use_id); if (!call) continue;
      const result = row.toolUseResult || {};
      const bg = taskIdFrom(result.backgroundTaskId || result.agentId || result.taskId); // Monitor results carry taskId
      let task = this.tasks.get(call.id);
      if (bg && !task) { task = { id: bg, kind: 'shell', toolEventId: call.eventId, label: 'Bash', status: 'running', startedAt: row.timestamp || null, elapsedMs: null, outputBytes: null, childId: null }; this.tasks.set(bg, task); }
      if (bg && task) { this.tasks.delete(call.id); task.id = bg; task.childId = task.kind === 'agent' ? bg : null; this.tasks.set(bg, task); }
      const item = bg ? this.tasks.get(bg) : task;
      if (item && typeof result.outputFile === 'string') item.outputFile = result.outputFile;
      if (item && (part.is_error || result.status === 'completed' || result.status === 'failed' || result.status === 'killed')) item.status = part.is_error || result.status === 'failed' ? 'failed' : result.status === 'killed' ? 'stopped' : 'done';
    }
    const notice = claudeTaskNotice(row);
    if (notice) {
      const item = this.tasks.get(notice.id || '') || [...this.tasks.values()].find(task => task.toolEventId === this.calls.get(notice.tool || '')?.eventId);
      if (item) item.status = notice.status === 'completed' ? 'done' : notice.status === 'failed' ? 'failed' : notice.status === 'killed' || notice.status === 'stopped' ? 'stopped' : item.status;
    }
  }

  /** The files of one task directory, listed again only when the directory changed. */
  async entries(root: string): Promise<Map<string, Entry>> {
    const info = await lstat(root).catch(() => null);
    if (!info?.isDirectory() || info.isSymbolicLink()) { this.dirs.delete(root); return new Map(); }
    const cached = this.dirs.get(root);
    if (cached && cached.mtimeMs === info.mtimeMs) return cached.entries;
    // the directory itself must not sit behind a symlink; its children are then checked with one lstat each
    let cursor = '';
    for (const part of root.split('/').filter(Boolean)) { cursor += '/' + part; if ((await lstat(cursor).catch(() => null))?.isSymbolicLink()) return new Map(); }
    const entries = new Map<string, Entry>();
    for (const name of await readdir(root).catch(() => [] as string[])) {
      const known = cached?.entries.get(name);
      if (known) { entries.set(name, known); continue; }
      const item = await lstat(join(root, name)).catch(() => null);
      if (item?.isFile() && !item.isSymbolicLink()) entries.set(name, { mtimeMs: item.mtimeMs, size: item.size });
    }
    this.dirs.set(root, { mtimeMs: info.mtimeMs, entries });
    return entries;
  }
}

/** Byte offset of the next newline at or after `from`, or -1 when the file ends first. */
async function lineEnd(handle: Awaited<ReturnType<typeof open>>, from: number, size: number, cap = Infinity) {
  const buffer = Buffer.alloc(STEP);
  for (let at = from; at < size && at - from < cap; at += STEP) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(STEP, size - at), at);
    if (!bytesRead) break;
    const nl = buffer.subarray(0, bytesRead).indexOf(10);
    if (nl >= 0) return at + nl;
  }
  return -1;
}
async function readSpot(path: string, spot: Spot): Promise<Row | null> {
  if (spot.length > MAX_ROW) return null;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(spot.length);
    const { bytesRead } = await handle.read(buffer, 0, spot.length, spot.offset);
    try { return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')); } catch { return null; }
  } finally { await handle.close(); }
}
/** The record holding `needle`, searched backwards from `before` over at most `cap` bytes (events older than the index). */
async function findBackwards(path: string, needle: string, before: number, cap = 64 * 1024 * 1024): Promise<Spot | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const size = (await handle.stat()).size;
    const key = Buffer.from(needle);
    const buffer = Buffer.alloc(STEP + key.length);
    for (let end = Math.min(before, size); end > 0 && Math.min(before, size) - end < cap; end -= STEP) {
      const start = Math.max(0, end - STEP);
      const length = Math.min(end - start + key.length, size - start);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      const at = buffer.subarray(0, bytesRead).lastIndexOf(key);
      if (at < 0) continue;
      // the record runs from the newline before the match to the newline after it
      let from = start + at;
      for (let back = from; back > 0 && from - back < MAX_ROW;) {
        const chunk = Math.min(STEP, back);
        const piece = Buffer.alloc(chunk);
        await handle.read(piece, 0, chunk, back - chunk);
        const nl = piece.lastIndexOf(10);
        if (nl >= 0) { from = back - chunk + nl + 1; break; }
        back -= chunk; from = back;
      }
      const stop = await lineEnd(handle, start + at, size, MAX_ROW);
      const finish = stop < 0 ? size : stop;
      return finish - from <= MAX_ROW ? { offset: from, length: finish - from } : null;
    }
    return null;
  } finally { await handle.close(); }
}

const indexes = new Map<string, TranscriptIndex>();
async function indexed(path: string) {
  let index = indexes.get(path);
  if (!index) { index = new TranscriptIndex(path); indexes.set(path, index); if (indexes.size > 16) indexes.delete(indexes.keys().next().value as string); }
  else { indexes.delete(path); indexes.set(path, index); }
  await index.update();
  return index;
}

/** Every task of the session, the transcript's first; finished ones newest first. */
async function inventory(file: Bound) {
  const index = await indexed(file.path);
  const processStart = file.pid && file.paneId ? await claudeRegistryStartedAt(file.home, file.pid, file.paneId) : null;
  const shells = await index.entries(taskRoot(file));
  const agents = await index.entries(childRoot(file));
  const fileOf = (task: Task) => task.kind === 'agent' ? agents.get(`agent-${task.childId || task.id}.jsonl`) : shells.get(`${task.id}.output`) || (task.outputFile && dirname(task.outputFile) === taskRoot(file) ? shells.get(basename(task.outputFile)) : undefined);
  const all: (Task & { recency: number })[] = [];
  for (const task of index.tasks.values()) {
    const entry = fileOf(task);
    const taskStart = Date.parse(task.startedAt || '');
    const live = !!entry && processStart !== null && Number.isFinite(taskStart) && taskStart >= processStart;
    all.push({ ...task, status: task.status === 'running' && !live ? 'unknown' : task.status, outputBytes: entry ? entry.size : null, recency: taskStart || entry?.mtimeMs || 0 });
  }
  for (const [entries, pattern, kind] of [[shells, /^([A-Za-z0-9_-]{1,100})\.output$/, 'shell'], [agents, /^agent-([A-Za-z0-9_-]{1,100})\.jsonl$/, 'agent']] as const) {
    for (const [name, entry] of entries) {
      const id = pattern.exec(name)?.[1];
      if (id && !index.tasks.has(id)) all.push({ id, kind, toolEventId: null, label: kind === 'agent' ? 'Agent' : 'Background shell', status: 'unknown', startedAt: null, elapsedMs: null, outputBytes: entry.size, childId: kind === 'agent' ? id : null, recency: entry.mtimeMs });
    }
  }
  return { index, all };
}
async function taskFile(file: Bound, task: Task) {
  const agent = task.kind === 'agent';
  const root = agent ? childRoot(file) : taskRoot(file);
  const handle = await safeFile(agent ? join(root, `agent-${task.childId || task.id}.jsonl`) : join(root, `${task.id}.output`), root);
  if (handle) return { handle, agent };
  const other = task.outputFile ? await safeFile(task.outputFile, taskRoot(file)) : null;
  return other ? { handle: other, agent: false } : null;
}

function modelLabel(value: string) {
  if (/[A-Z\s]/.test(value)) return value;
  const parts = value.replace(/^claude-/, '').split('-').filter(part => !/^\d{6,}$/.test(part));
  return parts.reduce((out, part, i) => i === 0 ? part[0].toUpperCase() + part.slice(1) : /^\d+$/.test(part) && /^\d+$/.test(parts[i - 1]) ? `${out}.${part}` : `${out} ${part}`, '');
}
const sameModel = (row: string, want: string) => row.trim().toLowerCase() === want.trim().toLowerCase();
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
function pickerEffort(screen: ClaudeScreen) {
  for (const line of screen.dialog?.lines || []) { const m = /^\s*(?:[^\p{L}\p{N}\s]\s+)?(Low|Medium|High|xHigh|Max) effort\b/u.exec(line); if (m) return m[1].toLowerCase(); }
  return null;
}
const isPicker = (screen: ClaudeScreen) => screen.screen.kind === 'menu' && screen.dialog?.title === 'Select model';
const isConfirm = (screen: ClaudeScreen) => screen.screen.kind === 'menu' && /^(?:Switch model|Change effort level)\?$/.test(screen.dialog?.title || '');

export class ConversationParity {
  constructor(private board: BoardService) {}
  private get config(): Config { return this.board.config; }
  private read(pane: string, source: Bound) { return readScreen(this.config, pane, source); }
  /** Reads the pane until `done` holds or `ms` pass; the last reading either way. */
  private async settle(pane: string, source: Bound, done: (screen: ClaudeScreen) => boolean, ms: number) {
    const deadline = Date.now() + ms;
    let screen = await this.read(pane, source);
    while (!done(screen) && Date.now() < deadline) { await wait(40); screen = await this.read(pane, source); }
    return screen;
  }

  async status(id: string) {
    const file = await bound(this.board, id);
    const pane = this.board.pane(id);
    const parsed = pane ? await readScreen(this.config, pane.id, file).catch(() => parseClaudeScreen('')) : parseClaudeScreen('');
    const index = await indexed(file.path);
    // The mode comes from the screen only: the transcript's last permission-mode row can be stale.
    return { cardId: id, sessionId: file.sessionId, agent: 'claude', model: { configured: parsed.model, actual: index.model }, effort: index.effort, context: parsed.context, usage: parsed.usage, permissionMode: parsed.permissionMode, phase: parsed.phase, working: parsed.working, branch: parsed.branch, cwd: pane?.path || null, queuedCount: index.start === 0 ? index.queue : null, screen: parsed.screen, observedAt: new Date().toISOString() };
  }

  /** Running tasks and one page of finished ones (newest first). */
  async tasks(id: string, page = 0) {
    if (!Number.isInteger(page) || page < 0 || page > 10000) throw new Error('invalid page');
    const file = await bound(this.board, id);
    const { all } = await inventory(file);
    const running = all.filter(task => task.status === 'running').sort((a, b) => b.recency - a.recency);
    const finished = all.filter(task => task.status !== 'running').sort((a, b) => b.recency - a.recency);
    const shown = [...(page === 0 ? running : []), ...finished.slice(page * TASK_PAGE, (page + 1) * TASK_PAGE)];
    const now = Date.now();
    for (const task of shown) {
      if (task.status === 'running') {
        // only a running task's output grows: its size is read on every pass, the others come from the listing
        const path = task.kind === 'agent' ? join(childRoot(file), `agent-${task.childId || task.id}.jsonl`) : join(taskRoot(file), `${task.id}.output`);
        const info = await lstat(path).catch(() => null);
        if (info?.isFile() && !info.isSymbolicLink()) task.outputBytes = info.size;
      }
      task.elapsedMs = task.startedAt ? Math.max(0, now - Date.parse(task.startedAt)) : null;
    }
    return { tasks: shown.map(({ outputFile, recency, ...task }) => task), finishedTotal: finished.length, nextPage: (page + 1) * TASK_PAGE < finished.length ? page + 1 : null, observedAt: new Date().toISOString() };
  }

  async task(id: string, taskId: string, after: string | null, requested: number) {
    if (!validId(taskId)) throw new Error('task not found');
    if (!Number.isInteger(requested) || requested < 1 || requested > MAX_DETAIL) throw new Error('invalid limitBytes');
    const file = await bound(this.board, id);
    const task = (await inventory(file)).all.find(item => item.id === taskId);
    if (!task) throw new Error('task not found');
    const opened = await taskFile(file, task);
    if (!opened) throw new Error('task gone');
    const { handle, agent } = opened;
    try {
      const size = (await handle.stat()).size;
      let start = after ? Number(Buffer.from(after, 'base64url').toString()) : Math.max(0, size - requested);
      if (!Number.isSafeInteger(start) || start < 0 || start > size) throw new Error('invalid after');
      const read = async (from: number, length: number) => { const buffer = Buffer.alloc(Math.max(0, length)); const { bytesRead } = await handle.read(buffer, 0, buffer.length, from); return buffer.subarray(0, bytesRead); };
      // the first page of a tail starts at a whole line
      if (!after && start > 0) { const nl = await lineEnd(handle, start - 1, size, LONG_LINE); start = nl < 0 ? size : nl + 1; }
      const bytes = await read(start, Math.min(requested, size - start));
      const status = task.status;
      const base = { taskId, after: '', eof: false, truncated: size > requested && !after, status, observedAt: new Date().toISOString() };
      if (agent) {
        // whole records only; the subagent's steps go as `events`, normalized like the conversation, thinking text left out
        const last = bytes.lastIndexOf(10);
        const records = last < 0 ? [] : bytes.subarray(0, last).toString('utf8').split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
        const end = last < 0 ? start : start + last + 1;
        const events = normalizeClaude(records).events.map(event => { if (event.k !== 'thinking') return event; const { text: _thinking, ...rest } = event; return rest; });
        return { ...base, source: 'childRollout' as const, events, after: Buffer.from(String(end)).toString('base64url'), eof: end >= size };
      }
      // Pages end on a newline, so a secret is never split between two pages (each page is redacted on its own); an
      // unfinished last line waits for its newline while the task runs. One line longer than a page is redacted as a
      // whole up to LONG_LINE and the rest of it is skipped.
      let text: string;
      let end: number;
      const last = bytes.lastIndexOf(10);
      if (last >= 0) { text = bytes.subarray(0, last + 1).toString('utf8'); end = start + last + 1; }
      else if (start + bytes.length >= size && status !== 'running') { text = bytes.toString('utf8'); end = start + bytes.length; }
      else if (bytes.length < requested) { text = ''; end = start; }
      else {
        const nl = await lineEnd(handle, start, size, LONG_LINE);
        // a long line still being written waits until it ends or passes the cap
        if (nl < 0 && status === 'running' && start + LONG_LINE > size) return { ...base, source: 'taskFile' as const, chunk: '', after: Buffer.from(String(start)).toString('base64url'), eof: false };
        const whole = await read(start, (nl < 0 ? Math.min(size, start + LONG_LINE) : nl) - start);
        text = redact(whole.toString('utf8').replace(ANSI, '').replace(/\r/g, '')).slice(0, requested - 2) + '…\n';
        const skip = nl >= 0 ? nl : await lineEnd(handle, start + whole.length, size, 64 * 1024 * 1024);
        end = skip >= 0 ? skip + 1 : Math.min(size, start + whole.length + 64 * 1024 * 1024);
        return { ...base, source: 'taskFile' as const, chunk: text, after: Buffer.from(String(end)).toString('base64url'), eof: end >= size };
      }
      return { ...base, source: 'taskFile' as const, chunk: redact(text.replace(ANSI, '').replace(/\r/g, '')), after: Buffer.from(String(end)).toString('base64url'), eof: end >= size };
    } finally { await handle.close(); }
  }

  async expand(id: string, eventId: string) {
    if (!/^[a-z]+:[A-Za-z0-9_-]+:\d+$/.test(eventId)) throw new Error('event not found');
    const file = await bound(this.board, id);
    const index = await indexed(file.path);
    const uuid = eventId.split(':')[1];
    // the call's record by its indexed offset; an event older than the index is searched backwards, bounded
    const spot = index.events.get(eventId) || await findBackwards(file.path, `"uuid":"${uuid}"`, index.offset);
    const call = spot ? await readSpot(file.path, spot) : null;
    if (!call || call.uuid !== uuid) throw new Error('event not found');
    const event = normalizeClaude([call]).events.find((item: { id: string }) => item.id === eventId);
    if (!event) throw new Error('event not found');
    const part = toolsIn(call).find(item => item.eventId === eventId)?.part;
    const toolId = typeof part?.id === 'string' ? part.id : null;
    let result: Row | null = null;
    if (toolId) {
      const at = index.results.get(toolId) || (spot!.offset < index.start ? await findBackwards(file.path, `"tool_use_id":"${toolId}"`, Math.min(index.start + MAX_ROW, index.offset)) : null);
      result = at ? await readSpot(file.path, at) : null;
      if (!result?.message?.content?.some?.((item: Row) => item?.tool_use_id === toolId)) result = null;
    }
    const resultPart = result?.message?.content?.find?.((item: Row) => item?.tool_use_id === toolId);
    const rawOutput = typeof resultPart?.content === 'string' ? resultPart.content : Array.isArray(resultPart?.content) ? resultPart.content.filter((item: Row) => item.type === 'text').map((item: Row) => item.text).join('\n') : '';
    const structuredOutput = [result?.toolUseResult?.stdout, result?.toolUseResult?.stderr].filter(Boolean).join('\n');
    const output = structuredOutput || rawOutput;
    const command = part?.input?.command;
    const patch = result?.toolUseResult?.structuredPatch;
    const rawDiff = event.k !== 'edit' ? '' : Array.isArray(patch) ? patch.flatMap((hunk: Row) => hunk.lines || []).join('\n') : part?.name === 'Edit' ? `-${part.input?.old_string || ''}\n+${part.input?.new_string || ''}` : part?.name === 'Write' && result?.toolUseResult?.type === 'create' ? String(part.input?.content || '').split('\n').map((line: string) => `+${line}`).join('\n') : '';
    return { id: eventId, kind: event.k, ...(command ? { command: clean(command) } : {}), ...(output ? { output: clean(output) } : {}), ...(rawDiff ? { diff: clean(rawDiff) } : {}), truncated: String(command || '').length > MAX_DETAIL || output.length > MAX_DETAIL || rawDiff.length > MAX_DETAIL, sourceAt: event.at || null };
  }

  async control(id: string, input: Row) {
    const file = await bound(this.board, id);
    const pane = this.board.pane(id);
    if (!pane || input.expectedSessionId !== file.sessionId) throw new Error('stale session');
    const before = await this.read(pane.id, file);
    if (input.expectedScreenNonce !== before.screen.nonce) throw new Error('stale screen');
    const identity = async () => {
      const actualSession = (await tmux(this.config, ['display-message', '-p', '-t', pane.id, '#{session_id}'])).trim();
      if (actualSession !== pane.sessionId || (await bound(this.board, id)).sessionId !== input.expectedSessionId) throw new Error('stale session');
    };
    // Rechecked inside the pane's input queue, right before the keys: same session, same screen, the expected kind.
    // `still`: a composer must also hold still for STILL_MS above its box. While Claude streams an answer it hides the
    // status line, and in bypass mode nothing else on screen says a turn runs; a session without a valid registry
    // entry would read as an idle composer there, and /model would open its picker over the running turn.
    const guard = (kinds: string[], nonce = input.expectedScreenNonce, extra?: (screen: ClaudeScreen) => boolean, still = false) => async () => {
      await identity();
      const current = await this.read(pane.id, file);
      if (current.screen.nonce !== nonce) throw new Error('stale screen');
      if (!kinds.includes(current.screen.kind) || (extra && !extra(current))) throw new Error('screen blocked');
      if (still) {
        await wait(STILL_MS);
        const again = await this.read(pane.id, file);
        if (again.screen.nonce !== nonce || again.bodyHash !== current.bodyHash) throw new Error('screen blocked');
      }
    };
    const accepted = (observed: Partial<{ permissionMode: string | null }> = {}) => ({ accepted: true, observed: { model: before.model, effort: null as string | null, permissionMode: before.permissionMode, screenKind: before.screen.kind, ...observed }, pending: true });
    const op = input.op;
    const move = (from: number, to: number) => Array<string>(Math.abs(to - from)).fill(to > from ? 'Down' : 'Up');
    // an open dialog takes only its own answer (any other op, known or not, is refused like a blocked screen)
    if (DIALOGS.includes(before.screen.kind) && op !== 'answer' && op !== 'permission') throw new Error('screen blocked');
    if (op === 'answer' || op === 'permission') {
      const want = op === 'answer' ? 'question' : 'permission';
      if (before.screen.kind !== want || !before.dialog) throw new Error('screen blocked');
      // The web sends the 0-based option index as a string ("2"); an integer is accepted too.
      const option = typeof input.value === 'string' && /^\d{1,2}$/.test(input.value) ? Number(input.value) : input.value;
      if (op === 'answer' && (!Number.isInteger(option) || option < 0 || option > 19)) throw new Error('invalid option');
      if (op === 'permission' && input.value !== 'yes' && input.value !== 'no') throw new Error('invalid value');
      if (op === 'answer' && option >= before.dialog.options.length) throw new Error('invalid option');
      const selected = Math.max(0, before.dialog.selected);
      // yes = the dialog's first option ("1. Yes"), no = the dialog's own "Esc to cancel"
      const keys = op === 'answer' ? [...move(selected, option), 'Enter'] : input.value === 'yes' ? [...move(selected, 0), 'Enter'] : ['Escape'];
      await guardedKeys(this.config, pane.id, keys, guard([want]));
      return accepted();
    }
    if (op === 'interrupt') {
      if (before.screen.kind !== 'running') throw new Error('screen blocked');
      await guardedKey(this.config, pane.id, 'Escape', guard(['running']));
      return accepted();
    }
    if (op === 'model' || op === 'effort') {
      if (typeof input.value !== 'string' || !/^[\w .()-]{1,64}$/.test(input.value)) throw new Error('invalid value');
      if (op === 'effort' && !EFFORTS.includes(input.value)) throw new Error('invalid effort');
      // `/model <name>` and `/effort <level>` save the choice as the default for every new session of that Claude
      // home. The picker's `s` keeps it to this session: open /model, move to the model row or the effort level, `s`.
      if (before.screen.kind !== 'composer' || before.draft !== '') throw new Error('screen blocked');
      const value = input.value;
      await paneStep(this.config, pane.id, guard(['composer'], input.expectedScreenNonce, screen => screen.draft === '', true), io => this.pick(pane.id, file, io, op === 'model' ? { model: modelLabel(value) } : { effort: value }));
      return accepted();
    }
    if (op === 'permissionMode') {
      const order: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
      if (!order.includes(input.value)) throw new Error('invalid mode');
      if (before.screen.kind !== 'composer' || !before.permissionMode) throw new Error('screen blocked');
      if (input.value === 'bypassPermissions' && !(await startedWithBypass(file.path))) throw new Error('screen blocked');
      // One Shift+Tab at a time, each one guarded; then wait for the footer to show another mode and read it again.
      let seen: PermissionMode = before.permissionMode;
      let nonce = before.screen.nonce;
      const visited = new Set<PermissionMode>([seen]);
      while (seen !== input.value) {
        const from = seen;
        await paneStep(this.config, pane.id, guard(['composer'], nonce, screen => screen.permissionMode === from, true), io => io.press('BTab'));
        // a slow redraw is waited for (bounded); no second press goes before this one shows
        const after = await this.settle(pane.id, file, screen => screen.screen.kind !== 'composer' || (!!screen.permissionMode && screen.permissionMode !== from), MODE_REDRAW_MS);
        if (after.screen.kind !== 'composer' || !after.permissionMode || after.permissionMode === from) throw new Error('screen blocked');
        seen = after.permissionMode; nonce = after.screen.nonce;
        if (seen !== input.value && visited.has(seen)) throw new Error('screen blocked');
        visited.add(seen);
      }
      return accepted({ permissionMode: seen });
    }
    throw new Error('invalid op');
  }

  /** Inside one pane step: open the /model picker, select the model row and the effort level, keep them to this session.
   * Whatever fails after /model was submitted, the picker (or its confirmation) is closed again, also when it opens
   * only after this step stopped waiting for it. */
  private async pick(pane: string, source: Bound, io: PaneIo, want: { model?: string; effort?: string }) {
    let submitted = false;
    let opened = false;
    try {
      await io.type('/model', () => confirmTyped(this.config, pane, source, '/model', '', ['composer']));
      submitted = true;
      let screen = await this.settle(pane, source, isPicker, PICKER_OPEN_MS);
      if (!isPicker(screen)) throw new Error('screen blocked');
      opened = true;
      if (want.model) {
        for (let step = 0; ; step++) {
          const options = screen.dialog!.options;
          const target = options.findIndex(option => sameModel(option.label, want.model!));
          const selected = screen.dialog!.selected;
          if (target >= 0 && target === selected) break;
          // a row below the visible list comes into view while moving down; give up after the list's length
          if (step > 30 || target < 0 && !/\+\d+ models?/.test(screen.dialog!.lines.join('\n')) && selected === options.length - 1) throw new Error('model not offered');
          await io.press(target >= 0 && target < selected ? 'Up' : 'Down');
          const prev = JSON.stringify(screen.dialog!.lines);
          screen = await this.settle(pane, source, next => !isPicker(next) || JSON.stringify(next.dialog!.lines) !== prev, 1000);
          if (!isPicker(screen)) throw new Error('screen blocked');
        }
      }
      if (want.effort) {
        for (let step = 0; pickerEffort(screen) !== want.effort; step++) {
          const now = pickerEffort(screen);
          if (!now || step > EFFORTS.length) throw new Error('screen blocked');
          await io.press(EFFORTS.indexOf(want.effort) > EFFORTS.indexOf(now) ? 'Right' : 'Left');
          screen = await this.settle(pane, source, next => !isPicker(next) || pickerEffort(next) !== now, 1000);
          if (!isPicker(screen) || pickerEffort(screen) === now) throw new Error('screen blocked');
        }
      }
      await io.press('s');
      const done = (next: ClaudeScreen) => next.screen.kind === 'composer' || next.screen.kind === 'running';
      let closed = await this.settle(pane, source, next => done(next) || isConfirm(next), 3000);
      // with history, Claude asks first ("Switch model?" / "Change effort level?", 1. Yes, switch to …)
      if (isConfirm(closed) && closed.dialog!.selected === 0 && /^Yes\b/.test(closed.dialog!.options[0]?.label || '')) {
        await io.press('Enter');
        closed = await this.settle(pane, source, done, 3000);
      }
      if (!done(closed)) throw new Error('screen blocked');
    } catch (error) {
      if (submitted) await this.closePicker(pane, source, io, opened);
      throw error;
    }
  }

  /** Leave the pane as it was: close the picker this step opened (a confirmation goes back to the picker first). One
   * that has not opened yet is watched for PICKER_LATE_MS and closed when it shows. */
  private async closePicker(pane: string, source: Bound, io: PaneIo, opened: boolean) {
    const open = (next: ClaudeScreen) => isPicker(next) || isConfirm(next);
    if (!opened && !open(await this.settle(pane, source, open, PICKER_LATE_MS))) return;
    for (let i = 0; i < 3; i++) {
      if (!open(await this.read(pane, source))) return;
      await io.press('Escape');
      await this.settle(pane, source, next => !open(next), 1000);
    }
  }
}

/** /send for a conversation client: text and Enter go only into the input box, idle or while a turn runs (the CLI
 * queues it); any other screen (a dialog, a menu, an unknown selector) is refused with 409. Checked before the paste
 * and again right before the Enter (confirmTyped). */
export function sendGuard(config: Config, pane: string, input: Row, text: string, source?: { home: string; pid?: number } | null) {
  if (input.requireComposer !== true && typeof input.expectedScreenNonce !== 'string') return null;
  let prior = '';
  return {
    before: async () => {
      const screen = await readScreen(config, pane, source);
      if (typeof input.expectedScreenNonce === 'string' && screen.screen.nonce !== input.expectedScreenNonce) throw new Error('stale screen');
      if (!SENDABLE.includes(screen.screen.kind)) throw new Error('screen blocked');
      prior = screen.draft ?? '';
    },
    beforeEnter: () => confirmTyped(config, pane, source, text, prior),
  };
}
