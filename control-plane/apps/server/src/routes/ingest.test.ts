/**
 * Sessions uploaded from a developer's machine: the upload route, and the parse loop that makes them sessions.
 *
 * Uploads go in as plugin-setup's client sends them (multipart: `meta` and the gzipped bundle) and come out through
 * the Sessions routes, because what matters is that an imported session reads as any other: listed, owned by the
 * token's holder, its document opening.
 */
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseDue } from '../import-loop'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let member: Session
let ownerToken: string
let memberToken: string

const SILENT = { info() {}, warn() {}, error() {} } as never

beforeAll(async () => {
  h = await createHarness()
  owner = await signup(h.app, { email: 'owner@acme.test', orgName: 'Acme' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@acme.test', role: 'member' })
  ownerToken = await mint(owner)
  memberToken = await mint(member)
})
afterAll(() => h.close())

async function mint(who: Session): Promise<string> {
  const res = await as(h.app, who, { method: 'POST', url: '/api/import/tokens' })
  expect(res.statusCode).toBe(201)
  return res.json().token
}

// ---- what a client sends ----

let n = 0
const at = () => new Date(Date.UTC(2026, 10, 14, 10, 0, n++)).toISOString()
const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'

/** A Claude Code session's lines: each prompt and its reply. */
function claudeCode(session: string, prompts: string[]): unknown[] {
  return prompts.flatMap((prompt, i) => [
    {
      type: 'user',
      uuid: `${session}-u${i}`,
      timestamp: at(),
      sessionId: session,
      message: { role: 'user', content: prompt },
    },
    {
      type: 'assistant',
      uuid: `${session}-a${i}`,
      timestamp: at(),
      sessionId: session,
      message: {
        role: 'assistant',
        id: `msg_${i}`,
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: 'ok' }],
        usage,
      },
    },
  ])
}

function bundle(sessionKey: string, primary: string, files: Record<string, string>) {
  return {
    bundleVersion: 1,
    sessionKey,
    primary,
    files: Object.entries(files).map(([name, content]) => ({ name, content })),
  }
}

const ccBundle = (session: string, prompts: string[]) =>
  bundle(session, `${session}.jsonl`, { [`${session}.jsonl`]: jsonl(claudeCode(session, prompts)) })

/** The request plugin-setup's `upload.ts` makes. */
function upload(token: string | null, body: unknown, meta: Record<string, unknown> = {}, raw?: Buffer) {
  const boundary = '----tuneloop-test'
  const gz = raw ?? gzipSync(Buffer.from(JSON.stringify(body)))
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n` +
        JSON.stringify({ format: 'claude-code-jsonl', clientVersion: '0.1.0', ...meta }) +
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="transcript"; filename="transcript.gz"\r\n` +
        `Content-Type: application/gzip\r\n\r\n`,
    ),
    gz,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return h.app.inject({
    method: 'POST',
    url: '/api/ingest/transcript',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    payload,
  })
}

async function parseAll(): Promise<void> {
  while ((await parseDue(h.db, SILENT, { batch: 10, pricer: h.validator })) > 0);
}

async function row(sessionId: string) {
  return h.db.get<Record<string, unknown>>(
    `SELECT source, key_id AS "keyId", cost_source AS "costSource", captures, parse_version AS "parseVersion",
            first_prompt AS "firstPrompt", n_tool_calls AS "nToolCalls", cost_usd AS "costUsd"
       FROM sessions WHERE org_id = $1 AND session_id = $2`,
    [owner.orgId, sessionId],
  )
}

async function documentOf(sessionId: string): Promise<any> {
  const b = await h.db.get<{ gz: Buffer }>(`SELECT gz FROM session_blobs WHERE org_id = $1 AND session_id = $2`, [
    owner.orgId,
    sessionId,
  ])
  return b ? JSON.parse(gunzipSync(b.gz).toString('utf8')) : undefined
}

// ---- the tests ----

