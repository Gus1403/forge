import { readFile, stat } from 'node:fs/promises';
import type { Config } from './config.js';
import type { StoredCard, StoredQuestion } from './types.js';
import { conversationFiles } from './links.js';
import { codexRollout } from './rollouts.js';
import { normalizeClaude, normalizeCodex } from '../../shared/transcript.mjs';

const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const MIN_GONE_MS = 30 * 60 * 1000;
const GREETING = /^(?:hola|hello|hi|hey|ping|test|prueba)[!?.… ]*$/i;

export type EmptyDecision = { remove: boolean; why: string; turns?: number; assistant?: number };
const keep = (why: string): EmptyDecision => ({ remove: false, why });

/** Only the normalized conversation's human and assistant rows count. A single greeting and its reply is a probe. */
export function probeEvents(events: { k: string; text?: unknown; md?: unknown; images?: unknown; pasted?: unknown }[]): EmptyDecision {
  const users = events.filter(event => event.k === 'user');
  const assistant = events.filter(event => event.k === 'text');
  if (events.some(event => ['tool', 'edit', 'agent', 'question', 'command', 'error', 'compact', 'event'].includes(event.k))) return keep('transcript has work or a question');
  if (users.length > 1 || assistant.length > 1) return keep('transcript has an exchange');
  if (users.some(event => typeof event.text !== 'string' || !GREETING.test(event.text.trim()) || event.images || event.pasted)) return keep('transcript has a substantive user turn');
  if (assistant.some(event => typeof event.md !== 'string' || !GREETING.test(event.md.trim()))) return keep('transcript has a substantive reply');
  return { remove: true, why: 'no real exchange (at most one greeting and reply, no tools)', turns: users.length, assistant: assistant.length };
}

async function transcriptProbe(config: Config, card: StoredCard): Promise<EmptyDecision> {
  if (!card.resumeId || !card.resumeHome || !['claude', 'codex'].includes(card.agent || '')) {
    // No bound conversation exists. The board's last sentence is the only remaining evidence.
    return !card.lastSaid ? { remove: true, why: 'no bound transcript or conversation' } : keep('unbound conversation has a reply');
  }
  const files = await (card.agent === 'codex'
    ? codexRollout(card.resumeHome, undefined, card.resumeId).then(file => file ? [file] : [])
    : conversationFiles(config, card.resumeHome, undefined, card.resumeId)).catch(() => null);
  if (!files) return keep('transcript lookup failed');
  if (!files.length) {
    // An old probe's native file may already have been pruned. Only a greeting is safe to discard without it.
    return GREETING.test(card.lastSaid?.trim() || '') ? { remove: true, why: 'missing transcript; only a greeting remains' } : keep('transcript unavailable');
  }
  const events: ReturnType<typeof normalizeClaude>['events'] = [];
  for (const file of files) {
    const info = await stat(file.path).catch(() => null);
    if (!info?.isFile() || info.size > MAX_TRANSCRIPT_BYTES) return keep('transcript unavailable or too large to prove empty');
    const raw = await readFile(file.path, 'utf8').catch(() => null);
    if (raw === null || !raw.endsWith('\n')) return keep('transcript incomplete');
    const rows = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try { rows.push(JSON.parse(line)); } catch { return keep('transcript unreadable'); }
    }
    events.push(...(card.agent === 'codex' ? normalizeCodex(rows) : normalizeClaude(rows)).events);
  }
  return probeEvents(events);
}

/** A missing pane is supplied by the board's fresh tmux snapshot, never inferred from a name. */
export async function emptyCardDecision(config: Config, card: StoredCard, allCards: Record<string, StoredCard>, questions: Record<string, StoredQuestion>, answers: { card: string }[], now: number, hasPane: boolean, automated: boolean): Promise<EmptyDecision> {
  if (card.kind !== 'session' || card.closedAt) return keep('not an open session');
  if (hasPane || card.transport === 'protocol' && card.agentState !== 'gone') return keep('session exists');
  if (!card.goneSince || !Number.isFinite(Date.parse(card.goneSince)) || now - Date.parse(card.goneSince) < MIN_GONE_MS) return keep('gone less than 30 minutes');
  if (card.sleptAt) return keep('asleep and wakeable');
  if (card.held?.length) return keep('unsent messages');
  if (card.pinned) return keep('pinned');
  if (automated || config.boards.find(board => board.id === card.board)?.routines || config.routines?.some(routine => routine.session === card.id)) return keep('routine or automation');
  if (card.createdAt || card.createdBy || card.startedBy) return keep('deliberate Forge thread');
  if (card.nameSource === 'owner' || card.customer?.lastText || card.customer?.waitingSince) return keep('owner name or customer history');
  if (card.work?.trim() || card.touches?.length || card.requestedBy || card.pending?.length || Object.keys(card.pendingBriefs || {}).length || card.givenTo || card.need || card.needReason?.trim()) return keep('work or approved obligation');
  if (card.delivery || card.links?.length || card.lines?.length || card.thread?.length || card.stoppedNotices?.length || card.awaitingReply || card.repliedAt || card.republishRequestedWalks?.length || card.pendingHarnessSetting || card.pendingWakeSwitch) return keep('card has owner or session history');
  if (card.question || card.laterQuestions?.length) return keep('legacy question history');
  if (Object.values(questions).some(question => question.cardId === card.id || question.for === card.id) || answers.some(answer => answer.card === card.id)) return keep('question or answer history');
  if (Object.values(allCards).some(other => other.kind === 'note' && [other.createdBy, other.requestedBy, other.givenTo, other.startedBy].includes(card.id))) return keep('note started for or by session');
  return transcriptProbe(config, card);
}
