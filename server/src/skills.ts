import { open, readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export interface Skill {
  name: string;
  title: string;
  description: string;
  scope: 'personal' | 'project' | 'plugin';
  origin: string | null;
  insert: string;
  leadingOnly?: boolean;
}

export interface SkillCatalog { skills: Skill[]; commands: [] }
type Agent = 'claude' | 'codex';
type Root = { path: string; scope: Skill['scope']; origin: string | null; plugin?: string; legacy?: boolean; synced?: boolean };
type Entry = { at: number; stamp: string; catalog: SkillCatalog };

const LIMIT = 500;
const TTL = 10_000;
const cache = new Map<string, Entry>();
const metadataCache = new Map<string, { mtime: number; fields: Record<string, string> }>();
const inventories = new Map<string, Promise<Map<string, string>>>();
const exec = promisify(execFile);
const title = (name: string) => name.replace(/[-_]+/g, ' ').replace(/\b\p{L}/gu, letter => letter.toUpperCase());
const line = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, 300);
const validName = (value: string) => !!value && !/[<>\p{C}]/u.test(value) && !/^\s|\s$|\s{2}/.test(value);

async function jsonFile(path: string): Promise<Record<string, any>> {
  try { const value = JSON.parse(await readFile(path, 'utf8')); return value && typeof value === 'object' ? value : {}; }
  catch { return {}; }
}

/** Started when the HTTP server starts, never from a skills request. Codex owns
 * the installed/enabled plugin registry; a package in cache is not proof that it loads. */
export function primeCodexPlugins(home: string, refresh = false) {
  if (inventories.has(home) && !refresh) return;
  inventories.set(home, exec('codex', ['plugin', 'list', '--json'], {
    env: { ...process.env, CODEX_HOME: home }, timeout: 5000, maxBuffer: 2 * 1024 * 1024,
  }).then(({ stdout }) => {
    const value = JSON.parse(stdout) as { installed?: { name: string; marketplaceName: string; version: string; installed: boolean; enabled: boolean }[] };
    return new Map((value.installed || []).filter(item => item.installed && item.enabled)
      .map(item => [`${item.name}@${item.marketplaceName}`, item.version]));
  }).catch(() => new Map()));
}

