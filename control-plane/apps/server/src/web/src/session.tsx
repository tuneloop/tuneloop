/**
 * Who is signed in, and a way to ask again.
 *
 * `refresh()` is the point. The pattern this app is modelled on captures its
 * equivalent of `me` once at boot and its own `TBD.md` flags that as a bug
 * class: a viewer whose role changed, whose organization was renamed, or who
 * was suspended keeps seeing the old answer until a full reload, and every
 * permission-shaped decision in the UI is then made against a stale role.
 * Here every mutation that could change the answer calls `refresh`, and the
 * server is still the authority -- the UI hides what a role may not do as a
 * courtesy, and the route refuses it as the rule.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { ApiError, auth, type Me } from '@/lib/api'
import { clearStudyCaches } from '@/pages/studies/cache'

interface SessionState {
  me: Me | null
  loading: boolean
  refresh: () => Promise<void>
  signOut: () => Promise<void>
}

const SessionContext = createContext<SessionState | null>(null)

function viewerScopeKey(me: Me | null): string {
  return me ? `${me.org?.id ?? ''}:${me.user.id}:${me.user.role}:${me.user.team?.id ?? ''}` : ''
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null)
  const [loading, setLoading] = useState(true)
  const scopeRef = useRef('')

  const applyMe = useCallback((next: Me | null) => {
    const nextKey = viewerScopeKey(next)
    if (scopeRef.current && scopeRef.current !== nextKey) {
      clearStudyCaches()
    }
    scopeRef.current = nextKey
    setMe(next)
  }, [])

  const refresh = useCallback(async () => {
    try {
      applyMe(await auth.me())
    } catch (err) {
      // A 401 is the ordinary signed-out answer, not a failure to report.
      if (err instanceof ApiError && err.status === 401) applyMe(null)
      else throw err
    } finally {
      setLoading(false)
    }
  }, [applyMe])

  const signOut = useCallback(async () => {
    await auth.logout()
    clearStudyCaches()
    applyMe(null)
  }, [applyMe])

  useEffect(() => {
    void refresh()
  }, [refresh])

  return <SessionContext.Provider value={{ me, loading, refresh, signOut }}>{children}</SessionContext.Provider>
}

export function useSession(): SessionState {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession outside a SessionProvider')
  return ctx
}