describe('the upload', () => {
  it('takes an import token and nothing else', async () => {
    const body = ccBundle('cc-auth', ['hi'])
    expect((await upload(null, body)).statusCode).toBe(401)
    expect((await upload('tl_imp_nobody', body)).statusCode).toBe(401)

    const key = await as(h.app, owner, { method: 'POST', url: '/api/keys', payload: { name: 'laptop' } })
    expect((await upload(key.json().key, body)).statusCode).toBe(401)

    const revoked = await mint(owner)
    const keys = (await as(h.app, owner, { method: 'GET', url: '/api/keys' })).json().keys
    const id = keys.find((k: { prefix: string }) => revoked.startsWith(k.prefix)).id
    expect((await as(h.app, owner, { method: 'POST', url: `/api/keys/${id}/revoke` })).statusCode).toBe(200)
    expect((await upload(revoked, body)).statusCode).toBe(401)

    expect((await upload(ownerToken, body)).statusCode).toBe(202)
  })

  it('is listed among the keys, as an import token', async () => {
    const keys = (await as(h.app, owner, { method: 'GET', url: '/api/keys' })).json().keys
    const token = keys.find((k: { prefix: string }) => ownerToken.startsWith(k.prefix))
    expect(token).toMatchObject({ name: 'Import', kind: 'import', state: 'active' })
    expect(ownerToken.startsWith('tl_imp_')).toBe(true)
  })

  it('is stored once however often the same bytes arrive, while advancing lastUploadAt for status polling', async () => {
    const body = ccBundle('cc-twice', ['hi'])
    const first = await upload(ownerToken, body)
    await h.db.run(
      `UPDATE session_uploads SET received_at = now() - interval '10 minutes' WHERE org_id = $1 AND id = $2`,
      [owner.orgId, first.json().uploadId],
    )
    const beforeAt = (await as(h.app, owner, { method: 'GET', url: '/api/import/status' })).json().lastUploadAt
    const again = await upload(ownerToken, body)
    const afterAt = (await as(h.app, owner, { method: 'GET', url: '/api/import/status' })).json().lastUploadAt
    expect([first.statusCode, first.json().deduped]).toEqual([202, false])
    expect([again.statusCode, again.json().deduped, again.json().uploadId]).toEqual([200, true, first.json().uploadId])
    expect(Date.parse(afterAt)).toBeGreaterThan(Date.parse(beforeAt))
  })

  it('refuses what it can’t read, saying why', async () => {
    const body = ccBundle('cc-bad', ['hi'])
    expect((await upload(ownerToken, body, { format: 'aider' })).statusCode).toBe(415)
    expect((await upload(ownerToken, body, {}, Buffer.from('not gzip'))).statusCode).toBe(400)
    const unsafe = bundle('cc-bad', 'x.jsonl', { 'x.jsonl': '{}', '../y.jsonl': '{}' })
    const refused = await upload(ownerToken, unsafe)
    expect([refused.statusCode, refused.json().error]).toEqual([400, 'invalid bundle: files[1] has an unsafe name'])
  })
})

