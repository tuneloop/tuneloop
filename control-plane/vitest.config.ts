import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url))

export default defineConfig({
  resolve: {
    alias: [
      // Subpath aliases must precede the bare one: Vite matches in order, so
      // '@tuneloop/cp-store' would otherwise swallow '@tuneloop/cp-store/...'.
      { find: /^@tuneloop\/cp-config\/(.*)$/, replacement: r('./packages/config/src/$1') },
      { find: /^@tuneloop\/cp-store\/(.*)$/, replacement: r('./packages/store/src/$1') },
      { find: /^@tuneloop\/cp-import-client\/(.*)$/, replacement: r('./packages/import-client/src/$1') },
      { find: /^@tuneloop\/cp-import\/(.*)$/, replacement: r('./packages/import/src/$1') },
      { find: /^@tuneloop\/cp-analysis\/(.*)$/, replacement: r('./packages/analysis/src/$1') },
      { find: '@tuneloop/cp-config', replacement: r('./packages/config/src/index.ts') },
      { find: '@tuneloop/cp-store', replacement: r('./packages/store/src/index.ts') },
      { find: '@tuneloop/cp-import', replacement: r('./packages/import/src/index.ts') },
      { find: '@tuneloop/cp-analysis', replacement: r('./packages/analysis/src/index.ts') },
    ],
  },
  test: {
    exclude: ['**/node_modules/**', '**/dist/**'],
    // Each test file builds its own schema and drops it, but argon2 hashing and
    // a real Postgres make these slower than a unit suite; the default 5s
    // timeout trips on the first signup of a cold run.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
})
