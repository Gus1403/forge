import { redact } from '../../shared/transcript.mjs';
import { uploadHash } from './uploads.js';
import { sendDigest, type SendEntry } from './store.js';
import { randomUUID } from 'node:crypto';
import { imageType } from './protocol/attachments.js';
import { journalText } from './protocol/wire.js';
import { journal } from './protocol/tasks.js';
import type { BoardService } from './cards.js';
import { sessionId } from './links.js';
import { codexRollout } from './rollouts.js';
import { protocolRequest } from './protocol/client.js';
import { guardedEnter, paneScreen, type Pane } from './tmux.js';
import { confirmedSubmission, recordedLine, submissionRows, userText } from './conversation-parity.js';
import { parseClaudeScreen } from './claude-screen.js';
import { parseCodexScreen } from './codex-screen.js';

export type Attempt =
  | { transport: 'external'; nativeId?: never; files?: never }
  | { transport: 'protocol'; text?: string; token: string; worker?: string; nativeId: string; seq: number; files: string[] }
  | { transport: 'terminal'; uploadPaths?: string[]; pane: string; pid: number; session: string; created: string; kind?: string; home?: string; nativeId?: string; composed: string };
const uncertain = () => new Error('delivery uncertain');
export const LIMIT_RETRY_MS = 3 * 60_000;

export async function terminalAttempt(board: BoardService, id: string, pane: Pane, composed: string): Promise<Extract<Attempt, { transport: 'terminal' }>> {
  const source = board.conversationSource(id), kind = board.card(id)?.agent || undefined;
  const nativeId = source && (kind === 'codex' ? (await codexRollout(source.home, source.pid, source.id))?.id :
    kind === 'claude' && source.pid ? await sessionId(board.config, source.home, source.pid) : source.id);
  return { transport: 'terminal', pane: pane.id, pid: source?.pid || pane.pid, session: pane.sessionId,
    created: pane.sessionCreated, kind, home: source?.home, nativeId: nativeId || source?.id, composed };
}

// A terminal has no delivery token. Allocate each matching row once, to
// existing receipts first, then to outstanding attempts in submission order.
function matchingRows(board: BoardService, id: string, attempt: Attempt, at: number, digest: string) {
  const entries = Object.entries(board.store.sendKeys).filter(([key]) => key.startsWith(id + '\0')).map(([, entry]) => entry);
  const own = entries.find(entry => entry.attempt === attempt);
  // Include pre-upgrade reservations even when the last key is queried first.
  // Old text-only receipts lack a session id. Conservatively reserve a match.
  for (const entry of entries) {
    if (entry.evidence) continue;
    const prior = entry.attempt;
    if (prior?.transport === 'terminal') {
      entry.evidence = { at: entry.at, digest: sendDigest(prior.composed), nativeId: prior.nativeId };
    } else if (prior === attempt || !prior && entry.fingerprint === digest && !entry.uploads?.length) {
      entry.evidence = { at: entry.at, digest, nativeId: attempt.nativeId };
    }
  }
  const group = entries.filter(entry => entry.evidence?.digest === digest && entry.evidence.nativeId === attempt.nativeId)
    .sort((a, b) => Number(!!a.attempt) - Number(!!b.attempt) || a.evidence!.at - b.evidence!.at);
  const accept = (row: string, time: number) => {
    if (!own) return true;
    const existing = group.find(entry => entry.evidence!.row === row);
    if (existing) return existing === own;
    const next = group.find(entry => !entry.evidence!.row && entry.evidence!.at <= time);
    if (next) next.evidence!.row = row;
    return next === own;
  };
  return { since: group.reduce((min, entry) => Math.min(min, entry.evidence!.at), at), accept, own };
}

// A path in the transcript is only evidence for the bytes originally uploaded.
async function verifyUploads(attempt: Attempt, entry?: SendEntry) {
  const uploads = entry?.uploads;
  if (!uploads?.length) return;
  if (attempt.transport === 'external') throw uncertain();
  const paths = attempt.transport === 'protocol' ? attempt.files.slice(-uploads.length) : attempt.uploadPaths;
  if (!paths || paths.length !== uploads.length) throw uncertain();
  for (const [i, [, content]] of uploads.entries()) {
    if (!content || await uploadHash(paths[i]) !== JSON.parse(content)[2]) throw uncertain();
  }
}

