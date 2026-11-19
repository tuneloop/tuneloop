/**
 * An organization's sandbox recipe on the Session Replay tab (docs/sandbox-images.md, AL-283): the Dockerfile for
 * its sandbox image and an install script per repo, kept in the gateway's `sandbox_recipes`, which the recipe agent
 * writes and the mining service builds. What is checked: the page reads the version sessions use and the latest,
 * with its checks and the agent's notes, and the history; an owner or admin saves an edit as a new version for
 * the setup's provider and base image, with the repos' commits it was written from; "write it again" asks the
 * agent; members and other organizations reach none of it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let member: Session
let rival: Session

const DOCKERFILE = 'ARG BASE\nFROM ${BASE}\n# acme/web: .nvmrc asks for 22\nRUN npm i -g n && n 22\n'
const COMMIT = 'a'.repeat(40)

const shown = (who: Session) => as(h.app, who, { method: 'GET', url: '/api/sandbox/recipe' })
const save = (who: Session, payload: Record<string, unknown>) =>
  as(h.app, who, { method: 'POST', url: '/api/sandbox/recipe', payload })
const again = (who: Session) => as(h.app, who, { method: 'POST', url: '/api/sandbox/recipe/again' })

async function setup(orgId: string, userId: string, baseImage: string | null = null) {
  await h.db.run(
    `INSERT INTO org_sandbox (org_id, provider, base_image, max_sandboxes, updated_by) VALUES ($1, 'docker', $2, 4, $3)`,
    [orgId, baseImage, userId],
  )
}

/** A version as the agent or the mining service leaves it. */
async function version(orgId: string, v: number, fields: Record<string, unknown> = {}) {
  const row = {
    dockerfile: DOCKERFILE,
    installs: { 'acme/web': 'n auto\nnpm ci || npm install\n' },
    read_at: { 'acme/web': COMMIT },
    written_by: 'agent',
    notes: { 'acme/web': { status: 'done', note: 'Node 22 from .nvmrc' } },
    provider: 'docker',
    base_image: 'ghcr.io/tuneloop/sandbox:2',
    status: 'ready',
    image_ref: `sha256:v${v}`,
    checks: { 'acme/web': { ok: true, log: 'added 9 packages' } },
    error: null,
    ...fields,
  }
  await h.db.run(
    `INSERT INTO sandbox_recipes (org_id, version, dockerfile, installs, read_at, written_by, notes, provider, base_image,
                                  status, image_ref, checks, error, round)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      orgId,
      v,
      row.dockerfile,
      JSON.stringify(row.installs),
      JSON.stringify(row.read_at),
      row.written_by,
      row.notes === null ? null : JSON.stringify(row.notes),
      row.provider,
      row.base_image,
      row.status,
      row.image_ref,
      row.checks === null ? null : JSON.stringify(row.checks),
      row.error,
      row.written_by === 'agent' ? 1 : null,
    ],
  )
}

beforeAll(async () => {
  h = await createHarness({ sandboxProviders: ['docker'] })
  owner = await signup(h.app, { email: 'owner@recipe.test', orgName: 'Recipe Co' })
  admin = await inviteAndAccept(h.app, owner, { email: 'admin@recipe.test', role: 'admin' })
  member = await inviteAndAccept(h.app, owner, { email: 'member@recipe.test', role: 'member' })
  rival = await signup(h.app, { email: 'owner@rival-recipe.test', orgName: 'Rival Recipe Co' })
}, 120_000)

afterAll(async () => {
  await h?.close()
})

beforeEach(async () => {
  await h.db.run(`DELETE FROM recipe_requests`)
  await h.db.run(`DELETE FROM sandbox_recipes`)
  await h.db.run(`DELETE FROM org_sandbox`)
})

describe('reading', () => {
  it('with nothing written yet: no versions, nothing asked', async () => {
    await setup(owner.orgId, owner.userId)
    const res = await shown(owner)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ current: null, latest: null, versions: [], asking: null })
  })

  it('the version sessions use, the latest with its checks and notes, and every version newest first', async () => {
    await setup(owner.orgId, owner.userId)
    await version(owner.orgId, 1)
    await version(owner.orgId, 2, {
      written_by: admin.userId,
      status: 'failed',
      image_ref: 'sha256:v2',
      checks: { 'acme/web': { ok: false, log: 'npm ERR! 404 left-pad' } },
      error: "acme/web's install script failed its check",
      notes: null,
    })
    const body = (await shown(owner)).json()
    expect(body.current).toMatchObject({ version: 1, status: 'ready', baseImage: 'ghcr.io/tuneloop/sandbox:2' })
    expect(body.latest).toMatchObject({
      version: 2,
      status: 'failed',
      error: "acme/web's install script failed its check",
      dockerfile: DOCKERFILE,
      installs: { 'acme/web': 'n auto\nnpm ci || npm install\n' },
      checks: { 'acme/web': { ok: false, log: 'npm ERR! 404 left-pad' } },
      writtenBy: { agent: false, name: 'admin@recipe.test' },
    })
    expect(body.current.notes).toEqual({ 'acme/web': { status: 'done', note: 'Node 22 from .nvmrc' } })
    expect(body.versions.map((v: any) => [v.version, v.status, v.writtenBy.agent])).toEqual([
      [2, 'failed', false],
      [1, 'ready', true],
    ])
  })

  it('a version for another provider or base image is not the one sessions use', async () => {
    await setup(owner.orgId, owner.userId, 'ghcr.io/acme/dev:3')
    await version(owner.orgId, 1)
    const body = (await shown(owner)).json()
    expect(body.current).toBeNull()
    expect(body.latest.version).toBe(1)
  })

  it('what the agent is asked to do, while it is', async () => {
    await setup(owner.orgId, owner.userId)
    await h.db.run(
      `INSERT INTO recipe_requests (org_id, reason, repos, status) VALUES ($1, 'repos', '["acme/web"]', 'running')`,
      [owner.orgId],
    )
    expect((await shown(owner)).json().asking).toMatchObject({
      reason: 'repos',
      status: 'running',
      repos: ['acme/web'],
    })
  })

  it('members and other organizations reach none of it', async () => {
    await setup(owner.orgId, owner.userId)
    await version(owner.orgId, 1)
    expect((await shown(member)).statusCode).toBe(403)
    expect((await save(member, { dockerfile: DOCKERFILE, installs: {} })).statusCode).toBe(403)
    expect((await again(member)).statusCode).toBe(403)
    await setup(rival.orgId, rival.userId)
    expect((await shown(rival)).json().latest).toBeNull()
  })
})

describe('saving an edit', () => {
  it('is a new version, queued to build, for the setup, from the commits the latest was written from', async () => {
    await setup(owner.orgId, owner.userId)
    await version(owner.orgId, 1)
    const res = await save(admin, {
      dockerfile: DOCKERFILE + 'RUN apt-get update && apt-get install -y protobuf-compiler\n',
      installs: { 'acme/web': 'n auto\npnpm install\n' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().latest).toMatchObject({ version: 2, status: 'queued', writtenBy: { agent: false } })
    const row = await h.db.get<Record<string, any>>(`SELECT * FROM sandbox_recipes WHERE version = 2`)
    expect(row).toMatchObject({
      written_by: admin.userId,
      round: null,
      provider: 'docker',
      base_image: 'ghcr.io/tuneloop/sandbox:2',
      read_at: { 'acme/web': COMMIT },
      installs: { 'acme/web': 'n auto\npnpm install\n' },
    })
  })

  it('refuses a script for a repo the recipe was not written from, a USER, and an edit before any version', async () => {
    await setup(owner.orgId, owner.userId)
    let res = await save(owner, { dockerfile: DOCKERFILE, installs: {} })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/the recipe agent writes the first version/)
    await version(owner.orgId, 1)
    res = await save(owner, { dockerfile: DOCKERFILE, installs: { 'acme/api': 'make\n' } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/acme\/api/)
    res = await save(owner, { dockerfile: DOCKERFILE + 'USER node\n', installs: {} })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/run as root/)
  })
})

describe('writing it again', () => {
  it('asks the agent to write the recipe from the start, for the repos it covers', async () => {
    await setup(owner.orgId, owner.userId)
    await version(owner.orgId, 1)
    const res = await again(owner)
    expect(res.statusCode).toBe(200)
    expect(res.json().asking).toMatchObject({ reason: 'asked', status: 'queued', repos: ['acme/web'] })
    expect((await again(owner)).statusCode).toBe(409)
  })
})
