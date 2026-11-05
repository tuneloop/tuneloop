// The replay's interception for pi (docs/task-replay.md §5.2): every bash command and every read of a file goes
// past the environment agent first, as Claude Code's do through its PreToolUse hook. Not a second implementation:
// each call is handed to the same `hook.py`, in the shape Claude Code gives it, and its answer is applied here:
//
//   a rewritten command  replaces `input.command` (a recorded output printed, or a refusal)
//   a file to read       replaces `input.path` (the lines the agent answered with, in /tr/read)
//   deny                 blocks the call with its reason, which is what the model sees
//
// pi checks neither change against the tool's schema, and its own record keeps the model's original call. A read
// pointed at /tr/read is deleted once shown, as `hook.py after` does for Claude Code. Loaded from the agent dir's
// `extensions/`; pi compiles it, and needs nothing installed for it.
import { execFile } from "node:child_process";
import { unlink } from "node:fs";
import { isAbsolute, resolve } from "node:path";

const TR = process.env.TR_DIR ?? "/tr";
const READS = TR + "/read/";
const REFUSAL_TOOL = "This call cannot be made. Try something else."; // env_agent.REFUSAL_TOOL

/** hook.py's answer to a Claude Code shaped PreToolUse event; {} when it says nothing, or fails. */
function hook(event: object): Promise<any> {
  return new Promise((done) => {
    const child = execFile("python3", [TR + "/hook.py"], { timeout: 600_000, maxBuffer: 64 << 20 }, (_err, stdout) => {
      try {
        done(JSON.parse(stdout || "{}").hookSpecificOutput ?? {});
      } catch {
        done({});
      }
    });
    child.stdin?.end(JSON.stringify(event));
  });
}

export default function (pi: any) {
  pi.on("tool_call", async (event: any, ctx: any) => {
    const input = event.input ?? {};
    let asked: { tool_name: string; tool_input: Record<string, unknown> };
    if (event.toolName === "bash" && typeof input.command === "string") {
      asked = { tool_name: "Bash", tool_input: { command: input.command } };
    } else if (event.toolName === "read" && typeof input.path === "string") {
      const path = isAbsolute(input.path) ? input.path : resolve(ctx.cwd, input.path);
      asked = { tool_name: "Read", tool_input: { file_path: path, offset: input.offset, limit: input.limit } };
    } else {
      return;
    }
    const out = await hook({ ...asked, cwd: ctx.cwd, tool_use_id: event.toolCallId });
    if (out.permissionDecision === "deny") return { block: true, reason: out.permissionDecisionReason || REFUSAL_TOOL };
    const updated = out.updatedInput ?? {};
    if (event.toolName === "bash" && typeof updated.command === "string") input.command = updated.command;
    if (event.toolName === "read" && typeof updated.file_path === "string") input.path = updated.file_path;
  });

  pi.on("tool_result", async (event: any) => {
    const path = event.toolName === "read" ? event.input?.path : undefined;
    if (typeof path === "string" && path.startsWith(READS)) unlink(path, () => {});
  });
}
