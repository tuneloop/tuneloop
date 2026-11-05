/**
 * One frozen task (enterprise's `replay/taskpage.ts`, in the control plane's
 * look), in enterprise's order: its header, Results (each model's replay of it,
 * opening its result), the
 * session it came from opened at the task, the reference it is graded
 * against, its sandbox, the verifier's verdict, and, ours alone, the line of
 * drafts, verdicts and fixes that made it.
 *
 * A task can be in several datasets; the one it was opened from is only the
 * breadcrumb's. Blobs (a code reference's patch, a recorded call's output)
 * are not readable here yet, so those say so.
 */
import { useEffect, useRef, useState } from 'react'
import {
  ApiError,
  sessions as sessionsApi,
  tasks as tasksApi,
  type CapturedCall,
  type FrozenTask,
  type ProvenanceStep,
  type StartingState,
  type TaskDetail,
  type TaskReference,
  type TaskResult,
} from '@/lib/api'
import { Alert } from '@/components/ui/misc'
import { DiffView } from './DiffView'
import { ResultsTable } from './Results'
import { renderMd } from '@/sessions/markdown'
import { renderTaskSession } from '@/sessions/task-session'
import '@/sessions/sessions.css'
import { cn } from '@/lib/utils'
import {
  OnThisPage,
  PageHead,
  PartHead,
  Pill,
  Section,
  TableCard,
  Tag,
  TypeChip,
  day,
  plural,
  sessionHref,
  td,
  th,
  transient,
} from './parts'

export function TaskPage({
  id,
  dataset,
  onBenchmarks,
  onDataset,
  onResult,
}: {
  id: string
  /** The dataset it was opened from, for the breadcrumb. */
  dataset: string | null
  onBenchmarks: () => void
  /** Open a dataset's page, at one of its sections. */
  onDataset: (id: string, at?: string) => void
  /** Open one of its results. */
  onResult: (r: TaskResult) => void
}) {
  const [detail, setDetail] = useState<TaskDetail | null>(null)
  const [missing, setMissing] = useState(false)
  const [failure, setFailure] = useState<Error | null>(null)

  useEffect(() => {
    let live = true
    setDetail(null)
    setMissing(false)
    setFailure(null)
    tasksApi
      .get(id)
      .then((d) => live && setDetail(d))
      .catch((e) => {
        if (!live) return
        if (e instanceof ApiError && e.status === 404) setMissing(true)
        else setFailure(e as Error)
      })
    return () => {
      live = false
    }
  }, [id])

  const from = detail?.datasets.find((d) => d.id === dataset)
  const trail = [
    { label: 'Benchmarks', go: onBenchmarks },
    ...(from
      ? [
          { label: from.name, go: () => onDataset(from.id) },
          { label: 'Tasks', go: () => onDataset(from.id, 'bmTasks') },
        ]
      : []),
  ]
  if (!detail) {
    return (
      <div className="flex flex-col gap-4">
        <PageHead trail={trail} title={missing ? 'No such task' : failure ? 'Could not load this task' : 'Loading…'} />
        {failure ? (
          <Alert>
            {failure.message}
            {transient(failure) ? ' — reload to try again.' : ''}
          </Alert>
        ) : null}
      </div>
    )
  }

  const { task: t } = detail
  const sub = t.source.agentId !== 'main'
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-3">
        <PageHead
          trail={trail}
          title={t.title}
          chips={
            <>
              <TypeChip type={t.taskType} />
              {t.complexity ? <Tag>{t.complexity}</Tag> : null}
            </>
          }
          facts={[
            t.repo,
            sub ? 'a subagent’s run' : plural(t.source.turns, 'turn'),
            `frozen ${day(t.frozenAt)}`,
            <span className="font-mono text-[12px]">{t.id}</span>,
          ]}
          actions={
            <a
              className="rounded-btn border border-border bg-surface px-3 py-1 text-[13px] hover:border-primary hover:text-primary"
              href={sessionHref(t.source.sessionId)}
              target="_blank"
              rel="noopener"
            >
              Open session ↗
            </a>
          }
        />
        <OnThisPage
          sections={[
            ['bmResults', 'Results'],
            ['bmSession', 'Session'],
            ['bmReference', 'Reference'],
            ['bmSandbox', 'Sandbox'],
            ['bmVerification', 'Verification'],
            ['bmProvenance', 'Provenance'],
          ]}
        />
      </div>
      <Section id="bmResults" title="Results" sub={detail.results.length ? String(detail.results.length) : undefined}>
        <ResultsTable results={detail.results} onOpen={onResult} />
      </Section>
      <SessionSection task={t} />
      <Section id="bmReference" title="Reference" sub={t.reference.kind}>
        <Reference taskId={t.id} reference={t.reference} />
      </Section>
      <Section id="bmSandbox" title="Sandbox">
        <Sandbox task={t} state={detail.startingState} />
      </Section>
      <Section id="bmVerification" title="Verification">
        <Verification task={t} findings={detail.findings} />
      </Section>
      <Section id="bmProvenance" title="Provenance" sub="how mining made it">
        <Provenance task={t} steps={detail.provenance} />
      </Section>
    </div>
  )
}

