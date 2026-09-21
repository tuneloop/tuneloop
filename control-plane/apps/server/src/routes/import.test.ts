/**
 * Pasting a configuration document.
 *
 * Through `app.inject()` and a real Postgres, because the properties worth
 * testing are all about what is in the database afterwards: that a re-import
 * keeps credentials nothing else could restore, that a refused document leaves
 * no trace, and that the order a person wrote their tiers in is the order the
 * ladder has.
 *
 * The documents here are written as JSON, which the fake parser reads and the
 * real one would read identically -- JSON is a subset of YAML. The YAML-shaped
 * failures (indentation, duplicate keys) live with the parser, in Rust.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let member: Session

/** Everything the old `router.config.yaml` could say, in one document. */
const FULL = {
  providers: [
    {
      id: 'anthropic',
      wire: 'anthropic_messages',
      allow_client_credential: true,
      base_url: 'https://api.anthropic.com',
      models: [
        'claude-opus-5',
        {
          id: 'claude-haiku-4-5',
          supports_adaptive_thinking: false,
          supports_effort: false,
          supports_mid_conversation_system: false,
          supports_native_structured_output: true,
          max_input_tokens: 200000,
        },
        'claude-*',
      ],
    },
    {
      id: 'bedrock',
      wire: 'anthropic_messages',
      transport: 'bedrock',
      region: 'us-east-1',
      models: [
        {
          id: 'bedrock-claude-opus-5',
          upstream_id: 'us.anthropic.claude-opus-5',
          context_1m: true,
          supports_native_structured_output: false,
        },
      ],
    },
    {
      id: 'opencode-go',
      wire: 'anthropic_messages',
      base_url: 'https://opencode.ai/zen/go',
      optional: true,
      billing: 'subscription',
      price_list: 'opencode-go',
      strip_path_prefix: '/v1',
      models: [{ id: 'opencode-go-kimi-k3', upstream_id: 'kimi-k3' }],
    },
  ],
  routing: {
    model_id: 'tuneloop-auto',
    default_tier: 't3',
    horizon_calls: 3,
    output_tokens_per_call: 350,
    switch_threshold_usd: 0,
    health_cooldown_ms: 60000,
    tiers: [
      { id: 't1', options: [{ model: 'claude-haiku-4-5' }, { model: 'bedrock-claude-opus-5' }] },
      { id: 't3', options: [{ model: 'claude-opus-5' }] },
    ],
    rules: [
      { match: { harness_prompt: ['security_monitor', 'conversation_title'] }, tier: 't1' },
      { match: { task_type: ['coding:explore', 'writing:*'] }, tier: 't1' },
    ],
  },
  classifier: { model: 'claude-haiku-4-5', timeout_ms: 1200 },
}

function importDoc(session: Session, document: unknown, extra: Record<string, unknown> = {}) {
  return as(h.app, session, {
    method: 'POST',
    url: '/api/config/import',
    payload: { source: JSON.stringify(document), ...extra },
  })
}

async function draft(session: Session = owner) {
  const res = await as(h.app, session, { method: 'GET', url: '/api/config/draft' })
  return res.json() as {
    rows: {
      providers: Array<{
        id: string
        providerKey: string
        credentialSet: boolean
        position: number
        models: Array<{ modelId: string; position: number }>
      }>
      tiers: Array<{ tierId: string; position: number; options: Array<{ model: string; position: number }> }>
      rules: Array<{ tierId: string }>
      routing: { defaultTier: string; classifierModel: string | null } | null
    }
    compiled: Record<string, unknown>
  }
}

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@import.test', orgName: 'Import Inc' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@import.test', role: 'member' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

beforeEach(() => {
  h.validator.verdict = { ok: true, errors: [] }
  h.validator.unavailable = false
})