// This is also the read path. It must never enter or retype a draft.
export async function inspectSend(board: BoardService, id: string, attempt: Attempt, at: number, text?: string) {
  if (attempt.transport === 'external') return;
  if (attempt.transport === 'protocol') {
    const input = attempt.text ?? text;
    const rows = matchingRows(board, id, attempt, at, sendDigest(input, attempt.files));
    let formatted: string | undefined;
    for (const row of await journal(board.store, id)) {
      const time = Date.parse(row.at || '');
      if (row.type !== 'user' && row.type !== 'queued' || !(time >= rows.since)) continue;
      const sameFiles = JSON.stringify(row.files || []) === JSON.stringify(attempt.files);
      if (input !== undefined && row.text !== input) {
        if (row.type !== 'user' || !sameFiles || !attempt.files.length) continue;
        formatted ??= journalText(input, attempt.files, await Promise.all(attempt.files.map(imageType)));
        if (row.text !== formatted) continue;
      }
      const token = row.deliveryId === attempt.token && time >= at && (sameFiles || row.type === 'queued' && !row.files);
      const legacy = !attempt.worker && !row.deliveryId && row.seq > attempt.seq && sameFiles &&
        board.card(id)?.sessionId === attempt.nativeId && row.text === input && rows.accept('seq:' + row.seq, time);
      if (token || legacy) {
        await verifyUploads(attempt, rows.own);
        return { queued: row.type === 'queued' };
      }
    }
    if (!attempt.worker || board.card(id)?.transport !== 'protocol') return;
    // Only an explicit retry can fence an outstanding worker request.
    const cmd = text === undefined ? 'deliveryStatus' : 'delivery';
    const proof = await protocolRequest(board.store, id, { cmd, worker: attempt.worker, deliveryId: attempt.token }, 1200);
    if (proof?.worker === attempt.worker && proof.nativeId === attempt.nativeId) {
      if (typeof proof.queued === 'boolean') return { queued: proof.queued };
      if (proof.refused === true) return null;
    }
    return;
  }
  const { home, nativeId, kind, composed } = attempt;
  if (!home || !nativeId || kind !== 'claude' && kind !== 'codex') return;
  const rows = matchingRows(board, id, attempt, at, sendDigest(composed));
  if (rows.own?.evidence?.row || await recordedLine(board.config, { home, id: nativeId }, kind, composed, rows.since, attempt,
    rows.accept)) {
    await verifyUploads(attempt, rows.own);
    return { ok: true };
  }
}

// Keep the capture last. The pane queue can now press Enter without any intervening I/O.
export async function checkTerminalDraft(board: BoardService, id: string, attempt: Extract<Attempt, { transport: 'terminal' }>, matches = (draft: string, text: string) => draft === text) {
  const { home, nativeId, kind, composed } = attempt;
  if (kind !== 'claude' && kind !== 'codex' || !composed) throw uncertain();
  const pane = board.pane(id);
  if (!pane || pane.id !== attempt.pane || pane.sessionId !== attempt.session || pane.sessionCreated !== attempt.created ||
      board.card(id)?.agent !== kind || board.conversationSource(id)?.pid !== attempt.pid) throw uncertain();
  await board.assertLiveTerminal(id);
  const current = await terminalAttempt(board, id, pane, composed);
  if (current.pid !== attempt.pid || current.home !== home || current.nativeId !== nativeId) throw uncertain();
  const screen = (kind === 'claude' ? parseClaudeScreen : parseCodexScreen)(await paneScreen(board.config, pane.id));
  if (!['composer', 'running'].includes(screen.screen.kind) || !screen.draft || !matches(screen.draft, composed)) throw uncertain();
}

// Only an exact draft in the same live box authorizes another Enter.
export async function recoverSend(board: BoardService, id: string, text: string, attempt: Attempt, at: number) {
  const proof = await inspectSend(board, id, attempt, at, text);
  if (proof !== undefined) return proof;
  if (attempt.transport !== 'terminal') throw uncertain();
  const { home, nativeId, kind, composed } = attempt;
  if (kind !== 'claude' && kind !== 'codex' || !composed) throw uncertain();
  await verifyUploads(attempt, Object.values(board.store.sendKeys).find(entry => entry.attempt === attempt));
  await guardedEnter(board.config, attempt.pane, {
    before: () => checkTerminalDraft(board, id, attempt),
    submitted: at => confirmedSubmission(board.config, attempt.pane, composed, kind, at, false, home ? { home, id: nativeId, pid: nativeId ? undefined : attempt.pid } : null),
  });
  await board.assertLiveTerminal(id);
  return { ok: true };
}

