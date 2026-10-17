// A deploy replaces the build, but an open tab keeps running the one it loaded until it reloads. Check which script the
// server serves now and reload into it when the person is not using the page: on coming back to the tab, or after 30 s
// without a key, click, drag or paste. The hash route survives the reload.
const own = (document.querySelector('script[type="module"][src]') as HTMLScriptElement | null)?.src || '';
let lastUse = Date.now();
let stale = false;
for (const type of ['keydown', 'pointerdown', 'dragover', 'paste', 'wheel']) addEventListener(type, () => { lastUse = Date.now(); }, { capture: true, passive: true });

async function served(): Promise<string | null> {
  try {
    const res = await fetch('/', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) return null;
    const src = (await res.text()).match(/<script[^>]*\ssrc="(\/assets\/[^"]+\.js)"/)?.[1];
    return src ? new URL(src, location.href).href : null;
  } catch { return null; }
}

async function check() {
  if (!own.includes('/assets/')) return;
  if (!stale) { const now = await served(); stale = !!now && now !== own; }
  if (stale && (document.hidden || Date.now() - lastUse > 30000)) location.reload();
}

export function watchForNewBuild() {
  setInterval(() => void check(), 60000);
  document.addEventListener('visibilitychange', () => void check());
}
