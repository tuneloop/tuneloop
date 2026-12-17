/**
 * First-run admin onboarding state and status routes (`docs/internal/onboarding.md` §5).
 *
 * Verifies:
 * - Role gates (`owner` and `admin` allowed; `team-lead` and `member` 403; unauthenticated 401).
 * - Organization isolation across uploads, imported sessions, repo bundles, and captured requests.
 * - State transitions (`in_progress` -> `skipped` -> `in_progress` -> `completed`), reflected on `/api/auth/me`.
 * - Creating a study (`POST /api/studies`) automatically completes onboarding for a `skipped` or `in_progress` org.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createKey,
  publishSnapshot,
  recordRepoBundle,
  recordUpload,
  saveSandboxSetup,
  writeImportedSession,
} from '@tuneloop/cp-store'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let lead: Session
let member: Session
let rival: Session

beforeAll(async () => {
  h = await createHarness({ publicGatewayUrl: 'http://localhost:4318' })
  owner = await signup(h.app, { email: 'owner@onboard.test', orgName: 'Onboard Co' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@onboard.test', role: 'admin' })
  lead = await inviteAndAccept(h.app, owner, { email: 'lead@onboard.test', role: 'team-lead' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@onboard.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-onboard.test', orgName: 'Rival Onboard Co' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

describe('authorization and isolation', () => {
  it('refuses unauthenticated callers, members, and team leads', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/api/onboarding/status' })).statusCode).toBe(401)
    for (const who of [member, lead]) {
      expect((await as(h.app, who, { method: 'GET', url: '/api/onboarding/status' })).statusCode).toBe(403)
      expect((await as(h.app, who, { method: 'POST', url: '/api/onboarding/skip' })).statusCode).toBe(403)
      expect((await as(h.app, who, { method: 'POST', url: '/api/onboarding/complete' })).statusCode).toBe(403)
      expect((await as(h.app, who, { method: 'POST', url: '/api/onboarding/resume' })).statusCode).toBe(403)
    }
  })

  it('reports accurate import and capture counts scoped strictly to the viewer organization', async () => {
    const ownerKey = (await createKey(h.db, {
      orgId: owner.orgId,
      userId: owner.userId,
      name: 'Import',
      expiresInDays: null,
      kind: 'import',
    }))!
    const rivalKey = (await createKey(h.db, {
      orgId: rival.orgId,
      userId: rival.userId,
      name: 'Import',
      expiresInDays: null,
      kind: 'import',
    }))!

    // One pending upload for owner, plus two for rival that must not leak.
    await recordUpload(h.db, {
      orgId: owner.orgId,
      userId: owner.userId,
      keyId: ownerKey.id,
      format: 'claude-code-jsonl',
      sessionKey: 's1',
      parentKey: null,
      contentHash: 'a'.repeat(64),
      bytes: 10,
      meta: {},
      gz: gzipSync('{}'),
    })
    await recordUpload(h.db, {
      orgId: rival.orgId,
      userId: rival.userId,
      keyId: rivalKey.id,
      format: 'claude-code-jsonl',
      sessionKey: 'r1',
      parentKey: null,
      contentHash: 'b'.repeat(64),
      bytes: 10,
      meta: {},
      gz: gzipSync('{}'),
    })

    // One runnable imported session (`claude-code`) and one unsupported harness (`unknown-harness`) for owner.
    const tokens = { input: 100, output: 50, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }
    await writeImportedSession(
      h.db,
      { orgId: owner.orgId, keyId: ownerKey.id },
      {
        sessionId: 'sess_runnable',
        source: 'claude-code',
        provider: 'anthropic',
        startedAt: new Date('2026-12-01T10:00:00Z'),
        endedAt: new Date('2026-12-01T10:05:00Z'),
        nToolCalls: 4,
        models: ['claude-sonnet-5'],
        tokens,
        firstPrompt: 'Fix auth bug',
        costUsd: 0.12,
        contentHash: 'c'.repeat(64),
        gz: gzipSync(JSON.stringify({ sessionId: 'sess_runnable', source: 'claude-code', events: [] })),
      },
    )
    await writeImportedSession(
      h.db,
      { orgId: owner.orgId, keyId: ownerKey.id },
      {
        sessionId: 'sess_other',
        source: 'custom-cli',
        provider: 'anthropic',
        startedAt: new Date('2026-12-01T11:00:00Z'),
        endedAt: new Date('2026-12-01T11:05:00Z'),
        nToolCalls: 1,
        models: ['claude-sonnet-5'],
        tokens,
        firstPrompt: 'Hello',
        costUsd: 0.01,
        contentHash: 'd'.repeat(64),
        gz: gzipSync(JSON.stringify({ sessionId: 'sess_other', source: 'custom-cli', events: [] })),
      },
    )
    await writeImportedSession(
      h.db,
      { orgId: rival.orgId, keyId: rivalKey.id },
      {
        sessionId: 'sess_rival',
        source: 'claude-code',
        provider: 'anthropic',
        startedAt: new Date('2026-12-01T12:00:00Z'),
        endedAt: new Date('2026-12-01T12:05:00Z'),
        nToolCalls: 3,
        models: ['claude-sonnet-5'],
        tokens,
        firstPrompt: 'Rival prompt',
        costUsd: 0.25,
        contentHash: 'e'.repeat(64),
        gz: gzipSync(JSON.stringify({ sessionId: 'sess_rival', source: 'claude-code', events: [] })),
      },
    )

    // Repo bundle for owner, and a separate one for rival.
    await recordRepoBundle(h.db, {
      orgId: owner.orgId,
      userId: owner.userId,
      keyId: ownerKey.id,
      machineId: 'm1',
      repo: 'acme/api',
      remote: null,
      defaultBranch: 'main',
      refs: { 'refs/heads/main': '1'.repeat(40) },
      shallow: [],
      blob: 'f'.repeat(64),
      bytes: 128,
      meta: {},
    })
    await recordRepoBundle(h.db, {
      orgId: rival.orgId,
      userId: rival.userId,
      keyId: rivalKey.id,
      machineId: 'm2',
      repo: 'rival/secret',
      remote: null,
      defaultBranch: 'main',
      refs: { 'refs/heads/main': '2'.repeat(40) },
      shallow: [],
      blob: '9'.repeat(64),
      bytes: 128,
      meta: {},
    })

    // Captured request for owner.
    await h.db.run(
      `INSERT INTO requests
         (id, received_at, key_prefix, provider_id, upstream, model_requested, model_upstream,
          path, stream, status, client_aborted, duration_ms, usage_source,
          request_bytes, response_bytes, record, org_id)
       VALUES ('req_onboard_1', now(), 'tl_sk_1234', 'anthropic', 'http', 'claude-sonnet-5', 'claude-sonnet-5',
               '/v1/messages', false, 200, false, 120, 'upstream', 0, 0, '{}'::jsonb, $1)`,
      [owner.orgId],
    )

    const res = await as(h.app, admin, { method: 'GET', url: '/api/onboarding/status' })
    expect(res.statusCode).toBe(200)
    const body = res.json() as Record<string, unknown>
    expect(body).toEqual({
      status: 'in_progress',
      hasStudies: false,
      gatewayOrigin: 'http://localhost:4318',
      offersDocker: false,
      serverNow: expect.any(String),
      imports: {
        uploadsTotal: 1,
        uploadsPending: 1,
        sessionsImported: 2,
        runnableSessions: 1,
        reposImported: 1,
        lastUploadAt: expect.any(String),
      },
      capture: {
        requestsCaptured: 1,
      },
    })
  })

  it('reports offersDocker from SANDBOX_PROVIDERS and null lastUploadAt before any uploads', async () => {
    const dockerHarness = await createHarness({
      publicGatewayUrl: 'http://localhost:4318',
      sandboxProviders: ['docker'],
    })
    try {
      const dockerOwner = await signup(dockerHarness.app, {
        email: 'docker-owner@onboard.test',
        orgName: 'Docker Co',
      })
      const res = await as(dockerHarness.app, dockerOwner, { method: 'GET', url: '/api/onboarding/status' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({
        offersDocker: true,
        serverNow: expect.any(String),
        imports: {
          uploadsTotal: 0,
          uploadsPending: 0,
          sessionsImported: 0,
          runnableSessions: 0,
          reposImported: 0,
          lastUploadAt: null,
        },
      })
    } finally {
      await dockerHarness.close()
    }
  })
})

describe('state transitions and automatic completion on study creation', () => {
  it('transitions across skip, resume, complete, and auto-completes when a skipped org creates a study', async () => {
    const skipped = await as(h.app, owner, { method: 'POST', url: '/api/onboarding/skip' })
    expect(skipped.statusCode).toBe(200)
    expect(skipped.json()).toEqual({ ok: true, status: 'skipped' })
    expect(
      ((await as(h.app, owner, { method: 'GET', url: '/api/auth/me' })).json() as { org: { onboardingStatus: string } })
        .org.onboardingStatus,
    ).toBe('skipped')

    const resumed = await as(h.app, admin, { method: 'POST', url: '/api/onboarding/resume' })
    expect(resumed.statusCode).toBe(200)
    expect(resumed.json()).toEqual({ ok: true, status: 'in_progress' })

    // Skip again, then create a real study: onboarding should automatically become `completed`.
    await as(h.app, owner, { method: 'POST', url: '/api/onboarding/skip' })

    await publishSnapshot(h.db, {
      orgId: owner.orgId,
      compiled: {
        providers: [
          {
            id: 'anthropic',
            type: 'anthropic-platform',
            credential: { kind: 'api_key', key: { nonce: '00', ciphertext: '00', key_version: 1 } },
            models: ['claude-sonnet-5', 'claude-opus-5'],
          },
        ],
      },
      publishedBy: owner.userId,
      label: null,
    })
    await saveSandboxSetup(h.db, h.configKey, owner.orgId, {
      provider: 'modal',
      modalTokenId: 'ak-test',
      modalTokenSecret: 'as-test',
      modalRegistrySecret: null,
      baseImage: null,
      maxSandboxes: 4,
      miningModel: 'anthropic/claude-sonnet-5',
      judges: [],
      updatedBy: owner.userId,
    })

    const created = await as(h.app, owner, {
      method: 'POST',
      url: '/api/studies',
      payload: {
        label: 'First onboarding study',
        rule: { rules: [], default: ['anthropic/claude-opus-5'] },
        baseline: { model: 'anthropic/claude-sonnet-5' },
        sessions: 0,
        chosen: ['sess_runnable'],
      },
    })
    expect(created.statusCode).toBe(201)

    const me = (await as(h.app, owner, { method: 'GET', url: '/api/auth/me' })).json() as {
      org: { onboardingStatus: string; hasStudies: boolean }
    }
    expect(me.org).toMatchObject({ onboardingStatus: 'completed', hasStudies: true })
  })
})
