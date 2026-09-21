/**
 * Compiled snapshots, as a fixture both languages read.
 *
 * `docs/control-plane.md` asks C1 to *compile a configuration through the new
 * pipeline and assert the snapshot matches what the Rust validator accepts,
 * then assert each of the ~15 invariants is rejected with the right structured
 * error*. The original wording said to compile the shipped
 * `router.config.yaml`; R5 deleted that file, and what replaced it there was a
 * curated fixture -- one of each shape the hazards live in, rather than eighty
 * models nobody reads. This is the same move.
 *
 * The cases below are compiled by **this** package and checked in at
 * `crates/core/data/compiled-snapshots.json`, where a Rust test runs the real
 * validator over each and asserts the verdict. That is the only thing in this
 * repository that checks the two sides agree about the *document*, the way
 * `sealed-vectors.json` checks they agree about a credential. A compiler that
 * emitted `supports_effort: null` where the field should be omitted, or a
 * mapped entry where a bare string was meant, would pass every test in
 * `compile.test.ts` and fail here.
 *
 * Several of these refusals are guarded in three places -- a database
 * constraint, a zod schema, and the validator. The fixture builds rows
 * directly, so it reaches past the first two. That is the point: the validator
 * is the authority, and the other two are conveniences that attach the message
 * to a field.
 *
 * **One invariant is deliberately absent.** `EffortUnsupported` fires on
 * `effort:` on a tier option, and there is no column for it: the control plane
 * structurally cannot publish that field. It is covered by the validator's own
 * tests against a hand-written document, which is the honest place for a case
 * this compiler cannot produce.
 */
import { compile, type CompiledConfig } from './compile'
import type { ConfigRows, ModelRow, ProviderRow, RoutingRow, RuleRow, TierRow } from './rows'

const SEALED = { nonce: '101112131415161718191a1b', ciphertext: '00112233445566778899aabbccddeeff00112233', key_version: 1 }

function model(modelId: string, overrides: Partial<ModelRow> = {}): ModelRow {
  return {
    id: `mdl_${modelId}`,
    modelId,
    upstreamId: null,
    context1m: false,
    supportsEffort: null,
    supportsAdaptiveThinking: null,
    supportsNativeStructuredOutput: null,
    supportsMidConversationSystem: null,
    reasoningEffortLevels: null,
    maxInputTokens: null,
    position: 0,
    ...overrides,
  }
}

function provider(providerKey: string, overrides: Partial<ProviderRow> = {}): ProviderRow {
  return {
    id: `prv_${providerKey}`,
    providerKey,
    wire: 'anthropic_messages',
    transport: 'http',
    baseUrl: 'https://api.anthropic.com',
    region: null,
    credential: null,
    credentialKeyVersion: null,
    credentialSetAt: null,
    credentialSetBy: null,
    allowClientCredential: false,
    stripPathPrefix: null,
    optional: false,
    billing: 'metered',
    priceList: null,
    position: 0,
    models: [],
    ...overrides,
  }
}

function tier(tierId: string, models: string[], position: number): TierRow {
  return {
    id: `tier_${tierId}`,
    tierId,
    position,
    options: models.map((m, i) => ({ model: m, position: i })),
  }
}

function rule(
  tierId: string,
  match: Partial<Pick<RuleRow, 'matchTaskType' | 'matchHarnessPrompt' | 'matchComplexity'>>,
  position: number,
): RuleRow {
  return {
    id: `rule_${position}`,
    tierId,
    matchTaskType: match.matchTaskType ?? [],
    matchHarnessPrompt: match.matchHarnessPrompt ?? [],
    matchComplexity: match.matchComplexity ?? [],
    position,
  }
}

const ROUTING: RoutingRow = {
  modelId: 'tuneloop-auto',
  defaultTier: 't3',
  horizonCalls: 3,
  outputTokensPerCall: 350,
  switchThresholdUsd: 0,
  healthCooldownMs: 60000,
  classifierModel: null,
  classifierTimeoutMs: 1200,
}

