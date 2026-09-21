/**
 * Credential material at rest: AES-256-GCM, sealed here and opened by the
 * gateway.
 *
 * **This is the highest-risk file in the control plane**, and the risk is one
 * specific thing. Node's `crypto` hands the GCM authentication tag back from a
 * separate call, `getAuthTag()`; RustCrypto's `aes-gcm` expects it *appended*
 * to the ciphertext. Nothing about either API forces the question, and getting
 * it wrong is not a partial failure -- it is every credential in every
 * organization failing to open, at once, with an error that says only "aead".
 * So `seal` concatenates explicitly and the wire format states it:
 * `ciphertext` is the hex of `ciphertext || tag`.
 *
 * `crates/core/data/sealed-vectors.json` pins that across the two languages,
 * and **it is generated from this module** -- `pnpm emit-vectors` -- rather
 * than from a script beside it. Until C2 it came from a standalone
 * `sealed-vectors.mjs`, which pinned a spelling nothing in production used; a
 * second Node implementation of sealing is the same hazard as a second
 * implementation of anything else here. `sealed.test.ts` fails if the
 * checked-in copy drifts from what this would write today, and
 * `sealed::tests::the_typescript_vectors_open` fails on the Rust side if the
 * tag ever moves.
 *
 * **The AAD is the organization id alone**, never `org_id || version`: a
 * credential is sealed when its provider is saved, which is before any config
 * version exists to name. What it buys is that a blob lifted out of one org's
 * row and dropped into another's does not open -- the one guarantee the crypto
 * makes about tenancy. Everything else about isolation is a `where org_id = $1`.
 *
 * Two naming conventions meet in this file and the difference is deliberate.
 * The **sealed** shapes are snake_case because Rust deserializes them field for
 * field; the **plaintext input** shapes are camelCase because they arrive from
 * a form like every other body in this API. Where the two touch is the only
 * place a rename does damage, so they are kept visibly different.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { inspect } from 'node:util'

/** Bytes in an AES-256 key. */
const KEY_BYTES = 32
/**
 * Bytes in the GCM nonce. 96 bits is the size GCM is specified around and the
 * only one both implementations use without configuration.
 */
const NONCE_BYTES = 12
/** Bytes in the GCM authentication tag, appended to the ciphertext. */
const TAG_BYTES = 16

/** Where the master key is read from, in both processes. */
export const CONFIG_KEY_ENV = 'TUNELOOP_CONFIG_KEY'

/**
 * One sealed string: a credential, or one leg of an AWS triple.
 *
 * Hex rather than base64 because this crosses a `jsonb` column, a TypeScript
 * `Buffer` and a Rust `Vec<u8>`, and hex has exactly one spelling in all three
 * -- no padding, no URL-safe variant, no question about the alphabet.
 *
 * `key_version` is snake_case on purpose: `crates/core/src/sealed.rs` reads
 * this field by that name.
 */
export interface Sealed {
  /** 24 hex characters, fresh per seal. */
  nonce: string
  /** Hex of `ciphertext || tag`. See the module note. */
  ciphertext: string
  /** Which master key sealed this, so a rotation can re-seal on a schedule. */
  key_version: number
}

/**
 * A credential as a published document carries it.
 *
 * A payload-carrying union rather than a flat `{ kind, ciphertext }`, mirroring
 * `SealedCredential` in `crates/core/src/config.rs` exactly: the AWS triple is
 * structurally complete or absent, so there is no shape in which an access key
 * arrives without a secret key. Rust denies unknown fields here, so a field
 * this side invents fails the parse rather than being dropped in silence.
 */
export type SealedCredential =
  | { kind: 'api_key'; key: Sealed }
  | { kind: 'bedrock_bearer'; token: Sealed }
  | { kind: 'aws'; access_key: Sealed; secret_key: Sealed; session_token?: Sealed }

/** The kinds, as the gateway's vocabulary serves them. */
export type CredentialKind = SealedCredential['kind']

