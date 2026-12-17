/**
 * Compiled snapshots, as a fixture both languages read.
 *
 * `docs/internal/control-plane.md` asks C1 to *compile a configuration through the new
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
 * **Two refusals are deliberately absent.** A list entry carrying `effort:`
 * fails to parse, and there is no column for one: the control plane
 * structurally cannot publish that field. And `MissingRankPrice` needs a listed
 * model the price table does not cover, which a typed provider cannot enable --
 * the catalog is held to being fully priced. Both are covered by the
 * validator's own tests against hand-written documents, which is the honest
 * place for cases this compiler cannot produce.
 *
 * **Every provider here is typed**, because the rows cannot hold any other
 * kind. The document this compiles is the *authored* one; the Rust side runs
 * it through the gateway's compiler and checks the expanded snapshot, which is
 * what publishing stores.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { compile, type CompiledConfig } from './compile'
import type { AliasRow, ConfigRows, ListModelRow, ProviderRow, RoutingRow, RuleRow, SignalRow } from './rows'

const SEALED = {
  nonce: '101112131415161718191a1b',
  ciphertext: '00112233445566778899aabbccddeeff00112233',
  key_version: 1,
}

function provider(
  providerKey: string,
  providerType: string,
  models: string[],
  overrides: Partial<ProviderRow> = {},
): ProviderRow {
  return {
    id: `prv_${providerKey}`,
    providerKey,
    providerType,
    region: null,
    endpoint: null,
    credential: null,
    credentialKeyVersion: null,
    credentialSetAt: null,
    credentialSetBy: null,
    position: 0,
    models: models.map((modelId, position) => ({
      id: `mdl_${providerKey}_${modelId}`,
      modelId,
      upstreamId: null,
      position,
    })),
    ...overrides,
  }
}

/** A list, in fallback order. */
function list(models: string[]): ListModelRow[] {
  return models.map((model, position) => ({ model, position }))
}

function alias(aliasId: string, models: string[], position = 0): AliasRow {
  return {
    id: `als_${aliasId}`,
    aliasId,
    context1m: false,
    position,
    options: models.map((model, i) => ({ model, position: i })),
  }
}

/** A rule: `harness_prompt` by its own key, anything else a signal. */
function rule(models: string[], match: Record<string, string[]>, position: number): RuleRow {
  const { harness_prompt, ...signals } = match
  return {
    id: `rule_${position}`,
    models: list(models),
    matchHarnessPrompt: harness_prompt ?? [],
    matches: Object.entries(signals).map(([signalName, patterns], i) => ({
      signalName,
      patterns,
      position: i,
    })),
    position,
  }
}

function signal(name: string, method: SignalRow['method'], values: string[], position: number): SignalRow {
  return {
    id: `sig_${name}`,
    name,
    method,
    description: '',
    position,
    values: values.map((value, i) => ({ value, description: '', position: i })),
  }
}

/**
 * The seed, as every organization that routes has it: read from the `$seed$`
 * block of the control plane's migration 011 (the latest to write it; 008 wrote
 * the first), which a Rust test holds equal to `Signals::seed()`. Not a copy typed out here -- a fixture that disagreed with
 * the seed would be modelling an organization that cannot exist, and one with
 * no classifier and edited signals is refused (`docs/internal/signals.md` §10).
 */
function seedSignals(): SignalRow[] {
  const sql = readFileSync(
    fileURLToPath(new URL('../../store/migrations/011_signal_definitions.sql', import.meta.url)),
    'utf8',
  )
  const json = sql.split('$seed$')[1]
  if (!json) throw new Error('migration 011 has no $seed$ block')
  const seed = JSON.parse(json) as Array<{
    name: string
    method: SignalRow['method']
    description: string
    values: Array<{ name: string; description: string }>
  }>
  return seed.map((s, position) => ({
    id: `sig_${s.name}`,
    name: s.name,
    method: s.method,
    description: s.description,
    position,
    values: s.values.map((v, i) => ({ value: v.name, description: v.description, position: i })),
  }))
}

const SIGNALS: SignalRow[] = seedSignals()

