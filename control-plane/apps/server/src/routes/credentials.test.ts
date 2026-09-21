/**
 * Sealing a provider's credential, and the three properties
 * `docs/control-plane.md` asks C2 to verify by name.
 *
 * *Assert no API response contains plaintext or ciphertext* is the first test
 * below, and it is written as a sweep over every route that can answer with a
 * provider rather than as an assertion on one of them -- the rule is "no API
 * path returns a credential", and a test that named one path would be true of
 * that path and silent about the next one somebody adds.
 *
 * *Assert a wrong-kind credential is refused at publish* is covered twice, on
 * purpose and at two altitudes. The authoritative refusal is the validator's
 * `WrongCredentialKind`, which is checked against the real Rust validator by
 * `crates/core/data/compiled-snapshots.json`; a fake validator here could only
 * assert that this file believes what it was told to. What *is* worth checking
 * here is the plumbing around it -- that the document handed over carries the
 * kind, and that a refusal writes nothing -- plus the earlier refusal at the
 * form, which is this side's own.
 *
 * *Assert a credential sealed for org A fails to open under org B's AAD* reads
 * the stored blob out of the database and tries it both ways, because the
 * property is about the material rather than about a route.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MasterKey, openCredential, sealCredential, type SealedCredential } from '@tuneloop/cp-config'
import { as, createHarness, inviteAndAccept, signup, TEST_CONFIG_KEY, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let member: Session
let other: Session

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@seal.test', orgName: 'Seal Co' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@seal.test', role: 'member' })
  other = await signup(h.app, { email: 'owner@rival-seal.test', orgName: 'Rival Seal Co' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

beforeEach(() => {
  h.validator.verdict = { ok: true, errors: [] }
  h.validator.unavailable = false
  h.validator.seen = []
})

async function addProvider(
  session: Session,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const res = await as(h.app, session, {
    method: 'POST',
    url: '/api/providers',
    payload: {
      providerKey: `p${Math.random().toString(36).slice(2, 8)}`,
      wire: 'anthropic_messages',
      transport: 'http',
      baseUrl: 'https://api.anthropic.com',
      ...overrides,
    },
  })
  if (res.statusCode !== 201) throw new Error(`provider failed: ${res.statusCode} ${res.body}`)
  return (res.json() as { id: string }).id
}

function setCredential(session: Session, providerId: string, payload: Record<string, unknown>) {
  return as(h.app, session, {
    method: 'POST',
    url: `/api/providers/${providerId}/credential`,
    payload,
  })
}

/** The blob as it actually sits in the row -- nothing serves this. */
async function storedCredential(providerId: string): Promise<SealedCredential | null> {
  const row = await h.db.get<{ credential: SealedCredential | null }>(
    `SELECT credential FROM org_providers WHERE id = $1`,
    [providerId],
  )
  return row?.credential ?? null
}

describe('a credential never comes back', () => {
  it('appears in no response, as plaintext or as ciphertext', async () => {
    const SECRET = 'sk-ant-api03-DO-NOT-LEAK-THIS-ONE'
    const providerId = await addProvider(owner)
    const set = await setCredential(owner, providerId, { kind: 'api_key', key: SECRET })
    expect(set.statusCode).toBe(200)

    // Read the ciphertext out of the database, so the sweep below looks for the
    // exact bytes that were stored rather than for something shaped like them.
    const stored = await storedCredential(providerId)
    expect(stored?.kind).toBe('api_key')
    const ciphertext = (stored as Extract<SealedCredential, { kind: 'api_key' }>).key.ciphertext
    expect(ciphertext.length).toBeGreaterThan(32)

    const bodies = [set.body]
    for (const url of ['/api/config/draft', '/api/config/versions', '/api/config/vocabulary']) {
      const res = await as(h.app, owner, { method: 'GET', url })
      expect(res.statusCode, url).toBe(200)
      bodies.push(res.body)
    }
    for (const url of ['/api/config/validate', '/api/config/publish']) {
      const res = await as(h.app, owner, { method: 'POST', url, payload: {} })
      bodies.push(res.body)
    }
    // A member reads the same surface, so it is swept too.
    bodies.push((await as(h.app, member, { method: 'GET', url: '/api/config/draft' })).body)

    for (const body of bodies) {
      expect(body).not.toContain(SECRET)
      expect(body).not.toContain(ciphertext)
      // The nonce alone is not material, but it is half of a blob and there is
      // no reason for it to travel either.
      expect(body).not.toContain(
        (stored as Extract<SealedCredential, { kind: 'api_key' }>).key.nonce,
      )
    }
  })

  it('serves the provider as credentialSet, with its kind and key version', async () => {
    const providerId = await addProvider(owner)
    await setCredential(owner, providerId, { kind: 'api_key', key: 'sk-visible-state' })

    const draft = await as(h.app, owner, { method: 'GET', url: '/api/config/draft' })
    const provider = (draft.json() as any).rows.providers.find((p: any) => p.id === providerId)
    expect(provider.credentialSet).toBe(true)
    expect(provider.credentialKind).toBe('api_key')
    expect(provider.credentialKeyVersion).toBe(1)
    expect(provider).not.toHaveProperty('credential')
  })

  it('previews the compiled document with the shape kept and the material gone', async () => {
    // A preview that dropped the whole `credential` key would quietly disagree
    // with the snapshot about how many legs a provider has.
    const providerId = await addProvider(owner, { transport: 'bedrock', region: 'us-east-1', baseUrl: null })
    await setCredential(owner, providerId, {
      kind: 'aws',
      accessKey: 'AKIA-preview',
      secretKey: 'secret-preview',
      sessionToken: 'session-preview',
    })

    const draft = await as(h.app, owner, { method: 'GET', url: '/api/config/draft' })
    const rows = (draft.json() as any).rows.providers.find((p: any) => p.id === providerId)
    const compiled = (draft.json() as any).compiled.providers.find(
      (p: any) => p.id === rows.providerKey,
    )
    expect(compiled.credential).toEqual({
      kind: 'aws',
      access_key: '<sealed>',
      secret_key: '<sealed>',
      session_token: '<sealed>',
    })
  })
})

