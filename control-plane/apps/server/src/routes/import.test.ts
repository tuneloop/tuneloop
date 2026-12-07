/**
 * Pasting a configuration document.
 *
 * Through `app.inject()` and a real Postgres, because the properties worth
 * testing are all about what is in the database afterwards: that a re-import
 * keeps credentials nothing else could restore, that a refused document leaves
 * no trace, and that the order a person wrote each list in is the order its
 * fallbacks are tried in.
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

/**
 * Everything a typed document can say, in one. An untyped one goes through the
 * gateway's converter first; the fake here refuses it, and the real converter
 * is pinned by `crates/core/src/convert.rs` against `legacy-config.yaml`.
 */
const FULL = {
  providers: [
    { id: 'anthropic', type: 'anthropic-subscription', models: ['claude-opus-5', 'claude-haiku-4-5'] },
    { id: 'bedrock', type: 'bedrock', region: 'us-east-1', models: ['claude-opus-5'] },
    { id: 'metered', type: 'anthropic-platform', models: ['claude-sonnet-5'] },
  ],
  aliases: [{ id: 'opus', options: [{ model: 'bedrock/claude-opus-5' }, { model: 'anthropic/claude-opus-5' }] }],
  routing: {
    model_id: 'tuneloop-auto',
    default: ['anthropic/claude-opus-5', 'bedrock/claude-opus-5'],
    bare_alias_fallback: 'same_billing',
    horizon_calls: 3,
    output_tokens_per_call: 350,
    switch_threshold_usd: 0,
    health_cooldown_ms: 60000,
    rules: [
      { match: { harness_prompt: ['security_monitor', 'conversation_title'] }, models: ['anthropic/claude-haiku-4-5'] },
      {
        match: { task_type: ['coding:explore', 'writing:*'] },
        models: ['anthropic/claude-haiku-4-5', 'anthropic/claude-opus-5'],
      },
    ],
  },
  classifier: { model: 'anthropic/claude-haiku-4-5', timeout_ms: 1200 },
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
      defaultModels: Array<{ model: string; position: number }>
      rules: Array<{ models: Array<{ model: string; position: number }> }>
      routing: { classifierModel: string | null } | null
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
    // The document the gateway would be handed, rebuilt from the rows, and
    // imported again: nothing was lost on the way into the rows.
    const again = await importDoc(owner, compiled)
    expect(again.statusCode).toBe(200)
    const second = await draft()
    expect(second.compiled).toEqual(compiled)
  })

  it('keeps every fact the document stated', async () => {
    await importDoc(owner, FULL)
    const { compiled } = await draft()
    // Everything but the `routing:` block's fallback key, which the rows keep
    // apart and the compiler writes back beside the ladder.
    expect(compiled.providers).toEqual(FULL.providers)
    expect(compiled.aliases).toEqual(FULL.aliases)
    expect(compiled.routing).toEqual(FULL.routing)
    expect(compiled.classifier).toEqual(FULL.classifier)
  })

  it('refuses an untyped provider the converter does not recognise, at the convert stage', async () => {
    const res = await importDoc(owner, {
      providers: [{ id: 'local', wire: 'anthropic_messages', base_url: 'http://127.0.0.1:8000' }],
    })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ stage: 'convert', path: 'providers.0' })
  })

  it('reports what converting did', async () => {
    h.validator.conversionNotes = ['Converted to provider types: `anthropic` is `anthropic-subscription`.']
    try {
      const res = await importDoc(owner, FULL)
      expect((res.json() as { warnings: string[] }).warnings[0]).toContain('Converted to provider types')
    } finally {
      h.validator.conversionNotes = []
    }
  })

  /**
   * `TBD.md`: *"Ordering is stored but cannot be changed after creation"* --
   * a list's order is its fallback sequence, and nothing could set a position
   * after a row was created. A document has an order, so importing one sets it.
   */
  it('takes its order from the document, for providers and every list', async () => {
    await importDoc(owner, FULL)
    const { rows } = await draft()
    expect(rows.providers.map((p) => p.providerKey)).toEqual(['anthropic', 'bedrock', 'metered'])
    expect(rows.defaultModels.map((m) => m.model)).toEqual(['anthropic/claude-opus-5', 'bedrock/claude-opus-5'])
    expect(rows.rules[1]!.models.map((m) => m.model)).toEqual(['anthropic/claude-haiku-4-5', 'anthropic/claude-opus-5'])

    // Reversed, and the rows follow rather than keeping the first order.
    const reversed = {
      ...FULL,
      providers: [...FULL.providers].reverse(),
      routing: {
        ...FULL.routing,
        default: [...FULL.routing.default].reverse(),
        rules: FULL.routing.rules.map((rule) => ({ ...rule, models: [...rule.models].reverse() })),
      },
    }
    expect((await importDoc(owner, reversed)).statusCode).toBe(200)
    const after = await draft()
    expect(after.rows.providers.map((p) => p.providerKey)).toEqual(['metered', 'bedrock', 'anthropic'])
    expect(after.rows.defaultModels.map((m) => m.model)).toEqual(['bedrock/claude-opus-5', 'anthropic/claude-opus-5'])
    expect(after.rows.rules[1]!.models.map((m) => m.model)).toEqual([
      'anthropic/claude-opus-5',
      'anthropic/claude-haiku-4-5',
    ])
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
      providers: FULL.providers.map((p) => (p.id === 'anthropic' ? { ...p, models: ['claude-opus-5'] } : p)),
    }
    expect((await importDoc(owner, edited)).statusCode).toBe(200)

    const after = await draft()
    const same = after.rows.providers.find((p) => p.providerKey === 'anthropic')!
    expect(same.credentialSet).toBe(true)
    // Same row, so nothing pointing at it moved either.
    expect(same.id).toBe(anthropic.id)
    expect(same.models.map((m) => m.modelId)).toEqual(['claude-opus-5'])
  })

  it("are reported as missing, except where the type forwards the caller's own", async () => {
    const res = await importDoc(owner, {
      providers: [
        { id: 'fresh', type: 'anthropic-platform', models: ['claude-opus-5'] },
        { id: 'forwarded', type: 'anthropic-subscription', models: ['claude-opus-5'] },
      ],
    })
    expect(res.statusCode).toBe(200)
    const warnings = (res.json() as { warnings: string[] }).warnings.join(' ')
    expect(warnings).toContain('fresh')
    expect(warnings).not.toContain('forwarded')
  })

  /** Matching `POST /api/providers/:id`: discarding material somebody pasted
   * is not a repair, so the conflict is refused rather than resolved. */
  it('refuse a type whose transport the held credential cannot serve', async () => {
    await importDoc(owner, {
      providers: [{ id: 'flip', type: 'anthropic-platform', models: ['claude-opus-5'] }],
    })
    const { rows } = await draft()
    const flip = rows.providers.find((p) => p.providerKey === 'flip')!
    await as(h.app, owner, {
      method: 'POST',
      url: `/api/providers/${flip.id}/credential`,
      payload: { kind: 'api_key', key: 'sk-EXAMPLE' },
    })

    const res = await importDoc(owner, {
      providers: [{ id: 'flip', type: 'bedrock', region: 'us-east-1', models: ['claude-opus-5'] }],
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
      providers: [{ id: 'other', type: 'anthropic-platform', models: ['claude-opus-5'] }],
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
        { id: 'twin', type: 'anthropic-platform', models: ['claude-opus-5'] },
        { id: 'twin', type: 'anthropic-subscription', models: ['claude-opus-5'] },
      ],
    })
    expect(res.statusCode).toBe(422)
    expect((res.json() as { error: string }).error).toContain('unique')

    const after = await draft()
    expect(after.rows.providers.map((p) => p.providerKey)).toEqual(before.rows.providers.map((p) => p.providerKey))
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
    const res = await importDoc(owner, {})
    expect(res.statusCode).toBe(400)
  })
})

