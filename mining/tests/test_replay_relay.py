"""The relay (docs/internal/task-replay.md §5.1): what a cell's sandbox asks of the
world goes to the worker over one exec stream held open into it. The
harness's model calls go on to the gateway; the hook's and the MCP stub's go
to the cell's environment agent, in the worker.

The sandbox's half (`relay_server`) runs here as a real subprocess on pipes,
as it runs under a provider's exec; the worker's half (`Relay`) forwards to a
local server that answers as the gateway does."""

import json
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import requests

from tuneloop_mining.replay import frames, relay_server
from tuneloop_mining.replay.relay import PipeStream, Relay, RelayError

KEY = "tl_sk_mining"
# A Messages reply that asks for one tool: what the relay reads of a call as it passes (AL-297; test_replay_tap.py).
TOOL_REPLY = b"".join(
    f"event: {e['type']}\ndata: {json.dumps(e)}\n\n".encode()
    for e in (
        {"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "name": "Read", "input": {}}},
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "input_json_delta", "partial_json": '{"file_path": "/r/a.py"}'},
        },
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 31}},
    )
)


def test_frames_come_back_whole_however_the_bytes_are_cut():
    sent = [({"t": "req", "id": 1, "src": "harness"}, b"\x00\xffbody"), ({"t": "end", "id": 1}, b"")]
    wire = b"".join(frames.encode(h, b) for h, b in sent)
    for size in (1, 3, 7, len(wire)):
        reader = frames.Reader()
        got = []
        for i in range(0, len(wire), size):
            got += reader.feed(wire[i : i + size])
        assert got == sent


def test_a_frame_too_large_is_refused_not_read():
    reader = frames.Reader(limit=16)
    with pytest.raises(frames.FrameError):
        reader.feed(frames.encode({"t": "req"}, b"x" * 64))


class ShortWrites:
    """A raw stdout as a gVisor sandbox's exec gives it: each write takes at most 32 KiB, and says how much."""

    def __init__(self):
        self.got = bytearray()

    def write(self, data) -> int:
        n = min(len(data), 32 << 10)
        self.got += bytes(data[:n])
        return n

    def flush(self) -> None:
        pass


def test_a_frame_goes_out_whole_when_stdout_takes_it_in_pieces():
    out = ShortWrites()
    body = bytes(range(256)) * 1000  # a request past one write, as a session's history soon is
    relay_server.Server(out).send({"t": "req", "id": 1, "src": "harness"}, body)
    assert frames.Reader().feed(bytes(out.got)) == [({"t": "req", "id": 1, "src": "harness"}, body)]


@pytest.fixture
def gateway():
    """A gateway that streams its answers in parts, and keeps what it was sent.
    `/v1/slow` waits for `release`; `/v1/limited` answers 429; `/v1/parts` sends
    one event, waits for `next_part`, then the rest."""
    sent = []
    release, next_part = threading.Event(), threading.Event()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("content-length") or 0))
            sent.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body})
            if self.path == "/v1/limited":
                text = json.dumps({"type": "error", "error": {"type": "rate_limit_error", "message": "slow down"}})
                self.send_response(429)
                self.send_header("content-type", "application/json")
                self.send_header("retry-after", "3")
                self.send_header("content-length", str(len(text)))
                self.end_headers()
                self.wfile.write(text.encode())
                return
            if self.path == "/v1/slow":
                release.wait(10)
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.send_header("transfer-encoding", "chunked")
            self.end_headers()
            parts = [b"event: one\ndata: {}\n\n", b'event: two\ndata: {"\xc3\xa9": 1}\n\n']
            if self.path == "/v1/tools":
                parts = [TOOL_REPLY[:40], TOOL_REPLY[40:]]
            for i, part in enumerate(parts):
                if i == 1 and self.path == "/v1/parts":
                    next_part.wait(10)
                self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")

        def do_GET(self):
            sent.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": b""})
            bare = self.path.split("?", 1)[0]
            if bare == "/v1beta/models":
                status, reply = 200, {"models": [gemini_entry(f"m/{i:03}") for i in range(40)]}
            elif bare.startswith("/v1beta/models/") and bare != "/v1beta/models/nope/x":
                status, reply = 200, gemini_entry(bare[len("/v1beta/models/") :])
            else:
                status, reply = 404, {"error": {"code": 404, "message": "no such model", "status": "NOT_FOUND"}}
            text = json.dumps(reply).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(text)))
            self.end_headers()
            self.wfile.write(text)

        def log_message(self, *a):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", sent, release, next_part
    release.set()
    next_part.set()
    server.shutdown()


