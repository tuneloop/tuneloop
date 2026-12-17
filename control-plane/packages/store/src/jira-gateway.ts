/**
 * Jira Cloud's REST API: the client the Jira poll and Settings' check use
 * (docs/internal/artifacts.md §7).
 *
 * Ported from enterprise's `packages/core/src/jira/gateway.ts`: Basic auth with
 * a service account's email and API token, `GET /rest/api/3/issue/<key>`, and
 * JQL through `GET /rest/api/3/search/jql` with token paging. A 404 is null,
 * because absence is a normal answer and is what lets a key Jira doesn't know
 * be dropped; a 429 gets one retry through its `Retry-After`, capped at a
 * minute; anything else throws `JiraApiError` with its status, so a caller can
 * tell "definitely absent" (null) from "could not tell" (a throw) and keep a
 * ticket in the second case.
 *
 * Additions: `signIn()`, for the connection check and the start of each poll
 * pass, which also finds where the token is taken (the site, or Atlassian's API
 * for a token with scopes); and an extra JQL clause on `issuesByKeys`, for the
 * poll's re-read of what changed since its last pass.
 * Left behind: `issueText` and `adfToText` (prose for enterprise's LLM steps,
 * not ported) and `jiraFromSettings` (enterprise's settings blob; the config
 * here is the organization's `org_jira` row).
 *
 * Interpretation of the issue JSON is not here: it is `parseJiraIssue`'s.
 * Written so Data Center is an auth header and an API path away (§2).
 */
import { parseJiraIssue, STORY_POINTS_FIELD, type ParsedIssue } from './jira-issue'
import { isIssueKey } from './ticket-keys'

export interface JiraConfig {
  /** Site base URL, e.g. `https://acme.atlassian.net` (no trailing slash). */
  siteUrl: string
  /** Atlassian account email the API token belongs to. */
  apiEmail: string
  apiToken: string
}

/** The Jira REST surface callers depend on, narrow so a test can fake it outright. */
export interface JiraGateway {
  /** One issue by key. `null` when Jira says it does not exist (404). */
  issue(key: string): Promise<ParsedIssue | null>
  /** Every page of a JQL search, parsed. Unusable rows are dropped, not thrown. */
  search(jql: string, opts?: JiraSearchOptions): Promise<ParsedIssue[]>
  /**
   * Many issues by key, one `key in (...)` JQL per 100 keys. Keys Jira does not
   * return are ABSENT from the result: an unknown issue and one this token can't
   * see look the same, so a caller that must tell them apart (dropping a key Jira
   * doesn't know) falls back to `issue()` for that key. `and` narrows each
   * batch with one more clause.
   */
  issuesByKeys(keys: string[], and?: string): Promise<Map<string, ParsedIssue>>
  /** An issue's description and comments as plain text; null on 404 (enterprise's `issueText`). */
  issueText?(key: string): Promise<IssueText | null>
  /** Names of all issue types configured on the Jira site (`/rest/api/3/issuetype`). */
  issueTypes?(): Promise<string[]>
}

/** An issue's prose, as the defect trace reads it for the PRs it names. */
export interface IssueText {
  /** Plain-text description; '' when the field is unset. */
  description: string
  comments: Array<{ author: string | null; created: string | null; body: string }>
}

