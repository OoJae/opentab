/**
 * Vite build of the web app. In `vite dev`, `/config.json` is served from the same environment
 * variables the production server reads, with local defaults for the services.
 */
import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { loadServerConfig } from './server/config.js';

/** The bureau index of the testnet deployment record, used only as the dev-server default. */
function deployedBureauIndex(): string | undefined {
  try {
    const record = JSON.parse(readFileSync(new URL('../../docs/deployments/testnet.json', import.meta.url), 'utf8')) as {
      instance?: { index?: unknown };
    };
    return typeof record.instance?.index === 'string' ? record.instance.index : undefined;
  } catch {
    return undefined;
  }
}

function devRuntimeConfig(): Plugin {
  return {
    name: 'opentab-dev-config',
    apply: 'serve',
    configureServer(server) {
      const config = loadServerConfig({
        INDEXER_URL: 'http://localhost:8090',
        FACILITATOR_URL: 'http://localhost:8402',
        VERIFIER_URL: 'http://localhost:8080',
        BUREAU_INDEX: deployedBureauIndex(),
        ...process.env,
      });
      const body = JSON.stringify(config.runtime);
      server.middlewares.use('/config.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(body);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), devRuntimeConfig()],
  build: {
    outDir: 'dist',
    target: 'es2022',
    sourcemap: false,
    // The wallet chunk carries the Concordium SDK and its WebAssembly; it loads only on wallet pages.
    chunkSizeWarningLimit: 8192,
  },
});
