/**
 * The `parseKeySightings` cases of enterprise's
 * `packages/core/src/processors/jira-ticket.test.ts`, for the two carriers
 * ported: commit messages and PR titles. Its branch cases wait with the branch
 * sighting (docs/internal/artifacts.md §11); the two that mixed a branch in with a
 * commit or a title are kept with the branch taken out. `ticketBoundaryKind`'s
 * cases are in `core/blocks.test.ts`, where enterprise has them.
 */
import { describe, expect, it } from 'vitest'
import { ASSIGNED_SIGHTING_CONFIDENCE, SIGHTING_CONFIDENCE, parseKeySightings } from './jira-ticket'
import { emptyUsage } from '../core/model'
import type { CanonicalAction, Session, ToolCall } from '../core/model'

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

function sess(toolCalls: ToolCall[], source = 'claude-code'): Session {
  return {
    id: `${source}:s`,
    sessionId: 's',
    source,
    provider: source === 'codex' ? 'openai' : 'anthropic',
    models: [],
    tokens: emptyUsage(),
    events: [],
    toolCalls,
  }
}

describe('parseKeySightings', () => {
  // Enterprise's `withBranch(undefined, calls)`: no branch is read here.
  const withCalls = (toolCalls: ToolCall[] = []): Session => sess(toolCalls)
  const commit = (command: string) => tc('shell', { target: { command } })

  it('sights a key in a git commit -m message', () => {
    const sightings = parseKeySightings(withCalls([commit('git commit -m "fix: PROJ-123 handle nulls"')]))
    expect(sightings).toEqual([
      expect.objectContaining({
        id: 'jira:PROJ-123',
        key: 'PROJ-123',
        relation: 'referenced',
        source: 'derived',
        confidence: SIGHTING_CONFIDENCE,
        origin: 'commit_message',
        toolIndex: 0,
      }),
    ])
    expect(sightings[0]!.details).toMatchObject({ project: 'PROJ', issue_key: 'PROJ-123' })
  })

  it('reads keys from the heredoc-in-substitution commit style', () => {
    const cmd = 'git commit -m "$(cat <<\'EOF\'\nAL-114: passive sightings\n\nbody\nEOF\n)"'
    const sightings = parseKeySightings(withCalls([commit(cmd)]))
    expect(sightings).toEqual([expect.objectContaining({ key: 'AL-114', origin: 'commit_message' })])
  })

  it('handles combined short flags (-am) and --message=', () => {
    expect(parseKeySightings(withCalls([commit('git commit -am "AL-1: x"')]))).toHaveLength(1)
    expect(parseKeySightings(withCalls([commit("git commit --message='AL-2: y'")]))).toHaveLength(1)
  })

  it('does not sight lowercase or SHA/ISO-like strings', () => {
    expect(parseKeySightings(withCalls([commit('git commit -m "use SHA-256 and ISO-8601"')]))).toEqual([])
    expect(parseKeySightings(withCalls([commit('git commit -m "proj-123: lowercase"')]))).toEqual([])
  })

  it('ignores keys outside the message value and non-commit commands', () => {
    expect(
      parseKeySightings(withCalls([commit('git commit -m "chore: tidy" && git push origin AL-9-branch')])),
    ).toEqual([])
    expect(parseKeySightings(withCalls([commit('git checkout -b AL-113-jira-parser')]))).toEqual([])
    expect(parseKeySightings(withCalls([commit('echo "git commit -m \'AL-1: fake\'"')]))).toEqual([])
  })

  it('dedupes a key within one commit', () => {
    const sightings = parseKeySightings(withCalls([commit('git commit -m "AL-114: a" -m "AL-114: b"')]))
    expect(sightings.map((s) => s.origin)).toEqual(['commit_message'])
  })

  it('upgrades confidence for assigned keys and lets them bypass the guards', () => {
    const opts = { assignedKeys: new Set(['SHA-256']), knownProjects: new Set(['AL']) }
    const sightings = parseKeySightings(withCalls([commit('git commit -m "SHA-256 AL-1 QQ-2"')]), opts)
    expect(sightings).toEqual([
      expect.objectContaining({ key: 'SHA-256', confidence: ASSIGNED_SIGHTING_CONFIDENCE }),
      expect.objectContaining({ key: 'AL-1', confidence: SIGHTING_CONFIDENCE }),
    ])
  })

  it('reads a message handed to git on stdin (-F - with a heredoc)', () => {
    const cmd = ["git commit -q -F - <<'EOF'", 'AL-114: passive sightings', '', 'Body prose.', 'EOF'].join('\n')
    const sightings = parseKeySightings(withCalls([commit(cmd)]))
    expect(sightings).toEqual([expect.objectContaining({ key: 'AL-114', origin: 'commit_message', toolIndex: 0 })])
  })

  it('accepts the stdin flag in every spelling git does', () => {
    const forms = [
      'git commit -F - <<EOF',
      'git commit -qF - <<EOF',
      'git commit --file=- <<EOF',
      'git commit --file - <<EOF',
    ]
    for (const opener of forms) {
      const sightings = parseKeySightings(withCalls([commit([opener, 'AL-8: x', 'EOF'].join('\n'))]))
      expect(
        sightings.map((s) => s.key),
        opener,
      ).toEqual(['AL-8'])
    }
  })

  it('reads the heredoc the COMMIT owns, not one a cat writes to a file', () => {
    // The precision guard, and the real false positive from the dogfood corpus:
    // a design doc appended by `cat` discusses tickets it is not working on.
    const cmd = [
      "cat >> docs/design.md <<'EOF'",
      'Unlike AL-999, this one commits with `git commit -m "AL-998: nope"`.',
      'EOF',
      "git commit -F - <<'MSG'",
      'AL-1: the real subject',
      'MSG',
    ].join('\n')
    const sightings = parseKeySightings(withCalls([commit(cmd)]))
    expect(sightings.map((s) => s.key)).toEqual(['AL-1'])
  })

  it('ignores a cat heredoc even when nothing else in the command commits', () => {
    const cmd = ["cat >> docs/plan.md <<'EOF'", 'git commit -F - # AL-99: sample', 'EOF'].join('\n')
    expect(parseKeySightings(withCalls([commit(cmd)]))).toEqual([])
  })

  it('reads any delimiter, tab-stripped bodies, and an unterminated heredoc', () => {
    const named = ['git commit -F - <<MSG', 'AL-2: named delimiter', 'MSG', 'git push'].join('\n')
    expect(parseKeySightings(withCalls([commit(named)])).map((s) => s.key)).toEqual(['AL-2'])

    const dashed = ['git commit -F - <<-MSG', '\tAL-3: indented body', '\tMSG'].join('\n')
    expect(parseKeySightings(withCalls([commit(dashed)])).map((s) => s.key)).toEqual(['AL-3'])

    // No closing delimiter (a truncated transcript): the text still reached git.
    const open = ["git commit -F - <<'EOF'", 'AL-4: no terminator'].join('\n')
    expect(parseKeySightings(withCalls([commit(open)])).map((s) => s.key)).toEqual(['AL-4'])
  })

  it('stops the message at the terminator', () => {
    const cmd = ["git commit -F - <<'EOF'", 'AL-5: real', 'EOF', 'git push origin AL-999-branch'].join('\n')
    expect(parseKeySightings(withCalls([commit(cmd)])).map((s) => s.key)).toEqual(['AL-5'])
  })

  it('reads a piped message when no heredoc is attached', () => {
    const sightings = parseKeySightings(withCalls([commit("printf 'AL-6: piped subject\\n' | git commit -q -F -")]))
    expect(sightings.map((s) => s.key)).toEqual(['AL-6'])
  })

  it('yields nothing for -F <file>, whose contents are not in the transcript', () => {
    expect(parseKeySightings(withCalls([commit('git commit -F /tmp/msg.txt')]))).toEqual([])
    expect(parseKeySightings(withCalls([commit('git commit --file=.git/COMMIT_EDITMSG')]))).toEqual([])
  })

  it('applies the lookalike guard to a stdin message too', () => {
    const cmd = ["git commit -F - <<'EOF'", 'AL-7: switch digests to SHA-256', 'EOF'].join('\n')
    expect(parseKeySightings(withCalls([commit(cmd)])).map((s) => s.key)).toEqual(['AL-7'])
  })

  it('sights a key in a gh pr title, in each flag spelling', () => {
    const forms = [
      'gh pr create --title "AL-107: transcript discovery" --body "unlike AL-999, this one"',
      "gh pr create --title='AL-107: transcript discovery' --base main",
      'gh pr edit 12 -t "AL-107: transcript discovery"',
      'gh pr create --title AL-107 --fill-verbose',
    ]
    for (const cmd of forms) {
      const sightings = parseKeySightings(withCalls([commit(cmd)]))
      expect(sightings, cmd).toEqual([expect.objectContaining({ key: 'AL-107', origin: 'pr_title', toolIndex: 0 })])
    }
  })

  it('reads a title built by a heredoc substitution', () => {
    const cmd = 'gh pr create --title "$(cat <<\'EOF\'\nAL-108: stacked PR\nEOF\n)" --body x'
    expect(parseKeySightings(withCalls([commit(cmd)])).map((s) => s.key)).toEqual(['AL-108'])
  })

  it('sights both carriers when one command commits and opens the PR', () => {
    const cmd = 'git commit -m "AL-1: work" && git push && gh pr create --title "AL-2: story"'
    const sightings = parseKeySightings(withCalls([commit(cmd)]))
    expect(sightings.map((s) => [s.key, s.origin])).toEqual([
      ['AL-1', 'commit_message'],
      ['AL-2', 'pr_title'],
    ])
  })

  it('keeps commit and title as two separate sightings of one key', () => {
    const sightings = parseKeySightings(
      withCalls([commit('git commit -m "AL-114: a"'), commit('gh pr create --title "AL-114: b"')]),
    )
    expect(sightings.map((s) => s.origin)).toEqual(['commit_message', 'pr_title'])
  })

  it('yields nothing for --fill (no title on the command line) or a lowercase title', () => {
    expect(parseKeySightings(withCalls([commit('gh pr create --fill --base main')]))).toEqual([])
    expect(parseKeySightings(withCalls([commit('gh pr create --title "al-1: x"')]))).toEqual([])
  })

  it('does not sight a gh pr create quoted inside a document', () => {
    const cmd = ["cat >> docs/plan.md <<'EOF'", 'Then run: gh pr create --title "AL-99: example"', 'EOF'].join('\n')
    expect(parseKeySightings(withCalls([commit(cmd)]))).toEqual([])
    expect(parseKeySightings(withCalls([commit('echo "gh pr create --title \'AL-99: x\'"')]))).toEqual([])
    // ...not even when a REAL gh pr create runs in the same command.
    expect(parseKeySightings(withCalls([commit(`${cmd}\ngh pr create --fill`)]))).toEqual([])
  })

  it('sights the title of a PR opened through the GitHub MCP server', () => {
    const write = tc('mcp_call', {
      name: 'mcp__github__create_pull_request',
      input: { title: 'AL-110: rank guard', body: 'supersedes AL-999' },
    })
    expect(parseKeySightings(withCalls([write]))).toEqual([
      expect.objectContaining({ key: 'AL-110', origin: 'pr_title', toolIndex: 0 }),
    ])
  })

  it('ignores MCP calls that only read a PR, and Jira MCP calls (parseTicketRefs owns those)', () => {
    const mcp = (name: string, input: unknown) => tc('mcp_call', { name, input })
    for (const t of [
      mcp('mcp__github__get_pull_request', { title: 'AL-99: x' }),
      mcp('mcp__github__list_pull_requests', { title: 'AL-99: x' }),
      mcp('mcp__atlassian__createJiraIssue', { fields: { summary: 'AL-99: x' } }),
    ]) {
      expect(parseKeySightings(withCalls([t])), t.name).toEqual([])
    }
  })
})
