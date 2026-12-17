/**
 * Enterprise's `packages/core/src/core/blocks.test.ts`, on our document: no
 * `project` or `raw` on a session. Its `blockSpine` case is not here, since
 * `blockSpine` (the LLM segmenter's prompt) is not ported, and its
 * `parseTicketRefs` agreement case asserts the cuts that function finds, since
 * the Jira refs are not ported yet (docs/internal/artifacts.md §11).
 *
 * The `blockMembership`, `assignSeq` and real-user-turn cases at the end are
 * ours: enterprise tests those only through its processors.
 */
import { describe, expect, it } from 'vitest'
import { assignSeq, attributeBlocksToPrs, blockMembership, boundaryKind, deterministicBlocks } from './blocks'
import { emptyUsage } from './model'
import type { CanonicalAction, ContentBlock, Event, Session, ToolCall } from './model'
import { ticketBoundaryKind } from '../processors/jira-ticket'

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

const shell = (command: string, fields: Partial<ToolCall> = {}) =>
  tc('shell', { name: 'Bash', target: { command }, ...fields })

const mcp = (name: string, input: unknown, raw?: unknown) =>
  tc('mcp_call', { name, input, result: { ok: true, isError: false, ...(raw !== undefined ? { raw } : {}) } })

/** A session whose main thread is: user turn, then one assistant message per
 *  tool-call group. Each group's calls share one assistant message, which is
 *  what same-message dominance is defined over. */
function sess(groups: ToolCall[][]): Session {
  const events: Event[] = [
    { kind: 'user', text: 'do the thing', blocks: [{ type: 'text', text: 'do the thing' }], isSidechain: false },
  ]
  const toolCalls: ToolCall[] = []
  groups.forEach((group, g) => {
    const blocks: ContentBlock[] = group.map((call, i) => {
      const id = `t${g}-${i}`
      toolCalls.push({ ...call, id })
      return { type: 'tool_use', id, name: call.name, input: call.input }
    })
    events.push({ kind: 'assistant', blocks, usage: emptyUsage(), isSidechain: false })
  })
  const session: Session = {
    id: 'claude-code:s',
    sessionId: 's',
    source: 'claude-code',
    provider: 'anthropic',
    models: [],
    tokens: emptyUsage(),
    events,
    toolCalls,
    endedAt: '2026-08-04T12:00:00Z',
  }
  assignSeq(session)
  return session
}

/** The boundary kinds of a session's blocks, in order. */
const closings = (groups: ToolCall[][]) => deterministicBlocks(sess(groups)).map((b) => b.boundaryKind)

const jiraCreateResult = JSON.stringify({ id: '1', key: 'AL-117', self: 'https://x.atlassian.net/rest/api/3/issue/1' })

describe('boundaryKind — ticket triggers', () => {
  it('an MCP create that yields an issue key is ticket_create', () => {
    const call = mcp(
      'mcp__atlassian__createJiraIssue',
      { projectKey: 'AL', issueTypeName: 'Subtask', summary: 'boundary kinds' },
      jiraCreateResult,
    )
    expect(boundaryKind(call)).toBe('ticket_create')
  })

  it('an MCP transition is ticket_transition — with or without a recoverable target state', () => {
    // The design is explicit: the boundary fires on ANY transition, because the
    // target state is unknowable at parse time when getTransitions wasn't called.
    const withId = mcp(
      'mcp__atlassian__transitionJiraIssue',
      { issueIdOrKey: 'AL-117', transition: { id: '21' } },
      '{"success":true}',
    )
    const bare = mcp('mcp__atlassian__transitionJiraIssue', { issueIdOrKey: 'AL-117' }, '{"success":true}')
    expect(boundaryKind(withId)).toBe('ticket_transition')
    expect(boundaryKind(bare)).toBe('ticket_transition')
  })

  it('community snake_case MCP names trigger too', () => {
    expect(boundaryKind(mcp('mcp__jira__create_issue', { projectKey: 'AL' }, jiraCreateResult))).toBe('ticket_create')
    expect(boundaryKind(mcp('mcp__jira__transition_issue', { issue_key: 'AL-117' }, '{"ok":true}'))).toBe(
      'ticket_transition',
    )
  })

  it('a lowercase issue key in args still counts (Jira accepts it)', () => {
    expect(boundaryKind(mcp('mcp__atlassian__transitionJiraIssue', { issueIdOrKey: 'al-117' }, '{}'))).toBe(
      'ticket_transition',
    )
  })

  it('acli create and transition are boundaries', () => {
    expect(
      boundaryKind(
        shell('acli jira workitem create --project AL --type Subtask --summary "x"', {
          result: { ok: true, isError: false, raw: 'AL-140 created' },
        }),
      ),
    ).toBe('ticket_create')
    expect(boundaryKind(shell('acli jira workitem transition --key "AL-117" --transition "In Progress"'))).toBe(
      'ticket_transition',
    )
  })

  it('an acli create is a boundary in the SHAPE a real transcript carries', () => {
    // The string form above is a fixture convenience; the Claude Code adapter stores
    // a Bash `toolUseResult` as an envelope. A create's new key lives only in that
    // output, so while the envelope was unreadable this cut never happened — every
    // acli-created ticket sat mid-block and the partition was one block short.
    expect(
      boundaryKind(
        shell('acli jira workitem create --project AL --type Task --summary "x"', {
          result: {
            ok: true,
            isError: false,
            raw: { stdout: '✓ Work item AL-34 created\n', stderr: '', interrupted: false, isImage: false },
          },
        }),
      ),
    ).toBe('ticket_create')
  })
})

