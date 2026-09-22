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
import { config, type RuleRow, type SignalRow, type TierRow, type Vocabulary } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Select, Textarea } from '@/components/ui/input'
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
          <CardTitle>Signals</CardTitle>
          <CardDescription>
            What a rule can match on. An <strong>llm</strong> signal is one field the classifier
            answers, from the values listed; a <strong>header</strong> signal is read from{' '}
            <span className="font-mono">x-tuneloop-&lt;name&gt;</span> on the request (
            <span className="font-mono">_</span> sent as <span className="font-mono">-</span>). A
            header value is whatever the client says, so a rule on one is not a security boundary.
          </CardDescription>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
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
          {canEdit && (
            <NewSignal busy={busy} onCreate={(body) => void run(() => config.createSignal(body))} />
          )}
        </CardBody>
      </Card>

      {routing.classifierModel && vocabulary && (
        <ClassifierPrompt
          systemPrompt={routing.classifierSystemPrompt}
          userTemplate={routing.classifierUserTemplate}
          defaults={vocabulary.classifier_defaults}
          canEdit={canEdit}
          busy={busy}
          onSave={(body) => void run(() => config.updateClassifierPrompt(body))}
        />
      )}

      <Card>
        <CardHeader>
          <CardTitle>Rules</CardTitle>
          <CardDescription>
            The <strong>narrowest matching rule wins</strong>. Two rules that overlap without one
            being narrower are refused at publish, naming the dimensions they overlap on.
          </CardDescription>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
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
          {canEdit && vocabulary && tierNames.length > 0 && (
            <NewRule
              tiers={tierNames}
              signals={draft.rows.signals}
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
    <div className="flex flex-wrap items-end gap-3 rounded-control border border-border px-3 py-3">
      <Badge>#{index + 1}</Badge>
      <div className="w-32">
        <Field label="Id">
          <Input value={name} onChange={(e) => setName(e.target.value)} disabled={!canEdit} />
        </Field>
      </div>
      <div className="min-w-48 flex-1">
        <Field label="Models" hint="provider/model ids, in fallback order, comma separated.">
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
    <div className="flex flex-wrap items-end gap-3 rounded-control border border-dashed border-border px-3 py-3">
      <div className="w-32">
        <Field label="New tier id">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="t4" />
        </Field>
      </div>
      <div className="min-w-48 flex-1">
        <Field label="Models">
          <Input value={models} onChange={(e) => setModels(e.target.value)} placeholder="anthropic/claude-opus-5" />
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
    <Field label={label} hint="Unstated means this dimension does not narrow the rule.">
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
            names={signal.values.map((v) => v.value)}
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
      <Field label="Name" hint="The key in a rule and on the row.">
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
      <Field label="Description" hint="What this means, as the classifier is told it.">
        <Textarea
          rows={2}
          value={value.description}
          disabled={disabled}
          onChange={(e) => onChange({ ...value, description: e.target.value })}
        />
      </Field>
      {value.method === 'llm' && (
        <div className="sm:col-span-3">
          <Field
            label="Values"
            hint="One per line: `value` or `value | description`. These are the classifier schema's enum."
          >
            <Textarea
              rows={Math.min(12, Math.max(3, value.values.split('\n').length))}
              value={value.values}
              disabled={disabled}
              onChange={(e) => onChange({ ...value, values: e.target.value })}
            />
          </Field>
        </div>
      )}
    </div>
  )
}

function signalBody(value: SignalValue) {
  return {
    name: value.name.trim(),
    method: value.method,
    description: value.description,
    values: value.method === 'llm' ? parseValues(value.values) : [],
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

function NewSignal({ busy, onCreate }: { busy: boolean; onCreate: (body: unknown) => void }) {
  const blank: SignalValue = { name: '', method: 'header', description: '', values: '' }
  const [value, setValue] = useState(blank)
  return (
    <div className="rounded-control border border-dashed border-border px-3 py-3">
      <SignalFields value={value} onChange={setValue} disabled={false} />
      <div className="mt-3">
        <Button
          size="sm"
          disabled={busy || !value.name.trim()}
          onClick={() => {
            onCreate(signalBody(value))
            setValue(blank)
          }}
        >
          Add signal
        </Button>
      </div>
    </div>
  )
}

// ---- the classifier prompt ---------------------------------------------

/**
 * The two templates, as plain text. A prompt is prose, so this is a
 * `Textarea` rather than an editor dependency.
 *
 * What is saved is null wherever the text equals the default, so "modified"
 * always means the organization's text differs from what the gateway ships --
 * and an organization that edited in March can still see it in November.
 */
function ClassifierPrompt({
  systemPrompt,
  userTemplate,
  defaults,
  canEdit,
  busy,
  onSave,
}: {
  systemPrompt: string | null
  userTemplate: string | null
  defaults: Vocabulary['classifier_defaults']
  canEdit: boolean
  busy: boolean
  onSave: (body: { systemPrompt: string | null; userTemplate: string | null }) => void
}) {
  const [system, setSystem] = useState(systemPrompt ?? defaults.system_prompt)
  const [user, setUser] = useState(userTemplate ?? defaults.user_template)
  const orNull = (text: string, fallback: string) => (text === fallback ? null : text)
  const body = {
    systemPrompt: orNull(system, defaults.system_prompt),
    userTemplate: orNull(user, defaults.user_template),
  }
  const dirty = body.systemPrompt !== systemPrompt || body.userTemplate !== userTemplate
  return (
    <Card>
      <CardHeader>
        <CardTitle>Classifier prompt</CardTitle>
        <CardDescription>
          <span className="font-mono">{'{{signals}}'}</span> renders each llm signal's description
          and values; <span className="font-mono">{'{{conversation}}'}</span> is the turns, exactly
          once. The tool schema is generated from the signals, not from this text. Editing the
          prompt gives up agreement with the offline processor for this organization's labels,
          and every labelled row records which prompt produced it.
        </CardDescription>
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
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
            hint={field.modified ? 'Modified from default.' : 'The gateway default.'}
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
        {canEdit && (
          <div>
            <Button size="sm" disabled={busy || !dirty} onClick={() => onSave(body)}>
              Save prompt
            </Button>
          </div>
        )}
      </CardBody>
    </Card>
  )
}
