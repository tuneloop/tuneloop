/**
 * From enterprise's `packages/core/src/processors/jira-ticket.ts`, two parts
 * (docs/internal/artifacts.md §3):
 *
 * - `ticketBoundaryKind`, with the MCP and acli matchers it reads, so the block
 *   partition cuts where enterprise's does and porting the rest of the ticket
 *   evidence later moves no block numbers.
 * - `parseKeySightings`' commit-message and PR-title carriers. Its branch
 *   carrier, and the Jira MCP and acli links (`parseTicketRefs`), come later
 *   (§11).
 *
 * The key regexes, the lookalike list and `ticketId` are `ticket-keys.ts`'s,
 * ported from the same file, so one copy names a key for every reader here.
 * Everything else is enterprise's, as written there.
 */
import { ISSUE_KEY, ISSUE_KEY_SCAN, LOOKALIKE_PROJECTS, ticketId } from '@tuneloop/cp-store/ticket-keys'
import type { Session, ToolCall } from '../core/model'
import { commandText, heredocAttachments, stripInertRegions } from './github-pr'

export type TicketRelation = 'created' | 'transitioned' | 'edited' | 'referenced'
export type TicketState = 'open' | 'in_progress' | 'done' | 'wont_do'

export interface TicketRef {
  /** Natural key `jira:PROJ-123`. */
  id: string
  /** Uppercase issue key, e.g. `PROJ-123`. */
  key: string
  relation: TicketRelation
  stateHint?: TicketState
  title?: string
  /** project / issue_key / issuetype / priority / assignee / parent_key / story_points / ... */
  details: Record<string, unknown>
  /** Index into `session.toolCalls`; -1 for a ref that came from a human prompt. */
  toolIndex: number
  /** For a human-prompt sighting (toolIndex -1): the user event's main-thread seq.
   *  No producer sets it yet — reserved for the passive key-sighting parser. */
  atSeq?: number
}

// MCP tool-name suffixes: official Atlassian camelCase | community snake_case.
const MCP_CREATE = /(?:createJiraIssue|create_issue)$/i
const MCP_TRANSITION = /(?:transitionJiraIssue|transition_issue)$/i

// acli jira workitem <verb> — matched against the executable skeleton so a
// quoted/heredoc mention of the command doesn't count.
const ACLI_CREATE = /\bacli\b.*\bjira\b.*\bworkitem\b.*\bcreate\b/i
const ACLI_TRANSITION = /\bacli\b.*\bjira\b.*\bworkitem\b.*\btransition\b/i

/**
 * `--help`/`-h` on an acli verb: the command still matches every verb matcher
 * above, but it PERFORMED NOTHING and its output is a usage screen full of
 * example keys (`$ acli jira workitem view KEY-123`).
 *
 * This guard only became necessary once shell results started yielding their
 * captured streams: while output was always empty, a help screen produced no keys
 * and so no refs. With stdout readable, the same three calls in the acli-parser
 * dogfood session minted KEY-1, KEY-2 and KEY-123 as real tickets — invented rows
 * that no Jira site would ever validate. Matched on the SKELETON, like the verbs,
 * so a quoted mention of `--help` inside a summary can't suppress a real call.
 */
const ACLI_HELP = /(?:^|\s)(?:--help|-h)(?:\s|$)/

// Flags are read off the RAW command (not the skeleton): the values live inside
// quotes, which the skeleton blanks. `--key "KEY-1,KEY-2"` may hold several keys.
const KEY_FLAG = /(?:--key|-k)\s+["']?([^"'\s]+)["']?/i

type Dict = Record<string, unknown>

