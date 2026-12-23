import { chmod, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { BoardService } from '../cards.js';
import type { Card, HarnessSegment, StoredCard } from '../types.js';
import { pickHome } from '../agents.js';
import { conversationText } from '../conversation.js';
import { protocolDir, protocolRequest, protocolStatus, startProtocol, waitProtocolStopped } from './client.js';
import { socketPath } from '../config.js';
import { exactSessionTarget, paneText, tmux } from '../tmux.js';
import { waitForSessionReady } from '../sessions.js';
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const privateWrite = async (path: string, value: string) => { await writeFile(path, value, { mode: 0o600 }); await chmod(path, 0o600); };
const unavailable = /login expired|failed to authenticate|not logged in|you.ve hit your (?:weekly|monthly(?: spend)?|usage) limit|usage limit reached/i;
async function verifyProtocolHandoff(board: BoardService, id: string) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const status = await protocolStatus(board.store, id);
    if (!status || status.state === 'gone') throw new Error('handoff: target exited');
    if (status.lastSaid) {
      if (unavailable.test(status.lastSaid)) throw new Error('handoff: target unavailable');
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('handoff: target did not answer');
}
export const handoffContinuation = (interrupted: boolean) => interrupted
  ? 'Continue the interrupted owner request and unfinished steps. Review live background jobs before restarting them.'
  : 'The previous turn is complete. Keep this history as context, acknowledge it briefly, and wait for the next owner message. Do not restart completed work.';
export const handoffPrompt = (agent: string, path: string, interrupted: boolean) =>
  `[FORGE_HARNESS_HANDOFF] The previous agent was ${agent}. Read ${path} fully as the conversation so far. ${handoffContinuation(interrupted)}`;
export async function verifyTerminalHandoff(board: BoardService, id: string) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const pane = board.pane(id);
    if (!pane || pane.dead) throw new Error('handoff: target exited');
    const text = await paneText(board.config, pane.id);
    if (unavailable.test(text.split('\n').slice(-25).join('\n'))) throw new Error('handoff: target unavailable');
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

export async function handoffFile(board: BoardService, card: Card, context = '', interrupted = false) {
  const root = join(dirname(board.store.path), 'handoffs'); await mkdir(root, { recursive: true, mode: 0o700 });
  const prefix = `${card.id.replace(/[^A-Za-z0-9_-]/g, '_')}-`;
  const existing = (await readdir(root)).flatMap(name => { const match = name.startsWith(prefix) ? /-(\d+)\.md$/.exec(name) : null; return match ? [Number(match[1])] : []; }).sort((a, b) => a - b);
  const path = join(root, `${prefix}${(existing.at(-1) || 0) + 1}.md`);
  await writeFile(path, `${await conversationText(board, card.id, board.config.harness?.handoffBytes ?? 204800)}\n\n${context}\n${handoffContinuation(interrupted)}\n`, { flag: 'wx', mode: 0o600 });
  for (const number of existing.slice(0, Math.max(0, existing.length - 4))) await unlink(join(root, `${prefix}${number}.md`));
  return path;
}

export async function switchProtocolToProtocol(board: BoardService, card: Card, targetKind: string, model: string, context = '', queued: { text: string; files?: string[] }[] = [], interrupted = false) {
  if (card.transport !== 'protocol') throw new Error('conversation unavailable');
  const target = board.config.agents[targetKind], old = board.store.cards[card.id] as StoredCard;
  if (!target || !['claude', 'codex'].includes(targetKind) || !old.resumeId || !old.resumeHome) throw new Error('conversation unavailable');
  const home = await pickHome(board.config, targetKind); if (!home) throw new Error('no account home');
  const handoff = await handoffFile(board, card, context, interrupted);
  const dir = protocolDir(board.store, card.id), priorState = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
  const priorLaunch = JSON.parse(await readFile(join(dir, 'launch.json'), 'utf8'));
  if (!priorState.stopped) { await protocolRequest(board.store, card.id, { cmd: 'stop' }); await waitProtocolStopped(board.store, card.id); }
  const segment: HarnessSegment = { agent: card.agent!, home: old.resumeHome, id: old.resumeId, startedAt: old.segments?.at(-1)?.endedAt || old.createdAt || new Date().toISOString(), endedAt: new Date().toISOString(), interrupted, ...(card.model ? { model: card.model } : {}) };
  try {
    await privateWrite(join(dir, 'state.json'), JSON.stringify({ ...priorState, nativeId: undefined, nativePath: undefined, state: 'idle', model, lastSaid: '', partials: {}, stopped: true }));
    const status = await startProtocol(board.store, card.id, { kind: targetKind as 'claude' | 'codex', cwd: old.resumeCwd || priorLaunch.cwd, home, homeEnv: target.homeEnv, model, permissionMode: old.permissionMode, command: target.protocolCommand || target.process, agentSocket: socketPath(board.config) });
    await board.store.set({ ...old, agent: targetKind, model, account: basename(home), resumeId: status.nativeId, resumeHome: home, segments: [...(old.segments || []), segment], sleptAt: undefined });
    await board.refresh();
    await protocolRequest(board.store, card.id, { cmd: 'send', text: handoffPrompt(card.agent!, handoff, interrupted) });
    await verifyProtocolHandoff(board, card.id);
    for (const message of queued) await protocolRequest(board.store, card.id, { cmd: 'send', ...message });
    await board.refresh(); return board.card(card.id)!;
  } catch (error) {
    await protocolRequest(board.store, card.id, { cmd: 'stop' }).catch(() => {});
    await privateWrite(join(dir, 'state.json'), JSON.stringify({ ...priorState, stopped: true }));
    await privateWrite(join(dir, 'launch.json'), JSON.stringify(priorLaunch));
    await board.store.set(old);
    await startProtocol(board.store, card.id, priorLaunch).catch(() => {});
    await board.refresh(); throw error;
  }
}

export async function switchProtocolToTerminal(board: BoardService, card: Card, targetKind: string, model: string, context = '', queued: { text: string; files?: string[] }[] = [], interrupted = false) {
  if (card.transport !== 'protocol') throw new Error('conversation unavailable');
  const target = board.config.agents[targetKind], old = board.store.cards[card.id] as StoredCard;
  if (!target || !old.resumeId || !old.resumeHome) throw new Error('conversation unavailable');
  const home = await pickHome(board.config, targetKind); if (!home) throw new Error('no account home');
  const handoff = await handoffFile(board, card, context, interrupted), dir = protocolDir(board.store, card.id);
  const priorState = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
  const priorLaunch = JSON.parse(await readFile(join(dir, 'launch.json'), 'utf8'));
  const segment: HarnessSegment = { agent: card.agent!, home: old.resumeHome, id: old.resumeId, startedAt: old.segments?.at(-1)?.endedAt || old.createdAt || new Date().toISOString(), endedAt: new Date().toISOString(), interrupted, ...(card.model ? { model: card.model } : {}) };
  if (!priorState.stopped) { await protocolRequest(board.store, card.id, { cmd: 'stop' }); await waitProtocolStopped(board.store, card.id); }
  const cwd = old.resumeCwd || priorLaunch.cwd;
  let created = '';
  try {
    await board.store.set({ ...old, transport: 'terminal', agent: targetKind, model, account: basename(home), resumeId: undefined, resumeHome: home, sessionId: undefined, sessionCreated: undefined, segments: [...(old.segments || []), segment], sleptAt: undefined });
    const mode = targetKind === 'claude' && old.permissionMode ? ` --permission-mode ${quote(old.permissionMode)}` : targetKind === 'codex' && old.permissionMode ? ` -a ${old.permissionMode === 'bypassPermissions' ? 'never' : 'on-request'} -s ${old.permissionMode === 'plan' ? 'read-only' : 'danger-full-access'}` : '';
    const bypass = targetKind === 'claude' && old.permissionMode === 'bypassPermissions' ? ' CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1' : '';
    const command = `exec env ${target.homeEnv}=${quote(home)}${bypass} ${target.launch.replaceAll('{model}', quote(model))}${mode}`;
    created = (await tmux(board.config, ['new-session', '-d', '-P', '-F', '#{session_id}', '-s', card.id, '-c', cwd, command])).trim();
    await tmux(board.config, ['set-option', '-t', exactSessionTarget(card.id), '@forja_created', '1']);
    await waitForSessionReady(board, card.id, targetKind, card.id);
    await board.sendMessageToPane(card.id, handoffPrompt(card.agent!, handoff, interrupted), 0, false, false);
    await verifyTerminalHandoff(board, card.id);
    for (const message of queued) await board.sendMessageToPane(card.id, [message.text, ...(message.files || []).map(file => `Attached file: ${file}`)].join('\n'), 0, true, false);
    await board.refresh(); return board.card(card.id)!;
  } catch (error) {
    if (created && error instanceof Error && error.message === 'delivery uncertain') throw error;
    if (created) await tmux(board.config, ['kill-session', '-t', created]).catch(() => {});
    await board.store.set(old);
    await startProtocol(board.store, card.id, priorLaunch).catch(() => {});
    await board.refresh(); throw error;
  }
}

export async function switchTerminalToProtocol(board: BoardService, card: Card, targetKind: string, model: string, stopTerminal: () => Promise<void>, context = '', queued: string[] = [], interrupted = false, replayedUserIds: string[] = []) {
  const pane = board.pane(card.id), old = board.store.cards[card.id] as StoredCard;
  const sessionName = card.session || card.id;
  if (!sessionName || (!pane && card.agentState !== 'gone') || (pane && !card.sessionId)) throw new Error('no pane');
  if (pane) {
    const marker = (await tmux(board.config, ['show-options', '-v', '-t', exactSessionTarget(sessionName), '@forja_created']).catch(() => '')).trim();
    if (marker !== '1') throw new Error('session not created by Forge');
  }
  const source = board.conversationSource(card.id), oldId = source?.id || old.resumeId, oldHome = source?.home || old.resumeHome;
  if (!oldId || !oldHome || !card.agent) throw new Error('conversation unavailable');
  const target = board.config.agents[targetKind], home = await pickHome(board.config, targetKind);
  if (!target || !home) throw new Error('no account home');
  const handoff = await handoffFile(board, card, context, interrupted);
  const segment: HarnessSegment = { agent: card.agent, home: oldHome, id: oldId, startedAt: old.segments?.at(-1)?.endedAt || old.createdAt || new Date(Number(card.sessionCreated || 0) * 1000).toISOString(), endedAt: new Date().toISOString(), interrupted, ...(card.model ? { model: card.model } : {}), ...(replayedUserIds.length ? { replayedUserIds } : {}) };
  const cwd = pane?.path || old.resumeCwd || target.defaultHome || process.cwd();
  let stopped = !pane;
  try {
    if (pane) {
      await stopTerminal(); stopped = true;
      await tmux(board.config, ['kill-session', '-t', card.sessionId!]);
    }
    await board.store.set({ ...old, transport: 'protocol', session: card.id, sessionId: undefined, sessionCreated: undefined, agent: targetKind, model, account: basename(home), resumeId: undefined, resumeHome: home, resumeCwd: cwd, segments: [...(old.segments || []), segment], sleptAt: undefined });
    const dir = protocolDir(board.store, card.id);
    const previousState = await readFile(join(dir, 'state.json'), 'utf8').then(JSON.parse, () => null);
    if (previousState) await privateWrite(join(dir, 'state.json'), JSON.stringify({ ...previousState, nativeId: undefined, nativePath: undefined, state: 'idle', model, lastSaid: '', partials: {}, stopped: true }));
    const status = await startProtocol(board.store, card.id, { kind: targetKind as 'claude' | 'codex', cwd, home, homeEnv: target.homeEnv, model, permissionMode: old.permissionMode, command: target.protocolCommand || target.process, agentSocket: socketPath(board.config) });
    board.store.cards[card.id].resumeId = status.nativeId; await board.store.save();
    await board.refresh();
    await protocolRequest(board.store, card.id, { cmd: 'send', text: handoffPrompt(card.agent!, handoff, interrupted) });
    await verifyProtocolHandoff(board, card.id);
    for (const text of queued) await protocolRequest(board.store, card.id, { cmd: 'send', text });
    await board.refresh(); return board.card(card.id)!;
  } catch (error) {
    if (!stopped) throw error;
    await protocolRequest(board.store, card.id, { cmd: 'stop' }).catch(() => {});
    await board.store.set(old);
    const previous = board.config.agents[card.agent];
    const command = previous.resume?.replaceAll('{id}', quote(oldId)).replaceAll('{model}', quote(card.model || previous.models[0]));
    if (command && pane) {
      await tmux(board.config, ['new-session', '-d', '-s', card.id, '-c', cwd, `exec env ${previous.homeEnv}=${quote(oldHome)} ${command}`]);
      await tmux(board.config, ['set-option', '-t', exactSessionTarget(card.id), '@forja_created', '1']);
      await waitForSessionReady(board, card.id, card.agent, card.id);
      for (const text of queued) await board.sendMessageToPane(card.id, text, 0, true, false);
    }
    await board.refresh(); throw error;
  }
}
