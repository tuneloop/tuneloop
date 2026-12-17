/**
 * A study's grading and judging (`docs/internal/studies.md`, "Grading"; `docs/internal/benchmarks-ux.md`):
 * - `RubricsView`: the study page's `Grading` tab, explaining how Stage 1
 *   (Per-run rubric score, `0–100 Avg score`) and Stage 2 (Head-to-head pairwise
 *   comparison, feeding the `1000`-anchored `Rating`) work together, with a
 *   top-level session-type switcher (`File-changing sessions | Read-only / Q&A sessions`),
 *   `%` weight shares, `0–100` label point pills, and `0–100` score caps.
 * - `RubricsEditor`: compact collapsible criterion editor inside `NewStudy`
 *   and `Onboarding`, showing live `%` shares and inline weight inputs while
 *   expanding individual criteria on demand.
 */
import { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Select, Textarea } from '@/components/ui/input'
import { Badge, Label } from '@/components/ui/misc'
import { Seg } from '@/components/ui/seg'
import {
  MAX_LABELS,
  MIN_LABELS,
  labelValues,
  type GradeCriterion,
  type GradeRubric,
  type JudgeCriterion,
  type RubricEdits,
  type RubricName,
  type StudyRubrics,
} from '@/lib/study-rubrics'
import { cn } from '@/lib/utils'
import { Pill, Tag, scoreTone } from '../benchmarks/parts'
import {
  criterionHasValidationIssue,
  criterionLabelPoints,
  formatCapPoints,
  humanizeIdentifier,
  isRubricKindCustomized,
  judgeCriterionHasValidationIssue,
  rubricWeightShares,
} from './rubrics-display'

const SESSION_KIND_LABELS: Record<RubricName, string> = {
  session: 'File-changing sessions',
  session_answer: 'Read-only / Q&A sessions',
}

const SESSION_KIND_HINTS: Record<RubricName, string> = {
  session: 'Applied when the original session modified files in a repository.',
  session_answer: 'Applied when the original session investigated or answered without modifying files.',
}

const DECISIONS_DESCRIPTION =
  'Each architectural or product decision extracted from the original session is marked honoured, violated, or N/A, and scored from 0 to 100 by the share of applicable decisions honoured.'

/** A number typed as text, so "0." and "" can be typed through; NaN while it is no number. */
function NumberInput({
  value,
  onChange,
  id,
  disabled,
  className,
}: {
  value: number
  onChange: (n: number) => void
  id?: string
  disabled?: boolean
  className?: string
}) {
  const [text, setText] = useState(fmt(value))
  const [seen, setSeen] = useState(value)
  if (!Object.is(seen, value)) {
    setSeen(value)
    if (!Object.is(parse(text), value)) setText(fmt(value))
  }
  return (
    <Input
      id={id}
      inputMode="decimal"
      className={cn('w-[72px] font-mono', className)}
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

function WeightShareBar({ pct, weight }: { pct: number; weight: number }) {
  return (
    <span className="inline-flex items-center gap-2 text-[12px]">
      <span className="font-mono font-semibold text-fg">{pct}%</span>
      <span className="text-subtle">(wt {Number.isFinite(weight) ? weight : '—'})</span>
      <span className="relative inline-block h-1.5 w-16 overflow-hidden rounded-full bg-muted">
        <span
          className="absolute inset-y-0 left-0 rounded-full bg-primary"
          style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
        />
      </span>
    </span>
  )
}

// ---- editing, in New study & Onboarding ----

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
  const [activeKind, setActiveKind] = useState<RubricName>('session')
  const [openGradeIdx, setOpenGradeIdx] = useState<number | null>(null)
  const [openJudgeIdx, setOpenJudgeIdx] = useState<number | null>(null)

  const switchKind = (next: RubricName) => {
    setActiveKind(next)
    setOpenGradeIdx(null)
    setOpenJudgeIdx(null)
  }

  const edit = (change: (e: RubricEdits) => void) => {
    const next = structuredClone(value)
    change(next)
    onChange(next)
  }

  const kindOptions = (['session', 'session_answer'] as const).map((k) => {
    const customized = isRubricKindCustomized(value, defaults, k)
    return {
      value: k,
      label: customized ? `${SESSION_KIND_LABELS[k]} •` : SESSION_KIND_LABELS[k],
    }
  })

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Seg options={kindOptions} value={activeKind} onChange={switchKind} />
        <span className="text-[12px] text-muted-fg">{SESSION_KIND_HINTS[activeKind]}</span>
      </div>

      <GradeEditor
        key={`grade-${activeKind}`}
        name={activeKind}
        rubric={value.grading[activeKind]}
        openIdx={openGradeIdx}
        setOpenIdx={setOpenGradeIdx}
        edit={(change) => edit((e) => change(e.grading[activeKind]))}
      />

      <GraderTold grading={defaults.grading} />

      <JudgeEditor
        key={`judge-${activeKind}`}
        name={activeKind}
        criteria={value.judging[activeKind]}
        openIdx={openJudgeIdx}
        setOpenIdx={setOpenJudgeIdx}
        edit={(change) => edit((e) => change(e.judging[activeKind]))}
      />

      <Told title="Base judge instructions (read-only)">
        <Prose text={defaults.judging.rules} />
      </Told>
    </div>
  )
}

