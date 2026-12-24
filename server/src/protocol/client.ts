import { execFile, spawn } from 'node:child_process';
import { createConnection, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Store } from '../store.js';
import type { Launch } from './wire.js';

export type ProtocolStatus = { worker?: string; seq: number; nativeId?: string; nativePath?: string; state: 'busy' | 'waiting' | 'idle' | 'gone'; model: string; effort?: string; permissionMode?: Launch['permissionMode']; lastSaid: string; partials: Record<string, string>; partialKinds?: Record<string, 'text' | 'thinking'>; queued?: string[] | null; pending?: { requestId: string; type: 'permission' | 'question'; params: unknown }; uncertain?: boolean; stopped?: boolean; pid?: number; agentPid?: number; background?: number; limit?: { agent?: string } };
export type ProtocolEvent = { seq: number; type: string; [key: string]: unknown };
const exec = promisify(execFile);
const workerFile = fileURLToPath(new URL('./worker.ts', import.meta.url));
const socketOf = (store: Store, card: string) => join(dirname(store.path), 'protocol', card, 'control.sock');
export const protocolDir = (store: Store, card: string) => dirname(socketOf(store, card));
export async function protocolLaunchKind(store: Store, card: string) {
  return (await protocolBinding(store, card))?.kind ?? null;
}
export async function protocolBinding(store: Store, card: string): Promise<Pick<Launch, 'kind' | 'home'> | null> {
  try { const value = JSON.parse(await readFile(join(protocolDir(store, card), 'launch.json'), 'utf8')); return value.kind === 'claude' || value.kind === 'codex' ? { kind: value.kind, home: value.home } : null; }
  catch { return null; }
}
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function sameDirectory(path: string, dir: string) {
  if (path === dir) return true;
  if (!path.startsWith('/')) return false;
  try { return await realpath(path) === await realpath(dir); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

// The thread directory is the worker's last argument. ps has no argument
// separators, so preserve spaces in the directory after the script name.
async function workerAlive(pid: number, dir: string) {
  try { process.kill(pid, 0); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EPERM') return code !== 'ESRCH';
  }
  try {
    const args = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    return !args || sameDirectory(args.split('\0').at(-2) || '', dir);
  } catch {
    try {
      const { stdout } = await exec('ps', ['-ww', '-p', String(pid), '-o', 'args='], { timeout: 1200 });
      const path = stdout.trimEnd().match(/\/worker\.ts (.+)$/)?.[1];
      return !stdout.trim() || stdout.trimEnd().endsWith(' ' + dir) || !!path && sameDirectory(path, dir);
    } catch { return true; }
  }
}

const unverified = () => new Error('cannot verify previous agent');

// Detached workers lead their own process group. A surviving agent must
// still be in that group and run the configured command. Older snapshots
// lacked agentPid, so locate the candidate by group before checking it.
async function stopPreviousAgent(status: ProtocolStatus, launch: Pick<Launch, 'kind' | 'command' | 'args'>) {
  if (!status.pid || status.agentPid === 0) return;
  if (status.agentPid !== undefined && (!Number.isSafeInteger(status.agentPid) || status.agentPid <= 1)) throw unverified();
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM') return true;
      if (code === 'ESRCH') return false;
      throw unverified();
    }
  };
  if (status.agentPid && !alive(status.agentPid)) return;
  // A reused group leader PID cannot still have its old process group.
  if (!status.agentPid && alive(status.pid)) return;
  const inspect = async (pid?: number) => {
    const selector = pid ? ['-p', String(pid)] : ['-ax'];
    const { stdout } = await exec('ps', ['-ww', ...selector, '-o', 'pid=,pgid=,stat=,args='], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 })
      .catch(() => { if (pid && !alive(pid)) return { stdout: '' }; throw unverified(); });
    if (!stdout.trim() && (!pid || alive(pid))) throw unverified();
    return stdout.split('\n').flatMap(line => {
      const row = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
      if (!row) {
        if (pid && line.trim()) throw unverified();
        return [];
      }
      if (/^[ZX]/.test(row[3])) return [];
      if (pid && Number(row[1]) !== pid) throw unverified();
      if (Number(row[2]) !== status.pid) {
        if (pid) throw unverified();
        return [];
      }
      return [{ pid: Number(row[1]), args: row[4] }];
    });
  };
  const candidates = await inspect(status.agentPid);
  if (!candidates.length) return;
  const [{ pid, args }] = candidates;
  const command = launch.command || launch.kind;
  const words = args.split(' ');
  const commandMatches = words.slice(0, 2).some(word => word === command || !command.includes('/') && basename(word) === command);
  const target = launch.args ? args.endsWith(' ' + launch.args.join(' ')) : launch.kind === 'claude'
    ? !!status.nativeId && ['--session-id', '--resume'].some(flag => args.endsWith(' ' + flag + ' ' + status.nativeId))
    : args.endsWith(' app-server --listen stdio://');
  if (candidates.length !== 1 || pid <= 1 || !commandMatches || !target) throw unverified();
  try { process.kill(pid, 'SIGTERM'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; throw unverified(); }
  const deadline = Date.now() + 5000;
  while (alive(pid)) {
    if (Date.now() >= deadline) throw new Error('agent did not stop');
    await wait(50);
    if (!(await inspect(pid)).length) return;
  }
}

