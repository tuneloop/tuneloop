/**
 * The client for the gateway's validator.
 *
 * `docs/internal/control-plane.md` makes the gateway the authority on whether a
 * configuration is acceptable, because the ~15 invariants depend on nothing but
 * the document and because **the gateway must run the same function it will
 * load with.** Reimplementing them here would put two definitions of "valid" in
 * one system, and the failure would be a snapshot this side accepted and the
 * gateway then refused, thirty seconds later, in a log nobody is reading.
 *
 * So this file deliberately contains no rules. It is a fetch, a timeout, and a
 * translation of two failure modes into words a person can act on.
 */
import type { FetchedList } from './custom-providers'
import type { Wire } from './rows'
import { MasterKey } from './sealed'

/** Must match `crates/gateway/src/app.rs`'s `VALIDATOR_TOKEN_LABEL`. */
export const VALIDATOR_TOKEN_LABEL = 'tuneloop-validator-v1'

/**
 * The bearer the gateway expects, derived from the master key both processes
 * already hold.
 *
 * Derived rather than configured separately: a second shared secret is one more
 * thing to generate, distribute and rotate in step with the first, and one more
 * thing a deployment can end up running without. HMAC with a domain-separating
 * label is the standard way to get a second key from one -- the token can be
 * held by something that must not be able to decrypt credentials, and says
 * nothing about the key it came from.
 *
 * `crates/core/data/sealed-vectors.json` pins this across the two languages,
 * beside the AEAD vectors. There is only one spelling of HMAC-SHA256 over a key
 * and a byte string, which makes it far less hazardous than the tag placement
 * those vectors exist for -- and it is pinned anyway, because "it is obviously
 * the same on both sides" is what would have been said about the GCM tag.
 *
 * Through `MasterKey` rather than a second `createHmac` here, so the derivation
 * and the sealing read the key the same way: this now rejects a malformed
 * `$TUNELOOP_CONFIG_KEY` at boot instead of deriving a token from whatever
 * `Buffer.from(.., 'hex')` made of it and failing every publish with a 401 from
 * a gateway that is plainly up.
 */
export function deriveValidatorToken(configKeyHex: string, label = VALIDATOR_TOKEN_LABEL): string {
  return MasterKey.fromHex(configKeyHex).deriveToken(label)
}

/** One refusal, as `crates/core/src/validate.rs` tags it. */
export interface ValidationError {
  kind: string
  /** The `Display` text of the Rust error -- several of these are the only
   * place the *reason* is written down, so the UI renders it verbatim. */
  message: string
  [field: string]: unknown
}

/** One row of the alias table a publish reports: `crate::compile::AliasReport`. */
export interface AliasReport {
  /** The bare name. */
  id: string
  source: 'generated' | 'hand_written'
  /** Namespaced ids, in the order they are tried. */
  options: string[]
  /** For a generated alias: its owner's position in `providers:`. */
  owner_position?: number
  /** For a generated alias: the policy that chose the options after the owner. */
  fallback?: 'none' | 'same_billing' | 'any'
}

export interface ValidationReport {
  ok: boolean
  errors: ValidationError[]
  /**
   * The snapshot to store, present when `ok`: every typed provider expanded
   * and the alias table derived. **This, not what was sent, is what
   * publishing writes** -- the gateway never reads the catalog, so a snapshot
   * must already say everything the type fixed.
   */
  compiled?: Record<string, unknown>
  /** The bare-name table compiling produced. */
  aliases?: AliasReport[]
  /** Accepted, and probably not what was meant. */
  warnings?: string[]
}

/** The closed sets the editing UI may offer, served by the validator itself. */
export interface Vocabulary {
  harness_prompt: string[]
  /** Where a signal's value comes from. An organization's signals themselves
   * are its own rows, not a set the gateway serves -- `docs/internal/signals.md` §11. */
  method: string[]
  /** The answer every `llm` signal has besides the organization's own values:
   * offered in the rules editor, listed as reserved on the signals page. */
  reserved_signal_value: string
  /** What a blank classifier prompt field means, for display and revert. */
  classifier_defaults: { system_prompt: string; user_template: string }
  wire: string[]
  transport: string[]
  billing: string[]
  credential_kind: string[]
  /** `classifier.kind`: `llm`, `decision`. */
  classifier_kind: string[]
  reasoning_effort: string[]
  /** Every provider type, for the provider form's picker and checkboxes. */
  provider_type: ProviderTypeEntry[]
}