describe('boundaryKind — ticket non-triggers', () => {
  it('reads close nothing (mirrors the review-READ rule)', () => {
    const get = mcp(
      'mcp__atlassian__getJiraIssue',
      { issueIdOrKey: 'AL-117' },
      JSON.stringify({ key: 'AL-117', fields: {} }),
    )
    expect(boundaryKind(get)).toBeNull()
    expect(boundaryKind(mcp('mcp__jira__get_issue', { issue_key: 'AL-117' }, '{}'))).toBeNull()
    expect(boundaryKind(shell('acli jira workitem view AL-117'))).toBeNull()
  })

  it('getTransitionsForJiraIssue is a read, not a transition', () => {
    // MCP_TRANSITION is $-anchored, so the longer name must not match.
    const call = mcp('mcp__atlassian__getTransitionsForJiraIssue', { issueIdOrKey: 'AL-117' }, '{"transitions":[]}')
    expect(boundaryKind(call)).toBeNull()
    expect(boundaryKind(mcp('mcp__jira__get_transitions', { issue_key: 'AL-117' }, '{}'))).toBeNull()
  })

  it('edit_issue is housekeeping and add_comment is too frequent', () => {
    expect(
      boundaryKind(mcp('mcp__atlassian__editJiraIssue', { issueIdOrKey: 'AL-117' }, '{"key":"AL-117"}')),
    ).toBeNull()
    expect(boundaryKind(mcp('mcp__jira__update_issue', { issue_key: 'AL-117' }, '{}'))).toBeNull()
    expect(boundaryKind(mcp('mcp__atlassian__addCommentToJiraIssue', { issueIdOrKey: 'AL-117' }, '{}'))).toBeNull()
    expect(boundaryKind(shell('acli jira workitem edit --key AL-117 --summary "x"'))).toBeNull()
  })

  it('GitHub MCP create_issue is not a ticket boundary — the issue-key gate holds', () => {
    // The suffix matcher alone would fire here; only the missing Jira key stops it.
    const gh = mcp(
      'mcp__github__create_issue',
      { owner: 'o', repo: 'r', title: 'bug' },
      JSON.stringify({ number: 5, html_url: 'https://github.com/o/r/issues/5' }),
    )
    expect(boundaryKind(gh)).toBeNull()
  })

  it('a quoted mention of an acli command is not a boundary', () => {
    // stripInertRegions blanks the quoted literal, so the verb never matches.
    expect(boundaryKind(shell('echo "acli jira workitem transition --key AL-117"'))).toBeNull()
  })

  it('a call that names no issue key is no boundary', () => {
    // Failed/unparseable operations: no key means no ticket ref either, which is
    // the invariant ticketBoundaryKind holds with parseTicketRefs.
    expect(
      boundaryKind(mcp('mcp__atlassian__createJiraIssue', { projectKey: 'AL' }, '{"errors":{"summary":"required"}}')),
    ).toBeNull()
    expect(boundaryKind(mcp('mcp__atlassian__transitionJiraIssue', { transition: { id: '21' } }, '{}'))).toBeNull()
    expect(
      boundaryKind(
        shell('acli jira workitem create --project AL --summary "x"', {
          result: { ok: false, isError: true, raw: 'error: authentication required' },
        }),
      ),
    ).toBeNull()
  })

  it('search/JQL calls close nothing', () => {
    expect(boundaryKind(mcp('mcp__atlassian__searchJiraIssuesUsingJql', { jql: 'parent = AL-108' }, '{}'))).toBeNull()
  })

  it('an acli help screen is no boundary, however many example keys it prints', () => {
    // It performs nothing, so it must not cut the partition either — the same gate
    // parseTicketRefs applies, kept in both because the two are invariant-bound.
    const help = {
      result: {
        ok: true,
        isError: false,
        raw: {
          stdout:
            'Usage:\n  acli jira workitem create [flags]\n\nExamples:\n  $ acli jira workitem create --key KEY-123\n',
          stderr: '',
        },
      },
    }
    expect(boundaryKind(shell('acli jira workitem create --help', help))).toBeNull()
    expect(boundaryKind(shell('acli jira workitem transition -h', help))).toBeNull()
  })
})

