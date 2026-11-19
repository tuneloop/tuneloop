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

/** The hint under "Sandboxes at once", in words the user approved (AL-292): on Docker, where to read before raising it. */
export function countHint(provider: SandboxProvider): string {
  return provider === 'docker'
    ? '1 to 100. Sandboxes share this machine’s memory; before raising it, see Memory and disk in the README.'
    : '1 to 100.'
}