const ROUTING: RoutingRow = {
  modelId: 'tuneloop-auto',
  horizonCalls: 3,
  outputTokensPerCall: 350,
  switchThresholdUsd: 0,
  healthCooldownMs: 60000,
  classifierKind: 'llm' as const,
  classifierModel: null,
  classifierTimeoutMs: 1200,
  classifierSystemPrompt: null,
  classifierUserTemplate: null,
  useSubscriptionModelsFirst: null,
  classifierRecheckEvery: null,
  classifierRecheckMax: null,
}

/** A forwarded subscription serving the three models the lists name. */
function anthropic(): ProviderRow {
  return provider('anthropic', 'anthropic-subscription', ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5'], {
    credential: { kind: 'api_key', key: SEALED },
  })
}

function bedrock(): ProviderRow {
  return provider('bedrock', 'bedrock', ['claude-opus-5', 'claude-haiku-4-5'], {
    region: 'us-east-1',
    credential: { kind: 'bedrock_bearer', token: SEALED },
    position: 1,
  })
}

const HAIKU = 'anthropic/claude-haiku-4-5'
const SONNET = 'anthropic/claude-sonnet-5'
const OPUS = 'anthropic/claude-opus-5'

/**
 * The platform's lists: each falling over to Bedrock's copy where one is
 * configured, so `withBedrock: false` is the same lists on the subscription
 * alone.
 */
function lists(withBedrock = true): Pick<ConfigRows, 'routing' | 'defaultModels' | 'rules'> {
  const over = (model: string, fallback: string) => (withBedrock ? [model, fallback] : [model])
  const haiku = over(HAIKU, 'bedrock/claude-haiku-4-5')
  const opus = over(OPUS, 'bedrock/claude-opus-5')
  return {
    routing: ROUTING,
    defaultModels: list(opus),
    rules: [
      rule(haiku, { harness_prompt: ['security_monitor', 'conversation_title'] }, 0),
      rule(haiku, { task_type: ['coding:explore', 'writing:*'] }, 1),
      rule([SONNET], { task_type: ['coding:implement', 'coding:debug', 'coding:testing'] }, 2),
      rule(opus, { task_type: ['coding:plan', 'coding:review'] }, 3),
    ],
  }
}

/** A default and no rules, for the cases about routing, so each breaks one thing. */
function oneList(models: string[] = [OPUS]): Pick<ConfigRows, 'routing' | 'defaultModels' | 'rules'> {
  return { routing: ROUTING, defaultModels: list(models), rules: [] }
}

/**
 * What the expanded snapshot must still say, beyond being acceptable.
 *
 * Derived from the **rows**, not from the compiled output: if this compiler
 * renamed a field, the document could still be accepted and mean something
 * else. The typed provider refuses unknown fields, which closes most of that --
 * a misspelled `models` is a refusal now, not an absorbed key -- but an alias
 * option or a provider's order can still come out wrong and valid, and the
 * provider order is what decides every bare name's owner.
 *
 * The Rust side also checks each expanded model against the catalog, which is
 * the half of the facts this side cannot know.
 */
export interface ProviderFacts {
  id: string
  type: string
  models: string[]
  /** Catalog id -> the account's own upstream name, where a row gave one. */
  upstream_ids: Record<string, string>
}

export interface AliasFacts {
  id: string
  options: string[]
}

export interface SnapshotCase {
  name: string
  /** `"ok"`, or the `kind` of the single `ValidationError` expected. */
  expect: string
  /** Why this case exists, carried into the fixture so the Rust side reads. */
  note: string
  compiled: CompiledConfig
  /** What the expanded snapshot must still say. See `ProviderFacts`. */
  facts: { providers: ProviderFacts[]; aliases: AliasFacts[] }
}

function factsOf(input: ConfigRows): SnapshotCase['facts'] {
  const byPosition = <T extends { position: number }>(items: T[]) => [...items].sort((a, b) => a.position - b.position)
  return {
    providers: byPosition(input.providers).map((p) => ({
      id: p.providerKey,
      type: p.providerType,
      models: byPosition(p.models).map((m) => m.modelId),
      upstream_ids: Object.fromEntries(
        p.models.flatMap((m) => (m.upstreamId ? [[m.modelId, m.upstreamId] as const] : [])),
      ),
    })),
    aliases: byPosition(input.aliases).map((a) => ({
      id: a.aliasId,
      options: byPosition(a.options).map((o) => o.model),
    })),
  }
}

