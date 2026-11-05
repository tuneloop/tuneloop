"""A cell end to end on a real Docker daemon (`-m docker`) and a real Postgres
(TUNELOOP_TEST_DATABASE_URL): real Claude Code, installed by the task's
harness layer, runs as root in a sandbox with no network and reaches a stub
gateway on the host through the relay (docs/task-replay.md §13). The stub
answers as the Messages API streams, so nothing is spent; the simulated user
and the environment agent are fakes. Slow: the layer installs Claude Code from
npm, and the base image runs under emulation on an arm64 host."""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import docker
import pytest

from test_replay_cell import Blobs, SimModel, conn, full_marks, seed  # noqa: F401  (conn: the schema fixture)
from test_sandbox_fakes import docker_answers
from tuneloop_mining.replay import cell as cell_mod
from tuneloop_mining.replay import db
from tuneloop_mining.sandbox.base import Limits
from tuneloop_mining.sandbox.docker import DockerProvider

IMAGE = "ghcr.io/tuneloop/sandbox:1"
pytestmark = pytest.mark.docker


def sse(text: str) -> bytes:
    events = [
        {
            "type": "message_start",
            "message": {
                "id": "msg_1",
                "type": "message",
                "role": "assistant",
                "model": "bedrock/claude-sonnet-5-5",
                "content": [],
                "stop_reason": None,
                "usage": {"input_tokens": 12, "output_tokens": 1},
            },
        },
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 3}},
        {"type": "message_stop"},
    ]
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


def sse_tool(name: str, answer: dict) -> bytes:
    """A reply that calls `name` with `answer`: the grader's structured output."""
    events = [
        {
            "type": "message_start",
            "message": {
                "id": "msg_2",
                "type": "message",
                "role": "assistant",
                "model": "bedrock/grader",
                "content": [],
                "stop_reason": None,
                "usage": {"input_tokens": 12, "output_tokens": 1},
            },
        },
        {
            "type": "content_block_start",
            "index": 0,
            "content_block": {"type": "tool_use", "id": "toolu_grade", "name": name, "input": {}},
        },
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "input_json_delta", "partial_json": json.dumps(answer)},
        },
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 30}},
        {"type": "message_stop"},
    ]
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


def answered(req: dict) -> bool:
    last = (req.get("messages") or [{}])[-1]
    content = last.get("content") if isinstance(last.get("content"), list) else []
    return any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content)


grading: list[list[str]] = []  # the grader's requests' tool names


