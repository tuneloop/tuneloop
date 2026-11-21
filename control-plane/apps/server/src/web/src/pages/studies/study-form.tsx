/**
 * What the New study dialog and the Add dialogs (AL-286) share: a rule's
 * entries, each a match on the published signals and the models to try for
 * it, and the estimate's tiles.
 */
import type { PoolSignal } from '@/lib/api'
import type { StudyEntry, StudyEstimate } from '@/lib/study-rule'
import { MultiSelect } from '@/components/ui/multi-select'
import { Tile, TileGrid } from '@/components/ui/tile'
import { money, plural } from '../benchmarks/parts'
import { SignalPicker } from '../benchmarks/signal-picker'

export const EMPTY_ENTRY: StudyEntry = { match: {}, candidates: [] }

/** A check's reason as the dialogs' footers show it: a sentence. */
export const sentence = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'}`

/** A rule's entries, each a When and a Try, with "+ Add entry" below them. */
export function EntriesEditor({
  entries,
  onChange,
  signals,
  models,
}: {
  entries: StudyEntry[]
  onChange: (entries: StudyEntry[]) => void
  signals: PoolSignal[]
  models: Array<{ value: string; label: string }>
}) {
  const setEntry = (i: number, next: StudyEntry) => onChange(entries.map((e, j) => (j === i ? next : e)))
  return (
    <>
      {entries.map((entry, i) => (
        <div key={i} className="flex flex-col gap-2.5 rounded-control border border-border bg-muted px-3 py-3">
          <div className="flex items-center gap-2 text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
            When
            <button
              type="button"
              className="ml-auto text-[12px] font-normal normal-case tracking-normal text-muted-fg hover:text-danger"
              onClick={() => onChange(entries.filter((_, j) => j !== i))}
            >
              Remove
            </button>
          </div>
          <SignalPicker
            signals={signals}
            value={entry.match}
            onChange={(signal, values) => setEntry(i, { ...entry, match: { ...entry.match, [signal]: values } })}
          />
          <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">Try</div>
          <MultiSelect
            all="Pick models"
            noun="models"
            search="Search models"
            options={models}
            value={entry.candidates}
            onChange={(candidates) => setEntry(i, { ...entry, candidates })}
          />
        </div>
      ))}
      <button
        type="button"
        className="self-start text-[13px] text-primary hover:underline"
        onClick={() => onChange([...entries, EMPTY_ENTRY])}
      >
        + Add entry
      </button>
    </>
  )
}

/** The runs it makes and what they cost: sessions × configs, at a mean session's cost and replay's means per run. */
export function EstimateTiles({
  estimate,
  configs,
  force,
}: {
  estimate: StudyEstimate | null
  configs: number
  force: boolean
}) {
  return (
    <TileGrid>
      <Tile
        label={force ? 'Runs' : 'Runs, at most'}
        value={estimate?.runs ?? 0}
        sub={`sessions × ${plural(configs, 'config')}${force ? '' : ', less those earlier studies made'}`}
      />
      <Tile
        label="Agents"
        value={estimate?.agentsUsd != null ? money(estimate.agentsUsd) : '—'}
        sub="a mean session’s cost, per run"
      />
      <Tile
        label="Support and grading"
        value={estimate?.supportUsd != null ? money(estimate.supportUsd) : '—'}
        sub={estimate?.supportUsd != null ? 'replay’s means per run' : 'no replays to go by yet'}
      />
      <Tile
        label="Total"
        tone="primary"
        value={estimate?.totalUsd != null ? `~${money(estimate.totalUsd)}` : '—'}
        sub={estimate?.supportUsd == null && estimate?.agentsUsd != null ? 'the agents alone, for now' : 'estimated'}
      />
    </TileGrid>
  )
}
