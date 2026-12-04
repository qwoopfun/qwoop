import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // one database: the test files must not run against it at the same time
    fileParallelism: false,
    testTimeout: 30_000,
  },
})
