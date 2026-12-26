import { spawn } from 'node:child_process';
import type { Config } from './config.js';
import { tmuxArgs } from './config.js';

export interface Pane { session: string; sessionId: string; sessionCreated: string; id: string; pid: number; command: string; title: string; cols: number; rows: number; activity: number; windowActive: boolean; paneActive: boolean; path: string; dead?: boolean }
export const exactSessionTarget = (name: string) => `=${name}:`;
export async function tmux(config: Config, args: string[], input?: string | Buffer, timeout = 10000): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env }; delete env.TMUX; delete env.TMUX_PANE;
    // tmux replaces literal tab separators in list-panes formats with underscores under the C locale. Launchd
    // commonly supplies no locale, which makes the pane inventory unparsable and hides every new session.
    if (!/utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || '')) {
      if (env.LC_ALL) env.LC_ALL = 'C.UTF-8'; else env.LC_CTYPE = 'C.UTF-8';
    }
    const child = spawn('tmux', [...tmuxArgs(config), ...args], { stdio: ['pipe', 'pipe', 'pipe'], env });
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
  const list = () => tmux(config, ['list-panes', '-a', '-F', '#{session_name}\t#{session_id}\t#{session_created}\t#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{pane_title}\t#{window_width}\t#{window_height}\t#{window_activity}\t#{window_active}\t#{pane_active}\t#{pane_current_path}\t#{pane_dead}']);
  try {
    // When the last pane exits, the socket can close mid-inventory. Check
    // again before deciding whether a reserved name is occupied.
    raw = await list().catch(error => {
      if (!String(error).includes('server exited unexpectedly')) throw error;
      return list();
    });
  }
  catch (error) { if (String(error).includes('no server running') || String(error).includes('error connecting')) return []; throw error; }
  return raw.trim().split('\n').filter(Boolean).map(row => { const [session, sessionId, sessionCreated, id, pid, command, title, cols, rows, activity, windowActive, paneActive, path, dead] = row.split('\t'); return { session, sessionId, sessionCreated, id, pid: Number(pid), command, title, cols: Number(cols), rows: Number(rows), activity: Number(activity), windowActive: windowActive === '1', paneActive: paneActive === '1', path: path || '', dead: dead === '1' }; });
}
export async function paneText(config: Config, pane: string) { return tmux(config, ['capture-pane', '-p', '-t', pane]); }
const queues = new Map<string, Promise<void>>();
export function enqueuePane(pane: string, action: () => Promise<void>): Promise<void> {
  const next = (queues.get(pane) || Promise.resolve()).catch(() => {}).then(action);
  queues.set(pane, next);
  void next.finally(() => { if (queues.get(pane) === next) queues.delete(pane); }).catch(() => {});
  return next;
}
type FitClient = { pid: number; tty: string; desired: () => { cols: number; rows: number }; resize: (cols: number, rows: number) => void };
const fitClients = new Map<string, FitClient[]>();
export async function registerFitClient(config: Config, pane: string, pid: number, desired: FitClient['desired'], resize: FitClient['resize']): Promise<() => Promise<void>> {
  let tty = '';
  for (let attempt = 0; attempt < 30 && !tty; attempt++) {
    const clients = await tmux(config, ['list-clients', '-F', '#{client_pid}\t#{client_tty}']);
    tty = clients.split('\n').map(line => line.split('\t')).find(([clientPid]) => Number(clientPid) === pid)?.[1] || '';
    if (!tty) await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (!tty) throw new Error('fit client did not attach');
  const client = { pid, tty, desired, resize };
  fitClients.set(pane, [...(fitClients.get(pane) || []), client]);
  return async () => {
    const remaining = (fitClients.get(pane) || []).filter(item => item !== client);
    if (remaining.length) fitClients.set(pane, remaining); else fitClients.delete(pane);
  };
}
export async function claimFitClient(config: Config, pane: string, pid?: number) {
  const clients = fitClients.get(pane) || [];
  // Without a pid (a send or key from the HTTP API) the caller's screen is unknown: claim only when there is exactly one.
  const client = pid === undefined ? (clients.length === 1 ? clients[0] : undefined) : clients.find(item => item.pid === pid);
  if (!client) return;
  const { cols, rows } = client.desired();
  // From the client list, by tty: `display-message -c` expands client formats for the default target's client, which
  // is another screen whenever the most recent client is attached to another session.
  const clientSize = async () => {
    const raw = await tmux(config, ['list-clients', '-F', '#{client_tty}\t#{client_width}x#{client_height}']);
    return raw.split('\n').map(line => line.split('\t')).find(([tty]) => tty === client.tty)?.[1]?.trim() || '';
  };
  if (await clientSize() !== `${cols}x${rows}`) {
    client.resize(cols, rows);
    for (let attempt = 0; attempt < 20 && await clientSize() !== `${cols}x${rows}`; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
    if (await clientSize() !== `${cols}x${rows}`) throw new Error('fit client resize timed out');
  }
  // -K hands the key to this client as if typed there, so tmux makes it the latest client. A user key has no
  // terminal encoding and no binding: nothing reaches the pane, no key table is involved, and a pending Escape
  // typed just before is not disturbed (docs/runbook-fit-tmux.md).
  await tmux(config, ['send-keys', '-K', '-c', client.tty, 'User999']);
}
/** How text enters a pane. `paste`: one bracketed paste (a shell, Codex, any other agent). `typed`: the way Claude Code
 * takes typing. It folds a single paste longer than 800 characters or 3 lines into a "[Pasted text #N]" chip and sends
 * it as <pasted_content>, which tells the agent the user pasted the text rather than wrote it. So each line goes as
 * pastes too short to fold, with Ctrl+J (the CLI's newline key) between lines; an upload path still arrives as its own
 * paste and becomes an image. */
export type Delivery = 'paste' | 'typed';
/** At most this many UTF-16 units per typed paste: well under the CLI's 800, whole graphemes only. */
export const TYPED_CHUNK = 400;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
/** The pieces of a typed delivery: text without line breaks, `null` for each line break. */
export function typedPieces(value: string, limit = TYPED_CHUNK): Array<string | null> {
  const pieces: Array<string | null> = [];
  value.replace(/\r\n?/g, '\n').split('\n').forEach((line, index) => {
    if (index) pieces.push(null);
    let chunk = '';
    for (const { segment } of graphemes.segment(line)) {
      if (chunk && chunk.length + segment.length > limit) { pieces.push(chunk); chunk = ''; }
      chunk += segment;
    }
    if (chunk) pieces.push(chunk);
  });
  return pieces;
}
export function send(config: Config, pane: string, value: string, delivery: Delivery = 'paste') { return enqueuePane(pane, () => sendNow(config, pane, value, undefined, undefined, delivery)); }
/** A send checked twice inside one step of the pane's queue: `before` ahead of the paste, `beforeEnter` between the
 * paste and the Enter (it throws, and may clear what was pasted, when the screen no longer takes the text). */
export function guardedSend(config: Config, pane: string, value: string, guard: { before: () => Promise<void>; beforeEnter: () => Promise<void>; submitted?: (at: number) => Promise<boolean>; delivery?: Delivery }) { return enqueuePane(pane, async () => { await guard.before(); await sendNow(config, pane, value, guard.beforeEnter, guard.submitted, guard.delivery); }); }
/** Enter on text already in the box (Forge's own text left by an Enter that did not submit). */
export function guardedEnter(config: Config, pane: string, guard: { before: () => Promise<void>; submitted: (at: number) => Promise<boolean> }) { return enqueuePane(pane, async () => { await leaveMode(config, pane); await guard.before(); await enter(config, pane, guard.submitted); }); }
export function paste(config: Config, pane: string, value: string) { return enqueuePane(pane, async () => { await leaveMode(config, pane); await pasteBuffer(config, pane, value); await claimFitClient(config, pane); }); }
// A pane left in copy or view mode (a mouse wheel does that) would swallow the Enter that submits the text.
async function leaveMode(config: Config, pane: string) { if ((await tmux(config, ['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim() === '1') await tmux(config, ['send-keys', '-t', pane, '-X', 'cancel']); }
async function sendNow(config: Config, pane: string, value: string, beforeEnter?: () => Promise<void>, submitted?: (at: number) => Promise<boolean>, delivery: Delivery = 'paste') {
  await leaveMode(config, pane);
  if (delivery === 'typed') { for (const piece of typedPieces(value)) await (piece === null ? tmux(config, ['send-keys', '-t', pane, 'C-j']) : pasteBuffer(config, pane, piece)); }
  else await pasteBuffer(config, pane, value);
  await new Promise(resolve => setTimeout(resolve, 400));
  if (beforeEnter) await beforeEnter();
  await enter(config, pane, submitted);
}
// An Enter the CLI did not take leaves the text in the box: press it again, up to 3 times, like fleet-say.
async function enter(config: Config, pane: string, submitted?: (at: number) => Promise<boolean>) {
  const at = Date.now();
  let done = false;
  for (let i = 0; i < 4 && !done; i++) {
    await tmux(config, ['send-keys', '-t', pane, 'Enter']);
    done = !submitted || await submitted(at);
  }
  await claimFitClient(config, pane);
  if (!done) throw new Error('draft in composer');
}
const shells = ['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'nu', 'pwsh', 'powershell'];
export const atShell = (pane: Pane) => shells.includes(pane.command);
export function launchAtShell(config: Config, pane: Pane, value: string) {
  return enqueuePane(pane.id, async () => {
    if (!atShell(pane) || !/^%\d+$/.test(pane.id) || !Number.isSafeInteger(pane.pid)) throw new Error('screen blocked');
    await leaveMode(config, pane.id);
    await pasteBuffer(config, pane.id, value, pane.pid);
  });
}
async function pasteBuffer(config: Config, pane: string, value: string, shellPid?: number) {
  const buffer = `forja-${Math.random().toString(36).slice(2)}`;
  await tmux(config, ['load-buffer', '-b', buffer, '-'], value);
  try {
    if (shellPid === undefined) await tmux(config, ['paste-buffer', '-p', '-r', '-d', '-b', buffer, '-t', pane]);
    else {
      // The chooser and the pane queue can both outlive the shell. Check in
      // tmux at paste time and keep the launch text out of tmux's parser.
      const guard = `#{&&:#{==:#{pane_pid},${shellPid}},#{m/r:^(${shells.join('|')})$,#{pane_current_command}}}`;
      const blocked = await tmux(config, ['if-shell', '-F', '-t', pane, guard,
        `paste-buffer -p -r -d -b ${buffer} -t ${pane} ; send-keys -t ${pane} Enter`, 'display-message -p blocked']);
      if (blocked.trim()) throw new Error('screen blocked');
    }
  }
  catch (error) { await tmux(config, ['delete-buffer', '-b', buffer]).catch(() => {}); throw error; }
}
const keys: Record<string, string> = { Escape: 'Escape', Up: 'Up', Down: 'Down', Left: 'Left', Right: 'Right', Enter: 'Enter', Tab: 'Tab', BTab: 'BTab', 'C-c': 'C-c', 'C-o': 'C-o', 'C-t': 'C-t', 'C-b': 'C-b', 'C-d': 'C-d', 'C-x C-s': 'C-x C-s', BSpace: 'BSpace' };
export async function key(config: Config, pane: string, name: string) { if (!Object.hasOwn(keys, name)) throw new Error('invalid key'); await enqueuePane(pane, async () => { await leaveMode(config, pane); await tmux(config, ['send-keys', '-t', pane, ...keys[name].split(' ')]); await claimFitClient(config, pane); }); }
// Several keys after one guard, in one step of the pane's queue: nothing can reach the pane between the check and the keys.
export async function guardedKeys(config: Config, pane: string, names: string[], guard: () => Promise<void>) { if (!names.length || names.some(name => !Object.hasOwn(keys, name))) throw new Error('invalid key'); await enqueuePane(pane, async () => { await guard(); await leaveMode(config, pane); for (const name of names) await tmux(config, ['send-keys', '-t', pane, ...keys[name].split(' ')]); await claimFitClient(config, pane); }); }
/** A screen capture with its attributes (`-e`): the input box's placeholder is drawn dim, typed text is not. */
export async function paneScreen(config: Config, pane: string) { return tmux(config, ['capture-pane', '-p', '-e', '-t', pane]); }
// Keys a guarded step may press inside a dialog it opened itself (`s` keeps a /model choice to this session only).
const stepKeys = new Set(['Escape', 'Up', 'Down', 'Left', 'Right', 'Enter', 'BTab', 's']);
export interface PaneIo { type: (text: string, beforeEnter?: () => Promise<void>) => Promise<void>; press: (name: string) => Promise<void> }
/** One step of the pane's input queue: the guard, then whatever the steps type and press; nothing else reaches the
 * pane in between (a /model picker is opened, driven and closed inside one step). */
export async function paneStep<T>(config: Config, pane: string, guard: () => Promise<void>, steps: (io: PaneIo) => Promise<T>): Promise<T> {
  let result!: T;
  const io: PaneIo = {
    type: (value, beforeEnter) => sendNow(config, pane, value, beforeEnter),
    press: async name => { if (!stepKeys.has(name)) throw new Error('invalid key'); await tmux(config, ['send-keys', '-t', pane, name]); },
  };
  await enqueuePane(pane, async () => { await guard(); await leaveMode(config, pane); result = await steps(io); await claimFitClient(config, pane); });
  return result;
}
export async function guardedKey(config: Config, pane: string, name: string, guard: () => Promise<void>) { if (!Object.hasOwn(keys, name)) throw new Error('invalid key'); await enqueuePane(pane, async () => { await guard(); await leaveMode(config, pane); await tmux(config, ['send-keys', '-t', pane, ...keys[name].split(' ')]); await claimFitClient(config, pane); }); }
