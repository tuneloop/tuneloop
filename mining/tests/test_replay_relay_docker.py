"""The relay end to end on a real Docker daemon (`-m docker`): a call from a
sandbox that can reach nothing reaches a gateway only the worker can reach,
through the relay server in its sidecar (docs/task-replay.md §5.1, §13)."""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from test_sandbox_fakes import docker_answers
from tuneloop_mining.replay import sidecar
from tuneloop_mining.replay.relay import Relay
from tuneloop_mining.sandbox.base import Limits
from tuneloop_mining.sandbox.docker import DockerProvider

IMAGE = "ghcr.io/tuneloop/sandbox:1"  # the base image: Python and curl, as a cell's main and sidecar
pytestmark = pytest.mark.docker


@pytest.fixture
def gateway():
    sent = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("content-length") or 0))
            sent.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body})
            text = b"event: message_start\ndata: {}\n\n"
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.send_header("content-length", str(len(text)))
            self.end_headers()
            self.wfile.write(text)

        def log_message(self, *a):
            pass

    # Loopback only: no container can reach it, the worker can.
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", server.server_port, sent
    server.shutdown()


@pytest.fixture
def cell():
    if not docker_answers():
        pytest.skip("`docker version` did not answer within 5 seconds")
    sb = DockerProvider().start(IMAGE, sidecar=sidecar.spec(IMAGE), limits=Limits(cpu=1, memory_mb=1024, timeout_s=600))
    yield sb
    sb.close()


def test_a_call_from_a_sandbox_that_reaches_nothing_gets_to_a_gateway_only_the_worker_reaches(gateway, cell):
    url, port, sent = gateway
    sidecar.install(cell)
    stream = sidecar.open_relay(cell)
    relay = Relay(stream, url, "tl_sk_mining", tag={"harness": "cell_9/agent-1", "environment": "cell_9/environment"}
                  .__getitem__).start()
    try:
        base = sidecar.relay_url(cell)
        r = cell.exec(f"curl -sS -N -X POST {base}/v1/messages -H 'x-api-key: placeholder' "
                      "-H 'content-type: application/json' -d '{\"model\": \"m\"}'", timeout=60)
        assert r.code == 0, r.stderr
        assert r.stdout == "event: message_start\ndata: {}\n\n"
        assert sent[0]["headers"]["x-tuneloop-key"] == "tl_sk_mining"
        assert sent[0]["headers"]["x-tuneloop-replay-cell"] == "cell_9/agent-1"
        assert json.loads(sent[0]["body"]) == {"model": "m"}

        # The environment agent's socket, from inside the sidecar.
        r = cell.exec(f"curl -sS --unix-socket {sidecar.RELAY_SOCKET} -X POST http://relay/v1/messages -d '{{}}'",
                      timeout=60, container="sidecar")
        assert r.code == 0, r.stderr
        assert sent[1]["headers"]["x-tuneloop-replay-cell"] == "cell_9/environment"

        # Neither container reaches the gateway itself, or anything else.
        for container in ("main", "sidecar"):
            for target in (f"http://host.docker.internal:{port}/", "https://example.com/"):
                assert cell.exec(f"curl -sS -m 5 {target}", timeout=30, container=container).code != 0
        assert len(sent) == 2
    finally:
        relay.close()
