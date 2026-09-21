/**
 * Writing and clearing a provider's sealed credential.
 *
 * Its own file rather than two more functions in `config-rows.ts`, because a
 * credential is the one column in this schema with a rule the others do not
 * have: **it is written and never read back to a caller.** Everything here is
 * an `UPDATE` that returns a row count, and there is deliberately no
 * `getCredential`. The only reader is `readConfigRows`, on its way to the
 * compiler, and `public.ts` is what stands between that and a response.
 *
 * Both writes carry `where org_id = $1` like everything else, and both keep
 * `credential` and `credential_key_version` in step -- the migration's check
 * constraint would refuse them otherwise, which is the point of having it.
 */
import type { SealedCredential } from '@tuneloop/cp-config'
import type { DB } from './db'

/** Enough to decide what kind of credential a provider may hold, and what it holds now. */
export interface ProviderIdentity {
  id: string
  providerKey: string
  transport: string
  optional: boolean
  /**
   * The `kind` tag, read out of the blob without opening it.
   *
   * The same thing the gateway's validator reads -- `WrongCredentialKind`
   * inspects the variant and never the material -- which is what lets a
   * stateless endpoint check it and what lets this query return it.
   */
  credentialKind: string | null
}

/**
 * The provider a credential is about to be written to.
 *
 * Read before sealing rather than after, for two reasons: a 404 for another
 * organization's provider id must come before anything is encrypted, and the
 * transport decides which kinds are acceptable -- an HTTP provider takes an API
 * key and a Bedrock one does not.
 */
export async function findProvider(
  db: DB,
  orgId: string,
  providerId: string,
): Promise<ProviderIdentity | null> {
  const row = await db.get<ProviderIdentity>(
    `SELECT id, provider_key AS "providerKey", transport, optional,
            credential->>'kind' AS "credentialKind"
       FROM org_providers WHERE org_id = $1 AND id = $2`,
    [orgId, providerId],
  )
  return row ?? null
}

export interface SetCredentialInput {
  credential: SealedCredential
  keyVersion: number
  /** The user who set it. Null only where there is no session, which is nowhere today. */
  setBy: string | null
}

export async function setCredential(
  db: DB,
  orgId: string,
  providerId: string,
  input: SetCredentialInput,
): Promise<boolean> {
  const n = await db.run(
    `UPDATE org_providers
        SET credential = $3, credential_key_version = $4,
            credential_set_at = now(), credential_set_by = $5
      WHERE org_id = $1 AND id = $2`,
    [orgId, providerId, JSON.stringify(input.credential), input.keyVersion, input.setBy],
  )
  return n > 0
}

/**
 * Clear it.
 *
 * **Not the same as deleting the provider**, and the difference is load-bearing
 * since R5. An unmarked provider with no credential is a local model server
 * that needs none; one marked `optional` with no credential is an account that
 * has been switched off, and its models go unavailable rather than being called
 * unauthenticated. Clearing is how the second is done, which is why the route
 * above this warns when the provider is not marked.
 */
export async function clearCredential(db: DB, orgId: string, providerId: string): Promise<boolean> {
  const n = await db.run(
    `UPDATE org_providers
        SET credential = NULL, credential_key_version = NULL,
            credential_set_at = NULL, credential_set_by = NULL
      WHERE org_id = $1 AND id = $2 AND credential IS NOT NULL`,
    [orgId, providerId],
  )
  return n > 0
}
