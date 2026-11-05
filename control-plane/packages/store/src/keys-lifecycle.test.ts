import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { DB } from './db'
import { revokeInvite } from './invites'
import { createKey, mintKey } from './keys'
import { createTestDb, type TestDb } from './test-db'
import { createActiveUser, createPendingUser, deleteMember } from './users'

let test: TestDb
let sequence = 0

beforeAll(async () => {
  test = await createTestDb()
  await test.db.run(`INSERT INTO organizations (id, name, slug) VALUES ('org_keys', 'Keys', 'keys')`)
})

afterAll(async () => {
  await test?.close()
})

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Observe a real lock wait, rather than guessing with a sleep. */
async function finishesOrBlocks(operation: Promise<unknown>, pid: number) {
  let finished = false
  void operation.then(
    () => {
      finished = true
    },
    () => {
      finished = true
    },
  )
  return vi.waitFor(
    async () => {
      if (finished) return 'finished'
      const row = await test.db.get<{ blocked: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked`,
        [pid],
      )
      expect(row?.blocked).toBe(true)
      return 'blocked'
    },
    { timeout: 2000, interval: 10 },
  )
}

describe('member removal and key minting', () => {
  async function holder() {
    const input = { orgId: 'org_keys', email: `holder${++sequence}@keys.test`, role: 'member' as const }
    return createActiveUser(test.db, { ...input, passwordHash: 'unused', name: null })
  }

  function mint(db: DB, userId: string) {
    return createKey(db, { orgId: 'org_keys', userId, name: 'racing-key', expiresInDays: null })
  }

  it('waits for an in-flight mint, then revokes its key', async () => {
    const userId = await holder()
    const ready = signal()
    const release = signal()
    let pid = 0
    const minting = test.db.tx(async (tx) => {
      pid = (await tx.get<{ pid: number }>('SELECT pg_backend_pid() AS pid'))!.pid
      const key = await mint(tx, userId)
      ready.resolve()
      await release.promise
      return key
    })
    await ready.promise
    const removing = deleteMember(test.db, 'org_keys', userId)
    try {
      expect(await finishesOrBlocks(removing, pid)).toBe('blocked')
    } finally {
      release.resolve()
      await Promise.allSettled([minting, removing])
    }
    const key = await minting
    expect(await removing).toBe(true)
    const row = await test.db.get<{ revokedAt: Date | null }>(
      `SELECT revoked_at AS "revokedAt" FROM api_keys WHERE id = $1`,
      [key!.id],
    )
    expect(row?.revokedAt).toBeInstanceOf(Date)
  })

  it('refuses a mint that was waiting for the user to be deleted', async () => {
    const userId = await holder()
    const ready = signal()
    const release = signal()
    let pid = 0
    const removing = test.db.tx(async (tx) => {
      pid = (await tx.get<{ pid: number }>('SELECT pg_backend_pid() AS pid'))!.pid
      const removed = await deleteMember(tx, 'org_keys', userId)
      ready.resolve()
      await release.promise
      return removed
    })
    await ready.promise
    const minting = mint(test.db, userId)
    try {
      expect(await finishesOrBlocks(minting, pid)).toBe('blocked')
    } finally {
      release.resolve()
      await Promise.allSettled([minting, removing])
    }
    expect(await removing).toBe(true)
    expect(await minting).toBeUndefined()
    const keys = await test.db.all('SELECT id FROM api_keys WHERE org_id = $1 AND user_id = $2', ['org_keys', userId])
    expect(keys).toHaveLength(0)
  })

  it('refuses an inactive holder even when called directly', async () => {
    const userId = await createPendingUser(test.db, {
      orgId: 'org_keys',
      email: 'pending@keys.test',
      role: 'member',
    })
    expect(await mint(test.db, userId)).toBeUndefined()
  })

  it('withdrawal revokes any keys previously assigned to a pending user', async () => {
    const userId = await createPendingUser(test.db, {
      orgId: 'org_keys',
      email: 'legacy@keys.test',
      role: 'member',
    })
    const key = mintKey()
    // Simulate a key assigned before minting was restricted to active creators.
    await test.db.run(
      `INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash) VALUES ($1, $2, $3, $4, $5, $6)`,
      [key.id, 'org_keys', userId, 'legacy', key.prefix, key.hash],
    )
    expect(await revokeInvite(test.db, 'org_keys', userId)).toBe(true)
    const row = await test.db.get<{ revokedAt: Date | null }>(
      `SELECT revoked_at AS "revokedAt" FROM api_keys WHERE id = $1`,
      [key.id],
    )
    expect(row?.revokedAt).toBeInstanceOf(Date)
  })
})
