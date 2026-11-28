/**
 * Enterprise's `packages/core/src/processors/github-pr.ts`, ported but for
 * `enrichPrArtifact`: a PR's live details come from `pull_requests`, which the
 * GitHub poll keeps (docs/artifacts.md §4), and are joined in when its row is
 * written (`store.ts`), not fetched while a session is analysed.
 *
 * One change of ours: a PR's id and repo are lowercased (`pr:owner/repo:N`), so
 * a link written here meets the poll's row for it whatever case a URL or
 * `--repo` was typed in. Its URL keeps the case it was written in.
 *
 * Enterprise's comment, as it stands there:
 *
 * Shared GitHub-PR helpers used by both `outcomes-git` (PRs a session created or
 * merged) and `enrich-session` (PRs a session reviewed). Keeping the detection
 * and `gh`-enrichment in one place means both processors agree on a PR's identity
 * (`pr:owner/repo:num`) and never drift on parsing rules.
 */
import type { Session } from '../core/model'
import type { ArtifactInput } from '../store/types'

// Host is intentionally not pinned to github.com so a pasted GitHub Enterprise Server PR
// URL parses too. Non-capturing host keeps owner/repo/num at m[1..3]; a matched URL's real
// host is preserved via m[0] (see pushRef)
const PR_URL = /https:\/\/[^/\s]+\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/

/**
 * create/merge = the session changed the PR; read = it only inspected the PR;
 * review = it EXPLICITLY posted a review (`gh pr review`, an MCP review tool) — a
 * deterministic, non-LLM "this session reviewed PR X" signal (Layer 1).
 */
export type PrRefKind = 'create' | 'merge' | 'read' | 'review'

/** The verdict carried by an explicit review, when the command/input reveals it. */
export type PrVerdict = 'approved' | 'changes_requested' | 'commented'

export interface PrRef {
  /** Natural key `pr:owner/repo:num`. */
  id: string
  owner: string
  repo: string
  num: string
  /** Canonical PR URL, safe to pass to `gh pr view`. */
  url: string
  kind: PrRefKind
  /** Index into `session.toolCalls` this ref came from; -1 for a human prompt. */
  toolIndex: number
  /** For a human-pasted link (toolIndex -1): the main-thread seq of the user event it
   *  appeared in, so a caller can map it to the block that turn opened. Unset for tool refs. */
  atSeq?: number
  /** Only set for kind 'review': approve / request-changes / comment. */
  verdict?: PrVerdict
}

// gh verbs that MUTATE a PR (the only thing outcomes-git attributes as created).
const CREATE_VERB = /\bgh\s+pr\s+create\b/
const MERGE_VERB = /\bgh\s+pr\s+merge\b/
// `gh pr review` = an explicit posted review (Layer 1) — handled before READ_VERB.
const REVIEW_VERB = /\bgh\s+pr\s+review\b/
// gh verbs that READ/inspect a PR — an intentful "this session looked at PR X".
const READ_VERB = /\bgh\s+pr\s+(?:view|diff|checkout|comment|edit|ready|close|reopen|status)\b/
// Pull the PR number out of a gh command: `gh pr diff 21 ...` / `gh pr review #21`.
const PR_NUM = /\bgh\s+pr\s+(?:view|diff|checkout|comment|review|edit|ready|close|reopen|status)\s+#?(\d+)\b/
const REPO_FLAG = /--repo[=\s]+([^\s/]+)\/([^\s]+)/

/** Read the review verdict off a `gh pr review` command's flags. */
function reviewVerdict(exec: string): PrVerdict {
  if (/--approve\b/.test(exec)) return 'approved'
  if (/--request-changes\b/.test(exec)) return 'changes_requested'
  return 'commented'
}

/** Read the review verdict off a GitHub MCP review input ({ event: 'APPROVE' | ... }). */
function mcpVerdict(input: unknown): PrVerdict {
  const ev = input && typeof input === 'object' ? (input as Record<string, unknown>).event : undefined
  if (typeof ev === 'string') {
    if (/approve/i.test(ev)) return 'approved'
    if (/request[_-]?changes/i.test(ev)) return 'changes_requested'
  }
  return 'commented'
}

