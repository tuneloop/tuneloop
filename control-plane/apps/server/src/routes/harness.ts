/**
 * Route-test harness.
 *
 * One schema per test file, a real Fastify app over it, and `app.inject()` for
 * the requests -- so the guards, the error handler and the cookie plugin are
 * all in the path exactly as they are in production. A test that called the
 * store directly would verify the queries and none of the authorization, which
 * is the half that matters here.
 */
import type { BlobWriter } from '@tuneloop/cp-config/blob-store'
import type { FastifyInstance, InjectOptions } from 'fastify'
import {
  BlobsUnavailable,
  type BlobReader,
  ConversionRefused,
  MasterKey,
  type CustomFetch,
  type FetchedList,
  type PricedCall,
  SourceParseError,
  ValidatorUnavailable,
  type ValidationReport,
  type Validator,
  type Vocabulary,
} from '@tuneloop/cp-config'
import type { DeploymentSandboxProvider, GithubClient } from '@tuneloop/cp-store'
import { createTestDb, type TestDb } from '@tuneloop/cp-store/test-db'
import { buildApp } from '../app'
import type { ImportClient } from '../import-client'

/**
 * A stand-in for the gateway's validator.
 *
 * It answers whatever the test tells it to and records what it was asked. It
 * deliberately does **not** implement any invariant: whether the rules are
 * right is settled against the real thing, in Rust, by
 * `crates/core/data/compiled-snapshots.json`. What these tests check is the
 * plumbing around it -- that a refusal is a 422 and writes nothing, that an
 * unreachable validator is a 503 and writes nothing, and that the document it
 * receives is the compiled one.
 */
export interface FakeValidator extends Validator {
  /** What the next `validate` returns. */
  verdict: ValidationReport
  /** Set to make every call throw `ValidatorUnavailable`. */
  unavailable: boolean
  /** Every document it was handed, newest last. */
  seen: unknown[]
  /** Every source it was asked to parse, newest last. */
  parsed: string[]
  /** Notes the next `convert` reports. */
  conversionNotes: string[]
  /** The fake's price table: USD per token of any kind, by model. A model not in it is unpriced. */
  prices: Record<string, number>
  /** Every list of calls it was asked to price, newest last. */
  priced: PricedCall[][]
  /** What a custom gateway answers, by path; a path not here answers 404. */
  customLists: Record<string, FetchedList>
  /** Every custom fetch it was asked for, newest last. */
  fetched: CustomFetch[]
  /** How many times `reconcile()` was called. */
  reconciles: number
  /** Set to make `reconcile()` alone reject with `ValidatorUnavailable`. */
  failReconcile: boolean
}

const VOCABULARY: Vocabulary = {
  method: ['llm', 'header'],
  reserved_signal_value: 'not-enough-data',
  classifier_defaults: {
    system_prompt: 'You classify user turns.\n\n{{signals}}',
    user_template: '{{conversation}}\n\nClassify the LAST turn only.',
  },
  harness_prompt: [
    'security_monitor',
    'next_prompt_suggestion',
    'conversation_title',
    'slash_command_echo',
    'activity_summary',
    'quota_probe',
    'harness_thread',
    'conversation_summary',
    'away_notification',
    'guardian_review',
    'background_event',
  ],
  wire: ['anthropic_messages', 'openai_responses', 'openai_chat_completions'],
  transport: ['http', 'bedrock'],
  billing: ['metered', 'subscription'],
  credential_kind: ['api_key', 'bedrock_bearer', 'aws'],
  classifier_kind: ['llm', 'decision'],
  reasoning_effort: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  provider_type: [
    {
      id: 'anthropic-subscription',
      transport: 'http',
      billing: 'subscription',
      allow_client_credential: true,
      endpoint_example: null,
      custom_upstream_ids: false,
      models: ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5'],
      decision_models: [],
      decision_only_models: [],
    },
    {
      id: 'anthropic-platform',
      transport: 'http',
      billing: 'metered',
      allow_client_credential: false,
      endpoint_example: null,
      custom_upstream_ids: false,
      models: ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5'],
      decision_models: [],
      decision_only_models: [],
    },
    {
      id: 'bedrock',
      transport: 'bedrock',
      billing: 'metered',
      allow_client_credential: false,
      endpoint_example: null,
      custom_upstream_ids: false,
      models: ['claude-opus-5', 'claude-haiku-4-5'],
      decision_models: [],
      decision_only_models: [],
      allows_added_models: true,
      selectable_wires: ['anthropic_messages', 'openai_responses', 'openai_chat_completions'],
      model_upstreams: {
        'claude-opus-5': 'us.anthropic.claude-opus-5',
        'claude-haiku-4-5': 'us.anthropic.claude-haiku-4-5',
      },
    },
  ],
}

