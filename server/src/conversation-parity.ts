import { constants } from 'node:fs';
import { open, lstat, realpath, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { getuid } from 'node:process';
import type { BoardService } from './cards.js';
import { conversationFiles } from './links.js';
import { paneText, key, guardedKey, guardedKeys, guardedSend, tmux } from './tmux.js';
import { normalizeClaude, clip } from '../../shared/transcript.mjs';

const MAX_ROW = 20 * 1024 * 1024;
const MAX_DETAIL = 64 * 1024;
type Row = Record<string, any>;
type Bound = { sessionId: string; path: string; home: string; pid?: number };
const clean = (value: unknown, limit = MAX_DETAIL) => clip(String(value ?? ''), limit, limit);
const validId = (value: string) => /^[A-Za-z0-9_-]{1,100}$/.test(value);
const percent = (value: string) => { const n = Number(value); return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null; };
const tokens = (value: string) => { const m = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(value); return m ? Math.round(Number(m[1]) * (m[2].toLowerCase() === 'k' ? 1000 : m[2].toLowerCase() === 'm' ? 1e6 : 1)) : null; };

export function parseClaudeScreen(screen: string) {
  const lines = screen.replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, '').replace(/\u00a0/g, ' ').split('\n');
  const statusIndex = lines.map(line => /\bctx:\s*(?:\?|[\d.]+[kKm]?\s*\/\s*[\d.]+[kKm]?)/i.test(line)).lastIndexOf(true);
  const status = statusIndex < 0 ? '' : [lines[statusIndex], ...lines.slice(statusIndex + 1, statusIndex + 3).filter(line => /^\s*(?:\||5h\b|7d\b)/i.test(line))].join(' ');
  const ctx = /\bctx:\s*([\d.]+[kKm]?)\s*\/\s*([\d.]+[kKm]?)(?:\s*\((\d{1,3})%\))?/i.exec(status);
  const prefix = (status.split(/\s*\|\s*ctx:/i)[0]?.trim() || (/^\s*\|?\s*ctx:/i.test(status) && statusIndex > 0 && /\bClaude\b/i.test(lines[statusIndex - 1]) ? lines[statusIndex - 1].trim() : ''));
  const model = prefix && !/[?<>]/.test(prefix) ? prefix : null;
  const branch = status.split(/\s+\|\s+/).slice(2).map(s => s.trim()).find(s => s && !/^(?:5h|7d)\s|^\d+[hd]\s/i.test(s)) || null;
  const five = /\b5h\s+(\d{1,3})%/.exec(status);
  const seven = /\b7d\s+(\d{1,3})%/.exec(status);
  const workingLine = [...lines].reverse().find(line => /(?:✻|✶|esc to interrupt)/i.test(line)) || '';
  const running = !!workingLine && !/^\s*❯/.test(workingLine);
  const menuText = lines.slice(-18).join('\n');
  let kind: 'composer' | 'menu' | 'permission' | 'question' | 'planApproval' | 'running' | 'unknown' = 'unknown';
  if (/permission|allow once|allow for|deny|autorizar|permitir/i.test(menuText) && /(?:❯|\b1\.|\b2\.)/.test(menuText)) kind = 'permission';
  else if (/approve plan|exit plan mode|aprobar plan/i.test(menuText)) kind = 'planApproval';
  else if (/select an option|choose an option|askuserquestion|selecciona una opción/i.test(menuText)) kind = 'question';
  else if (/^\s*❯\s*\S/m.test(menuText) && /(?:^\s*\d+\.|↑|↓)/m.test(menuText)) kind = 'menu';
  else if (running) kind = 'running';
  else if (lines.some(line => /^\s*❯\s*$/.test(line))) kind = 'composer';
  const fingerprint = lines.slice(-18).map(line => line.replace(/\b\d+(?:\.\d+)?s\b/g, '#s').replace(/\b\d+ tokens?\b/gi, '# tokens')).join('\n');
  const nonce = createHash('sha256').update(fingerprint).digest('hex').slice(0, 16);
  const spinner = /(?:✻|✶)\s*(.*?)\s*\((\d+(?:\.\d+)?)s(?:\s*[·,]\s*([\d.]+[kKm]?)\s*tokens?)?/i.exec(workingLine);
  const rawMode = /\b(?:accept edits|plan mode|bypass permissions|auto mode|default mode)\b/i.exec(menuText)?.[0]?.toLowerCase() || null;
  const mode = rawMode === 'accept edits' ? 'acceptEdits' : rawMode === 'plan mode' ? 'plan' : rawMode === 'bypass permissions' ? 'bypassPermissions' : rawMode === 'auto mode' ? 'auto' : rawMode === 'default mode' ? 'default' : null;
  const queued = /\b(\d+)\s+(?:queued|messages? queued)\b/i.exec(menuText);
  return { model, context: { usedTokens: ctx ? tokens(ctx[1]) : null, sizeTokens: ctx ? tokens(ctx[2]) : null, usedPercent: ctx?.[3] ? percent(ctx[3]) : null }, usage: { fiveHourPercent: five ? percent(five[1]) : null, sevenDayPercent: seven ? percent(seven[1]) : null }, branch, permissionMode: mode, queuedCount: queued ? Number(queued[1]) : null, phase: kind === 'running' ? 'working' : kind === 'composer' ? 'composing' : null, working: { verb: spinner ? spinner[1]?.trim() || null : null, elapsedMs: spinner ? Math.round(Number(spinner[2]) * 1000) : null, tokens: spinner?.[3] ? tokens(spinner[3]) : null }, screen: { kind, nonce } };
}

async function rows(path: string, maxBytes = 8 * 1024 * 1024): Promise<Row[]> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('invalid transcript');
    const start = Math.max(0, info.size - maxBytes);
    const bytes = Buffer.alloc(Math.min(info.size, maxBytes));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
    let body = bytes.subarray(0, bytesRead).toString('utf8');
    if (start) body = body.slice(body.indexOf('\n') + 1);
    return body.split('\n').filter(line => line.length <= MAX_ROW).flatMap(line => { try { return [JSON.parse(line) as Row]; } catch { return []; } });
  } finally { await handle.close(); }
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
async function eventRows(path: string, eventId: string): Promise<Row[]> {
  const uuid = eventId.split(':')[1];
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let call: Row | null = null, result: Row | null = null, toolId: string | null = null;
  let partial = '';
  try {
    for await (const chunk of handle.createReadStream({ encoding: 'utf8', autoClose: false })) {
      partial += chunk;
      let end: number;
      while ((end = partial.indexOf('\n')) >= 0) {
        const line = partial.slice(0, end);
        partial = partial.slice(end + 1);
        if (line.length > MAX_ROW) continue;
        let row: Row; try { row = JSON.parse(line); } catch { continue; }
        if (row.uuid === uuid) {
          call = row;
          const ev = normalizeClaude([row]).events.find((item: { id: string }) => item.id === eventId);
          if (!ev) return [];
          const use = toolsIn(row).find(item => item.eventId === eventId)?.part;
          toolId = use?.id || null;
          if (!toolId) return [row];
        } else if (call && toolId && row.type === 'user' && row.message?.content?.some?.((part: Row) => part?.tool_use_id === toolId)) {
          result = row; return [call, result];
        }
      }
      if (partial.length > MAX_ROW) partial = '';
    }
    return call ? [call] : [];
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
  return { sessionId: file.id, path: file.path, home: source.home, pid: source.pid };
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
  const events = normalizeClaude([row]).events.filter(item => ['tool', 'edit', 'agent', 'question'].includes(item.k));
  return parts.map((part: Row, index: number) => ({ part, eventId: events[index]?.id || null }));
}

type Task = { id: string; kind: 'shell' | 'monitor' | 'agent'; toolEventId: string | null; label: string; status: 'running' | 'done' | 'failed' | 'stopped' | 'unknown'; startedAt: string | null; elapsedMs: number | null; outputBytes: number | null; childId: string | null; outputFile?: string };
function notification(text: string) { const tag = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim() || null; return { id: tag('task-id'), tool: tag('tool-use-id'), status: tag('status') }; }
async function inventory(file: Bound) {
  const records = await rows(file.path);
  const tasks = new Map<string, Task>();
  const calls = new Map<string, { id: string; eventId: string }>();
  for (const row of records) {
    if (row.type === 'assistant') for (const { part, eventId } of toolsIn(row)) if (eventId && ['Bash', 'Monitor', 'Agent', 'Task'].includes(part.name)) {
      const id = taskIdFrom(part.id); if (!id) continue;
      calls.set(id, { id, eventId });
      if (part.name === 'Agent' || part.name === 'Task' || part.input?.run_in_background) tasks.set(id, { id, kind: part.name === 'Agent' || part.name === 'Task' ? 'agent' : part.name === 'Monitor' ? 'monitor' : 'shell', toolEventId: eventId, label: clean(part.input?.description || part.name, 140), status: 'running', startedAt: row.timestamp || null, elapsedMs: null, outputBytes: null, childId: null });
    }
    if (row.type !== 'user') continue;
    for (const part of Array.isArray(row.message?.content) ? row.message.content : []) if (part?.type === 'tool_result') {
      const call = calls.get(part.tool_use_id); if (!call) continue;
      const result = row.toolUseResult || {};
      const bg = taskIdFrom(result.backgroundTaskId || result.agentId);
      let task = tasks.get(call.id);
      if (bg && !task) { task = { id: bg, kind: 'shell', toolEventId: call.eventId, label: 'Bash', status: 'running', startedAt: row.timestamp || null, elapsedMs: null, outputBytes: null, childId: null }; tasks.set(bg, task); }
      if (bg && task) { tasks.delete(call.id); task.id = bg; task.childId = task.kind === 'agent' ? bg : null; tasks.set(bg, task); }
      const item = bg ? tasks.get(bg) : task;
      if (item && typeof result.outputFile === 'string') item.outputFile = result.outputFile;
      if (item && (part.is_error || result.status === 'completed' || result.status === 'failed' || result.status === 'killed')) item.status = part.is_error || result.status === 'failed' ? 'failed' : result.status === 'killed' ? 'stopped' : 'done';
    }
    const content = typeof row.message?.content === 'string' ? row.message.content : '';
    if (content.startsWith('<task-notification>')) {
      const notice = notification(content);
      const item = tasks.get(notice.id || '') || [...tasks.values()].find(task => task.toolEventId === calls.get(notice.tool || '')?.eventId);
      if (item) item.status = notice.status === 'completed' ? 'done' : notice.status === 'failed' ? 'failed' : notice.status === 'killed' || notice.status === 'stopped' ? 'stopped' : item.status;
    }
  }
  for (const [root, pattern, kind] of [[taskRoot(file), /^([A-Za-z0-9_-]{1,100})\.output$/, 'shell'], [childRoot(file), /^agent-([A-Za-z0-9_-]{1,100})\.jsonl$/, 'agent']] as const) {
    const details = await lstat(root).catch(() => null);
    if (!details?.isDirectory() || details.isSymbolicLink()) continue;
    for (const name of await readdir(root)) {
      const id = pattern.exec(name)?.[1];
      if (id && !tasks.has(id)) {
        const handle = await safeFile(join(root, name), root);
        if (!handle) continue;
        await handle.close();
        tasks.set(id, { id, kind, toolEventId: null, label: kind === 'agent' ? 'Agent' : 'Background shell', status: 'unknown', startedAt: null, elapsedMs: null, outputBytes: null, childId: kind === 'agent' ? id : null });
      }
    }
  }
  for (const task of tasks.values()) {
    const path = task.kind === 'agent' ? join(childRoot(file), `agent-${task.childId || task.id}.jsonl`) : join(taskRoot(file), `${task.id}.output`);
    const root = task.kind === 'agent' ? childRoot(file) : taskRoot(file);
    let handle = await safeFile(path, root);
    if (!handle && task.outputFile) handle = await safeFile(task.outputFile, taskRoot(file));
    if (handle) { task.outputBytes = (await handle.stat()).size; await handle.close(); }
    else if (task.status === 'running') task.status = 'unknown';
    task.elapsedMs = task.startedAt ? Math.max(0, Date.now() - Date.parse(task.startedAt)) : null;
  }
  return [...tasks.values()];
}

export class ConversationParity {
  constructor(private board: BoardService) {}
  async status(id: string) {
    const file = await bound(this.board, id);
    const pane = this.board.pane(id);
    const parsed = parseClaudeScreen(pane ? await paneText(this.board.config, pane.id).catch(() => '') : '');
    const records = await rows(file.path, 1024 * 1024);
    const normalized = normalizeClaude(records);
    const recordMode = [...records].reverse().find(row => row.type === 'permission-mode' && typeof row.permissionMode === 'string')?.permissionMode;
    const mode = parsed.permissionMode || recordMode || null;
    const effort = [...records].reverse().find(row => typeof row.effort === 'string')?.effort || null;
    let queuedCount: number | null = null;
    if ((await lstat(file.path)).size <= 1024 * 1024) queuedCount = records.filter(row => row.type === 'queue-operation').reduce((count, row) => row.operation === 'enqueue' ? count + 1 : row.operation === 'dequeue' || row.operation === 'remove' ? Math.max(0, count - 1) : count, 0);
    return { cardId: id, sessionId: file.sessionId, agent: 'claude', model: { configured: parsed.model, actual: normalized.model || null }, effort, context: parsed.context, usage: parsed.usage, permissionMode: mode, phase: parsed.phase, working: parsed.working, branch: parsed.branch, cwd: pane?.path || null, queuedCount: parsed.queuedCount ?? queuedCount, screen: parsed.screen, observedAt: new Date().toISOString() };
  }
  async tasks(id: string) { const file = await bound(this.board, id); return { tasks: (await inventory(file)).map(({ outputFile, ...task }) => task), observedAt: new Date().toISOString() }; }
  async task(id: string, taskId: string, after: string | null, requested: number) {
    if (!validId(taskId)) throw new Error('task not found');
    if (!Number.isInteger(requested) || requested < 1 || requested > MAX_DETAIL) throw new Error('invalid limitBytes');
    const file = await bound(this.board, id);
    const task = (await inventory(file)).find(item => item.id === taskId);
    if (!task) throw new Error('task not found');
    let agent = task.kind === 'agent';
    const root = agent ? childRoot(file) : taskRoot(file);
    const path = agent ? join(root, `agent-${task.childId || taskId}.jsonl`) : join(root, `${taskId}.output`);
    let handle = await safeFile(path, root);
    if (!handle && task.outputFile) { handle = await safeFile(task.outputFile, taskRoot(file)); agent = false; }
    if (!handle) throw new Error('task gone');
    try {
      const size = (await handle.stat()).size;
      let offset = after ? Number(Buffer.from(after, 'base64url').toString()) : Math.max(0, size - requested);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) throw new Error('invalid after');
      const start = offset;
      const length = Math.min(requested, size - offset);
      const buffer = Buffer.alloc(length);
      const read = await handle.read(buffer, 0, length, offset);
      offset += read.bytesRead;
      let chunk = buffer.subarray(0, read.bytesRead).toString('utf8');
      if (agent) {
        const first = !after && start > 0 ? chunk.indexOf('\n') + 1 : 0;
        const last = chunk.lastIndexOf('\n');
        if (last < first) { offset = start; chunk = '[]'; }
        else {
          const records = chunk.slice(first, last).split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
          offset = start + Buffer.byteLength(chunk.slice(0, last + 1));
          chunk = JSON.stringify(normalizeClaude(records).events.map(event => { const { text: thinking, ...rest } = event; return event.k === 'thinking' ? rest : event; }));
        }
      }
      return { taskId, source: agent ? 'childRollout' : 'taskFile', chunk: clean(chunk, requested), after: Buffer.from(String(offset)).toString('base64url'), eof: offset >= size, truncated: size > requested && !after, status: task.status, observedAt: new Date().toISOString() };
    } finally { await handle.close(); }
  }
  async expand(id: string, eventId: string) {
    if (!/^[a-z]+:[A-Za-z0-9_-]+:\d+$/.test(eventId)) throw new Error('event not found');
    const file = await bound(this.board, id);
    const all = await eventRows(file.path, eventId);
    const event = normalizeClaude(all).events.find((item: { id: string }) => item.id === eventId);
    if (!event) throw new Error('event not found');
    const uuid = eventId.split(':')[1];
    const call = all.find(row => row.uuid === uuid);
    const part = call ? toolsIn(call).find(item => item.eventId === eventId)?.part : null;
    const toolId = part?.type === 'tool_use' ? part.id : null;
    const result = toolId ? all.find(row => row.type === 'user' && row.message?.content?.some?.((item: Row) => item?.tool_use_id === toolId)) : null;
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
    const before = await this.status(id);
    if (input.expectedScreenNonce !== before.screen.nonce) throw new Error('stale screen');
    const op = input.op;
    if (op === 'answer' || op === 'permission') {
      // Answer the question or permission prompt the client saw: the guard rechecks session, nonce and prompt kind
      // inside the pane queue, and the keys follow in the same step.
      const want = op === 'answer' ? 'question' : 'permission';
      if (before.screen.kind !== want) throw new Error('screen blocked');
      // The web sends the 0-based option index as a string ("2"); an integer is accepted too.
      const option = typeof input.value === 'string' && /^\d{1,2}$/.test(input.value) ? Number(input.value) : input.value;
      if (op === 'answer' && (!Number.isInteger(option) || option < 0 || option > 19)) throw new Error('invalid option');
      if (op === 'permission' && input.value !== 'yes' && input.value !== 'no') throw new Error('invalid value');
      const keys = op === 'answer' ? [...Array<string>(option).fill('Down'), 'Enter'] : [input.value === 'yes' ? 'Enter' : 'Escape'];
      await guardedKeys(this.board.config, pane.id, keys, async () => {
        const actualSession = (await tmux(this.board.config, ['display-message', '-p', '-t', pane.id, '#{session_id}'])).trim();
        if (actualSession !== pane.sessionId || (await bound(this.board, id)).sessionId !== input.expectedSessionId) throw new Error('stale session');
        const current = parseClaudeScreen(await paneText(this.board.config, pane.id));
        if (current.screen.nonce !== input.expectedScreenNonce) throw new Error('stale screen');
        if (current.screen.kind !== want) throw new Error('screen blocked');
      });
      return { accepted: true, observed: { model: before.model, effort: before.effort, permissionMode: before.permissionMode, screenKind: before.screen.kind }, pending: true };
    }
    if (['menu', 'permission', 'question', 'planApproval', 'unknown'].includes(before.screen.kind)) throw new Error('screen blocked');
    const guard = async () => {
      const actualSession = (await tmux(this.board.config, ['display-message', '-p', '-t', pane.id, '#{session_id}'])).trim();
      if (actualSession !== pane.sessionId || (await bound(this.board, id)).sessionId !== input.expectedSessionId) throw new Error('stale session');
      const current = parseClaudeScreen(await paneText(this.board.config, pane.id));
      if (current.screen.nonce !== input.expectedScreenNonce) throw new Error('stale screen');
      if (['menu', 'permission', 'question', 'planApproval', 'unknown'].includes(current.screen.kind)) throw new Error('screen blocked');
    };
    if (op === 'interrupt') { await guardedKey(this.board.config, pane.id, 'Escape', guard); }
    else if (op === 'model' || op === 'effort') {
      if (before.screen.kind !== 'composer' || typeof input.value !== 'string' || !/^[\w.-]{1,64}$/.test(input.value)) throw new Error('screen blocked');
      if (op === 'effort' && !['low', 'medium', 'high', 'xhigh', 'max', 'auto'].includes(input.value)) throw new Error('invalid effort');
      await guardedSend(this.board.config, pane.id, `/${op} ${input.value}`, guard);
    } else if (op === 'permissionMode') {
      if (before.screen.kind !== 'composer' || !['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'].includes(input.value)) throw new Error('screen blocked');
      if (input.value === 'bypassPermissions' && !(await startedWithBypass(file.path))) throw new Error('screen blocked');
      const order = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
      let current = before;
      for (let i = 0; i < order.length && current.permissionMode !== input.value; i++) {
        if (i === 0) await guardedKey(this.board.config, pane.id, 'BTab', guard);
        else await key(this.board.config, pane.id, 'BTab');
        current = await this.status(id);
        if (current.screen.kind !== 'composer' || !current.permissionMode) throw new Error('screen blocked');
      }
      if (current.permissionMode !== input.value) throw new Error('screen blocked');
    } else throw new Error('invalid op');
    return { accepted: true, observed: { model: before.model, effort: before.effort, permissionMode: before.permissionMode, screenKind: before.screen.kind }, pending: true };
  }
}
