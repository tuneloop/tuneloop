/**
 * "Run models" on a dataset (enterprise's `replay/rundialog.ts`, in the
 * control plane's look; docs/task-replay.md §11).
 *
 * A harness, then the models to run in it: each shows how many of the
 * dataset's tasks it has no cell for there, and one with none is shown as
 * "nothing to run" unless "Re-run existing cells" is on. Then effort, the
 * cells run at once, and the support agents' models, which default to the
 * organization's mining model. The server works out the same counts again and
 * groups models that miss the same tasks into one run.
 *
 * The cost to run is estimated from what the organization's cells cost so far
 * (enterprise's `planning()` and `estimate`): each model's candidate cost in
 * this harness by task type, grading and the replay's own agents per cell, and
 * the judge per new pair. A model never run in this harness adds nothing to it,
 * and says so.
 */
import { useEffect, useMemo, useState } from 'react'
import { ApiError, runs as runsApi, type DatasetTask, type Effort, type Harness, type RunOptions } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input, Select } from '@/components/ui/input'
import { Alert, Label } from '@/components/ui/misc'
import { Tile } from '@/components/ui/tile'
import { estimate } from '@/lib/replay-rules'
import { cn } from '@/lib/utils'
import { money, plural } from './parts'

export const HARNESS_NAMES: Record<Harness, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'opencode',
  pi: 'pi',
}

