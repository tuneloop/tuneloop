/**
 * What a PR or a ticket cost (docs/internal/artifacts.md §8): enterprise's own tests of
 * `artifactList` and `costPerArtifact`, ported, and this port's additions.
 *
 * Ported from tuneloop-enterprise's packages/store/src: review-cost.test.ts,
 * artifact-drill-in.test.ts, ticket-cost-panels.test.ts and
 * ticket-cost-slicing.test.ts (their artifactList and costPerArtifact cases),
 * and cost-breakdown.test.ts's per-artifact cases, read here through the
 * ticket tree's subtree cost. Each `it` names the case it ports.
 *
 * Three things differ in the fixtures, none in the numbers:
 *
 * - **A ticket is charged through a PR.** Enterprise charged a block to a
 *   ticket directly; here a ticket's block rows are its PRs'
 *   (`block_artifacts_resolved`, from `pr_ticket`). So `charge` gives each
 *   charged block a PR that names the tickets charged to that block.
 * - **Teams are people.** A team reaches an artifact through its sessions,
 *   never its repos (docs/internal/metrics.md §3), so enterprise's two-team cases are
 *   two members here, and the team cases at the end check the same rules
 *   through a team.
 * - **Every test has its own organization**, in one schema for the file, so
 *   each also checks that nothing reaches across organizations.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  artifactList,
  artifactListWithTotals,
  costCurves,
  costPerArtifact,
  ORG_SCOPE,
  sessionArtifacts,
  shippedItems,
  ticketItypes,
  timeToShip,
  timeToShipKpi,
  unconvertedDetail,
} from './artifacts'
import type { MetricScope } from './policy'
import { artifactSessionsHidden, listSessions } from './sessions'
import { createTeam, NO_TEAM, setMemberTeam } from './teams'
import { createTestDb, type TestDb } from './test-db'

const JUN = '2026-06-01T00:00:00Z'
const JUL = '2026-07-01T00:00:00Z'

let t: TestDb
let orgs = 0

beforeAll(async () => {
  t = await createTestDb()
}, 120_000)

afterAll(async () => {
  await t?.close()
})

/**
 * A fresh organization and the helpers that seed it, as the writers would:
 * the analysis loop's usage rows, blocks and tool-call links, the polls' PR
 * and ticket records, content match's links.
 */
async function world() {
  const n = ++orgs
  const org = `org_art_${n}`
  await t.db.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)`, [org])
  const repos = new Set<string>()
  /** Each charged block's PR, by `session/block`, so two tickets on one block share it. */
  const carriers = new Map<string, string>()
  let carrierN = 0

  const w = {
    org,
    /** A person in the organization, with a key; returns the user id. */
    async user(name: string): Promise<string> {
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
      return id
    },
    /**
     * A rebuilt session whose usage rows are `costs[i]` at idx i, each in its
     * own block i (enterprise's fixture shape), on `user`'s key.
     */
    async session(
      id: string,
      costs: number[],
      opts: { user?: string; ts?: string; estimated?: boolean; synthetic?: string } = {},
    ): Promise<void> {
      const ts = opts.ts ?? JUN
      await t.db.run(
        `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at,
                               started_at, ended_at, cost_usd, cost_source, content_hash, synthetic)
         VALUES ($1, $2, 'claude-code', $3, $4, $4, $4, $4, $5, $6, 'h', $7)`,
        [
          org,
          id,
          opts.user ? `${opts.user}_key` : null,
          ts,
          costs.reduce((a, b) => a + b, 0),
          opts.estimated ? 'import' : 'gateway',
          opts.synthetic ?? null,
        ],
      )
      await t.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, $3)`, [
        org,
        id,
        gzipSync('{}'),
      ])
      for (let i = 0; i < costs.length; i++) {
        await t.db.run(
          `INSERT INTO usage_facts (org_id, session_id, idx, request_id, ts, cost_usd, estimated)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [org, id, i, opts.estimated ? null : `${id}_r${i}`, ts, costs[i], opts.estimated ?? false],
        )
        await t.db.run(
          `INSERT INTO blocks (org_id, session_id, idx, start_seq, end_seq, boundary_kind)
           VALUES ($1, $2, $3, $3, $3, 'x')`,
          [org, id, i],
        )
        await t.db.run(`INSERT INTO block_usage (org_id, session_id, usage_idx, block_idx) VALUES ($1, $2, $3, $3)`, [
          org,
          id,
          i,
        ])
      }
    },
    /** A PR in `repo`, which the organization's installation reaches unless `reachable: false`. */
    async pr(
      number: number,
      opts: {
        repo?: string
        status?: string
        completedAt?: string | null
        createdAt?: string | null
        title?: string
        complexity?: number
        reachable?: boolean
      } = {},
    ): Promise<string> {
      const repo = opts.repo ?? 'o/r'
      const [owner, name] = repo.split('/')
      const id = `pr:${repo}:${number}`
      const completedAt = opts.completedAt === undefined ? JUN : opts.completedAt
      await t.db.run(
        `INSERT INTO artifacts (org_id, id, kind, repo, ident, external_id, source, title, status,
                                created_at, completed_at, complexity, complexity_basis, producer)
         VALUES ($1, $2, 'pr', $3, $4, $5, 'github', $6, $7, $8, $9, $10, $11, 'outcomes-git')`,
        [
          org,
          id,
          repo,
          String(number),
          `https://github.com/${repo}/pull/${number}`,
          opts.title ?? null,
          opts.status ?? (completedAt ? 'merged' : 'open'),
          opts.createdAt === undefined ? JUN : opts.createdAt,
          completedAt,
          opts.complexity ?? null,
          opts.complexity == null ? null : 'churn',
        ],
      )
      await t.db.run(
        `INSERT INTO pull_requests (org_id, repo_owner, repo_name, number, artifact_id, title, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [org, owner, name, number, id, opts.title ?? null, completedAt ? 'merged' : 'open'],
      )
      if (opts.reachable !== false && !repos.has(repo)) {
        repos.add(repo)
        await t.db.run(`INSERT INTO github_repos (org_id, repo_owner, repo_name) VALUES ($1, $2, $3)`, [
          org,
          owner,
          name,
        ])
      }
      return id
    },
    /** Session -> artifact, as a producer writes it. */
    async link(
      session: string,
      artifact: string,
      role: string,
      opts: { producer?: string; source?: string; confidence?: number } = {},
    ): Promise<void> {
      await t.db.run(
        `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, confidence, producer)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          org,
          session,
          artifact,
          role,
          opts.source ?? 'explicit',
          opts.confidence ?? null,
          opts.producer ?? 'outcomes-git',
        ],
      )
    },
    /** Block -> PR, as a producer claims it. */
    async block(
      session: string,
      blockIdx: number,
      pr: string,
      role = 'contributed',
      producer = 'outcomes-git',
    ): Promise<void> {
      await t.db.run(
        `INSERT INTO block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, producer)
         VALUES ($1, $2, $3, $4, $5, 'explicit', $6)`,
        [org, session, blockIdx, pr, role, producer],
      )
    },
    /** A Jira ticket at any level (an epic is one too); done by default. */
    async ticket(
      key: string,
      opts: {
        status?: string
        parent?: string
        completedAt?: string | null
        itype?: string
        points?: number
        title?: string | null
        details?: boolean
        createdAt?: string | null
      } = {},
    ): Promise<string> {
      const status = opts.status ?? 'done'
      const details =
        opts.details === false
          ? null
          : JSON.stringify({
              ...(opts.itype ? { issuetype: opts.itype } : {}),
              ...(opts.points != null ? { story_points: opts.points } : {}),
              ...(opts.parent ? { parent_key: opts.parent } : {}),
            })
      await t.db.run(
        `INSERT INTO artifacts (org_id, id, kind, ident, external_id, source, title, status,
                                created_at, completed_at, parent_artifact_id, details, producer)
         VALUES ($1, $2, 'ticket', $3, $4, 'jira', $5, $6, $7, $8, $9, $10, 'jira')`,
        [
          org,
          `jira:${key}`,
          key,
          opts.details === false ? null : `https://acme.atlassian.net/browse/${key}`,
          opts.title === undefined ? `${key} title` : opts.title,
          opts.details === false ? null : status,
          opts.createdAt === undefined ? JUN : opts.createdAt,
          opts.completedAt !== undefined ? opts.completedAt : status === 'done' ? JUN : null,
          opts.parent ? `jira:${opts.parent}` : null,
          details,
        ],
      )
      return `jira:${key}`
    },
    /**
     * Charge session `session`'s block `blockIdx` to ticket `key`: the block's
     * PR (made here, one per charged block) names the ticket.
     */
    async charge(session: string, blockIdx: number, key: string): Promise<void> {
      const at = `${session}/${blockIdx}`
      let pr = carriers.get(at)
      if (!pr) {
        pr = await w.pr(9000 + ++carrierN, { repo: 'carrier/prs', completedAt: null })
        carriers.set(at, pr)
        await w.block(session, blockIdx, pr)
      }
      await t.db.run(`INSERT INTO pr_ticket (org_id, pr_id, ticket_id, source) VALUES ($1, $2, $3, 'title')`, [
        org,
        pr,
        `jira:${key}`,
      ])
    },
    /** A ticket key the session's own commits name: a link, and no charge. */
    async sight(session: string, key: string): Promise<void> {
      await w.link(session, `jira:${key}`, 'contributed', {
        producer: 'outcomes-ticket',
        source: 'derived',
        confidence: 0.4,
      })
    },
  }
  return w
}

const mine = (userId: string): MetricScope => ({ team: null, userId })
const team = (id: string): MetricScope => ({ team: id, userId: null })
const list = (org: string, kind: 'pr' | 'ticket', scope: MetricScope = ORG_SCOPE, from?: string, to?: string) =>
  artifactList(t.db, org, kind, { scope, from, to })
const kpi = (org: string, kind: 'pr' | 'ticket', scope: MetricScope = ORG_SCOPE, from?: string, to?: string) =>
  costPerArtifact(t.db, org, kind, { scope, from, to })
const sum = (rows: Array<{ costUsd: number }>) => rows.reduce((n, r) => n + r.costUsd, 0)

// ---------------------------------------------------------------------------
// review-cost.test.ts
// ---------------------------------------------------------------------------

