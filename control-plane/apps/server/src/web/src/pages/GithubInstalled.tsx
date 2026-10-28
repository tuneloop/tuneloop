/**
 * Where a GitHub owner lands after installing the App from a link someone sent
 * them. They may have no account here, so this is public and records nothing:
 * the person who connected GitHub sees the installation in Settings, which
 * looks it up as the App (`routes/github.ts`).
 */
import { AuthShell } from '@/components/AuthShell'

export function GithubInstalled() {
  return (
    <AuthShell title="Installed on GitHub" description="The GitHub App is installed.">
      <p className="text-center text-[13.5px] leading-relaxed text-fg">
        Whoever connected GitHub to tuneloop will see it in Settings → GitHub. There is nothing else to do here, and
        you can close this tab.
      </p>
    </AuthShell>
  )
}
