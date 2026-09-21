/**
 * A data table, matching enterprise's bare `table` / `th` / `td` rules.
 *
 * Lifted out of `Usage`, with one addition: columns can declare an alignment.
 * The previous helper took `head: string[]` and had nowhere to put one, so every
 * numeric column in all three tables was left-aligned -- which is exactly the
 * case where a reader needs the digits to line up. A `numeric` column is
 * right-aligned and monospaced, as `.num` is in the other app.
 */
import { cn } from '@/lib/utils'

export type Column = { label: string; numeric?: boolean }

export function Table({ columns, rows }: { columns: ReadonlyArray<Column>; rows: React.ReactNode[][] }) {
  return (
    <table className="w-full border-collapse text-[13.5px]">
      <thead>
        <tr>
          {columns.map((column) => (
            <th
              key={column.label}
              className={cn(
                'border-b border-border px-2.5 py-2 text-[12px] font-medium uppercase tracking-[0.05em] text-muted-fg',
                column.numeric ? 'text-right' : 'text-left',
              )}
            >
              {column.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i}>
            {row.map((cell, j) => (
              <td
                key={j}
                className={cn(
                  'border-b border-border px-2.5 py-2.5 align-middle',
                  columns[j]?.numeric ? 'text-right font-mono text-[12px]' : 'text-left',
                )}
              >
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}
