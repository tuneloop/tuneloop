/**
 * Signals, Classifier, and Auto-routing (`docs/internal/tierless-routing.md`).
 *
 * `Signals` and `Classifier` are decoupled from live `Routing`: organizations
 * can define signals, select a classifier model, publish, and evaluate signal-
 * routed benchmark studies in `/benchmarks` before turning live auto-routing on.
 * Turning auto-routing off preserves configured signals and classifier settings.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  Pencil,
  Plus,
  Sparkles,
  X,
} from 'lucide-react'
import {
  config,
  type ClassifierRow,
  type Draft,
  type ProviderRow,
  type RoutingRow,
  type RuleRow,
  type SignalRow,
  type Vocabulary,
} from '@/lib/api'
import { Button } from '@/components/ui/button'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Chip } from '@/components/ui/chip'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, NO_AUTOFILL_PROPS, Select, Textarea } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { ModelInput } from '@/components/ModelInput'
import { useConfig, useMutate } from '@/config-state'
import { useSession } from '@/session'
import { groupModels } from '@/lib/model-families'
import { modelList, type ModelChoice } from '@/lib/model-suggest'
import { gatewayPath } from '@/lib/gateway-route'
import { isReady, typeOf } from '@/lib/providers'
import { cn } from '@/lib/utils'
import { navigate } from '@/router'

type SectionKey = 'rules' | 'default' | 'signals' | 'classifier' | 'settings'

type RoutingSettingsRow = RoutingRow & { defaultModels: string[] }

/** Each listed model's rank: its output price in USD per million tokens. */
type Ranks = Record<string, number>

/**
 * Fetches `rank_prices` through the deduplicated `validateDraft()` cache when
 * auto-routing is enabled, keeping the last accepted snapshot during edits.
 */
function useRankPrices(draft: Draft | null): Ranks {
  const { validateDraft } = useConfig()
  const [ranks, setRanks] = useState<Ranks>({})
  const key = draft?.rows.routing ? JSON.stringify(draft.compiled) : null
  useEffect(() => {
    if (key === null) return
    let live = true
    validateDraft()
      .then((report) => {
        const prices = (report?.compiled as { routing?: { rank_prices?: Ranks } } | undefined)?.routing?.rank_prices
        if (live && report?.ok && prices) setRanks(prices)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [key, validateDraft])
  return ranks
}

function PageSkeleton({ label }: { label: string }) {
  return (
    <div className="flex flex-col gap-4" aria-busy="true" aria-label={label}>
      <div className="h-24 animate-pulse rounded-panel border border-border bg-surface" />
      <div className="h-44 animate-pulse rounded-panel border border-border bg-surface" />
    </div>
  )
}

export function Routing() {
  const { me } = useSession()
  const { draft, vocabulary, gatewayError } = useConfig()
  const { run, busy, error } = useMutate()
  const [editing, setEditing] = useState<SectionKey | null>(null)
  const ranks = useRankPrices(draft)
  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'

  if (!draft) return <PageSkeleton label="Loading routing configuration" />

  const routing: RoutingSettingsRow | null = draft.rows.routing && {
    ...draft.rows.routing,
    defaultModels: draft.rows.defaultModels.map((m) => m.model),
  }

  if (!routing) {
    const signalNames = draft.rows.signals.map((s) => s.name)
    return (
      <div className="flex flex-col gap-6">
        {gatewayError && <Alert>{gatewayError}</Alert>}
        {error && <Alert>{error.message}</Alert>}
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center gap-2.5">
              <CardTitle>Auto-routing is off</CardTitle>
              {!canEdit && <Badge>View only</Badge>}
            </div>
            <CardDescription>
              Requests naming an explicit model are routed directly to that model. Enable auto-routing so coding agents
              configured with <span className="font-mono">tuneloop-auto</span> are matched against your signals and
              routing rules.
            </CardDescription>
          </CardHeader>
          <CardBody className="flex flex-col items-start gap-4">
            {signalNames.length > 0 ? (
              <p className="text-[13px] text-muted-fg">
                Your configured signals ({signalNames.map((n) => `\`${n}\``).join(', ')}) are ready to use — or test a
                routing configuration first in{' '}
                <a
                  href="/benchmarks"
                  onClick={(e) => {
                    e.preventDefault()
                    navigate('/benchmarks')
                  }}
                  className="font-medium text-primary underline-offset-2 hover:underline"
                >
                  Benchmarks
                </a>{' '}
                before enabling live auto-routing.
              </p>
            ) : (
              <p className="text-[13px] text-muted-fg">
                Want to classify turns and test rules in Benchmarks before routing live traffic? Configure{' '}
                <a
                  href={gatewayPath('signals')}
                  onClick={(e) => {
                    e.preventDefault()
                    navigate(gatewayPath('signals'))
                  }}
                  className="font-medium text-primary underline-offset-2 hover:underline"
                >
                  Signals
                </a>{' '}
                first.
              </p>
            )}
            {canEdit && (
              <Button disabled={busy} onClick={() => void run(() => config.enableRouting())}>
                Enable auto-routing
              </Button>
            )}
          </CardBody>
        </Card>
      </div>
    )
  }

  const reach = modelReach(draft.rows.providers, vocabulary)
  const choices = modelChoices(draft.rows.providers, vocabulary)
  const toggle = (key: SectionKey) => setEditing((open) => (open === key ? null : key))
  const editButton = (key: SectionKey) => canEdit && <EditToggle open={editing === key} onClick={() => toggle(key)} />

  function moveRule(index: number, delta: -1 | 1) {
    if (!draft) return
    const rules = draft.rows.rules
    const target = index + delta
    if (target < 0 || target >= rules.length) return
    const next = rules.map((r) => r.id)
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved!)
    void run(() => config.reorderRules(next))
  }

  return (
    <div className="flex flex-col gap-6">
      {gatewayError && <Alert>{gatewayError}</Alert>}
      {error && <Alert>{error.message}</Alert>}

      <RoutingHeader
        routing={routing}
        classifierModel={draft.rows.classifier.model}
        rules={draft.rows.rules.length}
        signals={draft.rows.signals}
        canEdit={canEdit}
        busy={busy}
        onDisable={() => void run(() => config.disableRouting())}
      />

      <TemplateNotice draft={draft} />

      <Section
        id="routing-rules"
        title="Routing rules"
        description="The most specific matching rule selects its model chain. Rules with equal specificity match in order from top to bottom."
        editing={editing === 'rules'}
        actions={editButton('rules')}
      >
        {editing === 'rules' ? (
          <div className="flex flex-col gap-3 px-5 pb-5">
            {draft.rows.rules.map((rule, index) => (
              <RuleEditor
                key={rule.id}
                rule={rule}
                index={index}
                total={draft.rows.rules.length}
                choices={choices}
                signals={draft.rows.signals}
                vocabulary={vocabulary}
                canEdit={canEdit}
                busy={busy}
                onMoveUp={() => moveRule(index, -1)}
                onMoveDown={() => moveRule(index, 1)}
                onSave={(body) => void run(() => config.updateRule(rule.id, body))}
                onDelete={() => void run(() => config.deleteRule(rule.id))}
              />
            ))}
            {vocabulary && (
              <NewRule
                choices={choices}
                signals={draft.rows.signals}
                vocabulary={vocabulary}
                busy={busy}
                onCreate={(body) => void run(() => config.createRule(body))}
              />
            )}
          </div>
        ) : (
          <RulesView rules={draft.rows.rules} reach={reach} ranks={ranks} />
        )}
      </Section>

      <Section
        id="routing-default"
        title="Default fallback models"
        description="Used when no rule matches a turn, when signals are still pending context, or when classification times out."
        editing={editing === 'default'}
        actions={editButton('default')}
      >
        {editing === 'default' ? (
          <div className="px-5 pb-5">
            <DefaultEditor
              key={routing.defaultModels.join()}
              models={routing.defaultModels}
              choices={choices}
              canEdit={canEdit}
              busy={busy}
              onSave={(defaultModels) =>
                void run(() => config.updateRouting(routingPayload(routing, { defaultModels })))
              }
            />
          </div>
        ) : (
          <div className="border-t border-border px-5 py-3.5">
            <ListChain models={routing.defaultModels} reach={reach} ranks={ranks} />
          </div>
        )}
      </Section>

      {editing === 'settings' ? (
        <div>
          <RoutingSettings
            key={JSON.stringify(settingsValue(routing))}
            routing={routing}
            canEdit={canEdit}
            busy={busy}
            onDone={() => setEditing(null)}
            onSave={(body) => void run(() => config.updateRouting(body))}
          />
        </div>
      ) : (
        <SettingsView routing={routing} actions={editButton('settings')} />
      )}
    </div>
  )
}

/**
 * Decoupled Signals & Classifier sub-tab: works whether live Auto-routing is
 * off (so users can publish signals and run Benchmark studies first) or on.
 */
export function Signals() {
  const { me } = useSession()
  const { draft, vocabulary, gatewayError } = useConfig()
  const { run, busy, error } = useMutate()
  const [addingSignal, setAddingSignal] = useState(false)
  const [editing, setEditing] = useState<SectionKey | null>(null)
  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'

  if (!draft) return <PageSkeleton label="Loading signals configuration" />

  const classifier = draft.rows.classifier
  const signals = draft.rows.signals
  const routingOn = draft.rows.routing !== null
  const hasLlmSignals = signals.some((s) => s.method === 'llm')
  const needsClassifierModel = hasLlmSignals && !classifier.model
  const reach = modelReach(draft.rows.providers, vocabulary)
  const toggle = (key: SectionKey) => setEditing((open) => (open === key ? null : key))
  const editButton = (key: SectionKey) => canEdit && <EditToggle open={editing === key} onClick={() => toggle(key)} />

  return (
    <div className="flex flex-col gap-6">
      {gatewayError && <Alert>{gatewayError}</Alert>}
      {error && <Alert>{error.message}</Alert>}

      <Card>
        <header className="flex flex-wrap items-center justify-between gap-3 px-5 py-[18px]">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-[22px] leading-tight">Signals &amp; classifier</h1>
              {!canEdit && <Badge>View only</Badge>}
            </div>
            <p className="mt-1 text-[13px] text-muted-fg">
              Label turns for benchmark studies and live auto-routing
              {!routingOn &&
                ' · Live auto-routing is currently off (signals can be tested independently in Benchmarks).'}
            </p>
          </div>
          {canEdit && (
            <div className="flex flex-wrap items-center gap-2">
              {signals.length === 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void run(() => config.seedSignals())}
                >
                  <Sparkles size={14} aria-hidden />
                  Load default signals
                </Button>
              )}
              <Button
                size="sm"
                variant={addingSignal ? 'outline' : 'primary'}
                onClick={() => setAddingSignal((v) => !v)}
              >
                {!addingSignal && <Plus size={14} aria-hidden />}
                {addingSignal ? 'Cancel' : 'New signal'}
              </Button>
            </div>
          )}
        </header>
      </Card>

      {(routingOn || signals.length > 0) && <TemplateNotice draft={draft} />}

      {needsClassifierModel && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-warn/30 bg-tint-warn/50 px-4 py-3 text-[13px]">
          <span>
            <strong className="font-semibold text-warn">Classifier model required.</strong>{' '}
            <span className="text-fg">
              AI classifier signals require a classifier model before publishing. Select a classifier model below so
              turns can be labeled.
            </span>
          </span>
          {canEdit && editing !== 'classifier' && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setEditing('classifier')
                document.getElementById('routing-classifier')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              }}
            >
              Select classifier model
            </Button>
          )}
        </div>
      )}

      <Section
        id="routing-signals"
        title="Signals"
        description={
          <>
            Dimensions that benchmark rules and live routing rules match on. <strong>AI classifier</strong> signals are
            labeled per turn by the classifier below; <strong>Request header</strong> signals read{' '}
            <span className="font-mono">x-tuneloop-&lt;name&gt;</span> from incoming requests.
          </>
        }
        editing={editing === 'signals'}
        actions={signals.length > 0 ? editButton('signals') : null}
      >
        {canEdit && addingSignal && (
          <div className="px-5 pb-4">
            <NewSignal
              busy={busy}
              onCreate={(body) => run(() => config.createSignal(body))}
              onClose={() => setAddingSignal(false)}
            />
          </div>
        )}
        {editing === 'signals' && signals.length > 0 ? (
          <div className="flex flex-col gap-3 px-5 pb-5">
            {signals.map((signal) => (
              <SignalEditor
                key={signal.id}
                signal={signal}
                canEdit={canEdit}
                busy={busy}
                onSave={(body) => void run(() => config.updateSignal(signal.id, body))}
                onDelete={() => void run(() => config.deleteSignal(signal.id))}
              />
            ))}
          </div>
        ) : (
          <SignalsView
            signals={signals}
            rules={draft.rows.rules}
            routingOn={routingOn}
            reserved={vocabulary?.reserved_signal_value ?? null}
            canEdit={canEdit}
            busy={busy}
            onSeed={() => void run(() => config.seedSignals())}
            onAdd={() => setAddingSignal(true)}
          />
        )}
      </Section>

      {editing === 'classifier' ? (
        <div id="routing-classifier" className="scroll-mt-6">
          <ClassifierEditor
            key={JSON.stringify([
              classifier.kind,
              classifier.model,
              classifier.timeoutMs,
              classifier.systemPrompt,
              classifier.userTemplate,
              classifier.recheckEvery,
              classifier.recheckMax,
              vocabulary !== null,
            ])}
            classifier={classifier}
            defaults={vocabulary?.classifier_defaults ?? null}
            choices={classifierChoices(draft.rows.providers, vocabulary)}
            reach={reach}
            canEdit={canEdit}
            busy={busy}
            onDone={() => setEditing(null)}
            onSave={({ settings, prompt }) =>
              void run(async () => {
                if (settings) await config.updateClassifier(settings)
                if (prompt) await config.updateClassifierPrompt(prompt)
              })
            }
          />
        </div>
      ) : (
        <div id="routing-classifier" className="scroll-mt-6">
          <ClassifierView classifier={classifier} reach={reach} actions={editButton('classifier')} />
        </div>
      )}
    </div>
  )
}

