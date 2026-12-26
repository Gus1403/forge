import { randomUUID } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { readFile, writeFile, appendFile, mkdir, rename, stat, chmod, unlink, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { allowsAccountSwitch, WireAgent, type Launch, type WireEvent } from './wire.js';
import { reconcile } from './reconcile.js';

type State = { seq: number; nativeId?: string; nativePath?: string; state: 'busy' | 'waiting' | 'idle' | 'gone'; model: string; effort?: string; permissionMode?: Launch['permissionMode']; lastSaid: string; partials: Record<string, string>; partialKinds: Record<string, 'text' | 'thinking'>; pending?: { requestId: string; type: 'permission' | 'question'; params: unknown }; uncertain?: boolean; stopped?: boolean; pid?: number; agentPid?: number; limit?: unknown; background?: number };
type Command = { id?: number; cmd: string; [key: string]: any };
const LIMIT = 64 * 1024 * 1024;
const reply = (socket: Socket, id: number | undefined, result: unknown, error?: string) => socket.write(JSON.stringify({ id, ...(error ? { error } : { result }) }) + '\n');

export async function runWorker(dir: string) {
  const config = JSON.parse(await readFile(join(dir, 'launch.json'), 'utf8')) as Launch;
  const statePath = join(dir, 'state.json'), journal = join(dir, 'events.jsonl'), socketPath = join(dir, 'control.sock');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await chmod(join(dir, 'launch.json'), 0o600);
  for (const file of [statePath, journal, `${journal}.1`]) await chmod(file, 0o600).catch(error => { if (error.code !== 'ENOENT') throw error; });
  let state: State;
  try { state = JSON.parse(await readFile(statePath, 'utf8')); }
  catch { state = { seq: 0, state: 'idle', model: config.model, lastSaid: '', partials: {}, partialKinds: {} }; }
  state.partialKinds ||= {};
  for (const file of [journal, `${journal}.1`]) {
    const size = (await stat(file).catch(() => null))?.size || 0;
    if (!size) continue;
    const handle = await open(file, 'r');
    try {
      const bytes = Buffer.alloc(Math.min(size, 64 * 1024));
      await handle.read(bytes, 0, bytes.length, size - bytes.length);
      for (const line of bytes.toString('utf8').split('\n').reverse()) {
        try { const seq = JSON.parse(line).seq; if (typeof seq === 'number') { state.seq = Math.max(state.seq, seq); break; } } catch { /* partial line */ }
      }
    } finally { await handle.close(); }
  }
  state.uncertain = !!state.uncertain || state.state === 'busy' || state.state === 'waiting';
  state.pending = undefined; // Only the original agent could answer that request.
  // A killed worker leaves its last state behind. Until the agent is ready
  // again, that must not pass for one that can take a message.
  if (state.nativeId) state.state = 'gone';
  state.stopped = false; state.pid = process.pid; state.permissionMode = config.permissionMode || 'bypassPermissions';
  let settingPending = false;
  const peers = new Set<Socket>();
  let saving = Promise.resolve();
  const save = () => {
    const copy = JSON.stringify(state);
    saving = saving.then(async () => { const tmp = `${statePath}.${process.pid}.tmp`; await writeFile(tmp, copy, { mode: 0o600 }); await rename(tmp, statePath); });
    return saving;
  };
  let journalTail = Promise.resolve();
  const append = (event: WireEvent) => {
    const value = { seq: ++state.seq, at: new Date().toISOString(), ...event };
    journalTail = journalTail.then(async () => {
      const size = (await stat(journal).catch(() => null))?.size || 0;
      if (size >= LIMIT) await rename(journal, `${journal}.1`).catch(() => {});
      await appendFile(journal, JSON.stringify(value) + '\n', { mode: 0o600 });
      for (const peer of peers) if (!peer.destroyed && !peer.write(JSON.stringify(value) + '\n')) { peers.delete(peer); peer.destroy(); }
      await save();
    });
    return journalTail;
  };
  let agent: WireAgent;
  let restarting = false;
  let settingRestart = false;
  let consecutiveExits = 0;
  const onEvent = (event: WireEvent) => {
    if (event.type === 'ready') { state.nativeId = String(event.nativeId); state.nativePath = typeof event.nativePath === 'string' ? event.nativePath : undefined; state.state = state.uncertain ? 'busy' : 'idle'; }
    if (event.type === 'status') state.state = event.state as State['state'];
    if (event.type === 'permission' || event.type === 'question') { state.state = 'waiting'; state.pending = { requestId: String(event.requestId), type: event.type, params: event.params }; }
    if (event.type === 'resolved') { state.pending = undefined; state.state = 'busy'; }
    if (event.type === 'delta') { state.partials[String(event.eventId)] = (state.partials[String(event.eventId)] || '') + String(event.append || ''); state.partialKinds[String(event.eventId)] = event.k === 'thinking' ? 'thinking' : 'text'; }
    if (event.type === 'final') { if (event.k === 'text') state.lastSaid = String(event.md || ''); delete state.partials[String(event.eventId)]; delete state.partialKinds[String(event.eventId)]; }
    if (event.type === 'turn-end') {
      for (const [eventId, text] of Object.entries(state.partials)) if (state.partialKinds[eventId] === 'thinking') void append({ type: 'final', eventId, k: 'thinking', text });
      if (event.status === 'completed') delete state.limit;
      state.uncertain = false; state.partials = {}; state.partialKinds = {}; state.pending = undefined; consecutiveExits = 0;
      if (settingPending) {
        settingPending = false; settingRestart = true;
        setTimeout(() => agent.stop(), 50).unref();
      }
    }
    if (event.type === 'limit' && event.value && typeof event.value === 'object' && typeof (event.value as any).agent === 'string') state.limit = event.value;
    if (event.type === 'agent-exit') { state.agentPid = 0; state.pending = undefined; state.state = 'gone'; state.uncertain = !!event.uncertain; }
    return append(event).then(() => {
      if (event.type === 'agent-exit' && !state.stopped && !restarting && (settingRestart || event.code !== 0 && consecutiveExits++ < 3)) {
        restarting = true;
        setTimeout(() => { if (!state.stopped) void startAgent(true).finally(() => { restarting = false; settingRestart = false; }); }, 500).unref();
      }
    });
  };
  const startAgent = async (resume: boolean) => {
    const uncertain = !!state.uncertain;
    const launch = { ...config, model: state.model, effort: state.effort, nativeId: resume ? state.nativeId : undefined, nativePath: resume ? state.nativePath : undefined,
      // Asked before the agent starts: its pid is saved the moment it exists.
      accountSwitch: resume && config.kind === 'claude' && !config.args && await allowsAccountSwitch(config.command || config.kind) };
    agent = new WireAgent(launch, onEvent);
    try {
      const started = agent.start();
      // Codex can be waiting for initialization when the worker dies.
      state.agentPid = agent.pid;
      await Promise.all([started, save()]);
      if (resume && uncertain) {
        const result = await reconcile(config, state.nativeId, state.nativePath);
        if (result.lastSaid) state.lastSaid = result.lastSaid;
        await append({ type: 'reconciled', nativeId: state.nativeId, status: result.status }); state.uncertain = false; state.state = 'idle'; state.pending = undefined; state.partials = {}; state.partialKinds = {}; await save();
      }
    } catch { state.state = 'gone'; await save(); }
  };
  await unlink(socketPath).catch(() => {});
  const server = createServer(socket => {
    let input = '';
    socket.on('data', chunk => {
      input += chunk.toString('utf8');
      if (input.length > 2 * 1024 * 1024) { socket.destroy(); return; }
      while (input.includes('\n')) {
        const at = input.indexOf('\n'); const line = input.slice(0, at); input = input.slice(at + 1);
        let command: Command; try { command = JSON.parse(line); } catch { socket.destroy(); return; }
        void handle(socket, command).catch(error => reply(socket, command.id, null, error instanceof Error ? error.message : 'request failed'));
      }
    });
    socket.on('close', () => peers.delete(socket));
    socket.on('error', () => peers.delete(socket));
  });
  // A negative receipt fences a delayed first request. A restarted
  // worker has a new identity and cannot prove an earlier non-delivery.
  const worker = randomUUID();
  const receipts = new Map<string, { queued?: boolean; refused?: boolean }>();
  const handle = async (socket: Socket, command: Command) => {
    const restartForSetting = async () => {
      const old = agent; settingRestart = true; old.stop();
      try {
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) { if (agent !== old && state.state === 'idle') return; await new Promise(resolve => setTimeout(resolve, 50)); }
        throw new Error('agent did not restart');
      } finally { settingRestart = false; }
    };
    switch (command.cmd) {
      case 'status': {
        let background = 0;
        if (agent?.pid) {
          const ids = (await readFile(`/proc/${agent.pid}/task/${agent.pid}/children`, 'utf8').catch(() => '')).trim().split(/\s+/).map(Number).filter(Boolean);
          for (const id of ids) if (/^(?:sh|bash|zsh|fish|dash|ksh)$/.test((await readFile(`/proc/${id}/comm`, 'utf8').catch(() => '')).trim())) background++;
        }
        reply(socket, command.id, { ...state, worker, background, queued: state.state === 'gone' ? [] : agent.queued }); return;
      }
      case 'subscribe': {
        const from = Number(command.from || 0);
        for (const file of [`${journal}.1`, journal]) {
          const rows = (await readFile(file, 'utf8').catch(() => '')).split('\n');
          for (const line of rows) if (line) { try { const event = JSON.parse(line); if (event.seq > from) socket.write(JSON.stringify(event) + '\n'); } catch { /* rotation raced */ } }
        }
        reply(socket, command.id, { seq: state.seq, partials: state.partials, state: state.state });
        peers.add(socket); return;
      }
      case 'deliveryStatus':
      case 'delivery': {
        if (command.worker !== worker || !command.deliveryId) throw new Error('unknown delivery');
        const token = command.deliveryId;
        if (command.cmd === 'delivery' && !receipts.has(token)) receipts.set(token, { refused: true });
        reply(socket, command.id, { worker, nativeId: state.nativeId, ...receipts.get(token) }); return;
      }
      case 'send': {
        if (typeof command.text !== 'string' || command.text.length > 60000) throw new Error('invalid text');
        const files = command.files === undefined ? [] : command.files;
        if (!Array.isArray(files) || files.length > 20 || files.some((path: unknown) => typeof path !== 'string' || !path.startsWith('/'))) throw new Error('invalid files');
        for (const path of files) if (!(await stat(path)).isFile()) throw new Error('invalid file');
        const token = command.deliveryId;
        if (token) {
          if (command.worker !== worker || command.nativeId !== state.nativeId || receipts.has(token)) throw new Error('stale delivery');
          if (!agent.running || agent.isSwitching) {
            receipts.set(token, { refused: true });
            socket.write(JSON.stringify({ id: command.id, refused: true, error: agent.isSwitching ? 'switch in progress' : 'session not running' }) + '\n');
            return;
          }
          receipts.set(token, {});
        }
        // Once send has started, even a familiar error string might come
        // from the remote side after it accepted the turn.
        const result = await agent.send(command.text, files, token);
        if (token) receipts.set(token, result);
        reply(socket, command.id, result);
        return;
      }
      case 'approve': case 'deny': case 'answer': {
        if (typeof command.requestId !== 'string' || !command.requestId) throw new Error('requestId required');
        await agent.decide(command.requestId, command.cmd, command.answers); reply(socket, command.id, { ok: true }); return;
      }
      case 'interrupt': await agent.interrupt(); reply(socket, command.id, { ok: true }); return;
      case 'switchQueue': reply(socket, command.id, agent.switchQueue); return;
      case 'prepareSwitch': reply(socket, command.id, await agent.prepareSwitch(command.queued)); return;
      case 'cancelSwitch': agent.cancelSwitch(Array.isArray(command.queued) ? command.queued : []); reply(socket, command.id, { ok: true }); return;
      case 'setModel': { if (typeof command.model !== 'string') throw new Error('model required'); const busy = agent.working; state.model = command.model; agent.setModel(state.model); await save(); if (config.kind === 'claude') { if (busy) settingPending = true; else await restartForSetting(); } reply(socket, command.id, { ok: true, applied: busy ? 'next-turn' : 'now' }); return; }
      case 'setEffort': { if (typeof command.effort !== 'string') throw new Error('effort required'); const busy = agent.working; state.effort = command.effort; agent.setEffort(state.effort); await save(); if (config.kind === 'claude') { if (busy) settingPending = true; else await restartForSetting(); } reply(socket, command.id, { ok: true, applied: busy ? 'next-turn' : 'now' }); return; }
      case 'setPermissionMode': {
        if (!['bypassPermissions', 'default', 'plan', 'acceptEdits'].includes(command.mode)) throw new Error('invalid mode');
        const busy = agent.working || state.state === 'waiting';
        config.permissionMode = command.mode; state.permissionMode = command.mode; agent.setPermissionMode(command.mode);
        await writeFile(join(dir, 'launch.json'), JSON.stringify(config), { mode: 0o600 }); await save();
        if (busy) settingPending = true; else await restartForSetting();
        reply(socket, command.id, { ok: true, applied: busy ? 'next-turn' : 'now' }); return;
      }
      case 'stop': state.stopped = true; state.state = 'gone'; await append({ type: 'status', state: 'gone', queuedCount: agent.switchQueue.length }); agent.stop(); reply(socket, command.id, { ok: true }); server.close(); setTimeout(() => process.exit(0), 200).unref(); return;
      default: throw new Error('unknown command');
    }
  };
  // Node creates Unix sockets from 0777. Mask this bind to 0600, then restore the inherited mask
  // before the agent makes its own directories.
  const inheritedMask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, () => { server.off('error', reject); resolve(); }); });
  } finally { process.umask(inheritedMask); }
  await startAgent(!!state.nativeId);
  await save();
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runWorker(process.argv[2]).catch(() => { process.exitCode = 1; });
}