describe('a whole document', () => {
  it('lands in the rows and compiles back to what was pasted', async () => {
    const res = await importDoc(owner, FULL)
    expect(res.statusCode).toBe(200)

    const { compiled } = await draft()
    // The document the gateway would be handed, rebuilt from the rows. It is
    // the *canonical* form -- the compiler states `transport` on every
    // provider, where a hand-written file may leave the default implicit -- so
    // the comparison is against what a second import would produce, which is
    // the property that matters: nothing was lost on the way into the rows.
    const again = await importDoc(owner, compiled)
    expect(again.statusCode).toBe(200)
    const second = await draft()
    expect(second.compiled).toEqual(compiled)
  })

  it('keeps every fact the document stated', async () => {
    await importDoc(owner, FULL)
    const { compiled } = await draft()
    const providers = compiled.providers as Array<Record<string, unknown>>

    const anthropic = providers.find((p) => p.id === 'anthropic')!
    expect(anthropic.allow_client_credential).toBe(true)
    const models = anthropic.models as unknown[]
    expect(models[0]).toBe('claude-opus-5')
    expect(models[2]).toBe('claude-*')
    expect(models[1]).toMatchObject({
      id: 'claude-haiku-4-5',
      supports_effort: false,
      supports_native_structured_output: true,
      max_input_tokens: 200000,
    })
    // Never stated, so it must not appear at all: emitting `false` would
    // invent a restriction and emitting `true` a permission.
    expect(models[1]).not.toHaveProperty('supports_adaptive_thinking_typo')
    expect(Object.keys(models[1] as object)).not.toContain('context_1m')

    const bedrock = providers.find((p) => p.id === 'bedrock')!
    expect(bedrock).toMatchObject({ transport: 'bedrock', region: 'us-east-1' })

    const go = providers.find((p) => p.id === 'opencode-go')!
    expect(go).toMatchObject({
      optional: true,
      billing: 'subscription',
      price_list: 'opencode-go',
      strip_path_prefix: '/v1',
    })

    expect(compiled.classifier).toMatchObject({ model: 'claude-haiku-4-5', timeout_ms: 1200 })
  })

  /**
   * `TBD.md`: *"Ordering is stored but cannot be changed after creation"* --
   * the tier order is the escalation rank and the option order is the fallback
   * sequence, and nothing could set a position after a row was created. A
   * document has an order, so importing one sets it.
   */
  it('takes its order from the document, for providers, tiers and options', async () => {
    await importDoc(owner, FULL)
    const { rows } = await draft()
    expect(rows.providers.map((p) => p.providerKey)).toEqual(['anthropic', 'bedrock', 'opencode-go'])
    expect(rows.tiers.map((t) => t.tierId)).toEqual(['t1', 't3'])
    expect(rows.tiers[0]!.options.map((o) => o.model)).toEqual([
      'claude-haiku-4-5',
      'bedrock-claude-opus-5',
    ])

    // Reversed, and the rows follow rather than keeping the first order.
    const reversed = {
      ...FULL,
      providers: [...FULL.providers].reverse(),
      routing: { ...FULL.routing, tiers: [...FULL.routing.tiers].reverse() },
    }
    expect((await importDoc(owner, reversed)).statusCode).toBe(200)
    const after = await draft()
    expect(after.rows.providers.map((p) => p.providerKey)).toEqual([
      'opencode-go',
      'bedrock',
      'anthropic',
    ])
    expect(after.rows.tiers.map((t) => t.tierId)).toEqual(['t3', 't1'])
  })
})

