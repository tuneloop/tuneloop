"""How a candidate's harness runs in a cell (docs/task-replay.md §5.2): one
adapter per harness. Claude Code's is enterprise's `cell.agent_flags` and
`cell.agent_env`, ported; Codex, opencode and pi come later (§12, step 5).

An adapter says:
  install  how its harness layer installs it, at its pinned version
  check    a command that fails when it isn't installed
  model_id the id it is given for the candidate, from the gateway's listing
           of the organization's models
  files    the files it needs in the sandbox, besides the hook and the MCP stub
  env      its environment: pointed at the relay on loopback, with a
           placeholder key (the worker adds the real one) and every model it
           picks for itself pinned to the candidate
  command  one agent run, from the message in /tmp/tr_message.txt, continuing
           its session, stopped inside the sandbox at its time limit
  parse    what its own output says that the cell's loop needs: the session to
           continue, the final reply, and whether the run failed

The transcript is not read here: the candidate's session is rebuilt from the
gateway's capture, the same way for every harness (§5.6).
"""

from __future__ import annotations

import json
import shlex
from dataclasses import dataclass

from . import relay

CLAUDE_CODE_VERSION = "2.1.318"
CLAUDE_CONFIG = "/root/.claude"
MESSAGE = "/tmp/tr_message.txt"
# Questions come as text and end the run; the web is the MCP stub's; plan mode would wait on a user.
CLAUDE_CODE_OFF = ("AskUserQuestion", "WebFetch", "WebSearch", "EnterPlanMode", "ExitPlanMode")
PLACEHOLDER_KEY = "replay-placeholder"  # Claude Code won't start without one; the relay drops it


@dataclass
class Run:
    session: str | None
    reply: str
    ok: bool
    error: str | None


class ClaudeCode:
    name = "claude-code"
    install = f"npm install -g --no-audit --no-fund @anthropic-ai/claude-code@{CLAUDE_CODE_VERSION}"
    check = "claude --version"

    def model_id(self, model: str, listed: dict) -> str:
        """`<id>[1m]` when the gateway lists the model so, as a developer's Claude Code would pick it from /model:
        the only way Claude Code learns a window over 200,000 behind a gateway. It strips the suffix before the
        request leaves, and so does the gateway."""
        return f"{model}[1m]" if f"{model}[1m]" in listed else model

    def files(self, mcp_tools: dict[str, list[str]]) -> dict[str, bytes]:
        hooks = {"hooks": {
            "PreToolUse": [{"matcher": "Bash|Read",
                            "hooks": [{"type": "command", "command": "python3 /tr/hook.py", "timeout": 600}]}],
            "PostToolUse": [{"matcher": "Read", "hooks": [{"type": "command", "command": "python3 /tr/hook.py after"}]}],
        }}
        servers = {name: {"command": "python3", "args": ["/tr/mcp_stub.py", name]} for name in [*mcp_tools, "web"]}
        return {f"{CLAUDE_CONFIG}/settings.json": json.dumps(hooks).encode(),
                "/tr/mcp-config.json": json.dumps({"mcpServers": servers}).encode(),
                "/tr/mcp.json": json.dumps(mcp_tools).encode()}

    def env(self, model: str) -> dict[str, str]:
        pinned = {v: model for v in ("ANTHROPIC_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL", "ANTHROPIC_SMALL_FAST_MODEL",
                                     "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
                                     "ANTHROPIC_DEFAULT_HAIKU_MODEL")}
        return {"IS_SANDBOX": "1", "CLAUDE_CONFIG_DIR": CLAUDE_CONFIG, "DISABLE_AUTOUPDATER": "1",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", **pinned, "CLAUDE_CODE_SUBAGENT_MODEL_FORCE": "1",
                "ANTHROPIC_BASE_URL": relay.HARNESS_URL, "ANTHROPIC_API_KEY": PLACEHOLDER_KEY,
                "ENABLE_TOOL_SEARCH": "true", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1",
                "TR_ENV_URL": relay.ENV_URL}

    def command(self, model: str, *, effort: str | None, session: str | None, limit: int, cwd: str) -> str:
        q = shlex.quote
        return (f"cd {q(cwd)} && timeout -k 10 {limit} claude -p "
                + (f"--resume {q(session)} " if session else "")
                + f"--model {q(model)} --output-format stream-json --verbose --dangerously-skip-permissions "
                  "--mcp-config /tr/mcp-config.json --strict-mcp-config "
                + (f"--effort {q(effort)} " if effort else "")
                + "--disallowedTools " + " ".join(CLAUDE_CODE_OFF) + f" < {MESSAGE}")

    def parse(self, stdout: str) -> Run:
        session, result = None, None
        for line in stdout.splitlines():
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if not isinstance(e, dict):
                continue
            session = e.get("session_id") or session
            if e.get("type") == "result":
                result = e
        if result is None:
            return Run(session, "", False, "no result from claude -p")
        reply = result.get("result") if isinstance(result.get("result"), str) else ""
        failed = bool(result.get("is_error")) or result.get("subtype") not in ("success", None)
        return Run(session, reply, not failed, (reply or result.get("subtype") or "failed") if failed else None)


CLAUDE_CODE = ClaudeCode()
ADAPTERS = {CLAUDE_CODE.name: CLAUDE_CODE}
