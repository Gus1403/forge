import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

export interface BoardConfig { id: string; name: string; columns: string[]; default?: boolean; defaultColumn?: number; match?: string[]; routines?: boolean }
export interface AgentConfig { label: string; process: string; models: string[]; homesGlob: string; homeEnv: string; launch: string; readyPattern?: string }
export interface Config {
  listen: { host: string; port: number };
  auth: { mode: 'none' | 'cloudflare-access'; teamDomain?: string; audience?: string; allowEmails?: string[]; allowServiceTokens?: string[]; certsUrl?: string; publicOrigin?: string };
  push?: { vapidFile?: string; subject?: string };
  boards: BoardConfig[];
  routines?: { id: string; name: string; cadence: string; days?: string[]; dueAt?: string; graceMinutes?: number; maxMinutes?: number }[];
  agents: Record<string, AgentConfig>;
  stuckAfterMinutes?: number;
  transcription?: { provider: string; apiKeyEnv: string; envFile?: string; timeoutMs?: number };
  hooks?: { pendingQuestions?: string; answerQuestion?: string; pickAccount?: string };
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
export function validate(config: Config): Config {
  if (config.listen.host !== '127.0.0.1' && config.listen.host !== '::1') throw new Error('Forja only listens on loopback');
  if (config.auth.mode === 'none' && process.env.FORJA_ALLOW_NO_AUTH !== '1') throw new Error('Unauthenticated mode requires FORJA_ALLOW_NO_AUTH=1');
  if (!config.boards?.length || !config.agents) throw new Error('Missing boards or agents');
  for (const routine of config.routines || []) {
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