/** What the fake's expanded snapshot carries beyond the document it was sent,
 * so a test can tell which of the two was stored. */
export const EXPANDED_MARKER = '_expanded_by_fake_validator'

export function fakeValidator(): FakeValidator {
  const fake: FakeValidator = {
    verdict: { ok: true, errors: [] },
    unavailable: false,
    seen: [],
    parsed: [],
    conversionNotes: [],
    prices: {},
    priced: [],
    customLists: {},
    fetched: [],
    reconciles: 0,
    failReconcile: false,
    /**
     * An accepting verdict hands back a snapshot, as the real one does: the
     * document it was sent, marked. The real one expands typed providers; this
     * one only has to be distinguishable from what was sent, so a test can
     * tell that publishing stored the validator's document and not its own.
     */
    async validate(compiled) {
      if (fake.unavailable) throw new ValidatorUnavailable('the fake validator is down')
      fake.seen.push(compiled)
      if (!fake.verdict.ok || fake.verdict.compiled) return fake.verdict
      return {
        ...fake.verdict,
        compiled: { ...(compiled as Record<string, unknown>), [EXPANDED_MARKER]: true },
      }
    },
    async vocabulary() {
      if (fake.unavailable) throw new ValidatorUnavailable('the fake validator is down')
      return VOCABULARY
    },
    /**
     * **JSON, because JSON is YAML.**
     *
     * The real parser is `serde_yaml` behind a gateway endpoint, and standing
     * one up per test would test the transport rather than the import. JSON is
     * a strict subset of YAML 1.2, so a test that pastes JSON is pasting a
     * document the real parser would read identically -- which makes this a
     * narrower parser rather than a different one.
     *
     * What it cannot reach is exactly what belongs on the other side: the
     * indentation, the duplicate key, the scalar that looks like a boolean.
     * Those are pinned in `crates/core/src/validate.rs`, by tests that run the
     * parser this stands in for.
     */
    async parseSource(source) {
      if (fake.unavailable) throw new ValidatorUnavailable('the fake validator is down')
      fake.parsed.push(source)
      try {
        return JSON.parse(source) as unknown
      } catch (err) {
        throw new SourceParseError(`could not parse: ${(err as Error).message}`, {
          line: 1,
          column: 1,
        })
      }
    },
    /**
     * Typed documents pass through, as they do in the real converter. It
     * cannot recognise an untyped provider -- that needs the catalog, and is
     * pinned by `crates/core/src/convert.rs` -- so it refuses one, which is
     * the real converter's answer for a host no type matches.
     */
    async convert(document) {
      if (fake.unavailable) throw new ValidatorUnavailable('the fake validator is down')
      const providers = (document as { providers?: unknown[] } | null)?.providers ?? []
      const untyped = providers.findIndex((p) => !(p as { type?: unknown })?.type)
      if (untyped >= 0) {
        throw new ConversionRefused('the fake converter recognises no untyped provider', `providers.${untyped}`)
      }
      return { document, notes: fake.conversionNotes }
    },
    async price(calls) {
      if (fake.unavailable) throw new ValidatorUnavailable('the fake validator is down')
      fake.priced.push(calls)
      return calls.map(({ model, usage: u }) => {
        const rate = fake.prices[model]
        return rate === undefined ? null : rate * (u.input + u.output + u.cacheRead + u.cacheCreate5m + u.cacheCreate1h)
      })
    },
    async fetchCustom(request) {
      if (fake.unavailable) throw new ValidatorUnavailable('the fake validator is down')
      fake.fetched.push(request)
      return fake.customLists[request.path] ?? { status: 404, body: null, problem: null }
    },
    async reconcile() {
      if (fake.unavailable || fake.failReconcile) throw new ValidatorUnavailable('the fake validator is down')
      fake.reconciles += 1
    },
  }
  return fake
}

