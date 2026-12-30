import { createHash } from 'node:crypto';
import { isLiveStatus, livePhrase } from './live-status.js';

// What a Claude Code pane shows, read from the screen's structure (Claude Code 2.1.303 layouts captured from a real
// session: server/test/fixtures/claude-screens/). Words near the bottom of the screen prove nothing: an answer, a
// footer ("bypass permissions on") or a quoted dialog can contain any of them. Only these shapes count:
// - the input box: a column-0 rule, a column-0 `❯` line (continuation lines indented), a column-0 rule, then the
//   footer (status line, permission-mode line, agent list) with no dialog hint. What is typed in it can be anything,
//   "1. revisa esto" included: the borders and the footer say it is the box, not the text;
// - the live status line: the first column-0 line above the box's top rule (indented tips, todos and hints are
//   skipped), as live-status.ts defines it (spinner glyph that is not the "●" bullet, any phrase, ellipsis, timer).
//   A finished "✻ Brewed for 11s · done 8:02 AM" has no ellipsis and is not running. While text streams Claude hides
//   that line; then the footer's "esc to interrupt" says it (default, acceptEdits, plan and auto, never next to
//   "bypass permissions on"), and in bypass mode only the session registry's `busy` does (the `busy` option);
// - a dialog: no input box, numbered options with one `❯`, and the dialog's own last line: "Esc to cancel · Tab to
//   amend" under "Do you want to …?" (tool permission), "Enter to select · ↑/↓ to navigate · Esc to cancel" (question),
//   "ctrl+g to edit in Vim" (plan approval). Any other screen with a selected option and no box is a menu.
export type ScreenKind = 'composer' | 'menu' | 'permission' | 'question' | 'planApproval' | 'running' | 'unknown';
export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';
export interface ScreenOption { n: number; label: string; selected: boolean }

