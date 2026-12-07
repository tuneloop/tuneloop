/**
 * The shell, and the auth gate.
 *
 * `/invite` is decided before the gate, because the recipient has a token and
 * no session -- that is the whole reason this app has a router. Everything
 * else is behind a signed-in viewer, and the nav shows what the viewer's role
 * can reach. The server refuses the rest regardless; nothing here is a
 * security boundary.
 *
 * The chrome -- masthead, tab nav, footer -- mirrors tuneloop-enterprise so the
 * two apps read as one product.
 */
import { Auth } from '@/pages/Auth'
import { AcceptInvite } from '@/pages/AcceptInvite'
import { Artifacts } from '@/pages/Artifacts'
import { Metrics } from '@/pages/Metrics'
import { Gateway } from '@/pages/Gateway'
import { GithubInstalled } from '@/pages/GithubInstalled'
import { GithubSetup } from '@/pages/GithubSetup'
import { Onboarding } from '@/pages/onboarding/Onboarding'
import { SessionReplay } from '@/pages/SessionReplay'
import { Sessions } from '@/pages/Sessions'
import { Settings } from '@/pages/Settings'
import { ConfigProvider } from '@/config-state'
import { onboarding as onboardingApi } from '@/lib/api'
import { gatewayTabFor } from '@/lib/gateway-route'
import { defaultSettingsTab, settingsTabFor } from '@/lib/settings-route'
import { Logo } from '@/components/Logo'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/misc'
import { navigate, usePath } from '@/router'
import { useSession } from '@/session'
import { isAdmin, ROLE_LABELS } from '@/lib/roles'
import { cn } from '@/lib/utils'

const TABS = [
  // Providers, Signals, Routing and Versions, the bar that publishes them, Keys and Usage.
  { path: '/gateway', label: 'Gateway' },
  { path: '/sessions', label: 'Sessions' },
  // The PRs and tickets sessions worked on, and what each cost (docs/artifacts.md §8).
  { path: '/artifacts', label: 'Artifacts' },
  // Cost per shipped artifact first, read one team at a time (docs/metrics.md).
  { path: '/metrics', label: 'Metrics' },
  // Studies (docs/studies.md): a rule's candidates run over whole sessions.
  // Owners and admins only, as the server decides: a study replays everyone's
  // sessions.
  { path: '/benchmarks', label: 'Benchmarks', admins: true },
  { path: '/settings', label: 'Settings' },
]

/**
 * The tab a path shows. Members lives inside Settings now, so `/members` -- an
 * old bookmark or link -- lands there; Import is a dialog on Sessions, so
 * `/import` lands there; Session Replay is Benchmarks, so `/session-replay`
 * lands there. Any other unknown path (including the `/client/` asset prefix)
 * is Gateway, the first tab, with its tab lit.
 */
function tabFor(path: string): string {
  if (TABS.some((tab) => tab.path === path)) return path
  if (path.startsWith('/settings/') || path === '/members' || path === '/teams') return '/settings'
  if (path === '/import') return '/sessions'
  if (path === '/session-replay') return '/benchmarks'
  return '/gateway'
}

/** The masthead, tab nav and main column share one measure. */
const MEASURE = 'mx-auto w-full max-w-[1180px] px-7'

