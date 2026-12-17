/**
 * Full-screen first-run admin onboarding shell (`docs/internal/onboarding.md` §3.1).
 *
 * Replaces the main 6-tab chrome while onboarding is `in_progress` (or when an
 * admin opens `/onboarding` via "Finish setup"), supporting both the 4-step
 * Session Replay track and the 2-step Gateway live-capture quickstart.
 */
import { useEffect, useState } from 'react'
import { onboarding as onboardingApi, type OnboardingStateResponse, type SessionListItem } from '@/lib/api'
import { prepareImportCommand } from '@/lib/onboarding-import-token'
import { initialReplayStep } from '@/lib/onboarding-sessions'
import { Logo } from '@/components/Logo'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/misc'
import { useSession } from '@/session'
import { cn } from '@/lib/utils'
import { ChooseSessionsStep } from './ChooseSessionsStep'
import { GatewayTrack, type GatewayStep } from './GatewayTrack'
import { ImportStep } from './ImportStep'
import { ModelsStep } from './ModelsStep'
import { ReviewRunStep } from './ReviewRunStep'
import { WelcomeStep } from './WelcomeStep'

type Track = 'welcome' | 'replay' | 'gateway'
type ReplayStep = 1 | 2 | 3 | 4

const REPLAY_STEPS: ReadonlyArray<{ step: ReplayStep; label: string }> = [
  { step: 1, label: 'Import' },
  { step: 2, label: 'Sessions' },
  { step: 3, label: 'Models' },
  { step: 4, label: 'Run' },
]

const GATEWAY_STEPS: ReadonlyArray<{ step: GatewayStep; label: string }> = [
  { step: 1, label: 'Providers' },
  { step: 2, label: 'Connect agent' },
]