/** One provider type as the gateway's catalog describes it. */
export interface ProviderTypeEntry {
  id: string
  transport: string
  billing: string
  /** Whether it forwards the caller's own credential, so an instance with no
   * credential of its own is the ordinary setup. */
  allow_client_credential: boolean
  /** Set on a type reached at the customer's own resource: the form asks for
   * its address, and this is what a valid one looks like. */
  endpoint_example: string | null
  /** Whether each enabled model may carry this account's own name for it --
   * an Azure deployment name. */
  custom_upstream_ids: boolean
  /** Models a `decision` classifier can name: they have a decision API. */
  decision_models: string[]
  /** Models that serve no traffic: offered only as a decision classifier. */
  decision_only_models: string[]
  /** Catalog model ids, in catalog order. */
  models: string[]
  /** Whether this type serves user-added traffic models (false on decision-only types). */
  allows_added_models?: boolean
  /** When non-empty, the wire options an added model on this type may choose between. */
  selectable_wires?: Wire[]
  /** Catalog `id -> upstream_id` mapping for matching user-added models to built-in entries. */
  model_upstreams?: Record<string, string>
}

/** Where a source document stopped making sense. 1-based, like every editor. */
export interface SourceLocation {
  line: number
  column: number
}

/**
 * A refusal from the parser, as distinct from a refusal from the validator.
 *
 * This one is about the *text* -- indentation, a duplicate key, a quote that
 * never closes -- and it is thrown rather than returned because a document
 * that did not parse has no document to go on with. `ValidationError` is the
 * other kind: a document that parsed and says something unacceptable.
 */
export class SourceParseError extends Error {
  constructor(
    message: string,
    readonly location: SourceLocation | null,
  ) {
    super(message)
    this.name = 'SourceParseError'
  }
}

export interface Validator {
  validate(compiled: unknown): Promise<ValidationReport>
  vocabulary(): Promise<Vocabulary>
  /**
   * YAML source to the document, through the gateway's parser.
   *
   * **There is deliberately no YAML parser in this package.** A configuration
   * file has to mean the same thing whether it is published with
   * `router publish --config` or pasted into the browser, and two parsers in
   * two languages agreeing about duplicate keys and about which scalars are
   * booleans is a property to be tested rather than assumed. So this is a
   * round trip to the one parser, and the cost is that pasting needs the
   * gateway up -- which editing already did.
   */
  parseSource(source: string): Promise<unknown>
  /**
   * A parsed document with its untyped providers recognised as types, their
   * model ids mapped onto the catalog's and the routing section renamed to
   * match. The catalog is the gateway's, so this is a round trip too. A
   * provider no type matches throws `ConversionRefused`.
   */
  convert(document: unknown): Promise<{ document: unknown; notes: string[] }>
  /**
   * What each call cost at the gateway's price table, in USD, or null for a
   * model it can't price: an imported session's calls, each named by its model
   * alone (docs/internal/local-session-import.md, piece 4).
   *
   * **There is no price table in this package either**, for the reason there
   * is no YAML parser: a captured session and an imported one are priced by
   * one table and one lookup, so a study's estimate weighs them alike.
   */
  price(calls: PricedCall[]): Promise<Array<number | null>>
  /**
   * One GET from a custom provider's gateway, sent by the gateway so the
   * address is held to the rule a request is (docs/internal/custom-providers.md).
   * Throws `CustomProviderRefused` for an address, header or auth header
   * publish would refuse.
   */
  fetchCustom(request: CustomFetch): Promise<FetchedList>
  /**
   * Wake the gateway's reconcile loop so a newly published configuration,
   * routing draft or API key takes effect immediately rather than on the next
   * 30-second pass.
   */
  reconcile(): Promise<void>
}

/** What `fetchCustom` asks for. `apiKey` goes no further than the request. */
export interface CustomFetch {
  baseUrl: string
  path: string
  authHeader: string | null
  headers: Record<string, string>
  apiKey: string | null
}

/** A custom provider's address or headers, refused the way publish would. */
export class CustomProviderRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CustomProviderRefused'
  }
}

/** One call to price: its model, as the transcript names it, and its tokens. */
export interface PricedCall {
  model: string
  usage: { input: number; output: number; cacheRead: number; cacheCreate5m: number; cacheCreate1h: number }
}

/** A provider in a pasted document that no provider type matches. */
export class ConversionRefused extends Error {
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(message)
    this.name = 'ConversionRefused'
  }
}

/**
 * Thrown when the validator could not be reached or answered something this
 * client cannot read.
 *
 * Its own class because the route above it must **not** treat it as a
 * validation failure. "The validator said no" is a 422 the user fixes by
 * editing; "the validator is unreachable" is a 503 the user fixes by telling an
 * operator, and publishing anyway would put an unchecked document in front of
 * every gateway.
 */
