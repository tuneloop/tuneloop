/**
 * The tier ladder and the rules that pick a tier.
 *
 * The banner at the top is the one piece of policy this screen states out loud:
 * an organization starts on the platform's ladder, and the first edit forks it.
 * `docs/control-plane.md` asks for that to be said rather than discovered,
 * because the consequence is that the organization stops receiving platform
 * updates — and silently re-adopting one later would re-route a tenant's
 * traffic without anyone asking.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowRight, ChevronRight, Pencil, Plus } from 'lucide-react'
import {
  config,
  type ProviderRow,
  type RoutingRow,
  type RuleRow,
  type SignalRow,
  type TierRow,
  type Vocabulary,
} from '@/lib/api'
import { Button } from '@/components/ui/button'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Chip } from '@/components/ui/chip'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Select, Textarea } from '@/components/ui/input'
import { Alert, Field } from '@/components/ui/misc'
import { ModelInput } from '@/components/ModelInput'
import { useConfig, useMutate } from '@/config-state'
import { useSession } from '@/session'
import { groupModels } from '@/lib/model-families'
import type { ModelChoice } from '@/lib/model-suggest'
import { isReady, typeOf } from '@/lib/providers'
import { cn } from '@/lib/utils'

/** The sections that open for editing. One at a time: the rest stay readable. */
type SectionKey = 'rules' | 'tiers' | 'signals' | 'classifier' | 'settings'

