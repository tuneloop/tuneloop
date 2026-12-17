/**
 * Defect rate's read (docs/internal/metrics.md §6): enterprise's
 * composeDefectRate cases (defects.test.ts), ported, and the two reads it
 * composes, on this repository's scope.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ORG_SCOPE } from './artifacts'
import {
  composeDefectRate,
  defectBucketKey,
  defectRateDenominators,
  defectRateKpi,
  listDefectsEnriched,
  type DefectListRow,
  type DenominatorPr,
} from './defect-rate'
import { upsertDefect, type DefectInput } from './defects'
import type { MetricScope } from './policy'
import { upsertPullRequest } from './pull-requests'
import { createTeam, setMemberTeam } from './teams'
import { createTestDb, type TestDb } from './test-db'

const REPO = { repoOwner: 'acme', repoName: 'widgets' }
const NOW = '2026-08-19T12:00:00Z'

function denom(number: number, mergedAt: string, over: Partial<DenominatorPr> = {}): DenominatorPr {
  return { ...REPO, number, mergedAt, lines: 50, harness: 'claude-code', ...over }
}

function linkedDefect(over: Partial<DefectListRow> = {}): DefectListRow {
  return {
    ticketKey: 'AL-1',
    ticketTitle: 't',
    ticketPriority: null,
    ticketCreatedAt: '2026-08-12T00:00:00Z',
    ticketClosedAt: '2026-08-15T00:00:00Z',
    status: 'linked',
    fixRepoOwner: 'acme',
    fixRepoName: 'widgets',
    fixNumber: 9,
    fixTitle: null,
    fixUrl: null,
    fixMergedAt: '2026-08-14T00:00:00Z',
    fixSessionId: null,
    fixUserId: null,
    originRepoOwner: 'acme',
    originRepoName: 'widgets',
    originNumber: 1,
    originTitle: null,
    originUrl: null,
    originMergedAt: '2026-08-10T00:00:00Z',
    originSessionId: 's1',
    originUserId: null,
    originSource: 'traced',
    originResolver: 'gate',
    originKind: 'pr',
    originCommitSha: null,
    originCommitDate: null,
    originCommitMsg: null,
    originHarness: 'claude-code',
    aiIntroduced: true,
    tracedLines: 5,
    originCandidates: [],
    latentDays: 2,
    timeToFixDays: 2,
    llmVerdict: null,
    llmInsight: null,
    llmModel: null,
    unblamedPaths: [],
    llmFailed: false,
    createdAt: NOW,
    updatedAt: NOW,
    originAuthor: null,
    originLines: 50,
    fixAuthor: null,
    fixHarness: null,
    ...over,
  }
}

const Q = { days: 30 as const, lookback: 14, bucket: 'week' as const, by: '' as const, now: NOW }

describe('composeDefectRate', () => {
  it('rates distinct defective origin PRs over merged PRs', () => {
    const denoms = [
      denom(1, '2026-08-10T00:00:00Z'),
      denom(2, '2026-08-11T00:00:00Z'),
      denom(3, '2026-08-12T00:00:00Z'),
    ]
    // Two defects tracing to the SAME origin PR count once.
    const defects = [linkedDefect(), linkedDefect({ ticketKey: 'AL-2', latentDays: 5 })]
    const r = composeDefectRate(Q, denoms, defects, 'https://jira.example.com')
    expect(r.kpi.current).toMatchObject({ num: 1, denom: 3 })
    expect(r.kpi.current.rate).toBeCloseTo(1 / 3)
    // Deduplicated by origin PR, with all linked bugs attached and earliest daysToDefect kept.
    expect(r.artifacts).toHaveLength(1)
    expect(r.artifacts[0]!.bugs.map((b) => b.ticketKey)).toEqual(['AL-1', 'AL-2'])
    expect(r.artifacts[0]!.daysToDefect).toBe(2)
    expect(r.artifacts[0]!.bugs[0]!.ticketUrl).toBe('https://jira.example.com/browse/AL-1')
  })

  it('W gates the rate, not the lists: a slow-burn defect stays visible', () => {
    const denoms = [denom(1, '2026-07-01T00:00:00Z')]
    // Surfaced 40 days after the origin merged: outside W=14.
    const defects = [linkedDefect({ originMergedAt: '2026-07-01T00:00:00Z', latentDays: 40 })]
    const r = composeDefectRate({ ...Q, days: 60 }, denoms, defects)
    expect(r.kpi.current.num).toBe(0)
    expect(r.defects).toHaveLength(1)
    expect(r.artifacts).toHaveLength(1)
    expect(r.counts.linked).toBe(1)
  })

  it('a defect tracing to an origin outside the denominator never inflates the rate', () => {
    const denoms = [denom(2, '2026-08-11T00:00:00Z')] // origin #1 is NOT in the denominator (another team's, say)
    const r = composeDefectRate(Q, denoms, [linkedDefect()])
    expect(r.kpi.current).toMatchObject({ num: 0, denom: 1 })
    expect(r.defects).toHaveLength(1)
  })

  it('marks buckets younger than W as maturing', () => {
    const denoms = [denom(1, '2026-08-18T00:00:00Z'), denom(2, '2026-07-25T00:00:00Z')]
    const r = composeDefectRate(Q, denoms, [])
    const byBucket = new Map(r.points.map((p) => [p.bucket, p]))
    expect(byBucket.get(defectBucketKey('2026-08-18T00:00:00Z', 'week'))!.maturing).toBe(true)
    expect(byBucket.get(defectBucketKey('2026-07-25T00:00:00Z', 'week'))!.maturing).toBe(false)
  })

  it('a week bucket stays maturing until its YOUNGEST PR clears W', () => {
    // One Monday-to-Sunday week (2026-08-03..09): #1 is 16 days old (> W=14), #2 is 10 (< W).
    const denoms = [denom(1, '2026-08-03T00:00:00Z'), denom(2, '2026-08-09T00:00:00Z')]
    const r = composeDefectRate(Q, denoms, [])
    const wk = defectBucketKey('2026-08-03T00:00:00Z', 'week')
    expect(defectBucketKey('2026-08-09T00:00:00Z', 'week')).toBe(wk)
    expect(r.points.find((p) => p.bucket === wk)!.maturing).toBe(true)
  })

  it('lookback none counts every linked defect and hatches nothing', () => {
    const denoms = [denom(1, '2026-08-18T00:00:00Z')]
    const defects = [linkedDefect({ originMergedAt: '2026-08-18T00:00:00Z', latentDays: 40 })]
    const r = composeDefectRate({ ...Q, lookback: null }, denoms, defects)
    expect(r.kpi.current).toMatchObject({ num: 1, denom: 1 })
    expect(r.points.every((p) => !p.maturing)).toBe(true)
    expect(r.lookback).toBeNull()
  })

  it('splits the trend by dimension with worst-first ordering', () => {
    const denoms = [
      denom(1, '2026-08-10T00:00:00Z', { harness: 'claude-code' }),
      denom(2, '2026-08-10T00:00:00Z', { harness: 'codex' }),
      denom(3, '2026-08-11T00:00:00Z', { harness: 'codex' }),
      denom(4, '2026-08-11T00:00:00Z', { harness: null }),
    ]
    const r = composeDefectRate({ ...Q, by: 'harness' }, denoms, [linkedDefect()])
    expect(r.breakdown[0]).toMatchObject({ label: 'Claude Code', num: 1, denom: 1 })
    expect(r.breakdown[1]).toMatchObject({ label: 'Codex', num: 0, denom: 2 })
    // A PR no session wrote lines of is its own group.
    expect(r.breakdown[2]).toMatchObject({ label: 'No agent', num: 0, denom: 1 })
    expect(r.series.map((s) => s.label)).toEqual(['Claude Code', 'Codex', 'No agent'])
    // A bucket's series add up to the overall point.
    const b = defectBucketKey('2026-08-10T00:00:00Z', 'week')
    const overall = r.points.find((p) => p.bucket === b)!
    const summed = r.series.reduce(
      (acc, s) => {
        const p = s.points.find((x) => x.bucket === b)!
        return { num: acc.num + p.num, denom: acc.denom + p.denom }
      },
      { num: 0, denom: 0 },
    )
    expect(summed).toMatchObject({ num: overall.num, denom: overall.denom })
  })

  it('anchors unchained defects on ticket creation and counts them honestly', () => {
    const defects = [
      linkedDefect({
        ticketKey: 'AL-9',
        status: 'unlinked',
        originRepoOwner: null,
        originRepoName: null,
        originNumber: null,
        originMergedAt: null,
        ticketCreatedAt: '2026-08-15T00:00:00Z',
      }),
    ]
    const r = composeDefectRate(Q, [], defects)
    expect(r.counts.unlinked).toBe(1)
    expect(r.defects).toHaveLength(1)
    expect(r.artifacts).toHaveLength(0)
  })

  it("charts the window's partial first day, which the KPI counts", () => {
    // Seven days back from noon on the 19th is noon on the 12th: a PR merged that afternoon is in the window.
    const q = { ...Q, days: 7 as const, bucket: 'day' as const }
    const r = composeDefectRate(q, [denom(1, '2026-08-12T15:00:00Z'), denom(2, '2026-08-18T09:00:00Z')], [])
    expect(r.kpi.current.denom).toBe(2)
    expect(r.points.reduce((n, p) => n + p.denom, 0)).toBe(2)
    expect(r.points[0]!.bucket).toBe('2026-08-12')
  })

  it('lists every chained or unchained bug under All, however old', () => {
    const old = linkedDefect({
      ticketKey: 'AL-2',
      status: 'untraced',
      originRepoOwner: null,
      originRepoName: null,
      originNumber: null,
      originMergedAt: null,
      ticketCreatedAt: '2025-01-01T00:00:00Z',
    })
    const r = composeDefectRate({ ...Q, days: 'all' }, [denom(1, '2026-08-01T00:00:00Z')], [old])
    expect(r.defects.map((d) => d.ticketKey)).toEqual(['AL-2'])
  })

  it("labels buckets as the tab's other charts do, in UTC", () => {
    expect(defectBucketKey('2026-07-20T23:30:00Z', 'day')).toBe('2026-07-20')
    expect(defectBucketKey('2026-07-20T00:00:00Z', 'week')).toBe('2026-W30')
    expect(defectBucketKey('2026-01-01T00:00:00Z', 'week')).toBe('2026-W01')
    expect(defectBucketKey('2027-01-01T00:00:00Z', 'week')).toBe('2026-W53')
    expect(defectBucketKey('2026-07-20T00:00:00Z', 'month')).toBe('2026-07')
  })
})

// ---------------------------------------------------------------------------
// The reads
// ---------------------------------------------------------------------------

let t: TestDb
let orgs = 0

beforeAll(async () => {
  t = await createTestDb()
}, 120_000)

afterAll(async () => {
  await t?.close()
})

describe('the reads, on the spender rule', () => {
  /**
   * X (team A) wrote PR #1, merged, which caused AL-1; Y (team B) wrote
   * #2. #3 merged with no session's lines, and #4 with no attribution read
   * yet. #5 is still open, and #6 merged in a repo the App doesn't reach.
   * AL-2 found no fix PR.
   */
  async function world() {
    const org = `org_dr_${++orgs}`
    await t.db.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)`, [org])
    const people: Record<string, string> = {}
    for (const name of ['x', 'y']) {
      const id = `${org}_u_${name}`
      await t.db.run(`INSERT INTO users (id, org_id, email, role, status) VALUES ($1, $2, $3, 'member', 'active')`, [
        id,
        org,
        `${name}@${org}.test`,
      ])
      await t.db.run(`INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash) VALUES ($1, $2, $3, $1, $1, $1)`, [
        `${id}_key`,
        org,
        id,
      ])
      people[name] = id
    }
    const a = await createTeam(t.db, org, 'A')
    const b = await createTeam(t.db, org, 'B')
    await setMemberTeam(t.db, org, people.x!, a)
    await setMemberTeam(t.db, org, people.y!, b)
    await t.db.run(`INSERT INTO github_repos (org_id, repo_owner, repo_name) VALUES ($1, 'acme', 'widgets')`, [org])
    for (const n of [4, 5, 6]) {
      await upsertPullRequest(t.db, org, {
        ...(n === 6 ? { repoOwner: 'far', repoName: 'away' } : REPO),
        number: n,
        state: n === 5 ? 'open' : 'merged',
        mergedAt: n === 5 ? null : '2026-08-10T00:00:00.000Z',
        additions: 30,
        deletions: 7,
      })
    }
    for (const [n, who, ai] of [
      [1, 'x', 4],
      [2, 'y', 2],
      [3, null, 0],
    ] as const) {
      await upsertPullRequest(t.db, org, {
        ...REPO,
        number: n,
        state: 'merged',
        mergedAt: '2026-08-10T00:00:00.000Z',
        authorLogin: `dev${n}`,
      })
      await t.db.run(
        `INSERT INTO pr_attributions (org_id, repo_owner, repo_name, number, version, added_total, added_ai)
         VALUES ($1, 'acme', 'widgets', $2, 1, 10, $3)`,
        [org, n, ai],
      )
      if (!who) continue
      const sid = `s${n}`
      await t.db.run(
        `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at, started_at,
                               ended_at, cost_usd, cost_source, content_hash)
         VALUES ($1, $2, 'claude-code', $3, '2026-08-09', '2026-08-09', '2026-08-09', '2026-08-09', 1, 'gateway', 'h')`,
        [org, sid, `${people[who]}_key`],
      )
      await t.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, $3)`, [
        org,
        sid,
        gzipSync('{}'),
      ])
      await t.db.run(
        `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, producer)
         VALUES ($1, $2, $3, 'created', 'explicit', 'outcomes-git')`,
        [org, sid, `pr:acme/widgets:${n}`],
      )
      await t.db.run(
        `INSERT INTO pr_attribution_lines (org_id, repo_owner, repo_name, number, path, line_hash, side, session_id)
         VALUES ($1, 'acme', 'widgets', $2, 'a.ts', 'h', 'added', $3)`,
        [org, n, sid],
      )
    }
    const base: DefectInput = { ...linkedDefect(), originSessionId: null }
    await upsertDefect(t.db, org, base)
    await upsertDefect(t.db, org, {
      ...base,
      ticketKey: 'AL-2',
      status: 'unlinked',
      fixRepoOwner: null,
      fixRepoName: null,
      fixNumber: null,
      originRepoOwner: null,
      originRepoName: null,
      originNumber: null,
      originMergedAt: null,
    })
    return { org, a, b }
  }

  const team = (id: string): MetricScope => ({ team: id, userId: null })
  const read = (org: string, scope: MetricScope) =>
    defectRateDenominators(t.db, org, { from: null, now: NOW, scope }).then((rows) => rows.map((r) => r.number).sort())

  it("counts every merged PR in a repo the App reaches, a team's being those its sessions touched", async () => {
    const { org, a, b } = await world()
    expect(await read(org, ORG_SCOPE)).toEqual([1, 2, 3, 4])
    expect(await read(org, team(a))).toEqual([1])
    expect(await read(org, team(b))).toEqual([2])
    const [one] = await defectRateDenominators(t.db, org, { from: null, now: NOW, scope: team(a) })
    expect(one).toMatchObject({ lines: 10, harness: 'claude-code', mergedAt: '2026-08-10T00:00:00.000Z' })
    const all = await defectRateDenominators(t.db, org, { from: null, now: NOW, scope: ORG_SCOPE })
    // No session wrote #3's lines; #4 is sized by GitHub's counts until content match reads it.
    expect(all.find((r) => r.number === 3)).toMatchObject({ lines: 10, harness: null })
    expect(all.find((r) => r.number === 4)).toMatchObject({ lines: 37, harness: null })
  })

  it("lists a scope's defects by their origin PR, and hides an unlinked one from a scope", async () => {
    const { org, a, b } = await world()
    expect((await listDefectsEnriched(t.db, org)).map((d) => d.ticketKey).sort()).toEqual(['AL-1', 'AL-2'])
    const forA = await listDefectsEnriched(t.db, org, team(a))
    expect(forA.map((d) => d.ticketKey)).toEqual(['AL-1'])
    expect(forA[0]).toMatchObject({ originAuthor: 'dev1', originLines: 10 })
    expect(await listDefectsEnriched(t.db, org, team(b))).toEqual([])
    expect((await listDefectsEnriched(t.db, org, ORG_SCOPE, 'AL-2')).map((d) => d.ticketKey)).toEqual(['AL-2'])
    expect(await listDefectsEnriched(t.db, `${org}_other`)).toEqual([])
  })

  it("sizes an origin PR content match hasn't read by GitHub's counts, as the denominator does", async () => {
    const { org } = await world()
    await t.db.run(
      `INSERT INTO defects (org_id, ticket_key, status, origin_repo_owner, origin_repo_name, origin_number)
       VALUES ($1, 'AL-3', 'linked', 'acme', 'widgets', 4)`,
      [org],
    )
    const [d] = await listDefectsEnriched(t.db, org, ORG_SCOPE, 'AL-3')
    expect(d).toMatchObject({ originLines: 37 })
  })

  it('computes the lightweight KPI identically to the full read across org and team scopes', async () => {
    const { org, a, b } = await world()
    const fullOrg = await defectRateKpi(t.db, org, { days: 30, lookback: 14, now: NOW, scope: ORG_SCOPE })
    expect(fullOrg.current).toMatchObject({ num: 1, denom: 4 })
    const teamAKpi = await defectRateKpi(t.db, org, { days: 30, lookback: 14, now: NOW, scope: team(a) })
    expect(teamAKpi.current).toMatchObject({ num: 1, denom: 1 })
    const teamBKpi = await defectRateKpi(t.db, org, { days: 30, lookback: 14, now: NOW, scope: team(b) })
    expect(teamBKpi.current).toMatchObject({ num: 0, denom: 1 })
  })
})
