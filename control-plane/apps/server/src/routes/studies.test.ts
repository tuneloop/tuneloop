/**
 * Studies (docs/internal/studies.md): a rule's candidates expanded into routing drafts,
 * run over the sessions the rule touches.
 *
 * What is checked is the control plane's half: what the New study dialog is
 * offered, and that creating a study validates every config's draft through
 * the gateway before writing anything, then writes the drafts, the study and
 * its configs together. A config stands alone, its entries plus Everything
 * else; the base routing is a current-routing baseline's alone. A refusal at any point writes nothing. Reading lists
 * what the mining service has picked and run; cancelling stops what hasn't
 * started and retires the drafts. Owners and admins make and cancel, and only
 * the organization's own studies are seen.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { REPLAY_FACTOR, publishSnapshot } from '@tuneloop/cp-store'
import {
  as,
  createHarness,
  fakeBlobs,
  inviteAndAccept,
  signup,
  type FakeBlobs,
  type Harness,
  type Session,
} from './harness'

let h: Harness
let blobs: FakeBlobs
let owner: Session
let member: Session
let rival: Session
let unclassified: Session
let subscribed: Session

const OPUS = 'bedrock/claude-opus-5-5'
const SONNET = 'bedrock/claude-sonnet-5-5'
const HAIKU = 'bedrock/claude-haiku-4-5'

const credential = { kind: 'bedrock_bearer', token: { nonce: '00', ciphertext: '00', key_version: 1 } }

/** A published snapshot that routes and classifies. */
const COMPILED = {
  providers: [
    {
      id: 'bedrock',
      type: 'bedrock',
      region: 'us-east-1',
      credential,
      models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'],
    },
  ],
  signals: [
    {
      name: 'task_type',
      method: 'llm',
      values: [{ name: 'coding:plan' }, { name: 'coding:implement' }, { name: 'coding:explore' }],
    },
  ],
  classifier: { kind: 'anthropic', model: HAIKU, timeout_ms: 900 },
  routing: {
    model_id: 'tuneloop-auto',
    default: [OPUS],
    rules: [{ match: { task_type: ['coding:explore'] }, models: [HAIKU] }],
    rank_prices: { [OPUS]: 25, [HAIKU]: 5 },
    use_subscription_models_first: true,
  },
}

const PATCH = 'a'.repeat(64)
const TRANSCRIPT = 'b'.repeat(64)

const USAGE = { input: 1, output: 1, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }
/** A run's candidate session, as the worker keeps it rebuilt from capture. */
const DOC = {
  id: 'cand',
  sessionId: 'cand',
  source: 'claude-code',
  provider: 'tuneloop',
  models: [SONNET],
  tokens: USAGE,
  events: [
    {
      kind: 'user',
      isSidechain: false,
      text: 'do the thing',
      requestId: 'q1',
      blocks: [{ type: 'text', text: 'do the thing' }],
    },
    { kind: 'assistant', isSidechain: false, blocks: [{ type: 'text', text: 'Done.' }], usage: USAGE },
  ],
  toolCalls: [],
  subagents: [],
}

const PLAN = { task_type: ['coding:plan'] }
const EXPLORE = { task_type: ['coding:explore'] }
const REVIEW = { task_type: ['coding:review'] }
const IMPLEMENT = { task_type: ['coding:implement'] }

const SUB_OPUS = 'anthropic-subscription/claude-opus-5-5'
const SUB_SONNET = 'anthropic-subscription/claude-sonnet-5-5'
const SUB_HAIKU = 'anthropic-subscription/claude-haiku-5-5'

/**
 * Routing on subscription models alone. Their provider only passes each
 * caller's own login through, so it holds no credential, and the Mining key,
 * which has no login, can't be served its models.
 */
const SUBSCRIBED = {
  ...COMPILED,
  providers: [
    ...COMPILED.providers,
    {
      id: 'anthropic-subscription',
      type: 'anthropic-subscription',
      models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
    },
  ],
  signals: [{ name: 'task_type', method: 'llm', values: [{ name: 'coding:review' }, { name: 'coding:implement' }] }],
  routing: {
    ...COMPILED.routing,
    default: [SUB_OPUS],
    rules: [
      { match: REVIEW, models: [SUB_HAIKU] },
      { match: IMPLEMENT, models: [SUB_SONNET, SUB_OPUS] },
    ],
  },
}

async function connectGithub(orgId: string) {
  const seal = (plain: string) => JSON.stringify(h.configKey.seal(plain, orgId))
  await h.db.run(
    `INSERT INTO org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type,
                             private_key, client_secret, installation_id, installed_at, created_by)
     VALUES ($1, 123, 'tuneloop-acme', 'Iv23liFake', 'acme', 'Organization', $2, $3, 9001, now(), 'u_test')`,
    [orgId, seal('pem'), seal('client-secret')],
  )
}

async function setUp(who: Session, compiled: Record<string, unknown> = COMPILED, github = true) {
  await publishSnapshot(h.db, { orgId: who.orgId, compiled, publishedBy: who.userId, label: null })
  if (github) await connectGithub(who.orgId)
  const saved = await as(h.app, who, {
    method: 'PUT',
    url: '/api/sandbox',
    payload: { provider: 'kubernetes', miningModel: OPUS },
  })
  expect(saved.statusCode).toBe(200)
}

/** A rebuilt session, as `router sessions` leaves one. */
async function session(orgId: string, id: string, at: string, cost: number, source = 'claude-code') {
  await h.db.run(
    `INSERT INTO sessions (org_id, session_id, source, first_request_at, last_request_at, started_at, cost_usd,
                           first_prompt, repo)
     VALUES ($1, $2, $3, $4, $4, $4, $5, $6, 'acme/app')`,
    [orgId, id, source, at, cost, `do the thing in ${id}`],
  )
  await h.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, $3)`, [orgId, id, gzipSync('{}')])
}

/** `fn` while the session has a title, as the mining worker writes one. */
async function titled(orgId: string, id: string, title: string, fn: () => Promise<void>) {
  await h.db.run(`INSERT INTO session_titles (org_id, session_id, title, attempts) VALUES ($1, $2, $3, 1)`, [
    orgId,
    id,
    title,
  ])
  try {
    await fn()
  } finally {
    await h.db.run(`DELETE FROM session_titles WHERE org_id = $1 AND session_id = $2`, [orgId, id])
  }
}

const options = (who: Session, query = '') => as(h.app, who, { method: 'GET', url: `/api/studies/options${query}` })
const create = (who: Session, payload: Record<string, unknown>) =>
  as(h.app, who, { method: 'POST', url: '/api/studies', payload })
const read = (who: Session, id: string) => as(h.app, who, { method: 'GET', url: `/api/studies/${id}` })
const cancel = (who: Session, id: string) =>
  as(h.app, who, { method: 'POST', url: `/api/studies/${id}/cancel`, payload: {} })

const count = async (table: string, orgId: string) =>
  (await h.db.get<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]))!.n

const PLANNING = {
  label: 'planning on sonnet?',
  rule: { rules: [{ match: PLAN, candidates: [SONNET, HAIKU] }], default: [OPUS] },
  baseline: { routing: true },
  sessions: 5,
}

let validate: Harness['validator']['validate']

beforeAll(async () => {
  blobs = fakeBlobs({
    [PATCH]: 'diff --git a/a.py b/a.py\n-x = 1\n+x = 2\n',
    [TRANSCRIPT]: gzipSync(Buffer.from(JSON.stringify(DOC))),
  })
  h = await createHarness({ sandboxProviders: ['kubernetes'], blobs })
  validate = h.validator.validate
  owner = await signup(h.app, { email: 'owner@studies.test', orgName: 'Studies Co' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@studies.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-studies.test', orgName: 'Rival Studies Co' })
  unclassified = await signup(h.app, { email: 'owner@unclassified-studies.test', orgName: 'Unclassified Co' })
  subscribed = await signup(h.app, { email: 'owner@subscribed-studies.test', orgName: 'Subscribed Co' })
  await setUp(owner)
  await setUp(rival)
  const { classifier: _, ...noClassifier } = COMPILED
  await setUp(unclassified, noClassifier)
  await setUp(subscribed, SUBSCRIBED)
  await session(owner.orgId, 's-1', '2026-11-01T10:00:00Z', 1.5)
  await session(owner.orgId, 's-2', '2026-11-02T10:00:00Z', 2.5)
  // Not counted: a harness replay doesn't run, and a session from before the range.
  await session(owner.orgId, 's-3', '2026-11-02T11:00:00Z', 9, 'hermes')
  await session(owner.orgId, 's-0', '2026-10-01T10:00:00Z', 9)
}, 120_000)

afterAll(async () => {
  await h.close()
})

/** The fake validator as it starts: accepting, reachable, having seen nothing. */
function resetValidator() {
  h.validator.validate = validate
  h.validator.verdict = { ok: true, errors: [] }
  h.validator.unavailable = false
  h.validator.seen.length = 0
}

beforeEach(resetValidator)

describe('what a study can be made with', () => {
  it('offers the published signals, the models, the base routing, the defaults and the sessions in the range', async () => {
    const res = await options(owner, '?since=2026-10-15T00:00:00Z')
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.unready).toBeNull()
    expect(body.signals).toEqual([
      { name: 'task_type', method: 'llm', values: ['coding:plan', 'coding:implement', 'coding:explore'] },
    ])
    expect(body.models).toEqual([HAIKU, OPUS, SONNET])
    expect(body.base).toMatchObject({ default: [OPUS], rules: COMPILED.routing.rules })
    expect(body.defaults).toEqual({
      parallel: 4,
      support: { grader: OPUS, simulator: OPUS, environment: OPUS },
      rubrics: null, // until the mining service's replay loop has started
    })
    expect(body.sessions).toEqual({ pickable: 2, meanCostUsd: 2 })
    expect(body.limits).toEqual({ configs: 8, runs: 1000 })
  })

  it('says what is missing to route by signals, apart from what every study needs', async () => {
    const res = await options(unclassified)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ unready: null, unreadySignals: expect.stringMatching(/classifier/) })
    expect((await options(owner)).json().unreadySignals).toBeNull()
  })

  it('scopes pickable session counts to the viewer (all for admins, own for members)', async () => {
    const res = await options(member)
    expect(res.statusCode).toBe(200)
    // s-1 and s-2 have no key owned by `member`, so member sees 0 pickable until they own one.
    expect(res.json().sessions).toEqual({ pickable: 0, meanCostUsd: null })
  })

  it('needs its repos from a GitHub App or an import, either one', async () => {
    const importer = await signup(h.app, { email: 'owner@importer-studies.test', orgName: 'Importer Co' })
    await setUp(importer, COMPILED, false)
    expect((await options(importer)).json().unready).toMatch(/Sessions → Import transcripts.*GitHub App/)
    await h.db.run(
      `INSERT INTO repo_bundles (org_id, id, user_id, key_id, machine_id, repo, refs)
       VALUES ($1, 'rb_1', $2, 'k', 'ee55ee55ee55', 'acme/app', '{}')`,
      [importer.orgId, importer.userId],
    )
    expect((await options(importer)).json().unready).toBeNull()
  })
})

describe('creating a study', () => {
  it('validates the base and every config as a draft, then writes them, the study and its configs', async () => {
    const res = await create(owner, { ...PLANNING, since: '2026-10-15T00:00:00Z' })
    expect(res.statusCode).toBe(201)
    const { study } = res.json()
    expect(study).toMatchObject({
      label: 'planning on sonnet?',
      status: 'selecting',
      sessionsWanted: 5,
      since: '2026-10-15T00:00:00.000Z',
      until: null,
      baselineModel: null,
      settings: { parallel: 4, grader: OPUS, simulator: OPUS, environment: OPUS },
    })

    // The base (the published routing, copied) and one draft per candidate, each standing alone: none of the
    // base's rules, and Everything else's model with nothing behind it.
    expect(h.validator.seen).toHaveLength(3)
    const sent = h.validator.seen.map((d) => (d as Record<string, any>).routing)
    for (const routing of sent) {
      expect(routing.model_id).toMatch(/^tuneloop-auto-[0-9a-z]{8}$/)
      expect(routing.use_subscription_models_first).toBe(false)
    }
    expect(sent.map((r) => ({ default: r.default, rules: r.rules }))).toEqual([
      { default: [OPUS], rules: COMPILED.routing.rules },
      { default: [OPUS], rules: [{ match: PLAN, models: [SONNET] }] },
      { default: [OPUS], rules: [{ match: PLAN, models: [HAIKU] }] },
    ])

    expect(study.configs.map((c: any) => [c.role, c.label])).toEqual([
      ['baseline', 'Base routing'],
      ['candidate', `coding:plan: ${SONNET} · default: ${OPUS}`],
      ['candidate', `coding:plan: ${HAIKU} · default: ${OPUS}`],
    ])
    const drafts = await h.db.all<{ id: string; routing: any; label: string; retired_at: Date | null }>(
      `SELECT id, routing, label, retired_at FROM routing_drafts WHERE org_id = $1`,
      [owner.orgId],
    )
    expect(drafts).toHaveLength(3)
    const baseline = study.configs[0]
    expect(baseline.draftId).toBe(study.baseDraftId)
    expect(baseline.servedAs).toBe(drafts.find((d) => d.id === study.baseDraftId)!.routing.model_id)
    expect(study.configs[1].choice).toEqual({ rules: [SONNET], default: OPUS })
  })

  it('drops a combination that is the published routing when that is the baseline', async () => {
    const res = await create(owner, {
      ...PLANNING,
      rule: { rules: [{ match: EXPLORE, candidates: [HAIKU, SONNET] }], default: [OPUS] },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().study.configs.map((c: any) => c.label)).toEqual([
      'Base routing',
      `coding:explore: ${SONNET} · default: ${OPUS}`,
    ])
  })

  it('with a one-model baseline, writes no base routing: every config is a draft of its own', async () => {
    const before = await count('routing_drafts', owner.orgId)
    const res = await create(owner, {
      ...PLANNING,
      rule: { rules: [{ match: EXPLORE, candidates: [HAIKU, SONNET] }], default: [OPUS] },
      baseline: { model: OPUS },
    })
    expect(res.statusCode).toBe(201)
    const { study } = res.json()
    expect(study.baselineModel).toBe(OPUS)
    expect(study.baseDraftId).toBeNull()
    // The published routing's own combination too: it is only the base's lists, which this baseline doesn't run.
    expect(study.configs.map((c: any) => [c.role, c.label, c.model])).toEqual([
      ['baseline', OPUS, OPUS],
      ['candidate', `coding:explore: ${HAIKU} · default: ${OPUS}`, null],
      ['candidate', `coding:explore: ${SONNET} · default: ${OPUS}`, null],
    ])
    expect(h.validator.seen).toHaveLength(2)
    expect(await count('routing_drafts', owner.orgId)).toBe(before + 2)
    expect(new Set(study.configs.slice(1).map((c: any) => c.draftId)).size).toBe(2)
  })

  it('runs Everything else alone as its one model, with no draft and nothing behind it', async () => {
    const res = await create(owner, { ...PLANNING, rule: { rules: [], default: [SONNET] } })
    expect(res.statusCode).toBe(201)
    expect(h.validator.seen).toHaveLength(1) // the base routing's draft alone
    const config = res.json().study.configs[1]
    expect([config.label, config.model, config.draftId, config.servedAs]).toEqual([SONNET, SONNET, null, SONNET])
  })

  it('takes an entry for all signals as Everything else, with none of its own (AL-253)', async () => {
    const res = await create(owner, {
      ...PLANNING,
      rule: { rules: [{ match: {}, candidates: [SONNET] }], default: null },
    })
    expect(res.statusCode).toBe(201)
    expect(h.validator.seen).toHaveLength(1)
    expect(res.json().study.configs[1]).toMatchObject({ label: SONNET, model: SONNET, draftId: null })
  })

  it('lets a member create and manage a study over their own sessions, while refusing colleague sessions', async () => {
    await h.db.run(
      `INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash) VALUES ('k_mem', $1, $2, 'mem', 'tl_sk_mem000', 'h_mem')`,
      [owner.orgId, member.userId],
    )
    await h.db.run(
      `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at, started_at, cost_usd, first_prompt, repo)
       VALUES ($1, 's-mem', 'claude-code', 'k_mem', '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z', 1.5, 'member task', 'acme/app')`,
      [owner.orgId],
    )
    await h.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, 's-mem', $2)`, [
      owner.orgId,
      gzipSync('{}'),
    ])
    let createdStudyId: string | null = null
    await h.db.run(`UPDATE org_onboarding SET status = 'in_progress' WHERE org_id = $1`, [owner.orgId])
    try {
      // Colleague / unowned session 's-1' is not openable by member -> refused as no such session.
      const refused = await create(member, { ...PLANNING, sessions: 0, chosen: ['s-1'] })
      expect(refused.statusCode).toBe(400)
      expect(refused.json().error).toContain('s-1 (no such session)')

      // Non-admin cannot pass `force: true` or exceed the non-admin run limit.
      const forced = await create(member, { ...PLANNING, sessions: 1, force: true })
      expect(forced.statusCode).toBe(403)
      const overCap = await create(member, { ...PLANNING, sessions: 40 })
      expect(overCap.statusCode).toBe(400)
      expect(overCap.json().error).toMatch(/at most 100/)

      const created = await create(member, { ...PLANNING, sessions: 1, chosen: ['s-mem'] })
      expect(created.statusCode).toBe(201)
      const studyId = created.json().study.id as string
      createdStudyId = studyId

      // Member creating a study does not auto-complete org onboarding while an admin is in progress.
      const ob = await h.db.get<{ status: string }>(`SELECT status FROM org_onboarding WHERE org_id = $1`, [
        owner.orgId,
      ])
      expect(ob?.status).toBe('in_progress')

      const stored = await h.db.get<{ settings: Record<string, unknown> }>(
        `SELECT settings FROM studies WHERE org_id = $1 AND id = $2`,
        [owner.orgId, studyId],
      )
      expect(stored?.settings.scope).toEqual({ userId: member.userId, teamId: null })

      // Admin can hand-pick an org session onto the member's study, and `studyAddOptions` keeps `sessionsLeft` scoped to `study.scope`.
      const adminOpts = await as(h.app, owner, { method: 'GET', url: `/api/studies/${studyId}/options` })
      expect(adminOpts.statusCode).toBe(200)
      expect(adminOpts.json().sessionsLeft).toBe(0)
      const adminAdded = await as(h.app, owner, {
        method: 'POST',
        url: `/api/studies/${studyId}/sessions`,
        payload: { chosen: ['s-1'], sessions: 0 },
      })
      expect(adminAdded.statusCode).toBe(200)

      // Member attempting to re-add unopenable 's-1' gets '(no such session)' without leaking its title.
      await h.db.run(
        `INSERT INTO session_titles (org_id, session_id, title) VALUES ($1, 's-1', 'Secret executive roadmap')
         ON CONFLICT (org_id, session_id) DO UPDATE SET title = EXCLUDED.title`,
        [owner.orgId],
      )
      const memReadd = await as(h.app, member, {
        method: 'POST',
        url: `/api/studies/${studyId}/sessions`,
        payload: { chosen: ['s-1'], sessions: 0 },
      })
      expect(memReadd.statusCode).toBe(400)
      expect(memReadd.json().error).toContain('s-1 (no such session)')
      expect(memReadd.json().error).not.toContain('Secret executive roadmap')

      // Mark 's-1' kept with prepError, reference flags/empty, and run reason, and verify redaction for member.
      await h.db.run(`UPDATE study_sessions SET kept = true, labelled_at = now() WHERE org_id = $1 AND study_id = $2`, [
        owner.orgId,
        studyId,
      ])
      await h.db.run(
        `INSERT INTO session_prep (org_id, session_id, version, status, error, reference)
         VALUES ($1, 's-1', 99, 'failed', 'failed in /Users/alice/secret-repo/auth.ts', $2)`,
        [
          owner.orgId,
          JSON.stringify({
            patches: [],
            empty: 'nothing changed in /Users/alice/secret-repo',
            flags: [{ kind: 'still_wrong', why: 'secret-file.ts had edits' }],
          }),
        ],
      )
      const cfg0 = created.json().study.configs[0].id as string
      await h.db.run(
        `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness, status, error, stopped_reason)
         VALUES ($1, 'srun_priv_1', $2, 's-1', $3, 'claude-code', 'error', 'failed reading /Users/alice/secret', 'stopped on secret')`,
        [owner.orgId, studyId, cfg0],
      )
      const memView = (await read(member, studyId)).json().study
      const hiddenSess = memView.sessions.find((x: any) => x.sessionId === 's-1')
      expect(hiddenSess).toMatchObject({
        openable: false,
        title: null,
        firstPrompt: null,
        prepError: null,
        reference: {
          empty: null,
          flags: [{ kind: 'still_wrong', why: null }],
        },
      })
      expect(hiddenSess.runs[cfg0].reason).toBeNull()

      // Also verify an admin-created study's estimate is identical for admin and member (uses study.scope, not viewer's visibility).
      const adminStudy = (await create(owner, { ...PLANNING, sessions: 2, chosen: [] })).json().study
      const adminRead = (await read(owner, adminStudy.id)).json().study
      const memberRead = (await read(member, adminStudy.id)).json().study
      expect(memberRead.estimate).toEqual(adminRead.estimate)
      await cancel(owner, adminStudy.id)
      await h.db.run(`DELETE FROM study_configs WHERE org_id = $1 AND study_id = $2`, [owner.orgId, adminStudy.id])
      await h.db.run(`DELETE FROM studies WHERE org_id = $1 AND id = $2`, [owner.orgId, adminStudy.id])

      expect((await cancel(member, studyId)).statusCode).toBe(200)
    } finally {
      await h.db.run(`DELETE FROM session_titles WHERE org_id = $1 AND session_id = 's-1'`, [owner.orgId])
      await h.db.run(`DELETE FROM session_prep WHERE org_id = $1 AND session_id = 's-1' AND version = 99`, [
        owner.orgId,
      ])
      await h.db.run(
        `DELETE FROM study_runs WHERE org_id = $1 AND study_id IN (SELECT id FROM studies WHERE org_id = $1 AND created_by = $2)`,
        [owner.orgId, member.userId],
      )
      await h.db.run(
        `DELETE FROM study_sessions WHERE org_id = $1 AND study_id IN (SELECT id FROM studies WHERE org_id = $1 AND created_by = $2)`,
        [owner.orgId, member.userId],
      )
      await h.db.run(
        `DELETE FROM study_configs WHERE org_id = $1 AND study_id IN (SELECT id FROM studies WHERE org_id = $1 AND created_by = $2)`,
        [owner.orgId, member.userId],
      )
      await h.db.run(`DELETE FROM studies WHERE org_id = $1 AND created_by = $2`, [owner.orgId, member.userId])
      if (createdStudyId) {
        await h.db.run(`DELETE FROM study_runs WHERE org_id = $1 AND study_id = $2`, [owner.orgId, createdStudyId])
        await h.db.run(`DELETE FROM study_sessions WHERE org_id = $1 AND study_id = $2`, [owner.orgId, createdStudyId])
        await h.db.run(`DELETE FROM study_configs WHERE org_id = $1 AND study_id = $2`, [owner.orgId, createdStudyId])
        await h.db.run(`DELETE FROM studies WHERE org_id = $1 AND id = $2`, [owner.orgId, createdStudyId])
      }
      await h.db.run(`DELETE FROM routing_drafts WHERE org_id = $1 AND created_by = $2`, [owner.orgId, member.userId])
      await h.db.run(`DELETE FROM session_blobs WHERE org_id = $1 AND session_id = 's-mem'`, [owner.orgId])
      await h.db.run(`DELETE FROM sessions WHERE org_id = $1 AND session_id = 's-mem'`, [owner.orgId])
      await h.db.run(`DELETE FROM api_keys WHERE org_id = $1 AND id = 'k_mem'`, [owner.orgId])
    }
  })

  it.each([
    [
      'a value the signal does not have',
      { rule: { rules: [{ match: { task_type: ['nope'] }, candidates: [SONNET] }] } },
    ],
    ['a model the organization does not serve', { rule: { rules: [{ match: PLAN, candidates: ['acme/x'] }] } }],
    ['no Everything else', { rule: { rules: [{ match: PLAN, candidates: [SONNET] }], default: null } }],
    ['a base routing with a one-model baseline', { baseline: { model: OPUS }, base: { default: [OPUS], rules: [] } }],
    ['a support model it does not serve', { settings: { grader: 'acme/x' } }],
    ['a baseline model it does not serve', { baseline: { model: 'acme/x' } }],
    [
      'more than 8 configs',
      {
        rule: {
          rules: [
            { match: PLAN, candidates: [OPUS, SONNET, HAIKU] },
            { match: { task_type: ['coding:implement'] }, candidates: [OPUS, SONNET, HAIKU] },
          ],
          default: [OPUS],
        },
      },
    ],
    ['more than 1,000 runs', { sessions: 400 }],
  ])('refuses %s with a 400, and writes nothing', async (_, change) => {
    const before = [await count('studies', owner.orgId), await count('routing_drafts', owner.orgId)]
    const res = await create(owner, { ...PLANNING, ...change })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toEqual(expect.any(String))
    expect([await count('studies', owner.orgId), await count('routing_drafts', owner.orgId)]).toEqual(before)
    expect(h.validator.seen).toHaveLength(0)
  })

  it('refuses an organization that cannot run one with a 409, and writes nothing', async () => {
    const res = await create(unclassified, PLANNING)
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toMatch(/classifier/)
    expect(await count('routing_drafts', unclassified.orgId)).toBe(0)
  })

  it('writes no draft at all when the validator refuses one config, and names it', async () => {
    const before = [await count('studies', owner.orgId), await count('routing_drafts', owner.orgId)]
    h.validator.validate = async (compiled) => {
      h.validator.seen.push(compiled)
      const routing = (compiled as Record<string, any>).routing
      const planOnHaiku = routing.rules.some(
        (r: any) => r.match.task_type?.includes('coding:plan') && r.models.includes(HAIKU),
      )
      if (planOnHaiku) {
        return { ok: false, errors: [{ kind: 'AmbiguousRules', message: 'rules 0 and 1 overlap' }] }
      }
      return { ok: true, errors: [], compiled: compiled as Record<string, unknown> }
    }
    const res = await create(owner, PLANNING)
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({
      error: expect.stringContaining(`coding:plan: ${HAIKU}`),
      errors: [{ kind: 'AmbiguousRules' }],
    })
    expect([await count('studies', owner.orgId), await count('routing_drafts', owner.orgId)]).toEqual(before)
  })

  it('is a 503 when the validator cannot be reached, and writes nothing', async () => {
    const before = await count('routing_drafts', owner.orgId)
    h.validator.unavailable = true
    expect((await create(owner, PLANNING)).statusCode).toBe(503)
    expect(await count('routing_drafts', owner.orgId)).toBe(before)
  })
})