describe('cost per merged PR counts every PR a session contributed to (review-cost)', () => {
  // PR #41: you built it; block 0 of A costs $4.
  // PR #30: a teammate's, you reviewed it; block 0 of B costs $1 (the review),
  //         block 1 of B costs $2 (other work, no artifact).
  // PR #50: built by C ($3), reviewed by D ($1).
  async function reviewWorld() {
    const w = await world()
    await w.session('A', [4])
    const p41 = await w.pr(41)
    await w.block('A', 0, p41)
    await w.link('A', p41, 'created')

    await w.session('B', [1, 2])
    const p30 = await w.pr(30)
    await w.block('B', 0, p30, 'reviewed')
    await w.link('B', p30, 'reviewed')

    await w.session('C', [3])
    const p50 = await w.pr(50)
    await w.block('C', 0, p50)
    await w.link('C', p50, 'created')
    await w.session('D', [1])
    await w.block('D', 0, p50, 'reviewed')
    await w.link('D', p50, 'reviewed')
    return w
  }

  it('counts all merged PRs you authored OR reviewed, at full cost', async () => {
    const w = await reviewWorld()
    const { count, costPerUnit } = await kpi(w.org, 'pr')
    expect(count).toBe(3)
    // #41 ($4) + #30's review ($1) + #50 ($3 built + $1 reviewed) = $9.
    expect(costPerUnit).toBeCloseTo(3, 5)
  })

  it('charges a reviewed PR only its review block, not the whole session', async () => {
    const w = await reviewWorld()
    const pr30 = (await list(w.org, 'pr')).find((r) => r.id === 'pr:o/r:30')!
    expect(pr30.costUsd).toBe(1)
  })

  it('sums production + review for a PR that was both built and reviewed', async () => {
    const w = await reviewWorld()
    const rows = await list(w.org, 'pr')
    expect(rows.find((r) => r.id === 'pr:o/r:50')!.costUsd).toBe(4)
    expect(rows.find((r) => r.id === 'pr:o/r:41')!.costUsd).toBe(4)
  })

  it("the merged list is the headline's population: its total is cost per unit × count", async () => {
    // Enterprise's treemap case (`shippedOnly`), read through a window instead:
    // a windowed list holds only PRs merged in it.
    const w = await reviewWorld()
    const shipped = await list(w.org, 'pr', ORG_SCOPE, '2026-05-01T00:00:00Z', '2026-07-01T00:00:00Z')
    expect(shipped.map((r) => r.id).sort()).toEqual(['pr:o/r:30', 'pr:o/r:41', 'pr:o/r:50'])
    const k = await kpi(w.org, 'pr', ORG_SCOPE, '2026-05-01T00:00:00Z', '2026-07-01T00:00:00Z')
    expect(shipped.length).toBe(k.count)
    expect(sum(shipped)).toBe(9)
    expect(sum(shipped)).toBeCloseTo((k.costPerUnit ?? 0) * k.count, 5)
  })
})

// ---------------------------------------------------------------------------
// The reconcile view, as the cost queries read it
// ---------------------------------------------------------------------------