/**
 * The same credential before it is sealed: what a form sends, and what opening
 * one gives back.
 *
 * camelCase, because this never reaches Rust. It reaches a zod schema and an
 * HTTP body, where everything else in this API is camelCase.
 */
export type CredentialInput =
  | { kind: 'api_key'; key: string }
  | { kind: 'bedrock_bearer'; token: string }
  | { kind: 'aws'; accessKey: string; secretKey: string; sessionToken: string | null }

/** Why a master key would not load. Mirrors Rust's `KeyError`. */
export class MasterKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MasterKeyError'
  }
}

/**
 * Why a blob would not open.
 *
 * `aead` is deliberately opaque: GCM cannot distinguish a wrong key from a
 * wrong AAD from a flipped bit, and inventing a distinction would be a lie the
 * caller might act on. The other reasons are shape errors, which are knowable
 * and worth naming because each points at a specific bug -- a truncated column,
 * a base64 blob, a key from before a rotation.
 */
export type SealFailure = 'not_hex' | 'nonce_size' | 'too_short' | 'key_version' | 'aead' | 'not_utf8'

export class SealError extends Error {
  constructor(readonly reason: SealFailure, message: string) {
    super(message)
    this.name = 'SealError'
  }
}

export interface MasterKeyOptions {
  /** What this key answers to. A blob from another version is refused, not attempted. */
  version?: number
  /**
   * Where a nonce comes from. **For the vector emitter only.**
   *
   * Production never passes it, and the default draws 12 fresh random bytes
   * per seal. It exists so `crates/core/data/sealed-vectors.json` is produced
   * by the same `seal` that runs in production rather than by a second
   * implementation written to look like it -- which is what the file contained
   * until C2. Repeating a nonce under one key is the single mistake GCM does
   * not survive, so there is no way to reach this from a route.
   */
  nonceSource?: () => Buffer
}

/**
 * The master key, and the version it answers to.
 *
 * `toJSON` and the inspect hook both redact. This is held in the app's `deps`
 * for the life of the process, and Fastify's logger serializes what it is
 * given -- so something will eventually format it.
 */
export class MasterKey {
  private constructor(
    private readonly key: Buffer,
    readonly version: number,
    private readonly nonceSource: () => Buffer,
  ) {}

  /** Parse 64 hex characters. Whitespace is trimmed: a heredoc'd secret is the common slip. */
  static fromHex(hex: string, options: MasterKeyOptions = {}): MasterKey {
    const trimmed = hex.trim()
    if (!/^[0-9a-fA-F]*$/.test(trimmed)) {
      throw new MasterKeyError(`$${CONFIG_KEY_ENV} is not valid hex`)
    }
    const bytes = Buffer.from(trimmed, 'hex')
    if (bytes.length !== KEY_BYTES) {
      throw new MasterKeyError(
        `$${CONFIG_KEY_ENV} decodes to ${bytes.length} bytes; expected ${KEY_BYTES} (64 hex characters)`,
      )
    }
    return new MasterKey(
      bytes,
      options.version ?? 1,
      options.nonceSource ?? (() => randomBytes(NONCE_BYTES)),
    )
  }

  /**
   * A secondary secret derived from this key, for a purpose that is not
   * encryption.
   *
   * HMAC with a domain-separating label is the standard way to get a second
   * key from one: the token can be given to something that must not be able to
   * decrypt credentials, and it says nothing about the key it came from. See
   * `validator.ts`, which is the only caller -- the control plane proves it
   * holds `TUNELOOP_CONFIG_KEY` when it posts a candidate configuration, rather
   * than holding a second shared secret that has to be rotated in step.
   */
  deriveToken(label: string): string {
    return createHmac('sha256', this.key).update(label, 'utf8').digest('hex')
  }