const EFFORTS: Array<{ value: '' | Effort; label: string }> = [
  { value: '', label: 'Model default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
]

type Role = 'grader' | 'simulator' | 'environment'
const ROLES: Array<[Role, string]> = [
  ['grader', 'Grader'],
  ['simulator', 'Simulated user'],
  ['environment', 'Environment'],
]

/** The tasks a model would run in a harness: those with no cell for it there, or all of them when forced. */
export function toRun(tasks: DatasetTask[], model: string, harness: Harness, force: boolean): number {
  if (force) return tasks.length
  return tasks.filter((t) => !t.taken.some((x) => x.model === model && x.harness === harness)).length
}

export function RunDialog({
  datasetId,
  datasetName,
  tasks,
  onClose,
  onStarted,
}: {
  datasetId: string
  datasetName: string
  tasks: DatasetTask[]
  onClose: () => void
  onStarted: () => void
}) {
  const [options, setOptions] = useState<RunOptions | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [harness, setHarness] = useState<Harness>('claude-code')
  const [picked, setPicked] = useState<string[]>([])
  const [effort, setEffort] = useState<'' | Effort>('')
  const [parallel, setParallel] = useState('')
  const [support, setSupport] = useState<Record<Role, string>>({ grader: '', simulator: '', environment: '' })
  const [force, setForce] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let live = true
    runsApi
      .options(datasetId)
      .then((o) => {
        if (!live) return
        setOptions(o)
        setHarness(o.defaults.harness)
        setParallel(String(o.defaults.parallel))
        if (o.defaults.support) setSupport(o.defaults.support)
      })
      .catch((e) => live && setFailure((e as Error).message))
    return () => {
      live = false
    }
  }, [datasetId])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // A model with nothing left to run in this harness isn't picked.
  const counts = useMemo(
    () => new Map((options?.models ?? []).map((m) => [m, toRun(tasks, m, harness, force)])),
    [options, tasks, harness, force],
  )
  const chosen = picked.filter((m) => (counts.get(m) ?? 0) > 0)
  const cells = chosen.reduce((sum, m) => sum + (counts.get(m) ?? 0), 0)
  const est = options
    ? estimate(
        tasks.map((t) => ({ taskType: t.taskType, sides: t.taken.map((x) => `${x.harness}/${x.model}`) })),
        chosen.map((m) => `${harness}/${m}`),
        force,
        options.planning,
      )
    : null
  const unknown = est?.known ? chosen.filter((m) => est.agent[`${harness}/${m}`] === null) : []
  const parallelN = Number(parallel)
  const parallelOk = Number.isInteger(parallelN) && parallelN >= 1 && parallelN <= 32

  const submit = async () => {
    setSaving(true)
    setFailure(null)
    try {
      await runsApi.start(datasetId, {
        harness,
        models: chosen,
        effort: effort || null,
        parallel: parallelN,
        support,
        force,
      })
      onStarted()
    } catch (e) {
      setFailure(e instanceof ApiError ? e.message : (e as Error).message)
      setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/30 px-4 py-10"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="run-dialog-title"
        className="flex w-full max-w-[760px] flex-col gap-4 rounded-panel border border-border bg-surface p-5 shadow-card"
      >
        <div className="flex items-start gap-3">
          <div className="flex flex-col gap-0.5">
            <h2 id="run-dialog-title" className="font-heading text-[19px] font-semibold">
              Run models
            </h2>
            <div className="text-[13px] text-muted-fg">
              {datasetName} · {plural(tasks.length, 'task')}
            </div>
          </div>
          <button
            type="button"
            aria-label="Close"
            className="ml-auto text-[18px] text-muted-fg hover:text-fg"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        {options?.unready ? <Alert>{options.unready}</Alert> : null}
        {failure ? <Alert>{failure}</Alert> : null}

        {options ? (
          <>
            <div className="flex flex-col gap-1.5">
              <Label>Harness</Label>
              <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Harness">
                {options.harnesses.map((h) => (
                  <button
                    key={h}
                    type="button"
                    role="radio"
                    aria-checked={harness === h}
                    className={cn(
                      'rounded-full border px-3 py-1 text-[12.5px]',
                      harness === h
                        ? 'border-primary bg-tint-success text-primary'
                        : 'border-border text-muted-fg hover:text-fg',
                    )}
                    onClick={() => setHarness(h)}
                  >
                    {HARNESS_NAMES[h]}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>Models · {HARNESS_NAMES[harness]}</Label>
              {options.models.length ? (
                <div className="max-h-[260px] overflow-y-auto rounded-control border border-border">
                  {options.models.map((m) => {
                    const n = counts.get(m) ?? 0
                    return (
                      <label
                        key={m}
                        className={cn(
                          'flex items-center gap-3 border-b border-border px-3 py-2 text-[13px] last:border-b-0',
                          n ? 'cursor-pointer hover:bg-muted' : 'text-subtle',
                        )}
                      >
                        <input
                          type="checkbox"
                          disabled={!n}
                          checked={n > 0 && picked.includes(m)}
                          onChange={(e) => setPicked((p) => (e.target.checked ? [...p, m] : p.filter((x) => x !== m)))}
                        />
                        <span className="font-mono text-[12.5px]">{m}</span>
                        {unknown.includes(m) ? <span className="text-[12px] text-subtle">no runs here yet</span> : null}
                        <span className="ml-auto font-mono text-[12px] text-muted-fg">
                          {n ? `${n} to run` : 'nothing to run'}
                        </span>
                      </label>
                    )
                  })}
                </div>
              ) : (
                <p className="text-[13px] italic text-muted-fg">
                  No models: publish a configuration with a provider that holds a credential.
                </p>
              )}
              <label className="flex items-center gap-2 text-[12.5px] text-muted-fg">
                <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
                Re-run existing cells
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="run-effort">Effort</Label>
                <Select id="run-effort" value={effort} onChange={(e) => setEffort(e.target.value as '' | Effort)}>
                  {EFFORTS.map((x) => (
                    <option key={x.value} value={x.value}>
                      {x.label}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="run-parallel">Parallel cells</Label>
                <Input
                  id="run-parallel"
                  inputMode="numeric"
                  value={parallel}
                  onChange={(e) => setParallel(e.target.value)}
                  aria-invalid={!parallelOk}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {ROLES.map(([role, label]) => (
                <div key={role} className="flex flex-col gap-1.5">
                  <Label htmlFor={`run-${role}`}>{label}</Label>
                  <Select
                    id={`run-${role}`}
                    value={support[role]}
                    onChange={(e) => setSupport((s) => ({ ...s, [role]: e.target.value }))}
                  >
                    {options.models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </Select>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <Tile label="Cells" value={cells} sub={chosen.length ? plural(chosen.length, 'model') : 'pick a model'} />
              {est?.known && chosen.length ? (
                <Tile
                  label="Cost to run"
                  value={money(est.total)}
                  sub={`agents ${money(Object.values(est.agent).reduce<number>((a, v) => a + (v ?? 0), 0))} · grading ${money(est.grading)} · judging ${money(est.judging)}`}
                />
              ) : (
                <Tile
                  label="Cost to run"
                  value="—"
                  sub={est?.known ? 'pick a model' : 'estimated once cells have run'}
                />
              )}
            </div>
          </>
        ) : !failure ? (
          <p className="text-[13px] italic text-muted-fg">Loading…</p>
        ) : null}

        <div className="flex items-center gap-2 border-t border-border pt-3">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!options || Boolean(options.unready) || !cells || !parallelOk || saving} onClick={submit}>
            {saving ? 'Starting…' : `Run ${plural(cells, 'cell')}`}
          </Button>
        </div>
      </div>
    </div>
  )
}