describe('credentials', () => {
  /** The property that makes re-importing an edited document usable at all:
   * material is the one thing a document cannot carry and cannot restore. */
  it('survive a re-import, and a removed provider takes its own with it', async () => {
    await importDoc(owner, FULL)
    const before = await draft()
    const anthropic = before.rows.providers.find((p) => p.providerKey === 'anthropic')!
    const sealed = await as(h.app, owner, {
      method: 'POST',
      url: `/api/providers/${anthropic.id}/credential`,
      payload: { kind: 'api_key', key: 'sk-ant-EXAMPLE' },
    })
    expect(sealed.statusCode).toBe(200)

    // A second import of the same document, with an edit somewhere else.
    const edited = {
      ...FULL,
      providers: FULL.providers.map((p) =>
        p.id === 'anthropic' ? { ...p, models: ['claude-opus-5'] } : p,
      ),
    }
    expect((await importDoc(owner, edited)).statusCode).toBe(200)

    const after = await draft()
    const same = after.rows.providers.find((p) => p.providerKey === 'anthropic')!
    expect(same.credentialSet).toBe(true)
    // Same row, so nothing pointing at it moved either.
    expect(same.id).toBe(anthropic.id)
    expect(same.models.map((m) => m.modelId)).toEqual(['claude-opus-5'])
  })

  it('are reported as missing rather than silently absent', async () => {
    const res = await importDoc(owner, {
      providers: [{ id: 'fresh', wire: 'anthropic_messages', base_url: 'https://x.test', models: ['m'] }],
    })
    expect(res.statusCode).toBe(200)
    expect((res.json() as { warnings: string[] }).warnings.join(' ')).toContain('fresh')
  })

  /** Matching `POST /api/providers/:id`: discarding material somebody pasted
   * is not a repair, so the conflict is refused rather than resolved. */
  it('refuse a transport the held credential cannot serve', async () => {
    await importDoc(owner, {
      providers: [
        { id: 'flip', wire: 'anthropic_messages', base_url: 'https://x.test', models: ['m'] },
      ],
    })
    const { rows } = await draft()
    const flip = rows.providers.find((p) => p.providerKey === 'flip')!
    await as(h.app, owner, {
      method: 'POST',
      url: `/api/providers/${flip.id}/credential`,
      payload: { kind: 'api_key', key: 'sk-EXAMPLE' },
    })

    const res = await importDoc(owner, {
      providers: [
        { id: 'flip', wire: 'anthropic_messages', transport: 'bedrock', region: 'us-east-1', models: ['m'] },
      ],
    })
    expect(res.statusCode).toBe(409)
    expect((res.json() as { error: string }).error).toContain('flip')
    // And nothing moved.
    const after = await draft()
    expect(after.rows.providers.find((p) => p.providerKey === 'flip')!.credentialSet).toBe(true)
  })
})

