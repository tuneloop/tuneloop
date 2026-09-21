/**
 * The sealer, and the vector both languages read.
 *
 * The Rust side has its own copy of most of these
 * (`crates/core/src/sealed.rs`), which is the point rather than a duplication:
 * the properties are claims about a *format*, and a format checked in only one
 * language is a format one language can move. What is here and not there is the
 * drift test -- Rust has no business running `tsx`, so the checked-in file is
 * the seam, and this is what says it is current.
 */
import { readFileSync } from 'node:fs'
import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import { VECTOR_PATH, vectorContents } from '../../../scripts/emit-vectors'
import {
  MasterKey,
  MasterKeyError,
  SealError,
  credentialKeyVersion,
  openCredential,
  sealChecked,
  sealCredential,
  sealedLegs,
  type SealedCredential,
} from './sealed'
import { VECTOR_KEY, vectors } from './vectors'

const key = () => MasterKey.fromHex(VECTOR_KEY)

describe('the checked-in vector', () => {
  it('matches what this sealer would write now', () => {
    expect(
      readFileSync(VECTOR_PATH, 'utf8'),
      'the vector is stale -- run `pnpm emit-vectors` in control-plane/ and commit the result',
    ).toBe(vectorContents())
  })

  it('opens every blob case under its own AAD', () => {
    for (const c of vectors().cases) {
      expect(key().open(c, c.aad), c.name).toBe(c.plaintext)
    }
  })

  it('seals an empty plaintext to exactly the tag', () => {
    // The tag is appended, not separate: with no body, the whole ciphertext is
    // the tag. This is the length arithmetic with nothing else in the way.
    const empty = vectors().cases.find((c) => c.name === 'empty_plaintext')!
    expect(empty.ciphertext).toHaveLength(32)
  })

  it('pins the derived validator token', () => {
    for (const { label, token } of vectors().tokens) {
      expect(key().deriveToken(label), label).toBe(token)
    }
  })

  it('keeps every credential envelope openable leg by leg', () => {
    for (const c of vectors().credentials) {
      const opened = openCredential(key(), c.aad, c.credential)
      const legs =
        opened.kind === 'api_key'
          ? { key: opened.key }
          : opened.kind === 'bedrock_bearer'
            ? { token: opened.token }
            : {
                access_key: opened.accessKey,
                secret_key: opened.secretKey,
                ...(opened.sessionToken ? { session_token: opened.sessionToken } : {}),
              }
      expect(legs, c.name).toEqual(c.plaintext)
    }
  })
})

describe('the organization binding', () => {
  /**
   * The one guarantee the crypto makes about tenancy. Everything else about
   * isolation is a `where org_id = $1`; this is what holds when a row is lifted
   * out of one organization and written into another's.
   */
  it('refuses a blob sealed for another organization', () => {
    const sealed = key().seal('sk-org-a', 'org_a')
    expect(() => key().open(sealed, 'org_b')).toThrow(SealError)
    expect(key().open(sealed, 'org_a')).toBe('sk-org-a')
  })

  it('refuses a whole credential sealed for another organization', () => {
    const credential = sealCredential(key(), 'org_alpha', {
      kind: 'aws',
      accessKey: 'AKIA-alpha',
      secretKey: 'secret-alpha',
      sessionToken: null,
    })
    expect(() => openCredential(key(), 'org_beta', credential)).toThrow(
      /the sealed access key would not open/,
    )
    expect(openCredential(key(), 'org_alpha', credential)).toEqual({
      kind: 'aws',
      accessKey: 'AKIA-alpha',
      secretKey: 'secret-alpha',
      sessionToken: null,
    })
  })

  it('refuses a blob the vector sealed for another organization', () => {
    // Across the seam rather than within it: this blob was produced by an
    // earlier run and checked in.
    const other = vectors().cases.find((c) => c.name === 'other_org')!
    expect(() => key().open(other, 'org_2abc')).toThrow(SealError)
    expect(key().open(other, 'org_9zzz')).toBe('sk-other-org')
  })
})

