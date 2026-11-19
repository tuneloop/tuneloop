import type { SandboxProvider } from '@/lib/api'

/**
 * The Sandbox form's "Sandboxes at once" once another provider is picked. A
 * count at the last provider's own default moves to the new one's (one on
 * Docker, AL-292), so picking Docker never keeps a count meant for a cluster;
 * any other count is the user's, and stays.
 */
export function countOnPick(
  count: string,
  from: SandboxProvider,
  to: SandboxProvider,
  defaults: Readonly<Record<SandboxProvider, number>>,
): string {
  return count === String(defaults[from]) ? String(defaults[to]) : count
}
