/**
 * The gateway's blob store, read by digest (docs/benchmarks-ui.md): a frozen
 * task's patch, and its recorded calls' inputs and outputs, which mining
 * stores there and the task page shows.
 *
 * Through the gateway rather than the store itself, because the gateway
 * already holds the store's access and the control plane already calls it
 * (`validator.ts`), on the same derived token. Blobs are addressed by content,
 * not by organization, so the gateway cannot scope a read: a caller asks only
 * for digests its own organization's rows name.
 */

export interface BlobReader {
  /** A blob's bytes, decompressed; null when the store holds no such blob. */
  read(digest: string): Promise<Buffer | null>
}

/** The gateway could not be asked, or failed: worth saying, and not "no such blob". */
export class BlobsUnavailable extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'BlobsUnavailable'
  }
}

export interface HttpBlobReaderOptions {
  /** The gateway's base URL, e.g. `http://tuneloop-gateway:4000`. */
  baseUrl: string
  /** From `deriveValidatorToken`. */
  token: string
  timeoutMs?: number
  /** Injected for tests; defaults to the global. */
  fetchImpl?: typeof fetch
}

export function httpBlobReader(options: HttpBlobReaderOptions): BlobReader {
  const base = options.baseUrl.replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? 15_000
  const doFetch = options.fetchImpl ?? fetch
  return {
    async read(digest) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      let response: Response
      try {
        response = await doFetch(`${base}/internal/blobs/${encodeURIComponent(digest)}`, {
          headers: { authorization: `Bearer ${options.token}` },
          signal: controller.signal,
        })
        if (response.status === 404) return null
        if (!response.ok) {
          throw new BlobsUnavailable(
            response.status === 401
              ? 'the gateway rejected our token: the gateway and the control plane hold different $TUNELOOP_CONFIG_KEY values'
              : `the gateway's blob store answered ${response.status}`,
          )
        }
        return Buffer.from(await response.arrayBuffer())
      } catch (err) {
        if (err instanceof BlobsUnavailable) throw err
        throw new BlobsUnavailable(`could not reach the gateway's blob store at ${base}`, err)
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
