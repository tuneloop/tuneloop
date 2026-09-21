/**
 * The shell, and the auth gate.
 *
 * `/invite` is decided before the gate, because the recipient has a token and
 * no session -- that is the whole reason this app has a router. Everything
 * else is behind a signed-in viewer, and the nav shows what the viewer's role
 * can reach. The server refuses the rest regardless; nothing here is a
 * security boundary.
 */
import { Auth } from '@/pages/Auth'
import { AcceptInvite } from '@/pages/AcceptInvite'
import { Keys } from '@/pages/Keys'
import { Members } from '@/pages/Members'
import { Providers } from '@/pages/Providers'
import { Publish } from '@/pages/Publish'
import { Routing } from '@/pages/Routing'
import { Settings } from '@/pages/Settings'
import { Usage } from '@/pages/Usage'
import { ConfigProvider } from '@/config-state'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/misc'
import { navigate, usePath } from '@/router'
import { useSession } from '@/session'
import { cn } from '@/lib/utils'

const TABS = [
  { path: '/', label: 'Providers' },
  { path: '/routing', label: 'Routing' },
  { path: '/publish', label: 'Publish' },
  { path: '/usage', label: 'Usage' },
  { path: '/keys', label: 'Keys' },
  { path: '/members', label: 'Members' },
  { path: '/settings', label: 'Settings' },
]

/** The configuration pages share one loader; the rest do not need it. */
const CONFIG_PATHS = new Set(['/', '/routing', '/publish'])

export function App() {
  const path = usePath()
  const { me, loading, signOut } = useSession()

  if (path === '/invite') return <AcceptInvite />
  if (loading) {
    return <div className="flex min-h-full items-center justify-center text-sm text-muted-fg">Loading…</div>
  }
  if (!me) return <Auth />

  return (
    <div className="min-h-full">
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-4xl items-center gap-4 px-6 py-3">
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-semibold tracking-tight">{me.org?.name ?? 'tuneloop'}</span>
            <span className="truncate text-xs text-muted-fg">{me.user.email}</span>
          </div>
          <Badge tone="primary" className="ml-auto">
            {me.user.role}
          </Badge>
          <Button variant="ghost" size="sm" onClick={() => void signOut()}>
            Sign out
          </Button>
        </div>
        <nav className="mx-auto flex max-w-4xl gap-1 px-6">
          {TABS.map((tab) => (
            <button
              key={tab.path}
              onClick={() => navigate(tab.path)}
              className={cn(
                '-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors',
                path === tab.path
                  ? 'border-primary text-fg'
                  : 'border-transparent text-muted-fg hover:text-fg',
              )}
            >
              {tab.label}
            </button>
          ))}
        </nav>
      </header>
      <main className="mx-auto max-w-4xl px-6 py-8">
        {CONFIG_PATHS.has(path) ? (
          <ConfigProvider>
            {path === '/routing' ? <Routing /> : path === '/publish' ? <Publish /> : <Providers />}
          </ConfigProvider>
        ) : path === '/usage' ? (
          <Usage />
        ) : path === '/keys' ? (
          <Keys />
        ) : path === '/settings' ? (
          <Settings />
        ) : (
          <Members />
        )}
      </main>
    </div>
  )
}