/**
 * Find every PR this session intentfully created, merged, or read. "Intentful"
 * means the PR is the TARGET of an action — a `gh pr <verb>`, a web fetch of the
 * PR URL, an MCP pull-request tool, or a PR link in a human prompt — NOT a PR URL
 * that merely floated through some unrelated tool's output (that scan caused past
 * false positives; see outcomes-git history). Only refs that resolve to a full
 * `owner/repo/num` are returned; a bare `gh pr diff 21` with no `--repo` is skipped.
 */
export function parsePrRefs(session: Session): PrRef[] {
  const refs: PrRef[] = []
  // `url` = the real matched URL when the ref came from a link (host is ground truth, incl.
  // GHES); omitted for a host-less ref (`--repo` command / MCP input) → github.com fallback.
  const pushRef = (
    owner: string,
    repo: string,
    num: string,
    kind: PrRefKind,
    toolIndex: number,
    url?: string,
    verdict?: PrVerdict,
  ) => {
    refs.push({
      id: prId(owner, repo, num),
      owner,
      repo,
      num,
      url: url ?? canonicalUrl(owner, repo, num),
      kind,
      toolIndex,
      ...(verdict ? { verdict } : {}),
    })
  }
  // Resolve a PR identity from the FIRST source that yields one (preferring tool
  // output, then the command) — mirrors the original `raw ?? exec` semantics.
  const addUrl = (kind: PrRefKind, toolIndex: number, ...sources: unknown[]): boolean => {
    for (const src of sources) {
      const url = matchPrUrl(src)
      if (!url) continue
      const m = PR_URL.exec(url)
      if (!m || !m[1] || !m[2] || !m[3]) continue
      pushRef(m[1], m[2], m[3], kind, toolIndex, url)
      return true
    }
    return false
  }
  // Identity from a `gh pr <verb> <num> ... --repo o/r` command (URL or num+repo).
  const fromShell = (exec: string, kind: PrRefKind, toolIndex: number, verdict?: PrVerdict): boolean => {
    const url = matchPrUrl(exec)
    if (url) {
      const m = PR_URL.exec(url)
      if (m && m[1] && m[2] && m[3]) {
        pushRef(m[1], m[2], m[3], kind, toolIndex, url, verdict)
        return true
      }
    }
    const numM = PR_NUM.exec(exec)
    const repoM = REPO_FLAG.exec(exec)
    if (numM && repoM && repoM[1] && repoM[2]) {
      pushRef(repoM[1], repoM[2], numM[1]!, kind, toolIndex, undefined, verdict)
      return true
    }
    return false
  }

  session.toolCalls.forEach((t, i) => {
    if (t.action === 'shell' && typeof t.target.command === 'string') {
      // Match against the executable skeleton so a PR command quoted inside a
      // heredoc/string literal (fixtures, doc text) isn't counted.
      const exec = stripInertRegions(t.target.command)
      if (CREATE_VERB.test(exec) || MERGE_VERB.test(exec)) {
        const kind: PrRefKind = MERGE_VERB.test(exec) ? 'merge' : 'create'
        // gh prints the new PR's URL to stdout on create; merge is often given it.
        addUrl(kind, i, t.result.raw, exec)
      } else if (REVIEW_VERB.test(exec)) {
        // Explicit posted review (Layer 1) — identity + verdict from the command.
        fromShell(exec, 'review', i, reviewVerdict(exec))
      } else if (READ_VERB.test(exec)) {
        // Identity must come from the command itself (URL, or num + --repo) — we do
        // NOT scan result output for a read, to avoid incidental-URL false positives.
        fromShell(exec, 'read', i)
      }
    } else if (t.action === 'mcp_call' && /pull_request/i.test(t.name)) {
      if (/review/i.test(t.name)) {
        // create/submit/add ...review = POSTING a review; get/list ...review = reading.
        if (/(?:create|submit|add)/i.test(t.name)) {
          const ref = resolveMcpInput(t.input)
          if (ref) refs.push({ ...ref, kind: 'review', toolIndex: i, verdict: mcpVerdict(t.input) })
        } else {
          const ref = resolveMcpInput(t.input)
          if (ref) refs.push({ ...ref, kind: 'read', toolIndex: i })
          else addUrl('read', i, t.input)
        }
      } else if (/(?:create|merge|update)/i.test(t.name)) {
        const kind: PrRefKind = /merge/i.test(t.name) ? 'merge' : 'create'
        addUrl(kind, i, t.result.raw, t.input)
      } else {
        // get / read / diff / files / comments — the PR is named in the tool input.
        const ref = resolveMcpInput(t.input)
        if (ref) refs.push({ ...ref, kind: 'read', toolIndex: i })
        else addUrl('read', i, t.input)
      }
    } else if (t.action === 'web') {
      // A web fetch's target IS its input — a PR URL there is an intentful read.
      addUrl('read', i, t.input, t.target.command)
    }
  })

  // A PR link a human pasted into a real prompt is an intentful read. Stamp the user
  // event's seq (atSeq) so a caller can map the ref to the block that turn opened.
  for (const ev of session.events) {
    if (ev.kind !== 'user' || ev.isSidechain) continue
    if (addUrl('read', -1, ev.text)) refs[refs.length - 1]!.atSeq = ev.seq
  }

  return refs
}

