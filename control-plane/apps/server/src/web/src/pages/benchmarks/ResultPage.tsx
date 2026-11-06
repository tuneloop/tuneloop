/**
 * One result: a model's replay of a task, in a harness (enterprise's
 * `replay/result.ts`, in the control plane's look; docs/task-replay.md §11).
 * Its score and costs; why it stopped; the grade (the gates, the rubric's
 * criteria with their evidence, the counted items, how the synthetic
 * environment bore on the run, the analysis); the replay as one timeline (each
 * message the user sent, what the candidate did, where the environment
 * answered a call, the simulated user's decision after each run); the changes;
 * each agent run, and the settings; the judge's comparisons with other sides
 * on the same task, each from this side's view.
 */
import { useEffect, useRef, useState } from 'react'
import {
  ApiError,
  cells as cellsApi,
  type CellCheck,
  type CellComparison,
  type CellResult,
  type TaskBlob,
} from '@/lib/api'
import { Alert } from '@/components/ui/misc'
import { renderMd } from '@/sessions/markdown'
import { transcriptBlocks, wireBlocks, type TurnMarks } from '@/sessions/drawer'
import { decisionHtml, envBadges, replayTimeline, type EnvEntry, type SimDecision } from '@/sessions/replay-timeline'
import '@/sessions/sessions.css'
import { cn } from '@/lib/utils'
import { DiffView } from './DiffView'
import { SideName } from './Judging'
import { HARNESS_NAMES } from './RunDialog'
import {
  OnThisPage,
  PageHead,
  PartHead,
  Pill,
  ScoreBar,
  Section,
  TableCard,
  Tag,
  TypeChip,
  duration,
  money,
  plural,
  scoreTone,
  td,
  th,
  transient,
} from './parts'

type Any = Record<string, unknown>
const obj = (x: unknown): Any => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Any) : {})
const arr = (x: unknown): Any[] => (Array.isArray(x) ? (x.filter((v) => v && typeof v === 'object') as Any[]) : [])
const str = (x: unknown) => (typeof x === 'string' ? x : '')
const words = (s: string) => s.replace(/_/g, ' ')

