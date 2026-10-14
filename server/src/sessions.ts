import { glob, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BoardService } from './cards.js';
import { accountLabel } from './agents.js';
import { expand, normalizeSessionName } from './config.js';
import { exactSessionTarget, paneText, send, tmux } from './tmux.js';
const execFileAsync = promisify(execFile);
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

async function homes(pattern: string) {
  const found: string[] = [];
  for await (const path of glob(expand(pattern))) if (/^\.?[a-z]+(-\d+)?$/i.test(basename(path)) && (await stat(path)).isDirectory()) found.push(path);
  return found.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}
export async function options(board: BoardService) {
  return { agents: await Promise.all(Object.entries(board.config.agents).map(async ([id, agent]) => ({ id, label: agent.label, models: agent.models, accounts: (await homes(agent.homesGlob)).map(path => ({ id: basename(path), label: accountLabel(path)! })) }))), boards: board.config.boards.filter(item => !item.routines).map(({ id, name }) => ({ id, name })) };
}
export async function createSession(board: BoardService, input: Record<string, unknown>, routineCardId?: string) {
  const name = normalizeSessionName(String(input.name || '')), task = String(input.task || ''), kind = String(input.agent || ''), model = String(input.model || '');
  if (!name) throw new Error('invalid name');
  const binding = board.config.routines?.find(routine => routine.session === name);
  if (binding && routineCardId !== `routine-${binding.id}` || routineCardId && !binding) throw new Error('session exists');
  const agent = board.config.agents[kind];
  if (!agent || !agent.models.includes(model) || !task || task.length > 60000) throw new Error('invalid session options');
  if (input.board !== undefined && !board.config.boards.some(item => item.id === input.board && !item.routines)) throw new Error('invalid board');
  const sourceNote = input.fromNote === undefined ? null : board.card(String(input.fromNote));
  if (input.fromNote !== undefined && (!sourceNote || sourceNote.kind !== 'note')) throw new Error('invalid source note');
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
    const deadline = Date.now() + 30000;
    let card; let lastOutput = ''; let quietSince = 0;
    const readyPattern = agent.readyPattern ? new RegExp(agent.readyPattern) : null;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
      await board.refresh(); card = board.card(routineCardId || name);
      const pane = board.pane(routineCardId || name);
      if (!pane) {
        const alive = await tmux(board.config, ['has-session', '-t', exactSessionTarget(name)]).then(() => true, () => false);
        if (!alive) throw new Error('agent did not start');
        continue;
      }
      if (card?.agent !== kind) continue;
      const output = await paneText(board.config, pane.id);
      if (!quietSince || output !== lastOutput) { lastOutput = output; quietSince = Date.now(); }
      if (readyPattern ? readyPattern.test(output) : quietSince && Date.now() - quietSince >= 1500) break;
    }
    if (!card || !board.pane(routineCardId || name) || card.agent !== kind || (readyPattern ? !readyPattern.test(lastOutput) : !quietSince || Date.now() - quietSince < 1500)) throw new Error('agent did not start');
    await send(board.config, board.pane(routineCardId || name)!.id, task);
    if (input.board !== undefined || input.fromNote !== undefined) {
      const updates: Record<string, unknown> = {};
      if (input.board !== undefined) { updates.board = input.board; updates.column = board.config.boards.find(item => item.id === input.board)!.defaultColumn || 0; }
      if (sourceNote) { updates.work = sourceNote.work; updates.touches = sourceNote.touches; updates.requestedBy = sourceNote.requestedBy; }
      if (Object.keys(updates).length) card = await board.patch(name, updates);
    }
    if (sourceNote) await board.removeNote(sourceNote.id);
    return card;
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
