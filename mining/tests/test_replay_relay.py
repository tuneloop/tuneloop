"""The relay (docs/task-replay.md §5.1): a cell's model calls go from the
sandbox to the gateway through the worker, over one exec stream held open into
the sidecar.

The sidecar's half (`relay_server`) runs here as a real subprocess on pipes,
as it runs under a provider's exec; the worker's half (`Relay`) forwards to a
local server that answers as the gateway does."""

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import requests

from tuneloop_mining.replay import frames
from tuneloop_mining.replay.relay import PipeStream, Relay

KEY = "tl_sk_mining"


def test_frames_come_back_whole_however_the_bytes_are_cut():
    sent = [({"t": "req", "id": 1, "src": "harness"}, b"\x00\xffbody"), ({"t": "end", "id": 1}, b"")]
    wire = b"".join(frames.encode(h, b) for h, b in sent)
    for size in (1, 3, 7, len(wire)):
        reader = frames.Reader()
        got = []
        for i in range(0, len(wire), size):
            got += reader.feed(wire[i:i + size])
        assert got == sent


def test_a_frame_too_large_is_refused_not_read():
    reader = frames.Reader(limit=16)
    with pytest.raises(frames.FrameError):
        reader.feed(frames.encode({"t": "req"}, b"x" * 64))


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
            parts = [b"event: one\ndata: {}\n\n", b"event: two\ndata: {\"\xc3\xa9\": 1}\n\n"]
            for i, part in enumerate(parts):
                if i == 1 and self.path == "/v1/parts":
                    next_part.wait(10)
                self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")

        def log_message(self, *a):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", sent, release, next_part
    release.set()
    next_part.set()
    server.shutdown()


@pytest.fixture
def short_dir():
    """A folder for a Unix socket: macOS caps a socket's path at 104 bytes, which pytest's own folders pass."""
    path = tempfile.mkdtemp(dir="/tmp", prefix="relay-")
    yield path
    shutil.rmtree(path, ignore_errors=True)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
def relayed(gateway, short_dir):
    """The sidecar's relay server as a subprocess, and the worker's relay forwarding its calls to `gateway`."""
    url, sent, release, next_part = gateway
    port, sock = free_port(), os.path.join(short_dir, "relay.sock")
    proc = subprocess.Popen(
        [sys.executable, "-m", "tuneloop_mining.replay.relay_server", "--host", "127.0.0.1", "--port", str(port),
         "--socket", sock],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    parts = {"harness": "cell_1/agent-1", "environment": "cell_1/environment"}
    relay = Relay(PipeStream(proc), url, KEY, tag=lambda source: parts[source], heartbeat_s=0.2)
    relay.start()
    deadline = time.time() + 10
    while not os.path.exists(sock) and time.time() < deadline:
        time.sleep(0.02)
    yield {"base": f"http://127.0.0.1:{port}", "socket": sock, "sent": sent, "release": release,
           "next_part": next_part, "relay": relay, "parts": parts, "proc": proc}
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


def post_socket(path: str, url_path: str, body: bytes) -> tuple[int, bytes]:
    """A request over the sidecar's Unix socket, as the environment agent makes it."""
    with socket.socket(socket.AF_UNIX) as s:
        s.connect(path)
        s.sendall(b"POST %s HTTP/1.1\r\nhost: relay\r\ncontent-type: application/json\r\ncontent-length: %d\r\n"
                  b"connection: close\r\n\r\n%s" % (url_path.encode(), len(body), body))
        data = b""
        while chunk := s.recv(65536):
            data += chunk
    head, _, rest = data.partition(b"\r\n\r\n")
    return int(head.split()[1]), dechunk(rest)


def dechunk(data: bytes) -> bytes:
    out = b""
    while data:
        size, _, data = data.partition(b"\r\n")
        n = int(size, 16)
        if n == 0:
            break
        out, data = out + data[:n], data[n + 2:]
    return out


def test_a_harness_call_reaches_the_gateway_on_the_mining_key_marked_as_a_replay_cell(relayed):
    body = json.dumps({"model": "bedrock/claude-opus-5-5", "stream": True}).encode()
    r = post_harness(relayed["base"], "/v1/messages?beta=true", body, headers={
        "x-api-key": "placeholder", "authorization": "Bearer placeholder", "content-type": "application/json",
        "anthropic-version": "2023-06-01", "x-claude-code-session-id": "sess-1",
        "x-tuneloop-key": "a-key-of-its-own", "x-tuneloop-replay-cell": "someone-else/grader",
        "x-tuneloop-synthetic": "",
    })
    assert r.status_code == 200
    assert r.headers["content-type"] == "text/event-stream"
    assert r.content == b"event: one\ndata: {}\n\nevent: two\ndata: {\"\xc3\xa9\": 1}\n\n"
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
    assert relayed["relay"].calls[0]["source"] == "harness"
    assert relayed["relay"].calls[0]["model"] == "bedrock/claude-opus-5-5"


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


def test_the_environment_agents_calls_come_through_its_own_socket_tagged_as_its_own(relayed):
    post_harness(relayed["base"], "/v1/messages", b"{}")  # the server is up
    status, body = post_socket(relayed["socket"], "/v1/messages", b'{"model": "m"}')
    assert status == 200 and body.startswith(b"event: one")
    env = [s for s in relayed["sent"] if s["headers"]["x-tuneloop-replay-cell"] == "cell_1/environment"]
    assert len(env) == 1
    assert env[0]["headers"]["x-tuneloop-synthetic"] == "replay"
    assert [c["source"] for c in relayed["relay"].calls] == ["harness", "environment"]


def test_the_tag_is_read_when_each_call_arrives(relayed):
    post_harness(relayed["base"], "/v1/messages", b"{}")
    relayed["parts"]["harness"] = "cell_1/agent-2"
    post_harness(relayed["base"], "/v1/messages", b"{}")
    assert [s["headers"]["x-tuneloop-replay-cell"] for s in relayed["sent"]] == ["cell_1/agent-1", "cell_1/agent-2"]


def test_a_refusal_from_the_gateway_reaches_the_harness_as_it_was(relayed):
    r = post_harness(relayed["base"], "/v1/limited", b"{}")
    assert r.status_code == 429
    assert r.headers["retry-after"] == "3"
    assert r.json()["error"]["type"] == "rate_limit_error"


def test_a_gateway_that_cannot_be_reached_is_a_502(short_dir):
    port, sock = free_port(), os.path.join(short_dir, "relay.sock")
    proc = subprocess.Popen(
        [sys.executable, "-m", "tuneloop_mining.replay.relay_server", "--host", "127.0.0.1", "--port", str(port),
         "--socket", sock],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    relay = Relay(PipeStream(proc), f"http://127.0.0.1:{free_port()}", KEY, tag=lambda s: "cell_1/agent-1")
    relay.start()
    try:
        r = post_harness(f"http://127.0.0.1:{port}", "/v1/messages", b"{}")
        assert r.status_code == 502
        assert "gateway" in r.json()["error"]["message"]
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