describe('deterministicBlocks — ticket boundaries partition the session', () => {
  it('cuts after a ticket transition and a ticket create, and nowhere else', () => {
    const kinds = closings([
      [mcp('mcp__atlassian__getJiraIssue', { issueIdOrKey: 'AL-117' }, '{"key":"AL-117"}')], // read: no cut
      [mcp('mcp__atlassian__transitionJiraIssue', { issueIdOrKey: 'AL-117', transition: { id: '21' } }, '{}')],
      [shell('pnpm test')], // no cut
      [mcp('mcp__atlassian__createJiraIssue', { projectKey: 'AL', summary: 'x' }, jiraCreateResult)],
      [mcp('mcp__atlassian__addCommentToJiraIssue', { issueIdOrKey: 'AL-117' }, '{}')], // no cut
    ])
    expect(kinds).toEqual(['ticket_transition', 'ticket_create', 'session_end'])
  })

  it('a session with only ticket reads is one block', () => {
    expect(
      closings([
        [mcp('mcp__atlassian__getJiraIssue', { issueIdOrKey: 'AL-117' }, '{"key":"AL-117"}')],
        [mcp('mcp__atlassian__getTransitionsForJiraIssue', { issueIdOrKey: 'AL-117' }, '{"transitions":[]}')],
        [shell('acli jira workitem view AL-117')],
      ]),
    ).toEqual(['session_end'])
  })
})

describe('deterministicBlocks — same-message dominance', () => {
  const transition = () =>
    mcp('mcp__atlassian__transitionJiraIssue', { issueIdOrKey: 'AL-117', transition: { id: '31' } }, '{}')
  const create = () => mcp('mcp__atlassian__createJiraIssue', { projectKey: 'AL', summary: 'x' }, jiraCreateResult)

  it('pr_create beats a same-message ticket transition', () => {
    expect(closings([[transition(), shell('gh pr create --fill')]])).toEqual(['pr_create'])
    // …and in the other tool order (the scan must not be order-sensitive).
    expect(closings([[shell('gh pr create --fill'), transition()]])).toEqual(['pr_create'])
  })

  it('pr_merge beats a same-message ticket create', () => {
    expect(closings([[create(), shell('gh pr merge 9 --squash')]])).toEqual(['pr_merge'])
  })

  it('a ticket transition beats a same-message pr_review', () => {
    expect(closings([[shell('gh pr review 9 --approve'), transition()]])).toEqual(['ticket_transition'])
  })

  it('a ticket transition beats a same-message commit', () => {
    expect(closings([[shell('git commit -m "AL-117: work"'), transition()]])).toEqual(['ticket_transition'])
  })

  it('a ticket create beats a same-message commit', () => {
    expect(closings([[shell('git commit -m "AL-117: work"'), create()]])).toEqual(['ticket_create'])
  })

  it('one shell command doing both charges the transition, not the commit', () => {
    const both = shell(
      'acli jira workitem transition --key "AL-117" --transition "Done" && git commit -m "AL-117: done"',
    )
    expect(closings([[both]])).toEqual(['ticket_transition'])
  })

  it('the pre-existing PR ordering is unchanged', () => {
    expect(closings([[shell('git commit -m x'), shell('gh pr review 9 --approve')]])).toEqual(['pr_review'])
    expect(closings([[shell('gh pr review 9 --approve'), shell('gh pr merge 9')]])).toEqual(['pr_merge'])
  })
})

