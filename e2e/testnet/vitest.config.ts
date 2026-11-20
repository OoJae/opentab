import { defineConfig } from 'vitest/config';

// Unit tests of the runner's pure parts only; nothing here talks to a chain.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], testTimeout: 30_000 },
});
