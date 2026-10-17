import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@xterm/xterm/css/xterm.css';
import './styles.css';
import { App } from './App';
import { registerWorker } from './store';
import { watchForNewBuild } from './fresh';

registerWorker();
watchForNewBuild();
// The terminal face is asked for with the app, not when the first card opens.
void document.fonts?.load?.('13px "Geist Mono"').catch(() => {});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