describe('ticket boundaries cut where parseTicketRefs finds a create or transition', () => {
  // Enterprise asserts this against `parseTicketRefs` itself. That function is
  // not ported yet, so the cuts it finds on these calls are written out: the MCP
  // transition (2) and the three real acli creates (5, 8, 10).
  it('cuts after exactly the calls that yield a created/transitioned ref', () => {
    const calls: ToolCall[] = [
      mcp('mcp__atlassian__getJiraIssue', { issueIdOrKey: 'AL-117' }, JSON.stringify({ key: 'AL-117', fields: {} })),
      mcp(
        'mcp__atlassian__getTransitionsForJiraIssue',
        { issueIdOrKey: 'AL-117' },
        '{"transitions":[{"id":"21","name":"In Progress"}]}',
      ),
      mcp(
        'mcp__atlassian__transitionJiraIssue',
        { issueIdOrKey: 'AL-117', transition: { id: '21' } },
        '{"success":true}',
      ),
      shell('pnpm test'),
      mcp('mcp__atlassian__editJiraIssue', { issueIdOrKey: 'AL-117' }, '{"key":"AL-117"}'),
      shell('acli jira workitem create --project AL --type Subtask --summary "x"', {
        result: { ok: true, isError: false, raw: 'AL-140 created' },
      }),
      shell('acli jira workitem view AL-140'),
      mcp('mcp__github__create_issue', { owner: 'o', repo: 'r', title: 'bug' }, '{"number":5}'),
      shell('acli jira workitem create --project AL --type Task --summary "y"', {
        result: { ok: true, isError: false, raw: { stdout: '✓ Work item AL-141 created\n', stderr: '' } },
      }),
      shell('acli jira workitem create --help', {
        result: {
          ok: true,
          isError: false,
          raw: { stdout: 'Examples:\n  $ acli jira workitem create --key KEY-123\n', stderr: '' },
        },
      }),
      shell('acli jira workitem create --project AL --type Story --summary "z" --json', {
        result: {
          ok: true,
          isError: false,
          raw: {
            stdout: JSON.stringify({ id: '1', key: 'AL-142', fields: { summary: 'z', issuetype: { name: 'Story' } } }),
            stderr: '',
          },
        },
      }),
    ]
    // One assistant message per call, so each boundary lands on its own block.
    const session = sess(calls.map((c) => [c]))
    const boundaryCuts = session.toolCalls.flatMap((c, i) => (ticketBoundaryKind(c) ? [i] : []))
    expect(boundaryCuts).toEqual([2, 5, 8, 10])
  })
})

// ---------------------------------------------------------------------------
// Ours
// ---------------------------------------------------------------------------

const user = (text: string, extra: Partial<Event> = {}): Event =>
  ({ kind: 'user', text, blocks: [{ type: 'text', text }], isSidechain: false, ...extra }) as Event
const reply = (ids: string[], extra: Partial<Event> = {}): Event =>
  ({
    kind: 'assistant',
    blocks: ids.map((id) => ({ type: 'tool_use', id, name: 'Bash', input: {} })),
    usage: emptyUsage(),
    isSidechain: false,
    ...extra,
  }) as Event

function session(events: Event[], toolCalls: ToolCall[], subagents: Session['subagents'] = undefined): Session {
  const s: Session = {
    id: 'claude-code:s',
    sessionId: 's',
    source: 'claude-code',
    provider: 'anthropic',
    models: [],
    tokens: emptyUsage(),
    events,
    toolCalls,
    ...(subagents ? { subagents } : {}),
  }
  assignSeq(s)
  return s
}

describe('assignSeq', () => {
  it('numbers the main thread only', () => {
    const s = session(
      [user('a'), reply([]), user('sub', { isSidechain: true, agentId: 'ag' }), reply([]), user('b')],
      [],
    )
    expect(s.events.map((e) => e.seq)).toEqual([0, 1, undefined, 2, 3])
  })
})

