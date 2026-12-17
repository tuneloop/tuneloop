/**
 * Repos sent from a developer's machine (docs/internal/local-session-import.md, piece 6): the tips the server holds, which the
 * client leaves out of its bundle, and the bundle upload, into the blob store and a `repo_bundles` row for the mining
 * worker to take into the organization's mirror.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { zstdDecompressSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localBlobWriter } from '@tuneloop/cp-config/blob-store'
import { as, createHarness, signup, type Harness, type Session } from './harness'

let h: Harness
let bare: Harness
let owner: Session
let token: string
let blobRoot: string

const MACHINE = 'c3'.repeat(16)
const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const BUNDLE = Buffer.concat([Buffer.from('# v2 git bundle\n' + `${A} refs/heads/main\n\n`), Buffer.alloc(4000, 1)])

beforeAll(async () => {
  blobRoot = mkdtempSync(join(tmpdir(), 'cp-repo-blobs-'))
  h = await createHarness({ blobWriter: localBlobWriter(blobRoot), maxRepoBundleBytes: 10_000 })
  bare = await createHarness({ blobWriter: null })
  owner = await signup(h.app, { email: 'owner@repos.test', orgName: 'Repos Co' })
  token = (await as(h.app, owner, { method: 'POST', url: '/api/import/tokens' })).json().token
}, 120_000)
afterAll(async () => {
  await h.close()
  await bare.close()
  rmSync(blobRoot, { recursive: true, force: true })
})

function tips(app: Harness['app'], bearer: string | null, repos: unknown) {
  return app.inject({
    method: 'POST',
    url: '/api/import/repos',
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    payload: { machineId: MACHINE, repos },
  })
}

function send(app: Harness['app'], meta: Record<string, unknown>, bundle?: Buffer, bearer: string = token) {
  const boundary = '----tuneloop-repo'
  const parts: Buffer[] = [
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n` +
        JSON.stringify({ machineId: MACHINE, clientVersion: '0.4.0', ...meta }) +
        '\r\n',
    ),
  ]
  if (bundle) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="bundle"; filename="repo.bundle"\r\n` +
          'Content-Type: application/octet-stream\r\n\r\n',
      ),
      bundle,
      Buffer.from('\r\n'),
    )
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`))
  return app.inject({
    method: 'POST',
    url: '/api/import/repos/bundle',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${bearer}` },
    payload: Buffer.concat(parts),
  })
}

const rows = () =>
  h.db.all<Record<string, unknown>>(
    `SELECT repo, remote, machine_id AS "machineId", default_branch AS "defaultBranch", refs, shallow, blob, bytes,
            user_id AS "userId", taken_at AS "takenAt"
       FROM repo_bundles WHERE org_id = $1 ORDER BY received_at, id`,
    [owner.orgId],
  )

describe('the tips the server holds', () => {
  it('takes an import token and nothing else', async () => {
    expect((await tips(h.app, null, [])).statusCode).toBe(401)
    expect((await tips(h.app, 'tl_imp_nobody', [])).statusCode).toBe(401)
  })

  it('names each repo as its mirror is named, with nothing held before a mirror takes one', async () => {
    const res = await tips(h.app, token, [
      { remote: 'git@github.com:acme/app.git', folder: 'app' },
      { remote: null, folder: 'scratch pad' },
      { remote: '', folder: '..' },
    ])
    expect(res.statusCode).toBe(200)
    expect(res.json().repos).toEqual([
      { remote: 'git@github.com:acme/app.git', folder: 'app', name: 'acme/app', tips: [] },
      { remote: null, folder: 'scratch pad', name: `local/${MACHINE.slice(0, 12)}/scratch-pad`, tips: [] },
      { remote: '', folder: '..', name: null, tips: [] },
    ])
  })

  it('are the commits of what a mirror took, from any machine', async () => {
    await h.db.run(
      `INSERT INTO repo_bundles (org_id, id, user_id, key_id, machine_id, repo, refs, taken_at)
       VALUES ($1, 'rb_taken', $2, 'k', 'dd44dd44', 'acme/held', $3, now()),
              ($1, 'rb_pending', $2, 'k', 'dd44dd44', 'acme/held', $4, null)`,
      [owner.orgId, owner.userId, JSON.stringify({ 'refs/heads/main': A }), JSON.stringify({ 'refs/heads/x': B })],
    )
    const res = await tips(h.app, token, [{ remote: 'https://github.com/acme/held', folder: 'held' }])
    expect(res.json().repos[0].tips).toEqual([A])
  })
})

describe('a repo sent', () => {
  it('goes into the blob store as it came, and a row says which mirror takes it', async () => {
    const res = await send(
      h.app,
      { remote: 'git@github.com:acme/app.git', folder: 'app', defaultBranch: 'main', refs: { 'refs/heads/main': A } },
      BUNDLE,
    )
    expect(res.statusCode).toBe(202)
    const digest = createHash('sha256').update(BUNDLE).digest('hex')
    expect(res.json()).toMatchObject({ ok: true, repo: 'acme/app', blob: digest, bytes: BUNDLE.length })
    const stored = readFileSync(join(blobRoot, digest.slice(0, 2), `${digest.slice(2)}.zst`))
    expect(zstdDecompressSync(stored)).toEqual(BUNDLE)
    expect((await rows()).at(-1)).toMatchObject({
      repo: 'acme/app',
      remote: 'git@github.com:acme/app.git',
      machineId: MACHINE,
      defaultBranch: 'main',
      refs: { 'refs/heads/main': A },
      shallow: [],
      blob: digest,
      userId: owner.userId,
      takenAt: null,
    })
  })

  it('with nothing new is its refs alone', async () => {
    const res = await send(h.app, { remote: null, folder: 'scratch', refs: { 'refs/heads/main': B } })
    expect(res.statusCode).toBe(202)
    expect((await rows()).at(-1)).toMatchObject({ repo: `local/${MACHINE.slice(0, 12)}/scratch`, blob: null, bytes: 0 })
  })

  it('is refused when it names no mirror, a ref no import sends, or holds no bundle', async () => {
    const before = (await rows()).length
    const bad = [
      [{ remote: null, folder: '..', refs: {} }, BUNDLE, /names no repo/],
      [{ remote: null, folder: 'x', refs: { 'refs/notes/commits': A } }, BUNDLE, /refs\/notes\/commits/],
      [{ remote: null, folder: 'x', refs: { 'refs/heads/main': 'nope' } }, BUNDLE, /refs\/heads\/main/],
      [{ remote: null, folder: 'x', refs: {}, machineId: '../x' }, BUNDLE, /machineId/],
      [{ remote: null, folder: 'x', refs: {} }, Buffer.from('PK\u0003\u0004 a zip'), /not a git bundle/],
    ] as const
    for (const [meta, bundle, why] of bad) {
      const res = await send(h.app, meta, bundle)
      expect([res.statusCode, res.json().error]).toEqual([400, expect.stringMatching(why)])
    }
    expect((await rows()).length).toBe(before)
  })

  it('past the limit is refused, and nothing of it stored', async () => {
    const big = Buffer.concat([BUNDLE, Buffer.alloc(20_000, 2)])
    const res = await send(h.app, { remote: null, folder: 'big', refs: {} }, big)
    expect(res.statusCode).toBe(413)
    const digest = createHash('sha256').update(big).digest('hex')
    expect(() => readFileSync(join(blobRoot, digest.slice(0, 2), `${digest.slice(2)}.zst`))).toThrow()
  })

  it('is refused, saying where, when the blob store won’t take it', async () => {
    const broken = await createHarness({
      blobWriter: { where: 's3://nowhere/blobs', putStream: () => Promise.reject(new Error('AccessDenied')) },
    })
    try {
      const someone = await signup(broken.app, { email: 'owner@broken.test', orgName: 'Broken Co' })
      const t = (await as(broken.app, someone, { method: 'POST', url: '/api/import/tokens' })).json().token
      const res = await send(broken.app, { remote: null, folder: 'x', refs: {} }, BUNDLE, t)
      expect([res.statusCode, res.json().error]).toEqual([503, expect.stringContaining('s3://nowhere/blobs')])
    } finally {
      await broken.close()
    }
  })

  it('is refused, saying why, where the control plane has no blob store', async () => {
    const someone = await signup(bare.app, { email: 'owner@bare.test', orgName: 'Bare Co' })
    const t = (await as(bare.app, someone, { method: 'POST', url: '/api/import/tokens' })).json().token
    const asked = await tips(bare.app, t, [])
    expect([asked.statusCode, asked.json().error]).toEqual([
      503,
      expect.stringMatching(/BLOB_S3_BUCKET|ROUTER_BLOB_DIR/),
    ])
    expect((await send(bare.app, { remote: null, folder: 'x', refs: {} }, BUNDLE, t)).statusCode).toBe(503)
  })
})
