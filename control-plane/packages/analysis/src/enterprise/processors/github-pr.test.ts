/**
 * Enterprise's `packages/core/src/processors/github-pr.test.ts`, on our
 * document. Its `enrichPrArtifact` cases are not here: a PR's details come from
 * `pull_requests`, which the GitHub poll keeps (docs/internal/artifacts.md §4), not from
 * a call to GitHub while a session is analysed. The cases after "Ours" are ours.
 */
import { describe, expect, it } from 'vitest'
import { heredocAttachments, parsePrRefs, prArtifactBase, stripInertRegions } from './github-pr'
import { emptyUsage } from '../core/model'
import type { CanonicalAction, Event, Session, ToolCall } from '../core/model'

function tc(action: CanonicalAction, fields: Partial<ToolCall>): ToolCall {
  return {
    id: 'tc',
    name: '',
    action,
    input: null,
    target: {},
    result: { ok: true, isError: false },
    isSidechain: false,
    ...fields,
  }
}

function sess(toolCalls: ToolCall[], events: Event[] = []): Session {
  return {
    id: 'claude-code:s',
    sessionId: 's',
    source: 'claude-code',
    provider: 'anthropic',
    models: [],
    tokens: emptyUsage(),
    events,
    toolCalls,
  }
}

function userEvent(text: string, isSidechain = false): Event {
  return { kind: 'user', text, blocks: [], isSidechain }
}

