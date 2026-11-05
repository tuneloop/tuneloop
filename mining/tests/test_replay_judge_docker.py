"""A comparison judged end to end on a real Docker daemon (`-m docker`) and a real Postgres
(TUNELOOP_TEST_DATABASE_URL): real Claude Code, from the task's harness layer, judges two cells in a sandbox with
no network, each side's changes in its own worktree at `start`, and reaches a stub gateway on the host through the
relay (docs/task-replay.md §6). The stub has the judge run `git diff` in both worktrees first, then answers with its
judgment once it has seen what they hold, so the worktrees are checked by Claude Code itself. Slow: the layer
installs Claude Code from npm."""

import gzip
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import docker
import pytest

from test_replay_cell import URL, Blobs, conn  # noqa: F401  (conn: the schema fixture)
from test_replay_cell_docker import sse, task_image
from test_sandbox_fakes import docker_answers
from tuneloop_mining.replay import cell as cell_mod
from tuneloop_mining.replay import db, judging, pairwise
from tuneloop_mining.sandbox.base import Limits
from tuneloop_mining.sandbox.docker import DockerProvider

pytestmark = [pytest.mark.docker, pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")]
OPUS, HAIKU, JUDGE = "bedrock/claude-opus-5-5", "bedrock/claude-haiku-5-5", "bedrock/judge"
HOME = "/Users/dev/app"
PATCH_A = "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n"
PATCH_B = "diff --git a/b.py b/b.py\nnew file mode 100644\n--- /dev/null\n+++ b/b.py\n@@ -0,0 +1 @@\n+y = 3\n"
LOOK = f"git -C /judge/a/repo diff start --stat; git -C /judge/b/repo diff start --stat; ls {HOME}/node_modules"


def sse_tool(tool_id: str, name: str, answer: dict) -> bytes:
    events = [
        {
            "type": "message_start",
            "message": {
                "id": f"msg_{tool_id}",
                "type": "message",
                "role": "assistant",
                "model": JUDGE,
                "content": [],
                "stop_reason": None,
                "usage": {"input_tokens": 12, "output_tokens": 1},
            },
        },
        {
            "type": "content_block_start",
            "index": 0,
            "content_block": {"type": "tool_use", "id": tool_id, "name": name, "input": {}},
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


def results(req: dict) -> dict[str, str]:
    """tool_use_id → the text of its result, over the request's messages."""
    out = {}
    for m in req.get("messages") or []:
        for b in m.get("content") if isinstance(m.get("content"), list) else []:
            if isinstance(b, dict) and b.get("type") == "tool_result":
                c = b.get("content")
                out[b.get("tool_use_id")] = (
                    c if isinstance(c, str) else "".join(x.get("text", "") for x in c or [] if isinstance(x, dict))
                )
    return out


JUDGMENT = {
    "criteria": {c: {"evidence": "read both worktrees", "preference": "A"} for c, _ in pairwise.CRITERIA["implement"]},
    "overall": {"evidence": "A changed what was asked", "preference": "A_slightly"},
    "analysis": "A changed a.py as the user asked; B added an unrelated file.",
}


@pytest.fixture
def gateway():
    seen = {"looked": None, "models": set(), "parts": set(), "keys": set()}

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _send(self, status, ctype, body):
            self.send_response(status)
            self.send_header("content-type", ctype)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            self._send(
                200,
                "application/json",
                json.dumps(
                    {
                        "data": [{"id": m, "type": "model", "display_name": m} for m in (OPUS, HAIKU, JUDGE)],
                        "has_more": False,
                    }
                ).encode(),
            )

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("content-length") or 0))
            if "count_tokens" in self.path:
                return self._send(200, "application/json", b'{"input_tokens": 12}')
            req = json.loads(body or b"{}")
            seen["parts"].add(self.headers.get("x-tuneloop-replay-cell", ""))
            seen["keys"].add(self.headers.get("x-tuneloop-key", ""))
            seen["models"].add(req.get("model"))
            if not req.get("stream"):
                msg = {
                    "id": "m",
                    "type": "message",
                    "role": "assistant",
                    "model": req.get("model"),
                    "content": [{"type": "text", "text": "ok"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 1, "output_tokens": 1},
                }
                return self._send(200, "application/json", json.dumps(msg).encode())
            tools = [t.get("name") for t in req.get("tools") or []]
            got = results(req)
            if "StructuredOutput" not in tools:
                return self._send(200, "text/event-stream", sse("ok"))
            if "toolu_judged" in got:
                return self._send(200, "text/event-stream", sse("Judged."))
            if "toolu_look" in got:
                seen["looked"] = got["toolu_look"]
                return self._send(200, "text/event-stream", sse_tool("toolu_judged", "StructuredOutput", JUDGMENT))
            return self._send(
                200,
                "text/event-stream",
                sse_tool("toolu_look", "Bash", {"command": LOOK, "description": "What each side changed"}),
            )

        def log_message(self, *a):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", seen
    server.shutdown()


def task_with_dependencies(provider) -> tuple[str, str]:
    """The task snapshot, with an installed dependency folder git ignores: linked into each side's worktree; and
    the image it was made from, which can go only once the snapshot has."""
    base = task_image(provider)
    sb = provider.start(base, limits=Limits(cpu=1, memory_mb=1024, timeout_s=900))
    try:
        got = sb.exec(
            f"cd {HOME} && mkdir -p node_modules/left-pad && echo 1 > node_modules/left-pad/index.js && "
            "echo node_modules > .gitignore && git add .gitignore && git commit -qm ignore && git tag -f start",
            timeout=120,
        )
        assert got.code == 0, got.stderr
        return sb.snapshot(), base
    finally:
        sb.close()


def seed(conn, blobs, image):  # noqa: F811
    conn.execute(
        "insert into org_sandbox (org_id, provider, max_sandboxes, mining_model, mining_key, updated_by, judges) "
        "values ('o1', 'docker', 4, %s, '{\"sealed\": true}', 'u', %s)",
        (OPUS, [JUDGE]),
    )
    conn.execute(
        "insert into datasets (org_id, id, name, created_by, size, status) values ('o1', 'd1', 'd', 'u', 1, 'done')"
    )
    sandbox = {
        "snapshot": {"provider": "docker", "ref": image, "key": "sk"},
        "input": "set x to 2",
        "task_type": "coding:implement",
        "cwd": HOME,
        "checkouts": [{"path": HOME, "repo": "acme/app", "base": "abc"}],
    }
    host = {"reference": {"kind": "code", "data": {"patch_blob": blobs.put(PATCH_A.encode())}}, "captured_calls": []}
    conn.execute(
        "insert into tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, "
        "repo, spec_version, sandbox, host, frozen_by) values ('o1', 'tr-1', 'k', 1, 'h', 's', 'coding:implement', "
        "'{}', 'acme/app', 1, %s, %s, 'freeze v2')",
        (json.dumps(sandbox), json.dumps(host)),
    )
    conn.execute("insert into dataset_tasks (org_id, dataset_id, task_id) values ('o1', 'd1', 'tr-1')")
    settings = {"effort": None, "parallel": 2, "grader": OPUS, "simulator": OPUS, "environment": OPUS}
    conn.execute(
        "insert into replay_runs (org_id, id, dataset_id, label, harness, models, settings, cells, created_by, "
        "status) values ('o1', 'run_1', 'd1', 'l', 'claude-code', %s, %s, 2, 'u', 'running')",
        ([OPUS, HAIKU], json.dumps(settings)),
    )
    for model, patch in ((OPUS, PATCH_A), (HAIKU, PATCH_B)):
        doc = {
            "sessionId": model,
            "events": [
                {
                    "kind": "user",
                    "text": "set x to 2",
                    "requestId": "q",
                    "blocks": [{"type": "text", "text": "set x to 2"}],
                },
                {"kind": "assistant", "blocks": [{"type": "text", "text": f"Done ({model})."}]},
            ],
            "toolCalls": [],
        }
        kept = {
            "transcript": blobs.put(gzip.compress(json.dumps(doc).encode())),
            "verifier/agent.patch": blobs.put(patch.encode()),
        }
        conn.execute(
            "insert into replay_cells (org_id, id, run_id, task_id, model, harness, status, score, detail, blobs, "
            "started_at, finished_at) values ('o1', %s, 'run_1', 'tr-1', %s, 'claude-code', 'ok', 0.8, %s, %s, now(), now())",
            (
                f"cell_{model.split('-')[-3]}",
                model,
                json.dumps({"runs": [{"message": "set x to 2", "reply": "Done."}]}),
                json.dumps(kept),
            ),
        )


def test_real_claude_code_judges_two_sides_in_their_worktrees_with_no_network(conn, gateway):  # noqa: F811
    if not docker_answers():
        pytest.skip("`docker version` did not answer within 5 seconds")
    provider, blobs = DockerProvider(), Blobs()
    image, base = task_with_dependencies(provider)
    try:
        _judge(conn, gateway, provider, blobs, image)
    finally:  # the task image and its harness layer: snapshots are never deleted otherwise
        layers = [r for (r,) in conn.execute("select ref from replay_images where ref is not null").fetchall()]
        for ref in [*layers, image, base]:
            try:
                docker.from_env().images.remove(ref, force=True)
            except docker.errors.DockerException:
                pass


def _judge(conn, gateway, provider, blobs, image):  # noqa: F811
    url, seen = gateway
    seed(conn, blobs, image)
    assert judging.close(conn)["judging"] == [("o1", "run_1")]
    claimed = db.claim_comparison(conn)
    assert claimed is not None and claimed.judge_model == JUDGE
    ctx = cell_mod.Context(
        conn=conn,
        blobs=blobs,
        gateway_url=url,
        provider_of=lambda s: provider,
        mining_key_of=lambda s: "tl_sk_mining",
        document_of=lambda o, s: None,
    )
    line = judging.judge_one(ctx, claimed)
    assert ": ok A_slightly" in line, line

    row = conn.execute(
        "select status, preference, analysis, criteria, blobs, side_a from replay_comparisons"
    ).fetchone()
    assert row[:3] == ("ok", "A_slightly", JUDGMENT["analysis"])
    assert row[3]["correctness"] == {"preference": "A", "evidence": "read both worktrees"}
    md = blobs.get(row[4]["judge"]).decode()
    assert "did not apply" not in md, "both patches applied whole"
    a_is_opus = row[5] == pairwise.side_key(OPUS, "claude-code")

    looked = seen["looked"] or ""
    first, second = (" a.py | 2 +-", " b.py | 1 +") if a_is_opus else (" b.py | 1 +", " a.py | 2 +-")
    assert first in looked and second in looked, looked
    assert looked.index(first) < looked.index(second), "each side's changes in its own worktree"
    assert "left-pad" in looked, "the checkout's installed dependencies are there for the judge"
    assert seen["parts"] == {f"{claimed.id}/judge"}, "every call is the comparison's judge part"
    assert seen["keys"] == {"tl_sk_mining"}
    assert seen["models"] == {JUDGE}, "every model the judge's Claude Code picks is the judge's"

    assert judging.close(conn, boot=20)["done"] == [("o1", "run_1")]
    assert conn.execute("select count(*) from replay_ratings where pool = 'dataset:d1'").fetchone()[0] > 0
