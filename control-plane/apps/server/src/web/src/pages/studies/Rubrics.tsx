/**
 * A study's grading and judging (docs/studies.md, "Grading"): `RubricsEditor`, New study's Grading section, where
 * each rubric's criteria start as the mining service's defaults and are edited before the study starts; and
 * `RubricsView`, the study page's Grading tab, the same fixed once it has.
 *
 * The rules every grader and judge is told, and the environment question, are shown and never edited. A cap or a
 * label follows its criterion's renames, and goes with it when it is removed.
 */
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input, Select, Textarea } from '@/components/ui/input'
import { Badge, Label } from '@/components/ui/misc'
import {
  MAX_LABELS,
  RUBRIC_NAMES,
  RUBRIC_TITLES,
  type GradeCriterion,
  type GradeRubric,
  type JudgeCriterion,
  type RubricEdits,
  type RubricName,
  type StudyRubrics,
} from '@/lib/study-rubrics'

const LABEL_HINT = 'Scored by position: the best label scores 1, the worst 0, the rest evenly between.'
const DECISIONS_HINT = 'the share of the developer’s decisions the run respects'
const JUDGE_HINT =
  'The judge picks a side for each criterion, then an overall winner. Only the overall winner counts toward the ratings.'

const box = 'flex flex-col gap-3 rounded-control border border-border px-3 py-3'
const sub = 'text-[12px] text-muted-fg'
const heading = 'text-[13px] font-semibold'

/** A number typed as text, so "0." and "" can be typed through; NaN while it is no number. */
function NumberInput({
  value,
  onChange,
  id,
  disabled,
}: {
  value: number
  onChange: (n: number) => void
  id?: string
  disabled?: boolean
}) {
  const [text, setText] = useState(fmt(value))
  const [seen, setSeen] = useState(value)
  // A value set from outside (a criterion removed above this one, a reset) replaces what was typed.
  if (!Object.is(seen, value)) {
    setSeen(value)
    if (!Object.is(parse(text), value)) setText(fmt(value))
  }
  return (
    <Input
      id={id}
      inputMode="decimal"
      className="w-[80px] font-mono"
      disabled={disabled}
      value={text}
      onChange={(e) => {
        setText(e.target.value)
        onChange(parse(e.target.value))
      }}
    />
  )
}

const fmt = (n: number) => (Number.isFinite(n) ? String(n) : '')
const parse = (s: string) => (s.trim() === '' ? Number.NaN : Number(s))

// ---- editing, in New study ----

export function RubricsEditor({
  value,
  defaults,
  onChange,
}: {
  value: RubricEdits
  /** Where the rules shown come from: the defaults' alone, whatever is edited. */
  defaults: StudyRubrics
  onChange: (e: RubricEdits) => void
}) {
  const edit = (change: (e: RubricEdits) => void) => {
    const next = structuredClone(value)
    change(next)
    onChange(next)
  }
  return (
    <div className="flex flex-col gap-4">
      {RUBRIC_NAMES.map((name) => (
        <GradeEditor
          key={name}
          name={name}
          rubric={value.grading[name]}
          edit={(change) => edit((e) => change(e.grading[name]))}
        />
      ))}
      <GraderTold grading={defaults.grading} />
      <div className="flex flex-col gap-3">
        <div>
          <div className={heading}>Comparing two runs</div>
          <p className={sub}>{JUDGE_HINT}</p>
        </div>
        {RUBRIC_NAMES.map((name) => (
          <JudgeEditor
            key={name}
            name={name}
            criteria={value.judging[name]}
            edit={(change) => edit((e) => change(e.judging[name]))}
          />
        ))}
        <Told title="What the judge is always told">
          <Prose text={defaults.judging.rules} />
        </Told>
      </div>
    </div>
  )
}