/** One provider serving the three models the ladder names. */
function anthropic(): ProviderRow {
  return provider('anthropic', {
    allowClientCredential: true,
    credential: { kind: 'api_key', key: SEALED },
    models: [
      model('claude-opus-5', { position: 0 }),
      model('claude-sonnet-5', { position: 1 }),
      model('claude-haiku-4-5', {
        position: 2,
        supportsEffort: false,
        supportsAdaptiveThinking: false,
        supportsMidConversationSystem: false,
        supportsNativeStructuredOutput: true,
        maxInputTokens: 200000,
      }),
      model('claude-*', { position: 3 }),
    ],
  })
}

function bedrock(): ProviderRow {
  return provider('bedrock', {
    transport: 'bedrock',
    baseUrl: null,
    region: 'us-east-1',
    credential: { kind: 'bedrock_bearer', token: SEALED },
    position: 1,
    models: [
      model('bedrock-claude-opus-5', {
        position: 0,
        upstreamId: 'us.anthropic.claude-opus-5',
        context1m: true,
      }),
    ],
  })
}

function ladder(): Pick<ConfigRows, 'routing' | 'tiers' | 'rules'> {
  return {
    routing: ROUTING,
    tiers: [
      tier('t1', ['claude-haiku-4-5'], 0),
      tier('t2', ['claude-sonnet-5'], 1),
      tier('t3', ['claude-opus-5'], 2),
    ],
    rules: [
      rule('t1', { matchHarnessPrompt: ['security_monitor', 'conversation_title'] }, 0),
      rule('t1', { matchTaskType: ['coding:explore', 'writing:*'] }, 1),
      rule('t2', { matchTaskType: ['coding:implement', 'coding:debug', 'coding:testing'] }, 2),
      rule('t3', { matchTaskType: ['coding:plan', 'coding:review'] }, 3),
    ],
  }
}

/**
 * What each model entry must still mean once Rust has parsed the document.
 *
 * Derived from the **rows**, not from the compiled output, which is the entire
 * point: if the compiler renames a field, the compiled document still parses --
 * `ModelSpec`'s mapped arm flattens an open-ended capability map, so an
 * unrecognised key is absorbed in silence rather than refused -- and the model
 * quietly loses whatever that field said. A verdict-only fixture cannot see
 * that, because the document is *valid*; it is just no longer the one that was
 * meant.
 *
 * This was not hypothetical. Renaming `upstream_id` to `upstreamId` in the
 * compiler left every case still passing its verdict, with every Bedrock model
 * silently losing its inference-profile id -- which upstream answers with a
 * 404 on the first request.
 */
export interface ModelFacts {
  id: string
  upstream: string | null
  context1m: boolean
  supportsEffort: boolean | null
  supportsAdaptiveThinking: boolean | null
  supportsNativeStructuredOutput: boolean | null
  supportsMidConversationSystem: boolean | null
  reasoningEffortLevels: string[] | null
  maxInputTokens: number | null
}

export interface ProviderFacts {
  id: string
  models: ModelFacts[]
}

export interface SnapshotCase {
  name: string
  /** `"ok"`, or the `kind` of the single `ValidationError` expected. */
  expect: string
  /** Why this case exists, carried into the fixture so the Rust side reads. */
  note: string
  compiled: CompiledConfig
  /** What the parsed document must still say. See `ModelFacts`. */
  facts: ProviderFacts[]
}

function factsOf(input: ConfigRows): ProviderFacts[] {
  return [...input.providers]
    .sort((a, b) => a.position - b.position)
    .map((provider) => ({
      id: provider.providerKey,
      models: [...provider.models]
        .sort((a, b) => a.position - b.position)
        .map((m) => ({
          id: m.modelId,
          upstream: m.upstreamId,
          context1m: m.context1m,
          supportsEffort: m.supportsEffort,
          supportsAdaptiveThinking: m.supportsAdaptiveThinking,
          supportsNativeStructuredOutput: m.supportsNativeStructuredOutput,
          supportsMidConversationSystem: m.supportsMidConversationSystem,
          reasoningEffortLevels: m.reasoningEffortLevels,
          maxInputTokens: m.maxInputTokens,
        })),
    }))
}

