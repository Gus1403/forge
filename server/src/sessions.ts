import { ownerLabel } from './addons.js';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BoardService } from './cards.js';
import type { Card } from './types.js';
import { noteBrief } from './cards.js';
import { accountLabel, pickHome } from './agents.js';
import { expand, homes, normalizeSessionName } from './config.js';
import { exactSessionTarget, paneScreen, paneText, panes, send, tmux } from './tmux.js';
import { deliveryFor, parseClaudeScreen } from './conversation-parity.js';
import { ownerMoveKey } from './claude-screen.js';
import { conversationRead } from './conversation.js';
import { socketPath } from './config.js';
import { startProtocol, protocolRequest, waitProtocolStopped } from './protocol/client.js';
const execFileAsync = promisify(execFile);
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export async function options(board: BoardService) {
  // `transports`: what POST /api/sessions accepts (docs/ref-api.md "Protocol sessions"); the web offers Texto en vivo by it
  return { agents: await Promise.all(Object.entries(board.config.agents).map(async ([id, agent]) => ({ id, label: agent.label, models: agent.models, accounts: (await homes(agent.homesGlob)).map(path => ({ id: basename(path), label: accountLabel(path)! })) }))), transports: ['terminal', 'protocol'] };
}
// When each pane last got a key for the account choice: whoever watches it, one key per look.
const accountKeys = new Map<string, number>();
/** Presses the next key that walks Claude's account choice toward copying the thread; false on any other screen. */
async function answerAccountChoice(config: BoardService['config'], paneId: string, screen: string): Promise<boolean> {
  const key = ownerMoveKey(screen);
  if (!key) return false;
  if (Date.now() - (accountKeys.get(paneId) || 0) >= 700) {
    accountKeys.set(paneId, Date.now());
    setTimeout(() => accountKeys.delete(paneId), 1000).unref();
    await tmux(config, ['send-keys', '-t', paneId, key]);
  }
  return true;
}
/** Takes a resumed Claude past its account choice, where "Exit" comes selected and the next Enter would close the
 * thread. It answers nothing else, and returns once the composer stays, the pane is gone or the time is up. */