const ESCAPES = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z])/g;
// The empty box's placeholder ('Try "…"', "Press up to edit queued messages") is drawn dim; typed text never is.
const DIM = /\x1b\[2m[\s\S]*?(?=\x1b\[(?:0|22)?m|$)/g;
const RULE = /^─{3,}(?: .+ ─+)?$/;
// a named session's top rule also carries its name at the right: "─── ↑ 1 more ──── name ─"
// The box's top rule with the session's title: dashes, the title, a dash; a title longer than the box drops the leading
// dashes (" <title…> ─"). Only the line right above the `❯` row is read this way.
const TITLED_TOP = /^─* \S.* ─+$/;
// a title too long for the rule leaves no dashes after "more": "─── ↑ 3 more  <title…> ─"
const SCROLLED = /^─{3,} ↑ \d+ more(?: +─+)?(?: +\S.* ─+)?$/;
const OPTION = /^(\s*)(?:(❯)\s+)?(?:[↓↑]\s+)?(\d{1,2})\.\s+(\S.*)$/;
const PERMISSION_TITLE = /^(?:Do you want to|Would you like to) .+\?$/;
const MODE_LINE = /^\s*(?:⏵⏵|⏸)\s+(accept edits|plan mode|auto mode|bypass permissions|manual mode) on\b/;
const MODES: Record<string, PermissionMode> = { 'accept edits': 'acceptEdits', 'plan mode': 'plan', 'auto mode': 'auto', 'bypass permissions': 'bypassPermissions', 'manual mode': 'default' };

const percent = (value: string) => { const n = Number(value); return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null; };
const tokens = (value: string) => { const m = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(value); return m ? Math.round(Number(m[1]) * (m[2].toLowerCase() === 'k' ? 1000 : m[2].toLowerCase() === 'm' ? 1e6 : 1)) : null; };
const strip = (text: string) => text.replace(ESCAPES, '').replace(/ /g, ' ');

/** The input box, when the screen ends with one: its rows and what is typed in it (placeholder excluded). */
function inputBox(lines: string[], raw: string[]) {
  for (let i = lines.length - 1; i > 0; i--) {
    // a box taller than the pane keeps its last rows under a top rule "─── ↑ 30 more ───" (2.1.335): no `❯` row shows
    // (its first row on screen may be one of the message's own blank lines)
    const scrolled = SCROLLED.test(lines[i - 1]) && /^(?: {2}\S|\s*$)/.test(lines[i]);
    if (!scrolled && (!/^❯(?: |$)/.test(lines[i]) || !(RULE.test(lines[i - 1]) || TITLED_TOP.test(lines[i - 1])))) continue;
    let bottom = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (RULE.test(lines[j])) { bottom = j; break; }
      if (lines[j] && !/^ {2}/.test(lines[j])) break;
    }
    if (bottom < 0) continue;
    const footer = lines.slice(bottom + 1);
    // a dialog's own hint line under a box-like shape means it is not the input box
    if (footer.some(line => /^\s*(?:Enter to select|Esc to cancel)\b/i.test(line))) continue;
    // While a permission prompt takes focus, Claude may still draw the draft beneath unselected options.
    if (lines.slice(Math.max(0, i - 5), i - 1).some(line => /^  (?:Send or clear your message to answer ·(?: ctrl\+s to stash)?|You can answer in a moment)$/.test(line))) {
      for (let j = i - 2; j >= 0 && !/^\S/.test(lines[j]); j--) if (/^ {3,}1\. Yes\b/.test(lines[j])) return 'pending';
    }
    // With NO_COLOR the suggestion loses dim, but typing hides the empty box's shortcut hint.
    const suggestion = bottom === i + 1 && /^❯\xa0/.test(raw[i]) && /^  ⏸ manual mode on · \? for shortcuts(?: · ← for agents)?$/.test(raw[bottom + 1]);
    const typed = [scrolled ? lines[i] : strip((raw[i] ?? '').replace(DIM, '')).replace(/^❯ ?/, ''), ...lines.slice(i + 1, bottom)].map(line => line.trim()).filter(Boolean).join('\n');
    // tmux can return Claude's empty placeholder without its dim SGR attribute after a redraw.
    const draft = suggestion || /^(?:Try "[^"\n]+"|Press up to edit queued messages)$/.test(typed) ? '' : typed;
    return { top: i - 1, prompt: i, bottom, footer, draft };
  }
  return null;
}

/** The first column-0 line above the box's top rule: blank lines and indented tips, todos and hints are skipped. */
function statusAbove(lines: string[], top: number) {
  for (let i = top - 1; i >= 0; i--) if (lines[i].trim() && !/^\s/.test(lines[i])) return lines[i];
  return '';
}

function dialog(lines: string[]) {
  const end = lines.length;
  const from = Math.max(0, end - 60);
  let selectedAt = -1;
  for (let i = end - 1; i >= from; i--) { const m = OPTION.exec(lines[i]); if (m?.[2]) { selectedAt = i; break; } }
  if (selectedAt < 0) return null;
  const column = (line: string) => { const m = OPTION.exec(line); return m ? line.indexOf(m[3], m[1].length) : -1; };
  const digits = column(lines[selectedAt]);
  // the dialog starts at its own frame: the nearest column-0 rule or ▔ band above the selected option
  let top = -1;
  for (let i = selectedAt - 1; i >= from; i--) if (RULE.test(lines[i]) || /^\s*▔{3,}/.test(lines[i])) { top = i; break; }
  // the option list: numbered rows whose number sits in the selected row's column, inside the dialog
  let first = selectedAt;
  for (let i = selectedAt - 1; i > Math.max(top, selectedAt - 41); i--) if (column(lines[i]) === digits) first = i;
  const options: ScreenOption[] = [];
  for (let i = first; i < end; i++) { const m = OPTION.exec(lines[i]); if (m && column(lines[i]) === digits) options.push({ n: Number(m[3]), label: m[4].replace(/\s{2,}.*$/, '').replace(/\s*✔\s*$/, '').trim(), selected: !!m[2] }); }
  let hint = '';
  for (let i = end - 1; i > selectedAt; i--) if (lines[i].trim() && !RULE.test(lines[i])) { hint = lines[i]; break; }
  const above = lines.slice(Math.max(top + 1, first - 3), first).map(line => line.trim()).filter(Boolean).at(-1) || '';
  let kind: ScreenKind = 'menu';
  if (/\besc to cancel(?: · tab to amend)?$/i.test(hint) && PERMISSION_TITLE.test(above) && /^Yes\b/.test(options[0]?.label || '')) kind = 'permission';
  else if (/^\s*enter to select\b.*\besc to cancel\b/i.test(hint)) kind = 'question';
  else if (/\bctrl\+g to edit\b/.test(hint) && /\?$/.test(above)) kind = 'planApproval';
  const region = lines.slice(top >= 0 ? top : Math.max(from, first - 10)).map(line => line.trimEnd()).filter(Boolean);
  const title = lines.slice(top + 1, first).map(line => line.trim()).find(line => line && !/^[─▔╌]+$/.test(line)) || null;
  return { kind, options, selected: options.findIndex(option => option.selected), region, title, hint: hint.trim() };
}

// Local selectors without numbered choices stay unknown to dialog controls.
function localSelector(lines: string[]) {
  if (!/ · esc to (?:close|go back)$/.test(lines.at(-1) || '')) return false;
  for (let i = lines.length - 2; i >= 0; i--) {
    if (/^▔{3,}$/.test(lines[i])) return /^\s+(?:Settings  |MCP servers$|Resume session$|Permissions  |Help  )/.test(lines[i + 1]);
  }
  return false;
}

function statusLine(footer: string[]) {
  const at = footer.findIndex(line => /\bctx:\s*(?:\?|[\d.]+[kKm]?\s*\/\s*[\d.]+[kKm]?)/i.test(line));
  if (at < 0) return { model: null, context: { usedTokens: null, sizeTokens: null, usedPercent: null }, usage: { fiveHourPercent: null, sevenDayPercent: null }, branch: null };
  const status = [footer[at], ...footer.slice(at + 1, at + 3).filter(line => /^\s*(?:\||5h\b|7d\b)/i.test(line))].join(' ');
  const ctx = /\bctx:\s*([\d.]+[kKm]?)\s*\/\s*([\d.]+[kKm]?)(?:\s*\((\d{1,3})%\))?/i.exec(status);
  const prefix = status.split(/\s*\|\s*ctx:/i)[0]?.trim() || '';
  const five = /\b5h\s+(\d{1,3})%/.exec(status);
  const seven = /\b7d\s+(\d{1,3})%/.exec(status);
  return {
    model: prefix && !/[?<>]/.test(prefix) ? prefix : null,
    context: { usedTokens: ctx ? tokens(ctx[1]) : null, sizeTokens: ctx ? tokens(ctx[2]) : null, usedPercent: ctx?.[3] ? percent(ctx[3]) : null },
    usage: { fiveHourPercent: five ? percent(five[1]) : null, sevenDayPercent: seven ? percent(seven[1]) : null },
    branch: status.split(/\s+\|\s+/).slice(2).map(s => s.trim()).find(s => s && !/^(?:5h|7d)\s|^\d+[hd]\s/i.test(s)) || null,
  };
}

/** The footer's permission mode. The default mode reads "⏸ manual mode on"; a footer with only "? for shortcuts" or
 * "esc to interrupt" (older CLIs draw no mode text in the default mode) is the default too; anything else is unknown. */
function footerMode(footer: string[]): PermissionMode | null {
  for (const line of footer) { const m = MODE_LINE.exec(line); if (m) return MODES[m[1]]; }
  return footer.some(line => /^\s*(?:\? for shortcuts|esc to interrupt)\b/.test(line)) ? 'default' : null;
}

function working(line: string) {
  const verb = livePhrase(line);
  const time = /\((?:(\d+)h\s*)?(?:(\d+)m\s*)?(\d+)s\b/.exec(line);
  const count = /[↓↑]\s*([\d.]+[kKm]?)\s*tokens?\b/.exec(line);
  return { verb, elapsedMs: time ? ((Number(time[1] || 0) * 60 + Number(time[2] || 0)) * 60 + Number(time[3])) * 1000 : null, tokens: count ? tokens(count[1]) : null };
}

/** Structural reading of one pane capture (`capture-pane -p`, with `-e` when the placeholder must be told apart).
 * `busy`: the session registry (sessions/<pid>.json of its Claude home, validated) says a turn runs; it covers the frames
 * where Claude hides the status line while text streams and the footer cannot say it (bypass mode). */
export function parseClaudeScreen(screen: string, opts: { busy?: boolean } = {}) {
  const raw = screen.replace(/\r/g, '').split('\n');
  while (raw.length && !strip(raw[raw.length - 1]).trim()) raw.pop();
  const lines = raw.map(line => strip(line).trimEnd());
  const input = inputBox(lines, raw);
  const box = input === 'pending' ? null : input;
  let kind: ScreenKind = 'unknown';
  let mode: PermissionMode | null = null;
  let work: { verb: string | null; elapsedMs: number | null; tokens: number | null } | null = null;
  let menu: ReturnType<typeof dialog> = null;
  let fingerprint: unknown;
  let body: string | null = null;
  if (box) {
    mode = footerMode(box.footer);
    const status = statusAbove(lines, box.top);
    const live = isLiveStatus(status);
    if (live || opts.busy || box.footer.some(line => /\besc to interrupt\b/.test(line))) {
      kind = 'running';
      work = livePhrase(status) !== null ? working(status) : { verb: null, elapsedMs: null, tokens: null };
    } else kind = 'composer';
    // the spinner glyph, verb, timer and token count change every frame: only the box and the mode identify it
    fingerprint = { kind, mode, draft: box.draft };
    body = createHash('sha256').update(lines.slice(0, box.top).join('\n')).digest('hex').slice(0, 16);
  } else if (input === 'pending') {
    kind = 'permission';
    fingerprint = { kind };
  } else if ((menu = dialog(lines))) {
    kind = menu.kind;
    fingerprint = { kind, region: menu.region };
  } else fingerprint = { kind, tail: lines.filter(Boolean).slice(-12).map(line => line.replace(/\d+/g, '#')) };
  const nonce = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex').slice(0, 16);
  const line = statusLine(box?.footer || []);
  // The CLI's own effort badge is the current session setting, including a change made before another turn.
  const badge = box?.footer.map(item => /(?:^|\s)●\s*(low|medium|high|xhigh|max)\s*·\s*\/effort\b/i.exec(item)?.[1]).find(Boolean);
  return {
    ...line,
    effort: badge?.toLowerCase() || null,
    commandMenu: kind === 'menu' || kind === 'unknown' && localSelector(lines),
    permissionMode: mode,
    phase: kind === 'running' ? 'working' : kind === 'composer' ? 'composing' : null,
    working: work,
    screen: { kind, nonce },
    /** What is typed in the input box (null without a box); controls that type a command need it empty. */
    draft: box ? box.draft : null,
    /** A hash of everything above the input box (null without a box): two readings that differ mean text is still
     * being drawn there, as while Claude streams an answer with its status line hidden. */
    bodyHash: body,
    /** The open dialog's options, selected index, title and hint line (null without one). */
    dialog: menu ? { options: menu.options, selected: menu.selected, title: menu.title, hint: menu.hint, lines: menu.region } : null,
  };
}
export type ClaudeScreen = ReturnType<typeof parseClaudeScreen>;

/** The key that walks Claude's "This session belongs to another account" choice toward copying the session to the
 * signed-in account, then confirms it: Enter only when the cursor already sits on that choice, Down/Up to move one
 * row, null on any other screen. Its confirm step ("Copy this session to …?") is walked to "Continue" the same way. */
export function ownerMoveKey(screen: string): 'Down' | 'Up' | 'Enter' | null {
  const lines = strip(screen).split('\n').map(line => line.trim());
  const walk = (target: string | undefined, menu: string[]) => {
    const row = (line: string) => line.replace(/^❯\s*/, '');
    const rows = lines.map(row).filter(line => menu.includes(line));
    const current = lines.find(line => line.startsWith('❯') && menu.includes(row(line)));
    if (!target || !current || !rows.includes(target)) return null;
    const at = row(current);
    if (at === target) return 'Enter';
    return rows.indexOf(at) < rows.indexOf(target) ? 'Down' : 'Up';
  };
  if (lines.includes('This session belongs to another account')) {
    const menu = lines.filter(line => /^(?:❯\s*)?(?:Exit Claude Code|Change login|Copy to \S+ and continue)$/.test(line)).map(line => line.replace(/^❯\s*/, ''));
    return walk(menu.find(item => item.startsWith('Copy to ')), menu);
  }
  if (lines.some(line => /^Copy this session to \S+\?$/.test(line))) return walk('Continue', ['Continue', 'Go Back']);
  return null;
}

/** Claude says its account's sign-in is gone: the login dialog it opens, or its error as the last answer above the box.
 * Whole lines at the bottom of the screen only, and the error at column 0, where Claude never draws a conversation's
 * own text, so one that mentions them is not taken for it. */
export function signedOutScreen(screen: string): boolean {
  const tail = strip(screen).split('\n').map(line => line.trimEnd()).filter(Boolean).slice(-8);
  return tail.some(line => line.trim() === 'Select login method:') && tail.some(line => /^\s*❯\s*\d+\.\s/.test(line))
    || tail.some(line => /^∷ Login (?:expired|reached its time limit) · (?:Please run \/login|Sign in again to continue)$/.test(line));
}

/** Claude's question after /exit while background work runs, with "Exit and stop tasks" already selected. */
export function exitStopsTasks(screen: string) {
  const lines = screen.replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, '').split('\n').map(line => line.trim()).filter(Boolean);
  const title = lines.lastIndexOf('Background work is running');
  if (title < 0) return false;
  const dialog = lines.slice(title + 1);
  return dialog.some(line => /^❯\s*1\.\s*Exit and stop tasks$/.test(line)) && /^enter to confirm\b/i.test(dialog.at(-1)!);
}
