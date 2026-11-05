#!/usr/bin/env python3
"""A rolling deploy, checked: SIGTERM arrives while a stream is open.

Kubernetes sends the old pod SIGTERM once its replacement is ready, and an agent
turn streams for minutes. What has to hold:

    the open stream finishes           the client mid-turn sees no cut
    the gateway exits on its own, 0    rather than by the signal's default action
    the request's row is in Postgres   the capture queue and the spool were drained
                                       before exit, because the spool is an
                                       emptyDir and goes with the pod

The upstream holds its stream open for a few seconds, and the signal goes in
while it waits. The row assertion is only meaningful because the gateway exits
soon after the stream ends, before the next periodic drain pass. So a gateway
that drained only on its timer would fail it.

Usage:  scripts/shutdown-check.py          (builds nothing; run cargo build first)
"""

import json
import os
import signal
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gateway  # noqa: E402  -- the path has to be set first

PORT = 4342

# How long the upstream holds the stream open after its first event. The signal
# arrives inside this window.
STREAM_HOLD_S = 3.0

EVENTS = [
    {
        "type": "message_start",
        "message": {
            "id": "msg_shutdown",
            "model": "claude-haiku-4-5",
            "role": "assistant",
            "content": [],
            "usage": {"input_tokens": 10, "output_tokens": 0},
        },
    },
    {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
    {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "ok"}},
    {"type": "content_block_stop", "index": 0},
    {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 2}},
    {"type": "message_stop"},
]

# Set once the first event is on the wire, so the signal lands mid-stream.
STREAMING = threading.Event()


class HeldStream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def write_event(self, event):
        chunk = "event: {}\ndata: {}\n\n".format(event["type"], json.dumps(event)).encode()
        self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
        self.wfile.flush()

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("transfer-encoding", "chunked")
        self.end_headers()
        try:
            self.write_event(EVENTS[0])
            STREAMING.set()
            time.sleep(STREAM_HOLD_S)
            for event in EVENTS[1:]:
                self.write_event(event)
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            # The gateway died under the stream, which is the failure this checks for.
            pass


def check(label, ok, detail=""):
    print("[{}] {:<44} {}".format(" ok " if ok else "FAIL", label, detail))
    return ok


def main():
    mock = ThreadingHTTPServer(("127.0.0.1", 0), HeldStream)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-shutdown-spool-")
    blobs = tempfile.mkdtemp(prefix="tlr-shutdown-blobs-")
    config = f"""providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{upstream_port}
    api_key_env: MOCK_ANTHROPIC_KEY
    models:
      - claude-haiku-4-5
"""
    env = dict(os.environ)
    env.update(
        {
            "ROUTER_BIND": f"127.0.0.1:{PORT}",
            "ROUTER_SPOOL_DIR": spool,
            "ROUTER_BLOB_DIR": blobs,
            "MOCK_ANTHROPIC_KEY": "sk-mock-upstream-key",
            "RUST_LOG": "warn",
        }
    )
    env.pop("REDIS_URL", None)
    env.pop("BLOB_S3_BUCKET", None)

    org = gateway.org_id("shutdowncheck")
    key, env = gateway.provision(config, org, env)
    proc = gateway.start(env, PORT)

    reply = {}

    def client():
        request = urllib.request.Request(
            f"http://127.0.0.1:{PORT}/v1/messages",
            data=json.dumps(
                {
                    "model": "claude-haiku-4-5",
                    "max_tokens": 16,
                    "stream": True,
                    "messages": [{"role": "user", "content": "hi"}],
                }
            ).encode(),
            headers={
                "content-type": "application/json",
                "x-api-key": key,
                "anthropic-version": "2023-06-01",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                reply["body"] = response.read().decode()
        except Exception as error:  # noqa: BLE001 -- the error is the finding
            reply["error"] = repr(error)

    failures = []
    try:
        thread = threading.Thread(target=client)
        thread.start()
        if not STREAMING.wait(timeout=15):
            raise SystemExit("the upstream never started streaming")
        proc.send_signal(signal.SIGTERM)
        thread.join(timeout=STREAM_HOLD_S + 15)

        try:
            code = proc.wait(timeout=20)
        except Exception:
            code = None

        body = reply.get("body", "")
        failures += [
            not check(
                "the open stream finished",
                "message_stop" in body,
                reply.get("error", f"{len(body)} bytes"),
            )
        ]
        failures += [not check("the gateway exited on its own, 0", code == 0, f"exit {code}")]

        rows = gateway._psql("select count(*) from requests where org_id = :'p1';", org).strip()
        failures += [not check("the request's row is in Postgres", rows == "1", f"{rows} row(s)")]
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        mock.shutdown()

    if any(failures):
        sys.exit(1)
    print("\nall shutdown checks passed")


if __name__ == "__main__":
    gateway.require_binaries()
    main()
