import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/main.ts', 'src/migrate-cli.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  // argon2 is a native addon and pg's drivers resolve at runtime; bundling
  // either produces a dist that cannot load.
  external: ['argon2', 'pg'],
  // The store is a workspace package of TypeScript sources with no build step
  // of its own, so it has to be pulled in rather than resolved at runtime.
  noExternal: ['@tuneloop/cp-store', '@tuneloop/cp-config'],
  clean: false,
  sourcemap: true,
})
