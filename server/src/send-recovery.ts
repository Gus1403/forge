import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { BoardService } from './cards.js';
import { conversationFiles, sessionId } from './links.js';
import { codexRollout } from './rollouts.js';
import { protocolDir, protocolRequest } from './protocol/client.js';
import { guardedEnter, paneScreen, type Pane } from './tmux.js';
import { confirmedSubmission } from './conversation-parity.js';
import { parseClaudeScreen } from './claude-screen.js';
import { parseCodexScreen } from './codex-screen.js';

export type Attempt =
  | { transport: 'protocol'; token: string; worker?: string; nativeId: string; seq: number; files: string[] }
  | { transport: 'terminal'; pane: string; pid: number; session: string; created: string; kind?: string; home?: string; nativeId?: string; composed: string };
const uncertain = () => new Error('delivery uncertain');

export async function terminalAttempt(board: BoardService, id: string, pane: Pane, composed: string): Promise<Attempt> {
  const source = board.conversationSource(id), kind = board.card(id)?.agent || undefined;
  const nativeId = source && (kind === 'codex' ? (await codexRollout(source.home, source.pid, source.id))?.id :
    kind === 'claude' && source.pid ? await sessionId(board.config, source.home, source.pid) : source.id);
  return { transport: 'terminal', pane: pane.id, pid: source?.pid || pane.pid, session: pane.sessionId,
    created: pane.sessionCreated, kind, home: source?.home, nativeId: nativeId || source?.id, composed };
}

async function* records(path: string) {
  const file = await open(path, 'r');
  try {
    for await (const line of file.readLines()) {
      try { yield JSON.parse(line); } catch { /* Partial final line */ }
    }
  } finally { await file.close(); }
}

function userText(row: any, kind: string) {
  if (row.isSidechain || row.isMeta) return;
  if (kind === 'codex') {
    if (row.type === 'event_msg' && row.payload?.type === 'user_message') return row.payload.message;
    if (row.type !== 'response_item' || row.payload?.role !== 'user') return;
    return row.payload.content?.filter((part: any) => part.type === 'input_text').map((part: any) => part.text).join('\n');
  }
  if (row.type === 'queue-operation' && row.operation === 'enqueue') return row.content;
  if (row.type !== 'user') return;
  const content = row.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.every(part => part.type === 'text')) return content.map(part => part.text).join('\n');
}

// Only an exact draft in the same live box authorizes another Enter.
// The normal delivery matcher also accepts suffixes and folded paste tokens.
export async function recoverSend(board: BoardService, id: string, text: string, attempt: Attempt, at: number) {
  if (attempt.transport === 'protocol') {
    for (const name of ['events.jsonl.1', 'events.jsonl']) {
      try {
        for await (const row of records(join(protocolDir(board.store, id), name))) {
          if (row.type !== 'user' && row.type !== 'queued' || !(Date.parse(row.at) >= at)) continue;
          if (row.deliveryId === attempt.token || !attempt.worker && !row.deliveryId && row.seq > attempt.seq &&
              board.card(id)?.sessionId === attempt.nativeId && row.text === text && JSON.stringify(row.files || []) === JSON.stringify(attempt.files)) {
            return { queued: row.type === 'queued' };
          }
        }
      } catch { /* Missing or rotating journal. Ask the original worker. */ }
    }
    if (!attempt.worker || board.card(id)?.transport !== 'protocol') throw uncertain();
    const proof = await protocolRequest(board.store, id, { cmd: 'delivery', worker: attempt.worker, deliveryId: attempt.token }, 1200);
    if (proof?.worker === attempt.worker && proof.nativeId === attempt.nativeId) {
      if (typeof proof.queued === 'boolean') return { queued: proof.queued };
      if (proof.refused === true) return null;
    }
    throw uncertain();
  }
  const { home, nativeId, kind, composed } = attempt;
  if (home && nativeId && (kind === 'claude' || kind === 'codex')) {
    const files = kind === 'claude' ? await conversationFiles(board.config, home, undefined, nativeId) : [await codexRollout(home, undefined, nativeId)];
    for (const file of files) if (file) for await (const row of records(file.path)) {
      if (Date.parse(row.timestamp) >= at && userText(row, kind) === composed) return { ok: true };
    }
  }
  if (kind !== 'claude' && kind !== 'codex' || !composed) throw uncertain();
  await guardedEnter(board.config, attempt.pane, {
    before: async () => {
      const pane = board.pane(id);
      if (!pane || pane.id !== attempt.pane || pane.sessionId !== attempt.session || pane.sessionCreated !== attempt.created ||
          board.card(id)?.agent !== kind || board.conversationSource(id)?.pid !== attempt.pid) throw uncertain();
      await board.assertLiveTerminal(id);
      const current = await terminalAttempt(board, id, pane, composed);
      if (current.transport !== 'terminal' || current.pid !== attempt.pid || current.home !== home || current.nativeId !== nativeId) throw uncertain();
      const screen = (kind === 'claude' ? parseClaudeScreen : parseCodexScreen)(await paneScreen(board.config, pane.id));
      if (!['composer', 'running'].includes(screen.screen.kind) || screen.draft !== composed) throw uncertain();
    },
    submitted: () => confirmedSubmission(board.config, attempt.pane, composed, kind),
  });
  await board.assertLiveTerminal(id);
  return { ok: true };
}

export const protocolAttempt = (nativeId: string, files: string[], status?: { worker?: string; seq: number } | null) =>
  ({ transport: 'protocol' as const, nativeId, files, token: randomUUID(), worker: status?.worker, seq: status?.seq ?? 0 });