function GradeEditor({
  name,
  rubric,
  edit,
}: {
  name: RubricName
  rubric: GradeRubric
  edit: (change: (r: GradeRubric) => void) => void
}) {
  const id = `rubric-${name}`
  const cap = rubric.cap
  const capped = cap ? rubric.criteria.find((c) => c.name === cap.criterion) : undefined
  return (
    <div className={box}>
      <div>
        <div className={heading}>{RUBRIC_TITLES[name]}</div>
        <p className={sub}>{LABEL_HINT}</p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-[13px] font-medium">The developer&rsquo;s decisions</span>
        <Label htmlFor={`${id}-decisions`}>Weight</Label>
        <NumberInput
          id={`${id}-decisions`}
          value={rubric.decisions.weight}
          onChange={(w) => edit((r) => void (r.decisions.weight = w))}
        />
        <span className={sub}>{DECISIONS_HINT}</span>
      </div>
      {rubric.criteria.map((c, i) => (
        <CriterionEditor
          key={i}
          id={`${id}-${i}`}
          criterion={c}
          edit={(change) =>
            edit((r) => {
              const was = r.criteria[i]!
              const before = { name: was.name, labels: was.labels.map((l) => l.label) }
              change(was)
              follow(r, before, was)
            })
          }
          remove={() =>
            edit((r) => {
              const [gone] = r.criteria.splice(i, 1)
              if (r.cap && r.cap.criterion === gone!.name) r.cap = null
            })
          }
        />
      ))}
      <div>
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            edit((r) =>
              r.criteria.push({
                name: '',
                weight: 1,
                question: '',
                na: null,
                items: null,
                labels: [
                  { label: '', meaning: '' },
                  { label: '', meaning: '' },
                ],
              }),
            )
          }
        >
          + Add criterion
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <span>Cap the score at</span>
        <NumberInput
          value={cap?.value ?? 0.3}
          onChange={(v) => edit((r) => void (r.cap ? (r.cap.value = v) : null))}
          disabled={!cap}
        />
        <span>when</span>
        <Select
          className="w-[180px] font-mono text-[12.5px]"
          value={cap?.criterion ?? ''}
          onChange={(e) =>
            edit((r) => {
              const on = r.criteria.find((c) => c.name === e.target.value)
              r.cap = on
                ? { criterion: on.name, label: on.labels.at(-1)?.label ?? '', value: r.cap?.value ?? 0.3 }
                : null
            })
          }
        >
          <option value="">No cap</option>
          {rubric.criteria
            .filter((c) => c.name)
            .map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
        </Select>
        <span>is</span>
        <Select
          className="w-[200px] font-mono text-[12.5px]"
          value={cap?.label ?? ''}
          disabled={!capped}
          onChange={(e) => edit((r) => void (r.cap ? (r.cap.label = e.target.value) : null))}
        >
          {(capped?.labels ?? []).map((l, j) => (
            <option key={j} value={l.label}>
              {l.label}
            </option>
          ))}
        </Select>
      </div>
    </div>
  )
}

/** A cap that named a criterion, or one of its labels, follows its rename. */
function follow(r: GradeRubric, before: { name: string; labels: string[] }, after: GradeCriterion) {
  if (!r.cap || r.cap.criterion !== before.name) return
  r.cap.criterion = after.name
  const at = before.labels.indexOf(r.cap.label)
  if (at >= 0 && after.labels[at] && before.labels.length === after.labels.length) {
    r.cap.label = after.labels[at]!.label
  } else if (!after.labels.some((l) => l.label === r.cap!.label)) {
    r.cap.label = after.labels.at(-1)?.label ?? ''
  }
}

