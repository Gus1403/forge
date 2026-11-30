// Transcript → conversation events (iteration 9, shared by the server and conversation view).
//
// Turns the JSONL that an interactive Claude Code or Codex CLI writes into the normalized event list the
// conversation view renders. Pure functions over parsed records: no file access or network.
// Rules follow the measured
// contract in the iteration-9 transcript report ("Concrete chat rendering contract"):
// - human messages exclude Claude `isMeta`, compact summaries, injected reminders and local command output;
// - tool calls become one row each (name, short summary, elapsed time, a short output preview);
// - a diff is shown only when its basis exists (Edit structuredPatch, Codex unified_diff, a new file);
// - an AskUserQuestion call becomes a question, its recorded answer is shown only when it exists;
// - a child agent stays one collapsible block anchored on its call;
// - compaction is one marker; Codex reasoning is encrypted, so only its duration is shown.
// Everything that leaves this module is redacted and truncated (see `redact`, `clip`).

const OUT_CHARS = 700;
const OUT_LINES = 12;
const CMD_CHARS = 2000;
const THINK_CHARS = 1600;
const TEXT_CHARS = 24000;
const DIFF_LINES = 80;

// ---------- redaction ----------

const SECRET_PATTERNS = [
  // key = value / "key": "value" for anything that names a secret
  [/((?:api[_-]?key|apikey|secret|token|passw(?:or)?d|pwd|authorization|bearer|private[_-]?key|access[_-]?key|client[_-]?secret|session[_-]?key|cookie)["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi, '$1[oculto]'],
  // a password of any length after password= / pwd: (the rule above needs 6 characters)
  [/\b((?:passw(?:or)?d|passwd|pwd|contraseña)["']?\s*[:=]\s*["']?)([^\s"',;]+)/gi, '$1[oculto]'],
  // inline command-line passwords: mysql -pSECRET (lowercase -p; -P is the port), sshpass -p SECRET, --password[= ]SECRET
  [/\b((?:mysql|mysqldump|mysqladmin|mysqlimport|mysqlshow|mariadb|mariadb-dump)\b[^\n|;&]*?\s-p)(["']?)([^\s"']+)\2/g, '$1[oculto]'],
  [/\b(sshpass\s+-p\s*)(["']?)([^\s"']+)\2/g, '$1[oculto]'],
  [/(--password(?:=|\s+))(["']?)([^\s"'-][^\s"']*)\2/gi, '$1[oculto]'],
  // a bare 32–39 hex secret right after the word that names it ("app secret 3f…", "token is 9a…"); 40+ hex is hidden below
  [/\b((?:secret|token|key|passw(?:or)?d|pwd|credential|auth)\w*[^\S\n]*(?:[:=][^\S\n]*|(?:is|es|was|era)[^\S\n]+)?["'`]?)([0-9a-fA-F]{32,39})\b/gi, '$1[oculto]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g, 'Bearer [oculto]'],
  [/\b(?:sk|pk|rk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, '[clave oculta]'],
  [/\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/g, '[clave oculta]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[clave oculta]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[clave oculta]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[clave oculta]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}/g, '[token oculto]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[clave privada oculta]'],
  // URLs with credentials
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s@/]+@/gi, '$1[oculto]@'],
  // long opaque strings (hex ≥ 40, base64-ish ≥ 48) — commit SHAs of 40 hex are rare in chat and harmless to hide
  [/\b[A-Fa-f0-9]{40,}\b/g, '[oculto]'],
  // an AWS secret access key: exactly 40 base64 characters with the mixed classes of random data
  [/(?<![A-Za-z0-9/+=_-])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=_-])/g, (s) => (awsLike(s) ? '[oculto]' : s)],
  [/[A-Za-z0-9_\-+/=]{24,}/g, (s) => (looksRandom(s) ? '[oculto]' : s)],
  // e-mail addresses
  [/\b[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|net|org|io|ai|mx|co|dev|app|es|us|edu|gov|info|me|cl|ar|br|pe|uk|ca|de|fr)\b(?![.(])/gi, '[correo]'],
  // phone numbers and WhatsApp ids: 10–13 digit runs, except epoch seconds (10), milliseconds (13) and compact dates (20261017…)
  [/(?<![\w.-])\+?\d{10,13}(?![\w-])/g, (m) => (/^1[5-9]\d{8}$|^1[5-9]\d{11}$|^20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d*$/.test(m) ? m : '[teléfono]')],
  [/(?<![\w])\+\d{1,3}[\s-]\d{2,3}[\s-]\d{3,4}[\s-]\d{4}\b/g, '[teléfono]'],
];

/** A run of characters with one long high-entropy segment (a key), not a path, slug or id with short parts. */
function looksRandom(s) {
  const seg = s.split(/[-_/.=+]/).reduce((a, b) => (b.length > a.length ? b : a), '');
  if (seg.length < 22) return false;
  const digits = (seg.match(/\d/g) ?? []).length;
  const upper = (seg.match(/[A-Z]/g) ?? []).length;
  const lower = (seg.match(/[a-z]/g) ?? []).length;
  return digits >= 2 && upper >= 2 && lower >= 2;
}

/** 40 characters that switch between upper case, lower case, digits and symbols as often as random data, not a path. */
function awsLike(s) {
  const kind = (c) => (/[A-Z]/.test(c) ? 1 : /[a-z]/.test(c) ? 2 : /\d/.test(c) ? 3 : 4);
  let changes = 0;
  for (let i = 1; i < s.length; i++) if (kind(s[i]) !== kind(s[i - 1])) changes++;
  // a path of words (src/components/AppShell2) is not a key, whatever its classes
  if (s.split(/[/+]/).every((part) => /^(?:[A-Za-z][a-z]*)*\d*$/.test(part))) return false;
  return /\d/.test(s) && (s.match(/[A-Z]/g) ?? []).length >= 2 && (s.match(/[a-z]/g) ?? []).length >= 2 && changes >= 16;
}

/** Hide what looks like a secret, an e-mail or a phone number. */
export function redact(text) {
  if (typeof text !== 'string' || !text) return text ?? '';
  // A WhatsApp address is an opaque conversation id, even when its local part looks like a phone number.
  const ids = [];
  let out = text.replace(/\b[A-Za-z0-9._+-]+@(?:s\.whatsapp\.net|g\.us|lid|newsletter|broadcast)\b/gi, value => {
    ids.push(value);
    return `\u0001${ids.length - 1}\u0002`;
  });
  for (const [re, to] of SECRET_PATTERNS) out = out.replace(re, to);
  return out.replace(/\u0001(\d+)\u0002/g, (_match, index) => ids[Number(index)]);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/** A short preview: at most `lines` lines and `chars` characters, redacted. */
export function clip(text, chars = OUT_CHARS, lines = OUT_LINES) {
  if (typeof text !== 'string') return '';
  let t = text.replace(ANSI, '').replace(/\r/g, '').replace(/\s+$/, '');
  let cut = false;
  const ls = t.split('\n');
  if (ls.length > lines) {
    t = ls.slice(0, lines).join('\n');
    cut = true;
  }
  if (t.length > chars) {
    t = t.slice(0, chars);
    cut = true;
  }
  return redact(t) + (cut ? '\n…' : '');
}

const short = (s, n = 160) => {
  const one = String(s ?? '').replace(/\s+/g, ' ').trim();
  return redact(one.length > n ? `${one.slice(0, n - 1)}…` : one);
};
const base = (p) => String(p ?? '').split('/').filter(Boolean).pop() ?? '';
const toIso = (v) => {
  if (v == null) return undefined;
  if (typeof v === 'number') return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  return String(v);
};
const ms = (from, to) => {
  const a = Date.parse(from);
  const b = Date.parse(to);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : undefined;
};

// ---------- diffs ----------

/** Claude structuredPatch hunks → our hunks (counted, capped). */
function fromStructuredPatch(patch) {
  let add = 0;
  let del = 0;
  let left = DIFF_LINES;
  const hunks = [];
  for (const h of patch ?? []) {
    const lines = [];
    for (const l of h.lines ?? []) {
      if (l.startsWith('+')) add++;
      else if (l.startsWith('-')) del++;
      if (left > 0) {
        lines.push(redact(l));
        left--;
      }
    }
    if (lines.length) hunks.push({ oldStart: h.oldStart, newStart: h.newStart, lines });
  }
  return { add, del, hunks, cut: left <= 0 };
}

/** A unified diff text → our hunks. */
export function fromUnifiedDiff(text) {
  const hunks = [];
  let add = 0;
  let del = 0;
  let left = DIFF_LINES;
  let cur = null;
  for (const l of String(text ?? '').split('\n')) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (m) {
      cur = { oldStart: Number(m[1]), newStart: Number(m[2]), lines: [] };
      hunks.push(cur);
      continue;
    }
    if (!cur || l.startsWith('+++') || l.startsWith('---') || l.startsWith('\\')) continue;
    if (l.startsWith('+')) add++;
    else if (l.startsWith('-')) del++;
    else if (!l.startsWith(' ') && l !== '') continue;
    if (left > 0) {
      cur.lines.push(redact(l));
      left--;
    }
  }
  return { add, del, hunks: hunks.filter((h) => h.lines.length), cut: left <= 0 };
}

/** Old and new strings of an Edit without a recorded patch: all old lines out, all new lines in. */
function fromStrings(oldS, newS) {
  const o = String(oldS ?? '').split('\n');
  const n = String(newS ?? '').split('\n');
  const lines = [...o.map((l) => `-${l}`), ...n.map((l) => `+${l}`)];
  return { add: n.length, del: o.length, hunks: [{ oldStart: 0, newStart: 0, lines: lines.slice(0, DIFF_LINES).map(redact) }], cut: lines.length > DIFF_LINES };
}

/** A new file: every line is an addition. */
function fromNewFile(content) {
  const n = String(content ?? '').split('\n');
  if (n.length && n[n.length - 1] === '') n.pop();
  return { add: n.length, del: 0, hunks: [{ oldStart: 0, newStart: 1, lines: n.slice(0, DIFF_LINES).map((l) => redact(`+${l}`)) }], cut: n.length > DIFF_LINES };
}

// ---------- Claude Code ----------

const TOOL_KIND = {
  Bash: 'bash',
  Read: 'read',
  Grep: 'search',
  Glob: 'search',
  WebSearch: 'web',
  WebFetch: 'web',
  ToolSearch: 'other',
  Monitor: 'wait',
  TaskStop: 'other',
  TaskOutput: 'wait',
  SendMessage: 'other',
  Skill: 'other',
  NotebookEdit: 'edit',
};

function toolSummary(name, input) {
  const i = input ?? {};
  switch (name) {
    case 'Bash':
      return { label: short(i.description || String(i.command ?? '').split('\n')[0], 140), cmd: clip(String(i.command ?? ''), CMD_CHARS, 80).slice(0, CMD_CHARS), bg: !!i.run_in_background };
    case 'Read':
      return { label: base(i.file_path), path: short(i.file_path, 240) };
    case 'Grep':
      return { label: short(`${i.pattern ?? ''}${i.path ? ` · ${base(i.path)}` : ''}`, 120), cmd: short(i.pattern, 200) };
    case 'Glob':
      return { label: short(i.pattern, 120) };
    case 'WebSearch':
      return { label: short(i.query, 140), query: short(i.query, 2000) };
    case 'WebFetch':
      return { label: short(i.url, 140), url: short(i.url, 2000) };
    case 'Monitor':
      return { label: short(i.description || i.until || i.command || 'Monitor', 140) };
    case 'Skill':
      return { label: short(i.skill || i.name, 80) };
    case 'SendMessage':
      return { label: short(`${i.to ?? i.agent ?? ''}`, 80) };
    case 'ToolSearch':
      return { label: short(i.query, 80) };
    default:
      return { label: short(name.startsWith('mcp__') ? name.split('__').slice(1).join(' · ') : name, 80) };
  }
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[imagen]' : '')).filter(Boolean).join('\n');
  return '';
}

function detailOutput(value, limit = 1500, tail = false) {
  const raw = String(value ?? '').replace(ANSI, '').replace(/\r/g, '');
  if (raw.length <= limit) return redact(raw).slice(0, limit);
  const marker = '\n… [recortado] …\n';
  return redact(tail ? raw.slice(0, 1500) + marker + raw.slice(-(limit - 1500 - marker.length)) : raw.slice(0, limit)).slice(0, limit);
}

function webResults(value) {
  if (Array.isArray(value) && value.some(link => typeof link?.url === 'string')) {
    const seen = new Set();
    return value.filter(link => typeof link?.url === 'string' && /^https?:\/\//.test(link.url)).flatMap(link => {
      const url = short(link.url, 2000);
      if (seen.has(url)) return [];
      seen.add(url);
      return [{ title: short(link.title || url, 240), url }];
    }).slice(0, 8);
  }
  const raw = resultText(value);
  const results = [];
  const seen = new Set();
  // Claude WebSearch writes a one-line JSON "Links: [...]" section before its text summary.
  const encoded = /(?:^|\n)Links:\s*(\[[^\n]*\])/.exec(raw)?.[1];
  if (encoded) {
    try {
      const links = JSON.parse(encoded);
      if (Array.isArray(links)) for (const link of links) {
        if (typeof link?.url !== 'string' || !/^https?:\/\//.test(link.url)) continue;
        const url = short(link.url, 2000);
        if (seen.has(url)) continue;
        seen.add(url);
        results.push({ title: short(link.title || url, 240), url });
        if (results.length === 8) return results;
      }
    } catch { /* Older tool results have plain links; scan those below. */ }
  }
  for (const match of raw.matchAll(/\[([^\]\n]{1,240})\]\((https?:\/\/[^\s)]+)\)|(?<![\w"'=])(https?:\/\/[^\s<>"')]+)/g)) {
    const url = short(match[2] || match[3], 2000);
    if (seen.has(url)) continue;
    seen.add(url);
    results.push({ title: short(match[1] || url, 240), url });
    if (results.length === 8) break;
  }
  return results;
}

function lifecycle(raw) {
  const outer = /^\s*<pasted_content\b[^>]*>\s*([\s\S]*?)\s*<\/pasted_content\b[^>]*>\s*$/i.exec(raw);
  const text = (outer ? outer[1] : raw).trim();
  const tag = /^\[([A-ZÁÉÍÓÚÑ][A-ZÁÉÍÓÚÑ0-9-]{1,30})(?:\s[^\]]*)?\]/u.exec(text)?.[1];
  if (!tag) return null;
  const after = text.slice(text.indexOf(']') + 1).trim();
  const stage = /(?:^|\s)etapa=([a-z][a-z0-9_-]*)\b/i.exec(after)?.[1];
  // A wrapper event (a new lead's assignment) quotes the person's own line as a later tagged line: show that line.
  const inner = /\n\s*(\[[A-ZÁÉÍÓÚÑ][A-ZÁÉÍÓÚÑ0-9-]{1,30}\][^\n]*)\s*$/u.exec(after)?.[1];
  const quoted = inner ? lifecycle(inner) : null;
  const card = quoted ? { who: quoted.who, body: quoted.body } : lifecycleBody(tag, after);
  return { tag, ...(card.who ? { who: short(card.who, 100) } : {}), body: card.body, ...(stage ? { stage } : {}), text: redact(text.slice(0, 4000)).slice(0, 4000) };
}

const JID = /<[^<>]+@(?:s\.whatsapp\.net|g\.us|lid|newsletter|broadcast)>/i;
const FIELDS = /^(?:[a-z_]+=\S*\s+)*/i;

function lifecycleBody(tag, after) {
  const contact = /(?:^|[|)]\s*)([^\n|<>]{2,100})\s*<[^<>]+@(?:s\.whatsapp\.net|g\.us|lid|newsletter|broadcast)>/i.exec(after);
  let who = contact?.[1]?.replace(/^.*\)\s*/, '').replace(/^.*\bUTC\s+/, '').replace(/^[\w-]+:\s*/, '').replace(FIELDS, '').trim();
  let content = after.replace(/\s+etapa=\S+\s*$/, '');
  if (tag === 'WAITING') {
    // The alert puts its useful words after the contact id; the timestamp precedes it.
    content = /<[^<>]+@(?:s\.whatsapp\.net|g\.us|lid|newsletter|broadcast)>(?:\s+account=\S+)?:\s*([^;\n]+)/i.exec(content)?.[1] ?? content;
  } else if (tag === 'FOLLOW-UP') {
    const scheduled = /^([^:\n|]{2,100}):\s*([^\n]+?)(?:\s+\|\s+[^\n]+)?$/.exec(content);
    // The chat facts the lifecycle appends ("(nuestro último mensaje: …; el suyo: …)") stay in "show all".
    if (scheduled) { who = scheduled[1].trim(); content = scheduled[2].replace(/\s+\((?:nuestro último mensaje|el suyo|una semana después del nuestro):[\s\S]*\)$/, ''); }
  } else if (contact && content.includes(' | ')) {
    const head = content.split(/\s+\|\s+/)[0];
    const jid = JID.exec(head);
    // Incoming lines put the message before the contact; notices about our own message put it after (id=… («…») detail).
    content = jid ? head.slice(jid.index + jid[0].length).replace(/^\s*id=\S+\s*/, '').replace(/^\((«[\s\S]*?»)\)/, '$1') : head.replace(FIELDS, '');
  }
  return { who, body: redact(content.replace(/\s+/g, ' ').trim()).slice(0, 300) };
}

const TAG = (name, s) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(s)?.[1]?.trim();
/** Claude writes task notices as a user row or a queued-command attachment whose text STARTS with the tag (measured
 *  2026-10-21: 297k user strings, 91k attachments with commandMode 'task-notification', none elsewhere). Text that only
 *  quotes a notice (a relayed customer message, a paste) is a human message, never a notice. */
export function claudeTaskNotice(row) {
  const content = row?.type === 'attachment' && row.attachment?.type === 'queued_command' ? (row.attachment.commandMode === 'task-notification' ? row.attachment.prompt : null)
    : row?.type === 'user' ? row.message?.content : null;
  return taskNotice(content);
}
function taskNotice(content) {
  const raw = resultText(content).trimStart();
  if (!raw.startsWith('<task-notification>')) return null;
  const start = 0;
  const end = raw.indexOf('</task-notification>', start);
  if (end < 0) return null;
  const text = raw.slice(start, end + '</task-notification>'.length);
  return { id: TAG('task-id', text) ?? null, tool: TAG('tool-use-id', text) ?? null,
    status: TAG('status', text) ?? null, summary: TAG('summary', text) ?? null, result: TAG('result', text) ?? null };
}
const CMUX_DROP = /\/tmp\/cmux-drop-[0-9a-f-]+\.(?:png|jpe?g|gif|webp)/gi;
const IMAGE_REF = /\[Image #\d+\]/g;

/** A human message's text without injected blocks, and how many images it carried. */
function humanText(content) {
  let text = '';
  let images = 0;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    for (const b of content) {
      if (b?.type === 'text') text += (text ? '\n' : '') + b.text;
      else if (b?.type === 'image') images++;
    }
  }
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  // Uploads are delivered to the CLI by absolute path. The conversation is owner-facing and must retain only the name.
  text = text.split('\n').map(line => line.replace(/(^|Attached file:\s*)\/[^\n]*\/uploads\/\d{8}\/[0-9a-f-]{36}-([^\n/\\]+)$/i, '$1$2')).join('\n');
  // Forge: text the owner pasted is kept by Claude Code as <pasted_content …>…</pasted_content>: his own words are the
  // message, each pasted block its own part (never the tags)
  const pasted = [];
  text = text.replace(PASTED, (_all, body) => {
    const clip = body.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
    if (clip.trim()) pasted.push({ text: redact(clip.slice(0, TEXT_CHARS)), lines: clip.split(/\r?\n/).length });
    return ' ';
  });
  const drops = text.match(CMUX_DROP)?.length ?? 0;
  const refs = text.match(IMAGE_REF)?.length ?? 0;
  text = text.replace(CMUX_DROP, ' ').replace(IMAGE_REF, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  return { text, images: Math.max(images, drops, refs), pasted };
}
/** The same owner-facing text used for a user event, while its CLI queue still owns the message. */
export function queuedText(content) {
  if (/^(?:<task-notification>|<local-command|<command-name>|\[FORGE_HARNESS_HANDOFF\])/i.test(content.trimStart())) return '';
  const human = humanText(content);
  return [redact(human.text.slice(0, TEXT_CHARS)), ...human.pasted.map(block => block.text)].filter(Boolean).join('\n');
}
const PASTED = /<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content\b[^>]*>/g;

/** A subswitch prompt is transport housekeeping, not an owner's turn. */
export function isSubswitchHandoff(text) {
  return typeof text === 'string' && (/^\[subswitch\] /.test(text) || /^The account was moved after a usage wall\./.test(text) || /^subswitch moved this session to a working Claude account/.test(text));
}

/** Only API errors that describe a Claude usage wall can be hidden after a handoff. */
export function isUsageLimitError(text) {
  return typeof text === 'string' && /(?:\b(?:hit|reached)\b.{0,100}\b(?:weekly|monthly|5.hour|usage|spend|model)?\s*limit\b|\b(?:usage|weekly|monthly|5.hour|spend|model)\b.{0,100}\blimit\b)/i.test(text);
}

/** The text a human record or a queued command carries, used only to recognise the same prompt recorded twice. */
function promptKey(content) {
  return (typeof content === 'string' ? content : resultText(content)).trim();
}

/**
 * Incremental Claude Code normalizer. `push` takes records in file order (with the byte offset of each record when the
 * caller knows it) and returns the events it created or changed, in event order. State is bounded by `window` events:
 * the oldest events (and their tool index entries) are dropped, and `evicted` reports their ids.
 * `normalizeClaude` below is the batch form and produces exactly the same events.
 */
export class ClaudeNormalizer {
  constructor(window = Infinity) {
    this.window = window;
    this.events = [];
    this.byTool = new Map(); // tool_use id → event
    this.seen = new Set(); // record uuids, FIFO-bounded
    this.queued = []; // prompt keys of queued commands a later user record may repeat
    this.model = undefined;
    this.effort = undefined;
    this.pending = new WeakMap(); // edit event → tool input, until its result arrives
    this.toolOf = new WeakMap(); // event → its tool_use id
    this.offsets = new WeakMap(); // event → { src, upd } byte offsets of the record that created / last changed it
    this.oldest = 0; // byte offset of the oldest event still in the window
    this.pendingLimitErrors = [];
  }

  /** Byte offsets of the record that created an event and of the record that changed it last (undefined when unknown). */
  offsetOf(ev) {
    return this.offsets.get(ev);
  }

  push(records, offsets) {
    const dirty = new Set();
    const removed = [];
    for (let i = 0; i < records.length; i++) this.one(records[i], offsets?.[i], dirty, removed);
    const evicted = [];
    if (this.events.length > this.window) {
      for (const ev of this.events.splice(0, this.events.length - this.window)) {
        evicted.push(ev.id);
        dirty.delete(ev);
        const tool = this.toolOf.get(ev);
        if (tool !== undefined && this.byTool.get(tool) === ev) this.byTool.delete(tool);
      }
      this.oldest = this.offsets.get(this.events[0])?.src ?? this.oldest;
    }
    if (this.seen.size > this.window) {
      const drop = this.seen.size - this.window;
      let n = 0;
      for (const uuid of this.seen) {
        if (n++ >= drop) break;
        this.seen.delete(uuid);
      }
    }
    if (this.queued.length > 64) this.queued.splice(0, this.queued.length - 64);
    this.pendingLimitErrors = this.pendingLimitErrors.filter(ev => this.events.includes(ev));
    return { changed: this.events.filter((ev) => dirty.has(ev)), evicted, removed };
  }

  one(r, offset, dirty, removed) {
    if (!r || typeof r !== 'object' || r.isSidechain) return;
    const events = this.events;
    const recordKey = String(r.uuid ?? `${r.message?.id ?? r.sessionId ?? 'record'}:${r.apiBlockIndex ?? r.timestamp ?? ''}`);
    let blockIndex = 0;
    const id = (p) => `${p}:${recordKey}:${blockIndex++}`;
    const add = (ev) => {
      events.push(ev);
      this.offsets.set(ev, { src: offset, upd: offset });
      dirty.add(ev);
      return ev;
    };
    const touch = (ev) => {
      const o = this.offsets.get(ev);
      if (o) o.upd = offset;
      else this.offsets.set(ev, { src: offset, upd: offset });
      dirty.add(ev);
    };
    if (r.uuid) {
      if (this.seen.has(r.uuid)) return;
      this.seen.add(r.uuid);
    }
    const at = r.timestamp;
    if (r.effort) this.effort = r.effort;
    if (r.type === 'assistant') {
      const msg = r.message ?? {};
      if (msg.model && msg.model !== '<synthetic>') this.model = msg.model;
      if (r.isApiErrorMessage) {
        const ev = add({ k: 'error', id: id('e'), at, text: short(resultText(msg.content) || r.errorDetails || `Error ${r.apiErrorStatus ?? ''}`, 400) });
        if (isUsageLimitError(ev.text)) this.pendingLimitErrors.push(ev);
        return;
      }
      for (const b of msg.content ?? []) {
        if (b.type === 'text') {
          const t = String(b.text ?? '').trim();
          if (t && t !== '(no content)') add({ k: 'text', id: id('t'), at, md: redact(t.slice(0, TEXT_CHARS)) });
        } else if (b.type === 'thinking') {
          const t = String(b.thinking ?? '').trim();
          add({ k: 'thinking', id: id('th'), at, ms: r.thinkingDurationMs ?? undefined, ...(t ? { text: clip(t, THINK_CHARS, 40) } : {}) });
        } else if (b.type === 'tool_use') {
          const name = b.name;
          const input = b.input ?? {};
          let ev;
          if (name === 'Edit' || name === 'Write' || name === 'MultiEdit') {
            ev = { k: 'edit', id: id('d'), at, tool: name, path: short(input.file_path, 240), file: base(input.file_path), add: 0, del: 0, hunks: [] };
            this.pending.set(ev, input);
          } else if (name === 'AskUserQuestion') {
            ev = {
              k: 'question',
              id: id('q'),
              at,
              questions: (input.questions ?? []).map((q) => ({ q: redact(q.question ?? ''), header: short(q.header ?? '', 40), multi: !!q.multiSelect, options: (q.options ?? []).map((o) => ({ label: short(o.label, 120), description: short(o.description ?? '', 240) })) })),
            };
          } else if (name === 'Agent' || name === 'Task') {
            ev = { k: 'agent', id: id('a'), at, description: short(input.description, 120), subagent: short(input.subagent_type || 'general-purpose', 40), model: input.model ? short(input.model, 40) : undefined, prompt: clip(String(input.prompt ?? ''), 900, 16), background: !!input.run_in_background, status: 'running' };
          } else {
            const kind = TOOL_KIND[name] ?? (name.startsWith('mcp__') ? 'mcp' : 'other');
            ev = { k: 'tool', id: id('c'), at, kind, name, status: 'running', ...toolSummary(name, input) };
          }
          this.byTool.set(b.id, ev);
          this.toolOf.set(ev, b.id);
          add(ev);
        }
      }
    } else if (r.type === 'api-request-blob' && r.message?.role === 'user' && Array.isArray(r.message.content)) {
      // The CLI's copy of what it sent the model. A step whose result never reached the transcript (a foreground
      // subagent cut by a new message, measured 2026-11-30) has its only result here: "[Tool result missing due to
      // internal error]" with is_error. It ended, failed; nothing else in a blob changes a step.
      for (const b of r.message.content) {
        if (b?.type !== 'tool_result' || !b.is_error) continue;
        const ev = this.byTool.get(b.tool_use_id);
        const text = resultText(b.content);
        if (!ev || !/Tool result missing due to internal error|\[Request interrupted by user/i.test(text)) continue;
        if (ev.k === 'agent' && ev.status === 'running') ev.status = 'failed';
        else if (ev.k === 'tool' && ev.status === 'running') Object.assign(ev, { error: true, status: 'failed', out: detailOutput(text, 1500) });
        else continue;
        touch(ev);
      }
    } else if (r.type === 'user') {
      const msg = r.message ?? {};
      const content = msg.content;
      const blocks = Array.isArray(content) ? content : [];
      const results = blocks.filter((b) => b?.type === 'tool_result');
      if (results.length) {
        for (const b of results) {
          const ev = this.byTool.get(b.tool_use_id);
          if (!ev) continue;
          const text = resultText(b.content);
          const tr = r.toolUseResult;
          const took = ms(ev.at, at);
          if (ev.k === 'tool') {
            const limit = ev.name === 'Bash' || ev.kind === 'mcp' ? 4000 : 1500;
            Object.assign(ev, { out: detailOutput(text, limit, ev.name === 'Bash'), error: !!b.is_error, status: b.is_error ? 'failed' : 'done', ms: took });
            if (ev.name === 'WebSearch') ev.results = webResults(b.content);
          } else if (ev.k === 'edit') {
            const input = this.pending.get(ev) ?? {};
            let d;
            if (tr && typeof tr === 'object' && Array.isArray(tr.structuredPatch) && tr.structuredPatch.length) d = fromStructuredPatch(tr.structuredPatch);
            else if (ev.tool === 'Write' && tr?.type === 'create') d = fromNewFile(input.content);
            else if (ev.tool === 'Write') d = { add: 0, del: 0, hunks: [], cut: false, rewrote: true };
            else if (ev.tool === 'Edit') d = fromStrings(input.old_string, input.new_string);
            if (ev.tool === 'Write' && tr?.type === 'create') ev.created = true;
            if (d) Object.assign(ev, d);
            if (b.is_error) Object.assign(ev, { error: true, out: clip(text, 300, 4) });
            ev.ms = took;
            this.pending.delete(ev);
          } else if (ev.k === 'question') {
            const answers = tr && typeof tr === 'object' && tr.answers && typeof tr.answers === 'object' ? tr.answers : null;
            if (answers) ev.answers = Object.fromEntries(Object.entries(answers).map(([k, v]) => [redact(k), short(Array.isArray(v) ? v.join(', ') : v, 300)]));
            else if (b.is_error || /declined|rejected|dismiss/i.test(text)) ev.answers = {};
          } else if (ev.k === 'agent') {
            if (tr && typeof tr === 'object' && tr.status === 'async_launched') ev.status = ev.status === 'failed' || b.is_error ? 'failed' : 'running';
            else {
              ev.status = b.is_error || /\[Request interrupted by user\]|Tool result missing due to internal error/i.test(text) ? 'failed' : 'done';
              ev.result = clip(text, 1400, 24);
              ev.ms = took;
            }
          }
          touch(ev);
        }
        return;
      }
      if (r.isMeta) return;
      if (r.isCompactSummary) {
        const last = [...events].reverse().find((e) => e.k === 'compact');
        if (last && !last.summary) {
          last.summary = clip(typeof content === 'string' ? content : resultText(content), 1200, 20);
          touch(last);
        }
        return;
      }
      // A message typed while the session was busy is recorded first as a queued command; when Claude later records
      // the same prompt as a user row too, the queued one already stands for it.
      const key = promptKey(content);
      const repeat = key ? this.queued.indexOf(key) : -1;
      if (repeat >= 0) {
        this.queued.splice(repeat, 1);
        return;
      }
      if (this.human(content, at, id, add, touch, dirty, removed)) this.queued.length = 0;
    } else if (r.type === 'attachment' && r.attachment?.type === 'queued_command') {
      const a = r.attachment;
      if (a.commandMode !== 'prompt' && a.commandMode !== 'task-notification') return;
      const content = a.prompt;
      const key = promptKey(content);
      if (!key && !(Array.isArray(content) && content.length)) return;
      this.human(content, a.timestamp ?? at, id, add, touch, dirty, removed);
      if (key) this.queued.push(key);
    } else if (r.type === 'system') {
      if (r.subtype === 'compact_boundary') {
        const meta = r.compactMetadata ?? {};
        add({ k: 'compact', id: id('x'), at, trigger: meta.trigger === 'auto' ? 'auto' : 'manual', tokens: meta.preTokens ?? meta.preCompactTokenCount ?? undefined });
      } else if (r.subtype === 'turn_duration' && typeof r.durationMs === 'number') {
        add({ k: 'turn', id: id('r'), at, ms: r.durationMs });
      }
      // a queued prompt is delivered within the turn it was typed in: once that turn ends, a later identical user row
      // is a new message
      if (r.subtype === 'turn_duration') this.queued.length = 0;
    }
  }

  /** What a human record (or a queued command) contributes. True when it produced a human `user` event. */
  human(content, at, id, add, touch, dirty, removed) {
    const raw = typeof content === 'string' ? content : resultText(content);
    if (/^\[(?:FORGE|FORJA)_HARNESS_HANDOFF\]/.test(raw)) return false;
    if (isSubswitchHandoff(raw)) {
      for (const ev of this.pendingLimitErrors) {
        const index = this.events.indexOf(ev);
        if (index >= 0) { this.events.splice(index, 1); dirty.delete(ev); removed.push(ev.id); }
      }
      this.pendingLimitErrors.length = 0;
      return false;
    }
    const notice = taskNotice(content);
    if (notice) {
      const { tool: toolId, status, summary, result } = notice;
      const ev = toolId ? this.byTool.get(toolId) : undefined;
      if (ev?.k === 'agent') {
        ev.status = status === 'completed' ? 'done' : status === 'failed' || status === 'killed' ? 'failed' : ev.status;
        if (result) ev.result = clip(result, 1400, 24);
        ev.ms = ms(ev.at, at);
        touch(ev);
        return false;
      }
      add({ k: 'notice', id: id('n'), at, text: short(summary || status || 'Tarea en segundo plano', 200), ...(status === 'failed' ? { error: true } : {}) });
      return false;
    }
    if (raw.startsWith('<local-command-stdout>') || raw.startsWith('<local-command-stderr>') || raw.startsWith('<local-command-caveat>')) return false;
    if (raw.startsWith('<command-name>')) {
      const name = TAG('command-name', raw) ?? '';
      if (name && name !== '/compact') add({ k: 'command', id: id('m'), at, text: short(`${name} ${TAG('command-args', raw) ?? ''}`.trim(), 160) });
      return false;
    }
    if (/^\[Request interrupted by user/.test(raw)) {
      for (const ev of this.events) if (ev.k === 'agent' && ev.status === 'running') { ev.status = 'failed'; touch(ev); }
      add({ k: 'notice', id: id('n'), at, text: 'Interrumpido' });
      return false;
    }
    const event = lifecycle(raw);
    if (event && event.tag !== 'owner') { add({ k: 'event', id: id('v'), at, ...event }); return true; }
    const { text, images, pasted } = humanText(content);
    if (!text && !images && !pasted.length) return false;
    if (text === '/compact') return false;
    // a message another session sent into this pane ("[king 21:07Z] (prog-tablero) …")
    const from = event?.tag === 'owner' ? 'owner' : /^\[([a-z][\w-]{1,40})(?: \d{1,2}:\d{2}Z?)?\]/.exec(text)?.[1];
    add({ k: 'user', id: id('u'), at, text: redact(event?.tag === 'owner' ? event.text : text.slice(0, TEXT_CHARS)), ...(images ? { images } : {}), ...(pasted.length && !event ? { pasted } : {}), ...(from ? { from } : {}) });
    return true;
  }
}

/**
 * Claude Code records (parsed JSONL objects, file order) → { events, model, effort }.
 * `records` may start in the middle of a file: tool results whose call is not in it are dropped.
 */
export function normalizeClaude(records) {
  const n = new ClaudeNormalizer();
  n.push(records);
  return { events: n.events, model: n.model, effort: n.effort };
}

// ---------- Codex TUI ----------

/** Codex rollout records (parsed JSONL objects, file order) → { events, model, effort }. */
export function normalizeCodex(records) {
  const events = [];
  const seen = new Map();
  let model;
  let effort;
  let n = 0;
  for (const r of records) {
    let inRecord = 0;
    const id = (p) => r.__forjaOffset === undefined ? `${p}${++n}` : `${p}:${r.__forjaOffset}:${inRecord++}`;
    const p = r?.payload ?? {};
    const at = r.timestamp;
    if (r.type === 'turn_context') {
      if (p.model) model = p.model;
      if (p.effort || p.reasoning_effort) effort = p.effort || p.reasoning_effort;
      continue;
    }
    if (r.type === 'compacted') continue; // the completed ContextCompaction item is the marker
    if (r.type !== 'event_msg') continue;
    if (p.type === 'task_complete') {
      if (p.error?.message) events.push({ k: 'error', id: id('e'), at, text: short(p.error.message, 400) });
      events.push({ k: 'turn', id: id('r'), at, ...(typeof p.duration_ms === 'number' ? { ms: p.duration_ms } : {}) });
      continue;
    }
    if (p.type === 'turn_aborted') {
      events.push({ k: 'notice', id: id('n'), at, text: 'Interrumpido' });
      continue;
    }
    if (!['item_started', 'item_updated', 'item_completed'].includes(p.type)) continue;
    const it = p.item ?? {};
    const previous = it.id ? seen.get(it.id) : undefined;
    // A started/updated/completed item is one block. Keep the first id so the client replaces it in place.
    const startIndex = events.length;
    const start = toIso(p.started_at_ms) ?? at;
    const took = typeof p.started_at_ms === 'number' && typeof p.completed_at_ms === 'number' ? p.completed_at_ms - p.started_at_ms : undefined;
    switch (it.type) {
      case 'UserMessage': {
        let images = 0;
        let text = '';
        for (const b of it.content ?? []) {
          if (b?.type === 'text') text += (text ? '\n' : '') + b.text;
          else if (/image/i.test(b?.type ?? '')) images++;
        }
        const human = humanText(text);
        const event = lifecycle(text);
        text = human.text;
        if (/^\[(?:FORGE|FORJA)_HARNESS_HANDOFF\]/.test(text)) break;
        if (event && event.tag !== 'owner') events.push({ k: 'event', id: id('v'), at: start, ...event });
        else if (text || images || human.pasted.length) events.push({ k: 'user', id: id('u'), at: start, text: event?.tag === 'owner' ? event.text : redact(text.slice(0, TEXT_CHARS)), ...(images ? { images } : {}), ...(human.pasted.length && !event ? { pasted: human.pasted } : {}), ...(event?.tag === 'owner' ? { from: 'owner' } : {}) });
        break;
      }
      case 'AgentMessage': {
        for (const block of it.content ?? []) {
          const t = String(block?.text ?? '').trim();
          if (t) events.push({ k: 'text', id: id('t'), at: start, md: redact(t.slice(0, TEXT_CHARS)), ...(it.phase ? { phase: it.phase } : {}) });
        }
        if (Array.isArray(it.questions) && it.questions.length) {
          events.push({ k: 'question', id: id('q'), at: start, questions: it.questions.map((q) => ({ q: redact(q.title ?? q.question ?? ''), header: short(q.header ?? '', 40), multi: !!q.multi_select, options: (q.options ?? []).map((o) => (typeof o === 'string' ? { label: short(o, 120), description: '' } : { label: short(o.label ?? o.title, 120), description: short(o.description ?? '', 240) })) })) });
        }
        break;
      }
      case 'Reasoning':
        events.push({ k: 'thinking', id: id('th'), at: start, ms: took });
        break;
      case 'CommandExecution': {
        const cmd = it.parsed_cmd?.[0]?.cmd ?? (Array.isArray(it.command) ? it.command.join(' ') : String(it.command ?? ''));
        const parsed = it.parsed_cmd?.[0]?.type;
        const kind = parsed === 'read' ? 'read' : parsed === 'search' || parsed === 'list_files' ? 'search' : 'bash';
        const dur = it.duration ? Math.round((it.duration.secs ?? 0) * 1000 + (it.duration.nanos ?? 0) / 1e6) : took;
        const lane = /\bsystemd-run\b[^\n]*--unit(?:=|\s+)(cx-[\w-]+)/.exec(cmd)?.[1];
        if (lane) events.push({ k: 'agent', id: id('a'), at: start, description: short(lane, 120), subagent: 'lane', status: p.type === 'item_completed' && it.exit_code !== 0 ? 'failed' : 'running', ms: p.type === 'item_completed' ? dur : undefined });
        else events.push({ k: 'tool', id: id('c'), at: start, kind, name: 'exec', label: short(cmd.split('\n')[0], 140), cmd: clip(cmd, CMD_CHARS, 80).slice(0, CMD_CHARS), ...(p.type === 'item_completed' ? { out: detailOutput(it.aggregated_output ?? it.formatted_output ?? it.stdout ?? '', 4000, true) } : {}), error: it.status === 'failed' || typeof it.exit_code === 'number' && it.exit_code !== 0, status: p.type !== 'item_completed' ? 'running' : it.status === 'failed' || typeof it.exit_code === 'number' && it.exit_code !== 0 ? 'failed' : 'done', ms: p.type === 'item_completed' ? dur ?? 0 : undefined });
        break;
      }
      case 'FileChange':
        for (const [path, ch] of Object.entries(it.changes ?? {})) {
          const d = ch.unified_diff ? fromUnifiedDiff(ch.unified_diff) : ch.content ? fromNewFile(ch.content) : { add: 0, del: 0, hunks: [], cut: false };
          events.push({ k: 'edit', id: id('d'), at: start, tool: ch.type === 'add' ? 'Write' : 'Edit', path: short(path, 240), file: base(path), ...(ch.type === 'add' ? { created: true } : {}), ...d, error: it.status === 'failed', out: clip(it.stderr || it.stdout || ''), ms: p.type === 'item_completed' ? took ?? 0 : undefined });
        }
        break;
      case 'McpToolCall':
        if (/^(?:spawn_agent|collaboration\.spawn_agent)$/.test(String(it.tool ?? ''))) events.push({ k: 'agent', id: id('a'), at: start, description: short(it.arguments?.task_name || it.name || 'Agente', 120), subagent: 'agent', status: p.type !== 'item_completed' ? 'running' : it.status === 'failed' ? 'failed' : 'done', ms: p.type === 'item_completed' ? took ?? 0 : undefined });
        else events.push({ k: 'tool', id: id('c'), at: start, kind: 'mcp', name: `${it.server ?? ''}.${it.tool ?? ''}`, label: short(`${it.server ?? ''} · ${it.tool ?? ''}`, 120), ...(p.type === 'item_completed' ? { out: detailOutput(typeof it.result === 'string' ? it.result : JSON.stringify(it.result ?? ''), 4000, true) } : {}), error: it.status === 'failed', status: p.type !== 'item_completed' ? 'running' : it.status === 'failed' ? 'failed' : 'done', ms: p.type === 'item_completed' ? took ?? 0 : undefined });
        break;
      case 'Extension':
        if (it.kind === 'clock.sleep') events.push({ k: 'tool', id: id('c'), at: start, kind: 'wait', name: 'sleep', label: 'Esperar', ms: p.type === 'item_completed' ? it.durationMs ?? took ?? 0 : undefined });
        else if (it.kind === 'web.search') events.push({ k: 'tool', id: id('c'), at: start, kind: 'web', name: 'web.search', label: short(it.query ?? 'Búsqueda web', 140), query: short(it.query ?? '', 2000), ...(p.type === 'item_completed' ? { results: webResults(it.result ?? it.results ?? ''), out: detailOutput(resultText(it.result ?? it.results ?? ''), 1500) } : {}), status: p.type === 'item_completed' ? 'done' : 'running', ms: p.type === 'item_completed' ? it.durationMs ?? took ?? 0 : undefined });
        break;
      case 'ImageView':
        events.push({ k: 'tool', id: id('c'), at: start, kind: 'read', name: 'image', label: base(it.path) || 'imagen', ms: p.type === 'item_completed' ? took ?? 0 : undefined });
        break;
      case 'ContextCompaction':
        events.push({ k: 'compact', id: id('x'), at: start, trigger: 'auto' });
        break;
      default:
        break;
    }
    if (it.id && events.length > startIndex) {
      const fresh = events.splice(startIndex);
      if (previous) {
        for (let i = 0; i < fresh.length; i++) {
          const old = previous[i];
          if (old) { fresh[i].id = old.id; Object.assign(old, fresh[i]); }
          else events.push(fresh[i]);
        }
        if (fresh.length > previous.length) previous.push(...fresh.slice(previous.length));
      } else { events.push(...fresh); seen.set(it.id, fresh); }
    }
  }
  return { events, model, effort };
}

/** Incremental adapter for the common tail: bounded source rows, stable ids, changed blocks and byte offsets. */
export class CodexNormalizer {
  constructor(window = Infinity) { this.window = window; this.rows = []; this.offsets = []; this.events = []; this.oldest = 0; this.positions = new Map(); }
  offsetOf(event) { return this.positions.get(event.id); }
  push(rows, offsets) {
    const before = new Map(this.events.map(event => [event.id, JSON.stringify(event)]));
    for (let i = 0; i < rows.length; i++) { this.rows.push({ ...rows[i], __forjaOffset: offsets?.[i] ?? this.rows.length }); this.offsets.push(offsets?.[i] ?? this.rows.length); }
    if (this.rows.length > this.window * 3) { const drop = this.rows.length - this.window * 3; this.rows.splice(0, drop); this.offsets.splice(0, drop); this.oldest = this.offsets[0] ?? 0; }
    const next = normalizeCodex(this.rows).events.slice(-this.window);
    this.events = next;
    const lastItemOffset = new Map();
    const itemAtOffset = new Map();
    for (let i = 0; i < this.rows.length; i++) {
      const item = this.rows[i]?.payload?.item;
      const offset = this.offsets[i];
      if (!item?.id) continue;
      lastItemOffset.set(item.id, offset);
      itemAtOffset.set(offset, item.id);
    }
    this.positions = new Map(next.map(event => {
      const src = Number(String(event.id).split(':')[1]);
      return [event.id, { src, upd: lastItemOffset.get(itemAtOffset.get(src)) ?? src }];
    }));
    const ids = new Set(next.map(event => event.id));
    return { changed: next.filter(event => before.get(event.id) !== JSON.stringify(event)), evicted: [...before.keys()].filter(id => !ids.has(id)) };
  }
}

// ---------- turns ----------

/** Keep the last `turns` human turns (a turn starts at a human message). */
export function lastTurns(events, turns) {
  let count = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    if ((events[i].k === 'user' || events[i].k === 'event') && ++count === turns) return events.slice(i);
  }
  return events;
}
