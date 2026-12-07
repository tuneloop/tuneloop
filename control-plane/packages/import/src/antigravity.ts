/**
 * Parse an Antigravity (`antigravity-jsonl`) session bundle (`transcript.jsonl`,
 * optional `meta.json`, optional `subagents/<id>.jsonl`) into a conformed
 * `Document`.
 */
import { createHash } from 'node:crypto'
import { isPromptText } from '@tuneloop/cp-store/session-doc'
import type {
  AssistantMessage,
  CanonicalAction,
  ContentBlock,
  Document,
  Event,
  GitStart,
  SubagentMeta,
  TokenUsage,
  ToolCall,
  UserMessage,
} from './document'
import type { SessionBundle } from './enterprise/adapters/bundle'
import { cameBack, markOpeners } from './openers'

interface SubagentDescriptor {
  conversationId: string
  parentId?: string
  typeName?: string
  role?: string
  spawnStepIndex?: number
  workspaceUris?: string[]
}

interface BundleMeta {
  sessionId?: string
  cwd?: string | null
  cwds?: string[]
  repo?: string | null
  remote?: string | null
  branch?: string | null
  commit?: string | null
  subagents?: SubagentDescriptor[]
}

interface TranscriptStep {
  step_index?: number
  source?: string
  type?: string
  status?: string
  created_at?: string
  content?: string
  model?: string
  input_tokens?: number
  cache_read_tokens?: number
  output_tokens?: number
  thinking?: string
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>
}

/** Normalize Antigravity effort-suffixed model IDs (`gemini-4-carbon-high` ->
 * `gemini-4-carbon`) while preserving catalog models ending in `-max` (`qwen3.8-max`). */
export function normalizeAntigravityModel(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const stripped = trimmed.replace(/-(?:none|minimal|low|medium|high|xhigh|thinking)$/i, '')
  if (stripped !== trimmed) return stripped
  if (/^(?:gemini|claude|gpt)-.*-max$/i.test(trimmed)) {
    return trimmed.replace(/-max$/i, '')
  }
  return trimmed
}

/** Decode double-JSON-encoded values in compact `transcript.jsonl` `tool_calls[].args`
 * while leaving native `transcript_full.jsonl` values (including JSON file `Content` strings) intact. */
function decodeArgs(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {}
  const entries = Object.entries(raw)
  if (entries.length === 0) return {}
  const decoded: Record<string, unknown> = {}
  for (const [key, val] of entries) {
    if (typeof val !== 'string') return { ...raw }
    const t = val.trim()
    const looksJson =
      (t.startsWith('"') && t.endsWith('"')) ||
      (t.startsWith('[') && t.endsWith(']')) ||
      (t.startsWith('{') && t.endsWith('}')) ||
      t === 'true' ||
      t === 'false' ||
      t === 'null' ||
      /^-?\d+(?:\.\d+)?$/.test(t)
    if (!looksJson) return { ...raw }
    try {
      decoded[key] = JSON.parse(t)
    } catch {
      return { ...raw }
    }
  }
  return decoded
}

/** Strip leading `Created At: ...\nCompleted At: ...\n` lines from a `GENERIC` step output. */
function stripGenericTimestamps(raw: string): string {
  return raw.replace(/^Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?/, '')
}

function unwrapUserRequest(raw: string): string {
  const start = raw.indexOf('<USER_REQUEST>')
  if (start >= 0) {
    const after = raw.slice(start + '<USER_REQUEST>'.length)
    const end = after.indexOf('</USER_REQUEST>')
    if (end >= 0) return after.slice(0, end).replace(/^\r?\n|\r?\n$/g, '')
  }
  return raw
}

function unwrapSubagentBriefing(raw: string): string | null {
  const start = raw.indexOf('<SYSTEM_MESSAGE>')
  if (start < 0) return null
  const after = raw.slice(start + '<SYSTEM_MESSAGE>'.length)
  const end = after.indexOf('</SYSTEM_MESSAGE>')
  const inner = end >= 0 ? after.slice(0, end) : after
  const senderMatch = /\[Message\][^\n]*\bsender=([^\s]+)/.exec(inner)
  if (!senderMatch?.[1] || senderMatch[1].includes('/')) return null
  const contentIdx = inner.indexOf('content=')
  if (contentIdx < 0) return null
  const text = inner.slice(contentIdx + 'content='.length).trim()
  return text || null
}

function skillRead(path: string): string | null {
  const normalized = path.replace(/\\/g, '/')
  if (!normalized.startsWith('skills/') && !normalized.includes('/skills/')) return null
  const m = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/.exec(normalized)
  return m?.[1] ?? null
}

