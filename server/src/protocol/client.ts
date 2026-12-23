import { execFile, spawn } from 'node:child_process';
import { createConnection, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Store } from '../store.js';
import type { Launch } from './wire.js';

export type ProtocolStatus = { worker?: string; seq: number; nativeId?: string; nativePath?: string; state: 'busy' | 'waiting' | 'idle' | 'gone'; model: string; effort?: string; permissionMode?: Launch['permissionMode']; lastSaid: string; partials: Record<string, string>; partialKinds?: Record<string, 'text' | 'thinking'>; queued?: string[] | null; pending?: { requestId: string; type: 'permission' | 'question'; params: unknown }; uncertain?: boolean; stopped?: boolean; pid?: number; agentPid?: number; background?: number; limit?: unknown };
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

// A PID can belong to another thread after a restart. Only a positive
// mismatch or ESRCH proves this worker is gone.
async function workerAlive(pid: number, dir: string) {
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  try {
    const args = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    return !args || args.split('\0').includes(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    // No procfs (macOS). Use a fresh, untruncated ps row. A cached
    // process inventory could describe a previous owner of this PID.
    try {
      const { stdout } = await exec('ps', ['-ww', '-p', String(pid), '-o', 'args='], { timeout: 1200 });
      return !stdout.trim() || stdout.trimEnd().endsWith(' ' + dir);
    } catch { return true; }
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
  const existing = await protocolStatus(store, card);
  if (existing && !existing.stopped) {
    try { return await protocolRequest(store, card, { cmd: 'status' }, 500); }
    catch (error) {
      if (existing.state !== 'gone' || existing.pid && await workerAlive(existing.pid, dir)) throw error;
    }
  }
  if (existing?.stopped) await waitProtocolStopped(store, card);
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
