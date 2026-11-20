import { defineConfig } from 'vitest/config';

// test/exact-delivery.test.ts forces garbage collection: the live exact-payment failure needed the
// upstream fetch Response to be collected while the gate awaited the facilitator.
export default defineConfig({
  test: { execArgv: ['--expose-gc'] },
});