const asDict = (v: unknown): Dict | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Dict) : null)
const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/**
 * Every plain-text view of a tool result: a string as-is; an array of content
 * blocks (`{type:'text', text}`) yields each block's text; a SHELL RESULT
 * ENVELOPE yields its captured streams.
 *
 * That third case is the whole reason this isn't two lines. A harness does not
 * hand back a shell result as text — the Claude Code adapter stores
 * `toolUseResult` verbatim, which for Bash is
 * `{stdout, stderr, interrupted, isImage, noOutputExpected}`. Returning `[]` for
 * it (the pre-fix behaviour) silently emptied the output of every `acli` call
 * while the command itself still matched, so the verb was recognized and
 * everything the verb needed from the response was not.
 *
 * `stderr` is included because `2>&1` is idiomatic in these transcripts and acli
 * writes some of its confirmations there; a caller only ever regex-matches the
 * result, so an extra stream can add a match but never corrupt one.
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
    // Named streams only — NOT a JSON.stringify of the whole envelope. Stringifying
    // would make every `^Summary:`/`^Type:` line unmatchable (the anchors need real
    // newlines, and escaping turns them into a literal `\n`), and would let an
    // unrelated field's contents pass as command output.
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
 * Best-effort issue JSON from a tool result: a structured object is taken as-is;
 * text candidates are parsed individually (the preamble often arrives as its own
 * content block), preferring the one shaped like an issue.
 *
 * The structured short-circuit requires the object to LOOK like an issue, because
 * a shell result is also a structured object — `{stdout, stderr, …}` — and taking
 * it as-is meant `acli ... --json` handed its envelope back as the issue. Every
 * field lookup then missed, and the real issue sat unread one level down in
 * `stdout`. Falling through to `textCandidates` (which now yields that stdout)
 * parses it properly.
 */
function loadIssueJson(raw: unknown): Dict | null {
  const direct = asDict(raw)
  if (direct && ('key' in direct || 'fields' in direct)) return direct
  const dicts = textCandidates(raw)
    .map(parseDict)
    .filter((d): d is Dict => d !== null)
  const parsed = dicts.find((d) => 'key' in d || 'fields' in d) ?? dicts[0] ?? null
  // Only after the text path has had its say: an MCP server may legitimately
  // return a flattened issue with neither field (a community server, or an
  // acknowledgement), and that was accepted before this gate existed.
  return parsed ?? direct
}

/**
 * Is this dict actually an issue, rather than something `loadIssueJson`'s
 * `?? direct` fallback let through? Used where a NON-issue must be indistinguishable
 * from "no JSON at all" — the acli branches, whose plain-text results parse to the
 * shell envelope `{stdout, stderr, …}`.
 */
function issueShaped(data: Dict | null): Dict | null {
  if (!data) return null
  return 'key' in data || 'fields' in data ? data : null
}

/** The issue key from an MCP result (`data.key`) or input args. Args are
 *  uppercased before matching — Jira accepts lowercase keys, artifacts don't. */
function extractIssueKey(data: Dict | null, args: Dict | null): string | null {
  const key = asStr(data?.key)
  if (key && ISSUE_KEY.test(key)) return key.toUpperCase()
  for (const field of ['issueKey', 'issue_key', 'issueIdOrKey']) {
    const val = asStr(args?.[field])?.toUpperCase()
    if (val && ISSUE_KEY.test(val)) return val
  }
  return null
}

function detailsFromKey(issueKey: string): Dict {
  return { project: issueKey.split('-', 1)[0]!.toUpperCase(), issue_key: issueKey.toUpperCase() }
}

function scanKeys(text: string | null | undefined): string[] {
  if (!text) return []
  return [...text.matchAll(ISSUE_KEY_SCAN)].map((m) => m[1]!)
}

/** Keys off an acli `--key/-k` flag value (comma-separated list allowed). */
function keysFromFlag(command: string): string[] {
  const m = KEY_FLAG.exec(command)
  return m ? scanKeys(m[1]!.toUpperCase()) : []
}

function firstNonEmpty<T>(...lists: T[][]): T[] {
  return lists.find((l) => l.length > 0) ?? []
}

/**
 * Does this ONE tool call create or transition a Jira ticket? The block-boundary
 * question (design §3a), answered here rather than in `blocks.ts` so the Jira
 * matchers and the issue-key gate stay in one file — `create_issue$` also matches
 * GitHub's MCP `create_issue`, and a second copy of that gate is exactly the
 * two-tables-one-fact drift the repo has been bitten by.
 *
 * **Invariant with `parseTicketRefs`**: this returns non-null exactly when that
 * function would emit a `created`/`transitioned` ref for the same call — the same
 * verb matchers, the same key gates. So the partition cuts precisely where the
 * ticket facts say a create/transition happened, and the two can never disagree
 * about which call it was. A call that names no issue key (a failed create whose
 * result carried none) yields no ref and no boundary.
 *
 * Deliberately per-call and session-free otherwise: unlike `parseTicketRefs` it
 * needs no cross-call transition map, because the boundary fires on ANY
 * transition regardless of whether the target state was recoverable.
 *
 * Non-boundaries, per §3a: reads (`getJiraIssue`, `acli ... view`),
 * `getTransitionsForJiraIssue` (a read — and safely distinct, since
 * MCP_TRANSITION is `$`-anchored and `...ForJiraIssue` doesn't end in
 * `transitionJiraIssue`), `editJiraIssue` (metadata housekeeping), and comments
 * (too frequent — would shred long sessions).
 */