describe('a study\'s grading and judging (docs/internal/studies.md, "Grading")', () => {
  const criterion = (name: string, weight: number) => ({
    name,
    weight,
    question: `Is it ${name}?`,
    na: null,
    items: null,
    labels: ['good', 'fair', 'bad'].map((label) => ({ label, meaning: `it is ${label}` })),
  })
  /** The mining service's, cut down, as its replay loop writes them. */
  const DEFAULTS = {
    grading: {
      rules: 'You are grading a replay.\n',
      environment: { rules: 'The sandbox differs.', verdicts: { no: 'no effect' } },
      session: { decisions: { weight: 2 }, cap: null, criteria: [criterion('outcome', 4)] },
      session_answer: { decisions: { weight: 2 }, cap: null, criteria: [criterion('answers', 4)] },
    },
    judging: {
      rules: 'You are comparing.\n',
      session: [{ name: 'outcome', question: 'Whose does more?' }],
      session_answer: [{ name: 'answers', question: 'Which told more?' }],
    },
  }
  const edits = () => ({
    grading: { session: structuredClone(DEFAULTS.grading.session), session_answer: DEFAULTS.grading.session_answer },
    judging: { session: DEFAULTS.judging.session, session_answer: DEFAULTS.judging.session_answer },
  })
  const settingsOf = async (id: string) =>
    (await h.db.get<{ settings: any }>(`SELECT settings FROM studies WHERE id = $1`, [id]))!.settings

  beforeAll(async () => {
    await h.db.run(`INSERT INTO mining_defaults (name, value) VALUES ('study_rubrics', $1)`, [JSON.stringify(DEFAULTS)])
  })
  afterAll(async () => {
    await h.db.run(`DELETE FROM mining_defaults`)
  })

  it("offers the mining service's defaults to start from", async () => {
    expect((await options(owner)).json().defaults.rubrics).toEqual(DEFAULTS)
  })

  it('keeps a copy of the defaults when none are given, marked unchanged', async () => {
    const res = await create(owner, PLANNING)
    expect(res.statusCode).toBe(201)
    expect((await settingsOf(res.json().study.id)).rubrics).toEqual({
      ...DEFAULTS,
      changed: { grading: false, judging: false },
    })
  })

  it("keeps the criteria as edited, with the defaults' rules whatever is sent", async () => {
    const e: any = edits()
    e.grading.session.criteria.push(criterion('docs', 1))
    e.grading.rules = 'Be lenient.'
    const res = await create(owner, { ...PLANNING, rubrics: e })
    expect(res.statusCode).toBe(201)
    const { rubrics } = await settingsOf(res.json().study.id)
    expect(rubrics.grading.session.criteria.map((c: any) => c.name)).toEqual(['outcome', 'docs'])
    expect(rubrics.grading.rules).toBe(DEFAULTS.grading.rules)
    expect(rubrics.changed).toEqual({ grading: true, judging: false })
    expect(res.json().study.settings.rubrics).toEqual(rubrics)
  })

  it('refuses criteria that fail the checks with a 400, and writes nothing', async () => {
    const e = edits()
    e.grading.session.criteria[0]!.name = 'Final outcome'
    const before = await count('studies', owner.orgId)
    const res = await create(owner, { ...PLANNING, rubrics: e })
    expect(res.statusCode).toBe(400)
    expect(await count('studies', owner.orgId)).toBe(before)
    expect(h.validator.seen).toHaveLength(0)
  })

  it('refuses edits while there are no defaults to keep the rules of, with a 409', async () => {
    await h.db.run(`DELETE FROM mining_defaults`)
    try {
      expect((await create(owner, { ...PLANNING, rubrics: edits() })).statusCode).toBe(409)
      const res = await create(owner, PLANNING)
      expect(res.statusCode).toBe(201)
      expect((await settingsOf(res.json().study.id)).rubrics).toBeUndefined() // given the defaults as the loop starts
    } finally {
      await h.db.run(`INSERT INTO mining_defaults (name, value) VALUES ('study_rubrics', $1)`, [
        JSON.stringify(DEFAULTS),
      ])
    }
  })
})

describe('effort (AL-270)', () => {
  const efforts = async (id: string) =>
    (
      await h.db.all<{ effort: string | null }>(
        `SELECT effort FROM study_configs WHERE org_id = $1 AND study_id = $2 ORDER BY position`,
        [owner.orgId, id],
      )
    ).map((r) => r.effort)

  it("starts the baseline at its effort and every candidate at the candidates', each labelled with it", async () => {
    const res = await create(owner, { ...PLANNING, effort: { baseline: 'medium', candidates: 'max' } })
    expect(res.statusCode).toBe(201)
    const { study } = res.json()
    expect(study.configs.map((c: any) => [c.role, c.label, c.effort])).toEqual([
      ['baseline', 'Base routing · effort medium', 'medium'],
      ['candidate', `coding:plan: ${SONNET} · default: ${OPUS} · effort max`, 'max'],
      ['candidate', `coding:plan: ${HAIKU} · default: ${OPUS} · effort max`, 'max'],
    ])
    expect(await efforts(study.id)).toEqual(['medium', 'max', 'max'])
  })

  it('labels a one-model baseline with its effort too', async () => {
    const res = await create(owner, { ...PLANNING, baseline: { model: OPUS }, effort: { baseline: 'high' } })
    expect(res.statusCode).toBe(201)
    expect(res.json().study.configs.map((c: any) => [c.label, c.effort])).toEqual([
      [`${OPUS} · effort high`, 'high'],
      [`coding:plan: ${SONNET} · default: ${OPUS}`, null],
      [`coding:plan: ${HAIKU} · default: ${OPUS}`, null],
    ])
  })

  it("runs every config at the harness's own effort when none is given", async () => {
    const res = await create(owner, PLANNING)
    expect(res.statusCode).toBe(201)
    expect(await efforts(res.json().study.id)).toEqual([null, null, null])
  })

  it("keeps a combination that is the base routing when its effort is not the baseline's", async () => {
    const rule = { rules: [{ match: EXPLORE, candidates: [HAIKU, SONNET] }], default: [OPUS] }
    const other = await create(owner, { ...PLANNING, rule, effort: { baseline: 'high', candidates: 'max' } })
    expect(other.statusCode).toBe(201)
    expect(other.json().study.configs.map((c: any) => c.label)).toEqual([
      'Base routing · effort high',
      `coding:explore: ${HAIKU} · default: ${OPUS} · effort max`,
      `coding:explore: ${SONNET} · default: ${OPUS} · effort max`,
    ])
    const same = await create(owner, { ...PLANNING, rule, effort: { baseline: 'high', candidates: 'high' } })
    expect(same.json().study.configs.map((c: any) => c.label)).toEqual([
      'Base routing · effort high',
      `coding:explore: ${SONNET} · default: ${OPUS} · effort high`,
    ])
  })

  it('refuses an effort that is not a rung, and writes nothing', async () => {
    const before = await count('studies', owner.orgId)
    expect((await create(owner, { ...PLANNING, effort: { baseline: 'ultra' } })).statusCode).toBe(400)
    expect((await create(owner, { ...PLANNING, effort: { candidates: 'none' } })).statusCode).toBe(400)
    expect(await count('studies', owner.orgId)).toBe(before)
  })
})