describe('an uploaded session', () => {
  it('becomes a session like a captured one: listed, its holder’s, its document opening', async () => {
    expect((await upload(memberToken, ccBundle('cc-listed', ['fix the flaky test', 'thanks']))).statusCode).toBe(202)
    await parseAll()

    expect(await row('cc-listed')).toMatchObject({
      source: 'claude-code',
      costSource: 'import',
      captures: 0,
      parseVersion: null,
      firstPrompt: 'fix the flaky test',
    })
    const list = (await as(h.app, member, { method: 'GET', url: '/api/sessions?user=me' })).json()
    const listed = list.sessions.find((s: { id: string }) => s.id === 'cc-listed')
    expect(listed).toMatchObject({ title: 'fix the flaky test', owner: { id: member.userId } })
    const opened = await as(h.app, member, { method: 'GET', url: '/api/sessions/cc-listed' })
    expect(opened.statusCode).toBe(200)
    expect((await documentOf('cc-listed')).events.filter((e: { kind: string }) => e.kind === 'user')).toHaveLength(2)
  })

  it('replaces its document as it grows, and the older upload goes', async () => {
    await upload(ownerToken, ccBundle('cc-grows', ['one']))
    await parseAll()
    await upload(ownerToken, ccBundle('cc-grows', ['one', 'two']))
    await parseAll()
    const doc = await documentOf('cc-grows')
    expect(doc.events.filter((e: { kind: string }) => e.kind === 'user').map((e: { text: string }) => e.text)).toEqual([
      'one',
      'two',
    ])
    const uploads = await h.db.all(`SELECT id FROM session_uploads WHERE org_id = $1 AND session_key = 'cc-grows'`, [
      owner.orgId,
    ])
    expect(uploads).toHaveLength(1)
  })

  it('leaves a session the gateway captured as the gateway built it', async () => {
    // Captured on the same person's gateway key: theirs to import, and still the gateway's document.
    const key = await as(h.app, owner, { method: 'POST', url: '/api/keys', payload: { name: 'gateway' } })
    await h.db.run(
      `INSERT INTO sessions (org_id, session_id, source, key_id, first_request_at, last_request_at, captures)
       VALUES ($1, 'cc-captured', 'claude-code', $2, now(), now(), 4)`,
      [owner.orgId, key.json().id],
    )
    await h.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, 'cc-captured', $2)`, [
      owner.orgId,
      gzipSync('{"captured":true}'),
    ])
    await upload(ownerToken, ccBundle('cc-captured', ['hi']))
    await parseAll()
    expect(await documentOf('cc-captured')).toEqual({ captured: true })
    const note = await h.db.get<{ parse_note: string; session_ids: string[] }>(
      `SELECT parse_note, session_ids FROM session_uploads WHERE org_id = $1 AND session_key = 'cc-captured'`,
      [owner.orgId],
    )
    expect(note?.session_ids).toEqual([])
    expect(note?.parse_note).toMatch(/^kept the document already held for cc-captured/)
  })

  it('is listed by the `imported` filter, as the Import tab asks for those it can start a study of', async () => {
    await upload(ownerToken, ccBundle('cc-study-me', ['study me']))
    await parseAll()
    await h.db.run(
      `INSERT INTO sessions (org_id, session_id, source, first_request_at, last_request_at, started_at, captures)
       VALUES ($1, 'cc-gateway', 'claude-code', now(), now(), now(), 3)`,
      [owner.orgId],
    )
    await h.db.run(`INSERT INTO session_blobs (org_id, session_id, gz) VALUES ($1, 'cc-gateway', $2)`, [
      owner.orgId,
      gzipSync('{}'),
    ])
    const listed = async (url: string) =>
      (await as(h.app, owner, { method: 'GET', url })).json().sessions.map((s: { id: string }) => s.id)
    const imported = await listed('/api/sessions?imported=1&runnable=1')
    expect(imported).toContain('cc-study-me')
    expect(imported).not.toContain('cc-gateway')
    expect(await listed('/api/sessions?runnable=1')).toContain('cc-gateway')
  })

  it('is not someone else’s to replace', async () => {
    await upload(memberToken, ccBundle('cc-mine', ['mine']))
    await parseAll()
    await upload(ownerToken, ccBundle('cc-mine', ['mine', 'and now theirs']))
    await parseAll()
    expect((await row('cc-mine'))?.keyId).not.toBeUndefined()
    expect((await documentOf('cc-mine')).events.filter((e: { kind: string }) => e.kind === 'user')).toHaveLength(1)
  })
})

describe('an uploaded session’s cost', () => {
  const each = { input: 10, output: 5, cacheRead: 0, cacheCreate5m: 0, cacheCreate1h: 0 }

  it('is what its calls cost at the gateway’s price table, each reply once', async () => {
    h.validator.prices = { 'claude-opus-5-5': 0.01 }
    await upload(ownerToken, ccBundle('cc-priced', ['one', 'two']))
    await parseAll()
    expect(h.validator.priced.at(-1)).toEqual([
      { model: 'claude-opus-5-5', usage: each },
      { model: 'claude-opus-5-5', usage: each },
    ])
    expect((await row('cc-priced'))?.costUsd).toBeCloseTo(0.3) // two replies of 15 tokens at 0.01
  })

  it('is none when the table prices none of its calls, or the gateway can’t be asked; parsed either way', async () => {
    h.validator.prices = {}
    await upload(ownerToken, ccBundle('cc-unpriced', ['one']))
    await parseAll()
    expect(await row('cc-unpriced')).toMatchObject({ costSource: 'import', costUsd: null })

    h.validator.prices = { 'claude-opus-5-5': 0.01 }
    h.validator.unavailable = true
    try {
      await upload(ownerToken, ccBundle('cc-gateway-down', ['one']))
      await parseAll()
      expect(await row('cc-gateway-down')).toMatchObject({ costSource: 'import', costUsd: null })
    } finally {
      h.validator.unavailable = false
    }
  })
})

describe('an OpenCode session', () => {
  let t = Date.UTC(2026, 10, 14, 12, 0, 0)
  const tokens = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }

  /** What plugin-setup uploads for one OpenCode session: its row, its messages and their parts. */
  function rows(id: string, parent: string | null, said: Array<['user' | 'assistant', string]>) {
    const created = (t += 1000)
    const messages = said.map(([role], i) => {
      const at = (t += 1000)
      const data = role === 'user' ? { role } : { role, modelID: 'claude-opus-5-5', providerID: 'x', tokens, cost: 0 }
      return {
        id: `${id}-m${i}`,
        session_id: id,
        time_created: at,
        data: JSON.stringify({ ...data, time: { created: at } }),
      }
    })
    const parts = said.map(([, text], i) => ({
      id: `${id}-m${i}-p0`,
      message_id: `${id}-m${i}`,
      session_id: id,
      time_created: messages[i]!.time_created,
      data: JSON.stringify({ type: 'text', text }),
    }))
    const session = {
      id,
      parent_id: parent,
      directory: '/repo',
      title: id,
      agent: parent ? 'explore' : null,
      model: null,
      version: '1.18.30',
      cost: 0,
      tokens_input: 0,
      tokens_output: 0,
      tokens_reasoning: 0,
      tokens_cache_read: 0,
      tokens_cache_write: 0,
      time_created: created,
      time_updated: created,
      branch: null,
    }
    return bundle(id, 'session.json', { 'session.json': JSON.stringify({ session, messages, parts, repo: null }) })
  }

  it('goes into its parent’s document, whichever arrives first', async () => {
    const child = rows('ses_child', 'ses_root', [
      ['user', 'find the config'],
      ['assistant', 'config.toml'],
    ])
    expect((await upload(ownerToken, child, { format: 'opencode-raw' })).statusCode).toBe(202)
    await parseAll()
    const waiting = await h.db.get<{ parse_note: string }>(
      `SELECT parse_note FROM session_uploads WHERE org_id = $1 AND session_key = 'ses_child'`,
      [owner.orgId],
    )
    expect(waiting?.parse_note).toBe('waiting for its parent session to be uploaded')
    expect(await row('ses_child')).toBeUndefined()

    const root = rows('ses_root', null, [
      ['user', 'where is the config?'],
      ['assistant', 'It is config.toml.'],
    ])
    await upload(ownerToken, root, { format: 'opencode-raw' })
    await parseAll()
    const doc = await documentOf('ses_root')
    expect(doc.events.some((e: { agentId?: string }) => e.agentId === 'ses_child')).toBe(true)
    expect(await row('ses_child')).toBeUndefined()
  })
})

describe('an Antigravity session', () => {
  it('uploads root and subagents in one antigravity-jsonl bundle, normalises model tiers for pricing, and opens', async () => {
    h.validator.prices = { 'gemini-3.1-pro': 0.01 }
    const agy = bundle('agy-e2e', 'transcript.jsonl', {
      'meta.json': JSON.stringify({
        sessionId: 'agy-e2e',
        cwd: '/Users/b/router',
        repo: 'tuneloop/router',
        remote: 'git@github.com:tuneloop/router.git',
        branch: 'main',
        commit: 'b90d300111111111111111111111111111111111',
        subagents: [
          {
            conversationId: 'agy-child',
            parentId: 'agy-e2e',
            typeName: 'research',
            role: 'Auditor',
            spawnStepIndex: 1,
          },
        ],
      }),
      'transcript.jsonl': jsonl([
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-07T05:56:00Z',
          content: '<USER_REQUEST>\nAudit the router.\n</USER_REQUEST>',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-07T05:56:05Z',
          model: 'gemini-3.1-pro-high',
          input_tokens: 100,
          cache_read_tokens: 0,
          output_tokens: 20,
          content: 'Spawning auditor.',
          tool_calls: [
            {
              name: 'invoke_subagent',
              args: {
                TypeName: 'research',
                Role: 'Auditor',
                Prompt: 'Check crates',
              },
            },
          ],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-07T05:56:06Z',
          content:
            'Created At: 2026-12-07T11:26:06+05:30\nCompleted At: 2026-12-07T11:26:07+05:30\n{"conversationId":"agy-child"}',
        },
      ]),
      'subagents/agy-child.jsonl': jsonl([
        {
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-07T05:56:08Z',
          content:
            '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T05:56:08Z sender=agy-e2e priority=HIGH content=Check crates\n</SYSTEM_MESSAGE>',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-07T05:56:10Z',
          model: 'gemini-3.1-pro-low',
          input_tokens: 50,
          cache_read_tokens: 0,
          output_tokens: 10,
          content: 'All crates clean.',
        },
      ]),
    })

    const res = await upload(ownerToken, agy, { format: 'antigravity-jsonl' })
    expect(res.statusCode).toBe(202)
    await parseAll()

    expect(await row('agy-e2e')).toMatchObject({
      source: 'antigravity',
      costSource: 'import',
      firstPrompt: 'Audit the router.',
      nToolCalls: 1,
    })
    expect((await row('agy-e2e'))?.costUsd).toBeCloseTo(1.8) // (120 + 60) * 0.01
    const opened = await as(h.app, owner, { method: 'GET', url: '/api/sessions/agy-e2e' })
    expect(opened.statusCode).toBe(200)
    const doc = await documentOf('agy-e2e')
    expect(doc.subagents).toMatchObject([{ agentId: 'agy-child', agentType: 'research', description: 'Auditor' }])
  })
})