function SessionSection({ task: t }: { task: FrozenTask }) {
  const box = useRef<HTMLDivElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    sessionsApi
      .get(t.source.sessionId)
      .then((detail) => {
        if (!live || !box.current || !bar.current) return
        renderTaskSession(box.current, bar.current, detail, {
          agentId: t.source.agentId,
          firstRequestId: t.source.firstRequestId,
          lastRequestId: t.source.lastRequestId,
          followUps: t.replay.map((r) => r.request_id),
          given: new Map([
            [t.source.firstRequestId, t.input],
            ...t.replay.map((r) => [r.request_id, r.user] as [string, string]),
          ]),
        })
      })
      .catch((e) => {
        if (!live) return
        setError(
          e instanceof ApiError && e.status === 404
            ? 'The session this task came from is not stored here.'
            : (e as Error).message,
        )
      })
    return () => {
      live = false
    }
  }, [t])

  const later = t.replay.length
  return (
    <Section
      id="bmSession"
      title="Session"
      sub={later ? `first message and ${plural(later, 'follow-up')}` : 'first message'}
    >
      <div className="tl-sx">
        <div ref={bar} className="tx-jumps" />
        {error ? (
          <p className="text-[13px] italic text-muted-fg">{error}</p>
        ) : (
          <div ref={box} className="tx-task-box">
            <div className="empty">Loading the session…</div>
          </div>
        )}
      </div>
    </Section>
  )
}

const str = (x: unknown) => (typeof x === 'string' ? x : '')
const strings = (x: unknown) => (Array.isArray(x) ? x.map(String) : [])

/** A long part of a section, in a frame that scrolls on its own. */
function Box({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'max-h-[520px] overflow-y-auto rounded-panel border border-border bg-surface shadow-card',
        className,
      )}
    >
      {children}
    </div>
  )
}

function Markdown({ text }: { text: string }) {
  return (
    <div className="tl-sx">
      <div className="text md px-4 py-3 text-[13.5px]" dangerouslySetInnerHTML={{ __html: renderMd(text) }} />
    </div>
  )
}

/**
 * One of the task's blobs, read when asked for: what is loading, what failed
 * (the gateway unreachable, or the blob gone), or its text.
 */
function useBlob(taskId: string, digest: string | null, wanted = true) {
  const [state, setState] = useState<{ text: string; truncated: boolean } | { error: string } | null>(null)
  useEffect(() => {
    if (!digest || !wanted || state) return
    let live = true
    tasksApi
      .blob(taskId, digest)
      .then((b) => live && setState({ text: b.text, truncated: b.truncated }))
      .catch((e) => live && setState({ error: (e as Error).message }))
    return () => {
      live = false
    }
  }, [taskId, digest, wanted, state])
  return state
}

