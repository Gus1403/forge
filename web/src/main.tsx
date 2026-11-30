import { StrictMode, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import '@xterm/xterm/css/xterm.css';
import './styles.css';
import { App } from './App';
import { registerWorker, useForja } from './store';
import { watchForNewBuild } from './fresh';
import { applyLook } from './components/Settings';
import { catalogues, currentLang, onLang } from './messages';

// The maqueta (a static demo build) neither installs the board's service worker nor reloads into new builds.
if (import.meta.env.MODE !== 'maqueta') {
  registerWorker();
  watchForNewBuild();
}
// Apariencia (theme, list density) before the first paint
applyLook();
// The terminal face is asked for with the app, not when the first card opens.
void document.fonts?.load?.('13px "Geist Mono"').catch(() => {});

// the chosen language (English unless this device chose Spanish): the page says it, and a change draws the app again.
// The live board stays here, above the redrawn app: its state and stream survive the change, so the new words show at
// once over what is already loaded (redrawn with the board inside, a change showed the loading skeleton until the
// whole state was read again; 2026-11-30)
document.documentElement.lang = catalogues[currentLang()].locale;
function Root() {
  const lang = useSyncExternalStore(onLang, currentLang);
  const forja = useForja();
  return <App key={lang} forja={forja} />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
