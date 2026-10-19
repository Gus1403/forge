// Iteration 9: the "/" menu of the composer (parity/report.md §2, Claude Code 2.1.303). Each command is typed into the
// pane with the normal send (text, then Enter), exactly as in the terminal. `pane`: what it shows is a dialog or a
// panel of the terminal, not a transcript event, so the view switches to the Terminal tab after sending it. `arg`: it
// takes a value, so choosing it leaves "/command " in the box. `picker`: chosen from the menu it opens the strip's
// model and effort picker, which changes them through the control route for this session only; `/model <x>` and
// `/effort <x>` are never typed into the pane (the CLI saves them as the default of every new session of that home).
// Typed bare by hand, /model and /effort open the CLI's own picker in the Terminal tab. Commands the report keeps
// terminal-only (credentials, removed ones) are not listed.
export interface Slash {
  cmd: string;
  desc: string;
  pane?: boolean;
  arg?: boolean;
  picker?: boolean;
}

export const SLASH: Slash[] = [
  { cmd: '/model', desc: 'Cambiar el modelo', picker: true, pane: true },
  { cmd: '/effort', desc: 'Cambiar el esfuerzo', picker: true, pane: true },
  { cmd: '/compact', desc: 'Compactar el contexto ahora' },
  { cmd: '/context', desc: 'Ver en qué se usa el contexto', pane: true },
  { cmd: '/status', desc: 'Estado: cuenta, modelo, contexto', pane: true },
  { cmd: '/usage', desc: 'Uso del plan (5 h y 7 días)', pane: true },
  { cmd: '/plan', desc: 'Pasar a modo plan' },
  { cmd: '/permissions', desc: 'Reglas de permisos', pane: true },
  { cmd: '/tasks', desc: 'Tareas en segundo plano', pane: true },
  { cmd: '/agents', desc: 'Subagentes', pane: true },
  { cmd: '/btw', desc: 'Pregunta al margen (no entra al historial)', arg: true, pane: true },
  { cmd: '/recap', desc: 'Resumen de lo que lleva' },
  { cmd: '/goal', desc: 'Fijar el objetivo de la sesión', arg: true },
  { cmd: '/diff', desc: 'Ver los cambios', pane: true },
  { cmd: '/review', desc: 'Revisar el código' },
  { cmd: '/security-review', desc: 'Revisión de seguridad' },
  { cmd: '/simplify', desc: 'Simplificar lo cambiado' },
  { cmd: '/rewind', desc: 'Regresar a un punto anterior', pane: true },
  { cmd: '/resume', desc: 'Retomar otra conversación', pane: true },
  { cmd: '/clear', desc: 'Conversación nueva (borra el contexto)' },
  { cmd: '/background', desc: 'Mandar a segundo plano', pane: true },
  { cmd: '/fork', desc: 'Bifurcar la conversación', pane: true },
  { cmd: '/rename', desc: 'Renombrar la sesión', arg: true },
  { cmd: '/add-dir', desc: 'Agregar una carpeta de trabajo', arg: true },
  { cmd: '/memory', desc: 'Editar la memoria', pane: true },
  { cmd: '/mcp', desc: 'Conexiones MCP', pane: true },
  { cmd: '/hooks', desc: 'Hooks', pane: true },
  { cmd: '/skills', desc: 'Skills disponibles', pane: true },
  { cmd: '/plugin', desc: 'Plugins', pane: true },
  { cmd: '/config', desc: 'Configuración', pane: true },
  { cmd: '/output-style', desc: 'Estilo de respuesta', pane: true },
  { cmd: '/init', desc: 'Crear CLAUDE.md para este proyecto' },
  { cmd: '/doctor', desc: 'Diagnóstico de la instalación', pane: true },
  { cmd: '/release-notes', desc: 'Novedades de la versión', pane: true },
  { cmd: '/help', desc: 'Ayuda y atajos', pane: true },
  { cmd: '/exit', desc: 'Salir de la sesión' },
];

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