describe('failures are distinguished', () => {
  it('names the key version rather than failing as authentication', () => {
    // Rotation is a schedule, not a transaction. A blob from the previous key
    // reported as an authentication failure makes the first rotation look like
    // a total compromise.
    const sealed = MasterKey.fromHex(VECTOR_KEY, { version: 2 }).seal('sk-a', 'org_1')
    expect(sealed.key_version).toBe(2)
    try {
      key().open(sealed, 'org_1')
      expect.unreachable('a version mismatch must be refused')
    } catch (err) {
      expect((err as SealError).reason).toBe('key_version')
      expect((err as SealError).message).toMatch(/version 2/)
    }
  })

  it('separates a truncated column from a wrong key', () => {
    const good = key().seal('sk-a', 'org_1')
    const reason = (sealed: Parameters<MasterKey['open']>[0]) => {
      try {
        key().open(sealed, 'org_1')
        return 'opened'
      } catch (err) {
        return (err as SealError).reason
      }
    }
    expect(reason({ ...good, nonce: '0011' })).toBe('nonce_size')
    expect(reason({ ...good, ciphertext: '00112233' })).toBe('too_short')
    expect(reason({ ...good, ciphertext: 'zz'.repeat(20) })).toBe('not_hex')
  })

  it('refuses a flipped bit in the body or the tag', () => {
    for (const index of [0, -1]) {
      const sealed = key().seal('sk-a', 'org_1')
      const bytes = Buffer.from(sealed.ciphertext, 'hex')
      const at = index < 0 ? bytes.length - 1 : index
      bytes[at] = (bytes[at] ?? 0) ^ 0x01
      expect(() => key().open({ ...sealed, ciphertext: bytes.toString('hex') }, 'org_1')).toThrow(
        /authentication failed/,
      )
    }
  })

  it('refuses a key that is not thirty-two bytes', () => {
    expect(() => MasterKey.fromHex('abcd')).toThrow(MasterKeyError)
    expect(() => MasterKey.fromHex('zz'.repeat(32))).toThrow(/not valid hex/)
    // Whitespace from a heredoc'd secret is the common operational slip.
    expect(() => MasterKey.fromHex(`  ${VECTOR_KEY}\n`)).not.toThrow()
  })

  it('does not open under a different key', () => {
    const sealed = key().seal('sk-a', 'org_1')
    expect(() => MasterKey.fromHex('ab'.repeat(32)).open(sealed, 'org_1')).toThrow(
      /authentication failed/,
    )
  })
})

describe('the key itself', () => {
  it('never prints its material, however it is formatted', () => {
    // It lives in the app's deps for the life of the process, and Fastify's
    // logger serializes what it is handed.
    const k = key()
    for (const rendered of [JSON.stringify(k), inspect(k), `${k}`, inspect({ configKey: k })]) {
      expect(rendered).not.toContain('0001020304')
      expect(rendered).toContain('REDACTED')
    }
  })

  it('draws a fresh nonce every time', () => {
    // Repeating one under a single key is the one mistake GCM does not survive.
    const k = key()
    const nonces = new Set(Array.from({ length: 64 }, () => k.seal('same', 'org_1').nonce))
    expect(nonces.size).toBe(64)
  })
})

describe('whole credentials', () => {
  it('round-trips every kind', () => {
    const k = key()
    const inputs = [
      { kind: 'api_key', key: 'sk-ant-1' },
      { kind: 'bedrock_bearer', token: 'bedrock-1' },
      { kind: 'aws', accessKey: 'AKIA1', secretKey: 'secret1', sessionToken: 'session1' },
      { kind: 'aws', accessKey: 'AKIA2', secretKey: 'secret2', sessionToken: null },
    ] as const
    for (const input of inputs) {
      expect(openCredential(k, 'org_x', sealChecked(k, 'org_x', input)), input.kind).toEqual(input)
    }
  })

  it('omits an absent session token rather than sealing an empty one', () => {
    // Rust skips serializing `None` and signs without one. An empty string
    // would sign *with* a blank token, which AWS refuses in a way that names
    // nothing useful.
    const sealed = sealCredential(key(), 'org_x', {
      kind: 'aws',
      accessKey: 'AKIA',
      secretKey: 'secret',
      sessionToken: null,
    })
    expect(Object.keys(sealed).sort()).toEqual(['access_key', 'kind', 'secret_key'])
    expect(sealedLegs(sealed)).toHaveLength(2)
  })

  it('walks every leg, so nothing reads a subset', () => {
    const triple = sealCredential(key(), 'org_x', {
      kind: 'aws',
      accessKey: 'AKIA',
      secretKey: 'secret',
      sessionToken: 'session',
    })
    expect(sealedLegs(triple).map((l) => l.leg)).toEqual(['access key', 'secret key', 'session token'])
  })

  it('reports the key version a rotation would sweep on', () => {
    const k = MasterKey.fromHex(VECTOR_KEY, { version: 4 })
    expect(credentialKeyVersion(sealCredential(k, 'org_x', { kind: 'api_key', key: 'sk' }))).toBe(4)

    // A half-rotated credential -- nothing writes one today -- must read as
    // still needing work rather than as done.
    const mixed = sealCredential(k, 'org_x', {
      kind: 'aws',
      accessKey: 'A',
      secretKey: 'B',
      sessionToken: null,
    }) as Extract<SealedCredential, { kind: 'aws' }>
    mixed.access_key.key_version = 1
    expect(credentialKeyVersion(mixed)).toBe(1)
  })

  it('refuses a credential that does not survive the round trip', () => {
    // `sealChecked` cannot tell that the gateway holds a different key -- both
    // sides round-trip under their own. What it catches is this module
    // disagreeing with itself, which is why the check is here and not a
    // comment saying it cannot happen.
    const broken = MasterKey.fromHex(VECTOR_KEY)
    // Seal under one key, open under another: the shape of an internal
    // disagreement, forced from outside.
    const sealed = sealCredential(MasterKey.fromHex('cd'.repeat(32)), 'org_x', {
      kind: 'api_key',
      key: 'sk',
    })
    expect(() => openCredential(broken, 'org_x', sealed)).toThrow(/would not open/)
  })
})
