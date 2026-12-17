"""A cell end to end on a real Docker daemon (`-m docker`) and a real Postgres
(TUNELOOP_TEST_DATABASE_URL): each real harness, from the harness image
mounted into the cell's sandbox, runs as root with no network and reaches a stub
gateway on the host through the relay (docs/internal/task-replay.md §13), and Claude
Code grades it. The stub answers as the Messages API or the Responses API
streams, so nothing is spent; the simulated user and the environment agent are
fakes. Slow: the harness image installs every harness from npm, and the base image runs
under emulation on an arm64 host. So it runs only with `--slow`: nightly in CI
(`.github/workflows/nightly.yml`), not on every pull request."""

import dataclasses
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

import sandbox_under_test as sut
from test_replay_cell import (  # noqa: F401  (conn: the schema fixture)
    HOME,
    MEMORY_DIR,
    PATCH,
    Blobs,
    Harness,
    SimModel,
    conn,
    full_marks,
    run,
    seed,
)
from test_replay_harness_live import _responses_sse
from tuneloop_mining.replay import cell as cell_mod
from tuneloop_mining.replay import db, simulator
from tuneloop_mining.sandbox.base import Limits
from tuneloop_mining.study import grade

pytestmark = [pytest.mark.docker, pytest.mark.slow]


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
            if self.path.endswith("/responses"):  # Codex
                return self._send(
                    200, "text/event-stream", _responses_sse({"text": "Done: the parser is in."}, req.get("model"))
                )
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
                tools = req.get("tools") or []
                grading.append([t.get("name") for t in tools])
                structured = next((t for t in tools if "structured" in (t.get("name") or "").lower()), None)
                if structured and not answered(req):
                    crits = ((structured.get("input_schema") or {}).get("properties") or {}).get("criteria") or {}
                    rubric = "session" if "outcome" in (crits.get("properties") or {}) else "session_answer"
                    return self._send(200, "text/event-stream", sse_tool(structured["name"], full_marks(rubric)))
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
    sb = provider.start(sut.IMAGE, limits=Limits(cpu=1, memory_mb=1024, timeout_s=900))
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


@pytest.fixture(scope="module")
def harness_refs():
    """Locally built harness images from this module: kept across tests so the second doesn't rebuild, then removed."""
    refs: list[str] = []
    yield refs
    sut.remove(list(dict.fromkeys(refs)))


def test_real_claude_code_replays_a_task_through_the_relay_with_no_network(conn, gateway, harness_refs):  # noqa: F811
    provider = sut.provider()
    blobs = Blobs()
    image = task_image(provider)
    kept = [  # what the session's Claude Code loaded at its start (AL-269)
        ("/Users/dev/.claude/CLAUDE.md", "user", "al269 user marker: be terse.\n"),
        (f"{MEMORY_DIR}/MEMORY.md", "memory", "# Memory Index\n\n- [Probe](probe.md) — al269 memory marker\n"),
    ]
    claimed = seed(conn, blobs, ref=image, provider=provider.name, instructions=kept)
    # what a study run puts on its session's prep for the grader (`study/run.py`): the session's reference, one patch
    claimed.task.host["study"] = {
        "reference": {
            "patches": [
                {"checkout": HOME, "branch": "main", "from": "start", "base": "abc", "files": ["a.py"],
                 "patch_blob": blobs.put(PATCH.encode()), "evidence": None, "files_without_evidence": []}
            ],
            "empty": None,
            "flags": [],
            "summary": {},
        },
        "decisions": [],
    }  # fmt: skip
    conn.execute(  # the organization runs it too; the CLI's login stands in for its token
        "update org_sandbox set provider = %s, modal_token_id = %s, modal_token_secret = %s",
        (provider.name, *(("cli", '{"sealed": true}') if provider.name == "modal" else (None, None))),
    )
    try:
        _replay(conn, gateway, provider, blobs, claimed)
    finally:  # the task image now, any locally built harness image once the module ends (keep pulled published ones)
        harness_refs += [
            r for (r,) in conn.execute("select ref from harness_images where ref is not null and how = 'build'")
        ]
        sut.remove([image])