function TemplateNotice({ draft }: { draft: Draft }) {
  if (draft.routingSource !== 'template') return null
  return (
    <div className="rounded-control border border-border bg-muted/25 px-4 py-2.5 text-[12.5px] text-muted-fg">
      Using default routing template{draft.templateVersion ? ` (v${draft.templateVersion})` : ''} — editing rules or
      signals customizes them for your organization.
    </div>
  )
}

// ---- shared layout & formatting ------------------------------------------

function Section({
  id,
  title,
  description,
  editing,
  actions,
  children,
}: {
  id?: string
  title: string
  description: ReactNode
  editing?: boolean
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <Card id={id} className={cn('scroll-mt-6', editing && 'border-primary/40 ring-3 ring-primary/10')}>
      <div className="flex flex-wrap items-start gap-3 px-5 py-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </div>
        {actions && <div className="flex items-center gap-1.5">{actions}</div>}
      </div>
      {children}
    </Card>
  )
}

function EditToggle({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <Button size="sm" variant={open ? 'primary' : 'outline'} onClick={onClick}>
      {open ? (
        'Done'
      ) : (
        <>
          <Pencil size={14} aria-hidden />
          Edit
        </>
      )}
    </Button>
  )
}

function Value({ children, plain }: { children: ReactNode; plain?: boolean }) {
  return (
    <span className={cn('font-mono text-[12.5px] text-primary', !plain && 'rounded-tag bg-tint-success px-1.5')}>
      {children}
    </span>
  )
}

function Arrow() {
  return <ArrowRight size={16} strokeWidth={2.25} aria-hidden className="flex-none text-muted-fg" />
}

function perMillion(usd: number): string {
  return `$${Number(usd.toFixed(3))}/M`
}

function seconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(2))} s`
}

function RoutingHeader({
  routing,
  classifierModel,
  rules,
  signals,
  canEdit,
  busy,
  onDisable,
}: {
  routing: RoutingSettingsRow
  classifierModel: string | null
  rules: number
  signals: SignalRow[]
  canEdit: boolean
  busy: boolean
  onDisable: () => void
}) {
  const labels = signals.filter((s) => s.method === 'llm').map((s) => s.name)
  const steps: Array<{ label: string; body: ReactNode; target?: string; path?: string }> = [
    {
      label: 'Client request',
      body: (
        <>
          Requests for <Value plain>{routing.modelId}</Value> use auto-routing; explicit model IDs route directly.
        </>
      ),
    },
    {
      label: 'Classify turn',
      path: gatewayPath('signals'),
      body: classifierModel ? (
        <>
          <Value plain>{classifierModel.split('/').pop()}</Value> labels the turn
          {labels.length > 0 && ': '}
          {labels.map((label, i) => (
            <span key={label}>
              {i > 0 && ', '}
              <Value plain>{label}</Value>
            </span>
          ))}
        </>
      ) : (
        'No classifier selected — configure on Signals'
      ),
    },
    {
      label: 'Match rule',
      target: 'routing-rules',
      body: <>Most specific matching rule selects its model chain; unmatched turns use default fallback models.</>,
    },
    {
      label: 'Select & fall back',
      target: 'routing-default',
      body: "Uses the matched rule's primary model, falling back in order if rate-limited or unavailable.",
    },
  ]

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-3 px-5 py-[18px]">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-[22px] leading-tight">Auto-routing</h1>
            {!canEdit && <Badge>View only</Badge>}
          </div>
          <p className="mt-1 text-[13px] text-muted-fg">
            Requests for <Value>{routing.modelId}</Value> are routed · {rules === 1 ? '1 rule' : `${rules} rules`} ·
            fallback {routing.defaultModels.map((m) => modelName(splitModel(m).model)).join(' → ') || 'none'}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-tint-success px-2.5 py-0.5 text-[12.5px] font-medium text-primary">
            <span aria-hidden className="size-[7px] rounded-full bg-current" />
            Active
          </span>
          {canEdit && (
            <ConfirmButton idle="Turn off" armed="Turn off auto-routing?" disabled={busy} onConfirm={onDisable} />
          )}
        </div>
      </div>
      <ol className="grid gap-2.5 px-5 pb-5 sm:grid-cols-2 lg:grid-cols-4">
        {steps.map((step, i) => {
          const content = (
            <>
              <div className="text-[11px] font-semibold uppercase tracking-[0.04em] text-subtle">
                {i + 1} · {step.label}
              </div>
              {step.body}
            </>
          )
          const box = 'block h-full rounded-control border border-border bg-bg/60 px-3.5 py-2.5 text-[13px]'
          return (
            <li key={step.label}>
              {step.target || step.path ? (
                <a
                  href={step.path ?? `#${step.target}`}
                  onClick={(event) => {
                    event.preventDefault()
                    if (step.path) navigate(step.path)
                    else document.getElementById(step.target!)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                  }}
                  className={cn(box, 'transition-colors hover:border-primary/40 hover:bg-tint-success/40')}
                >
                  {content}
                </a>
              ) : (
                <div className={box}>{content}</div>
              )}
            </li>
          )
        })}
      </ol>
    </Card>
  )
}

function either(values: string[]): ReactNode {
  return values.map((v, i) => (
    <span key={v}>
      {i > 0 && <span className="text-muted-fg"> or </span>}
      <Value>{v}</Value>
    </span>
  ))
}

function RulesView({ rules, reach, ranks }: { rules: RuleRow[]; reach: Reach; ranks: Ranks }) {
  const row =
    'grid grid-cols-[1.75rem_1fr] items-center gap-x-3 gap-y-2 border-t border-border px-5 py-2.5 text-[13.5px] lg:grid-cols-[1.75rem_minmax(0,1fr)_minmax(0,1.4fr)]'
  const number = 'grid size-[22px] place-items-center rounded-full bg-muted text-[11.5px] font-semibold text-muted-fg'
  return (
    <ol>
      {rules.map((rule, i) => {
        const conditions = [
          ...rule.matches.filter((m) => m.patterns.length > 0).map((m) => ({ name: m.signalName, values: m.patterns })),
          ...(rule.matchHarnessPrompt.length > 0
            ? [{ name: 'built-in agent prompt', values: rule.matchHarnessPrompt }]
            : []),
        ]
        return (
          <li key={rule.id} className={row}>
            <span className={number}>{i + 1}</span>
            <span className="leading-relaxed">
              {conditions.length === 0 ? (
                <span className="text-muted-fg">Always</span>
              ) : (
                conditions.map((c, j) => (
                  <span key={c.name}>
                    <span className="text-muted-fg">
                      {j === 0 ? 'If ' : ' and '}
                      {c.name} is{' '}
                    </span>
                    {either(c.values)}
                  </span>
                ))
              )}
            </span>
            <div className="col-start-2 flex min-w-0 items-center gap-2 lg:col-start-3">
              <Arrow />
              <ListChain models={rule.models.map((m) => m.model)} reach={reach} ranks={ranks} compact />
            </div>
          </li>
        )
      })}
      <li className={cn(row, 'rounded-b-panel bg-bg/60 text-muted-fg')}>
        <span className={number}>–</span>
        <span>
          {rules.length === 0 ? 'Every turn' : 'Otherwise, or when classification times out'} →{' '}
          <a href="#routing-default" className="underline decoration-dotted underline-offset-2">
            default fallback models
          </a>
        </span>
      </li>
    </ol>
  )
}

type Reach = ((providerKey: string) => boolean) | null

function modelReach(providers: ProviderRow[], vocabulary: Vocabulary | null): Reach {
  if (!vocabulary) return null
  const ready = new Map(providers.map((p) => [p.providerKey, isReady(p, typeOf(vocabulary, p.providerType))]))
  return (key) => ready.get(key) ?? false
}

function splitModel(ref: string): { provider: string; model: string } {
  const slash = ref.indexOf('/')
  return slash < 0 ? { provider: '', model: ref } : { provider: ref.slice(0, slash), model: ref.slice(slash + 1) }
}

function modelName(id: string): string {
  const family = groupModels([id])[0]
  const version = family?.versions[0]?.label
  return family && version && version !== id ? `${family.label} ${version}` : id
}

function ScrollRow({ children }: { children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState({ left: false, right: false })

  useEffect(() => {
    const el = row.current
    if (!el) return
    const measure = () =>
      setMore({ left: el.scrollLeft > 1, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 })
    measure()
    el.addEventListener('scroll', measure, { passive: true })
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => {
      el.removeEventListener('scroll', measure)
      observer.disconnect()
    }
  }, [])

  const fade = `linear-gradient(to right, ${more.left ? 'transparent, black 2.5rem' : 'black'}, ${
    more.right ? 'black calc(100% - 2.5rem), transparent' : 'black'
  })`
  return (
    <div
      ref={row}
      className="min-w-0 overflow-x-auto [scrollbar-width:thin]"
      style={{ maskImage: fade, WebkitMaskImage: fade }}
    >
      {children}
    </div>
  )
}

function ListChain({
  models,
  reach,
  ranks,
  compact = false,
}: {
  models: string[]
  reach: Reach
  ranks: Ranks
  compact?: boolean
}) {
  const options = models.map((ref) => ({ ...splitModel(ref), ref }))
  const blocked = reach ? [...new Set(options.filter((o) => !reach(o.provider)).map((o) => o.provider))] : []
  const stranded = reach !== null && options.length > 0 && options.every((o) => !reach(o.provider))
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ScrollRow>
        <ol className="flex w-max items-center gap-1.5 pb-1">
          {options.map((o, j) => {
            const ok = reach ? reach(o.provider) : true
            const rank = ranks[o.ref]
            return (
              <li key={o.ref} className="flex flex-none items-center gap-1.5">
                {j > 0 && <Arrow />}
                <div
                  title={ok ? o.ref : `${o.ref}: ${o.provider} is missing a credential`}
                  className={cn(
                    'flex min-w-[8.5rem] items-start gap-2 rounded-control border px-2.5 py-1.5',
                    !ok
                      ? 'border-warn/30 bg-tint-warn/40'
                      : j === 0
                        ? 'border-primary/30 bg-tint-success/40'
                        : 'border-border bg-surface',
                  )}
                >
                  <span
                    className={cn(
                      'mt-px grid size-[18px] flex-none place-items-center rounded-full text-[10.5px] font-semibold',
                      j === 0 && ok ? 'bg-primary text-primary-fg' : 'bg-muted text-muted-fg',
                    )}
                  >
                    {j + 1}
                  </span>
                  <span className="flex min-w-0 flex-col leading-tight">
                    <span className="text-[13.5px] font-medium">{modelName(o.model)}</span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-muted-fg">
                      <span aria-hidden className={cn('size-[6px] rounded-full', ok ? 'bg-primary' : 'bg-warn')} />
                      {o.provider}
                      {rank !== undefined && <span title="Output price per 1M tokens">· {perMillion(rank)}</span>}
                    </span>
                  </span>
                </div>
              </li>
            )
          })}
          {options.length === 0 && <li className="text-[13px] text-muted-fg">No models selected.</li>}
        </ol>
      </ScrollRow>
      {stranded && !compact && (
        <p className="rounded-control border border-warn/30 bg-tint-warn/40 px-2.5 py-1.5 text-[12.5px] text-warn">
          No model in this list can serve requests yet — add credentials for {blocked.join(', ')} on Providers.
        </p>
      )}
    </div>
  )
}