describe('parsePrRefs', () => {
  it('detects a created PR from gh pr create output (the URL gh prints)', () => {
    const refs = parsePrRefs(
      sess([
        tc('shell', {
          target: { command: 'git push && gh pr create --fill' },
          result: { ok: true, isError: false, raw: 'https://github.com/acme/x/pull/7\n' },
        }),
      ]),
    )
    expect(refs).toHaveLength(1)
    expect(refs[0]).toMatchObject({ id: 'pr:acme/x:7', kind: 'create', toolIndex: 0 })
  })

  it('detects a merged PR when the URL is the merge argument', () => {
    const refs = parsePrRefs(
      sess([tc('shell', { target: { command: 'gh pr merge https://github.com/acme/x/pull/7 --squash' } })]),
    )
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:acme/x:7', kind: 'merge' })])
  })

  it('parses a GitHub Enterprise Server PR URL, keeping the enterprise host in the ref URL', () => {
    const refs = parsePrRefs(
      sess([tc('shell', { target: { command: 'gh pr merge https://github.acme-corp.com/acme/x/pull/7 --squash' } })]),
    )
    expect(refs).toEqual([
      expect.objectContaining({ id: 'pr:acme/x:7', kind: 'merge', url: 'https://github.acme-corp.com/acme/x/pull/7' }),
    ])
  })

  it('detects a read from `gh pr diff <num> --repo owner/repo`', () => {
    const refs = parsePrRefs(sess([tc('shell', { target: { command: 'gh pr diff 21 --repo tuneloop/tuneloop' } })]))
    expect(refs).toEqual([
      expect.objectContaining({
        id: 'pr:tuneloop/tuneloop:21',
        kind: 'read',
        url: 'https://github.com/tuneloop/tuneloop/pull/21',
      }),
    ])
  })

  it('skips a bare `gh pr diff 21` with no repo (owner unknown)', () => {
    expect(parsePrRefs(sess([tc('shell', { target: { command: 'gh pr diff 21' } })]))).toEqual([])
  })

  it('does NOT pick up an incidental PR URL sitting in unrelated command output', () => {
    // A grep whose output merely contains a PR URL is not a review of that PR.
    const refs = parsePrRefs(
      sess([
        tc('shell', {
          target: { command: 'grep -r TODO src' },
          result: { ok: true, isError: false, raw: 'see https://github.com/some/repo/pull/999' },
        }),
      ]),
    )
    expect(refs).toEqual([])
  })

  it('reads identity from the gh command, ignoring a different PR URL in its output', () => {
    // `gh pr view 5` whose body happens to mention pull/999 → only PR 5 counts.
    const refs = parsePrRefs(
      sess([
        tc('shell', {
          target: { command: 'gh pr view 5 --repo o/r' },
          result: { ok: true, isError: false, raw: 'linked: https://github.com/o/r/pull/999' },
        }),
      ]),
    )
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:o/r:5', kind: 'read' })])
  })

  it('detects a read from a web fetch of a PR URL', () => {
    const refs = parsePrRefs(sess([tc('web', { input: { url: 'https://github.com/acme/x/pull/12' } })]))
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:acme/x:12', kind: 'read' })])
  })

  it('detects a read from a structured MCP get_pull_request input', () => {
    const refs = parsePrRefs(
      sess([
        tc('mcp_call', { name: 'github__get_pull_request', input: { owner: 'acme', repo: 'x', pull_number: 33 } }),
      ]),
    )
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:acme/x:33', kind: 'read' })])
  })

  it('detects a read from a PR link a human pasted in a prompt (toolIndex -1)', () => {
    const refs = parsePrRefs(sess([], [userEvent('please review https://github.com/acme/x/pull/8')]))
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:acme/x:8', kind: 'read', toolIndex: -1 })])
  })

  it('ignores a PR link in a sidechain (subagent) turn, not a real human prompt', () => {
    expect(parsePrRefs(sess([], [userEvent('https://github.com/acme/x/pull/8', true)]))).toEqual([])
  })

  // ---- Layer 1: explicit reviews ------------------------------------------

  it('detects an explicit approve via `gh pr review --approve`', () => {
    const refs = parsePrRefs(sess([tc('shell', { target: { command: 'gh pr review 22 --repo o/r --approve' } })]))
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:o/r:22', kind: 'review', verdict: 'approved' })])
  })

  it('detects request-changes and comment verdicts', () => {
    const rc = parsePrRefs(
      sess([
        tc('shell', { target: { command: 'gh pr review https://github.com/o/r/pull/5 --request-changes -b "fix"' } }),
      ]),
    )
    expect(rc[0]).toMatchObject({ id: 'pr:o/r:5', kind: 'review', verdict: 'changes_requested' })
    const cm = parsePrRefs(sess([tc('shell', { target: { command: 'gh pr review 9 --repo o/r --comment -b "nit"' } })]))
    expect(cm[0]).toMatchObject({ id: 'pr:o/r:9', kind: 'review', verdict: 'commented' })
  })

  // Ours, beyond enterprise: a merge named by number, or merging the branch's own PR, prints `owner/repo#N` and no URL.
  it('detects a merge named by number and --repo, from what gh prints', () => {
    const refs = parsePrRefs(
      sess([
        tc('shell', {
          target: { command: 'gh pr merge 7 --repo acme/widgets --squash' },
          result: {
            ok: true,
            isError: false,
            raw: '✓ Squashed and merged pull request acme/widgets#7 (Fix the retry)\n',
          },
        }),
      ]),
    )
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:acme/widgets:7', kind: 'merge' })])
  })

  it("detects a merge of the branch's own PR from what gh prints", () => {
    const refs = parsePrRefs(
      sess([
        tc('shell', {
          target: { command: 'gh pr merge --squash --delete-branch' },
          result: { ok: true, isError: false, raw: '✓ Merged pull request acme/widgets#7 (Fix the retry)\n' },
        }),
      ]),
    )
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:acme/widgets:7', kind: 'merge' })])
  })

  it('detects an MCP merge by the PR its input names, whose reply has no URL', () => {
    const refs = parsePrRefs(
      sess([
        tc('mcp_call', {
          name: 'mcp__github__merge_pull_request',
          input: { owner: 'acme', repo: 'widgets', pullNumber: 7, merge_method: 'squash' },
          result: {
            ok: true,
            isError: false,
            raw: { sha: 'abc', merged: true, message: 'Pull Request successfully merged' },
          },
        }),
      ]),
    )
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:acme/widgets:7', kind: 'merge' })])
  })

  // Ours: the target is read from the command's words, so quoting it keeps it, and a URL in --body is not it.
  it('keeps a quoted review target', () => {
    const refs = parsePrRefs(
      sess([tc('shell', { target: { command: 'gh pr review "https://github.com/acme/widgets/pull/7" --approve' } })]),
    )
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:acme/widgets:7', kind: 'review', verdict: 'approved' })])
  })

  it('takes the review target, not a PR its body names', () => {
    const refs = parsePrRefs(
      sess([
        tc('shell', {
          target: {
            command: 'gh pr review --body "same as https://github.com/acme/other/pull/3" 7 -R acme/widgets --comment',
          },
        }),
      ]),
    )
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:acme/widgets:7', kind: 'review', verdict: 'commented' })])
  })

  it('still ignores a gh command that is only quoted text', () => {
    const refs = parsePrRefs(
      sess([tc('shell', { target: { command: 'echo "gh pr merge 7 --repo acme/widgets" >> notes.md' } })]),
    )
    expect(refs).toEqual([])
  })

  it('treats `gh pr diff` as a read, not a review (verb split)', () => {
    const refs = parsePrRefs(sess([tc('shell', { target: { command: 'gh pr diff 7 --repo o/r' } })]))
    expect(refs[0]).toMatchObject({ id: 'pr:o/r:7', kind: 'read' })
    expect(refs[0]).not.toHaveProperty('verdict')
  })

  it('detects an explicit review via a GitHub MCP review tool, with its event verdict', () => {
    const refs = parsePrRefs(
      sess([
        tc('mcp_call', {
          name: 'github__create_pull_request_review',
          input: { owner: 'o', repo: 'r', pull_number: 3, event: 'APPROVE' },
        }),
      ]),
    )
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:o/r:3', kind: 'review', verdict: 'approved' })])
  })

  it('treats an MCP get_pull_request_reviews (reading reviews) as a read', () => {
    const refs = parsePrRefs(
      sess([
        tc('mcp_call', { name: 'github__get_pull_request_reviews', input: { owner: 'o', repo: 'r', pull_number: 3 } }),
      ]),
    )
    expect(refs).toEqual([expect.objectContaining({ id: 'pr:o/r:3', kind: 'read' })])
  })
})