/** Read only enough bytes to reach the closing frontmatter marker. */
async function frontmatter(path: string): Promise<Record<string, string>> {
  let file;
  try {
    const mtime = (await stat(path)).mtimeMs;
    const cached = metadataCache.get(path);
    if (cached?.mtime === mtime) return cached.fields;
    file = await open(path, 'r');
    const bytes = Buffer.alloc(16 * 1024);
    const one = Buffer.alloc(1);
    let bytesRead = 0, lineStart = 0, first = true, end = -1;
    while (bytesRead < bytes.length) {
      const read = await file.read(one, 0, 1, bytesRead);
      if (!read.bytesRead) break;
      bytes[bytesRead++] = one[0];
      if (one[0] !== 10) continue;
      const row = bytes.subarray(lineStart, bytesRead).toString('utf8').trim();
      if (first) { if (row !== '---') return {}; first = false; }
      else if (row === '---') { end = lineStart; break; }
      lineStart = bytesRead;
    }
    if (end < 0) return {};
    const block = bytes.subarray(4, end).toString('utf8');
    const result: Record<string, string> = {};
    let multiline: string | null = null;
    for (const row of block.split(/\r?\n/)) {
      const match = /^([\w-]+):\s*(.*)$/.exec(row);
      if (match) {
        multiline = null;
        const value = match[2].trim();
        if (value === '>' || value === '|' || value === '>-' || value === '|-') { result[match[1]] = ''; multiline = match[1]; }
        else result[match[1]] = value.replace(/^(['"])(.*)\1$/, '$2');
      } else if (multiline && /^\s+\S/.test(row)) result[multiline] += ` ${row.trim()}`;
    }
    metadataCache.set(path, { mtime, fields: result });
    if (metadataCache.size > LIMIT) metadataCache.delete(metadataCache.keys().next().value!);
    return result;
  } catch { return {}; }
  finally { await file?.close(); }
}

async function children(root: Root): Promise<{ path: string; folder: string; legacy: boolean }[]> {
  try {
    if (!root.legacy && basename(root.path).toLowerCase() === 'skill.md' && (await stat(root.path)).isFile())
      return [{ path: root.path, folder: basename(dirname(root.path)), legacy: false }];
    const names = await readdir(root.path, { withFileTypes: true });
    const found: { path: string; folder: string; legacy: boolean }[] = [];
    for (const item of names) {
      if (item.name.startsWith('.') || item.name === 'synced' || item.name.startsWith('anthropic-skills:')) continue;
      const path = join(root.path, item.name);
      if (root.legacy) {
        if (item.isFile() && item.name.endsWith('.md')) found.push({ path, folder: item.name.slice(0, -3), legacy: true });
      } else if (item.isDirectory() || item.isSymbolicLink()) {
        try { if ((await stat(path)).isDirectory() && (await stat(join(path, 'SKILL.md'))).isFile()) found.push({ path: join(path, 'SKILL.md'), folder: item.name, legacy: false }); }
        catch { /* A folder without SKILL.md is not a skill. */ }
      }
      if (found.length >= LIMIT) break;
    }
    return found;
  } catch { return []; }
}

async function ancestors(cwd: string): Promise<string[]> {
  const found: string[] = [];
  let at = resolve(cwd);
  for (let n = 0; n < 64; n++) {
    found.push(at);
    try { await stat(join(at, '.git')); break; } catch { /* Continue to the filesystem root. */ }
    const parent = dirname(at);
    if (parent === at) break;
    at = parent;
  }
  return found;
}

async function claudeSettings(home: string, cwd: string) {
  const dirs = (await ancestors(cwd)).reverse();
  const paths = [join(home, 'settings.json'), ...dirs.flatMap(path => [
    join(path, '.claude', 'settings.json'), join(path, '.claude', 'settings.local.json'),
  ])];
  const enabledPlugins: Record<string, boolean> = {};
  const skillOverrides: Record<string, string> = {};
  for (const path of paths) {
    const value = await jsonFile(path);
    Object.assign(enabledPlugins, value.enabledPlugins || {});
    Object.assign(skillOverrides, value.skillOverrides || {});
  }
  return { enabledPlugins, skillOverrides };
}

async function codexSkillSettings(home: string, cwd: string) {
  const files = [join(home, 'config.toml'), ...(await ancestors(cwd)).reverse().map(path => join(path, '.codex', 'config.toml'))];
  const rules: { path?: string; name?: string; enabled?: boolean }[] = [];
  let bundled = true;
  for (const file of files) {
    let section = '', rule: { path?: string; name?: string; enabled?: boolean } = {};
    const flush = () => { if (section === 'skill' && (rule.path || rule.name)) rules.push(rule); rule = {}; };
    for (const row of (await readFile(file, 'utf8').catch(() => '')).split(/\r?\n/)) {
      if (/^\s*\[\[skills\.config\]\]\s*$/.test(row)) { flush(); section = 'skill'; continue; }
      if (/^\s*\[skills\.bundled\]\s*$/.test(row)) { flush(); section = 'bundled'; continue; }
      if (/^\s*\[/.test(row)) { flush(); section = ''; continue; }
      const scalar = /^\s*(path|name|enabled)\s*=\s*(.+?)\s*(?:#.*)?$/.exec(row);
      if (!scalar) continue;
      const value = scalar[2].replace(/^(['"])(.*)\1$/, '$2');
      if (section === 'skill' && scalar[1] === 'path') rule.path = value;
      if (section === 'skill' && scalar[1] === 'name') rule.name = value;
      if (section === 'skill' && scalar[1] === 'enabled') rule.enabled = value === 'true';
      if (section === 'bundled' && scalar[1] === 'enabled') bundled = value !== 'false';
    }
    flush();
  }
  return { bundled, hidden: (name: string, path: string) => {
    let enabled = true;
    for (const rule of rules) if (rule.name === name || rule.path === path) enabled = rule.enabled !== false;
    return !enabled;
  } };
}

async function claudeRoots(home: string, cwd: string): Promise<Root[]> {
  const dirs = await ancestors(cwd);
  const projectName = basename(dirs.at(-1)!) || basename(resolve(cwd));
  const roots: Root[] = [
    { path: join(home, 'skills'), scope: 'personal', origin: null },
    { path: join(home, 'commands'), scope: 'personal', origin: null, legacy: true },
    ...dirs.flatMap(path => [
      { path: join(path, '.claude', 'skills'), scope: 'project' as const, origin: projectName },
      { path: join(path, '.claude', 'commands'), scope: 'project' as const, origin: projectName, legacy: true },
    ]),
  ];
  const synced = join(home, 'skills', 'synced');
  const snapshots = await readdir(synced, { withFileTypes: true }).catch(() => []);
  const snapshotsByTime = (await Promise.all(snapshots.filter(item => item.isDirectory()).map(async item => ({
    path: join(synced, item.name), mtime: (await stat(join(synced, item.name))).mtimeMs,
  })))).sort((a, b) => b.mtime - a.mtime);
  for (const snapshot of snapshotsByTime) roots.push({ path: snapshot.path, scope: 'personal', origin: null, synced: true });
  const installed = (await jsonFile(join(home, 'plugins', 'installed_plugins.json'))).plugins || {};
  const enabled = (await claudeSettings(home, cwd)).enabledPlugins;
  for (const [id, entries] of Object.entries(installed)) {
    if (enabled[id] === false || !Array.isArray(entries)) continue;
    const plugin = id.split('@')[0];
    for (const entry of entries as Record<string, unknown>[]) {
      if (typeof entry.installPath !== 'string') continue;
      roots.push({ path: join(entry.installPath, 'skills'), scope: 'plugin', origin: plugin, plugin });
      roots.push({ path: join(entry.installPath, 'SKILL.md'), scope: 'plugin', origin: plugin, plugin });
      roots.push({ path: join(entry.installPath, 'commands'), scope: 'plugin', origin: plugin, plugin, legacy: true });
    }
  }
  return roots;
}

async function codexRoots(home: string, cwd: string): Promise<Root[]> {
  const dirs = await ancestors(cwd);
  const projectName = basename(dirs.at(-1)!) || basename(resolve(cwd));
  const roots: Root[] = [
    ...dirs.flatMap(path => [
      { path: join(path, '.agents', 'skills'), scope: 'project' as const, origin: projectName },
      { path: join(path, '.codex', 'skills'), scope: 'project' as const, origin: projectName },
    ]),
    { path: join(home, 'skills'), scope: 'personal', origin: null },
    { path: join(dirname(home), '.agents', 'skills'), scope: 'personal', origin: null },
    { path: join(home, 'skills', '.system'), scope: 'personal', origin: null },
    { path: '/etc/codex/skills', scope: 'personal', origin: null },
  ];
  // Cached packages are not necessarily loaded. Only explicit enabled entries in the
  // account/project configuration may contribute skills; a cache directory alone cannot.
  const active = await inventories.get(home);
  const enabled = new Map(active || []);
  for (const file of [join(home, 'config.toml'), ...dirs.reverse().map(path => join(path, '.codex', 'config.toml'))]) {
    const content = await readFile(file, 'utf8').catch(() => '');
    let id = '';
    for (const row of content.split(/\r?\n/)) {
      const section = /^\s*\[plugins\."([^"\]]+)"\]\s*$/.exec(row);
      if (section) { id = section[1]; continue; }
      if (/^\s*\[/.test(row)) { id = ''; continue; }
      if (id && /^\s*enabled\s*=\s*true\b/.test(row)) enabled.set(id, '');
      if (id && /^\s*enabled\s*=\s*false\b/.test(row)) enabled.delete(id);
    }
  }
  // Plugin packages installed in this account's cache declare their skill roots in their manifests.
  const cacheRoot = join(home, 'plugins', 'cache');
  for (const market of await readdir(cacheRoot, { withFileTypes: true }).catch(() => [])) {
    if (!market.isDirectory() || market.name.startsWith('.')) continue;
    for (const plugin of await readdir(join(cacheRoot, market.name), { withFileTypes: true }).catch(() => [])) {
      if (!plugin.isDirectory() || !enabled.has(`${plugin.name}@${market.name}`)) continue;
      const versions = await readdir(join(cacheRoot, market.name, plugin.name), { withFileTypes: true }).catch(() => []);
      const preferred = enabled.get(`${plugin.name}@${market.name}`);
      const chosen = versions.find(item => item.isDirectory() && item.name === preferred) || versions.filter(item => item.isDirectory()).sort((a, b) => b.name.localeCompare(a.name))[0];
      for (const version of chosen ? [chosen] : []) {
        const base = join(cacheRoot, market.name, plugin.name, version.name);
        const manifest = await jsonFile(join(base, '.codex-plugin', 'plugin.json'));
        for (const relative of [manifest.skills].flat().filter((value): value is string => typeof value === 'string')) {
          const path = resolve(base, relative);
          if (path.startsWith(base + '/')) roots.push({ path, scope: 'plugin', origin: plugin.name, plugin: plugin.name });
        }
      }
    }
  }
  return roots;
}

async function rootStamp(roots: Root[]): Promise<string> {
  const parts = await Promise.all(roots.map(async root => {
    try { const value = await stat(root.path); return `${root.path}:${value.mtimeMs}`; }
    catch { return `${root.path}:-`; }
  }));
  return parts.join('|');
}

export async function discoverSkills(agent: Agent, home: string, cwd: string): Promise<SkillCatalog> {
  const key = JSON.stringify([agent, home, cwd]);
  const roots = agent === 'claude' ? await claudeRoots(home, cwd) : await codexRoots(home, cwd);
  const stamp = await rootStamp(roots);
  const old = cache.get(key);
  if (old && Date.now() - old.at < TTL && old.stamp === stamp) return old.catalog;
  const seen = new Set<string>();
  const skills: Skill[] = [];
  const overrides = agent === 'claude' ? (await claudeSettings(home, cwd)).skillOverrides : {};
  const codexSettings = agent === 'codex' ? await codexSkillSettings(home, cwd) : null;
  for (const root of roots) {
    if (agent === 'codex' && !codexSettings!.bundled && root.path === join(home, 'skills', '.system')) continue;
    for (const item of await children(root)) {
      const fields = await frontmatter(item.path);
      if (agent === 'claude' && /^(?:false|no|off|0)$/i.test(fields['user-invocable'] || '')) continue;
      const name = root.legacy ? item.folder : fields.name || item.folder;
      if (!validName(name)) continue;
      if (codexSettings?.hidden(name, item.path)) continue;
      const invoked = root.plugin ? name.startsWith(`${root.plugin}:`) ? name : `${root.plugin}:${name}` : root.synced ? `anthropic-skills:${name}` : name;
      if (root.scope !== 'plugin' && (overrides[invoked] === 'off' || overrides[name] === 'off')) continue;
      // Claude resolves personal before project; Codex resolves the closest project before home.
      if (seen.has(invoked)) continue;
      seen.add(invoked);
      skills.push({ name, title: title(name), description: line(fields.description || ''), scope: root.scope,
        origin: root.origin, insert: `${agent === 'codex' ? '$' : '/'}${invoked}`,
        ...(agent === 'claude' ? { leadingOnly: true } : {}) });
      if (skills.length >= LIMIT) break;
    }
    if (skills.length >= LIMIT) break;
  }
  skills.sort((a, b) => a.title.localeCompare(b.title, 'es'));
  const catalog: SkillCatalog = { skills, commands: [] };
  cache.set(key, { at: Date.now(), stamp, catalog });
  if (cache.size > LIMIT) cache.delete(cache.keys().next().value!);
  return catalog;
}
