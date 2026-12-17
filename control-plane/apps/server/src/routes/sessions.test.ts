/**
 * The Sessions tab, read from the gateway's `sessions` and `session_blobs`.
 *
 * Who sees what is the point of most of these: owners and admins see every
 * session in their organization, a member only the sessions run on their own
 * keys, and nobody another organization's. A session the viewer may not open
 * is a 404, as one that does not exist is, so a member cannot learn which
 * sessions a colleague has by guessing ids.
 *
 * Rows are inserted as the gateway's rebuild writes them, gzipped document
 * and all, and read back through the routes.
 */
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let member: Session
let rival: Session

const T0 = new Date('2026-10-20T00:00:00.000Z')
const at = (hours: number) => new Date(T0.getTime() + hours * 3600_000)
const WINDOW = 'from=2026-10-20T00:00:00.000Z&to=2026-10-27T00:00:00.000Z'

/** A small but real document: a prompt, an edit, its result, a reply. */
function document(sessionId: string, prompt: string) {
  return {
    id: `claude-code:${sessionId}`,
    sessionId,
    source: 'claude-code',
    provider: 'anthropic',
    models: ['claude-opus-5'],
    tokens: { input: 10, output: 5, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 100 },
    events: [
      { kind: 'user', isSidechain: false, text: prompt, blocks: [{ type: 'text', text: prompt }] },
      {
        kind: 'assistant',
        isSidechain: false,
        model: 'claude-opus-5',
        usage: { input: 10, output: 5, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 100 },
        costUsd: 0.02,
        blocks: [
          { type: 'text', text: 'Editing.' },
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'Edit',
            input: { file_path: 'src/a.rs', old_string: 'x = 1', new_string: 'x = 2' },
          },
        ],
      },
      {
        kind: 'user',
        isSidechain: false,
        text: '',
        blocks: [{ type: 'tool_result', toolUseId: 'tu_1', isError: false, content: 'ok' }],
      },
    ],
    toolCalls: [
      {
        id: 'tu_1',
        name: 'Edit',
        action: 'file_write',
        input: { file_path: 'src/a.rs', old_string: 'x = 1', new_string: 'x = 2' },
        target: { paths: ['src/a.rs'] },
        result: { ok: true, isError: false, raw: 'ok' },
        isSidechain: false,
      },
    ],
    project: {},
    raw: { path: 'gateway', contentHash: 'h' },
  }
}

/** A session as the rebuild leaves it; `rebuilt: false` is one still waiting. */
async function session(input: {
  orgId: string
  id: string
  keyId: string | null
  startedAt: Date
  firstPrompt: string | null
  rebuilt?: boolean
  costUsd?: number
  /** Why it isn't developer work, as `x-tuneloop-synthetic` said (docs/internal/synthetic-traffic.md). */
  synthetic?: string
}) {
  const rebuilt = input.rebuilt ?? true
  await h.db.run(
    `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at,
                           provider, started_at, ended_at, n_tool_calls, models,
                           tok_input, tok_output, tok_cache_create_5m, tok_cache_create_1h, tok_cache_read,
                           cost_usd, content_hash, parse_version, rebuilt_through, first_prompt, synthetic)
     VALUES ($1, $2, 'claude-code', $3, $4, $4,
             $5, $6, $7, $8, $9, 10, 5, 0, 0, 100, $10, $11, 1, $12, $13, $14)`,
    [
      input.orgId,
      input.id,
      input.keyId,
      input.startedAt,
      rebuilt ? 'anthropic' : null,
      rebuilt ? input.startedAt : null,
      rebuilt ? new Date(input.startedAt.getTime() + 60_000) : null,
      rebuilt ? 1 : null,
      rebuilt ? ['claude-opus-5'] : null,
      rebuilt ? (input.costUsd ?? 0.25) : null,
      rebuilt ? 'h' : null,
      rebuilt ? input.startedAt : null,
      input.firstPrompt,
      input.synthetic ?? null,
    ],
  )
  if (rebuilt) {
    await h.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, $2, $3)`, [
      input.orgId,
      input.id,
      gzipSync(JSON.stringify(document(input.id, input.firstPrompt ?? ''))),
    ])
  }
}

async function key(id: string, who: Session) {
  await h.db.run(
    `INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash, created_at) VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [id, who.orgId, who.userId, `${id} key`, `tl_${id}`, `hash-${id}`],
  )
}