export async function passAccountChoice(config: BoardService['config'], paneId: string, timeout = 60000) {
  const deadline = Date.now() + timeout;
  let composerSince = 0;
  while (Date.now() < deadline) {
    const screen = await paneText(config, paneId).catch(() => null);
    if (screen === null) return;
    if (await answerAccountChoice(config, paneId, screen) || parseClaudeScreen(screen).screen.kind !== 'composer') composerSince = 0;
    else if (Date.now() - (composerSince ||= Date.now()) >= 1500) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}
export async function waitForSessionReady(board: BoardService, cardId: string, kind: string, sessionName = cardId, createdPaneId?: string) {
  const agent = board.config.agents[kind];
  const deadline = Date.now() + 30000;
  let card; let lastOutput = ''; let quietSince = 0; let trustAttempts = 0; let lastTrustAt = 0; let readySince = 0; let blocked = '';
  let lastRefresh = 0;
  const readyPattern = agent.readyPattern ? new RegExp(agent.readyPattern) : null;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200));
    // A wake already adopted its pane. A full inventory pass can take seconds under load and must not sit in this
    // 200 ms readiness loop. New sessions still need their first binding pass.
    if (!createdPaneId && (!board.pane(cardId) || board.card(cardId)?.agent !== kind || board.card(cardId)?.agentState === 'gone') && Date.now() - lastRefresh >= 1000) {
      lastRefresh = Date.now(); await board.refresh();
    }
    card = board.card(cardId);
    // The pane we just created is authoritative while the board's process inventory catches up. In particular,
    // macOS `ps` can take longer than this readiness deadline under load, even while Claude has a composer.
    const pane = createdPaneId
      ? (board.pane(cardId)?.id === createdPaneId ? board.pane(cardId) : (await panes(board.config)).find(item => item.id === createdPaneId && item.session === sessionName && !item.dead))
      : board.pane(cardId) || (await panes(board.config)).find(item => item.session === sessionName && !item.dead);
    if (!pane) {
      const alive = await tmux(board.config, ['has-session', '-t', exactSessionTarget(sessionName)]).then(() => true, () => false);
      if (!alive) throw new Error('agent did not start');
      continue;
    }
    if (!card || card.agent !== kind || !createdPaneId && card.agentState === 'gone') continue;
    const output = await paneText(board.config, pane.id);
    if (!quietSince || output !== lastOutput) { lastOutput = output; quietSince = Date.now(); }
    const tail = output.split('\n').filter(line => line.trim()).slice(-12).join('\n');
    if (/trust (?:this |the )?(?:folder|directory)|trust the (?:files|contents)/i.test(tail)) {
      blocked = 'folder trust prompt';
      readySince = 0;
      if (trustAttempts < 3 && Date.now() - lastTrustAt >= 1500) {
        trustAttempts++; lastTrustAt = Date.now();
        // Claude 2.1.325 defaults to "No, exit" on its folder trust prompt.
        if (/❯\s*No, exit[\s\S]*Yes, I trust this folder/i.test(tail)) await tmux(board.config, ['send-keys', '-t', pane.id, 'Down']);
        await tmux(board.config, ['send-keys', '-t', pane.id, 'Enter']);
      }
      continue;
    }
    if (agent.process !== kind && readyPattern?.test(output)) return card;
    if (kind === 'claude') {
      // Resuming an old, large conversation asks how to resume it. Accept only its recommended first choice,
      // already selected: a summary. Any other selection is left for the owner.
      // Claude 2.1.337 writes "Enter to confirm"; later versions write it in lower case.
      if (/Resume from summary/i.test(tail) && /enter to confirm/i.test(tail)) {
        blocked = 'resume choice'; readySince = 0;
        if (/❯\s*1\.\s*Resume from summary/i.test(tail) && trustAttempts < 3 && Date.now() - lastTrustAt >= 1500) {
          trustAttempts++; lastTrustAt = Date.now();
          await tmux(board.config, ['send-keys', '-t', pane.id, 'Enter']);
        }
        continue;
      }
      // A thread resumed under another account's sign-in asks whether to copy it to the signed-in account: copy and
      // continue, one key per look so each move is read back before the next.
      if (await answerAccountChoice(board.config, pane.id, output)) { blocked = 'account choice'; readySince = 0; continue; }
      const parsed = parseClaudeScreen(output);
      if (parsed.screen.kind === 'composer') { readySince ||= Date.now(); if (Date.now() - readySince >= 1500) return card; continue; }
      readySince = 0;
      blocked = firstRunHint(kind, output) || parsed.screen.kind;
    } else if (kind === 'codex') {
      const screen = await paneScreen(board.config, pane.id);
      // Codex can show its folder-trust choice below enough explanation that the title is outside `tail`.
      // The selected first choice is the only one Forge may accept automatically on a newly created session.
      if (/›\s*1\.\s*Trust and continue/i.test(screen) && /enter continue/i.test(screen)) {
        blocked = 'folder trust prompt'; readySince = 0;
        if (trustAttempts < 3 && Date.now() - lastTrustAt >= 1500) {
          trustAttempts++; lastTrustAt = Date.now();
          await tmux(board.config, ['send-keys', '-t', pane.id, 'Enter']);
        }
        continue;
      }
      if (codexPrompt(screen) !== null) { readySince ||= Date.now(); if (Date.now() - readySince >= 1500) return card; continue; }
      readySince = 0;
      blocked = firstRunHint(kind, screen) || tail.split('\n').at(-1)?.slice(0, 100) || 'composer unavailable';
    } else if (readyPattern ? readyPattern.test(output) : quietSince && Date.now() - quietSince >= 1500) return card;
  }
  throw new Error(`agent startup blocked: ${blocked || 'composer unavailable'}`);
}

/** A CLI that was never set up on this machine shows its first-run or sign-in screen instead of a composer: say so. */
export function firstRunHint(kind: string, screen: string): string | null {
  const text = screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  if (kind === 'claude' && /Choose the text style|Select login method|Let's get started|Paste code here|Please run \/login|Missing API key/i.test(text)) return 'not logged in';
  if (kind === 'codex' && /Sign in with ChatGPT|Sign in with Device Code|Sign in another way/i.test(text)) return 'not logged in';
  return null;
}

/** The visible Codex composer line, with SGR styling removed. A dim placeholder is empty input. */
export function codexPrompt(screen: string): string | null {
  const lines = screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n');
  const prompt = [...lines].reverse().find(line => /^\s*›(?: |$)/.test(line));
  if (!prompt) return null;
  const value = prompt.replace(/^\s*› ?/, '').trim();
  if (/^\d+\.\s/.test(value)) return null;
  return value === 'Ask Codex to do anything' ? '' : value;
}

async function initialDelivery(board: BoardService, cardId: string, task: string) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    await board.refresh();
    const history = await conversationRead(board, cardId, Math.max(65536, task.length * 2), { last: 3 }).catch(() => null);
    const userTurns = history?.text.match(/^user:/gm)?.length || 0;
    // More than one turn: he already sent another message, so the first arrived too.
    if (userTurns) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('first message not delivered: no prompt or native user event after submit');
}
/** `files`: saved uploads that go with the first message, in order, exactly as a thread's composer sends them (a
 * terminal gets their paths typed before the task, a protocol worker gets them as the send's files). */
