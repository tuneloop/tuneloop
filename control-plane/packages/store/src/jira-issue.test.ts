/**
 * Ported from enterprise's `packages/core/src/processors/jira-ticket.test.ts`: the
 * `normalizeJiraState` and `parseJiraIssue` suites, which are the half of that
 * file the REST client reads through. The tool-call parsers' suites stay behind
 * with the parsers (docs/internal/artifacts.md §11).
 */
import { describe, expect, it } from 'vitest'
import { normalizeJiraState, parseJiraIssue } from './jira-issue'

// The non-JSON preamble the real Atlassian MCP server prepends to results.
const PREAMBLE =
  '[IMPORTANT: After 30th June 2026, usage of the HTTP+SSE transport endpoint will no longer be supported.]'

// A trimmed real-shape issue response (getJiraIssue).
const ISSUE_JSON = {
  id: '10890',
  key: 'AL-113',
  fields: {
    summary: 'Jira signal parser',
    issuetype: { id: '10117', name: 'Subtask', subtask: true },
    priority: { name: 'Medium' },
    labels: ['parser'],
    components: [{ name: 'core' }],
    assignee: { accountId: '712020:abc', displayName: 'shivtej' },
    reporter: { accountId: '712020:def', displayName: 'reporter' },
    resolution: null,
    parent: { key: 'AL-107' },
    status: { name: 'In Progress', statusCategory: { id: 4, key: 'indeterminate', name: 'In Progress' } },
  },
}

describe('normalizeJiraState', () => {
  it('maps the three statusCategory keys', () => {
    expect(normalizeJiraState('new')).toBe('open')
    expect(normalizeJiraState('indeterminate')).toBe('in_progress')
    expect(normalizeJiraState('done')).toBe('done')
  })

  it('maps done + negative resolution to wont_do', () => {
    expect(normalizeJiraState('done', "Won't Do")).toBe('wont_do')
    expect(normalizeJiraState('done', 'Duplicate')).toBe('wont_do')
    expect(normalizeJiraState('done', 'Fixed')).toBe('done')
  })

  it('returns undefined for missing/unknown categories', () => {
    expect(normalizeJiraState(undefined)).toBeUndefined()
    expect(normalizeJiraState('mystery')).toBeUndefined()
  })

  it("reads AL-109's real shape: status name 'Wont do', category done, resolution 'Done'", () => {
    // The resolution is the default 'Done'; the status name is the only field
    // that dissents, and it decides.
    expect(normalizeJiraState('done', 'Done', 'Wont do')).toBe('wont_do')
  })

  it('reads a negative status name when there is no resolution at all', () => {
    expect(normalizeJiraState('done', null, 'Wont do')).toBe('wont_do')
  })

  it('lets an explicitly negative resolution win over a positive status name', () => {
    expect(normalizeJiraState('done', "Won't Do", 'Done')).toBe('wont_do')
    expect(normalizeJiraState('done', 'Duplicate', 'Closed')).toBe('wont_do')
  })

  it('does NOT let a positive resolution veto a negative status name', () => {
    expect(normalizeJiraState('done', 'Fixed', "Won't Do")).toBe('wont_do')
  })

  it('leaves a conventionally-shipped ticket alone (no regression)', () => {
    expect(normalizeJiraState('done', 'Done', 'Done')).toBe('done')
    expect(normalizeJiraState('done', 'Fixed', 'Closed')).toBe('done')
    expect(normalizeJiraState('done', null, 'Done')).toBe('done')
  })

  it('falls back to the category for an unrecognized custom status name', () => {
    expect(normalizeJiraState('done', null, 'Shipped To Prod')).toBe('done')
    expect(normalizeJiraState('done', null, 'Released')).toBe('done')
  })

  it('matches the negative vocabulary WHOLE-STRING, never as a substring', () => {
    expect(normalizeJiraState('done', null, "Done — won't fix the remainder")).toBe('done')
    expect(normalizeJiraState('done', null, 'Duplicate handling shipped')).toBe('done')
  })

  it('is case- and whitespace-insensitive on both fields', () => {
    expect(normalizeJiraState('done', null, '  WONT DO  ')).toBe('wont_do')
    expect(normalizeJiraState('done', '  duplicate ', 'Done')).toBe('wont_do')
  })

  it('never lets a status name override a non-done category', () => {
    expect(normalizeJiraState('new', null, 'Cancelled')).toBe('open')
    expect(normalizeJiraState('indeterminate', null, "Won't Do")).toBe('in_progress')
  })
})

