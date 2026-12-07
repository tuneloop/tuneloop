/**
 * Where someone setting up GitHub with no account here lands: after
 * installing the App from a link they were sent (`/github/installed`), or
 * when a flow begun from a setup link ends some other way
 * (`/github/done?outcome=…`). Public, and it records nothing.
 */
import { AuthShell } from '@/components/AuthShell'
import { queryParam } from '@/router'

/** Registered on GitHub and then refused here: the App made there is unused. */
const ORPHANED =
  'The App just created on GitHub is not used; delete it under your GitHub organization’s Developer settings.'

const OUTCOMES: Record<string, { title: string; description: string; body: string }> = {
  installed: {
    title: 'Installed on GitHub',
    description: 'The GitHub App is installed.',
    body: 'Whoever connected GitHub to tuneloop will see it in Settings → Integrations. There is nothing else to do here, and you can close this tab.',
  },
  connected: {
    title: 'Already connected',
    description: 'Nothing was changed.',
    body: `This organization already has a GitHub App connected. ${ORPHANED}`,
  },
  used: {
    title: 'Link already used',
    description: 'Nothing was changed.',
    body: `This setup link was already used to connect GitHub. ${ORPHANED}`,
  },
  expired: {
    title: 'Setup expired',
    description: 'Nothing was changed.',
    body: 'This setup took longer than GitHub allows, or the link has lapsed. Open the setup link again, or ask whoever sent it for a new one.',
  },
  failed: {
    title: 'GitHub refused',
    description: 'Nothing was changed.',
    body: 'GitHub could not be reached, or would not hand over the App. Open the setup link again to retry.',
  },
}

export function GithubInstalled() {
  const outcome = OUTCOMES[queryParam('outcome') ?? 'installed'] ?? OUTCOMES.installed!
  return (
    <AuthShell title={outcome.title} description={outcome.description}>
      <p className="text-center text-[13.5px] leading-relaxed text-fg">{outcome.body}</p>
    </AuthShell>
  )
}
