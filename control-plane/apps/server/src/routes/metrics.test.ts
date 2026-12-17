/**
 * The Metrics tab's cost per shipped artifact (docs/internal/metrics.md §4), through
 * its routes: the window and the period before it, whose numbers each viewer
 * gets, and the filters.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let lead: Session
let x: Session
let y: Session
let rival: Session
let teamA: string

const DAY = 86_400_000
/** A moment `days` ago. */
const ago = (days: number) => new Date(Date.now() - days * DAY)

async function key(id: string, who: Session) {
  await h.db.run(
    `INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash, created_at) VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [id, who.orgId, who.userId, `${id} key`, `tl_${id}`, `hash-${id}`],
  )
}

/** A session spending `cost` at `at`, in one block charged to `artifact` when there is one. */
async function spend(orgId: string, id: string, keyId: string, cost: number, at: Date, artifact?: string) {
  await h.db.run(
    `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at,
                           started_at, ended_at, cost_usd, cost_source, content_hash)
     VALUES ($1, $2, 'claude-code', $3, $4, $4, $4, $4, $5, 'gateway', 'h')`,
    [orgId, id, keyId, at, cost],
  )
  await h.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, $3)`, [orgId, id, gzipSync('{}')])
  await h.db.run(
    `INSERT INTO usage_facts (org_id, session_id, idx, request_id, ts, cost_usd) VALUES ($1, $2, 0, $3, $4, $5)`,
    [orgId, id, `${id}_r0`, at, cost],
  )
  await h.db.run(
    `INSERT INTO blocks (org_id, session_id, idx, start_seq, end_seq, boundary_kind) VALUES ($1, $2, 0, 0, 0, 'x')`,
    [orgId, id],
  )
  await h.db.run(`INSERT INTO block_usage (org_id, session_id, usage_idx, block_idx) VALUES ($1, $2, 0, 0)`, [
    orgId,
    id,
  ])
  if (!artifact) return
  await h.db.run(
    `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, producer)
     VALUES ($1, $2, $3, 'created', 'explicit', 'outcomes-git')`,
    [orgId, id, artifact],
  )
  await h.db.run(
    `INSERT INTO block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, producer)
     VALUES ($1, $2, 0, $3, 'contributed', 'explicit', 'outcomes-git')`,
    [orgId, id, artifact],
  )
}

/** A PR opened at its merge (or 60 days back while open), so its clock starts at its first spend. */
async function pr(orgId: string, number: number, mergedAt: Date | null, lines: number): Promise<string> {
  const id = `pr:o/r:${number}`
  await h.db.run(
    `INSERT INTO artifacts (org_id, id, kind, repo, ident, source, status, created_at, completed_at,
                            complexity, complexity_basis, producer)
     VALUES ($1, $2, 'pr', 'o/r', $3, 'github', $4, $5, $6, $7, 'churn', 'outcomes-git')`,
    [orgId, id, String(number), mergedAt ? 'merged' : 'open', mergedAt ?? ago(60), mergedAt, lines],
  )
  return id
}