function SignalsView({
  signals,
  rules,
  routingOn,
  reserved,
  canEdit,
  busy,
  onSeed,
  onAdd,
}: {
  signals: SignalRow[]
  rules: RuleRow[]
  routingOn: boolean
  reserved: string | null
  canEdit: boolean
  busy: boolean
  onSeed: () => void
  onAdd: () => void
}) {
  if (signals.length === 0) {
    return (
      <div className="flex flex-col items-start gap-3 border-t border-border px-5 py-6">
        <div>
          <div className="text-[14px] font-medium text-fg">No signals configured yet</div>
          <p className="mt-1 text-[13px] text-muted-fg">
            Load the default <span className="font-mono">task_type</span> and{' '}
            <span className="font-mono">complexity</span> signals to start classifying turns and testing routing rules
            in Benchmarks, or create a custom signal.
          </p>
        </div>
        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={busy} onClick={onSeed}>
              <Sparkles size={14} aria-hidden />
              Load default signals
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={onAdd}>
              <Plus size={14} aria-hidden />
              New signal
            </Button>
          </div>
        )}
      </div>
    )
  }

  const used = new Set(rules.flatMap((r) => r.matches.filter((m) => m.patterns.length > 0).map((m) => m.signalName)))
  return (
    <div>
      {signals.map((signal) => (
        <div
          key={signal.id}
          className="grid gap-x-4 gap-y-1.5 border-t border-border px-5 py-3 text-[13.5px] sm:grid-cols-[12.5rem_1fr]"
        >
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono font-semibold">{signal.name}</span>
              {routingOn && !used.has(signal.name) && <Badge>Unused</Badge>}
            </div>
            <div className="mt-0.5 text-[12px] text-muted-fg">
              {signal.method === 'llm'
                ? `AI classifier · ${signal.values.length === 1 ? '1 value' : `${signal.values.length} values`}`
                : 'Request header'}
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            {signal.method === 'llm' ? (
              <div className="flex flex-wrap gap-1.5">
                {signal.values.map((v) => (
                  <span
                    key={v.value}
                    title={v.description || undefined}
                    className="rounded-tag bg-muted px-1.5 font-mono text-[12px]"
                  >
                    {v.value}
                  </span>
                ))}
                {reserved && (
                  <span
                    title="Automatic fallback value returned when early turns do not yet contain enough context to classify."
                    className="rounded-tag border border-dashed border-border px-1.5 font-mono text-[12px] text-muted-fg"
                  >
                    {reserved}
                  </span>
                )}
              </div>
            ) : (
              <span className="font-mono text-[12.5px] text-muted-fg">x-tuneloop-{signal.name}</span>
            )}
            {signal.method === 'llm' && signal.description && (
              <p className="line-clamp-2 whitespace-pre-line text-[12.5px] text-muted-fg">{signal.description}</p>
            )}
          </div>
        </div>
      ))}
    </div>
  )
}

function Facts({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[11.5rem_1fr] gap-x-4 gap-y-2 px-5 pb-5 text-[13.5px]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-fg">{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function ClassifierView({
  classifier,
  reach,
  actions,
}: {
  classifier: ClassifierRow
  reach: Reach
  actions: ReactNode
}) {
  const model = classifier.model
  const provider = model ? splitModel(model).provider : ''
  const blocked = model && reach ? !reach(provider) : false
  const modified = classifier.systemPrompt !== null || classifier.userTemplate !== null
  return (
    <Section title="Classifier" description="Evaluates AI classifier signals on incoming turns." actions={actions}>
      <Facts
        rows={[
          [
            'Model',
            model ? (
              <span className="flex flex-wrap items-center gap-2">
                <Value>{model}</Value>
                <span className="text-[13px] text-muted-fg">
                  {classifier.kind === 'decision' ? 'Decision model' : 'LLM'}
                </span>
                {blocked && (
                  <span className="rounded-full bg-tint-warn px-2 text-[12px] font-medium text-warn">
                    {provider} missing credential
                  </span>
                )}
              </span>
            ) : (
              <span className="text-muted-fg">None — AI classifier signals will not run until a model is selected</span>
            ),
          ],
          ['Timeout', `${seconds(classifier.timeoutMs)} (falls back to session model or default on timeout)`],
          ['Follow-up re-checks', recheckSummary(classifier)],
          ['Prompt templates', modified ? 'Customized' : 'Built-in default'],
        ]}
      />
    </Section>
  )
}

type SubscriptionChoice = 'default' | 'on' | 'off'

function subscriptionChoice(value: boolean | null): SubscriptionChoice {
  return value === null ? 'default' : value ? 'on' : 'off'
}

const SUBSCRIPTION_CHOICES: Record<SubscriptionChoice, string> = {
  default: 'Automatic — enabled when pass-through subscriptions are connected',
  on: 'Always prioritize subscriptions',
  off: 'Off',
}

function CopyIdButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      title={`Copy ${text}`}
      onClick={() => {
        void navigator.clipboard?.writeText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      }}
      className="inline-flex items-center gap-1 rounded-tag border border-border bg-surface px-1.5 py-0.5 text-[11.5px] text-muted-fg transition-colors hover:text-fg"
    >
      {copied ? <Check size={12} className="text-primary" aria-hidden /> : <Copy size={12} aria-hidden />}
      {copied ? 'Copied' : 'Copy'}
    </button>
  )
}

function SettingsView({ routing, actions }: { routing: RoutingRow; actions: ReactNode }) {
  return (
    <Section
      title="Routing settings"
      description="Model ID that triggers auto-routing and subscription preference."
      actions={actions}
    >
      <Facts
        rows={[
          [
            'Auto-routing model ID',
            <span className="inline-flex flex-wrap items-center gap-2">
              <Value>{routing.modelId}</Value>
              <CopyIdButton text={routing.modelId} />
            </span>,
          ],
          ['Prioritize subscriptions', SUBSCRIPTION_CHOICES[subscriptionChoice(routing.useSubscriptionModelsFirst)]],
        ]}
      />
      <details className="group border-t border-border px-5 py-3 text-[13px]">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1 font-medium text-muted-fg transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
          <ChevronRight className="size-4 transition-transform group-open:rotate-90" aria-hidden />
          Advanced switching &amp; health parameters
        </summary>
        <div className="mt-3">
          <dl className="grid grid-cols-[11.5rem_1fr] gap-x-4 gap-y-1.5 text-[13px]">
            <dt className="text-muted-fg">Health cooldown</dt>
            <dd>{seconds(routing.healthCooldownMs)}</dd>
            <dt className="text-muted-fg">Decision horizon</dt>
            <dd>
              {routing.horizonCalls} calls · ${routing.switchThresholdUsd} switch threshold
            </dd>
            <dt className="text-muted-fg">Est. output / call</dt>
            <dd>{routing.outputTokensPerCall} tokens</dd>
          </dl>
        </div>
      </details>
    </Section>
  )
}

function routingPayload(
  routing: RoutingSettingsRow,
  changes: Partial<{
    modelId: string
    defaultModels: string[]
    horizonCalls: number
    outputTokensPerCall: number
    switchThresholdUsd: number
    healthCooldownMs: number
    useSubscriptionModelsFirst: boolean | null
  }>,
) {
  return {
    modelId: routing.modelId,
    defaultModels: routing.defaultModels,
    horizonCalls: routing.horizonCalls,
    outputTokensPerCall: routing.outputTokensPerCall,
    switchThresholdUsd: routing.switchThresholdUsd,
    healthCooldownMs: routing.healthCooldownMs,
    useSubscriptionModelsFirst: routing.useSubscriptionModelsFirst,
    ...changes,
  }
}

