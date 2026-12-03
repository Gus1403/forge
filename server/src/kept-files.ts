// Local files a card links to or delivers (a report, a routine's result): Forge keeps its own copy, so the link opens
// from any device and keeps opening after the file moves or is deleted. The live file wins while it is there (it may
// have been updated); the copy answers when it is gone. Secret-shaped files are never copied nor served.
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { access, mkdir, open, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join } from 'node:path';

export const KEPT_LIMIT = 20 * 1024 * 1024;
/** Why a linked file cannot be shown: the card carries it so the button says so instead of failing. */
export type FileProblem = 'gone' | 'folder' | 'too large' | 'not viewable' | 'secret';
const typed: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};
const TEXT = 'text/plain; charset=utf-8';
const secretName = /^(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|\.?credentials(?:\.json)?|auth\.json|service-token\.json|secrets?\.(?:json|ya?ml|txt|env))$|\.(?:pem|key|p12|pfx|keystore|jks|kdbx|ovpn|ppk)$/i;
const secretFolder = /(?:^|\/)\.(?:ssh|gnupg|aws|docker|kube|password-store)(?:\/|$)/;
const secretText = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}|\bxox[abpr]-[A-Za-z0-9-]{20,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b/;

/** A link value that names a file on this host (not a board route such as `/pages/<id>` or `/#/…`). */
export function isLocalFile(value: string | undefined): value is string {
  return !!value && isAbsolute(value) && !/^\/(?:$|[#?]|pages\/[\w-]+(?:[?#].*)?$)/.test(value);
}
export function fileType(path: string) { return typed[extname(path).toLowerCase()] || TEXT; }
const secretPath = (path: string) => secretName.test(basename(path)) || secretFolder.test(path);

type Read = { body: Buffer; type: string } | { problem: FileProblem };

export class KeptFiles {
  /** Paths whose copy is known to exist, so a pass does not read them again. */
  private copied = new Set<string>();
  constructor(private dir: () => string) {}
  private copyPath(path: string) { return join(this.dir(), createHash('sha256').update(path).digest('hex')); }
  /** The live file, checked the same way at record time and at view time. */
  async read(path: string): Promise<Read> {
    if (!isLocalFile(path)) return { problem: 'not viewable' };
    if (secretPath(path)) return { problem: 'secret' };
    let handle;
    try { handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK); }
    catch (error) { return { problem: (error as NodeJS.ErrnoException).code === 'EISDIR' ? 'folder' : 'gone' }; }
    try {
      const details: Stats = await handle.stat();
      if (details.isDirectory()) return { problem: 'folder' };
      if (!details.isFile()) return { problem: 'not viewable' };
      if (details.size > KEPT_LIMIT) return { problem: 'too large' };
      // The name that was opened, after links, is checked too: a harmless name may point at a key.
      const target = process.platform === 'linux' ? await realpath(`/proc/self/fd/${handle.fd}`) : await realpath(path);
      if (secretPath(target)) return { problem: 'secret' };
      const body = await handle.readFile();
      const type = fileType(path);
      if (type.startsWith('text/')) {
        if (!isUtf8(body) || body.includes(0)) return { problem: 'not viewable' };
        if (secretText.test(body.toString('utf8'))) return { problem: 'secret' };
      }
      return { body, type };
    } catch { return { problem: 'gone' }; }
    finally { await handle.close(); }
  }
  /** Keep (or refresh) the copy of a linked file. Returns why it cannot be kept, or null. */
  async keep(path: string): Promise<FileProblem | null> {
    const live = await this.read(path);
    if ('problem' in live) return live.problem === 'gone' && await this.hasCopy(path) ? null : live.problem;
    await this.store(path, live.body);
    return null;
  }
  /** What a link opens: the live file while it is there, else the kept copy. */
  async serve(path: string): Promise<Read> {
    const live = await this.read(path);
    if ('body' in live) { await this.store(path, live.body).catch(() => {}); return live; }
    if (live.problem !== 'gone') return live;
    const copy = await readFile(this.copyPath(path)).catch(() => null);
    return copy ? { body: copy, type: fileType(path) } : live;
  }
  async hasCopy(path: string) {
    if (this.copied.has(path)) return true;
    const found = await access(this.copyPath(path)).then(() => true, () => false);
    if (found) this.copied.add(path);
    return found;
  }
  /** Delete the copies no card links to any more. */
  async prune(referenced: Iterable<string>) {
    const keep = new Set([...referenced].map(path => basename(this.copyPath(path))));
    for (const name of await readdir(this.dir()).catch(() => [] as string[])) {
      if (/^[0-9a-f]{64}$/.test(name) && !keep.has(name)) await unlink(join(this.dir(), name)).catch(() => {});
    }
    for (const path of [...this.copied]) if (!keep.has(basename(this.copyPath(path)))) this.copied.delete(path);
  }
  private async store(path: string, body: Buffer) {
    const target = this.copyPath(path);
    const existing = await readFile(target).catch(() => null);
    if (existing?.equals(body)) { this.copied.add(path); return; }
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    const staged = `${target}.${randomUUID()}`;
    await writeFile(staged, body, { flag: 'wx', mode: 0o600 });
    try { await rename(staged, target); } catch (error) { await unlink(staged).catch(() => {}); throw error; }
    this.copied.add(path);
  }
}

/** The one line an agent reads when a file it linked or delivered cannot be kept. */
export function secretRefusal(path: string) {
  return `file refused: ${path} looks like a secret (key, token or credentials file); link a report instead`;
}