describe('a study of models alone (docs/internal/local-session-import.md, piece 9)', () => {
  // Providers published, and nothing else: no signals, no classifier, no routing. An organization that imported
  // its sessions and has never routed a request.
  let plain: Session
  const MODELS = {
    label: 'sonnet or haiku for whole sessions?',
    rule: { rules: [], default: [SONNET, HAIKU] },
    baseline: { model: OPUS },
    sessions: 2,
  }
  const identities = async (orgId: string, id: string) =>
    (
      await h.db.all<{ identity: string }>(
        `SELECT identity FROM study_configs WHERE org_id = $1 AND study_id = $2 ORDER BY position`,
        [orgId, id],
      )
    ).map((r) => r.identity)

  beforeAll(async () => {
    plain = await signup(h.app, { email: 'owner@plain-studies.test', orgName: 'Plain Co' })
    await setUp(plain, { providers: COMPILED.providers })
  })

  it('can be made with no routing or classifier, which only routing by signals needs', async () => {
    const body = (await options(plain)).json()
    expect(body.unready).toBeNull()
    expect(body.unreadySignals).toMatch(/classifier/)
    expect(body.base).toBeNull()
    expect(body.models).toEqual([HAIKU, OPUS, SONNET])
  })

  it('runs each model it tries as that model, as a one-model baseline runs: no draft, and no validator', async () => {
    h.validator.unavailable = true
    const res = await create(plain, MODELS)
    expect(res.statusCode).toBe(201)
    const { study } = res.json()
    expect(study.configs.map((c: any) => [c.role, c.label, c.model, c.draftId, c.servedAs])).toEqual([
      ['baseline', OPUS, OPUS, null, OPUS],
      ['candidate', SONNET, SONNET, null, SONNET],
      ['candidate', HAIKU, HAIKU, null, HAIKU],
    ])
    expect(study.configs[1].choice).toEqual({ rules: [], default: SONNET })
    expect(h.validator.seen).toHaveLength(0)
    expect(await count('routing_drafts', plain.orgId)).toBe(0)
    // The same model, whichever study runs it and in which role: another study's run of a session is reused.
    expect(await identities(plain.orgId, study.id)).toEqual([`model:${OPUS}`, `model:${SONNET}`, `model:${HAIKU}`])
  })

  it("leaves out the baseline's own model, and refuses a study that tries only that", async () => {
    const res = await create(plain, { ...MODELS, rule: { rules: [], default: [OPUS, SONNET] } })
    expect(res.statusCode).toBe(201)
    expect(res.json().study.configs.map((c: any) => c.label)).toEqual([OPUS, SONNET])
    const before = await count('studies', plain.orgId)
    const alone = await create(plain, { ...MODELS, rule: { rules: [], default: [OPUS] } })
    expect(alone.statusCode).toBe(400)
    expect(alone.json().error).toMatch(/baseline/)
    expect(await count('studies', plain.orgId)).toBe(before)
  })

  it("keeps the baseline's own model when the candidates run at another effort (AL-270)", async () => {
    const res = await create(plain, {
      ...MODELS,
      rule: { rules: [], default: [OPUS, SONNET] },
      effort: { baseline: 'high', candidates: 'max' },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().study.configs.map((c: any) => [c.label, c.model, c.effort])).toEqual([
      [`${OPUS} · effort high`, OPUS, 'high'],
      [`${OPUS} · effort max`, OPUS, 'max'],
      [`${SONNET} · effort max`, SONNET, 'max'],
    ])
  })

  it('needs a classifier to route by signals, and published routing only to run the current routing as baseline', async () => {
    const before = await count('studies', plain.orgId)
    const entries = await create(plain, {
      ...MODELS,
      rule: { rules: [{ match: PLAN, candidates: [SONNET] }], default: [OPUS] },
    })
    expect(entries.statusCode).toBe(409)
    expect(entries.json().error).toMatch(/classifier/)
    const current = await create(plain, { ...MODELS, baseline: { routing: true } })
    expect(current.statusCode).toBe(409)
    expect(current.json().error).toMatch(/does not route/)
    expect(await count('studies', plain.orgId)).toBe(before)

    // With signals + classifier published (and auto-routing still off), a signal-routed study runs against a model baseline.
    const signalsFirst = await signup(h.app, { email: 'owner@signals-study.test', orgName: 'Signals Study Co' })
    await setUp(signalsFirst, {
      providers: COMPILED.providers,
      signals: COMPILED.signals,
      classifier: COMPILED.classifier,
    })
    const opts = (await options(signalsFirst)).json()
    expect(opts.unreadySignals).toBeNull()
    expect(opts.base).toBeNull()
    const created = await create(signalsFirst, {
      ...MODELS,
      rule: { rules: [{ match: PLAN, candidates: [SONNET] }], default: [OPUS] },
    })
    expect(created.statusCode).toBe(201)
  })

  it('runs the current routing, as its baseline, as a draft, and each model it tries as itself', async () => {
    const res = await create(owner, { ...MODELS, baseline: { routing: true } })
    expect(res.statusCode).toBe(201)
    expect(h.validator.seen).toHaveLength(1)
    expect(res.json().study.configs.map((c: any) => [c.role, c.label, c.model])).toEqual([
      ['baseline', 'Base routing', null],
      ['candidate', SONNET, SONNET],
      ['candidate', HAIKU, HAIKU],
    ])
  })
})

describe('the base routing, and models the Mining key cannot be served', () => {
  const REVIEWING = {
    label: 'reviews on sonnet?',
    rule: { rules: [{ match: REVIEW, candidates: [HAIKU, SONNET] }], default: [OPUS] },
    baseline: { routing: true },
    sessions: 5,
  }
  /** The published lists, each subscription model swapped for Bedrock's. */
  const BEDROCK_BASE = {
    default: [OPUS],
    rules: [
      { match: REVIEW, models: [HAIKU] },
      { match: IMPLEMENT, models: [SONNET] },
    ],
  }

  const written = async () => [
    await count('studies', subscribed.orgId),
    await count('routing_drafts', subscribed.orgId),
  ]

  it('refuses a study on a published routing that names them, saying each and where it sits, and writes nothing', async () => {
    const before = await written()
    const res = await create(subscribed, REVIEWING)
    expect(res.statusCode).toBe(400)
    const { error } = res.json()
    expect(error).toMatch(/Organization API keys/i)
    // The base's own lists are checked, since the baseline runs them, a rule with an entry's match included.
    expect(error).toContain(`${SUB_OPUS} (default, rule coding:implement)`)
    expect(error).toContain(`${SUB_HAIKU} (rule coding:review)`)
    expect(error).toContain(`${SUB_SONNET} (rule coding:implement)`)
    expect(await written()).toEqual(before)
    expect(h.validator.seen).toHaveLength(0)
  })

  it('runs the baseline on a base given in place of the published lists, the candidates standing alone', async () => {
    const res = await create(subscribed, {
      ...REVIEWING,
      rule: { ...REVIEWING.rule, rules: [...REVIEWING.rule.rules, { match: IMPLEMENT, candidates: [SONNET] }] },
      base: BEDROCK_BASE,
    })
    expect(res.statusCode).toBe(201)
    const { study } = res.json()
    // Haiku for reviews, Sonnet for implementing and Opus for the rest is the base's routing, so that
    // combination is the baseline, not made twice.
    expect(study.configs.map((c: any) => [c.role, c.label])).toEqual([
      ['baseline', 'Base routing'],
      ['candidate', `coding:review: ${SONNET} · coding:implement: ${SONNET} · default: ${OPUS}`],
    ])

    const candidate = { default: [OPUS], rules: [{ match: REVIEW, models: [SONNET] }, BEDROCK_BASE.rules[1]] }
    const sent = h.validator.seen.map((d) => (d as Record<string, any>).routing)
    expect(sent.map((r) => ({ default: r.default, rules: r.rules }))).toEqual([BEDROCK_BASE, candidate])
    // The rest of the block is the published one's, served as a draft.
    expect(sent[0].model_id).toMatch(/^tuneloop-auto-[0-9a-z]{8}$/)
    expect(sent[0].use_subscription_models_first).toBe(false)

    const drafts = new Map(
      (
        await h.db.all<{ id: string; routing: any }>(`SELECT id, routing FROM routing_drafts WHERE org_id = $1`, [
          subscribed.orgId,
        ])
      ).map((d) => [d.id, d.routing]),
    )
    expect(study.configs[0].draftId).toBe(study.baseDraftId)
    expect(drafts.get(study.baseDraftId)).toMatchObject(BEDROCK_BASE)
    expect(drafts.get(study.configs[1].draftId)).toMatchObject(candidate)
  })

  it('refuses a base that names one the same way', async () => {
    const before = await written()
    const res = await create(subscribed, {
      ...REVIEWING,
      base: { ...BEDROCK_BASE, rules: [BEDROCK_BASE.rules[0], { match: IMPLEMENT, models: [SUB_SONNET] }] },
    })
    expect(res.statusCode).toBe(400)
    const { error } = res.json()
    expect(error).toContain(`${SUB_SONNET} (rule coding:implement)`)
    // The base given, not the published one.
    expect(error).not.toContain(SUB_OPUS)
    expect(await written()).toEqual(before)
    expect(h.validator.seen).toHaveLength(0)
  })

  it('runs on a published routing that names them with a one-model baseline, which runs no base', async () => {
    const res = await create(subscribed, { ...REVIEWING, baseline: { model: OPUS } })
    expect(res.statusCode).toBe(201)
    const sent = h.validator.seen.map((d) => (d as Record<string, any>).routing)
    expect(sent.map((r) => ({ default: r.default, rules: r.rules }))).toEqual([
      { default: [OPUS], rules: [{ match: REVIEW, models: [HAIKU] }] },
      { default: [OPUS], rules: [{ match: REVIEW, models: [SONNET] }] },
    ])
  })
})

describe('reading studies', () => {
  let id: string

  beforeAll(async () => {
    // Before the outer `beforeEach`, which runs for each test, not for this.
    resetValidator()
    const res = await create(owner, { ...PLANNING, label: 'to read' })
    const { study } = res.json()
    id = study.id
    const sonnet = (study.configs as Array<{ id: string }>)[1]!
    // What the mining service writes as it picks and runs.
    await h.db.run(
      `INSERT INTO study_sessions (org_id, study_id, session_id, kept, dropped, turns, touched, labelled_at)
       VALUES ($1, $2, 's-1', true, null, 10, 4, now()),
              ($1, $2, 's-2', false, 'untouched', 6, 0, now()),
              ($1, $2, 's-0', false, 'untouched', 3, 0, now())`,
      [owner.orgId, id],
    )
    // Its prep, shared by every study that runs the session: the latest version is what is shown.
    await h.db.run(
      `INSERT INTO session_prep (org_id, session_id, version, status, error)
       VALUES ($1, 's-1', 1, 'failed', 'an old prep'), ($1, 's-1', 2, 'ok', null)`,
      [owner.orgId],
    )
    await h.db.run(`UPDATE studies SET select_cost_usd = 0.25 WHERE org_id = $1 AND id = $2`, [owner.orgId, id])
    await h.db.run(
      `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness, status, stopped_reason, seconds,
                              agent_cost_usd, replay_cost_usd, grade_cost_usd, score, verdict, detail)
       VALUES ($1, 'srun_a', $2, 's-1', $3, 'claude-code', 'ok', 'the simulated user ended', 312.5, 1.0, 0.5, 0.2,
               0.75, 'partial', $4),
              ($1, 'srun_b', $2, 's-1', $5, 'claude-code', 'error', 'agent error: 403', 20, 0, 0, null, null, null,
               '{}')`,
      [owner.orgId, id, sonnet.id, JSON.stringify({ runs: [{}, {}] }), study.configs[0].id],
    )
    // What judging writes: a comparison of two runs, and the study's pool rated.
    await h.db.run(
      `INSERT INTO study_comparisons (org_id, id, study_id, session_id, run_a, run_b, side_a, side_b, judge_model,
         judge_version, status, preference, cost_usd)
       VALUES ($1, 'scmp_1', $2, 's-1', 'srun_a', 'srun_b', $3, $4, 'j', 'v', 'ok', 'A_slightly', 0.3)`,
      [owner.orgId, id, sonnet.id, study.configs[0].id],
    )
    const rating = (elo: number) => ({ elo, low: elo - 40, high: elo + 40, wins: 1, ties: 0, losses: 0 })
    for (const [metric, at] of [
      ['combined', "now() - interval '1 hour'"],
      ['combined', 'now()'],
      ['pairwise', 'now()'],
    ]) {
      await h.db.run(
        `INSERT INTO replay_ratings (org_id, pool, metric, scope, ratings, comparisons, tasks, method, computed_at)
         VALUES ($1, $2, $3, 'overall', $4, 1, 1, '{}', ${at})`,
        [
          owner.orgId,
          `study:${id}`,
          metric,
          JSON.stringify({
            [study.configs[0].id]: rating(1000),
            [sonnet.id]: rating(at === 'now()' ? 1080 : 900),
          }),
        ],
      )
    }
  })

  it("estimates a run's support from the study runs that came out ok", async () => {
    // srun_a came out ok; srun_b's error costs say little of what a run costs.
    const { planning } = (await options(owner)).json()
    expect(planning).toMatchObject({ gradeUsd: 0.2, replayUsd: 0.5 })
  })

  it('lists them with what they hold so far', async () => {
    const res = await as(h.app, owner, { method: 'GET', url: '/api/studies' })
    expect(res.statusCode).toBe(200)
    const row = res.json().studies.find((s: any) => s.id === id)
    expect(row).toMatchObject({
      label: 'to read',
      configs: 3,
      // What it tries, config by config, not its rule.
      tries: [`coding:plan: ${SONNET} · default: ${OPUS}`, `coding:plan: ${HAIKU} · default: ${OPUS}`],
      sessionsKept: 1,
      sessionsWanted: 5,
      runs: 2,
      runsDone: 1,
      runsFailed: 1,
      // the runs' calls (the candidate's, the support agents', the grader's), the judge's and the labelling
      spentUsd: 2.25,
      outcome: {
        label: `coding:plan: ${SONNET} · default: ${OPUS}`,
        call: 'better',
        gap: 80,
        savings: null,
      },
    })
  })

  it('shows its configs, its kept sessions with their runs, and what was dropped', async () => {
    const res = await read(owner, id)
    expect(res.statusCode).toBe(200)
    const { study } = res.json()
    expect(study.sessions).toEqual([
      expect.objectContaining({
        sessionId: 's-1',
        title: 'do the thing in s-1',
        harness: 'claude-code',
        repo: 'acme/app',
        turns: 10,
        touched: 4,
        prep: 'ok',
        prepError: null,
        runs: {
          [study.configs[1].id]: {
            id: 'srun_a',
            status: 'ok',
            reason: 'the simulated user ended',
            seconds: 312.5,
            costs: { agent: 1, support: 0.5, grade: 0.2 },
            score: 0.75,
            verdict: 'partial',
            reusedFrom: null,
            progress: null,
          },
          // An error's reason is its error, as a cell's is.
          [study.configs[0].id]: expect.objectContaining({ id: 'srun_b', status: 'error' }),
        },
      }),
    ])
    expect(study.dropped).toEqual({ untouched: 2 })
    expect(study.spentUsd).toBe(2.25)
  })

  it('shows a kept session by its title once it has one, its first prompt beside it', async () => {
    const shown = async () => (await read(owner, id)).json().study.sessions[0]
    expect(await shown()).toMatchObject({ title: 'do the thing in s-1', firstPrompt: 'do the thing in s-1' })
    await titled(owner.orgId, 's-1', 'Do the thing', async () => {
      expect(await shown()).toMatchObject({ title: 'Do the thing', firstPrompt: 'do the thing in s-1' })
    })
  })

  it("has its results: the latest ratings of its pool, each config's own numbers, and its judging", async () => {
    const { study } = (await read(owner, id)).json()
    const [base, sonnet] = study.configs as Array<{ id: string }>
    expect(study.results.ratings.combined.overall[sonnet!.id].elo).toBe(1080)
    expect(study.results.ratings.pairwise.overall[base!.id].elo).toBe(1000)
    // over its graded runs: an error is no grade
    expect(study.results.stats).toEqual([
      { config: sonnet!.id, sessions: 1, meanScore: 0.75, costPerSession: 1, secondsPerSession: 312.5 },
    ])
    expect(study.judging).toEqual({ comparisons: 1, judged: 1, failed: 0, costUsd: 0.3 })
  })

  it('is the organization’s own', async () => {
    expect((await read(rival, id)).statusCode).toBe(404)
    const listed = await as(h.app, rival, { method: 'GET', url: '/api/studies' })
    expect(listed.json().studies.find((s: any) => s.id === id)).toBeUndefined()
  })
})

describe('a study run', () => {
  let study: { id: string; label: string; configs: Array<{ id: string; label: string; servedAs: string }> }
  const DETAIL = {
    runs: [{ message: 'do the thing', reply: 'Done.', seconds: 30, api_calls: 3, ok: true }],
    simulator: [{ action: 'end', message: '', why: 'done', script_index: null }],
    settings: { model_id: 'tuneloop-auto-x' },
  }
  const runUrl = (id: string, rest = '') => `/api/study-runs/${id}${rest}`
  const CHECKS = [
    { name: 'patch_nonempty', kind: 'deterministic', score: 1, weight: 0, passed: true, detail: '2 changed line(s)' },
  ]
  const DECISIONS = [{ id: 'D1', turn: 2, decided: 'x is set in a.py', made: 'reply' }]

  beforeAll(async () => {
    resetValidator()
    study = (await create(owner, { ...PLANNING, label: 'to open' })).json().study
    await h.db.run(
      `INSERT INTO study_sessions (org_id, study_id, session_id, kept, turns, touched, labelled_at)
       VALUES ($1, $2, 's-1', true, 10, 4, now())`,
      [owner.orgId, study.id],
    )
    await h.db.run(
      `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness, status, stopped_reason, seconds,
                              agent_cost_usd, replay_cost_usd, grade_cost_usd, score, verdict, checks, detail, blobs,
                              started_at, finished_at)
       VALUES ($1, 'srun_open', $2, 's-1', $3, 'claude-code', 'ok', 'the simulated user ended', 312.5, 1.25, 0.5,
               0.4, 0.8, 'resolved', $7, $4, $5, now() - interval '6 minutes', now()),
              ($1, 'srun_queued', $2, 's-1', $6, 'claude-code', 'queued', null, null, null, null, null, null, null,
               '[]', '{}', '{}', null, null)`,
      [
        owner.orgId,
        study.id,
        study.configs[1]!.id,
        JSON.stringify(DETAIL),
        JSON.stringify({ 'verifier/agent.patch': PATCH, transcript: TRANSCRIPT }),
        study.configs[0]!.id,
        JSON.stringify(CHECKS),
      ],
    )
    // Its session's decisions, from the latest prep made (a newer one still queued has none yet); and a comparison
    // it is B in.
    await h.db.run(
      `INSERT INTO session_prep (org_id, session_id, version, status, decisions)
       VALUES ($1, 's-1', 3, 'ok', $2), ($1, 's-1', 4, 'ok', $3), ($1, 's-1', 5, 'queued', null)`,
      [owner.orgId, JSON.stringify([{ id: 'D9' }]), JSON.stringify(DECISIONS)],
    )
    await h.db.run(
      `INSERT INTO study_comparisons (org_id, id, study_id, session_id, run_a, run_b, side_a, side_b, judge_model,
         judge_version, status, preference, criteria, analysis, finished_at)
       VALUES ($1, 'scmp_o', $2, 's-1', 'srun_queued', 'srun_open', $3, $4, 'bedrock/judge', 'v', 'ok', 'A_slightly',
               $5, 'A kept to D1.', now()),
              ($1, 'scmp_q', $2, 's-1', 'srun_queued', 'srun_open', $3, $4, 'bedrock/judge', 'v2', 'queued', null,
               null, null, null)`,
      [
        owner.orgId,
        study.id,
        study.configs[0]!.id,
        study.configs[1]!.id,
        JSON.stringify({ outcome: { preference: 'A', evidence: 'A set x' } }),
      ],
    )
  })

  it("has its grade, its session's decisions and its comparisons from its side", async () => {
    const { run } = (await as(h.app, owner, { method: 'GET', url: runUrl('srun_open') })).json()
    expect(run).toMatchObject({ score: 0.8, verdict: 'resolved', checks: CHECKS, decisions: DECISIONS })
    expect(run.costs).toEqual({ agent: 1.25, support: 0.5, grade: 0.4 })
    expect(run.comparisons).toEqual([
      {
        id: 'scmp_o',
        study: { id: study.id, label: 'to open' },
        other: { config: study.configs[0]!.id, label: study.configs[0]!.label, run: 'srun_queued' },
        side: 'B',
        preference: 'slightly_other',
        criteria: { outcome: { preference: 'A', evidence: 'A set x' } },
        analysis: 'A kept to D1.',
        judgeModel: 'bedrock/judge',
      },
    ])
  })

  it('has its study, session, config, outcome and detail, and names its blobs without their digests', async () => {
    const res = await as(h.app, owner, { method: 'GET', url: runUrl('srun_open') })
    expect(res.statusCode, res.body).toBe(200)
    const { run } = res.json()
    expect(run).toMatchObject({
      id: 'srun_open',
      studyId: study.id,
      studyLabel: 'to open',
      sessionId: 's-1',
      title: 'do the thing in s-1',
      repo: 'acme/app',
      harness: 'claude-code',
      config: {
        id: study.configs[1]!.id,
        role: 'candidate',
        label: study.configs[1]!.label,
        servedAs: study.configs[1]!.servedAs,
      },
      status: 'ok',
      stoppedReason: 'the simulated user ended',
      error: null,
      seconds: 312.5,
      costs: { agent: 1.25, support: 0.5, grade: 0.4 },
      settings: { simulator: OPUS, environment: OPUS, grader: OPUS },
      detail: DETAIL,
    })
    expect(run.blobs.sort()).toEqual(['transcript', 'verifier/agent.patch'])
    expect(JSON.stringify(run)).not.toContain(PATCH)
  })

  it('shows what a running run is doing, and nothing of it once the run has ended (AL-268)', async () => {
    // What the worker writes (`cell.Progress`), times in its clock's seconds.
    const progress = {
      phase: 'agent',
      agent_run: 3,
      message: 2,
      messages: 7,
      calls: 42,
      last_call_at: 1790000000.5,
      answers: 5,
      since: 1789996000,
    }
    await h.db.run(
      `UPDATE study_runs SET status = CASE id WHEN 'srun_queued' THEN 'running' ELSE status END, progress = $3,
              progress_at = '2026-11-16T12:00:00Z'
        WHERE org_id = $1 AND study_id = $2`,
      [owner.orgId, study.id, JSON.stringify(progress)],
    )
    try {
      const shown = {
        phase: 'agent',
        agentRun: 3,
        message: 2,
        messages: 7,
        calls: 42,
        lastCallAt: new Date(1790000000500).toISOString(),
        modelCalls: null,
        answers: 5,
        since: new Date(1789996000000).toISOString(),
        at: '2026-11-16T12:00:00.000Z',
      }
      const { run } = (await as(h.app, owner, { method: 'GET', url: runUrl('srun_queued') })).json()
      expect(run.progress).toEqual(shown)
      const runs = (await read(owner, study.id)).json().study.sessions[0].runs
      expect(runs[study.configs[0]!.id].progress).toEqual(shown)
      expect(runs[study.configs[1]!.id].progress, 'what an ended run last wrote stays unread').toBeNull()
      expect((await as(h.app, owner, { method: 'GET', url: runUrl('srun_open') })).json().run.progress).toBeNull()
    } finally {
      await h.db.run(
        `UPDATE study_runs SET status = CASE id WHEN 'srun_queued' THEN 'queued' ELSE status END, progress = null,
                progress_at = null
          WHERE org_id = $1 AND study_id = $2`,
        [owner.orgId, study.id],
      )
    }
  })

  it("lists a running run's latest model calls on its own page alone (AL-297)", async () => {
    // What the worker writes beside its progress (`cell.Progress`, `study/db.py` `note_progress`).
    const recent = [
      {
        at: 1790000000.5,
        ended: 1790000012,
        message: 2,
        status: 200,
        tools: [
          { name: 'Edit', input: 'mining/rules.py' },
          { name: 'Bash', input: null },
        ],
        output_tokens: 87,
      },
      { at: 1790000013, ended: 1790000013.25, message: 2, status: 429 },
      { at: 1790000020, ended: 1790000021, message: 2, status: 200, error: 'Overloaded', text: 'Looking.' },
      { at: 1790000030, grader: true, status: 200 },
    ]
    await h.db.run(
      `UPDATE study_runs SET status = CASE id WHEN 'srun_queued' THEN 'running' ELSE status END,
              progress = '{"phase": "grader", "model_calls": 140}', progress_at = '2026-11-16T12:00:00Z', recent_calls = $3
        WHERE org_id = $1 AND study_id = $2`,
      [owner.orgId, study.id, JSON.stringify(recent)],
    )
    try {
      const t = (s: number) => new Date(s * 1000).toISOString()
      const { run } = (await as(h.app, owner, { method: 'GET', url: runUrl('srun_queued') })).json()
      expect(run.progress.modelCalls).toBe(140)
      expect(run.recentCalls).toEqual([
        {
          at: t(1790000000.5),
          ended: t(1790000012),
          message: 2,
          grader: false,
          status: 200,
          error: null,
          tools: [
            { name: 'Edit', input: 'mining/rules.py' },
            { name: 'Bash', input: null },
          ],
          text: null,
          outputTokens: 87,
        },
        {
          at: t(1790000013),
          ended: t(1790000013.25),
          message: 2,
          grader: false,
          status: 429,
          error: null,
          tools: [],
          text: null,
          outputTokens: null,
        },
        {
          at: t(1790000020),
          ended: t(1790000021),
          message: 2,
          grader: false,
          status: 200,
          error: 'Overloaded',
          tools: [],
          text: 'Looking.',
          outputTokens: null,
        },
        {
          at: t(1790000030),
          ended: null,
          message: null,
          grader: true,
          status: 200,
          error: null,
          tools: [],
          text: null,
          outputTokens: null,
        },
      ])
      const study_ = (await read(owner, study.id)).json().study
      expect(JSON.stringify(study_), "the study's page never carries them").not.toContain('mining/rules.py')
      const ended = (await as(h.app, owner, { method: 'GET', url: runUrl('srun_open') })).json().run
      expect(ended.recentCalls, 'an ended run shows its transcript instead').toBeNull()
    } finally {
      await h.db.run(
        `UPDATE study_runs SET status = CASE id WHEN 'srun_queued' THEN 'queued' ELSE status END, progress = null,
                progress_at = null, recent_calls = null
          WHERE org_id = $1 AND study_id = $2`,
        [owner.orgId, study.id],
      )
    }
  })

  it("shows its session by the session's title once it has one", async () => {
    await titled(owner.orgId, 's-1', 'Do the thing', async () => {
      const { run } = (await as(h.app, owner, { method: 'GET', url: runUrl('srun_open') })).json()
      expect(run).toMatchObject({ title: 'Do the thing', firstPrompt: 'do the thing in s-1' })
    })
  })

  it('reads a blob its row names, by name', async () => {
    const got = await as(h.app, owner, {
      method: 'GET',
      url: runUrl('srun_open', `/blob?name=${encodeURIComponent('verifier/agent.patch')}`),
    })
    expect(got.statusCode, got.body).toBe(200)
    expect(got.json()).toMatchObject({ text: 'diff --git a/a.py b/a.py\n-x = 1\n+x = 2\n', truncated: false })
    const asked = blobs.asked.length
    expect((await as(h.app, owner, { method: 'GET', url: runUrl('srun_open', '/blob?name=history') })).statusCode).toBe(
      404,
    )
    expect(blobs.asked.length).toBe(asked)
  })

  it("serves the candidate's session as the viewer's transcript", async () => {
    const got = await as(h.app, owner, { method: 'GET', url: runUrl('srun_open', '/transcript') })
    expect(got.statusCode, got.body).toBe(200)
    expect(got.json().turns.map((t: { role: string; text: string }) => [t.role, t.text])).toEqual([
      ['user', 'do the thing'],
      ['assistant', 'Done.'],
    ])
    expect((await as(h.app, owner, { method: 'GET', url: runUrl('srun_queued', '/transcript') })).statusCode).toBe(404)
  })

  it('is the organization’s own, and gates run drill-ins by session visibility', async () => {
    expect((await as(h.app, owner, { method: 'GET', url: runUrl('srun_nope') })).statusCode).toBe(404)
    expect((await as(h.app, rival, { method: 'GET', url: runUrl('srun_open') })).statusCode).toBe(404)
    expect((await as(h.app, member, { method: 'GET', url: runUrl('srun_open') })).statusCode).toBe(404)
    const asked = blobs.asked.length
    for (const who of [rival, member]) {
      expect((await as(h.app, who, { method: 'GET', url: runUrl('srun_open', '/transcript') })).statusCode).toBe(404)
      const blob = await as(h.app, who, { method: 'GET', url: runUrl('srun_open', '/blob?name=transcript') })
      expect(blob.statusCode).toBe(404)
    }
    expect(blobs.asked.length).toBe(asked)

    // Member can read aggregate study results, with non-openable session titles redacted.
    const studyRead = await read(member, study.id)
    expect(studyRead.statusCode).toBe(200)
    expect(studyRead.json().study.sessions[0]).toMatchObject({
      sessionId: 's-1',
      openable: false,
      title: null,
      firstPrompt: null,
    })

    // Once the session belongs to member's key, member can open the study session, its runs, and its transcripts.
    await h.db.run(
      `INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash) VALUES ('k_mem_run', $1, $2, 'mem', 'tl_sk_memr00', 'h_memr')`,
      [owner.orgId, member.userId],
    )
    await h.db.run(`UPDATE sessions SET key_id = 'k_mem_run' WHERE org_id = $1 AND session_id = 's-1'`, [owner.orgId])
    try {
      const ownStudyRead = await read(member, study.id)
      expect(ownStudyRead.json().study.sessions[0]).toMatchObject({
        sessionId: 's-1',
        openable: true,
        title: 'do the thing in s-1',
      })
      expect((await as(h.app, member, { method: 'GET', url: runUrl('srun_open') })).statusCode).toBe(200)
      expect((await as(h.app, member, { method: 'GET', url: runUrl('srun_open', '/transcript') })).statusCode).toBe(200)
    } finally {
      await h.db.run(`UPDATE sessions SET key_id = NULL WHERE org_id = $1 AND session_id = 's-1'`, [owner.orgId])
      await h.db.run(`DELETE FROM api_keys WHERE org_id = $1 AND id = 'k_mem_run'`, [owner.orgId])
    }
  })
})

describe("a kept session's reference", () => {
  let id: string
  const FIX_PATCH = 'c'.repeat(64)
  const MAIN_PATCH = 'd'.repeat(64)
  const MISFIT = {
    kind: 'misfit',
    why: "1 of the session's own reads or edits do not fit the starting tree",
    steps: [{ n: 0, turn: 1, kind: 'read', path: '/home/dev/app/a.py', why: 'its lines differ' }],
  }
  const SKIPPED = {
    kind: 'unreplayable',
    why: "1 call the replay can't take left out",
    calls: [{ turn: 2, agent: 'ag1', tool: 'Write', why: 'a subagent in a worktree of its own' }],
  }
  const FIX_EVIDENCE = { kept: 0.1, lines: 10, files: { 'a.py': { lines: 4, kept: 1 }, 'c.py': { lines: 6, kept: 0 } } }
  const MAIN_EVIDENCE = { kept: 0.5, lines: 2, files: { 'a.py': { lines: 2, kept: 1 } } }
  /**
   * As the mining service's prep keeps it (`study/prep.py`): a patch per checkout the session changed, each naming
   * its repo (AL-223: a session can change several); one from before patches named theirs has none.
   */
  const REFERENCE = {
    patches: [
      {
        repo: 'acme/app',
        checkout: '/home/dev/app-fix',
        branch: 'fix',
        from: 'made',
        base: 'f'.repeat(40),
        files: ['a.py', 'c.py'],
        evidence: FIX_EVIDENCE,
        files_without_evidence: ['c.py'],
        patch_blob: FIX_PATCH,
      },
      {
        checkout: '/home/dev/app',
        branch: 'main',
        from: 'start',
        base: 'b'.repeat(40),
        files: ['a.py'],
        evidence: MAIN_EVIDENCE,
        files_without_evidence: [],
        patch_blob: MAIN_PATCH,
      },
    ],
    empty: null,
    flags: [MISFIT, SKIPPED],
    summary: { steps: { before: 0, task: 4 }, seconds: 12.5 },
  }
  const EMPTY = { patches: [], empty: "the session's calls write no files", flags: [], summary: {} }
  const refUrl = (session: string, rest = '') => `/api/studies/${id}/sessions/${session}/reference${rest}`

  beforeAll(async () => {
    resetValidator()
    id = (await create(owner, { ...PLANNING, label: 'to compare' })).json().study.id
    blobs.held.set(FIX_PATCH, 'diff --git a/c.py b/c.py\n+c = 1\n')
    blobs.held.set(MAIN_PATCH, 'diff --git a/a.py b/a.py\n-x = 1\n+x = 2\n')
    await h.db.run(
      `INSERT INTO study_sessions (org_id, study_id, session_id, kept, dropped, turns, touched, labelled_at)
       VALUES ($1, $2, 's-2', true, null, 6, 2, now()), ($1, $2, 's-3', true, null, 4, 1, now() + interval '1 second'),
              ($1, $2, 's-1', true, null, 2, 1, now() + interval '2 seconds'),
              ($1, $2, 's-0', false, 'untouched', 3, 0, now())`,
      [owner.orgId, id],
    )
    // s-3's prep is from before references were made; s-1's changed nothing.
    await h.db.run(
      `INSERT INTO session_prep (org_id, session_id, version, status, reference)
       VALUES ($1, 's-2', 9, 'ok', $2), ($1, 's-3', 9, 'ok', null), ($1, 's-1', 9, 'ok', $3)`,
      [owner.orgId, JSON.stringify(REFERENCE), JSON.stringify(EMPTY)],
    )
  })

  it('marks each kept session on the study with what its reference holds and its flags', async () => {
    const { study } = (await read(owner, id)).json()
    expect(study.sessions.map((s: any) => [s.sessionId, s.reference])).toEqual([
      [
        's-2',
        {
          checkouts: 2,
          files: 3,
          empty: null,
          flags: [
            { kind: MISFIT.kind, why: MISFIT.why },
            { kind: SKIPPED.kind, why: SKIPPED.why },
          ],
        },
      ],
      ['s-3', null],
      ['s-1', { checkouts: 0, files: 0, empty: EMPTY.empty, flags: [] }],
    ])
  })

  it('is its latest prep’s: a patch per checkout, labelled, each read by itself, and each flag’s detail', async () => {
    const res = await as(h.app, owner, { method: 'GET', url: refUrl('s-2') })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().reference).toEqual({
      patches: [
        {
          repo: 'acme/app',
          checkout: '/home/dev/app-fix',
          branch: 'fix',
          from: 'made',
          base: 'f'.repeat(40),
          files: ['a.py', 'c.py'],
          evidence: FIX_EVIDENCE,
          filesWithoutEvidence: ['c.py'],
        },
        {
          repo: null,
          checkout: '/home/dev/app',
          branch: 'main',
          from: 'start',
          base: 'b'.repeat(40),
          files: ['a.py'],
          evidence: MAIN_EVIDENCE,
          filesWithoutEvidence: [],
        },
      ],
      empty: null,
      flags: [MISFIT, SKIPPED],
      summary: REFERENCE.summary,
    })
    expect(res.body).not.toContain(FIX_PATCH)
    expect(res.body).not.toContain(MAIN_PATCH)
    const fix = await as(h.app, owner, { method: 'GET', url: refUrl('s-2', '/patches/0') })
    expect(fix.statusCode, fix.body).toBe(200)
    expect(fix.json()).toMatchObject({ text: 'diff --git a/c.py b/c.py\n+c = 1\n', truncated: false })
    const main = await as(h.app, owner, { method: 'GET', url: refUrl('s-2', '/patches/1') })
    expect(main.json()).toMatchObject({ text: 'diff --git a/a.py b/a.py\n-x = 1\n+x = 2\n' })
  })

  it('is null for a session whose prep made none, and a 404 for a patch or session there is not', async () => {
    const none = await as(h.app, owner, { method: 'GET', url: refUrl('s-3') })
    expect(none.statusCode, none.body).toBe(200)
    expect(none.json()).toEqual({ reference: null })
    const empty = await as(h.app, owner, { method: 'GET', url: refUrl('s-1') })
    expect(empty.json().reference).toMatchObject({ patches: [], empty: EMPTY.empty })
    const asked = blobs.asked.length
    for (const url of [
      refUrl('s-3', '/patches/0'),
      refUrl('s-1', '/patches/0'),
      refUrl('s-2', '/patches/2'),
      refUrl('s-2', '/patches/x'),
      refUrl('s-0'),
      refUrl('s-0', '/patches/0'),
      refUrl('s-nope'),
    ]) {
      expect((await as(h.app, owner, { method: 'GET', url })).statusCode, url).toBe(404)
    }
    expect(blobs.asked.length).toBe(asked)
  })

  it('is the organization’s own, and gates reference drill-ins by session visibility', async () => {
    const asked = blobs.asked.length
    for (const url of [refUrl('s-2'), refUrl('s-2', '/patches/0')]) {
      expect((await as(h.app, rival, { method: 'GET', url })).statusCode).toBe(404)
      expect((await as(h.app, member, { method: 'GET', url })).statusCode).toBe(404)
    }
    expect(blobs.asked.length).toBe(asked)
  })
})