  /** Seal `plaintext` for `aad` -- which is always an organization id. */
  seal(plaintext: string, aad: string): Sealed {
    const nonce = this.nonceSource()
    if (nonce.length !== NONCE_BYTES) {
      throw new SealError('nonce_size', `a nonce is ${NONCE_BYTES} bytes; got ${nonce.length}`)
    }
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(Buffer.from(aad, 'utf8'))
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    // THE hazard, in one line. Node returns the tag separately; Rust expects it
    // appended. Concatenating here is what makes the two agree.
    const tag = cipher.getAuthTag()
    return {
      nonce: nonce.toString('hex'),
      ciphertext: Buffer.concat([body, tag]).toString('hex'),
      key_version: this.version,
    }
  }

  /** Open a blob sealed for `aad`. Throws `SealError`; never returns a partial answer. */
  open(sealed: Sealed, aad: string): string {
    if (sealed.key_version !== this.version) {
      throw new SealError(
        'key_version',
        `sealed under key version ${sealed.key_version}; this deployment holds version ${this.version}`,
      )
    }
    const nonce = fromHex(sealed.nonce)
    if (nonce.length !== NONCE_BYTES) {
      throw new SealError('nonce_size', `the nonce is ${nonce.length} bytes; expected ${NONCE_BYTES}`)
    }
    const body = fromHex(sealed.ciphertext)
    // Reported before the AEAD call, which would say only "authentication
    // failed" -- sending whoever reads it at the key rather than at the column
    // that truncated.
    if (body.length < TAG_BYTES) {
      throw new SealError(
        'too_short',
        `the ciphertext is ${body.length} bytes, too short to carry a ${TAG_BYTES}-byte tag`,
      )
    }

    const tag = body.subarray(body.length - TAG_BYTES)
    const decipher = createDecipheriv('aes-256-gcm', this.key, nonce)
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(tag)
    let plaintext: Buffer
    try {
      plaintext = Buffer.concat([
        decipher.update(body.subarray(0, body.length - TAG_BYTES)),
        decipher.final(),
      ])
    } catch {
      throw new SealError(
        'aead',
        'authentication failed: wrong key, wrong organization, or altered ciphertext',
      )
    }
    const text = plaintext.toString('utf8')
    // `toString('utf8')` substitutes U+FFFD rather than failing, so the
    // round-trip is the check. Rust refuses non-UTF-8 outright and this must
    // not hand back material the gateway will then reject.
    if (!Buffer.from(text, 'utf8').equals(plaintext)) {
      throw new SealError('not_utf8', 'the decrypted material is not UTF-8')
    }
    return text
  }

  /** Never print the key, whatever formats this. */
  toJSON(): string {
    return `[MasterKey v${this.version} REDACTED]`
  }
  [inspect.custom](): string {
    return this.toJSON()
  }
  toString(): string {
    return this.toJSON()
  }
}

function fromHex(value: string): Buffer {
  if (!/^[0-9a-fA-F]*$/.test(value) || value.length % 2 !== 0) {
    throw new SealError('not_hex', 'the sealed blob is not valid hex')
  }
  return Buffer.from(value, 'hex')
}

// ---- whole credentials -------------------------------------------------

/**
 * Every sealed blob a credential carries, in a fixed order.
 *
 * One place that walks the union, so redaction, the key-version reading and the
 * pre-publish open check cannot each remember a different subset -- the way
 * `snapshot_opener` had three copies in Rust before R6 moved it.
 */
export function sealedLegs(credential: SealedCredential): Array<{ leg: string; sealed: Sealed }> {
  switch (credential.kind) {
    case 'api_key':
      return [{ leg: 'API key', sealed: credential.key }]
    case 'bedrock_bearer':
      return [{ leg: 'bearer token', sealed: credential.token }]
    case 'aws':
      return [
        { leg: 'access key', sealed: credential.access_key },
        { leg: 'secret key', sealed: credential.secret_key },
        ...(credential.session_token ? [{ leg: 'session token', sealed: credential.session_token }] : []),
      ]
  }
}

/**
 * Which key version sealed this credential, for the column a rotation sweeps on.
 *
 * Every leg is sealed in one call under one key, so they agree by construction;
 * the minimum is taken rather than the first so a half-rotated row -- which
 * nothing writes today -- reads as still needing work rather than as done.
 */