type Row = { id: string; title: string | null; owner: { id: string; email: string } | null }

/** Titles as the mining worker writes them: `null` is one it is still writing. */
async function titles(rows: Array<[string, string, string | null]>) {
  for (const [orgId, id, title] of rows) {
    await h.db.run(`INSERT INTO session_titles (org_id, session_id, title, attempts) VALUES ($1, $2, $3, 1)`, [
      orgId,
      id,
      title,
    ])
  }
}

async function list(who: Session, query = WINDOW): Promise<{ status: number; ids: string[]; body: any }> {
  const res = await as(h.app, who, { method: 'GET', url: `/api/sessions?${query}` })
  const body = res.json()
  return { status: res.statusCode, ids: res.statusCode === 200 ? body.sessions.map((s: Row) => s.id) : [], body }
}

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@sessions.test', orgName: 'Sessions Co' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@sessions.test', role: 'admin' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@sessions.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-sessions.test', orgName: 'Rival Sessions Co' })
  await key('k_owner', owner)
  await key('k_member', member)
  await key('k_rival', rival)

  await session({
    orgId: owner.orgId,
    id: 's_owner_old',
    keyId: 'k_owner',
    startedAt: at(1),
    firstPrompt: 'fix the flaky writer test',
  })
  await session({
    orgId: owner.orgId,
    id: 's_member',
    keyId: 'k_member',
    startedAt: at(2),
    firstPrompt: 'add 100% coverage to spool',
  })
  await session({
    orgId: owner.orgId,
    id: 's_owner_new',
    keyId: 'k_owner',
    startedAt: at(3),
    firstPrompt: 'migrate the router config',
  })
  await session({
    orgId: owner.orgId,
    id: 's_waiting',
    keyId: 'k_owner',
    startedAt: at(4),
    firstPrompt: null,
    rebuilt: false,
  })
  await session({ orgId: owner.orgId, id: 's_nobody', keyId: null, startedAt: at(5), firstPrompt: 'no key on record' })
  // A replay's own session, on the owner's key like their real work.
  await session({
    orgId: owner.orgId,
    id: 's_replay',
    keyId: 'k_owner',
    startedAt: at(6),
    firstPrompt: 'fix the flaky writer test',
    synthetic: 'replay',
  })
  await session({
    orgId: rival.orgId,
    id: 's_rival',
    keyId: 'k_rival',
    startedAt: at(2),
    firstPrompt: 'the rival work',
  })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