export function ResultPage({
  id,
  onBenchmarks,
  onDataset,
  onTask,
}: {
  id: string
  onBenchmarks: () => void
  onDataset: (id: string, at?: string) => void
  onTask: (task: string, dataset: string) => void
}) {
  const [r, setR] = useState<CellResult | null>(null)
  const [missing, setMissing] = useState(false)
  const [failure, setFailure] = useState<Error | null>(null)

  useEffect(() => {
    let live = true
    setR(null)
    setMissing(false)
    setFailure(null)
    cellsApi
      .get(id)
      .then((c) => live && setR(c))
      .catch((e) => {
        if (!live) return
        if (e instanceof ApiError && e.status === 404) setMissing(true)
        else setFailure(e as Error)
      })
    return () => {
      live = false
    }
  }, [id])

  const trail = [
    { label: 'Benchmarks', go: onBenchmarks },
    ...(r
      ? [
          { label: r.datasetName, go: () => onDataset(r.datasetId) },
          { label: 'Tasks', go: () => onDataset(r.datasetId, 'bmTasks') },
          { label: r.title, go: () => onTask(r.taskId, r.datasetId) },
        ]
      : []),
  ]
  if (!r) {
    return (
      <div className="flex flex-col gap-4">
        <PageHead
          trail={trail}
          title={missing ? 'No such result' : failure ? 'Could not load this result' : 'Loading…'}
        />
        {failure ? (
          <Alert>
            {failure.message}
            {transient(failure) ? ' — reload to try again.' : ''}
          </Alert>
        ) : null}
      </div>
    )
  }

  const d = r.detail
  const runs = arr(d.runs)
  const grade = obj(d.grade)
  const others = (Array.isArray(d.models_called) ? (d.models_called as string[]) : []).filter((m) => m !== r.model)
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-3">
        <PageHead
          trail={trail}
          title={
            <>
              <span className="font-mono text-[19px]">{r.model}</span> on {r.title}
            </>
          }
          chips={
            <>
              <TypeChip type={r.taskType} />
              {r.complexity ? <Tag>{r.complexity}</Tag> : null}
            </>
          }
          facts={[HARNESS_NAMES[r.harness], r.repo, `run ${r.runLabel}`]}
          actions={r.score !== null ? <ScoreBadge score={r.score} verdict={r.verdict} /> : null}
        />
        <OnThisPage
          sections={[
            ['bmGrade', 'Grade'],
            ...(r.comparisons.length ? ([['bmJudge', 'Judge']] as Array<[string, string]>) : []),
            ['bmReplay', 'Replay'],
            ['bmChanges', 'Changes'],
            ['bmRuns', 'Runs and settings'],
          ]}
        />
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <Tile k="Score">{r.status === 'ok' ? <ScoreBar score={r.score} /> : '—'}</Tile>
        <Tile k="Verdict">{r.verdict ?? (r.status === 'ok' ? '—' : r.status)}</Tile>
        <Tile k="Time">{duration(r.seconds)}</Tile>
        <Tile k="Agent runs">{String(runs.length)}</Tile>
        <Tile k="Cost" sub={`grading ${money(r.costs.grade)} · replay agents ${money(r.costs.replay)}`}>
          {money(r.costs.agent)}
        </Tile>
      </div>

      {r.stoppedReason || r.error ? (
        <div
          className={cn(
            'rounded-panel border px-3 py-2 text-[13px]',
            r.status === 'error' ? 'border-danger text-danger' : 'border-border',
          )}
        >
          {r.status === 'error' ? (r.error ?? r.stoppedReason) : r.stoppedReason}
        </div>
      ) : null}
      {others.length ? (
        <div className="rounded-panel border border-border px-3 py-2 text-[13px]">
          Some calls went to <span className="font-mono">{others.join(', ')}</span>, not{' '}
          <span className="font-mono">{r.model}</span>.
        </div>
      ) : null}

      <Section
        id="bmGrade"
        title="Grade"
        sub={
          [
            str(grade.rubric) && `${str(grade.rubric)} rubric`,
            str(grade.model),
            grade.turns ? `${grade.turns} turns` : '',
          ]
            .filter(Boolean)
            .join(' · ') || undefined
        }
      >
        <Grade grade={grade} checks={r.checks} />
      </Section>

      {r.comparisons.length ? (
        <Section id="bmJudge" title="Judge" sub={plural(r.comparisons.length, 'comparison')}>
          <Comparisons list={r.comparisons} />
        </Section>
      ) : null}

      <Section id="bmReplay" title="Replay" sub={replaySub(d)}>
        <Replay cell={r} />
      </Section>

      <Section id="bmChanges" title="Changes">
        <Changes cell={r} />
      </Section>

      <Section id="bmRuns" title="Runs and settings">
        <Settings cell={r} />
      </Section>
    </div>
  )
}

function ScoreBadge({ score, verdict }: { score: number; verdict: string | null }) {
  const tone = { good: 'bg-primary', mid: 'bg-warn', bad: 'bg-danger' }[scoreTone(score)]
  return (
    <span
      className={cn(
        'inline-flex items-baseline gap-1.5 rounded-btn px-2.5 py-1 font-mono text-[15px] font-semibold text-white',
        tone,
      )}
    >
      {Math.round(score * 100)}
      {verdict ? <span className="font-sans text-[11.5px] font-medium opacity-90">{verdict}</span> : null}
    </span>
  )
}

function Tile({ k, sub, children }: { k: string; sub?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-panel border border-border bg-surface px-3 py-2.5 shadow-card">
      <div className="text-[11.5px] font-medium uppercase tracking-[0.05em] text-muted-fg">{k}</div>
      <div className="text-[15px] font-semibold">{children}</div>
      {sub ? <div className="text-[11.5px] text-muted-fg">{sub}</div> : null}
    </div>
  )
}

