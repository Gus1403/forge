// A fake Claude Code pane drawn with the real 2.1.303 layout (the captures in claude-screens/): the input box between
// two column-0 rules, the custom status line and the permission-mode footer under it, the live status line above it
// while working, the /model picker (Up/Down rows, Left/Right effort, `s` = this session only, Enter = saved as the
// default) with its "Switch model?" confirmation, Shift+Tab cycling the modes and Escape interrupting a turn.
// Run it through a shebang that names the node binary (tests write `#!<node>` first) so its process is `fakeclaude`.
// Flags: --mode <default|acceptEdits|plan|auto|bypassPermissions> (start mode; bypass joins the cycle only when the
// session starts in it), --redraw <ms> (delay before a mode change shows), --work <ms> (how long a turn runs).
// FAKE_CLAUDE_LOG names a file that gets one line per key or submitted line; FAKE_CLAUDE_TRANSCRIPT a JSONL file
// that gets user rows for messages, none for local menus. Opt-in races and layouts: FAKE_STATUS (the phrase of the live status
// line, default "Working"), FAKE_STREAM (the status line hidden while working and a line of answer added every 250 ms, as while text streams),
// FAKE_PICKER_DELAY (ms before a submitted /model opens the picker), FAKE_DIALOG_ON_PASTE (a question dialog opens
// when a paste starts; the pasted text goes nowhere), FAKE_PASTE_MANGLE (a paste shows other text in the box).
// A file named `signed-out` in $CLAUDE_CONFIG_DIR makes the next submitted line open the login dialog, or,
// when it holds `line`, answers it with the login error and keeps the empty box.
// "/config" opens a settings list with no numbered options (an un-numbered selector, Escape closes it).
// Sleeper (iteration 12), all opt-in: `--resume <id>` or FAKE_SESSION_ID writes the Claude session registry
// ($CLAUDE_CONFIG_DIR/sessions/<pid>.json) for that conversation, with FAKE_REGISTRY_STATUS (busy, waiting, idle) as its
// validated status; FAKE_CHILDREN (a JSON list of argv lists) starts those child processes; FAKE_SUGGEST draws that dim
// prompt suggestion in the empty input box (`❯\xa0ESC[2m…ESC[0m`, as Claude Code does).
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const startMode = arg('permission-mode', arg('mode', 'acceptEdits'));
const redraw = Number(arg('redraw', '60'));
const workMs = Number(arg('work', '2000'));
const cycle = ['default', 'acceptEdits', 'plan', 'auto', ...(startMode === 'bypassPermissions' || process.env.CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS === '1' ? ['bypassPermissions'] : [])];
const MODELS = [['Default (recommended)', 'Opus 5.5 · Best for everyday, complex tasks'], ['Opus 5.5', 'For complex work and everyday tasks'], ['Fable 5.1', 'For your toughest challenges'], ['Sonnet 5.5', 'Most efficient for simpler tasks'], ['Haiku 5.5', 'Fastest for quick answers']];
const EFFORTS = [['○', 'Low'], ['◐', 'Medium'], ['●', 'High'], ['◉', 'xHigh'], ['◈', 'Max']];
const log = (line) => { if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, line + '\n'); };

const state = { mode: startMode, model: process.env.FAKE_START_MODEL || 'Opus 5.5', effort: 2, screen: process.env.FAKE_START_PERMISSION ? 'permission' : process.env.FAKE_ACCOUNT_CHOICE ? 'account' : 'idle', choice: 0, input: '', history: [], row: 1, level: 2, confirm: 0, started: 0, timer: null, last: null };

