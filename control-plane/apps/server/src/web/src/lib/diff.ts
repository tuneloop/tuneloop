/**
 * A unified diff (`git diff`), read into files and numbered lines, for the
 * task page's GitHub-style view of a code reference's patch (enterprise's
 * `ghDiff`, with line numbers and a diffstat).
 */

export interface DiffLine {
  kind: 'hunk' | 'ctx' | 'add' | 'del'
  text: string
  /** The line's number in the old file, and in the new; null on the side it is not on. */
  old: number | null
  new: number | null
}

export interface DiffFile {
  path: string
  adds: number
  dels: number
  binary: boolean
  lines: DiffLine[]
}

const strip = (p: string) => p.replace(/^[ab]\//, '')

export function parseDiff(patch: string): DiffFile[] {
  const files: DiffFile[] = []
  let file = null as DiffFile | null
  let oldNo = 0
  let newNo = 0
  // What the open hunk has yet to show of each side, by its header: a line
  // starting '--- ' or '+++ ' inside one is a line, not a file's header.
  let oldLeft = 0
  let newLeft = 0
  const inHunk = () => oldLeft > 0 || newLeft > 0
  const open = (path: string) => {
    file = { path, adds: 0, dels: 0, binary: false, lines: [] }
    files.push(file)
    return file
  }
  for (const line of patch.split('\n')) {
    // Never a line of a hunk, whose lines all start with a space, '+', '-' or a backslash: always a file's start.
    if (line.startsWith('diff --git ')) {
      open(strip(/ b\/(.+)$/.exec(line)?.[1] ?? line.slice('diff --git '.length)))
      oldLeft = newLeft = 0
      continue
    }
    if (!inHunk() && line.startsWith('--- ')) {
      // A patch with no git header opens its file here; with one, `+++` names it.
      if (!file || file.lines.length) open(strip(line.slice(4)))
      continue
    }
    if (!inHunk() && line.startsWith('+++ ')) {
      const to = line.slice(4)
      if (file && to !== '/dev/null') file.path = strip(to)
      continue
    }
    const f = file as DiffFile | null
    if (!f) continue
    if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      oldNo = m ? Number(m[1]) : 0
      newNo = m ? Number(m[3]) : 0
      oldLeft = m ? Number(m[2] ?? 1) : 0
      newLeft = m ? Number(m[4] ?? 1) : 0
      f.lines.push({ kind: 'hunk', text: line, old: null, new: null })
    } else if (line.startsWith('Binary files ')) {
      f.binary = true
    } else if (!f.lines.length) {
      // `index`, `new file mode`, `rename from`, ...: the file's header, before its first hunk.
    } else if (line.startsWith('+')) {
      f.adds++
      newLeft--
      f.lines.push({ kind: 'add', text: line.slice(1), old: null, new: newNo++ })
    } else if (line.startsWith('-')) {
      f.dels++
      oldLeft--
      f.lines.push({ kind: 'del', text: line.slice(1), old: oldNo++, new: null })
    } else if (line.startsWith(' ')) {
      oldLeft--
      newLeft--
      f.lines.push({ kind: 'ctx', text: line.slice(1), old: oldNo++, new: newNo++ })
    }
    // `\ No newline at end of file`, and the patch's trailing blank line: not lines of either file.
  }
  return files
}
