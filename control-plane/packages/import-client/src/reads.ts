/**
 * The paths a session's tool calls named, for the other repos it used (docs/internal/local-session-import.md, piece 6): a
 * repo it read to port from, ran the scripts of, or changed, besides the one it ran in. The server checks each out
 * beside the session's own (mining's `start.others`), once its mirror holds it.
 *
 * **From the calls' inputs alone**, by mining's rule (`start.others`): the path fields (`file_path`, `filePath`,
 * `path`, `notebook_path`, `workdir`) and the home-folder paths in a command, plus the paths in a Codex custom tool's
 * input (a patch's files, an `exec` program's commands). Never a call's result, which names what the session only
 * saw (a listing, a search's hits), nor a prompt. Relative paths are left to the session's own repo: following its
 * shell's `cd`s is mining's, and the folders it moved to are mostly that repo's.
 */
import { homedir } from 'node:os'
import { normalize } from 'node:path'

/** The fields a tool takes a path in (mining's `start.others`). */
const PATH_KEYS = [
  'file_path',
  'filePath',
  'path',
  'notebook_path',
  'workdir',
  'Path',
  'TargetFile',
  'SearchPath',
  'SearchDirectory',
  'DirectoryPath',
  'File',
]
/** The fields a tool takes a command in. */
const COMMAND_KEYS = ['command', 'cmd', 'script', 'CommandLine']
/** A path below a home folder that a command names (mining's `_HOME_PATH`). */
const HOME_PATH =
  /(?<![\w.$}])((?:~|\$HOME|\$\{HOME\})\/[^\s'"`;|&)<>,*]*|\/(?:(?:Users|home)\/[^\s'"`;|&)<>,*/]+|root)\/[^\s'"`;|&)<>,*]+)/g

type Format = 'claude-code-jsonl' | 'codex-jsonl' | 'pi-jsonl' | 'opencode-raw' | string

/** The absolute paths below this machine's home folder that the tool calls in `contents` named, each once. */
export function readsOf(format: Format, contents: string[]): string[] {
  const found = new Set<string>()
  const home = homedir()
  const add = (raw: string) => {
    const path = expand(raw.trim(), home)
    if (path && (path === home || path.startsWith(home + '/'))) found.add(path)
  }
  const fromInput = (input: unknown) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return
    const fields = input as Record<string, unknown>
    for (const key of PATH_KEYS) {
      const v = fields[key]
      if (typeof v === 'string') add(v)
    }
    for (const key of COMMAND_KEYS) {
      const v = fields[key]
      const text = typeof v === 'string' ? v : Array.isArray(v) ? v.filter((x) => typeof x === 'string').join(' ') : ''
      for (const m of text.matchAll(HOME_PATH)) add(m[1]!)
    }
  }
  const fromText = (text: unknown) => {
    if (typeof text === 'string') for (const m of text.matchAll(HOME_PATH)) add(m[1]!)
  }

  for (const content of contents) {
    if (format === 'opencode-raw') {
      const parts = at(parse(content), 'parts')
      for (const part of Array.isArray(parts) ? parts : []) {
        const data = at(part, 'data')
        const d = typeof data === 'string' ? parse(data) : data
        if (at(d, 'type') === 'tool') fromInput(at(d, 'state', 'input'))
      }
      continue
    }
    for (const line of content.split('\n')) {
      if (!line.includes('"')) continue
      const row = parse(line)
      const type = at(row, 'type')
      if (format === 'claude-code-jsonl' && type === 'assistant') {
        for (const b of blocks(at(row, 'message', 'content'))) if (b.type === 'tool_use') fromInput(b.input)
      } else if (format === 'pi-jsonl' && type === 'message' && at(row, 'message', 'role') === 'assistant') {
        for (const b of blocks(at(row, 'message', 'content'))) if (b.type === 'toolCall') fromInput(b.arguments)
      } else if (format === 'codex-jsonl' && type === 'response_item') {
        const p = at(row, 'payload')
        const kind = at(p, 'type')
        const args = at(p, 'arguments')
        if (kind === 'function_call') fromInput(typeof args === 'string' ? parse(args) : args)
        else if (kind === 'custom_tool_call') fromText(at(p, 'input'))
        else if (kind === 'local_shell_call') {
          fromInput({ command: at(p, 'action', 'command'), workdir: at(p, 'action', 'working_directory') })
        }
      } else if (format === 'antigravity-jsonl' && type === 'PLANNER_RESPONSE') {
        const calls = at(row, 'tool_calls')
        for (const call of Array.isArray(calls) ? calls : []) {
          const rawArgs = at(call, 'args')
          if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
            const decoded: Record<string, unknown> = {}
            for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
              decoded[k] = typeof v === 'string' && v.startsWith('"') ? (parse(v) ?? v) : v
            }
            fromInput(decoded)
          }
        }
      }
    }
  }
  return [...found]
}

function expand(path: string, home: string): string | null {
  const expanded = path.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home)
  return expanded.startsWith('/') ? normalize(expanded).replace(/\/+$/, '') || '/' : null
}

/** The value at `keys` below `value`, through objects alone; undefined where there is none. */
function at(value: unknown, ...keys: string[]): unknown {
  let cur = value
  for (const k of keys) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined
    cur = (cur as Record<string, unknown>)[k]
  }
  return cur
}

function blocks(content: unknown): Array<Record<string, unknown>> {
  return Array.isArray(content)
    ? content.filter((b): b is Record<string, unknown> => !!b && typeof b === 'object' && !Array.isArray(b))
    : []
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