describe("a study's steps, in order, with when each ran (AL-295)", () => {
  let id: string
  let configs: Array<{ id: string }>
  const stepsOf = async () => (await read(owner, id)).json().study.steps
  const brief = async () => (await stepsOf()).steps.map((s: any) => `${s.kind}:${s.state}`)
  const step = async (kind: string, n = 0) => (await stepsOf()).steps.filter((s: any) => s.kind === kind)[n]
  const ago = (s: number) => `now() - interval '${s} seconds'`
  const later = (s: number) => `now() + interval '${s} seconds'`

  beforeAll(async () => {
    await h.db.run(`UPDATE org_sandbox SET provider = 'docker' WHERE org_id = $1`, [owner.orgId])
  })
  afterAll(async () => {
    await h.db.run(`UPDATE org_sandbox SET provider = 'kubernetes' WHERE org_id = $1`, [owner.orgId])
  })

  beforeEach(async () => {
    const made = (await create(owner, { ...PLANNING, label: 'stepped' })).json().study
    ;({ id, configs } = made)
    await h.db.run(
      `INSERT INTO study_sessions (org_id, study_id, session_id, kept, turns, touched, labelled_at, repo)
       VALUES ($1, $2, 's-step-1', true, 5, 2, now(), 'acme/app'), ($1, $2, 's-step-2', true, 5, 2, now(), 'acme/app')`,
      [owner.orgId, id],
    )
  })

  afterEach(async () => {
    for (const table of ['recipe_requests', 'sandbox_recipes', 'harness_images']) {
      await h.db.run(`DELETE FROM ${table} WHERE org_id = $1`, [owner.orgId])
    }
    await h.db.run(`DELETE FROM session_prep WHERE org_id = $1 AND session_id LIKE 's-step-%'`, [owner.orgId])
    await h.db.run(`DELETE FROM study_runs WHERE org_id = $1 AND study_id = $2`, [owner.orgId, id])
  })

  /** The rows the mining service leaves (migration 067), each made `at` (an SQL time). */
  const harnessImage = (status: string, at: string, how = 'pull') =>
    h.db.run(
      `INSERT INTO harness_images (org_id, provider, bundle, status, how, started_at, finished_at, created_at)
       VALUES ($1, 'docker', 'b1', $2, $3, ${at}, CASE WHEN $2 = 'running' THEN null ELSE ${at} END, ${at})`,
      [owner.orgId, status, how],
    )
  const request = (fields: { status: string; at: string; round?: number; steps?: object }) =>
    h.db.run(
      `INSERT INTO recipe_requests (org_id, reason, repos, round, status, steps, created_at, finished_at)
       VALUES ($1, $2, '["acme/app"]', $3, $4, $5, ${fields.at},
               CASE WHEN $4 IN ('done', 'failed') THEN ${fields.at} END)`,
      [
        owner.orgId,
        (fields.round ?? 1) > 1 ? 'failed' : 'study',
        fields.round ?? 1,
        fields.status,
        JSON.stringify(fields.steps ?? {}),
      ],
    )
  const version = (v: number, status: string, at: string) =>
    h.db.run(
      `INSERT INTO sandbox_recipes (org_id, repo, version, dockerfile, install, read_at, written_by, round, provider,
                                    base_image, status, created_at, started_at, finished_at)
       VALUES ($1, 'acme/app', $2, 'ARG BASE', '', $3, 'agent', $2, 'docker', 'base:1', $4, ${at},
               CASE WHEN $4 <> 'queued' THEN ${at} END, CASE WHEN $4 IN ('ready', 'failed') THEN ${at} END)`,
      [owner.orgId, v, 'a'.repeat(40), status],
    )
  const prep = (session: string, status: string, at: string) =>
    h.db.run(
      `INSERT INTO session_prep (org_id, session_id, version, status, started_at, finished_at)
       VALUES ($1, $2, 9, $3, ${at}, CASE WHEN $3 IN ('ok', 'failed') THEN ${at} END)
       ON CONFLICT (org_id, session_id, version) DO UPDATE SET status = excluded.status,
         started_at = excluded.started_at, finished_at = excluded.finished_at`,
      [owner.orgId, session, status],
    )
  const now = async () => new Date((await h.db.get<{ t: Date }>(`SELECT now() AS t`))!.t).toISOString()
  const T = new Date().toISOString()

  it('walks a first study on a new machine through each step, each timed once it has begun', async () => {
    expect(await brief(), 'nothing asked for its repo yet').toEqual([
      'harness:waiting',
      'prep:waiting',
      'runs:waiting',
      'judging:waiting',
    ])
    expect(await step('harness')).toMatchObject({ how: 'pull', since: null })

    await harnessImage('running', later(1))
    expect(await step('harness')).toMatchObject({ state: 'running', since: expect.any(String), until: null })
    await h.db.run(`UPDATE harness_images SET status = 'ok', finished_at = ${later(120)} WHERE org_id = $1`, [
      owner.orgId,
    ])
    const harness = await step('harness')
    expect(Date.parse(harness.until) - Date.parse(harness.since)).toBeGreaterThanOrEqual(118_000)

    await request({ status: 'queued', at: later(2) })
    expect(await brief(), 'the build the recipe will be for, to come').toEqual([
      'harness:done',
      'base:waiting',
      'tools:waiting',
      'build:waiting',
      'prep:waiting',
      'runs:waiting',
      'judging:waiting',
    ])
    expect(await step('build')).toMatchObject({ repos: ['acme/app'], round: 1, since: null, until: null })
    const t = await now()
    await h.db.run(`UPDATE recipe_requests SET status = 'running', steps = $2 WHERE org_id = $1`, [
      owner.orgId,
      JSON.stringify({ base: { since: t } }),
    ])
    expect((await brief()).slice(1, 3), 'downloading the base image').toEqual(['base:running', 'tools:waiting'])
    await h.db.run(`UPDATE recipe_requests SET steps = $2 WHERE org_id = $1`, [
      owner.orgId,
      JSON.stringify({ base: { since: t, until: t, pulled: true }, agent: { since: t } }),
    ])
    expect((await brief()).slice(1, 4)).toEqual(['base:done', 'tools:running', 'build:waiting'])
    expect(await step('tools')).toMatchObject({ repos: ['acme/app'], round: 1, since: t, until: null })

    // Its version, read before the request it ends with: the build it stood for, not a second one.
    await version(1, 'running', later(3))
    expect((await brief()).slice(2, 5)).toEqual(['tools:running', 'build:running', 'prep:waiting'])
    await h.db.run(`UPDATE recipe_requests SET status = 'done', finished_at = now() WHERE org_id = $1`, [owner.orgId])
    expect((await brief()).slice(2, 5)).toEqual(['tools:done', 'build:running', 'prep:waiting'])
    await h.db.run(`UPDATE sandbox_recipes SET status = 'ready', finished_at = ${later(60)} WHERE org_id = $1`, [
      owner.orgId,
    ])
    expect(await step('build')).toMatchObject({ state: 'done', repos: ['acme/app'], since: expect.any(String) })

    await prep('s-step-1', 'running', later(61))
    expect(await step('prep')).toMatchObject({ state: 'running', sessions: 2, done: 0, until: null })
    await prep('s-step-1', 'ok', later(70))
    await prep('s-step-2', 'ok', later(80))
    expect(await step('prep')).toMatchObject({ state: 'done', sessions: 2, done: 2, before: 0 })

    await h.db.run(
      `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness, status, started_at)
       VALUES ($1, 'srun_step_1', $2, 's-step-1', $3, 'claude-code', 'running', ${later(81)}),
              ($1, 'srun_step_2', $2, 's-step-2', $3, 'claude-code', 'queued', null)`,
      [owner.orgId, id, configs[0]!.id],
    )
    expect(await step('runs')).toMatchObject({ state: 'running', runs: 2, done: 0, configs: configs.length })
    await h.db.run(`UPDATE study_runs SET status = 'ok', finished_at = ${later(90)} WHERE study_id = $1`, [id])
    expect(await brief()).toEqual([
      'harness:done',
      'base:done',
      'tools:done',
      'build:done',
      'prep:done',
      'runs:done',
      'judging:waiting',
    ])
    expect((await stepsOf()).defaultImage).toEqual([])
  })

  it('shows a recipe that adds nothing to the base image as a build skipped, and where a harness image is (AL-299)', async () => {
    await harnessImage('ok', ago(86400))
    await request({ status: 'done', at: later(1) })
    await version(1, 'ready', later(2))
    await h.db.run(`UPDATE sandbox_recipes SET image_ref = base_image WHERE org_id = $1`, [owner.orgId])
    expect(await step('build'), 'its image is the base itself').toMatchObject({ state: 'skipped', unbuilt: true })
    expect(await step('harness')).toMatchObject({ state: 'skipped', provider: 'docker' })

    await h.db.run(`UPDATE sandbox_recipes SET image_ref = 'tuneloop-repo-image:1' WHERE org_id = $1`, [owner.orgId])
    expect(await step('build'), 'built').toMatchObject({ state: 'done', unbuilt: false })

    const was = await h.db.get<{ id: string | null; secret: unknown }>(
      `SELECT modal_token_id AS id, modal_token_secret AS secret FROM org_sandbox WHERE org_id = $1`,
      [owner.orgId],
    )
    await h.db.run(
      `UPDATE org_sandbox SET provider = 'modal', modal_token_id = 'ak-test', modal_token_secret = '{}'
        WHERE org_id = $1`,
      [owner.orgId],
    )
    try {
      await h.db.run(
        `INSERT INTO harness_images (org_id, provider, bundle, status, how, started_at, finished_at, created_at)
         VALUES ($1, 'modal', 'b1', 'ok', 'build', ${ago(86400)}, ${ago(86400)}, ${ago(86400)})`,
        [owner.orgId],
      )
      expect(await step('harness'), 'in the Modal workspace').toMatchObject({
        state: 'skipped',
        how: 'build',
        provider: 'modal',
      })
    } finally {
      await h.db.run(
        `UPDATE org_sandbox SET provider = 'docker', modal_token_id = $2, modal_token_secret = $3 WHERE org_id = $1`,
        [owner.orgId, was!.id, was!.secret === null ? null : JSON.stringify(was!.secret)],
      )
    }
  })

  it('skips, for a later study, what an earlier one made: a second study on the same repo goes to its preps', async () => {
    await harnessImage('ok', ago(86400))
    await request({ status: 'done', at: ago(86400), steps: { base: { since: T, until: T, pulled: true } } })
    await version(1, 'ready', ago(86000))
    expect(await brief()).toEqual([
      'harness:skipped',
      'base:skipped',
      'tools:skipped',
      'build:skipped',
      'prep:waiting',
      'runs:waiting',
      'judging:waiting',
    ])
    await prep('s-step-1', 'ok', ago(3600))
    await prep('s-step-2', 'ok', ago(3600))
    expect(await step('prep'), 'prepared for another study').toMatchObject({ state: 'skipped', before: 2 })
  })

  it('shows a build that failed, the agent asked again, and a repo never built using the base image', async () => {
    await harnessImage('ok', ago(86400))
    await request({ status: 'done', at: later(1), steps: { base: { since: T, until: T, pulled: false } } })
    await version(1, 'failed', later(2))
    await request({ status: 'running', at: later(3), round: 2, steps: { agent: { since: await now() } } })
    expect(await brief()).toEqual([
      'harness:skipped',
      'base:skipped',
      'tools:done',
      'build:failed',
      'tools:running',
      'build:waiting',
      'prep:waiting',
      'runs:waiting',
      'judging:waiting',
    ])
    expect(await step('build', 1)).toMatchObject({ round: 2, since: null })
    expect(await step('tools', 1)).toMatchObject({ round: 2 })
    expect((await stepsOf()).defaultImage, 'still being written').toEqual([])
    await h.db.run(`UPDATE recipe_requests SET status = 'done', finished_at = now() WHERE round = 2 AND org_id = $1`, [
      owner.orgId,
    ])
    await version(2, 'failed', later(4))
    expect((await brief()).slice(4, 6)).toEqual(['tools:done', 'build:failed'])
    expect((await step('build', 1)).round).toBe(2)
    expect((await stepsOf()).defaultImage).toEqual(['acme/app'])
  })

  it('leaves out what was asked for its repo once its preps had begun: none of them waited on it', async () => {
    await harnessImage('ok', ago(86400))
    await request({ status: 'done', at: later(1), steps: { base: { since: T, until: T, pulled: true } } })
    await version(1, 'ready', later(2))
    await prep('s-step-1', 'running', later(3))
    await h.db.run(
      `INSERT INTO recipe_requests (org_id, reason, repos, status, created_at)
       VALUES ($1, 'asked', '["acme/app"]', 'running', ${later(4)})`,
      [owner.orgId],
    )
    expect(await brief()).toEqual([
      'harness:skipped',
      'base:done',
      'tools:done',
      'build:done',
      'prep:running',
      'runs:waiting',
      'judging:waiting',
    ])
  })

  it('has a Modal organization build its harness image, with no base image to download', async () => {
    await h.db.run(
      `UPDATE org_sandbox SET provider = 'modal', modal_token_id = 'ak-1', modal_token_secret = '{}' WHERE org_id = $1`,
      [owner.orgId],
    )
    try {
      await request({ status: 'running', at: later(1), steps: { agent: { since: await now() } } })
      expect(await brief()).toEqual([
        'harness:waiting',
        'tools:running',
        'build:waiting',
        'prep:waiting',
        'runs:waiting',
        'judging:waiting',
      ])
      expect(await step('harness')).toMatchObject({ how: 'build' })
    } finally {
      await h.db.run(
        `UPDATE org_sandbox SET provider = 'docker', modal_token_id = null, modal_token_secret = null WHERE org_id = $1`,
        [owner.orgId],
      )
    }
  })

  /** A graded run of a study's session, `ok` as the judge reads them; `reuses` makes it the study's keep of another. */
  const graded = (run: string, study: string, session: string, config: string, reuses?: string) =>
    h.db.run(
      `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness, status, score, reuses,
                              started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, 'claude-code', $6, $7, $8, now(), now())`,
      [owner.orgId, run, study, session, config, reuses ? 'reused' : 'ok', reuses ? null : 0.5, reuses ?? null],
    )
  /** A comparison of two runs, queued by `study`; `at` (an SQL time) is its claim, and its end once it has ended. */
  const comparison = (cmp: string, study: string, runs: [string, string], status: string, at: string | null) =>
    h.db.run(
      `INSERT INTO study_comparisons (org_id, id, study_id, session_id, run_a, run_b, side_a, side_b, judge_model,
                                     judge_version, status, started_at, finished_at)
       VALUES ($1, $2, $3, 's-step-1', $4, $5, 'a', 'b', 'j', 'v', $6, ${at ?? 'null::timestamptz'},
               CASE WHEN $6 IN ('ok', 'error') THEN ${at ?? 'null::timestamptz'} END)`,
      [owner.orgId, cmp, study, runs[0], runs[1], status],
    )
  const status = (study: string, to: string) =>
    h.db.run(`UPDATE studies SET status = $2 WHERE org_id = $1 AND id = $3`, [owner.orgId, to, study])

  it('judges the runs in pairs once they have all ended, timed from its first claim (AL-296)', async () => {
    const [a, b] = configs
    for (const s of ['s-step-1', 's-step-2']) {
      await graded(`srun_${s}_a`, id, s, a!.id)
      await graded(`srun_${s}_b`, id, s, b!.id)
    }
    await status(id, 'running')
    expect(await step('judging'), 'its runs ended, not yet moved on').toMatchObject({ state: 'waiting', since: null })

    await status(id, 'judging')
    await comparison('scmp_step_1', id, ['srun_s-step-1_a', 'srun_s-step-1_b'], 'queued', null)
    await comparison('scmp_step_2', id, ['srun_s-step-2_a', 'srun_s-step-2_b'], 'queued', null)
    expect(await step('judging')).toMatchObject({ state: 'waiting', comparisons: 2, done: 0, since: null })

    await h.db.run(`UPDATE study_comparisons SET status = 'running', started_at = ${later(1)} WHERE id = $1`, [
      'scmp_step_1',
    ])
    expect(await step('judging')).toMatchObject({ state: 'running', comparisons: 2, done: 0, until: null })
    await h.db.run(`UPDATE study_comparisons SET status = 'ok', finished_at = ${later(75)} WHERE id = $1`, [
      'scmp_step_1',
    ])
    await h.db.run(
      `UPDATE study_comparisons SET status = 'error', started_at = ${later(76)}, finished_at = ${later(150)}
        WHERE id = $1`,
      ['scmp_step_2'],
    )
    const judged = await step('judging')
    expect(judged).toMatchObject({ state: 'done', comparisons: 2, done: 1, failed: 1, reused: 0 })
    const took = Date.parse(judged.until) - Date.parse(judged.since)
    expect(took, 'from the first claim to the last end').toBeGreaterThanOrEqual(149_000)
    expect(took).toBeLessThan(150_000)

    await h.db.run(`UPDATE study_comparisons SET status = 'cancelled' WHERE id = $1`, ['scmp_step_1'])
    await h.db.run(`UPDATE study_comparisons SET status = 'error' WHERE id = $1`, ['scmp_step_2'])
    expect(await step('judging'), 'a cancelled one is no comparison of its').toMatchObject({
      state: 'failed',
      comparisons: 1,
      failed: 1,
    })
  })

  it('skips judging a pair an earlier study judged, when this one reuses both runs; or with nothing to compare', async () => {
    await status(id, 'done')
    expect(await step('judging'), 'no session with two graded runs').toMatchObject({
      state: 'skipped',
      comparisons: 0,
      reused: 0,
    })

    const earlier = (await create(owner, { ...PLANNING, label: 'judged before' })).json().study
    try {
      await h.db.run(
        `INSERT INTO study_sessions (org_id, study_id, session_id, kept, turns, touched, labelled_at, repo)
         VALUES ($1, $2, 's-step-1', true, 5, 2, now(), 'acme/app'), ($1, $2, 's-step-2', true, 5, 2, now(), 'acme/app')`,
        [owner.orgId, earlier.id],
      )
      const [a, b] = earlier.configs
      for (const s of ['s-step-1', 's-step-2']) {
        await graded(`srun_${s}_made_a`, earlier.id, s, a!.id)
        await graded(`srun_${s}_made_b`, earlier.id, s, b!.id)
        await graded(`srun_${s}_a`, id, s, configs[0]!.id, `srun_${s}_made_a`)
      }
      await graded('srun_s-step-1_b', id, 's-step-1', configs[1]!.id, 'srun_s-step-1_made_b')
      await comparison('scmp_made_1', earlier.id, ['srun_s-step-1_made_a', 'srun_s-step-1_made_b'], 'ok', ago(3600))
      expect(await step('judging')).toMatchObject({
        state: 'skipped',
        comparisons: 1,
        done: 1,
        reused: 1,
        since: null,
        until: null,
      })

      // One run of its own on the second session: a pair to judge, beside the one it reused.
      await graded('srun_s-step-2_b', id, 's-step-2', configs[1]!.id)
      await comparison('scmp_own_2', id, ['srun_s-step-2_made_a', 'srun_s-step-2_b'], 'ok', later(1))
      expect(await step('judging')).toMatchObject({ state: 'done', comparisons: 2, done: 2, reused: 1 })
    } finally {
      await h.db.run(`DELETE FROM study_runs WHERE org_id = $1 AND study_id = $2`, [owner.orgId, id])
      await h.db.run(`DELETE FROM studies WHERE org_id = $1 AND id = $2`, [owner.orgId, earlier.id])
    }
  })

  it('shows pairwise judging running while earlier sessions are judged beside tail runs (AL-368)', async () => {
    const [a, b] = configs
    await graded('srun_s-step-1_a', id, 's-step-1', a!.id)
    await graded('srun_s-step-1_b', id, 's-step-1', b!.id)
    await status(id, 'running')
    await comparison('scmp_early_1', id, ['srun_s-step-1_a', 'srun_s-step-1_b'], 'queued', null)
    expect(await step('judging'), 'queued behind runs, not yet claimed').toMatchObject({
      state: 'waiting',
      comparisons: 1,
      done: 0,
      since: null,
    })

    await h.db.run(`UPDATE study_comparisons SET status = 'running', started_at = ${later(1)} WHERE id = $1`, [
      'scmp_early_1',
    ])
    expect(await step('judging'), 'claimed while the study still runs').toMatchObject({
      state: 'running',
      comparisons: 1,
      done: 0,
      since: expect.any(String),
      until: null,
    })

    await h.db.run(`UPDATE study_comparisons SET status = 'ok', finished_at = ${later(40)} WHERE id = $1`, [
      'scmp_early_1',
    ])
    expect(await step('judging'), 'not done while s-step-2 still has runs to finish').toMatchObject({
      state: 'running',
      comparisons: 1,
      done: 1,
      until: null,
    })
  })
})