function mapAntigravityAction(
  toolName: string,
  input: Record<string, unknown>,
): { action: CanonicalAction; name: string; target: { paths?: string[]; command?: string } } {
  const str = (k: string): string | undefined => {
    const v = input[k]
    return typeof v === 'string' && v.length > 0 ? v : undefined
  }
  const filePath = str('Path') ?? str('TargetFile') ?? str('AbsolutePath') ?? str('path') ?? str('file_path')
  const pathsTarget = filePath ? { paths: [filePath] } : {}

  if (toolName.startsWith('mcp__') || toolName.startsWith('mcp_')) {
    return { action: 'mcp_call', name: toolName, target: {} }
  }
  switch (toolName) {
    case 'write_file':
    case 'write_to_file':
    case 'edit_file':
    case 'sed_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return { action: 'file_write', name: toolName, target: pathsTarget }
    case 'read_file':
    case 'view_file': {
      const skill = filePath ? skillRead(filePath) : null
      if (skill) return { action: 'skill', name: skill, target: {} }
      return { action: 'file_read', name: toolName, target: pathsTarget }
    }
    case 'run_command': {
      const cmd = str('CommandLine') ?? str('command')
      return { action: 'shell', name: toolName, target: cmd ? { command: cmd } : {} }
    }
    case 'manage_task': {
      const action = str('Action')
      const taskId = str('TaskId')
      const cmd = action ? (taskId ? `manage_task ${action} ${taskId}` : `manage_task ${action}`) : undefined
      return { action: 'shell', name: toolName, target: cmd ? { command: cmd } : {} }
    }
    case 'grep_search':
    case 'find_by_name':
    case 'list_dir':
    case 'code_search':
    case 'view_file_outline':
    case 'view_code_item': {
      const sp = str('SearchPath') ?? str('SearchDirectory') ?? str('DirectoryPath') ?? str('File') ?? filePath
      return { action: 'search', name: toolName, target: sp ? { paths: [sp] } : {} }
    }
    case 'invoke_subagent':
    case 'run_workflow':
    case 'swarm':
      return { action: 'task_spawn', name: toolName, target: {} }
    case 'update_steps':
      return { action: 'todo', name: toolName, target: {} }
    case 'search_web':
    case 'read_url_content':
      return { action: 'web', name: toolName, target: {} }
    case 'call_mcp_tool':
    case 'list_resources':
    case 'read_resource':
      return { action: 'mcp_call', name: toolName, target: {} }
    default:
      return { action: 'other', name: toolName, target: {} }
  }
}

function parseSteps(jsonlText: string): TranscriptStep[] {
  const steps: TranscriptStep[] = []
  for (const raw of jsonlText.split('\n')) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    try {
      steps.push(JSON.parse(trimmed) as TranscriptStep)
    } catch {
      // skip malformed line
    }
  }
  return steps
}