function GradeEditor({
  name,
  rubric,
  openIdx,
  setOpenIdx,
  edit,
}: {
  name: RubricName
  rubric: GradeRubric
  openIdx: number | null
  setOpenIdx: (idx: number | null) => void
  edit: (change: (r: GradeRubric) => void) => void
}) {
  const id = `rubric-${name}`
  const cap = rubric.cap
  const capped = cap ? rubric.criteria.find((c) => c.name === cap.criterion) : undefined
  const shares = rubricWeightShares(rubric)
  const capPts = cap ? formatCapPoints(cap.value) : null

  return (
    <div className="flex flex-col gap-2.5 rounded-control border border-border bg-muted/15 px-3.5 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="font-heading text-[13.5px] font-semibold text-fg">1. Per-run rubric score (0–100)</div>
        <span className="text-[12px] text-muted-fg">Click any criterion to edit its question or scoring levels</span>
      </div>

      {rubric.criteria.map((c, i) => {
        const hasIssue = criterionHasValidationIssue(c)
        const isOpen = openIdx === i || hasIssue
        return (
          <CriterionEditor
            key={i}
            id={`${id}-${i}`}
            criterion={c}
            pct={shares.criteriaPcts[i] ?? 0}
            open={isOpen}
            hasIssue={hasIssue}
            onToggle={() => setOpenIdx(openIdx === i ? null : i)}
            edit={(change) =>
              edit((r) => {
                const was = r.criteria[i]!
                const before = { name: was.name, labels: was.labels.map((l) => l.label) }
                change(was)
                follow(r, before, was)
              })
            }
            remove={() => {
              if (openIdx === i) setOpenIdx(null)
              edit((r) => {
                const [gone] = r.criteria.splice(i, 1)
                if (r.cap && r.cap.criterion === gone!.name) r.cap = null
              })
            }}
          />
        )
      })}

      {/* Developer decisions weight row */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-border bg-surface px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-1.5 text-[13px]">
            <span className="font-semibold text-fg">Developer decisions</span>
            <code className="font-mono text-[11.5px] text-subtle">decisions</code>
          </div>
          <span className="truncate text-[12px] text-muted-fg">
            Share of extracted developer decisions honoured by the run (0–100)
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-10 text-right font-mono text-[12px] font-semibold text-muted-fg">
            {shares.decisionsPct}%
          </span>
          <Label htmlFor={`${id}-decisions`} className="text-[11.5px]">
            Wt
          </Label>
          <NumberInput
            id={`${id}-decisions`}
            className="h-8 w-[64px] text-[12.5px]"
            value={rubric.decisions.weight}
            onChange={(w) => edit((r) => void (r.decisions.weight = w))}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            const nextIndex = rubric.criteria.length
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
            setOpenIdx(nextIndex)
          }}
        >
          + Add criterion
        </Button>

        <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] text-muted-fg">
          <span>Score cap:</span>
          <Select
            aria-label="Score cap criterion"
            className="h-8 w-[150px] font-mono text-[12px]"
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
            <option value="">No score cap</option>
            {rubric.criteria
              .filter((c) => c.name)
              .map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
          </Select>
          {cap ? (
            <>
              <span>=</span>
              <Select
                aria-label="Score cap label"
                className="h-8 w-[165px] font-mono text-[12px]"
                value={cap.label}
                disabled={!capped}
                onChange={(e) => edit((r) => void (r.cap ? (r.cap.label = e.target.value) : null))}
              >
                {(capped?.labels ?? []).map((l, j) => (
                  <option key={j} value={l.label}>
                    {l.label}
                  </option>
                ))}
              </Select>
              <span>→ max</span>
              <NumberInput
                className="h-8 w-[64px] text-[12.5px]"
                value={cap.value}
                onChange={(v) => edit((r) => void (r.cap ? (r.cap.value = v) : null))}
              />
              {capPts !== null ? <span className="text-[11.5px] text-subtle">({capPts}/100)</span> : null}
            </>
          ) : null}
        </div>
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
  pct,
  open,
  hasIssue,
  onToggle,
  edit,
  remove,
}: {
  id: string
  criterion: GradeCriterion
  pct: number
  open: boolean
  hasIssue: boolean
  onToggle: () => void
  edit: (change: (c: GradeCriterion) => void) => void
  remove: () => void
}) {
  const vals = labelValues(c.labels.length)
  const pts = criterionLabelPoints(c.labels.length)

  return (
    <div
      className={cn(
        'flex flex-col gap-2.5 rounded-control border bg-surface px-3 py-2',
        hasIssue ? 'border-danger/50' : 'border-border',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          {open ? (
            <ChevronDown size={14} className="shrink-0 text-muted-fg" aria-hidden />
          ) : (
            <ChevronRight size={14} className="shrink-0 text-muted-fg" aria-hidden />
          )}
          <span className="shrink-0 text-[13px] font-semibold text-fg">
            {c.name ? humanizeIdentifier(c.name) : 'New criterion'}
          </span>
          {c.name ? <code className="shrink-0 font-mono text-[11.5px] text-subtle">{c.name}</code> : null}
          {!open && c.question ? <span className="truncate text-[12px] text-muted-fg">— {c.question}</span> : null}
        </button>

        <div className="flex shrink-0 items-center gap-2">
          <span className="w-10 text-right font-mono text-[12px] font-semibold text-muted-fg">{pct}%</span>
          <Label htmlFor={`${id}-weight`} className="text-[11.5px]">
            Wt
          </Label>
          <NumberInput
            id={`${id}-weight`}
            className="h-8 w-[64px] text-[12.5px]"
            value={c.weight}
            onChange={(w) => edit((cr) => void (cr.weight = w))}
          />
          <button type="button" onClick={onToggle} className="text-[12px] font-medium text-primary hover:underline">
            {open ? 'Done' : 'Edit'}
          </button>
        </div>
      </div>

      {open ? (
        <div className="flex flex-col gap-2.5 border-t border-border pt-2.5">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex min-w-[200px] flex-1 flex-col gap-1">
              <Label htmlFor={`${id}-name`}>Identifier (lowercase_snake_case)</Label>
              <Input
                id={`${id}-name`}
                placeholder="e.g. code_quality"
                className="h-8 font-mono text-[12.5px]"
                value={c.name}
                onChange={(e) => edit((cr) => void (cr.name = e.target.value))}
              />
            </div>
            <Button type="button" size="sm" variant="danger" onClick={remove}>
              Remove criterion
            </Button>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-question`}>Question asked of the grader</Label>
            <Textarea
              id={`${id}-question`}
              rows={2}
              className="font-sans text-[13px]"
              value={c.question}
              onChange={(e) => edit((cr) => void (cr.question = e.target.value))}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>Scoring levels (best first)</Label>
            {c.labels.map((l, j) => (
              <div key={j} className="grid grid-cols-[44px_minmax(0,155px)_minmax(0,1fr)_auto] items-center gap-2">
                <Pill tone={scoreTone(vals[j] ?? 0)}>
                  <span className="inline-block w-6 text-center font-mono">{pts[j] ?? 0}</span>
                </Pill>
                <Input
                  aria-label="Level identifier"
                  placeholder="level_id"
                  className="h-8 font-mono text-[12px]"
                  value={l.label}
                  onChange={(e) => edit((cr) => void (cr.labels[j]!.label = e.target.value))}
                />
                <Input
                  aria-label="Level meaning"
                  placeholder="When this level applies…"
                  className="h-8 text-[12.5px]"
                  value={l.meaning}
                  onChange={(e) => edit((cr) => void (cr.labels[j]!.meaning = e.target.value))}
                />
                {c.labels.length > MIN_LABELS ? (
                  <button
                    type="button"
                    onClick={() => edit((cr) => void cr.labels.splice(j, 1))}
                    className="px-1 text-[12px] text-muted-fg hover:text-danger"
                  >
                    Remove
                  </button>
                ) : (
                  <span className="w-12" />
                )}
              </div>
            ))}
            {c.labels.length < MAX_LABELS ? (
              <div>
                <button
                  type="button"
                  onClick={() => edit((cr) => void cr.labels.push({ label: '', meaning: '' }))}
                  className="text-[12px] font-medium text-primary hover:underline"
                >
                  + Add scoring level
                </button>
              </div>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${id}-na`}>Skipped (N/A) when (optional)</Label>
              <Input
                id={`${id}-na`}
                placeholder="Always evaluated if blank"
                className="h-8 text-[12.5px]"
                value={c.na ?? ''}
                onChange={(e) => edit((cr) => void (cr.na = e.target.value))}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${id}-items`}>Evidence checklist (optional)</Label>
              <Input
                id={`${id}-items`}
                placeholder="Items listed before choosing a level"
                className="h-8 text-[12.5px]"
                value={c.items ?? ''}
                onChange={(e) => edit((cr) => void (cr.items = e.target.value))}
              />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function JudgeEditor({
  name,
  criteria,
  openIdx,
  setOpenIdx,
  edit,
}: {
  name: RubricName
  criteria: JudgeCriterion[]
  openIdx: number | null
  setOpenIdx: (idx: number | null) => void
  edit: (change: (c: JudgeCriterion[]) => void) => void
}) {
  const id = `judge-${name}`
  return (
    <div className="flex flex-col gap-2.5 rounded-control border border-border bg-muted/15 px-3.5 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="font-heading text-[13.5px] font-semibold text-fg">
          2. Head-to-head pairwise comparison (feeds Rating)
        </div>
        <span className="text-[12px] text-muted-fg">
          Dimensions weighed before the judge picks an overall winner (A, B, or tie)
        </span>
      </div>

      {criteria.map((c, i) => {
        const hasIssue = judgeCriterionHasValidationIssue(c)
        const isOpen = openIdx === i || hasIssue
        return (
          <div
            key={i}
            className={cn(
              'flex flex-col gap-2 rounded-control border bg-surface px-3 py-2',
              hasIssue ? 'border-danger/50' : 'border-border',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setOpenIdx(openIdx === i ? null : i)}
                aria-expanded={isOpen}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                {isOpen ? (
                  <ChevronDown size={14} className="shrink-0 text-muted-fg" aria-hidden />
                ) : (
                  <ChevronRight size={14} className="shrink-0 text-muted-fg" aria-hidden />
                )}
                <span className="shrink-0 text-[13px] font-semibold text-fg">
                  {c.name ? humanizeIdentifier(c.name) : 'New dimension'}
                </span>
                {c.name ? <code className="shrink-0 font-mono text-[11.5px] text-subtle">{c.name}</code> : null}
                {!isOpen && c.question ? (
                  <span className="truncate text-[12px] text-muted-fg">— {c.question}</span>
                ) : null}
              </button>
              <div className="flex shrink-0 items-center gap-2.5 text-[12px]">
                <button
                  type="button"
                  onClick={() => setOpenIdx(openIdx === i ? null : i)}
                  className="font-medium text-primary hover:underline"
                >
                  {isOpen ? 'Done' : 'Edit'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (openIdx === i) setOpenIdx(null)
                    edit((cs) => void cs.splice(i, 1))
                  }}
                  className="text-muted-fg hover:text-danger"
                >
                  Remove
                </button>
              </div>
            </div>

            {isOpen ? (
              <div className="flex flex-col gap-2 border-t border-border pt-2">
                <div className="flex flex-col gap-1">
                  <Label htmlFor={`${id}-${i}-name`}>Identifier (lowercase_snake_case)</Label>
                  <Input
                    id={`${id}-${i}-name`}
                    placeholder="e.g. maintainability"
                    className="h-8 max-w-[260px] font-mono text-[12.5px]"
                    value={c.name}
                    onChange={(e) => edit((cs) => void (cs[i]!.name = e.target.value))}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor={`${id}-${i}-question`}>Comparison question</Label>
                  <Textarea
                    id={`${id}-${i}-question`}
                    rows={2}
                    className="font-sans text-[13px]"
                    value={c.question}
                    onChange={(e) => edit((cs) => void (cs[i]!.question = e.target.value))}
                  />
                </div>
              </div>
            ) : null}
          </div>
        )
      })}

      <div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            const nextIndex = criteria.length
            edit((cs) => void cs.push({ name: '', question: '' }))
            setOpenIdx(nextIndex)
          }}
        >
          + Add comparison dimension
        </Button>
      </div>
    </div>
  )
}

// ---- reading, on StudyPage -> Grading tab ----

export function RubricsView({ rubrics }: { rubrics: StudyRubrics }) {
  const [activeKind, setActiveKind] = useState<RubricName>('session')

  const marker = (changed: boolean | undefined) =>
    changed ? <Badge tone="warn">Customized for this study</Badge> : <Badge>Default</Badge>

  const kindOptions = (['session', 'session_answer'] as const).map((k) => ({
    value: k,
    label: SESSION_KIND_LABELS[k],
  }))

  const activeGrading = rubrics.grading[activeKind]
  const activeJudging = rubrics.judging[activeKind]

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-border bg-surface px-4 py-3 shadow-card">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-[12px] font-semibold uppercase tracking-[0.05em] text-muted-fg">Session type</span>
          <Seg options={kindOptions} value={activeKind} onChange={setActiveKind} />
        </div>
        <span className="text-[12.5px] text-muted-fg">{SESSION_KIND_HINTS[activeKind]}</span>
      </div>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-[16px]">1. Per-run rubric score</CardTitle>
            {marker(rubrics.changed?.grading)}
            <Tag>0–100 Avg score</Tag>
          </div>
          <CardDescription>
            Each finished replay is graded individually against the original session&rsquo;s reference outcome and
            extracted developer decisions. Criterion weights combine into the 0–100 score shown on each run.
          </CardDescription>
        </CardHeader>
        <CardBody className="flex flex-col gap-3 pt-2">
          <GradeView rubric={activeGrading} />
          <GraderTold grading={rubrics.grading} />
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-[16px]">2. Head-to-head pairwise comparison</CardTitle>
            {marker(rubrics.changed?.judging)}
            <Tag>Feeds Rating (1000 baseline)</Tag>
          </div>
          <CardDescription>
            Once replays finish for a session, a judge model compares pairs of runs side by side (Run A vs. Run B)
            across each dimension below, then picks an overall winner (A, B, or tie) that combines with per-run scores
            into the study&rsquo;s Elo Rating.
          </CardDescription>
        </CardHeader>
        <CardBody className="flex flex-col gap-3 pt-2">
          <div className="grid gap-2.5">
            {activeJudging.map((c) => (
              <div
                key={c.name}
                className="flex flex-col gap-1 rounded-control border border-border bg-muted/20 px-3.5 py-2.5"
              >
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-heading text-[14px] font-semibold text-fg">{humanizeIdentifier(c.name)}</span>
                  <code className="font-mono text-[11.5px] text-subtle">{c.name}</code>
                </div>
                <p className="text-[13px] text-muted-fg">{c.question}</p>
              </div>
            ))}
          </div>
          <Told title="Base judge instructions">
            <Prose text={rubrics.judging.rules} />
          </Told>
        </CardBody>
      </Card>
    </div>
  )
}

function GradeView({ rubric }: { rubric: GradeRubric }) {
  const shares = rubricWeightShares(rubric)
  const cap = rubric.cap
  const capPts = cap ? formatCapPoints(cap.value) : null

  return (
    <div className="flex flex-col gap-3">
      {rubric.criteria.map((c, idx) => {
        const vals = labelValues(c.labels.length)
        const pts = criterionLabelPoints(c.labels.length)
        return (
          <div
            key={c.name}
            className="flex flex-col gap-2 rounded-control border border-border bg-muted/15 px-3.5 py-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="font-heading text-[14px] font-semibold text-fg">{humanizeIdentifier(c.name)}</span>
                <code className="font-mono text-[11.5px] text-subtle">{c.name}</code>
              </div>
              <WeightShareBar pct={shares.criteriaPcts[idx] ?? 0} weight={c.weight} />
            </div>

            <p className="text-[13px] text-fg">{c.question}</p>

            <ul className="flex flex-col gap-1.5 pt-0.5">
              {c.labels.map((l, j) => {
                const triggersCap = Boolean(cap && cap.criterion === c.name && cap.label === l.label)
                return (
                  <li key={l.label} className="flex flex-wrap items-baseline gap-2 text-[12.5px]">
                    <Pill tone={scoreTone(vals[j] ?? 0)}>
                      <span className="inline-block w-6 text-center font-mono">{pts[j] ?? 0}</span>
                    </Pill>
                    <span className="font-medium text-fg">{humanizeIdentifier(l.label)}</span>
                    <code className="font-mono text-[11px] text-subtle">{l.label}</code>
                    <span className="text-muted-fg">— {l.meaning}</span>
                    {triggersCap && capPts !== null ? <Badge tone="warn">Caps total at {capPts}</Badge> : null}
                  </li>
                )
              })}
            </ul>

            {c.na || c.items ? (
              <div className="flex flex-col gap-0.5 border-t border-border/70 pt-2 text-[12px]">
                {c.na ? (
                  <div className="text-muted-fg">
                    <span className="font-medium text-fg">Skipped (N/A) when:</span> {c.na}
                  </div>
                ) : null}
                {c.items ? (
                  <div className="text-subtle">
                    <span className="font-medium text-muted-fg">Evidence checklist:</span> {c.items}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )
      })}

      <div className="flex flex-col gap-1.5 rounded-control border border-border bg-muted/15 px-3.5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="font-heading text-[14px] font-semibold text-fg">Developer decisions</span>
            <code className="font-mono text-[11.5px] text-subtle">decisions</code>
          </div>
          <WeightShareBar pct={shares.decisionsPct} weight={rubric.decisions.weight} />
        </div>
        <p className="text-[13px] text-muted-fg">{DECISIONS_DESCRIPTION}</p>
      </div>

      {cap && capPts !== null ? (
        <div className="rounded-control border border-warn/30 bg-tint-warn/35 px-3.5 py-2 text-[12.5px] text-fg">
          <span className="font-semibold">Score cap:</span> Total run score is capped at{' '}
          <span className="font-mono font-semibold">{capPts} / 100</span> when{' '}
          <span className="font-semibold">{humanizeIdentifier(cap.criterion)}</span> is graded{' '}
          <span className="font-semibold">{humanizeIdentifier(cap.label)}</span>.
        </div>
      ) : null}
    </div>
  )
}

/** The grader's rules and its environment question, never edited. */
function GraderTold({ grading }: { grading: StudyRubrics['grading'] }) {
  return (
    <Told title="Base grader instructions & sandbox environment check">
      <Prose text={grading.rules} />
      <div className="border-t border-border pt-2.5">
        <div className="mb-1.5 text-[12px] font-semibold uppercase tracking-[0.05em] text-muted-fg">
          Sandbox environment check (recorded, not scored)
        </div>
        <Prose text={grading.environment.rules} />
        <ul className="mt-2 flex flex-col gap-1 text-[12.5px]">
          {Object.entries(grading.environment.verdicts).map(([v, m]) => (
            <li key={v}>
              <span className="font-medium text-fg">{humanizeIdentifier(v)}</span>{' '}
              <code className="font-mono text-[11.5px] text-subtle">({v})</code>
              <span className="text-muted-fg">: {m}</span>
            </li>
          ))}
        </ul>
      </div>
    </Told>
  )
}

function Told({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <details className="group rounded-control border border-border bg-surface px-3.5 py-2.5">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[13px] font-medium text-muted-fg transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
        {title}
      </summary>
      <div className="mt-2.5 flex flex-col gap-2.5 border-t border-border pt-2.5">{children}</div>
    </details>
  )
}

function Prose({ text }: { text: string }) {
  return <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-muted-fg">{text}</p>
}
