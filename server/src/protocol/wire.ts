import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { claudeImage, imageType } from './attachments.js';
import { queuedText, redact } from '../../../shared/transcript.mjs';

export type AgentKind = 'claude' | 'codex';
export type WireEvent = { type: string; [key: string]: unknown };
export type Launch = { accountSwitch?: boolean; kind: AgentKind; cwd: string; home: string; homeEnv: string; model: string; effort?: string; permissionMode?: 'bypassPermissions' | 'default' | 'plan' | 'acceptEdits'; nativeId?: string; nativePath?: string; command?: string; args?: string[]; agentSocket?: string; card: string; token: string };
type Emit = (event: WireEvent) => void | Promise<void>;
const asObject = (value: unknown): Record<string, any> => value && typeof value === 'object' ? value as Record<string, any> : {};

export function journalText(text: string, files: string[], kinds: (string | null)[]) {
  return [text, ...files.filter((_, index) => !kinds[index]).map(path => `Attached file: ${basename(path).replace(/^[0-9a-f-]{36}-/i, '')}`)].filter(Boolean).join('\n');
}

/** Newer Claude versions refuse to resume a conversation under another account without this flag; older ones reject it. */
const accountSwitch = new Map<string, Promise<boolean>>();
export function allowsAccountSwitch(executable: string) {
  let known = accountSwitch.get(executable);
  if (!known) {
    known = new Promise(resolve => {
      const child = execFile(executable, ['--help'], { timeout: 10000, maxBuffer: 1024 * 1024 }, (_error, stdout) => resolve(stdout.includes('--allow-account-switch')));
      child.stdin?.end();
    });
    accountSwitch.set(executable, known);
  }
  return known;
}

