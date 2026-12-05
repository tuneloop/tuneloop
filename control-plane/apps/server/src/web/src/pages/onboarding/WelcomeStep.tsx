/**
 * Initial onboarding Welcome screen before Step 1 (Import).
 *
 * Grounds a first-time user in what Tuneloop does before showing the terminal
 * import command, while `Onboarding.tsx` pre-mints the import token in the
 * background so `ImportStep` is ready immediately on click.
 */
import { Button } from '@/components/ui/button'
import { Card, CardBody } from '@/components/ui/card'

export function WelcomeStep({ onStart, onSwitchToGateway }: { onStart: () => void; onSwitchToGateway: () => void }) {
  return (
    <div className="mx-auto mt-8 w-full max-w-[560px]">
      <Card>
        <CardBody className="flex flex-col gap-5 p-8 sm:p-10">
          <div className="flex flex-col gap-3">
            <h1 className="font-heading text-[28px] font-semibold tracking-[-0.02em] text-fg">Welcome to Tuneloop</h1>
            <p className="text-[15px] leading-relaxed text-muted-fg">
              Tuneloop replays your coding agent sessions with different models, so you can see how models perform on
              your own workloads.
            </p>
            <p className="text-[15px] leading-relaxed text-muted-fg">
              To get started, import transcripts from your machine.
            </p>
          </div>

          <div className="flex flex-col items-start gap-4 pt-2">
            <Button type="button" className="h-10 px-5 text-[14px]" onClick={onStart}>
              Let&apos;s go →
            </Button>
            <p className="text-[13px] text-muted-fg">
              Or{' '}
              <button
                type="button"
                onClick={onSwitchToGateway}
                className="font-medium text-primary underline-offset-2 hover:underline"
              >
                point your coding agents at our gateway to capture sessions going forward
              </button>
              .
            </p>
          </div>
        </CardBody>
      </Card>
    </div>
  )
}
