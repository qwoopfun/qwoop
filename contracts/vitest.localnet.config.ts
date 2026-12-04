import { defineConfig } from 'vitest/config'

// Integration tests on AlgoKit LocalNet (`algokit localnet start`). Plain TypeScript: no
// algorand-typescript transformer, the contracts run on a real algod.
export default defineConfig({
  test: {
    include: ['integration/**/*.localnet.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
})
