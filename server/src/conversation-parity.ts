import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, lstat, realpath, readdir, readlink } from 'node:fs/promises';
import { basename, dirname, join, extname, isAbsolute } from 'node:path';
import { getuid } from 'node:process';
import type { BoardService } from './cards.js';
import type { Config } from './config.js';
import { conversationFiles, readBounded, transcriptLaunchedUnits, type Launch } from './links.js';
import { laneUnitEvidence } from './work-active.js';
import { openCodexTurn, stopVerifiedOutput } from './work-active.js';
import { codexRollout } from './rollouts.js';
import { guardedKey, guardedKeys, guardedEnter, guardedSend, paneScreen, paneStep, tmux, type Delivery, type PaneIo } from './tmux.js';
import { claudeBypassEnabled, claudeRegistry, claudeRegistryActivity, processes, type Process } from './agents.js';
import { ClaudeNormalizer, normalizeClaude, normalizeCodex, claudeTaskNotice, clip, redact, queuedText } from '../../shared/transcript.mjs';
import { parseClaudeScreen, type ClaudeScreen, type PermissionMode } from './claude-screen.js';
import { parseCodexScreen } from './codex-screen.js';
import { claudeSetting, codexSetting, currentSetting } from './session-setting.js';
import { waitTargetFromCommand } from './stuck.js';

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
const DETAIL_EVENTS = 60;
const DETAIL_BYTES = 8 * 1024 * 1024;
type Row = Record<string, any>;
type Bound = { sessionId: string; path: string; home: string; pid?: number; paneId?: string };
type Spot = { offset: number; length: number };
const clean = (value: unknown, limit = MAX_DETAIL) => clip(String(value ?? ''), limit, limit);
const validId = (value: string) => /^[A-Za-z0-9_-]{1,100}$/.test(value);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
/** Codex's live queue is drawn above its composer; the rollout records these prompts only after delivery. */
function codexScreenQueue(screen: string, working: boolean, raw: boolean): string[] | null {
  const lines = screen.replace(ANSI, '').split('\n');
  const heading = lines.findIndex(line => /Messages to be submitted after next tool call/.test(line));
  if (heading < 0) return working ? null : [];
  const queue: string[] = [];
  for (const line of lines.slice(heading + 1)) {
    const entry = /^\s*↳\s*(.*)$/.exec(line);
    if (entry) { queue.push(entry[1]); continue; }
    if (!queue.length && line.trim()) continue; // the heading can wrap on an 80-column pane
    if (!line.trim()) break;
    if (queue.length && /^\s{4,}\S/.test(line)) queue[queue.length - 1] += ` ${line.trim()}`;
    else break;
  }
  if (!queue.length) return working ? null : [];
  return raw ? queue.filter(text => queuedText(text)) : queue.map(queuedText).filter(Boolean);
}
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
/** How long the input box may take to let go of a submitted text before Enter is pressed again. */
const SUBMIT_SHOW_MS = 1500;
// The CLI shows a long paste, an image path or a truncated paste as one of these tokens instead of the text; Codex
// shows a paste over 1,000 characters as "[Pasted Content N chars]" and still sends the whole text.
const PASTE_TOKEN = /\[(?:Pasted text #\d+(?: \+\d+ lines?)?|Image #\d+|\.\.\.Truncated text #\d+ \+\d+ lines\.\.\.|Pasted Content \d+ chars)\]/;

/** The pane's screen. A composer while the session's own registry (validated: pid, process start, pane) says busy is
 * a running turn whose status line Claude hides while text streams (claude-screen.ts). */
async function readScreen(config: Config, pane: string, source?: { home: string; pid?: number } | null, kind: 'claude' | 'codex' = 'claude') {
  const [text, state] = await Promise.all([paneScreen(config, pane), source?.pid ? claudeRegistry(source.home, source.pid, { id: pane }) : null]);
  return kind === 'codex' ? parseCodexScreen(text) : parseClaudeScreen(text, { busy: state === 'busy' });
}

/** The same, waiting up to PASTE_SHOW_MS while it shows nothing Forge knows: a redraw caught halfway is not a refusal.
 * A dialog is known and returns at once; no key is pressed here. */
async function settledScreen(config: Config, pane: string, source?: { home: string; pid?: number } | null, kind: 'claude' | 'codex' = 'claude') {
  const deadline = Date.now() + PASTE_SHOW_MS;
  let screen = await readScreen(config, pane, source, kind);
  while (screen.screen.kind === 'unknown' && Date.now() < deadline) { await wait(50); screen = await readScreen(config, pane, source, kind); }
  return screen;
}
const screenBlocked = (kind: string) => Object.assign(new Error('screen blocked'), { screen: kind });

/** Pasting a Codex $skill mention opens its completion popup. Escape keeps the
 * exact draft in the composer; confirmTyped then verifies it before Enter sends. */
async function closeCodexSkillCompletion(config: Config, pane: string, text: string, kind: 'claude' | 'codex') {
  if (kind !== 'codex' || !/(?:^|\s)\$[\w:-]+/.test(text)) return;
  const screen = (await paneScreen(config, pane)).replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, '');
  if (!/enter insert\s*·\s*esc close/i.test(screen) || (screen.match(/\[Skill\]/g) || []).length !== 1 || !screen.includes(text.slice(-80))) return;
  await tmux(config, ['send-keys', '-t', pane, 'Escape']);
  await wait(100);
}

/** Run right before the Enter that submits a pasted text: the screen must still be one that takes a message and show
 * what was pasted at the end of the input box. A dialog that opened meanwhile gets no key at all (any key would answer
 * it); a box that shows something else is cleared with the CLI's own Ctrl+U (delete to line start, then the newline)
 * when it was empty before the paste. Either way the Enter is not pressed. */
const squash = (value: string) => value.replace(/\s+/g, '');
/** Forge's own text in the box: all of it, or the tail a short pane shows of a long text (the box keeps its last rows). */
function ownText(draft: string, text: string) { const shown = squash(draft), sent = squash(text); return shown === sent || shown.length >= 40 && sent.endsWith(shown); }
/** What Forge typed, as the box shows it: the text itself, or with parts of it folded by the CLI into its own tokens
 * (an image path becomes `[Image #N]`, a long paste `[Pasted text #N +M lines]`). With a token in the box, the rest of
 * the box must be the end of what was typed; a box of tokens only is the whole text folded. */
export function ownTyped(draft: string, text: string) {
  if (ownText(draft, text)) return true;
  if (!PASTE_TOKEN.test(draft)) return false;
  // Tokens may sit anywhere (an image path typed between a file path and the text becomes "[Image #1]" mid-box): the
  // parts of the box between tokens are pieces of what was typed, in the same order, the last one ending it.
  const parts = draft.split(new RegExp(PASTE_TOKEN.source, 'g')).map(squash);
  const sent = squash(text);
  let end = sent.length;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (!part) continue;
    const at = i === parts.length - 1 ? (sent.slice(0, end).endsWith(part) ? end - part.length : -1) : end - part.length < 0 ? -1 : sent.lastIndexOf(part, end - part.length);
    if (at < 0) return false;
    end = at;
  }
  return true;
}
// Cleanup needs the whole text. The delivery matcher alone also accepts
// clipped tails and paste tokens. Only visual row breaks may split words.
function completeWrappedDraft(draft: string, text: string) {
  if (!draft.includes('\n') || !ownTyped(draft, text) || PASTE_TOKEN.test(draft)) return false;
  let rest = text;
  for (const row of draft.split('\n')) {
    if (!rest.startsWith(row)) return false;
    rest = rest.slice(row.length).trimStart();
  }
  return !rest;
}
async function confirmTyped(config: Config, pane: string, source: SendSource | null | undefined, text: string, kind: 'claude' | 'codex', idleOnly = false, switching = false) {
  const kinds = idleOnly ? ['composer'] : SENDABLE;
  const deadline = Date.now() + PASTE_SHOW_MS;
  for (;;) {
    // Only the model picker needs an idle turn. Finish any registry read before capturing the pane.
    const busy = idleOnly && source?.pid && await claudeRegistry(source.home, source.pid, { id: pane }) === 'busy';
    const raw = await paneScreen(config, pane);
    const screen = kind === 'codex' ? parseCodexScreen(raw) : parseClaudeScreen(raw, { busy: !!busy });
    if (kinds.includes(screen.screen.kind)) {
      if (screen.draft && (idleOnly ? screen.draft === text : ownTyped(screen.draft, text))) return;
      if (Date.now() >= deadline) {
        if (screen.draft && !switching) await clearBox(config, pane, source, screen, kinds, kind);
        throw new Error(idleOnly ? 'screen blocked' : 'text not confirmed');
      }
    } else if (screen.screen.kind !== 'unknown' || Date.now() >= deadline) throw screenBlocked(screen.screen.kind);
    await wait(50);
  }
}

/** Empties the input box with the CLI's own Ctrl+U, checking the screen after each. One press takes a visual row or a
 * line break and a scrolled box shows only its last rows, so it goes on while the box keeps changing: it stops when the
 * box is empty, another screen shows, or CLEAR_STUCK presses in a row change nothing. */
