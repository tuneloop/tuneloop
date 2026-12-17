// The replay's interception for opencode (docs/internal/task-replay.md §5.2): every bash command and every read of a file goes
// past the environment agent first, as Claude Code's do through its PreToolUse hook. Not a second implementation:
// each call is handed to the same `hook.py`, in the shape Claude Code gives it, and its answer is applied here:
//
//   a rewritten command  replaces `args.command` (a recorded output printed, or a refusal)
//   a file to read       replaces `args.filePath` (the lines the agent answered with, in /tr/read); the path is put
//                        back in what the read shows, and the file deleted, once it has run
//   deny                 fails the call with its reason, which is what the model sees
//
// opencode keeps a call's rewritten args as the model's own, so the model would read back the heredoc it never
// wrote. The model's own args are kept by call id (in a file: a later run of the session needs them too) and put
// back in every history it is sent, so only what runs changes, as with Claude Code. Loaded from the config's
// `plugin` by path; opencode compiles it, and needs nothing installed for it.
import { execFile } from "node:child_process"
import { readFileSync, unlink, writeFileSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"

const TR = process.env.TR_DIR ?? "/tr"
const READS = TR + "/read/"
const OWN = TR + "/opencode/own-args.json" // call id -> the model's own args, across the session's runs
const REFUSAL_TOOL = "This call cannot be made. Try something else." // env_agent.REFUSAL_TOOL

const own = (): Record<string, unknown> => {
  try {
    return JSON.parse(readFileSync(OWN, "utf8"))
  } catch {
    return {}
  }
}
const keep = (callID: string, args: unknown) => {
  const all = own()
  all[callID] = args
  writeFileSync(OWN, JSON.stringify(all))
}

/** hook.py's answer to a Claude Code shaped PreToolUse event; {} when it says nothing, or fails. */
function hook(event: object): Promise<any> {
  return new Promise((done) => {
    const child = execFile("python3", [TR + "/hook.py"], { timeout: 600_000, maxBuffer: 64 << 20 }, (_err, stdout) => {
      try {
        done(JSON.parse(stdout || "{}").hookSpecificOutput ?? {})
      } catch {
        done({})
      }
    })
    child.stdin?.end(JSON.stringify(event))
  })
}

/** A read pointed at a file of /tr/read: the path it showed instead of the one the model asked for, by call id. */
const shown = new Map<string, { file: string; asked: string }>()

export const TuneloopReplay = async ({ directory }: { directory: string }) => ({
  "tool.execute.before": async (input: any, output: any) => {
    const args = output.args ?? {}
    let asked: { tool_name: string; tool_input: Record<string, unknown> }
    if (input.tool === "bash" && typeof args.command === "string") {
      asked = { tool_name: "Bash", tool_input: { command: args.command } }
    } else if (input.tool === "read" && typeof args.filePath === "string") {
      const path = isAbsolute(args.filePath) ? args.filePath : resolve(directory, args.filePath)
      asked = { tool_name: "Read", tool_input: { file_path: path, offset: args.offset, limit: args.limit } }
    } else {
      return
    }
    const out = await hook({ ...asked, cwd: args.workdir || directory, tool_use_id: input.callID })
    if (out.permissionDecision === "deny") throw new Error(out.permissionDecisionReason || REFUSAL_TOOL)
    const updated = out.updatedInput ?? {}
    if (input.tool === "bash" && typeof updated.command === "string") {
      keep(input.callID, structuredClone(args))
      args.command = updated.command
    }
    if (input.tool === "read" && typeof updated.file_path === "string") {
      keep(input.callID, structuredClone(args))
      shown.set(input.callID, { file: updated.file_path, asked: args.filePath })
      args.filePath = updated.file_path
    }
  },
  "tool.execute.after": async (input: any, output: any) => {
    const read = shown.get(input.callID)
    if (!read) return
    shown.delete(input.callID)
    if (typeof output.output === "string") output.output = output.output.split(read.file).join(read.asked)
    if (read.file.startsWith(READS)) unlink(read.file, () => {})
  },
  "experimental.chat.messages.transform": async (_input: any, output: any) => {
    const all = own()
    for (const m of output.messages ?? [])
      for (const p of (m.parts ?? []) as any[]) if (p.type === "tool" && all[p.callID] && p.state) p.state.input = all[p.callID]
  },
})
