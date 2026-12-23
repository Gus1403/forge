// Text written and not sent yet survives a reload (sessionStorage) and a restart of the browser or the app
// (localStorage, for a week): an update that restarts the Mac app never loses it. Several tabs share localStorage, so
// each one writes and removes only what is its own there, and reads what any of them left.
// A private window or blocked site data keeps it in memory only, where the callers hold it too.
const WEEK = 7 * 86400_000;

/** This tab's own name, the same after a reload. */
const newName = () => Math.random().toString(36).slice(2, 10);
const blocked = newName();
export const thisTab = (): string => {
  try {
    const name = sessionStorage.getItem('forge.tab') ?? newName();
    sessionStorage.setItem('forge.tab', name);
    return name;
  } catch {
    return blocked;
  }
};
const tab = thisTab();

const keysOf = (store: Storage, prefix: string): string[] => Array.from({ length: store.length }, (_, i) => store.key(i) ?? '').filter((k) => k.startsWith(prefix));
/** What localStorage has under a name, while it is fresh (`always`: however old it is). */
function fresh(key: string, always = false): { v: string; at: number } | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null') as { v?: unknown; at?: unknown } | null;
    if (typeof value?.v === 'string' && typeof value.at === 'number' && (always || Date.now() - value.at < WEEK)) return { v: value.v, at: value.at };
    if (value) localStorage.removeItem(key);
  } catch { /* blocked or not ours */ }
  return null;
}

/** The copy another tab left that this one shows, by key. It stays that tab's until he changes it here. */
const shown = new Map<string, { name: string; v: string }>();
/** One text per key and tab (a thread's draft, a question's own answer). */
export const kept = {
  /** This tab's own, or the last one another tab left. */
  get(key: string): string | null {
    try {
      const now = sessionStorage.getItem(key);
      if (now !== null) return now;
    } catch { /* blocked */ }
    let last: { v: string; at: number } | null = null;
    try {
      // (the key alone: what a version before this one kept)
      for (const name of [key, ...keysOf(localStorage, `${key}@`)]) {
        const one = fresh(name);
        if (!one || (last && one.at <= last.at)) continue;
        last = one;
        shown.set(key, { name, v: one.v });
      }
    } catch { /* blocked */ }
    return last?.v ?? null;
  },
  /** An empty value forgets it. */
  set(key: string, value: string) {
    const own = `${key}@${tab}`;
    const from = shown.get(key);
    if (from?.v === value) return;
    try {
      if (value) sessionStorage.setItem(key, value);
      else sessionStorage.removeItem(key);
    } catch { /* blocked */ }
    try {
      if (value) localStorage.setItem(own, JSON.stringify({ v: value, at: Date.now() }));
      else localStorage.removeItem(own);
      if (from && from.name !== own) localStorage.removeItem(from.name);
      shown.delete(key);
    } catch { /* full or blocked */ }
  },
};

/** Records every tab reads and any of them may finish, one per name: writing one never touches another. They have no age
 * limit: only whoever finishes one removes it. */
export const records = {
  all(prefix: string): string[] {
    const out = new Map<string, string>();
    try {
      for (const k of keysOf(sessionStorage, prefix)) out.set(k, sessionStorage.getItem(k) ?? '');
    } catch { /* blocked */ }
    try {
      for (const k of keysOf(localStorage, prefix)) {
        const one = fresh(k, true);
        if (one) out.set(k, one.v);
      }
    } catch { /* blocked */ }
    return [...out.values()];
  },
  get(name: string): string | null {
    try {
      return fresh(name, true)?.v ?? sessionStorage.getItem(name);
    } catch {
      return null;
    }
  },
  /** An empty value removes it. (This tab keeps it by itself only where localStorage does not take it.) False: nothing
   * keeps it but the page. */
  set(name: string, value: string): boolean {
    let shared = !value;
    try {
      if (value) localStorage.setItem(name, JSON.stringify({ v: value, at: Date.now() }));
      else localStorage.removeItem(name);
      shared = true;
    } catch { /* full or blocked */ }
    try {
      if (shared) sessionStorage.removeItem(name);
      else sessionStorage.setItem(name, value);
      return true;
    } catch {
      return shared;
    }
  },
};
