/**
 * The session drawer's contents: header, tabs, transcript, navigation, files.
 *
 * Ported from tuneloop-enterprise's `client/sessions.ts` (`openDetail` and the
 * Files view), so a session reads and navigates the same in both apps. It is
 * imperative DOM code on purpose, as the original is: search wraps matches in
 * `<mark>` and the turn stepper scrolls and flashes elements directly, which
 * React would fight over if it owned the same nodes. React renders the frame
 * once and hands this module the element to fill.
 *
 * Left out, because nothing here has the data: the block filter ("View by"),
 * the summary's facets, intent and decisions, sharing, and the cross-session
 * error walk. The summary's PR and ticket chips are here, without
 * enterprise's buttons to add and remove links. Added: the rebuild's marks,
 * as a divider where a thread's history was rewound, compacted or broken.
 */
import type { FileEdit, SessionArtifact, SessionDetail, SubagentInfo, TranscriptTool, TranscriptTurn } from '../lib/api'
// Relative, not `@/`: the unit tests import this module without the app's aliases.
import { formatHarness } from '../lib/harnesses'
import {
  formatSessionDuration,
  formatSessionSpend,
  formatSessionStarted,
  formatSessionStartedFull,
  shortWorkingDir,
} from '../lib/session-format'
import { drawerTicketTree, TICKET_STATUS_LABELS } from '../lib/ticket-table'
import { esc, renderMd } from './markdown'

export interface DrawerOptions {
  /** The scroll container, whose scroll drives the turn indicator. */
  drawer: HTMLElement
  /** The element the drawer's contents are written into. */
  body: HTMLElement
  detail: SessionDetail
  loadFiles: () => Promise<FileEdit[]>
  onClose: () => void
  isSelected?: boolean
  selectedCount?: number
  onToggleSelect?: () => void
  onTryModels?: () => void
  onDrillArtifact?: (artifact: { id: string; label: string; subtree: boolean }) => void
}

const MARK_LABEL: Record<string, string> = {
  history_branch: 'Rewound · what follows continues from an earlier point',
  compact_boundary: 'Compacted · what follows continues from a summary',
  history_break: 'History restarted',
  history_gap: 'Earlier history was not captured',
  background_task: 'Notification',
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback on permission or insecure-context rejection.
    }
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    ta.style.top = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

// ---- Helpers ----------------------------------------------------------------