export interface JiraSearchOptions {
  /** Page size, capped by Jira at 100. */
  pageSize?: number
  /** Safety stop so a pathological JQL can't sweep a whole site. */
  maxPages?: number
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/**
 * A stored site URL, normalized: trimmed, no trailing slashes, and an http(s)
 * scheme required. A bare `acme.atlassian.net` would build a relative href.
 */
export function jiraSiteUrl(siteUrl: unknown): string | null {
  const url = str(siteUrl).replace(/\/+$/, '')
  if (!url) return null
  if (!/^https?:\/\//i.test(url)) return null
  return url
}

/** An issue's browse URL, or null unless both the site and the key are usable. */
export function jiraBrowseUrl(siteUrl: string | null | undefined, key: string | null | undefined): string | null {
  const base = jiraSiteUrl(siteUrl)
  const issueKey = str(key).toUpperCase()
  if (!base || !isIssueKey(issueKey)) return null
  return `${base}/browse/${issueKey}`
}

/**
 * Atlassian's API, which a token with scopes must be sent through: `/ex/jira/<cloudId>` in place of the site
 * (https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/). The site
 * itself takes only a token without scopes.
 */
export const ATLASSIAN_API = 'https://api.atlassian.com'

/** What Jira says when a token with scopes lacks the one a call needs. */
const SCOPE_MISMATCH = /scope does not match/i

/** Jira's own cap. Clamped here so the short-page loop termination stays correct. */
const MAX_PAGE_SIZE = 100
const DEFAULT_PAGE_SIZE = 50
const DEFAULT_MAX_PAGES = 20
/** Longest we'll sit on a 429 before giving up on the request. */
const MAX_RETRY_WAIT_MS = 60_000
/** How long one Jira call may take: a hung one should fail, not hold a poll open. Ours. */
const JIRA_TIMEOUT_MS = 30_000

/**
 * Fields requested explicitly rather than Jira's default set, which returns
 * every custom field on the site. `parent` brings the nested parent fields the
 * stub parent row uses. Story points are the one custom field asked for, by the
 * id the parser reads; asking for a field a project lacks is harmless.
 */
export const ISSUE_FIELDS = [
  'summary',
  'status',
  'resolution',
  'resolutiondate',
  'issuetype',
  'priority',
  'labels',
  'components',
  'assignee',
  'reporter',
  'parent',
  'updated',
  'created',
  STORY_POINTS_FIELD,
]

export class JiraRestGateway implements JiraGateway {
  private fetchImpl: typeof fetch
  private sleep: (ms: number) => Promise<void>
  private authHeader: string
  /** Where calls go: the site, until `signIn()` finds the token is taken only through Atlassian's API. */
  private base: string

  constructor(
    private cfg: JiraConfig,
    opts?: { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> },
  ) {
    this.fetchImpl = opts?.fetchImpl ?? fetch
    this.sleep = opts?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.authHeader = `Basic ${Buffer.from(`${cfg.apiEmail}:${cfg.apiToken}`).toString('base64')}`
    this.base = cfg.siteUrl
  }

  /**
   * GET a REST path. Null on 404; one retry through a 429 pause; any other
   * non-2xx throws.
   */
  private async json<T>(path: string): Promise<T | null> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(`${this.base}${path}`, {
        headers: {
          accept: 'application/json',
          'user-agent': 'tuneloop',
          authorization: this.authHeader,
        },
        signal: AbortSignal.timeout(JIRA_TIMEOUT_MS),
      })
      if (res.status === 404) return null
      if (res.status === 429 && attempt < 1) {
        await this.sleep(retryAfterMs(res))
        continue
      }
      if (!res.ok) {
        const text = (await res.text()).slice(0, 200)
        const reason = res.status === 401 && SCOPE_MISMATCH.test(text) ? 'missing_scope' : undefined
        throw new JiraApiError(`Jira ${path}: ${res.status} ${text}`, res.status, reason)
      }
      return (await res.json()) as T
    }
  }

  async issue(key: string): Promise<ParsedIssue | null> {
    const raw = await this.json<unknown>(
      `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${ISSUE_FIELDS.join(',')}`,
    )
    if (raw == null) return null
    // A 200 whose body we can't read as an issue is a bug or an API change, not
    // "absent": surfacing null here would drop a real ticket.
    const parsed = parseJiraIssue(raw)
    if (!parsed) throw new JiraApiError(`Jira issue ${key}: 200 with no usable issue key in the response`, 200)
    return parsed
  }