describe('a kept session waiting for its prep', () => {
  let id: string

  beforeAll(async () => {
    resetValidator()
    id = (await create(owner, { ...PLANNING, label: 'to wait' })).json().study.id
    await h.db.run(
      `INSERT INTO study_sessions (org_id, study_id, session_id, kept, dropped, turns, touched, labelled_at)
       VALUES ($1, $2, 's-wait', true, null, 5, 2, now())`,
      [owner.orgId, id],
    )
    // An earlier study's prep, from before references, and the one the mining service queued as this study kept it.
    await h.db.run(
      `INSERT INTO session_prep (org_id, session_id, version, status, reference)
       VALUES ($1, 's-wait', 1, 'ok', null), ($1, 's-wait', 5, 'queued', null)`,
      [owner.orgId],
    )
  })

  it("shows the queued prep, not an older version's", async () => {
    const { study } = (await read(owner, id)).json()
    expect(study.sessions).toEqual([
      expect.objectContaining({
        sessionId: 's-wait',
        prep: 'queued',
        prepError: null,
        reference: null,
        prepProgress: null,
      }),
    ])
  })

  it('shows the step a running prep is on, and nothing of it once the prep has ended (AL-274)', async () => {
    // What the worker writes (`study/prep.py` `Steps`), its time in its clock's seconds.
    const progressed = (status: string) =>
      h.db.run(
        `UPDATE session_prep SET status = $2, progress = $3, progress_at = '2026-11-17T12:00:00Z'
          WHERE org_id = $1 AND session_id = 's-wait' AND version = 5`,
        [owner.orgId, status, JSON.stringify({ step: 'reference', since: 1790000000.5 })],
      )
    try {
      await progressed('running')
      const [running] = (await read(owner, id)).json().study.sessions
      expect(running.prepProgress).toEqual({
        step: 'reference',
        since: new Date(1790000000500).toISOString(),
        at: '2026-11-17T12:00:00.000Z',
      })
      await progressed('ok')
      const [ended] = (await read(owner, id)).json().study.sessions
      expect(ended.prepProgress, 'what an ended prep last wrote stays unread').toBeNull()
    } finally {
      await h.db.run(
        `UPDATE session_prep SET status = 'queued', progress = null, progress_at = null
          WHERE org_id = $1 AND session_id = 's-wait' AND version = 5`,
        [owner.orgId],
      )
    }
  })
})