export const protocolAttempt = (nativeId: string, files: string[], status?: { worker?: string; seq: number } | null) =>
  ({ transport: 'protocol' as const, nativeId, files, token: randomUUID(), worker: status?.worker, seq: status?.seq ?? 0 });

// A send receipt proves acceptance only. Never infer completion from an idle
// card or its last reply, which can belong to a different queued turn.
export async function threadSendStatus(board: BoardService, id: string, key: string) {
  const { store } = board;
  const receipt = await store.sendStatus(id, key, (attempt, at) => inspectSend(board, id, attempt, at));
  const failed = (reason: string) => ({ state: 'failed', reason: redact(reason).slice(0, 400) });
  if (receipt.state === 'sending') return { state: 'received' };
  if (receipt.state === 'refused') return failed(store.refusalReason(id, key) || 'send refused');
  if (receipt.state === 'unknown') return failed('unknown or expired key');
  if (receipt.state === 'uncertain') return failed('delivery uncertain');
  if (receipt.held) return failed('message held for review');
  const evidence = store.sentWith(id + '\0' + key)?.evidence;
  if (evidence?.token) {
    const rows = await journal(store, id);
    // A replacement worker continues the same delivery. Only the latest
    // attempt counts, and a new worker never inherits an open turn.
    let exited = false, legacyEnd: typeof rows[number] | undefined;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.type === 'agent-exit' || row.type === 'ready' || row.type === 'reconciled') {
        exited = true;
        legacyEnd = undefined;
      }
      // Pre-upgrade workers tagged the user row only. Match the first
      // following end without crossing a different turn or worker.
      if (row.deliveryId !== evidence.token) {
        if (row.type === 'turn-end') legacyEnd = row.deliveryId ? undefined : row;
        if (row.type === 'user') legacyEnd = undefined;
        continue;
      }
      const end = row.type === 'turn-end' ? row : row.type === 'user' && legacyEnd;
      if (end) {
        if (end.status === 'completed') return { state: 'done' };
        if (end.limited && board.now().getTime() - Date.parse(end.at || '') < LIMIT_RETRY_MS) return { state: 'received' };
        return failed(end.reason || end.status || 'turn failed');
      }
      if (row.type === 'user') return exited ? failed('agent exited before completion') : { state: 'working' };
      if (row.type === 'queued') break;
    }
  } else if (evidence?.home && evidence.nativeId && (evidence.kind === 'claude' || evidence.kind === 'codex')) {
    const { home, nativeId, kind, digest } = evidence;
    // A native transcript has no token. Give identical submissions distinct
    // user rows, ignoring the earlier enqueue and duplicate rollout formats.
    const group = Object.entries(store.sendKeys).filter(([k, e]) => k.startsWith(id + '\0') &&
      e.evidence?.nativeId === nativeId && e.evidence.digest === digest).map(([, e]) => e.evidence!).sort((a, b) => a.at - b.at);
    const rows = await submissionRows(board.config, { home, id: nativeId }, kind, group[0].at) || [];
    let active = false;
    for (const { row } of rows) {
      if (row.isSidechain || row.isMeta || row.type === 'queue-operation') continue;
      const text = userText(row, kind);
      if (typeof text === 'string') {
        if (active && sendDigest(text) !== digest) break;
        if (!active && group.length && Date.parse(row.timestamp) >= group[0].at && sendDigest(text) === digest) {
          active = group.shift() === evidence;
        }
      }
      if (!active) continue;
      if (kind === 'codex' && row.type === 'event_msg') {
        if (row.payload?.type === 'task_complete') return { state: 'done' };
        if (row.payload?.type === 'turn_aborted') return failed('turn aborted');
      }
      if (kind === 'claude' && row.type === 'system' && row.subtype === 'turn_duration') return { state: 'done' };
      if (kind === 'claude' && row.type === 'assistant') {
        if (row.isApiErrorMessage) return failed(row.message?.content?.[0]?.text || row.error || 'agent API error');
        if (row.message?.stop_reason === 'end_turn') return { state: 'done' };
      }
    }
    if (active) return { state: 'working' };
  }
  return { state: 'received' };
}
