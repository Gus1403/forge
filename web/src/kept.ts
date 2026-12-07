// Text written and not sent yet (a thread's draft, a question's own answer) survives a reload (sessionStorage) and a
// restart of the browser or the app (localStorage, for a week): an update that restarts the Mac app never loses it.
// A private window or blocked site data keeps it in memory only, where the callers hold it too.
const WEEK = 7 * 86400_000;
export const kept = {
  get(key: string): string | null {
    try {
      const now = sessionStorage.getItem(key);
      if (now !== null) return now;
    } catch { /* blocked */ }
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const value = JSON.parse(raw) as { v?: unknown; at?: unknown };
      if (typeof value.v === 'string' && typeof value.at === 'number' && Date.now() - value.at < WEEK) return value.v;
      localStorage.removeItem(key);
    } catch { /* blocked or not ours */ }
    return null;
  },
  /** An empty value forgets it everywhere. */
  set(key: string, value: string) {
    try {
      if (value) sessionStorage.setItem(key, value);
      else sessionStorage.removeItem(key);
    } catch { /* blocked */ }
    try {
      if (value) localStorage.setItem(key, JSON.stringify({ v: value, at: Date.now() }));
      else localStorage.removeItem(key);
    } catch { /* full or blocked */ }
  },
};