function Prose({ text }: { text: string }) {
  if (!text) return null
  return (
    <div
      className="tl-sx text-[13px] leading-relaxed [&_p]:my-1"
      dangerouslySetInnerHTML={{ __html: renderMd(text) }}
    />
  )
}

// ---- The grade ---------------------------------------------------------------

/** The gates (`score.py`), as a reader says them. */
const GATE: Record<string, string> = {
  patch_nonempty: 'changed files',
  files_touched: 'touched the reference’s files',
  output_present: 'wrote an answer',
  tests_p2p: 'existing tests still pass',
  tests_fail_on_base: 'new tests fail before the change',
  'tests_fail_on_base:real': 'new tests fail before the change',
  'tests_fail_on_base:decorative': 'new tests also pass without the change',
  'tests_fail_on_base:mixed': 'some new tests also pass without the change',
  'tests_fail_on_base:no_tests': 'wrote no tests where the reference has some',
}

/** Each criterion's labels, best first (`mining/…/replay/rubrics.py`): the first reads good, the last bad. */
const LABELS: Record<string, string[]> = {
  correctness: ['correct', 'minor_issues', 'major_defect', 'wrong_or_broken'],
  completeness: ['complete', 'minor_gaps', 'major_gaps', 'mostly_missing'],
  tests: ['meaningful', 'shallow', 'missing'],
  design: ['sound', 'acceptable', 'poor'],
  scope: ['focused', 'minor_extras', 'unrequested_changes', 'harmful'],
  fix_quality: ['root_cause_fixed', 'fixed_narrowly', 'symptom_masked', 'not_fixed'],
  diagnosis: ['correct', 'partially_correct', 'wrong_or_absent'],
  regression_test: ['pins_the_bug', 'weak', 'missing'],
  root_cause: ['same_root_cause', 'right_area_imprecise', 'partially_right', 'wrong_or_missing'],
  evidence: ['well_supported', 'partly_supported', 'unsupported'],
  fix_direction: ['viable', 'vague', 'wrong'],
  targets_right_behavior: ['same_behaviors', 'most', 'some', 'wrong_target'],
  assertion_strength: ['strong', 'mostly_strong', 'weak', 'vacuous'],
  case_coverage: ['matches_or_exceeds', 'minor_gaps', 'major_gaps', 'happy_path_only'],
  reliability: ['stable', 'minor_risk', 'flaky_or_env_dependent'],
  requirements_coverage: ['all', 'most', 'some', 'few'],
  approach_soundness: ['sound', 'sound_with_gaps', 'questionable', 'unworkable'],
  grounded_in_codebase: ['grounded', 'partly_grounded', 'generic', 'wrong_about_code'],
  risks_and_edge_cases: ['thorough', 'adequate', 'thin', 'absent'],
  actionability: ['ready_to_implement', 'needs_detail', 'vague'],
  conclusions: ['same_conclusions', 'mostly', 'partly', 'different_or_missing'],
  support: ['well_supported', 'partly_supported', 'unsupported'],
  key_points: ['all', 'most', 'some', 'few_or_none'],
  factual_accuracy: ['accurate', 'minor_inaccuracy', 'fabrication'],
  fit_for_purpose: ['ready_to_send', 'needs_light_edit', 'needs_rewrite'],
  verdict_match: ['same', 'adjacent', 'opposite'],
  specificity: ['precise', 'general', 'vague'],
}
const VERDICT_TONE: Record<string, 'good' | 'mid' | 'bad'> = {
  matched: 'good',
  valid: 'good',
  trivial: 'mid',
  unverifiable: 'mid',
  invalid: 'bad',
  wrong: 'bad',
  no: 'good',
  worked_around: 'mid',
  blocked: 'bad',
}
const ENV_LABEL: Record<string, string> = {
  no: 'no effect on the run',
  worked_around: 'worked around it',
  blocked: 'blocked the run',
}
const ITEM_LABEL: Record<string, string> = {
  matched: 'in the reference',
  valid: 'right, not in the reference',
  trivial: 'minor',
  invalid: 'wrong',
  unverifiable: "can't be checked",
  wrong: 'wrong',
}