describe('heredocAttachments', () => {
  it('pairs each body with the command it was fed to', () => {
    const cmd = [
      "cat >> docs/design.md <<'DOC'",
      'documentation prose',
      'DOC',
      "git commit -F - <<'MSG'",
      'AL-1: subject',
      '',
      'body',
      'MSG',
    ].join('\n')
    expect(heredocAttachments(cmd)).toEqual([
      { owner: 'cat >> docs/design.md ', body: 'documentation prose' },
      { owner: 'git commit -F - ', body: 'AL-1: subject\n\nbody' },
    ])
  })

  it('keeps an inert body that stripInertRegions throws away', () => {
    // The two readings of the same bytes: inert for "did this command run?",
    // evidence for "what text was handed over?".
    const cmd = ["cat >> f.md <<'EOF'", 'git commit -m x', 'EOF'].join('\n')
    expect(heredocAttachments(cmd)[0]!.body).toBe('git commit -m x')
    expect(stripInertRegions(cmd)).not.toContain('git commit')
  })

  it('reads any delimiter, an unquoted one, and <<- with tabs', () => {
    expect(heredocAttachments('cmd <<MSG\nline\nMSG')[0]!.body).toBe('line')
    expect(heredocAttachments('cmd <<-EOF\n\tline\n\tEOF')[0]!.body).toBe('\tline')
  })

  it('runs an unterminated heredoc to the end of the command', () => {
    expect(heredocAttachments('cmd <<EOF\na\nb')[0]!.body).toBe('a\nb')
  })

  it('excludes the terminator and anything after it', () => {
    const cmd = ['cmd <<EOF', 'inside', 'EOF', 'next --flag'].join('\n')
    expect(heredocAttachments(cmd)).toEqual([{ owner: 'cmd ', body: 'inside' }])
  })

  it('returns nothing when there is no heredoc', () => {
    expect(heredocAttachments('git commit -m "AL-1: x" && git push')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Ours
// ---------------------------------------------------------------------------

describe('a PR is named in lowercase', () => {
  it('lowercases the owner and repo in its id and its artifact row, and keeps the URL as written', () => {
    const [ref] = parsePrRefs(
      sess([
        tc('shell', {
          target: { command: 'gh pr create --fill' },
          result: { ok: true, isError: false, raw: 'https://github.com/Acme/Widget-API/pull/7\n' },
        }),
      ]),
    )
    expect(ref).toMatchObject({ id: 'pr:acme/widget-api:7', url: 'https://github.com/Acme/Widget-API/pull/7' })
    expect(prArtifactBase(ref!)).toEqual({
      id: 'pr:acme/widget-api:7',
      kind: 'pr',
      repo: 'acme/widget-api',
      ident: '7',
      externalId: 'https://github.com/Acme/Widget-API/pull/7',
      source: 'github',
      status: 'open',
    })
  })

  it('lowercases a PR named by an MCP input and by --repo', () => {
    const refs = parsePrRefs(
      sess([
        tc('mcp_call', {
          name: 'github__create_pull_request_review',
          input: { owner: 'Acme', repo: 'X', pull_number: 4, event: 'APPROVE' },
        }),
        tc('shell', { target: { command: 'gh pr review 5 --repo Acme/X --approve' } }),
      ]),
    )
    expect(refs.map((r) => [r.id, r.url])).toEqual([
      ['pr:acme/x:4', 'https://github.com/Acme/X/pull/4'],
      ['pr:acme/x:5', 'https://github.com/Acme/X/pull/5'],
    ])
  })
})