const CLEAR_STUCK = 20;
async function clearBox(config: Config, pane: string, source: { home: string; pid?: number } | null | undefined, screen: Awaited<ReturnType<typeof readScreen>>, kinds = SENDABLE, kind: 'claude' | 'codex' = 'claude', own?: string) {
  for (let same = 0; same < CLEAR_STUCK && screen.draft && kinds.includes(screen.screen.kind);) {
    const shown = screen.draft;
    if (own && !own.startsWith(shown)) break;
    await tmux(config, ['send-keys', '-t', pane, 'C-u']);
    await wait(60);
    screen = await settledScreen(config, pane, source, kind);
    same = screen.draft === shown ? same + 1 : 0;
  }
  return screen;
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

type Task = { id: string; kind: 'shell' | 'monitor' | 'agent' | 'lane'; toolEventId: string | null; label: string; status: 'running' | 'done' | 'failed' | 'stopped' | 'ended'; startedAt: string | null; endedAt?: string | null; durationMs?: number | null; elapsedMs: number | null; outputBytes: number | null; quietMs?: number | null; childId: string | null; outputFile?: string; result?: string; lane?: LaneFile; waitTarget?: string | null };
function taskTitle(part: Row) {
  const input = part.input || {};
  const value = [input.description, part.description, input.command, input.prompt, part.prompt, input.name, part.agent_name]
    .find(item => typeof item === 'string' && item.trim());
  return value ? String(value).replace(/\s+/g, ' ').trim().slice(0, 60) : '';
}
type Entry = { mtimeMs: number; size: number };
type LaneFile = { launch: Launch; rollout: string | null; answer: string | null; result: string | null };
type DetailRow = { row: Row; offset: number };
const detailWindows = new Map<string, { dev: number; ino: number; mtimeMs: number; size: number; end: number; start: number; consumed: number; rows: DetailRow[] }>();

/** A bounded tail ending at a record boundary, with one preceding oversized record retained. */
async function detailRows(handle: Awaited<ReturnType<typeof open>>, path: string, end: number) {
  const info = await handle.stat(), size = info.size;
  const key = `${path}:${end}`;
  const cached = detailWindows.get(key);
  if (cached && cached.size === size && cached.dev === info.dev && cached.ino === info.ino && cached.mtimeMs === info.mtimeMs) return cached;
  const result = { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, size, end, ...await readWindow(handle, end) };
  detailWindows.set(key, result);
  if (detailWindows.size > 4) detailWindows.delete(detailWindows.keys().next().value as string);
  return result;
}

async function readWindow(handle: Awaited<ReturnType<typeof open>>, end: number, minimum = 0, partial?: Buffer | null, bytes = DETAIL_BYTES) {
  let start = Math.max(minimum, end - bytes);
  let oversizedAtEdge = false;
  if (start > minimum) {
    // Seek back to the start of the record crossing the window edge. A 150 KB Read result must not erase its call.
    let at = start, found = false;
    while (at > minimum && start - at < MAX_ROW) {
      const from = Math.max(minimum, at - 65536);
      const probe = Buffer.alloc(at - from);
      await handle.read(probe, 0, probe.length, from);
      const nl = probe.lastIndexOf(10);
      if (nl >= 0) { start = from + nl + 1; found = true; break; }
      at = from;
    }
    if (!found && at === minimum && end - at <= DETAIL_BYTES + MAX_ROW) start = minimum;
    else if (!found) oversizedAtEdge = true;
  }
  if (partial === undefined && start && !oversizedAtEdge) {
    // A result can be the first record in the byte window. Keep nearby preceding calls so the normalizer can
    // attach that result; stop at a bounded context budget even if the preceding record is very large.
    const floor = Math.max(0, start - Math.min(1024 * 1024, DETAIL_BYTES + MAX_ROW - (end - start)));
    for (let records = 0; records < 32 && start > floor; records++) {
      let at = start - 1, previous = -1;
      while (at > floor) {
        const from = Math.max(floor, at - 65536), probe = Buffer.alloc(at - from);
        await handle.read(probe, 0, probe.length, from);
        const nl = probe.lastIndexOf(10);
        if (nl >= 0) { previous = from + nl + 1; break; }
        at = from;
      }
      if (previous < 0) { if (floor === 0) start = 0; break; }
      start = previous;
    }
  }
  return { start, ...await readRows(handle, start, end, oversizedAtEdge ? null : start === minimum ? partial : undefined) };
}

async function readRows(handle: Awaited<ReturnType<typeof open>>, start: number, end: number, partial?: Buffer | null) {
  let buffer = await readBounded(handle, end - start, start);
  if (partial?.length) { buffer = Buffer.concat([partial, buffer]); start -= partial.length; }
  let oversizedAtEdge = partial === null;
  const rows: DetailRow[] = [];
  let pos = 0;
  while (pos < buffer.length) {
    const nl = buffer.indexOf(10, pos);
    if (nl < 0) break;
    if (oversizedAtEdge || nl - pos > MAX_ROW) {
      rows.push({ row: { type: 'assistant', uuid: `oversized-${start + pos}`, message: { content: [{ type: 'text', text: 'Registro demasiado grande para mostrar' }] } }, offset: start + pos });
      oversizedAtEdge = false;
    } else if (nl > pos) { try { rows.push({ row: JSON.parse(buffer.subarray(pos, nl).toString('utf8')), offset: start + pos }); } catch { /* invalid record */ } }
    pos = nl + 1;
  }
  // A null tail skips the rest of an oversized record on the next append.
  const tail = oversizedAtEdge || buffer.length - pos > MAX_ROW ? null : Buffer.from(buffer.subarray(pos));
  return { rows, consumed: start + pos, tail };
}

const cursor = (n: number) => Buffer.from(String(n)).toString('base64url');
const olderCursor = (at: number, id: string) => Buffer.from(JSON.stringify([at, id])).toString('base64url');
function offset(value: string | null, size: number) {
  if (!value) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('invalid after');
  const decoded = Buffer.from(value, 'base64url').toString();
  if (!/^\d+$/.test(decoded)) throw new Error('invalid after');
  const n = Number(decoded);
  if (!Number.isSafeInteger(n) || n < 0 || n > size) throw new Error('invalid after');
  return n;
}
function older(value: string | null, size: number) {
  if (!value) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('invalid before');
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(value, 'base64url').toString()); } catch { throw new Error('invalid before'); }
  if (!Array.isArray(parsed) || parsed.length !== 2 || !Number.isSafeInteger(parsed[0]) || parsed[0] < 0 || parsed[0] > size || typeof parsed[1] !== 'string' || parsed[1].length > 300) throw new Error('invalid before');
  return { at: parsed[0] as number, id: parsed[1] as string };
}
type LiveDetail = { after: number; dev: number; ino: number; mtimeMs: number; kind: 'child' | 'lane'; header: string | null; claude?: InstanceType<typeof ClaudeNormalizer> };
const liveDetails = new Map<string, LiveDetail>();
const runWindows = new Map<string, { stamp: string; start: number; truncatedRuns: number }>();
async function lastShellRun(handle: Awaited<ReturnType<typeof open>>, path: string) {
  const info = await handle.stat();
  const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
  const cached = runWindows.get(path);
  if (cached?.stamp === stamp) return cached;
  const markers: number[] = [];
  const buffer = Buffer.alloc(65536);
  let from = 0, carry = Buffer.alloc(0), carryAt = 0;
  while (from < info.size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, info.size - from), from);
    if (!bytesRead) break;
    const bytes = Buffer.concat([carry, buffer.subarray(0, bytesRead)]);
    let lineAt = 0;
    for (let nl = bytes.indexOf(10); nl >= 0; nl = bytes.indexOf(10, lineAt)) {
      const line = bytes.subarray(lineAt, nl).toString('utf8');
      if (/^\[exited with code -?\d+\]$/.test(line)) markers.push(carryAt + nl + 1);
      lineAt = nl + 1;
    }
    carry = bytes.subarray(lineAt);
    carryAt += lineAt;
    if (carry.length > 128) { carryAt += carry.length - 128; carry = carry.subarray(-128); }
    from += bytesRead;
  }
  const latestIsLast = markers.at(-1) === info.size;
  const truncatedRuns = Math.max(0, markers.length - (latestIsLast ? 1 : 0));
  const start = truncatedRuns ? markers[truncatedRuns - 1] : 0;
  const value = { stamp, start, truncatedRuns };
  runWindows.set(path, value);
  if (runWindows.size > 64) runWindows.delete(runWindows.keys().next().value as string);
  return value;
}
function rememberLive(path: string, state: LiveDetail) {
  liveDetails.delete(path); liveDetails.set(path, state);
  if (liveDetails.size > 16) liveDetails.delete(liveDetails.keys().next().value as string);
}
async function firstPrompt(handle: Awaited<ReturnType<typeof open>>) {
  const size = (await handle.stat()).size;
  for (let length = Math.min(size, 256 * 1024); length > 0; length = Math.min(size, MAX_ROW, length * 2)) {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    const records = buffer.toString('utf8').split('\n').slice(0, -1).flatMap(line => { try { return [{ ...JSON.parse(line), isSidechain: false }]; } catch { return []; } });
    const prompt = normalizeClaude(records).events.find((event: Row) => event.k === 'user')?.text;
    if (typeof prompt === 'string') return prompt;
    if (length === size || length === MAX_ROW) break;
  }
  return null;
}
const laneRollouts = new Map<string, string>();
async function artifactText(path: string | null, max = 128 * 1024) {
  if (!path || !isAbsolute(path)) return null;
  const handle = await safeFile(path, dirname(path));
  if (!handle) return null;
  try {
    const size = (await handle.stat()).size;
    const head = Buffer.alloc(Math.min(size, max / 2));
    await handle.read(head, 0, head.length, 0);
    if (size <= head.length) return head.toString('utf8');
    const tail = Buffer.alloc(Math.min(size - head.length, max / 2));
    await handle.read(tail, 0, tail.length, size - tail.length);
    return `${head.toString('utf8')}\n${tail.toString('utf8')}`;
  } finally { await handle.close(); }
}
async function laneArtifact(alias: string | null, launch: Launch, startedAt: number) {
  if (!alias || !isAbsolute(alias) || !['.log', '.answer', '.txt', '.md'].includes(extname(alias))) return null;
  const folder = dirname(alias), extension = extname(alias), stem = basename(alias).slice(0, -extension.length);
  const scoped = launch.runId ? join(folder, `${stem}.${launch.runId}${extension}`) : null;
  if (scoped) {
    const actual = scoped;
    const handle = await safeFile(actual, folder);
    if (handle) { await handle.close(); return actual; }
    return null;
  }
  // Legacy aliases are mutable. Only a unique file born with this unit can be attributed to it.
  const names = await readdir(folder).catch(() => [] as string[]);
  const candidates: string[] = [];
  for (const name of names) {
    if (!name.startsWith(stem + '.') || !name.endsWith(extension)) continue;
    const path = join(folder, name);
    const info = await lstat(path).catch(() => null);
    if (info?.isFile() && !info.isSymbolicLink() && Math.abs(info.birthtimeMs - startedAt) <= 5000) candidates.push(path);
  }
  if (candidates.length !== 1) return null;
  const handle = await safeFile(candidates[0], folder);
  if (!handle) return null;
  await handle.close(); return candidates[0];
}
async function laneRollout(home: string, launch: Launch, session: string | null, start: number) {
  if (!isAbsolute(home) || !session || !/^[0-9a-f-]{36}$/i.test(session)) return null;
  const root = join(home, 'sessions');
  for (const delta of [-86400000, 0, 86400000]) {
    const date = new Date(start + delta);
    const day = join(root, String(date.getUTCFullYear()), String(date.getUTCMonth() + 1).padStart(2, '0'), String(date.getUTCDate()).padStart(2, '0'));
    for (const name of await readdir(day).catch(() => [] as string[])) {
      if (!name.startsWith('rollout-') || !name.endsWith(`${session}.jsonl`)) continue;
      const path = join(day, name), handle = await safeFile(path, root);
      if (!handle) continue;
      try {
        const end = await lineEnd(handle, 0, (await handle.stat()).size, 256 * 1024);
        if (end < 0) continue;
        const bytes = Buffer.alloc(end); await handle.read(bytes, 0, end, 0);
        const meta = JSON.parse(bytes.toString('utf8'));
        const at = Date.parse(meta.timestamp || meta.payload?.timestamp);
        if (meta.type === 'session_meta' && (meta.payload?.id === session || meta.payload?.session_id === session) && at >= start - 5000 && at <= Date.now() + 5000) return path;
      } catch { /* candidate did not belong to this launch */ }
      finally { await handle.close(); }
    }
  }
  return null;
}
type LaneInfo = { status: Task['status']; file: LaneFile; startedAt: number; endedAt: number | null; active: boolean };
const laneChecks = new Map<string, { at: number; active: boolean; value: LaneInfo | null; final: boolean; pending?: Promise<LaneInfo | null> }>();
const lanePassCursor = new Map<string, number>();
const lanePassAt = new Map<string, number>();
let laneChecking = 0;
const laneWaiters: (() => void)[] = [];
// `fresh`: the lane someone has open is read on every pass, so its end shows at once; the rest are reread every 5 s.
async function checkedLane(launch: Launch, fresh = false): Promise<LaneInfo | null> {
  const key = `${launch.unit}:${launch.calledAt}`;
  const prior = laneChecks.get(key);
  if (prior?.pending) return prior.pending;
  const old = Date.now() - launch.calledAt > 86400000;
  if (prior && (prior.final || !fresh && Date.now() - prior.at < (old ? 600000 : 5000))) return prior.value;
  const pending = (async () => {
    if (laneChecking >= 4) await new Promise<void>(resolve => laneWaiters.push(resolve));
    laneChecking++;
    try { return await laneFile(launch); }
    finally { laneChecking--; laneWaiters.shift()?.(); }
  })();
  laneChecks.set(key, { at: Date.now(), active: true, value: prior?.value || null, final: false, pending });
  const value = await pending;
  laneChecks.set(key, { at: Date.now(), active: value?.active ?? true, value, final: value?.status === 'done' || value?.status === 'failed' || value?.status === 'ended' && !value.active });
  if (laneChecks.size > 2048) laneChecks.delete(laneChecks.keys().next().value as string);
  return value;
}
async function laneFile(launch: Launch): Promise<LaneInfo | null> {
  const unit = await laneUnitEvidence(launch.unit);
  if (!unit || unit.startedAt < launch.calledAt - 5000 || unit.startedAt > launch.answeredAt + 5000) return null;
  const log = await laneArtifact(launch.log, launch, unit.startedAt);
  const logText = await artifactText(log);
  const answer = await laneArtifact(launch.answer, launch, unit.startedAt);
  const answerText = await artifactText(answer, MAX_DETAIL);
  const marker = logText?.match(new RegExp(`(?:^|\\n)${(launch.name || launch.unit).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} EXIT:(\\d+)(?:\\s|$)`, 'm'));
  const home = logText?.match(/(?:^|\n)cx: attempt=\d+ home=(\/[^\s]+)/)?.[1] || null;
  const session = logText?.match(/session id:\s*([0-9a-f-]{36})/i)?.[1] || null;
  const rolloutKey = `${launch.unit}:${unit.startedAt}`;
  let rollout = unit.rollout || laneRollouts.get(rolloutKey) || null;
  if (!rollout && home) rollout = await laneRollout(home, launch, session, unit.startedAt);
  if (rollout) {
    const root = rollout.split('/sessions/')[0];
    const handle = root && await safeFile(rollout, join(root, 'sessions'));
    if (handle) { await handle.close(); laneRollouts.set(rolloutKey, rollout); }
    else rollout = null;
  }
  const status = unit.active && unit.codexPid ? 'running' : marker ? Number(marker[1]) === 0 ? 'done' : 'failed' : answerText?.trim() ? 'done' : unit.failed ? 'failed' : 'ended';
  return { status, file: { launch, rollout, answer, result: status === 'running' ? null : answerText?.trim() ? clean(answerText, MAX_DETAIL) : null }, startedAt: unit.startedAt, endedAt: unit.endedAt, active: unit.active };
}
async function rolloutPrompt(handle: Awaited<ReturnType<typeof open>>) {
  const size = (await handle.stat()).size;
  const length = Math.min(size, 2 * 1024 * 1024);
  const buffer = Buffer.alloc(length);
  await handle.read(buffer, 0, length, 0);
  const records = buffer.toString('utf8').split('\n').slice(0, -1).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  const prompt = normalizeCodex(records).events.find((event: Row) => event.k === 'user')?.text;
  return typeof prompt === 'string' ? prompt : null;
}
async function laneDetail(task: Task, after: string | null, before: string | null, limitEvents: number) {
  const path = task.lane?.rollout;
  const base = { taskId: task.id, source: 'laneRollout' as const, header: null as string | null, result: task.lane?.result || null,
    before: null as string | null, after: cursor(0), hasMore: false, eof: task.status !== 'running', truncated: false, status: task.status, observedAt: new Date().toISOString() };
  if (!path) return { ...base, events: task.status === 'failed' ? [{ k: 'error', id: `e:${task.id}:0`, text: 'El carril terminó con error; no hay registro de pasos disponible.' }] : [] };
  const root = path.split('/sessions/')[0];
  const handle = root && await safeFile(path, join(root, 'sessions'));
  if (!handle) return { ...base, events: task.status === 'failed' ? [{ k: 'error', id: `e:${task.id}:0`, text: 'El carril terminó con error; no hay registro de pasos disponible.' }] : [] };
  try {
    const info = await handle.stat(), size = info.size;
    const previous = older(before, size), streamed = offset(after, size);
    if (previous !== null && streamed !== null) throw new Error('invalid cursor');
    const live = liveDetails.get(path);
    if (streamed !== null && live?.kind === 'lane' && live.dev === info.dev && live.ino === info.ino && live.after === streamed && (size > streamed || live.mtimeMs === info.mtimeMs)) {
      const append = size - streamed <= DETAIL_BYTES + MAX_ROW && await readRows(handle, streamed, size);
      if (append) {
        live.after = append.consumed;
        live.mtimeMs = info.mtimeMs;
        const events = normalizeCodex(append.rows.map(item => ({ ...item.row, __forjaOffset: item.offset }))).events.filter((event: Row) => event.k !== 'thinking');
        return { ...base, header: live.header, events, after: cursor(append.consumed) };
      }
    }
    const last = previous ? await lineEnd(handle, previous.at, size, MAX_ROW) : -1;
    const end = previous ? last < 0 ? size : last + 1 : size;
    const window = await detailRows(handle, path, end);
    const normalized = normalizeCodex(window.rows.map(item => ({ ...item.row, __forjaOffset: item.offset }))).events.filter((event: Row) => event.k !== 'thinking');
    const eventOffset = (event: Row) => Number(String(event.id).split(':')[1]);
    const previousIndex = previous ? normalized.findIndex((event: Row) => event.id === previous.id) : -1;
    const eligible = normalized.filter((event: Row, index: number) => Number.isSafeInteger(eventOffset(event)) && (previous === null || (previousIndex >= 0 ? index < previousIndex : eventOffset(event) < previous.at)) && (streamed === null || eventOffset(event) >= streamed));
    const events = streamed !== null ? eligible : eligible.slice(-limitEvents);
    const first = events[0] ? eventOffset(events[0]) : null;
    const header = await rolloutPrompt(handle);
    if (previous === null && streamed === null) rememberLive(path, { after: window.consumed, dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, kind: 'lane', header });
    return { ...base, header, events, before: first === null ? null : olderCursor(first, events[0].id), after: cursor(window.consumed),
      hasMore: eligible.length > events.length || window.start > 0, truncated: window.start > 0 };
  } finally { await handle.close(); }
}