function rows(overrides: Partial<ConfigRows>): ConfigRows {
  return { providers: [], routing: null, tiers: [], rules: [], ...overrides }
}

export function snapshotCases(): SnapshotCase[] {
  const cases: Array<[string, string, string, ConfigRows]> = [
    [
      'local_model_server',
      'ok',
      'An HTTP provider with no credential is a local model server needing none, not an omission.',
      rows({ providers: [provider('local', { baseUrl: 'http://127.0.0.1:8000', models: [model('qwen3')] })] }),
    ],
    [
      'full_ladder',
      'ok',
      'Two providers, both transports, a glob, a mapped id, capability flags, a 1M entry, three tiers and four rules.',
      rows({ providers: [anthropic(), bedrock()], ...ladder() }),
    ],
    [
      'classifier_named',
      'ok',
      'A classifier resolving through the same registry the request path uses.',
      rows({
        providers: [anthropic()],
        ...ladder(),
        routing: { ...ROUTING, classifierModel: 'claude-haiku-4-5', classifierTimeoutMs: 900 },
      }),
    ],
    [
      'optional_provider_without_credential',
      'ok',
      'Marked optional and carrying nothing: an account switched off, whose models go unavailable rather than being called unauthenticated.',
      rows({
        providers: [
          provider('zai', { optional: true, baseUrl: 'https://api.z.ai', models: [model('glm-5.3')] }),
        ],
      }),
    ],
    [
      'no_providers',
      'NoProviders',
      'An organization that published before configuring anything.',
      rows({ providers: [] }),
    ],
    [
      'duplicate_provider',
      'DuplicateProvider',
      'Guarded by a unique index too; this reaches past it to the validator.',
      rows({ providers: [anthropic(), { ...anthropic(), id: 'prv_twin', position: 1 }] }),
    ],
    [
      'http_without_base_url',
      'MissingBaseUrl',
      'An HTTP provider has nowhere to send a request.',
      rows({ providers: [provider('anthropic', { baseUrl: null, models: [model('claude-opus-5')] })] }),
    ],
    [
      'bedrock_without_region',
      'MissingRegion',
      'Bedrock derives its URL from the region, so one of the two must be present.',
      rows({
        providers: [
          provider('bedrock', {
            transport: 'bedrock',
            baseUrl: null,
            region: null,
            credential: { kind: 'bedrock_bearer', token: SEALED },
            models: [model('bedrock-claude-opus-5')],
          }),
        ],
      }),
    ],
    [
      'api_key_on_bedrock',
      'WrongCredentialKind',
      'The guard reads the credential variant, not its material, which is why a stateless validator can check it.',
      rows({
        providers: [
          provider('bedrock', {
            transport: 'bedrock',
            baseUrl: null,
            region: 'us-east-1',
            credential: { kind: 'api_key', key: SEALED },
            models: [model('bedrock-claude-opus-5')],
          }),
        ],
      }),
    ],
    [
      'classifier_nobody_serves',
      'ClassifierUnresolvable',
      'Checked at publish rather than discovered by the first classification call.',
      rows({
        providers: [provider('local', { baseUrl: 'http://127.0.0.1:8000', models: [model('qwen3')] })],
        routing: { ...ROUTING, defaultTier: 't1', classifierModel: 'gpt-nothing' },
        tiers: [tier('t1', ['qwen3'], 0)],
        rules: [],
      }),
    ],
    [
      'empty_tier',
      'EmptyTier',
      'A tier with no model cannot serve anything.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', [], 0)],
        rules: [],
      }),
    ],
    [
      'duplicate_tier',
      'DuplicateTier',
      'Two tiers sharing an id make a rule naming it ambiguous.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', ['claude-opus-5'], 0), { ...tier('t1', ['claude-sonnet-5'], 1), id: 'tier_dup' }],
        rules: [],
      }),
    ],
    [
      'unknown_default_tier',
      'UnknownDefaultTier',
      'The tier every undecidable request lands on has to exist.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 'nowhere' },
        tiers: [tier('t1', ['claude-opus-5'], 0)],
        rules: [],
      }),
    ],
    [
      'model_in_two_tiers',
      'ModelInTwoTiers',
      'A model belongs to the first tier listing it, so a duplicate corrupts its rank rather than adding a fallback.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', ['claude-opus-5'], 0), tier('t3', ['claude-opus-5'], 1)],
        rules: [],
      }),
    ],
    [
      'duplicate_tier_option',
      'DuplicateTierOption',
      'The second entry can never be reached, so a typo silently shortens the fallback list to one.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', ['claude-opus-5', 'claude-opus-5'], 0)],
        rules: [],
      }),
    ],
    [
      'unservable_tier_model',
      'UnservableTierModel',
      'A tier naming a model no provider serves.',
      rows({
        providers: [provider('local', { baseUrl: 'http://127.0.0.1:8000', models: [model('qwen3')] })],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', ['glm-5.3'], 0)],
        rules: [],
      }),
    ],
    [
      'routed_id_is_a_provider_model',
      'ModelIdIsAProviderModel',
      'A provider claiming the routed name would serve it instead of routing it.',
      rows({
        providers: [
          provider('local', {
            baseUrl: 'http://127.0.0.1:8000',
            models: [model('qwen3'), model('tuneloop-auto', { position: 1 })],
          }),
        ],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', ['qwen3'], 0)],
        rules: [],
      }),
    ],
    [
      'unknown_rule_tier',
      'UnknownRuleTier',
      'Guarded by a composite foreign key too; this reaches past it.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', ['claude-opus-5'], 0)],
        rules: [rule('t9', { matchTaskType: ['coding:plan'] }, 0)],
      }),
    ],
    [
      'unknown_task_type',
      'UnknownTaskType',
      'A label the classifier never emits routes nothing and looks configured.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', ['claude-opus-5'], 0)],
        rules: [rule('t1', { matchTaskType: ['coding:refactor'] }, 0)],
      }),
    ],
    [
      'unknown_complexity',
      'UnknownComplexity',
      'Same, on the dimension R6 added.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', ['claude-opus-5'], 0)],
        rules: [rule('t1', { matchComplexity: ['gnarly'] }, 0)],
      }),
    ],
    [
      'unknown_harness_prompt',
      'UnknownHarnessPrompt',
      'Harness prompts use underscores where task types use colons; a form that guesses gets this.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', ['claude-opus-5'], 0)],
        rules: [rule('t1', { matchHarnessPrompt: ['security-monitor'] }, 0)],
      }),
    ],
    [
      'empty_match',
      'EmptyMatch',
      'A second catch-all is a second place to look; default_tier is where that belongs.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', ['claude-opus-5'], 0)],
        rules: [rule('t1', {}, 0)],
      }),
    ],
    [
      'unmatchable_match',
      'UnmatchableMatch',
      'A harness turn is never classified, so a rule naming both describes a turn that does not exist.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 't1' },
        tiers: [tier('t1', ['claude-opus-5'], 0)],
        rules: [
          rule('t1', { matchTaskType: ['coding:plan'], matchHarnessPrompt: ['security_monitor'] }, 0),
        ],
      }),
    ],
    [
      'ambiguous_rules',
      'AmbiguousRules',
      'Two rules one turn satisfies, neither narrower: the narrowest-wins rule has nothing to arbitrate with.',
      rows({
        providers: [anthropic()],
        routing: { ...ROUTING, defaultTier: 't3' },
        tiers: [tier('t1', ['claude-haiku-4-5'], 0), tier('t3', ['claude-opus-5'], 1)],
        rules: [
          rule('t1', { matchTaskType: ['coding:implement'] }, 0),
          rule('t3', { matchComplexity: ['routine'] }, 1),
        ],
      }),
    ],
  ]

  return cases.map(([name, expected, note, input]) => ({
    name,
    expect: expected,
    note,
    compiled: compile(input),
    facts: factsOf(input),
  }))
}