describe('sections', () => {
  it('leaves providers alone when only routing is pasted', async () => {
    await importDoc(owner, FULL)
    const before = await draft()

    const res = await importDoc(owner, {
      routing: {
        model_id: 'tuneloop-auto',
        default: ['anthropic/claude-opus-5'],
      },
    })
    expect(res.statusCode).toBe(200)

    const after = await draft()
    expect(after.rows.providers.map((p) => p.providerKey)).toEqual(before.rows.providers.map((p) => p.providerKey))
    expect(after.rows.defaultModels.map((m) => m.model)).toEqual(['anthropic/claude-opus-5'])
    expect(after.rows.rules).toHaveLength(0)
    // The classifier was on the old routing row and the new document does not
    // name one, so it goes -- routing is one section and arrived whole.
    expect(after.rows.routing!.classifierModel).toBeNull()
  })

  it('leaves routing alone when only providers are pasted', async () => {
    await importDoc(owner, FULL)
    const res = await importDoc(owner, {
      providers: [{ id: 'anthropic', type: 'anthropic-subscription', models: ['claude-opus-5'] }],
    })
    expect(res.statusCode).toBe(200)
    const after = await draft()
    expect(after.rows.providers).toHaveLength(1)
    // Nor are the aliases, which are their own section.
    expect(after.compiled.aliases).toEqual(FULL.aliases)
    expect(after.rows.defaultModels.map((m) => m.model)).toEqual(['anthropic/claude-opus-5', 'bedrock/claude-opus-5'])
    expect(after.rows.rules).toHaveLength(2)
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
        { id: 'anthropic', type: 'anthropic-platform', models: ['claude-opus-5'], base_url: 'https://x.test' },
      ],
    })
    expect(res.statusCode).toBe(422)
    const body = res.json() as { error: string; stage: string }
    expect(body.stage).toBe('plan')
    expect(body.error).toContain('base_url')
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

  it('refuses a signals-only import with a 409 when active routing rules match on signals', async () => {
    await importDoc(owner, FULL)
    const res = await importDoc(owner, {
      signals: [{ name: 'task_type', method: 'llm', values: [{ name: 'coding:explore' }] }],
    })
    expect(res.statusCode).toBe(409)
    expect((res.json() as { error: string }).error).toMatch(/include `routing:`/)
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
