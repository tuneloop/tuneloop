#!/usr/bin/env python3
"""The latency split, checked against an upstream that is slow on purpose.

`ttft_ms` and `duration_ms` are dominated by the provider, so they cannot say
what the gateway costs. `dispatch_ms` and `upstream_ttft_ms` split that, and the
product publishes the difference -- which makes a silently mis-wired mark
expensive: it would not fail, it would just report a flattering number.

A localhost mock answers in under a millisecond, so every timing reads zero and
a mark placed on the wrong line looks identical to a correct one. This mock
therefore stalls a known number of milliseconds *before* its first byte. The
assertions are about which bucket that stall lands in:

    dispatch_ms      must stay small -- it is our work, and we did not sleep
    upstream_ttft_ms must absorb the stall -- it is their wait
    the two must sum to ttft_ms       -- the identity the published figure rests on

Usage:  scripts/latency-check.py          (builds nothing; run cargo build --release first)
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "target/release")
PORT = 4336

# Long enough to dwarf both scheduler jitter and the gateway's own work, short
# enough that the suite stays quick.
UPSTREAM_STALL_MS = 400

EVENTS = [
    {"type": "message_start", "message": {"id": "msg_lat", "model": "claude-haiku-4-5",
                                          "role": "assistant", "content": [],
                                          "usage": {"input_tokens": 10, "output_tokens": 0}}},
    {"type": "content_block_start", "index": 0,
     "content_block": {"type": "text", "text": ""}},
    {"type": "content_block_delta", "index": 0,
     "delta": {"type": "text_delta", "text": "ok"}},
    {"type": "content_block_stop", "index": 0},
    {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
     "usage": {"output_tokens": 2}},
    {"type": "message_stop"},
]


class SlowAnthropic(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        self.rfile.read(length)

        # The stall goes here: after the request is fully received, before any
        # byte goes back. That is exactly the window `upstream_ttft_ms` claims
        # to measure, and it is outside anything the gateway does.
        time.sleep(UPSTREAM_STALL_MS / 1000.0)

        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("transfer-encoding", "chunked")
        self.end_headers()
        for event in EVENTS:
            frame = "event: {}\ndata: {}\n\n".format(event["type"], json.dumps(event))
            chunk = frame.encode()
            self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
            self.wfile.flush()
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()


def check(label, ok, detail=""):
    print("[{}] {:<44} {}".format(" ok " if ok else "FAIL", label, detail))
    return ok


def post(payload):
    request = urllib.request.Request(
        "http://127.0.0.1:{}/v1/messages".format(PORT),
        data=json.dumps(payload).encode(),
        headers={"content-type": "application/json",
                 "x-api-key": "tl_sk_latencycheck",
                 "anthropic-version": "2023-06-01"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def main():
    mock = HTTPServer(("127.0.0.1", 0), SlowAnthropic)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-latency-")
    config = os.path.join(spool, "config.yaml")
    with open(config, "w") as f:
        f.write("""providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{}
    api_key_env: MOCK_ANTHROPIC_KEY
    default: true
    models:
      - claude-haiku-4-5
      - "claude-*"
""".format(upstream_port))

    env = dict(os.environ)
    env.update({
        "ROUTER_BIND": "127.0.0.1:{}".format(PORT),
        "ROUTER_CONFIG": config,
        "ROUTER_SPOOL_DIR": spool,
        "ROUTER_API_KEYS": "tl_sk_latencycheck",
        "MOCK_ANTHROPIC_KEY": "sk-mock-upstream-key",
        "RUST_LOG": "warn",
    })
    env.pop("DATABASE_URL", None)

    proc = subprocess.Popen([os.path.join(BIN, "tuneloop-gateway")],
                            cwd=ROOT, env=env, stdout=subprocess.DEVNULL,
                            stderr=subprocess.PIPE)
    failures = []
    try:
        for _ in range(200):
            try:
                urllib.request.urlopen(
                    "http://127.0.0.1:{}/healthz".format(PORT), timeout=1)
                break
            except Exception:
                if proc.poll() is not None:
                    raise SystemExit("gateway exited:\n" + proc.stderr.read().decode())
                time.sleep(0.1)

        post({"model": "claude-haiku-4-5", "max_tokens": 16, "stream": True,
              "messages": [{"role": "user", "content": "hi"}]})
        time.sleep(0.4)  # the record is emitted on body drop

        out = subprocess.run(
            [os.path.join(BIN, "router"), "--spool", spool, "tail", "-n", "5", "--json"],
            capture_output=True, text=True, check=True)
        records = [json.loads(line) for line in out.stdout.splitlines() if line.strip()]
        if not records:
            raise SystemExit("nothing captured")
        r = records[-1]

        ttft = r.get("ttft_ms")
        dispatch = r.get("dispatch_ms")
        upstream = r.get("upstream_ttft_ms")

        print("\n── the split ──────────────────────────────────────")
        failures += [not check("dispatch_ms recorded", dispatch is not None, str(dispatch))]
        failures += [not check("upstream_ttft_ms recorded", upstream is not None, str(upstream))]
        if dispatch is None or upstream is None or ttft is None:
            raise SystemExit("timings missing; the rest of the suite cannot run")

        failures += [not check(
            "the two halves sum to ttft", dispatch + upstream == ttft,
            "{} + {} == {}".format(dispatch, upstream, ttft))]

        print("\n── which bucket the stall landed in ───────────────")
        # The point of the whole suite: the upstream's stall must be charged to
        # the upstream. A mark taken after the response returns would put all of
        # it in dispatch_ms and report a gateway that looks 400ms slow.
        failures += [not check(
            "upstream absorbed the stall",
            upstream >= UPSTREAM_STALL_MS - 50,
            "{}ms >= {}ms".format(upstream, UPSTREAM_STALL_MS - 50))]
        # Generous: this is a debug binary's first request on a cold pool, and
        # the assertion that matters is the order of magnitude, not the value.
        failures += [not check(
            "dispatch stayed ours", dispatch < UPSTREAM_STALL_MS / 2,
            "{}ms, well under the {}ms stall".format(dispatch, UPSTREAM_STALL_MS))]
        failures += [not check(
            "gateway overhead is the subtraction", ttft - upstream == dispatch,
            "{}ms".format(ttft - upstream))]

        print("\n── what the client saw, unchanged ─────────────────")
        failures += [not check(
            "ttft still includes the upstream", ttft >= UPSTREAM_STALL_MS - 50,
            "{}ms".format(ttft))]
        failures += [not check(
            "classifier absent on a named model", r.get("classifier_ms") is None,
            str(r.get("classifier_ms")))]

        print("\n── the CLI reports it ─────────────────────────────")
        latency = subprocess.run(
            [os.path.join(BIN, "router"), "--spool", spool, "latency"],
            capture_output=True, text=True, check=True).stdout
        failures += [not check("router latency shows the row", "http" in latency,
                               latency.strip().splitlines()[-3].strip())]
    finally:
        proc.terminate()
        proc.wait(timeout=5)
        mock.shutdown()

    total = len(failures)
    bad = sum(failures)
    print("\n{}/{} checks passed".format(total - bad, total))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
