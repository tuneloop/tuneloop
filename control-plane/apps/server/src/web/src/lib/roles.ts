/**
 * Roles, as the pages read them. The server decides every permission
 * (`packages/store/src/policy.ts`); these only decide what to show.
 */
import type { OrgRole } from '@/lib/api'

/** An owner or an admin: the controls a team lead and a member don't get. */
export function isAdmin(role: OrgRole | null | undefined): boolean {
  return role === 'owner' || role === 'admin'
}

/** How a role reads on the page. */
export const ROLE_LABELS: Record<OrgRole, string> = {
  owner: 'owner',
  admin: 'admin',
  'team-lead': 'team lead',
  member: 'member',
}
