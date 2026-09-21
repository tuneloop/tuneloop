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
import { useState, type FormEvent } from 'react'
import { config, type RuleRow, type TierRow } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Select } from '@/components/ui/input'
import { Alert, Badge, Field } from '@/components/ui/misc'
import { useConfig, useMutate } from '@/config-state'
import { useSession } from '@/session'
import { ImportYaml } from '@/components/ImportYaml'

export function Routing() {
  const { me } = useSession()
  const { draft, vocabulary, gatewayError } = useConfig()
  const { run, busy, error } = useMutate()
  const canEdit = me?.user.role === 'owner' || me?.user.role === 'admin'

  if (!draft) return <div className="text-sm text-muted-fg">Loading…</div>
  const routing = draft.rows.routing

  if (!routing) {
    return (
      <div className="flex flex-col gap-6">
        {error && <Alert>{error.message}</Alert>}
        {/* A pasted `routing:` block turns routing on too -- it writes the same
            row the button below seeds from the template. */}
        {canEdit && vocabulary && <ImportYaml />}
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

  return (
    <div className="flex flex-col gap-6">
      {gatewayError && <Alert>{gatewayError}</Alert>}
      {error && <Alert>{error.message}</Alert>}

      {canEdit && vocabulary && <ImportYaml />}

      <Alert tone="info">
        {draft.routingSource === 'template' ? (
          <>
            This ladder is the platform's default (template v{draft.templateVersion ?? '?'}), copied
            in unchanged. <strong>The first change you make forks it</strong> — after that this
            organization keeps its own ladder and no longer picks up platform updates.
          </>
        ) : (
          <>
            This ladder is your own. It no longer tracks the platform's template, which is
            deliberate: adopting an update automatically would re-route your traffic without anyone
            asking.
          </>
        )}
      </Alert>

      <Card>
        <CardHeader>
          <CardTitle>Settings</CardTitle>
          <CardDescription>
            <span className="font-mono">{routing.modelId}</span> is the id a client asks for to get a
            routed model.
          </CardDescription>
        </CardHeader>
        <CardBody>
          <form
            className="grid gap-4 sm:grid-cols-2"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault()
              const f = new FormData(event.currentTarget)
              const num = (k: string, d: number) => Number(f.get(k) ?? d)
              void run(() =>
                config.updateRouting({
                  modelId: String(f.get('modelId')),
                  defaultTier: String(f.get('defaultTier')),
                  horizonCalls: num('horizonCalls', 3),
                  outputTokensPerCall: num('outputTokensPerCall', 350),
                  switchThresholdUsd: num('switchThresholdUsd', 0),
                  healthCooldownMs: num('healthCooldownMs', 60000),
                  classifierModel: String(f.get('classifierModel') ?? '').trim() || null,
                  classifierTimeoutMs: num('classifierTimeoutMs', 1200),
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
            <Field
              label="Classifier model"
              hint="Blank publishes no classifier and leaves turns unlabelled."
            >
              <Input
                name="classifierModel"
                defaultValue={routing.classifierModel ?? ''}
                disabled={!canEdit}
                placeholder="claude-haiku-4-5"
              />
            </Field>
            <Field label="Classifier timeout (ms)">
              <Input
                name="classifierTimeoutMs"
                type="number"
                defaultValue={routing.classifierTimeoutMs}
                disabled={!canEdit}
              />
            </Field>
            {canEdit && (
              <div className="sm:col-span-2 flex gap-2">
                <Button type="submit" disabled={busy}>
                  Save
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void run(() => config.disableRouting())}
                >
                  Turn routing off
                </Button>
              </div>
            )}
          </form>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Tiers</CardTitle>
          <CardDescription>
            Ordered cheapest first — <strong>the order is the rank</strong>, and escalation compares
            positions in this list. Options within a tier are a fallback list, in order.
          </CardDescription>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          {draft.rows.tiers.map((tier, index) => (
            <TierEditor
              key={tier.id}
              tier={tier}
              index={index}
              canEdit={canEdit}
              busy={busy}
              onSave={(body) => void run(() => config.updateTier(tier.id, body))}
              onDelete={() => void run(() => config.deleteTier(tier.id))}
            />
          ))}
          {canEdit && (
            <NewTier busy={busy} onCreate={(body) => void run(() => config.createTier(body))} />
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Rules</CardTitle>
          <CardDescription>
            The <strong>narrowest matching rule wins</strong>. Two rules that overlap without one
            being narrower are refused at publish, with the overlap counted.
          </CardDescription>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          {draft.rows.rules.map((rule) => (
            <RuleEditor
              key={rule.id}
              rule={rule}
              tiers={tierNames}
              vocabulary={vocabulary}
              canEdit={canEdit}
              busy={busy}
              onSave={(body) => void run(() => config.updateRule(rule.id, body))}
              onDelete={() => void run(() => config.deleteRule(rule.id))}
            />
          ))}
          {canEdit && vocabulary && tierNames.length > 0 && (
            <NewRule
              tiers={tierNames}
              vocabulary={vocabulary}
              busy={busy}
              onCreate={(body) => void run(() => config.createRule(body))}
            />
          )}
        </CardBody>
      </Card>
    </div>
  )
}

function TierEditor({
  tier,
  index,
  canEdit,
  busy,
  onSave,
  onDelete,
}: {
  tier: TierRow
  index: number
  canEdit: boolean
  busy: boolean
  onSave: (body: unknown) => void
  onDelete: () => void
}) {
  const [name, setName] = useState(tier.tierId)
  const [models, setModels] = useState(tier.options.map((o) => o.model).join(', '))
  const dirty = name !== tier.tierId || models !== tier.options.map((o) => o.model).join(', ')

  return (
    <div className="flex flex-wrap items-end gap-3 rounded-md border border-border px-3 py-3">
      <Badge>#{index + 1}</Badge>
      <div className="w-32">
        <Field label="Id">
          <Input value={name} onChange={(e) => setName(e.target.value)} disabled={!canEdit} />
        </Field>
      </div>
      <div className="min-w-48 flex-1">
        <Field label="Models" hint="In fallback order, comma separated.">
          <Input value={models} onChange={(e) => setModels(e.target.value)} disabled={!canEdit} />
        </Field>
      </div>
      {canEdit && (
        <div className="flex gap-1">
          <Button
            size="sm"
            disabled={busy || !dirty}
            onClick={() =>
              onSave({
                tierId: name.trim(),
                options: models
                  .split(',')
                  .map((m) => m.trim())
                  .filter(Boolean)
                  .map((model) => ({ model })),
              })
            }
          >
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

function NewTier({ busy, onCreate }: { busy: boolean; onCreate: (body: unknown) => void }) {
  const [name, setName] = useState('')
  const [models, setModels] = useState('')
  return (
    <div className="flex flex-wrap items-end gap-3 rounded-md border border-dashed border-border px-3 py-3">
      <div className="w-32">
        <Field label="New tier id">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="t4" />
        </Field>
      </div>
      <div className="min-w-48 flex-1">
        <Field label="Models">
          <Input value={models} onChange={(e) => setModels(e.target.value)} placeholder="claude-opus-5" />
        </Field>
      </div>
      <Button
        size="sm"
        disabled={busy || !name.trim() || !models.trim()}
        onClick={() => {
          onCreate({
            tierId: name.trim(),
            options: models
              .split(',')
              .map((m) => m.trim())
              .filter(Boolean)
              .map((model) => ({ model })),
          })
          setName('')
          setModels('')
        }}
      >
        Add tier
      </Button>
    </div>
  )
}

/** The three dimensions, plus the family globs a multi-select cannot express. */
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
    <Field label={label} hint="Unstated means this dimension does not narrow the rule.">
      <div className="flex flex-wrap gap-1.5">
        {optionsFor(names).map((name) => {
          const on = selected.includes(name)
          return (
            <button
              key={name}
              type="button"
              disabled={disabled}
              onClick={() => onChange(on ? selected.filter((s) => s !== name) : [...selected, name])}
              className={`rounded-full border px-2 py-0.5 text-xs ${
                on ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-fg'
              }`}
            >
              {name}
            </button>
          )
        })}
      </div>
    </Field>
  )
}

function RuleFields({
  tiers,
  vocabulary,
  value,
  onChange,
  disabled,
}: {
  tiers: string[]
  vocabulary: { task_type: string[]; complexity: string[]; harness_prompt: string[] } | null
  value: { tierId: string; matchTaskType: string[]; matchHarnessPrompt: string[]; matchComplexity: string[] }
  onChange: (next: typeof value) => void
  disabled: boolean
}) {
  if (!vocabulary) return <p className="text-sm text-muted-fg">Labels come from the gateway.</p>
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
      <MatchPicker
        label="Task type"
        names={vocabulary.task_type}
        selected={value.matchTaskType}
        disabled={disabled}
        onChange={(next) => onChange({ ...value, matchTaskType: next })}
      />
      <MatchPicker
        label="Complexity"
        names={vocabulary.complexity}
        selected={value.matchComplexity}
        disabled={disabled}
        onChange={(next) => onChange({ ...value, matchComplexity: next })}
      />
      <MatchPicker
        label="Harness prompt"
        names={vocabulary.harness_prompt}
        selected={value.matchHarnessPrompt}
        disabled={disabled}
        onChange={(next) => onChange({ ...value, matchHarnessPrompt: next })}
      />
      {value.matchHarnessPrompt.length > 0 &&
        (value.matchTaskType.length > 0 || value.matchComplexity.length > 0) && (
          <Alert>
            A harness turn is never classified and a classified turn carries no harness prompt, so a
            rule naming both matches nothing. Split it into two rules.
          </Alert>
        )}
    </div>
  )
}

function RuleEditor({
  rule,
  tiers,
  vocabulary,
  canEdit,
  busy,
  onSave,
  onDelete,
}: {
  rule: RuleRow
  tiers: string[]
  vocabulary: { task_type: string[]; complexity: string[]; harness_prompt: string[] } | null
  canEdit: boolean
  busy: boolean
  onSave: (body: unknown) => void
  onDelete: () => void
}) {
  const [value, setValue] = useState({
    tierId: rule.tierId,
    matchTaskType: rule.matchTaskType,
    matchHarnessPrompt: rule.matchHarnessPrompt,
    matchComplexity: rule.matchComplexity,
  })
  return (
    <div className="rounded-md border border-border px-3 py-3">
      <RuleFields
        tiers={tiers}
        vocabulary={vocabulary}
        value={value}
        onChange={setValue}
        disabled={!canEdit}
      />
      {canEdit && (
        <div className="mt-3 flex gap-1">
          <Button size="sm" disabled={busy} onClick={() => onSave(value)}>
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
  vocabulary,
  busy,
  onCreate,
}: {
  tiers: string[]
  vocabulary: { task_type: string[]; complexity: string[]; harness_prompt: string[] }
  busy: boolean
  onCreate: (body: unknown) => void
}) {
  const blank = {
    tierId: tiers[0]!,
    matchTaskType: [] as string[],
    matchHarnessPrompt: [] as string[],
    matchComplexity: [] as string[],
  }
  const [value, setValue] = useState(blank)
  const empty =
    value.matchTaskType.length + value.matchHarnessPrompt.length + value.matchComplexity.length === 0
  return (
    <div className="rounded-md border border-dashed border-border px-3 py-3">
      <RuleFields tiers={tiers} vocabulary={vocabulary} value={value} onChange={setValue} disabled={false} />
      <div className="mt-3">
        <Button
          size="sm"
          disabled={busy || empty}
          onClick={() => {
            onCreate(value)
            setValue(blank)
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
