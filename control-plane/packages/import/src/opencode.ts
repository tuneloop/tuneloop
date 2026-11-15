/**
 * OpenCode sessions, as the readers read them.
 *
 * OpenCode keeps every session in one SQLite database, and plugin-setup uploads each session's rows as they are
 * (`opencode-raw`: the session row, its messages, their parts). They are loaded into a database in memory so that
 * enterprise's adapter reads them with its own queries: a subagent's session folds into its parent's, its events the
 * subagent's (`agentId`, the child session's id).
 *
 * The adapter makes an event of each user or assistant message, in its query's order, and keeps no message's id.
 * Reading each session's messages again with that query names what the developer sent by its message (`msg_…`),
 * and leaves out a reply the provider refused. Every user message OpenCode records is one the developer sent, or,
 * in a subagent's session, the task the subagent was given.
 */
import { DatabaseSync } from 'node:sqlite'
import type { Document, Event } from './document'
import { messagesFor, type OcDb, type OcMessage, type OcPart, type OcSession } from './enterprise/adapters/opencode/db'
import type * as E from './enterprise/core/model'
import { event, toolCall } from './event'
import { cameBack, markOpeners } from './openers'

/** One session as plugin-setup uploads it: its row (the workspace's branch joined in), its messages, their parts. */
export interface OpencodeUpload {
  session: OcSession
  messages: OcMessage[]
  parts: OcPart[]
}

/** The tables the adapter's queries read, with the columns they read. */
const SCHEMA = `
  CREATE TABLE workspace (id TEXT PRIMARY KEY, branch TEXT);
  CREATE TABLE session (
    id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, agent TEXT, model TEXT, version TEXT, cost REAL,
    tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER,
    tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER, workspace_id TEXT);
  CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
  CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`

/** The uploads as an OpenCode database. */
export function load(uploads: OpencodeUpload[]): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  const workspace = db.prepare('INSERT INTO workspace (id, branch) VALUES (?, ?)')
  const session = db.prepare(
    `INSERT INTO session (id, parent_id, directory, title, agent, model, version, cost, tokens_input, tokens_output,
       tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated, workspace_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const message = db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)')
  const part = db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)')
  for (const { session: s, messages, parts } of uploads) {
    if (s.branch !== null) workspace.run(s.id, s.branch)
    session.run(
      s.id,
      s.parent_id,
      s.directory,
      s.title,
      s.agent,
      s.model,
      s.version,
      s.cost,
      s.tokens_input,
      s.tokens_output,
      s.tokens_reasoning,
      s.tokens_cache_read,
      s.tokens_cache_write,
      s.time_created,
      s.time_updated,
      s.branch === null ? null : s.id,
    )
    for (const m of messages) message.run(m.id, m.session_id, m.time_created, m.data)
    for (const p of parts) part.run(p.id, p.message_id, p.session_id, p.time_created, p.data)
  }
  return db
}

/** The messages the adapter made events of, in its order: those whose data it could read, of a user or an
 * assistant. */
function sourcesOf(db: OcDb, session: string): OcMessage[] {
  return messagesFor(db, session).filter((m) => {
    try {
      const role = JSON.parse(m.data)?.role
      return role === 'user' || role === 'assistant'
    } catch {
      return false
    }
  })
}

export function opencode(s: E.Session, db: OcDb): Pick<Document, 'events' | 'toolCalls'> {
  const threads = new Map<string, { sources: OcMessage[]; next: number; events: Event[] }>()
  const events: Event[] = []
  for (const e of s.events) {
    const id = e.agentId ?? s.sessionId
    let thread = threads.get(id)
    if (!thread) threads.set(id, (thread = { sources: sourcesOf(db, id), next: 0, events: [] }))
    const source = thread.sources[thread.next++]
    if (!source) throw new Error(`OpenCode session ${id}: more events than messages`)
    const out = event(e)
    if (out.kind === 'assistant' && !cameBack(out)) continue
    if (out.kind === 'user') out.uuid = source.id
    thread.events.push(out)
    events.push(out)
  }
  for (const [id, thread] of threads) {
    if (thread.next !== thread.sources.length)
      throw new Error(`OpenCode session ${id}: ${thread.next} events from ${thread.sources.length} messages`)
    markOpeners(thread.events, id !== s.sessionId, () => true)
  }
  return { events, toolCalls: s.toolCalls.map(toolCall) }
}