function Patch({ taskId, digest, files }: { taskId: string; digest: string | null; files: string[] }) {
  const blob = useBlob(taskId, digest)
  if (blob && 'text' in blob) {
    return (
      <div className="flex flex-col gap-1.5">
        <DiffView patch={blob.text} />
        {blob.truncated ? (
          <p className="text-[12.5px] italic text-muted-fg">The patch is cut at a million characters.</p>
        ) : null}
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-1.5">
      <TableCard>
        <ul className="flex flex-col py-1.5 font-mono text-[12.5px]">
          {files.map((f) => (
            <li key={f} className="px-3 py-0.5">
              {f}
            </li>
          ))}
        </ul>
      </TableCard>
      <p className="text-[12.5px] italic text-muted-fg">
        {!digest
          ? 'No patch was stored.'
          : blob && 'error' in blob
            ? `The patch could not be read: ${blob.error}`
            : 'Loading the patch…'}
      </p>
    </div>
  )
}

function Reference({ taskId, reference: ref }: { taskId: string; reference: TaskReference }) {
  const data = ref.data
  const files = strings(data.files)
  const claims = Array.isArray(data.claims) ? (data.claims as Array<Record<string, unknown>>) : []
  const findings = Array.isArray(data.findings) ? (data.findings as Array<Record<string, unknown>>) : []
  const document = str(data.document)
  const parts: React.ReactNode[] = []
  if (ref.kind === 'code') {
    parts.push(
      <div key="patch" className="flex flex-col gap-1.5">
        <PartHead>Patch</PartHead>
        <Patch taskId={taskId} digest={str(data.patch_blob) || null} files={files} />
      </div>,
    )
  }
  if (claims.length) {
    parts.push(
      <div key="claims" className="flex flex-col gap-1.5">
        <PartHead>Claims · {claims.length}</PartHead>
        <Box>
          <table className="w-full border-collapse text-[13px]">
            <tbody>
              {claims.map((c, i) => (
                <tr key={i} className="[&:last-child>td]:border-b-0">
                  <td className={cn(td, 'w-10 align-top font-mono text-[12px] text-muted-fg')}>C{i + 1}</td>
                  <td className={cn(td, 'align-top')}>
                    {str(c.claim)} {c.central ? <Pill tone="good">central</Pill> : null}
                    {strings(c.citations).length ? (
                      <div className="mt-0.5 font-mono text-[12px] text-muted-fg">
                        {strings(c.citations).join(' · ')}
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Box>
      </div>,
    )
  }
  if (findings.length) {
    const tone = (s: string) => (s === 'blocker' ? 'bad' : s === 'major' ? 'mid' : 'none') as 'bad' | 'mid' | 'none'
    parts.push(
      <div key="findings" className="flex flex-col gap-1.5">
        <PartHead>Findings · {findings.length}</PartHead>
        <Box>
          <table className="w-full border-collapse text-[13px]">
            <tbody>
              {findings.map((f, i) => {
                const severity = str(f.severity)
                const where = str(f.where) || str(f.file)
                return (
                  <tr key={i} className="[&:last-child>td]:border-b-0">
                    <td className={cn(td, 'w-10 align-top font-mono text-[12px] text-muted-fg')}>R{i + 1}</td>
                    <td className={cn(td, 'w-24 align-top')}>
                      {severity ? <Pill tone={tone(severity)}>{severity}</Pill> : null}
                    </td>
                    <td className={cn(td, 'align-top')}>
                      {str(f.finding) || str(f.title) || str(f.summary) || str(f.text)}
                      {where ? <div className="mt-0.5 font-mono text-[12px] text-muted-fg">{where}</div> : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </Box>
      </div>,
    )
  }
  if (document && (ref.kind === 'text' || (!claims.length && !findings.length))) {
    parts.push(
      <div key="document" className="flex flex-col gap-1.5">
        <PartHead>Document</PartHead>
        <Box>
          <Markdown text={document} />
        </Box>
      </div>,
    )
  }
  return parts.length ? (
    <div className="flex flex-col gap-4">{parts}</div>
  ) : (
    <p className="text-[13px] italic text-muted-fg">No reference.</p>
  )
}

/** A path under someone's home folder as ~/…: where it sat on their machine says little. */
const homePath = (p: string) => p.replace(/^\/(Users|home)\/[^/]+\//, '~/')

function Sandbox({ task: t, state }: { task: FrozenTask; state: StartingState | null }) {
  const counts = new Map(state?.checkouts.map((c) => [c.path, c]) ?? [])
  const deleted = t.checkouts.some((c) => counts.get(c.path)?.deleted)
  const lacks = [
    ...(state?.skipped ?? []).map((p) => `a changed file left out (too large, or not a file) · ${homePath(p)}`),
    ...t.inputIssues.map((i) => `${i.kind} · ${i.detail}`),
  ]
  return (
    <div className="flex flex-col gap-4">
      <TableCard>
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={th}>Repo</th>
              <th className={th}>Base commit</th>
              <th className={cn(th, 'text-right')} title="Files the session had changed before the task">
                Files
              </th>
              {deleted ? <th className={cn(th, 'text-right')}>Deleted</th> : null}
            </tr>
          </thead>
          <tbody>
            {t.checkouts.map((c, i) => (
              <tr key={c.path} className="[&:last-child>td]:border-b-0">
                <td className={td}>
                  <span className="font-medium">{c.repo || '—'}</span> {i === 0 ? <Pill tone="good">task</Pill> : null}
                  <div className="font-mono text-[12px] text-muted-fg">{homePath(c.path)}</div>
                </td>
                <td className={cn(td, 'font-mono text-[12px]')}>{(c.base ?? '').slice(0, 10) || '—'}</td>
                <td className={cn(td, 'text-right font-mono text-[12px]')}>{counts.get(c.path)?.files || ''}</td>
                {deleted ? (
                  <td className={cn(td, 'text-right font-mono text-[12px]')}>{counts.get(c.path)?.deleted || ''}</td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </TableCard>
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-muted-fg">
        <span>
          Snapshot on <span className="text-fg">{t.snapshot.provider ?? '—'}</span>
        </span>
        {t.cwd ? (
          <span>
            starts in <span className="font-mono text-[12px] text-fg">{homePath(t.cwd)}</span>
          </span>
        ) : null}
        {t.started ? <span>history up to {day(t.started)}</span> : null}
      </div>
      {state?.outside.length ? (
        <div className="flex flex-col gap-1">
          <PartHead>Written outside the checkouts</PartHead>
          <ul className="font-mono text-[12px]">
            {state.outside.map((p) => (
              <li key={p}>{homePath(p)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {lacks.length ? (
        <div className="flex flex-col gap-1">
          <PartHead>Not in the sandbox</PartHead>
          <ul className="list-disc pl-5 text-[13px]">
            {lacks.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {state?.uncertainFiles.length ? (
        <div className="flex flex-col gap-1">
          <PartHead>Uncertain at the start</PartHead>
          <ul className="font-mono text-[12px]">
            {state.uncertainFiles.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {t.capturedCalls.length ? (
        <div className="flex flex-col gap-1.5">
          <PartHead>Recorded outside calls · {t.capturedCalls.length}</PartHead>
          <Box>
            {t.capturedCalls.map((c, i) => (
              <RecordedCall key={c.tool_id || i} taskId={t.id} call={c} last={i === t.capturedCalls.length - 1} />
            ))}
          </Box>
        </div>
      ) : null}
    </div>
  )
}

/** A blob's text in a scrolling box, once read; why not, when it cannot be. */
function BlobText({ blob, what }: { blob: ReturnType<typeof useBlob>; what: string }) {
  if (!blob) return <span className="italic text-muted-fg">Loading the {what}…</span>
  if ('error' in blob)
    return (
      <span className="italic text-muted-fg">
        The {what} could not be read: {blob.error}
      </span>
    )
  return (
    <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-control border border-border bg-surface px-2.5 py-1.5 font-mono text-[12px]">
      {blob.text}
      {blob.truncated ? '\n… cut at a million characters' : ''}
    </pre>
  )
}

/** A recorded call: its input and output are read from the blob store once it is opened. */
function RecordedCall({ taskId, call: c, last }: { taskId: string; call: CapturedCall; last: boolean }) {
  const [open, setOpen] = useState(false)
  const input = useBlob(taskId, c.input === null ? c.input_blob : null, open)
  const output = useBlob(taskId, c.output_blob, open)
  return (
    <details
      className={cn('group', !last && 'border-b border-border')}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-[12.5px] hover:bg-muted">
        <span className="w-3 shrink-0 text-[10px] text-muted-fg group-open:rotate-90">▶</span>
        <Pill tone="none">{c.kind}</Pill>
        {c.turn !== null ? <span className="shrink-0 text-muted-fg">turn {c.turn}</span> : null}
        {c.error ? <Pill tone="bad">failed</Pill> : null}
        {c.write ? <Pill tone="mid">write</Pill> : null}
        {c.withheld ? <Pill tone="mid">withheld</Pill> : null}
        <span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={c.call}>
          {c.call}
        </span>
      </summary>
      <div className="flex flex-col gap-2 border-t border-border bg-bg px-3 py-2.5 text-[12.5px]">
        {c.withheld ? <div className="text-muted-fg">Never played back: {c.withheld}.</div> : null}
        <div>
          <div className="mb-0.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-muted-fg">Input</div>
          {c.input !== null ? (
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-control border border-border bg-surface px-2.5 py-1.5 font-mono text-[12px]">
              {c.input}
            </pre>
          ) : c.input_blob ? (
            <BlobText blob={input} what="input" />
          ) : (
            <span className="italic text-muted-fg">not recorded</span>
          )}
        </div>
        <div>
          <div className="mb-0.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-muted-fg">Output</div>
          {c.output_blob ? (
            <BlobText blob={output} what="output" />
          ) : (
            <span className="italic text-muted-fg">{c.found ? 'not recorded' : 'not found in the session'}</span>
          )}
        </div>
      </div>
    </details>
  )
}

/** The verifier's checks that only steer mining (where the span starts and ends, its type): not shown. */
const MINING_ONLY = new Set(['type_and_span'])

function Verification({ task: t, findings }: { task: FrozenTask; findings: TaskDetail['findings'] }) {
  const v = t.verification
  if (!v) return <p className="text-[13px] italic text-muted-fg">No verification recorded.</p>
  const criteria = Object.entries(v.criteria ?? {}).filter(([k]) => !MINING_ONLY.has(k))
  const tone = v.verdict === 'pass' ? 'good' : v.verdict === 'fix' ? 'mid' : 'bad'
  const failed = criteria.filter(([, verdict]) => verdict !== 'pass')
  const name = (k: string) => k.replace(/_/g, ' ')
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <Pill tone={tone}>{v.verdict ?? '—'}</Pill>
        {criteria.map(([k, verdict]) => (
          <span
            key={k}
            className={cn(
              'rounded-full border px-2 py-px text-[12px]',
              verdict === 'pass' ? 'border-border text-muted-fg' : 'border-danger text-danger',
            )}
          >
            {verdict === 'pass' ? '✓' : '✗'} {name(k)}
          </span>
        ))}
        {v.model ? <span className="ml-auto text-[12.5px] text-muted-fg">verified by {v.model}</span> : null}
      </div>
      {v.summary ? <p className="text-[13.5px] leading-relaxed">{v.summary}</p> : null}
      {failed.map(([k]) => {
        const c = findings?.criteria?.[k]
        return (
          <div key={k} className="flex flex-col gap-1">
            <PartHead>{name(k)}</PartHead>
            <ul className="list-disc pl-5 text-[13px]">
              {(c?.evidence ?? []).map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          </div>
        )
      })}
    </div>
  )
}

const tokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
const when = (iso: string) =>
  new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

function stepName(s: ProvenanceStep): React.ReactNode {
  switch (s.kind) {
    case 'draft':
      return s.stages.includes('curated') ? 'Drafted, reference curated' : 'Drafted'
    case 'verify':
      return (
        <>
          Verified{' '}
          <Pill tone={s.verdict === 'pass' ? 'good' : s.verdict === 'fix' ? 'mid' : 'bad'}>
            {s.verdict ?? s.status}
          </Pill>
        </>
      )
    case 'fix':
      return `Fixed (round ${s.round})`
    case 'freeze':
      return 'Frozen'
  }
}

function Provenance({ task: t, steps }: { task: FrozenTask; steps: ProvenanceStep[] }) {
  return (
    <ol className="flex flex-col">
      {steps.map((s, i) => {
        const earlier = s.taskKey !== t.taskKey
        const notes = s.kind === 'fix' ? str(s.result.notes) : ''
        return (
          <li key={i} className="relative flex gap-3 pb-4 last:pb-0">
            <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary" />
            {i < steps.length - 1 ? (
              <span className="absolute left-[3.5px] top-4 h-[calc(100%-12px)] w-px bg-border" />
            ) : null}
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13.5px] font-medium">
                {stepName(s)}
                {'version' in s ? (
                  <span className="text-[12px] font-normal text-muted-fg">spec v{s.version}</span>
                ) : null}
                {earlier ? (
                  <span className="text-[12px] font-normal text-muted-fg">· on the task it came from</span>
                ) : null}
                {s.kind !== 'freeze' && s.status !== 'ok' ? <Pill tone="bad">{s.status}</Pill> : null}
              </div>
              <div className="text-[12.5px] text-muted-fg">
                {[
                  when(s.at),
                  s.kind !== 'freeze' && s.model ? s.model : null,
                  s.kind !== 'freeze' && (s.inputTokens || s.outputTokens)
                    ? `${tokens(s.inputTokens)} in · ${tokens(s.outputTokens)} out`
                    : null,
                  s.kind !== 'freeze' && s.seconds ? `${Math.round(s.seconds)}s` : null,
                  s.kind === 'freeze' ? s.by : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
              {s.kind === 'fix' ? (
                <div className="mt-1 flex flex-col gap-1 text-[13px]">
                  {s.actions.map((a, j) => (
                    <div key={j}>
                      <span className="font-mono text-[12px] text-muted-fg">{a.action}</span> {a.detail}
                    </div>
                  ))}
                  {notes ? <div className="text-muted-fg">{notes}</div> : null}
                  {s.span ? (
                    <div className="text-muted-fg">
                      made a new span of {plural(s.span.turns, 'turn')}, the task below
                    </div>
                  ) : null}
                </div>
              ) : null}
              {s.kind !== 'freeze' && s.reasons.length ? (
                <div className="text-[12.5px] text-danger">{s.reasons.join('; ')}</div>
              ) : null}
            </div>
          </li>
        )
      })}
    </ol>
  )
}