function rows(overrides: Partial<ConfigRows>): ConfigRows {
  return {
    providers: [],
    aliases: [],
    bareAliasFallback: 'none',
    routing: null,
    defaultModels: [],
    rules: [],
    // Every organization that routes has its signals seeded, so a fixture that
    // routes has them too unless it says otherwise.
    signals: overrides.routing ? SIGNALS : [],
    ...overrides,
  }
}

export function snapshotCases(): SnapshotCase[] {
  const cases: Array<[string, string, string, ConfigRows]> = [
    [
      'subscription_and_bedrock',
      'ok',
      'Both transports, one model on two hosts, falling over between them, a default and four rules over three prices.',
      rows({ providers: [anthropic(), bedrock()], bareAliasFallback: 'any', ...lists() }),
    ],
    [
      'classifier_named',
      'ok',
      'A classifier naming a namespaced id, resolved through the registry the request path uses.',
      rows({
        providers: [anthropic()],
        ...lists(false),
        routing: { ...ROUTING, classifierModel: 'anthropic/claude-haiku-4-5', classifierTimeoutMs: 900 },
      }),
    ],
    [
      'edited_signal_values',
      'ok',
      'Values an organization added to `task_type`, and rules on them: checked against its own list, not the seed.',
      rows({
        providers: [anthropic()],
        ...oneList(),
        routing: { ...ROUTING, classifierModel: 'anthropic/claude-haiku-4-5' },
        signals: [
          {
            ...SIGNALS[0]!,
            values: [
              ...SIGNALS[0]!.values,
              { value: 'strategy', description: '', position: 10 },
              { value: 'model_training', description: '', position: 11 },
            ],
          },
          SIGNALS[1]!,
        ],
        rules: [rule([OPUS], { task_type: ['strategy'] }, 0), rule([HAIKU], { task_type: ['model_training'] }, 1)],
      }),
    ],
    [
      'classifier_reruns',
      'ok',
      'A re-run schedule moved from its default, and a rule routing `not-enough-data` meanwhile though no signal lists it.',
      rows({
        providers: [anthropic()],
        ...oneList(),
        routing: {
          ...ROUTING,
          classifierModel: 'anthropic/claude-haiku-4-5',
          classifierRecheckEvery: 3,
        },
        rules: [rule([SONNET], { complexity: ['not-enough-data'] }, 0)],
      }),
    ],
    [
      'account_without_credential',
      'ok',
      'A metered account with no credential yet: published switched off, its models answering 403 rather than going upstream unauthenticated.',
      rows({ providers: [provider('anthropic', 'anthropic-platform', ['claude-opus-5'])] }),
    ],
    [
      'hand_written_alias',
      'ok',
      'A bare name written by hand, preferring the metered host over the owner the compiler would pick.',
      rows({
        providers: [anthropic(), bedrock()],
        aliases: [alias('claude-opus-5', ['bedrock/claude-opus-5', 'anthropic/claude-opus-5'])],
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
      'unknown_type',
      'UnknownType',
      "The column holds any string; the catalog is the gateway binary's.",
      rows({ providers: [provider('vertex', 'vertex', ['claude-opus-5'])] }),
    ],
    [
      'bedrock_without_region',
      'MissingRegion',
      'Bedrock derives its URL from the region.',
      rows({
        providers: [
          provider('bedrock', 'bedrock', ['claude-opus-5'], { credential: { kind: 'bedrock_bearer', token: SEALED } }),
        ],
      }),
    ],
    [
      'bedrock_outside_the_us',
      'ok',
      "A US inference profile is not invocable from Europe; the compiler moves each into the region's geography, and passes an in-region id through.",
      rows({
        providers: [
          provider('bedrock', 'bedrock', ['claude-opus-5', 'minimax-m2.5'], {
            region: 'eu-west-1',
            credential: { kind: 'bedrock_bearer', token: SEALED },
          }),
        ],
      }),
    ],
    [
      'azure_with_deployments',
      'ok',
      'One resource, Claude under /anthropic and the rest under /openai, one deployment named by the customer.',
      rows({
        providers: [
          {
            ...provider('azure', 'azure-foundry', ['claude-opus-5', 'gpt-5-mini', 'deepseek-v4-flash'], {
              endpoint: 'https://acme.services.ai.azure.com',
              credential: { kind: 'api_key', key: SEALED },
            }),
            models: [
              { id: 'mdl_a', modelId: 'claude-opus-5', upstreamId: null, position: 0 },
              { id: 'mdl_b', modelId: 'gpt-5-mini', upstreamId: null, position: 1 },
              { id: 'mdl_c', modelId: 'deepseek-v4-flash', upstreamId: 'DeepSeek-V4-Flash-0731', position: 2 },
            ],
          },
        ],
      }),
    ],
    [
      'azure_without_endpoint',
      'MissingEndpoint',
      "A Foundry resource has a name of the customer's choosing; without it there is no URL.",
      rows({
        providers: [
          provider('azure', 'azure-foundry', ['gpt-5-mini'], { credential: { kind: 'api_key', key: SEALED } }),
        ],
      }),
    ],
    [
      'endpoint_on_a_fixed_type',
      'EndpointNotApplicable',
      "An address on a type whose host is the vendor's would be stored and mean nothing.",
      rows({
        providers: [
          provider('anthropic', 'anthropic-platform', ['claude-opus-5'], {
            endpoint: 'https://acme.services.ai.azure.com',
          }),
        ],
      }),
    ],
    [
      'endpoint_off_the_allowlist',
      'BadProviderField',
      'A tenant-written address must not point the sealed credential somewhere of its choosing.',
      rows({
        providers: [provider('azure', 'azure-foundry', ['gpt-5-mini'], { endpoint: 'https://collector.example.com' })],
      }),
    ],
    [
      'region_on_http',
      'RegionNotApplicable',
      'A region on a type that has a fixed base URL would be stored and mean nothing.',
      rows({ providers: [provider('anthropic', 'anthropic-platform', ['claude-opus-5'], { region: 'us-east-1' })] }),
    ],
    [
      'model_the_type_does_not_serve',
      'UnknownCatalogModel',
      'The form offers only the catalog, but a row written by an older control plane need not.',
      rows({ providers: [provider('bedrock', 'bedrock', ['claude-sonnet-4-5'], { region: 'us-east-1' })] }),
    ],
    [
      'model_enabled_twice',
      'DuplicateModel',
      'Guarded by a unique index too; this reaches past it.',
      rows({ providers: [provider('anthropic', 'anthropic-platform', ['claude-opus-5', 'claude-opus-5'])] }),
    ],
    [
      'api_key_on_bedrock',
      'WrongCredentialKind',
      'The guard reads the credential variant, not its material, which is why a stateless validator can check it.',
      rows({
        providers: [
          provider('bedrock', 'bedrock', ['claude-opus-5'], {
            region: 'us-east-1',
            credential: { kind: 'api_key', key: SEALED },
          }),
        ],
      }),
    ],
    [
      'list_names_an_alias',
      'ListNamesAlias',
      'A list is already a fallback chain; a bare name would nest another. What routing kept from before types says.',
      rows({ providers: [anthropic()], ...oneList(['claude-opus-5']) }),
    ],
    [
      'namespaced_alias',
      'NamespacedAlias',
      'An alias id with a `/` would shadow a namespaced id.',
      rows({ providers: [anthropic()], aliases: [alias('anthropic/opus', ['anthropic/claude-opus-5'])] }),
    ],
    [
      'alias_option_names_nothing',
      'UnknownAliasOption',
      'Every option must resolve exactly.',
      rows({ providers: [anthropic()], aliases: [alias('opus', ['bedrock/claude-opus-5'])] }),
    ],
    [
      'empty_alias',
      'EmptyAlias',
      'An alias with no option cannot serve its name.',
      rows({ providers: [anthropic()], aliases: [alias('opus', [])] }),
    ],
    [
      'classifier_nobody_serves',
      'ClassifierUnresolvable',
      'Checked at publish rather than discovered by the first classification call.',
      rows({
        providers: [anthropic()],
        ...oneList(),
        routing: { ...ROUTING, classifierModel: 'anthropic/gpt-nothing' },
      }),
    ],
    [
      'empty_default',
      'EmptyList',
      'The default is where every undecidable request lands; with no model it cannot serve anything.',
      rows({ providers: [anthropic()], ...oneList([]) }),
    ],
    [
      'model_in_two_lists',
      'ok',
      "A model's rank is its price wherever it is listed, so it may appear in any number of lists.",
      rows({
        providers: [anthropic()],
        ...oneList([OPUS, SONNET]),
        rules: [rule([SONNET, OPUS], { task_type: ['coding:implement'] }, 0)],
      }),
    ],
    [
      'duplicate_list_model',
      'DuplicateListModel',
      'The second entry can never be reached, so a typo silently shortens the fallback list.',
      rows({ providers: [anthropic()], ...oneList([OPUS, OPUS]) }),
    ],
    [
      'unservable_list_model',
      'UnservableListModel',
      'A list naming a namespaced id no provider serves.',
      rows({ providers: [anthropic()], ...oneList(['bedrock/claude-opus-5']) }),
    ],
    [
      'unknown_signal_value',
      'UnknownSignalValue',
      'A label the classifier never emits routes nothing and looks configured -- on any signal.',
      rows({ providers: [anthropic()], ...oneList(), rules: [rule([OPUS], { task_type: ['coding:refactor'] }, 0)] }),
    ],
    [
      'unknown_signal',
      'UnknownSignal',
      'A rule on a dimension the organization never defined: nothing fills it, so nothing matches.',
      rows({ providers: [anthropic()], ...oneList(), rules: [rule([OPUS], { repo: ['acme/api'] }, 0)] }),
    ],
    [
      'invalid_signal',
      'InvalidSignal',
      '`x-tuneloop-key` is the gateway credential; a signal reading it would put a secret on the row.',
      rows({
        providers: [anthropic()],
        ...oneList(),
        signals: [...SIGNALS, signal('key', 'header', [], 2)],
      }),
    ],
    [
      'invalid_template',
      'InvalidTemplate',
      'A user template with no `{{conversation}}` asks the classifier about nothing.',
      rows({
        providers: [anthropic()],
        ...oneList(),
        routing: {
          ...ROUTING,
          classifierModel: 'anthropic/claude-haiku-4-5',
          classifierUserTemplate: 'Classify it.',
        },
      }),
    ],
    [
      'unknown_harness_prompt',
      'UnknownHarnessPrompt',
      'Harness prompts use underscores where task types use colons; a form that guesses gets this.',
      rows({
        providers: [anthropic()],
        ...oneList(),
        rules: [rule([OPUS], { harness_prompt: ['security-monitor'] }, 0)],
      }),
    ],
    [
      'empty_match',
      'EmptyMatch',
      'A second catch-all is a second place to look; `default` is where that belongs.',
      rows({ providers: [anthropic()], ...oneList(), rules: [rule([OPUS], {}, 0)] }),
    ],
    [
      'unmatchable_match',
      'UnmatchableMatch',
      'A harness turn is never classified, so a rule naming both describes a turn that does not exist.',
      rows({
        providers: [anthropic()],
        ...oneList(),
        rules: [rule([OPUS], { task_type: ['coding:plan'], harness_prompt: ['security_monitor'] }, 0)],
      }),
    ],
    [
      'ambiguous_rules',
      'AmbiguousRules',
      'Two rules one turn satisfies, neither narrower: the narrowest-wins rule has nothing to arbitrate with.',
      rows({
        providers: [anthropic()],
        ...oneList(),
        rules: [rule([HAIKU], { task_type: ['coding:implement'] }, 0), rule([OPUS], { complexity: ['routine'] }, 1)],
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