/**
 * The key the route tests seal under.
 *
 * A real one rather than a stub, so every credential these tests write is
 * material the production sealer produced and the production opener reads. The
 * same throwaway value `crates/core/data/sealed-vectors.json` is built with --
 * it protects a format, not a secret.
 */
export const TEST_CONFIG_KEY = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'

/** Jira for a test that didn't bring one: every call refused, never the network. */
const noJira = (async () => new Response('{}', { status: 599 })) as typeof fetch

export interface Harness {
  app: FastifyInstance
  db: TestDb['db']
  validator: FakeValidator
  configKey: MasterKey
  close(): Promise<void>
}

export async function createHarness(
  options: {
    validator?: FakeValidator | null
    configKey?: MasterKey | null
    github?: GithubClient
    /** Jira's transport, for the connection check; none when absent, so no test reaches a real site. */
    jiraFetch?: typeof fetch
    /** What the deployment offers for sandboxes; none when absent, as with `SANDBOX_PROVIDERS` unset. */
    sandboxProviders?: DeploymentSandboxProvider[]
    /** The deployment's base image; ours when absent, as with `SANDBOX_BASE_IMAGE` unset. */
    defaultBaseImage?: string
    /** The gateway's blob store; none when absent, as with no gateway configured. */
    blobs?: BlobReader
    /** The import client to hand out; none when absent, so no test depends on a build. */
    importClient?: ImportClient | null
    /** The blob store imported repos are written to; none when absent, as with neither variable set. */
    blobWriter?: BlobWriter | null
    maxRepoBundleBytes?: number
    publicGatewayUrl?: string | null
    gatewayUrl?: string | null
    /** Keep signup open for multi-tenant test isolation; pass `false` to test the closed-after-first-org default. */
    openSignup?: boolean
  } = {},
): Promise<Harness> {
  const test = await createTestDb()
  // `null` is a distinct case from "a validator that is down": it is a control
  // plane with no gateway configured at all.
  const validator = options.validator === null ? null : (options.validator ?? fakeValidator())
  // Likewise: `null` is a deployment with no `TUNELOOP_CONFIG_KEY`, which can
  // do everything here except touch credential material.
  const configKey = options.configKey === null ? null : (options.configKey ?? MasterKey.fromHex(TEST_CONFIG_KEY))
  const app = await buildApp({
    db: test.db,
    validator,
    configKey,
    // A test injects over plain HTTP, and a `Secure` cookie would be set but
    // never echoed back -- every authenticated assertion would fail for a
    // reason that has nothing to do with what it is testing.
    cookieSecure: false,
    openSignup: options.openSignup ?? true,
    publicOrigin: 'https://cp.example',
    logLevel: 'silent',
    importClient: options.importClient ?? null,
    ...(options.github ? { github: options.github } : {}),
    jiraFetch: options.jiraFetch ?? noJira,
    ...(options.sandboxProviders ? { sandboxProviders: options.sandboxProviders } : {}),
    ...(options.defaultBaseImage ? { defaultBaseImage: options.defaultBaseImage } : {}),
    ...(options.blobs ? { blobs: options.blobs } : {}),
    ...(options.blobWriter ? { blobWriter: options.blobWriter } : {}),
    ...(options.maxRepoBundleBytes ? { maxRepoBundleBytes: options.maxRepoBundleBytes } : {}),
    ...(options.publicGatewayUrl !== undefined ? { publicGatewayUrl: options.publicGatewayUrl } : {}),
    ...(options.gatewayUrl !== undefined ? { gatewayUrl: options.gatewayUrl } : {}),
  })
  return {
    app,
    db: test.db,
    validator: (validator ?? fakeValidator()) as FakeValidator,
    configKey: configKey ?? MasterKey.fromHex(TEST_CONFIG_KEY),
    async close() {
      await app.close()
      await test.close()
    },
  }
}

