import { defineConfig } from 'vitest/config';

// PGlite and real HTTP servers make some tests slow when `pnpm -r test` runs packages in parallel;
// generous timeouts keep the suite deterministic under that load.
export default defineConfig({
  test: { testTimeout: 30_000, hookTimeout: 60_000 },
});
