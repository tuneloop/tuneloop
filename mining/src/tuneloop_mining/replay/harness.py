"""How a candidate's harness runs in a cell (docs/task-replay.md §5.2): one
adapter per harness. Claude Code's is enterprise's `cell.agent_flags` and
`cell.agent_env`, ported; pi's, Codex's and opencode's are ours, each from a run
of the real harness against a stub gateway.

An adapter says:
  version  the version the harness image installs (`harness.Dockerfile`, `harness_image.args`)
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
# The latest of each on 2026-11-18 (AL-284). The adapters below were each worked out against an earlier one.
CLAUDE_CODE_VERSION = "2.1.327"
PI_VERSION = "1.5.2"
OPENCODE_VERSION = "1.19.6"
RIPGREP_VERSION = "1.18.0"  # @vscode/ripgrep, for opencode
CODEX_VERSION = "0.170.0"
# The latest on 2026-12-11 (AL-343), the one its model listing and `--effort` were measured on; from
# https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_{amd64,arm64}.json
ANTIGRAVITY_VERSION = "1.5.29"
ANTIGRAVITY_RELEASE = "1.5.29-4984632496750592"
ANTIGRAVITY_AMD64_SHA512 = (
    "c1a8daa2fba8a7e03d2281c524bf48ff8f76d83d8f91b8dda24d9638b913eed3c98a83bc7b2d3e46ca285ce908bc363a"
    "c0d04332a37b53ffa24bab989f892c26"
)
ANTIGRAVITY_ARM64_SHA512 = (
    "040fbdca9f8baac95744e03d5861229745861d694ef59c5c52d24b9fc430e31f99f3a355debac8692dde8a9f260e2a85"
    "842c9611d0df4dc52cf92149b3ec1b3b"
)
EFFORTS = ("low", "medium", "high", "xhigh", "max")  # the rungs a harness that asks is told every model has
CLAUDE_CONFIG = "/root/.claude"
GEMINI_CONFIG = "/root/.gemini"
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


def _timed(limit: int, name: str) -> str:
    """The start of a harness's run: stopped at its time limit, its environment marked with the cell's name, and
    the outside programs' stand-ins (`cli_stub.py`) first on its PATH, which its shell tool's commands, and what
    they start, inherit."""
    return f'TR_RUN={shlex.quote(name)} PATH={TR}/bin:"$PATH" timeout -k 10 {limit} '


def _reaped(command: str, name: str) -> str:
    """A run that kills what it left running when it was stopped at its time limit (`timeout`'s 124, or 137 once
    it had to kill): `timeout` signals only its own process group, and a harness whose shell tool starts each
    command in a session of its own (opencode's) leaves those running. Each still carries the run's mark in its
    environment (`_timed`), which nothing else in the sandbox does, the relay included. The run's own exit code
    is kept."""
    mark = shlex.quote(f"TR_RUN={name}")
    reap = (
        f"for e in $(grep -lzx {mark} /proc/[0-9]*/environ 2>/dev/null); do "
        'p="${e#/proc/}"; kill -9 "${p%/environ}" 2>/dev/null; done'
    )
    return f"{command}; rc=$?; if [ $rc -eq 124 ] || [ $rc -eq 137 ]; then {reap}; fi; exit $rc"


def _servers(mcp_tools: dict[str, list[str]]) -> list[str]:
    """The MCP stub's servers: one per server the session called, and the web (the harness's own is off)."""
    return [*mcp_tools, "web"]


class ClaudeCode:
    name = "claude-code"
    version = CLAUDE_CODE_VERSION

    def model_id(self, model: str, listed: dict) -> str:
        """`<id>[1m]` when the gateway lists the model so, as a developer's Claude Code would pick it from /model:
        the only way Claude Code learns a window over 200,000 behind a gateway. It strips the suffix before the
        request leaves, and so does the gateway."""
        return f"{model}[1m]" if f"{model}[1m]" in listed else model

    def files(
        self, model_id: str, window: int, mcp_tools: dict[str, list[str]], memory: str | None = None
    ) -> dict[str, bytes]:
        """Its user settings: the hook, and (AL-269) its auto memory kept in the session's memory folder, where the
        session's index is laid in (`instructions.memory`), rather than under this config folder."""
        settings = {
            "hooks": {
                "PreToolUse": [
                    {
                        "matcher": "Bash|Read",
                        "hooks": [{"type": "command", "command": f"python3 {TR}/hook.py", "timeout": 600}],
                    }
                ],
                "PostToolUse": [
                    {"matcher": "Read", "hooks": [{"type": "command", "command": f"python3 {TR}/hook.py after"}]}
                ],
            }
        }
        if memory:
            settings["autoMemoryDirectory"] = memory
        servers = {n: {"command": "python3", "args": [f"{TR}/mcp_stub.py", n]} for n in _servers(mcp_tools)}
        return {
            f"{CLAUDE_CONFIG}/settings.json": json.dumps(settings).encode(),
            f"{TR}/mcp-config.json": json.dumps({"mcpServers": servers}).encode(),
            f"{TR}/mcp.json": json.dumps(mcp_tools).encode(),
        }

    def env(self, model: str) -> dict[str, str]:
        pinned = {
            v: model
            for v in (
                "ANTHROPIC_MODEL",
                "CLAUDE_CODE_SUBAGENT_MODEL",
                "ANTHROPIC_SMALL_FAST_MODEL",
                "ANTHROPIC_DEFAULT_OPUS_MODEL",
                "ANTHROPIC_DEFAULT_SONNET_MODEL",
                "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            )
        }
        return {
            "IS_SANDBOX": "1",
            "CLAUDE_CONFIG_DIR": CLAUDE_CONFIG,
            "DISABLE_AUTOUPDATER": "1",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
            **pinned,
            "CLAUDE_CODE_SUBAGENT_MODEL_FORCE": "1",
            "ANTHROPIC_BASE_URL": relay.HARNESS_URL,
            "ANTHROPIC_API_KEY": PLACEHOLDER_KEY,
            "ENABLE_TOOL_SEARCH": "true",
            "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1",
            "TR_ENV_URL": relay.ENV_URL,
        }

    def command(
        self, model: str, *, effort: str | None, session: str | None, limit: int, cwd: str, name: str = ""
    ) -> str:
        q = shlex.quote
        return _reaped(
            f"cd {q(cwd)} && {_timed(limit, name)}claude -p "
            + (f"--resume {q(session)} " if session else "")
            + f"--model {q(model)} --output-format stream-json --verbose --dangerously-skip-permissions "
            f"--mcp-config {TR}/mcp-config.json --strict-mcp-config "
            + (f"--effort {q(effort)} " if effort else "")
            + "--disallowedTools "
            + " ".join(CLAUDE_CODE_OFF)
            + f" < {MESSAGE}",
            name,
        )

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

    @staticmethod
    def _dir() -> str:
        return f"{TR}/pi"

    def model_id(self, model: str, listed: dict) -> str:
        """The bare id: pi takes the window from its provider config, never from the id."""
        return model

    def files(
        self, model_id: str, window: int, mcp_tools: dict[str, list[str]], memory: str | None = None
    ) -> dict[str, bytes]:  # memory: Claude Code's alone, for now (AL-269)
        d = self._dir()
        models = {
            "providers": {
                PROVIDER: {
                    "baseUrl": relay.HARNESS_URL,
                    "api": "anthropic-messages",
                    "apiKey": PLACEHOLDER_KEY,
                    # its session as `x-session-affinity`; effort as adaptive thinking (a budget, which the Claude 5 models
                    # refuse, otherwise), passing xhigh and max through rather than clamping them to high
                    "compat": {"sendSessionAffinityHeaders": True, "forceAdaptiveThinking": True},
                    "models": [
                        {
                            "id": model_id,
                            "reasoning": True,
                            "contextWindow": window,
                            "maxTokens": MAX_OUTPUT,
                            "thinkingLevelMap": {"xhigh": "xhigh", "max": "max"},
                            # pi takes an undeclared model as text-only, and swaps every image for a placeholder,
                            # a Read's in its tool result too. Whether the candidate reads them is the gateway's
                            # to judge, as it is for every other harness.
                            "input": ["text", "image"],
                        }
                    ],
                }
            }
        }
        settings = {
            "defaultProvider": PROVIDER,
            "defaultModel": model_id,
            "cacheWarming": "off",
            "enableInstallTelemetry": False,
            "defaultProjectTrust": "never",
        }
        servers = {
            n: {
                "command": "python3",
                "args": [f"{TR}/mcp_stub.py", n],
                "env": {"TR_ENV_URL": relay.ENV_URL},
                "exposure": "direct",
                "timeout": 600,
            }
            for n in _servers(mcp_tools)
        }
        return {
            f"{d}/models.json": json.dumps(models).encode(),
            f"{d}/settings.json": json.dumps(settings).encode(),
            f"{d}/mcp.json": json.dumps({"mcpServers": servers}).encode(),
            f"{d}/extensions/replay.ts": (_HERE / "pi_extension.ts").read_bytes(),
            f"{TR}/mcp.json": json.dumps(mcp_tools).encode(),
        }

    def env(self, model: str) -> dict[str, str]:
        return {
            "PI_CODING_AGENT_DIR": self._dir(),
            "PI_OFFLINE": "1",
            "PI_TELEMETRY": "0",
            "TR_ENV_URL": relay.ENV_URL,
            "TR_DIR": TR,
        }

    def command(
        self, model: str, *, effort: str | None, session: str | None, limit: int, cwd: str, name: str = ""
    ) -> str:
        """`--session-id` continues the session by that id, or starts it: the cell's own on the first run."""
        q = shlex.quote
        return _reaped(
            f"cd {q(cwd)} && {_timed(limit, name)}pi --mode json --session-id {q(session or name)} "
            + (f"--thinking {q(effort)} " if effort else "")
            + f"< {MESSAGE}",
            name,
        )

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
        reply = "".join(
            b.get("text", "") for b in last.get("content") or [] if isinstance(b, dict) and b.get("type") == "text"
        )
        if last.get("stopReason") in ("error", "aborted"):
            return Run(session, reply, False, last.get("errorMessage") or last["stopReason"])
        if not settled:
            return Run(session, reply, False, "pi did not settle: killed, or crashed")
        return Run(session, reply, True, None)


class OpenCode:
    """opencode 1.19.5 (`opencode-ai`). Its whole config is passed as OPENCODE_CONFIG_CONTENT, which is merged over
    every other, the task repo's own included (as a developer's opencode reads it, with its AGENTS.md or CLAUDE.md):
    the relay as the only provider (`@ai-sdk/anthropic`, bundled), the candidate as every model opencode picks for
    itself (titles, the subagents, compaction), its web fetch off for the MCP stub's, and the plugin that hands
    its bash and read calls to `hook.py`. `--auto` answers its permission asks; without it `run` rejects them.

    opencode names its sessions itself, and exits 0 when a permission was refused or the run stopped short, so
    failure is read from its stream. Effort is a variant; opencode makes them only for the ids it knows, so the
    candidate declares every rung, and the gateway rounds one it lacks (the same as Claude Code's `--effort`).

    It needs `rg` for glob and grep, and downloads it otherwise, so the harness image has it."""

    name = "opencode"
    version = OPENCODE_VERSION
    # every model opencode picks for itself, besides the session's
    AGENTS = ("build", "plan", "general", "explore", "title", "summary", "compaction")

    @staticmethod
    def _dir() -> str:
        return f"{TR}/opencode"

    def model_id(self, model: str, listed: dict) -> str:
        """The bare id: opencode takes the window from its provider config."""
        return model

    def files(
        self, model_id: str, window: int, mcp_tools: dict[str, list[str]], memory: str | None = None
    ) -> dict[str, bytes]:  # memory: Claude Code's alone, for now (AL-269)
        d, pinned = self._dir(), f"{PROVIDER}/{model_id}"
        model = {
            "reasoning": True,
            "reasoning_options": [{"type": "effort", "values": list(EFFORTS)}],
            "limit": {"context": window, "output": MAX_OUTPUT},
        }
        config = {
            "model": pinned,
            "small_model": pinned,
            "enabled_providers": [PROVIDER],
            "autoupdate": False,
            "share": "disabled",
            "snapshot": False,
            "provider": {
                PROVIDER: {
                    "npm": "@ai-sdk/anthropic",
                    "models": {model_id: model},
                    "options": {"baseURL": f"{relay.HARNESS_URL}/v1", "apiKey": PLACEHOLDER_KEY},
                }
            },
            "agent": {a: {"model": pinned} for a in self.AGENTS},
            "tools": {"webfetch": False},
            # its default is 5 seconds a call; a played-back call waits on the environment agent
            "mcp": {
                n: {
                    "type": "local",
                    "command": ["python3", f"{TR}/mcp_stub.py", n],
                    "environment": {"TR_ENV_URL": relay.ENV_URL},
                    "timeout": 600_000,
                }
                for n in _servers(mcp_tools)
            },
            "plugin": [f"file://{d}/plugin.ts"],
        }
        return {
            f"{d}/opencode.json": json.dumps(config).encode(),
            f"{d}/plugin.ts": (_HERE / "opencode_plugin.ts").read_bytes(),
            f"{TR}/mcp.json": json.dumps(mcp_tools).encode(),
        }

    def env(self, model: str) -> dict[str, str]:
        # not OPENCODE_DISABLE_PROJECT_CONFIG: it stops the repo's AGENTS.md and CLAUDE.md being read too
        return {
            "OPENCODE_DISABLE_MODELS_FETCH": "1",
            "OPENCODE_DISABLE_AUTOUPDATE": "1",
            "OPENCODE_DISABLE_LSP_DOWNLOAD": "1",
            "TR_ENV_URL": relay.ENV_URL,
            "TR_DIR": TR,
        }

    def command(
        self, model: str, *, effort: str | None, session: str | None, limit: int, cwd: str, name: str = ""
    ) -> str:
        """stdin is the message: `run` reads all of it whenever it is not a terminal, so it is never left open."""
        q = shlex.quote
        return _reaped(
            f'cd {q(cwd)} && OPENCODE_CONFIG_CONTENT="$(cat {self._dir()}/opencode.json)" '
            f"{_timed(limit, name)}opencode run --auto --format json --title replay -m {q(f'{PROVIDER}/{model}')} "
            + (f"--variant {q(effort)} " if effort else "")
            + (f"--session {q(session)} " if session else "")
            + f"< {MESSAGE}",
            name,
        )

    def parse(self, stdout: str) -> Run:
        """Every line carries the session. The reply is the text of the message whose step finished with `stop`,
        the last one: a compaction's summary and its synthetic "Continue" come before it. A run failed on an
        `error` event, or when no step finished with `stop` (killed, or a refused permission ended the loop)."""
        session, texts, last_stop, error, tool_error = None, {}, None, None, None
        for e in _lines(stdout):
            session = session or e.get("sessionID")
            part = e.get("part") or {}
            kind = e.get("type")
            if kind == "text" and not part.get("synthetic"):
                texts.setdefault(part.get("messageID"), []).append(part.get("text") or "")
            elif kind == "step_finish" and part.get("reason") == "stop":
                last_stop = part.get("messageID")
            elif kind == "tool_use" and (part.get("state") or {}).get("status") == "error":
                tool_error = part["state"].get("error")
            elif kind == "error":
                err = e.get("error") or {}
                error = (err.get("data") or {}).get("message") or err.get("name") or "error"
        reply = "".join(texts.get(last_stop, [])) if last_stop else ""
        if error:
            return Run(session, reply, False, error)
        if last_stop is None:
            return Run(session, "", False, tool_error or "the run ended before the model's final reply")
        return Run(session, reply, True, None)


def _toml(value) -> str:
    """A TOML value: JSON's strings, numbers, booleans and arrays of them are TOML's too."""
    return json.dumps(value)


class Codex:
    """Codex 0.166.0 (`@openai/codex`). Everything it reads is in its CODEX_HOME: the relay as a Responses provider
    (Codex never asks it for a model list), the candidate as every model Codex picks for itself (subagents,
    review), in a catalog of one entry that `codex_catalog.py` copies from Codex's own (Codex runs any id, but
    without its instructions, `apply_patch` or tool search on one it doesn't know), the MCP stub's servers, and
    `hook.py` as its PreToolUse hook for shell commands (Codex reads files through the shell; its edits are
    `apply_patch`, which the hook leaves alone). Off: its hosted web search (the MCP stub's instead), the question
    tool, plugins and analytics (they reach for chatgpt.com and github.com), and retrying a dead relay forever.

    Hooks run only when trusted, else are skipped without a word; `--dangerously-bypass-hook-trust` trusts them,
    the task repo's own too, and with them its `.codex/config.toml`, which may then set the model. So what a repo
    must not change is set again on the command line, which beats every config. Commands run in a plain shell
    with the cell's environment, not a login shell, whose profile may reset PATH.

    Codex names its sessions (threads) itself, and the run failed when its turn did; its `error` events are
    retries and warnings."""

    name = "codex"
    version = CODEX_VERSION
    FLAGS = "--json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust"

    @staticmethod
    def _home() -> str:
        return f"{TR}/codex"

    def model_id(self, model: str, listed: dict) -> str:
        """The bare id: Codex sends `[1m]` on as part of the id, and takes the window from its catalog."""
        return model

    def files(
        self, model_id: str, window: int, mcp_tools: dict[str, list[str]], memory: str | None = None
    ) -> dict[str, bytes]:  # memory: Claude Code's alone, for now (AL-269)
        h, v = self._home(), _toml
        config = [
            f"model = {v(model_id)}",
            f"model_provider = {v(PROVIDER)}",
            f"model_catalog_json = {v(h + '/models.json')}",
            f"review_model = {v(model_id)}",
            'approval_policy = "never"',
            'sandbox_mode = "danger-full-access"',
            'web_search = "disabled"',
            "allow_login_shell = false",
            "",
            f"[model_providers.{PROVIDER}]",
            f"name = {v(PROVIDER)}",
            f"base_url = {v(relay.HARNESS_URL + '/v1')}",
            'wire_api = "responses"',
            f"experimental_bearer_token = {v(PLACEHOLDER_KEY)}",
            "stream_idle_timeout_ms = 7200000",  # an idle stream is asked again; a model may think for long
            "",
            "[agents]",
            f"default_subagent_model = {v(model_id)}",
            "",
            "[features]",
            "plugins = false",
            "unbounded_connection_retries = false",
            "",
            "[analytics]",
            "enabled = false",
            "",
            "[tools.experimental_request_user_input]",
            "enabled = false",
            "",
            "[[hooks.PreToolUse]]",
            'matcher = "^Bash$"',
            "[[hooks.PreToolUse.hooks]]",
            'type = "command"',
            f"command = {v(f'python3 {TR}/hook.py')}",
            "timeout = 600",
        ]
        for n in _servers(mcp_tools):  # its MCP servers get none of its environment
            config += [
                "",
                f"[mcp_servers.{v(n)}]",
                'command = "python3"',
                f"args = {v([f'{TR}/mcp_stub.py', n])}",
                f"env = {{ TR_ENV_URL = {v(relay.ENV_URL)} }}",
                "tool_timeout_sec = 600",
            ]
        return {
            f"{h}/config.toml": ("\n".join(config) + "\n").encode(),
            f"{h}/candidate.json": json.dumps({"slug": model_id, "window": window}).encode(),
            f"{TR}/codex_catalog.py": (_HERE / "codex_catalog.py").read_bytes(),
            f"{TR}/mcp.json": json.dumps(mcp_tools).encode(),
        }

    def env(self, model: str) -> dict[str, str]:
        # no SHELL: Codex takes the user's shell from the password database
        return {"CODEX_HOME": self._home(), "TR_ENV_URL": relay.ENV_URL, "TR_DIR": TR}

    def command(
        self, model: str, *, effort: str | None, session: str | None, limit: int, cwd: str, name: str = ""
    ) -> str:
        """`exec resume` takes no directory, so the run starts in it. Subagents are given the candidate's effort
        too: Codex gives them its catalog's default otherwise."""
        q, h = shlex.quote, self._home()
        sets = [
            f"review_model={_toml(model)}",
            f"agents.default_subagent_model={_toml(model)}",
            f"model_catalog_json={_toml(h + '/models.json')}",
            'web_search="disabled"',
        ]
        if effort:
            sets += [
                f"model_reasoning_effort={_toml(effort)}",
                f"agents.default_subagent_reasoning_effort={_toml(effort)}",
            ]
        return _reaped(
            f"cd {q(cwd)} && python3 {TR}/codex_catalog.py {h}/candidate.json {h}/models.json && "
            f"{_timed(limit, name)}codex exec "
            + ("resume " if session else "")
            + f"{self.FLAGS} -m {q(model)} "
            + "".join(f"-c {q(s)} " for s in sets)
            + (f"{q(session)} " if session else "")
            + f"- < {MESSAGE}",
            name,
        )

    def parse(self, stdout: str) -> Run:
        """The session is the thread's id; the reply, the last agent message. A run failed when its turn failed,
        or never completed (killed)."""
        session, reply, done, failed = None, "", False, None
        for e in _lines(stdout):
            kind = e.get("type")
            if kind == "thread.started":
                session = e.get("thread_id") or session
            elif kind == "item.completed" and (e.get("item") or {}).get("type") == "agent_message":
                reply = e["item"].get("text") or ""
            elif kind == "turn.completed":
                done = True
            elif kind == "turn.failed":
                failed = (e.get("error") or {}).get("message") or "the turn failed"
        if failed:
            return Run(session, reply, False, failed)
        if not done:
            return Run(session, reply, False, "the turn never completed: killed, or crashed")
        return Run(session, reply, True, None)


class Antigravity:
    """Antigravity CLI 1.5.29 (`agy`). Everything it reads is under `/root/.gemini` (`GEMINI_CONFIG`) and
    `--settings /tr/agy/settings.json`: the relay on loopback over Google GenAI `v1beta` (`genai`), the candidate
    pinned across its main model and every subagent tier (`PRO`, `FLASH`, `FLASH_LITE`) and read from the relay's
    model listing, which names it alone (`relay.Relay.only_model`), its nested terminal sandbox
    disabled (`enableTerminalSandbox: false`), interactive/web/browser tools blocked in `hooks.json` so questions
    come back as text and web calls use `mcp_stub.py`, `run_command`/`read_file`/`view_file` routed through
    `hook.py`, and MCP servers offered from `mcp_config.json`.

    Prompts are piped as one `stream-json` `user` event per turn so large histories never hit `ARG_MAX` and `-p`
    flag parsing never eats adjacent flags; `--conversation` resumes across turns."""

    name = "antigravity"
    version = ANTIGRAVITY_VERSION
    # What a config that names no effort starts agy with: CONNECT.md's. agy's own, through a gateway, is a 1,024-token
    # thinking budget, which the gateway reads as `low`, and its `/effort` refuses every gateway model (AL-343).
    EFFORT = "high"
    BLOCKED_TOOLS = (
        "^(ask_question|search_web|read_url_content|browser_.*|open_browser_url|"
        "read_browser_page|list_browser_pages|capture_browser_.*|click_browser_pixel|execute_browser_javascript)$"
    )
    HOOKED_TOOLS = "^(run_command|read_file|view_file)$"

    @staticmethod
    def _dir() -> str:
        return f"{TR}/agy"

    def model_id(self, model: str, listed: dict) -> str:
        """The bare id: `agy` sends it in `/v1beta/models/<id>:streamGenerateContent`."""
        return model

    def files(
        self, model_id: str, window: int, mcp_tools: dict[str, list[str]], memory: str | None = None
    ) -> dict[str, bytes]:
        d = self._dir()
        settings = {
            "agentMode": "",
            "toolPermission": "always-proceed",
            "artifactReviewPolicy": "always-proceed",
            "allowNonWorkspaceAccess": True,
            "enableTerminalSandbox": False,
            "notifications": False,
            "showTips": False,
            "showFeedbackSurvey": False,
            "disableSlashCommands": True,
            "permissions": {
                "deny": ["read_url(*)", "execute_url(*)", "download_url(*)"],
            },
        }
        hooks = {
            "tuneloop-replay": {
                "PreToolUse": [
                    {
                        "matcher": self.BLOCKED_TOOLS,
                        "hooks": [{"type": "command", "command": f"python3 {TR}/hook.py deny", "timeout": 60}],
                    },
                    {
                        "matcher": self.HOOKED_TOOLS,
                        "hooks": [{"type": "command", "command": f"python3 {TR}/hook.py", "timeout": 600}],
                    },
                ],
                "PostToolUse": [
                    {
                        "matcher": self.HOOKED_TOOLS,
                        "hooks": [{"type": "command", "command": f"python3 {TR}/hook.py after", "timeout": 600}],
                    }
                ],
            }
        }
        servers = {
            n: {
                "command": "python3",
                "args": [f"{TR}/mcp_stub.py", n],
                "env": {"TR_ENV_URL": relay.ENV_URL},
            }
            for n in _servers(mcp_tools)
        }
        settings_bytes = json.dumps(settings).encode()
        return {
            f"{d}/settings.json": settings_bytes,
            f"{GEMINI_CONFIG}/antigravity-cli/settings.json": settings_bytes,
            f"{GEMINI_CONFIG}/config/hooks.json": json.dumps(hooks).encode(),
            f"{GEMINI_CONFIG}/config/mcp_config.json": json.dumps({"mcpServers": servers}).encode(),
            f"{TR}/mcp.json": json.dumps(mcp_tools).encode(),
        }

    def env(self, model: str) -> dict[str, str]:
        return {
            "AGY_LLM_GATEWAY_URL": relay.HARNESS_URL,
            "AGY_LLM_GATEWAY_API_KEY": PLACEHOLDER_KEY,
            "AGY_LLM_GATEWAY_WIRE_PROTOCOL": "genai",
            # No `AGY_LLM_GATEWAY_MODELS`: with it agy gives a model it does not know its own defaults, which hold
            # `tuneloop-auto` and GPT to 4,096 output tokens with no thinking (AL-343). It reads the relay's listing.
            "AGY_LLM_GATEWAY_TIER_PRO": model,
            "AGY_LLM_GATEWAY_TIER_FLASH": model,
            "AGY_LLM_GATEWAY_TIER_FLASH_LITE": model,
            "ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP": "true",
            "ANTIGRAVITY_BROWSER_TOOLS_ENABLED": "false",
            "TR_ENV_URL": relay.ENV_URL,
            "TR_DIR": TR,
        }

    def command(
        self, model: str, *, effort: str | None, session: str | None, limit: int, cwd: str, name: str = ""
    ) -> str:
        q = shlex.quote
        sync = (
            f'if [ "${{HOME:-/root}}" != /root ] && [ -d {GEMINI_CONFIG} ]; then '
            f'mkdir -p "$HOME/.gemini" && cp -rf {GEMINI_CONFIG}/. "$HOME/.gemini/"; fi && '
        )
        feed = (
            "python3 -c 'import json,sys; "
            'print(json.dumps({"event":"user","message":{"content":open(sys.argv[1]).read()}}))\' '
            f"{MESSAGE}"
        )
        return _reaped(
            f"{sync}cd {q(cwd)} && {feed} | {_timed(limit, name)}agy "
            "--input-format stream-json --output-format stream-json "
            "--dangerously-skip-permissions --disable-slash-commands "
            f"--settings {self._dir()}/settings.json "
            + (f"--conversation {q(session)} " if session else "")
            + f"--model {q(model)} "
            + f"--effort {q(effort or self.EFFORT)}",
            name,
        )

    def parse(self, stdout: str) -> Run:
        session, deltas, result = None, [], None
        for e in _lines(stdout):
            kind = e.get("event")
            session = e.get("conversation_id") or session
            if kind == "step_update" and isinstance(step := e.get("step_update"), dict):
                session = step.get("conversation_id") or session
                if step.get("step_type") == "agent_response" and isinstance(step.get("text_delta"), str):
                    deltas.append(step["text_delta"])
            elif kind == "result" and isinstance(res := e.get("result"), dict):
                session = res.get("conversation_id") or session
                result = res
        if result is None:
            return Run(session, "".join(deltas), False, "no result from agy: killed, or crashed")
        reply = result.get("response") if isinstance(result.get("response"), str) else "".join(deltas)
        status = result.get("status")
        ok = status == "SUCCESS"
        err = None if ok else (result.get("error") or status or "failed")
        return Run(session, reply, ok, err)


CLAUDE_CODE = ClaudeCode()
PI = Pi()
OPENCODE = OpenCode()
CODEX = Codex()
ANTIGRAVITY = Antigravity()
ADAPTERS = {a.name: a for a in (CLAUDE_CODE, PI, OPENCODE, CODEX, ANTIGRAVITY)}
