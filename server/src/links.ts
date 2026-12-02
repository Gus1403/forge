import { readdir, open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { homes, type Config } from './config.js';
import type { Card } from './types.js';
import { codexRollout } from './rollouts.js';
import { normalizeCodex, isSubswitchHandoff, isUsageLimitError } from '../../shared/transcript.mjs';

const fileExt = new Set(['.html', '.pdf', '.md', '.png', '.jpg']);
const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.pdf': 'application/pdf', '.md': 'text/plain; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg' };
const FILE_LIMIT = 20 * 1024 * 1024;
const TRANSCRIPT_LIMIT = 2 * 1024 * 1024;
const INDEX_TTL = 120000;
const pathCache = new Map<string, { path: string; fingerprint: string }>();
const projectIndexes = new Map<string, { at: number; paths: Map<string, string> }>();
export type Launch = { unit: string; calledAt: number; answeredAt: number; name: string | null; log: string | null; answer: string | null; runId: string | null };
type AttemptedLane = { named: string[]; calledAt: number; name: string | null; log: string | null; answer: string | null; runId: string | null };
const launchCache = new Map<string, { fingerprint: string; offset: number; mtimeMs: number; prefix: Buffer; units: Launch[]; attempted: Map<string, AttemptedLane>; background: Map<string, { launch: AttemptedLane; path: string }> }>();
/** A link's default name: the file name, the URL path's last segment, the `#` route's last segment, or the host. */
export function linkTitle(value: string) {
  if (isAbsolute(value)) return basename(value);
  const url = new URL(value);
  const last = (path: string) => path.split('/').filter(Boolean).at(-1);
  return last(url.pathname) || last(url.hash.slice(1)) || url.hostname;
}
export function addLink(card: Card, title: string, url: string, at: string) {
  card.links = [{ title: title.slice(0, 240), url, at }, ...(card.links || []).filter(link => link.url !== url)].slice(0, 30);
}
export function validLink(config: Config, value: string) {
  if (isAbsolute(value)) return fileExt.has(extname(value).toLowerCase()) && (config.fileRoots || []).some(root => within(value, resolve(root)));
  try { const url = new URL(value); return url.protocol === 'https:' && (config.linkHosts || []).some(host => url.hostname === host.toLowerCase()); } catch { return false; }
}
export function validManualLink(value: string) {
  if (isAbsolute(value)) return true;
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password; } catch { return false; }
}
function within(path: string, root: string) { const rel = relative(root, path); return rel === '' || rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel); }
async function openedPath(handle: FileHandle, path: string) {
  if (process.platform !== 'darwin') return realpath(`/proc/self/fd/${handle.fd}`);
  const [target, opened] = await Promise.all([realpath(path), handle.stat()]);
  const named = await stat(target);
  if (opened.dev !== named.dev || opened.ino !== named.ino) throw new Error('opened file changed');
  return target;
}
async function verified(handle: FileHandle, root: string, path: string) {
  const [target, details] = await Promise.all([openedPath(handle, path), handle.stat()]);
  if (!details.isFile() || !within(target, root)) return null;
  return details;
}
async function homeSubdir(config: Config, home: string, name: 'sessions' | 'projects') {
  const expected = join(await realpath(home), name);
  const actual = await realpath(join(home, name));
  if (within(actual, expected)) return actual;
  // Fleet homes share one conversations folder through a symlink (~/.claude-3/projects -> ~/.claude/projects):
  // accept it only when it is that same, real folder of another configured agent home.
  for (const agent of Object.values(config.agents)) for (const other of await homes(agent.homesGlob)) {
    const own = join(await realpath(other).catch(() => other), name);
    if (actual === own && await realpath(join(other, name)).catch(() => null) === own) return actual;
  }
  throw new Error('agent directory outside home');
}
async function readBounded(handle: FileHandle, length: number, start = 0) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const result = await handle.read(buffer, offset, length - offset, start + offset);
    if (!result.bytesRead) break;
    offset += result.bytesRead;
  }
  return buffer.subarray(0, offset);
}
export async function linkedFile(config: Config, card: Card, path: string) {
  if (!isAbsolute(path) || !card.links?.some(link => link.url === path)) return null;
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, 'r');
    const roots = await Promise.all((config.fileRoots || []).map(root => realpath(resolve(root)).catch(() => null)));
    const target = await openedPath(handle, path);
    const details = await handle.stat();
    if (!details.isFile() || details.size > FILE_LIMIT || !roots.some(root => root && within(target, root))) return null;
    return { body: await readBounded(handle, details.size), type: mime[extname(path).toLowerCase()] || 'application/octet-stream' };
  } catch { return null; }
  finally { await handle?.close(); }
}
export async function sessionId(config: Config, home: string, pid: number) {
  let handle: FileHandle | undefined;
  try {
    const root = await homeSubdir(config, home, 'sessions');
    handle = await open(join(home, 'sessions', `${pid}.json`), 'r');
    const details = await verified(handle, root, join(home, 'sessions', `${pid}.json`));
    if (!details || details.size > 1024 * 1024) return null;
    const session = JSON.parse((await readBounded(handle, details.size)).toString('utf8'));
    return typeof session.sessionId === 'string' && /^[\w-]+$/.test(session.sessionId) ? session.sessionId as string : null;
  } catch { return null; }
  finally { await handle?.close(); }
}
async function projectIndex(home: string, force = false) {
  const cached = projectIndexes.get(home);
  // A forced rebuild (an id the index does not know yet: a new or resumed conversation) is still at most every 10 s.
  if (cached && Date.now() - cached.at < (force ? 10000 : INDEX_TTL)) return cached.paths;
  const root = join(home, 'projects');
  const projects = await readdir(root, { withFileTypes: true });
  const paths = new Map<string, string>();
  // Read each project's filenames once per home, then reuse the index across its cards.
  const entries = await Promise.all(projects.filter(project => project.isDirectory()).sort((a, b) => a.name.localeCompare(b.name)).map(async project => {
    try {
      const directory = join(root, project.name);
      return { directory, names: await readdir(directory) };
    } catch { return null; }
  }));
  for (const entry of entries) if (entry) for (const name of entry.names) if (name.endsWith('.jsonl') && !paths.has(name.slice(0, -6))) paths.set(name.slice(0, -6), join(entry.directory, name));
  projectIndexes.set(home, { at: Date.now(), paths });
  return paths;
}
async function transcriptHandle(config: Config, home: string, id: string) {
  const root = await homeSubdir(config, home, 'projects');
  const key = `${home}\0${id}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const cached = pathCache.get(key);
    const path = cached?.path || (await projectIndex(home, attempt > 0)).get(id);
    if (!path) { if (attempt === 0) continue; return null; }
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, 'r');
      const details = await verified(handle, root, path);
      if (!details) throw new Error('invalid transcript');
      // Appends change size and mtime constantly; only inode replacement requires rebuilding the path index.
      const fingerprint = `${details.dev}:${details.ino}`;
      if (cached && cached.fingerprint !== fingerprint) { pathCache.delete(key); projectIndexes.delete(home); await handle.close(); continue; }
      pathCache.set(key, { path, fingerprint });
      return { handle, size: details.size, path };
    } catch { await handle?.close(); pathCache.delete(key); projectIndexes.delete(home); }
  }
  return null;
}
// Reuse the same verified PID registry and project index as card facts. A continuation is a new main JSONL;
// only an explicit `continued-in` record may extend this conversation.
export async function conversationFiles(config: Config, home: string, pid?: number, knownId?: string) {
  let id = pid ? await sessionId(config, home, pid) : null;
  if (!pid) id = knownId && /^[\w-]+$/.test(knownId) ? knownId : null;
  if (id && !(await projectIndex(home)).has(id)) projectIndexes.delete(home);
  const files: { path: string; id: string }[] = [];
  const seen = new Set<string>();
  while (id && !seen.has(id) && files.length < 8) {
    seen.add(id);
    const found = await transcriptHandle(config, home, id);
    if (!found) break;
    try {
      const path = await openedPath(found.handle, found.path);
      files.push({ path, id });
      const length = Math.min(found.size, 256 * 1024);
      let tail = (await readBounded(found.handle, length, found.size - length)).toString('utf8');
      if (found.size > length) tail = tail.slice(tail.indexOf('\n') + 1);
      let next: string | null = null;
      for (const line of tail.split('\n')) {
        if (!line.includes('continued-in')) continue;
        try { const row = JSON.parse(line); if (row.type === 'continued-in' && typeof row.continuedInSessionId === 'string' && /^[\w-]+$/.test(row.continuedInSessionId)) next = row.continuedInSessionId; } catch { /* incomplete line */ }
      }
      if (next && !(await projectIndex(home)).has(next)) projectIndexes.delete(home);
      id = next;
    } finally { await found.handle.close(); }
  }
  return files;
}
// A detached lane has no durable parent PID. Only a tool call in this conversation can establish ownership.
export async function transcriptLaunchedUnits(config: Config, home: string, pid?: number, history = false, knownId?: string): Promise<Launch[]> {
  const id = pid ? await sessionId(config, home, pid) : knownId && /^[\w-]+$/.test(knownId) ? knownId : null;
  if (!id) return [];
  const transcript = await transcriptHandle(config, home, id);
  if (!transcript) return [];
  const key = `${home}\0${id}\0${history ? 'history' : 'recent'}`;
  try {
    const details = await transcript.handle.stat();
    const fingerprint = `${details.dev}:${details.ino}`;
    let cached = launchCache.get(key);
    const prefixChanged = cached?.prefix.length && !cached.prefix.equals(await readBounded(transcript.handle, cached.prefix.length));
    if (!cached || cached.fingerprint !== fingerprint || details.size < cached.offset || prefixChanged || (details.size === cached.offset && details.mtimeMs !== cached.mtimeMs)) {
      cached = { fingerprint, offset: history ? 0 : Math.max(0, details.size - TRANSCRIPT_LIMIT), mtimeMs: details.mtimeMs, prefix: await readBounded(transcript.handle, Math.min(details.size, 512)), units: [], attempted: new Map(), background: new Map() };
    }
    launchCache.delete(key); launchCache.set(key, cached);
    if (launchCache.size > 256) launchCache.delete(launchCache.keys().next().value as string);
    const collectBackground = async () => {
      const project = basename(dirname(await openedPath(transcript.handle, transcript.path)));
      const root = join('/tmp', `claude-${process.getuid?.() ?? 0}`, project, id, 'tasks');
      for (const [tool, pending] of cached!.background) {
        if (!/^[-\w]{1,100}\.output$/.test(basename(pending.path)) || dirname(pending.path) !== root) continue;
        let handle: FileHandle | undefined;
        try {
          handle = await open(pending.path, constants.O_RDONLY | constants.O_NOFOLLOW);
          const info = await handle.stat();
          if (!info.isFile() || info.birthtimeMs + 5000 < pending.launch.calledAt || await openedPath(handle, pending.path) !== pending.path) continue;
          const length = Math.min(info.size, 65536);
          const output = (await readBounded(handle, length)).toString('utf8');
          const matched = pending.launch.named.filter(unit => output.includes(`Running as unit: ${unit}.service`));
          for (const unit of matched) cached!.units.push({ unit, calledAt: pending.launch.calledAt, answeredAt: info.mtimeMs, name: pending.launch.name, log: pending.launch.log, answer: pending.launch.answer, runId: pending.launch.runId });
          if (matched.length) cached!.background.delete(tool);
        } catch { /* The shell has not written its unit receipt yet. */ }
        finally { await handle?.close(); }
      }
    };
    if (cached.offset === details.size) { await collectBackground(); return cached.units; }
    // A unit is this session's only when one of its own commands launched it (systemd-run outside any here-document)
    // AND that same call's result says systemd started it ("Running as unit: cx-….service"): text that merely names a
    // unit, a here-document, or a launch that failed is not ownership. The call's and the answer's times travel along:
    // the caller still checks that the unit running now started between them, so an echoed line or a reused name is not.
    const processLine = (line: string) => {
      if (!line.includes('systemd-run') && !line.includes('Running as unit:') && !line.includes('backgroundTaskId') && !line.includes('Command running in background with ID:')) return;
      let item: any; try { item = JSON.parse(line); } catch { return; }
      if (!Array.isArray(item?.message?.content)) return;
      for (const block of item.message.content) {
        if (item.type === 'assistant' && block?.type === 'tool_use' && typeof block.input === 'object' && block.input) {
          const command = withoutHeredocs(typeof block.input.command === 'string' ? block.input.command : typeof block.input.cmd === 'string' ? block.input.cmd : '');
          const named: string[] = [];
          for (const run of command.matchAll(/(?:^|[;&|]\s*|\n\s*)systemd-run\s+([^;\n]*)/g)) {
            for (const match of run[1].matchAll(/--unit(?:=|\s+)(cx-[A-Za-z0-9][A-Za-z0-9_-]*)(?=\s|["']|$)/g)) named.push(match[1]);
          }
          const arg = (flag: string) => command.match(new RegExp(`(?:^|\\s)--${flag}(?:=|\\s+)["']?([^"'\\s;]+)`))?.[1] || null;
          if (named.length && typeof block.id === 'string') cached!.attempted.set(block.id, { named, calledAt: Date.parse(item.timestamp), name: arg('name'), log: arg('log'), answer: arg('answer'), runId: command.match(/\bFORGE_LANE_RUN_ID=([A-Za-z0-9_-]+)/)?.[1] || null });
        } else if (item.type === 'user' && block?.type === 'tool_result' && cached!.attempted.has(block.tool_use_id)) {
          const text = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('\n') : '';
          const { named, calledAt, name, log, answer, runId } = cached!.attempted.get(block.tool_use_id)!;
          const answeredAt = Date.parse(item.timestamp);
          for (const unit of named) if (text.includes(`Running as unit: ${unit}.service`) && calledAt <= answeredAt) cached!.units.push({ unit, calledAt, answeredAt, name, log, answer, runId });
          const receipt = item.toolUseResult || {};
          const taskId = receipt.backgroundTaskId || /Command running in background with ID: ([A-Za-z0-9_-]+)/.exec(text)?.[1];
          const outputFile = receipt.outputFile || /Output is being written to: (\S+)/.exec(text)?.[1]?.replace(/\.$/, '');
          if (typeof taskId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(taskId) && typeof outputFile === 'string' && named.some(unit => !text.includes(`Running as unit: ${unit}.service`))) {
            cached!.background.set(block.tool_use_id, { launch: { named, calledAt, name, log, answer, runId }, path: outputFile });
            if (cached!.background.size > 64) cached!.background.delete(cached!.background.keys().next().value!);
          }
          cached!.attempted.delete(block.tool_use_id);
        }
      }
    };
    // The board's activity check starts at a bounded tail. The task drawer asks for history and scans once from
    // the beginning so older lanes remain visible; both paths then read only appended bytes.
    let carry = Buffer.alloc(0), at = cached.offset;
    const stream = transcript.handle.createReadStream({ start: at, end: details.size - 1, autoClose: false, highWaterMark: 1024 * 1024 });
    for await (const chunk of stream) {
      const raw = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let from = 0, nl: number;
      while ((nl = raw.indexOf(10, from)) >= 0) {
        if (nl - from <= 20 * 1024 * 1024) {
          const line = raw.subarray(from, nl);
          if (line.includes('systemd-run') || line.includes('Running as unit:') || line.includes('backgroundTaskId') || line.includes('Command running in background with ID:')) processLine(line.toString('utf8'));
        }
        from = nl + 1;
      }
      carry = raw.subarray(from);
      at += chunk.length;
      if (carry.length > 20 * 1024 * 1024) carry = Buffer.alloc(0);
    }
    cached.offset = at - carry.length;
    cached.mtimeMs = details.mtimeMs;
    if (cached.prefix.length < 512) cached.prefix = await readBounded(transcript.handle, Math.min(details.size, 512));
    await collectBackground();
    return cached.units;
  } catch { return []; }
  finally { await transcript.handle.close(); }
}
// Shell here-document bodies are data, not commands: drop them before looking for a launch. The opening line stays,
// since commands after the redirection on that line (`cat <<EOF; systemd-run …`) do run.
function withoutHeredocs(command: string) {
  return command.replace(/(<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2[^\n]*)\n[\s\S]*?\n\s*\3[ \t]*(?=\n|$)/g, '$1');
}
export async function scanTranscript(config: Config, home: string, pid: number): Promise<{ title: string; url: string }[]> { return (await transcriptFacts(config, home, pid)).links; }
// One bounded read of the agent's transcript tail: its conversation id (to resume it later), the links and files it
// named, and the first sentence of its last message (what the card says when the session stops).
export async function transcriptFacts(config: Config, home: string, pid: number): Promise<{ id: string | null; links: { title: string; url: string }[]; lastText: string; lastMessageKey?: string; replyCandidate?: boolean; handledLimit?: boolean }> {
  const id = await sessionId(config, home, pid).catch(() => null);
  return id ? transcriptById(config, home, id) : { id: null, links: [], lastText: '' };
}
/** Native Codex tail facts for the same saved-card identity and last-said fields as Claude. */
export async function codexTranscriptFacts(home: string, pid?: number, knownId?: string) {
  const file = await codexRollout(home, pid, knownId);
  if (!file) return { id: null, links: [], lastText: '', lastMessageKey: undefined as string | undefined };
  try {
    const handle = await open(file.path, 'r');
    let raw = '';
    try { const size = (await handle.stat()).size; const length = Math.min(size, TRANSCRIPT_LIMIT); raw = (await readBounded(handle, length, size - length)).toString('utf8'); if (size > length) raw = raw.slice(raw.indexOf('\n') + 1); }
    finally { await handle.close(); }
    const rows = raw.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    const text = [...normalizeCodex(rows).events].reverse().find(event => event.k === 'text')?.md;
    return { id: file.id, links: [], lastText: lastSentence(typeof text === 'string' ? text : ''), lastMessageKey: undefined as string | undefined };
  } catch { return { id: file.id, links: [], lastText: '', lastMessageKey: undefined as string | undefined }; }
}
// The same read for a conversation that is no longer running (its id was saved while it ran).
export async function transcriptById(config: Config, home: string, id: string): Promise<{ id: string | null; links: { title: string; url: string }[]; lastText: string; lastMessageKey?: string; replyCandidate?: boolean; handledLimit?: boolean }> {
  const empty = { id: null, links: [], lastText: '' };
  try {
    if (!/^[\w-]+$/.test(id)) return empty;
    const transcript = await transcriptHandle(config, home, id);
    if (!transcript) return { ...empty, id };
    let raw = '';
    try { const length = Math.min(transcript.size, TRANSCRIPT_LIMIT); raw = (await readBounded(transcript.handle, length, transcript.size - length)).toString('utf8'); }
    finally { await transcript.handle.close(); }
    if (raw && !raw.startsWith('{')) raw = raw.slice(raw.indexOf('\n') + 1);
    const found = new Map<string, string>();
    let lastOwnerText = '';
    let lastOwnerKey: string | undefined;
    let handledLimit = false;
    let handoffAt = -1;
    let answers: { text: string; key: string; limit: boolean; index: number }[] = [];
    for (const [index, line] of raw.split('\n').entries()) {
      let item: any; try { item = JSON.parse(line); } catch { continue; }
      if (item?.type === 'user' && !item.isMeta && !item.isCompactSummary && !rowTexts(item).some(text => text.startsWith('<task-notification>'))) {
        const text = rowTexts(item).join('\n');
        if (isSubswitchHandoff(text)) { handledLimit = true; handoffAt = index; answers = answers.filter(answer => !answer.limit); }
        else if (text && (!Array.isArray(item.message?.content) || !item.message.content.some((block: any) => block?.type === 'tool_result'))) {
          lastOwnerText = text;
          lastOwnerKey = `u:${id}:${typeof item.uuid === 'string' ? item.uuid : index}`;
        }
      }
      if (item?.type !== 'assistant') continue;
      const blocks = item.message?.content;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) if (block?.type === 'text' && typeof block.text === 'string') {
        if (block.text.trim()) answers.push({ text: block.text, key: `t:${id}:${typeof item.uuid === 'string' ? item.uuid : `${transcript.size - Buffer.byteLength(raw) + index}:${line.length}`}`, limit: item.isApiErrorMessage === true && isUsageLimitError(block.text), index });
        for (const match of block.text.matchAll(/https:\/\/[^\s<>"'`]+|\/(?:[^\s<>"'`]+\/)*[^\s<>"'`]+\.(?:html|pdf|md|png|jpg)/g)) {
          // markdown and punctuation glued to the end ("…/precios#x):**") are not part of the URL
          const value = match[0].replace(/[)\]}>,.;:!?*_~]+$/, '');
          if (validLink(config, value)) found.set(value, linkTitle(value));
        }
      }
    }
    const last = answers.at(-1);
    return { id, links: [...found].map(([url, title]) => ({ title, url })), lastText: lastSentence(last?.text || (handledLimit ? lastOwnerText : '')), lastMessageKey: last?.key || (handledLimit ? lastOwnerKey : undefined), replyCandidate: !last?.limit && (!handledLimit || !!last && last.index > handoffAt), handledLimit };
  } catch { return empty; }
}
// The first sentence (or line) of a message, plain, at most 200 characters.
// Where a message ends is what the owner needs (its question or its next step): the last paragraph, or its last
// sentence when that paragraph is long. Tables and separators are skipped.
export function lastSentence(text: string) {
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, '\n\n');
  const paragraphs = prose.replace(/[*_`#>]+/g, '').split(/\n\s*\n|\n(?=\s*(?:[-•]|\d+[.)])\s)/)
    .map(part => part.replace(/\s*\n\s*/g, ' ').replace(/^\s*(?:[-•]|\d+[.)])\s+/, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim())
    .filter(part => part && !part.startsWith('|') && !/^[-|:=\s]+$/.test(part));
  // A message that is only a table still says something: its last row.
  const row = text.split('\n').map(line => line.trim()).filter(line => line.startsWith('|') && !/^[-|:=\s]+$/.test(line)).at(-1);
  const last = paragraphs.at(-1) || (row ? row.split('|').map(cell => cell.trim()).filter(Boolean).join(' · ') : '');
  if (last.length <= 200) return last;
  // Sentences end at . ! ? … followed by a space, so a URL or a decimal is never cut.
  const end = last.split(/(?<=[.!?…])\s+/u).at(-1)!.trim();
  return end.length > 200 ? `…${end.slice(-199)}` : end;
}
// The account-move handoffs subswitch types into a moved Claude session (docs/ref-api.md, iteration 12): they and the
// turn that answers them are not the session's own activity, otherwise every account move resets its idle clock.
const HANDOFFS = [/^This session hit the weekly limit of its model\b/, /^The old account reached its usage wall\b/, /^Te reinicie en otra cuenta de Claude\b/];
const CANCEL_TOOLS = new Set(['CronDelete', 'CronCancel', 'ScheduleCancel', 'ScheduleDelete', 'Stop', 'TaskStop', 'AgentStop', 'MonitorStop', 'BashStop', 'LoopStop', 'KillShell', 'KillBash']);
const TERMINAL = new Set(['completed', 'complete', 'failed', 'killed', 'stopped', 'cancelled', 'canceled', 'error', 'errored', 'timeout', 'timed_out', 'exited']);
const ID_PATTERNS = [/\bwith ID:\s*([A-Za-z0-9_-]+)/g, /\(task ([A-Za-z0-9_-]+)/g, /\bagentId:\s*([A-Za-z0-9_-]+)/g, /\bScheduled (?:one-shot |recurring )?(?:task|job) ([A-Za-z0-9_-]+)/g];
export type Activity = { lastTurnAt: number | null; scheduled: { id: string; name: string; expiresAt: number | null }[] };
const activityCache = new Map<string, { fingerprint: string; size: number; result: Activity }>();
function rowTexts(row: any): string[] {
  if (row?.type === 'attachment' && row.attachment?.type === 'queued_command' && typeof row.attachment.prompt === 'string') return [row.attachment.prompt];
  const content = row?.message?.content;
  if (typeof content === 'string') return [content];
  return Array.isArray(content) ? content.filter((block: any) => block?.type === 'text' && typeof block.text === 'string').map((block: any) => block.text) : [];
}
/** The conversation's last real turn, and the scheduled or background work it started that is still owed (a minimal
 * port of subswitch's rearm manifest): one bounded read of the transcript tail, cached until the file changes. */
export async function transcriptActivity(config: Config, home: string, pid: number | undefined, knownId?: string): Promise<Activity | null> {
  const id = (pid ? await sessionId(config, home, pid) : null) || (knownId && /^[\w-]+$/.test(knownId) ? knownId : null);
  if (!id) return null;
  const transcript = await transcriptHandle(config, home, id).catch(() => null);
  if (!transcript) return null;
  try {
    const details = await transcript.handle.stat();
    const key = `${home}\0${id}`, fingerprint = `${details.dev}:${details.ino}:${details.mtimeMs}`;
    const cached = activityCache.get(key);
    if (cached && cached.fingerprint === fingerprint && cached.size === details.size) return cached.result;
    const length = Math.min(details.size, TRANSCRIPT_LIMIT);
    let raw = (await readBounded(transcript.handle, length, details.size - length)).toString('utf8');
    if (details.size > length) raw = raw.slice(raw.indexOf('\n') + 1);
    let lastTurnAt: number | null = null, handoff = false;
    const running = new Map<string, { name: string; prompt: string | null; expiresAt: number | null }>();
    const aliases = new Map<string, string>();
    const owner = (value: unknown) => { const key = String(value ?? '').trim(); return !key ? null : running.has(key) ? key : running.has(aliases.get(key) || '') ? aliases.get(key)! : null; };
    for (const line of raw.split('\n')) {
      let row: any; try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object' || row.isMeta === true) continue;
      const at = Date.parse(row.timestamp);
      const blocks = Array.isArray(row.message?.content) ? row.message.content : [];
      const prompt = (row.type === 'user' && !blocks.some((block: any) => block?.type === 'tool_result')) || row.type === 'attachment' && row.attachment?.type === 'queued_command';
      if (prompt) {
        const texts = rowTexts(row);
        for (const text of texts) {
          for (const [, body] of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
            const fields = Object.fromEntries([...body.matchAll(/<(task-id|tool-use-id|status)>\s*([^<]*?)\s*<\/\1>/g)].map(match => [match[1], match[2]]));
            if (!TERMINAL.has(String(fields.status || '').toLowerCase())) continue;
            const done = owner(fields['tool-use-id']) || owner(fields['task-id']);
            if (done) running.delete(done);
          }
          // a one-shot schedule fired: its prompt arrived as a turn
          for (const [key, item] of running) if (item.prompt && item.prompt === text.trim()) { running.delete(key); break; }
        }
        handoff = isSubswitchHandoff(texts.join('\n')) || HANDOFFS.some(pattern => pattern.test(texts.join('\n').trim()));
        if (!handoff && Number.isFinite(at)) lastTurnAt = at;
      } else if ((row.type === 'assistant' || row.type === 'user') && !handoff && Number.isFinite(at)) lastTurnAt = at;
      for (const block of blocks) {
        if (block?.type === 'tool_result' && running.has(String(block.tool_use_id || ''))) {
          const toolId = String(block.tool_use_id);
          const item = running.get(toolId)!;
          const result = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map((part: any) => typeof part?.text === 'string' ? part.text : '').join(' ') : '';
          const receipt = row.toolUseResult && typeof row.toolUseResult === 'object' ? row.toolUseResult : {};
          if (block.is_error === true || receipt.interrupted === true || TERMINAL.has(String(receipt.status || '').toLowerCase())) { running.delete(toolId); continue; }
          for (const field of ['taskId', 'backgroundTaskId', 'agentId', 'shellId', 'bashId', 'jobId', 'id', 'task_id']) if (receipt[field]) aliases.set(String(receipt[field]), toolId);
          for (const pattern of ID_PATTERNS) for (const match of result.matchAll(pattern)) aliases.set(match[1], toolId);
          const timeout = Number(receipt.timeoutMs);
          if (item.name === 'Monitor' && timeout > 0 && !receipt.persistent && Number.isFinite(at)) item.expiresAt = at + timeout;
          if (!['CronCreate', 'ScheduleWakeup'].includes(item.name) && /\b(?:complet(?:e|ed)|finished|stopped|terminated|cancelled|canceled|exit code)\b/i.test(result)) running.delete(toolId);
          continue;
        }
        if (block?.type !== 'tool_use' || !block.input || typeof block.input !== 'object') continue;
        const name = String(block.name || '');
        if (CANCEL_TOOLS.has(name)) {
          for (const field of ['id', 'task_id', 'taskId', 'shell_id', 'shellId', 'bash_id', 'agent_id', 'agentId', 'job_id', 'jobId']) { const done = owner(block.input[field]); if (done) running.delete(done); }
          continue;
        }
        const background = ['ScheduleWakeup', 'CronCreate', 'Monitor', 'Schedule', 'Loop'].includes(name) || ['Agent', 'Task'].includes(name) && block.input.run_in_background === true;
        if (!background || typeof block.id !== 'string') continue;
        const oneShot = name === 'ScheduleWakeup' || name === 'CronCreate' && block.input.recurring === false;
        running.set(block.id, { name, prompt: oneShot && typeof block.input.prompt === 'string' && block.input.prompt.trim() ? block.input.prompt.trim() : null, expiresAt: null });
      }
    }
    const result = { lastTurnAt, scheduled: [...running].map(([key, item]) => ({ id: key, name: item.name, expiresAt: item.expiresAt })) };
    activityCache.delete(key); activityCache.set(key, { fingerprint, size: details.size, result });
    if (activityCache.size > 512) activityCache.delete(activityCache.keys().next().value as string);
    return result;
  } catch { return null; }
  finally { await transcript.handle.close(); }
}

// The owner's own words in a conversation (docs/ref-api.md, iteration 13): what he typed in that session's prompts,
// which is the proof `forge answer --relay` needs. A pasted block, a system reminder and a prompt that another session or
// Forge delivered (bracketed sender tags, `work-x: …`, a task notice, a slash command) are not his words.
const OWNER_LIMIT = 32 * 1024 * 1024;
export function ownerText(text: string) {
  const own = text.replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g, ' ').replace(/<pasted_content\b[\s\S]*$/, ' ')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').trim();
  if (/^["'\s]*(?:\[[^\]\n]{1,80}\]|[a-z0-9]+(?:-[a-z0-9]+)+:\s|<(?:task-notification|command-name|command-message|local-command|bash-)|Caveat:)/.test(own)) return '';
  return own;
}
export const plainWords = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Whether `words` (a fragment is enough, whole words, case, accents and punctuation ignored) is in what he typed. */
export function ownerSaid(typed: string[], words: string) {
  const want = plainWords(words);
  return !!want && typed.some(text => ` ${plainWords(text)} `.includes(` ${want} `));
}
/** His prompts in this conversation since `since` (ms), each without what others put in it; one bounded tail read. */
export async function ownerTyped(config: Config, home: string, pid: number | undefined, knownId: string | undefined, since: number): Promise<string[]> {
  const id = (pid ? await sessionId(config, home, pid) : null) || (knownId && /^[\w-]+$/.test(knownId) ? knownId : null);
  if (!id) return [];
  const transcript = await transcriptHandle(config, home, id).catch(() => null);
  if (!transcript) return [];
  try {
    const details = await transcript.handle.stat();
    const length = Math.min(details.size, OWNER_LIMIT);
    let raw = (await readBounded(transcript.handle, length, details.size - length)).toString('utf8');
    if (details.size > length) raw = raw.slice(raw.indexOf('\n') + 1);
    const typed: string[] = [];
    for (const line of raw.split('\n')) {
      if (!line.includes('"user"')) continue;
      let row: any; try { row = JSON.parse(line); } catch { continue; }
      if (row?.type !== 'user' || row.isMeta === true || !(Date.parse(row.timestamp) >= since)) continue;
      const content = row.message?.content;
      const texts = typeof content === 'string' ? [content] : Array.isArray(content) && !content.some((block: any) => block?.type === 'tool_result') ? content.filter((block: any) => block?.type === 'text' && typeof block.text === 'string').map((block: any) => block.text as string) : [];
      for (const text of texts) { if (isSubswitchHandoff(text)) continue; const own = ownerText(text); if (own) typed.push(own); }
    }
    return typed;
  } catch { return []; }
  finally { await transcript.handle.close(); }
}