/**
 * What the parity routes need from one transcript, kept up to date by reading only the bytes appended since the last
 * pass (the first pass reads the last 8 MiB): actual model, effort, queued count, the background tasks and the byte
 * offsets of tool calls and results. Task directories are listed again only when their mtime changes, and each new
 * file is checked once.
 */
class TranscriptIndex {
  dev = -1; ino = -1; start = 0; offset = 0;
  model: string | null = null; configuredModel: string | null = null; modelSelected = false; effort: string | null = null; queue: { raw: string; text: string; at: string | null }[] = [];
  tasks = new Map<string, Task>();
  calls = new Map<string, { id: string; eventId: string; label: string; startedAt: string | null; waitTarget: string | null }>();
  stops = new Map<string, string>();
  events = new Map<string, Spot>();
  results = new Map<string, Spot>();
  /** The newest row time seen (a blob row has none of its own). */
  lastAt: string | null = null;
  lastReplyAt?: string;
  dirs = new Map<string, { mtimeMs: number; entries: Map<string, Entry> }>();
  private busy: Promise<void> | null = null;
  constructor(readonly path: string) {}

  update() { if (!this.busy) this.busy = this.read().finally(() => { this.busy = null; }); return this.busy; }

  private reset(dev: number, ino: number, size: number) {
    Object.assign(this, { dev, ino, start: Math.max(0, size - TAIL), model: null, configuredModel: null, modelSelected: false, effort: null, queue: [] });
    this.lastReplyAt = undefined;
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
    if (row.type === 'user' && /^\[Request interrupted by user/.test(typeof row.message?.content === 'string' ? row.message.content : '')) {
      for (const task of this.tasks.values()) if (task.status === 'running' && task.kind === 'agent') { task.status = 'failed'; task.endedAt = row.timestamp || null; }
    }
    if (typeof row.timestamp === 'string') this.lastAt = row.timestamp;
    // The CLI's copy of what it sent the model: a foreground subagent cut by a new message has its only result here,
    // "[Tool result missing due to internal error]" with is_error (measured 2026-11-30); it ended, failed.
    if (row.type === 'api-request-blob' && row.message?.role === 'user') for (const part of Array.isArray(row.message.content) ? row.message.content : []) {
      if (part?.type !== 'tool_result' || !part.is_error || !/Tool result missing due to internal error|\[Request interrupted by user/i.test(typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? ''))) continue;
      const call = this.calls.get(part.tool_use_id);
      const task = call ? this.tasks.get(call.id) : undefined;
      if (task?.status === 'running') { task.status = 'failed'; task.endedAt = this.lastAt; }
    }
    const spot = { offset, length: bytes.length };
    const changed = claudeSetting(row);
    if (changed) {
      if (changed.model) { this.configuredModel = changed.model; this.modelSelected = true; }
      // A model selection can select its own effort. A bare confirmation does not prove the old level survived.
      if ('effort' in changed) this.effort = changed.effort ?? null;
    } else if (row.type === 'assistant' && typeof row.effort === 'string') { this.effort = row.effort; this.modelSelected = false; }
    if (row.type === 'queue-operation') {
      if (row.operation === 'enqueue' && typeof row.content === 'string') this.queue.push({ raw: row.content, text: queuedText(row.content), at: typeof row.timestamp === 'string' ? row.timestamp : null });
      if (row.operation === 'dequeue') this.queue.shift();
      if (row.operation === 'remove' && typeof row.content === 'string') {
        const at = this.queue.findIndex(item => item.raw === row.content);
        if (at >= 0) this.queue.splice(at, 1);
      }
    }
    if (row.type === 'assistant') {
      const model = row.message?.model;
      if (row.timestamp && !row.isApiErrorMessage && model !== '<synthetic>' && Array.isArray(row.message?.content)
        && row.message.content.some((part: Row) => part?.type === 'text' && part.text?.trim())) this.lastReplyAt = row.timestamp;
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
        const label = taskTitle(part);
        const waitTarget = waitTargetFromCommand(String(part.input?.command || ''));
        remember(this.calls, id, { id, eventId, label, startedAt: row.timestamp || null, waitTarget });
        // a Monitor always runs in the background (its input has no run_in_background flag)
        if (label && (part.name === 'Agent' || part.name === 'Task' || part.name === 'Monitor' || part.input?.run_in_background)) this.tasks.set(id, { id, kind: part.name === 'Agent' || part.name === 'Task' ? 'agent' : part.name === 'Monitor' ? 'monitor' : 'shell', toolEventId: eventId, label, status: 'running', startedAt: row.timestamp || null, elapsedMs: null, outputBytes: null, childId: null, waitTarget });
      }
    }
    if (row.type === 'user') for (const part of Array.isArray(row.message?.content) ? row.message.content : []) if (part?.type === 'tool_result') {
      if (typeof part.tool_use_id === 'string') remember(this.results, part.tool_use_id, spot);
      const stopped = this.stops.get(part.tool_use_id);
      if (stopped && !part.is_error) {
        const target = this.tasks.get(stopped);
        if (target) { target.status = 'stopped'; target.endedAt = row.timestamp || null; }
      }
      const call = this.calls.get(part.tool_use_id); if (!call) continue;
      const result = row.toolUseResult || {};
      const bg = taskIdFrom(result.backgroundTaskId || result.agentId || result.taskId); // Monitor results carry taskId
      let task = this.tasks.get(call.id);
      if (bg && !task && call.label) { task = { id: bg, kind: 'shell', toolEventId: call.eventId, label: call.label, status: 'running', startedAt: call.startedAt, elapsedMs: null, outputBytes: null, childId: null, waitTarget: call.waitTarget }; this.tasks.set(bg, task); }
      if (bg && task) { this.tasks.delete(call.id); task.id = bg; task.childId = task.kind === 'agent' ? bg : null; this.tasks.set(bg, task); }
      const item = bg ? this.tasks.get(bg) : task;
      if (item && typeof result.outputFile === 'string') item.outputFile = result.outputFile;
      if (item && (part.is_error || result.status === 'completed' || result.status === 'failed' || result.status === 'killed')) { item.status = part.is_error || result.status === 'failed' || /\[Request interrupted by user\]|Tool result missing due to internal error/i.test(typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? '')) ? 'failed' : result.status === 'killed' ? 'stopped' : 'done'; item.endedAt = row.timestamp || null; }
    }
    // A session can sleep with a task notification still queued, before the CLI writes a user turn.
    const notice = claudeTaskNotice(row.type === 'queue-operation' && row.operation === 'enqueue'
      ? { type: 'user', message: { content: row.content } } : row);
    if (notice) {
      const item = this.tasks.get(notice.id || '') || [...this.tasks.values()].find(task => task.toolEventId === this.calls.get(notice.tool || '')?.eventId);
      if (item) {
        item.status = notice.status === 'completed' ? 'done' : notice.status === 'failed' ? 'failed' : notice.status === 'killed' || notice.status === 'stopped' ? 'stopped' : item.status;
        if (item.status !== 'running') item.endedAt = row.timestamp || null;
        if (notice.result) item.result = clean(notice.result, MAX_DETAIL);
      }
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
    const names = await readdir(root).catch(() => [] as string[]);
    for (let at = 0; at < names.length; at += 64) {
      const batch = await Promise.all(names.slice(at, at + 64).map(async name => ({ name, item: await lstat(join(root, name)).catch(() => null) })));
      for (const { name, item } of batch) if (item?.isFile() && !item.isSymbolicLink()) entries.set(name, { mtimeMs: item.mtimeMs, size: item.size });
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
  if (!index) { index = new TranscriptIndex(path); indexes.set(path, index); if (indexes.size > 64) indexes.delete(indexes.keys().next().value as string); }
  else { indexes.delete(path); indexes.set(path, index); }
  await index.update();
  return index;
}

async function liveShellFiles(pid?: number, snapshot?: Process[]) {
  const active = new Set<string>();
  if (!pid) return active;
  const all = snapshot || await processes([pid]);
  const byParent = new Map<number, Process[]>();
  for (const child of all) byParent.set(child.ppid, [...(byParent.get(child.ppid) || []), child]);
  const descendants: Process[] = [], pending = [pid];
  while (pending.length) for (const child of byParent.get(pending.shift()!) || []) { descendants.push(child); pending.push(child.pid); }
  for (const child of descendants) {
    if (child.pid === pid) continue;
    for (const fd of ['1', '2']) {
      const path = await readlink(`/proc/${child.pid}/fd/${fd}`).catch(() => '');
      if (path.endsWith('.output')) active.add(path);
    }
  }
  return active;
}

async function shellExit(path: string, root: string): Promise<0 | 1 | null> {
  const handle = await safeFile(path, root);
  if (!handle) return null;
  try {
    const size = (await handle.stat()).size;
    const bytes = Buffer.alloc(Math.min(size, 512));
    await handle.read(bytes, 0, bytes.length, size - bytes.length);
    const marker = /(?:^|\n)\[exited with code (-?\d+)\]\s*$/.exec(bytes.toString('utf8'));
    return marker ? Number(marker[1]) === 0 ? 0 : 1 : null;
  } finally { await handle.close(); }
}

async function sidechainInterrupted(path: string, root: string): Promise<boolean> {
  const handle = await safeFile(path, root);
  if (!handle) return false;
  try {
    const size = (await handle.stat()).size;
    const length = Math.min(size, 64 * 1024);
    const bytes = Buffer.alloc(length);
    await handle.read(bytes, 0, length, size - length);
    const lines = bytes.toString('utf8').split('\n').slice(-8);
    return lines.some(line => {
      try {
        const row = JSON.parse(line);
        const content = row?.message?.content;
        // (the CLI writes the interruption as a text block in a real sidechain, measured 2026-11-30)
        return row.type === 'user' && (typeof content === 'string' ? /\[Request interrupted by user\]/.test(content) : Array.isArray(content) && content.some(part => part?.type === 'text' && /\[Request interrupted by user\]/.test(String(part.text ?? '')) || part?.type === 'tool_result' && part.is_error && /Tool result missing due to internal error/i.test(typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? ''))));
      } catch { return false; }
    });
  } finally { await handle.close(); }
}

/** Every task of the session, the transcript's first; finished ones newest first. */
async function inventory(file: Bound, config: Config, snapshot?: Process[], watched?: string) {
  const index = await indexed(file.path);
  const activity = file.pid && file.paneId ? await claudeRegistryActivity(file.home, file.pid, file.paneId) : null;
  const activeShells = await liveShellFiles(activity ? file.pid : undefined, snapshot);
  const [shells, agents] = await Promise.all([index.entries(taskRoot(file)), index.entries(childRoot(file))]);
  const fileOf = (task: Task) => task.kind === 'agent' ? agents.get(`agent-${task.childId || task.id}.jsonl`) : shells.get(`${task.id}.output`) || (task.outputFile && dirname(task.outputFile) === taskRoot(file) ? shells.get(basename(task.outputFile)) : undefined);
  const all: (Task & { recency: number })[] = [];
  for (const task of index.tasks.values()) {
    const entry = fileOf(task);
    const taskStart = Date.parse(task.startedAt || '');
    let status = task.status, endedAt = task.endedAt || null;
    const path = task.kind === 'agent' ? join(childRoot(file), `agent-${task.childId || task.id}.jsonl`) : task.outputFile && dirname(task.outputFile) === taskRoot(file) ? task.outputFile : join(taskRoot(file), `${task.id}.output`);
    if (status === 'running' && task.kind === 'agent' && entry && await sidechainInterrupted(path, childRoot(file))) { status = 'failed'; endedAt = new Date(entry.mtimeMs).toISOString(); }
    const shellLive = (task.kind === 'shell' || task.kind === 'monitor') && activeShells.has(path);
    if (status === 'running') {
      const live = task.kind === 'shell' || task.kind === 'monitor' ? shellLive
        // a subagent or lane call with no completion record is running while the Claude process that launched it lives
        // (the parent may sit idle waiting for it); one launched by an earlier process of this session cannot be
        : !!activity && Number.isFinite(taskStart) && taskStart >= activity.startedAt - 5000;
      if (!live) {
        const info = entry ? await lstat(path).catch(() => null) : null;
        const exit = (task.kind === 'shell' || task.kind === 'monitor') && info?.isFile() && info.mtimeMs + 1000 >= taskStart ? await shellExit(path, taskRoot(file)) : null;
        status = exit === 0 ? 'done' : exit === 1 ? 'failed' : 'ended';
        endedAt = exit !== null && info?.isFile() ? new Date(info.mtimeMs).toISOString() : null;
      }
    }
    const durationMs = endedAt && Number.isFinite(taskStart) ? Math.max(0, Date.parse(endedAt) - taskStart) : null;
    all.push({ ...task, status, endedAt, durationMs, outputBytes: entry ? entry.size : null, quietMs: entry ? Math.max(0, Date.now() - entry.mtimeMs) : null, recency: taskStart || entry?.mtimeMs || 0 });
  }
  if (file.pid || file.sessionId) {
    const launches = await transcriptLaunchedUnits(config, file.home, file.pid, true, file.sessionId);
    const eligible = launches.filter(launch => Date.now() - launch.calledAt <= 86400000 || !laneChecks.get(`${launch.unit}:${launch.calledAt}`)?.final);
    const recent = eligible.filter(launch => Date.now() - launch.calledAt <= 86400000);
    const candidates = [...recent, ...eligible.filter(launch => Date.now() - launch.calledAt > 86400000)];
    if (Date.now() - (lanePassAt.get(file.path) || 0) >= 1000) {
      lanePassAt.set(file.path, Date.now());
      const cursor = lanePassCursor.get(file.path) || 0;
      const selected = candidates.slice(cursor, cursor + 16);
      lanePassCursor.set(file.path, cursor + 16 >= candidates.length ? 0 : cursor + 16);
      await Promise.all(selected.map(launch => checkedLane(launch)));
    }
    const open = watched ? launches.find(launch => launch.unit === watched) : undefined;
    if (open) await checkedLane(open, true);
    const lanes = launches.map(launch => ({ launch, info: laneChecks.get(`${launch.unit}:${launch.calledAt}`)?.value || null }));
    for (const { launch, info } of lanes) if (info && !all.some(item => item.id === launch.unit)) all.push({
      id: launch.unit, kind: 'lane', toolEventId: null, label: clean(`${launch.unit}${launch.name ? ` · ${launch.name}` : ''}`, 140),
      status: info.status, startedAt: new Date(info.startedAt).toISOString(), endedAt: info.endedAt ? new Date(info.endedAt).toISOString() : null, elapsedMs: null, outputBytes: null,
      childId: null, lane: info.file, quietMs: info.file.launch.log ? await lstat(info.file.launch.log).then(file => Math.max(0, Date.now() - file.mtimeMs), () => null) : null, recency: info.startedAt,
    });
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
  async switchInput(id: string) {
    const card = this.board.card(id), pane = this.board.pane(id);
    if (!card || !pane || !card.agent || !['claude', 'codex'].includes(card.agent)) throw new Error('no pane');
    const kind = card.agent as 'claude' | 'codex';
    const source = this.board.conversationSource(id);
    const screen = await readScreen(this.config, pane.id, source, kind);
    const status = await this.status(id, true);
    const rows = kind === 'claude' && source ? (await indexed((await bound(this.board, id)).path)).queue.filter(item => item.text) : [];
    return { pane: pane.id, kind, screen, queued: rows.length ? rows.map(item => item.raw) : status.queued || [], queuedAt: rows.map(item => item.at), queuedCount: status.queuedCount ?? 0 };
  }
  async prepareSwitch(id: string, keep: (lines: { text: string }[]) => Promise<void>) {
    const first = await this.switchInput(id);
    await keep(first.queued.map(text => ({ text })));
    let interrupted = false;
    let current = first.screen;
    if (DIALOGS.includes(current.screen.kind)) {
      interrupted = current.screen.kind !== 'menu';
      await tmux(this.config, ['send-keys', '-t', first.pane, 'Escape']);
      const dismissBy = Date.now() + 3000;
      while (Date.now() < dismissBy) {
        current = (await this.switchInput(id)).screen;
        if (!DIALOGS.includes(current.screen.kind)) break;
        await wait(100);
      }
      if (DIALOGS.includes(current.screen.kind)) throw new Error('dismiss: dialog open');
    }
    if (current.screen.kind === 'running') {
      await tmux(this.config, ['send-keys', '-t', first.pane, 'Escape']);
      interrupted = true;
    }
    const deadline = Date.now() + 12000;
    let lastInterrupt = Date.now();
    while (Date.now() < deadline) {
      current = (await this.switchInput(id)).screen;
      if (current.screen.kind !== 'running') break;
      // Claude can start the next queued owner turn as soon as Escape interrupts the current
      // one. Interrupt that turn too, while retaining the queue captured before the first key.
      if (Date.now() - lastInterrupt >= 1500) {
        await tmux(this.config, ['send-keys', '-t', first.pane, 'Escape']);
        lastInterrupt = Date.now();
      }
      await wait(100);
    }
    if (current.screen.kind === 'running') throw new Error('interrupt: agent did not become idle');
    if (DIALOGS.includes(current.screen.kind)) throw new Error('dismiss: dialog open');
    if (current.screen.kind !== 'composer') throw new Error('idle: screen blocked');
    const clearDeadline = Date.now() + 3000;
    while (current.draft && current.screen.kind === 'composer' && Date.now() < clearDeadline) {
      current = await clearBox(this.config, first.pane, this.board.conversationSource(id), current, ['composer'], first.kind);
      if (current.draft) { await wait(150); current = await readScreen(this.config, first.pane, this.board.conversationSource(id), first.kind); }
    }
    if (current.draft) throw new Error('draft: draft in composer');
    const replayedUserIds: string[] = [];
    if (first.kind === 'claude' && first.queued.length) {
      const { ConversationService } = await import('./conversation.js');
      const conversation = new ConversationService(this.board, false);
      try {
        let cursor: string | null = null;
        const events: { id: string; k: string; text?: string; at?: string }[] = [];
        for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
          const page = await conversation.page(id, cursor, 100, true);
          events.unshift(...page.events);
          cursor = page.before;
          if (!cursor) break;
        }
        for (const [index, message] of first.queued.entries()) {
          const since = Date.parse(first.queuedAt[index] || '') || 0;
          let found = -1;
          for (let candidate = events.length - 1; candidate >= 0; candidate--) {
            const event = events[candidate];
            if (event.k === 'user' && event.text === message && (Date.parse(event.at || '') || 0) >= since) { found = candidate; break; }
          }
          if (found >= 0) replayedUserIds.push(events.splice(found, 1)[0].id);
        }
      } catch { /* An unreadable old transcript cannot contribute a duplicate event. */ }
      finally { conversation.close(); }
    }
    return { interrupted, replayedUserIds };
  }
  /** Reads the pane until `done` holds or `ms` pass; the last reading either way. */
  private async settle(pane: string, source: Bound, done: (screen: ClaudeScreen) => boolean, ms: number) {
    const deadline = Date.now() + ms;
    let screen = await this.read(pane, source);
    while (!done(screen) && Date.now() < deadline) { await wait(40); screen = await this.read(pane, source); }
    return screen;
  }

  async status(id: string, rawQueue = false) {
    const card = this.board.card(id);
    if (card?.conversation && card.agent === 'codex') {
      const source = this.board.conversationSource(id);
      const file = source && await codexRollout(source.home, source.pid, source.id);
      if (!source || !file) throw new Error('conversation unavailable');
      const pane = this.board.pane(id);
      const working = !!source.pid && await openCodexTurn(source.pid);
      const kind = pane && source.pid ? working ? 'running' : 'composer' : 'unknown';
      const nonce = createHash('sha1').update(`${file.id}:${kind}`).digest('base64url');
      const screenText = pane ? await paneScreen(this.config, pane.id).catch(() => null) : null;
      const queued = screenText === null ? null : codexScreenQueue(screenText, working, rawQueue);
      const native = await codexSetting(file.path);
      const shown = screenText === null ? null : parseCodexScreen(screenText);
      const pending = this.board.store.cards[id]?.pendingHarnessSetting;
      const desired = this.board.store.cards[id]?.pendingWakeSwitch;
      const setting = await currentSetting({ kind: 'codex', path: file.path, home: source.home, pid: source.pid, screen: shown, pending, desired, fallback: { model: card.model, effort: card.effort ?? null } });
      return { cardId: id, sessionId: file.id, agent: 'codex', model: { configured: setting.model, actual: native.model }, effort: setting.effort, context: { usedTokens: null, sizeTokens: null, usedPercent: null }, usage: { fiveHourPercent: null, sevenDayPercent: null }, permissionMode: null, phase: working ? 'working' : 'idle', working: working ? { verb: null, elapsedMs: null, tokens: null } : null, branch: null, cwd: pane?.path || null, ...this.board.queueStatus(id, queued), screen: { kind, nonce }, observedAt: new Date().toISOString() };
    }
    const file = await bound(this.board, id);
    const pane = this.board.pane(id);
    const parsed = pane ? await readScreen(this.config, pane.id, file).catch(() => parseClaudeScreen('')) : parseClaudeScreen('');
    const index = await indexed(file.path);
    // The mode comes from the screen only: the transcript's last permission-mode row can be stale.
    const queued = index.start === 0 ? index.queue.map(item => item.text).filter(Boolean) : null;
    const pending = this.board.store.cards[id]?.pendingHarnessSetting;
    const desired = this.board.store.cards[id]?.pendingWakeSwitch;
    const choices = this.config.agents.claude?.models || [];
    const setting = await currentSetting({ kind: 'claude', path: file.path, home: file.home, pid: file.pid, choices, screen: { model: parsed.model, effort: parsed.effort }, pending, desired, fallback: { model: card?.model || index.model, effort: card?.effort ?? null } });
    return { cardId: id, sessionId: file.sessionId, agent: 'claude', model: { configured: setting.model, actual: index.model }, effort: setting.effort, context: parsed.context, usage: parsed.usage, permissionMode: parsed.permissionMode, phase: parsed.phase, working: parsed.working, branch: parsed.branch, cwd: pane?.path || null, ...this.board.queueStatus(id, queued), screen: parsed.screen, observedAt: new Date().toISOString() };
  }

  /** Running tasks and one page of finished ones (newest first). */
  async tasks(id: string, page = 0, forActivity = false, snapshot?: Process[]) {
    if (!Number.isInteger(page) || page < 0 || page > 10000) throw new Error('invalid page');
    const card = this.board.card(id);
    if (card?.conversation && card.agent === 'codex') return { tasks: [], running: 0, finishedTotal: 0, nextPage: null, observedAt: new Date().toISOString() };
    if (card?.conversation && card.agent === 'claude' && !this.board.conversationSource(id)) return { tasks: [], running: 0, finishedTotal: 0, nextPage: null, observedAt: new Date().toISOString() };
    const file = await bound(this.board, id);
    const { all, index } = await inventory(file, this.config, snapshot);
    const running = all.filter(task => task.status === 'running').sort((a, b) => b.recency - a.recency);
    const finished = all.filter(task => task.status !== 'running').sort((a, b) => b.recency - a.recency);
    const shown = [...(page === 0 ? running : []), ...finished.slice(page * TASK_PAGE, (page + 1) * TASK_PAGE)];
    const now = Date.now();
    for (const task of shown) {
      if (task.status === 'running' && task.kind !== 'lane') {
        // The directory timestamp does not change when a running task appends to its output.
        const path = task.kind === 'agent' ? join(childRoot(file), `agent-${task.childId || task.id}.jsonl`)
          : task.outputFile && dirname(task.outputFile) === taskRoot(file) ? task.outputFile : join(taskRoot(file), `${task.id}.output`);
        const info = await lstat(path).catch(() => null);
        if (info?.isFile() && !info.isSymbolicLink()) { task.outputBytes = info.size; task.quietMs = Math.max(0, now - info.mtimeMs); }
      }
      task.durationMs = task.status === 'running' ? null : task.endedAt && task.startedAt ? Math.max(0, Date.parse(task.endedAt) - Date.parse(task.startedAt)) : null;
      task.elapsedMs = task.status === 'running' && task.startedAt ? Math.max(0, now - Date.parse(task.startedAt)) : task.durationMs ?? null;
    }
    return { tasks: shown.map(({ outputFile, recency, lane, result, waitTarget, ...task }) => ({ ...task, ...(forActivity ? { outputPath: task.kind === 'agent' ? join(childRoot(file), `agent-${task.childId || task.id}.jsonl`) : task.kind === 'lane' ? lane?.launch.log : outputFile || join(taskRoot(file), `${task.id}.output`), waitTarget } : {}) })), running: running.length, finishedTotal: finished.length, nextPage: (page + 1) * TASK_PAGE < finished.length ? page + 1 : null, observedAt: new Date().toISOString(), ...(forActivity ? { activityInputs: [file.path, taskRoot(file), childRoot(file)], lastReplyAt: index.lastReplyAt } : {}) };
  }

  async stopTask(id: string, taskId: string) {
    if (!validId(taskId)) throw new Error('task not found');
    const file = await bound(this.board, id);
    const task = (await inventory(file, this.config)).all.find(item => item.id === taskId);
    if (!task) throw new Error('task not found');
    if (!file.pid || !['shell', 'monitor'].includes(task.kind) || task.status !== 'running') throw new Error('task not running');
    const root = taskRoot(file);
    const output = task.outputFile && dirname(task.outputFile) === root ? task.outputFile : join(root, `${task.id}.output`);
    return stopVerifiedOutput(file.pid, output);
  }

  async task(id: string, taskId: string, after: string | null, requested: number, before: string | null = null, limitEvents = DETAIL_EVENTS) {
    if (!validId(taskId)) throw new Error('task not found');
    if (!Number.isInteger(requested) || requested < 1 || requested > MAX_DETAIL) throw new Error('invalid limitBytes');
    if (!Number.isInteger(limitEvents) || limitEvents < 1 || limitEvents > 200) throw new Error('invalid limitEvents');
    const file = await bound(this.board, id);
    const task = (await inventory(file, this.config, undefined, taskId)).all.find(item => item.id === taskId);
    if (!task) throw new Error('task not found');
    if (task.kind === 'lane') return laneDetail(task, after, before, limitEvents);
    const opened = await taskFile(file, task);
    if (!opened) throw new Error('task gone');
    const { handle, agent } = opened;
    try {
      const size = (await handle.stat()).size;
      if (agent) {
        const info = await handle.stat();
        const path = join(childRoot(file), `agent-${task.childId || task.id}.jsonl`);
        const previous = older(before, size);
        const streamed = offset(after, size);
        if (previous !== null && streamed !== null) throw new Error('invalid cursor');
        const live = liveDetails.get(path);
        if (streamed !== null && live?.kind === 'child' && live.dev === info.dev && live.ino === info.ino && live.after === streamed && live.claude && (size > streamed || live.mtimeMs === info.mtimeMs)) {
          const append = size - streamed <= DETAIL_BYTES + MAX_ROW && await readRows(handle, streamed, size);
          if (append) {
            live.after = append.consumed;
            live.mtimeMs = info.mtimeMs;
            const changed = live.claude.push(append.rows.map(item => ({ ...item.row, isSidechain: false })), append.rows.map(item => item.offset));
            const events = changed.changed.filter(event => event.k !== 'thinking');
            const last = live.claude.events.filter(event => event.k === 'text').at(-1);
            return { taskId, source: 'childRollout' as const, events, header: live.header,
              result: ['done', 'failed', 'stopped'].includes(task.status) ? task.result || last?.md || null : null,
              before: null, after: cursor(append.consumed), hasMore: false, eof: task.status !== 'running' && append.consumed >= size,
              truncated: false, status: task.status, observedAt: new Date().toISOString() };
          }
        }
        const lastLine = previous ? await lineEnd(handle, previous.at, size, MAX_ROW) : -1;
        const end = previous ? lastLine < 0 ? size : lastLine + 1 : size;
        const window = await detailRows(handle, path, end);
        const normalizer = new ClaudeNormalizer(2000);
        // A child JSONL marks its own records as sidechain. That flag excludes them from the parent's main
        // conversation; here the child itself is the requested conversation.
        normalizer.push(window.rows.map(item => ({ ...item.row, isSidechain: false })), window.rows.map(item => item.offset));
        const normalized = normalizer.events.filter(event => event.k !== 'thinking');
        const previousIndex = previous ? normalized.findIndex(event => event.id === previous.id) : -1;
        const eligible = normalized.filter((event, index) => {
          const spot = normalizer.offsetOf(event);
          return spot && typeof spot.src === 'number' && typeof spot.upd === 'number' && (previous === null || (previousIndex >= 0 ? index < previousIndex : spot.src < previous.at)) && (streamed === null || spot.upd >= streamed);
        });
        const events = streamed !== null ? eligible : eligible.slice(-limitEvents);
        const first = events[0] ? normalizer.offsetOf(events[0])?.src : null;
        const last = normalized.filter(event => event.k === 'text').at(-1);
        const header = await firstPrompt(handle);
        if (previous === null && streamed === null) rememberLive(path, { after: window.consumed, dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, kind: 'child', header, claude: normalizer });
        return { taskId, source: 'childRollout' as const, events, header, result: ['done', 'failed', 'stopped'].includes(task.status) ? task.result || last?.md || null : null,
          before: typeof first === 'number' ? olderCursor(first, events[0].id) : null, after: cursor(window.consumed), hasMore: eligible.length > events.length || window.start > 0,
          eof: task.status !== 'running' && window.consumed >= size, truncated: window.start > 0, status: task.status, observedAt: new Date().toISOString() };
      }
      const outputPath = task.outputFile && dirname(task.outputFile) === taskRoot(file) ? task.outputFile : join(taskRoot(file), `${task.id}.output`);
      const priorRuns = await lastShellRun(handle, outputPath);
      const currentStart = Date.parse(task.startedAt || '');
      const run = Number.isFinite(currentStart) && (await handle.stat()).mtimeMs + 1000 < currentStart
        ? { start: size, truncatedRuns: priorRuns.truncatedRuns + (size > priorRuns.start ? 1 : 0) } : priorRuns;
      let start = after ? Math.max(run.start, Number(Buffer.from(after, 'base64url').toString())) : Math.max(run.start, size - requested);
      if (!Number.isSafeInteger(start) || start < 0 || start > size) throw new Error('invalid after');
      const read = async (from: number, length: number) => { const buffer = Buffer.alloc(Math.max(0, length)); const { bytesRead } = await handle.read(buffer, 0, buffer.length, from); return buffer.subarray(0, bytesRead); };
      // the first page of a tail starts at a whole line
      if (!after && start > 0) { const nl = await lineEnd(handle, start - 1, size, LONG_LINE); start = nl < 0 ? size : nl + 1; }
      const bytes = await read(start, Math.min(requested, size - start));
      const status = task.status;
      const base = { taskId, after: '', eof: false, truncated: size - run.start > requested && !after, truncatedRuns: run.truncatedRuns, status, observedAt: new Date().toISOString() };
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
    if (this.board.card(id)?.agent === 'codex') {
      const card = this.board.card(id);
      const source = this.board.conversationSource(id);
      if (!card?.conversation || !source) throw new Error('conversation unavailable');
      const file = await codexRollout(source.home, source.pid, source.id);
      const start = Number(eventId.split(':')[1]);
      if (!file || !Number.isSafeInteger(start) || start < 0) throw new Error('event not found');
      const handle = await safeFile(file.path, await realpath(join(source.home, 'sessions')));
      if (!handle) throw new Error('event not found');
      let rows: Row[] = [];
      try {
        const size = (await handle.stat()).size;
        if (start >= size) throw new Error('event not found');
        const length = Math.min(size - start, MAX_ROW + TAIL);
        const bytes = Buffer.alloc(length);
        const { bytesRead } = await handle.read(bytes, 0, length, start);
        const complete = bytes.subarray(0, bytesRead).toString('utf8').split('\n').slice(0, -1);
        rows = complete.flatMap(line => { if (Buffer.byteLength(line) > MAX_ROW) return []; try { return [JSON.parse(line)]; } catch { return []; } });
      } finally { await handle.close(); }
      const first = rows[0];
      if (!first?.payload?.item) throw new Error('event not found');
      const itemId = first.payload.item.id;
      const matching = rows.filter(row => row.payload?.item?.id === itemId && ['item_started', 'item_updated', 'item_completed'].includes(row.payload?.type));
      const latest = matching.at(-1) || first;
      const event = normalizeCodex([{ ...latest, __forjaOffset: start }]).events.find((value: Row) => value.id === eventId);
      if (!event || !['tool', 'edit', 'agent'].includes(event.k)) throw new Error('event not found');
      const item = latest.payload.item;
      const command = item.type === 'CommandExecution' ? item.parsed_cmd?.[0]?.cmd || (Array.isArray(item.command) ? item.command.join(' ') : item.command) : null;
      const output = item.type === 'CommandExecution' ? item.aggregated_output || item.stdout || item.stderr || '' : item.type === 'McpToolCall' ? typeof item.result === 'string' ? item.result : JSON.stringify(item.result ?? '') : item.type === 'FileChange' ? item.stderr || item.stdout || '' : '';
      const diff = item.type === 'FileChange' ? Object.values(item.changes || {}).map((change: any) => change?.unified_diff || '').filter(Boolean).join('\n') : '';
      return { id: eventId, kind: event.k, ...(command ? { command: clean(command) } : {}), ...(output ? { output: clean(output) } : {}), ...(diff ? { diff: clean(diff) } : {}), truncated: String(command || '').length > MAX_DETAIL || output.length > MAX_DETAIL || diff.length > MAX_DETAIL, sourceAt: event.at || null };
    }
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
    if (this.board.card(id)?.agent === 'codex') {
      const pane = this.board.pane(id);
      const before = await this.status(id);
      if (!pane || input.expectedSessionId !== before.sessionId) throw new Error('stale session');
      if (input.expectedScreenNonce !== before.screen.nonce) throw new Error('stale screen');
      if (input.op !== 'interrupt' || before.screen.kind !== 'running') throw new Error('screen blocked');
      await guardedKey(this.config, pane.id, 'Escape', async () => {
        const actualSession = (await tmux(this.config, ['display-message', '-p', '-t', pane.id, '#{session_id}'])).trim();
        const current = await this.status(id);
        if (actualSession !== pane.sessionId || current.sessionId !== input.expectedSessionId) throw new Error('stale session');
        if (current.screen.nonce !== input.expectedScreenNonce || current.screen.kind !== 'running') throw new Error('stale screen');
      });
      return { accepted: true, observed: { model: before.model, effort: before.effort, screenKind: before.screen.kind } };
    }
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
      if (input.value === 'bypassPermissions') {
        if (!file.pid || !await claudeBypassEnabled(file.pid)) throw new Error('screen blocked');
      }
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
      await io.type('/model', () => confirmTyped(this.config, pane, source, '/model', 'claude', true));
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

type SendSource = { home: string; pid?: number; id?: string };

export function userText(row: any, kind: string) {
  if (row.isSidechain || row.isMeta) return;
  if (kind === 'codex') {
    if (row.type === 'event_msg' && row.payload?.type === 'item_completed' && row.payload.item?.type === 'UserMessage') {
      return row.payload.item.content?.map((part: Row) => part.text).join('\n');
    }
    if (row.type === 'event_msg' && row.payload?.type === 'user_message') return row.payload.message;
    if (row.type !== 'response_item' || row.payload?.role !== 'user') return;
    return row.payload.content?.filter((part: any) => part.type === 'input_text').map((part: any) => part.text).join('\n');
  }
  if (row.type === 'queue-operation' && row.operation === 'enqueue') return row.content;
  if (row.type !== 'user') return;
  const content = row.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.every(part => part.type === 'text')) return content.map(part => part.text).join('\n');
}

// A dialog can appear on the very first frame after Enter. Look only in the
// bound session, and only for fresh user input, never a reply or an old echo.
export async function submissionRows(config: Config, source: SendSource, kind: 'claude' | 'codex', since?: number) {
  const { home, pid, id } = source;
  const file = kind === 'codex' ? await codexRollout(home, pid, id) : (await conversationFiles(config, home, pid, id)).at(-1);
  if (!file) return;
  const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { size } = await handle.stat();
    if (since === undefined) return (await readRows(handle, Math.max(0, size - LONG_LINE), size)).rows;
    // For a receipt, walk back to the earliest competing send. Keep only
    // user and completion boundaries, not the intervening tool output.
    const windows: DetailRow[][] = [];
    for (let end = size; end > 0;) {
      const { rows, start } = await readWindow(handle, end, 0, Buffer.alloc(0), LONG_LINE);
      windows.push(rows.filter(({ row }) => typeof userText(row, kind) === 'string' ||
        (kind === 'codex' ? row.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(row.payload?.type)
          : row.type === 'system' && row.subtype === 'turn_duration' ||
            row.type === 'assistant' && (row.isApiErrorMessage || row.message?.stop_reason === 'end_turn'))));
      if (rows.some(({ row }) => Date.parse(row.timestamp) < since)) break;
      end = start;
    }
    return windows.reverse().flat();
  } finally { await handle.close(); }
}

// Progress belongs to one attempt. A restart, replacement or truncation starts a fresh search.
type Progress = { partial: Buffer | null; size: number; mtimeMs: number; next: string | null };
const answerOffsets = new WeakMap<object, Map<string, Progress>>();

export async function recordedLine(config: Config, source: SendSource, kind: 'claude' | 'codex', text: string, since: number, attempt?: object, accept?: (key: string, time: number) => boolean) {
  const matches = ({ row, offset }: DetailRow) => Date.parse(row.timestamp) >= since && userText(row, kind) === text && (!accept || accept(row.timestamp + ':' + offset, Date.parse(row.timestamp)));
  if (!attempt) return (await submissionRows(config, source, kind))?.some(matches) ?? false;
  const offsets = answerOffsets.get(attempt) ?? new Map<string, Progress>();
  answerOffsets.set(attempt, offsets);
  let found = false;
  async function scan(handle: Awaited<ReturnType<typeof open>>) {
    const { dev, ino, size, mtimeMs } = await handle.stat(), key = dev + ':' + ino;
    const prior = offsets.get(key);
    const last = prior && (size > prior.size || size === prior.size && mtimeMs === prior.mtimeMs) ? prior : undefined;
    const from = last?.size ?? 0;
    if (last && from === size) return last.next;
    let partial: Buffer | null = Buffer.alloc(0), next = last?.next ?? null;
    for (let end = size; end > from;) {
      const { rows, start, tail } = await readWindow(handle, end, from, last ? last.partial : Buffer.alloc(0));
      if (rows.some(matches)) { found = true; return null; }
      if (end === size) {
        partial = tail;
        for (const { row } of rows) if (row.type === 'continued-in' && typeof row.continuedInSessionId === 'string' && validId(row.continuedInSessionId)) next = row.continuedInSessionId;
      }
      if (!last && rows.some(({ row }) => Date.parse(row.timestamp) < since)) break;
      end = start;
    }
    offsets.set(key, { partial, size, mtimeMs, next });
    return next;
  }
  const { home, pid, id } = source;
  if (kind === 'claude') await conversationFiles(config, home, pid, id, scan);
  else {
    const file = await codexRollout(home, pid, id);
    if (!file) return false;
    const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { await scan(handle); } finally { await handle.close(); }
  }
  return found;
}

// Claude uses the same numbered selector for local commands and AskUserQuestion.
// Give a late tool call the full confirmation window. Missing records prove nothing.
async function localSlashMenu(config: Config, source: SendSource) {
  const rows = await submissionRows(config, source, 'claude');
  if (!rows?.length) return false;
  const pending = new Set<string>();
  for (const { row } of rows) {
    if (row.isSidechain || !Array.isArray(row.message?.content)) continue;
    for (const part of row.message.content) {
      if (row.type === 'assistant' && part.type === 'tool_use' && part.name === 'AskUserQuestion') pending.add(part.id);
      if (row.type === 'user' && part.type === 'tool_result') pending.delete(part.tool_use_id);
    }
  }
  return !pending.size;
}

export async function confirmedSubmission(config: Config, pane: string, text: string, kind: 'claude' | 'codex', at: number, retryEnter: boolean | (() => Promise<void>) = false, source?: SendSource | null, matches = (draft: string) => draft === text) {
  const end = Date.now() + SUBMIT_SHOW_MS;
  const slash = /^\/[\w:-]+(?:[ \t].*)?$/.test(text.trim());
  let dialog = false, approval = false;
  for (;;) {
    // Read the record before the last capture so a retry never acts on a stale draft.
    const expired = Date.now() >= end;
    if ((dialog || expired) && source && await recordedLine(config, source, kind, text, at).catch(() => false)) return true;
    const screen = await readScreen(config, pane, null, kind).catch(() => null);
    if (screen && ['permission', 'planApproval'].includes(screen.screen.kind)) approval = true;
    if (approval || screen?.screen.kind === 'question' || typeof retryEnter === 'function' && screen?.commandMenu) dialog = true;
    if (!dialog && (screen?.draft === '' || slash && screen?.commandMenu)) return true;
    if (expired) {
      if (slash && !approval && kind === 'claude' && screen?.screen.kind === 'question' && source &&
          await localSlashMenu(config, source).catch(() => false)) return true;
      if (dialog || !retryEnter) throw new Error('delivery uncertain');
      if (typeof retryEnter === 'function') {
        if (!screen?.draft || !matches(screen.draft)) throw new Error('delivery uncertain');
        await retryEnter();
        return false;
      }
      return !screen?.draft || !ownTyped(screen.draft, text);
    }
    await wait(100);
  }
}

/** /send for a conversation client: text and Enter go only into the input box, idle or while a turn runs (the CLI
 * queues it); any other screen (a dialog, a menu, an unknown selector) is refused with 409. Checked before the paste
 * and again right before the Enter (confirmTyped). */
/** Until the pane shows the input box (or a running turn), at most `ms`: a session that just woke is "ready" after 1.5 s
 * of quiet, which a resume still drawing its history can pass. True when it can take a line. */
export async function waitSendable(config: Config, pane: string, source?: { home: string; pid?: number } | null, ms = 20000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const screen = await readScreen(config, pane, source).catch(() => null);
    if (screen && SENDABLE.includes(screen.screen.kind)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}
/** Claude Code takes the text as typed (tmux `Delivery`); Codex keeps a long paste as plain text, so it gets one paste. */
export const deliveryFor = (kind: string | undefined): Delivery => kind === 'claude' ? 'typed' : 'paste';
export function sendGuard(config: Config, pane: string, input: Row, text: string, source?: { home: string; pid?: number } | null, kind: 'claude' | 'codex' = 'claude') {
  if (input.requireComposer !== true && typeof input.expectedScreenNonce !== 'string') return null;
  return {
    before: async () => {
      let screen = await settledScreen(config, pane, source, kind);
      if (typeof input.expectedScreenNonce === 'string' && screen.screen.nonce !== input.expectedScreenNonce) throw new Error('stale screen');
      if (!SENDABLE.includes(screen.screen.kind)) throw screenBlocked(screen.screen.kind);
      // The message written in the conversation is the one that is sent (owner, 2026-11-13: "the thing on the terminal
      // doesn't matter"): text already in the terminal's box is emptied with Ctrl+U first; refused only if it stays
      if (screen.draft) screen = await clearBox(config, pane, source, screen, SENDABLE, kind);
      if (screen.draft) throw Object.assign(new Error('draft in composer'), { draft: screen.draft.slice(0, 200) });
    },
    beforeEnter: async () => { await closeCodexSkillCompletion(config, pane, text, kind); await confirmTyped(config, pane, source, text, kind); },
    delivery: deliveryFor(kind),
  };
}

/** Delivery into a Claude pane never lands on a draft or a dialog: it checks outside the pane queue (waiting only when
 * asked), then verifies the empty composer inside its queued send. */
/** How long a routine run waits for the owner's draft to leave the input box before it gives up (10 min). */
export function routineDraftWait() {
  const override = Number(process.env.FORJA_DRAFT_WAIT_MS);
  return Number.isFinite(override) && override > 0 ? override : 600_000;
}
/** `waitMs` 0 (anything the owner did by hand) refuses at once with 'draft in composer' or 'screen blocked'; only an
 * automatic line (a routine run, a delivery notice) waits (routineDraftWait). */
/** `replace` (the owner's own answer or board message): text another hand left in the box is emptied first, as the
 * conversation's composer does; automatic lines never replace. */
export async function automaticSend(config: Config, pane: string, text: string, source?: SendSource | null, waitMs = 0, replace = false, kind: 'claude' | 'codex' = 'claude', reserve?: (check: () => Promise<void>) => Promise<void | (() => Promise<void>)>, switching: false | 'handoff' | 'held' = false) {
  const deadline = Date.now() + waitMs;
  // An existing draft can be someone else's input. Only reuse it verbatim
  // when replacing drafts. A fresh paste still uses the CLI's folded display.
  const matches = (draft: string) => replace ? draft === text : ownTyped(draft, text);
  const check = async () => {
    const screen = await settledScreen(config, pane, source, kind);
    if (!SENDABLE.includes(screen.screen.kind)) return 'screen blocked';
    if (screen.draft) return !switching && matches(screen.draft) ? 'own text' : 'draft in composer';
    return null;
  };
  // A reserved answer gets one guarded retry inside the same pane queue, without another paste.
  let retry: void | (() => Promise<void>);
  const submitted = (at: number) => {
    const check = retry;
    retry = undefined;
    return confirmedSubmission(config, pane, text, kind, at, check || !reserve && !switching, source, matches);
  };
  const beforeEnter = async (verify: () => Promise<void>) => {
    if (reserve) retry = await reserve(verify);
    else await verify();
  };
  let blocked = await check();
  while (blocked && blocked !== 'own text' && Date.now() < deadline) {
    await wait(Math.min(2000, deadline - Date.now()));
    blocked = await check();
  }
  if (blocked === 'own text') {
    await guardedEnter(config, pane, { before: () => beforeEnter(async () => {
      const screen = await readScreen(config, pane, null, kind);
      if (!SENDABLE.includes(screen.screen.kind) || !screen.draft) throw screenBlocked(screen.screen.kind);
      if (!matches(screen.draft)) throw new Error('draft in composer');
    }), submitted });
    return;
  }
  if (blocked && !(replace && blocked === 'draft in composer')) throw new Error(blocked);
  let typed = false;
  await guardedSend(config, pane, text, {
    before: async () => {
      let reason = await check();
      if (replace && reason === 'draft in composer') { await clearBox(config, pane, source, await readScreen(config, pane, source, kind), SENDABLE, kind); reason = await check(); }
      if (reason) throw new Error(reason === 'own text' ? 'draft in composer' : reason);
      typed = true;
    },
    beforeEnter: async () => { await closeCodexSkillCompletion(config, pane, text, kind); await beforeEnter(() => confirmTyped(config, pane, source, text, kind, false, !!switching)); },
    submitted,
    delivery: deliveryFor(kind),
  }).catch(async error => {
    if (switching && typed) {
      error.typed = true;
      const screen = await readScreen(config, pane, source, kind).catch(() => null);
      if (screen?.draft && (screen.draft === text || switching === 'held' && completeWrappedDraft(screen.draft, text))) {
        await clearBox(config, pane, source, screen, SENDABLE, kind, screen.draft).catch(() => {});
      }
    }
    throw error;
  });
}
