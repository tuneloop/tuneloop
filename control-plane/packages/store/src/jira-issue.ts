/**
 * Reading a Jira issue payload into a ticket's facts (docs/internal/artifacts.md §7).
 *
 * Ported from enterprise's `packages/core/src/processors/jira-ticket.ts`: the
 * part of it the REST client reads through. `parseJiraIssue` and everything it
 * needs, `normalizeJiraState` with `NEGATIVE_OUTCOMES`, `COMPLETED_STATES` and
 * `STORY_POINTS_FIELD`, unchanged. The extractors keep their `args` parameter
 * although only `null` reaches it here: it is how the tool-call parsers that
 * come next (§11) read the same payloads, and keeping it means porting them is
 * an import, not a second reading of one JSON.
 *
 * The key regex and `ticketId` come from `ticket-keys.ts`, the same port, so a
 * key is recognized here exactly where the PR poll and the analysis loop find it.
 */
import { ISSUE_KEY } from './ticket-keys'

export type TicketState = 'open' | 'in_progress' | 'done' | 'wont_do'

// The vocabulary of "closed without shipping" — done-category + one of these → wont_do.
//
// ONE set, read by three paths in enterprise: a resolution name, a STATUS name
// (AL-149), and a transition name. Matched WHOLE-STRING, never as a substring: a
// site whose status reads "Done — won't fix the remainder" has shipped something.
// An unrecognized custom name falls back to the statusCategory.
export const NEGATIVE_OUTCOMES = new Set([
  "won't do",
  'wont do',
  "wont't do", // seen in the wild; a Jira admin's typo becomes a permanent status name
  'duplicate',
  'cannot reproduce',
  "won't fix",
  'wontfix',
  'invalid',
  'declined',
  'abandoned',
  'cancelled',
  'canceled',
])

/** Whole-string, case/space-insensitive membership in the negative vocabulary. */
export function isNegativeOutcome(name?: string | null): boolean {
  return !!name && NEGATIVE_OUTCOMES.has(name.trim().toLowerCase())
}

/** Shared bug/defect issue-type matcher used by both defect sweep and defect trace. */
export const BUG_ISSUETYPE = /bug|defect/i

/** True when a Jira issue type name represents a bug or defect. */
export function isBugIssueType(name?: string | null): boolean {
  return !!name && BUG_ISSUETYPE.test(name)
}

/**
 * SHIPPED — the states that earn a `completed_at`.
 *
 * `done` only, deliberately narrower than "terminal" (AL-129). `wont_do` is
 * terminal but never shipped, and `completed_at` is what cost per done ticket
 * keys on, so counting cancelled work as completed would report abandoned work
 * as delivered. Jira does set `resolutiondate` for Won't Do / Duplicate; that is
 * deliberately not carried into `completed_at`.
 */
export const COMPLETED_STATES: ReadonlySet<TicketState> = new Set(['done'])

/**
 * Map Jira statusCategory.key + resolution + status NAME to the normalized state.
 *
 * The done category is ambiguous by construction: Jira has no "cancelled"
 * category, so shipped and abandoned work both land in `done`. Three fields can
 * break the tie: `resolution.name` (the intended home, and the strongest), then
 * `status.name` (a custom "Wont do" column wired to the default `Done`
 * resolution), then neither (the category decides). An explicitly negative
 * resolution wins over the status name; a positive resolution does NOT veto a
 * negative name.
 */
export function normalizeJiraState(
  statusCategoryKey?: string | null,
  resolution?: string | null,
  statusName?: string | null,
): TicketState | undefined {
  if (!statusCategoryKey) return undefined
  const key = statusCategoryKey.toLowerCase()
  if (key === 'new') return 'open'
  if (key === 'indeterminate') return 'in_progress'
  if (key === 'done') return isNegativeOutcome(resolution) || isNegativeOutcome(statusName) ? 'wont_do' : 'done'
  return undefined
}

type Dict = Record<string, unknown>

const asDict = (v: unknown): Dict | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Dict) : null)
const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/**
 * Every plain-text view of a tool result: a string as-is; an array of content
 * blocks (`{type:'text', text}`) yields each block's text; a shell result
 * envelope yields its captured streams (`stdout`, `stderr`), named streams only.
 */
function textCandidates(raw: unknown): string[] {
  if (typeof raw === 'string') return [raw]
  if (Array.isArray(raw)) {
    const out: string[] = []
    for (const item of raw) {
      if (typeof item === 'string') out.push(item)
      else {
        const t = asDict(item)?.text
        if (typeof t === 'string') out.push(t)
      }
    }
    return out
  }
  const dict = asDict(raw)
  if (dict) {
    const out: string[] = []
    for (const field of ['stdout', 'stderr']) {
      const v = dict[field]
      if (typeof v === 'string' && v !== '') out.push(v)
    }
    return out
  }
  return []
}

