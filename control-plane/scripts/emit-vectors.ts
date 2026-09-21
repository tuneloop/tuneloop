#!/usr/bin/env tsx
/**
 * Write the cross-implementation vectors the Rust tree checks in.
 *
 *     pnpm emit-vectors
 *
 * Two files, beside `compiled-snapshots.json` and for the same reason: they
 * are what checks the two languages agree, and a fixture that regenerates on
 * demand is one nobody has to trust.
 *
 * - `crates/core/data/sealed-vectors.json` -- AES-256-GCM blobs and whole
 *   sealed credentials. `sealed.test.ts` fails if the checked-in copy has
 *   drifted from what this would produce, and `crates/core/src/sealed.rs`
 *   fails if Rust cannot open what it contains.
 * - `crates/core/data/key-vectors.json` -- the gateway-key format, which C4
 *   made a two-language contract by adding a second minter. `keys.test.ts`
 *   and `crates/core/src/keys.rs` are the matching pair.
 *
 * One command rather than two, because a second command is one an operator
 * regenerating after a change would not know to run.
 */
import { writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { vectors } from '../packages/config/src/vectors'
import { keyVectors } from '../packages/store/src/key-vectors'

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'crates', 'core', 'data')

export const VECTOR_PATH = resolve(join(DATA_DIR, 'sealed-vectors.json'))
export const KEY_VECTOR_PATH = resolve(join(DATA_DIR, 'key-vectors.json'))

export function vectorContents(): string {
  return JSON.stringify(vectors(), null, 2) + '\n'
}

export function keyVectorContents(): string {
  return JSON.stringify(keyVectors(), null, 2) + '\n'
}

// Only write when run directly, so each drift test can import the path and
// the contents it compares against.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const v = vectors()
  writeFileSync(VECTOR_PATH, vectorContents())
  console.log(
    `wrote ${v.cases.length} blob cases and ${v.credentials.length} credential cases to ${VECTOR_PATH}`,
  )
  const k = keyVectors()
  writeFileSync(KEY_VECTOR_PATH, keyVectorContents())
  console.log(`wrote ${k.cases.length} gateway-key cases to ${KEY_VECTOR_PATH}`)
}