function parseThread(
  convId: string,
  steps: TranscriptStep[],
  subagent: boolean,
): {
  events: Event[]
  toolCalls: ToolCall[]
  models: string[]
  tokens: TokenUsage
  timestamps: string[]
} {
  const events: Event[] = []
  const toolCalls: ToolCall[] = []
  const models: string[] = []
  const tokens: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheCreate5m: 0, cacheCreate1h: 0 }
  const timestamps: string[] = []
  const base = subagent ? { isSidechain: true, agentId: convId } : { isSidechain: false }

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    const stepIdx = step.step_index ?? i
    const ts = typeof step.created_at === 'string' && step.created_at ? step.created_at : undefined
    if (ts) timestamps.push(ts)

    if (step.type === 'USER_INPUT' && typeof step.content === 'string') {
      const text = unwrapUserRequest(step.content)
      if (!text.trim()) continue
      const msg: UserMessage = {
        kind: 'user',
        uuid: `${convId}:step-${stepIdx}`,
        ...(ts ? { ts } : {}),
        ...base,
        text,
        blocks: [{ type: 'text', text }],
      }
      events.push(msg)
      continue
    }

    if (step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
      if (subagent && i === 0) {
        const briefing = unwrapSubagentBriefing(step.content)
        const text = briefing ?? step.content
        events.push({
          kind: 'user',
          uuid: `${convId}:step-${stepIdx}`,
          ...(ts ? { ts } : {}),
          ...base,
          text,
          blocks: [{ type: 'text', text }],
        })
        continue
      }
      events.push({
        kind: 'user',
        uuid: `${convId}:step-${stepIdx}`,
        ...(ts ? { ts } : {}),
        ...base,
        text: step.content,
        blocks: [{ type: 'text', text: step.content }],
      })
      continue
    }

    if (step.type === 'CHECKPOINT') {
      tokens.input += Math.max(0, step.input_tokens ?? 0)
      tokens.cacheRead += Math.max(0, step.cache_read_tokens ?? 0)
      tokens.output += Math.max(0, step.output_tokens ?? 0)
      const text = typeof step.content === 'string' && step.content ? step.content : undefined
      events.push({
        kind: 'system',
        uuid: `${convId}:step-${stepIdx}`,
        ...(ts ? { ts } : {}),
        ...base,
        subtype: 'compact_boundary',
        ...(text ? { text } : {}),
      })
      continue
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const rawCalls = Array.isArray(step.tool_calls) ? step.tool_calls : []
      const genericSteps: TranscriptStep[] = []
      while (genericSteps.length < rawCalls.length && steps[i + 1]?.type === 'GENERIC') {
        i++
        genericSteps.push(steps[i]!)
      }

      // A failed streaming attempt that never ran its tools is retried on the next step.
      if (step.status === 'ERROR' && genericSteps.length === 0) {
        continue
      }

      const blocks: ContentBlock[] = []
      if (typeof step.thinking === 'string' && step.thinking.trim()) {
        blocks.push({ type: 'thinking', text: step.thinking.trim() })
      }
      if (typeof step.content === 'string' && step.content) {
        blocks.push({ type: 'text', text: step.content })
      }

      const resultBlocks: ContentBlock[] = []
      let resultTs = ts

      rawCalls.forEach((call, callIdx) => {
        const toolName = typeof call.name === 'string' && call.name ? call.name : 'tool'
        const input = decodeArgs(call.args)
        const callId = `${convId}:call-${stepIdx}-${callIdx}`
        blocks.push({ type: 'tool_use', id: callId, name: toolName, input })

        const gen = genericSteps[callIdx]
        if (gen?.created_at) {
          resultTs = gen.created_at
          timestamps.push(gen.created_at)
        }
        const output = typeof gen?.content === 'string' ? stripGenericTimestamps(gen.content) : ''
        const isError =
          gen?.status === 'ERROR' ||
          /^Encountered error in tool execution:/m.test(output) ||
          /^Command exited with code [1-9]\d*\./m.test(output)

        resultBlocks.push({
          type: 'tool_result',
          toolUseId: callId,
          isError,
          content: output,
        })

        const mapped = mapAntigravityAction(toolName, input)
        toolCalls.push({
          id: callId,
          name: mapped.name,
          action: mapped.action,
          input,
          target: mapped.target,
          result: { ok: !isError, isError, raw: output },
          isSidechain: subagent,
          ...(ts ? { ts } : {}),
        })
      })

      const model = normalizeAntigravityModel(step.model)
      const usage: TokenUsage = {
        input: Math.max(0, step.input_tokens ?? 0),
        cacheRead: Math.max(0, step.cache_read_tokens ?? 0),
        output: Math.max(0, step.output_tokens ?? 0),
        cacheCreate5m: 0,
        cacheCreate1h: 0,
      }

      const reply: AssistantMessage = {
        kind: 'assistant',
        uuid: `${convId}:step-${stepIdx}`,
        ...(ts ? { ts } : {}),
        ...base,
        ...(model ? { model } : {}),
        blocks,
        usage,
      }

      if (cameBack(reply)) {
        if (model && !models.includes(model)) models.push(model)
        tokens.input += usage.input
        tokens.cacheRead += usage.cacheRead
        tokens.output += usage.output
        events.push(reply)
        if (resultBlocks.length > 0) {
          events.push({
            kind: 'user',
            uuid: `${convId}:step-${stepIdx}-results`,
            ...(resultTs ? { ts: resultTs } : {}),
            ...base,
            text: '',
            blocks: resultBlocks,
          })
        }
      }
    }
  }

  markOpeners(events, subagent, (m) =>
    subagent
      ? m.blocks.some((b) => b.type === 'text' && b.text.trim() !== '')
      : m.blocks.some((b) => b.type === 'text' && isPromptText(b.text)),
  )
  return { events, toolCalls, models, tokens, timestamps }
}

