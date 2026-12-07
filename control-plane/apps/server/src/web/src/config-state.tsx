/**
 * The configuration draft, the gateway vocabulary, and a deduplicated dry-run
 * validation cache keyed by `draft.compiled`.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { ApiError, config, type Draft, type ValidateResult, type Vocabulary } from '@/lib/api'

interface ConfigState {
  draft: Draft | null
  vocabulary: Vocabulary | null
  /** Set when the gateway is unreachable: reads work, writes will not. */
  gatewayError: string | null
  loading: boolean
  reload: () => Promise<void>
  /** Deduplicated `/api/config/validate` dry-run for the current `draft.compiled`. */
  validateDraft: () => Promise<ValidateResult | null>
}

const ConfigContext = createContext<ConfigState | null>(null)

export function ConfigProvider({ children }: { children: ReactNode }) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [vocabulary, setVocabulary] = useState<Vocabulary | null>(null)
  const [gatewayError, setGatewayError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const validateCacheRef = useRef<{ key: string; promise: Promise<ValidateResult | null> } | null>(null)

  const reload = useCallback(async () => {
    setDraft(await config.draft())
    try {
      setVocabulary(await config.vocabulary())
      setGatewayError(null)
    } catch (err) {
      setVocabulary(null)
      setGatewayError(
        err instanceof ApiError && err.status === 503
          ? err.message
          : 'The gateway could not be reached to validate configuration.',
      )
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const validateDraft = useCallback(async (): Promise<ValidateResult | null> => {
    if (!draft) return null
    const key = JSON.stringify(draft.compiled)
    if (validateCacheRef.current?.key === key) {
      return validateCacheRef.current.promise
    }
    const promise = config
      .validate()
      .then((res) => res)
      .catch(() => {
        if (validateCacheRef.current?.key === key) {
          validateCacheRef.current = null
        }
        return null
      })
    validateCacheRef.current = { key, promise }
    return promise
  }, [draft])

  return (
    <ConfigContext.Provider value={{ draft, vocabulary, gatewayError, loading, reload, validateDraft }}>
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