describe('a real user turn opens a block, as the Sessions drawer decides one', () => {
  it("opens one at a typed prompt, and not at Claude Code's own messages or a tool result", () => {
    const s = session(
      [
        user('fix the retry'),
        reply([]),
        user('Caveat: The messages below were generated by the user while running local commands.'),
        reply([]),
        {
          kind: 'user',
          text: '',
          blocks: [{ type: 'tool_result', toolUseId: 'x', isError: false, content: 'ok' }],
          isSidechain: false,
        },
        reply([]),
        user('<system-reminder>only a reminder</system-reminder>'),
        reply([]),
        user('now the docs'),
        reply([]),
      ],
      [],
    )
    expect(deterministicBlocks(s).map((b) => [b.startSeq, b.endSeq])).toEqual([
      [0, 7],
      [8, 9],
    ])
  })

  it('judges each text block on its own: a command echo beside a typed prompt still opens a block', () => {
    const typed: Event = {
      kind: 'user',
      text: '<command-name>/clear</command-name>\nand now the docs',
      blocks: [
        { type: 'text', text: '<command-name>/clear</command-name>' },
        { type: 'text', text: 'and now the docs' },
      ],
      isSidechain: false,
    }
    const s = session([user('first'), reply([]), typed, reply([])], [])
    expect(deterministicBlocks(s)).toHaveLength(2)
  })
})

describe('blockMembership', () => {
  const call = (id: string, command: string, extra: Partial<ToolCall> = {}) => shell(command, { id, ...extra })

  it("rolls a subagent's replies and calls up to the block of the call that spawned it", () => {
    const s = session(
      [
        user('go'),
        reply(['spawn']),
        user('', { blocks: [{ type: 'tool_result', toolUseId: 'spawn', isError: false, content: 'done' }] }),
        reply(['c1']),
        user('next'),
        reply([]),
        user('sub task', { isSidechain: true, agentId: 'ag1' }),
        reply(['s1'], { isSidechain: true, agentId: 'ag1' }),
      ],
      [
        tc('task_spawn', { id: 'spawn', name: 'Task' }),
        call('c1', 'git commit -m x'),
        call('s1', 'ls', { isSidechain: true }),
      ],
      [{ agentId: 'ag1', toolUseId: 'spawn' }],
    )
    const blocks = deterministicBlocks(s)
    expect(blocks.map((b) => b.boundaryKind)).toEqual(['commit', 'session_end'])
    const m = blockMembership(s, blocks)
    // The four assistant messages: main 0, main 0, main 1, the subagent's → 0.
    expect(m.usage).toEqual([0, 0, 1, 0])
    expect(m.tool).toEqual([0, 0, 0])
  })

  it('maps a call recovered from a Codex exec program by the tool_use it came out of', () => {
    const s = session(
      [user('go'), reply(['outer']), user('more'), reply(['other'])],
      [
        call('outer:0', 'pnpm test', { parentId: 'outer' }),
        call('outer:1', 'gh pr view 3', { parentId: 'outer' }),
        call('other', 'ls'),
      ],
    )
    const blocks = deterministicBlocks(s)
    expect(blocks).toHaveLength(2)
    expect(blockMembership(s, blocks).tool).toEqual([0, 0, 1])
  })

  it('places an orphan subagent by time: the block whose start is the latest at or before it', () => {
    const s = session(
      [
        user('a', { ts: '2026-11-01T10:00:00.000Z' }),
        reply([], { ts: '2026-11-01T10:00:05.000Z' }),
        user('b', { ts: '2026-11-01T10:10:00.000Z' }),
        reply([], { ts: '2026-11-01T10:10:05.000Z' }),
        reply([], { isSidechain: true, agentId: 'workflow', ts: '2026-11-01T10:12:00.000Z' }),
      ],
      [],
    )
    expect(blockMembership(s, deterministicBlocks(s)).usage).toEqual([0, 1, 1])
  })
})

describe('attributeBlocksToPrs', () => {
  it('fills each block from the next PR-closing block at or after it; trailing blocks get none', () => {
    const blocks = [0, 1, 2, 3, 4].map((idx) => ({
      idx,
      startSeq: idx,
      endSeq: idx,
      boundaryKind: 'commit' as const,
    }))
    expect(
      attributeBlocksToPrs(
        blocks,
        new Map([
          [1, 'pr:o/r:1'],
          [3, 'pr:o/r:2'],
        ]),
      ),
    ).toEqual([
      { blockIdx: 3, artifactId: 'pr:o/r:2' },
      { blockIdx: 2, artifactId: 'pr:o/r:2' },
      { blockIdx: 1, artifactId: 'pr:o/r:1' },
      { blockIdx: 0, artifactId: 'pr:o/r:1' },
    ])
  })
})
