#!/usr/bin/env tsx
/**
 * Write the cross-implementation crypto vector the Rust tree checks in.
 *
 *     pnpm emit-vectors
 *
 * The output is `crates/core/data/sealed-vectors.json`, beside
 * `compiled-snapshots.json` and for the same reason: it is what checks the two
 * languages agree, and a fixture that regenerates on demand is one nobody has
 * to trust. `sealed.test.ts` fails if the checked-in copy has drifted from what
 * this would produce, and `crates/core/src/sealed.rs` fails if Rust cannot open
 * what it contains.
 */
import { writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { vectors } from '../packages/config/src/vectors'

export const VECTOR_PATH = resolve(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'crates', 'core', 'data', 'sealed-vectors.json'),
)

export function vectorContents(): string {
  return JSON.stringify(vectors(), null, 2) + '\n'
}

// Only write when run directly, so the test can import the two exports above.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const v = vectors()
  writeFileSync(VECTOR_PATH, vectorContents())
  console.log(
    `wrote ${v.cases.length} blob cases and ${v.credentials.length} credential cases to ${VECTOR_PATH}`,
  )
}