function CriterionEditor({
  id,
  criterion: c,
  edit,
  remove,
}: {
  id: string
  criterion: GradeCriterion
  edit: (change: (c: GradeCriterion) => void) => void
  remove: () => void
}) {
  return (
    <div className="flex flex-col gap-2.5 rounded-control border border-border bg-surface px-3 py-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-[200px] flex-1 flex-col gap-1.5">
          <Label htmlFor={`${id}-name`}>Name</Label>
          <Input
            id={`${id}-name`}
            className="font-mono text-[13px]"
            value={c.name}
            onChange={(e) => edit((c) => void (c.name = e.target.value))}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-weight`}>Weight</Label>
          <NumberInput id={`${id}-weight`} value={c.weight} onChange={(w) => edit((c) => void (c.weight = w))} />
        </div>
        <Button size="sm" variant="danger" onClick={remove}>
          Remove
        </Button>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-question`}>Question</Label>
        <Textarea
          id={`${id}-question`}
          rows={2}
          className="font-sans text-[13px]"
          value={c.question}
          onChange={(e) => edit((c) => void (c.question = e.target.value))}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label>Labels, best first</Label>
        {c.labels.map((l, j) => (
          <div key={j} className="grid grid-cols-[minmax(0,180px)_minmax(0,1fr)_auto] items-center gap-2">
            <Input
              aria-label="name"
              className="font-mono text-[12.5px]"
              value={l.label}
              onChange={(e) => edit((c) => void (c.labels[j]!.label = e.target.value))}
            />
            <Input
              aria-label="meaning"
              className="text-[13px]"
              value={l.meaning}
              onChange={(e) => edit((c) => void (c.labels[j]!.meaning = e.target.value))}
            />
            <Button size="sm" variant="ghost" onClick={() => edit((c) => void c.labels.splice(j, 1))}>
              Remove
            </Button>
          </div>
        ))}
        {c.labels.length < MAX_LABELS ? (
          <div>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => edit((c) => void c.labels.push({ label: '', meaning: '' }))}
            >
              + Add label
            </Button>
          </div>
        ) : null}
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-na`}>Can be skipped when</Label>
          <Input
            id={`${id}-na`}
            className="text-[13px]"
            value={c.na ?? ''}
            onChange={(e) => edit((c) => void (c.na = e.target.value))}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-items`}>List in the evidence</Label>
          <Input
            id={`${id}-items`}
            className="text-[13px]"
            value={c.items ?? ''}
            onChange={(e) => edit((c) => void (c.items = e.target.value))}
          />
        </div>
      </div>
    </div>
  )
}