export async function createSession(board: BoardService, input: Record<string, unknown>, routineCardId?: string, startedBy?: string, onStarted?: (card: Card) => void, files: string[] = []) {
  const requested = normalizeSessionName(String(input.name || ''));
  const name = routineCardId ? requested : board.availableName(requested), kind = String(input.agent || ''), model = String(input.model || '');
  const sourceNote = input.fromNote === undefined ? null : board.card(String(input.fromNote));
  if (input.fromNote !== undefined && (!sourceNote || sourceNote.kind !== 'note')) throw new Error('invalid source note');
  // A session started from a note receives the whole note unless the owner wrote the task himself.
  const task = String(input.task || '') || (sourceNote ? noteBrief(sourceNote) : '');
  if (!name) throw new Error('invalid name');
  const binding = board.config.routines?.find(routine => routine.session === name);
  if (binding && routineCardId !== `routine-${binding.id}` || routineCardId && !binding) throw new Error('session exists');
  const agent = board.config.agents[kind];
  // the terminal's first message: the files' paths, then the task, in one submission (the thread's /send form)
  const first = files.length ? `${files.join('\n')}${task ? '\n' : ''}${task}` : task;
  if (!agent || !agent.models.includes(model) || !first || first.length > 60000) throw new Error('invalid session options');
  if (board.state.cards.some(card => card.id === name && card.kind !== 'routine') || board.state.others.some(other => other.session === name)) throw new Error('session exists');
  let home: string | undefined;
  const account = String(input.account || 'auto');
  if (account === 'auto') {
    home = await pickHome(board.config, kind);
  } else { const available = await homes(agent.homesGlob); home = available.find(path => basename(path) === account); if (!home) throw new Error('invalid account'); }
  if (!home) throw new Error('no account home');
  const cwd = expand(typeof input.dir === 'string' ? input.dir : board.config.sessionCwd || homedir());
  if (input.transport !== undefined && input.transport !== 'terminal' && input.transport !== 'protocol') throw new Error('invalid transport');
  if (input.permissionMode !== undefined && !['bypassPermissions', 'default', 'plan', 'acceptEdits'].includes(String(input.permissionMode))) throw new Error('invalid permission mode');
  if (input.transport === 'protocol') {
    if (routineCardId || !['claude', 'codex'].includes(kind)) throw new Error('invalid protocol session');
    const boardId = board.config.boards.find(item => item.default)?.id || board.config.boards[0].id;
    board.store.cards[name] = { id: name, kind: 'session', transport: 'protocol', session: name, board: boardId, title: name, agent: kind, model, permissionMode: input.permissionMode as Card['permissionMode'] || 'bypassPermissions', account: basename(home), resumeHome: home, resumeCwd: cwd, updatedAt: board.now().toISOString(), createdAt: board.now().toISOString() };
    await board.store.save();
    try {
      const status = await startProtocol(board.store, name, { kind: kind as 'claude' | 'codex', cwd, home, homeEnv: agent.homeEnv, model, permissionMode: input.permissionMode as 'bypassPermissions' | 'default' | 'plan' | 'acceptEdits' | undefined, command: agent.protocolCommand || agent.process, agentSocket: socketPath(board.config) });
      board.store.cards[name].resumeId = status.nativeId;
      await board.store.save();
      await protocolRequest(board.store, name, { cmd: 'send', text: task, ...(files.length ? { files } : {}) });
      await board.refresh();
      let card = board.card(name)!;
      if (sourceNote) card = await board.patch(name, { work: sourceNote.work, touches: sourceNote.touches, requestedBy: sourceNote.createdBy || sourceNote.requestedBy });
      if (startedBy) card = await board.recordStartedBy(name, startedBy);
      if (sourceNote) { await board.addPending(name, sourceNote, startedBy || sourceNote.createdBy || ownerLabel(board.config)); await board.archiveNote(sourceNote.id, name); }
      return card;
    } catch (error) {
      await protocolRequest(board.store, name, { cmd: 'stop' }).catch(() => {});
      await waitProtocolStopped(board.store, name).catch(() => {});
      await board.removeSessionRecord(name); await board.refresh(); throw error;
    }
  }
  const launch = agent.launch.replaceAll('{model}', quote(model));
  const shell = `exec env ${agent.homeEnv}=${quote(home)} ${launch}`;
  try { await tmux(board.config, ['new-session', '-d', '-s', name, '-c', cwd, shell]); }
  catch (error) { throw new Error(/duplicate session|already exists|session exists/i.test(String(error)) ? 'session exists' : 'agent did not start'); }
  let createdId = '';
  let acknowledged = false;
  try {
    createdId = (await tmux(board.config, ['display-message', '-p', '-t', exactSessionTarget(name), '#{session_id}'])).trim();
    await tmux(board.config, ['set-option', '-t', exactSessionTarget(name), '@forja_created', '1']);
    if (!routineCardId && (onStarted || agent.process === kind)) await board.showStartingSession(name, kind, model, accountLabel(home));
    let card = await waitForSessionReady(board, routineCardId || name, kind, name, !routineCardId ? board.pane(name)?.id : undefined);
    // A concurrent inventory pass may replace the provisional pane binding after readiness. Deliver to the exact
    // tmux session we created, even if that pass has not identified its process yet.
    const deliveryPane = (await panes(board.config)).find(item => item.session === name && item.sessionId === createdId && !item.dead);
    if (!deliveryPane) throw new Error('agent did not start');
    await send(board.config, deliveryPane.id, first, deliveryFor(kind));
    if (onStarted) { onStarted(board.card(name) || card); acknowledged = true; }
    if (agent.process === kind) await initialDelivery(board, routineCardId || name, first);
    if (!routineCardId && board.store.cards[name]) { board.store.cards[name].createdAt ||= board.now().toISOString(); await board.store.save(); }
    if (sourceNote) card = await board.patch(name, { work: sourceNote.work, touches: sourceNote.touches, requestedBy: sourceNote.createdBy || sourceNote.requestedBy });
    if (startedBy) card = await board.recordStartedBy(name, startedBy);
    if (sourceNote) {
      await board.addPending(name, sourceNote, startedBy || sourceNote.createdBy || ownerLabel(board.config));
      await board.archiveNote(sourceNote.id, name);
    }
    return board.card(routineCardId || name)!;
  } catch (error) {
    try {
      const target = exactSessionTarget(name);
      const [id, marker] = await Promise.all([tmux(board.config, ['display-message', '-p', '-t', target, '#{session_id}']), tmux(board.config, ['show-options', '-v', '-t', target, '@forja_created'])]);
      if (createdId && id.trim() === createdId && marker.trim() === '1') await tmux(board.config, ['kill-session', '-t', target]);
    } catch { /* The created session has already ended. */ }
    // A refresh may have seen the pane without writing its first card yet.
    const saved = board.store.cards[name];
    if (!acknowledged && !routineCardId && createdId && (!saved || saved.sessionId === createdId)) {
      await board.removeSessionRecord(name);
    }
    await board.refresh().catch(() => {});
    throw error;
  }
}
/** A browser start answers once the first prompt is typed into the pane (the card shows as soon as the pane exists);
 * checking that the native transcript recorded it continues after the answer and marks the card if it fails. */
export function createSessionPromptly(board: BoardService, input: Record<string, unknown>, files: string[] = []): Promise<Card> {
  if (input.transport === 'protocol' || input.fromNote !== undefined) return createSession(board, input, undefined, undefined, undefined, files);
  return new Promise((resolve, reject) => {
    let acknowledged = false;
    let startedId = '';
    void createSession(board, input, undefined, undefined, card => { acknowledged = true; startedId = card.id; resolve(card); }, files).catch(error => {
      if (!acknowledged) { console.error('session startup failed:', error instanceof Error ? error.message : 'unknown'); reject(error); }
      else { console.error('session start after acknowledgement failed:', error instanceof Error ? error.message : 'unknown'); void board.failStartedSession(startedId, error).catch(() => console.error('session start failure could not be saved')); }
    });
  });
}