export function ticketBoundaryKind(tc: ToolCall): 'ticket_create' | 'ticket_transition' | null {
  if (tc.action === 'mcp_call') {
    const args = asDict(tc.input)
    // The key gate: a Jira create/transition always names an issue, in the args
    // or the response. GitHub's `create_issue` never does, so it never matches.
    if (MCP_CREATE.test(tc.name)) {
      return extractIssueKey(loadIssueJson(tc.result.raw), args) ? 'ticket_create' : null
    }
    if (MCP_TRANSITION.test(tc.name)) {
      return extractIssueKey(null, args) ? 'ticket_transition' : null
    }
    return null
  }
  if (tc.action === 'shell' && typeof tc.target.command === 'string') {
    const raw = tc.target.command
    const exec = stripInertRegions(raw)
    // Same gate as parseTicketRefs — a help screen creates and transitions
    // nothing, so it must not open a block boundary either. The two functions
    // are invariant-bound (see the note above); a guard in one only.
    if (ACLI_HELP.test(exec)) return null
    const output = textCandidates(tc.result.raw).join('\n')
    // Verbs match the executable skeleton, keys the raw command — same split as
    // parseTicketRefs (values live inside quotes, which the skeleton blanks).
    if (ACLI_CREATE.test(exec)) {
      // A create's key exists only in the RESPONSE — a `... AL-140 created` line, or
      // `key` in a `--json` body — so an unparseable/failed create is no boundary.
      // The JSON arm mirrors parseTicketRefs's create branch exactly: the two are
      // invariant-bound, so a `--json` create that yields a `created` ref there MUST
      // cut the partition here. Reading only the text would have left every
      // `--json` create mid-block.
      if (extractIssueKey(issueShaped(loadIssueJson(tc.result.raw)), null)) return 'ticket_create'
      return scanKeys(output).length ? 'ticket_create' : null
    }
    if (ACLI_TRANSITION.test(exec)) {
      return firstNonEmpty(keysFromFlag(raw), scanKeys(raw), scanKeys(output)).length ? 'ticket_transition' : null
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Passive key sightings — keys the session wrote down rather than acted on:
// the branch name, `git commit` messages, and PR titles. Coverage for sessions
// whose agents never call Jira tools (design §2); the outcomes-ticket processor
// stores these as `contributed` with source='derived'.

/**
 * WHERE a key was written down. `commit_message` covers all three ways git can
 * be handed a message (inline flag, stdin heredoc, stdin pipe) because the
 * origin names the CARRIER, not the syntax that delivered it — a key in a commit
 * message is the same evidence however the shell got the text there.
 *
 * Ours: `branch` is not sighted yet (docs/internal/artifacts.md §11).
 */
export type SightingOrigin = 'branch' | 'commit_message' | 'pr_title'

export interface KeySighting extends TicketRef {
  relation: 'referenced'
  /** Always derived: the key was merely sighted, no Jira operation happened. */
  source: 'derived'
  confidence: number
  origin: SightingOrigin
}

export const SIGHTING_CONFIDENCE = 0.4
export const ASSIGNED_SIGHTING_CONFIDENCE = 0.8

// Same skeleton test blocks.ts uses for the commit boundary.
const GIT_COMMIT_SKELETON = /\bgit\b[^\n]*\bcommit\b/

// -m/--message values off the RAW command — the skeleton blanks quotes (same
// reasoning as KEY_FLAG above). Handles combined short flags (-am), `=` or
// space separation, and the harness-favorite `-m "$(cat <<'EOF' ... EOF)"`
// (the whole substitution is one double-quoted value, heredoc body included).
const COMMIT_MSG_FLAG = /(?:^|\s)(?:-[a-zA-Z]*m|--message)(?:=|\s+)(?:"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+))/g

/**
 * `git commit` told to take its message from STDIN: `-F -`, `--file=-`, and the
 * combined-flag forms (`-qF -`, `-F-`). This is the second of git's two ways to
 * be handed a message, and it is the one a real message usually arrives by:
 * a subject line, a body and trailers are painful to pass inline, so anything
 * multi-line gets piped in. Reading only `-m` therefore misses the CAREFUL
 * commits and keeps the terse ones — a bias, not a random gap.
 *
 * `-F <file>` (a NAME, not `-`) is deliberately excluded: the message lives in a
 * file whose contents are nowhere in the transcript, so there is nothing to read
 * and pretending otherwise would invent evidence.
 */
const COMMIT_MSG_STDIN = /(?:^|\s)(?:-[a-zA-Z]*F|--file)(?:=|\s*)-(?=\s|$)/

/**
 * `echo`/`printf` string values, for the pipe form (`printf '...' | git commit -F -`).
 * Only consulted when the command has no heredoc feeding the commit, so a session
 * that pipes its message instead of attaching it is not silently skipped.
 */
const ECHOED_TEXT = /(?:^|[\s|(])(?:echo|printf)\s+(?:-[a-zA-Z]+\s+)*(?:"((?:\\.|[^"\\])*)"|'([^']*)')/g

// `gh pr create|edit` — the PR title is a NAME for the work, like a commit subject.
const GH_PR_SKELETON = /\bgh\s+pr\s+(?:create|edit)\b/

/**
 * --title / -t values off the RAW command, same three quoting cases as
 * COMMIT_MSG_FLAG (which also covers `--title "$(cat <<'EOF' ... EOF)"`).
 *
 * The title is the carrier that SURVIVES: a squash merge replaces every commit
 * message with one generated from it, branch names go keyless constantly
 * (`fix-login`, anything made in the GitHub UI), and every off-the-shelf
 * Jira↔GitHub integration reads it first. `--body` is deliberately NOT read —
 * a body is prose that discusses tickets it isn't doing ("unlike AL-95, this…"),
 * where a title, like a commit subject, NAMES the work.
 */
const PR_TITLE_FLAG = /(?:^|\s)(?:--title|-t)(?:=|\s+)(?:"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+))/g

// A PR opened through the GitHub MCP server rather than the CLI: the title is a field.
const MCP_PR_WRITE = /pull_request/i
const MCP_PR_WRITE_VERB = /(?:create|update|edit)/i

/**
 * Both fields are UNUSED in production — `outcomes-ticket` calls
 * `parseKeySightings(session)` with no options, so `LOOKALIKE_PROJECTS` plus the
 * low base confidence are the only active guards. Exercised by unit tests only.
 */
export interface SightingOptions {
  /**
   * Issue keys to trust unconditionally: takes ASSIGNED_SIGHTING_CONFIDENCE and
   * bypasses both guards below. No production caller — see above.
   */
  assignedKeys?: ReadonlySet<string>
  /** When set, sightings whose project prefix isn't listed are dropped (unless assigned). */
  knownProjects?: ReadonlySet<string>
}

/**
 * Does this heredoc's opening line belong to a commit / a PR write? The line is
 * put through the skeleton first, so a quoted mention (`echo "git commit -F -"
 * <<EOF`) doesn't pass as the real thing.
 */
const isCommitOwner = (owner: string) => GIT_COMMIT_SKELETON.test(stripInertRegions(owner))
const isPrOwner = (owner: string) => GH_PR_SKELETON.test(stripInertRegions(owner))

/**
 * Keys in a commit MESSAGE, whichever of the three ways git was handed one.
 *
 * `exec` is the caller's already-computed skeleton; values are read from `raw`
 * because the skeleton blanks quoted text and strips inert heredoc bodies —
 * which is exactly where a message lives.
 *
 * The stdin arm asks `heredocAttachments` WHO each body was fed to and keeps only
 * the bodies a `git commit … -F -` owns. That ownership test is the whole
 * precision guard: `cat >> design.md <<'EOF'` in the same session attaches a
 * document that merely discusses tickets, and it is indistinguishable from a
 * commit message by content alone.
 */
function commitMessageKeys(raw: string, exec: string): string[] {
  const keys: string[] = []
  // Flag values come off the text a COMMIT owns: that keeps the harness-favorite
  // `-m "$(cat <<'EOF' ... EOF)"` (whose heredoc opens on the commit's own line)
  // while dropping a `cat >> design.md <<'EOF'` body, where a quoted example
  // `git commit -m "AL-99: ..."` is documentation, not a commit that happened.
  for (const m of commandText(raw, isCommitOwner).matchAll(COMMIT_MSG_FLAG)) {
    keys.push(...scanKeys(m[1] ?? m[2] ?? m[3]))
  }
  if (!COMMIT_MSG_STDIN.test(exec)) return keys
  const attached = heredocAttachments(raw).filter((h) => isCommitOwner(h.owner) && COMMIT_MSG_STDIN.test(h.owner))
  if (attached.length > 0) {
    // Only the attachment(s): text AFTER the terminator is the next command,
    // never part of the message.
    for (const h of attached) keys.push(...scanKeys(h.body))
    return keys
  }
  // No attachment, but the commit still wants stdin — the message came through a
  // pipe (`printf 'AL-1: …' | git commit -F -`).
  for (const m of raw.matchAll(ECHOED_TEXT)) {
    keys.push(...scanKeys(m[1] ?? m[2]))
  }
  return keys
}

/** Keys in a PR title as typed on a `gh pr create|edit` command line. */
function prTitleKeys(raw: string): string[] {
  const keys: string[] = []
  // Same ownership rule as the commit message: read the title a PR write owns,
  // not a `--title` quoted inside a document (see commitMessageKeys).
  for (const m of commandText(raw, isPrOwner).matchAll(PR_TITLE_FLAG)) {
    keys.push(...scanKeys(m[1] ?? m[2] ?? m[3]))
  }
  return keys
}

/**
 * Find every Jira key passively sighted in the session — in a `git commit`
 * message, or in a PR title. Verbs match the executable skeleton (a
 * quoted/heredoc mention of `git commit` doesn't count), and keys are read from
 * the message/title VALUES only, so a branch key in an adjacent `git push` never
 * leaks in. The scan is case-sensitive: `feat/proj-123` is not a sighting.
 *
 * `gh pr create --fill` (title generated from the commits) yields nothing here by
 * design — there is no title on the command line, and the commits it would copy
 * are already read by the commit arm.
 *
 * Ours: enterprise's first line, the session's branch (toolIndex -1), is not read
 * yet (docs/internal/artifacts.md §11).
 */
export function parseKeySightings(session: Session, opts: SightingOptions = {}): KeySighting[] {
  const sightings: KeySighting[] = []
  const emit = (keys: string[], origin: SightingOrigin, toolIndex: number) => {
    for (const key of new Set(keys)) {
      const assigned = opts.assignedKeys?.has(key) ?? false
      if (!assigned) {
        const project = key.split('-', 1)[0]!
        if (LOOKALIKE_PROJECTS.has(project)) continue
        if (opts.knownProjects && !opts.knownProjects.has(project)) continue
      }
      sightings.push({
        id: ticketId(key),
        key,
        relation: 'referenced',
        source: 'derived',
        confidence: assigned ? ASSIGNED_SIGHTING_CONFIDENCE : SIGHTING_CONFIDENCE,
        origin,
        details: detailsFromKey(key),
        toolIndex,
      })
    }
  }

  session.toolCalls.forEach((t, i) => {
    if (t.action === 'mcp_call') {
      // A PR opened via the GitHub MCP server: the title is a structured field,
      // so there is no command line to parse and no skeleton to guard on.
      if (!MCP_PR_WRITE.test(t.name) || !MCP_PR_WRITE_VERB.test(t.name)) return
      const title = asDict(t.input)?.title
      if (typeof title === 'string') emit(scanKeys(title), 'pr_title', i)
      return
    }
    if (t.action !== 'shell' || typeof t.target.command !== 'string') return
    const raw = t.target.command
    const exec = stripInertRegions(raw)
    // Not else-if: one command routinely commits AND opens the PR.
    if (GIT_COMMIT_SKELETON.test(exec)) emit(commitMessageKeys(raw, exec), 'commit_message', i)
    if (GH_PR_SKELETON.test(exec)) emit(prTitleKeys(raw), 'pr_title', i)
  })

  return sightings
}
