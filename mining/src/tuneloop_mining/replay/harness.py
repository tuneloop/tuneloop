"""How a candidate's harness runs in a cell (docs/task-replay.md §5.2): one
adapter per harness. Claude Code's is enterprise's `cell.agent_flags` and
`cell.agent_env`, ported; pi's, Codex's and opencode's are ours, each from a run
of the real harness against a stub gateway.

An adapter says:
  install  how its harness layer installs it, at its pinned version
  check    a command that fails when it isn't installed
  model_id the id it is given for the candidate, from the gateway's listing
           of the organization's models
  files    the files it needs in the sandbox, besides the hook and the MCP stub:
           its config pointed at the relay on loopback, every model it picks
           for itself pinned to the candidate, its tool interception wired to
           `hook.py`, and the recorded MCP tools offered through `mcp_stub.py`
  env      its environment, with a placeholder key (the worker adds the real
           one, and the relay drops any the harness sends)
  command  one agent run, from the message in MESSAGE, continuing its session
           (`session`, from its last run) or starting one (`name`: unique per
           cell, for a harness that names its sessions itself), stopped inside
           the sandbox at its time limit
  parse    what its own output says that the cell's loop needs: the session to
           continue, the final reply, and whether the run failed

Every path an adapter writes is under TR (and MESSAGE), read when it is asked,
so a test can run the real harness on the host with them elsewhere.

The transcript is not read here: the candidate's session is rebuilt from the
gateway's capture, the same way for every harness (§5.6).
"""

from __future__ import annotations

import json
import shlex
from dataclasses import dataclass
from pathlib import Path

from . import relay

TR = "/tr"
MESSAGE = "/tmp/tr_message.txt"
CLAUDE_CODE_VERSION = "2.1.318"
PI_VERSION = "1.5.0"
CLAUDE_CONFIG = "/root/.claude"
# Questions come as text and end the run; the web is the MCP stub's; plan mode would wait on a user.
CLAUDE_CODE_OFF = ("AskUserQuestion", "WebFetch", "WebSearch", "EnterPlanMode", "ExitPlanMode")
PLACEHOLDER_KEY = "replay-placeholder"  # a harness won't start without one; the relay drops it
PROVIDER = "tuneloop"  # the relay's name in a harness's own provider config
MAX_OUTPUT = 32000  # a harness that asks for a model's output limit
_HERE = Path(__file__).resolve().parent


@dataclass
class Run:
    session: str | None
    reply: str
    ok: bool
    error: str | None


def _lines(stdout: str):
    """A harness's JSON lines, each an object; anything else skipped. Split on newlines only: U+2028 may sit in one."""
    for line in stdout.split("\n"):
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if isinstance(e, dict):
            yield e


def _servers(mcp_tools: dict[str, list[str]]) -> list[str]:
    """The MCP stub's servers: one per server the session called, and the web (the harness's own is off)."""
    return [*mcp_tools, "web"]


class ClaudeCode:
    name = "claude-code"
    version = CLAUDE_CODE_VERSION
    install = f"npm install -g --no-audit --no-fund @anthropic-ai/claude-code@{CLAUDE_CODE_VERSION}"
    check = "claude --version"

    def model_id(self, model: str, listed: dict) -> str:
        """`<id>[1m]` when the gateway lists the model so, as a developer's Claude Code would pick it from /model:
        the only way Claude Code learns a window over 200,000 behind a gateway. It strips the suffix before the
        request leaves, and so does the gateway."""
        return f"{model}[1m]" if f"{model}[1m]" in listed else model

    def files(self, model_id: str, window: int, mcp_tools: dict[str, list[str]]) -> dict[str, bytes]:
        hooks = {"hooks": {
            "PreToolUse": [{"matcher": "Bash|Read",
                            "hooks": [{"type": "command", "command": f"python3 {TR}/hook.py", "timeout": 600}]}],
            "PostToolUse": [{"matcher": "Read", "hooks": [{"type": "command", "command": f"python3 {TR}/hook.py after"}]}],
        }}
        servers = {n: {"command": "python3", "args": [f"{TR}/mcp_stub.py", n]} for n in _servers(mcp_tools)}
        return {f"{CLAUDE_CONFIG}/settings.json": json.dumps(hooks).encode(),
                f"{TR}/mcp-config.json": json.dumps({"mcpServers": servers}).encode(),
                f"{TR}/mcp.json": json.dumps(mcp_tools).encode()}

    def env(self, model: str) -> dict[str, str]:
        pinned = {v: model for v in ("ANTHROPIC_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL", "ANTHROPIC_SMALL_FAST_MODEL",
                                     "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
                                     "ANTHROPIC_DEFAULT_HAIKU_MODEL")}
        return {"IS_SANDBOX": "1", "CLAUDE_CONFIG_DIR": CLAUDE_CONFIG, "DISABLE_AUTOUPDATER": "1",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", **pinned, "CLAUDE_CODE_SUBAGENT_MODEL_FORCE": "1",
                "ANTHROPIC_BASE_URL": relay.HARNESS_URL, "ANTHROPIC_API_KEY": PLACEHOLDER_KEY,
                "ENABLE_TOOL_SEARCH": "true", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1",
                "TR_ENV_URL": relay.ENV_URL}

    def command(self, model: str, *, effort: str | None, session: str | None, limit: int, cwd: str,
                name: str = "") -> str:
        q = shlex.quote
        return (f"cd {q(cwd)} && timeout -k 10 {limit} claude -p "
                + (f"--resume {q(session)} " if session else "")
                + f"--model {q(model)} --output-format stream-json --verbose --dangerously-skip-permissions "
                  f"--mcp-config {TR}/mcp-config.json --strict-mcp-config "
                + (f"--effort {q(effort)} " if effort else "")
                + "--disallowedTools " + " ".join(CLAUDE_CODE_OFF) + f" < {MESSAGE}")

    def parse(self, stdout: str) -> Run:
        session, result = None, None
        for e in _lines(stdout):
            session = e.get("session_id") or session
            if e.get("type") == "result":
                result = e
        if result is None:
            return Run(session, "", False, "no result from claude -p")
        reply = result.get("result") if isinstance(result.get("result"), str) else ""
        failed = bool(result.get("is_error")) or result.get("subtype") not in ("success", None)
        return Run(session, reply, not failed, (reply or result.get("subtype") or "failed") if failed else None)