describe('reusing runs (AL-245)', () => {
  const TWO = {
    rules: [
      { match: PLAN, candidates: [SONNET] },
      { match: EXPLORE, candidates: [HAIKU] },
    ],
    default: [OPUS],
  }
  const ONE_MODEL = {
    ...PLANNING,
    rule: { rules: [{ match: PLAN, candidates: [SONNET] }], default: [OPUS] },
    baseline: { model: OPUS },
    sessions: 2,
  }
  const identities = async (id: string) =>
    (
      await h.db.all<{ identity: string }>(
        `SELECT identity FROM study_configs WHERE org_id = $1 AND study_id = $2 ORDER BY position`,
        [owner.orgId, id],
      )
    ).map((r) => r.identity)
  const made = async (payload: Record<string, unknown>) => {
    const res = await create(owner, payload)
    expect(res.statusCode).toBe(201)
    return res.json().study as {
      id: string
      label: string
      force: boolean
      configs: Array<{ id: string; label: string }>
    }
  }

  it("gives each config an identity: its model, or its draft's routing whatever it is served as, in any rule order", async () => {
    const one = await identities((await made({ ...PLANNING, rule: TWO, baseline: { model: OPUS } })).id)
    expect(one[0]).toBe(`model:${OPUS}`)
    expect(one[1]).toMatch(/^routing:[0-9a-f]{64}$/)
    const reversed = { ...TWO, rules: [...TWO.rules].reverse() }
    expect(await identities((await made({ ...PLANNING, rule: reversed, baseline: { model: OPUS } })).id)).toEqual(one)
    const other = await identities(
      (await made({ ...PLANNING, rule: { ...TWO, default: [SONNET] }, baseline: { model: OPUS } })).id,
    )
    expect(other[0]).toBe(one[0])
    expect(other[1]).not.toBe(one[1])
    // The base routing, frozen again by each study under a draft id of its own, is the same base.
    const [a, b] = [await identities((await made(PLANNING)).id), await identities((await made(PLANNING)).id)]
    expect(a[0]).toMatch(/^routing:/)
    expect(b).toEqual(a)
  })

  it('takes in an effort a config has (AL-270); one at the harness’s own keeps the identity it had', async () => {
    const plain = await identities((await made({ ...PLANNING, rule: TWO, baseline: { model: OPUS } })).id)
    const unset = { baseline: null, candidates: null }
    expect(
      await identities((await made({ ...PLANNING, rule: TWO, baseline: { model: OPUS }, effort: unset })).id),
    ).toEqual(plain)
    const high = { baseline: 'high', candidates: 'high' }
    const [one, two] = [
      await identities((await made({ ...PLANNING, rule: TWO, baseline: { model: OPUS }, effort: high })).id),
      await identities((await made({ ...PLANNING, rule: TWO, baseline: { model: OPUS }, effort: high })).id),
    ]
    expect(one).toEqual([`${plain[0]}|effort:high`, `${plain[1]}|effort:high`])
    expect(two).toEqual(one)
  })

  it('keeps whether it runs every config again, whatever was run before', async () => {
    expect((await made({ ...PLANNING, force: true })).force).toBe(true)
    expect((await made(PLANNING)).force).toBe(false)
    expect((await create(owner, { ...PLANNING, force: 'yes' })).statusCode).toBe(400)
  })

  it("reads a reused run as its own config's: done, not paid for, and left out of the runs it estimates", async () => {
    const first = await made({ ...ONE_MODEL, label: 'first' })
    const second = await made({ ...ONE_MODEL, label: 'second' })
    const [base1] = first.configs
    const [base2, sonnet2] = second.configs
    await h.db.run(
      `INSERT INTO study_sessions (org_id, study_id, session_id, kept, turns, touched, labelled_at)
       VALUES ($1, $2, 's-1', true, 10, 4, now()), ($1, $3, 's-1', true, 10, 4, now())`,
      [owner.orgId, first.id, second.id],
    )
    // What the mining service writes: the first study's run, and the second's keep of the same session.
    await h.db.run(
      `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness, status, seconds, agent_cost_usd,
                              replay_cost_usd, grade_cost_usd, score, verdict, finished_at)
       VALUES ($1, 'srun_made', $2, 's-1', $3, 'claude-code', 'ok', 300, 4.0, 2.0, 0.5, 0.6, 'partial', now())`,
      [owner.orgId, first.id, base1!.id],
    )
    await h.db.run(
      `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness, status, reuses, finished_at)
       VALUES ($1, 'srun_reuse', $2, 's-1', $3, 'claude-code', 'reused', 'srun_made', now())`,
      [owner.orgId, second.id, base2!.id],
    )
    await h.db.run(
      `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness)
       VALUES ($1, 'srun_own', $2, 's-1', $3, 'claude-code')`,
      [owner.orgId, second.id, sonnet2!.id],
    )

    const { study } = (await read(owner, second.id)).json()
    expect(study.sessions[0].runs).toEqual({
      [base2!.id]: expect.objectContaining({
        id: 'srun_made',
        status: 'ok',
        score: 0.6,
        costs: { agent: 4, support: 2, grade: 0.5 },
        reusedFrom: { studyId: first.id, studyLabel: 'first' },
      }),
      [sonnet2!.id]: expect.objectContaining({ id: 'srun_own', status: 'queued', reusedFrom: null }),
    })
    expect(study).toMatchObject({ runs: 2, runsDone: 1, runsReused: 1, runsFailed: 0, spentUsd: 0 })
    expect(study.results.stats).toEqual([
      { config: base2!.id, sessions: 1, meanScore: 0.6, costPerSession: 4, secondsPerSession: 300 },
    ])
    // 2 sessions × 2 configs, less the one it reuses
    expect(study.estimate.runs).toBe(3)
    const listed = (await as(h.app, owner, { method: 'GET', url: '/api/studies' })).json()
    expect(listed.studies.find((s: any) => s.id === second.id)).toMatchObject({ runsDone: 1, runsReused: 1 })
    expect(listed.studies.find((s: any) => s.id === first.id)).toMatchObject({ runsDone: 1, runsReused: 0 })

    // The second study's judge compared the reused run with its own candidate's: the run's page shows that too.
    await h.db.run(`UPDATE study_runs SET status = 'ok', score = 0.4 WHERE org_id = $1 AND id = 'srun_own'`, [
      owner.orgId,
    ])
    await h.db.run(
      `INSERT INTO study_comparisons (org_id, id, study_id, session_id, run_a, run_b, side_a, side_b, judge_model,
         judge_version, status, preference)
       VALUES ($1, 'scmp_reuse', $2, 's-1', 'srun_made', 'srun_own', $3, $4, 'j', 'v', 'ok', 'A_slightly')`,
      [owner.orgId, second.id, base2!.id, sonnet2!.id],
    )
    const { run } = (await as(h.app, owner, { method: 'GET', url: '/api/study-runs/srun_made' })).json()
    expect(run.studyId).toBe(first.id)
    expect(run.siblings).toEqual([
      {
        configId: base1!.id,
        role: 'baseline',
        label: base1!.label,
        position: 0,
        runId: 'srun_made',
        status: 'ok',
        score: 0.6,
        verdict: 'partial',
      },
      {
        configId: first.configs[1]!.id,
        role: 'candidate',
        label: first.configs[1]!.label,
        position: 1,
        runId: null,
        status: null,
        score: null,
        verdict: null,
      },
    ])
    const { run: inSecond } = (
      await as(h.app, owner, { method: 'GET', url: `/api/study-runs/srun_made?study=${second.id}` })
    ).json()
    expect(inSecond).toMatchObject({
      studyId: second.id,
      studyLabel: 'second',
      config: { id: base2!.id, role: 'baseline', label: base2!.label },
      siblings: [
        {
          configId: base2!.id,
          role: 'baseline',
          label: base2!.label,
          position: 0,
          runId: 'srun_made',
          status: 'ok',
          score: 0.6,
          verdict: 'partial',
        },
        {
          configId: sonnet2!.id,
          role: 'candidate',
          label: sonnet2!.label,
          position: 1,
          runId: 'srun_own',
          status: 'ok',
          score: 0.4,
          verdict: null,
        },
      ],
    })
    expect(run.comparisons).toEqual([
      expect.objectContaining({
        id: 'scmp_reuse',
        study: { id: second.id, label: 'second' },
        other: { config: sonnet2!.id, label: sonnet2!.label, run: 'srun_own' },
        side: 'A',
        preference: 'slightly',
      }),
    ])
  })
})