/** A logged-in caller: the cookie, and the ids behind it. */
export interface Session {
  cookie: string
  userId: string
  orgId: string
  email: string
}

/** Pull the session cookie out of a reply's `set-cookie`. */
export function cookieOf(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie']
  const all = Array.isArray(raw) ? raw : [raw]
  const set = all.map(String).find((c) => c.startsWith('tl_cp_session='))
  if (!set) throw new Error('no session cookie was set')
  return set.split(';')[0]!
}

/** Sign up, which creates an organization and its owner. */
export async function signup(
  app: FastifyInstance,
  input: { email: string; orgName: string; password?: string; name?: string },
): Promise<Session> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    payload: {
      email: input.email,
      password: input.password ?? 'correct-horse-battery',
      orgName: input.orgName,
      ...(input.name ? { name: input.name } : {}),
    },
  })
  if (res.statusCode !== 201) throw new Error(`signup failed: ${res.statusCode} ${res.body}`)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return {
    cookie: cookieOf(res.headers as Record<string, unknown>),
    userId: body.user.id,
    orgId: body.org.id,
    email: input.email,
  }
}

/** Invite someone and accept, returning the new member's session. */
export async function inviteAndAccept(
  app: FastifyInstance,
  inviter: Session,
  input: { email: string; role: 'owner' | 'admin' | 'team-lead' | 'member'; password?: string },
): Promise<Session> {
  const invited = await as(app, inviter, {
    method: 'POST',
    url: '/api/members/invite',
    payload: { email: input.email, role: input.role },
  })
  if (invited.statusCode !== 201) throw new Error(`invite failed: ${invited.statusCode} ${invited.body}`)
  const { acceptUrl, userId } = invited.json() as { acceptUrl: string; userId: string }
  const token = new URL(acceptUrl).searchParams.get('token')!

  const accepted = await app.inject({
    method: 'POST',
    url: '/api/invites/accept',
    payload: { token, password: input.password ?? 'correct-horse-battery' },
  })
  if (accepted.statusCode !== 201) throw new Error(`accept failed: ${accepted.statusCode} ${accepted.body}`)
  return {
    cookie: cookieOf(accepted.headers as Record<string, unknown>),
    userId,
    orgId: inviter.orgId,
    email: input.email,
  }
}

/** Inject a request carrying a session's cookie. */
export function as(app: FastifyInstance, session: Session, opts: InjectOptions) {
  return app.inject({
    ...opts,
    headers: { ...(opts.headers ?? {}), cookie: session.cookie },
  })
}

/** A stand-in for the gateway's blob store: the blobs it holds, by digest, and a switch for it being down. */
export interface FakeBlobs extends BlobReader {
  held: Map<string, string | Buffer>
  unavailable: boolean
  /** Every digest it was asked for, newest last. */
  asked: string[]
}

export function fakeBlobs(held: Record<string, string | Buffer> = {}): FakeBlobs {
  const fake: FakeBlobs = {
    held: new Map(Object.entries(held)),
    unavailable: false,
    asked: [],
    async read(digest) {
      fake.asked.push(digest)
      if (fake.unavailable) throw new BlobsUnavailable('the fake blob store is down')
      const held = fake.held.get(digest)
      return held === undefined ? null : Buffer.isBuffer(held) ? held : Buffer.from(held)
    },
  }
  return fake
}
