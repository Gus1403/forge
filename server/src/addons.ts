import { access } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configureLifecycle } from '../../shared/transcript.mjs';
import type { BoardConfig, Config } from './config.js';

export interface ForgeAddon {
  version: 1;
  lifecycle?: { ownerTag?: string; tagLabels?: Record<string, string>; parse?: (raw: string, helpers: { redact: (text: string) => string; short: (text: string, length?: number) => string }) => Record<string, unknown> | null };
  boards?: { definitions?: BoardConfig[]; routines?: Config['routines']; folders?: { id: string; label: string; prefixes: string[] }[]; ownerLabel?: string; namingPrefixes?: string[] };
  questions?: { channel?: string; description?: string; hooks?: Config['hooks'] };
  pageProvider?: NonNullable<Config['pageProvider']>;
  notifier?: { notifyQuestion?: string };
  sessionPolicy?: { ownerTag?: string; pickAccount?: string; messageSession?: string };
}

let activeAddon: ForgeAddon | null = null;
export const currentAddon = () => activeAddon;
export function clearAddon() { activeAddon = null; configureLifecycle({}); }
export const ownerTag = (config?: Config) => config?.addon?.lifecycle?.ownerTag || config?.addon?.sessionPolicy?.ownerTag || activeAddon?.lifecycle?.ownerTag || '[OWNER]';
export const ownerLabel = (config?: Config) => config?.addon?.boards?.ownerLabel || activeAddon?.boards?.ownerLabel || 'Owner';
export function addonDisplay(config: Config) {
  const addon = config.addon || activeAddon;
  return {
    ownerLabel: ownerLabel(config), ownerTag: ownerTag(config),
    tagLabels: addon?.lifecycle?.tagLabels || {},
    folders: addon?.boards?.folders || config.boards.filter(board => !board.routines).map(board => ({ id: board.id, label: board.name, prefixes: board.match || [] })),
    namingPrefixes: addon?.boards?.namingPrefixes || config.boards.flatMap(board => board.match || []),
    questionChannel: addon?.questions?.channel || null,
    questionDescription: addon?.questions?.description || null,
  };
}

export async function loadAddon(path: string): Promise<ForgeAddon> {
  if (!isAbsolute(path)) throw new Error('addons.path must be an absolute path');
  const entry = join(path, 'index.mjs');
  try { await access(entry); } catch { throw new Error(`Configured Forge add-on is missing: ${entry}`); }
  let value: unknown;
  try { value = (await import(pathToFileURL(entry).href)).default; }
  catch (error) { throw new Error(`Cannot load Forge add-on at ${entry}: ${error instanceof Error ? error.message : String(error)}`); }
  if (!value || typeof value !== 'object' || (value as ForgeAddon).version !== 1) throw new Error('Forge add-on must export version 1');
  const addon = value as ForgeAddon;
  const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
  const strings = (value: unknown) => record(value) && Object.values(value).every(item => typeof item === 'string');
  const stringArray = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string' && !!item.trim());
  const optionalString = (value: unknown) => value === undefined || typeof value === 'string' && !!value.trim();
  const regex = (value: string) => { try { new RegExp(value, 'i'); return true; } catch { return false; } };
  for (const key of ['lifecycle', 'boards', 'questions', 'pageProvider', 'notifier', 'sessionPolicy'] as const) {
    if (addon[key] !== undefined && !record(addon[key])) throw new Error(`Invalid Forge add-on ${key}`);
  }
  if (addon.lifecycle?.ownerTag !== undefined && !/^\[[A-Z][A-Z0-9-]{1,30}\]$/.test(addon.lifecycle.ownerTag)) throw new Error('Invalid add-on lifecycle.ownerTag');
  if (addon.lifecycle?.tagLabels !== undefined && !strings(addon.lifecycle.tagLabels)) throw new Error('Invalid add-on lifecycle.tagLabels');
  if (addon.lifecycle?.parse !== undefined && typeof addon.lifecycle.parse !== 'function') throw new Error('Invalid add-on lifecycle.parse');
  if (addon.boards?.definitions !== undefined && !Array.isArray(addon.boards.definitions)) throw new Error('Invalid add-on boards.definitions');
  if (!optionalString(addon.boards?.ownerLabel)) throw new Error('Invalid add-on boards.ownerLabel');
  if (addon.boards?.routines !== undefined && !Array.isArray(addon.boards.routines)) throw new Error('Invalid add-on boards.routines');
  if (addon.boards?.namingPrefixes !== undefined && !stringArray(addon.boards.namingPrefixes)) throw new Error('Invalid add-on boards.namingPrefixes');
  if (addon.boards?.folders !== undefined && (!Array.isArray(addon.boards.folders) || !addon.boards.folders.every(folder => record(folder) && typeof folder.id === 'string' && typeof folder.label === 'string' && stringArray(folder.prefixes)))) throw new Error('Invalid add-on boards.folders');
  if (!optionalString(addon.questions?.channel) || !optionalString(addon.questions?.description) || addon.questions?.hooks !== undefined && !strings(addon.questions.hooks)) throw new Error('Invalid add-on questions');
  if (addon.pageProvider) {
    if (typeof addon.pageProvider.pattern !== 'string' || !regex(addon.pageProvider.pattern) || addon.pageProvider.pathIdPattern !== undefined && !regex(addon.pageProvider.pathIdPattern)) throw new Error('Invalid add-on pageProvider.pattern');
    for (const field of ['apiPath', 'actor', 'keyFile', 'keyName', 'apiUrl', 'apiUrlEnv', 'registryFile'] as const) if (!optionalString(addon.pageProvider[field])) throw new Error(`Invalid add-on pageProvider.${field}`);
    if (addon.pageProvider.syncObject !== undefined && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(addon.pageProvider.syncObject)) throw new Error('Invalid add-on pageProvider.syncObject');
  }
  if (addon.notifier?.notifyQuestion !== undefined && (typeof addon.notifier.notifyQuestion !== 'string' || !isAbsolute(addon.notifier.notifyQuestion))) throw new Error('Invalid add-on notifier.notifyQuestion');
  if (addon.notifier?.notifyQuestion) {
    try { await access(addon.notifier.notifyQuestion); }
    catch { throw new Error(`Configured Forge add-on notifier is missing: ${addon.notifier.notifyQuestion}`); }
  }
  if (addon.sessionPolicy) {
    for (const field of ['ownerTag', 'pickAccount', 'messageSession'] as const) if (!optionalString(addon.sessionPolicy[field])) throw new Error(`Invalid add-on sessionPolicy.${field}`);
  }
  configureLifecycle(addon.lifecycle ?? {});
  activeAddon = addon;
  return addon;
}
