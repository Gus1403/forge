import { homedir } from 'node:os';
import { basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BoardService } from './cards.js';
import { noteBrief } from './cards.js';
import { accountLabel } from './agents.js';
import { expand, homes, normalizeSessionName } from './config.js';
import { exactSessionTarget, paneText, send, tmux } from './tmux.js';
const execFileAsync = promisify(execFile);
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export async function options(board: BoardService) {
  return { agents: await Promise.all(Object.entries(board.config.agents).map(async ([id, agent]) => ({ id, label: agent.label, models: agent.models, accounts: (await homes(agent.homesGlob)).map(path => ({ id: basename(path), label: accountLabel(path)! })) }))) };
}
export async function waitForSessionReady(board: BoardService, cardId: string, kind: string, sessionName = cardId) {
  const agent = board.config.agents[kind];
  const deadline = Date.now() + 30000;
  let card; let lastOutput = ''; let quietSince = 0;
  const readyPattern = agent.readyPattern ? new RegExp(agent.readyPattern) : null;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200));
    await board.refresh(); card = board.card(cardId);
    const pane = board.pane(cardId);
    if (!pane) {
      const alive = await tmux(board.config, ['has-session', '-t', exactSessionTarget(sessionName)]).then(() => true, () => false);
      if (!alive) throw new Error('agent did not start');
      continue;
    }
    if (card?.agent !== kind || card.agentState === 'gone') continue;
    const output = await paneText(board.config, pane.id);
    if (!quietSince || output !== lastOutput) { lastOutput = output; quietSince = Date.now(); }
    if (readyPattern ? readyPattern.test(output) : quietSince && Date.now() - quietSince >= 1500) return card;
  }
  throw new Error('agent did not start');
}
export async function createSession(board: BoardService, input: Record<string, unknown>, routineCardId?: string, startedBy?: string) {
  const name = normalizeSessionName(String(input.name || '')), kind = String(input.agent || ''), model = String(input.model || '');
  const sourceNote = input.fromNote === undefined ? null : board.card(String(input.fromNote));
  if (input.fromNote !== undefined && (!sourceNote || sourceNote.kind !== 'note')) throw new Error('invalid source note');
  // A session started from a note receives the whole note unless the owner wrote the task himself.
  const task = String(input.task || '') || (sourceNote ? noteBrief(sourceNote) : '');
  if (!name) throw new Error('invalid name');
  const binding = board.config.routines?.find(routine => routine.session === name);
  if (binding && routineCardId !== `routine-${binding.id}` || routineCardId && !binding) throw new Error('session exists');
  const agent = board.config.agents[kind];
  if (!agent || !agent.models.includes(model) || !task || task.length > 60000) throw new Error('invalid session options');
  if (board.state.cards.some(card => card.id === name && card.kind !== 'routine') || board.state.others.some(other => other.session === name)) throw new Error('session exists');
  let home: string | undefined;
  const account = String(input.account || 'auto');
  if (account === 'auto') {
    const available = await homes(agent.homesGlob);
    if (board.config.hooks?.pickAccount) {
      try {
        const { stdout } = await execFileAsync('/bin/sh', ['-c', 'exec ' + board.config.hooks.pickAccount + ' "$1"', 'forja-pick', kind], { timeout: 10000 });
        if (available.includes(stdout.trim())) home = stdout.trim();
      } catch { /* A missing or unavailable chooser uses the first configured home. */ }
    }
    home ||= available[0];
  } else { const available = await homes(agent.homesGlob); home = available.find(path => basename(path) === account); if (!home) throw new Error('invalid account'); }
  if (!home) throw new Error('no account home');
  const cwd = expand(board.config.sessionCwd || homedir());
  const launch = agent.launch.replaceAll('{model}', quote(model));
  const shell = `exec env ${agent.homeEnv}=${quote(home)} ${launch}`;
  try { await tmux(board.config, ['new-session', '-d', '-s', name, '-c', cwd, shell]); }
  catch (error) { throw new Error(/duplicate session|already exists|session exists/i.test(String(error)) ? 'session exists' : 'agent did not start'); }
  let createdId = '';
  try {
    createdId = (await tmux(board.config, ['display-message', '-p', '-t', exactSessionTarget(name), '#{session_id}'])).trim();
    await tmux(board.config, ['set-option', '-t', exactSessionTarget(name), '@forja_created', '1']);
    let card = await waitForSessionReady(board, routineCardId || name, kind, name);
    await send(board.config, board.pane(routineCardId || name)!.id, task);
    if (sourceNote) card = await board.patch(name, { work: sourceNote.work, touches: sourceNote.touches, requestedBy: sourceNote.createdBy || sourceNote.requestedBy });
    if (startedBy) card = await board.recordStartedBy(name, startedBy);
    if (sourceNote) {
      await board.addPending(name, sourceNote, startedBy || sourceNote.createdBy || 'owner');
      await board.archiveNote(sourceNote.id, name);
    }
    return board.card(routineCardId || name)!;
  } catch (error) {
    try {
      const target = exactSessionTarget(name);
      const [id, marker] = await Promise.all([tmux(board.config, ['display-message', '-p', '-t', target, '#{session_id}']), tmux(board.config, ['show-options', '-v', '-t', target, '@forja_created'])]);
      if (createdId && id.trim() === createdId && marker.trim() === '1') await tmux(board.config, ['kill-session', '-t', target]);
    } catch { /* The created session has already ended. */ }
    await board.refresh().catch(() => {});
    throw error;
  }
}
