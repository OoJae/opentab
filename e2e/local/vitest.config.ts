import { defineConfig } from 'vitest/config';

// PGlite and real HTTP servers make some tests slow when `pnpm -r test` runs packages in parallel;
// generous timeouts keep the suite deterministic under that load.
// The load test prints its measurements (`[load] {...}`); console output of passing tests is shown.
export default defineConfig({
  test: { testTimeout: 30_000, hookTimeout: 60_000, silent: false },
});
