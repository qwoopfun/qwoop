import { defineConfig } from 'vitest/config'

// Read-only mainnet simulations of the Terminal's split route (not part of `npm test`, never shipped):
//   cd apps/api && npx vitest run --config test-sim/vitest.config.ts
export default defineConfig({
  test: {
    include: ['test-sim/**/*.sim.ts'],
    fileParallelism: false,
    testTimeout: 600_000,
  },
})
