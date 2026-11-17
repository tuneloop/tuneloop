/**
 * A replay's timeline, for its result page (enterprise's `replay/result.ts`
 * `timeline`): the candidate's session as the gateway rebuilt it, cut at each
 * message the user sent, with the simulated user's decision after each agent
 * run, and the calls its environment answered marked.
 *
 * Each prompt shows what the user said, never the history and time stamp the
 * first message carried above it (the page shows the history on its own). Its
 * blocks are the drawer's (`transcriptBlocks`), so a candidate's session reads
 * as any session does.
 */
import type { TranscriptTool, TranscriptTurn } from '@/lib/api'
import type { Item } from './drawer'
import { esc } from './markdown'

/** One of the simulated user's decisions (`cell.py`'s `detail.simulator`). */
export interface SimDecision {
  action: string
  message?: string
  why?: string
  script_index?: number | null
  /** The final decision's (AL-264): the session's message it sent, or rewrote, after skipping it earlier. */
  held?: number | null
}

/** One of the environment agent's answers (`cell.py`'s `detail.environment`). */
export interface EnvEntry {
  command?: string
  decision?: string
  why?: string
  /** On a file read the hook sent: the command it read with. */
  read?: string
  tool?: boolean
}

export interface Timeline {
  /** The main thread's turns, each prompt as the user said it. */
  items: Item[]
  /** The decisions to show before the prompt at a global turn index: the ones that led to it. */
  before: (gi: number) => SimDecision[]
  /** The decisions after the last run. */
  tail: SimDecision[]
  /** The label over a prompt: `task` for the first, `message n` for each later one. */
  tag: (gi: number) => string
}

const onMain = (t: TranscriptTurn) => !t.agentId && !t.sidechain && !t.abandoned

/** The session's time `cell.py`'s `stamped` puts before each message it sends. */
const STAMP = /^\[Current time: [^\]\n]*\]\n\n/
/** How much of a message sent picks out its turn: the page cuts a turn's text to its first 20,000 characters. */
const HEAD = 200
const flat = (s: string) => s.replace(STAMP, '').replace(/\s+/g, ' ').trim()

/**
 * Which main-thread user turns are the messages the cell sent: the first user
 * turn is the first message; each later message is the first later turn that
 * starts with it. A turn the harness delivered mid-run (a subagent's message
 * to the main thread, AL-260) matches none and is shown as it came.
 */
export function replayTimeline(turns: TranscriptTurn[], sent: string[], decisions: SimDecision[]): Timeline {
  const items: Item[] = []
  const prompts = new Map<number, number>() // global turn index -> the message sent there
  const heads = sent.map((m) => flat(m).slice(0, HEAD))
  let next = 0 // the first message sent not yet found
  turns.forEach((t, gi) => {
    if (!onMain(t)) return
    if (t.role !== 'user') {
      items.push({ gi, t })
      return
    }
    if (!prompts.size) {
      prompts.set(gi, 0)
      next = 1
      items.push({ gi, t: { ...t, text: sent.length ? sent[0]! : t.text.replace(STAMP, '') } })
      return
    }
    const text = flat(t.text)
    const k = heads.findIndex((h, i) => i >= next && text.startsWith(h))
    if (k >= 0) {
      prompts.set(gi, k)
      next = k + 1
    }
    items.push({ gi, t: { ...t, text: t.text.replace(STAMP, '') } })
  })
  // After each run, the decisions up to and including the first that is not a skip: the one that sent the next
  // message, or ended the session. Each shows before the message it sent; one whose message no turn matched,
  // before the next message that did.
  const groups: SimDecision[][] = []
  let got: SimDecision[] = []
  for (const d of decisions) {
    got.push(d)
    if (d.action !== 'skip') {
      groups.push(got)
      got = []
    }
  }
  if (got.length) groups.push(got)
  const leading = new Map<number, SimDecision[]>()
  let shown = 0
  for (const [gi, k] of prompts) {
    if (k === 0) continue
    leading.set(gi, groups.slice(shown, k).flat())
    shown = k
  }
  return {
    items,
    before: (gi) => leading.get(gi) ?? [],
    tail: groups.slice(shown).flat(),
    tag: (gi) => {
      const k = prompts.get(gi)
      return k === undefined ? '' : k === 0 ? 'task' : `message ${k + 1}`
    },
  }
}

const SIM_WHAT: Record<string, string> = {
  send: 'sends the next message',
  rewrite: 'rewrites the next message',
  skip: 'skips a message',
  answer: 'answers the agent',
  nudge: 'nudges the agent to go ahead',
  blocked: 'ends the session: the agent is blocked',
  end: 'ends the session',
}

/** What a decision did, after "Simulated user". */
function simWhat(d: SimDecision): string {
  if (d.held != null && (d.action === 'send' || d.action === 'rewrite'))
    return `${d.action === 'send' ? 'sends' : 'rewrites'} the session's message ${d.held}, which it had skipped`
  return SIM_WHAT[d.action] ?? d.action
}

/** A decision, as a divider between runs. */
export function decisionHtml(d: SimDecision): string {
  return (
    '<div class="rp-sim rp-sim-' +
    esc(d.action) +
    '"><span class="rp-sim-a">Simulated user ' +
    esc(simWhat(d)) +
    '</span>' +
    (d.why ? '<span class="rp-sim-w">' + esc(d.why) + '</span>' : '') +
    '</div>'
  )
}

const ENV_LABEL: Record<string, string> = { respond: 'played back', related: 'related call', no_access: 'no access' }

/** A badge for each call the environment answered (played back, a related call shown, or refused); none for one that ran. */
export function envBadges(log: EnvEntry[]): (tool: TranscriptTool) => string {
  const by = new Map<string, EnvEntry>()
  for (const e of log) if (e.command && e.decision && e.decision !== 'run' && !e.tool) by.set(e.command.trim(), e)
  return (tool) => {
    const key = tool.command
      ? tool.command.trim()
      : tool.action === 'file_read' && tool.target
        ? `Read ${tool.target}`
        : ''
    const e = key ? by.get(key) : undefined
    if (!e) return ''
    const label = ENV_LABEL[e.decision!] ?? e.decision!
    return (
      '<span class="tool-badge rp-env rp-env-' +
      esc(e.decision) +
      '" title="' +
      esc('environment: ' + label + (e.why ? '\n' + e.why : '')) +
      '">' +
      esc(label) +
      '</span>'
    )
  }
}
