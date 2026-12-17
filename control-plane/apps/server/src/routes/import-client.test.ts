/**
 * The import client, served by the control plane (docs/internal/local-session-import.md, piece 2): what the Import page
 * shows, and the tarball `npx` installs from it.
 */
import { gunzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { packClient } from '../import-client'
import { as, createHarness, signup, type Harness, type Session } from './harness'

const CLI = '#!/usr/bin/env node\nconsole.log("imported")\n'

/** A tarball's entries, as npm unpacks them: name, mode and content. */
function untar(tgz: Buffer): Map<string, { mode: number; body: string }> {
  const tar = gunzipSync(tgz)
  const out = new Map<string, { mode: number; body: string }>()
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512)
    if (header.every((b) => b === 0)) break
    const field = (from: number, len: number) =>
      header
        .subarray(from, from + len)
        .toString('utf8')
        .replace(/\0.*$/s, '')
    const size = parseInt(field(124, 12), 8)
    out.set(field(0, 100), {
      mode: parseInt(field(100, 8), 8),
      body: tar.subarray(at + 512, at + 512 + size).toString(),
    })
    at += 512 + Math.ceil(size / 512) * 512
  }
  return out
}

describe('the import client', () => {
  let h: Harness
  let owner: Session
  const client = packClient(Buffer.from(CLI))

  beforeAll(async () => {
    h = await createHarness({ importClient: client })
    owner = await signup(h.app, { email: 'owner@acme.test', orgName: 'Acme' })
  })
  afterAll(() => h.close())

  it('is named for the Import page at the deployment origin, under a name that changes with its content', async () => {
    const res = await as(h.app, owner, { method: 'GET', url: '/api/import/client' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.server).toBe('https://cp.example')
    expect(body.client).toMatch(/^https:\/\/cp\.example\/api\/import\/client\/tuneloop-import-[0-9a-f]{12}\.tgz$/)
    expect(packClient(Buffer.from(CLI + '// changed\n')).file).not.toBe(client.file)
    expect((await h.app.inject({ method: 'GET', url: '/api/import/client' })).statusCode).toBe(401)
  })

  it('downloads without a session, as a package npx can run', async () => {
    const res = await h.app.inject({ method: 'GET', url: `/api/import/client/${client.file}` })
    expect(res.statusCode).toBe(200)
    const entries = untar(res.rawPayload)
    const manifest = JSON.parse(entries.get('package/package.json')!.body)
    expect(manifest).toMatchObject({ name: 'tuneloop-import', type: 'module', bin: { 'tuneloop-import': 'cli.js' } })
    expect(entries.get('package/cli.js')).toEqual({ mode: 0o755, body: CLI })
  })

  it('serves nothing under any other name', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/api/import/client/tuneloop-import-000000000000.tgz' })
    expect(res.statusCode).toBe(404)
  })

  it('says so when this deployment was built without it', async () => {
    const bare = await createHarness({ importClient: null })
    try {
      const who = await signup(bare.app, { email: 'o@b.test', orgName: 'B' })
      const res = await as(bare.app, who, { method: 'GET', url: '/api/import/client' })
      expect(res.statusCode).toBe(503)
      expect(res.json().error).toMatch(/pnpm build/)
    } finally {
      await bare.close()
    }
  })
})
