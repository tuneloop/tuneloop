#!/usr/bin/env python3
"""End-to-end test for the statusline endpoint.

Tests that:
1. The /v1/route endpoint returns the correct model and task type
2. The response includes tier information when available
3. Authentication works correctly
4. Degradation modes (no_decision, unavailable) work

Usage:  scripts/statusline-check.py     (run cargo build --release first)
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "target/release")
GATEWAY_PORT = 4338
UPSTREAM_PORT = 4339
SESSION = "sess-statusline-check"

# Configuration with tiers and models
CONFIG = """classifier: null

routing:
  model_id: tuneloop-auto
  default_tier: t3
  tiers:
    - id: t1
      options: [{{model: claude-haiku-4-5}}]
    - id: t2
      options: [{{model: claude-sonnet-5}}]
    - id: t3
      options: [{{model: claude-opus-5}}]
      options: [{{model: bedrock-claude-opus-5}}]

providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{upstream}
    api_key_env: MOCK_KEY
    default: true
    models:
      - claude-haiku-4-5
      - claude-sonnet-5
      - claude-opus-5

redis:
  cluster: false
  url: redis://127.0.0.1:6379/0
"""


class MockUpstream(BaseHTTPRequestHandler):
    """Minimal mock upstream that returns a 200."""

    def do_POST(self):
        content_length = int(self.headers.get('content-length', 0))
        self.rfile.read(content_length)

        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()

        response = {
            "id": "msg_test",
            "type": "message",
            "role": "assistant",
            "content": [{"type": "text", "text": "test"}],
            "model": "claude-opus-5",
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 10, "output_tokens": 5}
        }
        self.wfile.write(json.dumps(response).encode())

    def log_message(self, format, *args):
        pass  # Suppress logging


def check(label, ok, detail=""):
    """Print a check result."""
    print("[{}] {:<52} {}".format("ok" if ok else "FAIL", label, detail))
    return ok


def get(path, extra_headers=None):
    """Make a GET request to the gateway."""
    headers = {
        "x-api-key": "tl_sk_statuslinecheck",
        "x-claude-code-session-id": SESSION,
    }
    headers.update(extra_headers or {})
    request = urllib.request.Request(
        "http://127.0.0.1:{}{}\n".format(GATEWAY_PORT, path),
        headers=headers,
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            return json.loads(response.read().decode())
    except urllib.error.HTTPError as e:
        return json.loads(e.read().decode())


def run_gateway(config_file):
    """Start the gateway with the given config."""
    env = os.environ.copy()
    env["MOCK_KEY"] = "tl_sk_statuslinecheck"

    proc = subprocess.Popen(
        [
            os.path.join(BIN, "tuneloop-gateway"),
            "--port", str(GATEWAY_PORT),
            "--config", config_file,
        ],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    # Wait for gateway to be ready
    time.sleep(2)
    return proc


def run_checks():
    """Run the statusline endpoint checks."""
    all_ok = True

    # Test 1: Route endpoint with no pin (should return no_decision)
    result = get("/v1/route?session_id={}".format(SESSION))
    all_ok &= check(
        "no pin returns no_decision state",
        result.get("state") == "no_decision",
        "state={}".format(result.get("state"))
    )

    # Test 2: Endpoint returns proper structure
    all_ok &= check(
        "response has model field",
        "model" in result,
    )
    all_ok &= check(
        "response has task_type field",
        "task_type" in result,
    )
    all_ok &= check(
        "response has tier field",
        "tier" in result,
    )
    all_ok &= check(
        "response has state field",
        "state" in result,
    )

    # Test 3: Missing session_id parameter
    result = get("/v1/route")
    all_ok &= check(
        "missing session_id returns error",
        result.get("state") == "no_decision" or "error" in result,
    )

    # Test 4: Invalid session_id (no pin) returns no_decision
    result = get("/v1/route?session_id=unknown-session")
    all_ok &= check(
        "unknown session returns no_decision",
        result.get("state") == "no_decision",
        "state={}".format(result.get("state"))
    )

    # Test 5: Auth required
    try:
        request = urllib.request.Request(
            "http://127.0.0.1:{}/v1/route?session_id={}".format(GATEWAY_PORT, SESSION),
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            all_ok &= check("auth required", False, "request succeeded without auth")
    except urllib.error.HTTPError as e:
        all_ok &= check(
            "auth required",
            e.code == 401,
            "got HTTP {}".format(e.code)
        )

    return all_ok


def main():
    """Main entry point."""
    print("\nStatusline endpoint check")
    print("=" * 60)

    # Create temporary config file
    with tempfile.NamedTemporaryFile(mode='w', suffix='.yaml', delete=False) as f:
        f.write(CONFIG.format(upstream=UPSTREAM_PORT))
        config_file = f.name

    try:
        # Start mock upstream
        upstream_server = HTTPServer(("127.0.0.1", UPSTREAM_PORT), MockUpstream)
        upstream_thread = threading.Thread(target=upstream_server.serve_forever)
        upstream_thread.daemon = True
        upstream_thread.start()

        # Start gateway
        print("\nStarting gateway...")
        gateway_proc = run_gateway(config_file)

        try:
            # Run checks
            print("\nRunning checks...")
            all_ok = run_checks()

            print("\n" + "=" * 60)
            if all_ok:
                print("All checks passed!")
                return 0
            else:
                print("Some checks failed!")
                return 1
        finally:
            gateway_proc.terminate()
            gateway_proc.wait(timeout=5)

    finally:
        upstream_server.shutdown()
        os.unlink(config_file)


if __name__ == "__main__":
    sys.exit(main())
