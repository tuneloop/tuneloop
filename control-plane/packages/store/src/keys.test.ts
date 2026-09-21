/**
 * The gateway-key format, on this side of the language boundary.
 *
 * `crates/core/src/keys.rs` carries the matching half: it reads the same
 * checked-in vector and asserts Rust's minter and hasher agree with it. Neither
 * test can run the other's language, so the file between them is what makes
 * the pair a pair -- the arrangement `sealed.test.ts` describes, applied to the
 * second contract the control plane now implements twice.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { KEY_VECTOR_PATH, keyVectorContents } from '../../../scripts/emit-vectors'
import { keyVectors } from './key-vectors'
import { hashKey, keyPrefix, mintKey, KEY_PREFIX_LEN, KEY_PUBLIC_PREFIX } from './keys'

const vectors = keyVectors()

describe('the checked-in vector', () => {
  /**
   * The drift half. Rust has no business running `tsx`, so the file in the
   * Rust tree is what it reads -- and a change to this minter that nobody
   * regenerated would leave Rust checking a format this side no longer
   * produces, with both suites green.
   */
  it('is what this minter would write today', () => {
    expect(
      readFileSync(KEY_VECTOR_PATH, 'utf8'),
      '`crates/core/data/key-vectors.json` is stale: run `pnpm emit-vectors` and commit the result',
    ).toBe(keyVectorContents())
  })

  it('states the format this module actually implements', () => {
    expect(vectors.format.public_prefix).toBe(KEY_PUBLIC_PREFIX)
    expect(vectors.format.prefix_len).toBe(KEY_PREFIX_LEN)
  })

  it('hashes and prefixes every case the way the vector says', () => {
    expect(vectors.cases.length).toBeGreaterThan(0)
    for (const c of vectors.cases) {
      expect(hashKey(c.raw), c.name).toBe(c.hash)
      expect(keyPrefix(c.raw), c.name).toBe(c.prefix)
    }
  })

  /**
   * The case the pair exists for. A key pasted out of a terminal carries a
   * newline, so the two spellings have to hash the same -- and a side that
   * stopped trimming would reject every copied key while accepting every typed
   * one, which is a bug reported as "it works on my machine".
   */
  it('hashes a pasted key the same as a typed one', () => {
    const typed = vectors.cases.find((c) => c.name === 'minted')!
    const pasted = vectors.cases.find((c) => c.name === 'trailing_newline')!
    expect(pasted.raw).not.toBe(typed.raw)
    expect(pasted.hash).toBe(typed.hash)
  })
})

describe('minting', () => {
  it('produces the shape the vector states', () => {
    const minted = mintKey()
    expect(minted.raw.startsWith(vectors.format.public_prefix)).toBe(true)
    expect(minted.raw).toHaveLength(vectors.format.public_prefix.length + vectors.format.key_bytes * 2)
    expect(minted.raw.slice(vectors.format.public_prefix.length)).toMatch(/^[0-9a-f]+$/)
    expect(minted.id).toMatch(new RegExp(`^${vectors.format.id_prefix}[0-9a-f]+$`))
    expect(minted.id).toHaveLength(vectors.format.id_prefix.length + vectors.format.id_bytes * 2)
  })

  it('stores a hash of the key and never the key', () => {
    const minted = mintKey()
    expect(minted.hash).toHaveLength(64)
    expect(minted.hash).toBe(hashKey(minted.raw))
    expect(minted.hash).not.toContain(minted.raw.slice(-16))
  })

  it('shows enough of the key to name it and not enough to guess it', () => {
    const minted = mintKey()
    expect(minted.prefix).toHaveLength(KEY_PREFIX_LEN)
    expect(minted.raw.startsWith(minted.prefix)).toBe(true)
    expect(minted.raw.length - minted.prefix.length).toBeGreaterThan(32)
  })

  it('does not repeat', () => {
    const raws = new Set(Array.from({ length: 500 }, () => mintKey().raw))
    expect(raws.size).toBe(500)
  })
})