const get = (who: Session, url: string) => as(h.app, who, { method: 'GET', url })

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@metrics.test', orgName: 'Metrics Co' })
  lead = await inviteAndAccept(h.app, owner, { email: 'lead@metrics.test', role: 'team-lead' })
  x = await inviteAndAccept(h.app, owner, { email: 'x@metrics.test', role: 'member' })
  y = await inviteAndAccept(h.app, owner, { email: 'y@metrics.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-metrics.test', orgName: 'Rival Metrics Co' })
  teamA = (
    (await as(h.app, owner, { method: 'POST', url: '/api/teams', payload: { name: 'A' } })).json() as {
      id: string
    }
  ).id
  for (const who of [lead, x]) {
    await as(h.app, owner, { method: 'POST', url: '/api/members/team', payload: { userId: who.userId, teamId: teamA } })
  }
  await key('k_x', x)
  await key('k_y', y)
  await key('k_r', rival)
  await h.db.run(`INSERT INTO github_repos (org_id, repo_owner, repo_name) VALUES ($1, 'o', 'r'), ($2, 'o', 'r')`, [
    owner.orgId,
    rival.orgId,
  ])
  // This week: X's $30 PR (40 lines) and Y's $10 PR (900 lines) merge; Y spends $5 on an open PR.
  // The week before: X's $50 PR (40 lines) merged.
  const p1 = await pr(owner.orgId, 1, ago(2), 40)
  const p2 = await pr(owner.orgId, 2, ago(3), 900)
  const p3 = await pr(owner.orgId, 3, null, 60)
  const p4 = await pr(owner.orgId, 4, ago(10), 40)
  await spend(owner.orgId, 's1', 'k_x', 30, ago(4), p1)
  await spend(owner.orgId, 's2', 'k_y', 10, ago(4), p2)
  await spend(owner.orgId, 's3', 'k_y', 5, ago(1), p3)
  await spend(owner.orgId, 's4', 'k_x', 50, ago(11), p4)
  // Another organization's PR, with the same id.
  await spend(rival.orgId, 'r1', 'k_r', 1000, ago(2), await pr(rival.orgId, 1, ago(2), 40))
}, 120_000)

afterAll(async () => {
  await h?.close()
})

type Body = {
  kpi: {
    current: { count: number; costPerUnit: number | null }
    previous: { count: number; costPerUnit: number | null } | null
  }
  burn: Array<{ spend: number; attributedSpend: number; shippedSpend: number }>
  throughput: Array<{ count: number; spend: number }>
  bucket: string
  scope: { team: string | null; userId: string | null }
}
const sum = (rows: Array<Record<string, number>>, k: string) => rows.reduce((n, r) => n + (r[k] ?? 0), 0)

