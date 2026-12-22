import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { StoredCard } from './types.js';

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

export function conversationCheck() {
  const homes = new Map<string, Promise<Set<string> | null>>();
  return async (card?: StoredCard) => {
    if (!card?.resumeHome || !card.resumeId || card.host && card.host !== 'local') return true;
    const { agent, resumeHome, resumeId } = card;
    if (agent !== 'claude' && agent !== 'codex') return true;
    if (!(agent === 'claude' ? /^[\w-]+$/ : /^[a-f0-9-]{36}$/i).test(resumeId)) return true;
    const key = agent + ':' + resumeHome;
    if (!homes.has(key)) homes.set(key, inventory(resumeHome, agent).catch(() => null));
    return (await homes.get(key))?.has(resumeId) ?? true;
  };
}
