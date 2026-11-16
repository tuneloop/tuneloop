import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/main.ts', 'src/migrate-cli.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  // argon2 is a native addon and pg's drivers resolve at runtime; bundling
  // either produces a dist that cannot load.
  external: ['argon2', 'pg'],
  // The workspace packages are TypeScript sources with no build step of their
  // own, so they have to be pulled in rather than resolved at runtime.
  noExternal: ['@tuneloop/cp-store', '@tuneloop/cp-config', '@tuneloop/cp-import'],
  clean: false,
  sourcemap: true,
  // tsup strips `node:` by default, and `node:sqlite` (the import's OpenCode
  // reader) is a builtin only under its prefix: bare `sqlite` doesn't resolve.
  removeNodeProtocol: false,
})
