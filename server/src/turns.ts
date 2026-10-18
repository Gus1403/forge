import type { BoardConfig, Group } from './config.js';
import type { Card, Turn, Why } from './types.js';

// What the board measured about one card. Everything here is a fact read from tmux, the agent, the transcript, the
// chat or the store; placement below is a pure function of it, so a test can state any situation directly.
export interface Facts {
  now: number;
  archived: boolean;
  question: { text: string; at: string } | null;
  // The agent shows a prompt in its own terminal (a permission dialog, a choice) and waits for a person.
  terminalWaiting: boolean;
  // The pane shows the agent working right now.
  screenWorking: boolean;
  // Current main turn, validated busy agent, or proven owned bounded work.
  workActive?: boolean;
  // The last moment the board saw the session working (or its pane's last activity when it never saw it work).
  workedAt: string | null;
  // The board saw the screen working (workedAt is that moment), not just the pane's first or last activity.
  workObserved: boolean;
  running: boolean;
  goneAt: string | null;
  // When the board noticed the program was gone: the moment it became the owner's turn.
  goneNoticedAt?: string | null;
  delivery: { reason: string; at: string } | null;
  seenAt: string | null;
  lastSaid: string;
  customer: { lastFrom: 'customer' | 'us'; lastAt: string; lastText: string; waitingSince?: string } | null;
  routine: { running: boolean; status: Card['lastStatus']; today: boolean; at: string | null; summary: string } | null;
  note: { title: string; createdAt: string } | null;
}
export interface Placement { turn: Turn; dot: boolean; why: Why; line: string; since: string | null; group: Group }

const MIN = 60000;
const REPLY_AFTER = 10 * MIN;
const DORMANT_AFTER = 3 * 24 * 60 * MIN;
const after = (time: string | null, seen: string | null) => !!time && (!seen || Date.parse(time) > Date.parse(seen));

export function place(kind: Card['kind'], board: BoardConfig, f: Facts): Placement {
  // The dot compares the owner's last look with the moment the card became his turn (eventAt), not with when the work
  // happened: opening a card while it works must not swallow the stop that comes after.
  const you = (why: Why, line: string, since: string | null, sticky = false, eventAt: string | null = since): Placement => ({ turn: 'you', dot: sticky || after(eventAt, f.seenAt), why, line, since, group: 'you' });
  const working = (why: Why, line: string, since: string | null): Placement => ({ turn: 'working', dot: false, why, line, since, group: 'working' });
  const rest = (why: Why, line: string, since: string | null, group: Group = 'rest'): Placement => ({ turn: 'rest', dot: false, why, line, since, group });
  // A "you" card that was already seen rests, keeping why and line so the card still says what happened.
  const settle = (p: Placement): Placement => p.turn === 'you' && !p.dot ? { ...p, turn: 'rest', group: 'rest' } : p;

  if (kind === 'note' && f.note) {
    const fresh = after(f.note.createdAt, f.seenAt);
    return fresh ? you('note', f.note.title, f.note.createdAt) : { ...rest('note', f.note.title, f.note.createdAt), group: 'todo' };
  }

  if (kind === 'routine' && f.routine) {
    const r = f.routine;
    if (f.question && f.running && f.workActive) return working(null, r.summary, f.workedAt);
    if (f.question) return you('question', f.question.text, f.question.at, true);
    if (r.running) return working(null, r.summary, r.at);
    if (r.today && r.status === 'needs') return you('question', r.summary, r.at, true);
    if (r.today && (r.status === 'failed' || r.status === 'missed')) return settle(you(r.status, r.summary, r.at));
    if (r.today && r.status === 'ok') return settle(you('done', r.summary, r.at));
    return rest(null, r.summary, r.at);
  }

  if (board.customers) {
    if (f.question && f.running && f.workActive) return working(null, '', f.workedAt);
    if (f.question) return you('question', f.question.text, f.question.at, true);
    const c = f.customer;
    // Waiting needs a recent unanswered message (the hook gives waitingSince only within its window).
    const waiting = c?.lastFrom === 'customer' ? c.waitingSince || null : null;
    // Waiting means nobody acted on it: a session that worked after the message read it and chose ("Gracias" needs no reply).
    if (waiting && f.now - Date.parse(waiting) >= REPLY_AFTER && (!f.workedAt || Date.parse(f.workedAt) < Date.parse(waiting))) return you('customer', c!.lastText, waiting, true);
    if (f.running && (f.workActive || f.screenWorking)) return working(null, c?.lastText || '', f.workedAt);
    const last = c?.lastAt || f.workedAt;
    if (!last || f.now - Date.parse(last) >= DORMANT_AFTER) return rest(null, c?.lastText || '', last, 'archived');
    return rest(null, c?.lastText || '', last);
  }

  // Programs.
  if (f.archived && !f.question) return rest('closed', f.lastSaid, f.goneAt || f.workedAt, 'archived');
  if (f.question && f.running && f.workActive) return working(null, '', f.workedAt);
  if (f.question) return you('question', f.question.text, f.question.at, true);
  if (f.running && f.terminalWaiting) return you('question', f.lastSaid, f.workedAt, true);
  // Current work wins over completed output; the owner's turn begins as soon as all supported work signals end.
  if (f.running && (f.workActive || f.screenWorking)) return working(null, '', f.workedAt);
  if (f.delivery && (!f.workedAt || Date.parse(f.delivery.at) >= Date.parse(f.workedAt))) return settle(you('finished', f.delivery.reason, f.delivery.at));
  if (!f.running) return settle(you('closed', f.lastSaid, f.goneAt || f.workedAt, false, f.goneNoticedAt || f.goneAt || f.workedAt));
  // The dot needs work the owner has not seen. A session never seen working has only its pane's activity, which a
  // status line redraw moves, so once opened it stays seen until the board sees it work again.
  const stoppedAt = f.workObserved || !f.seenAt ? f.workedAt : null;
  return settle(you('stopped', f.lastSaid, f.workedAt, false, stoppedAt));
}

export function column(board: BoardConfig, group: Group) {
  const index = board.groups.indexOf(group);
  return index >= 0 ? index : board.groups.indexOf('rest');
}
