/**
 * Each repo's sandbox recipe on the Benchmarks tab (docs/internal/sandbox-images.md, AL-289): a Dockerfile for the repo's
 * image and its install script, kept per repo in the gateway's `sandbox_recipes`, which the recipe agent writes as a
 * study's first step and the mining service builds. What is checked: the page lists each repo with the version
 * sessions use, the latest with the agent's note, the history, what the agent is doing for it, and the install
 * steps that failed in its session snapshots since its current version was built; an owner or admin saves an edit
 * as a new version for the setup's provider and base image, from the commit the latest was written from; "write it
 * again" asks the agent for that repo; members and other organizations reach none of it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { as, createHarness, inviteAndAccept, signup, type Harness, type Session } from './harness'

let h: Harness
let owner: Session
let admin: Session
let member: Session
let rival: Session

const DOCKERFILE = 'ARG BASE\nFROM ${BASE}\n# .nvmrc asks for 22\nRUN npm i -g n && n 22\n'
const COMMIT = 'a'.repeat(40)

const shown = (who: Session) => as(h.app, who, { method: 'GET', url: '/api/sandbox/recipe' })
const save = (who: Session, payload: Record<string, unknown>) =>
  as(h.app, who, { method: 'POST', url: '/api/sandbox/recipe', payload })
const again = (who: Session, repo: string) =>
  as(h.app, who, { method: 'POST', url: '/api/sandbox/recipe/again', payload: { repo } })
const repoOf = (body: any, repo: string) => body.repos.find((r: any) => r.repo === repo)

async function setup(orgId: string, userId: string, baseImage: string | null = null) {
  await h.db.run(
    `INSERT INTO org_sandbox (org_id, provider, base_image, max_sandboxes, updated_by) VALUES ($1, 'docker', $2, 4, $3)`,
    [orgId, baseImage, userId],
  )
}

/** A repo's version as the agent or the mining service leaves it. */
async function version(orgId: string, repo: string, v: number, fields: Record<string, unknown> = {}) {
  const row = {
    dockerfile: DOCKERFILE,
    install: 'n auto\nnpm ci || npm install\n',
    read_at: COMMIT,
    written_by: 'agent',
    note: { status: 'done', note: 'Node 22 from .nvmrc' },
    provider: 'docker',
    base_image: 'ghcr.io/tuneloop/sandbox:2',
    status: 'ready',
    image_ref: `sha256:v${v}`,
    error: null,
    finished_at: new Date(Date.now() - 3600_000),
    ...fields,
  }
  await h.db.run(
    `INSERT INTO sandbox_recipes (org_id, repo, version, dockerfile, install, read_at, written_by, note, provider,
                                  base_image, status, image_ref, error, round, finished_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      orgId,
      repo,
      v,
      row.dockerfile,
      row.install,
      row.read_at,
      row.written_by,
      row.note === null ? null : JSON.stringify(row.note),
      row.provider,
      row.base_image,
      row.status,
      row.image_ref,
      row.error,
      row.written_by === 'agent' ? 1 : null,
      row.finished_at,
    ],
  )
}

/** A session snapshot as the mining service leaves it: its checkouts, the start's first, and its failed steps. */
async function snapshot(orgId: string, key: string, repo: string, reasons: string[], minutesAgo = 5) {
  await h.db.run(
    `INSERT INTO tr_session_snapshots (org_id, key, session_id, provider, status, ref, checkouts, reasons, created_at)
     VALUES ($1, $2, $3, 'docker', 'ok', 'sha256:s', $4, $5, now() - make_interval(mins => $6))`,
    [
      orgId,
      key,
      `sess-${key}`,
      JSON.stringify([
        { path: '/Users/b/web', repo, commit: COMMIT },
        { path: '/Users/b/lib', repo: 'acme/lib', commit: COMMIT },
      ]),
      JSON.stringify(reasons),
      minutesAgo,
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
  await h.db.run(`DELETE FROM tr_session_snapshots`)
  await h.db.run(`DELETE FROM org_sandbox`)
})

describe('reading', () => {
  it('with nothing written or asked for yet: no repos', async () => {
    await setup(owner.orgId, owner.userId)
    const res = await shown(owner)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ repos: [] })
  })

  it('each repo: the version sessions use, the latest with its note, and every version newest first', async () => {
    await setup(owner.orgId, owner.userId)
    await version(owner.orgId, 'acme/web', 1)
    await version(owner.orgId, 'acme/web', 2, {
      written_by: admin.userId,
      status: 'failed',
      image_ref: null,
      error: 'docker could not build the image: E: Unable to locate package nodejs-22',
      note: null,
    })
    await version(owner.orgId, 'acme/api', 1, { install: 'go mod download\n' })
    const body = (await shown(owner)).json()
    expect(body.repos.map((r: any) => r.repo)).toEqual(['acme/api', 'acme/web'])
    const web = repoOf(body, 'acme/web')
    expect(web.current).toMatchObject({ version: 1, status: 'ready', baseImage: 'ghcr.io/tuneloop/sandbox:2' })
    expect(web.current.note).toEqual({ status: 'done', note: 'Node 22 from .nvmrc' })
    expect(web.latest).toMatchObject({
      version: 2,
      status: 'failed',
      error: 'docker could not build the image: E: Unable to locate package nodejs-22',
      dockerfile: DOCKERFILE,
      install: 'n auto\nnpm ci || npm install\n',
      writtenBy: { agent: false, name: 'admin@recipe.test' },
    })
    expect(web.versions.map((v: any) => [v.version, v.status, v.writtenBy.agent])).toEqual([
      [2, 'failed', false],
      [1, 'ready', true],
    ])
    expect(repoOf(body, 'acme/api').latest.install).toBe('go mod download\n')
  })

  it('a version for another provider or base image is not the one sessions use', async () => {
    await setup(owner.orgId, owner.userId, 'ghcr.io/acme/dev:3')
    await version(owner.orgId, 'acme/web', 1)
    const web = repoOf((await shown(owner)).json(), 'acme/web')
    expect(web.current).toBeNull()
    expect(web.latest.version).toBe(1)
  })

  it('what the agent is doing for a repo, and why a request it finished wrote nothing', async () => {
    await setup(owner.orgId, owner.userId)
    await h.db.run(
      `INSERT INTO recipe_requests (org_id, reason, repos, status) VALUES ($1, 'study', '["acme/web"]', 'running')`,
      [owner.orgId],
    )
    await h.db.run(
      `INSERT INTO recipe_requests (org_id, reason, repos, status, error)
       VALUES ($1, 'study', '["acme/api"]', 'failed', 'the agent gave no answer')`,
      [owner.orgId],
    )
    const body = (await shown(owner)).json()
    expect(repoOf(body, 'acme/web')).toMatchObject({
      latest: null,
      asking: { reason: 'study', status: 'running' },
      unwritten: null,
    })
    expect(repoOf(body, 'acme/api')).toMatchObject({
      latest: null,
      asking: null,
      unwritten: 'the agent gave no answer',
    })
  })

  it("the install steps that failed in the repo's own snapshots since its current version was built", async () => {
    await setup(owner.orgId, owner.userId)
    await version(owner.orgId, 'acme/web', 1)
    await snapshot(owner.orgId, 'k1', 'acme/web', [
      '[install] step 0 failed: npm ERR! 404 left-pad',
      '/Users/b/lib: [install] step 0 failed: make: *** no rule',
    ])
    await snapshot(owner.orgId, 'k2', 'acme/web', ['[install] step 0 failed: from before v1'], 24 * 60)
    await snapshot(owner.orgId, 'k3', 'acme/api', ['[install] step 0 failed: not its repo'])
    const web = repoOf((await shown(owner)).json(), 'acme/web')
    expect(web.failedSteps).toEqual([
      { sessionId: 'sess-k1', step: '[install] step 0 failed: npm ERR! 404 left-pad', at: expect.any(String) },
    ])
  })

  it('members can read recipe status, while only admins save or rebuild; other organizations reach none of it', async () => {
    await setup(owner.orgId, owner.userId)
    await version(owner.orgId, 'acme/web', 1)
    const readRes = await shown(member)
    expect(readRes.statusCode).toBe(200)
    expect(repoOf(readRes.json(), 'acme/web')).toMatchObject({ repo: 'acme/web' })
    expect((await save(member, { repo: 'acme/web', dockerfile: DOCKERFILE, install: '' })).statusCode).toBe(403)
    expect((await again(member, 'acme/web')).statusCode).toBe(403)
    await setup(rival.orgId, rival.userId)
    expect((await shown(rival)).json().repos).toEqual([])
  })
})

describe('saving an edit', () => {
  it('is a new version of the repo, queued to build, for the setup, from the commit the latest was written from', async () => {
    await setup(owner.orgId, owner.userId)
    await version(owner.orgId, 'acme/web', 1)
    const res = await save(admin, {
      repo: 'acme/web',
      dockerfile: DOCKERFILE + 'RUN apt-get update && apt-get install -y protobuf-compiler\n',
      install: 'n auto\npnpm install\n',
    })
    expect(res.statusCode).toBe(200)
    expect(repoOf(res.json(), 'acme/web').latest).toMatchObject({
      version: 2,
      status: 'queued',
      writtenBy: { agent: false },
    })
    const row = await h.db.get<Record<string, any>>(`SELECT * FROM sandbox_recipes WHERE version = 2`)
    expect(row).toMatchObject({
      repo: 'acme/web',
      written_by: admin.userId,
      round: null,
      provider: 'docker',
      base_image: 'ghcr.io/tuneloop/sandbox:2',
      read_at: COMMIT,
      install: 'n auto\npnpm install\n',
    })
  })

  it('refuses an edit of a repo with no version yet, and a USER', async () => {
    await setup(owner.orgId, owner.userId)
    let res = await save(owner, { repo: 'acme/web', dockerfile: DOCKERFILE, install: 'npm ci\n' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('the recipe agent writes the first version when a study starts')
    await version(owner.orgId, 'acme/web', 1)
    res = await save(owner, { repo: 'acme/web', dockerfile: DOCKERFILE + 'USER node\n', install: 'npm ci\n' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/run as root/)
  })
})

describe('writing it again', () => {
  it('asks the agent to write the repo from the start, once at a time', async () => {
    await setup(owner.orgId, owner.userId)
    await version(owner.orgId, 'acme/web', 1)
    await version(owner.orgId, 'acme/api', 1)
    const res = await again(owner, 'acme/web')
    expect(res.statusCode).toBe(200)
    expect(repoOf(res.json(), 'acme/web').asking).toMatchObject({ reason: 'asked', status: 'queued' })
    expect(repoOf(res.json(), 'acme/api').asking).toBeNull()
    expect((await again(owner, 'acme/web')).statusCode).toBe(409)
    expect((await again(owner, 'acme/api')).statusCode).toBe(200) // another repo is its own
    const res2 = await again(owner, 'acme/none')
    expect(res2.statusCode).toBe(400)
    expect(res2.json().error).toBe('the recipe agent writes the first version when a study starts')
  })
})