export class ValidatorUnavailable extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'ValidatorUnavailable'
  }
}

export interface HttpValidatorOptions {
  /** The gateway's base URL, e.g. `http://tuneloop-gateway:4000`. */
  baseUrl: string
  /** From `deriveValidatorToken`. */
  token: string
  timeoutMs?: number
  /** Injected for tests; defaults to the global. */
  fetchImpl?: typeof fetch
}

export function httpValidator(options: HttpValidatorOptions): Validator {
  const base = options.baseUrl.replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? 5_000
  const doFetch = options.fetchImpl ?? fetch

  /**
   * `surfaceBadRequest` is what keeps a refusal *of the document* from being
   * reported as the gateway being down. Everywhere else a non-2xx is a broken
   * deployment; on the parse endpoint a 400 is a person's YAML, and it carries
   * the line to put a caret on.
   */
  async function call<T>(path: string, body?: unknown, surfaceBadRequest = false, timeout = timeoutMs): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    let response: Response
    try {
      response = await doFetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${options.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (err) {
      throw new ValidatorUnavailable(`could not reach the configuration validator at ${base}`, err)
    } finally {
      clearTimeout(timer)
    }

    if (response.status === 422 && path === '/internal/custom/fetch') {
      const refusal = (await response.json().catch(() => ({}))) as { error?: string }
      throw new CustomProviderRefused(refusal.error ?? "the gateway's address was refused")
    }

    if (response.status === 422 && surfaceBadRequest) {
      const refusal = (await response.json().catch(() => ({}))) as { error?: string; path?: string }
      throw new ConversionRefused(refusal.error ?? 'the document could not be converted', refusal.path ?? '')
    }

    if (response.status === 400 && surfaceBadRequest) {
      const refusal = (await response.json().catch(() => ({}))) as {
        error?: string
        location?: SourceLocation | null
      }
      throw new SourceParseError(refusal.error ?? 'the document could not be parsed', refusal.location ?? null)
    }

    if (!response.ok) {
      // A 401 here is the derived token disagreeing, which means the two
      // processes hold different master keys -- worth saying, because the
      // symptom is otherwise "publishing is broken" with a 401 from a service
      // that is plainly up.
      const detail =
        response.status === 401
          ? 'the validator rejected our token: the gateway and the control plane hold different $TUNELOOP_CONFIG_KEY values'
          : `the validator answered ${response.status}`
      throw new ValidatorUnavailable(detail)
    }
    return (await response.json()) as T
  }

  return {
    async validate(compiled) {
      const report = await call<ValidationReport>('/internal/config/validate', { compiled })
      if (typeof report?.ok !== 'boolean' || !Array.isArray(report.errors)) {
        throw new ValidatorUnavailable('the validator answered something this client cannot read')
      }
      return report
    },
    vocabulary() {
      return call<Vocabulary>('/internal/config/vocabulary')
    },
    async parseSource(source) {
      const answer = await call<{ document: unknown }>('/internal/config/parse', { source }, true)
      return answer.document
    },
    async convert(document) {
      const answer = await call<{ document: unknown; notes?: string[] }>('/internal/config/convert', { document }, true)
      return { document: answer.document, notes: answer.notes ?? [] }
    },
    async price(calls) {
      const answer = await call<{ calls?: Array<{ usd?: unknown }> }>('/internal/price', { calls })
      if (!Array.isArray(answer?.calls) || answer.calls.length !== calls.length) {
        throw new ValidatorUnavailable('the price table answered something this client cannot read')
      }
      return answer.calls.map((c) => (typeof c?.usd === 'number' ? c.usd : null))
    },
    async fetchCustom(request) {
      const answer = await call<{ status?: unknown; body?: unknown; problem?: unknown }>(
        '/internal/custom/fetch',
        {
          base_url: request.baseUrl,
          path: request.path,
          auth_header: request.authHeader,
          headers: request.headers,
          api_key: request.apiKey,
        },
        false,
        // The gateway waits up to 20 s on the custom gateway, and a long list
        // (OpenRouter's) takes a moment more to arrive.
        30_000,
      )
      return {
        status: typeof answer.status === 'number' ? answer.status : null,
        body: answer.body ?? null,
        problem: typeof answer.problem === 'string' ? answer.problem : null,
      }
    },
    async reconcile() {
      await call<{ ok?: boolean }>('/internal/config/reconcile', {})
    },
  }
}
