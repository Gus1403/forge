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
const CMD_CHARS = 400;
const THINK_CHARS = 1600;
const TEXT_CHARS = 24000;
const DIFF_LINES = 80;

// ---------- redaction ----------

const SECRET_PATTERNS = [
  // key = value / "key": "value" for anything that names a secret
  [/((?:api[_-]?key|apikey|secret|token|passw(?:or)?d|pwd|authorization|bearer|private[_-]?key|access[_-]?key|client[_-]?secret|session[_-]?key|cookie)["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi, '$1[oculto]'],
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

/** Hide what looks like a secret, an e-mail or a phone number. */
export function redact(text) {
  if (typeof text !== 'string' || !text) return text ?? '';
  let out = text;
  for (const [re, to] of SECRET_PATTERNS) out = out.replace(re, to);
  return out;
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
      return { label: short(i.description || String(i.command ?? '').split('\n')[0], 140), cmd: clip(String(i.command ?? ''), CMD_CHARS, 8), bg: !!i.run_in_background };
    case 'Read':
      return { label: base(i.file_path), path: short(i.file_path, 240) };
    case 'Grep':
      return { label: short(`${i.pattern ?? ''}${i.path ? ` · ${base(i.path)}` : ''}`, 120), cmd: short(i.pattern, 200) };
    case 'Glob':
      return { label: short(i.pattern, 120) };
    case 'WebSearch':
      return { label: short(i.query, 140) };
    case 'WebFetch':
      return { label: short(i.url, 140) };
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

const TAG = (name, s) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(s)?.[1]?.trim();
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
  const drops = text.match(CMUX_DROP)?.length ?? 0;
  const refs = text.match(IMAGE_REF)?.length ?? 0;
  text = text.replace(CMUX_DROP, ' ').replace(IMAGE_REF, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  return { text, images: Math.max(images, drops, refs) };
}

/**
 * Claude Code records (parsed JSONL objects, file order) → { events, model, effort }.
 * `records` may start in the middle of a file: tool results whose call is not in it are dropped.
 */
export function normalizeClaude(records) {
  const events = [];
  const byTool = new Map(); // tool_use id → event
  const seen = new Set();
  let model;
  let effort;
  let recordKey = '';
  let blockIndex = 0;
  const id = (p) => `${p}:${recordKey}:${blockIndex++}`;
  for (const r of records) {
    if (!r || typeof r !== 'object' || r.isSidechain) continue;
    recordKey = String(r.uuid ?? `${r.message?.id ?? r.sessionId ?? 'record'}:${r.apiBlockIndex ?? r.timestamp ?? ''}`);
    blockIndex = 0;
    if (r.uuid) {
      if (seen.has(r.uuid)) continue;
      seen.add(r.uuid);
    }
    const at = r.timestamp;
    if (r.effort) effort = r.effort;
    if (r.type === 'assistant') {
      const msg = r.message ?? {};
      if (msg.model && msg.model !== '<synthetic>') model = msg.model;
      if (r.isApiErrorMessage) {
        events.push({ k: 'error', id: id('e'), at, text: short(resultText(msg.content) || r.errorDetails || `Error ${r.apiErrorStatus ?? ''}`, 400) });
        continue;
      }
      for (const b of msg.content ?? []) {
        if (b.type === 'text') {
          const t = String(b.text ?? '').trim();
          if (t && t !== '(no content)') events.push({ k: 'text', id: id('t'), at, md: redact(t.slice(0, TEXT_CHARS)) });
        } else if (b.type === 'thinking') {
          const t = String(b.thinking ?? '').trim();
          events.push({ k: 'thinking', id: id('th'), at, ms: r.thinkingDurationMs ?? undefined, ...(t ? { text: clip(t, THINK_CHARS, 40) } : {}) });
        } else if (b.type === 'tool_use') {
          const name = b.name;
          const input = b.input ?? {};
          let ev;
          if (name === 'Edit' || name === 'Write' || name === 'MultiEdit') {
            ev = { k: 'edit', id: id('d'), at, tool: name, path: short(input.file_path, 240), file: base(input.file_path), add: 0, del: 0, hunks: [], pending: { input } };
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
            ev = { k: 'tool', id: id('c'), at, kind, name, ...toolSummary(name, input) };
          }
          byTool.set(b.id, ev);
          events.push(ev);
        }
      }
    } else if (r.type === 'user') {
      const msg = r.message ?? {};
      const content = msg.content;
      const blocks = Array.isArray(content) ? content : [];
      const results = blocks.filter((b) => b?.type === 'tool_result');
      if (results.length) {
        for (const b of results) {
          const ev = byTool.get(b.tool_use_id);
          if (!ev) continue;
          const text = resultText(b.content);
          const tr = r.toolUseResult;
          const took = ms(ev.at, at);
          if (ev.k === 'tool') {
            Object.assign(ev, { out: clip(text), error: !!b.is_error, ms: took });
          } else if (ev.k === 'edit') {
            const input = ev.pending.input;
            let d;
            if (tr && typeof tr === 'object' && Array.isArray(tr.structuredPatch) && tr.structuredPatch.length) d = fromStructuredPatch(tr.structuredPatch);
            else if (ev.tool === 'Write' && tr?.type === 'create') d = fromNewFile(input.content);
            else if (ev.tool === 'Write') d = { add: 0, del: 0, hunks: [], cut: false, rewrote: true };
            else if (ev.tool === 'Edit') d = fromStrings(input.old_string, input.new_string);
            if (ev.tool === 'Write' && tr?.type === 'create') ev.created = true;
            if (d) Object.assign(ev, d);
            if (b.is_error) Object.assign(ev, { error: true, out: clip(text, 300, 4) });
            ev.ms = took;
            delete ev.pending;
          } else if (ev.k === 'question') {
            const answers = tr && typeof tr === 'object' && tr.answers && typeof tr.answers === 'object' ? tr.answers : null;
            if (answers) ev.answers = Object.fromEntries(Object.entries(answers).map(([k, v]) => [redact(k), short(Array.isArray(v) ? v.join(', ') : v, 300)]));
            else if (b.is_error || /declined|rejected|dismiss/i.test(text)) ev.answers = {};
          } else if (ev.k === 'agent') {
            if (tr && typeof tr === 'object' && tr.status === 'async_launched') ev.status = 'running';
            else {
              ev.status = b.is_error ? 'failed' : 'done';
              ev.result = clip(text, 1400, 24);
              ev.ms = took;
            }
          }
        }
        continue;
      }
      if (r.isMeta) continue;
      if (r.isCompactSummary) {
        const last = [...events].reverse().find((e) => e.k === 'compact');
        if (last && !last.summary) last.summary = clip(typeof content === 'string' ? content : resultText(content), 1200, 20);
        continue;
      }
      const raw = typeof content === 'string' ? content : resultText(content);
      if (raw.startsWith('<task-notification>')) {
        const toolId = TAG('tool-use-id', raw);
        const status = TAG('status', raw);
        const summary = TAG('summary', raw);
        const result = TAG('result', raw);
        const ev = toolId ? byTool.get(toolId) : undefined;
        if (ev?.k === 'agent') {
          ev.status = status === 'completed' ? 'done' : status === 'failed' || status === 'killed' ? 'failed' : ev.status;
          if (result) ev.result = clip(result, 1400, 24);
          ev.ms = ms(ev.at, at);
          continue;
        }
        events.push({ k: 'notice', id: id('n'), at, text: short(summary || status || 'Tarea en segundo plano', 200), ...(status === 'failed' ? { error: true } : {}) });
        continue;
      }
      if (raw.startsWith('<local-command-stdout>') || raw.startsWith('<local-command-stderr>') || raw.startsWith('<local-command-caveat>')) continue;
      if (raw.startsWith('<command-name>')) {
        const name = TAG('command-name', raw) ?? '';
        if (name && name !== '/compact') events.push({ k: 'command', id: id('m'), at, text: short(`${name} ${TAG('command-args', raw) ?? ''}`.trim(), 160) });
        continue;
      }
      if (/^\[Request interrupted by user/.test(raw)) {
        events.push({ k: 'notice', id: id('n'), at, text: 'Interrumpido' });
        continue;
      }
      const { text, images } = humanText(content);
      if (!text && !images) continue;
      if (text === '/compact') continue;
      // a message another session sent into this pane ("[king 21:07Z] (prog-tablero) …")
      const from = /^\[([a-z0-9][\w-]{1,40})(?: \d{1,2}:\d{2}Z?)?\]/i.exec(text)?.[1];
      events.push({ k: 'user', id: id('u'), at, text: redact(text.slice(0, TEXT_CHARS)), ...(images ? { images } : {}), ...(from && from !== 'Image' ? { from } : {}) });
    } else if (r.type === 'system') {
      if (r.subtype === 'compact_boundary') {
        const meta = r.compactMetadata ?? {};
        events.push({ k: 'compact', id: id('x'), at, trigger: meta.trigger === 'auto' ? 'auto' : 'manual', tokens: meta.preTokens ?? meta.preCompactTokenCount ?? undefined });
      } else if (r.subtype === 'turn_duration' && typeof r.durationMs === 'number') {
        events.push({ k: 'turn', id: id('r'), at, ms: r.durationMs });
      }
    }
  }
  for (const ev of events) if (ev.k === 'edit') delete ev.pending;
  return { events, model, effort };
}

// ---------- Codex TUI ----------

function codexText(content) {
  return (content ?? []).map((b) => (typeof b?.text === 'string' ? b.text : '')).filter(Boolean).join('\n');
}

/** Codex rollout records (parsed JSONL objects, file order) → { events, model, effort }. */
export function normalizeCodex(records) {
  const events = [];
  const seen = new Set();
  let model;
  let effort;
  let n = 0;
  const id = (p) => `${p}${++n}`;
  for (const r of records) {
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
      if (typeof p.duration_ms === 'number') events.push({ k: 'turn', id: id('r'), at, ms: p.duration_ms });
      continue;
    }
    if (p.type === 'turn_aborted') {
      events.push({ k: 'notice', id: id('n'), at, text: 'Interrumpido' });
      continue;
    }
    if (p.type !== 'item_completed') continue;
    const it = p.item ?? {};
    if (it.id) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
    }
    const start = toIso(p.started_at_ms) ?? at;
    const took = typeof p.started_at_ms === 'number' && typeof p.completed_at_ms === 'number' ? p.completed_at_ms - p.started_at_ms : undefined;
    switch (it.type) {
      case 'UserMessage': {
        let images = 0;
        let text = '';
        for (const b of it.content ?? []) {
          if (b?.type === 'text') text += (text ? '\n' : '') + b.text;
          else if (/image/.test(b?.type ?? '')) images++;
        }
        text = text.trim();
        if (text || images) events.push({ k: 'user', id: id('u'), at: start, text: redact(text.slice(0, TEXT_CHARS)), ...(images ? { images } : {}) });
        break;
      }
      case 'AgentMessage': {
        const t = codexText(it.content).trim();
        if (t) events.push({ k: 'text', id: id('t'), at: start, md: redact(t.slice(0, TEXT_CHARS)), ...(it.phase ? { phase: it.phase } : {}) });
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
        events.push({ k: 'tool', id: id('c'), at: start, kind, name: 'exec', label: short(cmd.split('\n')[0], 140), cmd: clip(cmd, CMD_CHARS, 8), out: clip(it.aggregated_output ?? it.formatted_output ?? it.stdout ?? ''), error: typeof it.exit_code === 'number' && it.exit_code !== 0, ms: dur });
        break;
      }
      case 'FileChange':
        for (const [path, ch] of Object.entries(it.changes ?? {})) {
          const d = ch.unified_diff ? fromUnifiedDiff(ch.unified_diff) : ch.content ? fromNewFile(ch.content) : { add: 0, del: 0, hunks: [], cut: false };
          events.push({ k: 'edit', id: id('d'), at: start, tool: ch.type === 'add' ? 'Write' : 'Edit', path: short(path, 240), file: base(path), ...(ch.type === 'add' ? { created: true } : {}), ...d, ms: took });
        }
        break;
      case 'McpToolCall':
        events.push({ k: 'tool', id: id('c'), at: start, kind: 'mcp', name: `${it.server ?? ''}.${it.tool ?? ''}`, label: short(`${it.server ?? ''} · ${it.tool ?? ''}`, 120), out: clip(typeof it.result === 'string' ? it.result : JSON.stringify(it.result ?? '')), error: it.status === 'failed', ms: took });
        break;
      case 'Extension':
        if (it.kind === 'clock.sleep') events.push({ k: 'tool', id: id('c'), at: start, kind: 'wait', name: 'sleep', label: 'Esperar', ms: it.durationMs ?? took });
        else if (it.kind === 'web.search') events.push({ k: 'tool', id: id('c'), at: start, kind: 'web', name: 'web.search', label: short(it.query ?? 'Búsqueda web', 140), ms: it.durationMs ?? took });
        break;
      case 'ImageView':
        events.push({ k: 'tool', id: id('c'), at: start, kind: 'read', name: 'image', label: base(it.path) || 'imagen', ms: took });
        break;
      case 'ContextCompaction':
        events.push({ k: 'compact', id: id('x'), at: start, trigger: 'auto' });
        break;
      default:
        break;
    }
  }
  return { events, model, effort };
}

// ---------- turns ----------

/** Keep the last `turns` human turns (a turn starts at a human message). */
export function lastTurns(events, turns) {
  let count = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].k === 'user' && ++count === turns) return events.slice(i);
  }
  return events;
}
