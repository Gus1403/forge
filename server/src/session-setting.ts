import { constants } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export type Setting = { model: string | null; effort: string | null };
export type NativeSetting = Setting & { modelSelected?: boolean; effortSelected?: boolean };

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
    || (/^(opus|sonnet|haiku|fable)\s+(\d+)\.(\d+)$/i.exec(label)?.slice(1).join('-').toLowerCase().replace(/^/, 'claude-'))
    || label;
}

/** Read only the top-level Codex keys: project and profile tables are not session defaults. */
const homes = new Map<string, { ino: number; mtimeMs: number; size: number; value: Setting }>();
export async function homeSetting(home: string, kind: 'claude' | 'codex'): Promise<Setting> {
  try {
    const path = join(home, kind === 'claude' ? 'settings.json' : 'config.toml');
    const info = await stat(path);
    const known = homes.get(path);
    if (known && known.ino === info.ino && known.mtimeMs === info.mtimeMs && known.size === info.size) return { ...known.value };
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) return { model: null, effort: null };
      const raw = await handle.readFile('utf8');
      if (kind === 'claude') {
        const data = JSON.parse(raw);
        const value = { model: typeof data.model === 'string' ? data.model : null, effort: effort(data.effortLevel) };
        homes.set(path, { ino: info.ino, mtimeMs: info.mtimeMs, size: info.size, value });
        return value;
      }
      const top = raw.split(/^\s*\[/m)[0];
      const value = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*['\"]([^'\"\\r\\n]+)['\"]`, 'm').exec(top)?.[1] || null;
      const selected = { model: value('model'), effort: effort(value('model_reasoning_effort')) };
      homes.set(path, { ino: info.ino, mtimeMs: info.mtimeMs, size: info.size, value: selected });
      return selected;
    } finally { await handle.close(); }
  } catch { return { model: null, effort: null }; }
}

/** Arguments belong to the running process, and outrank the home's defaults. */
const launches = new Map<string, Setting>();
export async function launchSetting(pid: number | undefined, kind: 'claude' | 'codex'): Promise<Setting> {
  if (!pid) return { model: null, effort: null };
  const key = `${kind}:${pid}`;
  if (launches.has(key)) return { ...launches.get(key)! };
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
    const selected = { model: value(['--model', '-m']) || override('model'), effort: effort(kind === 'codex' ? override('model_reasoning_effort') : value(['--effort'])) };
    launches.set(key, selected);
    if (launches.size > 512) launches.delete(launches.keys().next().value!);
    return selected;
  } catch { return { model: null, effort: null }; }
}

/** One bounded first read, then only complete appended rows. The board and conversation status share this index. */
const seen = new Map<string, { size: number; mtimeMs: number; ino: number; dev: number; offset: number; value: NativeSetting }>();
const TAIL = 8 * 1024 * 1024;
async function nativeSetting(path: string, kind: 'claude' | 'codex'): Promise<NativeSetting> {
  const empty: NativeSetting = { model: null, effort: null };
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile()) return empty;
      const key = `${kind}\0${path}`;
      let entry = seen.get(key);
      if (!entry || entry.ino !== info.ino || entry.dev !== info.dev || info.size < entry.offset || info.mtimeMs !== entry.mtimeMs && info.size === entry.size) {
        const start = Math.max(0, info.size - TAIL);
        entry = { size: 0, mtimeMs: 0, ino: info.ino, dev: info.dev, offset: start, value: { ...empty } };
        if (start) {
          const probe = Buffer.alloc(Math.min(1024 * 1024, info.size - start));
          const read = await handle.read(probe, 0, probe.length, start);
          const newline = probe.subarray(0, read.bytesRead).indexOf(10);
          entry.offset = newline < 0 ? start + read.bytesRead : start + newline + 1;
        }
      }
      while (entry.offset < info.size) {
        const length = Math.min(1024 * 1024, info.size - entry.offset);
        const buffer = Buffer.alloc(length);
        const read = await handle.read(buffer, 0, length, entry.offset);
        const end = buffer.subarray(0, read.bytesRead).lastIndexOf(10);
        if (end < 0) {
          if (entry.offset + read.bytesRead >= info.size) break; // incomplete last row
          entry.offset += read.bytesRead; // oversized row: find its terminating newline in the next chunk
          continue;
        }
        for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) {
          if (!line.includes(kind === 'claude' ? 'local-command-stdout' : 'turn_context') && !(kind === 'claude' && line.includes('"assistant"'))) continue;
          try {
            const row = JSON.parse(line);
            if (kind === 'claude') {
              const change = claudeSetting(row);
              if (change?.model) { entry.value.model = change.model; entry.value.modelSelected = true; }
              if (change && 'effort' in change) { entry.value.effort = change.effort ?? null; entry.value.effortSelected = true; }
              if (!change && row.type === 'assistant') {
                if (typeof row.message?.model === 'string' && row.message.model !== '<synthetic>') entry.value.model = row.message.model;
                if (typeof row.effort === 'string') { entry.value.effort = effort(row.effort); entry.value.modelSelected = false; entry.value.effortSelected = false; }
              }
            } else if (row.type === 'turn_context') {
              if (typeof row.payload?.model === 'string') entry.value.model = row.payload.model;
              const level = effort(row.payload?.effort || row.payload?.reasoning_effort || row.payload?.model_reasoning_effort);
              if (level) entry.value.effort = level;
            }
          } catch { /* malformed row */ }
        }
        entry.offset += end + 1;
      }
      entry.size = info.size; entry.mtimeMs = info.mtimeMs;
      seen.delete(key); seen.set(key, entry);
      if (seen.size > 512) seen.delete(seen.keys().next().value!);
      return { ...entry.value };
    } finally { await handle.close(); }
  } catch { return empty; }
}

/** Apply the same precedence to card facts and conversation controls. */
export async function currentSetting(input: { kind: 'claude' | 'codex'; path?: string; home?: string; pid?: number; choices?: string[]; screen?: Setting | null; pending?: Partial<Setting>; desired?: Partial<Setting>; fallback?: Setting }): Promise<Setting> {
  const [native, launch, defaults] = await Promise.all([
    input.path ? nativeSetting(input.path, input.kind) : { model: null, effort: null } as NativeSetting,
    launchSetting(input.pid, input.kind),
    input.home ? homeSetting(input.home, input.kind) : { model: null, effort: null },
  ]);
  const model = input.desired?.model || input.pending?.model || (input.kind === 'claude' && native.modelSelected ? native.model : null) || input.screen?.model || native.model || launch.model || defaults.model || input.fallback?.model || null;
  const level = input.desired?.effort || input.pending?.effort || (input.kind === 'claude' && native.effortSelected ? null : input.screen?.effort) || native.effort || (input.kind === 'claude' && native.modelSelected ? defaults.effort : launch.effort || defaults.effort) || (!native.modelSelected ? input.fallback?.effort : null) || null;
  return { model: model && input.kind === 'claude' ? modelId(model, input.choices || []) : model, effort: level };
}

/** Codex emits turn_context at turn start; its latest row is newer than launch and config. */
export async function codexSetting(path: string): Promise<Setting> {
  return nativeSetting(path, 'codex');
}
