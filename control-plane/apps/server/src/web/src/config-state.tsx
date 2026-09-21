/**
 * The configuration draft, and the vocabulary the forms may offer.
 *
 * One loader for both, shared by every configuration page, with a `reload`
 * every mutation calls. The same reason `session.tsx` has `refresh`: a screen
 * that captured its data once at boot shows a ladder that no longer exists the
 * moment somebody else edits it, and here that means publishing a document the
 * person on screen never saw.
 *
 * The vocabulary comes from the gateway, which is the thing that will judge the
 * configuration. A dropdown built from a list in this file is a list that
 * silently misses the next label the classifier learns -- and a rule naming a
 * label nothing emits routes nothing while reading as configured.
 */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { ApiError, config, type Draft, type Vocabulary } from '@/lib/api'

interface ConfigState {
  draft: Draft | null
  vocabulary: Vocabulary | null
  /** Set when the gateway is unreachable: reads work, writes will not. */
  gatewayError: string | null
  loading: boolean
  reload: () => Promise<void>
}

const ConfigContext = createContext<ConfigState | null>(null)

export function ConfigProvider({ children }: { children: ReactNode }) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [vocabulary, setVocabulary] = useState<Vocabulary | null>(null)
  const [gatewayError, setGatewayError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const reload = useCallback(async () => {
    // The draft is the one that must not fail: it is a plain read of this
    // organization's own rows and does not touch the gateway.
    setDraft(await config.draft())
    try {
      setVocabulary(await config.vocabulary())
      setGatewayError(null)
    } catch (err) {
      setVocabulary(null)
      setGatewayError(
        err instanceof ApiError && err.status === 503
          ? err.message
          : 'the gateway that validates configuration could not be reached',
      )
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  return (
    <ConfigContext.Provider value={{ draft, vocabulary, gatewayError, loading, reload }}>
      {children}
    </ConfigContext.Provider>
  )
}

export function useConfig(): ConfigState {
  const ctx = useContext(ConfigContext)
  if (!ctx) throw new Error('useConfig outside a ConfigProvider')
  return ctx
}

/** Run a mutation, reload, and surface whatever it said. */
export function useMutate() {
  const { reload } = useConfig()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const run = useCallback(
    async (action: () => Promise<unknown>) => {
      setBusy(true)
      setError(null)
      try {
        await action()
        await reload()
        return true
      } catch (err) {
        setError(err as Error)
        return false
      } finally {
        setBusy(false)
      }
    },
    [reload],
  )
  return { run, busy, error, setError }
}