/** The starting artifact row for a PR, before `gh` enrichment fills in details. */
export function prArtifactBase(ref: PrRef): ArtifactInput {
  return {
    id: ref.id,
    kind: 'pr',
    // Ours: lowercased, as the id is.
    repo: `${ref.owner}/${ref.repo}`.toLowerCase(),
    ident: ref.num,
    externalId: ref.url,
    source: 'github',
    status: 'open',
  }
}

// Ours: lowercased (docs/artifacts.md's convention), so every writer names a PR alike.
function prId(owner: string, repo: string, num: string): string {
  return `pr:${owner.toLowerCase()}/${repo.toLowerCase()}:${num}`
}

// Best-guess URL for a ref that arrived without a host (an MCP input, or a
// `gh pr <verb> N --repo owner/repo` command): assume github.com. A ref from a real link
// keeps that link's host instead (see pushRef)
function canonicalUrl(owner: string, repo: string, num: string): string {
  return `https://github.com/${owner}/${repo}/pull/${num}`
}

function matchPrUrl(raw: unknown): string | null {
  if (raw == null) return null
  const s = typeof raw === 'string' ? raw : JSON.stringify(raw)
  const m = PR_URL.exec(s)
  return m ? m[0] : null
}

/** Resolve a structured MCP pull-request input ({owner, repo, pull_number}) to a ref identity. */
function resolveMcpInput(input: unknown): Omit<PrRef, 'kind' | 'toolIndex'> | null {
  if (!input || typeof input !== 'object') return null
  const o = input as Record<string, unknown>
  const owner = typeof o.owner === 'string' ? o.owner : null
  const repo = typeof o.repo === 'string' ? o.repo : null
  const numRaw = o.pull_number ?? o.pullNumber ?? o.number ?? o.pr
  const num =
    typeof numRaw === 'number' ? String(numRaw) : typeof numRaw === 'string' && /^\d+$/.test(numRaw) ? numRaw : null
  if (!owner || !repo || !num) return null
  return { id: prId(owner, repo, num), owner, repo, num, url: canonicalUrl(owner, repo, num) }
}

// Sinks that execute their heredoc body; for any other sink (cat, tee, a file
// redirect) the body is inert data and gets stripped.
const HEREDOC_INTERPRETER = /\b(?:bash|sh|zsh|ksh|dash|python3?|node|ruby|perl|php|fish|eval|source)\b/
const HEREDOC_START = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/

/** One here-document found in a command: text handed to whatever ran on the opening line. */
export interface HeredocAttachment {
  /** The opening line up to (not including) `<<` — the command the body is fed TO. */
  owner: string
  /** The body verbatim: no opening line, no terminator. */
  body: string
}