describe('cost per shipped artifact', () => {
  it('the window and the period before it, with spend split into converted and not', async () => {
    const res = await get(owner, '/api/metrics/cost-artifact?kind=pr&days=7')
    expect(res.statusCode).toBe(200)
    const b = res.json() as Body
    expect(b.kpi.current).toMatchObject({ count: 2, costPerUnit: 20 })
    expect(b.kpi.previous).toMatchObject({ count: 1, costPerUnit: 50 })
    expect([sum(b.burn, 'spend'), sum(b.burn, 'attributedSpend'), sum(b.burn, 'shippedSpend')]).toEqual([45, 45, 40])
    expect(sum(b.throughput, 'count')).toBe(2)
    // A week is bucketed by day, as enterprise's window rule says.
    expect(b.bucket).toBe('day')
  })

  it('All has no period before it', async () => {
    const b = (await get(owner, '/api/metrics/cost-artifact?kind=pr&days=all')).json() as Body
    expect(b.kpi.current).toMatchObject({ count: 3 })
    expect(b.kpi.previous).toBeNull()
    expect(b.bucket).toBe('month')
  })

  it('the size filter narrows the headline to PRs of those sizes', async () => {
    const b = (await get(owner, '/api/metrics/cost-artifact?kind=pr&days=7&complexity=small')).json() as Body
    expect(b.kpi.current).toMatchObject({ count: 1, costPerUnit: 30 })
  })

  it("a member gets their own numbers; a team lead their team's, whatever they ask for", async () => {
    const asY = (await get(y, `/api/metrics/cost-artifact?kind=pr&days=7&team=${teamA}`)).json() as Body
    expect(asY.scope).toEqual({ team: null, userId: y.userId })
    expect(asY.kpi.current).toMatchObject({ count: 1, costPerUnit: 10 })
    expect(sum(asY.burn, 'spend')).toBe(15)
    const asLead = (await get(lead, '/api/metrics/cost-artifact?kind=pr&days=7&team=none')).json() as Body
    expect(asLead.scope).toEqual({ team: teamA, userId: null })
    expect(asLead.kpi.current).toMatchObject({ count: 1, costPerUnit: 30 })
  })

  it('an owner picks a team, or No team', async () => {
    const a = (await get(owner, `/api/metrics/cost-artifact?kind=pr&days=7&team=${teamA}`)).json() as Body
    expect(a.kpi.current).toMatchObject({ count: 1, costPerUnit: 30 })
    const none = (await get(owner, '/api/metrics/cost-artifact?kind=pr&days=7&team=none')).json() as Body
    expect(none.kpi.current).toMatchObject({ count: 1, costPerUnit: 10 })
  })

  it('another organization sees only its own', async () => {
    const b = (await get(rival, '/api/metrics/cost-artifact?kind=pr&days=7')).json() as Body
    expect(b.kpi.current).toMatchObject({ count: 1, costPerUnit: 1000 })
  })

  it('refuses a window or a kind it does not know', async () => {
    expect((await get(owner, '/api/metrics/cost-artifact?kind=pr&days=8')).statusCode).toBe(400)
    expect((await get(owner, '/api/metrics/cost-artifact?kind=feature&days=7')).statusCode).toBe(400)
  })

  it('lists the unconverted spend by artifact, capped with honest totals', async () => {
    const res = await get(owner, '/api/metrics/cost-artifact/unconverted?kind=pr&days=7&limit=5')
    expect(res.statusCode).toBe(200)
    const b = res.json() as { rows: Array<{ id: string; spend: number }>; totalRows: number; totalSpend: number }
    expect(b.rows.map((r) => [r.id, r.spend])).toEqual([['pr:o/r:3', 5]])
    expect([b.totalRows, b.totalSpend]).toEqual([1, 5])
    const asX = (await get(x, '/api/metrics/cost-artifact/unconverted?kind=pr&days=7')).json() as { rows: unknown[] }
    expect(asX.rows).toEqual([])
  })

  it('returns dual-kind tile KPIs, per-bucket cost, breakdown by size, and shipped/unmerged items by spend', async () => {
    const res = await get(owner, '/api/metrics/cost-artifact?kind=pr&days=7&by=size')
    expect(res.statusCode).toBe(200)
    const b = res.json() as Body & {
      tile: { pr: Body['kpi']; ticket: Body['kpi'] }
      breakdown: Array<{ key: string; count: number; spend: number; costPerUnit: number | null }>
    }
    expect(b.tile.pr.current).toMatchObject({ count: 2, costPerUnit: 20 })
    expect(b.tile.ticket.current).toMatchObject({ count: 0, costPerUnit: null })
    expect(b.throughput.reduce((n, r) => n + r.spend, 0)).toBe(40)
    expect(b.breakdown.map((g) => [g.key, g.costPerUnit])).toEqual([
      ['small', 30],
      ['large', 10],
    ])

    const shipped = (await get(owner, '/api/metrics/cost-artifact/items?kind=pr&days=7&status=shipped')).json() as {
      rows: Array<{ id: string; spend: number; sessions: number }>
      totalRows: number
    }
    expect(shipped.totalRows).toBe(2)
    expect(shipped.rows.map((r) => [r.id, r.spend])).toEqual([
      ['pr:o/r:1', 30],
      ['pr:o/r:2', 10],
    ])

    const unmerged = (await get(owner, '/api/metrics/cost-artifact/items?kind=pr&days=7&status=unmerged')).json() as {
      rows: Array<{ id: string; spend: number }>
      totalRows: number
    }
    expect(unmerged.rows.map((r) => [r.id, r.spend])).toEqual([['pr:o/r:3', 5]])
  })

  it('supports custom date ranges and rejects inverted bounds', async () => {
    const from = ago(5).toISOString()
    const to = new Date().toISOString()
    const res = await get(
      owner,
      `/api/metrics/cost-artifact?kind=pr&days=custom&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    )
    expect(res.statusCode).toBe(200)
    const b = res.json() as Body
    expect(b.kpi.current).toMatchObject({ count: 2, costPerUnit: 20 })
    const bad = await get(
      owner,
      `/api/metrics/cost-artifact?kind=pr&days=custom&from=${encodeURIComponent(to)}&to=${encodeURIComponent(from)}`,
    )
    expect(bad.statusCode).toBe(400)
  })
})

/** Hours to the nearest hour: the fixtures' moments are each `Date.now()`, a few milliseconds apart. */
const round = <T extends { hours: number | null }>(x: T): T => ({
  ...x,
  hours: x.hours == null ? null : Math.round(x.hours),
})
const roundKpi = (k: { current: { hours: number | null }; previous: { hours: number | null } | null }) => ({
  current: round(k.current),
  previous: k.previous ? round(k.previous) : null,
})

describe('the tiles of the metrics not open', () => {
  it("cost per artifact's headline alone", async () => {
    const res = await get(owner, '/api/metrics/cost-artifact/kpi?kind=pr&days=7')
    expect(res.statusCode).toBe(200)
    const b = res.json() as Body['kpi']
    expect(b.current).toMatchObject({ count: 2, costPerUnit: 20 })
    expect(b.previous).toMatchObject({ count: 1, costPerUnit: 50 })
  })

  it("time to ship's, for PRs and tickets both", async () => {
    const res = await get(owner, '/api/metrics/time-to-ship/kpi?days=7')
    expect(res.statusCode).toBe(200)
    const b = res.json() as Record<'pr' | 'ticket', ShipBody['kpi']>
    expect(roundKpi(b.pr)).toEqual({ current: { hours: 36, count: 2 }, previous: { hours: 24, count: 1 } })
    expect(roundKpi(b.ticket)).toEqual({ current: { hours: null, count: 0 }, previous: { hours: null, count: 0 } })
  })
})

type ShipBody = {
  kpi: { current: { hours: number | null; count: number }; previous: { hours: number | null; count: number } | null }
  other: { kind: string; current: { count: number } }
  points: Array<{ count: number }>
  breakdown: Array<{ key: string; hours: number | null; count: number }>
  bucket: string
  scope: { team: string | null; userId: string | null }
}

describe('time to ship', () => {
  it('the median from first spend to merge, the window before it, and the other kind for the tile', async () => {
    const res = await get(owner, '/api/metrics/time-to-ship?kind=pr&days=7')
    expect(res.statusCode).toBe(200)
    const b = res.json() as ShipBody
    // Merged 2 and 3 days ago, worked on from 4 days ago; the week before, one merged a day after its work.
    expect(roundKpi(b.kpi)).toEqual({ current: { hours: 36, count: 2 }, previous: { hours: 24, count: 1 } })
    expect(sum(b.points, 'count')).toBe(2)
    expect(b.bucket).toBe('day')
    expect(b.other).toMatchObject({ kind: 'ticket', current: { count: 0 } })
    expect(b.breakdown).toEqual([])
  })

  it('breaks down by repo or size, and filters by size', async () => {
    const byRepo = (await get(owner, '/api/metrics/time-to-ship?kind=pr&days=7&by=repo')).json() as ShipBody
    expect(byRepo.breakdown.map(round)).toEqual([{ key: 'o/r', label: 'o/r', hours: 36, count: 2 }])
    const small = (await get(owner, '/api/metrics/time-to-ship?kind=pr&days=7&complexity=small')).json() as ShipBody
    expect(round(small.kpi.current)).toEqual({ hours: 48, count: 1 })
  })

  it("a member gets their own numbers; a team lead their team's", async () => {
    const asY = (await get(y, `/api/metrics/time-to-ship?kind=pr&days=7&team=${teamA}`)).json() as ShipBody
    expect(asY.scope).toEqual({ team: null, userId: y.userId })
    expect(round(asY.kpi.current)).toEqual({ hours: 24, count: 1 })
    const asLead = (await get(lead, '/api/metrics/time-to-ship?kind=pr&days=7')).json() as ShipBody
    expect(asLead.scope).toEqual({ team: teamA, userId: null })
    expect(round(asLead.kpi.current)).toEqual({ hours: 48, count: 1 })
  })

  it('lists what shipped, slowest first when asked, a page at a time', async () => {
    const res = await get(owner, '/api/metrics/time-to-ship/shipped?kind=pr&days=7&sort=time&limit=1')
    expect(res.statusCode).toBe(200)
    const b = res.json() as { rows: Array<{ id: string; hours: number }>; totalRows: number }
    expect(b.rows.map((r) => [r.id, Math.round(r.hours)])).toEqual([['pr:o/r:1', 48]])
    expect(b.totalRows).toBe(2)
  })

  it('refuses a breakdown or an order it does not know', async () => {
    expect((await get(owner, '/api/metrics/time-to-ship?kind=pr&days=7&by=author')).statusCode).toBe(400)
    expect((await get(owner, '/api/metrics/time-to-ship/shipped?kind=pr&days=7&sort=cost')).statusCode).toBe(400)
  })

  it("another organization sees none of this one's, though its PR has the same id", async () => {
    // Its one PR merged the moment its session spent on it, so it has no time to ship either.
    const b = (await get(rival, '/api/metrics/time-to-ship?kind=pr&days=7')).json() as ShipBody
    expect(b.kpi.current).toEqual({ hours: null, count: 0 })
  })
})

describe('defect rate', () => {
  // X's PR #1 (merged 2 days ago) caused AL-1; Y's #2 (3 days ago) and X's #4 (10 days ago) are clean, and so is
  // #5 (4 days ago), which no session wrote. AL-2 found no fix PR.
  beforeAll(async () => {
    for (const [n, mergedDaysAgo, ai] of [
      [1, 2, 12],
      [2, 3, 12],
      [4, 10, 12],
      [5, 4, 0],
    ] as const) {
      await h.db.run(
        `INSERT INTO pull_requests (org_id, repo_owner, repo_name, number, artifact_id, state, merged_at)
         VALUES ($1, 'o', 'r', $2, $3, 'merged', $4)`,
        [owner.orgId, n, `pr:o/r:${n}`, ago(mergedDaysAgo)],
      )
      await h.db.run(
        `INSERT INTO pr_attributions (org_id, repo_owner, repo_name, number, version, added_total, added_ai)
         VALUES ($1, 'o', 'r', $2, 1, 20, $3)`,
        [owner.orgId, n, ai],
      )
    }
    const row = (key: string, linked: boolean) => ({
      key,
      status: linked ? 'linked' : 'unlinked',
      origin: linked ? 1 : null,
      originMergedAt: linked ? ago(2) : null,
      latent: linked ? 1 : null,
    })
    for (const d of [row('AL-1', true), row('AL-2', false)]) {
      await h.db.run(
        `INSERT INTO defects (org_id, ticket_key, ticket_title, ticket_created_at, ticket_closed_at, status,
                              origin_repo_owner, origin_repo_name, origin_number, origin_merged_at, origin_kind,
                              origin_source, ai_introduced, latent_days)
         VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          owner.orgId,
          d.key,
          `Bug ${d.key}`,
          ago(1),
          d.status,
          d.origin ? 'o' : null,
          d.origin ? 'r' : null,
          d.origin,
          d.originMergedAt,
          d.origin ? 'pr' : null,
          d.origin ? 'traced' : null,
          d.origin != null,
          d.latent,
        ],
      )
    }
  })

  type DefectBody = {
    kpi: { current: { num: number; denom: number; rate: number | null }; previous: { num: number; denom: number } }
    counts: { linked: number; unlinked: number }
    defects: Array<{ ticketKey: string }>
    artifacts: Array<{ number: number }>
    lookback: number | null
    scope: { team: string | null; userId: string | null }
  }

  it('the share of merged PRs that caused a bug within W, and the window before', async () => {
    const res = await get(owner, '/api/metrics/defect-rate?days=7')
    expect(res.statusCode).toBe(200)
    const b = res.json() as DefectBody
    expect(b.lookback).toBe(14)
    expect(b.kpi.current).toMatchObject({ num: 1, denom: 3 })
    expect(b.kpi.current.rate).toBeCloseTo(1 / 3)
    expect(b.kpi.previous).toMatchObject({ num: 0, denom: 1 })
    expect(b.counts).toMatchObject({ linked: 1, unlinked: 1 })
    expect(b.defects.map((d) => d.ticketKey).sort()).toEqual(['AL-1', 'AL-2'])
    expect(b.artifacts.map((a) => a.number)).toEqual([1])
  })

  it("a member gets their own PRs' rate; a team lead their team's", async () => {
    const asY = (await get(y, '/api/metrics/defect-rate?days=7')).json() as DefectBody
    expect(asY.scope).toEqual({ team: null, userId: y.userId })
    expect(asY.kpi.current).toMatchObject({ num: 0, denom: 1 })
    expect(asY.defects).toEqual([])
    const asLead = (await get(lead, '/api/metrics/defect-rate?days=7')).json() as DefectBody
    expect(asLead.kpi.current).toMatchObject({ num: 1, denom: 1 })
  })

  it('the headline alone, for the tile', async () => {
    const res = await get(owner, '/api/metrics/defect-rate/kpi?days=7&lookback=none')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ current: { num: 1, denom: 3 }, lookback: null })
  })

  it("one bug's chain, only where the viewer's scope reaches it, with session openability", async () => {
    await h.db.run(`UPDATE defects SET origin_session_id = 's1' WHERE org_id = $1 AND ticket_key = 'AL-1'`, [
      owner.orgId,
    ])
    const res = await get(owner, '/api/metrics/defects/al-1')
    expect(res.statusCode).toBe(200)
    expect(
      (res.json() as { defect: { ticketKey: string; originNumber: number; originSessionOpenable: boolean } }).defect,
    ).toMatchObject({
      ticketKey: 'AL-1',
      originNumber: 1,
      originSessionOpenable: true,
    })
    expect((await get(y, '/api/metrics/defects/AL-1')).statusCode).toBe(404)
    expect((await get(rival, '/api/metrics/defects/AL-1')).statusCode).toBe(404)
  })

  it('lists link-only sessions when artifact_linked=1 is passed', async () => {
    const linkedPr = await pr(owner.orgId, 99, ago(1), 15)
    await spend(owner.orgId, 's_link_only', 'k_x', 2, ago(1))
    await h.db.run(
      `INSERT INTO session_artifacts (org_id, session_id, artifact_id, role, source, producer)
       VALUES ($1, 's_link_only', $2, 'reviewed', 'explicit', 'outcomes-git')`,
      [owner.orgId, linkedPr],
    )
    const chargedOnly = (await get(owner, `/api/sessions?artifact_id=${encodeURIComponent(linkedPr)}`)).json() as {
      sessions: Array<{ id: string }>
    }
    expect(chargedOnly.sessions).toEqual([])
    const withLinked = (
      await get(owner, `/api/sessions?artifact_id=${encodeURIComponent(linkedPr)}&artifact_linked=1`)
    ).json() as { sessions: Array<{ id: string }> }
    expect(withLinked.sessions.map((s) => s.id)).toEqual(['s_link_only'])
  })

  it('refuses a lookback or a breakdown it does not know', async () => {
    expect((await get(owner, '/api/metrics/defect-rate?lookback=5')).statusCode).toBe(400)
    expect((await get(owner, '/api/metrics/defect-rate?by=team')).statusCode).toBe(400)
  })
})
