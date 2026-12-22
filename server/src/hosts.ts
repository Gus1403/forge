import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, dirname, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { BoardService } from './cards.js';
import { expand, type HostConfig } from './config.js';
import type { DeletedCard, State } from './types.js';
import { prepareMove, rollbackMove, importMove, commitMove, abortImportedMove, type MoveExport } from './move.js';
import { protocolDir } from './protocol/client.js';
const run = promisify(execFile);
const SSH = '--rsh=ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new';

/** Host connections are kept on the primary. A host never trusts a browser credential. */
export class Hosts {
  readonly deleted = new Map<string, DeletedCard[]>();
  private controllers = new Map<string, AbortController>();
  private timers = new Map<string, NodeJS.Timeout>();
  private online = new Set<string>();
  constructor(readonly board: BoardService) {
    for (const host of board.config.hosts || []) this.connect(host);
  }
  list() { return [{ id: 'local', label: this.board.config.localHostLabel || 'Local', online: true }, ...(this.board.config.hosts || []).map(host => ({ id: host.id, label: host.label, online: this.online.has(host.id) }))]; }
  host(id: string) { const host = this.board.config.hosts?.find(item => item.id === id); if (!host) throw new Error('invalid host'); return host; }
  cardHost(id: string) { return this.board.remoteCards.size ? [...this.board.remoteCards].find(([, cards]) => cards.some(card => card.id === id))?.[0] : undefined; }
  questionHost(id: string) { return [...this.board.remoteStates].find(([, state]) => state.cards.some(card => card.questions?.some(question => question.id === id)) || state.inbox.some(item => item.questions?.some(question => question.id === id)))?.[0]; }
  pageHost(id: string) { return [...this.board.remoteStates].find(([, state]) => state.cards.some(card => card.questions?.some(question => question.id === id || question.page?.url?.endsWith(`/pages/${id}`) || question.page?.url?.endsWith(`/pagina/${id}`))))?.[0]; }
  async token(host: HostConfig) {
    const file = expand(host.tokenFile), info = await stat(file);
    if ((info.mode & 0o777) !== 0o600) throw new Error('host token permissions');
    const token = (await readFile(file, 'utf8')).trim();
    if (!/^[a-f0-9]{64}$/i.test(token)) throw new Error('invalid host token');
    return token;
  }
  async call(hostId: string, method: string, path: string, input?: unknown) {
    const host = this.host(hostId), token = await this.token(host);
    const response = await fetch(new URL(path, host.url), { method, headers: { authorization: `Bearer ${token}`, ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) }, ...(method === 'GET' ? {} : { body: JSON.stringify(input ?? {}) }), signal: AbortSignal.timeout(path === '/api/deleted' ? 2000 : 120000) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : `host returned ${response.status}`);
    return data;
  }
  async readDeleted(hostId: string) {
    const { items } = await this.call(hostId, 'GET', '/api/deleted');
    if (Array.isArray(items)) this.deleted.set(hostId, items);
  }
  async proxy(hostId: string, req: IncomingMessage, res: ServerResponse) {
    const host = this.host(hostId), token = await this.token(host), target = new URL(req.url || '/', host.url);
    await new Promise<void>((resolve, reject) => {
      const headers = { ...req.headers, host: target.host, authorization: `Bearer ${token}` };
      for (const key of ['origin', 'cookie', 'cf-access-jwt-assertion', 'transfer-encoding']) delete (headers as Record<string, unknown>)[key];
      const upstream = httpRequest(target, { method: req.method, headers }, response => {
        res.writeHead(response.statusCode || 502, Object.fromEntries(Object.entries(response.headers).filter(([key]) => !['set-cookie', 'connection', 'transfer-encoding'].includes(key))));
        response.pipe(res); response.on('end', resolve); response.on('error', reject);
      });
      upstream.on('error', reject); req.pipe(upstream);
      res.on('close', () => { upstream.destroy(); resolve(); });
    });
  }
  private mapped(path: string, from: string, to: string) {
    const tail = relative(from, path);
    if (tail === '..' || tail.startsWith('../') || tail.startsWith('/')) throw new Error('path outside homeMap');
    return join(to, tail);
  }
  private primaryPath(path: string, hostId: string) { const map = this.host(hostId).homeMap; if (!map) throw new Error('homeMap required'); return this.mapped(path, map.remote, map.local); }
  private onHost(path: string, hostId: string) { const map = this.host(hostId).homeMap; if (!map) throw new Error('homeMap required'); return this.mapped(path, map.local, map.remote); }
  private spec(hostId: string, path: string) {
    if (hostId === 'local') return path;
    const host = this.host(hostId), url = new URL(host.url);
    if (url.hostname === '127.0.0.1') return path;
    const user = basename(host.homeMap?.remote || '');
    if (!/^[a-zA-Z0-9_-]+$/.test(user)) throw new Error('invalid SSH user');
    return `${user}@${url.hostname}:${path}`;
  }
  private async rsync(source: string, target: string, excludes: string[] = [], timeout = 120000) {
    const args = ['-a', '--protect-args', SSH, ...excludes.flatMap(name => [`--exclude=${name}`]), source, target];
    await run('rsync', args, { timeout });
  }
  private async copySafe(source: string, target: string, excludes: string[] = []) {
    const list = await run('rsync', ['--list-only', SSH, target], { timeout: 30000 }).then(() => true, () => false);
    if (list) {
      const diff = await run('rsync', ['-rni', '--checksum', '--delete', '--protect-args', SSH, ...excludes.flatMap(name => [`--exclude=${name}`]), source, target], { timeout: 120000 });
      if (diff.stdout.trim()) throw new Error('target path exists with different content');
    } else await this.rsync(source, target, excludes);
  }
  async transferNewFiles(hostId: string, files: string[]) {
    const result: string[] = [];
    for (const file of files) {
      const path = (await this.call(hostId, 'GET', `/api/host/import-path/${randomUUID()}?name=${encodeURIComponent(basename(file))}`)).path as string;
      await this.rsync(file, this.spec(hostId, path));
      result.push(path);
    }
    return result;
  }
  async move(id: string, to: string) {
    if (to !== 'local') this.host(to);
    const source = this.cardHost(id) || 'local';
    if (source === to) throw new Error('already on host');
    let prepared: MoveExport | null = null;
    let created: string | null = null;
    const targetId = this.board.availableName(`${id}-on-${to}`);
    if (to === 'local' && this.board.store.cards[targetId]) throw new Error('session exists');
    try {
      prepared = source === 'local' ? await prepareMove(this.board, id) : await this.call(source, 'POST', `/api/host/prepare/${encodeURIComponent(id)}`) as MoveExport;
      const cwd = source === 'local' ? prepared.cwd : this.primaryPath(prepared.cwd, source);
      const home = source === 'local' ? prepared.home : this.primaryPath(prepared.home, source);
      const targetCwd = to === 'local' ? cwd : this.onHost(cwd, to);
      const targetHome = to === 'local' ? home : this.onHost(home, to);
      const targetNative = prepared.card.agent === 'codex'
        ? join(targetHome, 'sessions', relative(join(prepared.home, 'sessions'), prepared.nativeFile))
        : join(targetHome, 'projects', targetCwd.replaceAll('/', '-'), `${prepared.nativeId}.jsonl`);
      const targetProtocol = prepared.protocolDir ? to === 'local' ? protocolDir(this.board.store, targetId) : (await this.call(to, 'GET', `/api/host/protocol-path/${targetId}`)).path as string : null;
      if (to === 'local') {
        const { mkdir } = await import('node:fs/promises');
        await Promise.all([mkdir(dirname(targetCwd), { recursive: true }), mkdir(dirname(targetNative), { recursive: true }), ...(targetProtocol ? [mkdir(dirname(targetProtocol), { recursive: true })] : [])]);
      } else await this.call(to, 'POST', '/api/host/prepare-paths', { cwd: targetCwd, home: targetHome, nativeFile: targetNative, protocolDir: targetProtocol });
      const temp = await mkdtemp(join(tmpdir(), 'forja-move-'));
      try {
        await this.rsync(this.spec(source, `${prepared.cwd}/`), `${temp}/work/`, ['node_modules', 'dist', 'build', '.next', 'coverage']);
        if (prepared.git) {
          // A linked worktree's .git file points to its source host. Make the copied folder a standalone repository.
          await rm(join(temp, 'work', '.git'));
          await this.rsync(this.spec(source, `${prepared.git.commonDir}/`), `${temp}/work/.git/`, ['worktrees', 'logs'], 600000);
          await this.rsync(this.spec(source, `${prepared.git.privateDir}/`), `${temp}/work/.git/`, ['commondir', 'gitdir', 'logs'], 600000);
          if (await stat(join(temp, 'work', '.git', 'objects', 'info', 'alternates')).catch(() => null)) throw new Error('linked git object store unsupported');
          const { stdout } = await run('git', ['-C', join(temp, 'work'), 'rev-parse', '--show-toplevel']);
          if (stdout.trim() !== join(temp, 'work')) throw new Error('copied git worktree invalid');
          await run('git', ['-C', join(temp, 'work'), 'cat-file', '-e', 'HEAD^{commit}']);
        }
        await this.copySafe(`${temp}/work/`, this.spec(to, `${targetCwd}/`), ['node_modules', 'dist', 'build', '.next', 'coverage']);
        await this.rsync(this.spec(source, prepared.nativeFile), `${temp}/native.jsonl`);
        await this.copySafe(`${temp}/native.jsonl`, this.spec(to, targetNative));
        if (prepared.protocolDir && targetProtocol) {
          await this.rsync(this.spec(source, `${prepared.protocolDir}/`), `${temp}/protocol/`, ['control.sock', 'launch.json', 'state.json']);
          await this.copySafe(`${temp}/protocol/`, this.spec(to, `${targetProtocol}/`));
        }
      } finally { await rm(temp, { recursive: true, force: true }); }
      const input = { move: prepared, id: targetId, cwd: targetCwd, home: targetHome, nativeFile: targetNative, nativePath: targetNative };
      const target = to === 'local' ? await importMove(this.board, input) : await this.call(to, 'POST', '/api/host/import', input);
      created = targetId;
      if (to !== 'local') this.board.setRemoteCards(to, [...(this.board.remoteCards.get(to) || []).filter(card => card.id !== targetId), target as import('./types.js').Card]);
      if (source === 'local') await commitMove(this.board, id, to, targetId);
      else await this.call(source, 'POST', `/api/host/commit/${encodeURIComponent(id)}`, { to, id: targetId });
      return { id, from: source, to, newId: targetId, card: { ...(target as import('./types.js').Card), host: to } };
    } catch (error) {
      if (prepared) {
        if (source === 'local') await rollbackMove(this.board, prepared).catch(() => {});
        else await this.call(source, 'POST', `/api/host/rollback/${encodeURIComponent(id)}`, prepared).catch(() => {});
      }
      if (created) {
        if (to === 'local') await abortImportedMove(this.board, created).catch(() => {});
        else await this.call(to, 'POST', `/api/host/abort-import/${created}`).catch(() => {});
        if (to !== 'local') this.board.setRemoteCards(to, (this.board.remoteCards.get(to) || []).filter(card => card.id !== created));
      }
      throw error;
    }
  }
  private connect(host: HostConfig) {
    const start = async () => {
      const abort = new AbortController(); this.controllers.set(host.id, abort);
      try {
        const token = await this.token(host);
        const response = await fetch(new URL('/api/events', host.url), { headers: { authorization: `Bearer ${token}` }, signal: abort.signal });
        if (!response.ok || !response.body) throw new Error('host stream unavailable');
        this.online.add(host.id);
        const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = '';
        for (;;) {
          const chunk = await reader.read(); if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            if (!frame.startsWith('event: state\n')) continue;
            try {
              const state = JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as State;
              const previous = this.board.remoteCards.get(host.id);
              this.board.setRemoteState(host.id, state);
              if (!previous || previous.length !== state.cards.length) void this.readDeleted(host.id).catch(() => {});
            } catch { /* malformed event */ }
          }
          if (buffer.length > 8 * 1024 * 1024) throw new Error('host frame too large');
        }
      } catch { /* retry, leaving last known cards visible */ }
      this.online.delete(host.id);
      if (!abort.signal.aborted) this.timers.set(host.id, setTimeout(start, 1000));
    };
    void start();
  }
  close() { for (const controller of this.controllers.values()) controller.abort(); for (const timer of this.timers.values()) clearTimeout(timer); }
}
