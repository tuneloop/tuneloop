/**
 * A patch, GitHub-style (enterprise's `ghDiff`): a diffstat, then a card per
 * file with its additions and removals counted, each line numbered on its side
 * and coloured. A long file starts folded.
 */
import { useState } from 'react'
import { parseDiff, type DiffFile } from '@/lib/diff'
import { cn } from '@/lib/utils'
import { plural } from './parts'

/** A file with more lines than this starts folded. */
const FOLD_LINES = 400

export function DiffView({ patch }: { patch: string }) {
  const files = parseDiff(patch)
  if (!files.length) {
    return <pre className="overflow-x-auto whitespace-pre font-mono text-[12px]">{patch}</pre>
  }
  const adds = files.reduce((a, f) => a + f.adds, 0)
  const dels = files.reduce((a, f) => a + f.dels, 0)
  return (
    <div className="flex flex-col gap-2.5">
      <div className="text-[12.5px] text-muted-fg">
        {plural(files.length, 'file')} changed · <span className="font-mono text-primary">+{adds}</span>{' '}
        <span className="font-mono text-danger">−{dels}</span>
      </div>
      {files.map((f, i) => (
        <FileDiff key={`${f.path}/${i}`} file={f} />
      ))}
    </div>
  )
}

/** Five squares, GitHub's: the file's additions against its removals. */
function Bar({ adds, dels }: { adds: number; dels: number }) {
  const total = adds + dels
  const green = total ? Math.round((adds / total) * 5) : 0
  const red = total ? 5 - green : 0
  return (
    <span className="flex gap-px">
      {Array.from({ length: 5 }, (_, i) => (
        <span
          key={i}
          className={cn('h-2 w-2 rounded-[1px]', i < green ? 'bg-primary' : i < green + red ? 'bg-danger' : 'bg-muted')}
        />
      ))}
    </span>
  )
}

function FileDiff({ file: f }: { file: DiffFile }) {
  const [open, setOpen] = useState(f.lines.length <= FOLD_LINES)
  const row = {
    hunk: 'bg-[#eef3fb] text-muted-fg',
    add: 'bg-[#e6f4ea]',
    del: 'bg-[#fbe9e7]',
    ctx: '',
  }
  return (
    <div className="overflow-hidden rounded-panel border border-border bg-surface shadow-card">
      <button
        type="button"
        className="flex w-full items-center gap-2.5 border-b border-border bg-muted/50 px-3 py-2 text-left"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="w-3 text-[10px] text-muted-fg">{open ? '▼' : '▶'}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" title={f.path}>
          {f.path}
        </span>
        {f.binary ? (
          <span className="text-[12px] text-muted-fg">binary</span>
        ) : (
          <>
            <span className="font-mono text-[12px] text-primary">+{f.adds}</span>
            <span className="font-mono text-[12px] text-danger">−{f.dels}</span>
            <Bar adds={f.adds} dels={f.dels} />
          </>
        )}
      </button>
      {open && !f.binary ? (
        <div className="max-h-[560px] overflow-auto">
          <table className="w-full border-collapse font-mono text-[12px] leading-[1.55]">
            <tbody>
              {f.lines.map((l, i) => (
                <tr key={i} className={row[l.kind]}>
                  <td className="w-[1%] select-none whitespace-nowrap px-2 text-right text-subtle">{l.old ?? ''}</td>
                  <td className="w-[1%] select-none whitespace-nowrap px-2 text-right text-subtle">{l.new ?? ''}</td>
                  <td className="w-[1%] select-none px-1 text-subtle">
                    {l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}
                  </td>
                  <td className="whitespace-pre pr-3">{l.text || ' '}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  )
}
