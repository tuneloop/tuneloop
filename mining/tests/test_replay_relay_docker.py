"""The relay end to end on a real Docker daemon (`-m docker`): from a sandbox
with no network at all, the harness's model call reaches a gateway only the
worker can reach, and the hook's call reaches the cell's environment agent in
the worker (docs/internal/task-replay.md §5.1, §13)."""

import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

import sandbox_under_test as sut
from tuneloop_mining.replay import relay
from tuneloop_mining.sandbox.base import Limits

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
def sandbox():
    sb = sut.provider().start(sut.IMAGE, limits=Limits(cpu=1, memory_mb=1024, timeout_s=600))
    yield sb
    sb.close()


def test_a_sandbox_with_no_network_reaches_the_gateway_and_its_environment_through_the_worker(gateway, sandbox):
    url, port, sent = gateway
    asked = []

    def environment(method, path, body):
        asked.append((path, json.loads(body)))
        return 200, {"decision": "run"}

    r = relay.open_in(sandbox, url, "tl_sk_mining", tag=lambda: "cell_9/agent-1", environment=environment)
    try:
        got = sandbox.exec(
            f"curl -sS -N -X POST {relay.HARNESS_URL}/v1/messages -H 'x-api-key: placeholder' "
            "-H 'content-type: application/json' -d '{\"model\": \"m\"}'",
            timeout=60,
        )
        assert got.code == 0, got.stderr
        assert got.stdout == "event: message_start\ndata: {}\n\n"
        assert sent[0]["headers"]["x-tuneloop-key"] == "tl_sk_mining"
        assert sent[0]["headers"]["x-tuneloop-replay-cell"] == "cell_9/agent-1"

        got = sandbox.exec(f'curl -sS -X POST {relay.ENV_URL}/decide -d \'{{"command": "ls"}}\'', timeout=60)
        assert json.loads(got.stdout) == {"decision": "run"}
        assert asked == [("/decide", {"command": "ls"})]

        # Nothing else is reachable: not the gateway itself, not the internet.
        for target in (f"http://host.docker.internal:{port}/", "https://example.com/"):
            assert sandbox.exec(f"curl -sS -m 5 {target}", timeout=30).code != 0
        assert len(sent) == 1
    finally:
        r.close()


@pytest.mark.skipif(not os.environ.get("TR_TEST_HOLD_S"), reason="TR_TEST_HOLD_S says how long to hold the relay")
def test_the_relay_stays_up_as_long_as_a_cell_runs(gateway):
    """A cell's relay is one stream into its sandbox for hours (an agent run alone may take 30 minutes): calls go
    through it at its start and after each third of the hold, the quiet stretches between them as long as a slow
    agent's."""
    hold = int(os.environ["TR_TEST_HOLD_S"])
    url, port, sent = gateway
    sb = sut.provider().start(sut.IMAGE, limits=Limits(cpu=1, memory_mb=1024, timeout_s=hold + 900))
    r = relay.open_in(sb, url, "tl_sk_mining", tag=lambda: "cell_9/agent-1", environment=lambda m, p, b: (200, {}))
    start, when = time.monotonic(), []
    try:
        for k in range(4):
            if k:
                time.sleep(max(0.0, start + k * hold / 3 - time.monotonic()))
            got = sb.exec(
                f"curl -sS -N -X POST {relay.HARNESS_URL}/v1/messages -H 'content-type: application/json' "
                '-d \'{"model": "m"}\'',
                timeout=60,
            )
            when.append(round(time.monotonic() - start))
            assert got.code == 0 and got.stdout == "event: message_start\ndata: {}\n\n", (when, got.stderr)
        assert len(sent) == 4
        print("calls through the relay at", when, "seconds")
    finally:
        r.close()
        sb.close()