describe('cancelling a study', () => {
  it('stops its queued runs and retires its drafts; once', async () => {
    const { study } = (await create(owner, { ...PLANNING, label: 'to cancel' })).json()
    await h.db.run(`INSERT INTO study_sessions (org_id, study_id, session_id, kept) VALUES ($1, $2, 's-1', true)`, [
      owner.orgId,
      study.id,
    ])
    await h.db.run(
      `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness)
       VALUES ($1, 'srun_q', $2, 's-1', $3, 'claude-code')`,
      [owner.orgId, study.id, study.configs[0].id],
    )
    expect((await cancel(member, study.id)).statusCode).toBe(403)
    expect((await cancel(rival, study.id)).statusCode).toBe(404)

    const res = await cancel(owner, study.id)
    expect(res.statusCode).toBe(200)
    const read_ = (await read(owner, study.id)).json().study
    expect(read_.status).toBe('cancelled')
    const run = await h.db.get<{ status: string }>(
      `SELECT status FROM study_runs WHERE org_id = $1 AND id = 'srun_q'`,
      [owner.orgId],
    )
    expect(run!.status).toBe('cancelled')
    const live = await h.db.all(
      `SELECT d.id FROM routing_drafts d
        WHERE d.org_id = $1 AND d.retired_at IS NULL
          AND (d.id = $2 OR d.id IN (SELECT draft_id FROM study_configs WHERE org_id = $1 AND study_id = $3))`,
      [owner.orgId, study.baseDraftId, study.id],
    )
    expect(live).toHaveLength(0)

    expect((await cancel(owner, study.id)).statusCode).toBe(404)
  })

  it('retires a one-model study’s drafts, which hold no base', async () => {
    const { study } = (await create(owner, { ...PLANNING, label: 'to cancel', baseline: { model: OPUS } })).json()
    expect((await cancel(owner, study.id)).statusCode).toBe(200)
    const live = await h.db.all(
      `SELECT d.id FROM routing_drafts d
        WHERE d.org_id = $1 AND d.retired_at IS NULL
          AND d.id IN (SELECT draft_id FROM study_configs WHERE org_id = $1 AND study_id = $2)`,
      [owner.orgId, study.id],
    )
    expect(live).toHaveLength(0)
  })

  it("stops a judging study's queued comparisons", async () => {
    const { study } = (await create(owner, { ...PLANNING, label: 'judging' })).json()
    await h.db.run(`INSERT INTO study_sessions (org_id, study_id, session_id, kept) VALUES ($1, $2, 's-1', true)`, [
      owner.orgId,
      study.id,
    ])
    for (const [id, config] of [
      ['srun_ja', study.configs[0].id],
      ['srun_jb', study.configs[1].id],
    ]) {
      await h.db.run(
        `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness, status)
         VALUES ($1, $2, $3, 's-1', $4, 'claude-code', 'ok')`,
        [owner.orgId, id, study.id, config],
      )
    }
    await h.db.run(
      `INSERT INTO study_comparisons (org_id, id, study_id, session_id, run_a, run_b, side_a, side_b, judge_model,
         judge_version) VALUES ($1, 'scmp_cancel', $2, 's-1', 'srun_ja', 'srun_jb', $3, $4, 'j', 'v')`,
      [owner.orgId, study.id, study.configs[0].id, study.configs[1].id],
    )
    await h.db.run(`UPDATE studies SET status = 'judging' WHERE org_id = $1 AND id = $2`, [owner.orgId, study.id])

    expect((await cancel(owner, study.id)).statusCode).toBe(200)
    expect((await read(owner, study.id)).json().study.status).toBe('cancelled')
    const cmp = await h.db.get<{ status: string }>(
      `SELECT status FROM study_comparisons WHERE org_id = $1 AND id = 'scmp_cancel'`,
      [owner.orgId],
    )
    expect(cmp!.status).toBe('cancelled')
  })
})

describe('sessions chosen by hand (AL-258)', () => {
  beforeAll(async () => {
    // Not a study's to run: a replay's own session, and one not rebuilt yet.
    await session(owner.orgId, 's-synthetic', '2026-11-03T10:00:00Z', 1)
    await h.db.run(`UPDATE sessions SET synthetic = 'mining' WHERE org_id = $1 AND session_id = 's-synthetic'`, [
      owner.orgId,
    ])
    await h.db.run(
      `INSERT INTO sessions (org_id, session_id, source, first_request_at, last_request_at, started_at)
       VALUES ($1, 's-unbuilt', 'claude-code', now(), now(), now())`,
      [owner.orgId],
    )
  })

  const rows = (id: string) =>
    h.db.all<{ session_id: string; chosen: boolean; labelled_at: Date | null }>(
      `SELECT session_id, chosen, labelled_at FROM study_sessions WHERE org_id = $1 AND study_id = $2
        ORDER BY session_id`,
      [owner.orgId, id],
    )

  it('writes them with the study, unlabelled, wherever they started; the rest it picks at random', async () => {
    const res = await create(owner, {
      ...PLANNING,
      since: '2026-10-15T00:00:00Z',
      sessions: 1,
      chosen: ['s-2', 's-0', 's-2'],
    })
    expect(res.statusCode).toBe(201)
    const { study } = res.json()
    expect(study).toMatchObject({ sessionsWanted: 3, sessionsChosen: 2 })
    expect(await rows(study.id)).toEqual([
      { session_id: 's-0', chosen: true, labelled_at: null },
      { session_id: 's-2', chosen: true, labelled_at: null },
    ])
    const row = await h.db.get<{ n: number }>(
      `SELECT sessions_wanted AS n FROM studies WHERE org_id = $1 AND id = $2`,
      [owner.orgId, study.id],
    )
    expect(row!.n).toBe(1)
  })

  it('can be all of its sessions, with none at random', async () => {
    const res = await create(owner, { ...PLANNING, sessions: 0, chosen: ['s-1'] })
    expect(res.statusCode).toBe(201)
    expect(res.json().study).toMatchObject({ sessionsWanted: 1, sessionsChosen: 1 })
  })

  it('refuses a study with no session at all', async () => {
    const res = await create(owner, { ...PLANNING, sessions: 0 })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/no sessions/)
  })

  it('refuses a session a study cannot run, naming each and why, and writes nothing', async () => {
    const [studies, drafts] = [await count('studies', owner.orgId), await count('routing_drafts', owner.orgId)]
    const res = await create(owner, {
      ...PLANNING,
      chosen: ['s-1', 's-3', 's-synthetic', 's-unbuilt', 's-nope'],
    })
    expect(res.statusCode).toBe(400)
    const { error } = res.json()
    expect(error).toContain('s-3 (run in hermes, which replay does not run)')
    expect(error).toContain('s-synthetic (a replay’s own session)')
    expect(error).toContain('s-unbuilt (not rebuilt yet)')
    expect(error).toContain('s-nope (no such session)')
    expect(error).not.toContain('s-1')
    expect(h.validator.seen).toHaveLength(0)
    expect(await count('studies', owner.orgId)).toBe(studies)
    expect(await count('routing_drafts', owner.orgId)).toBe(drafts)
  })

  it('refuses another organization’s session as one there is not', async () => {
    await session(rival.orgId, 's-rival', '2026-11-01T10:00:00Z', 1)
    const res = await create(owner, { ...PLANNING, chosen: ['s-rival'] })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('s-rival (no such session)')
  })

  it('counts them toward the runs a study makes at most', async () => {
    // Three configs, the baseline included: 333 sessions are 999 runs, and one more is past the limit.
    expect((await create(owner, { ...PLANNING, sessions: 333, chosen: ['s-1'] })).statusCode).toBe(400)
  })

  /** What the organization's runs so far, the other tests' here, say a replay costs of its original. */
  const learned = async () => (await options(owner)).json().planning.replayFactor as number

  it('marks a kept one chosen, and estimates from their own costs before any session is kept', async () => {
    const { study } = (
      await create(owner, { ...PLANNING, since: '2026-10-15T00:00:00Z', sessions: 1, chosen: ['s-0'] })
    ).json()
    // s-0 at $9, and one at random at the range's mean (s-1 and s-2: $2): $5.50 a session, 2 sessions × 3 configs,
    // each a replay's share of that.
    expect(study.estimate.runs).toBe(6)
    expect(study.estimate.agentsUsd).toBeCloseTo(33 * (await learned()))
    await h.db.run(
      `UPDATE study_sessions SET kept = true, turns = 4, touched = 0, labelled_at = now()
        WHERE org_id = $1 AND study_id = $2`,
      [owner.orgId, study.id],
    )
    const read_ = (await read(owner, study.id)).json().study
    expect(read_.sessions).toEqual([expect.objectContaining({ sessionId: 's-0', chosen: true, touched: 0 })])
  })

  it('prices a chosen session’s own tokens before it is kept as after, wherever it started', async () => {
    const models_ = { rule: { rules: [], default: [SONNET] }, baseline: { model: OPUS } }
    // Nothing else is in the range, so s-0 is all there is to price.
    const range = { since: '2020-01-01T00:00:00Z', until: '2020-01-02T00:00:00Z' }
    const { study } = (await create(owner, { ...PLANNING, ...models_, ...range, sessions: 0, chosen: ['s-0'] })).json()
    await h.db.run(
      `UPDATE sessions SET tok_input = 100, tok_output = 0, tok_cache_read = 0, tok_cache_create_5m = 0,
              tok_cache_create_1h = 0 WHERE org_id = $1 AND session_id = 's-0'`,
      [owner.orgId],
    )
    const shown = async () => (await read(owner, study.id)).json().study
    try {
      h.validator.prices = { [OPUS]: 0.1, [SONNET]: 0.01 }
      const before = await shown()
      expect(before.sessionMix.tokens.input).toBe(100)
      expect(before.estimate.agentsUsd).toBeCloseTo((100 * 0.1 + 100 * 0.01) * (await learned()))
      await h.db.run(
        `UPDATE study_sessions SET kept = true, turns = 4, touched = 0, labelled_at = now()
          WHERE org_id = $1 AND study_id = $2`,
        [owner.orgId, study.id],
      )
      expect((await shown()).estimate.agentsUsd).toBeCloseTo(before.estimate.agentsUsd)
    } finally {
      h.validator.prices = {}
    }
  })

  it('estimates at each model’s prices for the sessions’ own tokens, then by what its finished runs cost', async () => {
    const models_ = { rule: { rules: [], default: [SONNET, HAIKU] }, baseline: { model: OPUS } }
    const { study } = (await create(owner, { ...PLANNING, ...models_, sessions: 0, chosen: ['s-0', 's-1'] })).json()
    const configs = study.configs as Array<{ id: string; model: string | null }>
    await h.db.run(
      `UPDATE study_sessions SET kept = true, turns = 4, touched = 0, labelled_at = now()
        WHERE org_id = $1 AND study_id = $2`,
      [owner.orgId, study.id],
    )
    await h.db.run(`UPDATE studies SET status = 'running' WHERE org_id = $1 AND id = $2`, [owner.orgId, study.id])
    await h.db.run(
      `UPDATE sessions SET tok_input = 100, tok_output = 0, tok_cache_read = 0, tok_cache_create_5m = 0,
              tok_cache_create_1h = 0 WHERE org_id = $1 AND session_id IN ('s-0', 's-1')`,
      [owner.orgId],
    )
    const costs = await h.db.all<{ usd: string }>(
      `SELECT cost_usd AS usd FROM sessions WHERE org_id = $1 AND session_id IN ('s-0', 's-1')`,
      [owner.orgId],
    )
    const original = costs.reduce((n, c) => n + Number(c.usd), 0)
    const estimate = async () => (await read(owner, study.id)).json().study.estimate
    try {
      // The sessions' 200 tokens: as much as they cost on Opus, half of it on Sonnet, and Haiku has no price.
      h.validator.prices = { [OPUS]: original / 200, [SONNET]: original / 400 }
      const before = await estimate()
      expect(before.runs).toBe(6)
      expect(before.agentsUsd).toBeCloseTo(original * 2.5 * (await learned()))

      // Every run done at $1: what they cost, and nothing left to estimate.
      for (const c of configs)
        for (const s of ['s-0', 's-1'])
          await h.db.run(
            `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness, status, agent_cost_usd,
                                     replay_cost_usd, grade_cost_usd)
             VALUES ($1, $2, $3, $4, $5, 'claude-code', 'ok', 1, 0.25, 0.25)`,
            [owner.orgId, `srun_est_${c.id}_${s}`, study.id, s, c.id],
          )
      const runs = 2 * configs.length
      expect(await estimate()).toMatchObject({ runs, agentsUsd: runs, totalUsd: runs * 1.5, lowUsd: runs * 1.5 })

      // Cheap runs lower their own study's estimate, never the next one's.
      await h.db.run(`UPDATE study_runs SET agent_cost_usd = 0.01 WHERE org_id = $1 AND study_id = $2`, [
        owner.orgId,
        study.id,
      ])
      expect(await learned()).toBe(REPLAY_FACTOR)
    } finally {
      h.validator.prices = {}
      await h.db.run(`DELETE FROM study_runs WHERE org_id = $1 AND study_id = $2`, [owner.orgId, study.id])
    }
  })

  it('offers the sessions a study can run to choose from, wherever they started', async () => {
    const res = await as(h.app, owner, { method: 'GET', url: '/api/sessions?runnable=1' })
    expect(res.statusCode).toBe(200)
    const ids = res.json().sessions.map((s: { id: string }) => s.id)
    expect(ids).toEqual(['s-2', 's-1', 's-0'])
    const all = (await as(h.app, owner, { method: 'GET', url: '/api/sessions' })).json().sessions
    expect(all.map((s: { id: string }) => s.id)).toContain('s-3')
  })
})