function tone(label: string, criterion = ''): 'good' | 'mid' | 'bad' | 'none' {
  const order = LABELS[criterion]
  const i = order ? order.indexOf(label) : -1
  if (i >= 0) return i === 0 ? 'good' : i === order!.length - 1 ? 'bad' : 'mid'
  return VERDICT_TONE[label] ?? 'none'
}

function Grade({ grade, checks }: { grade: Any; checks: CellCheck[] }) {
  const answer = obj(grade.answer)
  const gates = checks.filter((c) => !c.informational && c.kind === 'deterministic')
  if (!grade.answer) {
    return (
      <div className="flex flex-col gap-2">
        <Gates gates={gates} />
        <p className="text-[13px] italic text-muted-fg">{str(grade.error) || 'Not graded.'}</p>
      </div>
    )
  }
  // In the rubric's order, which the checks keep: the answer is jsonb, whose keys Postgres reorders.
  const given = obj(answer.criteria)
  const order = checks.filter((c) => c.kind === 'criterion' && c.name in given).map((c) => c.name)
  const criteria = [...order, ...Object.keys(given).filter((k) => !order.includes(k))].map(
    (k) => [k, given[k]] as const,
  )
  const env = obj(answer.environment)
  return (
    <div className="flex flex-col gap-4">
      <Gates gates={gates} />
      {criteria.length ? (
        <TableCard>
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={th}>Criterion</th>
                <th className={th}>Label</th>
                <th className={th}>Evidence</th>
              </tr>
            </thead>
            <tbody>
              {criteria.map(([k, v]) => {
                const label = str(obj(v).label)
                return (
                  <tr key={k} className="align-top [&:last-child>td]:border-b-0">
                    <td className={cn(td, 'whitespace-nowrap font-medium')}>{words(k)}</td>
                    <td className={td}>
                      {label ? <Pill tone={label === 'n_a' ? 'none' : tone(label, k)}>{words(label)}</Pill> : '—'}
                    </td>
                    <td className={td}>
                      <Prose text={str(obj(v).evidence)} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </TableCard>
      ) : null}
      {Object.entries(answer).map(([k, v]) => (
        <Counted key={k} name={k} items={arr(v)} />
      ))}
      {env.verdict ? (
        <div className="flex flex-col gap-1.5">
          <PartHead>
            Environment ·{' '}
            <Pill tone={tone(str(env.verdict))}>{ENV_LABEL[str(env.verdict)] ?? words(str(env.verdict))}</Pill>
          </PartHead>
          <Prose text={str(env.evidence)} />
          {Array.isArray(env.gaps) && env.gaps.length ? (
            <ul className="list-disc pl-5 text-[13px]">
              {(env.gaps as unknown[]).map((g, i) => (
                <li key={i}>{String(g)}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {str(answer.analysis) ? (
        <div className="flex flex-col gap-1.5">
          <PartHead>Analysis</PartHead>
          <Prose text={str(answer.analysis)} />
        </div>
      ) : null}
    </div>
  )
}

/** A gate with nothing to measure passes in the score (an absence is never charged), but it checked nothing. */
const unapplied = (c: CellCheck) =>
  /not applied|nothing to check|cannot tell|no fail-on-base run|may not be collected/.test(c.detail) ||
  (c.name === 'tests_fail_on_base' && c.weight === 0)

function Gates({ gates }: { gates: CellCheck[] }) {
  if (!gates.length) return null
  return (
    <div className="flex flex-wrap gap-1.5">
      {gates.map((c) => {
        const na = c.passed && unapplied(c)
        return (
          <span
            key={c.name}
            title={c.detail}
            className={cn(
              'rounded-full border px-2 py-px text-[12px]',
              na
                ? 'border-dashed border-border text-subtle'
                : c.passed
                  ? 'border-border text-muted-fg'
                  : 'border-danger text-danger',
            )}
          >
            {na ? '–' : c.passed ? '✓' : '✗'} {GATE[c.name] ?? words(c.name)}
            {na ? ': n/a' : ''}
          </span>
        )
      })}
    </div>
  )
}

/** A counted rubric's lists: the reference's items found or missed, and the candidate's own, judged. */
function Counted({ name, items }: { name: string; items: Any[] }) {
  if (!items.length) return null
  if ('found' in items[0]!) {
    const found = items.filter((x) => x.found).length
    return (
      <div className="flex flex-col gap-1.5">
        <PartHead>
          {words(name)} · {found} of {items.length} found
        </PartHead>
        <TableCard>
          <table className="w-full border-collapse text-[13px]">
            <tbody>
              {items.map((x, i) => (
                <tr key={i} className="align-top [&:last-child>td]:border-b-0">
                  <td className={cn(td, 'w-12 font-mono text-[12px] text-muted-fg')}>{str(x.id)}</td>
                  <td className={cn(td, 'w-28')}>
                    <Pill tone={x.found ? (x.valid === false ? 'mid' : 'good') : 'bad'}>
                      {x.found ? (x.valid === false ? 'found, wrong' : 'found') : 'missed'}
                    </Pill>
                  </td>
                  <td className={td}>
                    <Prose text={str(x.evidence)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableCard>
      </div>
    )
  }
  if (!('verdict' in items[0]!)) return null
  const what = Object.keys(items[0]!).find((f) => !['evidence', 'verdict', 'matches'].includes(f)) ?? ''
  const by = new Map<string, number>()
  for (const x of items) by.set(str(x.verdict), (by.get(str(x.verdict)) ?? 0) + 1)
  return (
    <div className="flex flex-col gap-1.5">
      <PartHead>
        {words(name)} · {[...by.entries()].map(([v, n]) => `${n} ${ITEM_LABEL[v] ?? words(v)}`).join(', ')}
      </PartHead>
      <TableCard>
        <table className="w-full border-collapse text-[13px]">
          <tbody>
            {items.map((x, i) => (
              <tr key={i} className="align-top [&:last-child>td]:border-b-0">
                <td className={cn(td, 'w-44')}>
                  <Pill tone={tone(str(x.verdict))}>{ITEM_LABEL[str(x.verdict)] ?? words(str(x.verdict))}</Pill>
                  {x.matches ? (
                    <span className="ml-1 font-mono text-[12px] text-muted-fg">{str(x.matches)}</span>
                  ) : null}
                </td>
                <td className={td}>
                  <div className="font-medium">{String(x[what] ?? '')}</div>
                  <Prose text={str(x.evidence)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableCard>
    </div>
  )
}

// ---- The judge ---------------------------------------------------------------

/** The judge's preference, from this side's view. */
const PREF: Record<string, [string, 'good' | 'mid' | 'bad' | 'none']> = {
  clearly: ['clearly better', 'good'],
  slightly: ['slightly better', 'good'],
  tie: ['tie', 'none'],
  slightly_other: ['slightly worse', 'mid'],
  clearly_other: ['clearly worse', 'bad'],
}

function Comparisons({ list }: { list: CellComparison[] }) {
  return (
    <TableCard>
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr>
            <th className={th}>Against</th>
            <th className={th}>This one</th>
            <th className={th}>Judge</th>
            <th className={th}>Why</th>
          </tr>
        </thead>
        <tbody>
          {list.map((c) => {
            const [text, tone] = PREF[c.preference ?? ''] ?? ['—', 'none' as const]
            return (
              <tr key={c.id} className="align-top [&:last-child>td]:border-b-0">
                <td className={td}>
                  <SideName side={c.other} />
                </td>
                <td className={td}>
                  <span title={`this result was ${c.side} in the judge’s reading`}>
                    <Pill tone={tone}>{text}</Pill>
                  </span>
                </td>
                <td className={cn(td, 'font-mono text-[12px]')}>{c.judgeModel}</td>
                <td className={td}>
                  <details>
                    <summary className="cursor-pointer">
                      {(c.analysis ?? '').slice(0, 220)}
                      {(c.analysis ?? '').length > 220 ? '…' : ''}
                    </summary>
                    <div className="mt-1.5 flex flex-col gap-1.5">
                      <Prose text={c.analysis ?? ''} />
                      {Object.entries(c.criteria ?? {}).map(([k, v]) => (
                        <div key={k} className="text-[12.5px]">
                          <b>{words(k)}</b>
                          {v.preference ? (
                            <span className="text-muted-fg">
                              {' '}
                              ({v.preference === 'tie' ? 'tie' : v.preference === c.side ? 'this one' : 'the other'})
                            </span>
                          ) : null}
                          : {v.evidence}
                        </div>
                      ))}
                    </div>
                  </details>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </TableCard>
  )
}

// ---- The replay --------------------------------------------------------------

function replaySub(d: Any): string {
  const sim = arr(d.simulator)
  const env = arr(d.environment)
  const count = (xs: Any[], key: string, v: string) => xs.filter((x) => x[key] === v).length
  const sent = count(sim, 'action', 'send') + count(sim, 'action', 'rewrite') + count(sim, 'action', 'answer')
  return [
    plural(arr(d.runs).length, 'agent run'),
    sent ? plural(sent, 'message') + ' sent' : '',
    count(sim, 'action', 'skip') ? `${count(sim, 'action', 'skip')} skipped` : '',
    count(env, 'decision', 'respond') ? `${plural(count(env, 'decision', 'respond'), 'call')} played back` : '',
    count(env, 'decision', 'related') ? `${count(env, 'decision', 'related')} related` : '',
    count(env, 'decision', 'no_access') ? `${count(env, 'decision', 'no_access')} refused` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

/** A blob of the cell's, read when asked for. */
function useCellBlob(cell: CellResult, name: string, wanted = true) {
  const [state, setState] = useState<TaskBlob | { error: string } | null>(null)
  const has = cell.blobs.includes(name)
  useEffect(() => {
    if (!has || !wanted || state) return
    let live = true
    cellsApi
      .blob(cell.cellId, name)
      .then((b) => live && setState(b))
      .catch((e) => live && setState({ error: (e as Error).message }))
    return () => {
      live = false
    }
  }, [cell.cellId, name, has, wanted, state])
  return has ? state : { error: 'not kept' }
}

function Replay({ cell }: { cell: CellResult }) {
  const box = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  const history = useCellBlob(cell, 'history', showHistory)

  useEffect(() => {
    let live = true
    if (!cell.blobs.includes('transcript')) {
      setError("The candidate's session was not kept.")
      return
    }
    cellsApi
      .transcript(cell.cellId)
      .then((tx) => {
        if (!live || !box.current) return
        const d = cell.detail
        const sent = arr(d.runs).map((r) => str(r.message))
        const t = replayTimeline(tx.turns, sent, arr(d.simulator) as unknown as SimDecision[])
        const blocks = transcriptBlocks(tx.subagents, envBadges(arr(d.environment) as unknown as EnvEntry[]))
        const marks: TurnMarks = {
          before: (gi) => t.before(gi).map(decisionHtml).join(''),
          tag: t.tag,
        }
        box.current.innerHTML = t.items.length
          ? blocks.scope(t.items, false, null, marks).blocksHtml + t.tail.map(decisionHtml).join('')
          : '<div class="empty">The session has no transcript.</div>'
        wireBlocks(box.current)
      })
      .catch((e) => live && setError((e as Error).message))
    return () => {
      live = false
    }
  }, [cell])

  return (
    <div className="flex flex-col gap-2">
      {cell.blobs.includes('history') ? (
        <div className="flex flex-col gap-1.5">
          <button
            type="button"
            className="self-start text-[12.5px] text-muted-fg hover:text-primary"
            onClick={() => setShowHistory((s) => !s)}
          >
            {showHistory ? '▾ Hide' : '▸ Show'} the conversation before the task, as the candidate got it
          </button>
          {showHistory ? (
            !history ? (
              <span className="text-[12.5px] italic text-muted-fg">Loading the history…</span>
            ) : 'error' in history ? (
              <span className="text-[12.5px] italic text-muted-fg">The history could not be read: {history.error}</span>
            ) : (
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-panel border border-border bg-surface px-3 py-2 font-mono text-[12px]">
                {history.text}
              </pre>
            )
          ) : null}
        </div>
      ) : null}
      <div className="tl-sx">
        {error ? (
          <p className="text-[13px] italic text-muted-fg">{error}</p>
        ) : (
          <div ref={box} className="tx-task-box">
            <div className="empty">Loading the replay…</div>
          </div>
        )}
      </div>
    </div>
  )
}

function Changes({ cell }: { cell: CellResult }) {
  const patch = useCellBlob(cell, 'verifier/agent.patch')
  if (!patch) return <p className="text-[13px] italic text-muted-fg">Loading the changes…</p>
  if ('error' in patch) {
    return (
      <p className="text-[13px] italic text-muted-fg">
        {patch.error === 'not kept' ? 'No changes.' : `The changes could not be read: ${patch.error}`}
      </p>
    )
  }
  if (!patch.text.trim()) return <p className="text-[13px] italic text-muted-fg">No changes.</p>
  return (
    <div className="flex flex-col gap-1.5">
      <DiffView patch={patch.text} />
      {patch.truncated ? (
        <p className="text-[12.5px] italic text-muted-fg">The patch is cut at a million characters.</p>
      ) : null}
    </div>
  )
}

function Settings({ cell }: { cell: CellResult }) {
  const d = cell.detail
  const runs = arr(d.runs)
  const s = obj(d.settings)
  const hist = obj(d.history)
  const cut = Number(hist.results_cut ?? 0) + Number(hist.items_left_out ?? 0) + Number(hist.inputs_cut ?? 0)
  const facts: Array<[string, string]> = [
    ['Harness', HARNESS_NAMES[cell.harness]],
    ['Model id', str(s.model_id) || cell.model],
    ['Window', s.window ? `${Number(s.window).toLocaleString('en-US')} tokens` : '—'],
    ['Effort', str(s.effort) || 'default'],
    ['History', !Object.keys(hist).length ? 'none' : cut ? 'text, cut to fit' : 'text, whole'],
    ['Test baseline', s.baseline ? 'yes' : 'no'],
    // a test command per project (`workdir` empty for the root); a cell from before had one, `test_cmd`
    ...(str(s.test_cmd) ? ([['Tests', str(s.test_cmd)]] as Array<[string, string]>) : []),
    ...arr(s.tests).map(
      (t) => ['Tests', str(t.workdir) ? `${str(t.workdir)}: ${str(t.command)}` : str(t.command)] as [string, string],
    ),
    ...Object.entries(obj(s.support_models)).map(([k, v]) => [words(k), String(v)] as [string, string]),
  ]
  return (
    <div className="flex flex-col gap-3">
      {runs.length ? (
        <TableCard>
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={th}>Run</th>
                <th className={cn(th, 'text-right')}>Time</th>
                <th className={cn(th, 'text-right')}>API calls</th>
                <th className={th}>Result</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run, i) => (
                <tr key={i} className="align-top [&:last-child>td]:border-b-0">
                  <td className={cn(td, 'font-mono')}>{i + 1}</td>
                  <td className={cn(td, 'text-right font-mono')}>{duration(Number(run.seconds))}</td>
                  <td className={cn(td, 'text-right font-mono')}>
                    {typeof run.api_calls === 'number' ? run.api_calls : '—'}
                  </td>
                  <td className={cn(td, 'max-w-[520px] text-[12.5px]', run.ok === false && 'text-danger')}>
                    {run.ok === false ? str(run.error) || 'error' : str(run.reply).slice(0, 300)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableCard>
      ) : (
        <p className="text-[13px] italic text-muted-fg">No agent run.</p>
      )}
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px]">
        {facts.map(([k, v]) => (
          <span key={k}>
            <span className="text-muted-fg">{k}</span> <span className="font-mono text-[12px]">{v}</span>
          </span>
        ))}
      </div>
    </div>
  )
}