describe('nothing is written unless everything is', () => {
  /**
   * **Reported, not enforced**, and the reason is the ordinary case rather
   * than an edge one: a pre-R5 file's bedrock provider has no credential until
   * somebody sets one, and it cannot be set on a provider that does not exist.
   * Refusing here would make pasting the file this feature is for impossible.
   * Publish is the gate, and an import never touches a published version.
   */
  it('writes a document the validator refuses, and says so', async () => {
    h.validator.verdict = {
      ok: false,
      errors: [{ kind: 'MissingCredential', message: 'provider `bedrock` names no credential' }],
    }
    const res = await importDoc(owner, {
      providers: [{ id: 'other', wire: 'anthropic_messages', base_url: 'https://y.test', models: ['m'] }],
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { validation: { ok: boolean; errors: unknown[] } }
    expect(body.validation.ok).toBe(false)
    expect(body.validation.errors).toHaveLength(1)

    // Written, so the next thing a person does is set the credential rather
    // than paste the document again.
    const after = await draft()
    expect(after.rows.providers.map((p) => p.providerKey)).toEqual(['other'])
  })

  /** Half a document is never written, whatever the validator thinks of the
   * whole. A constraint violation is the one thing that still rolls back. */
  it('rolls back a document the database refuses, writing none of it', async () => {
    await importDoc(owner, FULL)
    const before = await draft()

    const res = await importDoc(owner, {
      providers: [
        { id: 'twin', wire: 'anthropic_messages', base_url: 'https://a.test', models: ['m'] },
        { id: 'twin', wire: 'anthropic_messages', base_url: 'https://b.test', models: ['m'] },
      ],
    })
    expect(res.statusCode).toBe(422)
    expect((res.json() as { error: string }).error).toContain('unique')

    const after = await draft()
    expect(after.rows.providers.map((p) => p.providerKey)).toEqual(
      before.rows.providers.map((p) => p.providerKey),
    )
  })

  it('writes nothing on a dry run, and says what it would have produced', async () => {
    await importDoc(owner, FULL)
    const before = await draft()

    const res = await importDoc(owner, { providers: [] }, { dryRun: true })
    expect(res.statusCode).toBe(200)
    const body = res.json() as {
      dryRun: boolean
      validation: { ok: boolean }
      compiled: { providers: unknown[] }
    }
    expect(body.dryRun).toBe(true)
    expect(body.compiled.providers).toHaveLength(0)
    // The preview is a real write that was rolled back, so its verdict is the
    // verdict applying would have produced rather than a second opinion.
    expect(body.validation.ok).toBe(true)

    const after = await draft()
    expect(after.rows.providers).toHaveLength(before.rows.providers.length)
  })

  it('refuses a document that parses to nothing it can act on', async () => {
    const res = await importDoc(owner, { classifier: { model: 'x' } })
    expect(res.statusCode).toBe(422)
  })
})

describe('sections', () => {
  it('leaves providers alone when only routing is pasted', async () => {
    await importDoc(owner, FULL)
    const before = await draft()

    const res = await importDoc(owner, {
      routing: {
        model_id: 'tuneloop-auto',
        default_tier: 't1',
        tiers: [{ id: 't1', options: [{ model: 'claude-opus-5' }] }],
      },
    })
    expect(res.statusCode).toBe(200)

    const after = await draft()
    expect(after.rows.providers.map((p) => p.providerKey)).toEqual(
      before.rows.providers.map((p) => p.providerKey),
    )
    expect(after.rows.tiers.map((t) => t.tierId)).toEqual(['t1'])
    expect(after.rows.rules).toHaveLength(0)
    // The classifier was on the old routing row and the new document does not
    // name one, so it goes -- routing is one section and arrived whole.
    expect(after.rows.routing!.classifierModel).toBeNull()
  })

  it('leaves routing alone when only providers are pasted', async () => {
    await importDoc(owner, FULL)
    const res = await importDoc(owner, {
      providers: [
        { id: 'anthropic', wire: 'anthropic_messages', base_url: 'https://api.anthropic.com', models: ['claude-opus-5'] },
      ],
    })
    expect(res.statusCode).toBe(200)
    const after = await draft()
    expect(after.rows.providers).toHaveLength(1)
    expect(after.rows.routing!.defaultTier).toBe('t3')
    expect(after.rows.tiers.map((t) => t.tierId)).toEqual(['t1', 't3'])
  })
})

describe('refusals a person can act on', () => {
  it('reports a parse failure as a 400 with a place to look', async () => {
    const res = await as(h.app, owner, {
      method: 'POST',
      url: '/api/config/import',
      payload: { source: 'providers: [' },
    })
    expect(res.statusCode).toBe(400)
    const body = res.json() as { stage: string; location: { line: number } | null }
    expect(body.stage).toBe('parse')
    expect(body.location?.line).toBe(1)
  })

  it('names the unknown key rather than refusing the document in general', async () => {
    const res = await importDoc(owner, {
      providers: [
        {
          id: 'anthropic',
          wire: 'anthropic_messages',
          base_url: 'https://api.anthropic.com',
          models: [{ id: 'claude-opus-5', supports_efort: false }],
        },
      ],
    })
    expect(res.statusCode).toBe(422)
    const body = res.json() as { error: string; stage: string }
    expect(body.stage).toBe('plan')
    expect(body.error).toContain('supports_efort')
  })

  it('answers 503 when the gateway is unreachable, without touching anything', async () => {
    await importDoc(owner, FULL)
    h.validator.unavailable = true
    const res = await importDoc(owner, { providers: [] })
    expect(res.statusCode).toBe(503)
    h.validator.unavailable = false
    expect((await draft()).rows.providers.length).toBeGreaterThan(0)
  })

  it('refuses a member, who may read the configuration and not replace it', async () => {
    const res = await importDoc(member, { providers: [] })
    expect(res.statusCode).toBe(403)
  })

  it('refuses a caller with no session', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/config/import',
      payload: { source: '{}' },
    })
    expect(res.statusCode).toBe(401)
  })
})