class Pi:
    """pi 1.5.0 (`@earendil-works/pi-coding-agent`). Everything it reads is in one agent dir (PI_CODING_AGENT_DIR):
    the relay as an `anthropic-messages` provider, the candidate its default model, the MCP stub's servers (pi has
    MCP built in; `exposure: direct` offers each tool by name, as Claude Code does), and the extension that hands
    its bash and read calls to `hook.py`. pi asks no questions and has no web tools, so nothing is turned off.

    In json mode pi exits 0 even when the provider failed, so failure is read from its stream. It names a session
    with the id it is given, which becomes the `x-session-affinity` the gateway keeps the session by, so each cell's
    must be its own."""

    name = "pi"
    version = PI_VERSION
    install = f"npm install -g --no-audit --no-fund @earendil-works/pi-coding-agent@{PI_VERSION}"
    check = "pi --version"

    @staticmethod
    def _dir() -> str:
        return f"{TR}/pi"

    def model_id(self, model: str, listed: dict) -> str:
        """The bare id: pi takes the window from its provider config, never from the id."""
        return model

    def files(self, model_id: str, window: int, mcp_tools: dict[str, list[str]]) -> dict[str, bytes]:
        d = self._dir()
        models = {"providers": {PROVIDER: {
            "baseUrl": relay.HARNESS_URL, "api": "anthropic-messages", "apiKey": PLACEHOLDER_KEY,
            # its session as `x-session-affinity`; effort as adaptive thinking (a budget, which the Claude 5 models
            # refuse, otherwise), passing xhigh and max through rather than clamping them to high
            "compat": {"sendSessionAffinityHeaders": True, "forceAdaptiveThinking": True},
            "models": [{"id": model_id, "reasoning": True, "contextWindow": window, "maxTokens": MAX_OUTPUT,
                        "thinkingLevelMap": {"xhigh": "xhigh", "max": "max"}}]}}}
        settings = {"defaultProvider": PROVIDER, "defaultModel": model_id, "cacheWarming": "off",
                    "enableInstallTelemetry": False, "defaultProjectTrust": "never"}
        servers = {n: {"command": "python3", "args": [f"{TR}/mcp_stub.py", n], "env": {"TR_ENV_URL": relay.ENV_URL},
                       "exposure": "direct", "timeout": 600} for n in _servers(mcp_tools)}
        return {f"{d}/models.json": json.dumps(models).encode(), f"{d}/settings.json": json.dumps(settings).encode(),
                f"{d}/mcp.json": json.dumps({"mcpServers": servers}).encode(),
                f"{d}/extensions/replay.ts": (_HERE / "pi_extension.ts").read_bytes(),
                f"{TR}/mcp.json": json.dumps(mcp_tools).encode()}

    def env(self, model: str) -> dict[str, str]:
        return {"PI_CODING_AGENT_DIR": self._dir(), "PI_OFFLINE": "1", "PI_TELEMETRY": "0",
                "TR_ENV_URL": relay.ENV_URL, "TR_DIR": TR}

    def command(self, model: str, *, effort: str | None, session: str | None, limit: int, cwd: str,
                name: str = "") -> str:
        """`--session-id` continues the session by that id, or starts it: the cell's own on the first run."""
        q = shlex.quote
        return (f"cd {q(cwd)} && timeout -k 10 {limit} pi --mode json --session-id {q(session or name)} "
                + (f"--thinking {q(effort)} " if effort else "") + f"< {MESSAGE}")

    def parse(self, stdout: str) -> Run:
        """The session is the `session` record's id; the reply, the last assistant message's text (a retried
        attempt ends in one too, stopped on an error). A run failed when that message stopped on an error, or
        pi never settled (killed, or crashed)."""
        session, last, settled = None, None, False
        for e in _lines(stdout):
            kind = e.get("type")
            if kind == "session":
                session = e.get("id") or session
            elif kind == "message_end" and (e.get("message") or {}).get("role") == "assistant":
                last = e["message"]
            elif kind == "agent_settled":
                settled = True
        if last is None:
            return Run(session, "", False, "no reply from pi")
        reply = "".join(b.get("text", "") for b in last.get("content") or []
                        if isinstance(b, dict) and b.get("type") == "text")
        if last.get("stopReason") in ("error", "aborted"):
            return Run(session, reply, False, last.get("errorMessage") or last["stopReason"])
        if not settled:
            return Run(session, reply, False, "pi did not settle: killed, or crashed")
        return Run(session, reply, True, None)


CLAUDE_CODE = ClaudeCode()
PI = Pi()
ADAPTERS = {a.name: a for a in (CLAUDE_CODE, PI)}
