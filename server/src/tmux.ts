import { spawn } from 'node:child_process';
import type { Config } from './config.js';
import { tmuxArgs } from './config.js';

export interface Pane { session: string; sessionId: string; sessionCreated: string; id: string; pid: number; command: string; cols: number; rows: number; activity: number; windowActive: boolean; paneActive: boolean }
export const exactSessionTarget = (name: string) => `=${name}:`;
export async function tmux(config: Config, args: string[], input?: string | Buffer, timeout = 10000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('tmux', [...tmuxArgs(config), ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = []; const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on('data', data => out.push(data)); child.stderr.on('data', data => err.push(data));
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve(Buffer.concat(out).toString()) : reject(new Error(`tmux ${args[0]} failed: ${Buffer.concat(err).toString().trim()}`)); });
    child.stdin.end(input);
  });
}
export async function panes(config: Config): Promise<Pane[]> {
  let raw: string;
  try { raw = await tmux(config, ['list-panes', '-a', '-F', '#{session_name}\t#{session_id}\t#{session_created}\t#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{window_width}\t#{window_height}\t#{window_activity}\t#{window_active}\t#{pane_active}']); }
  catch (error) { if (String(error).includes('no server running') || String(error).includes('error connecting')) return []; throw error; }
  return raw.trim().split('\n').filter(Boolean).map(row => { const [session, sessionId, sessionCreated, id, pid, command, cols, rows, activity, windowActive, paneActive] = row.split('\t'); return { session, sessionId, sessionCreated, id, pid: Number(pid), command, cols: Number(cols), rows: Number(rows), activity: Number(activity), windowActive: windowActive === '1', paneActive: paneActive === '1' }; });
}
export async function paneText(config: Config, pane: string) { return tmux(config, ['capture-pane', '-p', '-t', pane]); }
const queues = new Map<string, Promise<void>>();
export function enqueuePane(pane: string, action: () => Promise<void>): Promise<void> {
  const next = (queues.get(pane) || Promise.resolve()).catch(() => {}).then(action);
  queues.set(pane, next);
  void next.finally(() => { if (queues.get(pane) === next) queues.delete(pane); }).catch(() => {});
  return next;
}
export function send(config: Config, pane: string, value: string) { return enqueuePane(pane, () => sendNow(config, pane, value)); }
async function sendNow(config: Config, pane: string, value: string) {
  const buffer = `forja-${Math.random().toString(36).slice(2)}`;
  await tmux(config, ['load-buffer', '-b', buffer, '-'], value);
  try { await tmux(config, ['paste-buffer', '-p', '-r', '-d', '-b', buffer, '-t', pane]); }
  catch (error) { await tmux(config, ['delete-buffer', '-b', buffer]).catch(() => {}); throw error; }
  await new Promise(resolve => setTimeout(resolve, 400));
  await tmux(config, ['send-keys', '-t', pane, 'Enter']);
}
const keys: Record<string, string> = { Escape: 'Escape', Up: 'Up', Down: 'Down', Left: 'Left', Right: 'Right', Enter: 'Enter', Tab: 'Tab', 'C-c': 'C-c', BSpace: 'BSpace' };
export async function key(config: Config, pane: string, name: string) { if (!Object.hasOwn(keys, name)) throw new Error('invalid key'); await enqueuePane(pane, () => tmux(config, ['send-keys', '-t', pane, keys[name]]).then(() => {})); }