describe('parseJiraIssue reads the wont-do signal off a whole payload (AL-149)', () => {
  const wontDo = {
    id: '11000',
    key: 'AL-109',
    fields: {
      summary: 'Phase 3: Cost attribution',
      issuetype: { id: '10119', name: 'Story' },
      status: { name: 'Wont do', statusCategory: { id: 3, key: 'done', name: 'Done' } },
      resolution: { name: 'Done' },
      resolutiondate: '2026-08-04T09:12:00.000+0000',
    },
  }

  it('normalizes the live AL-109 payload to wont_do, not done', () => {
    const parsed = parseJiraIssue(JSON.stringify(wontDo))
    expect(parsed?.key).toBe('AL-109')
    expect(parsed?.state).toBe('wont_do')
  })

  it('still parses a genuinely shipped ticket as done', () => {
    const shipped = {
      ...wontDo,
      fields: { ...wontDo.fields, status: { name: 'Done', statusCategory: { id: 3, key: 'done', name: 'Done' } } },
    }
    expect(parseJiraIssue(JSON.stringify(shipped))?.state).toBe('done')
  })

  it('still reports resolvedAt on a cancelled ticket — the STORE decides what to do with it', () => {
    expect(parseJiraIssue(JSON.stringify(wontDo))?.resolvedAt).toBeTruthy()
  })
})

describe('parseJiraIssue', () => {
  it('reads the same facts out of a raw issue object as the MCP path does', () => {
    const parsed = parseJiraIssue(ISSUE_JSON)
    expect(parsed).toMatchObject({ key: 'AL-113', state: 'in_progress', title: 'Jira signal parser' })
    expect(parsed!.details).toMatchObject({
      project: 'AL',
      issue_key: 'AL-113',
      issuetype: 'Subtask',
      priority: 'Medium',
      assignee_display_name: 'shivtej',
      parent_key: 'AL-107',
    })
  })

  it('accepts the MCP preamble-wrapped text form as well as an object', () => {
    const parsed = parseJiraIssue([
      { type: 'text', text: PREAMBLE },
      { type: 'text', text: JSON.stringify(ISSUE_JSON) },
    ])
    expect(parsed).toMatchObject({ key: 'AL-113', state: 'in_progress' })
  })

  it('normalizes Jira offset timestamps to Z-suffixed ISO (the store sorts them as text)', () => {
    const parsed = parseJiraIssue({
      key: 'AL-1',
      fields: {
        updated: '2026-08-04T12:00:00.000+0000',
        resolutiondate: '2026-08-01T09:00:00.000+0530',
        created: '2026-06-01T09:00:00.000+0530',
      },
    })
    expect(parsed).toMatchObject({
      updatedAt: '2026-08-04T12:00:00.000Z',
      resolvedAt: '2026-08-01T03:30:00.000Z',
      createdAt: '2026-06-01T03:30:00.000Z',
    })
  })

  it('omits unparseable or absent timestamps instead of emitting Invalid Date', () => {
    const parsed = parseJiraIssue({ key: 'AL-1', fields: { updated: 'whenever', resolutiondate: null, created: '' } })
    expect(parsed!.updatedAt).toBeUndefined()
    expect(parsed!.resolvedAt).toBeUndefined()
    expect(parsed!.createdAt).toBeUndefined()
  })

  it('carries fields.created, which used to be fetched and discarded', () => {
    const parsed = parseJiraIssue({
      ...ISSUE_JSON,
      fields: { ...ISSUE_JSON.fields, created: '2026-06-01T09:00:00.000Z' },
    })
    expect(parsed!.createdAt).toBe('2026-06-01T09:00:00.000Z')
  })

  it('lower-cases an exposed assignee email and omits a privacy-hidden one', () => {
    const shown = parseJiraIssue({ key: 'AL-1', fields: { assignee: { displayName: 'S', emailAddress: 'S@Acme.IO' } } })
    expect(shown!.details.assignee_email).toBe('s@acme.io')
    const hidden = parseJiraIssue({ key: 'AL-1', fields: { assignee: { displayName: 'S' } } })
    expect(hidden!.details.assignee_email).toBeUndefined()
    expect(hidden!.details.assignee_display_name).toBe('S')
  })

  it('returns null when no issue key is recoverable', () => {
    expect(parseJiraIssue({ fields: { summary: 'no key' } })).toBeNull()
    expect(parseJiraIssue(null)).toBeNull()
    expect(parseJiraIssue('not json')).toBeNull()
  })
})