export async function waitProtocolStopped(store: Store, card: string) {
  const status = await protocolStatus(store, card);
  if (!status?.pid) return;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!await workerAlive(status.pid, protocolDir(store, card))) return;
    await wait(50);
  }
  throw new Error('worker did not stop');
}

export class WorkerRefusal extends Error {}

export async function protocolRequest(store: Store, card: string, command: Record<string, unknown>, timeout = 10000): Promise<any> {
  const path = socketOf(store, card);
  return new Promise((resolve, reject) => {
    const socket = createConnection(path); let input = '';
    let wrote = false;
    const failure = (error: Error) => reject(!wrote && command.cmd === 'send' ? new WorkerRefusal('session not running') : error);
    const timer = setTimeout(() => { socket.destroy(); failure(new Error('worker timeout')); }, timeout);
    socket.on('error', error => { clearTimeout(timer); failure(error); });
    socket.on('data', chunk => {
      input += chunk.toString('utf8');
      for (;;) {
        const at = input.indexOf('\n'); if (at < 0) break;
        const line = input.slice(0, at); input = input.slice(at + 1);
        try { const value = JSON.parse(line); if (value.id !== 1) continue; clearTimeout(timer); socket.end(); value.error ? reject(value.refused === true ? new WorkerRefusal(value.error) : new Error(value.error)) : resolve(value.result); return; }
        catch (error) { clearTimeout(timer); socket.destroy(); reject(error); return; }
      }
    });
    socket.on('connect', () => { if (!socket.destroyed) { wrote = true; socket.write(JSON.stringify({ id: 1, ...command }) + '\n'); } });
  });
}

export function liveProtocolStatus(store: Store, card: string): Promise<ProtocolStatus> {
  return protocolRequest(store, card, { cmd: 'status' }, 1200);
}

export async function protocolStatus(store: Store, card: string): Promise<ProtocolStatus | null> {
  try { return await liveProtocolStatus(store, card); }
  catch (error) {
    let saved: ProtocolStatus;
    try { saved = JSON.parse(await readFile(join(protocolDir(store, card), 'state.json'), 'utf8')); } catch { return null; }
    // Keep the original snapshot for reconciliation on resume. A timeout
    // alone proves neither the listener nor its worker is gone.
    const code = (error as NodeJS.ErrnoException).code;
    if ((code === 'ENOENT' || code === 'ECONNREFUSED') && saved?.state !== 'gone' && saved?.pid && saved.pid > 0 &&
        !await workerAlive(saved.pid, protocolDir(store, card))) {
      return { ...saved, state: 'gone', stopped: true, pending: undefined };
    }
    return saved;
  }
}

export async function startProtocol(store: Store, card: string, launch: Omit<Launch, 'card' | 'token'> & { token?: string }) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(card)) throw new Error('invalid card');
  const dir = protocolDir(store, card);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  let existing = await protocolStatus(store, card);
  if (existing) {
    if (!existing.stopped) {
      if (!existing.worker && (existing.state !== 'gone' || existing.pid && await workerAlive(existing.pid, dir))) {
        existing = await liveProtocolStatus(store, card);
      }
      if (existing.state !== 'gone') return existing;
      if (existing.worker) await protocolRequest(store, card, { cmd: 'stop' });
    }
    await waitProtocolStopped(store, card);
    // A deferred switch may already have cleared the old native ID.
    const previous = existing.nativeId ? launch : JSON.parse(await readFile(join(dir, 'launch.json'), 'utf8')) as Launch;
    await stopPreviousAgent({ ...existing, nativeId: existing.nativeId || store.cards[card]?.resumeId }, previous);
  }
  const token = launch.token || randomBytes(32).toString('hex');
  const config: Launch = { ...launch, card, token };
  await writeFile(join(dir, 'launch.json'), JSON.stringify(config), { mode: 0o600 });
  await chmod(join(dir, 'launch.json'), 0o600);
  const argv = [process.execPath, '--import', fileURLToPath(import.meta.resolve('tsx')), workerFile, dir];
  let fallback = 'FORJA_PROTOCOL_NO_SYSTEMD=1';
  if (process.env.FORJA_PROTOCOL_NO_SYSTEMD !== '1') {
    // The previous unit can still be stopping after its main PID exits.
    const unit = `forja-protocol-${card}-${randomBytes(4).toString('hex')}`;
    try {
      await exec('systemd-run', ['--user', '--quiet', `--unit=${unit}`, '--collect', '--property=Restart=no', '--working-directory', resolve(dir), ...argv]);
      fallback = '';
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stderr?: string };
      fallback = `systemd-run: ${failure.stderr?.trim().split('\n')[0] || failure.code || failure.message}`;
    }
  }
  if (fallback) {
    console.warn(`protocol ${card}: starting detached worker (${fallback})`);
    const child = spawn(argv[0], argv.slice(1), { cwd: resolve(dir), detached: true, stdio: 'ignore' });
    child.unref();
  }
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { await wait(100); try { const status = await protocolRequest(store, card, { cmd: 'status' }, 500); if (status.nativeId && status.state === 'idle') return status; } catch { /* startup */ } }
  throw new Error('worker did not start');
}

