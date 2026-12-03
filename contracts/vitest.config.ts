import typescript from '@rollup/plugin-typescript'
import { puyaTsTransformer } from '@algorandfoundation/algorand-typescript-testing/vitest-transformer'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  esbuild: {},
  test: {
    include: ['tests/**/*.algo.test.ts'],
    setupFiles: 'vitest.setup.ts',
  },
  plugins: [
    typescript({
      tsconfig: './tsconfig.json',
      transformers: {
        before: [puyaTsTransformer],
      },
    }),
  ],
})
