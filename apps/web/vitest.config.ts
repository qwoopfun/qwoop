import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // a test may render a component to text: the site's own "@/" paths, and JSX compiled here (Next keeps it as it is)
  resolve: { alias: { '@': fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]$/, '') } },
  oxc: { jsx: { runtime: 'automatic' } },
  test: { include: ['test/**/*.test.ts'] },
})