export function App() {
  const path = usePath()
  const { me, loading, refresh, signOut } = useSession()

  if (path === '/invite') return <AcceptInvite />
  // Public: a GitHub owner sent a setup or install link may have no account here.
  if (path === '/github/setup') return <GithubSetup />
  if (path === '/github/installed' || path === '/github/done') return <GithubInstalled />
  if (loading) {
    return <div className="flex min-h-full items-center justify-center text-sm text-muted-fg">Loading…</div>
  }
  if (!me) return <Auth />
  const adminViewer = isAdmin(me.user.role)
  if (adminViewer && (me.org?.onboardingStatus === 'in_progress' || path === '/onboarding')) {
    return (
      <ConfigProvider>
        <Onboarding onExit={(dest) => navigate(dest ?? '/benchmarks')} />
      </ConfigProvider>
    )
  }
  const showResumeSetup = adminViewer && me.org?.onboardingStatus === 'skipped' && !me.org.hasStudies
  // Before Sessions mounts, so it reads `?import=1` and opens with the import dialog.
  if (path === '/import') window.history.replaceState({}, '', '/sessions?import=1')
  // With its query, so a link to a study or run still opens it.
  if (path === '/session-replay') window.history.replaceState({}, '', '/benchmarks' + window.location.search)
  const tab = tabFor(path)

  return (
    <div className="flex min-h-full flex-col">
      <header className="border-b border-border bg-surface">
        <div className={cn(MEASURE, 'flex items-center gap-3 py-[19px]')}>
          <Logo />
          <span className="font-heading text-[23px] font-semibold tracking-[-0.01em]">tuneloop-router</span>
          <div className="ml-auto flex items-center gap-4">
            {showResumeSetup && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  void onboardingApi
                    .resume()
                    .then(() => refresh())
                    .then(() => navigate('/onboarding'))
                }}
              >
                Finish setup
              </Button>
            )}
            <div className="flex min-w-0 flex-col items-end gap-0.5 text-[12px] text-muted-fg">
              <div className="flex items-center gap-1.5">
                <span className="truncate">{me.org?.name ?? 'tuneloop'}</span>
                <Badge tone="primary">{ROLE_LABELS[me.user.role]}</Badge>
              </div>
              <div className="flex items-center gap-2">
                <span className="truncate">{me.user.email}</span>
                <button
                  onClick={() => void signOut()}
                  className="text-muted-fg underline transition-colors hover:text-primary"
                >
                  Sign out
                </button>
              </div>
            </div>
          </div>
        </div>
      </header>
      <nav className="border-b border-border bg-surface">
        <div className={cn(MEASURE, 'flex gap-0.5')}>
          {TABS.filter((t) => !t.admins || isAdmin(me.user.role)).map(({ path: to, label }) => (
            <button
              key={to}
              onClick={() => navigate(to)}
              className={cn(
                // Weights match enterprise's `.tab` (500) and `.tab.on` (600).
                '-mb-px border-b-2 px-[18px] py-3.5 font-heading text-[15px] font-medium transition-colors',
                tab === to ? 'border-primary font-semibold text-fg' : 'border-transparent text-muted-fg hover:text-fg',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </nav>
      <main className={cn(MEASURE, 'flex-1 py-7')}>
        {tab === '/gateway' ? (
          <Gateway tab={gatewayTabFor(path) ?? 'providers'} />
        ) : tab === '/sessions' ? (
          <Sessions />
        ) : tab === '/artifacts' ? (
          <Artifacts />
        ) : tab === '/metrics' ? (
          <Metrics />
        ) : tab === '/benchmarks' ? (
          <SessionReplay />
        ) : (
          <Settings
            tab={settingsTabFor(path, me.user.role, window.location.search) ?? defaultSettingsTab(me.user.role)}
          />
        )}
      </main>
      <footer className="mt-9 flex flex-wrap items-center justify-center gap-2.5 border-t border-border px-7 pb-9 pt-7 text-[13px] text-muted-fg">
        <span>
          Built by the team at{' '}
          <a href="https://tuneloop.io" target="_blank" rel="noopener" className="text-primary hover:underline">
            Tuneloop
          </a>
        </span>
        <span className="text-border">·</span>
        <a href="/docs/control-plane.md" className="text-primary hover:underline">
          Control plane docs
        </a>
        <span className="text-border">·</span>
        <a
          href="mailto:founders@tuneloop.io?subject=control%20plane%20feedback"
          className="text-primary hover:underline"
        >
          Send feedback
        </a>
      </footer>
    </div>
  )
}