export function credentialKeyVersion(credential: SealedCredential): number {
  return Math.min(...sealedLegs(credential).map((l) => l.sealed.key_version))
}

/** Seal a credential for one organization. */
export function sealCredential(
  key: MasterKey,
  orgId: string,
  input: CredentialInput,
): SealedCredential {
  const seal = (material: string) => key.seal(material, orgId)
  switch (input.kind) {
    case 'api_key':
      return { kind: 'api_key', key: seal(input.key) }
    case 'bedrock_bearer':
      return { kind: 'bedrock_bearer', token: seal(input.token) }
    case 'aws':
      return {
        kind: 'aws',
        access_key: seal(input.accessKey),
        secret_key: seal(input.secretKey),
        // Omitted rather than sealed-empty. Rust skips serializing `None` and
        // signs without one; an empty string would sign *with* a blank token,
        // which AWS refuses in a way that names nothing useful.
        ...(input.sessionToken ? { session_token: seal(input.sessionToken) } : {}),
      }
  }
}

/**
 * Open a credential, leg by leg.
 *
 * Two callers, and both are checks rather than uses: the round-trip after
 * sealing, and the pre-publish sweep in `routes/config.ts`. **Nothing in the
 * control plane sends a credential anywhere** -- the gateway is what opens one
 * to make a request.
 */
export function openCredential(
  key: MasterKey,
  orgId: string,
  credential: SealedCredential,
): CredentialInput {
  const open = (sealed: Sealed, leg: string) => {
    try {
      return key.open(sealed, orgId)
    } catch (err) {
      const why = err instanceof SealError ? err.message : String(err)
      throw new SealError(err instanceof SealError ? err.reason : 'aead', `the sealed ${leg} would not open: ${why}`)
    }
  }
  switch (credential.kind) {
    case 'api_key':
      return { kind: 'api_key', key: open(credential.key, 'API key') }
    case 'bedrock_bearer':
      return { kind: 'bedrock_bearer', token: open(credential.token, 'bearer token') }
    case 'aws':
      return {
        kind: 'aws',
        accessKey: open(credential.access_key, 'access key'),
        secretKey: open(credential.secret_key, 'secret key'),
        sessionToken: credential.session_token
          ? open(credential.session_token, 'session token')
          : null,
      }
  }
}

/**
 * Seal, then open what was just sealed, and refuse a credential that does not
 * come back.
 *
 * `TBD.md` asks for exactly this, and it is worth being precise about what it
 * catches and what it does not. It **cannot** tell that this deployment holds a
 * different key from the gateway's -- both sides would round-trip under their
 * own. What it catches is this module disagreeing with itself: a nonce reused,
 * a tag misplaced, a key of the wrong length that slipped past parsing. Cheap,
 * and it fails at the form rather than in a snapshot thirty seconds later.
 *
 * The comparison is constant-time out of habit rather than need -- both sides
 * are material this process already holds -- because the alternative is a
 * `===` on a credential that somebody later copies somewhere it matters.
 */
export function sealChecked(
  key: MasterKey,
  orgId: string,
  input: CredentialInput,
): SealedCredential {
  const sealed = sealCredential(key, orgId, input)
  const reopened = openCredential(key, orgId, sealed)
  if (!sameCredential(input, reopened)) {
    throw new SealError('aead', 'the credential did not survive a seal-and-open round trip')
  }
  return sealed
}

function sameCredential(a: CredentialInput, b: CredentialInput): boolean {
  if (a.kind !== b.kind) return false
  const legs = (c: CredentialInput): string[] =>
    c.kind === 'api_key'
      ? [c.key]
      : c.kind === 'bedrock_bearer'
        ? [c.token]
        : [c.accessKey, c.secretKey, c.sessionToken ?? '']
  const left = legs(a)
  const right = legs(b)
  if (left.length !== right.length) return false
  return left.every((value, i) => equalSecret(value, right[i]!))
}

function equalSecret(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  // `timingSafeEqual` throws on a length mismatch, which is itself the answer.
  return left.length === right.length && timingSafeEqual(left, right)
}