describe('the organization binding', () => {
  it('seals under the organization id, so another org cannot open it', async () => {
    const providerId = await addProvider(owner)
    await setCredential(owner, providerId, { kind: 'api_key', key: 'sk-belongs-to-owner' })
    const stored = (await storedCredential(providerId))!

    const key = MasterKey.fromHex(TEST_CONFIG_KEY)
    expect(openCredential(key, owner.orgId, stored)).toEqual({
      kind: 'api_key',
      key: 'sk-belongs-to-owner',
    })
    // The same blob, the same key, a different organization. This is the one
    // thing the crypto contributes to isolation; everything else is `where
    // org_id = $1`.
    expect(() => openCredential(key, other.orgId, stored)).toThrow(/would not open/)
  })

  it('refuses to touch another organization\'s provider', async () => {
    const providerId = await addProvider(owner)
    for (const url of [
      `/api/providers/${providerId}/credential`,
      `/api/providers/${providerId}/credential/delete`,
    ]) {
      const res = await as(h.app, other, {
        method: 'POST',
        url,
        payload: { kind: 'api_key', key: 'sk-not-yours' },
      })
      expect(res.statusCode, url).toBe(404)
    }
    // And the original is untouched.
    expect(await storedCredential(providerId)).toBeNull()
  })

  it('refuses a member, before it looks the provider up', async () => {
    const providerId = await addProvider(owner)
    const res = await setCredential(member, providerId, { kind: 'api_key', key: 'sk-member' })
    expect(res.statusCode).toBe(403)
    expect(await storedCredential(providerId)).toBeNull()
  })
})