describe('one PR per block', () => {
  it('a block two producers claim is charged once, to the one that ranks higher', async () => {
    // Content match (4) beats an explicit review (3), which beats the fill (1).
    const w = await world()
    await w.session('s', [5, 7])
    const p1 = await w.pr(1)
    const p2 = await w.pr(2)
    await w.link('s', p1, 'created')
    await w.link('s', p2, 'edited', { producer: 'pr-attribution', source: 'derived', confidence: 0.5 })
    await w.block('s', 0, p1)
    await w.block('s', 0, p2, 'edited', 'pr-attribution')
    await w.block('s', 1, p1)
    const rows = await list(w.org, 'pr')
    expect(rows.find((r) => r.id === p1)!.costUsd).toBe(7)
    expect(rows.find((r) => r.id === p2)!.costUsd).toBe(5)
    expect(await kpi(w.org, 'pr')).toMatchObject({ count: 2, costPerUnit: 6 })
  })

  it('a tie goes to the lower PR number', async () => {
    const w = await world()
    await w.session('s', [5])
    const p12 = await w.pr(12)
    const p3 = await w.pr(3)
    await w.link('s', p12, 'created')
    await w.link('s', p3, 'created')
    await w.block('s', 0, p12)
    await w.block('s', 0, p3)
    const rows = await list(w.org, 'pr')
    expect(rows.find((r) => r.id === p3)!.costUsd).toBe(5)
    expect(rows.find((r) => r.id === p12)!.costMeasured).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The PR list's own columns
// ---------------------------------------------------------------------------

describe('the PR list', () => {
  it('lists a PR once a session links it, open ones too, newest first, and leaves unlinked PRs out', async () => {
    const w = await world()
    await w.session('s', [2, 3])
    const merged = await w.pr(7, { createdAt: '2026-05-01T00:00:00Z', title: 'Fix the writer' })
    const open = await w.pr(8, { completedAt: null, createdAt: '2026-06-02T00:00:00Z' })
    await w.pr(9) // nobody's
    await w.link('s', merged, 'created')
    await w.link('s', open, 'created')
    await w.block('s', 0, merged)
    await w.block('s', 1, open)
    const rows = await list(w.org, 'pr')
    expect(rows.map((r) => r.id)).toEqual([open, merged])
    expect(rows[1]).toMatchObject({
      kind: 'pr',
      repo: 'o/r',
      ident: '7',
      title: 'Fix the writer',
      status: 'merged',
      externalId: 'https://github.com/o/r/pull/7',
      sessions: 1,
      costUsd: 2,
      costMeasured: true,
      costEstimated: false,
      createdAt: '2026-05-01T00:00:00.000Z',
      completedAt: '2026-06-01T00:00:00.000Z',
    })
    expect(rows[0]).toMatchObject({ status: 'open', completedAt: null, costUsd: 3 })
  })

  it('hides a PR in a repo the installation does not reach, from the list and the headline', async () => {
    const w = await world()
    await w.session('s', [2, 3])
    const reached = await w.pr(1)
    const foreign = await w.pr(2, { repo: 'someone/else', reachable: false })
    for (const [i, pr] of [reached, foreign].entries()) {
      await w.link('s', pr, 'created')
      await w.block('s', i, pr)
    }
    expect((await list(w.org, 'pr')).map((r) => r.id)).toEqual([reached])
    expect(await kpi(w.org, 'pr')).toMatchObject({ count: 1, costPerUnit: 2 })
  })

  it('counts its sessions by their links, and says a PR with no charged block was not measured', async () => {
    const w = await world()
    await w.session('a', [4])
    await w.session('b', [6])
    const pr = await w.pr(1)
    await w.link('a', pr, 'created')
    await w.link('b', pr, 'reviewed')
    const row = (await list(w.org, 'pr'))[0]!
    expect(row.sessions).toBe(2)
    expect(row.costMeasured).toBe(false)
    expect(row.costUsd).toBe(0)
  })

  it("flags a cost that includes an imported session's estimated rows", async () => {
    const w = await world()
    await w.session('captured', [2])
    await w.session('imported', [3], { estimated: true })
    const both = await w.pr(1)
    const capturedOnly = await w.pr(2)
    await w.link('captured', both, 'created')
    await w.link('imported', both, 'created')
    await w.block('captured', 0, both)
    await w.block('imported', 0, both)
    await w.link('captured', capturedOnly, 'created')
    await w.session('captured2', [4])
    await w.link('captured2', capturedOnly, 'created')
    await w.block('captured2', 0, capturedOnly)
    const rows = await list(w.org, 'pr')
    expect(rows.find((r) => r.id === both)).toMatchObject({ costUsd: 5, costEstimated: true })
    expect(rows.find((r) => r.id === capturedOnly)).toMatchObject({ costUsd: 4, costEstimated: false })
    expect(await kpi(w.org, 'pr')).toMatchObject({ count: 2, costPerUnit: 4.5, estimated: true })
    await t.db.run(`DELETE FROM block_artifacts WHERE org_id = $1 AND session_id = 'imported'`, [w.org])
    expect((await kpi(w.org, 'pr')).estimated).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// ticket-cost-panels.test.ts: the KPI tile
// ---------------------------------------------------------------------------

describe('cost per done ticket (ticket-cost-panels)', () => {
  it('counts an epic and its stories as units, and averages over all of them', async () => {
    const w = await world()
    await w.session('s:1', [10, 4, 6])
    await w.ticket('EP-1')
    await w.ticket('ST-1', { parent: 'EP-1' })
    await w.ticket('ST-2', { parent: 'EP-1' })
    await w.charge('s:1', 0, 'EP-1')
    await w.charge('s:1', 1, 'ST-1')
    await w.charge('s:1', 2, 'ST-2')
    const k = await kpi(w.org, 'ticket')
    expect(k.count).toBe(3)
    expect(k.costPerUnit).toBeCloseTo(20 / 3)
  })

  it('charges spend shared by a parent and child to BOTH units (the average is per item)', async () => {
    const w = await world()
    await w.session('s:1', [9])
    await w.ticket('EP-1')
    await w.ticket('ST-1', { parent: 'EP-1' })
    await w.charge('s:1', 0, 'EP-1')
    await w.charge('s:1', 0, 'ST-1')
    const k = await kpi(w.org, 'ticket')
    expect(k.count).toBe(2)
    expect(k.costPerUnit).toBeCloseTo(4.5) // $9 / 2 items, NOT $9 or $18
    // The tree over the same rows unions instead: the epic's subtree is $9.
    expect((await list(w.org, 'ticket')).find((r) => r.id === 'jira:EP-1')!.costUsd).toBeCloseTo(9)
  })

  it('excludes wont_do and a done row with no completed_at', async () => {
    const w = await world()
    await w.session('s:1', [5, 7, 3])
    await w.ticket('OK-1')
    await w.ticket('DEAD-1', { status: 'wont_do', completedAt: JUN })
    await w.ticket('NODATE-1', { completedAt: null })
    await w.charge('s:1', 0, 'OK-1')
    await w.charge('s:1', 1, 'DEAD-1')
    await w.charge('s:1', 2, 'NODATE-1')
    const k = await kpi(w.org, 'ticket')
    expect(k.count).toBe(1)
    expect(k.costPerUnit).toBeCloseTo(5)
  })

  it('windows by completed_at, like every other kind', async () => {
    const w = await world()
    await w.session('s:1', [10])
    await w.session('s:2', [20], { ts: JUL })
    await w.ticket('JUN-1', { completedAt: JUN })
    await w.ticket('JUL-1', { completedAt: JUL })
    await w.charge('s:1', 0, 'JUN-1')
    await w.charge('s:2', 0, 'JUL-1')
    const june = await kpi(w.org, 'ticket', ORG_SCOPE, '2026-06-01T00:00:00Z', '2026-06-30T00:00:00Z')
    expect(june.count).toBe(1)
    expect(june.costPerUnit).toBeCloseTo(10)
    expect((await kpi(w.org, 'ticket')).count).toBe(2)
  })

  it('keeps the PR rule for PRs: completed_at, any status, and a session link', async () => {
    // From "the other kinds are unchanged": shippedPopulation narrows to
    // status = 'done' for tickets only; a PR's status is 'merged'.
    const w = await world()
    await w.session('s:1', [11, 13])
    const pr = await w.pr(1)
    await w.link('s:1', pr, 'created')
    await w.block('s:1', 0, pr)
    const k = await kpi(w.org, 'pr')
    expect(k.count).toBe(1)
    expect(k.costPerUnit).toBeCloseTo(11)
  })

  it('is null, not zero, with nothing shipped', async () => {
    const w = await world()
    expect(await kpi(w.org, 'pr')).toEqual({ count: 0, costPerUnit: null, estimated: false })
    expect(await kpi(w.org, 'ticket')).toEqual({ count: 0, costPerUnit: null, estimated: false })
  })
})

// ---------------------------------------------------------------------------
// The ticket tree
// ---------------------------------------------------------------------------

describe('the ticket tree', () => {
  it("rolls every row's sessions and cost up over its subtree", async () => {
    // cost-breakdown.test.ts's `tree()`: an epic with two stories, one
    // subtask, and spend on each level; block 4 ($7) reached no ticket.
    const w = await world()
    await w.session('s:1', [10, 20, 30, 40, 7])
    await w.ticket('EP-1', { itype: 'Epic' })
    await w.ticket('ST-1', { parent: 'EP-1', itype: 'Story' })
    await w.ticket('ST-2', { parent: 'EP-1', itype: 'Story', status: 'open' })
    await w.ticket('SUB-1', { parent: 'ST-1', itype: 'Subtask' })
    await w.charge('s:1', 0, 'EP-1')
    await w.charge('s:1', 1, 'ST-1')
    await w.charge('s:1', 2, 'ST-2')
    await w.charge('s:1', 3, 'SUB-1')
    const cost = Object.fromEntries((await list(w.org, 'ticket')).map((r) => [r.ident, r.costUsd]))
    expect(cost).toEqual({ 'EP-1': 100, 'ST-1': 60, 'ST-2': 30, 'SUB-1': 40 })
  })

  it('counts a block charged to a parent and its child ONCE in the parent', async () => {
    const w = await world()
    await w.session('s:1', [12])
    await w.ticket('ST-1', { itype: 'Story' })
    await w.ticket('SUB-1', { parent: 'ST-1', itype: 'Subtask' })
    await w.charge('s:1', 0, 'ST-1')
    await w.charge('s:1', 0, 'SUB-1')
    const rows = await list(w.org, 'ticket')
    expect(rows.find((r) => r.ident === 'ST-1')!.costUsd).toBeCloseTo(12) // not $24
  })

  it('drops everything outside the subtree', async () => {
    const w = await world()
    await w.session('s:1', [10, 20])
    await w.session('s:2', [99])
    await w.ticket('EP-1', { itype: 'Epic' })
    await w.ticket('ST-1', { parent: 'EP-1' })
    await w.ticket('OTHER-1')
    await w.charge('s:1', 0, 'EP-1')
    await w.charge('s:1', 1, 'ST-1')
    await w.charge('s:2', 0, 'OTHER-1')
    const rows = await list(w.org, 'ticket')
    expect(rows.find((r) => r.ident === 'EP-1')).toMatchObject({ costUsd: 30, sessions: 1 })
    expect(rows.find((r) => r.ident === 'OTHER-1')).toMatchObject({ costUsd: 99, sessions: 1 })
  })

  it('lists an ancestor nothing worked directly, and a ticket only named in commits, unmeasured', async () => {
    const w = await world()
    await w.session('s:1', [5])
    await w.session('s:2', [1])
    await w.ticket('EP-1', { itype: 'Epic' })
    await w.ticket('ST-1', { parent: 'EP-1' })
    await w.ticket('SUB-1', { parent: 'ST-1' })
    await w.ticket('NAMED-1')
    await w.ticket('NOBODY-1')
    await w.charge('s:1', 0, 'SUB-1')
    await w.sight('s:2', 'NAMED-1')
    const rows = await list(w.org, 'ticket')
    expect(rows.map((r) => r.ident).sort()).toEqual(['EP-1', 'NAMED-1', 'ST-1', 'SUB-1'])
    const named = rows.find((r) => r.ident === 'NAMED-1')!
    expect(named).toMatchObject({ costMeasured: false, costUsd: 0, sessions: 0 })
    expect(rows.find((r) => r.ident === 'EP-1')).toMatchObject({ costMeasured: true, costUsd: 5, sessions: 1 })
  })

  it("carries Jira's details, and a ticket with none still lists by its key", async () => {
    const w = await world()
    await w.session('s:1', [5])
    await w.ticket('EP-1', { itype: 'Epic' })
    await w.ticket('ST-1', { parent: 'EP-1', itype: 'Story', points: 3 })
    await w.ticket('BARE-1', { details: false, title: null })
    await w.charge('s:1', 0, 'ST-1')
    await w.sight('s:1', 'BARE-1')
    const rows = await list(w.org, 'ticket')
    expect(rows.find((r) => r.ident === 'ST-1')).toMatchObject({
      issueType: 'Story',
      storyPoints: 3,
      parentId: 'jira:EP-1',
      parentKey: 'EP-1',
      externalId: 'https://acme.atlassian.net/browse/ST-1',
      status: 'done',
    })
    expect(rows.find((r) => r.ident === 'BARE-1')).toMatchObject({
      title: null,
      status: null,
      externalId: null,
      issueType: null,
      storyPoints: null,
      parentKey: null,
    })
  })

  it('terminates on a parent cycle', async () => {
    const w = await world()
    await w.session('s:1', [5])
    await w.ticket('A-1', { parent: 'A-2' })
    await w.ticket('A-2', { parent: 'A-1' })
    await w.charge('s:1', 0, 'A-1')
    const rows = await list(w.org, 'ticket')
    expect(rows.map((r) => [r.ident, r.costUsd]).sort()).toEqual([
      ['A-1', 5],
      ['A-2', 5],
    ])
  })
})

// ---------------------------------------------------------------------------
// ticket-cost-slicing.test.ts, on the one axis this port has: a member's own
// sessions. Teams A and B are members A and B.
// ---------------------------------------------------------------------------

describe("a member's slice (ticket-cost-slicing)", () => {
  /** One ticket both paid into: $30 from A, $20 from B. */
  async function sharedTicket() {
    const w = await world()
    const ua = await w.user('a')
    const ub = await w.user('b')
    await w.session('s:a', [30], { user: ua })
    await w.session('s:b', [20], { user: ub })
    await w.ticket('AL-1')
    await w.charge('s:a', 0, 'AL-1')
    await w.charge('s:b', 0, 'AL-1')
    return { w, ua, ub }
  }

  it('reports each member their own spend on a shared ticket; the organization stays the total', async () => {
    const { w, ua, ub } = await sharedTicket()
    const g = await kpi(w.org, 'ticket')
    const a = await kpi(w.org, 'ticket', mine(ua))
    const b = await kpi(w.org, 'ticket', mine(ub))
    expect(g.costPerUnit).toBeCloseTo(50)
    expect(a.costPerUnit).toBeCloseTo(30)
    expect(b.costPerUnit).toBeCloseTo(20)
    expect([g.count, a.count, b.count]).toEqual([1, 1, 1])
  })

  it('slices the DENOMINATOR too: a ticket you paid nothing into is not your unit', async () => {
    const w = await world()
    const ua = await w.user('a')
    const ub = await w.user('b')
    await w.session('s:a', [30], { user: ua })
    await w.session('s:b', [20, 1], { user: ub })
    await w.ticket('AL-1')
    await w.ticket('AL-2')
    await w.charge('s:a', 0, 'AL-1')
    await w.charge('s:b', 0, 'AL-2')
    await w.sight('s:b', 'AL-1') // B's commits named AL-1; B spent nothing on it
    // B can SEE both tickets...
    expect((await list(w.org, 'ticket', mine(ub))).map((r) => r.ident).sort()).toEqual(['AL-1', 'AL-2'])
    // ...but only one is a unit B paid for.
    const b = await kpi(w.org, 'ticket', mine(ub))
    expect(b.count).toBe(1)
    expect(b.costPerUnit).toBeCloseTo(20)
    const g = await kpi(w.org, 'ticket')
    expect(g.count).toBe(2)
    expect(g.costPerUnit).toBeCloseTo(25)
  })

  it('is null, not zero, for a member who paid into nothing', async () => {
    const w = await world()
    const ua = await w.user('a')
    const ub = await w.user('b')
    await w.session('s:a', [30], { user: ua })
    await w.session('s:b', [20], { user: ub }) // spent, but charged to nothing
    await w.ticket('AL-1')
    await w.charge('s:a', 0, 'AL-1')
    await w.sight('s:b', 'AL-1')
    expect(await kpi(w.org, 'ticket', mine(ub))).toEqual({ count: 0, costPerUnit: null, estimated: false })
  })

  it('slices the share column, and leaves the cost and the session count whole', async () => {
    // Enterprise slices the cost column; here that is the share column, and
    // the cost column is the whole cost under every scope (docs/internal/metrics.md §3).
    const { w, ua, ub } = await sharedTicket()
    const one = async (scope: MetricScope) => {
      const rows = await list(w.org, 'ticket', scope)
      expect(rows).toHaveLength(1)
      return rows[0]!
    }
    expect(await one(ORG_SCOPE)).toMatchObject({ costUsd: 50, shareUsd: null, shareMeasured: false })
    expect(await one(mine(ua))).toMatchObject({ costUsd: 50, shareUsd: 30, shareMeasured: true })
    expect((await one(mine(ub))).shareUsd).toBeCloseTo(20)
    // Enterprise: the count is "how much work is on this ticket", not yours.
    expect((await one(mine(ua))).sessions).toBe(2)
  })

  it('lists only what your sessions link to or were charged to, with the epic above it', async () => {
    // cost-breakdown.test.ts's scoping case: the money narrows to the
    // member's sessions while the tree keeps its labels.
    const w = await world()
    const ua = await w.user('a')
    const ub = await w.user('b')
    await w.session('s:1', [10, 20, 30, 40, 7], { user: ua })
    await w.session('s:2', [50], { user: ub })
    await w.ticket('EP-1', { itype: 'Epic' })
    await w.ticket('ST-1', { parent: 'EP-1', itype: 'Story' })
    await w.ticket('ST-2', { parent: 'EP-1', itype: 'Story', status: 'open' })
    await w.ticket('SUB-1', { parent: 'ST-1', itype: 'Subtask' })
    await w.ticket('ST-9', { itype: 'Story' })
    await w.charge('s:1', 0, 'EP-1')
    await w.charge('s:1', 1, 'ST-1')
    await w.charge('s:1', 2, 'ST-2')
    await w.charge('s:1', 3, 'SUB-1')
    await w.charge('s:2', 0, 'ST-9')
    const all = await list(w.org, 'ticket')
    expect(all.map((r) => r.ident).sort()).toEqual(['EP-1', 'ST-1', 'ST-2', 'ST-9', 'SUB-1'])
    const a = await list(w.org, 'ticket', mine(ua))
    expect(a.map((r) => r.ident).sort()).toEqual(['EP-1', 'ST-1', 'ST-2', 'SUB-1'])
    expect(a.find((r) => r.ident === 'EP-1')!.shareUsd).toBeCloseTo(100)
    expect((await list(w.org, 'ticket', mine(ub))).map((r) => [r.ident, r.shareUsd])).toEqual([['ST-9', 50]])
  })

  it('lists an epic above a story only you worked, with only your money in it', async () => {
    // withSubtreeReach: nothing acts on an epic, so it is in reach through
    // its subtree; its own row moves no money.
    const w = await world()
    const ua = await w.user('a')
    const ub = await w.user('b')
    await w.session('s:a', [8], { user: ua })
    await w.session('s:b', [5], { user: ub })
    await w.ticket('EP-1', { itype: 'Epic' })
    await w.ticket('ST-1', { parent: 'EP-1' })
    await w.ticket('ST-2', { parent: 'EP-1' })
    await w.charge('s:a', 0, 'ST-1')
    await w.charge('s:b', 0, 'ST-2')
    const a = await list(w.org, 'ticket', mine(ua))
    expect(a.map((r) => [r.ident, r.shareUsd, r.costUsd]).sort()).toEqual([
      ['EP-1', 8, 13],
      ['ST-1', 8, 8],
    ])
    // The epic isn't one of A's units: A closed a story, not the epic.
    expect(await kpi(w.org, 'ticket', mine(ua))).toMatchObject({ count: 1, costPerUnit: 8 })
  })
})

describe("a member's slice of a PR", () => {
  // cross-user-cost.test.ts's shape: X built PR #1 ($30), Y reviewed it ($20).
  // Enterprise keeps a PR's full cost under every scope (it reaches a team by
  // its repo); here a member reaches a PR only through their own sessions, so
  // by enterprise's own rule -- cost is sliced by the spender exactly when
  // reach was granted by the spender -- a PR is sliced too (docs/internal/metrics.md §3).
  async function crossUser() {
    const w = await world()
    const x = await w.user('x')
    const y = await w.user('y')
    await w.session('s:x', [30], { user: x })
    await w.session('s:y', [20], { user: y })
    const pr = await w.pr(1)
    await w.link('s:x', pr, 'created')
    await w.link('s:y', pr, 'reviewed')
    await w.block('s:x', 0, pr)
    await w.block('s:y', 0, pr, 'reviewed')
    return { w, x, y, pr }
  }

  it("an owner sees the combined cost; each member their own sessions' share of it", async () => {
    const { w, x, y } = await crossUser()
    expect(await kpi(w.org, 'pr')).toMatchObject({ count: 1, costPerUnit: 50 })
    expect(await kpi(w.org, 'pr', mine(x))).toMatchObject({ count: 1, costPerUnit: 30 })
    expect(await kpi(w.org, 'pr', mine(y))).toMatchObject({ count: 1, costPerUnit: 20 })
    expect((await list(w.org, 'pr', mine(x)))[0]).toMatchObject({ costUsd: 50, shareUsd: 30, sessions: 2 })
  })

  it("leaves out a PR none of your sessions touched, and one you're linked to but paid nothing into is not your unit", async () => {
    const { w, x } = await crossUser()
    const z = await w.user('z')
    await w.session('s:z', [9], { user: z })
    const other = await w.pr(2)
    await w.link('s:z', other, 'created')
    await w.block('s:z', 0, other)
    expect((await list(w.org, 'pr', mine(x))).map((r) => r.id)).toEqual(['pr:o/r:1'])
    // A link with no block of X's: listed, unmeasured, and not X's unit.
    const linkedOnly = await w.pr(3)
    await w.link('s:x', linkedOnly, 'reviewed')
    const rows = await list(w.org, 'pr', mine(x))
    expect(rows.find((r) => r.id === linkedOnly)).toMatchObject({ costMeasured: false, shareMeasured: false })
    expect(await kpi(w.org, 'pr', mine(x))).toMatchObject({ count: 1, costPerUnit: 30 })
    // An owner counts it: a PR with a link needs no charged block.
    expect((await kpi(w.org, 'pr')).count).toBe(3)
  })
})

// ---------------------------------------------------------------------------
// Teams (docs/internal/metrics.md §3): the spender rule, on the team axis
// ---------------------------------------------------------------------------

describe("a team's slice", () => {
  /** X (team A) built PR #1 for $30 and Y (team B) reviewed it for $20; Z (no team) built PR #2 for $5. */
  async function teams() {
    const w = await world()
    const x = await w.user('x')
    const y = await w.user('y')
    const z = await w.user('z')
    const a = await createTeam(t.db, w.org, 'A')
    const b = await createTeam(t.db, w.org, 'B')
    await setMemberTeam(t.db, w.org, x, a)
    await setMemberTeam(t.db, w.org, y, b)
    await w.session('s:x', [30], { user: x })
    await w.session('s:y', [20], { user: y })
    await w.session('s:z', [5], { user: z })
    const pr1 = await w.pr(1)
    const pr2 = await w.pr(2)
    await w.link('s:x', pr1, 'created')
    await w.block('s:x', 0, pr1)
    await w.link('s:y', pr1, 'reviewed')
    await w.block('s:y', 0, pr1, 'reviewed')
    await w.link('s:z', pr2, 'created')
    await w.block('s:z', 0, pr2)
    return { w, a, b, x, pr1, pr2 }
  }

  it("counts a team's own spend on each PR it touched, a review included", async () => {
    const { w, a, b } = await teams()
    expect(await kpi(w.org, 'pr')).toMatchObject({ count: 2, costPerUnit: 27.5 })
    expect(await kpi(w.org, 'pr', team(a))).toMatchObject({ count: 1, costPerUnit: 30 })
    expect(await kpi(w.org, 'pr', team(b))).toMatchObject({ count: 1, costPerUnit: 20 })
    expect(await kpi(w.org, 'pr', team(NO_TEAM))).toMatchObject({ count: 1, costPerUnit: 5 })
  })

  it("lists what a team's sessions touched at its whole cost, with the team's share beside it", async () => {
    const { w, a, b, pr1, pr2 } = await teams()
    expect((await list(w.org, 'pr', team(a))).map((r) => [r.id, r.costUsd, r.shareUsd])).toEqual([[pr1, 50, 30]])
    expect((await list(w.org, 'pr', team(b))).map((r) => [r.id, r.costUsd, r.shareUsd])).toEqual([[pr1, 50, 20]])
    expect((await list(w.org, 'pr', team(NO_TEAM))).map((r) => [r.id, r.costUsd, r.shareUsd])).toEqual([[pr2, 5, 5]])
  })

  it('narrows a team to one of its people when asked', async () => {
    const { w, a, x } = await teams()
    expect(await kpi(w.org, 'pr', { team: a, userId: x })).toMatchObject({ count: 1, costPerUnit: 30 })
    const y = `${w.org}_u_y`
    expect(await kpi(w.org, 'pr', { team: a, userId: y })).toMatchObject({ count: 0, costPerUnit: null })
  })

  it('charges a session to the team its owner was on when it started, not the one they are on now', async () => {
    const { w, a, b, x, pr1 } = await teams()
    // X moves to B; X's next session builds PR #3.
    await setMemberTeam(t.db, w.org, x, b)
    await w.session('s:x2', [7], { user: x, ts: new Date(Date.now() + 60_000).toISOString() })
    const pr3 = await w.pr(3)
    await w.link('s:x2', pr3, 'created')
    await w.block('s:x2', 0, pr3)
    expect((await list(w.org, 'pr', team(a))).map((r) => r.id)).toEqual([pr1])
    expect((await list(w.org, 'pr', team(b))).map((r) => r.id).sort()).toEqual([pr1, pr3].sort())
    expect(await kpi(w.org, 'pr', team(a))).toMatchObject({ count: 1, costPerUnit: 30 })
  })
})

// ---------------------------------------------------------------------------
// Organizations
// ---------------------------------------------------------------------------

describe('another organization', () => {
  it('sees none of it, though it uses the same session, PR and ticket ids', async () => {
    const a = await world()
    const b = await world()
    for (const [w, cost] of [
      [a, 10],
      [b, 1000],
    ] as const) {
      await w.session('s', [cost, cost])
      const pr = await w.pr(1)
      await w.link('s', pr, 'created')
      await w.block('s', 0, pr)
      await w.ticket('AL-1')
      await w.charge('s', 1, 'AL-1')
    }
    expect((await list(a.org, 'pr')).map((r) => [r.id, r.costUsd, r.sessions])).toEqual([['pr:o/r:1', 10, 1]])
    expect((await list(a.org, 'ticket')).map((r) => [r.id, r.costUsd, r.sessions])).toEqual([['jira:AL-1', 10, 1]])
    expect(await kpi(a.org, 'pr')).toMatchObject({ count: 1, costPerUnit: 10 })
    expect(await kpi(a.org, 'ticket')).toMatchObject({ count: 1, costPerUnit: 10 })
    const empty = await world()
    expect(await list(empty.org, 'pr')).toEqual([])
    expect(await list(empty.org, 'ticket')).toEqual([])
    expect((await kpi(empty.org, 'pr')).count).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// artifact-drill-in.test.ts: "Sessions →"
// ---------------------------------------------------------------------------

describe('the drill-in (artifact-drill-in)', () => {
  // The tree: epic AL-1 -> story AL-10 -> subtask AL-100, keyed so that
  // 'AL-1' is a substring of both descendants.
  async function drillWorld() {
    const w = await world()
    for (const s of ['s1', 's2', 's3', 's4', 's5', 's6']) await w.session(s, [5])
    await w.ticket('AL-1')
    await w.ticket('AL-10', { parent: 'AL-1' })
    await w.ticket('AL-100', { parent: 'AL-10' })
    // AL-1: s1 named AND worked on it; s2 only named it.
    await w.sight('s1', 'AL-1')
    await w.charge('s1', 0, 'AL-1')
    await w.sight('s2', 'AL-1')
    await w.sight('s3', 'AL-10')
    await w.charge('s3', 0, 'AL-10')
    await w.sight('s4', 'AL-100')
    await w.charge('s4', 0, 'AL-100')
    return w
  }
  const ids = async (org: string, artifactId: string, artifactSubtree = false) =>
    (await listSessions(t.db, org, { artifactId, artifactSubtree })).map((r) => r.id).sort()

  it('matches ONE artifact by id, not every key containing it', async () => {
    const w = await drillWorld()
    expect(await ids(w.org, 'jira:AL-1')).toEqual(['s1'])
  })

  it('answers from BLOCKS, so a mere mention is not "worked on"', async () => {
    const w = await drillWorld()
    expect(await ids(w.org, 'jira:AL-1')).not.toContain('s2')
  })

  it('shows NOTHING for a ticket with only mentions', async () => {
    const w = await drillWorld()
    await w.ticket('AL-7')
    await w.sight('s5', 'AL-7')
    expect(await ids(w.org, 'jira:AL-7')).toEqual([])
  })

  it("reaches a blockless PARENT's sessions through its children", async () => {
    const w = await drillWorld()
    await w.ticket('AL-8')
    await t.db.run(`UPDATE artifacts SET parent_artifact_id = 'jira:AL-8' WHERE org_id = $1 AND id = 'jira:AL-10'`, [
      w.org,
    ])
    expect(await ids(w.org, 'jira:AL-8')).toEqual([])
    expect(await ids(w.org, 'jira:AL-8', true)).toEqual(['s3', 's4'])
  })

  it('covers the whole subtree when asked, recursively', async () => {
    const w = await drillWorld()
    expect(await ids(w.org, 'jira:AL-1', true)).toEqual(['s1', 's3', 's4'])
    expect(await ids(w.org, 'jira:AL-10', true)).toEqual(['s3', 's4'])
  })

  it('a PR drill-in lists the sessions with blocks charged to it, each at its whole cost', async () => {
    const w = await world()
    await w.session('builder', [3, 4])
    await w.session('reviewer', [1, 9])
    await w.session('named', [2])
    const pr = await w.pr(5)
    await w.link('builder', pr, 'created')
    await w.block('builder', 0, pr)
    await w.link('reviewer', pr, 'reviewed')
    await w.block('reviewer', 1, pr, 'reviewed')
    await w.link('named', pr, 'reviewed')
    const rows = await listSessions(t.db, w.org, { artifactId: pr })
    expect(rows.map((r) => [r.id, r.costUsd]).sort()).toEqual([
      ['builder', 7],
      ['reviewer', 10],
    ])
  })

  it("stays inside the viewer's own sessions and their organization", async () => {
    const w = await drillWorld()
    const me = await w.user('me')
    await w.session('mine', [5], { user: me })
    await w.charge('mine', 0, 'AL-10')
    expect(
      (await listSessions(t.db, w.org, { artifactId: 'jira:AL-1', artifactSubtree: true, ownerId: me })).map(
        (r) => r.id,
      ),
    ).toEqual(['mine'])
    const other = await world()
    expect(await ids(other.org, 'jira:AL-1', true)).toEqual([])
  })

  it('tells a viewer how many other sessions worked on it and what they spent on it, so the cost adds up', async () => {
    const w = await world()
    const x = await w.user('x')
    const y = await w.user('y')
    const z = await w.user('z')
    const lead = await w.user('lead')
    const a = await createTeam(t.db, w.org, 'A')
    await setMemberTeam(t.db, w.org, x, a)
    await setMemberTeam(t.db, w.org, y, a)
    await w.session('s:x', [3, 4], { user: x })
    await w.session('s:y', [5], { user: y })
    await w.session('s:z', [9], { user: z })
    const pr = await w.pr(5)
    for (const s of ['s:x', 's:y', 's:z']) {
      await w.link(s, pr, 'created')
      await w.block(s, 0, pr)
    }
    // X sees their own session: $3 of it; the others' $14 is the rest of the $17.
    expect(await artifactSessionsHidden(t.db, w.org, pr, false, { userId: x, teamId: null })).toEqual({
      sessions: 2,
      costUsd: 14,
    })
    const [row] = await list(w.org, 'pr', mine(x))
    expect(row).toMatchObject({ costUsd: 17, shareUsd: 3 })
    // A's lead sees A's two sessions; Z's is the one left.
    expect(await artifactSessionsHidden(t.db, w.org, pr, false, { userId: lead, teamId: a })).toEqual({
      sessions: 1,
      costUsd: 9,
    })
    // A replay isn't developer work, and Artifacts' cost leaves it out, so the rest of it does too.
    await t.db.run(`UPDATE sessions SET synthetic = 'replay' WHERE org_id = $1 AND session_id = 's:z'`, [w.org])
    expect(await artifactSessionsHidden(t.db, w.org, pr, false, { userId: x, teamId: null })).toEqual({
      sessions: 1,
      costUsd: 5,
    })
  })

  it('counts a hidden session once across a ticket subtree, and stays inside the organization', async () => {
    const w = await drillWorld()
    const me = await w.user('me')
    expect(await artifactSessionsHidden(t.db, w.org, 'jira:AL-1', true, { userId: me, teamId: null })).toEqual({
      sessions: 3,
      costUsd: 15,
    })
    const other = await world()
    const them = await other.user('them')
    expect(await artifactSessionsHidden(t.db, other.org, 'jira:AL-1', true, { userId: them, teamId: null })).toEqual({
      sessions: 0,
      costUsd: 0,
    })
  })

  it('returns nothing for an id that does not exist', async () => {
    const w = await drillWorld()
    expect(await ids(w.org, 'jira:AL-99999')).toEqual([])
    expect(await ids(w.org, 'jira:AL-99999', true)).toEqual([])
  })

  it('terminates on a parent cycle instead of hanging the query', async () => {
    const w = await drillWorld()
    await t.db.run(`UPDATE artifacts SET parent_artifact_id = 'jira:AL-100' WHERE org_id = $1 AND id = 'jira:AL-1'`, [
      w.org,
    ])
    expect(await ids(w.org, 'jira:AL-1', true)).toEqual(['s1', 's3', 's4'])
  })
})

// ---------------------------------------------------------------------------
// The drawer's chips
// ---------------------------------------------------------------------------

describe("a session's artifacts", () => {
  it('lists each once, by its strongest link, with the tickets its PRs name', async () => {
    const w = await world()
    await w.session('s', [1, 1])
    const pr = await w.pr(4, { title: 'Port the writer' })
    // Content match and the tool call both linked it; the create is stronger.
    await w.link('s', pr, 'edited', { producer: 'pr-attribution', source: 'derived', confidence: 0.6 })
    await w.link('s', pr, 'created')
    await w.block('s', 0, pr)
    await w.ticket('AL-5', { itype: 'Story', points: 2 })
    await w.ticket('AL-2', { itype: 'Epic' })
    await t.db.run(`UPDATE artifacts SET parent_artifact_id = 'jira:AL-2' WHERE org_id = $1 AND id = 'jira:AL-5'`, [
      w.org,
    ])
    await t.db.run(`INSERT INTO pr_ticket (org_id, pr_id, ticket_id, source) VALUES ($1, $2, 'jira:AL-5', 'title')`, [
      w.org,
      pr,
    ])
    await w.sight('s', 'AL-2')
    const foreign = await w.pr(6, { repo: 'someone/else', reachable: false })
    await w.link('s', foreign, 'created')

    const arts = await sessionArtifacts(t.db, w.org, 's')
    expect(arts.map((a) => a.id)).toEqual(['jira:AL-2', 'jira:AL-5', pr])
    expect(arts.find((a) => a.id === pr)).toMatchObject({
      kind: 'pr',
      repo: 'o/r',
      ident: '4',
      title: 'Port the writer',
      status: 'merged',
      externalId: 'https://github.com/o/r/pull/4',
      role: 'created',
      source: 'explicit',
    })
    expect(arts.find((a) => a.id === 'jira:AL-5')).toMatchObject({
      kind: 'ticket',
      ident: 'AL-5',
      role: 'contributed',
      issuetype: 'Story',
      storyPoints: 2,
      parentArtifactId: 'jira:AL-2',
    })
    expect(arts.find((a) => a.id === 'jira:AL-2')).toMatchObject({ role: 'contributed', source: 'derived' })
    // Another organization's session of the same id has none of them.
    expect(await sessionArtifacts(t.db, (await world()).org, 's')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// The Metrics tab's curves (docs/internal/metrics.md §4): ticket-cost-panels.test.ts's
// costCurves and ticketItypes cases, cost-curves-scope.test.ts on the team
// axis, dashboard-scope.test.ts's unconverted table, and this port's own.
// ---------------------------------------------------------------------------

const total = (rows: Array<Record<string, unknown>>, k: string) => rows.reduce((n, r) => n + Number(r[k] ?? 0), 0)

describe("burn's converted band (ticket-cost-panels)", () => {
  it('greens spend on a closed ticket and leaves an open one unconverted', async () => {
    const w = await world()
    await w.session('s:1', [10, 25])
    await w.ticket('DONE-1')
    await w.ticket('OPEN-1', { status: 'in_progress' })
    await w.charge('s:1', 0, 'DONE-1')
    await w.charge('s:1', 1, 'OPEN-1')
    const c = await costCurves(t.db, w.org, 'ticket', 'day')
    expect(total(c.burn, 'spend')).toBeCloseTo(35)
    expect(total(c.burn, 'attributedSpend')).toBeCloseTo(35)
    expect(total(c.burn, 'shippedSpend')).toBeCloseTo(10)
  })

  it('leaves wont_do spend unconverted (cancelled work never converted)', async () => {
    const w = await world()
    await w.session('s:1', [10, 6])
    await w.ticket('DONE-1')
    await w.ticket('DEAD-1', { status: 'wont_do', completedAt: JUN })
    await w.charge('s:1', 0, 'DONE-1')
    await w.charge('s:1', 1, 'DEAD-1')
    const c = await costCurves(t.db, w.org, 'ticket', 'day')
    expect(total(c.burn, 'spend')).toBeCloseTo(16)
    expect(total(c.burn, 'shippedSpend')).toBeCloseTo(10)
  })

  it('does NOT retro-green a block charged only to an open child of a closed epic', async () => {
    const w = await world()
    await w.session('s:1', [5, 40])
    await w.ticket('EP-1')
    await w.ticket('ST-OPEN', { parent: 'EP-1', status: 'in_progress' })
    await w.charge('s:1', 0, 'EP-1')
    await w.charge('s:1', 1, 'ST-OPEN')
    const c = await costCurves(t.db, w.org, 'ticket', 'day')
    expect(total(c.burn, 'spend')).toBeCloseTo(45)
    expect(total(c.burn, 'shippedSpend')).toBeCloseTo(5)
  })

  it('counts a block shared by two closed tickets once (spend is not double-greened)', async () => {
    const w = await world()
    await w.session('s:1', [12])
    await w.ticket('T-1')
    await w.ticket('T-2')
    await w.charge('s:1', 0, 'T-1')
    await w.charge('s:1', 0, 'T-2')
    const c = await costCurves(t.db, w.org, 'ticket', 'day')
    expect(total(c.burn, 'shippedSpend')).toBeCloseTo(12)
    expect(total(c.burn, 'spend')).toBeCloseTo(12)
  })

  it('keeps spend that reached no artifact of the kind in `spend` alone', async () => {
    // Ours: the note under the chart names this figure.
    const w = await world()
    await w.session('s:1', [10, 9])
    await w.ticket('DONE-1')
    await w.charge('s:1', 0, 'DONE-1')
    const c = await costCurves(t.db, w.org, 'ticket', 'day')
    expect([total(c.burn, 'spend'), total(c.burn, 'attributedSpend')]).toEqual([19, 10])
  })

  it('dates spend when it was spent, and the window bounds it', async () => {
    const w = await world()
    await w.session('s:jun', [10], { ts: JUN })
    await w.session('s:jul', [4], { ts: JUL })
    const c = await costCurves(t.db, w.org, 'pr', 'month', { from: '2026-06-15T00:00:00Z', to: '2026-07-15T00:00:00Z' })
    expect(c.burn.map((r) => [r.bucket, r.spend])).toEqual([['2026-07', 4]])
    // The axis spans the window, so a month with no spend still shows.
    expect(c.buckets).toEqual(['2026-06', '2026-07'])
  })
})

describe('throughput (ticket-cost-panels)', () => {
  it('counts every level of the tree, bucketed by completed_at', async () => {
    const w = await world()
    await w.ticket('EP-1', { completedAt: JUN })
    await w.ticket('ST-1', { parent: 'EP-1', completedAt: JUN })
    await w.ticket('ST-2', { parent: 'EP-1', completedAt: JUN })
    await w.ticket('ST-3', { parent: 'EP-1', completedAt: JUL })
    const c = await costCurves(t.db, w.org, 'ticket', 'month')
    expect(c.throughput.map((r) => [r.bucket, r.count])).toEqual([
      ['2026-06', 3],
      ['2026-07', 1],
    ])
  })

  it('omits wont_do and undated rows from the count', async () => {
    const w = await world()
    await w.ticket('OK-1')
    await w.ticket('OK-2')
    await w.ticket('DEAD-1', { status: 'wont_do', completedAt: JUN })
    await w.ticket('NODATE-1', { completedAt: null })
    expect(total((await costCurves(t.db, w.org, 'ticket', 'day')).throughput, 'count')).toBe(2)
  })

  it("the throughput count equals the KPI tile's denominator", async () => {
    const w = await world()
    await w.session('s:1', [4, 9])
    await w.ticket('EP-1')
    await w.ticket('EP-2')
    await w.ticket('ST-1', { parent: 'EP-1' })
    await w.ticket('OPEN-1', { status: 'in_progress' })
    await w.ticket('DEAD-1', { status: 'wont_do', completedAt: JUN })
    await w.charge('s:1', 0, 'EP-1')
    await w.charge('s:1', 1, 'ST-1')
    const c = await costCurves(t.db, w.org, 'ticket', 'day')
    const k = await kpi(w.org, 'ticket')
    expect(k.count).toBe(total(c.throughput, 'count'))
    expect(k.count).toBe(3)
  })

  it("counts PRs as the headline does: merged, a session's, in a repo the App reaches", async () => {
    const w = await world()
    await w.session('s:1', [3])
    const linked = await w.pr(1)
    await w.link('s:1', linked, 'created')
    await w.pr(2) // merged, no session
    const far = await w.pr(3, { repo: 'far/away', reachable: false })
    await w.link('s:1', far, 'created')
    const c = await costCurves(t.db, w.org, 'pr', 'day')
    expect(total(c.throughput, 'count')).toBe(1)
    expect((await kpi(w.org, 'pr')).count).toBe(1)
  })
})

describe('the throughput issuetype filter (ticket-cost-panels)', () => {
  async function typedTree() {
    const w = await world()
    await w.session('s:1', [10, 20])
    await w.ticket('EP-1', { itype: 'Epic' })
    await w.ticket('ST-1', { parent: 'EP-1', itype: 'Story' })
    await w.ticket('SUB-1', { parent: 'ST-1', itype: 'Subtask' })
    await w.ticket('SUB-2', { parent: 'ST-1', itype: 'Sub-task' })
    await w.ticket('SUB-3', { parent: 'ST-1', itype: 'subtask' })
    await w.charge('s:1', 0, 'ST-1')
    await w.charge('s:1', 1, 'SUB-1')
    return w
  }
  const curves = (org: string, itypes?: string[]) => costCurves(t.db, org, 'ticket', 'day', { itypes })

  it("folds the producers' spellings into one option, counted together", async () => {
    const w = await typedTree()
    expect((await ticketItypes(t.db, w.org)).map((o) => [o.key, o.label, o.count])).toEqual([
      ['subtask', 'Subtask', 3],
      ['epic', 'Epic', 1],
      ['story', 'Story', 1],
    ])
  })

  it('offers only types in the window, and only closed rows', async () => {
    const w = await world()
    await w.ticket('JUN-1', { itype: 'Story', completedAt: JUN })
    await w.ticket('JUL-1', { itype: 'Task', completedAt: JUL })
    await w.ticket('OPEN-1', { status: 'in_progress', itype: 'Bug' })
    await w.ticket('DEAD-1', { status: 'wont_do', completedAt: JUN, itype: 'Spike' })
    await w.ticket('NODATE-1', { completedAt: null, itype: 'Incident' })
    const june = await ticketItypes(t.db, w.org, { from: '2026-06-01T00:00:00Z', to: '2026-06-30T00:00:00Z' })
    expect(june.map((o) => o.key)).toEqual(['story'])
    expect((await ticketItypes(t.db, w.org)).map((o) => o.key).sort()).toEqual(['story', 'task'])
  })

  it('skips rows with no issuetype rather than offering a blank option', async () => {
    const w = await world()
    await w.ticket('T-1', { itype: 'Story' })
    await w.ticket('T-2')
    expect((await ticketItypes(t.db, w.org)).map((o) => o.key)).toEqual(['story'])
    expect(total((await curves(w.org)).throughput, 'count')).toBe(2)
  })

  it('narrows the throughput count to the selected types, and every type reproduces the curve', async () => {
    const w = await typedTree()
    const all = await curves(w.org)
    expect(total(all.throughput, 'count')).toBe(5)
    expect(total((await curves(w.org, ['subtask'])).throughput, 'count')).toBe(3)
    expect(total((await curves(w.org, ['epic', 'story'])).throughput, 'count')).toBe(2)
    const keys = (await ticketItypes(t.db, w.org)).map((o) => o.key)
    expect((await curves(w.org, keys)).throughput).toEqual(all.throughput)
  })

  it('an empty selection means zero, not "everything", and the money never moves', async () => {
    const w = await typedTree()
    const all = await curves(w.org)
    const none = await curves(w.org, [])
    expect(total(none.throughput, 'count')).toBe(0)
    expect(none.burn).toEqual(all.burn)
    expect((await curves(w.org, ['subtask'])).burn).toEqual(all.burn)
    expect(total(all.burn, 'shippedSpend')).toBeCloseTo(30)
  })

  it('ignores itypes on PRs', async () => {
    const w = await world()
    await w.session('s:1', [5])
    const pr = await w.pr(1)
    await w.link('s:1', pr, 'created')
    await w.block('s:1', 0, pr)
    const c = await costCurves(t.db, w.org, 'pr', 'day', { itypes: [] })
    expect(total(c.throughput, 'count')).toBe(1)
  })
})

describe('PR size (complexityWhere)', () => {
  it("narrows the headline, the curve's two bands and the throughput to PRs of the sizes asked for", async () => {
    const w = await world()
    await w.session('s:1', [6, 50, 9])
    const small = await w.pr(1, { complexity: 40 })
    const large = await w.pr(2, { complexity: 900 })
    const open = await w.pr(3, { complexity: 60, completedAt: null })
    for (const [i, pr] of [small, large, open].entries()) {
      await w.link('s:1', pr, 'created')
      await w.block('s:1', i, pr)
    }
    expect(await costPerArtifact(t.db, w.org, 'pr', { complexity: ['small'] })).toMatchObject({
      count: 1,
      costPerUnit: 6,
    })
    expect((await costPerArtifact(t.db, w.org, 'pr')).count).toBe(2)
    const c = await costCurves(t.db, w.org, 'pr', 'day', { complexity: ['small'] })
    expect([total(c.burn, 'spend'), total(c.burn, 'attributedSpend'), total(c.burn, 'shippedSpend')]).toEqual([
      65, 15, 6,
    ])
    expect(total(c.throughput, 'count')).toBe(1)
    // Tickets have no size, so the filter changes nothing for them.
    expect(await costPerArtifact(t.db, w.org, 'ticket', { complexity: ['small'] })).toEqual(
      await costPerArtifact(t.db, w.org, 'ticket'),
    )
  })
})

describe('the curves by team (cost-curves-scope, on the spender rule)', () => {
  async function twoTeams() {
    const w = await world()
    const x = await w.user('x')
    const y = await w.user('y')
    const z = await w.user('z')
    const a = await createTeam(t.db, w.org, 'A')
    const b = await createTeam(t.db, w.org, 'B')
    await setMemberTeam(t.db, w.org, x, a)
    await setMemberTeam(t.db, w.org, y, b)
    await w.session('s:x', [30, 4], { user: x })
    await w.session('s:y', [20], { user: y })
    await w.session('s:z', [5], { user: z })
    const pr = await w.pr(1)
    await w.link('s:x', pr, 'created')
    await w.block('s:x', 0, pr)
    await w.link('s:y', pr, 'reviewed')
    await w.block('s:y', 0, pr, 'reviewed')
    return { w, a, b }
  }

  it('the burn is additive: the organization is the teams plus No team', async () => {
    const { w, a, b } = await twoTeams()
    const of = async (scope: MetricScope) => costCurves(t.db, w.org, 'pr', 'day', { scope })
    const [g, ca, cb, cn] = await Promise.all([of(ORG_SCOPE), of(team(a)), of(team(b)), of(team(NO_TEAM))])
    for (const k of ['spend', 'attributedSpend', 'shippedSpend']) {
      expect(total(ca.burn, k) + total(cb.burn, k) + total(cn.burn, k)).toBeCloseTo(total(g.burn, k))
    }
    expect([total(ca.burn, 'spend'), total(ca.burn, 'shippedSpend')]).toEqual([34, 30])
    expect([total(cb.burn, 'spend'), total(cb.burn, 'shippedSpend')]).toEqual([20, 20])
    expect(total(cn.burn, 'spend')).toBe(5)
  })

  it('the throughput is not: a PR both teams touched counts under each, as the headline does', async () => {
    const { w, a, b } = await twoTeams()
    const count = async (scope: MetricScope) =>
      total((await costCurves(t.db, w.org, 'pr', 'day', { scope })).throughput, 'count')
    expect([await count(ORG_SCOPE), await count(team(a)), await count(team(b)), await count(team(NO_TEAM))]).toEqual([
      1, 1, 1, 0,
    ])
  })
})

describe('the unconverted table (dashboard-scope)', () => {
  /** $40 on a done ticket, $20 on one in flight, $7 on a won't-do one, $9 on nothing. */
  async function pale() {
    const w = await world()
    await w.session('s:done', [40])
    await w.session('s:open', [20])
    await w.session('s:dead', [7])
    await w.session('s:none', [9])
    await w.ticket('UX-1')
    await w.ticket('UX-2', { status: 'in_progress' })
    await w.ticket('UX-3', { status: 'wont_do', completedAt: JUN })
    await w.charge('s:done', 0, 'UX-1')
    await w.charge('s:open', 0, 'UX-2')
    await w.charge('s:dead', 0, 'UX-3')
    return w
  }

  it('rows are exactly the unshipped items, spend-desc, with the wont-do flag', async () => {
    const w = await pale()
    const { rows } = await unconvertedDetail(t.db, w.org, 'ticket')
    expect(rows.map((r) => r.ident)).toEqual(['UX-2', 'UX-3'])
    expect(rows[0]).toMatchObject({ spend: 20, sessions: 1, wontDo: false })
    expect(rows[1]).toMatchObject({ spend: 7, sessions: 1, wontDo: true })
    expect(rows[0]!.lastTs).toContain('2026-06-01')
  })

  it('caps the page with honest totals', async () => {
    const w = await pale()
    const body = await unconvertedDetail(t.db, w.org, 'ticket', { limit: 1 })
    expect(body.rows.map((r) => r.ident)).toEqual(['UX-2'])
    expect([body.totalRows, body.totalSpend]).toEqual([2, 27])
  })

  it("obeys the window, and the band it describes is the burn's pale one", async () => {
    const w = await pale()
    expect((await unconvertedDetail(t.db, w.org, 'ticket', { from: JUL })).rows).toEqual([])
    const c = await costCurves(t.db, w.org, 'ticket', 'day')
    expect(total(c.burn, 'attributedSpend') - total(c.burn, 'shippedSpend')).toBeCloseTo(27)
  })

  it("narrows to a team's own unconverted spend", async () => {
    const w = await world()
    const x = await w.user('x')
    const y = await w.user('y')
    const a = await createTeam(t.db, w.org, 'A')
    await setMemberTeam(t.db, w.org, x, a)
    await w.session('s:x', [8], { user: x })
    await w.session('s:y', [3], { user: y })
    const pr = await w.pr(1, { completedAt: null })
    for (const s of ['s:x', 's:y']) {
      await w.link(s, pr, 'created')
      await w.block(s, 0, pr)
    }
    expect((await unconvertedDetail(t.db, w.org, 'pr')).rows.map((r) => [r.id, r.spend, r.sessions])).toEqual([
      [pr, 11, 2],
    ])
    expect(
      (await unconvertedDetail(t.db, w.org, 'pr', { scope: team(a) })).rows.map((r) => [r.id, r.spend, r.sessions]),
    ).toEqual([[pr, 8, 1]])
  })
})

// ---------------------------------------------------------------------------
// Time to ship (docs/internal/metrics.md §5). Enterprise only mocks it, so these
// cases are this port's own.
// ---------------------------------------------------------------------------

/** `h` hours before JUN, when the fixtures' PRs merge and tickets close by default. */
const before = (h: number) => new Date(Date.parse(JUN) - h * 3_600_000).toISOString()
const hoursById = (rows: Array<{ id: string; hours: number }>) => Object.fromEntries(rows.map((r) => [r.id, r.hours]))

describe('time to ship', () => {
  it('runs from the first spend that reached a PR to its merge, whoever spent it', async () => {
    const w = await world()
    await w.session('s:build', [4], { ts: before(48) })
    await w.session('s:review', [2], { ts: before(6) })
    const pr = await w.pr(1)
    await w.link('s:build', pr, 'created')
    await w.block('s:build', 0, pr)
    await w.link('s:review', pr, 'reviewed')
    await w.block('s:review', 0, pr, 'reviewed')
    expect((await timeToShip(t.db, w.org, 'pr', 'day')).kpi.current).toEqual({ hours: 48, count: 1 })
  })

  it("falls back to a linked session's start only when nothing was charged to the item", async () => {
    const w = await world()
    await w.session('s:early', [1], { ts: before(100) })
    await w.session('s:build', [4], { ts: before(10) })
    await w.session('s:only', [3], { ts: before(30) })
    const charged = await w.pr(1)
    // An earlier session linked to it, its money charged elsewhere: the clock waits for the first spend.
    await w.link('s:early', charged, 'reviewed')
    await w.link('s:build', charged, 'created')
    await w.block('s:build', 0, charged)
    const linkedOnly = await w.pr(2)
    await w.link('s:only', linkedOnly, 'created')
    expect(hoursById((await shippedItems(t.db, w.org, 'pr')).rows)).toEqual({ [charged]: 10, [linkedOnly]: 30 })
  })

  it('starts a PR at its opening when that came before the first spend', async () => {
    const w = await world()
    await w.session('s:review', [2], { ts: before(6) })
    await w.session('s:build', [4], { ts: before(48) })
    const reviewed = await w.pr(1, { createdAt: before(30) })
    await w.link('s:review', reviewed, 'reviewed')
    await w.block('s:review', 0, reviewed, 'reviewed')
    const built = await w.pr(2, { createdAt: before(2) })
    await w.link('s:build', built, 'created')
    await w.block('s:build', 0, built)
    expect(hoursById((await shippedItems(t.db, w.org, 'pr')).rows)).toEqual({ [reviewed]: 30, [built]: 48 })
  })

  it('starts a ticket at its creation when that came before the first spend', async () => {
    const w = await world()
    await w.session('s:1', [4, 6], { ts: before(72) })
    await w.ticket('ST-1', { createdAt: before(200) })
    await w.ticket('ST-2', { createdAt: before(10) })
    await w.ticket('ST-3', { createdAt: null })
    await w.charge('s:1', 0, 'ST-1')
    await w.charge('s:1', 1, 'ST-2')
    await w.charge('s:1', 1, 'ST-3')
    expect(hoursById((await shippedItems(t.db, w.org, 'ticket')).rows)).toEqual({
      'jira:ST-1': 200,
      'jira:ST-2': 72,
      'jira:ST-3': 72,
    })
  })

  it('still leaves out an item opened long before it shipped when no session reached it until after', async () => {
    const w = await world()
    await w.session('s:late', [2, 1], { ts: before(-24) })
    const pr = await w.pr(1, { createdAt: before(100) })
    await w.link('s:late', pr, 'reviewed')
    await w.block('s:late', 0, pr, 'reviewed')
    await w.ticket('ST-1', { createdAt: before(100) })
    await w.charge('s:late', 1, 'ST-1')
    expect((await shippedItems(t.db, w.org, 'pr')).rows).toEqual([])
    expect((await shippedItems(t.db, w.org, 'ticket')).rows).toEqual([])
  })

  it('leaves out what shipped before any session worked on it, what no session touched, and unreachable repos', async () => {
    const w = await world()
    await w.session('s:late', [2], { ts: before(-24) })
    const late = await w.pr(1)
    await w.link('s:late', late, 'reviewed')
    await w.block('s:late', 0, late, 'reviewed')
    await w.pr(2)
    await w.session('s:ok', [1], { ts: before(5) })
    const ok = await w.pr(3)
    await w.link('s:ok', ok, 'created')
    await w.block('s:ok', 0, ok)
    const far = await w.pr(4, { repo: 'far/away', reachable: false })
    await w.link('s:ok', far, 'created')
    expect((await shippedItems(t.db, w.org, 'pr')).rows.map((r) => r.id)).toEqual([ok])
  })

  it('ignores synthetic sessions', async () => {
    const w = await world()
    await w.session('s:replay', [9], { ts: before(200) })
    await t.db.run(`UPDATE sessions SET synthetic = 'replay' WHERE org_id = $1 AND session_id = 's:replay'`, [w.org])
    await w.session('s:real', [1], { ts: before(20) })
    const pr = await w.pr(1)
    for (const s of ['s:replay', 's:real']) {
      await w.link(s, pr, 'created')
      await w.block(s, 0, pr)
    }
    expect((await timeToShip(t.db, w.org, 'pr', 'day')).kpi.current).toEqual({ hours: 20, count: 1 })
  })

  it('takes the median, and dates each PR by its merge', async () => {
    const w = await world()
    const jun2 = '2026-06-02T00:00:00Z'
    const cases: Array<[number, number, string]> = [
      [1, 10, JUN],
      [2, 20, JUN],
      [3, 60, JUN],
      [4, 4, jun2],
    ]
    for (const [n, h, merged] of cases) {
      await w.session(`s:${n}`, [1], { ts: new Date(Date.parse(merged) - h * 3_600_000).toISOString() })
      const pr = await w.pr(n, { completedAt: merged, createdAt: merged })
      await w.link(`s:${n}`, pr, 'created')
      await w.block(`s:${n}`, 0, pr)
    }
    const r = await timeToShip(t.db, w.org, 'pr', 'day')
    expect(r.kpi.current).toEqual({ hours: 15, count: 4 })
    expect(r.buckets).toEqual(['2026-06-01', '2026-06-02'])
    expect(r.points).toEqual([
      { bucket: '2026-06-01', count: 3, hours: 20 },
      { bucket: '2026-06-02', count: 1, hours: 4 },
    ])
  })

  it('splits the window from the span before it', async () => {
    const w = await world()
    const cases: Array<[number, number, string]> = [
      [1, 10, JUN],
      [2, 30, '2026-05-10T00:00:00Z'],
      [3, 5, '2026-04-01T00:00:00Z'],
    ]
    for (const [n, h, merged] of cases) {
      await w.session(`s:${n}`, [1], { ts: new Date(Date.parse(merged) - h * 3_600_000).toISOString() })
      const pr = await w.pr(n, { completedAt: merged, createdAt: merged })
      await w.link(`s:${n}`, pr, 'created')
      await w.block(`s:${n}`, 0, pr)
    }
    const span = { previousFrom: '2026-05-01T00:00:00Z', from: '2026-05-16T00:00:00Z', to: '2026-06-15T00:00:00Z' }
    const r = await timeToShip(t.db, w.org, 'pr', 'day', span)
    expect(r.kpi).toEqual({ current: { hours: 10, count: 1 }, previous: { hours: 30, count: 1 } })
    expect(r.points.reduce((n, p) => n + p.count, 0)).toBe(1)
    expect(r.buckets[0]).toBe('2026-05-16')
    expect(await timeToShipKpi(t.db, w.org, 'pr', span)).toEqual(r.kpi)
    expect((await timeToShipKpi(t.db, w.org, 'pr')).previous).toBeNull()
  })

  it('counts a ticket from the first spend its PRs carried to its close, and drops an epic nothing reached', async () => {
    const w = await world()
    await w.session('s:1', [4, 6], { ts: before(72) })
    await w.ticket('EP-1')
    await w.ticket('ST-1', { parent: 'EP-1' })
    await w.ticket('DEAD-1', { status: 'wont_do', completedAt: JUN })
    await w.ticket('OPEN-1', { status: 'in_progress' })
    await w.charge('s:1', 0, 'ST-1')
    await w.charge('s:1', 1, 'DEAD-1')
    await w.charge('s:1', 1, 'OPEN-1')
    expect(hoursById((await shippedItems(t.db, w.org, 'ticket')).rows)).toEqual({ 'jira:ST-1': 72 })
  })

  it('narrows tickets by Type, offering the types of what shipped, and breaks them down by it', async () => {
    const w = await world()
    await w.session('s:1', [1, 1], { ts: before(10) })
    await w.session('s:2', [1], { ts: before(40) })
    await w.ticket('ST-1', { itype: 'Story' })
    await w.ticket('BUG-1', { itype: 'Bug' })
    await w.ticket('BUG-2', { itype: 'bug' })
    await w.charge('s:1', 0, 'ST-1')
    await w.charge('s:1', 1, 'BUG-1')
    await w.charge('s:2', 0, 'BUG-2')
    const bugs = await timeToShip(t.db, w.org, 'ticket', 'day', { itypes: ['bug'] })
    expect(bugs.kpi.current).toEqual({ hours: 25, count: 2 })
    // The options stay every type that shipped, so the filter can be widened again.
    expect(bugs.itypeOptions.map((o) => [o.key, o.label, o.count])).toEqual([
      ['bug', 'Bug', 2],
      ['story', 'Story', 1],
    ])
    expect((await timeToShip(t.db, w.org, 'ticket', 'day', { itypes: [] })).kpi.current).toEqual({
      hours: null,
      count: 0,
    })
    const byType = await timeToShip(t.db, w.org, 'ticket', 'day', { by: 'type' })
    expect(byType.breakdown.map((g) => [g.key, g.label, g.hours, g.count])).toEqual([
      ['story', 'Story', 10, 1],
      ['bug', 'Bug', 25, 2],
    ])
    expect(byType.series.map((s) => s.key)).toEqual(['story', 'bug'])
  })

  it('breaks PRs down by repo and by size, fastest first, and filters them by size', async () => {
    const w = await world()
    const cases: Array<[number, string, number | undefined, number]> = [
      [1, 'o/r', 5, 10],
      [2, 'o/r', 50, 30],
      [3, 'x/y', 50, 2],
      [4, 'x/y', undefined, 6],
    ]
    for (const [n, repo, complexity, h] of cases) {
      await w.session(`s:${n}`, [1], { ts: before(h) })
      const pr = await w.pr(n, { repo, complexity })
      await w.link(`s:${n}`, pr, 'created')
      await w.block(`s:${n}`, 0, pr)
    }
    const byRepo = await timeToShip(t.db, w.org, 'pr', 'day', { by: 'repo' })
    expect(byRepo.breakdown.map((g) => [g.key, g.hours, g.count])).toEqual([
      ['x/y', 4, 2],
      ['o/r', 20, 2],
    ])
    expect(byRepo.series.map((s) => [s.key, s.points.reduce((n, p) => n + p.count, 0)])).toEqual([
      ['x/y', 2],
      ['o/r', 2],
    ])
    const bySize = await timeToShip(t.db, w.org, 'pr', 'day', { by: 'size' })
    expect(bySize.breakdown.map((g) => [g.key, g.hours, g.count])).toEqual([
      ['none', 6, 1],
      ['trivial', 10, 1],
      ['small', 16, 2],
    ])
    const small = await timeToShip(t.db, w.org, 'pr', 'day', { complexity: ['small'] })
    expect(small.kpi.current).toEqual({ hours: 16, count: 2 })
    expect((await timeToShip(t.db, w.org, 'pr', 'day')).breakdown).toEqual([])
  })

  it("lists what a team's sessions touched, each at its whole time to ship", async () => {
    const w = await world()
    const x = await w.user('x')
    const y = await w.user('y')
    const z = await w.user('z')
    const a = await createTeam(t.db, w.org, 'A')
    const b = await createTeam(t.db, w.org, 'B')
    await setMemberTeam(t.db, w.org, x, a)
    await setMemberTeam(t.db, w.org, y, b)
    await w.session('s:x', [30], { user: x, ts: before(50) })
    await w.session('s:y', [20], { user: y, ts: before(5) })
    await w.session('s:z', [5], { user: z, ts: before(8) })
    const pr1 = await w.pr(1)
    const pr2 = await w.pr(2)
    await w.link('s:x', pr1, 'created')
    await w.block('s:x', 0, pr1)
    await w.link('s:y', pr1, 'reviewed')
    await w.block('s:y', 0, pr1, 'reviewed')
    await w.link('s:z', pr2, 'created')
    await w.block('s:z', 0, pr2)
    const of = async (scope: MetricScope) => hoursById((await shippedItems(t.db, w.org, 'pr', { scope })).rows)
    expect(await of(team(b))).toEqual({ [pr1]: 50 })
    expect(await of(team(a))).toEqual({ [pr1]: 50 })
    expect(await of(team(NO_TEAM))).toEqual({ [pr2]: 8 })
    expect(await of(mine(y))).toEqual({ [pr1]: 50 })
    expect((await timeToShip(t.db, w.org, 'pr', 'day')).kpi.current.count).toBe(2)
  })

  it('lists the shipped items newest first, or slowest first, a page at a time', async () => {
    const w = await world()
    const cases: Array<[number, number, string]> = [
      [1, 10, JUN],
      [2, 5, '2026-06-02T00:00:00Z'],
      [3, 50, '2026-05-31T00:00:00Z'],
    ]
    const ids: string[] = []
    for (const [n, h, merged] of cases) {
      await w.session(`s:${n}`, [1], { ts: new Date(Date.parse(merged) - h * 3_600_000).toISOString() })
      const pr = await w.pr(n, { completedAt: merged, createdAt: merged, title: `PR ${n}` })
      await w.link(`s:${n}`, pr, 'created')
      await w.block(`s:${n}`, 0, pr)
      ids.push(pr)
    }
    const newest = await shippedItems(t.db, w.org, 'pr')
    expect(newest.rows.map((r) => r.id)).toEqual([ids[1], ids[0], ids[2]])
    expect(newest.rows[1]).toMatchObject({
      title: 'PR 1',
      repo: 'o/r',
      ident: '1',
      startedAt: before(10),
      completedAt: JUN.replace('Z', '.000Z'),
      hours: 10,
    })
    expect((await shippedItems(t.db, w.org, 'pr', { sort: 'time' })).rows.map((r) => r.id)).toEqual([
      ids[2],
      ids[0],
      ids[1],
    ])
    const page = await shippedItems(t.db, w.org, 'pr', { limit: 2 })
    expect([page.rows.length, page.totalRows]).toEqual([2, 3])
  })
})

describe('AL-330: active windowing, synthetic session exclusion, linkedSessions, and deduplicated totals', () => {
  it('excludes synthetic sessions from link counts, linkedSessions, and artifact visibility', async () => {
    const w = await world()
    await w.session('s:real', [4])
    await w.session('s:syn', [10], { synthetic: 'replay' })
    const pr1 = await w.pr(1)
    const prSynOnly = await w.pr(2)
    await w.link('s:real', pr1, 'created')
    await w.block('s:real', 0, pr1)
    await w.link('s:syn', pr1, 'created')
    await w.block('s:syn', 0, pr1)
    await w.link('s:syn', prSynOnly, 'created')
    await w.block('s:syn', 0, prSynOnly)

    const rows = await artifactList(t.db, w.org, 'pr')
    expect(rows.map((r) => r.id)).toEqual([pr1])
    expect(rows[0]).toMatchObject({ sessions: 1, linkedSessions: 1, costUsd: 4 })
  })

  it('tracks subtree linkedSessions alongside charged sessions on tickets', async () => {
    const w = await world()
    await w.session('s:1', [5])
    await w.session('s:2', [3])
    await w.ticket('EP-1', { itype: 'Epic' })
    await w.ticket('ST-1', { parent: 'EP-1', itype: 'Story' })
    await w.ticket('NAMED-1', { parent: 'EP-1', itype: 'Task' })
    await w.charge('s:1', 0, 'ST-1')
    await w.sight('s:2', 'NAMED-1')

    const rows = await artifactList(t.db, w.org, 'ticket')
    expect(rows.find((r) => r.ident === 'NAMED-1')).toMatchObject({
      costMeasured: false,
      sessions: 0,
      linkedSessions: 1,
    })
    expect(rows.find((r) => r.ident === 'EP-1')).toMatchObject({
      costMeasured: true,
      sessions: 1,
      linkedSessions: 2,
    })
  })

  it('includes active open items, keeps open parent epics, drops stale open items, and deduplicates totals', async () => {
    const w = await world()
    const ua = await w.user('a')
    const ub = await w.user('b')
    await w.session('s:apr', [8], { user: ua, ts: '2026-04-02T00:00:00Z' })
    await w.session('s:jun_a', [10, 6], { user: ua, ts: '2026-06-10T00:00:00Z' })
    await w.session('s:jun_b', [12, 5], { user: ub, ts: '2026-06-12T00:00:00Z' })

    const prMerged = await w.pr(1, { createdAt: '2026-05-20T00:00:00Z', completedAt: '2026-06-05T00:00:00Z' })
    const prOpenActive = await w.pr(2, { createdAt: '2026-05-01T00:00:00Z', completedAt: null })
    const prOpenStale = await w.pr(3, { createdAt: '2026-04-01T00:00:00Z', completedAt: null })

    await w.link('s:jun_a', prMerged, 'created')
    await w.block('s:jun_a', 0, prMerged)
    await w.link('s:jun_a', prOpenActive, 'created')
    await w.block('s:jun_a', 1, prOpenActive)
    await w.link('s:apr', prOpenStale, 'created')
    await w.block('s:apr', 0, prOpenStale)

    const prRes = await artifactListWithTotals(t.db, w.org, 'pr', {
      from: '2026-06-01T00:00:00Z',
      to: '2026-06-30T00:00:00Z',
      includeActive: true,
    })
    expect(prRes.artifacts.map((r) => r.id).sort()).toEqual([prMerged, prOpenActive].sort())
    expect(prRes.totals).toEqual({ costUsd: 16, shareUsd: null })

    await w.ticket('EP-OPEN', {
      itype: 'Epic',
      status: 'open',
      createdAt: '2026-04-01T00:00:00Z',
      completedAt: null,
    })
    await w.ticket('ST-DONE', {
      parent: 'EP-OPEN',
      itype: 'Story',
      status: 'done',
      createdAt: '2026-05-25T00:00:00Z',
      completedAt: '2026-06-08T00:00:00Z',
    })
    await w.ticket('ST-WIP', {
      parent: 'EP-OPEN',
      itype: 'Story',
      status: 'in_progress',
      createdAt: '2026-05-15T00:00:00Z',
      completedAt: null,
    })
    await w.ticket('ST-STALE', {
      itype: 'Story',
      status: 'open',
      createdAt: '2026-04-01T00:00:00Z',
      completedAt: null,
    })
    await w.charge('s:jun_b', 0, 'ST-DONE')
    await w.charge('s:jun_b', 1, 'ST-WIP')
    await w.sight('s:apr', 'ST-STALE')

    const tixRes = await artifactListWithTotals(t.db, w.org, 'ticket', {
      from: '2026-06-01T00:00:00Z',
      to: '2026-06-30T00:00:00Z',
      includeActive: true,
      scope: mine(ub),
    })
    expect(tixRes.artifacts.map((r) => r.ident).sort()).toEqual(['EP-OPEN', 'ST-DONE', 'ST-WIP'])
    // Totals must NOT double-count EP-OPEN ($17) + ST-DONE ($12) + ST-WIP ($5).
    expect(tixRes.totals).toEqual({ costUsd: 17, shareUsd: 17 })
  })
})
