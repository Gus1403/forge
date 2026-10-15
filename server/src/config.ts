import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

export interface BoardConfig { id: string; name: string; columns: string[]; default?: boolean; defaultColumn?: number; reviewColumn?: number; closedColumn?: number; derived?: 'chat'; replyAfterMinutes?: number; dormantDays?: number; match?: string[]; routines?: boolean }
export interface AgentConfig { label: string; process: string; models: string[]; homesGlob: string; homeEnv: string; launch: string; readyPattern?: string }
export interface Config {
  listen: { host: string; port: number };
  auth: { mode: 'none' | 'cloudflare-access'; teamDomain?: string; audience?: string; allowEmails?: string[]; allowServiceTokens?: string[]; certsUrl?: string; publicOrigin?: string };
  push?: { vapidFile?: string; subject?: string };
  boards: BoardConfig[];
  routines?: { id: string; name: string; cadence: string; days?: string[]; dueAt?: string; graceMinutes?: number; maxMinutes?: number; session?: string; agent?: string; model?: string; prompt?: string }[];
  agents: Record<string, AgentConfig>;
  stuckAfterMinutes?: number;
  quietAfterMinutes?: number; autoCloseReviewHours?: number; autoCloseIdleDays?: number; externalMaxAgeDays?: number;
  linkHosts?: string[]; fileRoots?: string[];
  hooks?: { pendingQuestions?: string; answerQuestion?: string; pickAccount?: string; externalAsks?: string; answerExternalAsk?: string; customerStatus?: string };
  timezone?: string;
  sessionCwd?: string;
  webDist?: string;
  answerPrefix?: string;
  toolName?: string;
  tmuxArgs?: string[];
  agentSocket?: string;
  maxTerminals?: number;
  maxSseClients?: number;
}
export const expand = (path: string) => path === '~' ? homedir() : path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : path;
export const statePath = () => expand(process.env.FORJA_STATE || '~/.local/state/forja/state.json');
export const socketPath = (config: Config) => expand(config.agentSocket || '~/.local/state/forja/agent.sock');
export const tmuxArgs = (config: Config) => process.env.FORJA_TMUX_SOCKET ? ['-L', process.env.FORJA_TMUX_SOCKET] : config.tmuxArgs || [];
export const normalizeSessionName = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48).replace(/-$/g, '');
export function validate(config: Config): Config {
  if (config.listen.host !== '127.0.0.1' && config.listen.host !== '::1') throw new Error('Forja only listens on loopback');
  if (config.auth.mode === 'none' && process.env.FORJA_ALLOW_NO_AUTH !== '1') throw new Error('Unauthenticated mode requires FORJA_ALLOW_NO_AUTH=1');
  if (!config.boards?.length || !config.agents) throw new Error('Missing boards or agents');
  for (const board of config.boards) {
    if (!Array.isArray(board.columns) || !board.columns.length) throw new Error(`Invalid columns for ${board.id}`);
    for (const key of ['defaultColumn', 'reviewColumn', 'closedColumn'] as const) if (board[key] !== undefined && (!Number.isInteger(board[key]) || board[key]! < 0 || board[key]! >= board.columns.length)) throw new Error(`Invalid ${key} for ${board.id}`);
    if (board.reviewColumn !== undefined && board.reviewColumn === board.closedColumn) throw new Error(`Invalid lifecycle columns for ${board.id}`);
    if (board.derived !== undefined && board.derived !== 'chat') throw new Error(`Invalid derived board ${board.id}`);
    if (board.derived === 'chat' && board.columns.length !== 4) throw new Error(`Invalid chat columns for ${board.id}`);
    for (const key of ['replyAfterMinutes', 'dormantDays'] as const) if (board[key] !== undefined && (!Number.isFinite(board[key]) || board[key]! < 0)) throw new Error(`Invalid ${key} for ${board.id}`);
  }
  for (const key of ['quietAfterMinutes', 'autoCloseReviewHours', 'autoCloseIdleDays', 'externalMaxAgeDays'] as const) if (config[key] !== undefined && (!Number.isFinite(config[key]) || config[key]! < 0)) throw new Error(`Invalid ${key}`);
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
  if (config.auth.mode === 'cloudflare-access' && (!config.auth.teamDomain || !config.auth.audience || (!config.auth.allowEmails?.length && !config.auth.allowServiceTokens?.length))) throw new Error('Incomplete Cloudflare Access configuration');
  return config;
}
export async function loadConfig(): Promise<Config> {
  const path = expand(process.env.FORJA_CONFIG || '~/.config/forja/config.json');
  return validate(JSON.parse(await readFile(path, 'utf8')) as Config);
}