/**
 * Parse a JSON object out of result text. Handles the non-JSON preamble the
 * Atlassian MCP server prepends (`[IMPORTANT: ...]\n{...}`): when the direct
 * parse fails, scan to the first `{` and retry from there.
 */
function parseDict(text: string): Dict | null {
  try {
    const d = asDict(JSON.parse(text))
    if (d) return d
  } catch {
    /* fall through to the preamble scan */
  }
  const idx = text.indexOf('{')
  if (idx > 0) {
    try {
      return asDict(JSON.parse(text.slice(idx)))
    } catch {
      /* not JSON */
    }
  }
  return null
}

/**
 * Best-effort issue JSON: a structured object that looks like an issue is taken
 * as-is; text candidates are parsed individually, preferring the one shaped
 * like an issue; a structured object with neither field is the last resort.
 */
function loadIssueJson(raw: unknown): Dict | null {
  const direct = asDict(raw)
  if (direct && ('key' in direct || 'fields' in direct)) return direct
  const dicts = textCandidates(raw)
    .map(parseDict)
    .filter((d): d is Dict => d !== null)
  const parsed = dicts.find((d) => 'key' in d || 'fields' in d) ?? dicts[0] ?? null
  return parsed ?? direct
}

/** The issue key from a result (`data.key`) or input args. Args are uppercased
 *  before matching — Jira accepts lowercase keys, artifacts don't. */
function extractIssueKey(data: Dict | null, args: Dict | null): string | null {
  const key = asStr(data?.key)
  if (key && ISSUE_KEY.test(key)) return key.toUpperCase()
  for (const field of ['issueKey', 'issue_key', 'issueIdOrKey']) {
    const val = asStr(args?.[field])?.toUpperCase()
    if (val && ISSUE_KEY.test(val)) return val
  }
  return null
}

/** `fields` container of an issue response; some community servers flatten it. */
function fieldsOf(data: Dict | null): Dict | null {
  if (!data) return null
  return asDict(data.fields) ?? data
}

function extractStatusCategory(data: Dict | null): string | null {
  const cat = asDict(asDict(fieldsOf(data)?.status)?.statusCategory)
  return asStr(cat?.key)
}

function extractResolution(data: Dict | null): string | null {
  return asStr(asDict(fieldsOf(data)?.resolution)?.name)
}

/** The status's own NAME, beside its category (AL-149). */
function extractStatusName(data: Dict | null): string | null {
  return asStr(asDict(fieldsOf(data)?.status)?.name)
}

/** Summary from the response fields, falling back to the input args (top-level
 *  `summary` on a create, `fields.summary` on an edit). */
function extractTitle(data: Dict | null, args: Dict | null): string | undefined {
  return asStr(fieldsOf(data)?.summary) ?? asStr(args?.summary) ?? asStr(asDict(args?.fields)?.summary) ?? undefined
}

/**
 * The story-point custom field id, shared with the REST client's field request
 * (`jira-gateway.ts`) so the field we ASK for and the field we READ can never
 * drift.
 *
 * Story points have no stable id in Jira: they live in a custom field whose id
 * is assigned per site. `customfield_10016` is 'Story point estimate', what
 * recent Cloud sites provision. It is the deliberate single choice for now, not
 * an assumption that it is universal; every consumer reads `details.story_points`.
 */
export const STORY_POINTS_FIELD = 'customfield_10016'

/**
 * Story points, from either of the two shapes they arrive in: a readable name
 * ('Story Points', 'Story point estimate') or the opaque id above, matched
 * EXACTLY (a prefix scan would read a form count as an estimate).
 */
function extractStoryPoints(fields: Dict | null, args: Dict | null): number | undefined {
  for (const src of [fields, args]) {
    if (!src) continue
    for (const [k, v] of Object.entries(src)) {
      if (/^story[ _]?points?( estimate)?$/i.test(k) && typeof v === 'number') return v
    }
  }
  const byId = fields?.[STORY_POINTS_FIELD]
  return typeof byId === 'number' ? byId : undefined
}

