import { randomUUID } from 'node:crypto';
import { sendDigest } from './store.js';
import { threadSendStatus } from './send-recovery.js';
import { redact } from '../../shared/transcript.mjs';
import type { BoardService } from './cards.js';
import type { Card } from './types.js';
import { conversationRead } from './conversation.js';
import { createSession } from './sessions.js';
import { boardNamePrefix, homeBoard, normalizeSessionName } from './config.js';
import { AccountsReader } from './accounts.js';

const fold = (value: unknown) => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
type ThreadFields = Pick<Card, 'id'> & Partial<Card>;
const label = (card: ThreadFields) => card.name || card.customer?.name || card.title || card.id;
const threads = (board: BoardService) => (typeof board.publicState === 'function' ? board.publicState() : board.state).cards.filter(card => card.kind === 'session' || card.kind === 'routine');
const candidate = (card: ThreadFields, ref: string) => {
  const query = fold(ref);
  // what the owner reads in the list when a thread has no name: the id without its prefix, dashes as spaces
  const readable = card.id.replace(/^(prog|cust|routine|rutina|automation)-/, '');
  const fields: [string, string, number][] = [['id', card.id, 1000], ['session', card.session || '', 950], ['name', label(card), 900], ['name', readable, 900], ['customer', card.customer?.name || '', 850], ['work note', card.work || '', 500], ['last words', card.lastSaid || '', 450]];
  let best = { score: 0, why: '' };
  for (const [why, value, exact] of fields) {
    const text = fold(value);
    if (!text || !query) continue;
    const score = text === query ? exact : text.includes(query) ? exact - 200 : query.length >= 4 && query.split(' ').every(word => text.includes(word)) ? exact - 300 : 0;
    if (score > best.score) best = { score, why };
  }
  // an archived thread only wins when nothing live matches as well
  if (best.score && card.closedAt) best.score -= 150;
  return best.score > 0 ? { id: card.id, name: label(card), ...best } : null;
};
export function findThreads(board: BoardService, ref: string) {
  return threads(board).flatMap(card => candidate(card, ref) || []).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}
