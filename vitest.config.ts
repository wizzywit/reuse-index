import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/fixtures/**', 'node_modules/**'],
    testTimeout: 30000,
    // Background work of the daemon takes over a second on a busy Windows runner.
    expect: { poll: { timeout: 10000 } },
  },
});
