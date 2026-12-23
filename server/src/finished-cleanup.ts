import type { Card, StoredCard, StoredQuestion } from './types.js';
import type { Config } from './config.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A finished thread still has its history. Only a fresh, non-wakeable, obligation-free snapshot can archive it. */
export function finishedCardDecision(config: Config, card: Card, saved: StoredCard, allCards: Record<string, StoredCard>, questions: Record<string, StoredQuestion>, now: number, hasPane: boolean, automated: boolean) {
  const keep = (why: string) => ({ archive: false, why, quietDays: 0 });
  if (card.kind !== 'session' || card.closedAt) return keep('not an open session');
  if (hasPane || card.agentState !== 'gone') return keep('session exists');
  // canWake is derived from the actual resume route, including customer hooks and protocol sessions.
  if (card.canWake || saved.sleptAt) return keep('asleep or can wake');
  if (saved.held?.length) return keep('unsent messages');
  if (card.pinned) return keep('pinned');
  const board = config.boards.find(item => item.id === card.board);
  if (!board?.groups.includes('archived')) return keep('folder has no archive');
  if (automated || board.routines || config.routines?.some(item => item.session === card.id)) return keep('routine or automation');
  if (card.awaitingReply || card.need || saved.pending?.length || Object.keys(saved.pendingBriefs || {}).length || saved.requestedBy || saved.pendingWakeSwitch) return keep('owes work or a reply');
  if (card.questionsOpen || saved.question || saved.laterQuestions?.length || Object.values(questions).some(q => (q.cardId === card.id || q.for === card.id) && !q.closedAt)) return keep('open question');
  const relatedNotes = Object.values(allCards).filter(other => other.kind === 'note' && [other.createdBy, other.requestedBy, other.givenTo, other.startedBy].includes(card.id));
  if (relatedNotes.some(note => !note.closedAt && note.givenTo === card.id)) return keep('owes a note');
  const times = [saved.goneSince, saved.reopenedAt, saved.lastTurnAt, saved.workedAt, saved.activityAt, saved.delivery?.at,
    ...((saved.thread || []).filter(entry => entry.from === 'owner').map(entry => entry.at)),
    ...(saved.lines || []).map(line => line.at), ...relatedNotes.map(note => note.updatedAt)]
    .map(value => value ? Date.parse(value) : NaN).filter(Number.isFinite);
  if (!saved.goneSince || !Number.isFinite(Date.parse(saved.goneSince))) return keep('absence not established');
  const quietDays = (now - Math.max(...times)) / DAY_MS;
  if (quietDays < 3) return { archive: false, why: 'active in last 3 days', quietDays };
  return { archive: true, why: 'gone, cannot wake, no question or owed work, quiet for 3 days', quietDays };
}
