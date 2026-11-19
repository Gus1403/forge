import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type Setting = { model: string | null; effort: string | null };

const effort = (value: unknown) => typeof value === 'string' && /^(?:low|medium|high|xhigh|max)$/.test(value.toLowerCase()) ? value.toLowerCase() : null;

/** Claude writes local command results as user rows even when no assistant turn follows. */
export function claudeSetting(row: Record<string, any>): Partial<Setting> | null {
  if (row.type !== 'user' || typeof row.message?.content !== 'string') return null;
  const output = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(row.message.content)?.[1];
  if (!output) return null;
  const model = /\bSet model to\s+`?([^`\n]+?)`?(?=\s+(?:for this session only|and saved as your default|with\s+`?(?:low|medium|high|xhigh|max)\b)|$)/i.exec(output)?.[1]?.trim();
  const level = /\bSet effort level to\s+`?(low|medium|high|xhigh|max)\b|\bwith\s+`?(low|medium|high|xhigh|max)\b\s*`?\s*effort\b/i.exec(output);
  if (model) return { model, effort: effort(level?.[1] || level?.[2]) };
  if (level) return { effort: effort(level[1] || level[2]) };
  return null;
}

/** Map a native label to the configured id. An unknown label remains readable. */
export function modelId(label: string, choices: string[]): string {
  const display = (id: string) => id.replace(/^claude-/, '').split('-').filter(part => !/^\d{6,}$/.test(part)).reduce((out, part, i, all) => i === 0 ? part[0].toUpperCase() + part.slice(1) : /^\d+$/.test(part) && /^\d+$/.test(all[i - 1]) ? `${out}.${part}` : `${out} ${part}`, '');
  return choices.find(choice => choice === label || display(choice).toLowerCase() === label.toLowerCase())
    || (/^(?:opus|sonnet|haiku|fable)$/i.test(label) ? choices.find(choice => choice.startsWith(`claude-${label.toLowerCase()}-`)) : null)
    || label;
}

/** Read only the top-level Codex keys: project and profile tables are not session defaults. */
export async function homeSetting(home: string, kind: 'claude' | 'codex'): Promise<Setting> {
  try {
    const path = join(home, kind === 'claude' ? 'settings.json' : 'config.toml');
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) return { model: null, effort: null };
      const raw = await handle.readFile('utf8');
      if (kind === 'claude') {
        const data = JSON.parse(raw);
        return { model: typeof data.model === 'string' ? data.model : null, effort: effort(data.effortLevel) };
      }
      const top = raw.split(/^\s*\[/m)[0];
      const value = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*['\"]([^'\"\\r\\n]+)['\"]`, 'm').exec(top)?.[1] || null;
      return { model: value('model'), effort: effort(value('model_reasoning_effort')) };
    } finally { await handle.close(); }
  } catch { return { model: null, effort: null }; }
}

/** Arguments belong to the running process, and outrank the home's defaults. */
export async function launchSetting(pid: number | undefined, kind: 'claude' | 'codex'): Promise<Setting> {
  if (!pid) return { model: null, effort: null };
  try {
    const args = (await readFile(`/proc/${pid}/cmdline`)).toString().split('\0');
    const value = (names: string[]) => {
      for (let i = 0; i < args.length; i++) for (const name of names) {
        if (args[i] === name) return args[i + 1] || null;
        if (args[i].startsWith(name + '=')) return args[i].slice(name.length + 1);
      }
      return null;
    };
    const overrides = kind === 'codex' ? args.flatMap((arg, i) => arg === '-c' || arg === '--config' ? [args[i + 1]] : arg.startsWith('--config=') ? [arg.slice('--config='.length)] : []).filter(Boolean) : [];
    const override = (key: string) => overrides.filter(arg => arg.startsWith(`${key}=`)).at(-1)?.slice(key.length + 1) || null;
    return { model: value(['--model', '-m']) || override('model'), effort: effort(kind === 'codex' ? override('model_reasoning_effort') : value(['--effort'])) };
  } catch { return { model: null, effort: null }; }
}

/** The last answer per rollout, kept while its size and mtime stay the same: status is asked often for an open thread. */
const codexSeen = new Map<string, { size: number; mtimeMs: number; ino: number; value: Setting }>();

/** Codex emits turn_context at turn start; its latest row is newer than launch and config. */
export async function codexSetting(path: string): Promise<Setting> {
  const value: Setting = { model: null, effort: null };
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      const known = codexSeen.get(path);
      if (known && known.size === info.size && known.mtimeMs === info.mtimeMs && known.ino === info.ino) return { ...known.value };
      const size = info.size, start = Math.max(0, size - 8 * 1024 * 1024), bytes = Buffer.alloc(size - start);
      await handle.read(bytes, 0, bytes.length, start);
      const lines = bytes.toString('utf8').split('\n');
      for (const line of lines.slice(start ? 1 : 0, -1)) {
        if (!line.includes('"turn_context"')) continue;
        try {
          const row = JSON.parse(line);
          if (row.type !== 'turn_context') continue;
          const payload = row.payload || {};
          if (typeof payload.model === 'string') value.model = payload.model;
          const level = effort(payload.effort || payload.reasoning_effort || payload.model_reasoning_effort);
          if (level) value.effort = level;
        } catch { /* partial or malformed row */ }
      }
      codexSeen.set(path, { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino, value: { ...value } });
    } finally { await handle.close(); }
  } catch { /* no complete rollout yet */ }
  return value;
}
