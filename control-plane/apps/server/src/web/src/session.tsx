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
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { ApiError, auth, type Me } from '@/lib/api'

interface SessionState {
  me: Me | null
  loading: boolean
  refresh: () => Promise<void>
  signOut: () => Promise<void>
}

const SessionContext = createContext<SessionState | null>(null)

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null)
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    try {
      setMe(await auth.me())
    } catch (err) {
      // A 401 is the ordinary signed-out answer, not a failure to report.
      if (err instanceof ApiError && err.status === 401) setMe(null)
      else throw err
    } finally {
      setLoading(false)
    }
  }, [])

  const signOut = useCallback(async () => {
    await auth.logout()
    setMe(null)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  return (
    <SessionContext.Provider value={{ me, loading, refresh, signOut }}>{children}</SessionContext.Provider>
  )
}

export function useSession(): SessionState {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession outside a SessionProvider')
  return ctx
}
