/**
 * Browser entry: loads `/config.json` (served from the deployment's environment), validates it and
 * renders the app. A bad configuration stops here with a visible message.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { requestJson } from './lib/http.js';
import { runtimeConfigSchema } from './runtimeConfig.js';
import { createServices } from './services.js';
import './styles/fonts.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/components.css';
import './styles/pages.css';
import './styles/landing.css';
import './styles/brand.css';
import './styles/motion.css';

async function start(): Promise<void> {
  const container = document.getElementById('root');
  if (container === null) return;
  const root = createRoot(container);
  try {
    const config = await requestJson((input, init) => fetch(input, init), '/config.json', runtimeConfigSchema);
    root.render(
      <StrictMode>
        <App services={createServices(config)} />
      </StrictMode>,
    );
  } catch {
    root.render(
      <main className="container">
        <h1>OpenTab</h1>
        <p role="alert">This deployment’s configuration could not be loaded. Try again later.</p>
      </main>,
    );
  }
}

void start();