def _replay(conn, gateway, provider, blobs, claimed):  # noqa: F811
    url, sent = gateway
    t = Harness(conn, blobs)
    ctx = cell_mod.Context(
        conn=conn,
        blobs=blobs,
        gateway_url=url,
        provider_of=lambda setup: provider,
        mining_key_of=lambda setup: "tl_sk_mining",
        document_of=lambda org, sid: None,
        model_of=lambda u, k, m, headers: SimModel(t, headers),
        sleep=lambda s: None,  # no capture to wait on: each rebuild comes back empty at once
    )
    out = run(t, claimed, ctx, grade=grade.phase)
    assert out.status == "ok", (out.error, out.detail.get("runs"))
    # the stub candidate changed no file where the session's reference did, so the final decision nudged once (AL-264)
    assert [r["reply"] for r in out.detail["runs"]] == ["Done: the parser is in."] * 3
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "use option 2", simulator.NUDGE]
    assert out.stopped_reason == "the simulated user ended"

    every = [s for s in sent if s["method"] == "POST" and s["path"].startswith("/v1/messages")]
    assert every, "Claude Code reached the gateway through the relay"
    for s in every:
        assert s["headers"]["x-tuneloop-key"] == "tl_sk_mining"
        assert s["headers"]["x-tuneloop-synthetic"] == "replay"
        assert "x-api-key" not in s["headers"]
    parts = {s["headers"]["x-tuneloop-replay-cell"] for s in every}
    assert parts == {"cell_1/agent-1", "cell_1/agent-2", "cell_1/agent-3", "cell_1/grader"}
    calls = [s for s in every if "/agent-" in s["headers"]["x-tuneloop-replay-cell"]]
    models = {json.loads(s["body"]).get("model") for s in calls if not s["path"].endswith("count_tokens")}
    assert models == {"bedrock/claude-sonnet-5-5"}, "every model Claude Code picks is the candidate, `[1m]` stripped"
    graders = [s for s in every if s["headers"]["x-tuneloop-replay-cell"] == "cell_1/grader"]
    assert {json.loads(s["body"]).get("model") for s in graders if not s["path"].endswith("count_tokens")} == {
        "bedrock/grader"
    }, "every model the grader's Claude Code picks is the grader's"
    print("grader tools:", grading)
    assert out.detail["grade"]["ok"], out.detail["grade"]
    assert (out.score, out.verdict) == (1.0, "resolved"), (
        "scored by the grader alone while SESSION_GATES is off (AL-277)"
    )
    assert out.detail["settings"]["model_id"] == "bedrock/claude-sonnet-5-5[1m]"
    assert out.detail["settings"]["window"] == 1_000_000
    listing = [s for s in sent if s["method"] == "GET" and "x-tuneloop-replay-cell" not in s["headers"]]
    assert listing and listing[0]["headers"]["x-tuneloop-key"] == "tl_sk_mining", "the worker's own look, on the key"
    print("betas:", sorted({s["headers"].get("anthropic-beta", "") for s in calls}))
    opening = next(
        json.loads(s["body"])
        for s in calls
        if s["headers"]["x-tuneloop-replay-cell"] == "cell_1/agent-1" and not s["path"].endswith("count_tokens")
    )
    shown = json.dumps(opening["messages"][0])
    assert f"Contents of {MEMORY_DIR}/MEMORY.md (user's auto-memory" in shown and "al269 memory marker" in shown
    assert "Contents of /root/.claude/CLAUDE.md (user's private global" in shown and "al269 user marker" in shown
    assert MEMORY_DIR in json.dumps(opening.get("system")), "its memory is kept where the session's was"
    assert db.prep(conn, "o1", "tr-1", cell_mod.PREP_VERSION) is None, (
        "SESSION_LIMITS leaves tests off (AL-277), so no prep is kept"
    )


