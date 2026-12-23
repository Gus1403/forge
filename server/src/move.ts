import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SendEntry } from './store.js';
import type { BoardService } from './cards.js';
import type { StoredCard } from './types.js';
import { conversationFiles } from './links.js';
import { codexRollout } from './rollouts.js';
import { protocolDir, protocolStatus, startProtocol } from './protocol/client.js';
import { socketPath } from './config.js';

const run = promisify(execFile);
export type MoveExport = { id: string; sendKeys?: [string, SendEntry][]; card: StoredCard; awake: boolean; cwd: string; home: string; nativeId: string; nativeFile: string; protocolDir?: string; nativePath?: string; git?: { commonDir: string; privateDir: string } };

export async function prepareMove(board: BoardService, id: string): Promise<MoveExport> {
  const { card, saved, awake } = await board.sleepForMove(id);
  try {
    const cwd = saved.resumeCwd, home = saved.resumeHome, nativeId = saved.resumeId;
    if (!cwd || !home || !nativeId || !cwd.startsWith('/') || !home.startsWith('/')) throw new Error('native session unavailable');
    const nativeFile = card.agent === 'codex' ? (await codexRollout(home, undefined, nativeId))?.path : (await conversationFiles(board.config, home, undefined, nativeId))[0]?.path;
    if (!nativeFile) throw new Error('native transcript unavailable');
    let git: MoveExport['git'];
    const dotGit = join(cwd, '.git'), gitInfo = await stat(dotGit).catch(() => null);
    if (gitInfo?.isFile() && gitInfo.size <= 4096 && (await readFile(dotGit, 'utf8')).startsWith('gitdir:')) {
      const { stdout } = await run('git', ['-C', cwd, 'rev-parse', '--git-dir', '--git-common-dir'], { timeout: 10000 });
      const [privatePath, commonPath] = stdout.trim().split('\n');
      if (!privatePath || !commonPath) throw new Error('git worktree metadata unavailable');
      git = { privateDir: resolve(cwd, privatePath), commonDir: resolve(cwd, commonPath) };
    }
    const status = card.transport === 'protocol' ? await protocolStatus(board.store, id) : null;
    const sendKeys = Object.entries(board.store.sendKeys).filter(([key]) => key.startsWith(id + '\0') && board.store.sentWith(key));
    return { id, sendKeys, card: { ...saved }, awake, cwd, home, nativeId, nativeFile, git, ...(card.transport === 'protocol' ? { protocolDir: protocolDir(board.store, id), nativePath: status?.nativePath } : {}) };
  } catch (error) {
    if (!board.store.cards[id]?.deletedAt) await board.store.set(saved).catch(() => {});
    if (awake) await board.wake(id, 'move rollback').catch(() => {});
    throw error;
  }
}

export async function rollbackMove(board: BoardService, move: MoveExport) {
  if (board.store.cards[move.id]?.deletedAt) throw new Error('card not found');
  if (board.store.cards[move.id]) await board.store.set({ ...move.card });
  if (move.awake) await board.wake(move.id, 'move rollback');
  await board.refresh();
}

export async function importMove(board: BoardService, input: { move: MoveExport; id: string; cwd: string; home: string; nativeFile: string; nativePath?: string }) {
  const { move, id, cwd, home, nativeFile } = input;
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id) || board.store.cards[id] || board.card(id)) throw new Error('session exists');
  if (!cwd.startsWith('/') || !home.startsWith('/') || !nativeFile.startsWith('/')) throw new Error('invalid path');
  const agent = move.card.agent;
  if (!agent || !board.config.agents[agent]?.models.includes(move.card.model || '')) throw new Error('invalid agent');
  const copy = { ...move.card, id, session: id, host: 'local', sessionId: undefined, sessionCreated: undefined, resumeCwd: cwd, resumeHome: home, resumeId: move.nativeId, sleptAt: new Date().toISOString(), movedTo: undefined, closedAt: null, updatedAt: new Date().toISOString() } as StoredCard;
  if (agent === 'claude') {
    const raw = await readFile(nativeFile, 'utf8');
    if (cwd !== move.cwd) {
      const rewritten = raw.split('\n').map(line => {
        if (!line) return line;
        try { const row = JSON.parse(line); if (row.cwd === move.cwd) { row.cwd = cwd; return JSON.stringify(row); } }
        catch { /* preserve a partial tail */ }
        return line;
      }).join('\n');
      await writeFile(nativeFile, rewritten, { mode: 0o600 });
    }
  }
  if (move.protocolDir) {
    const dir = protocolDir(board.store, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const launch = { kind: agent, cwd, home, homeEnv: board.config.agents[agent].homeEnv, model: copy.model, effort: copy.effort, permissionMode: copy.permissionMode, command: board.config.agents[agent].protocolCommand || board.config.agents[agent].process, agentSocket: socketPath(board.config) };
    await writeFile(join(dir, 'launch.json'), JSON.stringify(launch), { mode: 0o600 });
    const prior = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8').catch(() => '{}'));
    await writeFile(join(dir, 'state.json'), JSON.stringify({ ...prior, nativeId: move.nativeId, nativePath: input.nativePath || nativeFile, state: 'gone', stopped: true, pid: 0, model: copy.model, partials: {}, partialKinds: {} }), { mode: 0o600 });
  }
  for (const [key, entry] of move.sendKeys ?? []) {
    if (!key.startsWith(move.id + '\0')) throw new Error('invalid send key');
    const attempt = entry.attempt;
    if (attempt?.transport === 'terminal' && attempt.nativeId === move.nativeId) attempt.home = home;
    board.store.sendKeys[id + key.slice(move.id.length)] = entry;
  }
  try { await board.store.set(copy); await board.refresh(); await board.wake(id, 'move'); return board.card(id)!; }
  catch (error) { await abortImportedMove(board, id).catch(async () => { await board.removeSessionRecord(id); await board.refresh(); }); throw error; }
}

export async function commitMove(board: BoardService, id: string, to: string, newId: string) {
  const card = board.store.cards[id]; if (!card || card.deletedAt) throw new Error('card not found');
  await board.store.set({ ...card, movedTo: { host: to, id: newId }, closedAt: new Date().toISOString(), closeReason: 'moved', links: [...(card.links || []), { title: `Moved to ${to}`, url: `/#/card/${encodeURIComponent(newId)}`, at: new Date().toISOString() }] });
  await board.refresh();
  return board.card(id);
}
export async function abortImportedMove(board: BoardService, id: string) {
  for (const key of Object.keys(board.store.sendKeys)) if (key.startsWith(id + '\0')) delete board.store.sendKeys[key];
  await board.discardMoveTarget(id);
}
