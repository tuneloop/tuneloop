"""Each harness adapter run for real on the host (`-m harness`, TR_HARNESS_PATH naming the folders the harnesses'
binaries and a Node new enough for them are in): the adapter's own files, environment, command and parser, with its paths under a temporary TR,
against a stub gateway and a stub environment agent standing in for the relay's two ports
(docs/task-replay.md §5.2). Two runs of one session: in the first the model runs a shell command that the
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
    events = [{"type": "message_start", "message": {"id": "msg_1", "type": "message", "role": "assistant", "model": MODEL,
                                                    "content": [], "stop_reason": None,
                                                    "usage": {"input_tokens": 10, "output_tokens": 1}}}]
    for i, block in enumerate(content):
        if block["type"] == "text":
            events += [{"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}},
                       {"type": "content_block_delta", "index": i, "delta": {"type": "text_delta", "text": block["text"]}}]
        else:
            events += [{"type": "content_block_start", "index": i,
                        "content_block": {"type": "tool_use", "id": block["id"], "name": block["name"], "input": {}}},
                       {"type": "content_block_delta", "index": i,
                        "delta": {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}}]
        events.append({"type": "content_block_stop", "index": i})
    events += [{"type": "message_delta", "delta": {"stop_reason": stop}, "usage": {"output_tokens": 5}},
               {"type": "message_stop"}]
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


class Gateway:
    """A stub of the gateway behind the relay's harness port, on the Messages API: asked to start, the model runs
    COMMAND in the harness's shell tool; once that result is back, or asked anything else, it answers in text."""

    def __init__(self, shell_tool: str):
        self.shell_tool, self.requests = shell_tool, []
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
                test.requests.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()},
                                      "body": body})
                if "count_tokens" in self.path:
                    return self._send(200, "application/json", b'{"input_tokens": 10}')
                said = _texts(body)
                tools = [t.get("name") for t in body.get("tools") or []]
                if PLAYED_BACK in said:
                    reply = _messages_sse([{"type": "text", "text": "The PR is merged."}], "end_turn")
                elif "look at the PR" in said and test.shell_tool in tools and "continue" not in said:
                    reply = _messages_sse([{"type": "tool_use", "id": "toolu_shell", "name": test.shell_tool,
                                            "input": {"command": COMMAND}}], "tool_use")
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
                answer = ({"decision": "respond", "stdout": PLAYED_BACK + "\n", "exit_code": 0}
                          if self.path == "/decide" and body.get("command") == COMMAND else
                          {"text": "no such issue", "is_error": True} if self.path == "/call" else {"decision": "run"})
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
    return {"tr": tr, "home": home, "path": f"{bin_dir}:{SEARCH}:/usr/bin:/bin",
            "work": work, "message": tmp_path / "message.txt"}


def _run(adapter, sandbox, monkeypatch, gateway: Gateway, env_agent: Environment, *, message: str,
         session: str | None) -> harness.Run:
    monkeypatch.setattr(relay, "HARNESS_URL", gateway.url)
    monkeypatch.setattr(relay, "ENV_URL", env_agent.url)
    for path, data in adapter.files(MODEL, 200_000, {"linear": ["get_issue"]}).items():
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_bytes(data)
    sandbox["message"].write_text(message)
    # a clean environment: the user's own (keys, ANTHROPIC_CUSTOM_HEADERS) must never reach a harness
    env = {"PATH": sandbox["path"], "HOME": str(sandbox["home"]), "TMPDIR": str(sandbox["home"]), "LANG": "C.UTF-8",
           **adapter.env(MODEL)}
    got = subprocess.run(["bash", "-c", adapter.command(MODEL, effort=None, session=session, limit=300,
                                                        cwd=str(sandbox["work"]), name="cell_live")],
                         env=env, capture_output=True, text=True, timeout=300)
    assert got.returncode == 0, got.stderr[-2000:]
    return adapter.parse(got.stdout)


def _found(binary: str) -> bool:
    return shutil.which(binary, path=SEARCH) is not None


@pytest.mark.skipif(not _found("pi"), reason="pi is not on TR_HARNESS_PATH")
def test_pi_runs_a_session_through_the_hook_and_continues_it(sandbox, monkeypatch):
    gateway, env_agent = Gateway("bash"), Environment()
    first = _run(harness.PI, sandbox, monkeypatch, gateway, env_agent, message="look at the PR", session=None)
    assert first.ok, first.error
    assert (first.session, first.reply) == ("cell_live", "The PR is merged.")
    assert ("/decide", COMMAND) in [(p, b.get("command")) for p, b in env_agent.asked], "the shell call went past the hook"
    calls = [r for r in gateway.requests if r["path"].startswith("/v1/messages")]
    assert any(PLAYED_BACK in _texts(r["body"]) for r in calls), "the model saw the played-back output"
    assert {r["body"].get("model") for r in calls} == {MODEL}
    assert {r["headers"].get("x-session-affinity") for r in calls} == {"cell_live"}
    assert {r["headers"].get("x-api-key") for r in calls} == {harness.PLACEHOLDER_KEY}
    tools = {t["name"] for t in calls[0]["body"].get("tools") or []}
    assert {"bash", "read", "mcp__linear__get_issue", "mcp__web__fetch", "mcp__web__search"} <= tools, tools

    before = len(calls)
    second = _run(harness.PI, sandbox, monkeypatch, gateway, env_agent, message="continue", session=first.session)
    assert second.ok and second.session == "cell_live"
    later = [r for r in gateway.requests if r["path"].startswith("/v1/messages")][before:]
    assert later and "The PR is merged." in _texts(later[0]["body"]), "the second run continues the first"