@pytest.fixture
def gateway():
    sent = []
    grading.clear()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _send(self, status, ctype, body):
            self.send_response(status)
            self.send_header("content-type", ctype)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            sent.append(
                {"method": "GET", "path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}}
            )
            self._send(
                200,
                "application/json",
                json.dumps(
                    {
                        "data": [  # a 1M model, as the gateway lists one
                            {"id": "bedrock/claude-sonnet-5-5[1m]", "type": "model", "display_name": "Sonnet"},
                            *(
                                {"id": m, "type": "model", "display_name": m}
                                for m in ("bedrock/sim", "bedrock/env", "bedrock/grader")
                            ),
                        ],
                        "has_more": False,
                    }
                ).encode(),
            )

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("content-length") or 0))
            sent.append(
                {
                    "method": "POST",
                    "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": body,
                }
            )
            if "count_tokens" in self.path:
                return self._send(200, "application/json", b'{"input_tokens": 12}')
            req = json.loads(body or b"{}")
            if not req.get("stream"):
                msg = {
                    "id": "msg_1",
                    "type": "message",
                    "role": "assistant",
                    "model": req.get("model"),
                    "content": [{"type": "text", "text": "ok"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 1, "output_tokens": 1},
                }
                return self._send(200, "application/json", json.dumps(msg).encode())
            if self.headers.get("x-tuneloop-replay-cell", "").endswith("/grader"):
                tools = [t.get("name") for t in req.get("tools") or []]
                grading.append(tools)
                structured = next((t for t in tools if t and "structured" in t.lower()), None)
                if structured and not answered(req):
                    return self._send(200, "text/event-stream", sse_tool(structured, full_marks()))
                return self._send(200, "text/event-stream", sse("Graded."))
            self._send(200, "text/event-stream", sse("Done: the parser is in."))

        def log_message(self, *a):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", sent
    server.shutdown()


def task_image(provider) -> str:
    """A task snapshot: a checkout at the developer's own path, its `start` tagged, nothing of a harness."""
    sb = provider.start(IMAGE, limits=Limits(cpu=1, memory_mb=1024, timeout_s=900))
    try:
        got = sb.exec(
            "set -e; mkdir -p /Users/dev/app && cd /Users/dev/app && git init -q && "
            "git config user.email t@t && git config user.name t && echo 'x = 1' > a.py && "
            "git add -A && git commit -qm init && git tag start",
            timeout=120,
        )
        assert got.code == 0, got.stderr
        return sb.snapshot()
    finally:
        sb.close()


def test_real_claude_code_replays_a_task_through_the_relay_with_no_network(conn, gateway):  # noqa: F811
    if not docker_answers():
        pytest.skip("`docker version` did not answer within 5 seconds")
    provider = DockerProvider()
    blobs = Blobs()
    image = task_image(provider)
    claimed = seed(conn, blobs, ref=image)
    try:
        _replay(conn, gateway, provider, blobs, claimed)
    finally:  # the task image and its harness layer: snapshots are never deleted otherwise
        layers = [r for (r,) in conn.execute("select ref from replay_images where ref is not null").fetchall()]
        for ref in [*layers, image]:
            try:
                docker.from_env().images.remove(ref, force=True)
            except docker.errors.DockerException:
                pass


def _replay(conn, gateway, provider, blobs, claimed):  # noqa: F811
    url, sent = gateway
    asked = []

    class Test:
        pass

    t = Test()
    t.asked = asked
    ctx = cell_mod.Context(
        conn=conn,
        blobs=blobs,
        gateway_url=url,
        provider_of=lambda setup: provider,
        mining_key_of=lambda setup: "tl_sk_mining",
        document_of=lambda org, sid: None,
        model_of=lambda u, k, m, headers: SimModel(t, headers),
    )
    out = cell_mod.run(ctx, claimed)
    assert out.status == "ok", (out.error, out.detail.get("runs"))
    assert [r["reply"] for r in out.detail["runs"]] == ["Done: the parser is in.", "Done: the parser is in."]
    assert out.stopped_reason == "the simulated user ended"

    every = [s for s in sent if s["method"] == "POST" and s["path"].startswith("/v1/messages")]
    assert every, "Claude Code reached the gateway through the relay"
    for s in every:
        assert s["headers"]["x-tuneloop-key"] == "tl_sk_mining"
        assert s["headers"]["x-tuneloop-synthetic"] == "replay"
        assert "x-api-key" not in s["headers"]
    parts = {s["headers"]["x-tuneloop-replay-cell"] for s in every}
    assert parts == {"cell_1/agent-1", "cell_1/agent-2", "cell_1/grader"}
    calls = [s for s in every if "/agent-" in s["headers"]["x-tuneloop-replay-cell"]]
    models = {json.loads(s["body"]).get("model") for s in calls if not s["path"].endswith("count_tokens")}
    assert models == {"bedrock/claude-sonnet-5-5"}, "every model Claude Code picks is the candidate, `[1m]` stripped"
    graders = [s for s in every if s["headers"]["x-tuneloop-replay-cell"] == "cell_1/grader"]
    assert {json.loads(s["body"]).get("model") for s in graders if not s["path"].endswith("count_tokens")} == {
        "bedrock/grader"
    }, "every model the grader's Claude Code picks is the grader's"
    print("grader tools:", grading)
    assert out.detail["grade"]["ok"], out.detail["grade"]
    assert (out.score, out.verdict) == (0.0, "unresolved"), "the stub candidate changed nothing: the patch gate holds"
    assert out.detail["settings"]["model_id"] == "bedrock/claude-sonnet-5-5[1m]"
    assert out.detail["settings"]["window"] == 1_000_000
    listing = [s for s in sent if s["method"] == "GET" and "x-tuneloop-replay-cell" not in s["headers"]]
    assert listing and listing[0]["headers"]["x-tuneloop-key"] == "tl_sk_mining", "the worker's own look, on the key"
    print("betas:", sorted({s["headers"].get("anthropic-beta", "") for s in calls}))
    assert db.prep(conn, "o1", "tr-1", cell_mod.PREP_VERSION) is not None