/** The details payload for a ticket artifact's `details` column. */
function extractDetails(data: Dict | null, args: Dict | null): Dict {
  const out: Dict = {}
  if (!data) return fillFromArgs(out, args)
  const fields = fieldsOf(data)

  const key = asStr(data.key)
  if (key) {
    out.issue_key = key.toUpperCase()
    if (key.includes('-')) out.project = key.split('-', 1)[0]!.toUpperCase()
  }

  if (fields) {
    const issuetype = asStr(asDict(fields.issuetype)?.name)
    if (issuetype) out.issuetype = issuetype
    const priority = asStr(asDict(fields.priority)?.name)
    if (priority) out.priority = priority
    if (Array.isArray(fields.labels) && fields.labels.length) out.labels = fields.labels
    if (Array.isArray(fields.components) && fields.components.length) {
      out.components = fields.components.map((c) => asStr(asDict(c)?.name) ?? c).filter(Boolean)
    }
    for (const [who, prefix] of [
      ['assignee', 'assignee'],
      ['reporter', 'reporter'],
    ] as const) {
      const person = asDict(fields[who])
      if (person) {
        const accountId = asStr(person.accountId)
        if (accountId) out[`${prefix}_account_id`] = accountId
        const displayName = asStr(person.displayName)
        if (displayName) out[`${prefix}_display_name`] = displayName
        // Display only, and only when the site's privacy settings expose it.
        // Nothing joins it to `users`.
        const email = asStr(person.emailAddress)
        if (email) out[`${prefix}_email`] = email.toLowerCase()
      }
    }
    const resolution = asStr(asDict(fields.resolution)?.name)
    if (resolution) out.resolution = resolution
    const parent = asDict(fields.parent)
    const parentKey = asStr(parent?.key)
    if (parentKey) {
      out.parent_key = parentKey.toUpperCase()
      // Real issue responses nest the parent's own fields: enough to give the
      // parent's stub row a type and a title.
      const parentFields = asDict(parent!.fields)
      const parentType = asStr(asDict(parentFields?.issuetype)?.name)
      if (parentType) out.parent_issuetype = parentType
      const parentSummary = asStr(parentFields?.summary)
      if (parentSummary) out.parent_summary = parentSummary
    }
    const points = extractStoryPoints(fields, args)
    if (points !== undefined) out.story_points = points
  }

  return fillFromArgs(out, args)
}

/** A parent issue key from an arg value: a bare string or `{key}`. */
function parentKeyFromArg(v: unknown): string | null {
  const key = asStr(v) ?? asStr(asDict(v)?.key)
  if (!key) return null
  const upper = key.toUpperCase()
  return ISSUE_KEY.test(upper) ? upper : null
}

/** Backfill details the response didn't carry from the input args. */
function fillFromArgs(out: Dict, args: Dict | null): Dict {
  if (!args) return out
  if (!('project' in out)) {
    const proj = asStr(args.projectKey) ?? asStr(args.project)
    if (proj) out.project = proj.toUpperCase()
  }
  if (!('issuetype' in out)) {
    const it = asStr(args.issueTypeName) ?? asStr(args.issueType) ?? asStr(args.issuetype)
    if (it) out.issuetype = it
  }
  if (!('parent_key' in out)) {
    const parent =
      parentKeyFromArg(args.parent) ??
      parentKeyFromArg(asDict(args.additional_fields)?.parent) ??
      parentKeyFromArg(asDict(args.fields)?.parent)
    if (parent) out.parent_key = parent
  }
  if (!('story_points' in out)) {
    const points = extractStoryPoints(null, args)
    if (points !== undefined) out.story_points = points
  }
  return out
}

/**
 * Jira's own timestamp format (`2026-08-04T12:00:00.000+0000`) normalized to a
 * Z-suffixed ISO string. Load-bearing: `details.source_updated_at` is compared
 * as text, and an offset-suffixed string does not sort against a Z-suffixed one.
 * Unparseable input yields undefined rather than `Invalid Date`.
 */
function isoTs(v: unknown): string | undefined {
  const s = asStr(v)
  if (!s) return undefined
  const ms = Date.parse(s)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

/** An issue reduced to the facts an artifact row needs. */
export interface ParsedIssue {
  /** Uppercase issue key. */
  key: string
  state?: TicketState
  title?: string
  /** `fields.updated`: the input to the snapshot's freshness gate. */
  updatedAt?: string
  /** `fields.created`: when the issue was created, per Jira. Immutable there. */
  createdAt?: string
  /** `fields.resolutiondate`: when the ticket left the board, per Jira. */
  resolvedAt?: string
  details: Record<string, unknown>
}

/**
 * Parse one Jira issue payload (a REST response, or an MCP tool result) into
 * the artifact facts. Null when the payload carries no usable issue key.
 */
export function parseJiraIssue(raw: unknown): ParsedIssue | null {
  const data = loadIssueJson(raw)
  const key = extractIssueKey(data, null)
  if (!key) return null
  const fields = fieldsOf(data)
  const out: ParsedIssue = {
    key,
    details: extractDetails(data, null),
  }
  const state = normalizeJiraState(extractStatusCategory(data), extractResolution(data), extractStatusName(data))
  if (state) out.state = state
  const title = extractTitle(data, null)
  if (title) out.title = title
  const updatedAt = isoTs(fields?.updated)
  if (updatedAt) out.updatedAt = updatedAt
  const createdAt = isoTs(fields?.created)
  if (createdAt) out.createdAt = createdAt
  const resolvedAt = isoTs(fields?.resolutiondate)
  if (resolvedAt) out.resolvedAt = resolvedAt
  return out
}