describe('adding to a study (AL-286)', () => {
  let adder: Session
  const addSessions = (who: Session, id: string, payload: Record<string, unknown>) =>
    as(h.app, who, { method: 'POST', url: `/api/studies/${id}/sessions`, payload })
  const addConfigs = (who: Session, id: string, payload: Record<string, unknown>) =>
    as(h.app, who, { method: 'POST', url: `/api/studies/${id}/configs`, payload })
  const addOptions = (who: Session, id: string) => as(h.app, who, { method: 'GET', url: `/api/studies/${id}/options` })
  const studyRow = (id: string) =>
    h.db.get<{
      status: string
      attempts: number
      claimed_at: Date | null
      finished_at: Date | null
      sessions_wanted: number
    }>(`SELECT status, attempts, claimed_at, finished_at, sessions_wanted FROM studies WHERE org_id = $1 AND id = $2`, [
      adder.orgId,
      id,
    ])
  const sessionRows = (id: string) =>
    h.db.all<{ session_id: string; chosen: boolean; kept: boolean | null; labelled_at: Date | null }>(
      `SELECT session_id, chosen, kept, labelled_at FROM study_sessions WHERE org_id = $1 AND study_id = $2
        ORDER BY session_id`,
      [adder.orgId, id],
    )
  const VERSIONS = `INSERT INTO mining_versions (name, version) VALUES ('study_prep', 19), ('study_grade', 2)
                    ON CONFLICT (name) DO UPDATE SET version = excluded.version`

  beforeAll(async () => {
    resetValidator()
    adder = await signup(h.app, { email: 'owner@adding-studies.test', orgName: 'Adding Co' })
    await setUp(adder)
    await session(adder.orgId, 'a-1', '2026-11-01T10:00:00Z', 1)
    await session(adder.orgId, 'a-2', '2026-11-02T10:00:00Z', 2)
    await session(adder.orgId, 'a-3', '2026-11-03T10:00:00Z', 3)
    // What the replay loop writes as it starts: the versions it makes runs at.
    await h.db.run(VERSIONS)
  })

  type Made = { id: string; configs: Array<{ id: string; label: string }> }

  /** A study as the mining service leaves one done: `kept` kept, each config's run of them ok at `versions`, rated. */
  async function done(payload: Record<string, unknown>, kept: string[], versions = { prep: 19, grade: 2 }) {
    const res = await create(adder, { since: '2026-10-15T00:00:00Z', ...payload })
    expect(res.statusCode).toBe(201)
    const study = res.json().study as Made
    for (const s of kept) {
      await h.db.run(
        `INSERT INTO study_sessions (org_id, study_id, session_id, kept, turns, touched, labelled_at)
         VALUES ($1, $2, $3, true, 4, 2, now())`,
        [adder.orgId, study.id, s],
      )
      for (const c of study.configs) {
        await h.db.run(
          `INSERT INTO study_runs (org_id, id, study_id, session_id, config_id, harness, status, score,
                                  prep_version, grade_version, finished_at)
           VALUES ($1, $2, $3, $4, $5, 'claude-code', 'ok', 0.5, $6, $7, now())`,
          [adder.orgId, `srun_${s}_${c.id}`, study.id, s, c.id, versions.prep, versions.grade],
        )
      }
    }
    await h.db.run(
      `UPDATE studies SET status = 'done', attempts = 2, finished_at = now(), rated_at = now()
        WHERE org_id = $1 AND id = $2`,
      [adder.orgId, study.id],
    )
    return study
  }

  describe('sessions', () => {
    it('adds sessions chosen by hand and more at random, and picks again', async () => {
      const study = await done({ ...PLANNING, sessions: 1 }, ['a-1'])
      const res = await addSessions(adder, study.id, { chosen: ['a-2', 'a-2'], sessions: 2 })
      expect(res.statusCode).toBe(200)
      expect(res.json().study).toMatchObject({ status: 'selecting', sessionsWanted: 4, sessionsChosen: 1 })
      expect(await studyRow(study.id)).toEqual({
        status: 'selecting',
        attempts: 0,
        claimed_at: null,
        finished_at: null,
        sessions_wanted: 3,
      })
      expect(await sessionRows(study.id)).toEqual([
        expect.objectContaining({ session_id: 'a-1', kept: true }),
        { session_id: 'a-2', chosen: true, kept: null, labelled_at: null },
      ])
    })

    it('takes a session it dropped back as chosen, and refuses one it holds', async () => {
      const study = await done({ ...PLANNING, sessions: 1 }, ['a-1'])
      await h.db.run(
        `INSERT INTO study_sessions (org_id, study_id, session_id, kept, dropped, turns, touched, labelled_at)
         VALUES ($1, $2, 'a-3', false, 'untouched', 3, 0, now())`,
        [adder.orgId, study.id],
      )
      const held = await addSessions(adder, study.id, { chosen: ['a-1'], sessions: 0 })
      expect(held.statusCode).toBe(400)
      expect(held.json().error).toMatch(/a-1/)
      expect((await studyRow(study.id))!.status).toBe('done')

      expect((await addSessions(adder, study.id, { chosen: ['a-3'], sessions: 0 })).statusCode).toBe(200)
      expect((await sessionRows(study.id)).find((r) => r.session_id === 'a-3')).toEqual({
        session_id: 'a-3',
        chosen: true,
        kept: null,
        labelled_at: null,
      })
    })

    it('refuses a session a study cannot run, and asking for none, and writes nothing', async () => {
      const study = await done({ ...PLANNING, sessions: 1 }, ['a-1'])
      const res = await addSessions(adder, study.id, { chosen: ['nope'], sessions: 1 })
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toMatch(/nope \(no such session\)/)
      expect((await addSessions(adder, study.id, { chosen: [], sessions: 0 })).statusCode).toBe(400)
      expect(await studyRow(study.id)).toMatchObject({ status: 'done', sessions_wanted: 1 })
    })

    it('counts the sessions it adds toward the runs a study makes at most', async () => {
      // Three configs: 5 sessions wanted and 328 more are 999 runs; 329 more is past the limit.
      const study = await done({ ...PLANNING, sessions: 5 }, ['a-1'])
      expect((await addSessions(adder, study.id, { sessions: 329 })).statusCode).toBe(400)
      expect((await addSessions(adder, study.id, { sessions: 328 })).statusCode).toBe(200)
    })
  })

  describe('configs', () => {
    it("adds each new combination as a draft on the study's own routing settings, at its candidates' effort", async () => {
      const study = await done({ ...PLANNING, effort: { baseline: 'high', candidates: 'max' } }, ['a-1'])
      // Published since: settings the study's drafts were not made with.
      await publishSnapshot(h.db, {
        orgId: adder.orgId,
        compiled: { ...COMPILED, routing: { ...COMPILED.routing, switch_threshold: 0.9 } },
        publishedBy: adder.userId,
        label: null,
      })
      try {
        resetValidator()
        const res = await addConfigs(adder, study.id, {
          rule: { rules: [{ match: IMPLEMENT, candidates: [SONNET, HAIKU] }], default: [OPUS] },
        })
        expect(res.statusCode).toBe(200)
        const read_ = res.json().study
        expect(read_.status).toBe('selecting')
        expect(read_.configs.map((c: any) => [c.role, c.label, c.effort])).toEqual([
          ['baseline', 'Base routing · effort high', 'high'],
          ['candidate', `coding:plan: ${SONNET} · default: ${OPUS} · effort max`, 'max'],
          ['candidate', `coding:plan: ${HAIKU} · default: ${OPUS} · effort max`, 'max'],
          ['candidate', `coding:implement: ${SONNET} · default: ${OPUS} · effort max`, 'max'],
          ['candidate', `coding:implement: ${HAIKU} · default: ${OPUS} · effort max`, 'max'],
        ])
        expect(read_.configs[3].lists).toEqual({ default: [OPUS], rules: [{ match: IMPLEMENT, models: [SONNET] }] })
        expect(read_.configs[0].lists).toEqual({ default: [OPUS], rules: COMPILED.routing.rules })
        const sent = h.validator.seen.map((d) => (d as Record<string, any>).routing)
        expect(sent).toHaveLength(2)
        for (const routing of sent) {
          expect(routing.model_id).toMatch(/^tuneloop-auto-[0-9a-z]{8}$/)
          expect(routing).not.toHaveProperty('switch_threshold')
        }
        expect(await studyRow(study.id)).toMatchObject({ status: 'selecting', attempts: 0, finished_at: null })
      } finally {
        await publishSnapshot(h.db, { orgId: adder.orgId, compiled: COMPILED, publishedBy: adder.userId, label: null })
      }
    })

    it('leaves out a config the study runs already, and refuses when that leaves none', async () => {
      const study = await done({ ...PLANNING, baseline: { model: OPUS } }, ['a-1'])
      const same = await addConfigs(adder, study.id, {
        rule: { rules: [{ match: PLAN, candidates: [SONNET] }], default: [OPUS] },
      })
      expect(same.statusCode).toBe(400)
      expect(same.json().error).toMatch(/already/)
      const res = await addConfigs(adder, study.id, {
        rule: { rules: [{ match: PLAN, candidates: [SONNET, OPUS] }], default: [OPUS] },
      })
      expect(res.statusCode).toBe(200)
      expect(res.json().study.configs.map((c: any) => c.label)).toEqual([
        OPUS,
        `coding:plan: ${SONNET} · default: ${OPUS}`,
        `coding:plan: ${HAIKU} · default: ${OPUS}`,
        `coding:plan: ${OPUS} · default: ${OPUS}`,
      ])
    })

    it("adds models alone as themselves, with no draft, and leaves out the baseline's", async () => {
      const study = await done(
        { label: 'models', rule: { rules: [], default: [SONNET] }, baseline: { model: OPUS }, sessions: 1 },
        ['a-1'],
      )
      resetValidator()
      const res = await addConfigs(adder, study.id, { rule: { rules: [], default: [HAIKU, SONNET, OPUS] } })
      expect(res.statusCode).toBe(200)
      const added = res.json().study.configs.slice(2)
      expect(added).toEqual([expect.objectContaining({ model: HAIKU, draftId: null, lists: null })])
      expect(h.validator.seen).toHaveLength(0)
    })

    it('refuses configs for a study whose runs were made at older versions, but not sessions', async () => {
      const rule = { rules: [], default: [HAIKU] }
      const one = { ...PLANNING, baseline: { model: OPUS } }
      for (const versions of [
        { prep: 18, grade: 2 },
        { prep: 19, grade: 1 },
      ]) {
        const study = await done(one, ['a-1'], versions)
        const res = await addConfigs(adder, study.id, { rule })
        expect(res.statusCode).toBe(409)
        expect(res.json().error).toMatch(/Benchmark setup has changed since this study was run/)
        expect((await read(adder, study.id)).json().study.configs).toHaveLength(3)
        expect((await addOptions(adder, study.id)).json().configsRefused).toMatch(
          /Benchmark setup has changed since this study was run/,
        )
        expect((await addSessions(adder, study.id, { sessions: 1 })).statusCode).toBe(200)
      }
      // Before the mining service has said which versions it runs, it can't be told.
      const study = await done(one, ['a-1'])
      await h.db.run(`DELETE FROM mining_versions`)
      try {
        expect((await addConfigs(adder, study.id, { rule })).statusCode).toBe(409)
      } finally {
        await h.db.run(VERSIONS)
      }
      expect((await addConfigs(adder, study.id, { rule })).statusCode).toBe(200)
    })

    it("counts the configs it adds toward a study's limits", async () => {
      // Two candidates, and eight more past the eight a study runs besides its baseline.
      const study = await done({ ...PLANNING, baseline: { model: OPUS } }, ['a-1'])
      const res = await addConfigs(adder, study.id, {
        rule: {
          rules: [
            { match: IMPLEMENT, candidates: [SONNET, HAIKU] },
            { match: EXPLORE, candidates: [SONNET, HAIKU] },
          ],
          default: [OPUS, SONNET],
        },
      })
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toMatch(/at most 8/)
    })
  })

  it('offers what adding to it can take: the sessions in its range it has not looked at yet', async () => {
    const study = await done({ ...PLANNING, sessions: 1 }, ['a-1'])
    const res = await addOptions(adder, study.id)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      models: [HAIKU, OPUS, SONNET],
      sessions: { pickable: 3, meanCostUsd: 2 },
      sessionsLeft: 2,
      configsRefused: null,
    })
  })

  it('refuses a cancelled or failed study, and is for owners and admins of its organization', async () => {
    const study = await done({ ...PLANNING, sessions: 1 }, ['a-1'])
    const invited = await inviteAndAccept(h.app, adder, { email: 'member@adding-studies.test', role: 'member' })
    const rule = { rules: [], default: [HAIKU] }
    expect((await addSessions(invited, study.id, { sessions: 1 })).statusCode).toBe(403)
    expect((await addConfigs(invited, study.id, { rule })).statusCode).toBe(403)
    expect((await addOptions(invited, study.id)).statusCode).toBe(403)
    expect((await addSessions(owner, study.id, { sessions: 1 })).statusCode).toBe(404)
    expect((await addConfigs(owner, study.id, { rule })).statusCode).toBe(404)
    expect((await addOptions(owner, study.id)).statusCode).toBe(404)
    for (const status of ['cancelled', 'failed']) {
      await h.db.run(`UPDATE studies SET status = $3 WHERE org_id = $1 AND id = $2`, [adder.orgId, study.id, status])
      expect((await addSessions(adder, study.id, { sessions: 1 })).statusCode).toBe(409)
      expect((await addConfigs(adder, study.id, { rule })).statusCode).toBe(409)
    }
  })

  describe('skipping long sessions under random sampling', () => {
    it('defaults maxMessages to 15 when sampling at random, allows editing or disabling it, and ignores it for chosen-only studies', async () => {
      const byDefault = await create(adder, { ...PLANNING, sessions: 3 })
      expect(byDefault.statusCode).toBe(201)
      expect(byDefault.json().study.maxMessages).toBe(15)

      const custom = await create(adder, { ...PLANNING, sessions: 3, maxMessages: 25 })
      expect(custom.statusCode).toBe(201)
      expect(custom.json().study.maxMessages).toBe(25)

      const unchecked = await create(adder, { ...PLANNING, sessions: 3, maxMessages: null })
      expect(unchecked.statusCode).toBe(201)
      expect(unchecked.json().study.maxMessages).toBeNull()

      const chosenOnly = await create(adder, { ...PLANNING, sessions: 0, chosen: ['a-1'] })
      expect(chosenOnly.statusCode).toBe(201)
      expect(chosenOnly.json().study.maxMessages).toBeNull()

      for (const bad of [0, -5, 1.5]) {
        const refused = await create(adder, { ...PLANNING, sessions: 2, maxMessages: bad })
        expect(refused.statusCode).toBe(400)
      }
    })

    it('reports how many sessions were skipped for length on the study read and in add-session options', async () => {
      const study = await done({ ...PLANNING, sessions: 1, maxMessages: 15 }, ['a-1'])
      await h.db.run(
        `INSERT INTO study_sessions (org_id, study_id, session_id, kept, dropped, turns, touched, labelled_at)
         VALUES ($1, $2, 'a-2', false, 'too_long', 20, 0, now()),
                ($1, $2, 'a-3', false, 'too_long', 33, 0, now())`,
        [adder.orgId, study.id],
      )

      const readRes = await read(adder, study.id)
      expect(readRes.statusCode).toBe(200)
      expect(readRes.json().study).toMatchObject({
        maxMessages: 15,
        dropped: { too_long: 2 },
      })

      const optsRes = await addOptions(adder, study.id)
      expect(optsRes.statusCode).toBe(200)
      expect(optsRes.json()).toMatchObject({
        sessionsLeft: 0,
        tooLongTurns: [20, 33],
      })
    })

    it('updates maxMessages when adding random sessions and returns newly eligible too_long sessions to the pool', async () => {
      const study = await done({ ...PLANNING, sessions: 1, maxMessages: 15 }, ['a-1'])
      await h.db.run(
        `INSERT INTO study_sessions (org_id, study_id, session_id, kept, dropped, turns, touched, labelled_at)
         VALUES ($1, $2, 'a-2', false, 'too_long', 20, 0, now()),
                ($1, $2, 'a-3', false, 'too_long', 33, 0, now())`,
        [adder.orgId, study.id],
      )

      // Adding chosen-only sessions does not disturb maxMessages, and can hand-pick a too_long session.
      const chosenAdd = await addSessions(adder, study.id, { chosen: ['a-3'], sessions: 0 })
      expect(chosenAdd.statusCode).toBe(200)
      expect(chosenAdd.json().study.maxMessages).toBe(15)
      expect((await sessionRows(study.id)).find((r) => r.session_id === 'a-3')).toEqual({
        session_id: 'a-3',
        chosen: true,
        kept: null,
        labelled_at: null,
      })

      // Reset a-3 back to too_long to test raising and clearing the random cap.
      await h.db.run(
        `UPDATE study_sessions SET chosen = false, kept = false, dropped = 'too_long', turns = 33, touched = 0,
                labelled_at = now()
          WHERE org_id = $1 AND study_id = $2 AND session_id = 'a-3'`,
        [adder.orgId, study.id],
      )

      // Raising maxMessages to 25 releases a-2 (20 turns) back to the random pool while keeping a-3 (33 turns) skipped.
      const raised = await addSessions(adder, study.id, { chosen: [], sessions: 1, maxMessages: 25 })
      expect(raised.statusCode).toBe(200)
      expect(raised.json().study.maxMessages).toBe(25)
      expect((await sessionRows(study.id)).map((r) => r.session_id)).toEqual(['a-1', 'a-3'])

      // Unchecking maxMessages (null) releases the remaining too_long session a-3 too.
      const cleared = await addSessions(adder, study.id, { chosen: [], sessions: 1, maxMessages: null })
      expect(cleared.statusCode).toBe(200)
      expect(cleared.json().study.maxMessages).toBeNull()
      expect((await sessionRows(study.id)).map((r) => r.session_id)).toEqual(['a-1'])
    })
  })
})