export function Routing() {
  const { me } = useSession()
  const { draft, vocabulary, gatewayError } = useConfig()
  const { run, busy, error } = useMutate()
  const [addingSignal, setAddingSignal] = useState(false)
  const [editing, setEditing] = useState<SectionKey | null>(null)
  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'

  if (!draft) return <div className="text-sm text-muted-fg">Loading…</div>
  const routing = draft.rows.routing

  if (!routing) {
    return (
      <div className="flex flex-col gap-6">
        {error && <Alert>{error.message}</Alert>}
        <Card>
          <CardHeader>
            <CardTitle>Routing is off</CardTitle>
            <CardDescription>
              With no routing there is no id meaning "choose for me", and every request is served the
              model it names. Turning it on copies the platform's ladder into this organization; you
              can change it afterwards.
            </CardDescription>
          </CardHeader>
          <CardBody>
            <Button disabled={!canEdit || busy} onClick={() => void run(() => config.enableRouting())}>
              Turn on routing
            </Button>
          </CardBody>
        </Card>
      </div>
    )
  }

  const tierNames = draft.rows.tiers.map((t) => t.tierId)
  const reach = modelReach(draft.rows.providers, vocabulary)
  const toggle = (key: SectionKey) => setEditing((open) => (open === key ? null : key))
  const editButton = (key: SectionKey) =>
    canEdit && <EditToggle open={editing === key} onClick={() => toggle(key)} />

  return (
    <div className="flex flex-col gap-6">
      {gatewayError && <Alert>{gatewayError}</Alert>}
      {error && <Alert>{error.message}</Alert>}

      <RoutingHeader
        routing={routing}
        rules={draft.rows.rules.length}
        tiers={draft.rows.tiers.length}
        signals={draft.rows.signals}
        canEdit={canEdit}
        busy={busy}
        onDisable={() => void run(() => config.disableRouting())}
      />

      {draft.routingSource === 'template' && (
        <Alert tone="info">
          This ladder is the platform's default (template v{draft.templateVersion ?? '?'}), copied in
          unchanged. <strong>The first change you make forks it</strong> — after that this
          organization keeps its own ladder and no longer picks up platform updates.
        </Alert>
      )}

      {/* Each section before the ones that use it: the signals and classifier
          the rules read, the tiers the rules pick, then the rules. Settings
          last; it is the least often touched. */}
      <Section
        id="routing-signals"
        title="Signals"
        description={
          <>
            What rules can match on. An <strong>llm</strong> signal is answered by the classifier; a{' '}
            <strong>header</strong> signal is read from{' '}
            <span className="font-mono">x-tuneloop-&lt;name&gt;</span> on the request.
          </>
        }
        editing={editing === 'signals'}
        actions={
          <>
            {editButton('signals')}
            {canEdit && (
              <Button
                size="sm"
                variant={addingSignal ? 'outline' : 'primary'}
                onClick={() => setAddingSignal((v) => !v)}
              >
                {!addingSignal && <Plus size={14} aria-hidden />}
                {addingSignal ? 'Cancel' : 'New signal'}
              </Button>
            )}
          </>
        }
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
        {editing === 'signals' ? (
          <div className="flex flex-col gap-3 px-5 pb-5">
            {draft.rows.signals.map((signal) => (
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
            signals={draft.rows.signals}
            rules={draft.rows.rules}
            reserved={vocabulary?.reserved_signal_value ?? null}
          />
        )}
      </Section>

      {editing === 'classifier' ? (
        // Remounted when what it shows is saved anew, as Settings is -- and
        // once the gateway's defaults arrive, since the templates start from
        // them.
        <div id="routing-classifier" className="scroll-mt-6">
          <Classifier
            key={JSON.stringify([
              routing.classifierKind,
              routing.classifierModel,
              routing.classifierTimeoutMs,
              routing.classifierSystemPrompt,
              routing.classifierUserTemplate,
              routing.classifierRecheckEvery,
              routing.classifierRecheckMax,
              vocabulary !== null,
            ])}
            routing={routing}
            defaults={vocabulary?.classifier_defaults ?? null}
            choices={classifierChoices(draft.rows.providers, vocabulary)}
            reach={reach}
            canEdit={canEdit}
            busy={busy}
            onDone={() => setEditing(null)}
            onSave={({ settings, prompt }) =>
              void run(async () => {
                if (settings) await config.updateRouting(settings)
                if (prompt) await config.updateClassifierPrompt(prompt)
              })
            }
          />
        </div>
      ) : (
        <div id="routing-classifier" className="scroll-mt-6">
          <ClassifierView routing={routing} reach={reach} actions={editButton('classifier')} />
        </div>
      )}

      <Section
        id="routing-tiers"
        title="Tiers"
        description="Tiers are ordered, from lower model capability to higher. Each tier tries its models in order."
        editing={editing === 'tiers'}
        actions={editButton('tiers')}
      >
        {editing === 'tiers' ? (
          // One grid under every row, so the columns line up from tier to tier
          // and into the new-tier form, whatever each row's buttons measure.
          <div className="grid gap-3 px-5 pb-5 sm:grid-cols-[8rem_minmax(0,1fr)_auto]">
            <p className="col-span-full text-[13px] text-muted-fg">
              Models are <span className="font-mono">provider/model</span> ids, comma separated, in fallback
              order.
            </p>
            {draft.rows.tiers.map((tier) => (
              <TierEditor
                key={tier.id}
                tier={tier}
                choices={tierChoices(draft.rows.providers, vocabulary, draft.rows.tiers, tier.id)}
                canEdit={canEdit}
                busy={busy}
                onSave={(body) => void run(() => config.updateTier(tier.id, body))}
                onDelete={() => void run(() => config.deleteTier(tier.id))}
              />
            ))}
            <NewTier
              choices={tierChoices(draft.rows.providers, vocabulary, draft.rows.tiers, null)}
              busy={busy}
              onCreate={(body) => run(() => config.createTier(body))}
            />
          </div>
        ) : (
          <TiersView tiers={draft.rows.tiers} defaultTier={routing.defaultTier} reach={reach} />
        )}
      </Section>

      <Section
        id="routing-rules"
        title="Rules"
        description="Checked top to bottom; the first match wins."
        editing={editing === 'rules'}
        actions={editButton('rules')}
      >
        {editing === 'rules' ? (
          <div className="flex flex-col gap-3 px-5 pb-5">
            {draft.rows.rules.map((rule) => (
              <RuleEditor
                key={rule.id}
                rule={rule}
                tiers={tierNames}
                signals={draft.rows.signals}
                vocabulary={vocabulary}
                canEdit={canEdit}
                busy={busy}
                onSave={(body) => void run(() => config.updateRule(rule.id, body))}
                onDelete={() => void run(() => config.deleteRule(rule.id))}
              />
            ))}
            {vocabulary && tierNames.length > 0 && (
              <NewRule
                tiers={tierNames}
                signals={draft.rows.signals}
                vocabulary={vocabulary}
                busy={busy}
                onCreate={(body) => void run(() => config.createRule(body))}
              />
            )}
          </div>
        ) : (
          <RulesView rules={draft.rows.rules} defaultTier={routing.defaultTier} />
        )}
      </Section>

      {editing === 'settings' ? (
        // Remounted whenever the saved values change -- a save, or a pasted
        // configuration -- so the inputs never hold one thing while the row
        // says another.
        <div>
          <RoutingSettings
            key={JSON.stringify(settingsValue(routing))}
            routing={routing}
            tierNames={tierNames}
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

// ---- read views ----------------------------------------------------------
//
// What each section says when it is not being edited: sentences and ladders,
// not forms. Every one of them reads the same rows its form writes, so a save
// shows up here the moment the draft reloads.

/** A card with a title, a line of description, and its actions on the right. */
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

/**
 * A configured value -- a model id, a signal, a matched label -- set in green so
 * the things you chose stand out from the prose explaining them.
 */
function Value({ children, plain }: { children: ReactNode; plain?: boolean }) {
  return (
    <span
      className={cn(
        'font-mono text-[12.5px] text-primary',
        // Plain inside the header's step boxes, which are already tinted panels.
        !plain && 'rounded-tag bg-tint-success px-1.5',
      )}
    >
      {children}
    </span>
  )
}

/** "Then": between fallbacks in a tier, and from a rule to the tier it picks. */
function Arrow() {
  return <ArrowRight size={16} strokeWidth={2.25} aria-hidden className="flex-none text-muted-fg" />
}

function TierTag({ tier }: { tier: string }) {
  return (
    <span className="inline-block rounded-tag bg-tint-success px-1.5 text-[11.5px] font-semibold text-primary">
      {tier}
    </span>
  )
}

/** `1200` → "1.2 s"; the gateway stores milliseconds, people read seconds. */
function seconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(2))} s`
}

/**
 * The page's own header: what routing answers to, how much of it there is,
 * and the path a request takes -- so the sections below read as steps of one
 * thing rather than five unrelated forms.
 */
function RoutingHeader({
  routing,
  rules,
  tiers,
  signals,
  canEdit,
  busy,
  onDisable,
}: {
  routing: RoutingRow
  rules: number
  tiers: number
  signals: SignalRow[]
  canEdit: boolean
  busy: boolean
  onDisable: () => void
}) {
  const labels = signals.filter((s) => s.method === 'llm').map((s) => s.name)
  const classifier = routing.classifierModel
  const steps: Array<{ label: string; body: ReactNode; target?: string }> = [
    {
      label: 'A client asks',
      body: (
        <>
          for the model <Value plain>{routing.modelId}</Value>. Naming any other
          model skips routing.
        </>
      ),
    },
    {
      label: 'Classify',
      target: 'routing-signals',
      body: classifier ? (
        <>
          <Value plain>{classifier.split('/').pop()}</Value> labels the turn
          {labels.length > 0 && ': '}
          {labels.map((label, i) => (
            <span key={label}>
              {i > 0 && ', '}
              <Value plain>{label}</Value>
            </span>
          ))}
        </>
      ) : (
        'No classifier: turns go unlabelled'
      ),
    },
    {
      label: 'Match a rule',
      target: 'routing-rules',
      body: (
        <>
          The first matching rule picks a tier; none → <TierTag tier={routing.defaultTier} />
        </>
      ),
    },
    { label: 'Try the tier', target: 'routing-tiers', body: 'Its models in order, until one answers' },
  ]

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-3 px-5 py-[18px]">
        <div className="min-w-0">
          <h1 className="text-[22px] leading-tight">Routing</h1>
          <p className="mt-1 text-[13px] text-muted-fg">
            Clients asking for <Value>{routing.modelId}</Value> are routed ·{' '}
            {rules === 1 ? '1 rule' : `${rules} rules`} · {tiers === 1 ? '1 tier' : `${tiers} tiers`} ·
            default {routing.defaultTier}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-tint-success px-2.5 py-0.5 text-[12.5px] font-medium text-primary">
            <span aria-hidden className="size-[7px] rounded-full bg-current" />
            On
          </span>
          {canEdit && (
            <ConfirmButton idle="Turn off" armed="Turn routing off?" disabled={busy} onConfirm={onDisable} />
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
              {/* A step with a section below is a way to it. */}
              {step.target ? (
                <a
                  href={`#${step.target}`}
                  onClick={(event) => {
                    event.preventDefault()
                    document.getElementById(step.target!)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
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

/** "a or b or c", as the rules read aloud. */
function either(values: string[]): ReactNode {
  return values.map((v, i) => (
    <span key={v}>
      {i > 0 && <span className="text-muted-fg"> or </span>}
      <Value>{v}</Value>
    </span>
  ))
}

/** Each rule as a sentence, numbered in the order they are checked, then the fall-through. */
function RulesView({ rules, defaultTier }: { rules: RuleRow[]; defaultTier: string }) {
  const row = 'grid grid-cols-[1.75rem_1fr_auto] items-center gap-3 border-t border-border px-5 py-2.5 text-[13.5px]'
  const number = 'grid size-[22px] place-items-center rounded-full bg-muted text-[11.5px] font-semibold text-muted-fg'
  return (
    <ol>
      {rules.map((rule, i) => {
        const conditions = [
          ...rule.matches.filter((m) => m.patterns.length > 0).map((m) => ({ name: m.signalName, values: m.patterns })),
          ...(rule.matchHarnessPrompt.length > 0 ? [{ name: 'harness prompt', values: rule.matchHarnessPrompt }] : []),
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
                    <span className="text-muted-fg">{j === 0 ? 'If ' : ' and '}{c.name} is </span>
                    {either(c.values)}
                  </span>
                ))
              )}
            </span>
            <span className="flex items-center gap-2 text-subtle">
              <Arrow /> <TierTag tier={rule.tierId} />
            </span>
          </li>
        )
      })}
      <li className={cn(row, 'rounded-b-panel bg-bg/60 text-muted-fg')}>
        <span className={number}>–</span>
        <span>{rules.length === 0 ? 'Every turn' : 'Otherwise, or when the classifier times out'}</span>
        <span className="flex items-center gap-2 text-subtle">
          <Arrow /> <TierTag tier={defaultTier} />
        </span>
      </li>
    </ol>
  )
}

/**
 * For each provider key, whether it can serve traffic -- null while the
 * catalog has not loaded, when nothing can be said either way.
 */
type Reach = ((providerKey: string) => boolean) | null

function modelReach(providers: ProviderRow[], vocabulary: Vocabulary | null): Reach {
  if (!vocabulary) return null
  const ready = new Map(providers.map((p) => [p.providerKey, isReady(p, typeOf(vocabulary, p.providerType))]))
  return (key) => ready.get(key) ?? false
}

/** `opencode-go/glm-5.3` → provider and model. */
function splitModel(ref: string): { provider: string; model: string } {
  const slash = ref.indexOf('/')
  return slash < 0 ? { provider: '', model: ref } : { provider: ref.slice(0, slash), model: ref.slice(slash + 1) }
}

/** `claude-opus-5-5` → "Opus 5.5", `glm-5.3` → "GLM 5.3": the family label and version, read aloud. */
function modelName(id: string): string {
  const family = groupModels([id])[0]
  const version = family?.versions[0]?.label
  return family && version && version !== id ? `${family.label} ${version}` : id
}

/**
 * One line that scrolls sideways rather than wrapping, so a long fallback
 * chain still reads left to right. The edge that has more beyond it fades, and
 * only that edge: a chain that fits looks exactly as it would without this.
 */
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
    // The row and what is in it: the row's box can stay the same size while
    // its contents grow past it, and that is exactly the case to catch.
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

/**
 * The ladder. Each tier is a fallback chain: numbered tiles in the order the
 * gateway tries them, the first choice picked out, each tile naming the model
 * and the account that serves it, with that account's readiness as the dot.
 * A tier where no tile can serve is said out loud -- traffic the rules send
 * there has nowhere to go.
 */
function TiersView({ tiers, defaultTier, reach }: { tiers: TierRow[]; defaultTier: string; reach: Reach }) {
  if (tiers.length === 0) {
    return <p className="border-t border-border px-5 py-4 text-sm text-muted-fg">No tiers yet. Edit to add one.</p>
  }
  return (
    <div>
      {tiers.map((tier, i) => {
        const options = tier.options.map((o) => ({ ...splitModel(o.model), ref: o.model }))
        const blocked = reach ? [...new Set(options.filter((o) => !reach(o.provider)).map((o) => o.provider))] : []
        const stranded = reach !== null && options.length > 0 && options.every((o) => !reach(o.provider))
        const note =
          tier.tierId === defaultTier ? 'default' : i === 0 ? 'least capable' : i === tiers.length - 1 ? 'most capable' : null
        return (
          <div
            key={tier.id}
            className="grid gap-x-5 gap-y-2.5 border-t border-border px-5 py-3.5 sm:grid-cols-[6.5rem_minmax(0,1fr)]"
          >
            <div className="flex items-center gap-2 sm:flex-col sm:items-start sm:gap-1 sm:pt-1">
              <TierTag tier={tier.tierId} />
              <span className="flex flex-col text-[11.5px] leading-snug text-subtle">
                {note && <span className="text-muted-fg">{note}</span>}
                <span>{options.length === 1 ? '1 model' : `${options.length} models`}</span>
              </span>
            </div>

            <ScrollRow>
              <ol className="flex w-max items-center gap-1.5 pb-1">
                {options.map((o, j) => {
                  const ok = reach ? reach(o.provider) : true
                  return (
                    <li key={o.ref} className="flex flex-none items-center gap-1.5">
                      {j > 0 && <Arrow />}
                      <div
                        title={ok ? o.ref : `${o.ref}: ${o.provider} needs a credential`}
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
                          </span>
                        </span>
                      </div>
                    </li>
                  )
                })}
                {options.length === 0 && <li className="text-[13px] text-muted-fg">No models.</li>}
              </ol>
            </ScrollRow>

            {stranded && (
              <p className="rounded-control border border-warn/30 bg-tint-warn/40 px-2.5 py-1.5 text-[12.5px] text-warn sm:col-start-2">
                No model in {tier.tierId} can serve traffic: {blocked.join(', ')}{' '}
                {blocked.length === 1 ? 'needs' : 'need'} a credential.
              </p>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** Each signal: its kind, its values, and whether any rule reads it. */
function SignalsView({
  signals,
  rules,
  reserved,
}: {
  signals: SignalRow[]
  rules: RuleRow[]
  /** The answer every llm signal has besides its own values; null until the
   * gateway's vocabulary has loaded. */
  reserved: string | null
}) {
  if (signals.length === 0) {
    return <p className="border-t border-border px-5 py-4 text-sm text-muted-fg">No signals yet.</p>
  }
  const used = new Set(rules.flatMap((r) => r.matches.filter((m) => m.patterns.length > 0).map((m) => m.signalName)))
  return (
    <div>
      {signals.map((signal) => (
        <div
          key={signal.id}
          className="grid gap-x-4 gap-y-1.5 border-t border-border px-5 py-3 text-[13.5px] sm:grid-cols-[11rem_1fr]"
        >
          <div>
            <div className="font-semibold">{signal.name}</div>
            <div className="text-[12px] text-muted-fg">
              {signal.method === 'llm'
                ? `llm · ${signal.values.length === 1 ? '1 value' : `${signal.values.length} values`}`
                : 'header'}
              {!used.has(signal.name) && ' · used by no rule'}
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
                    title="Reserved: every llm signal answers it when what decides the answer is not in the conversation yet. Rules may name it; it cannot be edited or removed."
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

/** A two-column list of labels and values, for the smaller cards. */
function Facts({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[10rem_1fr] gap-x-4 gap-y-2 px-5 pb-5 text-[13.5px]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-fg">{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function ClassifierView({ routing, reach, actions }: { routing: RoutingRow; reach: Reach; actions: ReactNode }) {
  const model = routing.classifierModel
  const provider = model ? splitModel(model).provider : ''
  const blocked = model && reach ? !reach(provider) : false
  const modified = routing.classifierSystemPrompt !== null || routing.classifierUserTemplate !== null
  return (
    <Section title="Classifier" description="Labels each turn for the rules." actions={actions}>
      <Facts
        rows={[
          [
            'Model',
            model ? (
              <span className="flex flex-wrap items-center gap-2">
                <Value>{model}</Value>
                <span className="text-[13px] text-muted-fg">
                  {routing.classifierKind === 'decision' ? 'decision model' : 'LLM'}
                </span>
                {blocked && (
                  <span className="rounded-full bg-tint-warn px-2 text-[12px] font-medium text-warn">
                    {provider} needs a credential
                  </span>
                )}
              </span>
            ) : (
              <span className="text-muted-fg">None — turns are not labelled</span>
            ),
          ],
          ['Timeout', `${seconds(routing.classifierTimeoutMs)}, then the default tier`],
          ['Re-runs', recheckSummary(routing)],
          ['Prompt', modified ? 'Modified from the platform default' : 'Platform default'],
        ]}
      />
    </Section>
  )
}

/** The three states of `useSubscriptionModelsFirst`, as the form holds them. */
type SubscriptionChoice = 'default' | 'on' | 'off'

function subscriptionChoice(value: boolean | null): SubscriptionChoice {
  return value === null ? 'default' : value ? 'on' : 'off'
}

const SUBSCRIPTION_CHOICES: Record<SubscriptionChoice, string> = {
  default: "Default: on when a provider uses callers' own subscriptions",
  on: 'On',
  off: 'Off',
}

function SettingsView({ routing, actions }: { routing: RoutingRow; actions: ReactNode }) {
  return (
    <Section title="Settings" description="What routing answers to, and when it switches." actions={actions}>
      <Facts
        rows={[
          ['Routed model id', <Value>{routing.modelId}</Value>],
          ['Default tier', <TierTag tier={routing.defaultTier} />],
          [
            'Subscriptions first',
            SUBSCRIPTION_CHOICES[subscriptionChoice(routing.useSubscriptionModelsFirst)],
          ],
          ['Health cooldown', seconds(routing.healthCooldownMs)],
          [
            'Horizon · threshold',
            `${routing.horizonCalls} calls · $${routing.switchThresholdUsd}`,
          ],
          ['Output tokens / call', String(routing.outputTokensPerCall)],
        ]}
      />
    </Section>
  )
}

/**
 * `/api/routing` replaces the whole row, and a field it is not sent takes its
 * default. Settings and Classifier each edit part of that row, so each sends
 * the other's fields as saved -- without that, saving Settings would send no
 * classifier model and switch the classifier off.
 */
function fullRouting(routing: RoutingRow, changes: Partial<RoutingRow>) {
  return {
    modelId: routing.modelId,
    defaultTier: routing.defaultTier,
    horizonCalls: routing.horizonCalls,
    outputTokensPerCall: routing.outputTokensPerCall,
    switchThresholdUsd: routing.switchThresholdUsd,
    healthCooldownMs: routing.healthCooldownMs,
    classifierKind: routing.classifierKind,
    classifierModel: routing.classifierModel,
    classifierTimeoutMs: routing.classifierTimeoutMs,
    useSubscriptionModelsFirst: routing.useSubscriptionModelsFirst,
    classifierRecheckEvery: routing.classifierRecheckEvery,
    classifierRecheckMax: routing.classifierRecheckMax,
    ...changes,
  }
}

/** The gateway's own re-run schedule, which a null column leaves in force
 * (`crates/core/src/recheck.rs`). */
const RECHECK_DEFAULTS = { every: 2, max: 3 }

/** When a turn short of data is classified again, as the classifier card says it. */
function recheckSummary(routing: RoutingRow): string {
  const every = routing.classifierRecheckEvery ?? RECHECK_DEFAULTS.every
  const max = routing.classifierRecheckMax ?? RECHECK_DEFAULTS.max
  const seeded = routing.classifierRecheckEvery === null && routing.classifierRecheckMax === null
  return `${every === 1 ? 'Every' : `Every ${ordinal(every)}`} continuation, at most ${max}×, while a signal a rule reads is not-enough-data${seeded ? ' (default)' : ''}`
}

/** 2nd, 3rd, 4th, 11th... for "every 2nd continuation". */
function ordinal(n: number): string {
  const tens = n % 100
  const suffix = tens >= 11 && tens <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'
  return `${n}${suffix}`
}

/** The settings as the form's inputs hold them: text, whatever the column's type. */
function settingsValue(routing: RoutingRow): Record<string, string> {
  return {
    modelId: routing.modelId,
    defaultTier: routing.defaultTier,
    horizonCalls: String(routing.horizonCalls),
    outputTokensPerCall: String(routing.outputTokensPerCall),
    switchThresholdUsd: String(routing.switchThresholdUsd),
    healthCooldownMs: String(routing.healthCooldownMs),
    useSubscriptionModelsFirst: subscriptionChoice(routing.useSubscriptionModelsFirst),
  }
}

function RoutingSettings({
  routing,
  tierNames,
  canEdit,
  busy,
  onSave,
  onDone,
}: {
  routing: RoutingRow
  tierNames: string[]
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
          <CardTitle>Settings</CardTitle>
          <CardDescription>
            <span className="font-mono">{routing.modelId}</span> is the id a client asks for to get a
            routed model.
          </CardDescription>
        </div>
        <EditToggle open onClick={onDone} />
      </CardHeader>
      <CardBody>
        <form
          className="grid gap-4 sm:grid-cols-2"
          // The inputs stay uncontrolled; this only notes what they hold, for `dirty`.
          onChange={(event: FormEvent<HTMLFormElement>) =>
            setValue(Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>)
          }
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault()
            const f = new FormData(event.currentTarget)
            const num = (k: string, d: number) => Number(f.get(k) ?? d)
            onSave(
              fullRouting(routing, {
                modelId: String(f.get('modelId')),
                defaultTier: String(f.get('defaultTier')),
                horizonCalls: num('horizonCalls', 3),
                outputTokensPerCall: num('outputTokensPerCall', 350),
                switchThresholdUsd: num('switchThresholdUsd', 0),
                healthCooldownMs: num('healthCooldownMs', 60000),
                useSubscriptionModelsFirst: (
                  { default: null, on: true, off: false } as const
                )[String(f.get('useSubscriptionModelsFirst')) as SubscriptionChoice],
              }),
            )
          }}
        >
          <Field label="Routed model id">
            <Input name="modelId" defaultValue={routing.modelId} disabled={!canEdit} />
          </Field>
          <Field
            label="Default tier"
            hint="Where a classifier timeout, an unreadable body and a pin miss land. The safe tier, not the cheap one."
          >
            <Select name="defaultTier" defaultValue={routing.defaultTier} disabled={!canEdit}>
              {tierNames.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </Select>
          </Field>
          <Field
            label="Subscriptions first"
            hint="Serve a caller from their own subscription before anything metered: a tier's subscription option goes first, and a tier with none climbs to the nearest one above that has one. Once the subscription is out, the other options serve."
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
          {/* `<details>` rather than rendering these conditionally: closed, its
              inputs are still in the form. Submit and `dirty` both read the
              form's data, and an input that was never rendered would save its
              fallback over the stored value. */}
          <details className="group sm:col-span-2">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-[13px] font-medium text-muted-fg transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-4 transition-transform group-open:rotate-90" aria-hidden />
              Advanced settings
            </summary>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field label="Horizon (API calls)" hint="How many calls one decision is expected to govern.">
                <Input name="horizonCalls" type="number" defaultValue={routing.horizonCalls} disabled={!canEdit} />
              </Field>
              <Field label="Output tokens per call">
                <Input
                  name="outputTokensPerCall"
                  type="number"
                  defaultValue={routing.outputTokensPerCall}
                  disabled={!canEdit}
                />
              </Field>
              <Field label="Switch threshold (USD)" hint="How much cheaper a switch must be, over the horizon.">
                <Input
                  name="switchThresholdUsd"
                  type="number"
                  step="0.01"
                  defaultValue={routing.switchThresholdUsd}
                  disabled={!canEdit}
                />
              </Field>
              <Field label="Health cooldown (ms)" hint="How long an option stays avoided after it refused.">
                <Input
                  name="healthCooldownMs"
                  type="number"
                  defaultValue={routing.healthCooldownMs}
                  disabled={!canEdit}
                />
              </Field>
            </div>
          </details>
          {canEdit && (
            <div className="sm:col-span-2 flex gap-2">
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

/**
 * A tier's row spans the list's grid and takes its columns from it. Below `sm`
 * that grid is one column, so the fields stack.
 */
const TIER_ROW =
  'col-span-full grid grid-cols-subgrid items-end gap-y-3 rounded-control border border-border px-3 py-3'

/** Buttons are shorter than inputs; this centres them on the input, not the label. */
const TIER_ACTIONS = 'flex h-9 items-center gap-1'

/** A tier's models field, as the ids it names. */
function modelList(models: string): string[] {
  return models
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean)
}

function tierBody(name: string, models: string) {
  return { tierId: name.trim(), options: modelList(models).map((model) => ({ model })) }
}

/**
 * What a tier's models field offers: every model enabled here that serves
 * traffic, each marked with the tier that already lists it -- a model belongs
 * to one tier, and naming it in a second is refused. `own` is the tier being
 * edited, null for a new one. Empty until the catalog loads, as the
 * classifier's choices are.
 */
function tierChoices(
  providers: ProviderRow[],
  vocabulary: Vocabulary | null,
  tiers: TierRow[],
  own: string | null,
): ModelChoice[] {
  if (!vocabulary) return []
  const listedIn = new Map(
    tiers.filter((t) => t.id !== own).flatMap((t) => t.options.map((o) => [o.model, t.tierId] as const)),
  )
  const choices: ModelChoice[] = []
  for (const provider of providers) {
    const type = typeOf(vocabulary, provider.providerType)
    if (!type) continue
    const ready = isReady(provider, type)
    for (const { modelId } of provider.models) {
      if (type.decision_only_models.includes(modelId)) continue
      const ref = `${provider.providerKey}/${modelId}`
      const tier = listedIn.get(ref)
      choices.push({ ref, note: tier && `in ${tier}`, blocked: !ready })
    }
  }
  return choices
}

function TierEditor({
  tier,
  choices,
  canEdit,
  busy,
  onSave,
  onDelete,
}: {
  tier: TierRow
  choices: ModelChoice[]
  canEdit: boolean
  busy: boolean
  onSave: (body: unknown) => void
  onDelete: () => void
}) {
  const saved = tier.options.map((o) => o.model)
  const [name, setName] = useState(tier.tierId)
  const [models, setModels] = useState(saved.join(', '))
  // By the ids named, not the text: spacing, or the separator a pick leaves,
  // changes nothing that would be saved.
  const dirty = name !== tier.tierId || modelList(models).join() !== saved.join()

  return (
    <div className={TIER_ROW}>
      <Field label="Id">
        <Input value={name} onChange={(e) => setName(e.target.value)} disabled={!canEdit} />
      </Field>
      <Field label="Models">
        <ModelInput list value={models} onChange={setModels} choices={choices} disabled={!canEdit} />
      </Field>
      {canEdit && (
        <div className={TIER_ACTIONS}>
          <Button size="sm" disabled={busy || !dirty} onClick={() => onSave(tierBody(name, models))}>
            Save
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onDelete}>
            Remove
          </Button>
        </div>
      )}
    </div>
  )
}

/**
 * Closed, a button; open, a row in the list's columns. It closes only once the
 * tier is created, so a refused one keeps what was typed.
 */
function NewTier({
  choices,
  busy,
  onCreate,
}: {
  choices: ModelChoice[]
  busy: boolean
  onCreate: (body: unknown) => Promise<boolean>
}) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [models, setModels] = useState('')

  if (!open) {
    return (
      <div className="col-span-full">
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          + New tier
        </Button>
      </div>
    )
  }

  const close = () => {
    setOpen(false)
    setName('')
    setModels('')
  }
  return (
    <div className={cn(TIER_ROW, 'border-dashed')}>
      <Field label="Id">
        <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="t4" />
      </Field>
      <Field label="Models">
        <ModelInput
          list
          value={models}
          onChange={setModels}
          choices={choices}
          placeholder="anthropic/claude-opus-5"
        />
      </Field>
      <div className={TIER_ACTIONS}>
        <Button
          size="sm"
          disabled={busy || !name.trim() || modelList(models).length === 0}
          onClick={() =>
            void onCreate(tierBody(name, models)).then((created) => {
              if (created) close()
            })
          }
        >
          Add tier
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={close}>
          Cancel
        </Button>
      </div>
    </div>
  )
}

/** A signal's values, plus the family globs a multi-select cannot express. */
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
        {/* A pattern the value list no longer offers -- a value deleted under a
            glob, say -- stays visible so it can be removed. */}
        {selected
          .filter((name) => !optionsFor(names).includes(name))
          .map((name) => (
            <Chip
              key={name}
              selected
              disabled={disabled}
              onClick={() => onChange(selected.filter((s) => s !== name))}
            >
              {name}
            </Chip>
          ))}
      </div>
    </Field>
  )
}

/**
 * A header signal's patterns, typed: its values are whatever clients send, so
 * there is no list to pick from. Exact names and trailing-`*` globs.
 */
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
    <Field label={label} hint="Header values, comma separated; `acme/*` covers a family.">
      <Input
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
  tierId: string
  matchHarnessPrompt: string[]
  /** Signal name to patterns. An empty list is an unstated dimension. */
  matches: Record<string, string[]>
}

function ruleValue(rule: RuleRow): RuleValue {
  return {
    tierId: rule.tierId,
    matchHarnessPrompt: rule.matchHarnessPrompt,
    matches: Object.fromEntries(rule.matches.map((m) => [m.signalName, m.patterns])),
  }
}

function ruleBody(value: RuleValue) {
  return {
    tierId: value.tierId,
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
  tiers,
  signals,
  vocabulary,
  value,
  onChange,
  disabled,
}: {
  tiers: string[]
  signals: SignalRow[]
  vocabulary: Vocabulary | null
  value: RuleValue
  onChange: (next: RuleValue) => void
  disabled: boolean
}) {
  if (!vocabulary) return <p className="text-sm text-muted-fg">Labels come from the gateway.</p>
  const set = (name: string, next: string[]) =>
    onChange({ ...value, matches: { ...value.matches, [name]: next } })
  return (
    <div className="flex flex-col gap-3">
      <div className="w-40">
        <Field label="Tier">
          <Select
            value={value.tierId}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, tierId: e.target.value })}
          >
            {tiers.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </Select>
        </Field>
      </div>
      {signals.map((signal) =>
        signal.method === 'llm' ? (
          <MatchPicker
            key={signal.id}
            label={signal.name}
            // The organization's values, then the platform's reserved answer:
            // a rule may route a turn that came back short of data.
            names={[...signal.values.map((v) => v.value), vocabulary.reserved_signal_value]}
            selected={value.matches[signal.name] ?? []}
            disabled={disabled}
            onChange={(next) => set(signal.name, next)}
          />
        ) : (
          <PatternInput
            key={signal.id}
            label={`${signal.name} (header)`}
            selected={value.matches[signal.name] ?? []}
            disabled={disabled}
            onChange={(next) => set(signal.name, next)}
          />
        ),
      )}
      <MatchPicker
        label="Harness prompt"
        names={vocabulary.harness_prompt}
        selected={value.matchHarnessPrompt}
        disabled={disabled}
        onChange={(next) => onChange({ ...value, matchHarnessPrompt: next })}
      />
      {value.matchHarnessPrompt.length > 0 && statesSignal(value) && (
        <Alert>
          A harness turn is never classified and carries no signals, so a rule naming a harness
          prompt beside a signal matches nothing. Split it into two rules.
        </Alert>
      )}
    </div>
  )
}

function RuleEditor({
  rule,
  tiers,
  signals,
  vocabulary,
  canEdit,
  busy,
  onSave,
  onDelete,
}: {
  rule: RuleRow
  tiers: string[]
  signals: SignalRow[]
  vocabulary: Vocabulary | null
  canEdit: boolean
  busy: boolean
  onSave: (body: unknown) => void
  onDelete: () => void
}) {
  const [value, setValue] = useState(ruleValue(rule))
  return (
    <div className="rounded-control border border-border px-3 py-3">
      <RuleFields
        tiers={tiers}
        signals={signals}
        vocabulary={vocabulary}
        value={value}
        onChange={setValue}
        disabled={!canEdit}
      />
      {canEdit && (
        <div className="mt-3 flex gap-1">
          <Button size="sm" disabled={busy} onClick={() => onSave(ruleBody(value))}>
            Save
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onDelete}>
            Remove
          </Button>
        </div>
      )}
    </div>
  )
}

function NewRule({
  tiers,
  signals,
  vocabulary,
  busy,
  onCreate,
}: {
  tiers: string[]
  signals: SignalRow[]
  vocabulary: Vocabulary
  busy: boolean
  onCreate: (body: unknown) => void
}) {
  const blank: RuleValue = { tierId: tiers[0]!, matchHarnessPrompt: [], matches: {} }
  const [value, setValue] = useState(blank)
  // Remounted after a create, so the header inputs' own text resets too.
  const [generation, setGeneration] = useState(0)
  const empty = value.matchHarnessPrompt.length === 0 && !statesSignal(value)
  return (
    <div className="rounded-control border border-dashed border-border px-3 py-3">
      <RuleFields
        key={generation}
        tiers={tiers}
        signals={signals}
        vocabulary={vocabulary}
        value={value}
        onChange={setValue}
        disabled={false}
      />
      <div className="mt-3">
        <Button
          size="sm"
          disabled={busy || empty}
          onClick={() => {
            onCreate(ruleBody(value))
            setValue(blank)
            setGeneration((g) => g + 1)
          }}
        >
          Add rule
        </Button>
        {empty && (
          <span className="ml-3 text-xs text-muted-fg">
            A rule matching on nothing would shadow every rule after it.
          </span>
        )}
      </div>
    </div>
  )
}

// ---- signals -------------------------------------------------------------

/**
 * Values as text, one per line, `value | description`. A value may contain a
 * colon (`coding:plan`) and never a pipe in practice, which is why the pipe.
 */
function valuesText(signal: Pick<SignalRow, 'values'>): string {
  return signal.values
    .map((v) => (v.description ? `${v.value} | ${v.description}` : v.value))
    .join('\n')
}

function parseValues(text: string): Array<{ value: string; description: string }> {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const bar = line.indexOf('|')
      return bar < 0
        ? { value: line, description: '' }
        : { value: line.slice(0, bar).trim(), description: line.slice(bar + 1).trim() }
    })
}

interface SignalValue {
  name: string
  method: 'llm' | 'header'
  description: string
  values: string
}

function SignalFields({
  value,
  onChange,
  disabled,
}: {
  value: SignalValue
  onChange: (next: SignalValue) => void
  disabled: boolean
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-[12rem_8rem_1fr]">
      <Field label="Name">
        <Input
          value={value.name}
          disabled={disabled}
          placeholder="repo"
          onChange={(e) => onChange({ ...value, name: e.target.value })}
        />
      </Field>
      <Field label="Method">
        <Select
          value={value.method}
          disabled={disabled}
          onChange={(e) => onChange({ ...value, method: e.target.value as SignalValue['method'] })}
        >
          <option value="llm">llm</option>
          <option value="header">header</option>
        </Select>
      </Field>
      {value.method === 'llm' && (
        <>
          {/* Full width and sized to its text: this is where the signal's own
              instructions live -- task_type's phases and satellites run to a
              dozen lines -- not a one-line caption. */}
          <div className="sm:col-span-3">
            <Field
              label="Description"
              hint="What this signal is and how to tell its values apart: where one task ends, how to break a tie. The classifier reads it in this signal's block."
            >
              <Textarea
                rows={Math.min(16, Math.max(2, value.description.split('\n').length))}
                value={value.description}
                disabled={disabled}
                onChange={(e) => onChange({ ...value, description: e.target.value })}
              />
            </Field>
          </div>
          <div className="sm:col-span-3">
            <Field
              label="Values"
              hint="One per line: `value` or `value | description`. The values are what the classifier may answer; each description is the definition it reads for that value."
            >
              <Textarea
                rows={Math.min(12, Math.max(3, value.values.split('\n').length))}
                value={value.values}
                disabled={disabled}
                onChange={(e) => onChange({ ...value, values: e.target.value })}
              />
            </Field>
          </div>
        </>
      )}
    </div>
  )
}

/**
 * The description and values exist for the classifier, which only ever sees
 * llm signals -- so a header signal sends neither, rather than keeping text
 * nobody can see from before its method changed.
 */
function signalBody(value: SignalValue) {
  const llm = value.method === 'llm'
  return {
    name: value.name.trim(),
    method: value.method,
    description: llm ? value.description : '',
    values: llm ? parseValues(value.values) : [],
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
  const initial: SignalValue = {
    name: signal.name,
    method: signal.method,
    description: signal.description,
    values: valuesText(signal),
  }
  const [value, setValue] = useState(initial)
  const dirty = JSON.stringify(value) !== JSON.stringify(initial)
  return (
    <div className="rounded-control border border-border px-3 py-3">
      <SignalFields value={value} onChange={setValue} disabled={!canEdit} />
      {canEdit && (
        <div className="mt-3 flex gap-1">
          <Button size="sm" disabled={busy || !dirty} onClick={() => onSave(signalBody(value))}>
            Save
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onDelete}>
            Remove
          </Button>
        </div>
      )}
    </div>
  )
}

/** The new-signal form. The Signals header owns the button that opens it. */
function NewSignal({
  busy,
  onCreate,
  onClose,
}: {
  busy: boolean
  onCreate: (body: unknown) => Promise<boolean>
  onClose: () => void
}) {
  const [value, setValue] = useState<SignalValue>({ name: '', method: 'header', description: '', values: '' })
  const close = onClose
  return (
    <div className="rounded-control border border-dashed border-border px-3 py-3">
      <SignalFields value={value} onChange={setValue} disabled={false} />
      <div className="mt-3 flex gap-1">
        <Button
          size="sm"
          disabled={busy || !value.name.trim()}
          onClick={() =>
            void onCreate(signalBody(value)).then((created) => {
              if (created) close()
            })
          }
        >
          Add signal
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={close}>
          Cancel
        </Button>
      </div>
    </div>
  )
}

// ---- the classifier ------------------------------------------------------

type ClassifierPromptBody = { systemPrompt: string | null; userTemplate: string | null }

type ClassifierKind = RoutingRow['classifierKind']

/** The `provider/model` ids each classifier kind can name. */
type ClassifierChoices = Record<ClassifierKind, string[]>

/**
 * From the providers enabled here: a decision classifier names a model with a
 * decision API, an LLM classifier any model that serves traffic. Empty until
 * the catalog loads, when nothing can be said about either.
 */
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

/**
 * The classifier's model and timeout, and its two templates. The model and
 * timeout are columns of the routing row, saved through `/api/routing` as
 * Settings is; the templates have their own route. One Save sends whichever
 * changed.
 *
 * The templates are plain text. A prompt is prose, so this is a `Textarea`
 * rather than an editor dependency. What is saved is null wherever the text
 * equals the default, so "modified" always means the organization's text
 * differs from what the gateway ships -- and an organization that edited in
 * March can still see it in November.
 */
function Classifier({
  routing,
  defaults,
  choices,
  reach,
  canEdit,
  busy,
  onSave,
  onDone,
}: {
  routing: RoutingRow
  /** The gateway's templates: null until the vocabulary loads, or if it cannot. */
  defaults: Vocabulary['classifier_defaults'] | null
  /** What each kind can name, from the providers enabled here. */
  choices: ClassifierChoices
  reach: Reach
  canEdit: boolean
  busy: boolean
  onSave: (changes: { settings?: unknown; prompt?: ClassifierPromptBody }) => void
  onDone: () => void
}) {
  const { classifierSystemPrompt: systemPrompt, classifierUserTemplate: userTemplate } = routing
  const [kind, setKind] = useState<ClassifierKind>(routing.classifierKind)
  const [model, setModel] = useState(routing.classifierModel ?? '')
  const [timeoutMs, setTimeoutMs] = useState(String(routing.classifierTimeoutMs))
  // Blank is the gateway's own number.
  const [every, setEvery] = useState(routing.classifierRecheckEvery?.toString() ?? '')
  const [atMost, setAtMost] = useState(routing.classifierRecheckMax?.toString() ?? '')
  const orDefault = (text: string) => (text.trim() ? Number(text) : null)
  // A saved model no longer enabled anywhere stays in the field as typed, and
  // the list says nothing enabled matches it.
  const offered: ModelChoice[] = choices[kind].map((ref) => ({
    ref,
    blocked: reach ? !reach(splitModel(ref).provider) : undefined,
  }))
  const [system, setSystem] = useState(systemPrompt ?? defaults?.system_prompt ?? '')
  const [user, setUser] = useState(userTemplate ?? defaults?.user_template ?? '')

  const settingsDirty =
    kind !== routing.classifierKind ||
    model.trim() !== (routing.classifierModel ?? '') ||
    timeoutMs !== String(routing.classifierTimeoutMs) ||
    orDefault(every) !== routing.classifierRecheckEvery ||
    orDefault(atMost) !== routing.classifierRecheckMax
  const orNull = (text: string, fallback: string) => (text === fallback ? null : text)
  const prompt: ClassifierPromptBody | null = defaults && {
    systemPrompt: orNull(system, defaults.system_prompt),
    userTemplate: orNull(user, defaults.user_template),
  }
  const promptDirty =
    prompt !== null && (prompt.systemPrompt !== systemPrompt || prompt.userTemplate !== userTemplate)

  return (
    <Card className="border-primary/40 ring-3 ring-primary/10">
      <CardHeader className="flex-row items-center gap-3">
        <CardTitle className="flex-1">Classifier</CardTitle>
        <EditToggle open onClick={onDone} />
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-3">
          <Field
            label="Kind"
            hint={
              kind === 'decision'
                ? 'A model that picks among the labels and answers with probabilities. Cheaper and faster than an LLM.'
                : 'Any model a provider serves, asked for the labels as structured output.'
            }
          >
            <Select
              value={kind}
              disabled={!canEdit}
              onChange={(e) => {
                const next = e.target.value as ClassifierKind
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
                  ? 'No decision model is enabled. Add an OpenAI provider with gpt-6-luna, or a TypeSafe provider with Jev, on Providers.'
                  : 'No model is enabled. Add a provider on Providers.'
                : 'Left empty, no classifier is published and turns go unlabelled.'
            }
          >
            <ModelInput value={model} onChange={setModel} choices={offered} disabled={!canEdit} placeholder="None" />
          </Field>
          <Field label="Timeout (ms)">
            <Input
              type="number"
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(e.target.value)}
              disabled={!canEdit}
            />
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field
            label="Re-run every Nth continuation"
            hint="When a signal a rule reads comes back not-enough-data (an ask that points at a PR or a ticket), the turn is classified again on its continuations, with what the agent has read, and decided again once it resolves. Blank is the default."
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
          <Field label="At most (times)" hint="Blank is the default.">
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
          <>
            <p className="text-[13px] text-muted-fg">
              {kind === 'decision' ? (
                <>
                  A decision model is asked once per llm signal, and this prompt is that question's
                  instructions: <span className="font-mono">{'{{signals}}'}</span> renders only that
                  signal's description, and its values and their descriptions become the choices.
                </>
              ) : (
                <>
                  <span className="font-mono">{'{{signals}}'}</span> renders every llm signal: its
                  description, its values and their descriptions.
                </>
              )}{' '}
              <span className="font-mono">{'{{conversation}}'}</span> is the turns, exactly once.
              Write here only what holds for every signal; a signal's own instructions belong to it,
              under Signals.
            </p>
            {[
              {
                label: 'System prompt',
                text: system,
                set: setSystem,
                fallback: defaults.system_prompt,
                modified: systemPrompt !== null,
                rows: 16,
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
                hint={field.modified ? 'Modified from default.' : undefined}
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
                      Revert to default
                    </Button>
                  </div>
                )}
              </Field>
            ))}
          </>
        )}
        {canEdit && (
          <div>
            <Button
              disabled={busy || !(settingsDirty || promptDirty)}
              onClick={() =>
                onSave({
                  settings: settingsDirty
                    ? fullRouting(routing, {
                        classifierKind: kind,
                        classifierModel: model.trim() || null,
                        classifierTimeoutMs: Number(timeoutMs),
                        classifierRecheckEvery: orDefault(every),
                        classifierRecheckMax: orDefault(atMost),
                      })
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