export function Onboarding({ onExit }: { onExit: (destination?: string) => void }) {
  const { me, refresh, signOut } = useSession()
  const [track, setTrack] = useState<Track>('welcome')
  const [step, setStep] = useState<ReplayStep>(1)
  const [gatewayStep, setGatewayStep] = useState<GatewayStep>(1)
  const [initialized, setInitialized] = useState(false)
  const [status, setStatus] = useState<OnboardingStateResponse | null>(null)
  const [chosenSessions, setChosenSessions] = useState<SessionListItem[]>([])
  const [candidates, setCandidates] = useState<string[]>([])
  const [baselineModel, setBaselineModel] = useState('')
  const [skipping, setSkipping] = useState(false)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    let live = true
    onboardingApi
      .status()
      .then((res) => {
        if (!live) return
        setStatus(res)
        const initial = initialReplayStep(res.imports)
        if (initial === 'welcome') {
          setTrack('welcome')
          setStep(1)
        } else {
          setTrack('replay')
          setStep(initial)
        }
      })
      .catch((err: unknown) => {
        if (live) setError(err as Error)
      })
      .finally(() => {
        if (live) setInitialized(true)
      })
    return () => {
      live = false
    }
  }, [])

  // Pre-mint the import token in the background on the Welcome screen so the
  // `npx` command is ready immediately when the user clicks "Let's go".
  const userId = me?.user.id
  useEffect(() => {
    if (!initialized || track !== 'welcome' || !userId) return
    void prepareImportCommand(userId).catch(() => {
      // Welcome stays uncluttered; ImportStep retries or surfaces any error on open.
    })
  }, [initialized, track, userId])

  const alreadyCompleted = me?.org?.onboardingStatus === 'completed'

  async function skip() {
    if (alreadyCompleted) {
      onExit('/settings/organization')
      return
    }
    setSkipping(true)
    setError(null)
    try {
      await onboardingApi.skip()
      await refresh()
      onExit('/benchmarks')
    } catch (err) {
      setError(err as Error)
      setSkipping(false)
    }
  }

  if (!me) return null

  return (
    <div className="flex min-h-full flex-col bg-bg">
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex w-full max-w-[960px] flex-wrap items-center justify-between gap-4 px-7 py-4">
          <div className="flex items-center gap-2.5">
            <Logo />
            <span className="font-heading text-[20px] font-semibold tracking-[-0.01em]">tuneloop</span>
          </div>

          {initialized && track !== 'welcome' && (
            <ol className="flex items-center gap-2 text-[13px]" aria-label="Onboarding progress">
              {(track === 'replay' ? REPLAY_STEPS : GATEWAY_STEPS).map(({ step: s, label }, index) => {
                const current = track === 'replay' ? step : gatewayStep
                const active = current === s
                const done = current > s
                return (
                  <li key={s} className="flex items-center gap-2">
                    {index > 0 && <span className="text-border">·</span>}
                    <button
                      type="button"
                      disabled={!done}
                      onClick={() => {
                        if (!done) return
                        if (track === 'replay') setStep(s as ReplayStep)
                        else setGatewayStep(s as GatewayStep)
                      }}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-control px-2 py-1 transition-colors',
                        active
                          ? 'font-semibold text-fg'
                          : done
                            ? 'font-medium text-primary hover:underline'
                            : 'text-muted-fg',
                      )}
                    >
                      <span
                        className={cn(
                          'inline-flex size-5 items-center justify-center rounded-full text-[11px] font-semibold',
                          active
                            ? 'bg-primary text-white'
                            : done
                              ? 'bg-tint-success text-primary'
                              : 'bg-tint-neutral text-subtle',
                        )}
                      >
                        {done ? '✓' : s}
                      </span>
                      <span>{label}</span>
                    </button>
                  </li>
                )
              })}
            </ol>
          )}

          <div className="flex items-center gap-3 text-[12.5px]">
            <Button type="button" size="sm" variant="ghost" disabled={skipping} onClick={() => void skip()}>
              {alreadyCompleted ? 'Exit setup' : skipping ? 'Skipping…' : 'Skip setup'}
            </Button>
            <button
              type="button"
              onClick={() => void signOut()}
              className="text-muted-fg underline transition-colors hover:text-primary"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[880px] flex-1 px-7 py-10">
        {error && (
          <div className="mb-5">
            <Alert>{error.message}</Alert>
          </div>
        )}

        {!initialized ? (
          <div className="py-12 text-center text-sm text-muted-fg">Loading setup…</div>
        ) : track === 'welcome' ? (
          <WelcomeStep
            onStart={() => {
              setStep(1)
              setTrack('replay')
            }}
            onSwitchToGateway={() => {
              setGatewayStep(1)
              setTrack('gateway')
            }}
          />
        ) : track === 'gateway' ? (
          <GatewayTrack
            step={gatewayStep}
            onChangeStep={setGatewayStep}
            userId={me.user.id}
            status={status}
            onStatusChange={setStatus}
            onBackToImport={() => {
              setGatewayStep(1)
              setTrack('replay')
            }}
            onComplete={async () => {
              await onboardingApi.complete()
              await refresh()
              onExit('/sessions?welcome=gateway')
            }}
          />
        ) : step === 1 ? (
          <ImportStep
            userId={me.user.id}
            status={status}
            onStatusChange={setStatus}
            onContinue={() => setStep(2)}
            onSwitchToGateway={() => setTrack('gateway')}
          />
        ) : step === 2 ? (
          <ChooseSessionsStep
            chosen={chosenSessions}
            onChange={setChosenSessions}
            onBack={() => setStep(1)}
            onContinue={() => setStep(3)}
          />
        ) : step === 3 ? (
          <ModelsStep
            chosenSessions={chosenSessions}
            candidates={candidates}
            onChangeCandidates={setCandidates}
            baselineModel={baselineModel}
            onChangeBaseline={setBaselineModel}
            onBack={() => setStep(2)}
            onContinue={() => setStep(4)}
          />
        ) : (
          <ReviewRunStep
            chosenSessions={chosenSessions}
            candidates={candidates}
            baselineModel={baselineModel}
            onBack={() => setStep(3)}
            onStudyCreated={async (studyId) => {
              await onboardingApi.complete()
              await refresh()
              onExit(`/benchmarks?study=${encodeURIComponent(studyId)}&welcome=1`)
            }}
          />
        )}
      </main>
    </div>
  )
}