describe('the list', () => {
  it('an owner or admin sees every rebuilt session in the organization, newest first, with whose it is', async () => {
    for (const who of [owner, admin]) {
      const { status, ids, body } = await list(who)
      expect(status).toBe(200)
      expect(ids).toEqual(['s_nobody', 's_owner_new', 's_member', 's_owner_old'])
      const row = body.sessions.find((s: Row) => s.id === 's_member')
      expect(row).toMatchObject({
        title: 'add 100% coverage to spool',
        source: 'claude-code',
        models: ['claude-opus-5'],
        costUsd: 0.25,
        nToolCalls: 1,
        startedAt: at(2).toISOString(),
        owner: { id: member.userId, email: 'member@sessions.test' },
      })
      expect(body.sessions.find((s: Row) => s.id === 's_nobody').owner).toBeNull()
    }
  })

  it("leaves out sessions that aren't developer work unless asked for them, and says why each is one", async () => {
    expect((await list(owner, `${WINDOW}&q=flaky`)).ids).toEqual(['s_owner_old'])
    const { ids, body } = await list(owner, `${WINDOW}&synthetic=1`)
    expect(ids).toEqual(['s_replay', 's_nobody', 's_owner_new', 's_member', 's_owner_old'])
    const reason = (id: string) => body.sessions.find((s: Row) => s.id === id).synthetic
    expect(reason('s_replay')).toBe('replay')
    expect(reason('s_owner_new')).toBeNull()
    expect((await list(owner, `${WINDOW}&user=me&synthetic=1`)).ids).toEqual(['s_replay', 's_owner_new', 's_owner_old'])
    // A link to one still opens it.
    const open = await as(h.app, owner, { method: 'GET', url: '/api/sessions/s_replay' })
    expect(open.statusCode).toBe(200)
    expect(open.json().session.synthetic).toBe('replay')
  })

  it('a member sees only the sessions run on their own keys', async () => {
    const { status, ids } = await list(member)
    expect(status).toBe(200)
    expect(ids).toEqual(['s_member'])
  })

  it('an admin narrows the list to one person; a member may not look at anyone else', async () => {
    expect((await list(admin, `${WINDOW}&user=${member.userId}`)).ids).toEqual(['s_member'])
    expect((await list(owner, `${WINDOW}&user=me`)).ids).toEqual(['s_owner_new', 's_owner_old'])
    expect((await list(member, `${WINDOW}&user=me`)).ids).toEqual(['s_member'])
    expect((await list(member, `${WINDOW}&user=${owner.userId}`)).status).toBe(403)
  })

  it("searches the first prompt, taking the search's own characters literally", async () => {
    expect((await list(owner, `${WINDOW}&q=FLAKY`)).ids).toEqual(['s_owner_old'])
    expect((await list(owner, `${WINDOW}&q=${encodeURIComponent('100%')}`)).ids).toEqual(['s_member'])
    expect((await list(owner, `${WINDOW}&q=${encodeURIComponent('%')}`)).ids).toEqual(['s_member'])
  })

  it('shows a titled session by its title, its first prompt beside it, and searches both', async () => {
    await titles([
      [owner.orgId, 's_owner_new', 'Move the router config to v2'],
      // A title still being written, and another organization's for a session id of this one's.
      [owner.orgId, 's_owner_old', null],
      [rival.orgId, 's_member', 'The rival title'],
    ])
    try {
      const { body } = await list(owner)
      const row = (id: string) => body.sessions.find((s: Row) => s.id === id)
      expect(row('s_owner_new')).toMatchObject({
        title: 'Move the router config to v2',
        firstPrompt: 'migrate the router config',
      })
      expect(row('s_owner_old')).toMatchObject({
        title: 'fix the flaky writer test',
        firstPrompt: 'fix the flaky writer test',
      })
      expect(row('s_member').title).toBe('add 100% coverage to spool')
      expect((await list(owner, `${WINDOW}&q=V2`)).ids).toEqual(['s_owner_new'])
      expect((await list(owner, `${WINDOW}&q=migrate`)).ids).toEqual(['s_owner_new'])
      expect((await list(owner, `${WINDOW}&q=rival`)).ids).toEqual([])

      const open = (await as(h.app, owner, { method: 'GET', url: '/api/sessions/s_owner_new' })).json()
      expect(open.session).toMatchObject({
        title: 'Move the router config to v2',
        firstPrompt: 'migrate the router config',
      })
    } finally {
      await h.db.run(`DELETE FROM session_titles`)
    }
  })

  it('keeps to the window it was asked for', async () => {
    const narrow = `from=${at(2).toISOString()}&to=${at(3).toISOString()}`
    expect((await list(owner, narrow)).ids).toEqual(['s_member'])
  })

  it('pages newest first by a cursor, without repeating or skipping a row', async () => {
    const first = await list(owner, `${WINDOW}&limit=2`)
    expect(first.ids).toEqual(['s_nobody', 's_owner_new'])
    const cursor = first.body.nextCursor
    expect(cursor).toBeTruthy()
    const page = (c: { beforeAt: string; beforeId: string }) =>
      list(owner, `${WINDOW}&limit=2&beforeAt=${encodeURIComponent(c.beforeAt)}&beforeId=${c.beforeId}`)
    const second = await page(cursor)
    expect(second.ids).toEqual(['s_member', 's_owner_old'])
    // A full last page still hands back a cursor (the Usage list's rule); the
    // page after it is empty, and says to stop.
    const third = await page(second.body.nextCursor)
    expect(third.ids).toEqual([])
    expect(third.body.nextCursor).toBeNull()
  })

  it('returns totals, facets, runnable/costSource/repo metadata, and filters by ids, source, repo, cost_source, and sort', async () => {
    await h.db.run(
      `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at,
                             provider, started_at, ended_at, n_tool_calls, models,
                             tok_input, tok_output, tok_cache_create_5m, tok_cache_create_1h, tok_cache_read,
                             cost_usd, cost_source, content_hash, first_prompt, repo, branch, cwd, captures, rebuilt_captures)
       VALUES ($1, 's_imported_codex', 'codex', 'k_member', $2, $2,
               'openai', $2, $2, 12, '{gpt-5.4}', 100, 50, 0, 0, 0,
               4.50, 'import', 'h_imp', 'optimize sql query', 'acme/router', 'main', '/work/router', 0, 0)`,
      [owner.orgId, at(2.5)],
    )
    await h.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, 's_imported_codex', $2)`, [
      owner.orgId,
      gzipSync(JSON.stringify(document('s_imported_codex', 'optimize sql query'))),
    ])
    // Active recent gateway capture vs refused/errored unbuilt gateway row.
    await h.db.run(
      `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at, captures)
       VALUES ($1, 's_live_capture', 'claude-code', 'k_owner', now(), now(), 2)`,
      [owner.orgId],
    )
    await h.db.run(
      `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at,
                             captures, rebuilt_captures, rebuild_error)
       VALUES ($1, 's_refused_capture', 'claude-code', 'k_owner', now(), now(), 2, 2, 'no request on the main thread')`,
      [owner.orgId],
    )
    try {
      // Without meta=1, aggregate queries are skipped.
      const plain = await list(owner)
      expect(plain.body.totals).toBeUndefined()
      expect(plain.body.facets).toBeUndefined()

      const all = await list(owner, `${WINDOW}&meta=1`)
      expect(all.body.totals).toMatchObject({
        count: 5,
        costUsd: 5.5,
        hasAnySessions: true,
        pendingCaptures: 1, // only s_live_capture (s_waiting is weeks old, s_refused_capture has rebuild_error)
      })
      expect(all.body.facets).toMatchObject({
        sources: ['claude-code', 'codex'],
        repos: ['acme/router'],
        hasGateway: true,
        hasImported: true,
      })
      const imp = all.body.sessions.find((s: any) => s.id === 's_imported_codex')
      expect(imp).toMatchObject({
        costSource: 'import',
        repo: 'acme/router',
        branch: 'main',
        cwd: '/work/router',
        runnable: true,
      })

      expect((await list(owner, `${WINDOW}&ids=s_member,s_owner_old`)).ids).toEqual(['s_member', 's_owner_old'])
      expect((await list(member, `${WINDOW}&ids=s_owner_old,s_member`)).ids).toEqual(['s_member'])
      expect((await list(owner, `${WINDOW}&source=codex`)).ids).toEqual(['s_imported_codex'])
      expect((await list(owner, `${WINDOW}&repo=acme/router`)).ids).toEqual(['s_imported_codex'])
      expect((await list(owner, `${WINDOW}&cost_source=import`)).ids).toEqual(['s_imported_codex'])
      expect((await list(owner, `${WINDOW}&q=acme/router`)).ids).toEqual(['s_imported_codex'])

      // Keyset pagination on sort=cost and sort=tools without repeating or skipping rows.
      const costP1 = await list(owner, `${WINDOW}&sort=cost&dir=desc&limit=2`)
      expect(costP1.ids[0]).toBe('s_imported_codex')
      expect(costP1.body.nextCursor).toMatchObject({ beforeVal: expect.any(Number) })
      const c1 = costP1.body.nextCursor
      const costP2 = await list(
        owner,
        `${WINDOW}&sort=cost&dir=desc&limit=2&beforeVal=${c1.beforeVal}&beforeAt=${encodeURIComponent(c1.beforeAt)}&beforeId=${c1.beforeId}`,
      )
      expect(costP2.ids).toHaveLength(2)
      expect(new Set([...costP1.ids, ...costP2.ids]).size).toBe(4)

      expect((await list(owner, `${WINDOW}&sort=tools&dir=desc`)).ids[0]).toBe('s_imported_codex')

      // Artifact drill-in: full attributed spend in `totals.artifactCostUsd` across pages, and `sort=cost` orders by attributed spend.
      await h.db.run(
        `INSERT INTO artifacts (org_id, id, kind, repo, ident, title) VALUES ($1, 'pr:o/r:77', 'pr', 'o/r', '77', 'Sort attributed')`,
        [owner.orgId],
      )
      await h.db.run(
        `INSERT INTO usage_facts (org_id, session_id, idx, request_id, ts, cost_usd)
         VALUES ($1, 's_imported_codex', 0, 'r_imp_0', $2, 0.40),
                ($1, 's_member', 0, 'r_mem_0', $2, 3.10)`,
        [owner.orgId, at(2)],
      )
      await h.db.run(
        `INSERT INTO block_usage (org_id, session_id, block_idx, usage_idx)
         VALUES ($1, 's_imported_codex', 0, 0),
                ($1, 's_member', 0, 0)`,
        [owner.orgId],
      )
      await h.db.run(
        `INSERT INTO block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, producer)
         VALUES ($1, 's_imported_codex', 0, 'pr:o/r:77', 'contributed', 'explicit', 'outcomes-git'),
                ($1, 's_member', 0, 'pr:o/r:77', 'contributed', 'explicit', 'outcomes-git')`,
        [owner.orgId],
      )
      const artDrill = await list(owner, `artifact_id=pr:o/r:77&sort=cost&dir=desc&limit=1&meta=1`)
      expect(artDrill.ids).toEqual(['s_member']) // $3.10 attributed beats $0.40 attributed (even though s_imported_codex has $4.50 total)
      expect(artDrill.body.totals.artifactCostUsd).toBeCloseTo(3.5, 2) // full $3.10 + $0.40 across both pages!

      const impStatus = await as(h.app, member, { method: 'GET', url: '/api/import/status' })
      expect(impStatus.statusCode).toBe(200)
      expect(impStatus.json()).toMatchObject({
        sessionsImported: 1,
        runnableSessions: 1,
        uploadsPending: 0,
      })
    } finally {
      await h.db.run(`DELETE FROM block_artifacts WHERE org_id = $1 AND artifact_id = 'pr:o/r:77'`, [owner.orgId])
      await h.db.run(`DELETE FROM block_usage WHERE org_id = $1`, [owner.orgId])
      await h.db.run(`DELETE FROM usage_facts WHERE org_id = $1`, [owner.orgId])
      await h.db.run(`DELETE FROM artifacts WHERE org_id = $1 AND id = 'pr:o/r:77'`, [owner.orgId])
      await h.db.run(
        `DELETE FROM sessions WHERE org_id = $1 AND session_id IN ('s_imported_codex', 's_live_capture', 's_refused_capture')`,
        [owner.orgId],
      )
    }
  })
})

describe('one session', () => {
  const open = (who: Session, id: string, rest = '') =>
    as(h.app, who, { method: 'GET', url: `/api/sessions/${encodeURIComponent(id)}${rest}` })

  it('opens with its summary and its transcript, and says how many files it changed', async () => {
    const res = await open(owner, 's_member')
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.session).toMatchObject({
      id: 's_member',
      title: 'add 100% coverage to spool',
      source: 'claude-code',
      provider: 'anthropic',
      models: ['claude-opus-5'],
      costUsd: 0.25,
      tokens: { input: 10, output: 5, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 100 },
      owner: { id: member.userId },
    })
    expect(body.transcript.turns.map((t: { role: string; text: string }) => [t.role, t.text])).toEqual([
      ['user', 'add 100% coverage to spool'],
      ['assistant', 'Editing.'],
    ])
    expect(body.files).toBe(1)
  })

  it("lists the session's edits for the Files tab", async () => {
    const res = await open(member, 's_member', '/files')
    expect(res.statusCode).toBe(200)
    expect(res.json().edits).toEqual([
      { path: 'src/a.rs', op: 'edit', hunks: [{ del: 'x = 1', ins: 'x = 2' }], turn: 1, userTurn: 0 },
    ])
  })

  it('is a 404 to a member who did not run it, to another organization, and before it is rebuilt', async () => {
    expect((await open(member, 's_member')).statusCode).toBe(200)
    for (const [who, id] of [
      [member, 's_owner_new'],
      [member, 's_nobody'],
      [rival, 's_member'],
      [owner, 's_rival'],
      [owner, 's_waiting'],
      [owner, 'no-such-session'],
    ] as const) {
      expect((await open(who, id)).statusCode, `${who.email} → ${id}`).toBe(404)
      expect((await open(who, id, '/files')).statusCode, `${who.email} → ${id}/files`).toBe(404)
    }
  })
})