function linkSubagents(
  childThreads: Array<{ id: string; firstAsk: string | null }>,
  descriptors: SubagentDescriptor[],
  allCalls: ToolCall[],
): SubagentMeta[] {
  const spawns = allCalls.filter((c) => c.action === 'task_spawn')
  const descById = new Map(descriptors.map((d) => [d.conversationId, d]))
  const used = new Set<string>()

  return childThreads.map(({ id, firstAsk }) => {
    const desc = descById.get(id)
    const named = spawns.find((c) => !used.has(c.id) && typeof c.result.raw === 'string' && c.result.raw.includes(id))
    const prompted =
      named ??
      spawns.find((c) => {
        if (used.has(c.id) || !firstAsk) return false
        const inp = (c.input && typeof c.input === 'object' ? c.input : {}) as Record<string, unknown>
        const p = typeof inp.Prompt === 'string' ? inp.Prompt : typeof inp.prompt === 'string' ? inp.prompt : ''
        return p.trim().length > 0 && firstAsk.includes(p.trim())
      })
    if (prompted) used.add(prompted.id)

    const inp = (prompted?.input && typeof prompted.input === 'object' ? prompted.input : {}) as Record<string, unknown>
    const agentType = desc?.typeName ?? (typeof inp.TypeName === 'string' && inp.TypeName ? inp.TypeName : undefined)
    const description =
      desc?.role ??
      (typeof inp.Role === 'string' && inp.Role
        ? inp.Role
        : typeof inp.Description === 'string' && inp.Description
          ? inp.Description
          : undefined)

    return {
      agentId: id,
      ...(agentType ? { agentType } : {}),
      ...(description ? { description } : {}),
      ...(prompted ? { toolUseId: prompted.id } : {}),
    }
  })
}

export function buildAntigravity(bundle: SessionBundle): Document[] {
  const primary = bundle.files.find((f) => f.name === bundle.primary)
  if (!primary) return []

  const metaFile = bundle.files.find((f) => f.name === 'meta.json')
  let meta: BundleMeta = {}
  if (metaFile) {
    try {
      meta = (JSON.parse(metaFile.content) as BundleMeta) ?? {}
    } catch {
      meta = {}
    }
  }

  const sessionId = meta.sessionId || bundle.sessionKey || bundle.primary.replace(/\.jsonl$/, '')
  const mainParsed = parseThread(sessionId, parseSteps(primary.content), false)

  const events: Event[] = [...mainParsed.events]
  const toolCalls: ToolCall[] = [...mainParsed.toolCalls]
  const models: string[] = [...mainParsed.models]
  const tokens: TokenUsage = { ...mainParsed.tokens }
  const timestamps: string[] = [...mainParsed.timestamps]

  const childFiles = bundle.files
    .filter((f) => f.name.startsWith('subagents/') && f.name.endsWith('.jsonl'))
    .sort((a, b) => a.name.localeCompare(b.name))

  const childThreads: Array<{ id: string; firstAsk: string | null }> = []
  for (const cf of childFiles) {
    const childId = cf.name.slice('subagents/'.length).replace(/\.jsonl$/, '')
    const parsed = parseThread(childId, parseSteps(cf.content), true)
    if (parsed.events.length === 0) continue
    const firstUser = parsed.events.find((e): e is UserMessage => e.kind === 'user')
    childThreads.push({ id: childId, firstAsk: firstUser?.text ?? null })
    events.push(...parsed.events)
    toolCalls.push(...parsed.toolCalls)
    for (const m of parsed.models) if (!models.includes(m)) models.push(m)
    tokens.input += parsed.tokens.input
    tokens.cacheRead += parsed.tokens.cacheRead
    tokens.output += parsed.tokens.output
    timestamps.push(...parsed.timestamps)
  }

  if (events.length === 0) return []

  timestamps.sort()
  const startedAt = timestamps[0]
  const endedAt = timestamps[timestamps.length - 1]
  const subagents =
    childThreads.length > 0
      ? linkSubagents(childThreads, Array.isArray(meta.subagents) ? meta.subagents : [], toolCalls)
      : undefined

  const cwd = meta.cwd || undefined
  const gitStart: GitStart | undefined = cwd
    ? {
        source: 'working_directory',
        cwd,
        ...(meta.remote ? { remote: meta.remote } : {}),
        ...(meta.branch ? { branch: meta.branch } : {}),
        ...(meta.commit && /^[0-9a-f]{7,40}$/i.test(meta.commit) ? { commit: meta.commit } : {}),
      }
    : undefined

  const contentHash = createHash('sha256')
    .update(bundle.files.map((f) => `${f.name}\0${f.content}`).join('\0'))
    .digest('hex')

  return [
    {
      id: `antigravity:${sessionId}`,
      sessionId,
      source: 'antigravity',
      provider: 'google',
      project: {
        ...(cwd ? { cwd } : {}),
        ...(meta.repo ? { repo: meta.repo } : {}),
        ...(meta.branch ? { branch: meta.branch } : {}),
      },
      ...(startedAt ? { startedAt } : {}),
      ...(endedAt ? { endedAt } : {}),
      models,
      tokens,
      events,
      toolCalls,
      ...(subagents ? { subagents } : {}),
      ...(gitStart ? { git: { start: gitStart } } : {}),
      raw: { path: bundle.primary, contentHash },
    },
  ]
}