describe('the kind has to fit the transport', () => {
  it('refuses an API key on a bedrock provider at the form', async () => {
    // The authority is the validator's `WrongCredentialKind`, checked against
    // the real Rust one by the compiled-snapshot fixture. This is the same
    // rule, said earlier, so the message lands on the field.
    const providerId = await addProvider(owner, {
      transport: 'bedrock',
      region: 'us-east-1',
      baseUrl: null,
    })
    const res = await setCredential(owner, providerId, { kind: 'api_key', key: 'sk-wrong-kind' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/bedrock provider expects a Bedrock bearer token, or an AWS access key/)
    expect(await storedCredential(providerId)).toBeNull()
  })

  it('refuses a bedrock bearer token on an HTTP provider at the form', async () => {
    const providerId = await addProvider(owner)
    const res = await setCredential(owner, providerId, { kind: 'bedrock_bearer', token: 'nope' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/http provider expects an API key/)
  })

  it('carries the kind into the document the validator judges', async () => {
    const providerId = await addProvider(owner, {
      transport: 'bedrock',
      region: 'us-east-1',
      baseUrl: null,
    })
    await setCredential(owner, providerId, { kind: 'bedrock_bearer', token: 'bedrock-tok' })

    await as(h.app, owner, { method: 'POST', url: '/api/config/publish', payload: {} })
    const seen = h.validator.seen.at(-1) as any
    const compiled = seen.providers.find((p: any) => p.credential?.kind === 'bedrock_bearer')
    expect(compiled, 'the validator is handed the real kind').toBeDefined()
    // And the real material, not the preview's placeholder: a document that
    // validated and a document that published would be two documents.
    expect(compiled.credential.token.ciphertext).not.toBe('<sealed>')
  })

  it('refuses a transport change while the wrong kind is held, and keeps the material', async () => {
    const providerId = await addProvider(owner, { providerKey: 'switcher' })
    await setCredential(owner, providerId, { kind: 'api_key', key: 'sk-keep-me' })

    const res = await as(h.app, owner, {
      method: 'POST',
      url: `/api/providers/${providerId}`,
      payload: {
        providerKey: 'switcher',
        wire: 'anthropic_messages',
        transport: 'bedrock',
        region: 'us-east-1',
        baseUrl: null,
      },
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toMatch(/clear the credential first/)

    // Nothing was discarded: the transport is unchanged and the key still opens.
    const stored = (await storedCredential(providerId))!
    expect(openCredential(MasterKey.fromHex(TEST_CONFIG_KEY), owner.orgId, stored)).toEqual({
      kind: 'api_key',
      key: 'sk-keep-me',
    })
  })
})

describe('publishing checks that the material opens', () => {
  /**
   * The gap the validator structurally cannot close.
   *
   * `/internal/config/validate` substitutes a placeholder for every sealed blob,
   * so a credential sealed under a key this deployment no longer holds produces
   * a document the validator accepts and the gateway then refuses -- moving the
   * organization to `Broken` thirty seconds later, in a log nobody is reading.
   * The control plane holds the key and the org id, so it is the side that can
   * answer.
   */
  it('refuses a snapshot whose credential will not open, and writes nothing', async () => {
    const providerId = await addProvider(owner, { providerKey: 'stale-key' })
    // A credential sealed under a key this deployment does not hold: the shape
    // a rotation leaves behind.
    const foreign = sealCredential(MasterKey.fromHex('cd'.repeat(32)), owner.orgId, {
      kind: 'api_key',
      key: 'sk-sealed-elsewhere',
    })
    await h.db.run(
      `UPDATE org_providers SET credential = $2, credential_key_version = 1 WHERE id = $1`,
      [providerId, JSON.stringify(foreign)],
    )

    const before = await as(h.app, owner, { method: 'GET', url: '/api/config/versions' })
    const res = await as(h.app, owner, { method: 'POST', url: '/api/config/publish', payload: {} })
    expect(res.statusCode).toBe(422)
    const errors = res.json().errors as Array<Record<string, unknown>>
    const refusal = errors.find((e) => e.kind === 'CredentialWillNotOpen')
    expect(refusal).toBeDefined()
    expect(refusal!.provider).toBe('stale-key')
    expect(String(refusal!.message)).toMatch(/TUNELOOP_CONFIG_KEY/)

    const after = await as(h.app, owner, { method: 'GET', url: '/api/config/versions' })
    expect(after.body, 'a refused publish writes nothing').toBe(before.body)

    // The dry run says the same thing, so somebody can find out without
    // attempting to publish.
    const dry = await as(h.app, owner, { method: 'POST', url: '/api/config/validate', payload: {} })
    expect(dry.json().ok).toBe(false)
    expect((dry.json().errors as any[]).some((e) => e.kind === 'CredentialWillNotOpen')).toBe(true)

    await h.db.run(
      `UPDATE org_providers SET credential = NULL, credential_key_version = NULL WHERE id = $1`,
      [providerId],
    )
  })

  it('reports one refusal per provider, not one per leg', async () => {
    const providerId = await addProvider(owner, {
      providerKey: 'stale-triple',
      transport: 'bedrock',
      region: 'us-east-1',
      baseUrl: null,
    })
    const foreign = sealCredential(MasterKey.fromHex('ef'.repeat(32)), owner.orgId, {
      kind: 'aws',
      accessKey: 'A',
      secretKey: 'B',
      sessionToken: 'C',
    })
    await h.db.run(
      `UPDATE org_providers SET credential = $2, credential_key_version = 1 WHERE id = $1`,
      [providerId, JSON.stringify(foreign)],
    )

    const res = await as(h.app, owner, { method: 'POST', url: '/api/config/publish', payload: {} })
    const refusals = (res.json().errors as any[]).filter((e) => e.kind === 'CredentialWillNotOpen')
    expect(refusals).toHaveLength(1)

    await h.db.run(
      `UPDATE org_providers SET credential = NULL, credential_key_version = NULL WHERE id = $1`,
      [providerId],
    )
  })

  it('lets a good credential through', async () => {
    const providerId = await addProvider(owner, { providerKey: 'good-key' })
    await setCredential(owner, providerId, { kind: 'api_key', key: 'sk-this-one-opens' })
    const res = await as(h.app, owner, { method: 'POST', url: '/api/config/publish', payload: {} })
    expect(res.statusCode).toBe(201)
  })
})

describe('clearing', () => {
  it('removes the material and the version together', async () => {
    const providerId = await addProvider(owner, { optional: true })
    await setCredential(owner, providerId, { kind: 'api_key', key: 'sk-temporary' })

    const res = await as(h.app, owner, {
      method: 'POST',
      url: `/api/providers/${providerId}/credential/delete`,
      payload: {},
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ credentialSet: false, warning: null })

    const row = await h.db.get<{ credential: unknown; credentialKeyVersion: number | null }>(
      `SELECT credential, credential_key_version AS "credentialKeyVersion"
         FROM org_providers WHERE id = $1`,
      [providerId],
    )
    // The check constraint in 006 refuses a half-cleared row; this asserts the
    // query keeps its side of that bargain rather than relying on the refusal.
    expect(row!.credential).toBeNull()
    expect(row!.credentialKeyVersion).toBeNull()
  })

  it('warns when the provider is not marked optional', async () => {
    // Since R5, `optional:` is the only thing distinguishing "this upstream
    // needs no authentication" from "this account is switched off". Clearing a
    // credential on an unmarked provider produces the first, silently.
    const providerId = await addProvider(owner, { optional: false })
    await setCredential(owner, providerId, { kind: 'api_key', key: 'sk-about-to-go' })
    const res = await as(h.app, owner, {
      method: 'POST',
      url: `/api/providers/${providerId}/credential/delete`,
      payload: {},
    })
    expect(res.json().warning).toMatch(/without authentication/)
  })
})

describe('a deployment with no master key', () => {
  it('reads configuration and refuses to touch credentials', async () => {
    const bare = await createHarness({ configKey: null })
    try {
      const session = await signup(bare.app, { email: 'owner@nokey.test', orgName: 'No Key Co' })
      const created = await as(bare.app, session, {
        method: 'POST',
        url: '/api/providers',
        payload: {
          providerKey: 'anthropic',
          wire: 'anthropic_messages',
          transport: 'http',
          baseUrl: 'https://api.anthropic.com',
        },
      })
      expect(created.statusCode, 'everything else still works').toBe(201)
      const providerId = (created.json() as { id: string }).id

      const res = await as(bare.app, session, {
        method: 'POST',
        url: `/api/providers/${providerId}/credential`,
        payload: { kind: 'api_key', key: 'sk-nowhere-to-put-this' },
      })
      expect(res.statusCode).toBe(503)
      expect(res.json().error).toMatch(/TUNELOOP_CONFIG_KEY/)

      // Publishing too: a snapshot nobody could check the material of is not
      // one to hand the gateway.
      const publish = await as(bare.app, session, {
        method: 'POST',
        url: '/api/config/publish',
        payload: {},
      })
      expect(publish.statusCode).toBe(503)
    } finally {
      await bare.close()
    }
  }, 120_000)
})

describe('what the form accepts', () => {
  it('trims a pasted newline off the material', async () => {
    // A key arrives by paste, and a newline inside an `Authorization` header is
    // refused by the client or rejected upstream -- neither of which names
    // whitespace.
    const providerId = await addProvider(owner)
    await setCredential(owner, providerId, { kind: 'api_key', key: '  sk-pasted\n' })
    const stored = (await storedCredential(providerId))!
    expect(openCredential(MasterKey.fromHex(TEST_CONFIG_KEY), owner.orgId, stored)).toEqual({
      kind: 'api_key',
      key: 'sk-pasted',
    })
  })

  it('refuses empty material and points at clearing instead', async () => {
    const providerId = await addProvider(owner)
    const res = await setCredential(owner, providerId, { kind: 'api_key', key: '   ' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/clear it instead/)
  })

  it('takes an AWS triple with or without a session token', async () => {
    const key = MasterKey.fromHex(TEST_CONFIG_KEY)
    for (const sessionToken of ['sess-1', null]) {
      const providerId = await addProvider(owner, {
        transport: 'bedrock',
        region: 'us-east-1',
        baseUrl: null,
      })
      const res = await setCredential(owner, providerId, {
        kind: 'aws',
        accessKey: 'AKIA-x',
        secretKey: 'secret-x',
        sessionToken,
      })
      expect(res.statusCode, String(sessionToken)).toBe(200)
      const stored = (await storedCredential(providerId))!
      expect(openCredential(key, owner.orgId, stored)).toEqual({
        kind: 'aws',
        accessKey: 'AKIA-x',
        secretKey: 'secret-x',
        sessionToken,
      })
      // Absent, not sealed-empty: Rust omits `None` and signs without one.
      expect('session_token' in stored).toBe(sessionToken !== null)
    }
  })

  it('refuses a kind nothing knows', async () => {
    const providerId = await addProvider(owner)
    const res = await setCredential(owner, providerId, { kind: 'ssh_key', key: 'x' })
    expect(res.statusCode).toBe(400)
  })
})