function clipLine(s: string | null | undefined, n: number): string {
  const t = String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

const PR_STATUS_LABELS: Record<string, string> = {
  open: 'Open',
  merged: 'Merged',
  closed: 'Closed',
}

// ---- The Summary's PRs and tickets --------------------------------------------

/** The first `cap` chips, and the rest behind "Show all N ›" (enterprise's `chipList`). */
function chipList<T>(items: T[], cap: number, render: (item: T) => string): string {
  if (!items.length) return ''
  const head = items.slice(0, cap).map(render).join('')
  if (items.length <= cap) return head
  const rest = '<span class="chip-rest">' + items.slice(cap).map(render).join('') + '</span>'
  const more =
    '<button class="chip-more" type="button" data-n="' + items.length + '">Show all ' + items.length + ' ›</button>'
  return head + rest + more
}

/**
 * A chip linking out to GitHub/Jira when an external URL is available, paired
 * with an inline drill-in button to filter `/sessions` to that artifact.
 */
function artifactChip(a: SessionArtifact, inner: string, drillLabel: string, subtree = false): string {
  const id = ' data-id="' + esc(a.id) + '"'
  const chip = a.externalId
    ? '<a class="tag click" href="' + esc(a.externalId) + '" target="_blank" rel="noopener"' + id + '>' + inner + '</a>'
    : '<span class="tag"' + id + '>' + inner + '</span>'
  const drill =
    '<button class="tag-drill" type="button" data-drill-id="' +
    esc(a.id) +
    '" data-drill-label="' +
    esc(drillLabel) +
    '" data-drill-subtree="' +
    (subtree ? '1' : '0') +
    '" title="Show sessions that worked on ' +
    esc(drillLabel) +
    '">Sessions →</button>'
  return '<span class="tag-group">' + chip + drill + '</span>'
}

/**
 * The Summary's Pull requests and Tickets sections (enterprise's
 * `openDetail`). Tickets nest parent before child, each on a line of its own
 * so the indent reads as a tree. Empty sections are omitted rather than
 * rendering `(0)` headings.
 */
export function artifactChipsHtml(arts: SessionArtifact[]): string {
  const prs = arts.filter((x) => x.kind === 'pr')
  // Copies: the tree writes each one's depth.
  const tix = drawerTicketTree(
    arts.filter((x) => x.kind === 'ticket').map((x): SessionArtifact & { _depth?: number } => ({ ...x })),
  )
  if (!prs.length && !tix.length) {
    return '<div class="sect-h">Linked artifacts</div><div class="empty">No linked pull requests or tickets.</div>'
  }
  let h = ''
  if (prs.length) {
    h += '<div class="sect-h">Pull requests (' + prs.length + ')</div>'
    h += chipList(prs, 8, (p) => {
      const st = p.status ? PR_STATUS_LABELS[p.status] || p.status : ''
      const drillLabel = (p.repo ? p.repo + ' ' : '') + (p.ident ? '#' + p.ident : p.title || p.id)
      const label = (p.repo ? esc(p.repo) + ' ' : '') + '#' + esc(p.ident || '') + (st ? ' (' + esc(st) + ')' : '')
      return artifactChip(p, label, drillLabel, false)
    })
  }
  if (tix.length) {
    const parentIds = new Set(tix.map((t) => t.parentArtifactId).filter(Boolean))
    h += '<div class="sect-h">Tickets (' + tix.length + ')</div>'
    h += chipList(tix, 8, (t) => {
      const pad = t._depth ? '<span class="tix-indent" style="width:' + t._depth * 14 + 'px"></span>' : ''
      const status = t.status ? TICKET_STATUS_LABELS[t.status] || t.status : ''
      const drillLabel = t.ident || t.title || t.id
      const label =
        esc(t.ident || '') + (t.title ? ' — ' + esc(t.title) : '') + (status ? ' (' + esc(status) + ')' : '')
      // Jira's own type label, verbatim, and its estimate when there is one.
      const itype = t.issuetype ? '<span class="ai-note"> · ' + esc(t.issuetype) + '</span>' : ''
      const pts =
        typeof t.storyPoints === 'number'
          ? '<span class="ai-note" title="Story-point estimate in Jira"> · ' +
            esc(String(t.storyPoints)) +
            ' pts</span>'
          : ''
      return (
        '<span class="tix-row">' +
        pad +
        artifactChip(t, label + itype + pts, drillLabel, parentIds.has(t.id)) +
        '</span>'
      )
    })
  }
  return h
}

/** Restart a flash animation, so a repeated jump to one anchor flashes again. */
function flashEl(el: Element | null) {
  if (!el) return
  el.classList.remove('flash')
  void (el as HTMLElement).offsetWidth
  el.classList.add('flash')
}

/** Flash when the element arrives in view, not after the smooth scroll's tail. */
function flashOnSettle(el: Element | null) {
  if (!el) return
  let last: number | null = null
  let stable = 0
  let frames = 0
  const tick = () => {
    frames++
    const r = el.getBoundingClientRect()
    const vh = window.innerHeight || document.documentElement.clientHeight || 800
    const center = r.top + r.height / 2
    const inView = center > vh * 0.25 && center < vh * 0.75
    if (last !== null && Math.abs(r.top - last) < 0.5) stable++
    else stable = 0
    last = r.top
    if (inView || stable >= 2 || frames > 90) {
      flashEl(el)
      return
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

// ---- Diffs (the Files tab and inline tool diffs) -----------------------------

type Row = { t: ' ' | '-' | '+' | '~'; s: string }

/** A line diff by LCS. Hunks are capped server-side, so O(n·m) is fine. */
function diffLines(a: string, b: string): Row[] {
  const A = a ? a.split('\n') : []
  const B = b ? b.split('\n') : []
  const n = A.length
  const m = B.length
  const dp: number[][] = []
  for (let i = 0; i <= n; i++) dp.push(new Array<number>(m + 1).fill(0))
  const cell = (i: number, j: number) => dp[i]![j]!
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i]![j] = A[i] === B[j] ? cell(i + 1, j + 1) + 1 : Math.max(cell(i + 1, j), cell(i, j + 1))
  const rows: Row[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      rows.push({ t: ' ', s: A[i]! })
      i++
      j++
    } else if (cell(i + 1, j) >= cell(i, j + 1)) rows.push({ t: '-', s: A[i++]! })
    else rows.push({ t: '+', s: B[j++]! })
  }
  while (i < n) rows.push({ t: '-', s: A[i++]! })
  while (j < m) rows.push({ t: '+', s: B[j++]! })
  return rows
}

const DIFF_ROW_CAP = 60

/** Apply an edit to a file's running content, so a later write diffs against it. */
function applyEdit(s: string, oldStr: string, newStr: string): string {
  if (!oldStr) return s
  const i = s.indexOf(oldStr)
  return i < 0 ? s : s.slice(0, i) + newStr + s.slice(i + oldStr.length)
}

function editRows(e: FileEdit, prev: string): { rows: Row[]; next: string } {
  if (e.op === 'write') {
    const content = e.hunks[0]?.ins || ''
    return { rows: diffLines(prev, content), next: content }
  }
  let rows: Row[] = []
  let next = prev
  e.hunks.forEach((h, hi) => {
    if (hi) rows.push({ t: '~', s: '' })
    rows = rows.concat(diffLines(h.del, h.ins))
    if (next) next = applyEdit(next, h.del, h.ins)
  })
  return { rows, next }
}

function rowHtml(r: Row): string {
  if (r.t === '~') return '<div class="dl sep">⋯</div>'
  const cls = r.t === '+' ? 'add' : r.t === '-' ? 'del' : 'ctx'
  const gut = r.t === '+' ? '+' : r.t === '-' ? '−' : ' '
  return '<div class="dl ' + cls + '"><span class="dg">' + gut + '</span><span class="dt">' + esc(r.s) + '</span></div>'
}

function diffHtml(rows: Row[]): string {
  const head = rows.slice(0, DIFF_ROW_CAP).map(rowHtml).join('')
  const rest =
    rows.length > DIFF_ROW_CAP
      ? '<div class="dl-rest">' +
        rows.slice(DIFF_ROW_CAP).map(rowHtml).join('') +
        '</div><button class="fc-rows-more" type="button">+ ' +
        (rows.length - DIFF_ROW_CAP) +
        ' more lines</button>'
      : ''
  return '<div class="fc-diff">' + head + rest + '</div>'
}

/** The last two directories and the file name of a path, the name in bold. */
function shortPathHtml(p: string): string {
  const parts = String(p || '')
    .split('/')
    .filter(Boolean)
  const base = parts.length ? parts.pop()! : String(p || '')
  const dirs = parts.slice(-2)
  const prefix = (parts.length > dirs.length ? '…/' : '') + (dirs.length ? dirs.join('/') + '/' : '')
  return (
    (prefix ? '<span class="fc-dir">' + esc(prefix) + '</span>' : '') + '<span class="fc-base">' + esc(base) + '</span>'
  )
}

type PreparedEdit = FileEdit & { _first: boolean; _rows: Row[]; _add: number; _del: number; _narr: string }

/** Each edit's rows once, in order, each file's content carried along. */
function prepEdits(edits: FileEdit[], transcript: TranscriptTurn[]): PreparedEdit[] {
  const prevByFile: Record<string, string> = {}
  return edits.map((e) => {
    const first = !(e.path in prevByFile)
    const r = editRows(e, prevByFile[e.path] || '')
    prevByFile[e.path] = r.next
    let add = 0
    let del = 0
    for (const x of r.rows) {
      if (x.t === '+') add++
      else if (x.t === '-') del++
    }
    return { ...e, _first: first, _rows: r.rows, _add: add, _del: del, _narr: narrationFor(e, transcript) }
  })
}

/** The nearest assistant text at or before the edit, but after its prompt. */
function narrationFor(e: FileEdit, transcript: TranscriptTurn[]): string {
  const lo = e.userTurn >= 0 ? e.userTurn + 1 : 0
  for (let k = Math.min(e.turn, transcript.length - 1); k >= lo; k--) {
    const t = transcript[k]
    if (t && t.role === 'assistant' && t.text) return t.text
  }
  return ''
}

function groupBy<T>(items: T[], keyFn: (item: T) => string): Array<{ key: string; items: T[] }> {
  const order: string[] = []
  const map: Record<string, T[]> = {}
  for (const it of items) {
    const k = keyFn(it)
    if (!(k in map)) {
      map[k] = []
      order.push(k)
    }
    map[k]!.push(it)
  }
  return order.map((k) => ({ key: k, items: map[k]! }))
}

function editHtml(e: PreparedEdit, showNarr: boolean): string {
  const verb =
    e.op === 'write'
      ? e._first
        ? 'Created'
        : 'Rewrote'
      : e.op === 'multiedit'
        ? 'Edited · ' + e.hunks.length + ' hunks'
        : 'Edited'
  const stat = ' (+' + e._add + (e._del ? ' −' + e._del : '') + ')'
  const narr =
    showNarr && e._narr
      ? '<div class="fc-narr" title="' + esc(clipLine(e._narr, 600)) + '">▸ ' + esc(clipLine(e._narr, 240)) + '</div>'
      : ''
  const diff = e._rows.length
    ? diffHtml(e._rows)
    : '<div class="fc-noop">no textual change (or beyond the captured window)</div>'
  return (
    '<div class="fc-edit">' +
    narr +
    '<div class="fc-edit-h"><span class="fc-op">' +
    esc(verb) +
    stat +
    '</span></div>' +
    diff +
    '</div>'
  )
}

function fileCardHtml(path: string, edits: PreparedEdit[], bodyHtml: string, expanded = false): string {
  let add = 0
  let del = 0
  for (const e of edits) {
    add += e._add
    del += e._del
  }
  return (
    '<div class="fc-file' +
    (expanded ? '' : ' collapsed') +
    '" data-path="' +
    esc(path) +
    '"><button class="fc-head" type="button"><span class="fc-caret">▾</span><span class="fc-path" title="' +
    esc(path) +
    '">' +
    shortPathHtml(path) +
    '</span><span class="fc-stat"><span class="fc-add">+' +
    add +
    '</span> <span class="fc-del">−' +
    del +
    '</span> · ' +
    edits.length +
    ' edit' +
    (edits.length > 1 ? 's' : '') +
    '</span></button><div class="fc-body">' +
    bodyHtml +
    '</div></div>'
  )
}

function msgPreviewHtml(msg: string): string {
  const t = String(msg || '')
  if (!t) return '<span class="fc-pseg-empty">(work before the first prompt)</span>'
  if (t.length <= 200) return esc(t)
  return (
    '<span class="msg"><span class="msg-prev">' +
    esc(t.slice(0, 200)) +
    ' …</span><span class="msg-full">' +
    esc(t) +
    '</span></span><button class="msg-more" type="button">Show more ↓</button>'
  )
}

/** Within a file, each run of edits headed by the prompt that led to it. */
function promptSegmentsHtml(edits: PreparedEdit[], transcript: TranscriptTurn[]): string {
  return groupBy(edits, (e) => String(e.userTurn))
    .map((g) => {
      const ut = parseInt(g.key, 10)
      const msg = ut >= 0 && transcript[ut] ? transcript[ut]!.text : ''
      const jump =
        ut >= 0
          ? '<button class="fc-jump" type="button" data-u="' +
            ut +
            '" title="Open this prompt in the transcript">View in transcript →</button>'
          : ''
      let lastNarr = ''
      const body = g.items
        .map((e) => {
          const show = Boolean(e._narr) && e._narr !== lastNarr
          if (e._narr) lastNarr = e._narr
          return editHtml(e, show)
        })
        .join('')
      return (
        '<div class="fc-pseg"><div class="fc-pseg-h"><div class="fc-pseg-msg">' +
        msgPreviewHtml(msg) +
        '</div>' +
        jump +
        '</div>' +
        body +
        '</div>'
      )
    })
    .join('')
}

function filesHtml(edits: PreparedEdit[], transcript: TranscriptTurn[]): string {
  if (!edits.length) return '<div class="empty">No file changes in this session.</div>'
  const groups = groupBy(edits, (e) => e.path)
  const autoExpand = groups.length <= 3
  let totalAdd = 0
  let totalDel = 0
  for (const e of edits) {
    totalAdd += e._add
    totalDel += e._del
  }
  const bar =
    '<div class="fc-bar"><span class="fc-bar-stat"><b>' +
    groups.length +
    '</b> ' +
    (groups.length === 1 ? 'file' : 'files') +
    ' changed · <span class="fc-add">+' +
    totalAdd.toLocaleString('en-US') +
    '</span> <span class="fc-del">−' +
    totalDel.toLocaleString('en-US') +
    '</span></span>' +
    (groups.length > 1
      ? '<button class="btn fc-toggle-all" type="button">' + (autoExpand ? 'Collapse all' : 'Expand all') + '</button>'
      : '') +
    '</div>'
  return (
    bar + groups.map((g) => fileCardHtml(g.key, g.items, promptSegmentsHtml(g.items, transcript), autoExpand)).join('')
  )
}

// ---- The drawer --------------------------------------------------------------

/** Fill the drawer with one session. Returns what undoes it. */
// ---- Transcript blocks ------------------------------------------------------

/** One prompt of a thread: its global turn index, and its text. */
export type UserTurn = { i: number; text: string }
/** A turn, by its global index in the transcript. */
export type Item = { gi: number; t: TranscriptTurn }

/**
 * What a view of a thread adds to its turns, by global turn index: a run
 * page's markers (its prompts, and the simulated user's decisions).
 */
export interface TurnMarks {
  /** HTML to put before the turn (a divider). */
  before?: (i: number) => string
  /** A label over a prompt. */
  tag?: (i: number) => string
  /** Classes for the turn's block. */
  cls?: (i: number) => string
  /** HTML at the end of a prompt's block. */
  after?: (i: number) => string
  /** Prompts of the thread before these turns, so a window of it numbers them as the whole thread does. */
  promptsBefore?: number
}

/**
 * The transcript's blocks, as the drawer draws them: tool calls (their output,
 * diffs and errors), messages, a subagent's spawning call, and a thread's
 * turns (`scope`). Every error panel gets an anchor; `scope` collects a
 * thread's in `errSink`. `badge`, when given, adds HTML beside a call's name:
 * a replay's result marks the calls its environment answered.
 */
export function transcriptBlocks(subagents: SubagentInfo[], badge?: (tool: TranscriptTool) => string) {
  const subMeta: Record<string, SubagentInfo> = {}
  for (const sa of subagents) subMeta[sa.agentId] = sa
  const TOOLCAP = 4
  let errSeq = 0
  let errSink: string[] | null = null
  const CMD_COLLAPSE_LINES = 2

  function toolDiffHtml(hunks: { del: string; ins: string }[]): string {
    let rows: Row[] = []
    hunks.forEach((h, hi) => {
      if (hi) rows.push({ t: '~', s: '' })
      rows = rows.concat(diffLines(h.del, h.ins))
    })
    return diffHtml(rows)
  }

  function toolBlockHtml(tl: TranscriptTool): string {
    const agent = tl.agentId && subMeta[tl.agentId]
    const go = agent ? '<span class="tool-chip-go">view →</span>' : ''
    const attr = agent ? ' data-agent="' + esc(tl.agentId) + '"' : ''
    const errBadge = (tl.ok ? '' : '<span class="tool-badge err">error</span>') + (badge ? badge(tl) : '')
    let cmd = ''
    if (tl.command) {
      const lines = tl.command.split('\n')
      if (lines.length > CMD_COLLAPSE_LINES) {
        cmd =
          '<div class="tool-block-cmd collapsible"><pre class="tool-cmd-pre">' +
          esc(lines.slice(0, CMD_COLLAPSE_LINES).join('\n')) +
          '</pre><pre class="tool-cmd-full">' +
          esc(tl.command) +
          '</pre><button class="tool-cmd-toggle" type="button"><span class="tool-cmd-arrow" style="transform:rotate(90deg)">&#9654;</span> expand</button></div>'
      } else {
        cmd = '<div class="tool-block-cmd"><pre class="tool-cmd-pre">' + esc(tl.command) + '</pre></div>'
      }
    }
    let toolBody = ''
    let toggle = ''
    if (tl.fileDiffs && tl.fileDiffs.length) {
      toolBody =
        '<div class="tool-block-body"><div class="tool-file-diffs">' +
        tl.fileDiffs
          .map(
            (file) =>
              '<section class="tool-file-diff"><div class="tool-file-diff-path">' +
              esc(file.path) +
              '</div>' +
              toolDiffHtml(file.hunks) +
              '</section>',
          )
          .join('') +
        '</div></div>'
      toggle =
        '<button class="tool-out-toggle" type="button">diff' +
        (tl.fileDiffs.length > 1 ? ' · ' + tl.fileDiffs.length + ' files' : '') +
        '</button>'
    } else if (tl.hunks && tl.hunks.length) {
      toolBody = '<div class="tool-block-body">' + toolDiffHtml(tl.hunks) + '</div>'
      toggle = '<button class="tool-out-toggle" type="button">diff</button>'
    } else if (tl.output && tl.ok) {
      // A failed call shows its result in the error panel instead.
      toolBody = '<div class="tool-block-body"><pre class="tool-output-pre">' + esc(tl.output) + '</pre></div>'
      toggle = '<button class="tool-out-toggle" type="button">output</button>'
    }
    const row =
      '<div class="tool-block-row"' +
      attr +
      '><span class="tool-block-name">' +
      esc(tl.name) +
      '</span>' +
      errBadge +
      cmd +
      go +
      toggle +
      '</div>'
    let errPanel = ''
    if (!tl.ok && tl.error) {
      errSeq++
      const anchor = tl.idx != null ? String(tl.idx) : 's' + errSeq
      if (errSink) errSink.push(anchor)
      errPanel =
        '<div class="tx-error" id="txerr-' +
        anchor +
        '"><div class="tx-error-h">⚠ ' +
        esc(tl.name) +
        '</div><div class="tx-error-b">' +
        esc(tl.error) +
        '</div></div>'
    }
    return (
      '<div class="tool-block' +
      (tl.ok ? '' : ' err') +
      (agent ? ' agent' : '') +
      '"' +
      (tl.idx != null ? ' id="txtool-' + tl.idx + '"' : '') +
      '>' +
      row +
      toolBody +
      errPanel +
      '</div>'
    )
  }

  function toolsHtml(tools: TranscriptTool[]): string {
    const head = tools.slice(0, TOOLCAP).map(toolBlockHtml).join('')
    const restArr = tools.slice(TOOLCAP)
    const rest = restArr.length
      ? '<div class="tool-rest">' +
        restArr.map(toolBlockHtml).join('') +
        '</div><button class="tool-more" type="button" data-n="' +
        restArr.length +
        '">+ ' +
        restArr.length +
        ' more tool call' +
        (restArr.length > 1 ? 's' : '') +
        '</button>'
      : ''
    return '<div class="tools">' + head + rest + '</div>'
  }

  function spawnBlockHtml(sp: TranscriptTool): string {
    const m = subMeta[sp.agentId!] || ({} as Partial<SubagentInfo>)
    const lbl = (m.agentType || 'subagent') + (m.description ? ' · ' + m.description : '')
    return (
      '<button class="tx-spawn" type="button" id="txspawn-' +
      esc(sp.agentId) +
      '" data-agent="' +
      esc(sp.agentId) +
      '"><span class="tx-spawn-ico">🤖</span><span class="tx-spawn-lbl">Spawned subagent · ' +
      esc(lbl) +
      '</span><span class="tx-spawn-go">view transcript →</span></button>'
    )
  }

  const MSG_PREVIEW = 1200
  /** A message, collapsed to a preview when long; a reply as Markdown, a prompt as written. */
  function textBlock(text: string, md?: boolean): string {
    const tx = String(text || '')
    if (!tx) return ''
    const render = md ? renderMd : esc
    const cls = 'text' + (md ? ' md' : '')
    if (tx.length <= 2000) return '<div class="' + cls + '">' + render(tx) + '</div>'
    return (
      '<div class="' +
      cls +
      ' msg"><span class="msg-prev">' +
      render(tx.slice(0, MSG_PREVIEW)) +
      ' …</span><span class="msg-full">' +
      render(tx) +
      '</span></div><button class="msg-more" type="button">Show more ↓</button>'
    )
  }

  /** A reply's thinking, folded to a line; the toggle opens it as Markdown. */
  function thinkingHtml(text: string | undefined): string {
    if (!text) return ''
    return (
      '<div class="tx-thinking"><button class="tx-thinking-toggle" type="button">' +
      '<span class="tx-thinking-lbl">Thinking</span><span class="tx-thinking-prev">' +
      esc(clipLine(text, 240)) +
      '</span></button><div class="tx-thinking-body text md">' +
      renderMd(text) +
      '</div></div>'
    )
  }

  /**
   * One thread's turns. What a rewind left -- `abandoned`, which the server
   * decides from the conversation's ancestry -- is folded away and kept out
   * of the turn count and the outline. The mark says where the branch went
   * back to.
   */
  function renderScopeBlocks(
    items: Item[],
    isSub: boolean,
    marks: TurnMarks = {},
  ): { blocksHtml: string; userTurns: UserTurn[] } {
    const blocks: string[] = []
    // An abandoned run being gathered, and how many prompts are in it.
    let left: string[] = []
    let leftPrompts = 0
    const closeLeft = () => {
      if (!left.length) return
      const label = 'Abandoned branch · ' + leftPrompts + ' prompt' + (leftPrompts === 1 ? '' : 's')
      blocks.push(
        '<div class="tx-abandoned"><button class="tx-abandoned-toggle" type="button" data-label="' +
          esc(label) +
          '">' +
          esc(label) +
          ' · show</button><div class="tx-abandoned-body">' +
          left.join('') +
          '</div></div>',
      )
      left = []
      leftPrompts = 0
    }
    const put = (html: string, off: boolean) => {
      if (off) left.push(html)
      else {
        closeLeft()
        blocks.push(html)
      }
    }
    // Consecutive tool-only turns, shown as one run of calls; never across a
    // mark, or between turns the marks class differently. A turn with thinking
    // starts a run, its thinking at the head: the reason the calls changed
    // course, where nothing else says so.
    let run: TranscriptTool[] = []
    let runThinking = ''
    let runOff = false
    let runCls = ''
    const userTurns: UserTurn[] = []
    const clsOf = (i: number) => (marks.cls ? ' ' + marks.cls(i) : '')
    const flushRun = () => {
      if (run.length)
        put(
          '<div class="turn asst toolrun' +
            runCls +
            '"><div class="role">Tool calls · ' +
            run.length +
            '</div>' +
            thinkingHtml(runThinking) +
            toolsHtml(run) +
            '</div>',
          runOff,
        )
      run = []
      runThinking = ''
    }
    const markHtml = (tt: TranscriptTurn) => {
      if (tt.mark === 'history_branch' && tt.fork != null) {
        let k = -1
        for (let j = 0; j < userTurns.length; j++) if (userTurns[j]!.i <= tt.fork) k = j
        const to =
          k >= 0
            ? '<button class="tx-mark-jump" type="button" data-k="' +
              k +
              '">#' +
              (k + 1) +
              ' · ' +
              esc(clipLine(userTurns[k]!.text, 80)) +
              '</button>'
            : 'the start'
        return '<div class="tx-mark">Rewound to ' + to + ' · what follows continues from there</div>'
      }
      // A background task's mark says what it reported.
      const label = MARK_LABEL[tt.mark ?? ''] ?? tt.mark ?? ''
      return '<div class="tx-mark">' + esc(tt.text ? label + ' · ' + clipLine(tt.text, 200) : label) + '</div>'
    }
    for (const { gi: i, t: tt } of items) {
      const off = Boolean(tt.abandoned)
      const cls = clsOf(i)
      const before = marks.before ? marks.before(i) : ''
      if (run.length && (off !== runOff || cls !== runCls || before)) flushRun()
      if (before) put(before, false)
      if (!run.length) runCls = cls
      runOff = off
      const tools = tt.tools || []
      if (tt.role === 'user') {
        flushRun()
        const who = isSub ? 'Prompt' : 'You'
        let label: string
        if (off) {
          leftPrompts++
          label = who + ' · abandoned'
        } else {
          userTurns.push({ i, text: tt.text })
          label = who + '<span class="tnum">#' + (userTurns.length + (marks.promptsBefore ?? 0)) + '</span>'
        }
        const tag = marks.tag ? marks.tag(i) : ''
        put(
          '<div class="turn user' +
            cls +
            '" id="txt-' +
            i +
            '">' +
            (tag ? '<div class="tx-task-tag">' + esc(tag) + '</div>' : '') +
            '<div class="role">' +
            label +
            '</div>' +
            textBlock(tt.text) +
            (marks.after ? marks.after(i) : '') +
            '</div>',
          off,
        )
      } else if (tt.role === 'system') {
        flushRun()
        if (tt.mark) put(markHtml(tt), off)
      } else if (tt.text) {
        flushRun()
        put(
          '<div class="turn asst' +
            cls +
            '" id="txt-' +
            i +
            '"><div class="role">' +
            (isSub ? 'Subagent' : 'Assistant') +
            '</div>' +
            thinkingHtml(tt.thinking) +
            textBlock(tt.text, true) +
            (tools.length ? toolsHtml(tools) : '') +
            '</div>',
          off,
        )
      } else if (tools.length) {
        // A spawning call is its own banner, after the turn's thinking; the
        // rest fold into the run.
        const spawns = tools.filter((x) => x.agentId && subMeta[x.agentId])
        const keep = tools.filter((x) => !(x.agentId && subMeta[x.agentId]))
        if (spawns.length || tt.thinking) flushRun()
        if (spawns.length) {
          if (tt.thinking) put('<div class="turn asst toolrun' + cls + '">' + thinkingHtml(tt.thinking) + '</div>', off)
          for (const sp of spawns) put(spawnBlockHtml(sp), off)
        } else if (tt.thinking) {
          runThinking = tt.thinking
        }
        run = run.concat(keep)
      }
    }
    flushRun()
    closeLeft()
    return { blocksHtml: blocks.join(''), userTurns }
  }

  return {
    scope(items: Item[], isSub: boolean, sink: string[] | null, marks?: TurnMarks) {
      errSink = sink
      const out = renderScopeBlocks(items, isSub, marks)
      errSink = null
      return out
    },
    errCount: () => errSeq,
    subMeta,
  }
}

/**
 * Wire a rendered transcript's own controls: more tool calls, a long command,
 * a tool's output or diff, a long message, an abandoned branch. `changed`
 * runs after one opens or closes (the drawer's search counts what is shown).
 */
export function wireBlocks(root: HTMLElement, changed: () => void = () => {}): void {
  const all = (sel: string) => Array.from(root.querySelectorAll<HTMLElement>(sel))
  for (const b of all('.tool-more'))
    b.onclick = () => {
      const open = b.previousElementSibling?.classList.toggle('on')
      const n = Number(b.getAttribute('data-n'))
      b.textContent = open ? '– show fewer' : '+ ' + n + ' more tool call' + (n > 1 ? 's' : '')
    }
  for (const b of all('.tool-cmd-toggle'))
    b.onclick = (e) => {
      e.stopPropagation()
      const on = b.closest('.tool-block-cmd')?.classList.toggle('on')
      b.innerHTML = on
        ? '<span class="tool-cmd-arrow" style="transform:rotate(-90deg)">&#9654;</span> collapse'
        : '<span class="tool-cmd-arrow" style="transform:rotate(90deg)">&#9654;</span> expand'
      changed()
    }
  for (const b of all('.tool-block-body .fc-rows-more'))
    b.onclick = () => {
      b.previousElementSibling?.classList.add('on')
      b.style.display = 'none'
    }
  for (const b of all('.tool-out-toggle'))
    b.onclick = (e) => {
      e.stopPropagation()
      const tb = b.closest('.tool-block')?.querySelector('.tool-block-body')
      if (tb) b.classList.toggle('on', tb.classList.toggle('on'))
    }
  for (const b of all('.tx-abandoned-toggle'))
    b.onclick = () => {
      const on = b.parentElement?.classList.toggle('on')
      b.textContent = (b.getAttribute('data-label') || '') + (on ? ' · hide' : ' · show')
    }
  for (const b of all('.msg-more'))
    b.onclick = () => {
      const on = b.previousElementSibling?.classList.toggle('on')
      b.textContent = on ? 'Show less ↑' : 'Show more ↓'
      changed()
    }
  for (const b of all('.tx-thinking-toggle'))
    b.onclick = () => {
      b.parentElement?.classList.toggle('on')
      changed()
    }
}

export function renderSession(opts: DrawerOptions): () => void {
  const { drawer, body, detail: d } = opts
  const $ = <T extends Element = HTMLElement>(sel: string) => body.querySelector<T & Element>(sel) as T | null
  const $$ = <T extends Element = HTMLElement>(sel: string) =>
    Array.from(body.querySelectorAll<T & Element>(sel)) as T[]
  const byId = (id: string) => document.getElementById(id)
  const s = d.session
  const allTurns = d.transcript.turns
  const canReplay = s.runnable !== false && !s.synthetic
  const batchCount = opts.isSelected && (opts.selectedCount ?? 0) > 1 ? opts.selectedCount! : 0
  const tryLabel = batchCount ? `Try models or routing configs (${batchCount}) →` : 'Try models or routing configs →'
  const actionsHtml =
    '<div class="drawer-actions">' +
    (canReplay && opts.onToggleSelect
      ? '<button class="btn drawer-act' +
        (opts.isSelected ? ' on' : '') +
        '" type="button" data-toggle-select title="' +
        (opts.isSelected ? 'Remove from selection' : 'Select this session to compare models or routing configs') +
        '">' +
        (opts.isSelected ? 'Selected ✓' : '+ Select') +
        '</button>'
      : '') +
    (canReplay && opts.onTryModels
      ? '<button class="btn drawer-act primary" type="button" data-try-models>' + esc(tryLabel) + '</button>'
      : '') +
    '<button class="btn drawer-act" type="button" data-copy-link title="Copy direct link to this session">Copy link</button>' +
    '<button class="x" type="button" aria-label="Close" title="Close (Esc)" data-close>✕</button>' +
    '</div>'

  const headTop =
    '<div class="drawer-head-top"><h2 title="' +
    esc(s.firstPrompt || s.title || '') +
    '">' +
    esc(clipLine(s.title, 120) || 'Untitled session') +
    '</h2>' +
    actionsHtml +
    '</div>'

  const duration = formatSessionDuration(s.startedAt, s.endedAt)
  const spendText = formatSessionSpend(s.costUsd) + (s.costSource === 'import' && s.costUsd != null ? ' est.' : '')
  const metaParts: string[] = [esc(formatHarness(s.source))]
  if (s.costSource === 'import') metaParts.push('<span class="drawer-pill">Imported</span>')
  if (s.synthetic) {
    metaParts.push(
      '<span class="drawer-pill warn" title="Internal benchmark or background run">' + esc(s.synthetic) + '</span>',
    )
  }
  if (s.repo) {
    metaParts.push('<span class="num">' + esc(s.repo) + (s.branch ? ' (' + esc(s.branch) + ')' : '') + '</span>')
  } else if (s.cwd) {
    const shortDir = shortWorkingDir(s.cwd)
    if (shortDir) metaParts.push('<span class="num" title="' + esc(s.cwd) + '">' + esc(shortDir) + '</span>')
  }
  if (s.models.length) {
    const shownModels = s.models.slice(0, 2).join(', ') + (s.models.length > 2 ? ` +${s.models.length - 2}` : '')
    metaParts.push('<span title="' + esc(s.models.join(', ')) + '">' + esc(shownModels) + '</span>')
  }
  if (s.startedAt) metaParts.push(esc(formatSessionStarted(s.startedAt)))
  if (duration) metaParts.push(esc(duration))
  metaParts.push('<span class="num">' + esc(spendText) + '</span>')
  if (s.owner) metaParts.push(esc(s.owner.name || s.owner.email))
  const headMeta = '<div class="drawer-meta">' + metaParts.join('<span class="drawer-sep">·</span>') + '</div>'

  const fileCount = d.files
  const tabs =
    '<div class="drawer-tabs"><button class="dtab on" type="button" data-dtab="transcript">Transcript</button>' +
    (fileCount ? '<button class="dtab" type="button" data-dtab="files">Files (' + fileCount + ')</button>' : '') +
    '<button class="dtab" type="button" data-dtab="summary">Summary</button></div>'

  // Summary: consistent Title-Case labels, human timestamps/duration, formatted spend, agent, and repo context.
  const owner = s.owner
    ? s.owner.name && s.owner.name !== s.owner.email
      ? `${s.owner.name} (${s.owner.email})`
      : s.owner.email
    : '—'
  const t = s.tokens
  let sum = '<div class="kv">'
  sum += '<span class="k">Started</span><span class="num">' + esc(formatSessionStartedFull(s.startedAt)) + '</span>'
  sum += '<span class="k">Duration</span><span class="num">' + esc(duration ?? '—') + '</span>'
  sum +=
    '<span class="k">Spend</span><span class="num">' +
    esc(formatSessionSpend(s.costUsd)) +
    (s.costSource === 'import' && s.costUsd != null
      ? ' <span class="muted-note">(estimated from token counts)</span>'
      : '') +
    '</span>'
  sum +=
    '<span class="k">Source</span><span>' +
    (s.costSource === 'import' ? 'Imported transcript' : 'Captured via gateway') +
    '</span>'
  sum += '<span class="k">Owner</span><span>' + esc(owner) + '</span>'
  sum += '<span class="k">Agent</span><span>' + esc(formatHarness(s.source)) + '</span>'
  sum +=
    '<span class="k">Repository</span><span>' +
    (s.repo
      ? '<span class="num">' + esc(s.repo) + (s.branch ? ' · ' + esc(s.branch) : '') + '</span>'
      : s.cwd
        ? '<span class="num">' + esc(s.cwd) + '</span>'
        : '—') +
    '</span>'
  if (s.repo && s.cwd) {
    sum += '<span class="k">Directory</span><span class="num">' + esc(s.cwd) + '</span>'
  }
  sum += '<span class="k">Models</span><span>' + (s.models.length ? s.models.map(esc).join(', ') : '—') + '</span>'
  sum +=
    '<span class="k">Tool calls</span><span class="num">' +
    (s.nToolCalls != null ? s.nToolCalls.toLocaleString('en-US') : '—') +
    '</span>'
  sum +=
    '<span class="k">Tokens</span><span class="num">' +
    t.input.toLocaleString('en-US') +
    ' input · ' +
    t.output.toLocaleString('en-US') +
    ' output · ' +
    t.cacheRead.toLocaleString('en-US') +
    ' cache read · ' +
    (t.cacheCreate5m + t.cacheCreate1h).toLocaleString('en-US') +
    ' cache write</span>'
  sum += '</div>'
  sum += artifactChipsHtml(d.artifacts ?? [])

  const blocks = transcriptBlocks(d.transcript.subagents)
  const subMeta = blocks.subMeta

  // Scopes: the main thread first, then each subagent as first seen. Every turn
  // keeps its global index, which its `txt-<i>` anchor is.
  const scopeOrder = ['main']
  const scopeItems: Record<string, Item[]> = { main: [] }
  const scopeOfTurn: Record<number, string> = {}
  allTurns.forEach((tt, i) => {
    const key = tt.agentId || 'main'
    if (!(key in scopeItems)) {
      scopeItems[key] = []
      scopeOrder.push(key)
    }
    scopeItems[key]!.push({ gi: i, t: tt })
    scopeOfTurn[i] = key
  })

  type Scope = {
    key: string
    agentType?: string
    description?: string
    toolUseId?: string
    blocksHtml: string
    userTurns: UserTurn[]
    errIds: string[]
  }
  const scopes: Scope[] = scopeOrder.map((key) => {
    const errIds: string[] = []
    const r = blocks.scope(scopeItems[key]!, key !== 'main', errIds)
    const m: Partial<SubagentInfo> = key === 'main' ? {} : subMeta[key] || {}
    return {
      key,
      agentType: m.agentType,
      description: m.description,
      toolUseId: m.toolUseId,
      blocksHtml: r.blocksHtml,
      userTurns: r.userTurns,
      errIds,
    }
  })
  const scopeByKey: Record<string, Scope> = {}
  for (const sc of scopes) scopeByKey[sc.key] = sc
  const hasSub = scopeOrder.length > 1
  const errCount = blocks.errCount()

  let activeScope = 'main'
  let userTurns = scopeByKey.main!.userTurns
  let errIds = scopeByKey.main!.errIds

  function scopeBtnHtml(sc: Scope, extra: boolean): string {
    let lbl: string
    let ico = ''
    let title = ''
    if (sc.key === 'main') lbl = 'Main thread'
    else {
      ico = '🤖 '
      lbl = (sc.agentType || 'subagent') + (sc.description ? ' · ' + clipLine(sc.description, 36) : '')
      title = (sc.agentType || 'subagent') + (sc.description ? ': ' + sc.description : '')
    }
    const err = sc.errIds.length ? '<span class="tx-scope-err">⚠' + sc.errIds.length + '</span>' : ''
    return (
      '<button class="tx-scope-btn' +
      (sc.key === 'main' ? ' on' : '') +
      (extra ? ' tx-scope-extra' : '') +
      '" type="button" data-scope="' +
      esc(sc.key) +
      '" title="' +
      esc(title) +
      '">' +
      ico +
      esc(lbl) +
      err +
      '</button>'
    )
  }
  const SCOPE_SHOWN = 3
  const scopeExtra = scopes.length - SCOPE_SHOWN
  const moreBtn =
    scopeExtra > 0
      ? '<button class="tx-scope-more" type="button" data-more="+' +
        scopeExtra +
        ' more">+' +
        scopeExtra +
        ' more</button>'
      : ''
  const scopeBar = hasSub
    ? '<div class="tx-scopes' +
      (scopeExtra > 0 ? ' collapsed' : '') +
      '">' +
      scopes.map((sc, i) => scopeBtnHtml(sc, i >= SCOPE_SHOWN)).join('') +
      moreBtn +
      '</div>'
    : ''

  function outlineListHtml(uts: UserTurn[]): string {
    return uts.length
      ? uts
          .map(
            (u, k) =>
              '<button class="tx-ol-item" type="button" data-k="' +
              k +
              '" data-s="' +
              esc(clipLine(u.text, 300).toLowerCase()) +
              '"><span class="tx-ol-n">' +
              (k + 1) +
              '</span><span class="tx-ol-tx">' +
              esc(clipLine(u.text, 90)) +
              '</span></button>',
          )
          .join('')
      : '<div class="empty">No turns.</div>'
  }
  const OUTLINE_SEARCH_MIN = 10
  function outlineHtml(uts: UserTurn[]): string {
    const search =
      uts.length > OUTLINE_SEARCH_MIN
        ? '<div class="tx-ol-search"><input class="tx-ol-search-input" type="text" placeholder="Filter turns…" /></div>'
        : ''
    return search + '<div class="tx-ol-list">' + outlineListHtml(uts) + '</div>'
  }
  function filterOutline(q: string) {
    const list = $('.tx-ol-list')
    if (!list) return
    q = (q || '').trim().toLowerCase()
    let any = false
    for (const it of Array.from(list.querySelectorAll('.tx-ol-item'))) {
      const hit = !q || (it.getAttribute('data-s') || '').indexOf(q) >= 0
      it.classList.toggle('tx-ol-hide', !hit)
      if (hit) any = true
    }
    let none = list.querySelector<HTMLElement>('.tx-ol-none')
    if (!any && q) {
      if (!none) {
        none = document.createElement('div')
        none.className = 'empty tx-ol-none'
        none.textContent = 'No matching turns.'
        list.appendChild(none)
      }
      none.style.display = ''
    } else if (none) none.style.display = 'none'
  }

  const nav =
    '<div class="tx-nav"><div class="tx-nav-row">' +
    '<div class="tx-grp"><span class="tx-grp-lbl">Turn</span>' +
    '<button class="btn tx-turn-prev" type="button" title="Previous turn">‹</button>' +
    '<span class="tx-pos"><b class="tx-turn-pos">' +
    (userTurns.length ? 1 : 0) +
    '</b>/<span class="tx-turn-total">' +
    userTurns.length +
    '</span></span>' +
    '<button class="btn tx-turn-next" type="button" title="Next turn">›</button>' +
    '<div class="tx-ol-wrap"><button class="tx-ol-btn" type="button" title="Jump to a turn">▾</button>' +
    '<div class="tx-outline">' +
    outlineHtml(userTurns) +
    '</div></div></div>' +
    '<div class="tx-grp tx-search"><input class="tx-search-input" type="text" placeholder="Search transcript…" />' +
    '<div class="tx-search-results"><button class="btn tx-search-prev" type="button" title="Previous match (Shift+Enter)">‹</button>' +
    '<span class="tx-pos"><b class="tx-search-pos">0</b>/<span class="tx-search-total">0</span></span>' +
    '<button class="btn tx-search-next" type="button" title="Next match (Enter)">›</button>' +
    '<button class="btn tx-search-x" type="button" title="Clear (Esc)">×</button></div></div>' +
    (errCount
      ? '<div class="tx-grp tx-errs"><span class="tx-grp-lbl">⚠ Errors</span><button class="btn tx-err-prev" type="button">‹</button>' +
        '<span class="tx-pos"><b class="tx-err-pos">—</b>/<span class="tx-err-total">' +
        errIds.length +
        '</span></span><button class="btn tx-err-next" type="button">›</button></div>'
      : '') +
    '</div><div class="tx-now"></div></div>'

  function subPaneHeader(sc: Scope): string {
    if (sc.key === 'main') return ''
    const back = sc.toolUseId
      ? '<button class="tx-sub-back" type="button" data-agent="' + esc(sc.key) + '">↩ back to spawning call</button>'
      : ''
    return (
      '<div class="tx-sub-head"><span class="tx-spawn-ico">🤖</span> <b>' +
      esc(sc.agentType || 'subagent') +
      '</b>' +
      (sc.description ? ' <span class="tx-sub-desc">' + esc(sc.description) + '</span>' : '') +
      back +
      '</div>'
    )
  }
  const panesHtml = scopes
    .map(
      (sc) =>
        '<div class="tx-scope-pane' +
        (sc.key === 'main' ? ' on' : '') +
        '" data-scope="' +
        esc(sc.key) +
        '">' +
        subPaneHeader(sc) +
        (sc.blocksHtml || '<div class="empty">No turns.</div>') +
        '</div>',
    )
    .join('')

  const hasTx = allTurns.length > 0
  const txBody = hasTx ? panesHtml : '<div class="empty">No transcript stored.</div>'
  body.innerHTML =
    '<div class="drawer-head">' +
    headTop +
    headMeta +
    tabs +
    (hasTx ? scopeBar : '') +
    (hasTx ? nav : '') +
    '</div>' +
    '<div class="dpane" data-pane="summary">' +
    sum +
    '</div>' +
    (fileCount ? '<div class="dpane" data-pane="files"><div class="empty">Loading file changes…</div></div>' : '') +
    '<div class="dpane on" data-pane="transcript">' +
    txBody +
    '</div>'

  // Keep --head-h (the sticky header's height, for scroll margins) current.
  function syncHeadH() {
    const h = $('.drawer-head')
    if (h) drawer.style.setProperty('--head-h', h.offsetHeight + 'px')
  }
  // An error's tail is usually where it says what broke: park each panel there.
  function scrollErrPanels() {
    for (const el of $$('[data-pane="transcript"] .tx-error-b')) el.scrollTop = el.scrollHeight
  }

  let filesLoaded = false
  function showTab(name: string) {
    for (const x of $$('.dtab')) x.classList.toggle('on', x.getAttribute('data-dtab') === name)
    for (const p of $$('.dpane')) p.classList.toggle('on', p.getAttribute('data-pane') === name)
    $('.tx-nav')?.classList.toggle('on', name === 'transcript')
    $('.tx-scopes')?.classList.toggle('on', name === 'transcript')
    drawer.scrollTop = 0
    syncHeadH()
    if (name === 'files' && !filesLoaded) {
      filesLoaded = true
      loadFiles()
    }
    if (name === 'transcript')
      requestAnimationFrame(() => {
        spy()
        scrollErrPanels()
      })
  }
  function loadFiles() {
    opts.loadFiles().then(
      (edits) => {
        const pane = $('[data-pane="files"]')
        if (!pane) return
        const prepared = prepEdits(edits, allTurns)
        pane.innerHTML = filesHtml(prepared, allTurns)
        const cards = () => Array.from(pane.querySelectorAll<HTMLElement>('.fc-file'))
        const toggleAllBtn = pane.querySelector<HTMLElement>('.fc-toggle-all')
        const syncToggleAllLabel = () => {
          if (!toggleAllBtn) return
          const anyCollapsed = cards().some((c) => c.classList.contains('collapsed'))
          toggleAllBtn.textContent = anyCollapsed ? 'Expand all' : 'Collapse all'
        }
        if (toggleAllBtn) {
          toggleAllBtn.onclick = () => {
            const anyCollapsed = cards().some((c) => c.classList.contains('collapsed'))
            for (const c of cards()) c.classList.toggle('collapsed', !anyCollapsed)
            syncToggleAllLabel()
          }
        }
        for (const b of Array.from(pane.querySelectorAll<HTMLElement>('.fc-head')))
          b.onclick = () => {
            b.parentElement?.classList.toggle('collapsed')
            syncToggleAllLabel()
          }
        for (const b of Array.from(pane.querySelectorAll<HTMLElement>('.fc-rows-more')))
          b.onclick = () => {
            b.previousElementSibling?.classList.add('on')
            b.style.display = 'none'
          }
        for (const b of Array.from(pane.querySelectorAll<HTMLElement>('.fc-jump')))
          b.onclick = () => jumpToIntent(parseInt(b.getAttribute('data-u') || '-1', 10))
        for (const b of Array.from(pane.querySelectorAll<HTMLElement>('.msg-more')))
          b.onclick = () => {
            const on = b.previousElementSibling?.classList.toggle('on')
            b.textContent = on ? 'Show less ↑' : 'Show more ↓'
          }
      },
      () => {
        const pane = $('[data-pane="files"]')
        if (pane) pane.innerHTML = '<div class="empty">Could not load file changes.</div>'
      },
    )
  }
  /** From an edit, the prompt that led to it, in the thread that owns it. */
  function jumpToIntent(u: number) {
    showTab('transcript')
    if (u < 0) return
    switchScope(scopeOfTurn[u] || 'main')
    requestAnimationFrame(() => {
      const el = byId('txt-' + u)
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' })
        flashEl(el)
      }
    })
  }

  let copyTimer = 0
  const closeBtn = $('[data-close]')
  if (closeBtn) closeBtn.onclick = () => opts.onClose()
  const toggleSelectBtn = $('[data-toggle-select]')
  if (toggleSelectBtn && opts.onToggleSelect) toggleSelectBtn.onclick = () => opts.onToggleSelect!()
  const tryModelsBtn = $('[data-try-models]')
  if (tryModelsBtn && opts.onTryModels) tryModelsBtn.onclick = () => opts.onTryModels!()
  const copyLinkBtn = $('[data-copy-link]')
  if (copyLinkBtn) {
    copyLinkBtn.onclick = () => {
      const url = `${window.location.origin}${window.location.pathname}?win=all&session=${encodeURIComponent(s.id)}`
      void copyTextToClipboard(url).then((ok) => {
        if (ok) {
          copyLinkBtn.textContent = 'Copied ✓'
          window.clearTimeout(copyTimer)
          copyTimer = window.setTimeout(() => {
            copyLinkBtn.textContent = 'Copy link'
          }, 1600)
        } else {
          window.prompt('Copy link to this session:', url)
        }
      })
    }
  }
  for (const b of $$('.dtab')) b.onclick = () => showTab(b.getAttribute('data-dtab') || 'transcript')
  // The Summary's capped chip lists and inline artifact drill-ins.
  for (const b of $$('.chip-more'))
    b.onclick = () => {
      const open = b.previousElementSibling?.classList.toggle('on')
      b.textContent = open ? 'Show fewer ‹' : 'Show all ' + b.getAttribute('data-n') + ' ›'
    }
  for (const b of $$('.tag-drill'))
    b.onclick = () => {
      const id = b.getAttribute('data-drill-id') || ''
      const label = b.getAttribute('data-drill-label') || id
      const subtree = b.getAttribute('data-drill-subtree') === '1'
      if (id && opts.onDrillArtifact) opts.onDrillArtifact({ id, label, subtree })
    }
  const txPane = $('[data-pane="transcript"]')
  if (txPane) wireBlocks(txPane, () => refreshSearch())
  for (const b of $$('.tx-mark-jump')) b.onclick = () => jumpToTurn(Number(b.getAttribute('data-k')))

  // ---- Navigation: the turn stepper, scroll-spy, outline, error stepper ----
  let curTurn = 0
  // A jump sets the indicator itself; mute the spy for the smooth scroll.
  let spyMuted = false
  let muteTimer = 0
  function muteSpy() {
    spyMuted = true
    window.clearTimeout(muteTimer)
    muteTimer = window.setTimeout(() => {
      spyMuted = false
    }, 700)
  }
  function updateIndicator(k: number) {
    if (!userTurns.length) return
    curTurn = k
    const pos = $('.tx-turn-pos')
    if (pos) pos.textContent = String(k + 1)
    const now = $('.tx-now')
    if (now) now.textContent = '#' + (k + 1) + ' · ' + clipLine(userTurns[k]!.text, 130)
    for (const it of $$('.tx-ol-item')) it.classList.toggle('cur', it.getAttribute('data-k') === String(k))
  }
  function jumpToTurn(k: number) {
    if (!userTurns.length) return
    k = Math.max(0, Math.min(userTurns.length - 1, k))
    updateIndicator(k)
    muteSpy()
    const el = byId('txt-' + userTurns[k]!.i)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      flashEl(el)
    }
  }
  /** The last prompt whose top has passed under the sticky header. */
  function spy() {
    if (spyMuted) return
    const pane = $('[data-pane="transcript"]')
    if (!pane || !pane.classList.contains('on') || !userTurns.length) return
    const headEl = $('.drawer-head')
    const line = (headEl ? headEl.getBoundingClientRect().bottom : 0) + 20
    let cur = 0
    for (let k = 0; k < userTurns.length; k++) {
      const el = byId('txt-' + userTurns[k]!.i)
      if (el && el.getBoundingClientRect().top <= line) cur = k
      else break
    }
    if (drawer.scrollTop + drawer.clientHeight >= drawer.scrollHeight - 2) cur = userTurns.length - 1
    if (cur !== curTurn) updateIndicator(cur)
  }
  let spyRAF = 0
  const onScroll = () => {
    if (!spyRAF)
      spyRAF = requestAnimationFrame(() => {
        spyRAF = 0
        spy()
      })
  }
  drawer.addEventListener('scroll', onScroll)
  const tp = $('.tx-turn-prev')
  const tn = $('.tx-turn-next')
  if (tp) tp.onclick = () => jumpToTurn(curTurn - 1)
  if (tn) tn.onclick = () => jumpToTurn(curTurn + 1)

  const olBtn = $('.tx-ol-btn')
  const olPanel = $('.tx-outline')
  if (olBtn && olPanel)
    olBtn.onclick = () => {
      const open = olPanel.classList.toggle('on')
      olBtn.classList.toggle('on')
      if (open) $<HTMLInputElement>('.tx-ol-search-input')?.focus()
    }
  // Close the outline on a click outside it.
  const onDocDown = (e: MouseEvent) => {
    if (olPanel?.classList.contains('on') && !(e.target as Element).closest('.tx-ol-wrap')) {
      olPanel.classList.remove('on')
      olBtn?.classList.remove('on')
    }
  }
  document.addEventListener('mousedown', onDocDown)
  function wireOutline() {
    for (const it of $$('.tx-ol-item'))
      it.onclick = () => {
        olPanel?.classList.remove('on')
        olBtn?.classList.remove('on')
        jumpToTurn(parseInt(it.getAttribute('data-k') || '0', 10))
      }
    const si = $<HTMLInputElement>('.tx-ol-search-input')
    if (si) {
      si.oninput = () => filterOutline(si.value)
      si.onkeydown = (e) => {
        if (e.key === 'Enter') $('.tx-ol-item:not(.tx-ol-hide)')?.click()
        if (e.key === 'Escape') {
          e.stopPropagation()
          olPanel?.classList.remove('on')
          olBtn?.classList.remove('on')
          si.blur()
        }
      }
    }
  }
  wireOutline()
  if (userTurns.length) updateIndicator(0)

  /** Unfold an abandoned branch that `el` sits in. */
  function openAbandoned(el: Element) {
    const branch = el.closest('.tx-abandoned')
    if (branch && !branch.classList.contains('on')) branch.querySelector<HTMLElement>('.tx-abandoned-toggle')?.click()
  }

  /** Reveal an error panel, opening a collapsed run of calls if it sits in one. */
  function revealErr(anchor: string) {
    const el = byId('txerr-' + anchor)
    if (!el) return
    openAbandoned(el)
    const rest = el.closest('.tool-rest')
    if (rest && !rest.classList.contains('on')) {
      rest.classList.add('on')
      const mb = rest.nextElementSibling as HTMLElement | null
      if (mb && mb.classList.contains('tool-more')) mb.style.display = 'none'
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    flashOnSettle(el)
  }
  let errIdx = -1
  function gotoErr(next: number) {
    if (!errIds.length) return
    errIdx = ((next % errIds.length) + errIds.length) % errIds.length
    const pos = $('.tx-err-pos')
    if (pos) pos.textContent = String(errIdx + 1)
    revealErr(errIds[errIdx]!)
  }
  const ep = $('.tx-err-prev')
  const en = $('.tx-err-next')
  if (ep) ep.onclick = () => gotoErr(errIdx - 1)
  if (en) en.onclick = () => gotoErr(errIdx + 1)

  // ---- Search: on Enter, highlight and step through the active thread ----
  const SEARCH_MIN = 2
  const SEARCH_CAP = 100
  let searchMatches: HTMLElement[] = []
  let searchIdx = -1
  let searchCapped = false
  let lastSearched: string | null = null
  const searchInput = $<HTMLInputElement>('.tx-search-input')

  function updateSearchUI(pos: number, total: number) {
    const p = $('.tx-search-pos')
    if (p) p.textContent = String(pos)
    const tt = $('.tx-search-total')
    if (tt) tt.textContent = total + (searchCapped ? '+' : '')
  }
  function clearHighlights() {
    for (const m of $$('[data-pane="transcript"] .tx-hl')) {
      const parent = m.parentNode
      if (!parent) continue
      parent.replaceChild(document.createTextNode(m.textContent || ''), m)
      parent.normalize()
    }
    searchMatches = []
    searchIdx = -1
    searchCapped = false
  }
  function expandAncestors(el: Element) {
    openAbandoned(el)
    const tb = el.closest('.tool-block-body')
    if (tb && !tb.classList.contains('on')) {
      tb.classList.add('on')
      tb.parentElement?.querySelector('.tool-out-toggle')?.classList.add('on')
    }
    for (const sel of ['.msg', '.tx-thinking', '.tool-rest', '.dl-rest', '.tool-block-cmd.collapsible']) {
      const anc = el.closest(sel)
      if (anc && !anc.classList.contains('on')) anc.classList.add('on')
    }
  }
  function jumpToSearchMatch(idx: number) {
    if (!searchMatches.length) return
    if (searchIdx >= 0) searchMatches[searchIdx]?.classList.remove('active')
    searchIdx = ((idx % searchMatches.length) + searchMatches.length) % searchMatches.length
    const mark = searchMatches[searchIdx]!
    mark.classList.add('active')
    expandAncestors(mark)
    mark.scrollIntoView({ behavior: 'smooth', block: 'center' })
    updateSearchUI(searchIdx + 1, searchMatches.length)
  }
  function transcriptSearch(query: string) {
    clearHighlights()
    lastSearched = query
    const sg = $('.tx-search')
    if (query.length < SEARCH_MIN) {
      sg?.classList.remove('on')
      updateSearchUI(0, 0)
      return
    }
    sg?.classList.add('on')
    const pane = $('[data-pane="transcript"] .tx-scope-pane.on')
    if (!pane) return
    const lowerQ = query.toLowerCase()
    const qLen = query.length
    const walker = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const el = n.parentElement
        if (!el) return NodeFilter.FILTER_ACCEPT
        // Search the full text of a long message, a thinking or a command, never its preview.
        if (el.closest('.msg-prev, .tx-thinking-prev')) return NodeFilter.FILTER_REJECT
        if (el.closest('.tool-cmd-pre')) {
          const cmdWrap = el.closest('.tool-block-cmd.collapsible')
          if (cmdWrap && cmdWrap.querySelector('.tool-cmd-full')) return NodeFilter.FILTER_REJECT
        }
        return NodeFilter.FILTER_ACCEPT
      },
    })
    const textNodes: Node[] = []
    while (walker.nextNode()) textNodes.push(walker.currentNode)
    for (let ni = 0; ni < textNodes.length && searchMatches.length < SEARCH_CAP; ni++) {
      const node = textNodes[ni]!
      const lower = (node.textContent || '').toLowerCase()
      const offsets: number[] = []
      let idx = lower.indexOf(lowerQ)
      while (idx !== -1) {
        offsets.push(idx)
        idx = lower.indexOf(lowerQ, idx + qLen)
      }
      const nodeMarks: HTMLElement[] = []
      for (let k = offsets.length - 1; k >= 0; k--) {
        const range = document.createRange()
        range.setStart(node, offsets[k]!)
        range.setEnd(node, offsets[k]! + qLen)
        const mark = document.createElement('mark')
        mark.className = 'tx-hl'
        range.surroundContents(mark)
        nodeMarks.unshift(mark)
      }
      searchMatches = searchMatches.concat(nodeMarks)
    }
    searchCapped = searchMatches.length >= SEARCH_CAP
    updateSearchUI(searchMatches.length ? 1 : 0, searchMatches.length)
    if (searchMatches.length) jumpToSearchMatch(0)
  }
  let searchTimer = 0
  function refreshSearch() {
    const q = searchInput?.value.trim()
    if (q) transcriptSearch(q)
  }
  if (searchInput) {
    searchInput.oninput = () => {
      window.clearTimeout(searchTimer)
      const q = searchInput.value.trim()
      if (!q) {
        transcriptSearch('')
        return
      }
      searchTimer = window.setTimeout(() => transcriptSearch(q), 180)
    }
    searchInput.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        window.clearTimeout(searchTimer)
        const q = searchInput.value.trim()
        if (q !== lastSearched) transcriptSearch(q)
        else if (searchMatches.length) jumpToSearchMatch(searchIdx + (e.shiftKey ? -1 : 1))
      }
      if (e.key === 'Escape') {
        e.stopPropagation()
        window.clearTimeout(searchTimer)
        searchInput.value = ''
        transcriptSearch('')
        searchInput.blur()
      }
    }
  }
  const spBtn = $('.tx-search-prev')
  const snBtn = $('.tx-search-next')
  const sxBtn = $('.tx-search-x')
  if (spBtn) spBtn.onclick = () => jumpToSearchMatch(searchIdx - 1)
  if (snBtn) snBtn.onclick = () => jumpToSearchMatch(searchIdx + 1)
  if (sxBtn)
    sxBtn.onclick = () => {
      window.clearTimeout(searchTimer)
      if (searchInput) searchInput.value = ''
      transcriptSearch('')
    }

  // ---- Subagent threads: switch, open from a spawning call, link back ----
  function switchScope(key: string) {
    if (!scopeByKey[key]) key = 'main'
    if (key === activeScope) return
    activeScope = key
    userTurns = scopeByKey[key]!.userTurns
    errIds = scopeByKey[key]!.errIds
    errIdx = -1
    curTurn = 0
    window.clearTimeout(searchTimer)
    if (searchInput) searchInput.value = ''
    clearHighlights()
    updateSearchUI(0, 0)
    for (const b of $$('.tx-scope-btn')) b.classList.toggle('on', b.getAttribute('data-scope') === key)
    // Reveal a collapsed pill list if the active thread's pill is tucked away.
    const sb = $('.tx-scopes')
    const activeBtn = $('.tx-scope-btn.on')
    if (sb && sb.classList.contains('collapsed') && activeBtn && activeBtn.classList.contains('tx-scope-extra')) {
      sb.classList.remove('collapsed')
      const mb = $('.tx-scope-more')
      if (mb) mb.textContent = 'show less'
    }
    for (const p of $$('.tx-scope-pane')) p.classList.toggle('on', p.getAttribute('data-scope') === key)
    const tt = $('.tx-turn-total')
    if (tt) tt.textContent = String(userTurns.length)
    const et = $('.tx-err-total')
    if (et) et.textContent = String(errIds.length)
    const ep2 = $('.tx-err-pos')
    if (ep2) ep2.textContent = '—'
    if (olPanel) olPanel.innerHTML = outlineHtml(userTurns)
    wireOutline()
    drawer.scrollTop = 0
    if (userTurns.length) updateIndicator(0)
    else {
      const pos = $('.tx-turn-pos')
      if (pos) pos.textContent = '0'
      const now = $('.tx-now')
      if (now) now.textContent = ''
    }
    syncHeadH()
  }
  for (const b of $$('.tx-scope-btn')) b.onclick = () => switchScope(b.getAttribute('data-scope') || 'main')
  const scopeMoreEl = $('.tx-scope-more')
  if (scopeMoreEl)
    scopeMoreEl.onclick = () => {
      const sb = $('.tx-scopes')
      if (!sb) return
      const collapsed = sb.classList.toggle('collapsed')
      scopeMoreEl.textContent = collapsed ? scopeMoreEl.getAttribute('data-more') || '' : 'show less'
      syncHeadH()
    }
  for (const b of $$('.tx-spawn, .tool-block.agent .tool-block-row'))
    b.onclick = (e) => {
      e.stopPropagation()
      switchScope(b.getAttribute('data-agent') || 'main')
    }
  // Back to the call that spawned a subagent, in whichever thread made it --
  // enterprise's goes to the main thread, which a subagent's own spawn is not
  // in -- and whether it is a banner or a row in a message.
  for (const b of $$('.tx-sub-back'))
    b.onclick = () => {
      const agent = b.getAttribute('data-agent') || ''
      const call = $$('.tx-spawn, .tool-block.agent .tool-block-row').find(
        (el) => el.getAttribute('data-agent') === agent,
      )
      switchScope(call?.closest('.tx-scope-pane')?.getAttribute('data-scope') || 'main')
      requestAnimationFrame(() => {
        if (!call) return
        call.scrollIntoView({ behavior: 'smooth', block: 'center' })
        flashEl(call.closest('.tx-spawn, .tool-block'))
      })
    }

  showTab(hasTx ? 'transcript' : 'summary')

  return () => {
    drawer.removeEventListener('scroll', onScroll)
    document.removeEventListener('mousedown', onDocDown)
    window.clearTimeout(muteTimer)
    window.clearTimeout(searchTimer)
    window.clearTimeout(copyTimer)
    if (spyRAF) cancelAnimationFrame(spyRAF)
    body.innerHTML = ''
  }
}