  /**
   * Paged JQL over `/rest/api/3/search/jql` (the old `/rest/api/3/search` now
   * answers 410). Paging is by token: `{issues, isLast, nextPageToken}`, with a
   * short page as a backstop for a body that omits both.
   */
  async search(jql: string, opts?: JiraSearchOptions): Promise<ParsedIssue[]> {
    const pageSize = Math.min(Math.max(opts?.pageSize ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE)
    const maxPages = opts?.maxPages ?? DEFAULT_MAX_PAGES
    const out: ParsedIssue[] = []
    let token: string | undefined
    for (let page = 0; page < maxPages; page++) {
      const q = new URLSearchParams({
        jql,
        maxResults: String(pageSize),
        fields: ISSUE_FIELDS.join(','),
      })
      if (token) q.set('nextPageToken', token)
      // A 404 on search means the endpoint or site is wrong; treated as empty.
      const body = await this.json<{ issues?: unknown[]; isLast?: boolean; nextPageToken?: string }>(
        `/rest/api/3/search/jql?${q}`,
      )
      const issues = body?.issues
      if (!Array.isArray(issues) || issues.length === 0) break
      for (const raw of issues) {
        // One unreadable row drops itself; it must not cost the rest of the page.
        const parsed = parseJiraIssue(raw)
        if (parsed) out.push(parsed)
      }
      token = typeof body?.nextPageToken === 'string' ? body.nextPageToken : undefined
      if (body?.isLast === true || !token || issues.length < pageSize) break
    }
    return out
  }

  async issueText(key: string): Promise<IssueText | null> {
    // One GET for both fields; the issue embeds the page of comments Jira considers current.
    const raw = await this.json<{
      fields?: { description?: unknown; comment?: { comments?: unknown[] } }
    }>(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=description,comment`)
    if (raw == null) return null
    const comments = (raw.fields?.comment?.comments ?? []).flatMap((c) => {
      if (typeof c !== 'object' || c === null) return []
      const row = c as { author?: { displayName?: unknown }; created?: unknown; body?: unknown }
      const body = adfToText(row.body)
      if (!body) return []
      return [
        {
          author: typeof row.author?.displayName === 'string' ? row.author.displayName : null,
          created: typeof row.created === 'string' ? row.created : null,
          body,
        },
      ]
    })
    return { description: adfToText(raw.fields?.description), comments }
  }

  async issueTypes(): Promise<string[]> {
    const raw = await this.json<unknown[]>('/rest/api/3/issuetype')
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    for (const item of raw) {
      if (typeof item !== 'object' || item === null) continue
      const name = str((item as { name?: unknown }).name)
      if (name) seen.add(name)
    }
    return [...seen]
  }

  async issuesByKeys(keys: string[], and?: string): Promise<Map<string, ParsedIssue>> {
    const out = new Map<string, ParsedIssue>()
    // Well-formed and de-duplicated before anything is spent: a malformed key is
    // a JQL syntax error, which would 400 the whole batch.
    const unique = [...new Set(keys.map((k) => k.trim().toUpperCase()).filter((k) => isIssueKey(k)))]
    for (let i = 0; i < unique.length; i += MAX_PAGE_SIZE) {
      const chunk = unique.slice(i, i + MAX_PAGE_SIZE)
      // maxPages 1: `key in (...)` over at most 100 keys returns at most 100 issues.
      const jql = `key in (${chunk.join(',')})${and ? ` AND ${and}` : ''}`
      const found = await this.search(jql, { pageSize: MAX_PAGE_SIZE, maxPages: 1 })
      for (const issue of found) out.set(issue.key.toUpperCase(), issue)
    }
    return out
  }

  /**
   * Sign in, and say who as: Settings' connection check, and the first call of every poll pass, so that a token
   * Jira won't take stops the pass before anything is read. A token without scopes signs in at the site. One with
   * scopes the site answers 401, and every other call as it would answer no one (each issue "does not exist"), so
   * on a 401 the token is tried through Atlassian's API, at the cloud id the site's tenant lookup names; where it
   * signs in, every later call goes. Throws the site's refusal when the API refuses the token too, or the API's
   * when it says a scope is missing.
   */
  async signIn(): Promise<{ accountId: string | null; displayName: string | null }> {
    this.base = this.cfg.siteUrl
    try {
      return await this.myself()
    } catch (atSite) {
      if (!(atSite instanceof JiraApiError) || atSite.status !== 401) throw atSite
      const cloudId = await this.cloudId()
      if (!cloudId) throw atSite
      this.base = `${ATLASSIAN_API}/ex/jira/${encodeURIComponent(cloudId)}`
      try {
        return await this.myself()
      } catch (viaApi) {
        this.base = this.cfg.siteUrl
        if (viaApi instanceof JiraApiError && viaApi.reason === 'missing_scope') throw viaApi
        throw atSite
      }
    }
  }

  /** The site's cloud id, from its public tenant lookup (no token sent); null when the site doesn't say. */
  private async cloudId(): Promise<string | null> {
    try {
      const res = await this.fetchImpl(`${this.cfg.siteUrl}/_edge/tenant_info`, {
        headers: { accept: 'application/json', 'user-agent': 'tuneloop' },
        signal: AbortSignal.timeout(JIRA_TIMEOUT_MS),
      })
      if (!res.ok) return null
      const body = (await res.json()) as { cloudId?: unknown }
      return typeof body.cloudId === 'string' && body.cloudId ? body.cloudId : null
    } catch {
      return null
    }
  }

  /** Who the email and token sign in as, wherever calls go now. */
  async myself(): Promise<{ accountId: string | null; displayName: string | null }> {
    const body = await this.json<{ accountId?: unknown; displayName?: unknown }>('/rest/api/3/myself')
    // A 404 here is not an answer about an issue: it is no Jira at this address.
    if (body == null) throw new JiraApiError('Jira /rest/api/3/myself: 404', 404)
    return {
      accountId: typeof body.accountId === 'string' ? body.accountId : null,
      displayName: typeof body.displayName === 'string' ? body.displayName : null,
    }
  }
}

/** A Jira response we could neither use nor call absent, with its status, and why when Jira said: a token with
 *  scopes that lacks the one a call needs. */
/**
 * Atlassian Document Format (Jira Cloud's rich text) as plain text: text
 * nodes run together, block nodes break lines (enterprise's `adfToText`). An
 * unknown node still gives its children's text, and a plain string is itself.
 * Unlike enterprise's, a link keeps its URL: a smart link (what Jira makes of
 * a pasted URL) holds no text, and a linked phrase holds only the phrase.
 */
export function adfToText(node: unknown): string {
  if (typeof node === 'string') return node.trim()
  if (typeof node !== 'object' || node === null) return ''
  const n = node as { type?: unknown; text?: unknown; content?: unknown; attrs?: { url?: unknown }; marks?: unknown }
  if (CARD_ADF.has(n.type as string) && typeof n.attrs?.url === 'string') return n.attrs.url
  if (n.type === 'text' && typeof n.text === 'string') {
    const marks = Array.isArray(n.marks) ? (n.marks as Array<{ type?: unknown; attrs?: { href?: unknown } }>) : []
    const href = marks.find((m) => m?.type === 'link' && typeof m.attrs?.href === 'string')?.attrs?.href as
      string | undefined
    return href && !n.text.includes(href) ? `${n.text} ${href}` : n.text
  }
  const children = Array.isArray(n.content) ? n.content : []
  const inner = children.map(adfToText).filter(Boolean)
  const block = typeof n.type === 'string' && n.type !== 'doc' && !INLINE_ADF.has(n.type)
  const joined = block ? inner.join('\n') : inner.join(n.type === 'doc' ? '\n' : '')
  return n.type === 'doc' ? joined.trim() : joined
}
const INLINE_ADF = new Set(['emoji', 'mention', 'inlineCard', 'hardBreak'])
const CARD_ADF = new Set(['inlineCard', 'blockCard', 'embedCard'])

export class JiraApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason?: 'missing_scope',
  ) {
    super(message)
    this.name = 'JiraApiError'
  }
}

/** Jira sends `Retry-After` in seconds on 429. Absent or garbage → a short pause;
 *  the header is tested for presence first, since `Number(null)` is 0. */
function retryAfterMs(res: Response): number {
  const header = res.headers.get('retry-after')
  if (header !== null) {
    const secs = Number(header)
    if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, MAX_RETRY_WAIT_MS)
  }
  return 1000
}
