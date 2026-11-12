import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@xterm/xterm/css/xterm.css';
import './styles.css';
import { App } from './App';
import { registerWorker } from './store';
import { watchForNewBuild } from './fresh';
import { applyLook } from './components/Settings';

// The maqueta (a static demo build) neither installs the board's service worker nor reloads into new builds.
if (import.meta.env.MODE !== 'maqueta') {
  registerWorker();
  watchForNewBuild();
}
// Apariencia (theme, list density) before the first paint
applyLook();
// The terminal face is asked for with the app, not when the first card opens.
void document.fonts?.load?.('13px "Geist Mono"').catch(() => {});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