def gemini_entry(model: str) -> dict:
    """A gateway's `/v1beta/models` entry for `model`, as `models.get` gives it."""
    return {
        "name": f"models/{model}",
        "baseModelId": model,
        "inputTokenLimit": 1_000_000,
        "outputTokenLimit": 65_535,
        "supportedGenerationMethods": ["generateContent", "streamGenerateContent", "countTokens"],
        "thinking": True,
    }


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def serve(port: int, env_port: int) -> subprocess.Popen:
    return subprocess.Popen(
        [sys.executable, "-m", "tuneloop_mining.replay.relay_server", "--port", str(port), "--env-port", str(env_port)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )


@pytest.fixture
def relayed(gateway, request):
    """The sandbox's relay server as a subprocess, and the worker's relay forwarding its calls: the harness's to
    `gateway`, the environment's to a fake environment agent that keeps what it was asked. A test's parameter, if
    any, is more of the relay's arguments."""
    url, sent, release, next_part = gateway
    port, env_port = free_port(), free_port()
    proc = serve(port, env_port)
    asked = []

    def environment(method, path, body):
        asked.append((method, path, json.loads(body or b"{}")))
        if path == "/decide":
            return 200, {"decision": "respond", "stdout": "rows", "stderr": "", "exit_code": 0}
        return 404, {"error": "no such route"}

    part = {"harness": "cell_1/agent-1"}
    relay = Relay(
        PipeStream(proc),
        url,
        KEY,
        tag=lambda: part["harness"],
        environment=environment,
        heartbeat_s=0.2,
        **getattr(request, "param", {}),
    ).start()
    yield {
        "base": f"http://127.0.0.1:{port}",
        "env": f"http://127.0.0.1:{env_port}",
        "sent": sent,
        "release": release,
        "next_part": next_part,
        "relay": relay,
        "part": part,
        "proc": proc,
        "asked": asked,
    }
    relay.close()
    proc.kill()
    proc.wait()


def post_harness(base, path, body, headers=None, **kw):
    for _ in range(100):  # the server may still be binding its port
        try:
            return requests.post(base + path, data=body, headers=headers or {}, timeout=10, **kw)
        except requests.ConnectionError:
            time.sleep(0.05)
    raise AssertionError("the relay server never listened")


def get_harness(base, path, headers=None):
    for _ in range(100):  # the server may still be binding its port
        try:
            return requests.get(base + path, headers=headers or {}, timeout=10)
        except requests.ConnectionError:
            time.sleep(0.05)
    raise AssertionError("the relay server never listened")


@pytest.mark.parametrize("relayed", [{"only_model": "bedrock/claude-opus-5-5"}], indirect=True)
def test_a_gemini_model_listing_names_the_candidate_alone(relayed):
    """agy keeps the first 32 models a gateway lists and refuses `--model` for the rest (AL-343): the relay answers
    its listing with the gateway's own entry for the candidate, wherever the gateway would have listed it."""
    r = get_harness(relayed["base"], "/v1beta/models?pageSize=1000", headers={"x-goog-api-key": "placeholder"})
    assert r.status_code == 200
    assert r.json() == {"models": [gemini_entry("bedrock/claude-opus-5-5")]}
    (asked,) = relayed["sent"]
    assert asked["path"] == "/v1beta/models/bedrock/claude-opus-5-5", "that one model's entry, not the listing"
    h = asked["headers"]
    assert h["x-tuneloop-key"] == KEY and h["x-tuneloop-replay-cell"] == "cell_1/agent-1"
    assert "x-goog-api-key" not in h, "the sandbox's placeholder never reaches the gateway"


@pytest.mark.parametrize("relayed", [{"only_model": "nope/x"}], indirect=True)
def test_a_candidate_the_gateway_does_not_serve_is_its_refusal_not_a_listing(relayed):
    r = get_harness(relayed["base"], "/v1beta/models?pageSize=1000")
    assert r.status_code == 404
    assert r.json()["error"]["status"] == "NOT_FOUND"


def test_a_harness_call_reaches_the_gateway_on_the_mining_key_marked_as_a_replay_cell(relayed):
    body = json.dumps({"model": "bedrock/claude-opus-5-5", "stream": True}).encode()
    before = time.time()
    r = post_harness(
        relayed["base"],
        "/v1/messages?beta=true",
        body,
        headers={
            "x-api-key": "placeholder",
            "authorization": "Bearer placeholder",
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
            "x-claude-code-session-id": "sess-1",
            "x-tuneloop-key": "a-key-of-its-own",
            "x-tuneloop-replay-cell": "someone-else/grader",
            "x-tuneloop-synthetic": "",
        },
    )
    assert r.status_code == 200
    assert r.headers["content-type"] == "text/event-stream"
    assert r.content == b'event: one\ndata: {}\n\nevent: two\ndata: {"\xc3\xa9": 1}\n\n'
    got = relayed["sent"][0]
    assert got["path"] == "/v1/messages?beta=true"
    assert got["body"] == body
    h = got["headers"]
    assert h["x-tuneloop-key"] == KEY
    assert h["x-tuneloop-synthetic"] == "replay"
    assert h["x-tuneloop-replay-cell"] == "cell_1/agent-1"
    assert "x-api-key" not in h and "authorization" not in h, "the sandbox's placeholders never reach the gateway"
    assert h["x-claude-code-session-id"] == "sess-1", "session headers pass through"
    assert h["anthropic-version"] == "2023-06-01"
    assert relayed["relay"].calls[0]["model"] == "bedrock/claude-opus-5-5"
    assert relayed["relay"].calls[0]["part"] == "cell_1/agent-1"
    assert before <= relayed["relay"].calls[0]["at"] <= time.time(), "when it came, for a study run's progress"


def test_each_call_is_stamped_when_its_answer_ended_with_what_it_asked_for(relayed):
    """For a study run's live call list (AL-297): read as the reply passes, after each part has gone on."""
    r = post_harness(relayed["base"], "/v1/tools", b"{}")
    assert r.content == TOOL_REPLY, "the harness gets the reply as the gateway sent it"
    (call,) = relayed["relay"].calls
    assert call["at"] <= call["ended"] <= time.time()
    assert call["reply"] == {
        "tools": [{"name": "Read", "input": "/r/a.py"}],
        "text": None,
        "output_tokens": 31,
        "error": None,
    }


def test_a_call_in_progress_has_no_end_yet(relayed):
    r = post_harness(relayed["base"], "/v1/parts", b"{}", stream=True)
    next(r.iter_lines())
    (call,) = relayed["relay"].calls
    assert "ended" not in call and call["status"] == 200, "answering: the gateway has begun its reply"
    relayed["next_part"].set()
    list(r.iter_lines())
    for _ in range(100):
        if "ended" in call:
            break
        time.sleep(0.02)
    assert "ended" in call


def test_a_refused_call_is_stamped_as_ended_and_its_answer_never_read(relayed):
    post_harness(relayed["base"], "/v1/limited", b"{}")
    (call,) = relayed["relay"].calls
    assert call["status"] == 429 and call["ended"] >= call["at"]
    assert "reply" not in call, "a refusal is not a model's reply"


def test_a_stream_reaches_the_harness_as_it_arrives(relayed):
    r = post_harness(relayed["base"], "/v1/parts", b"{}", stream=True)
    lines = r.iter_lines()
    assert next(lines) == b"event: one", "the first event arrives before the gateway has sent the rest"
    relayed["next_part"].set()
    rest = list(lines)
    assert b'data: {"\xc3\xa9": 1}' in rest


def test_calls_in_flight_together_each_get_their_own_answer(relayed):
    results = {}

    def slow():
        results["slow"] = post_harness(relayed["base"], "/v1/slow", b"{}").content

    t = threading.Thread(target=slow)
    t.start()
    time.sleep(0.2)
    results["fast"] = post_harness(relayed["base"], "/v1/messages", b"{}").content
    assert "slow" not in results, "the fast call finished while the slow one waited"
    relayed["release"].set()
    t.join(10)
    assert results["slow"] == results["fast"]


def test_one_connection_carries_one_call_after_another(relayed):
    with requests.Session() as s:
        for _ in range(3):
            post_harness(relayed["base"], "/v1/messages", b"{}")
            r = s.post(relayed["base"] + "/v1/messages", data=b"{}", timeout=10)
            assert r.status_code == 200 and r.content.startswith(b"event: one")
    assert len(relayed["sent"]) == 6


def test_the_hooks_calls_go_to_the_environment_agent_and_never_to_the_gateway(relayed):
    r = post_harness(relayed["env"], "/decide", json.dumps({"command": "psql -c 'select 1'"}).encode())
    assert r.status_code == 200
    assert r.json() == {"decision": "respond", "stdout": "rows", "stderr": "", "exit_code": 0}
    assert relayed["asked"] == [("POST", "/decide", {"command": "psql -c 'select 1'"})]
    assert relayed["sent"] == []


def test_a_model_call_on_the_environments_port_is_never_a_model_call(relayed):
    """The candidate can reach both ports. A call to the gateway goes on the harness's alone, tagged as its own, so
    its spend is never anyone else's."""
    r = post_harness(relayed["env"], "/v1/messages", b'{"model": "m"}')
    assert r.status_code == 404
    assert relayed["sent"] == []


def test_the_tag_is_read_when_each_call_arrives(relayed):
    post_harness(relayed["base"], "/v1/messages", b"{}")
    relayed["part"]["harness"] = "cell_1/agent-2"
    post_harness(relayed["base"], "/v1/messages", b"{}")
    assert [s["headers"]["x-tuneloop-replay-cell"] for s in relayed["sent"]] == ["cell_1/agent-1", "cell_1/agent-2"]


def test_a_refusal_from_the_gateway_reaches_the_harness_as_it_was(relayed):
    r = post_harness(relayed["base"], "/v1/limited", b"{}")
    assert r.status_code == 429
    assert r.headers["retry-after"] == "3"
    assert r.json()["error"]["type"] == "rate_limit_error"


def test_a_gateway_that_cannot_be_reached_is_a_502():
    port = free_port()
    proc = serve(port, free_port())
    relay = Relay(PipeStream(proc), f"http://127.0.0.1:{free_port()}", KEY, tag=lambda: "cell_1/agent-1").start()
    try:
        r = post_harness(f"http://127.0.0.1:{port}", "/v1/messages", b"{}")
        assert r.status_code == 502
        assert "gateway" in r.json()["error"]["message"]
        assert relay.calls[0]["status"] == 502 and "ended" in relay.calls[0]
    finally:
        relay.close()
        proc.kill()
        proc.wait()


def test_a_caller_that_hangs_up_leaves_the_others_working(relayed):
    r = post_harness(relayed["base"], "/v1/parts", b"{}", stream=True)
    next(r.iter_lines())
    r.close()  # hangs up mid-stream
    relayed["next_part"].set()
    assert post_harness(relayed["base"], "/v1/messages", b"{}").status_code == 200


def test_closing_the_relay_ends_the_server(relayed):
    post_harness(relayed["base"], "/v1/messages", b"{}")
    relayed["relay"].close()
    assert relayed["proc"].wait(10) == 0, "the server exits when its stream closes"


def test_the_relay_is_ready_once_both_ports_listen():
    port, env_port = free_port(), free_port()
    proc = serve(port, env_port)
    relay = Relay(PipeStream(proc), "http://127.0.0.1:1", KEY, tag=lambda: "c/agent-1").start()
    try:
        for p in (port, env_port):  # start() returned: nothing to wait for
            socket.create_connection(("127.0.0.1", p), timeout=1).close()
    finally:
        relay.close()
        proc.kill()
        proc.wait()


def test_a_relay_that_never_says_it_is_ready_is_an_error():
    proc = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)"], stdin=subprocess.PIPE, stdout=subprocess.PIPE
    )
    try:
        with pytest.raises(RelayError):
            Relay(PipeStream(proc), "http://127.0.0.1:1", KEY, tag=lambda: "c/agent-1", ready_s=0.5).start()
    finally:
        proc.kill()
        proc.wait()
