/**
 * GitHub's REST and GraphQL APIs under one installation token: what the
 * defect trace reads (enterprise's `GithubApi`, packages/core). Its blame
 * walks commits, compares and file contents the PR poll never reads, so it
 * gets these four calls rather than more named methods on `GithubClient`.
 */
import { API_VERSION, GITHUB_API, GITHUB_TIMEOUT_MS } from '@tuneloop/cp-store'

export interface GithubApi {
  /** A REST GET; null on 404. */
  json<T>(path: string): Promise<T | null>
  /**
   * A REST GET of a list, followed through `Link: rel="next"`, at most `maxPages` pages, and no further than a page
   * `stop` says has what was wanted.
   */
  paged<T>(path: string, opts?: { maxPages?: number; stop?: (page: T[]) => boolean }): Promise<T[]>
  /** A REST GET of a body as text, with its own `accept`; null on 404. */
  raw(path: string, accept: string): Promise<string | null>
  /** A GraphQL query; throws on its errors. */
  graphql<T>(query: string, variables: Record<string, unknown>): Promise<T>
}

export function githubApi(token: string, opts: { api?: string; fetchImpl?: typeof fetch } = {}): GithubApi {
  const api = opts.api ?? GITHUB_API
  const fetchImpl = opts.fetchImpl ?? fetch
  const headers = (accept = 'application/vnd.github+json') => ({
    accept,
    authorization: `Bearer ${token}`,
    'x-github-api-version': API_VERSION,
    'user-agent': 'tuneloop-control-plane',
  })
  async function get(url: string, accept?: string): Promise<Response | null> {
    const res = await fetchImpl(url.startsWith('http') ? url : `${api}${url}`, {
      headers: headers(accept),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`GitHub ${url.replace(api, '')}: ${res.status}`)
    return res
  }
  return {
    async json<T>(path: string) {
      const res = await get(path)
      return res ? ((await res.json()) as T) : null
    },
    async paged<T>(path: string, o: { maxPages?: number; stop?: (page: T[]) => boolean } = {}) {
      const out: T[] = []
      let url: string | null = path
      for (let page = 0; url && page < (o.maxPages ?? 10); page++) {
        const res = await get(url)
        if (!res) break
        const items = (await res.json()) as T[]
        out.push(...items)
        if (o.stop?.(items)) break
        url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1] ?? null
      }
      return out
    },
    async raw(path: string, accept: string) {
      const res = await get(path, accept)
      return res ? res.text() : null
    },
    async graphql<T>(query: string, variables: Record<string, unknown>) {
      const res = await fetchImpl(`${api}/graphql`, {
        method: 'POST',
        headers: { ...headers(), 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`GitHub GraphQL: ${res.status}`)
      const body = (await res.json()) as { data?: T; errors?: Array<{ message?: string }> }
      if (body.errors?.length) throw new Error(`GitHub GraphQL: ${body.errors[0]?.message ?? 'error'}`)
      return body.data as T
    },
  }
}