export class ThreadReferenceError extends Error {
  constructor(public code: 3 | 4, public candidates: ReturnType<typeof findThreads>) { super(code === 3 ? 'ambiguous thread' : 'thread not found'); }
}
export function resolveThread(board: BoardService, ref: unknown, own?: string): Card {
  const target = typeof ref === 'string' && ref.trim() ? ref : own;
  if (!target) throw new Error('thread reference required outside tmux');
  // no reference inside a session: this thread, by its id (an id may also be another thread's name)
  if (target === own && !(typeof ref === 'string' && ref.trim())) { const mine = board.card(own!); if (mine) return mine; }
  const matches = findThreads(board, target);
  if (!matches.length) throw new ThreadReferenceError(4, []);
  if (matches.length > 1 && (matches[0].score - matches[1].score < 100 || matches[0].score - matches[1].score === 100 && matches[1].score >= 850)) throw new ThreadReferenceError(3, matches.slice(0, 10));
  return board.card(matches[0].id)!;
}
export function threadState(board: BoardService, card: Card) {
  const group = board.state.boards.find(item => item.id === card.board)?.groups[card.column];
  if (group === 'archived' || card.closedAt) return 'archived';
  if (card.asleep) return 'asleep';
  if (card.questionsOpen || card.need === 'ask') return 'needs';
  if (card.awaitingReply || card.dot) return 'unread';
  if (card.turn === 'working' || group === 'working') return 'working';
  return 'resting';
}
export function threadList(board: BoardService, folder?: unknown, state?: unknown) {
  if (state !== undefined && !['working', 'needs', 'unread', 'resting', 'asleep', 'archived'].includes(String(state))) throw new Error('invalid state');
  if (folder !== undefined && typeof folder !== 'string') throw new Error('invalid folder');
  return threads(board).filter(card => (folder === undefined || fold(board.state.boards.find(item => item.id === card.board)?.name) === fold(folder) || fold(card.board) === fold(folder)) && (state === undefined || threadState(board, card) === state)).map(card => ({ id: card.id, host: card.host || 'local', name: label(card), folder: board.state.boards.find(item => item.id === card.board)?.name || card.board, state: threadState(board, card), agent: card.agent, model: card.model, effort: card.effort ?? null, lastActivity: [card.activityAt, card.updatedAt].filter(Boolean).sort().at(-1) || null, work: (card.work || card.line || card.summary || '').replace(/\s+/g, ' ').slice(0, 160) }));
}
export function folderList(board: BoardService) {
  return board.state.boards.filter(folder => !folder.routines).map(folder => {
    const cards = board.state.cards.filter(card => card.kind === 'session' && card.board === folder.id);
    const archived = cards.filter(card => !!card.closedAt).length;
    return { id: folder.id, name: folder.name, mode: board.state.lists?.folders[folder.id]?.mode || 'priority', counts: { active: cards.length - archived, archived, total: cards.length } };
  });
}
export async function forgeFolderRequest(board: BoardService, action: string, args: Record<string, unknown>) {
  if (action === 'list') return { ok: true, data: folderList(board) };
  if (action !== 'mode') throw new Error('unknown folder action');
  const ref = args.folder;
  if (typeof ref !== 'string' || !ref.trim()) throw new Error('folder required');
  const matches = board.state.boards.filter(folder => !folder.routines && [fold(folder.id), fold(folder.name)].includes(fold(ref)));
  if (matches.length !== 1) throw new Error(matches.length ? 'ambiguous folder' : 'folder not found');
  await board.setListMode(matches[0].id, args.mode);
  return { ok: true, data: folderList(board).find(folder => folder.id === matches[0].id) };
}
export function threadShow(board: BoardService, card: Card) {
  return { ...(card.sessionConflict ? { sessionConflict: card.sessionConflict } : {}), id: card.id, host: card.host || 'local', name: label(card), nameSource: card.nameSource, activity: card.activity, state: threadState(board, card), folder: board.state.boards.find(item => item.id === card.board)?.name || card.board, agent: card.agent, model: card.model, effort: card.effort ?? null, transport: card.transport || 'terminal', work: card.work, questions: card.questions.filter(q => !q.old), lastSaid: card.lastSaid, links: card.links, delivery: card.delivery, segments: card.segments || [], automation: Object.values(board.store.automations).find(item => item.session === card.session)?.id || null, asleep: card.asleep, canWake: card.canWake, pinned: card.pinned };
}
export async function forgeThreadRequest(board: BoardService, action: string, args: Record<string, unknown>, own?: string, sender?: Card, forwarded?: { id: string; label: string }) {
  if (action === 'list' && args.deleted === true) return { ok: true, data: await board.deletedCards() };
  if (action === 'restore') {
    if (typeof args.ref !== 'string' || !args.ref.trim()) throw new Error('thread reference required');
    const ref = fold(args.ref);
    const matches = (await board.deletedCards()).flatMap(item => candidate(item, ref) || []).sort((a, b) => b.score - a.score);
    if (!matches.length) {
      const current = board.card(args.ref);
      if (current?.kind === 'session') return { ok: true, data: threadShow(board, current) };
      throw new ThreadReferenceError(4, []);
    }
    if (matches.length > 1 && matches[0].score === matches[1].score) throw new ThreadReferenceError(3, matches.slice(0, 10));
    return { ok: true, data: threadShow(board, await board.restoreCard(matches[0].id)) };
  }
  if (action === 'list') return { ok: true, data: threadList(board, args.folder, args.state) };
  if (action === 'find') { const matches = findThreads(board, String(args.ref || '')); if (!matches.length) throw new ThreadReferenceError(4, []); if (matches.length > 1 && (matches[0].score - matches[1].score < 100 || matches[0].score - matches[1].score === 100 && matches[1].score >= 850)) throw new ThreadReferenceError(3, matches.slice(0, 10)); return { ok: true, data: matches.slice(0, 10) }; }
  if (action === 'new') {
    const message = args.text;
    if (typeof message !== 'string' || !message.trim()) throw new Error('first message required');
    const preferred = typeof args.name === 'string' && args.name.trim() ? args.name : message.slice(0, 40);
    const base = `${boardNamePrefix(homeBoard(board.config))}${normalizeSessionName(preferred).slice(0, 38) || 'thread'}`;
    let id = board.availableName(base); for (let n = 2; board.card(id) || board.state.others.some(item => item.session === id); n++) id = board.availableName(`${base}-${n}`);
    const { agent, model, folder: expectedFolder } = board.newSessionDefaults(id, args);
    if (args.folder !== undefined && ![fold(expectedFolder.id), fold(expectedFolder.name)].includes(fold(args.folder))) throw new Error('folder cannot be selected for this session name');
    // Claude and Codex CLI threads use Texto en vivo unless a transport is given.
    const transport = args.transport ?? (agent === 'claude' || agent === 'codex' ? 'protocol' : undefined);
    const host = args.host === undefined ? board.store.lastHost === 'local' || board.config.hosts?.some(item => item.id === board.store.lastHost) ? board.store.lastHost : 'local' : String(args.host);
    if (host !== 'local') {
      if (!board.hosts) throw new Error('host registry unavailable');
      let card = await board.hosts.call(host, 'POST', '/api/sessions', { name: id, task: message, agent, model, account: 'auto', transport });
      if (typeof args.name === 'string' && args.name.trim()) card = await board.hosts.call(host, 'PATCH', `/api/cards/${card.id}`, { name: args.name });
      board.store.lastHost = host; await board.store.save();
      board.setRemoteCards(host, [...(board.remoteCards.get(host) || []).filter(item => item.id !== id), card as Card]);
      return { ok: true, data: threadShow(board, { ...(card as Card), host }) };
    }
    let card = await createSession(board, { name: id, task: message, agent, model, account: 'auto', transport }, undefined, sender?.id);
    board.store.lastHost = 'local'; await board.store.save();
    if (typeof args.name === 'string' && args.name.trim()) card = await board.patch(card.id, { name: args.name });
    return { ok: true, data: threadShow(board, card) };
  }
  const card = resolveThread(board, args.ref, own);
  const expected = card.kind === 'session' && card.sessionId && card.sessionCreated ? { sessionId: card.sessionId, sessionCreated: card.sessionCreated } : undefined;
  if (action === 'show') return { ok: true, data: threadShow(board, card) };
  if (action === 'read') {
    const last = args.full === true ? undefined : args.last === undefined ? 20 : Number(args.last);
    const maxBytes = args.maxBytes === undefined ? args.full === true ? 2 * 1024 * 1024 : 60 * 1024 : Number(args.maxBytes);
    let since: string | undefined;
    if (args.since !== undefined) {
      if (typeof args.since !== 'string') throw new Error('invalid since');
      const relative = /^(\d+)(h|d)$/.exec(args.since);
      since = relative ? new Date(board.now().getTime() - Number(relative[1]) * (relative[2] === 'h' ? 3600000 : 86400000)).toISOString() : args.since;
    }
    const read = card.host && card.host !== 'local' && board.hosts ? await board.hosts.call(card.host, 'POST', `/api/host/thread-read/${card.id}`, { maxBytes, last, since }) as Awaited<ReturnType<typeof conversationRead>> : await conversationRead(board, card.id, maxBytes, { last, since });
    return { ok: true, data: { id: card.id, ...read, ...(read.truncated ? { notice: 'Truncated. Use --full for older turns, raise --max-bytes, or narrow --since.' } : {}) } };
  }
  if (action === 'send' || action === 'status') {
    const key = action === 'send' && args.key === undefined ? randomUUID() : args.key;
    if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{8,100}$/.test(key)) throw new Error('invalid key');
    const source = sender ? { id: sender.id, label: label(sender) } : forwarded;
    if (card.host && card.host !== 'local') {
      if (!board.hosts) throw new Error('host registry unavailable');
      return board.hosts.call(card.host, 'POST', '/api/host/thread-action', { action, args: { ...args, ref: card.id, key }, source });
    }
    const id = card.id, scoped = 'thread:' + sendDigest(source?.id, key);
    if (action === 'send') {
      if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('message required');
      const from = source ? `${source.label} (${source.id})` : 'outside Forge';
      try { await board.sendThreadMessage(id, `[de ${from}] ${args.text}`, scoped); }
      catch (error) {
        if (!(error instanceof Error) || error.message === 'key reused') throw error;
        return { ok: true, data: { id, key, state: 'failed', reason: redact(error.message) } };
      }
    }
    return { ok: true, data: { id, key, ...await threadSendStatus(board, id, scoped) } };
  }
  if (action === 'move') {
    if (args.host !== undefined) {
      if (typeof args.host !== 'string' || !board.hosts) throw new Error('invalid host');
      return { ok: true, data: await board.hosts.move(card.id, args.host) };
    }
    if (card.host && card.host !== 'local' && board.hosts) return await board.hosts.call(card.host, 'POST', '/api/host/thread-action', { action, args: { ...args, ref: card.id } });
    const anchor = (value: unknown) => value === undefined ? undefined : resolveThread(board, value).id;
    if (args.top !== true && args.bottom !== true && args.before === undefined && args.after === undefined) throw new Error('move needs --before, --after, --top or --bottom');
    return { ok: true, data: threadShow(board, await board.placeInList(card.id, { before: anchor(args.before), after: anchor(args.after), position: args.top === true ? 'top' : args.bottom === true ? 'bottom' : undefined })) };
  }
  if (card.host && card.host !== 'local' && board.hosts) return await board.hosts.call(card.host, 'POST', '/api/host/thread-action', { action, args: { ...args, ref: card.id } });
  if (action === 'rename') { const renamed = await board.patch(card.id, { name: args.name }); return { ok: true, data: threadShow(board, renamed), card: renamed }; }
  if (action === 'pin') return { ok: true, data: threadShow(board, await board.patch(card.id, { pinned: args.off !== true })) };
  if (action === 'archive') return { ok: true, data: threadShow(board, await board.move(card.id, 'archived', null, expected)) };
  if (action === 'reopen') return { ok: true, data: threadShow(board, await board.reopenCard(card.id)) };
  if (action === 'delete') { if (args.yes !== true) throw new Error('delete needs --yes'); await board.deleteCard(card.id, false, expected); return { ok: true, data: { deletedId: card.id } }; }
  if (action === 'switch') return { ok: true, data: threadShow(board, await board.switchHarness(card.id, args.agent, args.model, args.transport)) };
  if (action === 'wake') { if (card.agentState === 'gone' || await board.protocolAccountLost(card.id) || card.transport !== 'protocol' && !board.pane(card.id)) await board.wakeReady(card.id, 'forge thread wake'); return { ok: true, data: threadShow(board, board.card(card.id)!) }; }
  if (action === 'note') return { ok: true, data: threadShow(board, await board.patch(card.id, { ...(args.work !== undefined ? { work: args.work } : {}), ...(args.touches !== undefined ? { touches: String(args.touches).split(',').map(x => x.trim()).filter(Boolean) } : {}) })) };
  if (action === 'done') return { ok: true, data: threadShow(board, await board.deliver(card.id, args.reason, args.result)) };
  throw new Error('unknown thread action');
}
export async function forgeAccountRequest(board: BoardService) { return { ok: true, data: await new AccountsReader(board.config).read() }; }