// FAKE_ACCOUNT_CHOICE: a thread resumed under another account asks before anything else, with "Exit" selected, and then
// confirms with "Go Back" selected (2.1.353)
const ACCOUNT = { account: ['Exit Claude Code', 'Change login', 'Copy to ops@example.com and continue'], copy: ['Continue', 'Go Back'] };
function footerMode() {
  const working = state.screen === 'working' && state.mode !== 'bypassPermissions';
  const line = { default: '⏸ manual mode on', acceptEdits: '⏵⏵ accept edits on (shift+tab to cycle)', plan: '⏸ plan mode on (shift+tab to cycle)', auto: '⏵⏵ auto mode on (shift+tab to cycle)', bypassPermissions: '⏵⏵ bypass permissions on (shift+tab to cycle)' }[state.mode];
  return `  ${line}${state.mode === 'default' ? (working ? ' · esc to interrupt' : ' · ? for shortcuts') : working ? ' · esc to interrupt' : ''}`;
}
function render() {
  const rows = process.stdout.rows || 40;
  const cols = Math.min(process.stdout.columns || 100, 100);
  const rule = '─'.repeat(cols);
  let bottom;
  if (ACCOUNT[state.screen]) {
    bottom = ['▔'.repeat(cols), ...(state.screen === 'account' ? ['  This session belongs to another account', '', '  Logged in as  ops@example.com'] : ['  Copy this session to ops@example.com?']), '',
      ...ACCOUNT[state.screen].map((row, i) => `  ${i === state.choice ? '❯' : ' '} ${row}`), '', '  enter to confirm · esc to cancel'];
  } else if (state.screen === 'permission') {
    bottom = [rule, ' Bash command', ' Create empty file made3.txt', '╌'.repeat(cols), ' touch made3.txt', '╌'.repeat(cols), ' Permission rule Bash requires confirmation for this command.', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel · Tab to amend'];
  } else if (state.screen === 'settings') {
    bottom = ['▔'.repeat(cols), '  Settings  Status   Config   Usage   Stats', '', ' ❯ Auto-compact                 true', '   Show tips                    true', '   Theme                        Dark mode', '', ' ↓ to navigate · ↑ to switch tabs · esc to go back'];
  } else if (state.screen === 'login') {
    // the real 2.1.352 dialog, opened by a message when the account's login expired
    bottom = ['∷ Login expired · Sign in again to continue', '▔'.repeat(cols), '  Login', '', '  Your login expired. Sign in again to continue.', '', '  Select login method:', '', '  ❯ 1. Claude account with subscription · Individual, Team, or Enterprise', '    2. Anthropic Console account · API usage billing', '    3. 3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI', '', '  esc to cancel'];
  } else if (state.screen === 'selector') {
    bottom = [rule, ' Select theme', ' ❯ 1. Light', '   2. Dark', ' Enter to select · Esc to cancel'];
  } else if (state.screen === 'question') {
    bottom = [rule, ' ☐ Fruit', 'Which fruit do you prefer?', '❯ 1. Apple', '     Apple', '  2. Pear', '     Pear', 'Enter to select · ↑/↓ to navigate · Esc to cancel'];
  } else if (state.screen === 'picker') {
    bottom = ['▔'.repeat(cols), '   Select model', '   Switch between Claude models. Your pick becomes the default for new sessions.', '',
      ...MODELS.map(([name, about], i) => `   ${i === state.row ? '❯' : ' '} ${i + 1}.  ${(name + (name === state.model ? ' ✔' : '')).padEnd(22)} ${about}`),
      '', `   ${EFFORTS[state.level][0]} ${EFFORTS[state.level][1]} effort ←/→ to adjust`, '', '   Enter to set as default · s to use this session only · Esc to cancel'];
  } else if (state.screen === 'confirm') {
    const name = MODELS[state.row][0];
    bottom = ['▔'.repeat(cols), '   Switch model?', '   Your next response will be slower and use more tokens', '', `   This conversation is cached for the current model. Switching to ${name} means the full history gets re-read.`, '',
      `   ${state.confirm === 0 ? '❯' : ' '} 1. Yes, switch to ${name}`, `   ${state.confirm === 1 ? '❯' : ' '} 2. No, go back`];
  } else {
    const above = state.screen === 'working' && process.env.FAKE_STREAM ? [''] : state.screen === 'working' ? ['', `✻ ${process.env.FAKE_STATUS || 'Working'}… (${Math.floor((Date.now() - state.started) / 1000)}s · ↓ 12 tokens)`, ''] : state.last ? ['', state.last, ''] : [''];
    // FAKE_CLIP_ROWS: a long input wraps and the box keeps only its last rows, as real Claude Code in a short pane
    const wrapped = process.env.FAKE_CLIP_ROWS ? (state.input.match(new RegExp(`.{1,${cols - 3}}`, 'g')) || ['']).slice(-Number(process.env.FAKE_CLIP_ROWS)) : null;
    const visibleInput = wrapped ? wrapped.join(`\n  `) : state.input.length > cols - 3 ? `[Pasted text #1 +${Math.ceil(state.input.length / (cols - 3))} lines]` : state.input.replace(/\n/g, '\n  ');
    const box = !state.input && process.env.FAKE_SUGGEST ? `❯\xa0\x1b[2m${process.env.FAKE_SUGGEST}\x1b[0m` : `❯ ${visibleInput}`;
    bottom = [...above, rule, ...box.split('\n'), rule, `  ${state.model} | ctx: 84k/200k (42%) | e2e-rama | 5h 31% | 7d 12%`, ...(process.env.FAKE_EFFORT_BADGE ? [`  ● ${EFFORTS[state.effort][1].toLowerCase()} · /effort`] : []), footerMode()];
  }
  const top = state.history.slice(-(rows - bottom.length - 1));
  const screen = [...top, ...Array(Math.max(0, rows - top.length - bottom.length)).fill(''), ...bottom].slice(-rows);
  process.stdout.write('\x1b[2J\x1b[H' + screen.map((line) => line.slice(0, cols)).join('\r\n'));
}
// Let a test hold the reservation save until the pane actually shows the dialog.
if (process.env.FAKE_TOGGLE_DIALOG) process.on('SIGUSR2', () => {
  state.screen = state.screen === 'idle' ? process.env.FAKE_TOGGLE_DIALOG : 'idle';
  render();
});
function submit(text) {
  log(`line:${text}`);
  const record = () => {
    if (process.env.FAKE_CLAUDE_TRANSCRIPT) appendFileSync(process.env.FAKE_CLAUDE_TRANSCRIPT, JSON.stringify({ type: 'user', uuid: `fake-${Date.now()}`, timestamp: new Date().toISOString(), message: { content: text } }) + '\n');
  };
  if (process.env.FAKE_BLANK) { process.stdout.write('\x1b[2J\x1b[H'); return setTimeout(render, Number(process.env.FAKE_BLANK)); }
  if (process.env.FAKE_DIALOG_ON_ENTER) {
    state.screen = ['question', 'selector'].includes(process.env.FAKE_DIALOG_ON_ENTER) ? process.env.FAKE_DIALOG_ON_ENTER : 'permission';
    render();
    if (process.env.FAKE_DIALOG_ON_ENTER === 'record') setTimeout(record, 350);
    return;
  }
  if (text === '/exit') process.exit(0);
  if (text === '/model' && process.env.FAKE_PICKER_DELAY && !state.delayed) { state.delayed = true; log('picker:delayed'); setTimeout(() => submit('/model'), Number(process.env.FAKE_PICKER_DELAY)); return; }
  if (text === '/config') { state.screen = 'settings'; return render(); }
  if (text === '/model') { state.delayed = false; state.screen = 'picker'; state.row = MODELS.findIndex(([name]) => name === state.model); state.level = state.effort; return render(); }
  record();
  state.history.push(...`❯ ${text}`.split('\n'), ...`● Escribo: ${text}`.split('\n'));
  if (process.env.CLAUDE_CONFIG_DIR && existsSync(`${process.env.CLAUDE_CONFIG_DIR}/signed-out`)) {
    if (readFileSync(`${process.env.CLAUDE_CONFIG_DIR}/signed-out`, 'utf8') === 'line') state.history.push('∷ Login reached its time limit · Please run /login'); else state.screen = 'login';
    return render();
  }
  state.screen = 'working'; state.started = Date.now();
  clearInterval(state.timer);
  // FAKE_STREAM: the answer grows above the box while the status line is hidden, as while Claude streams text
  state.timer = setInterval(() => { if (Date.now() - state.started >= workMs) finish(); else { if (process.env.FAKE_STREAM) state.history.push(`  línea ${state.history.length} de la respuesta`); render(); } }, 250);
  render();
}
function finish(note) {
  clearInterval(state.timer);
  if (note) state.history.push(note);
  state.screen = 'idle'; state.last = `✻ Brewed for ${Math.max(1, Math.round((Date.now() - state.started) / 1000))}s · done 8:02 AM`;
  render();
}
function apply(scope) {
  state.model = MODELS[state.row][0] === 'Default (recommended)' ? 'Opus 5.5' : MODELS[state.row][0];
  state.effort = state.level;
  state.history.push('❯ /model', `  ⎿  Set model to ${state.model} ${scope === 'session' ? 'for this session only' : 'and saved as your default for new sessions'} with ${EFFORTS[state.effort][1].toLowerCase()} effort`);
  log(`set:${scope}:${state.model}:${EFFORTS[state.effort][1].toLowerCase()}`);
  state.screen = 'idle'; render();
}
function key(k) {
  log(`key:${JSON.stringify(k)}`);
  if (ACCOUNT[state.screen]) {
    if (k === '\x1b[A') state.choice = Math.max(0, state.choice - 1);
    else if (k === '\x1b[B') state.choice = Math.min(ACCOUNT[state.screen].length - 1, state.choice + 1);
    else if (k === '\r') {
      const picked = ACCOUNT[state.screen][state.choice];
      log(`account:${picked}`);
      if (picked === 'Exit Claude Code' || picked === 'Change login') process.exit(0);
      [state.screen, state.choice] = picked === 'Continue' ? ['idle', 0] : picked === 'Go Back' ? ['account', 0] : ['copy', 1];
    }
    return render();
  }
  if (state.screen === 'permission') { if (k === '\r') log('permission:answered'); return; }
  if (state.screen === 'settings') { if (k === '\x1b') { state.screen = 'idle'; render(); } return; }
  if (state.screen === 'question') { if (k === '\r') { log('answered:Apple'); state.screen = 'idle'; render(); } return; }
  if (state.screen === 'picker') {
    if (k === '\x1b[A') state.row = Math.max(0, state.row - 1);
    else if (k === '\x1b[B') state.row = Math.min(MODELS.length - 1, state.row + 1);
    else if (k === '\x1b[D') state.level = Math.max(0, state.level - 1);
    else if (k === '\x1b[C') state.level = Math.min(EFFORTS.length - 1, state.level + 1);
    else if (k === 's') { if (state.history.length && MODELS[state.row][0] !== state.model && MODELS[state.row][0] !== 'Default (recommended)') { state.screen = 'confirm'; state.confirm = 0; } else return apply('session'); }
    else if (k === '\r') return apply('default');
    else if (k === '\x1b') { state.history.push('❯ /model', `  ⎿  Kept model as ${state.model}`); state.screen = 'idle'; }
    return render();
  }
  if (state.screen === 'confirm') {
    if (k === '\x1b[A' || k === '\x1b[B') state.confirm = 1 - state.confirm;
    else if (k === '\r') { if (state.confirm === 0) return apply('session'); state.screen = 'picker'; }
    else if (k === '\x1b') state.screen = 'picker';
    return render();
  }
  if (k === '\x1b[Z') { const next = cycle[(cycle.indexOf(state.mode) + 1) % cycle.length]; setTimeout(() => { state.mode = next; render(); }, redraw); return; }
  if (k === '\x1b') { if (state.screen === 'working') finish('  ⎿  Interrupted · What should Claude do instead?'); return; }
  // FAKE_SWALLOW_ENTER: the first Enter on a typed text is lost, as when the CLI is busy redrawing
  if (k === '\r' && process.env.FAKE_SWALLOW_ENTER && state.input && !state.swallowed) { state.swallowed = true; log('enter:swallowed'); return render(); }
  // Ctrl+J is Claude Code's newline key: a new line in the box, never a submit (2.1.335)
  if (k === '\n') { state.input += '\n'; return render(); }
  if (k === '\r') { const text = state.input; state.input = ''; if (text) submit(text); else render(); return; }
  if (k === '\x7f') state.input = state.input.slice(0, -1);
  else if (k === '\x15') state.input = '';
  else if (!k.startsWith('\x1b')) state.input += k;
  render();
}

for (const argv of JSON.parse(process.env.FAKE_CHILDREN || '[]')) spawn(argv[0], argv.slice(1), { stdio: 'ignore' });
if (process.env.FAKE_BACKGROUND_OUTPUT) {
  const fd = openSync(process.env.FAKE_BACKGROUND_OUTPUT, 'a');
  spawn('/bin/sh', ['-c', process.env.FAKE_BACKGROUND_CMD || 'sleep 2'], { stdio: ['ignore', fd, fd], detached: !!process.env.FAKE_BACKGROUND_CMD });
  closeSync(fd);
}
// The registry is written only once the box takes keys and is drawn, so a test that waits for the session id can type at once.
// FAKE_READY_DELAY (ms) delays that moment, as a loaded host delays a starting agent.
function ready() {
  process.stdin.setRawMode?.(true);
  process.stdin.resume();
  process.stdout.write('\x1b[?2004h');
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let pasting = false;
  process.stdin.on('data', (chunk) => {
    pending += decoder.write(chunk);
    while (pending) {
      if (pending.startsWith('\x1b[200~')) { if (process.env.FAKE_DIALOG_ON_PASTE && state.screen !== 'question') { state.screen = 'question'; log('dialog:shown'); render(); } pasting = true; pending = pending.slice(6); continue; }
      if (pending.startsWith('\x1b[201~')) { pasting = false; pending = pending.slice(6); render(); continue; }
      if (pasting) { const end = pending.indexOf('\x1b[201~'); const text = end < 0 ? pending : pending.slice(0, end); if (state.screen !== 'question') state.input += process.env.FAKE_PASTE_MANGLE ? 'otra cosa ' : text.replace(/\r?\n/g, ' '); pending = end < 0 ? '' : pending.slice(end); continue; }
      const seq = /^\x1b\[[0-9;]*[A-Za-z~]/.exec(pending)?.[0] ?? (pending === '\x1b' ? '\x1b' : pending.startsWith('\x1b') && pending.length === 1 ? '\x1b' : pending[0] === '\x1b' ? '\x1b' : [...pending][0]);
      pending = pending.slice(seq.length);
      key(seq);
    }
  });
  process.stdout.on('resize', render);
  render();
  const resumed = arg('resume', '') || process.env.FAKE_SESSION_ID;
  if (resumed && process.env.CLAUDE_CONFIG_DIR) {
    const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    writeFileSync(`${process.env.CLAUDE_CONFIG_DIR}/sessions/${process.pid}.json`, JSON.stringify({ pid: process.pid, procStart, sessionId: resumed, tmux: `fake.${process.env.TMUX_PANE || ''}`, status: process.env.FAKE_REGISTRY_STATUS || 'idle' }));
  }
}
if (process.env.FAKE_READY_DELAY) setTimeout(ready, Number(process.env.FAKE_READY_DELAY)); else ready();
