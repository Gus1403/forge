import { readdir } from 'node:fs/promises';
import { basename, join, matchesGlob } from 'node:path';
import { expand, type Config } from './config.js';
import type { StoredCard } from './types.js';

export const SESSION_CONFLICT = 'session running under reserved name, rename the other tmux session first';
export const purgeAt = (deletedAt: string) => new Date(Date.parse(deletedAt) + 30 * 86400000).toISOString();

// One filename inventory per account per pass. Do not read transcripts, trust a
// stale path cache, or treat a failed directory read as proof of deletion.
async function inventory(home: string, agent: string) {
  const ids = new Set<string>();
  const claude = agent === 'claude';
  async function visit(dir: string, depth: number) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (depth) {
        if (entry.isDirectory() && (claude || /^\d+$/.test(entry.name))) await visit(join(dir, entry.name), depth - 1);
      } else {
        const match = (claude ? /^([\w-]+)\.jsonl$/ : /^rollout-.*-([a-f0-9-]{36})\.jsonl$/i).exec(entry.name);
        if (match) ids.add(match[1]);
      }
    }
  }
  await visit(join(home, claude ? 'projects' : 'sessions'), claude ? 1 : 3);
  return ids;
}

// A terminal can retain a previous agent label after changing harnesses.
// Prefer a unique account owner. A shared home cannot disambiguate agents.
export function resumeAgent(card: StoredCard, agents?: Config['agents']) {
  const home = card.resumeHome;
  if (!home || card.transport === 'protocol' || card.agent !== 'claude' && card.agent !== 'codex') return card.agent;
  if (agents?.claude && agents.codex) {
    const matches = ['claude', 'codex'].filter(kind => {
      const agent = agents[kind];
      return agent.defaultHome && expand(agent.defaultHome) === home || matchesGlob(home, expand(agent.homesGlob));
    });
    if (matches.length === 1) return matches[0];
    if (matches.length) return card.agent;
  }
  return /^\.(claude|codex)(?:-\d+)?$/.exec(basename(home))?.[1] || card.agent;
}

export function conversationCheck(config?: Pick<Config, 'agents' | 'boards'>) {
  const homes = new Map<string, Promise<Set<string> | null>>();
  return async (card?: StoredCard, live?: { kind: string; home: string | null }) => {
    if (config?.boards.some(board => board.customers && board.id === card?.board)) return true;
    if (!card?.resumeId || card.host && card.host !== 'local') return true;
    const resumeHome = live?.home || card.resumeHome;
    if (!resumeHome) return true;
    const agent = live?.kind || resumeAgent(card, config?.agents);
    const { resumeId } = card;
    if (agent !== 'claude' && agent !== 'codex') return true;
    if (!(agent === 'claude' ? /^[\w-]+$/ : /^[a-f0-9-]{36}$/i).test(resumeId)) return true;
    const key = agent + ':' + resumeHome;
    if (!homes.has(key)) homes.set(key, inventory(resumeHome, agent).catch(() => null));
    return (await homes.get(key))?.has(resumeId) ?? true;
  };
}
