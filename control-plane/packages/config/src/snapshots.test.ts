/**
 * The checked-in fixture has not drifted from what the compiler writes today.
 *
 * `crates/core/data/compiled-snapshots.json` is the only thing checking that
 * the TypeScript compiler and the Rust validator agree about a document, and it
 * is checked in rather than generated during the Rust build -- Rust has no
 * business running `tsx`. A checked-in artefact is one that can go stale, so
 * this fails the moment the compiler would produce something different, and
 * names the command that fixes it.
 *
 * The same shape as `sealed-vectors.json` and for the same reason.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { FIXTURE_PATH, fixtureContents } from '../../../scripts/emit-snapshots'
import { snapshotCases } from './snapshots'

describe('the compiled-snapshot fixture', () => {
  it('matches what the compiler would write now', () => {
    const onDisk = readFileSync(FIXTURE_PATH, 'utf8')
    expect(onDisk, 'the fixture is stale -- run `pnpm emit-snapshots` in control-plane/ and commit the result').toBe(
      fixtureContents(),
    )
  })

  it('carries the facts the Rust side checks, not only a verdict', () => {
    // A verdict-only fixture cannot see a compiler that writes providers in
    // the wrong order or an alias's options reversed: both are still valid,
    // and both change which account a bare name bills.
    for (const snapshot of snapshotCases()) {
      expect(snapshot.facts, snapshot.name).toBeDefined()
    }
    const both = snapshotCases().find((c) => c.name === 'hand_written_alias')!
    expect(both.facts.providers.map((p) => p.id)).toEqual(['anthropic', 'bedrock'])
    expect(both.facts.aliases[0]!.options).toEqual(['bedrock/claude-opus-5', 'anthropic/claude-opus-5'])
  })

  it('covers at least fifteen distinct refusals', () => {
    const refusals = snapshotCases()
      .map((c) => c.expect)
      .filter((k) => k !== 'ok')
    expect(new Set(refusals).size).toBe(refusals.length)
    expect(refusals.length).toBeGreaterThanOrEqual(15)
  })
})
