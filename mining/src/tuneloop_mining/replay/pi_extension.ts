// The replay's interception for pi (docs/internal/task-replay.md §5.2): every bash command and every read of a file goes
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
//
// It also holds the first request until every MCP server of the agent dir's mcp.json has its tools: pi's own MCP
// waits 10 seconds at most (not configurable), then sends the request without them, and says so nowhere.
import { execFile } from "node:child_process";
import { readFileSync, unlink } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const TR = process.env.TR_DIR ?? "/tr";
const READS = TR + "/read/";
const REFUSAL_TOOL = "This call cannot be made. Try something else."; // env_agent.REFUSAL_TOOL
const MCP_WAIT_MS = 120_000; // a server that never connects costs this once, then the run goes on without it

/** The prefix pi names each configured server's tools with (its createMcpToolName). */
function mcpPrefixes(): string[] {
  try {
    const dir = process.env.PI_CODING_AGENT_DIR ?? "";
    const servers = JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")).mcpServers ?? {};
    return Object.keys(servers).map((name) => `mcp__${name}__`.replace(/[^A-Za-z0-9_]/g, "_"));
  } catch {
    return [];
  }
}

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
  let waited = false;
  pi.on("before_agent_start", async (_event: any, ctx: any) => {
    if (waited) return;
    waited = true;
    const want = mcpPrefixes();
    const missing = () => {
      const names: string[] = pi.getAllTools().map((t: any) => t.name);
      return want.filter((p) => !names.some((n) => n.startsWith(p)));
    };
    const start = Date.now();
    while (missing().length > 0 && Date.now() - start < MCP_WAIT_MS && !ctx.signal?.aborted)
      await new Promise((r) => setTimeout(r, 100));
  });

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
