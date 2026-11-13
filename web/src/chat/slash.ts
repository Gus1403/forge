// Iteration 9: the "/" menu of the composer (parity/report.md §2, Claude Code 2.1.303). Each command is typed into the
// pane with the normal send (text, then Enter), exactly as in the terminal. `pane`: what it shows is a dialog or a
// panel of the terminal, not a transcript event, so the view switches to the Terminal tab after sending it. `arg`: it
// takes a value, so choosing it leaves "/command " in the box. `picker`: chosen from the menu it opens the strip's
// model and effort picker, which changes them through the control route for this session only; `/model <x>` and
// `/effort <x>` are never typed into the pane (the CLI saves them as the default of every new session of that home).
// Typed bare by hand, /model and /effort open the CLI's own picker in the Terminal tab. Commands the report keeps
// terminal-only (credentials, removed ones) are not listed.
import { m } from '../messages';

export interface Slash {
  cmd: string;
  desc: string;
  pane?: boolean;
  arg?: boolean;
  picker?: boolean;
}

// what each command does is in the catalogue (`m.chat.slash`), read when the menu draws
const RAW: Omit<Slash, 'desc'>[] = [
  { cmd: '/model', picker: true, pane: true },
  { cmd: '/effort', picker: true, pane: true },
  { cmd: '/compact' },
  { cmd: '/context', pane: true },
  { cmd: '/status', pane: true },
  { cmd: '/usage', pane: true },
  { cmd: '/plan' },
  { cmd: '/permissions', pane: true },
  { cmd: '/tasks', pane: true },
  { cmd: '/agents', pane: true },
  { cmd: '/btw', arg: true, pane: true },
  { cmd: '/recap' },
  { cmd: '/goal', arg: true },
  { cmd: '/diff', pane: true },
  { cmd: '/review' },
  { cmd: '/security-review' },
  { cmd: '/simplify' },
  { cmd: '/rewind', pane: true },
  { cmd: '/resume', pane: true },
  { cmd: '/clear' },
  { cmd: '/background', pane: true },
  { cmd: '/fork', pane: true },
  { cmd: '/rename', arg: true },
  { cmd: '/add-dir', arg: true },
  { cmd: '/memory', pane: true },
  { cmd: '/mcp', pane: true },
  { cmd: '/hooks', pane: true },
  { cmd: '/skills', pane: true },
  { cmd: '/plugin', pane: true },
  { cmd: '/config', pane: true },
  { cmd: '/output-style', pane: true },
  { cmd: '/init' },
  { cmd: '/doctor', pane: true },
  { cmd: '/release-notes', pane: true },
  { cmd: '/help', pane: true },
  { cmd: '/exit' },
];
export const SLASH: Slash[] = RAW.map((s) => ({
  ...s,
  get desc() {
    return m.chat.slash[s.cmd] ?? '';
  },
}));

/** Commands whose name starts with what is typed after "/" (and then those that contain it). */
export function matchSlash(text: string): Slash[] {
  if (!/^\/[\w-]*$/.test(text)) return [];
  const q = text.slice(1).toLowerCase();
  const starts = SLASH.filter((s) => s.cmd.slice(1).startsWith(q));
  const contains = q ? SLASH.filter((s) => !s.cmd.slice(1).startsWith(q) && (s.cmd.includes(q) || s.desc.toLowerCase().includes(q))) : [];
  return [...starts, ...contains];
}

/** The command a sent text runs, when it is one of ours. */
export const slashOf = (text: string) => SLASH.find((s) => text === s.cmd || text.startsWith(`${s.cmd} `));

/** `/model <x>` or `/effort <x>` typed by hand: what to change through the control route instead of typing it. */
export function pickerArg(text: string): { op: 'model' | 'effort'; value: string } | null {
  const m = /^\/(model|effort)\s+(\S.*)$/.exec(text.trim());
  return m ? { op: m[1] as 'model' | 'effort', value: m[2].trim() } : null;
}
