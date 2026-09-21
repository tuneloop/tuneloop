/**
 * Four routes and a query string, so the router is fifteen lines rather than a
 * dependency. `/invite` has to work for somebody with no session, which is the
 * only reason there is a router at all -- everything else could have been a
 * tab.
 */
import { useEffect, useState } from 'react'

export function usePath(): string {
  const [path, setPath] = useState(() => window.location.pathname)
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname)
    window.addEventListener('popstate', onPop)
    // `navigate` dispatches this, because pushState does not fire popstate.
    window.addEventListener('tl:navigate', onPop)
    return () => {
      window.removeEventListener('popstate', onPop)
      window.removeEventListener('tl:navigate', onPop)
    }
  }, [])
  return path
}

export function navigate(to: string): void {
  window.history.pushState({}, '', to)
  window.dispatchEvent(new Event('tl:navigate'))
}

export function queryParam(name: string): string | null {
  return new URLSearchParams(window.location.search).get(name)
}