export class WireAgent {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private nextId = 0;
  private turnId = '';
  private earlyCompletions?: Record<string, any>[];
  private messageId = '';
  private lastTextEventId = '';
  private finalized = new Set<string>();
  private block = 0;
  private blockTools = new Map<number, Record<string, unknown>>();
  private text = '';
  private busy = false;
  private backgroundTurn?: symbol;
  private deliveryId?: string;
  private queue: { text: string; files?: string[]; deliveryId?: string }[] = [];
  private switching = false;
  private requests = new Map<string, Record<string, any>>();
  nativeId: string;
  nativePath?: string;
  private resuming: boolean;
  constructor(private launch: Launch, private emit: Emit) { this.resuming = !!launch.nativeId; this.nativeId = launch.nativeId || (launch.kind === 'claude' ? randomUUID() : ''); this.nativePath = launch.nativePath; }
  get isSwitching() { return this.switching; }
  get running() { return !!this.child && this.child.exitCode === null && this.child.signalCode === null; }
  get pid() { return this.child?.pid; }
  get working() { return this.busy; }
  get queued() { return this.queue.map(item => queuedText([item.text, ...(item.files || []).map(path => `Attached file: ${basename(path).replace(/^[0-9a-f-]{36}-/i, '')}`)].join('\n'))).filter(Boolean); }
  private write(value: unknown) { if (!this.child?.stdin.writable) throw new Error('agent gone'); this.child.stdin.write(JSON.stringify(value) + '\n'); }
  private call(method: string, params: unknown): Promise<any> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.write({ id, method, params }); });
  }
  async start() {
    const { kind, cwd, home, homeEnv, model, effort, command, args, agentSocket, card, token } = this.launch;
    const permissionMode = this.launch.permissionMode || 'bypassPermissions';
    const executable = command || kind;
    const argv = args || (kind === 'claude'
      ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--forward-subagent-text', '--include-hook-events', '--permission-mode', permissionMode, '--permission-prompt-tool', 'stdio', '--permission-prompts', 'host', '--model', model, ...(effort ? ['--effort', effort] : []), ...(this.resuming ? [...(this.launch.accountSwitch ? ['--allow-account-switch'] : []), '--resume', this.nativeId] : ['--session-id', this.nativeId])]
      : ['-c', 'check_for_update_on_startup=false', 'app-server', '--listen', 'stdio://']);
    const env = { ...process.env, [homeEnv]: home, FORJA_AGENT_SOCKET: agentSocket || '', FORJA_SESSION: card, FORJA_SESSION_TOKEN: token, FORJA_NATIVE_ID: this.nativeId, FORJA_RESUME: this.resuming ? '1' : '0' };
    if (kind === 'claude' && permissionMode === 'bypassPermissions') env.CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS = '1';
    else delete env.CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS;
    delete env.ANTHROPIC_API_KEY; delete env.OPENAI_API_KEY;
    const child = spawn(executable, argv, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    child.stderr.resume(); // The worker never logs credentials or terminal content.
    createInterface({ input: child.stdout }).on('line', line => { try { this.onLine(JSON.parse(line)); } catch { /* unknown protocol frame */ } });
    child.on('error', () => this.emit({ type: 'agent-exit', code: -1 }));
    child.on('exit', code => {
      const uncertain = this.busy || !!this.turnId;
      for (const promise of this.pending.values()) promise.reject(new Error('agent exited'));
      this.pending.clear(); this.busy = false;
      this.emit({ type: 'agent-exit', code: code ?? -1, uncertain });
    });
    if (kind === 'codex') {
      await this.call('initialize', { clientInfo: { name: 'forge', title: 'Forge', version: '0.1.0' }, capabilities: { experimentalApi: true } });
      this.write({ method: 'initialized' });
      const params = { cwd, approvalPolicy: permissionMode === 'bypassPermissions' ? 'never' : 'on-request', sandbox: permissionMode === 'plan' ? 'read-only' : 'danger-full-access', ephemeral: false };
      const result = await this.call(this.resuming ? 'thread/resume' : 'thread/start', this.resuming ? { threadId: this.nativeId, path: this.nativePath, ...params } : params);
      this.nativeId = result.thread?.id || this.nativeId;
      this.nativePath = result.thread?.path || this.nativePath;
    }
    this.emit({ type: 'ready', nativeId: this.nativeId, nativePath: this.nativePath, model });
  }
  async send(text: string, files: string[] = [], deliveryId?: string, dequeued = false) {
    if (!this.running) throw new Error('agent gone');
    if (this.switching) throw new Error('switch in progress');
    if (this.busy) {
      this.queue.push({ text, files, deliveryId });
      // A receipt must survive an immediate worker kill.
      await this.emit({ type: 'queued', text, files, deliveryId });
      return { queued: true };
    }
    this.beginTurn(deliveryId);
    // Mark the narrow window between dispatch and the user journal row.
    if (dequeued) await this.emit({ type: 'status', state: 'busy', dequeued });
    else this.emit({ type: 'status', state: 'busy' });
    const kinds = await Promise.all(files.map(imageType));
    if (this.launch.kind === 'claude') {
      const content: any[] = [{ type: 'text', text }];
      for (const [index, path] of files.entries()) {
        const type = kinds[index];
        content.push(type ? await claudeImage(path, type) : { type: 'text', text: `Attached file: ${path}` });
      }
      this.write({ type: 'user', uuid: randomUUID(), session_id: this.nativeId, parent_tool_use_id: null, message: { role: 'user', content } });
    } else {
      const input: any[] = [{ type: 'text', text, text_elements: [] }];
      for (const [index, path] of files.entries()) {
        if (kinds[index]) input.push({ type: 'localImage', path });
        else input.push({ type: 'text', text: `Attached file: ${path}`, text_elements: [] });
      }
      // The reply and notifications can arrive in one stdout chunk. Bind
      // the turn to the RPC result before processing any completion.
      this.earlyCompletions = [];
      const result = await this.call('turn/start', { threadId: this.nativeId, input, model: this.launch.model, ...(this.launch.effort ? { effort: this.launch.effort } : {}) });
      this.turnId = result.turn?.id || '';
    }
    this.emit({ type: 'user', deliveryId, text: journalText(text, files, kinds), images: kinds.filter(Boolean).length, files });
    const early = this.earlyCompletions;
    this.earlyCompletions = undefined;
    for (const frame of early || []) this.onLine(frame);
    return { queued: false };
  }
  private beginTurn(deliveryId?: string) {
    this.deliveryId = deliveryId;
    this.busy = true; this.text = ''; this.messageId = ''; this.lastTextEventId = ''; this.finalized.clear(); this.block = 0; this.blockTools.clear();
  }
  private final(eventId: string, md: string) { if (!this.finalized.has(eventId)) { this.finalized.add(eventId); this.emit({ type: 'final', eventId, k: 'text', md }); } }
  private finished(status = 'completed', error?: unknown, limited = false) {
    this.backgroundTurn = undefined;
    if (this.lastTextEventId && this.text) this.final(this.lastTextEventId, this.text);
    const reason = typeof error === 'string' ? redact(error).slice(0, 400) : undefined;
    this.emit({ type: 'turn-end', status, deliveryId: this.deliveryId, reason, limited: limited || undefined });
    if (limited) this.emit({ type: 'limit', value: { agent: this.launch.kind } });
    this.deliveryId = undefined;
    this.busy = false; this.turnId = ''; this.text = '';
    this.emit({ type: 'status', state: 'idle' });
    const next = this.switching ? undefined : this.queue.shift(); if (next) void this.send(next.text, next.files, next.deliveryId, true).catch(() => {});
  }
  private onLine(frame: Record<string, any>) {
    if (this.launch.kind === 'claude') { this.claude(frame); return; }
    if (frame.id !== undefined && !frame.method) {
      const promise = this.pending.get(frame.id); if (!promise) return;
      this.pending.delete(frame.id); frame.error ? promise.reject(new Error('protocol error')) : promise.resolve(frame.result);
      return;
    }
    const p = asObject(frame.params), item = asObject(p.item);
    if (frame.id !== undefined && frame.method) {
      const requestId = String(frame.id);
      this.requests.set(requestId, frame);
      this.emit({ type: frame.method.includes('requestUserInput') ? 'question' : 'permission', requestId, method: frame.method, params: p });
      return;
    }
    if (frame.method === 'turn/completed') {
      if (!this.busy || p.threadId && p.threadId !== this.nativeId) return;
      if (this.earlyCompletions) { this.earlyCompletions.push(frame); return; }
      if (!this.turnId || p.turn?.id !== this.turnId) return;
      this.finished(p.turn.status || 'completed', p.turn.error?.message,
        /(?:usage|rate)[ _-]?limit/i.test(JSON.stringify(p.turn.error || '')));
      return;
    }
    if (frame.method === 'item/agentMessage/delta' || frame.method === 'item/reasoning/textDelta') {
      const k = frame.method.includes('reasoning') ? 'thinking' : 'text';
      const eventId = String(p.itemId || p.item?.id || `${this.turnId}:${k}`);
      const append = String(p.delta || '');
      if (k === 'text') { this.messageId = eventId; this.lastTextEventId = eventId; this.text += append; }
      this.emit({ type: 'delta', eventId, k, append });
    }
    if (frame.method === 'item/started' && item.id) this.emit({ type: 'item', phase: 'start', item, threadId: p.threadId });
    if (frame.method === 'item/updated' && item.id) this.emit({ type: 'item', phase: 'detail', item, threadId: p.threadId });
    if (frame.method === 'item/completed' && item.id) {
      if ((item.type === 'agentMessage' || item.type === 'AgentMessage') && typeof item.text === 'string') this.final(item.id, item.text);
      else this.emit({ type: 'item', phase: 'end', item, threadId: p.threadId });
    }
    if (frame.method === 'account/rateLimits/updated') this.emit({ type: 'limit', value: p });
  }
  private claude(frame: Record<string, any>) {
    // Claude may start a parent turn on a background notification. Queue
    // new input until its result, just as for a turn started by send().
    const started = frame.type === 'assistant' || frame.type === 'stream_event' && frame.event?.type === 'message_start';
    if (frame.type === 'user') {
      const content = frame.message?.content || [];
      const notice = typeof content === 'string' ? content : content.map((part: any) => typeof part === 'string' ? part : part?.type === 'text' ? part.text : '').join('\n');
      if (notice.includes('<task-notification>')) {
        const field = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`).exec(notice)?.[1]?.trim();
        this.emit({ type: 'task-notification', taskId: field('task-id'), status: field('status'), text: field('result') || field('summary') || '' });
      }
    }
    if (started && !this.busy && !frame.parent_tool_use_id) {
      this.beginTurn();
      this.backgroundTurn = Symbol();
      this.emit({ type: 'status', state: 'busy' });
    }
    if (frame.type === 'user' && (frame.parent_tool_use_id || frame.message?.content?.some?.((part: any) => part.type === 'tool_result'))) {
      this.emit({ type: 'task-result', parentToolUseId: frame.parent_tool_use_id, content: frame.message?.content, result: frame.toolUseResult });
    }
    if (frame.type === 'task_notification') this.emit({ type: 'task-notification', taskId: frame.task_id || frame.taskId, status: frame.status, text: frame.summary || frame.result || '' });
    if (frame.type === 'assistant' && frame.parent_tool_use_id) this.emit({ type: 'task-child', parentToolUseId: frame.parent_tool_use_id, content: frame.message?.content });
    if (frame.type === 'control_request') {
      this.requests.set(String(frame.request_id), frame);
      this.emit({ type: frame.request?.subtype === 'can_use_tool' ? frame.request?.tool_name === 'AskUserQuestion' ? 'question' : 'permission' : 'control', requestId: frame.request_id, method: frame.request?.subtype, params: frame.request }); return;
    }
    if (frame.type === 'stream_event') {
      const event = asObject(frame.event);
      if (event.type === 'message_start') { this.messageId = String(event.message?.id || randomUUID()); this.block = 0; }
      if (event.type === 'content_block_start') {
        this.block = Number(event.index || 0);
        if (event.content_block?.type === 'tool_use') { this.blockTools.set(this.block, event.content_block); this.emit({ type: 'item', phase: 'start', item: event.content_block }); }
      }
      if (event.type === 'content_block_delta') {
        const delta = asObject(event.delta); const k = delta.type === 'thinking_delta' ? 'thinking' : delta.type === 'text_delta' ? 'text' : null;
        if (k) { const append = String(delta.text ?? delta.thinking ?? ''); const eventId = `${this.messageId}:${this.block}`; if (k === 'text') { this.text += append; this.lastTextEventId = eventId; } this.emit({ type: 'delta', eventId, k, append }); }
      }
      if (event.type === 'content_block_stop' && this.blockTools.has(Number(event.index))) { this.emit({ type: 'item', phase: 'end', item: this.blockTools.get(Number(event.index)) }); this.blockTools.delete(Number(event.index)); }
    }
    if (frame.type === 'assistant') for (const [index, block] of (frame.message?.content || []).entries()) {
      if (block.type === 'text' && !frame.parent_tool_use_id) this.final(`${frame.message?.id || this.messageId}:${index}`, String(block.text || ''));
      if (block.type === 'tool_use' && block.id) this.emit({ type: 'item', phase: 'detail', item: block });
    }
    if (frame.type === 'result') {
      const error = frame.is_error ? frame.result || frame.error?.message || frame.error || frame.errors?.[0] : undefined;
      this.finished(frame.is_error ? 'failed' : 'completed', error, /(?:usage|rate)[ _-]?limit|you.ve hit your limit/i.test(String(error || '')));
    }
  }
  async decide(requestId: string, value: 'approve' | 'deny' | 'answer', answers?: unknown) {
    const pending = this.requests.get(requestId);
    if (!pending) throw new Error('request not found');
    this.requests.delete(requestId);
    if (this.launch.kind === 'claude') {
      const input = pending.request?.input || {};
      const answerMap = typeof answers === 'string' ? { [input.questions?.[0]?.question || 'answer']: answers } : answers;
      const response = value === 'approve' ? { behavior: 'allow', updatedInput: input } : value === 'deny' ? { behavior: 'deny', message: 'Denied by owner' } : { behavior: 'allow', updatedInput: { ...input, answers: answerMap } };
      this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    } else this.write({ id: Number(requestId), result: value === 'approve' ? { decision: 'accept' } : value === 'deny' ? { decision: 'decline' } : { answers: typeof answers === 'string' ? { [pending.params?.questions?.[0]?.id || 'answer']: answers } : answers } });
    this.emit({ type: 'resolved', requestId, decision: value, requestType: this.launch.kind === 'claude' ? pending.request?.tool_name === 'AskUserQuestion' ? 'question' : 'permission' : String(pending.method || '').includes('requestUserInput') ? 'question' : 'permission' });
  }
  async interrupt() {
    if (this.launch.kind === 'claude') {
      this.write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt', cancel_queued: true } });
      // An acknowledgement may precede the interrupted result. Give it time
      // to arrive on a loaded host, or it would close the next queued turn,
      // but don't leave the queue stuck on a stray assistant frame.
      const turn = this.backgroundTurn;
      if (turn) setTimeout(() => {
        if (this.backgroundTurn === turn && this.running) this.finished('interrupted');
      }, 10_000).unref();
    } else if (this.turnId) await this.call('turn/interrupt', { threadId: this.nativeId, turnId: this.turnId });
  }
  get switchQueue() { return this.queue; }
  async prepareSwitch(expected: unknown) {
    const legacy = expected === undefined;
    if (this.switching) throw new Error('switch in progress');
    if (!legacy && JSON.stringify(this.queue) !== JSON.stringify(expected)) throw new Error('queue changed');
    const interrupted = this.busy, queued = this.queue;
    this.queue = [];
    this.switching = true;
    try { if (interrupted) await this.interrupt(); }
    catch (error) {
      if (legacy) this.cancelSwitch(queued);
      throw error;
    } finally { if (!legacy) this.switching = false; }
    return legacy ? { interrupted, queued } : { interrupted };
  }
  cancelSwitch(queued: { text: string; files?: string[] }[]) {
    if (!this.switching) return;
    this.switching = false;
    this.queue.unshift(...queued);
    const next = !this.busy && this.queue.shift();
    if (next) void this.send(next.text, next.files, next.deliveryId, true).catch(() => {});
  }
  setModel(model: string) { this.launch.model = model; }
  setEffort(effort: string) { this.launch.effort = effort; }
  setPermissionMode(mode: Launch['permissionMode']) { this.launch.permissionMode = mode; }
  stop() { this.child?.kill('SIGTERM'); }
}