function JudgeEditor({
  name,
  criteria,
  edit,
}: {
  name: RubricName
  criteria: JudgeCriterion[]
  edit: (change: (c: JudgeCriterion[]) => void) => void
}) {
  const id = `judge-${name}`
  return (
    <div className={box}>
      <div className={heading}>{RUBRIC_TITLES[name]}</div>
      {criteria.map((c, i) => (
        <div key={i} className="flex flex-col gap-2.5 rounded-control border border-border bg-surface px-3 py-3">
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex min-w-[200px] flex-1 flex-col gap-1.5">
              <Label htmlFor={`${id}-${i}-name`}>Name</Label>
              <Input
                id={`${id}-${i}-name`}
                className="font-mono text-[13px]"
                value={c.name}
                onChange={(e) => edit((cs) => void (cs[i]!.name = e.target.value))}
              />
            </div>
            <Button size="sm" variant="danger" onClick={() => edit((cs) => void cs.splice(i, 1))}>
              Remove
            </Button>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-${i}-question`}>Question</Label>
            <Textarea
              id={`${id}-${i}-question`}
              rows={2}
              className="font-sans text-[13px]"
              value={c.question}
              onChange={(e) => edit((cs) => void (cs[i]!.question = e.target.value))}
            />
          </div>
        </div>
      ))}
      <div>
        <Button size="sm" variant="outline" onClick={() => edit((cs) => void cs.push({ name: '', question: '' }))}>
          + Add criterion
        </Button>
      </div>
    </div>
  )
}

// ---- reading, on the study page ----

export function RubricsView({ rubrics }: { rubrics: StudyRubrics }) {
  const marker = (changed: boolean | undefined) =>
    changed ? <Badge tone="warn">Changed for this study</Badge> : <Badge>Default</Badge>
  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline gap-2.5">
          <h3 className="font-heading text-[16px] font-semibold">Grading</h3>
          {marker(rubrics.changed?.grading)}
        </div>
        <p className={sub}>{LABEL_HINT}</p>
        {RUBRIC_NAMES.map((name) => (
          <GradeView key={name} name={name} rubric={rubrics.grading[name]} />
        ))}
        <GraderTold grading={rubrics.grading} />
      </section>
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline gap-2.5">
          <h3 className="font-heading text-[16px] font-semibold">Comparing two runs</h3>
          {marker(rubrics.changed?.judging)}
        </div>
        <p className={sub}>{JUDGE_HINT}</p>
        {RUBRIC_NAMES.map((name) => (
          <div key={name} className={box}>
            <div className={heading}>{RUBRIC_TITLES[name]}</div>
            {rubrics.judging[name].map((c) => (
              <div key={c.name} className="text-[13px]">
                <code className="font-mono font-semibold">{c.name}</code>: {c.question}
              </div>
            ))}
          </div>
        ))}
        <Told title="What the judge is always told">
          <Prose text={rubrics.judging.rules} />
        </Told>
      </section>
    </div>
  )
}

function GradeView({ name, rubric }: { name: RubricName; rubric: GradeRubric }) {
  return (
    <div className={box}>
      <div className={heading}>{RUBRIC_TITLES[name]}</div>
      <div className="text-[13px]">
        <span className="font-medium">The developer&rsquo;s decisions</span>
        <span className="text-muted-fg"> · Weight {rubric.decisions.weight} · </span>
        <span className={sub}>{DECISIONS_HINT}</span>
      </div>
      {rubric.criteria.map((c) => (
        <div key={c.name} className="flex flex-col gap-1.5 rounded-control border border-border bg-surface px-3 py-2.5">
          <div className="text-[13px]">
            <code className="font-mono font-semibold">{c.name}</code>
            <span className="text-muted-fg"> · Weight {c.weight}</span>
          </div>
          <p className="text-[13px]">{c.question}</p>
          <ul className="flex flex-col gap-0.5 text-[13px]">
            {c.labels.map((l) => (
              <li key={l.label}>
                <code className="font-mono text-[12.5px]">{l.label}</code>: {l.meaning}
              </li>
            ))}
          </ul>
          {c.na ? (
            <p className={sub}>
              <span className="font-semibold">Can be skipped when</span> {c.na}
            </p>
          ) : null}
          {c.items ? (
            <p className={sub}>
              <span className="font-semibold">List in the evidence</span> {c.items}
            </p>
          ) : null}
        </div>
      ))}
      <p className="text-[13px]">
        {rubric.cap ? (
          <>
            Cap the score at <span className="font-mono">{rubric.cap.value}</span> when{' '}
            <code className="font-mono">{rubric.cap.criterion}</code> is{' '}
            <code className="font-mono">{rubric.cap.label}</code>
          </>
        ) : (
          'No cap'
        )}
      </p>
    </div>
  )
}

/** The grader's rules and its environment question, never edited. */
function GraderTold({ grading }: { grading: StudyRubrics['grading'] }) {
  return (
    <Told title="What the grader is always told">
      <Prose text={grading.rules} />
      <Prose text={grading.environment.rules} />
      <ul className="flex flex-col gap-0.5 text-[13px]">
        {Object.entries(grading.environment.verdicts).map(([v, m]) => (
          <li key={v}>
            <code className="font-mono text-[12.5px]">{v}</code>: {m}
          </li>
        ))}
      </ul>
    </Told>
  )
}

function Told({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <details className="rounded-control border border-border px-3 py-2.5">
      <summary className="cursor-pointer text-[13px] font-medium">{title}</summary>
      <div className="mt-2.5 flex flex-col gap-2.5">{children}</div>
    </details>
  )
}

function Prose({ text }: { text: string }) {
  return <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-muted-fg">{text}</p>
}