/** A command's lines, with each heredoc collapsed into one segment. */
type CmdSegment =
  | { kind: 'line'; text: string }
  | { kind: 'heredoc'; opener: string; owner: string; body: string[]; closer: string | null }

/**
 * Split a shell command into plain lines and heredoc segments.
 *
 * ONE traversal serves the two OPPOSITE readings of a heredoc body this repo
 * needs, so they can never disagree on where a body starts, where it ends, or
 * which command owns it: `stripInertRegions` throws inert bodies AWAY (so a
 * `git commit` quoted inside a doc isn't mistaken for one that ran), while
 * `heredocAttachments` KEEPS them (so a commit message fed on stdin is legible
 * at all). Best-effort heuristic, not a shell parser — a second heredoc opened
 * on the SAME line (`cmd <<A <<B`, legal bash, vanishingly rare) is not tracked.
 */
function cmdSegments(cmd: string): CmdSegment[] {
  const lines = cmd.split('\n')
  const out: CmdSegment[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const m = HEREDOC_START.exec(line)
    if (!m || m.index === undefined) {
      out.push({ kind: 'line', text: line })
      continue
    }
    const delim = m[2]
    const dashed = line.slice(m.index, m.index + 3).includes('<<-')
    const owner = line.slice(0, m.index)
    const body: string[] = []
    let j = i + 1
    for (; j < lines.length; j++) {
      const bodyLine = lines[j] ?? ''
      if ((dashed ? bodyLine.replace(/^\t+/, '') : bodyLine) === delim) break
      body.push(bodyLine)
    }
    out.push({
      kind: 'heredoc',
      opener: line,
      owner,
      body,
      // An UNTERMINATED heredoc (no closing delimiter before the end) keeps its
      // body — the text was still handed to the command.
      closer: j < lines.length ? (lines[j] ?? '') : null,
    })
    i = j
  }
  return out
}

/**
 * The command's text with each heredoc body kept only when `keepBody` says the
 * body is evidence about the caller's question, asked of the body's OWNER — the
 * command it was fed to. Opening and closing lines are always kept: they are
 * real shell, whatever the body is.
 *
 * The owner is the whole point. Two heredocs are byte-identical as text and
 * opposite as evidence: `git commit -F - <<'EOF'` hands over a commit message,
 * `cat >> design.md <<'EOF'` hands over a document that merely *discusses*
 * commits. So "is this text worth reading?" can only be answered by who got it.
 */
export function commandText(cmd: string, keepBody: (owner: string) => boolean): string {
  const out: string[] = []
  for (const seg of cmdSegments(cmd)) {
    if (seg.kind === 'line') {
      out.push(seg.text)
      continue
    }
    out.push(seg.opener) // the opening line is itself a real command
    if (keepBody(seg.owner)) out.push(...seg.body)
    if (seg.closer !== null) out.push(seg.closer)
  }
  return out.join('\n')
}

/**
 * Strip the parts of a shell command the shell would never run as a command —
 * non-executing heredoc bodies and quoted string literals — leaving an
 * "executable skeleton" to match against. Best-effort heuristic, not a parser.
 */
export function stripInertRegions(cmd: string): string {
  // Blank quoted literals (keeping token boundaries); after heredocs so quoted
  // delimiters above still match.
  return commandText(cmd, (owner) => HEREDOC_INTERPRETER.test(owner))
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
}

/**
 * Every heredoc body in a command, paired with the command it was fed to.
 *
 * The inverse of what `stripInertRegions` does with the same bodies, and the
 * reason a caller gets `owner` rather than just the text: a body is only
 * evidence about the command it belongs to. `git commit -F - <<'EOF'` hands
 * over a commit message; `cat >> design.md <<'EOF'` hands over a document that
 * merely *discusses* commits and tickets. Both look identical without the owner.
 */
export function heredocAttachments(cmd: string): HeredocAttachment[] {
  const out: HeredocAttachment[] = []
  for (const seg of cmdSegments(cmd)) {
    if (seg.kind === 'heredoc') out.push({ owner: seg.owner, body: seg.body.join('\n') })
  }
  return out
}