export async function wakeProtocol(store: Store, card: string, home?: string) {
  const launch = JSON.parse(await readFile(join(protocolDir(store, card), 'launch.json'), 'utf8')) as Launch;
  return startProtocol(store, card, home ? { ...launch, home } : launch);
}

/** Codex keeps conversations per account home: give another home this one, under the same relative path. An older
 * copy left there is replaced only when this conversation continues it. Null when it cannot move. */
export async function copyCodexRollout(path: string | undefined, from: string, to: string): Promise<string | null> {
  if (!path) return null;
  try {
    const inside = relative(await realpath(join(from, 'sessions')), await realpath(path));
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) return null;
    const target = join(to, 'sessions', inside), rows = await readFile(path);
    const older = await readFile(target).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (older && !rows.subarray(0, older.length).equals(older)) return null;
    if (older?.length !== rows.length) {
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const temporary = `${target}.${randomBytes(4).toString('hex')}.tmp`;
      await writeFile(temporary, rows, { mode: 0o600 });
      await rename(temporary, target);
    }
    return target;
  } catch { return null; }
}

export async function subscribeProtocol(store: Store, card: string, from: number, onEvent: (event: ProtocolEvent) => void, onEnd?: () => void): Promise<() => void> {
  const socket = createConnection(socketOf(store, card)); let input = '', subscribed = false;
  await new Promise<void>((resolve, reject) => {
    socket.on('error', reject);
    socket.on('data', chunk => {
      input += chunk.toString('utf8');
      while (input.includes('\n')) {
        const at = input.indexOf('\n'); const line = input.slice(0, at); input = input.slice(at + 1);
        try {
          const value = JSON.parse(line);
          if (value.id === 1) { if (value.error) reject(new Error(value.error)); else { subscribed = true; resolve(); } }
          else if (typeof value.seq === 'number') onEvent(value);
        } catch { /* ignored malformed journal line */ }
      }
    });
    socket.on('connect', () => socket.write(JSON.stringify({ id: 1, cmd: 'subscribe', from }) + '\n'));
    socket.on('close', () => { if (!subscribed) reject(new Error('worker closed')); });
  });
  // The worker going away (sleep, exit) ends the subscription; the caller decides whether to subscribe again.
  let ended = false;
  socket.on('close', () => { if (!ended) { ended = true; onEnd?.(); } });
  return () => { ended = true; socket.destroy(); };
}

export function protocolLogLine(event: Record<string, any>): string {
  if (event.type === 'user') return `> ${String(event.text || '')}\r\n`;
  if (event.type === 'final') return `${String(event.md || '')}\r\n`;
  if (event.type === 'item' && event.phase === 'start' && !/^(?:userMessage|agentMessage)$/i.test(String(event.item?.type || ''))) return `[tool] ${event.item?.name || event.item?.type || 'tool'}\r\n`;
  if (event.type === 'status') return `[state] ${event.state || 'unknown'}\r\n`;
  if (event.type === 'turn-end') return `[turn] ${event.status || 'ended'}\r\n`;
  if (event.type === 'task-notification') return `[task] ${event.status || 'updated'}${event.text ? `: ${event.text}` : ''}\r\n`;
  if (event.type === 'question' || event.type === 'permission') return `[${event.type}] waiting\r\n`;
  if (event.type === 'agent-exit') return `[state] exited\r\n`;
  return '';
}

export async function protocolLog(store: Store, card: string): Promise<string> {
  const dir = protocolDir(store, card);
  const lines: string[] = [];
  for (const file of ['events.jsonl.1', 'events.jsonl']) {
    const raw = await readFile(join(dir, file), 'utf8').catch(() => '');
    for (const line of raw.split('\n')) if (line) {
      try {
        const event = JSON.parse(line);
        const text = protocolLogLine(event).trimEnd(); if (text) lines.push(text);
      } catch { /* ignore */ }
    }
  }
  return lines.join('\r\n').slice(-1024 * 1024) + '\r\n';
}
