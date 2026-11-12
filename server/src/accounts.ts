import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { expand, type Config } from './config.js';

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj => value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const string = (value: unknown): string => typeof value === 'string' ? value : '';
const date = (value: unknown): string | null => typeof value === 'number' && Number.isFinite(value) ? new Date(value * 1000).toISOString() : null;
const mask = (email: unknown): string | null => {
  const value = string(email);
  const at = value.lastIndexOf('@');
  return at > 0 && at < value.length - 1 ? `${value.slice(0, Math.min(2, at))}•••@${value.slice(at + 1)}` : null;
};
const errorText = (value: unknown): string | null => {
  const raw = string(value);
  return raw ? raw.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, email => mask(email) || '•••') : null;
};

export class AccountsReader {
  private cached?: { mtime: number; size: number; value: ReturnType<AccountsReader['parse']> };
  constructor(private config: Config) {}
  private parse(raw: unknown) {
    const state = object(raw);
    const snapshots = object(state.snapshots);
    const claudeIdentities = object(state.claudeIdentities);
    const codexIdentities = object(state.codexIdentities);
    const pendingClaudeExpiry = new Map<string, string>();
    for (const [home, value] of Object.entries(object(state.claudeKeepaliveRefreshes))) {
      const record = object(value);
      const match = basename(home).match(/^\.claude(?:-(\d+))?$/);
      const expires = date(record.expiryWindowAt);
      if (match && expires && record.reason === 'token-expiry' && ['reserved', 'requested'].includes(string(record.status))) pendingClaudeExpiry.set(match[1] || '1', expires);
    }
    const providers = (['claude', 'codex'] as const).flatMap(id => {
      const snapshot = object(snapshots[id]);
      if (!Object.keys(snapshot).length) return [];
      const activeAccountId = string(snapshot.active_account_id) || null;
      const accounts = list(snapshot.accounts).map(entry => {
        const account = object(entry);
        const accountId = string(account.account_id);
        const identity = id === 'claude' ? object(claudeIdentities[accountId]) :
          object(codexIdentities[accountId] || Object.entries(codexIdentities).find(([home]) => home === accountId)?.[1]);
        const homeSuffix = basename(accountId).match(/^\.codex(?:-(\d+))?$/)?.[1];
        return {
          id: accountId,
          label: id === 'claude' && /^\d+$/.test(accountId) ? `cuenta ${accountId}` : id === 'codex' && homeSuffix ? `cuenta ${homeSuffix}` : id === 'codex' && basename(accountId) === '.codex' ? 'cuenta 1' : `cuenta ${basename(accountId).slice(0, 32)}`,
          email: mask(identity.email), active: accountId === activeAccountId,
          usable: account.credential_usable === true && account.valid_observation === true && account.error == null && account.probe_error == null && account.limit_observed !== true && list(account.windows).some(value => { const window = object(value); return typeof window.used_percent === 'number' && window.used_percent < 100; }),
          error: errorText(account.error || account.probe_error),
          limitObserved: account.limit_observed === true,
          limitResetsAt: date(account.limit_resets_at),
          windows: list(account.windows).map(value => { const window = object(value); return { kind: string(window.kind || window.name), usedPercent: typeof window.used_percent === 'number' ? window.used_percent : null, resetsAt: date(window.resets_at) }; }),
          // A pending, exact-home token-expiry reservation identifies this slot. Completed refreshes do not prove its new deadline.
          loginExpiresAt: id === 'claude' ? pendingClaudeExpiry.get(accountId) || null : null,
        };
      });
      return [{ id, activeAccountId, accounts }];
    });
    return { observedAt: date(state.updatedAt), providers, autoResumes: Number.isSafeInteger(state.claudeAutoResumes) && (state.claudeAutoResumes as number) >= 0 ? state.claudeAutoResumes as number : 0 };
  }
  async read() {
    try {
      const file = expand(this.config.accounts?.stateFile || '~/.config/subswitch/state.json');
      const info = await stat(file);
      if (this.cached?.mtime === info.mtimeMs && this.cached.size === info.size) return this.cached.value;
      const value = this.parse(JSON.parse(await readFile(file, 'utf8')));
      this.cached = { mtime: info.mtimeMs, size: info.size, value };
      return value;
    } catch { this.cached = undefined; return { observedAt: null, providers: [], autoResumes: 0 }; }
  }
}
