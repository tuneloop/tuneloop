/**
 * Roles, as the pages read them. The server decides every permission
 * (`packages/store/src/policy.ts`); these only decide what to show.
 */
import type { OrgRole } from './api'

/** An owner or an admin: the controls a team lead and a member don't get. */
export function isAdmin(role: OrgRole | null | undefined): boolean {
  return role === 'owner' || role === 'admin'
}

/** How a role reads on the page. */
export const ROLE_LABELS: Record<OrgRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  'team-lead': 'Team lead',
  member: 'Member',
}

/** Concise explanation of each role's visibility and management scope. */
export const ROLE_DESCRIPTIONS: Record<OrgRole, string> = {
  owner: 'Full organization access, configuration, members, and organization ownership.',
  admin: 'Organization-wide Sessions, Artifacts, Metrics, Benchmarks, Gateway, Integrations, and member management.',
  'team-lead': 'Sessions, Artifacts, and Metrics scoped to their assigned team.',
  member: 'Sessions, Artifacts, and Metrics for their own activity, plus personal gateway keys.',
}