def test_codex_opencode_and_pi_each_replay_a_task_through_the_relay_with_no_network(conn, gateway, harness_refs):  # noqa: F811
    """One task, one harness image, a cell in each of the other harnesses in turn."""
    provider = sut.provider()
    blobs = Blobs()
    image = task_image(provider)
    first = seed(conn, blobs, harness_name="codex", ref=image, provider=provider.name)
    conn.execute(  # the organization runs it too; the CLI's login stands in for its token
        "update org_sandbox set provider = %s, modal_token_id = %s, modal_token_secret = %s",
        (provider.name, *(("cli", '{"sealed": true}') if provider.name == "modal" else (None, None))),
    )
    cells = [first]
    for h in ("opencode", "pi"):
        cells.append(dataclasses.replace(first, id=f"cell_{h}", run_id=f"run_{h}", harness=h))
    try:
        for claimed in cells:
            _replay_in(conn, gateway, provider, blobs, claimed)
    finally:
        harness_refs += [
            r for (r,) in conn.execute("select ref from harness_images where ref is not null and how = 'build'")
        ]
        sut.remove([image])


def _replay_in(conn, gateway, provider, blobs, claimed):  # noqa: F811
    url, sent = gateway
    before = len(sent)
    t = Harness(conn, blobs)
    ctx = cell_mod.Context(
        conn=conn,
        blobs=blobs,
        gateway_url=url,
        provider_of=lambda setup: provider,
        mining_key_of=lambda setup: "tl_sk_mining",
        document_of=lambda org, sid: None,
        model_of=lambda u, k, m, headers: SimModel(t, headers),
        sleep=lambda s: None,  # no capture to wait on: each rebuild comes back empty at once
    )
    out = run(t, claimed, ctx, grade=grade.phase)
    h = claimed.harness
    assert out.status == "ok", (h, out.error, out.detail.get("runs"))
    failed = [  # what a failed run said, and the end of its output
        (n, r["error"], (blobs.get(out.blobs.get(f"runs/{n}")) or b"")[-1500:].decode("utf-8", "replace"))
        for n, r in enumerate(out.detail["runs"], 1)
        if not r["ok"]
    ]
    assert [r["reply"] for r in out.detail["runs"]] == ["Done: the parser is in."] * 3, (h, failed)
    assert [r["message"] for r in out.detail["runs"]] == ["add a parser", "use option 2", simulator.NUDGE], h
    every = [s for s in sent[before:] if s["method"] == "POST" and s["path"].startswith("/v1/")]
    for s in every:
        assert s["headers"]["x-tuneloop-key"] == "tl_sk_mining", h
        assert s["headers"]["x-tuneloop-synthetic"] == "replay", h
        assert "x-api-key" not in s["headers"] and "authorization" not in s["headers"], (
            h,
            "the placeholder is dropped",
        )
    cell = claimed.id
    assert {s["headers"]["x-tuneloop-replay-cell"] for s in every} == {
        f"{cell}/agent-1",
        f"{cell}/agent-2",
        f"{cell}/agent-3",
        f"{cell}/grader",
    }
    agent = [
        s for s in every if "/agent-" in s["headers"]["x-tuneloop-replay-cell"] and "count_tokens" not in s["path"]
    ]
    wire = "/v1/responses" if h == "codex" else "/v1/messages"
    assert agent and all(s["path"].startswith(wire) for s in agent), (h, {s["path"] for s in agent})
    assert {json.loads(s["body"]).get("model") for s in agent} == {"bedrock/claude-sonnet-5-5"}, (h, "the candidate")
    assert (out.detail["settings"]["model_id"], out.detail["settings"]["window"]) == (
        "bedrock/claude-sonnet-5-5",
        1_000_000,
    ), (h, "the bare id; the window from its own config")
    assert out.detail["grade"]["ok"], (h, out.detail["grade"])
