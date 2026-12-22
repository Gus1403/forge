import { glob, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';
import { isIP } from 'node:net';
import { clearAddon, loadAddon, type ForgeAddon } from './addons.js';

export type Group = 'you' | 'working' | 'rest' | 'todo' | 'archived';
export const GROUPS: Group[] = ['you', 'working', 'rest', 'todo', 'archived'];
export interface BoardConfig { id: string; name: string; columns: string[]; groups: Group[]; default?: boolean; customers?: boolean; match?: string[]; routines?: boolean; /** What new session names on this board start with ("project-"); default: the board's first literal `^word-` match, else none. */ namePrefix?: string }
/** The literal prefix a `match` pattern such as `^project-` stands for; null for any other pattern. */
export const literalPrefix = (pattern: string) => /^\^([a-z0-9]+(?:-[a-z0-9]+)*-)$/.exec(pattern)?.[1] ?? null;
/** What a new session started on this board is named with. */
export const boardNamePrefix = (board: Pick<BoardConfig, 'namePrefix' | 'match'>) => board.namePrefix ?? board.match?.map(literalPrefix).find(Boolean) ?? '';
/** The board a new session lands on when nothing else decides: the default one, else the first. */
export const homeBoard = (config: Pick<Config, 'boards'>) => config.boards.find(board => board.default) || config.boards[0];
export interface AgentConfig { label: string; process: string; models: string[]; homesGlob: string; homeEnv: string; defaultHome?: string; launch: string; readyPattern?: string; workingPattern?: string; resume?: string; protocolCommand?: string }
export interface HostConfig { id: string; label: string; url: string; tokenFile: string; homeMap?: { local: string; remote: string } }
export interface Config {
  addons?: { path: string };
  addon?: ForgeAddon;
  listen: { host: string; port: number };
  hostMode?: { id: string; tokenFile: string };
  hosts?: HostConfig[];
  localHostLabel?: string;
  auth: { mode: 'none' | 'cloudflare-access'; teamDomain?: string; audience?: string; allowEmails?: string[]; allowServiceTokens?: string[]; certsUrl?: string; publicOrigin?: string; accessHosts?: string[] };
  push?: { vapidFile?: string; subject?: string };
  devices?: { host: string };
  apns?: { keyFile: string; keyId: string; teamId: string; bundleId: string; endpoints?: { sandbox: string; production: string } };
  conversation?: { enabled?: boolean; shadow?: boolean };
  naming?: { enabled: boolean; agent?: string; model?: string };
  dictation?: { keyEnv?: string; keyFile?: string; keyVar?: string; model?: string; baseUrl?: string };
  harness?: { handoffBytes?: number };
  accounts?: { stateFile?: string };
  waker?: { mode?: 'log' | 'on'; escalateTo?: string };
  /** A job that died or finished with its session idle: Forge tells the session itself after `graceMs` (default 60 s);
   * the warning shows only if nothing moved `holdMs` (default 5 min) after that. `autoNudge: false` shows it at once. */
  stuck?: { autoNudge?: boolean; graceMs?: number; holdMs?: number };
  sleeper?: { mode?: 'log' | 'on'; idleHours?: number; sessionIdleHours?: Record<string, number>; maxPerPass?: number };
  cleanup?: { empty?: 'off' | 'log' | 'on'; finished?: 'off' | 'log' | 'on' };
  /** Iteration 13, NEW MACHINERY (log-only first): `forge ask` records which parts of the decision format a question has;
   * `on` keeps an incomplete question off Para ti until it is asked complete. */
  askFormat?: { mode?: 'log' | 'on' };
  /** Iteration 13, NEW MACHINERY (log-only first): `forge questions --close-stale` closes into "Cerradas sin ti" only when `on`. */
  staleCheck?: { mode?: 'log' | 'on' };
  staleRecheck?: { mode?: 'off' | 'shadow' | 'live'; days?: number; perHour?: number };
  /** Optional weights for comparing amounts in different currencies; unspecified currencies use weight 1. */
  priorityCurrencyWeights?: Record<string, number>;
  defaultQuestionCurrency?: string;
  /** The owner's IANA zone (default UTC): what a date or time without an offset means. */
  ownerTimeZone?: string;
  automations?: { scheduler?: 'off' | 'log' | 'on'; external?: string[]; dataDir?: string; prepare?: Record<string, { command: string; timeoutMs: number }>; escalateTo?: string };
  boards: BoardConfig[];
  routines?: { id: string; name: string; cadence: string; days?: string[]; dueAt?: string; graceMinutes?: number; maxMinutes?: number; session?: string; agent?: string; model?: string; prompt?: string }[];
  agents: Record<string, AgentConfig>;
  autoCloseIdleDays?: number; externalMaxAgeDays?: number;
  linkHosts?: string[]; fileRoots?: string[];
  pageCheck?: { pattern: string };
  publicUrl?: string;
  pageProvider?: { pattern: string; pathIdPattern?: string; apiPath?: string; actor?: string; keyFile?: string; keyName?: string; apiUrl?: string; apiUrlEnv?: string; registryFile?: string; syncObject?: string };
  hooks?: { pendingQuestions?: string; answerQuestion?: string; pickAccount?: string; externalAsks?: string; answerExternalAsk?: string; customerStatus?: string; wakeCustomer?: string; messageSession?: string; notifyQuestion?: string };
  timezone?: string;
  sessionCwd?: string;
  webDist?: string;
  toolName?: string;
  tmuxArgs?: string[];
  agentSocket?: string;
  maxTerminals?: number;
  maxSseClients?: number;
}
export const expand = (path: string) => path === '~' ? homedir() : path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : path;
// The agent account homes a glob names (~/.claude, ~/.claude-3, …): directories only.
export async function homes(pattern: string) {
  const found: string[] = [];
  for await (const path of glob(expand(pattern))) if (/^\.?[a-z]+(-\d+)?$/i.test(basename(path)) && (await stat(path)).isDirectory()) found.push(path);
  return found.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}
export const statePath = () => expand(process.env.FORJA_STATE || '~/.local/state/forja/state.json');
export const socketPath = (config: Config) => expand(config.agentSocket || '~/.local/state/forja/agent.sock');
export const tmuxArgs = (config: Config) => process.env.FORJA_TMUX_SOCKET ? ['-L', process.env.FORJA_TMUX_SOCKET] : config.tmuxArgs || [];
export const normalizeSessionName = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48).replace(/-$/g, '');
export function validate(config: Config): Config {
  if (config.addons !== undefined && (!config.addons || typeof config.addons.path !== 'string' || !isAbsolute(config.addons.path))) throw new Error('addons.path must be an absolute path');
  const tailscaleIp = (host: string) => isIP(host) === 4 && host.split('.')[0] === '100' && Number(host.split('.')[1]) >= 64 && Number(host.split('.')[1]) <= 127;
  if (config.hostMode) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(config.hostMode.id) || !config.hostMode.tokenFile || config.hostMode.id === 'local') throw new Error('Invalid host mode');
    if (config.auth.mode !== 'none' || config.hosts?.length) throw new Error('Host mode cannot use UI auth or peer hosts');
    if (!tailscaleIp(config.listen.host) && !['127.0.0.1', '::1'].includes(config.listen.host)) throw new Error('Host mode requires a Tailscale address');
  } else {
    if (config.listen.host !== '127.0.0.1' && config.listen.host !== '::1') throw new Error('Forge only listens on loopback');
    if (config.auth.mode === 'none' && process.env.FORJA_ALLOW_NO_AUTH !== '1') throw new Error('Unauthenticated mode requires FORJA_ALLOW_NO_AUTH=1');
  }
  const hostIds = new Set<string>();
  for (const host of config.hosts || []) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(host.id) || host.id === 'local' || hostIds.has(host.id) || !host.label || !host.tokenFile) throw new Error('Invalid host registry');
    hostIds.add(host.id);
    let url: URL;
    try { url = new URL(host.url); } catch { throw new Error('Invalid host URL'); }
    if (url.protocol !== 'http:' || !tailscaleIp(url.hostname) && url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Host URL requires a Tailscale address');
    if (host.homeMap && (!host.homeMap.local.startsWith('/') || !host.homeMap.remote.startsWith('/'))) throw new Error('Invalid homeMap');
  }
  if (config.conversation !== undefined && (typeof config.conversation !== 'object' || config.conversation === null || ['enabled', 'shadow'].some(key => (config.conversation as Record<string, unknown>)[key] !== undefined && typeof (config.conversation as Record<string, unknown>)[key] !== 'boolean'))) throw new Error('Invalid conversation config');
  if (config.naming !== undefined && (!config.naming || typeof config.naming !== 'object' || Array.isArray(config.naming) || Object.keys(config.naming).some(key => !['enabled', 'agent', 'model'].includes(key)) || typeof config.naming.enabled !== 'boolean' || config.naming.agent !== undefined && !['claude'].includes(config.naming.agent) || config.naming.model !== undefined && (typeof config.naming.model !== 'string' || !/^[a-zA-Z0-9._-]{1,80}$/.test(config.naming.model)))) throw new Error('Invalid naming config');
  if (config.dictation !== undefined) {
    const value = config.dictation as Record<string, unknown> | null;
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['keyEnv', 'keyFile', 'keyVar', 'model', 'baseUrl'].includes(key))) throw new Error('Invalid dictation config');
    for (const key of ['keyEnv', 'keyFile', 'keyVar', 'model'] as const) if (value[key] !== undefined && (typeof value[key] !== 'string' || !value[key].trim())) throw new Error(`Invalid dictation.${key}`);
    for (const key of ['keyEnv', 'keyVar'] as const) if (value[key] !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value[key] as string)) throw new Error(`Invalid dictation.${key}`);
    if (value.baseUrl !== undefined) {
      let url: URL;
      try { url = new URL(value.baseUrl as string); } catch { throw new Error('Invalid dictation.baseUrl'); }
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new Error('Invalid dictation.baseUrl');
    }
  }
  if (config.harness !== undefined && (typeof config.harness !== 'object' || config.harness === null || Object.keys(config.harness).some(key => key !== 'handoffBytes') || config.harness.handoffBytes !== undefined && (!Number.isSafeInteger(config.harness.handoffBytes) || config.harness.handoffBytes < 1024 || config.harness.handoffBytes > 1024 * 1024))) throw new Error('Invalid harness config');
  if (config.accounts !== undefined && (typeof config.accounts !== 'object' || config.accounts === null || Object.keys(config.accounts).some(key => key !== 'stateFile') || config.accounts.stateFile !== undefined && (typeof config.accounts.stateFile !== 'string' || !config.accounts.stateFile.trim()))) throw new Error('Invalid accounts config');
  const automation = config.automations;
  if (automation !== undefined) {
    const invalid = () => new Error('Invalid automations config');
    if (!automation || typeof automation !== 'object' || Array.isArray(automation) ||
        Object.keys(automation).some(key => !['scheduler', 'external', 'dataDir', 'prepare', 'escalateTo'].includes(key))) throw invalid();
    const { scheduler, external, dataDir, prepare, escalateTo } = automation;
    if (scheduler !== undefined && !['off', 'log', 'on'].includes(scheduler) ||
        external !== undefined && (!Array.isArray(external) || external.some(id => typeof id !== 'string' || !id.trim())) ||
        dataDir !== undefined && (typeof dataDir !== 'string' || !dataDir.trim()) ||
        escalateTo !== undefined && (typeof escalateTo !== 'string' || !escalateTo.trim())) throw invalid();
    if (prepare !== undefined) {
      if (!prepare || typeof prepare !== 'object' || Array.isArray(prepare)) throw invalid();
      for (const [id, spec] of Object.entries(prepare)) {
        if (!id.trim() || !spec || typeof spec !== 'object' || Array.isArray(spec) ||
            Object.keys(spec).some(key => !['command', 'timeoutMs'].includes(key)) ||
            typeof spec.command !== 'string' || !isAbsolute(spec.command) || /[\0\r\n]/.test(spec.command) ||
            !Number.isSafeInteger(spec.timeoutMs) || spec.timeoutMs < 1 || spec.timeoutMs > 2147483647) throw invalid();
      }
    }
  }
  if (config.cleanup !== undefined && (typeof config.cleanup !== 'object' || config.cleanup === null || Array.isArray(config.cleanup) || Object.keys(config.cleanup).some(key => !['empty', 'finished'].includes(key)) || [config.cleanup.empty, config.cleanup.finished].some(value => value !== undefined && !['off', 'log', 'on'].includes(value)))) throw new Error('Invalid cleanup config');
  if (config.staleRecheck !== undefined && (!config.staleRecheck || typeof config.staleRecheck !== 'object' || Array.isArray(config.staleRecheck) || Object.keys(config.staleRecheck).some(key => !['mode', 'days', 'perHour'].includes(key)) || config.staleRecheck.perHour !== undefined && (!Number.isInteger(config.staleRecheck.perHour) || config.staleRecheck.perHour < 1 || config.staleRecheck.perHour > 100) || config.staleRecheck.mode !== undefined && !['off', 'shadow', 'live'].includes(config.staleRecheck.mode) || config.staleRecheck.days !== undefined && (!Number.isInteger(config.staleRecheck.days) || config.staleRecheck.days < 1 || config.staleRecheck.days > 365))) throw new Error('Invalid staleRecheck config');
  if (config.defaultQuestionCurrency !== undefined && !/^[A-Z]{3}$/.test(config.defaultQuestionCurrency)) throw new Error('Invalid defaultQuestionCurrency config');
  if (config.priorityCurrencyWeights !== undefined && (!config.priorityCurrencyWeights || typeof config.priorityCurrencyWeights !== 'object' || Array.isArray(config.priorityCurrencyWeights) || Object.entries(config.priorityCurrencyWeights).some(([currency, weight]) => !/^[A-Z]{3}$/.test(currency) || !Number.isFinite(weight) || weight <= 0))) throw new Error('Invalid priorityCurrencyWeights config');
  if (config.ownerTimeZone !== undefined) {
    if (typeof config.ownerTimeZone !== 'string' || !config.ownerTimeZone) throw new Error('Invalid ownerTimeZone config');
    try { new Intl.DateTimeFormat('en-US', { timeZone: config.ownerTimeZone }); } catch { throw new Error('Invalid ownerTimeZone config'); }
  }
  if (config.stuck !== undefined && (typeof config.stuck !== 'object' || config.stuck === null || (config.stuck.autoNudge !== undefined && typeof config.stuck.autoNudge !== 'boolean') || [config.stuck.graceMs, config.stuck.holdMs].some(value => value !== undefined && (!Number.isInteger(value) || value < 0 || value > 86400000)))) throw new Error('Invalid stuck config');
  if (config.waker !== undefined && (typeof config.waker !== 'object' || config.waker === null || Array.isArray(config.waker)
    || config.waker.escalateTo !== undefined && (typeof config.waker.escalateTo !== 'string' || !/^[^\s\x00-\x1f]{1,128}$/.test(config.waker.escalateTo))
    || (config.waker.mode !== undefined && !['log', 'on'].includes(config.waker.mode)))) throw new Error('Invalid waker config');
  for (const key of ['askFormat', 'staleCheck'] as const) {
    const value = config[key] as Record<string, unknown> | null | undefined;
    if (value !== undefined && (typeof value !== 'object' || value === null || Object.keys(value).some(name => name !== 'mode') || value.mode !== undefined && !['log', 'on'].includes(value.mode as string))) throw new Error(`Invalid ${key} config`);
  }
  if (config.sleeper !== undefined) {
    const sleeper = config.sleeper as Record<string, unknown> | null;
    const hours = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0;
    if (typeof sleeper !== 'object' || sleeper === null || Object.keys(sleeper).some(key => !['mode', 'idleHours', 'sessionIdleHours', 'maxPerPass'].includes(key)) ||
      sleeper.maxPerPass !== undefined && !(Number.isInteger(sleeper.maxPerPass) && (sleeper.maxPerPass as number) > 0) ||
      sleeper.mode !== undefined && !['log', 'on'].includes(sleeper.mode as string) || sleeper.idleHours !== undefined && !hours(sleeper.idleHours) ||
      sleeper.sessionIdleHours !== undefined && (typeof sleeper.sessionIdleHours !== 'object' || sleeper.sessionIdleHours === null || Array.isArray(sleeper.sessionIdleHours) || !Object.values(sleeper.sessionIdleHours).every(hours))) throw new Error('Invalid sleeper config');
  }
  if (!config.boards?.length || !config.agents) throw new Error('Missing boards or agents');
  for (const board of config.boards) {
    if (!Array.isArray(board.columns) || !board.columns.length) throw new Error(`Invalid columns for ${board.id}`);
    // Every column is derived: groups name what each column holds, one column per group.
    if (!Array.isArray(board.groups) || board.groups.length !== board.columns.length || new Set(board.groups).size !== board.groups.length || !board.groups.every(group => GROUPS.includes(group)) || !(['you', 'working', 'rest'] as const).every(group => board.groups.includes(group))) throw new Error(`Invalid groups for ${board.id}`);
    if (board.routines && board.customers) throw new Error(`Invalid board kind for ${board.id}`);
    if (board.namePrefix !== undefined && (typeof board.namePrefix !== 'string' || board.namePrefix !== '' && !/^[a-z0-9]+(?:-[a-z0-9]+)*-$/.test(board.namePrefix))) throw new Error(`Invalid namePrefix for ${board.id}`);
  }
  for (const key of ['autoCloseIdleDays', 'externalMaxAgeDays'] as const) if (config[key] !== undefined && (!Number.isFinite(config[key]) || config[key]! < 0)) throw new Error(`Invalid ${key}`);
  if (config.pageCheck !== undefined) {
    if (typeof config.pageCheck?.pattern !== 'string' || !config.pageCheck.pattern.trim()) throw new Error('Invalid pageCheck.pattern');
    try { new RegExp(config.pageCheck.pattern, 'i'); } catch { throw new Error('Invalid pageCheck.pattern'); }
  }
  if (config.pageProvider?.syncObject !== undefined && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(config.pageProvider.syncObject)) throw new Error('Invalid pageProvider.syncObject');
  if (config.publicUrl !== undefined) {
    if (typeof config.publicUrl !== 'string') throw new Error('Invalid publicUrl');
    let url: URL;
    try { url = new URL(config.publicUrl); } catch { throw new Error('Invalid publicUrl'); }
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.pathname !== '/' || url.search || url.hash || config.publicUrl.endsWith('/')) throw new Error('Invalid publicUrl');
  }
  if (config.devices && (typeof config.devices.host !== 'string' || !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(config.devices.host) || config.devices.host.includes('..'))) throw new Error('Invalid device host');
  if (config.devices && config.auth.mode === 'cloudflare-access') {
    const origin = config.auth.publicOrigin || config.publicUrl;
    if (!origin || new URL(origin).protocol !== 'https:' || new URL(origin).hostname === config.devices.host.replace(/:[0-9]{1,5}$/, '').replace(/\.$/, '')) throw new Error('Device host requires a distinct Access origin');
    const device = config.devices.host.replace(/:[0-9]{1,5}$/, '').replace(/\.$/, '').toLowerCase();
    if (config.auth.accessHosts !== undefined && (!Array.isArray(config.auth.accessHosts) || config.auth.accessHosts.some(host => typeof host !== 'string' || !/^[a-z0-9.-]+$/i.test(host) || host.includes('..') || host.toLowerCase() === device))) throw new Error('Invalid accessHosts');
  }
  if (config.apns) {
    const a = config.apns;
    if (!a.keyFile || !/^[A-Z0-9]{10}$/.test(a.keyId) || !/^[A-Z0-9]{10}$/.test(a.teamId) || !/^[A-Za-z0-9.-]+$/.test(a.bundleId)) throw new Error('Invalid APNs config');
    if (a.endpoints && !(process.env.FORJA_APNS_ALLOW_LOCAL === '1' && ['sandbox', 'production'].every(env => /^http:\/\/127\.0\.0\.1:[0-9]+\/?$/.test(a.endpoints![env as 'sandbox' | 'production'])))) throw new Error('Invalid APNs endpoints');
  }
  const bound = new Set<string>();
  for (const routine of config.routines || []) {
    if (routine.session !== undefined) {
      if (!config.boards.some(board => board.routines)) throw new Error('Routine board required for session');
      if (typeof routine.session !== 'string' || !normalizeSessionName(routine.session)) throw new Error(`Invalid session for routine ${routine.id}`);
      routine.session = normalizeSessionName(routine.session);
      if (bound.has(routine.session) || config.boards.some(board => normalizeSessionName(board.id) === routine.session)) throw new Error(`Conflicting session for routine ${routine.id}`);
      bound.add(routine.session);
      const agentId = routine.agent ?? Object.keys(config.agents)[0];
      const agent = config.agents[agentId];
      if (!agent || !agent.models.length || (routine.model !== undefined && !agent.models.includes(routine.model))) throw new Error(`Invalid agent or model for routine ${routine.id}`);
      if (routine.prompt !== undefined && (typeof routine.prompt !== 'string' || !routine.prompt.trim() || routine.prompt.length > 60000)) throw new Error(`Invalid prompt for routine ${routine.id}`);
    } else if (routine.agent !== undefined || routine.model !== undefined || routine.prompt !== undefined) throw new Error(`Session required for routine ${routine.id}`);
    if (routine.dueAt !== undefined && (typeof routine.dueAt !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(routine.dueAt))) throw new Error(`Invalid dueAt for routine ${routine.id}`);
    for (const key of ['graceMinutes', 'maxMinutes'] as const) if (routine[key] !== undefined && (!Number.isInteger(routine[key]) || routine[key]! < 0)) throw new Error(`Invalid ${key} for routine ${routine.id}`);
  }
  // The protocol worker runs this executable instead of `process` (for example a wrapper that supplies credentials);
  // `process` stays the name the board recognises in the process inventory.
  for (const [kind, agent] of Object.entries(config.agents)) if (agent.protocolCommand !== undefined && (typeof agent.protocolCommand !== 'string' || !agent.protocolCommand.startsWith('/') || /\s/.test(agent.protocolCommand))) throw new Error(`Invalid protocolCommand for ${kind}`);
  for (const [kind, agent] of Object.entries(config.agents)) if (agent.workingPattern !== undefined) { try { new RegExp(agent.workingPattern); } catch { throw new Error(`Invalid workingPattern for ${kind}`); } }
  for (const key of ['messageSession', 'notifyQuestion'] as const) if (config.hooks?.[key] !== undefined && (typeof config.hooks[key] !== 'string' || !config.hooks[key]!.trim())) throw new Error(`Invalid ${key} hook`);
  if (config.auth.mode === 'cloudflare-access' && (!config.auth.teamDomain || !config.auth.audience || (!config.auth.allowEmails?.length && !config.auth.allowServiceTokens?.length))) throw new Error('Incomplete Cloudflare Access configuration');
  return config;
}
export async function loadConfig(): Promise<Config> {
  const path = expand(process.env.FORJA_CONFIG || '~/.config/forja/config.json');
  const config = JSON.parse(await readFile(path, 'utf8')) as Config;
  if (config.addons?.path) {
    const addon = await loadAddon(config.addons.path);
    config.addon = addon;
    if (addon.priority) {
      config.ownerTimeZone ??= addon.priority.timeZone;
      config.defaultQuestionCurrency ??= addon.priority.defaultCurrency;
      config.priorityCurrencyWeights ??= addon.priority.currencyWeights;
    }
    if (addon.boards?.definitions) config.boards = addon.boards.definitions;
    if (addon.boards?.routines) config.routines = addon.boards.routines;
    if (addon.questions?.hooks) config.hooks = { ...config.hooks, ...addon.questions.hooks };
    if (addon.notifier?.notifyQuestion) config.hooks = { ...config.hooks, notifyQuestion: addon.notifier.notifyQuestion };
    if (addon.sessionPolicy?.pickAccount || addon.sessionPolicy?.messageSession) config.hooks = { ...config.hooks, ...(addon.sessionPolicy.pickAccount ? { pickAccount: addon.sessionPolicy.pickAccount } : {}), ...(addon.sessionPolicy.messageSession ? { messageSession: addon.sessionPolicy.messageSession } : {}) };
    if (addon.pageProvider) {
      config.pageProvider = addon.pageProvider;
      config.pageCheck = { pattern: addon.pageProvider.pattern };
    }
  }
  else clearAddon();
  return validate(config);
}
