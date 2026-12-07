/**
 * Shared pieces between `NewStudy` and `AddConfigs` / `AddSessions`:
 * signal-routing entry editor and estimated run/spend tiles.
 */
import type { PoolSignal } from '@/lib/api'
import type { StudyEntry, StudyEstimate } from '@/lib/study-rule'
import { MultiSelect } from '@/components/ui/multi-select'
import { Tile, TileGrid } from '@/components/ui/tile'
import { money } from '../benchmarks/parts'
import { SignalPicker } from '../benchmarks/signal-picker'
import { studyUnitPlural } from './parts'

export const EMPTY_ENTRY: StudyEntry = { match: {}, candidates: [] }

export const sentence = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'}`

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
        <div key={i} className="flex flex-col gap-2.5 rounded-control border border-border bg-muted/45 px-3 py-3">
          <div className="flex items-center gap-2 text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">
            When signal matches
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
          <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-fg">Route to</div>
          <MultiSelect
            all="Pick candidate models"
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
        className="self-start text-[13px] font-medium text-primary hover:underline"
        onClick={() => onChange([...entries, EMPTY_ENTRY])}
      >
        + Add routing rule
      </button>
    </>
  )
}

export function EstimateTiles({
  estimate,
  configs,
  force,
  bySignals = false,
}: {
  estimate: StudyEstimate | null
  configs: number
  force: boolean
  bySignals?: boolean
}) {
  return (
    <TileGrid>
      <Tile
        label={force ? 'Runs' : 'Max runs'}
        value={estimate?.runs ?? 0}
        sub={`sessions × ${studyUnitPlural(bySignals, configs)}${force ? '' : ' (reuses matching runs)'}`}
      />
      <Tile
        label="Agent spend"
        value={estimate?.agentsUsd != null ? money(estimate.agentsUsd) : '—'}
        sub="Based on original session cost"
      />
      <Tile
        label="Eval & grading"
        value={estimate?.supportUsd != null ? money(estimate.supportUsd) : '—'}
        sub={estimate?.supportUsd != null ? 'Simulated user, env & judge' : 'Estimated after first study'}
      />
      <Tile
        label="Estimated total"
        tone="primary"
        value={estimate?.totalUsd != null ? `~${money(estimate.totalUsd)}` : '—'}
        sub={
          estimate?.supportUsd == null && estimate?.agentsUsd != null
            ? 'Agent calls only for now'
            : 'Billed to provider keys'
        }
      />
    </TileGrid>
  )
}
