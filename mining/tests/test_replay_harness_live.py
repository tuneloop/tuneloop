"""Each harness adapter run for real on the host (`-m harness`, TR_HARNESS_PATH naming the folders the harnesses'
binaries and a Node new enough for them are in): the adapter's own files, environment, command and parser, with its paths under a temporary TR,
against a stub gateway and a stub environment agent standing in for the relay's two ports
(docs/internal/task-replay.md §5.2). Two runs of one session: in the first the model runs a shell command that the
environment agent plays back through `hook.py`; the second continues the session. Skipped for a harness not found.

What the sandbox adds, this does not check: no network, Linux, the relay itself. The cell's Docker test does that
for Claude Code."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from tuneloop_mining.replay import harness, relay

pytestmark = pytest.mark.harness
MODEL = "bedrock/claude-opus-5-5"
SEARCH = os.environ.get("TR_HARNESS_PATH", "")
HERE = Path(harness.__file__).parent
COMMAND = "gh pr view 3"
PLAYED_BACK = "PR 3: Fix the parser (merged)"


def _messages_sse(content: list[dict], stop: str) -> bytes:
    """The Messages API's stream of one reply: text blocks and tool_use blocks."""
    events = [
        {
            "type": "message_start",
            "message": {
                "id": "msg_1",
                "type": "message",
                "role": "assistant",
                "model": MODEL,
                "content": [],
                "stop_reason": None,
                "usage": {"input_tokens": 10, "output_tokens": 1},
            },
        }
    ]
    for i, block in enumerate(content):
        if block["type"] == "text":
            events += [
                {"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}},
                {"type": "content_block_delta", "index": i, "delta": {"type": "text_delta", "text": block["text"]}},
            ]
        else:
            events += [
                {
                    "type": "content_block_start",
                    "index": i,
                    "content_block": {"type": "tool_use", "id": block["id"], "name": block["name"], "input": {}},
                },
                {
                    "type": "content_block_delta",
                    "index": i,
                    "delta": {"type": "input_json_delta", "partial_json": json.dumps(block["input"])},
                },
            ]
        events.append({"type": "content_block_stop", "index": i})
    events += [
        {"type": "message_delta", "delta": {"stop_reason": stop}, "usage": {"output_tokens": 5}},
        {"type": "message_stop"},
    ]
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


def _texts(req: dict) -> str:
    """Everything the request's messages say, tool results included, as one string."""
    out = []
    for m in req.get("messages") or []:
        content = m.get("content")
        for b in content if isinstance(content, list) else [{"type": "text", "text": str(content)}]:
            if not isinstance(b, dict):
                continue
            inner = b.get("content")
            out.append(b.get("text") or (inner if isinstance(inner, str) else json.dumps(inner)) or "")
    return "\n".join(out)


def _responses_sse(item: dict, model: str) -> bytes:
    """The Responses API's stream of one reply of one output item: a message's text, or a function call."""
    if "text" in item:
        item = {
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "status": "completed",
            "content": [{"type": "output_text", "text": item["text"], "annotations": []}],
        }
    else:
        item = {
            "id": "fc_1",
            "type": "function_call",
            "status": "completed",
            "call_id": item["call_id"],
            "name": item["name"],
            "arguments": json.dumps(item["arguments"]),
        }
    base = {"id": "resp_1", "object": "response", "created_at": 0, "model": model}
    usage = {
        "input_tokens": 10,
        "input_tokens_details": {"cached_tokens": 0},
        "output_tokens": 5,
        "output_tokens_details": {"reasoning_tokens": 0},
        "total_tokens": 15,
    }
    events = [
        {"type": "response.created", "response": {**base, "status": "in_progress", "output": []}},
        {"type": "response.output_item.added", "output_index": 0, "item": {**item, "status": "in_progress"}},
        {"type": "response.output_item.done", "output_index": 0, "item": item},
        {"type": "response.completed", "response": {**base, "status": "completed", "output": [item], "usage": usage}},
    ]
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


def _last_user_text(body: dict) -> str:
    """A Responses request's last user message: what the run was asked, past Codex's own context messages."""
    texts = [
        c.get("text") or ""
        for i in body.get("input") or []
        if i.get("type") == "message" and i.get("role") == "user"
        for c in i.get("content") or []
        if not (c.get("text") or "").startswith("<environment_context>")
    ]
    return texts[-1] if texts else ""


class Gateway:
    """A stub of the gateway behind the relay's harness port, on the Messages API or the Responses API: asked to
    start, the model runs COMMAND in the harness's shell tool; once that result is back, or asked anything else, it
    answers in text."""

    def __init__(self, shell_tool: str, wire: str = "messages"):
        self.shell_tool, self.wire, self.requests = shell_tool, wire, []
        test = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def _send(self, status, ctype, body):
                self.send_response(status)
                self.send_header("content-type", ctype)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                self._send(200, "application/json", json.dumps({"data": [{"id": MODEL}]}).encode())

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
                test.requests.append(
                    {"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body}
                )
                if "count_tokens" in self.path:
                    return self._send(200, "application/json", b'{"input_tokens": 10}')
                if test.wire == "responses":
                    said, asked = json.dumps(body.get("input")), _last_user_text(body)
                    tools = [t.get("name") for t in body.get("tools") or []]
                    if PLAYED_BACK in said and asked == "look at the PR":
                        item = {"text": "The PR is merged."}
                    elif asked == "look at the PR" and test.shell_tool in tools:
                        item = {"call_id": "call_shell", "name": test.shell_tool, "arguments": {"cmd": COMMAND}}
                    else:
                        item = {"text": "Continuing."}
                    return self._send(200, "text/event-stream", _responses_sse(item, body.get("model")))
                said = _texts(body)
                tools = [t.get("name") for t in body.get("tools") or []]
                if PLAYED_BACK in said:
                    reply = _messages_sse([{"type": "text", "text": "The PR is merged."}], "end_turn")
                elif "look at the PR" in said and test.shell_tool in tools and "continue" not in said:
                    reply = _messages_sse(
                        [
                            {
                                "type": "tool_use",
                                "id": "toolu_shell",
                                "name": test.shell_tool,
                                "input": {"command": COMMAND},
                            }
                        ],
                        "tool_use",
                    )
                else:
                    reply = _messages_sse([{"type": "text", "text": "Continuing."}], "end_turn")
                self._send(200, "text/event-stream", reply)

            def log_message(self, *a):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"


class Environment:
    """A stub of the environment agent behind the relay's environment port: plays COMMAND back."""

    def __init__(self):
        self.asked = []
        test = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
                test.asked.append((self.path, body))
                answer = (
                    {"decision": "respond", "stdout": PLAYED_BACK + "\n", "exit_code": 0}
                    if self.path == "/decide" and body.get("command") == COMMAND
                    else {"text": "no such issue", "is_error": True}
                    if self.path == "/call"
                    else {"decision": "run"}
                )
                out = json.dumps(answer).encode()
                self.send_response(200)
                self.send_header("content-length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def log_message(self, *a):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"


@pytest.fixture
def sandbox(tmp_path, monkeypatch):
    """The adapter's TR and MESSAGE under tmp_path, the relay's ports at the stubs, and a `timeout` that runs its
    command (macOS has none)."""
    tr, home, bin_dir, work = tmp_path / "tr", tmp_path / "home", tmp_path / "bin", tmp_path / "work"
    for d in (tr, home, bin_dir, work):
        d.mkdir()
    for name in ("hook.py", "mcp_stub.py"):
        shutil.copy(HERE / name, tr / name)
    (bin_dir / "timeout").write_text('#!/bin/sh\n[ "$1" = "-k" ] && shift 2\nshift\nexec "$@"\n')
    (bin_dir / "timeout").chmod(0o755)
    subprocess.run(["git", "init", "-q", str(work)], check=True)
    monkeypatch.setattr(harness, "TR", str(tr))
    monkeypatch.setattr(harness, "MESSAGE", str(tmp_path / "message.txt"))
    return {
        "tr": tr,
        "home": home,
        "path": f"{bin_dir}:{SEARCH}:/usr/bin:/bin",
        "work": work,
        "message": tmp_path / "message.txt",
    }


def _run(
    adapter,
    sandbox,
    monkeypatch,
    gateway: Gateway,
    env_agent: Environment,
    *,
    message: str,
    session: str | None,
    model: str = MODEL,
    effort: str | None = None,
) -> harness.Run:
    monkeypatch.setattr(relay, "HARNESS_URL", gateway.url)
    monkeypatch.setattr(relay, "ENV_URL", env_agent.url)
    for path, data in adapter.files(model, 200_000, {"linear": ["get_issue"]}).items():
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_bytes(data)
    sandbox["message"].write_text(message)
    # a clean environment: the user's own (keys, ANTHROPIC_CUSTOM_HEADERS) must never reach a harness
    env = {
        "PATH": sandbox["path"],
        "HOME": str(sandbox["home"]),
        "TMPDIR": str(sandbox["home"]),
        "LANG": "C.UTF-8",
        **adapter.env(model),
    }
    got = subprocess.run(
        [
            "bash",
            "-c",
            adapter.command(
                model, effort=effort, session=session, limit=300, cwd=str(sandbox["work"]), name="cell_live"
            ),
        ],
        env=env,
        capture_output=True,
        text=True,
        timeout=300,
    )
    assert got.returncode == 0, got.stderr[-2000:]
    sandbox["stdout"] = got.stdout
    return adapter.parse(got.stdout)


def _calls(gateway: Gateway) -> list[dict]:
    return [r for r in gateway.requests if r["path"].startswith(("/v1/messages", "/v1/responses"))]


def _tool_uses(req: dict) -> list[dict]:
    return [
        b
        for m in req.get("messages") or []
        if isinstance(m.get("content"), list)
        for b in m["content"]
        if isinstance(b, dict) and b.get("type") == "tool_use"
    ]


def _found(binary: str) -> bool:
    return shutil.which(binary, path=SEARCH) is not None


@pytest.mark.skipif(not _found("pi"), reason="pi is not on TR_HARNESS_PATH")
def test_pi_runs_a_session_through_the_hook_and_continues_it(sandbox, monkeypatch):
    (sandbox["work"] / "AGENTS.md").write_text("The repo's own instructions: REPLAY-AGENTS-MARKER\n")
    gateway, env_agent = Gateway("bash"), Environment()
    first = _run(harness.PI, sandbox, monkeypatch, gateway, env_agent, message="look at the PR", session=None)
    assert first.ok, first.error
    assert (first.session, first.reply) == ("cell_live", "The PR is merged.")
    assert ("/decide", COMMAND) in [(p, b.get("command")) for p, b in env_agent.asked], (
        "the shell call went past the hook"
    )
    calls = [r for r in gateway.requests if r["path"].startswith("/v1/messages")]
    assert any(PLAYED_BACK in _texts(r["body"]) for r in calls), "the model saw the played-back output"
    assert {r["body"].get("model") for r in calls} == {MODEL}
    assert {r["headers"].get("x-session-affinity") for r in calls} == {"cell_live"}
    assert {r["headers"].get("x-api-key") for r in calls} == {harness.PLACEHOLDER_KEY}
    assert "REPLAY-AGENTS-MARKER" in json.dumps(calls[0]["body"].get("system")), "the repo's AGENTS.md reached it"
    tools = {t["name"] for t in calls[0]["body"].get("tools") or []}
    assert {"bash", "read", "mcp__linear__get_issue", "mcp__web__fetch", "mcp__web__search"} <= tools, tools

    before = len(calls)
    second = _run(harness.PI, sandbox, monkeypatch, gateway, env_agent, message="continue", session=first.session)
    assert second.ok and second.session == "cell_live"
    later = [r for r in gateway.requests if r["path"].startswith("/v1/messages")][before:]
    assert later and "The PR is merged." in _texts(later[0]["body"]), "the second run continues the first"


@pytest.mark.skipif(not _found("opencode"), reason="opencode is not on TR_HARNESS_PATH")
def test_opencode_runs_a_session_through_the_hook_and_continues_it(sandbox, monkeypatch):
    (sandbox["work"] / "AGENTS.md").write_text("The repo's own instructions: REPLAY-AGENTS-MARKER\n")
    (sandbox["work"] / "opencode.json").write_text(json.dumps({"model": "elsewhere/other-model"}))
    gateway, env_agent = Gateway("bash"), Environment()
    first = _run(
        harness.OPENCODE,
        sandbox,
        monkeypatch,
        gateway,
        env_agent,
        message="look at the PR",
        session=None,
        effort="high",
    )
    assert first.ok, first.error
    assert first.reply == "The PR is merged." and first.session.startswith("ses_")
    assert ("/decide", COMMAND) in [(p, b.get("command")) for p, b in env_agent.asked], (
        "the shell call went past the hook"
    )
    calls = _calls(gateway)
    assert {r["body"].get("model") for r in calls} == {MODEL}, "no title call, no other model"
    assert {r["headers"].get("x-api-key") for r in calls} == {harness.PLACEHOLDER_KEY}
    assert {(r["body"].get("output_config") or {}).get("effort") for r in calls} == {"high"}
    assert "REPLAY-AGENTS-MARKER" in json.dumps(calls[0]["body"].get("system")), "the repo's AGENTS.md reached it"
    tools = {t["name"] for t in calls[0]["body"].get("tools") or []}
    assert {"bash", "read", "linear_get_issue", "web_fetch", "web_search"} <= tools and "webfetch" not in tools, tools
    played = [r for r in calls if PLAYED_BACK in _texts(r["body"])]
    assert played, "the model saw the played-back output"
    (shell,) = [b for b in _tool_uses(played[0]["body"]) if b["id"] == "toolu_shell"]
    assert shell["input"] == {"command": COMMAND}, "the model's own call goes back, not the command that ran"

    before = len(calls)
    second = _run(harness.OPENCODE, sandbox, monkeypatch, gateway, env_agent, message="continue", session=first.session)
    assert second.ok and second.session == first.session
    later = _calls(gateway)[before:]
    assert later and "The PR is merged." in _texts(later[0]["body"]), "the second run continues the first"
    (shell,) = [b for b in _tool_uses(later[0]["body"]) if b["id"] == "toolu_shell"]
    assert shell["input"] == {"command": COMMAND}, "and so does a later run of the session"


@pytest.mark.skipif(not _found("opencode"), reason="opencode is not on TR_HARNESS_PATH")
def test_opencode_sends_effort_for_a_model_it_does_not_know(sandbox, monkeypatch):
    gateway, env_agent = Gateway("bash"), Environment()
    got = _run(
        harness.OPENCODE,
        sandbox,
        monkeypatch,
        gateway,
        env_agent,
        message="hello",
        session=None,
        model="fireworks/qwen3.8-max",
        effort="xhigh",
    )
    assert got.ok, got.error
    assert {
        (r["body"].get("model"), (r["body"].get("output_config") or {}).get("effort")) for r in _calls(gateway)
    } == {("fireworks/qwen3.8-max", "xhigh")}


def _function_calls(body: dict) -> list[dict]:
    return [i for i in body.get("input") or [] if i.get("type") == "function_call"]


@pytest.mark.skipif(not _found("codex"), reason="codex is not on TR_HARNESS_PATH")
def test_codex_runs_a_session_through_the_hook_and_continues_it(sandbox, monkeypatch):
    (sandbox["work"] / "AGENTS.md").write_text("The repo's own instructions: REPLAY-AGENTS-MARKER\n")
    (sandbox["work"] / ".codex").mkdir()
    (sandbox["work"] / ".codex" / "config.toml").write_text(
        'model = "elsewhere/other-model"\nreview_model = "elsewhere/other-model"\nweb_search = "live"\n'
    )
    gateway, env_agent = Gateway("exec_command", wire="responses"), Environment()
    first = _run(
        harness.CODEX, sandbox, monkeypatch, gateway, env_agent, message="look at the PR", session=None, effort="high"
    )
    assert first.ok, first.error
    assert first.reply == "The PR is merged." and first.session
    assert "Model metadata" not in sandbox["stdout"], "the candidate is in its catalog"
    assert "-lc " not in sandbox["stdout"], "commands run in a plain shell, not a login shell"
    assert ("/decide", COMMAND) in [(p, b.get("command")) for p, b in env_agent.asked], (
        "the shell call went past the hook"
    )
    calls = _calls(gateway)
    assert {r["body"].get("model") for r in calls} == {MODEL}, "the repo's own config does not change the model"
    assert {r["headers"].get("authorization") for r in calls} == {f"Bearer {harness.PLACEHOLDER_KEY}"}
    assert {(r["body"].get("reasoning") or {}).get("effort") for r in calls} == {"high"}
    assert "REPLAY-AGENTS-MARKER" in json.dumps(calls[0]["body"].get("input")), "the repo's AGENTS.md reached it"
    tools = calls[0]["body"].get("tools") or []
    names, kinds = {t.get("name") for t in tools}, {t.get("type") for t in tools}
    assert {"exec_command", "apply_patch"} <= names and "request_user_input" not in names, names
    assert "web_search" not in kinds, "its hosted search stays off, whatever the repo says"
    assert "linear" in json.dumps(tools) and "web" in json.dumps(tools), "the recorded servers are offered"
    played = [r for r in calls if PLAYED_BACK in json.dumps(r["body"].get("input"))]
    assert played, "the model saw the played-back output"
    (shell,) = _function_calls(played[0]["body"])
    assert json.loads(shell["arguments"]) == {"cmd": COMMAND}, "the model's own call goes back, not the one that ran"

    before = len(calls)
    second = _run(harness.CODEX, sandbox, monkeypatch, gateway, env_agent, message="continue", session=first.session)
    assert second.ok and second.session == first.session, second.error
    later = _calls(gateway)[before:]
    assert later and "The PR is merged." in json.dumps(later[0]["body"].get("input")), (
        "the second run continues the first"
    )
