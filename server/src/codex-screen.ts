import { createHash } from 'node:crypto';
import type { ClaudeScreen, ScreenKind } from './claude-screen.js';

const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z])/g;
const SCROLLED = /^((?:\x1b\[[\d;]*m)*›.*?) +\x1b\[2m[↑↓] *(?:\x1b\[0?m)? *\n(?:\x1b\[0?m)?/gm;
const RULE = /^─{3,}$/;
const DIM = /\x1b\[2m[\s\S]*?(?=\x1b\[(?:0|22)?m|$)/g;

/** Codex's last prompt line, followed by its footer. A selected startup or approval option is not a composer. */
export function parseCodexScreen(screen: string): ClaudeScreen {
  // A box taller than the pane keeps its last rows, with a dim arrow ending the first one shown.
  const raw = screen.replace(/\r/g, '').replace(SCROLLED, '$1\n').split('\n');
  const lines = raw.map(line => line.replace(ANSI, '').trimEnd());
  let prompt = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^›(?: |$)/.test(lines[i])) { prompt = i; break; }
  const tail = prompt < 0 ? [] : lines.slice(prompt + 1).filter(line => line.trim());
  const footerLine = (line: string) => /(?:\bf2\b|\b(?:gpt|o\d|codex)[-\s\d]|\b(?:tokens|context)\b|handoff)/i.test(line);
  // That box pushes the footer off the pane: the rules right above and below it tell it apart.
  const boxed = prompt > 0 && RULE.test(lines[prompt - 1]) && RULE.test(tail.at(-1) || '') && tail.filter(line => RULE.test(line)).length === 1;
  const footer = boxed || tail.some(footerLine);
  const option = prompt >= 0 && /^(?:Yes\b|No\b|Allow\b|Deny\b|Continue\b|Trust\b|Cancel\b|\d+\.\s)/i.test(lines[prompt].slice(1).trim());
  // /status can leave a previous prompt above its own model and context lines.
  const hint = lines.filter(line => line.trim()).at(-1)?.trim() || '';
  const commandMenu = hint === 'enter select · esc back' && option && lines.some(line => line.trim() === 'Select Model and Effort')
    || /tabs · .* · esc close$/.test(hint) && lines.some(line => /^\s*>_ Session status\b/.test(line));
  // The composer resets bold immediately after ›. A selected option keeps reverse video through the label.
  const composer = prompt >= 0 && footer && (!option || /^\x1b\[1m›\x1b\[0m /.test(raw[prompt]));
  const permission = option && /^Press enter to confirm or esc to cancel$/i.test(hint);
  const kind: ScreenKind = permission ? 'permission' : commandMenu ? 'menu' : composer ? /\besc to interrupt\b/i.test(lines.slice(Math.max(0, prompt - 8), prompt).join('\n')) ? 'running' : 'composer' : 'unknown';
  // The box's own lines are indented and plain (typed text has no style). A blank line inside a multi-line message
  // stays part of it when a plain indented line follows that is not the footer (model, f2, context, a styled session
  // id). A capture without styles keeps the box to its first blank line.
  const styled = /\x1b\[/.test(screen);
  const plainBoxLine = (i: number) => /^ {2,}\S/.test(lines[i]) && !(styled && /^\s*\x1b/.test(raw[i]));
  const continuation: string[] = [];
  if (prompt >= 0) for (let i = prompt + 1; i < lines.length; i++) {
    if (plainBoxLine(i)) { continuation.push(lines[i].trim()); continue; }
    if (lines[i].trim() || !styled) break;
    let next = i + 1;
    while (next < lines.length && !lines[next].trim()) next++;
    if (next >= lines.length || !plainBoxLine(next) || footerLine(lines[next])) break;
    for (; i < next; i++) continuation.push('');
    i = next - 1;
  }
  const shown = prompt < 0 ? '' : [lines[prompt].slice(1).trim(), ...continuation].join('\n');
  const dimmed = prompt < 0 ? '' : raw[prompt].replace(DIM, '').replace(ANSI, '').slice(1).trim();
  const draft = kind !== 'composer' && kind !== 'running' ? null : shown === 'Ask Codex to do anything' || !dimmed && shown ? '' : shown;
  const nonce = createHash('sha256').update(JSON.stringify({ kind, draft, tail: lines.slice(-5) })).digest('hex').slice(0, 16);
  const nativeStatus = lines.map(line => /^\s*│\s*model:\s*((?:gpt|o\d|codex)[\w.-]+)\s+(low|medium|high|xhigh|max)\s+\/model to change\s*│\s*$/i.exec(line)).find(Boolean);
  const model = nativeStatus?.[1]?.toLowerCase() || (kind === 'unknown' ? null : /\b((?:gpt|o\d|codex)[\w.-]+)\s*·\s*f2\b/i.exec(tail.join(' '))?.[1] || null);
  return { commandMenu, model, effort: nativeStatus?.[2]?.toLowerCase() || null, context: { usedTokens: null, sizeTokens: null, usedPercent: null }, usage: { fiveHourPercent: null, sevenDayPercent: null }, branch: null, permissionMode: null, phase: kind === 'running' ? 'working' : kind === 'composer' ? 'composing' : null, working: null, screen: { kind, nonce }, draft, bodyHash: null, dialog: null };
}