const RECHECK_DEFAULTS = { every: 2, max: 3 }

function recheckSummary(classifier: ClassifierRow): string {
  const every = classifier.recheckEvery ?? RECHECK_DEFAULTS.every
  const max = classifier.recheckMax ?? RECHECK_DEFAULTS.max
  const seeded = classifier.recheckEvery === null && classifier.recheckMax === null
  return `${every === 1 ? 'Every' : `Every ${ordinal(every)}`} follow-up turn (up to ${max}×) when earlier context was insufficient${seeded ? ' (default)' : ''}`
}

function ordinal(n: number): string {
  const tens = n % 100
  const suffix =
    tens >= 11 && tens <= 13 ? 'th' : (({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th')
  return `${n}${suffix}`
}

function settingsValue(routing: RoutingRow): Record<string, string> {
  return {
    modelId: routing.modelId,
    horizonCalls: String(routing.horizonCalls),
    outputTokensPerCall: String(routing.outputTokensPerCall),
    switchThresholdUsd: String(routing.switchThresholdUsd),
    healthCooldownSec: String(Number((routing.healthCooldownMs / 1000).toFixed(2))),
    useSubscriptionModelsFirst: subscriptionChoice(routing.useSubscriptionModelsFirst),
  }
}

function RoutingSettings({
  routing,
  canEdit,
  busy,
  onSave,
  onDone,
}: {
  routing: RoutingSettingsRow
  canEdit: boolean
  busy: boolean
  onSave: (body: unknown) => void
  onDone: () => void
}) {
  const saved = settingsValue(routing)
  const [value, setValue] = useState(saved)
  const dirty = Object.entries(saved).some(([name, text]) => value[name] !== text)

  return (
    <Card className="border-primary/40 ring-3 ring-primary/10">
      <CardHeader className="flex-row items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <CardTitle>Routing settings</CardTitle>
          <CardDescription>
            Clients send <span className="font-mono">{routing.modelId}</span> as the model ID to use auto-routing.
          </CardDescription>
        </div>
        <EditToggle open onClick={onDone} />
      </CardHeader>
      <CardBody>
        <form
          className="grid gap-4 sm:grid-cols-2"
          onChange={(event: FormEvent<HTMLFormElement>) =>
            setValue(Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>)
          }
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault()
            const f = new FormData(event.currentTarget)
            const num = (k: string, d: number) => Number(f.get(k) ?? d)
            onSave(
              routingPayload(routing, {
                modelId: String(f.get('modelId')).trim(),
                horizonCalls: num('horizonCalls', 3),
                outputTokensPerCall: num('outputTokensPerCall', 350),
                switchThresholdUsd: num('switchThresholdUsd', 0),
                healthCooldownMs: Math.max(0, Math.round(num('healthCooldownSec', 60) * 1000)),
                useSubscriptionModelsFirst: ({ default: null, on: true, off: false } as const)[
                  String(f.get('useSubscriptionModelsFirst')) as SubscriptionChoice
                ],
              }),
            )
          }}
        >
          <Field label="Auto-routing model ID">
            <Input {...NO_AUTOFILL_PROPS} name="modelId" defaultValue={routing.modelId} disabled={!canEdit} required />
          </Field>
          <Field
            label="Prioritize subscriptions"
            hint="Use a caller's pass-through subscription before pay-as-you-go API keys whenever an equivalent or stronger subscription model is available."
          >
            <Select
              name="useSubscriptionModelsFirst"
              defaultValue={subscriptionChoice(routing.useSubscriptionModelsFirst)}
              disabled={!canEdit}
            >
              {(Object.keys(SUBSCRIPTION_CHOICES) as SubscriptionChoice[]).map((choice) => (
                <option key={choice} value={choice}>
                  {SUBSCRIPTION_CHOICES[choice]}
                </option>
              ))}
            </Select>
          </Field>
          <details className="group sm:col-span-2">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-[13px] font-medium text-muted-fg transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-4 transition-transform group-open:rotate-90" aria-hidden />
              Advanced switching &amp; health parameters
            </summary>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field label="Health cooldown (seconds)" hint="How long a rate-limited or failing upstream is skipped.">
                <Input
                  name="healthCooldownSec"
                  type="number"
                  step="0.5"
                  min="0"
                  defaultValue={saved.healthCooldownSec}
                  disabled={!canEdit}
                />
              </Field>
              <Field label="Decision horizon (API calls)" hint="Expected calls governed by a single routing decision.">
                <Input
                  name="horizonCalls"
                  type="number"
                  min="1"
                  defaultValue={routing.horizonCalls}
                  disabled={!canEdit}
                />
              </Field>
              <Field
                label="Switch threshold (USD)"
                hint="Minimum expected savings over the horizon to downgrade mid-session."
              >
                <Input
                  name="switchThresholdUsd"
                  type="number"
                  step="0.01"
                  min="0"
                  defaultValue={routing.switchThresholdUsd}
                  disabled={!canEdit}
                />
              </Field>
              <Field label="Est. output tokens per call">
                <Input
                  name="outputTokensPerCall"
                  type="number"
                  min="1"
                  defaultValue={routing.outputTokensPerCall}
                  disabled={!canEdit}
                />
              </Field>
            </div>
          </details>
          {canEdit && (
            <div className="flex gap-2 sm:col-span-2">
              <Button type="submit" disabled={busy || !dirty}>
                Save
              </Button>
            </div>
          )}
        </form>
      </CardBody>
    </Card>
  )
}

function modelChoices(providers: ProviderRow[], vocabulary: Vocabulary | null): ModelChoice[] {
  if (!vocabulary) return []
  const choices: ModelChoice[] = []
  for (const provider of providers) {
    const type = typeOf(vocabulary, provider.providerType)
    if (!type) continue
    const ready = isReady(provider, type)
    for (const { modelId } of provider.models) {
      if (type.decision_only_models.includes(modelId)) continue
      choices.push({ ref: `${provider.providerKey}/${modelId}`, blocked: !ready })
    }
  }
  return choices
}

/**
 * Structured ordered fallback-chain editor: renders chosen models as numbered,
 * reorderable, removable chips with `<ModelInput>` completion below.
 */
function ModelChainEditor({
  models,
  choices,
  onChange,
  disabled,
}: {
  models: string[]
  choices: ModelChoice[]
  onChange: (next: string[]) => void
  disabled: boolean
}) {
  const [pending, setPending] = useState('')
  const available = choices.filter((c) => !models.includes(c.ref))

  function appendRefs(raw: string) {
    const parsed = modelList(raw).filter((ref) => !models.includes(ref))
    if (parsed.length === 0) {
      setPending('')
      return
    }
    onChange([...models, ...parsed])
    setPending('')
  }

  function move(index: number, delta: -1 | 1) {
    const target = index + delta
    if (target < 0 || target >= models.length) return
    const next = [...models]
    const [item] = next.splice(index, 1)
    next.splice(target, 0, item!)
    onChange(next)
  }

  return (
    <div className="flex flex-col gap-2.5">
      {models.length > 0 && (
        <ol className="flex flex-wrap items-center gap-1.5">
          {models.map((ref, idx) => {
            const { provider, model } = splitModel(ref)
            return (
              <li key={ref} className="inline-flex items-center gap-1.5">
                {idx > 0 && <span className="text-xs text-muted-fg">→</span>}
                <span
                  title={ref}
                  className="inline-flex items-center gap-1.5 rounded-control border border-border bg-surface px-2 py-1 text-[12.5px]"
                >
                  <span className="grid size-4 place-items-center rounded-full bg-muted text-[10px] font-semibold text-muted-fg">
                    {idx + 1}
                  </span>
                  <span className="font-medium text-fg">{modelName(model)}</span>
                  {provider && <span className="font-mono text-[11.5px] text-muted-fg">· {provider}</span>}
                  {!disabled && models.length > 1 && (
                    <span className="ml-0.5 inline-flex items-center gap-0.5">
                      <button
                        type="button"
                        aria-label={`Move ${ref} earlier`}
                        title="Move earlier in fallback chain"
                        disabled={idx === 0}
                        onClick={() => move(idx, -1)}
                        className="text-muted-fg hover:text-fg disabled:opacity-30"
                      >
                        <ArrowLeft size={12} aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label={`Move ${ref} later`}
                        title="Move later in fallback chain"
                        disabled={idx === models.length - 1}
                        onClick={() => move(idx, 1)}
                        className="text-muted-fg hover:text-fg disabled:opacity-30"
                      >
                        <ArrowRight size={12} aria-hidden />
                      </button>
                    </span>
                  )}
                  {!disabled && (
                    <button
                      type="button"
                      aria-label={`Remove ${ref}`}
                      title={`Remove ${ref}`}
                      onClick={() => onChange(models.filter((m) => m !== ref))}
                      className="text-muted-fg hover:text-danger"
                    >
                      <X size={13} aria-hidden />
                    </button>
                  )}
                </span>
              </li>
            )
          })}
        </ol>
      )}
      {!disabled && (
        <div
          className="flex gap-2"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.defaultPrevented && pending.trim()) {
              e.preventDefault()
              appendRefs(pending)
            }
          }}
        >
          <div className="min-w-0 flex-1">
            <ModelInput
              value={pending}
              onChange={setPending}
              onPick={(ref) => appendRefs(ref)}
              choices={available}
              placeholder={
                models.length === 0
                  ? 'Select primary model (e.g. anthropic-api/claude-sonnet-5)…'
                  : 'Add fallback model…'
              }
            />
          </div>
          {pending.trim() && (
            <Button type="button" variant="outline" onClick={() => appendRefs(pending)}>
              Add
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function DefaultEditor({
  models,
  choices,
  canEdit,
  busy,
  onSave,
}: {
  models: string[]
  choices: ModelChoice[]
  canEdit: boolean
  busy: boolean
  onSave: (models: string[]) => void
}) {
  const [list, setList] = useState<string[]>(models)
  const dirty = list.join() !== models.join()
  return (
    <div className="flex flex-col gap-3 rounded-control border border-border px-3.5 py-3">
      <Field label="Fallback chain" hint="Tried in order from #1 onward when rate-limited or unavailable.">
        <ModelChainEditor models={list} onChange={setList} choices={choices} disabled={!canEdit} />
      </Field>
      {canEdit && (
        <div>
          <Button size="sm" disabled={busy || !dirty || list.length === 0} onClick={() => onSave(list)}>
            Save
          </Button>
        </div>
      )}
    </div>
  )
}

function optionsFor(names: string[]): string[] {
  const families = new Set<string>()
  for (const name of names) {
    const colon = name.indexOf(':')
    if (colon > 0) families.add(`${name.slice(0, colon)}:*`)
  }
  return [...names, ...families]
}

function MatchPicker({
  label,
  names,
  selected,
  onChange,
  disabled,
}: {
  label: string
  names: string[]
  selected: string[]
  onChange: (next: string[]) => void
  disabled: boolean
}) {
  return (
    <Field label={label}>
      <div className="flex flex-wrap gap-1.5">
        {optionsFor(names).map((name) => {
          const on = selected.includes(name)
          return (
            <Chip
              key={name}
              selected={on}
              disabled={disabled}
              onClick={() => onChange(on ? selected.filter((s) => s !== name) : [...selected, name])}
            >
              {name}
            </Chip>
          )
        })}
        {selected
          .filter((name) => !optionsFor(names).includes(name))
          .map((name) => (
            <Chip key={name} selected disabled={disabled} onClick={() => onChange(selected.filter((s) => s !== name))}>
              {name}
            </Chip>
          ))}
      </div>
    </Field>
  )
}

function PatternInput({
  label,
  selected,
  onChange,
  disabled,
}: {
  label: string
  selected: string[]
  onChange: (next: string[]) => void
  disabled: boolean
}) {
  const [text, setText] = useState(selected.join(', '))
  return (
    <Field label={label} hint="Comma-separated header values or trailing `*` wildcards (e.g. `acme/infra-*`).">
      <Input
        {...NO_AUTOFILL_PROPS}
        value={text}
        disabled={disabled}
        placeholder="acme/api, acme/infra-*"
        onChange={(e) => {
          setText(e.target.value)
          onChange(
            e.target.value
              .split(',')
              .map((p) => p.trim())
              .filter(Boolean),
          )
        }}
      />
    </Field>
  )
}

interface RuleValue {
  models: string[]
  matchHarnessPrompt: string[]
  matches: Record<string, string[]>
}

function ruleValue(rule: RuleRow): RuleValue {
  return {
    models: rule.models.map((m) => m.model),
    matchHarnessPrompt: rule.matchHarnessPrompt,
    matches: Object.fromEntries(rule.matches.map((m) => [m.signalName, m.patterns])),
  }
}

function ruleBody(value: RuleValue) {
  return {
    models: value.models,
    matchHarnessPrompt: value.matchHarnessPrompt,
    matches: Object.entries(value.matches)
      .filter(([, patterns]) => patterns.length > 0)
      .map(([signalName, patterns]) => ({ signalName, patterns })),
  }
}

function statesSignal(value: RuleValue): boolean {
  return Object.values(value.matches).some((p) => p.length > 0)
}

function RuleFields({
  choices,
  signals,
  vocabulary,
  value,
  onChange,
  disabled,
}: {
  choices: ModelChoice[]
  signals: SignalRow[]
  vocabulary: Vocabulary | null
  value: RuleValue
  onChange: (next: RuleValue) => void
  disabled: boolean
}) {
  if (!vocabulary) return <p className="text-sm text-muted-fg">Loading signal vocabulary…</p>
  const set = (name: string, next: string[]) => onChange({ ...value, matches: { ...value.matches, [name]: next } })
  return (
    <div className="flex flex-col gap-3">
      <Field label="Models (in fallback order)">
        <ModelChainEditor
          models={value.models}
          choices={choices}
          disabled={disabled}
          onChange={(models) => onChange({ ...value, models })}
        />
      </Field>
      {signals.map((signal) =>
        signal.method === 'llm' ? (
          <MatchPicker
            key={signal.id}
            label={signal.name}
            names={[...signal.values.map((v) => v.value), vocabulary.reserved_signal_value]}
            selected={value.matches[signal.name] ?? []}
            disabled={disabled}
            onChange={(next) => set(signal.name, next)}
          />
        ) : (
          <PatternInput
            key={signal.id}
            label={`${signal.name} (request header)`}
            selected={value.matches[signal.name] ?? []}
            disabled={disabled}
            onChange={(next) => set(signal.name, next)}
          />
        ),
      )}
      <MatchPicker
        label="Built-in agent prompt"
        names={vocabulary.harness_prompt}
        selected={value.matchHarnessPrompt}
        disabled={disabled}
        onChange={(next) => onChange({ ...value, matchHarnessPrompt: next })}
      />
      {value.matchHarnessPrompt.length > 0 && statesSignal(value) && (
        <Alert>
          Built-in agent prompts (such as title or compaction sub-calls) skip signal classification, so combining them
          with a signal match will never match. Split them into two separate rules.
        </Alert>
      )}
    </div>
  )
}

function RuleEditor({
  rule,
  index,
  total,
  choices,
  signals,
  vocabulary,
  canEdit,
  busy,
  onMoveUp,
  onMoveDown,
  onSave,
  onDelete,
}: {
  rule: RuleRow
  index: number
  total: number
  choices: ModelChoice[]
  signals: SignalRow[]
  vocabulary: Vocabulary | null
  canEdit: boolean
  busy: boolean
  onMoveUp: () => void
  onMoveDown: () => void
  onSave: (body: unknown) => void
  onDelete: () => void
}) {
  const initial = ruleValue(rule)
  const [value, setValue] = useState(initial)
  const dirty = JSON.stringify(ruleBody(value)) !== JSON.stringify(ruleBody(initial))

  return (
    <div className="rounded-control border border-border px-3.5 py-3">
      <div className="mb-2.5 flex items-center justify-between">
        <span className="text-xs font-semibold text-muted-fg">Rule #{index + 1}</span>
        {canEdit && total > 1 && (
          <div className="inline-flex items-center rounded-control border border-border">
            <button
              type="button"
              title="Move rule up"
              aria-label={`Move rule ${index + 1} up`}
              disabled={busy || index === 0}
              onClick={onMoveUp}
              className="grid size-6 place-items-center text-muted-fg hover:text-fg disabled:cursor-not-allowed disabled:opacity-35"
            >
              <ArrowUp size={13} aria-hidden />
            </button>
            <button
              type="button"
              title="Move rule down"
              aria-label={`Move rule ${index + 1} down`}
              disabled={busy || index === total - 1}
              onClick={onMoveDown}
              className="grid size-6 place-items-center border-l border-border text-muted-fg hover:text-fg disabled:cursor-not-allowed disabled:opacity-35"
            >
              <ArrowDown size={13} aria-hidden />
            </button>
          </div>
        )}
      </div>
      <RuleFields
        choices={choices}
        signals={signals}
        vocabulary={vocabulary}
        value={value}
        onChange={setValue}
        disabled={!canEdit}
      />
      {canEdit && (
        <div className="mt-3 flex items-center gap-1.5">
          <Button
            size="sm"
            disabled={busy || !dirty || value.models.length === 0}
            onClick={() => onSave(ruleBody(value))}
          >
            Save
          </Button>
          <ConfirmButton idle="Remove" armed="Remove rule?" danger disabled={busy} onConfirm={onDelete} />
        </div>
      )}
    </div>
  )
}

function NewRule({
  choices,
  signals,
  vocabulary,
  busy,
  onCreate,
}: {
  choices: ModelChoice[]
  signals: SignalRow[]
  vocabulary: Vocabulary
  busy: boolean
  onCreate: (body: unknown) => void
}) {
  const blank: RuleValue = { models: [], matchHarnessPrompt: [], matches: {} }
  const [value, setValue] = useState(blank)
  const [generation, setGeneration] = useState(0)
  const empty = value.matchHarnessPrompt.length === 0 && !statesSignal(value)
  const unlisted = value.models.length === 0
  return (
    <div className="rounded-control border border-dashed border-border px-3.5 py-3">
      <div className="mb-2.5 text-xs font-semibold text-muted-fg">New rule</div>
      <RuleFields
        key={generation}
        choices={choices}
        signals={signals}
        vocabulary={vocabulary}
        value={value}
        onChange={setValue}
        disabled={false}
      />
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          disabled={busy || empty || unlisted}
          onClick={() => {
            onCreate(ruleBody(value))
            setValue(blank)
            setGeneration((g) => g + 1)
          }}
        >
          Add rule
        </Button>
        {empty ? (
          <span className="text-xs text-muted-fg">Select at least one signal value or built-in agent prompt.</span>
        ) : (
          unlisted && <span className="text-xs text-muted-fg">Add at least one model to route to.</span>
        )}
      </div>
    </div>
  )
}

// ---- signals -------------------------------------------------------------

interface SignalValueItem {
  value: string
  description: string
}

interface SignalFormValue {
  name: string
  method: 'llm' | 'header'
  description: string
  values: SignalValueItem[]
}

function SignalFields({
  value,
  onChange,
  disabled,
}: {
  value: SignalFormValue
  onChange: (next: SignalFormValue) => void
  disabled: boolean
}) {
  function updateRow(idx: number, patch: Partial<SignalValueItem>) {
    onChange({
      ...value,
      values: value.values.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
    })
  }

  return (
    <div className="grid gap-3 sm:grid-cols-[14rem_12rem_1fr]">
      <Field label="Signal name">
        <Input
          {...NO_AUTOFILL_PROPS}
          className="font-mono text-[13px]"
          value={value.name}
          disabled={disabled}
          placeholder="e.g. task_type or repo"
          onChange={(e) => onChange({ ...value, name: e.target.value })}
        />
      </Field>
      <Field label="Source">
        <Select
          value={value.method}
          disabled={disabled}
          onChange={(e) => {
            const method = e.target.value as SignalFormValue['method']
            onChange({
              ...value,
              method,
              values: method === 'llm' && value.values.length === 0 ? [{ value: '', description: '' }] : value.values,
            })
          }}
        >
          <option value="llm">AI classifier</option>
          <option value="header">Request header</option>
        </Select>
      </Field>
      {value.method === 'header' && (
        <div className="flex items-end pb-2 text-[12.5px] text-muted-fg">
          Reads <span className="mx-1 font-mono text-fg">x-tuneloop-{value.name.trim() || '<name>'}</span>
        </div>
      )}
      {value.method === 'llm' && (
        <>
          <div className="sm:col-span-3">
            <Field
              label="Instructions for classifier"
              hint="Explain what this signal measures and how the classifier should distinguish between its values."
            >
              <Textarea
                rows={Math.min(14, Math.max(2, value.description.split('\n').length))}
                value={value.description}
                disabled={disabled}
                onChange={(e) => onChange({ ...value, description: e.target.value })}
              />
            </Field>
          </div>
          <div className="sm:col-span-3">
            <Field
              label="Allowed values"
              hint="Each value is a label the classifier can assign, paired with an optional definition."
            >
              <div className="flex flex-col gap-2">
                {value.values.map((row, idx) => (
                  <div key={idx} className="grid gap-2 sm:grid-cols-[12rem_1fr_auto]">
                    <Input
                      {...NO_AUTOFILL_PROPS}
                      className="font-mono text-[13px]"
                      value={row.value}
                      disabled={disabled}
                      placeholder="Value (e.g. high)"
                      onChange={(e) => updateRow(idx, { value: e.target.value })}
                    />
                    <Input
                      {...NO_AUTOFILL_PROPS}
                      className="text-[13px]"
                      value={row.description}
                      disabled={disabled}
                      placeholder="Definition for the classifier (optional)"
                      onChange={(e) => updateRow(idx, { description: e.target.value })}
                    />
                    {!disabled && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`Remove value ${row.value || idx + 1}`}
                        onClick={() =>
                          onChange({
                            ...value,
                            values: value.values.filter((_, i) => i !== idx),
                          })
                        }
                      >
                        <X size={14} aria-hidden />
                      </Button>
                    )}
                  </div>
                ))}
                {!disabled && (
                  <div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        onChange({
                          ...value,
                          values: [...value.values, { value: '', description: '' }],
                        })
                      }
                    >
                      <Plus size={13} aria-hidden />
                      Add value
                    </Button>
                  </div>
                )}
              </div>
            </Field>
          </div>
        </>
      )}
    </div>
  )
}

function signalBody(value: SignalFormValue) {
  const llm = value.method === 'llm'
  return {
    name: value.name.trim(),
    method: value.method,
    description: llm ? value.description : '',
    values: llm
      ? value.values
          .map((v) => ({ value: v.value.trim(), description: v.description.trim() }))
          .filter((v) => v.value.length > 0)
      : [],
  }
}

function SignalEditor({
  signal,
  canEdit,
  busy,
  onSave,
  onDelete,
}: {
  signal: SignalRow
  canEdit: boolean
  busy: boolean
  onSave: (body: unknown) => void
  onDelete: () => void
}) {
  const initial: SignalFormValue = {
    name: signal.name,
    method: signal.method,
    description: signal.description,
    values: signal.values.map((v) => ({ value: v.value, description: v.description })),
  }
  const [value, setValue] = useState(initial)
  const dirty = JSON.stringify(signalBody(value)) !== JSON.stringify(signalBody(initial))
  const validValues = value.method === 'header' || signalBody(value).values.length > 0

  return (
    <div className="rounded-control border border-border px-3.5 py-3">
      <SignalFields value={value} onChange={setValue} disabled={!canEdit} />
      {canEdit && (
        <div className="mt-3 flex items-center gap-1.5">
          <Button
            size="sm"
            disabled={busy || !dirty || !value.name.trim() || !validValues}
            onClick={() => onSave(signalBody(value))}
          >
            Save
          </Button>
          <ConfirmButton idle="Remove" armed="Remove signal?" danger disabled={busy} onConfirm={onDelete} />
        </div>
      )}
    </div>
  )
}

function NewSignal({
  busy,
  onCreate,
  onClose,
}: {
  busy: boolean
  onCreate: (body: unknown) => Promise<boolean>
  onClose: () => void
}) {
  const [value, setValue] = useState<SignalFormValue>({
    name: '',
    method: 'llm',
    description: '',
    values: [{ value: '', description: '' }],
  })
  const validValues = value.method === 'header' || signalBody(value).values.length > 0

  return (
    <div className="rounded-control border border-dashed border-border px-3.5 py-3">
      <SignalFields value={value} onChange={setValue} disabled={false} />
      <div className="mt-3 flex items-center gap-1.5">
        <Button
          size="sm"
          disabled={busy || !value.name.trim() || !validValues}
          onClick={() =>
            void onCreate(signalBody(value)).then((created) => {
              if (created) onClose()
            })
          }
        >
          Add signal
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
      </div>
    </div>
  )
}

// ---- classifier ----------------------------------------------------------

type ClassifierPromptBody = { systemPrompt: string | null; userTemplate: string | null }

type ClassifierSettingsBody = {
  kind: ClassifierRow['kind']
  model: string | null
  timeoutMs: number
  recheckEvery: number | null
  recheckMax: number | null
}

type ClassifierChoices = Record<ClassifierRow['kind'], string[]>

function classifierChoices(providers: ProviderRow[], vocabulary: Vocabulary | null): ClassifierChoices {
  const choices: ClassifierChoices = { llm: [], decision: [] }
  if (!vocabulary) return choices
  for (const provider of providers) {
    const type = typeOf(vocabulary, provider.providerType)
    if (!type) continue
    for (const { modelId } of provider.models) {
      const ref = `${provider.providerKey}/${modelId}`
      if (type.decision_models.includes(modelId)) choices.decision.push(ref)
      if (!type.decision_only_models.includes(modelId)) choices.llm.push(ref)
    }
  }
  return choices
}

function ClassifierEditor({
  classifier,
  defaults,
  choices,
  reach,
  canEdit,
  busy,
  onSave,
  onDone,
}: {
  classifier: ClassifierRow
  defaults: Vocabulary['classifier_defaults'] | null
  choices: ClassifierChoices
  reach: Reach
  canEdit: boolean
  busy: boolean
  onSave: (changes: { settings?: ClassifierSettingsBody; prompt?: ClassifierPromptBody }) => void
  onDone: () => void
}) {
  const { systemPrompt, userTemplate } = classifier
  const [kind, setKind] = useState<ClassifierRow['kind']>(classifier.kind)
  const [model, setModel] = useState(classifier.model ?? '')
  const initialTimeoutSec = String(Number((classifier.timeoutMs / 1000).toFixed(2)))
  const [timeoutSec, setTimeoutSec] = useState(initialTimeoutSec)
  const [every, setEvery] = useState(classifier.recheckEvery?.toString() ?? '')
  const [atMost, setAtMost] = useState(classifier.recheckMax?.toString() ?? '')
  const orDefault = (text: string) => (text.trim() ? Number(text) : null)

  const offered: ModelChoice[] = choices[kind].map((ref) => ({
    ref,
    blocked: reach ? !reach(splitModel(ref).provider) : undefined,
  }))
  const [system, setSystem] = useState(systemPrompt ?? defaults?.system_prompt ?? '')
  const [user, setUser] = useState(userTemplate ?? defaults?.user_template ?? '')

  const parsedTimeoutMs = Math.max(100, Math.round((Number(timeoutSec) || 1.2) * 1000))
  const settingsDirty =
    kind !== classifier.kind ||
    model.trim() !== (classifier.model ?? '') ||
    parsedTimeoutMs !== classifier.timeoutMs ||
    orDefault(every) !== classifier.recheckEvery ||
    orDefault(atMost) !== classifier.recheckMax

  const orNull = (text: string, fallback: string) => (text === fallback ? null : text)
  const prompt: ClassifierPromptBody | null = defaults && {
    systemPrompt: orNull(system, defaults.system_prompt),
    userTemplate: orNull(user, defaults.user_template),
  }
  const promptDirty = prompt !== null && (prompt.systemPrompt !== systemPrompt || prompt.userTemplate !== userTemplate)
  const promptsModified = systemPrompt !== null || userTemplate !== null

  return (
    <Card className="border-primary/40 ring-3 ring-primary/10">
      <CardHeader className="flex-row items-center gap-3">
        <CardTitle className="flex-1">Classifier</CardTitle>
        <EditToggle open onClick={onDone} />
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-3">
          <Field
            label="Classifier type"
            hint={
              kind === 'decision'
                ? 'Fast probability-scoring classifier API (e.g. gpt-6-luna or Jev).'
                : 'Any enabled model answering with structured signal labels.'
            }
          >
            <Select
              value={kind}
              disabled={!canEdit}
              onChange={(e) => {
                const next = e.target.value as ClassifierRow['kind']
                setKind(next)
                if (!choices[next].includes(model)) setModel('')
              }}
            >
              <option value="llm">LLM</option>
              <option value="decision">Decision model</option>
            </Select>
          </Field>
          <Field
            label="Model"
            hint={
              offered.length === 0
                ? kind === 'decision'
                  ? 'No decision model enabled yet. Connect OpenAI (gpt-6-luna) or TypeSafe (Jev) on Providers.'
                  : 'No models enabled yet. Connect a provider on Providers.'
                : 'Leave empty to disable turn classification.'
            }
          >
            <ModelInput value={model} onChange={setModel} choices={offered} disabled={!canEdit} placeholder="None" />
          </Field>
          <Field label="Timeout (seconds)">
            <Input
              type="number"
              step="0.1"
              min="0.1"
              value={timeoutSec}
              onChange={(e) => setTimeoutSec(e.target.value)}
              disabled={!canEdit}
            />
          </Field>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Re-check every Nth follow-up turn"
            hint="Re-runs classification on follow-up turns when earlier turns lacked enough context. Leave blank for default (2)."
          >
            <Input
              type="number"
              min={1}
              placeholder={String(RECHECK_DEFAULTS.every)}
              value={every}
              onChange={(e) => setEvery(e.target.value)}
              disabled={!canEdit}
            />
          </Field>
          <Field label="Max follow-up re-checks" hint="Leave blank for default (3).">
            <Input
              type="number"
              min={1}
              placeholder={String(RECHECK_DEFAULTS.max)}
              value={atMost}
              onChange={(e) => setAtMost(e.target.value)}
              disabled={!canEdit}
            />
          </Field>
        </div>

        {defaults && model.trim() && (
          <details open={promptsModified} className="group rounded-control border border-border px-3.5 py-3">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 text-[13px] font-medium text-muted-fg transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-4 transition-transform group-open:rotate-90" aria-hidden />
              Customize prompt templates (advanced)
              {promptsModified && <Badge tone="primary">Customized</Badge>}
            </summary>
            <div className="mt-3 flex flex-col gap-4">
              <p className="text-[12.5px] text-muted-fg">
                {kind === 'decision' ? (
                  <>
                    Decision models run once per AI classifier signal;{' '}
                    <span className="font-mono">{'{{signals}}'}</span> renders that signal&rsquo;s instructions while
                    its values become the choices.
                  </>
                ) : (
                  <>
                    <span className="font-mono">{'{{signals}}'}</span> renders every AI classifier signal and its
                    allowed values.
                  </>
                )}{' '}
                <span className="font-mono">{'{{conversation}}'}</span> renders the conversation turns. Keep
                signal-specific definitions inside each signal above.
              </p>
              {[
                {
                  label: 'System prompt',
                  text: system,
                  set: setSystem,
                  fallback: defaults.system_prompt,
                  modified: systemPrompt !== null,
                  rows: 14,
                },
                {
                  label: 'User message',
                  text: user,
                  set: setUser,
                  fallback: defaults.user_template,
                  modified: userTemplate !== null,
                  rows: 4,
                },
              ].map((field) => (
                <Field
                  key={field.label}
                  label={field.label}
                  hint={field.modified ? 'Customized from built-in default.' : undefined}
                >
                  <Textarea
                    rows={field.rows}
                    value={field.text}
                    disabled={!canEdit}
                    onChange={(e) => field.set(e.target.value)}
                  />
                  {canEdit && field.text !== field.fallback && (
                    <div className="mt-1">
                      <Button size="sm" variant="ghost" onClick={() => field.set(field.fallback)}>
                        Reset to default
                      </Button>
                    </div>
                  )}
                </Field>
              ))}
            </div>
          </details>
        )}

        {canEdit && (
          <div>
            <Button
              disabled={busy || !(settingsDirty || promptDirty)}
              onClick={() =>
                onSave({
                  settings: settingsDirty
                    ? {
                        kind,
                        model: model.trim() || null,
                        timeoutMs: parsedTimeoutMs,
                        recheckEvery: orDefault(every),
                        recheckMax: orDefault(atMost),
                      }
                    : undefined,
                  prompt: promptDirty && prompt ? prompt : undefined,
                })
              }
            >
              Save
            </Button>
          </div>
        )}
      </CardBody>
    </Card>
  )
}
