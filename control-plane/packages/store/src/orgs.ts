/**
 * Organizations.
 *
 * The rows live in the gateway's ledger -- `migrations/017_organizations.sql`
 * in the repository root -- because the gateway reads them. This module writes
 * them, which is a different question from who migrates them: the control
 * plane is the only thing that creates an organization, and the gateway is the
 * only thing that reads `active_config_version` on the request path.
 *
 * **There is no seeded row and no bootstrap mode.** A self-hosted deployment
 * gets an organization the same way a hosted one does: somebody signs up. The
 * first signup is only notable for being first.
 */
import type { DB, PgHandle } from './db'
import { newOrgId, slugify } from './ids'
import { createActiveUser } from './users'

export type RoutingSource = 'template' | 'forked'

export interface Org {
  id: string
  name: string
  slug: string
  activeConfigVersion: number | null
  routingSource: RoutingSource
  createdAt: Date
}

const SELECT_ORG = `SELECT id, name, slug,
                           active_config_version AS "activeConfigVersion",
                           routing_source AS "routingSource",
                           created_at AS "createdAt"
                    FROM organizations`

export async function findOrg(db: DB, id: string): Promise<Org | undefined> {
  return db.get<Org>(`${SELECT_ORG} WHERE id = $1`, [id])
}

export async function findOrgBySlug(db: DB, slug: string): Promise<Org | undefined> {
  return db.get<Org>(`${SELECT_ORG} WHERE slug = $1`, [slug])
}

/** Rename. The slug is not touched: it is in URLs, and a rename must not
 * orphan a link. Changing a slug is a separate, deliberate action. */
export async function renameOrg(db: DB, id: string, name: string): Promise<boolean> {
  return (await db.run(`UPDATE organizations SET name = $1 WHERE id = $2`, [name, id])) > 0
}

/** Whether any organization exists at all. The signup form reads this to know
 * whether it is the first one -- a cosmetic difference in wording, never a
 * difference in what the route does. */
export async function orgCount(db: DB): Promise<number> {
  const row = await db.get<{ n: number }>(`SELECT COUNT(*)::int AS n FROM organizations`)
  return row?.n ?? 0
}

/** A unique-violation, and on which constraint. `pg` reports both; the caller
 * needs to tell "that slug is taken, pick another" from "that email already
 * has an account", and the two are one error class apart. */
function uniqueViolationOn(err: unknown): string | null {
  const e = err as { code?: string; constraint?: string }
  return e?.code === '23505' ? (e.constraint ?? '') : null
}

/** Thrown when the address already has an account somewhere in the deployment. */
export class EmailTakenError extends Error {
  constructor() {
    super('an account with this email already exists')
    this.name = 'EmailTakenError'
  }
}

/** Thrown when signup is closed because an organization already exists. */
export class SignupClosedError extends Error {
  constructor() {
    super('signup is closed; ask an administrator for an invitation')
    this.name = 'SignupClosedError'
  }
}

export interface NewOrg {
  orgId: string
  slug: string
  userId: string
}

/**
 * Sign up: one organization and its first owner, in one transaction.
 *
 * Both or neither. A half-built signup is an organization nobody can log into,
 * which nothing in the UI can repair and which would sit in the table
 * indefinitely holding a slug.
 *
 * The slug is derived from the name and is not unique by construction, so a
 * collision is retried with a suffix. The retry is around the whole
 * transaction rather than inside it: a unique violation aborts the transaction
 * it happens in, so a savepoint-less retry within one would fail on the next
 * statement with `current transaction is aborted`. An email collision is not
 * retried -- it is the caller's 409, and retrying would only produce the same
 * error with a different slug.
 */
export async function createOrgWithOwner(
  db: PgHandle,
  input: { orgName: string; email: string; passwordHash: string; name: string | null; onlyIfEmpty?: boolean },
): Promise<NewOrg> {
  const base = slugify(input.orgName)
  for (let attempt = 0; attempt < 6; attempt++) {
    // The first attempt tries the clean slug; later ones append entropy rather
    // than a counter, so two concurrent signups of the same name do not both
    // walk to `-2` and collide again.
    const slug = attempt === 0 ? base : `${base}-${newOrgId().slice(4, 4 + 4)}`
    const orgId = newOrgId()
    try {
      return await db.tx(async (tx) => {
        if (input.onlyIfEmpty) {
          // Serialize first-org creation across concurrent signups on the same schema
          // so only one request can claim the empty-deployment slot.
          await tx.run(`SELECT pg_advisory_xact_lock(hashtext(current_schema() || ':first_org_signup'))`)
          const existing = await tx.get<{ id: string }>(`SELECT id FROM organizations LIMIT 1`)
          if (existing) throw new SignupClosedError()
        }
        await tx.run(`INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)`, [orgId, input.orgName, slug])
        const userId = await createActiveUser(tx, {
          orgId,
          email: input.email,
          passwordHash: input.passwordHash,
          name: input.name,
          role: 'owner',
        })
        return { orgId, slug, userId }
      })
    } catch (err) {
      const constraint = uniqueViolationOn(err)
      if (constraint === null) throw err
      if (constraint.includes('email')) throw new EmailTakenError()
      if (!constraint.includes('slug')) throw err
      // Otherwise: the slug was taken. Try another.
    }
  }
  throw new Error('could not find a free slug for this organization name')
}
