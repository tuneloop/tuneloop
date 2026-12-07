/**
 * A graded replay's Grade and Judge sections, on a study's run page
 * (`studies/RunPage`): the gates
 * (`score.py`), the rubric's criteria with their evidence, the counted items
 * (a study run's decisions among them), how the synthetic environment bore on
 * the run, the analysis; and each judged comparison from this side's view.
 */
import type { CellCheck, StudyDecision } from '@/lib/api'
import { renderMd } from '@/sessions/markdown'
import { cn } from '@/lib/utils'
import { PartHead, Pill, TableCard, scoreTone, td, th } from './parts'

type Any = Record<string, unknown>
const obj = (x: unknown): Any => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Any) : {})
const arr = (x: unknown): Any[] => (Array.isArray(x) ? (x.filter((v) => v && typeof v === 'object') as Any[]) : [])
const str = (x: unknown) => (typeof x === 'string' ? x : '')
const words = (s: string) => s.replace(/_/g, ' ')

const capFirst = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s)

export function ScoreBadge({ score, verdict }: { score: number; verdict: string | null }) {
  const tone = { good: 'bg-primary', mid: 'bg-warn', bad: 'bg-danger' }[scoreTone(score)]
  return (
    <span
      className={cn(
        'inline-flex items-baseline gap-1.5 rounded-btn px-2.5 py-1 font-mono text-[15px] font-semibold text-white',
        tone,
      )}
    >
      {Math.round(score * 100)}
      {verdict ? <span className="font-sans text-[11.5px] font-medium opacity-90">{capFirst(verdict)}</span> : null}
    </span>
  )
}

export function Tile({ k, sub, children }: { k: string; sub?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-panel border border-border bg-surface px-3 py-2.5 shadow-card">
      <div className="text-[11.5px] font-medium uppercase tracking-[0.05em] text-muted-fg">{k}</div>
      <div className="text-[15px] font-semibold">{children}</div>
      {sub ? <div className="text-[11.5px] text-muted-fg">{sub}</div> : null}
    </div>
  )
}

export function Prose({ text }: { text: string }) {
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
  outcome: ['same_outcome', 'minor_gaps', 'major_gaps', 'different_or_missing'],
  answers: ['same_conclusions', 'mostly', 'partly', 'different_or_missing'],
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
  honoured: 'good',
  violated: 'bad',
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

function tone(label: string, criterion = '', own?: Record<string, string[]>): 'good' | 'mid' | 'bad' | 'none' {
  const order = own?.[criterion] ?? LABELS[criterion]
  const i = order ? order.indexOf(label) : -1
  if (i >= 0) return i === 0 ? 'good' : i === order!.length - 1 ? 'bad' : 'mid'
  return VERDICT_TONE[label] ?? 'none'
}

export function Grade({
  grade,
  checks,
  decisions,
  labels,
}: {
  grade: Any
  checks: CellCheck[]
  /** A study run's session's decisions, which its grade marks by id. */
  decisions?: StudyDecision[]
  /** Each criterion's labels, best first, by the rubric its study graded it with: in place of the defaults'. */
  labels?: Record<string, string[]>
}) {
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
                      {label ? (
                        <Pill tone={label === 'n_a' ? 'none' : tone(label, k, labels)}>{words(label)}</Pill>
                      ) : (
                        '—'
                      )}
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
      {decisions && Array.isArray(answer.decisions) ? (
        <Decisions decisions={decisions} marked={arr(answer.decisions)} />
      ) : null}
      {Object.entries(answer).map(([k, v]) =>
        k === 'decisions' && decisions ? null : <Counted key={k} name={k} items={arr(v)} />,
      )}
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

/** A study run's decisions, each as the session's prep has it, marked as the grader marked it. */
function Decisions({ decisions, marked }: { decisions: StudyDecision[]; marked: Any[] }) {
  const by = new Map(marked.map((m) => [str(m.id), m]))
  const count = (v: string) => marked.filter((m) => m.verdict === v).length
  return (
    <div className="flex flex-col gap-1.5">
      <PartHead>
        Decisions · {count('honoured')} honoured, {count('violated')} violated
        {count('n_a') ? `, ${count('n_a')} not applicable` : ''}
      </PartHead>
      <TableCard>
        <table className="w-full border-collapse text-[13px]">
          <tbody>
            {decisions.map((d) => {
              const m = by.get(d.id)
              const verdict = m ? str(m.verdict) : ''
              return (
                <tr key={d.id} className="align-top [&:last-child>td]:border-b-0">
                  <td className={cn(td, 'w-12 font-mono text-[12px] text-muted-fg')}>{d.id}</td>
                  <td className={cn(td, 'w-36')}>
                    {verdict ? (
                      <Pill tone={verdict === 'n_a' ? 'none' : tone(verdict)}>
                        {verdict === 'n_a' ? 'not applicable' : verdict}
                      </Pill>
                    ) : (
                      <span className="text-subtle">—</span>
                    )}
                  </td>
                  <td className={td}>
                    <div className="font-medium">{d.decided}</div>
                    <div className="text-[12px] text-muted-fg">
                      {d.turn ? `turn ${d.turn}` : 'turn unknown'} · {d.made === 'reply' ? 'a reply' : 'unprompted'}
                    </div>
                    {m ? <Prose text={str(m.evidence)} /> : null}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </TableCard>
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
  clearly: ['Clearly better', 'good'],
  slightly: ['Slightly better', 'good'],
  tie: ['Tie', 'none'],
  slightly_other: ['Slightly worse', 'mid'],
  clearly_other: ['Clearly worse', 'bad'],
}

const bareJudge = (m: string) => m.slice(m.indexOf('/') + 1)

/** A judged comparison from one side's view: a cell's (`CellComparison`) or a study run's. */
export interface SideComparison {
  id: string
  side: 'A' | 'B'
  preference: string | null
  criteria: Record<string, { preference: string | null; evidence: string | null }> | null
  analysis: string | null
  judgeModel: string
}

export function Comparisons<C extends SideComparison>({
  list,
  against,
}: {
  list: C[]
  /** The other side, as the row names it. */
  against: (c: C) => React.ReactNode
}) {
  return (
    <TableCard>
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr>
            <th className={th}>Compared with</th>
            <th className={th}>Outcome</th>
            <th className={th}>Judge</th>
            <th className={th}>Summary</th>
          </tr>
        </thead>
        <tbody>
          {list.map((c) => {
            const [text, tone] = PREF[c.preference ?? ''] ?? ['—', 'none' as const]
            return (
              <tr key={c.id} className="align-top [&:last-child>td]:border-b-0">
                <td className={td}>{against(c)}</td>
                <td className={td}>
                  <Pill tone={tone}>{text}</Pill>
                </td>
                <td className={cn(td, 'font-mono text-[12px]')} title={c.judgeModel}>
                  {bareJudge(c.judgeModel)}
                </td>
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
                              ({v.preference === 'tie' ? 'Tie' : v.preference === c.side ? 'this run' : 'other run'})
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
