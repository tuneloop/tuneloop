#!/usr/bin/env python3
"""End-to-end check of the OpenAI path that Codex speaks.

Stands up a mock OpenAI, points the gateway at it, and asserts three things:

* the request reached the upstream **byte-for-byte** — this upstream relays
  verbatim, so anything else is a bug;
* usage was read back into our disjoint shape — OpenAI reports `input_tokens`
  inclusive of the cached prefix, and storing it as sent would bill those
  tokens twice;
* the conversation-state fields were captured — `previous_response_id` and
  `store` are what decide whether a classifier can see prior turns at all.

Also covers the chat-completions case where the client did not ask for usage,
which must record as absent rather than as a free turn.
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

received = {}

RESPONSES_EVENTS = [
    ("response.created", {"type": "response.created", "response": {
        "id": "resp_mock_1", "model": "gpt-5.3-codex", "status": "in_progress"}}),
    ("response.output_item.added", {"type": "response.output_item.added", "output_index": 0,
                                    "item": {"type": "message", "role": "assistant"}}),
    ("response.output_text.delta", {"type": "response.output_text.delta", "delta": "codex "}),
    ("response.output_text.delta", {"type": "response.output_text.delta", "delta": "works"}),
    ("response.output_text.done", {"type": "response.output_text.done", "text": "codex works"}),
    ("response.completed", {"type": "response.completed", "response": {
        "id": "resp_mock_1", "model": "gpt-5.3-codex", "status": "completed",
        "usage": {"input_tokens": 1200,
                  "input_tokens_details": {"cached_tokens": 1024},
                  "output_tokens": 96,
                  "output_tokens_details": {"reasoning_tokens": 64},
                  "total_tokens": 1296}}}),
]

CHAT_CHUNKS = [
    {"id": "chatcmpl-mock", "model": "gpt-5.6-terra",
     "choices": [{"index": 0, "delta": {"content": "hi"}, "finish_reason": None}]},
    {"id": "chatcmpl-mock", "model": "gpt-5.6-terra",
     "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
]


class MockOpenAI(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length", 0)) or 0)
        received["path"] = self.path
        received["headers"] = {k.lower(): v for k, v in self.headers.items()}
        received["raw"] = raw
        received["body"] = json.loads(raw or b"{}")

        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("x-request-id", "mock-openai-request-id")
        self.end_headers()

        if self.path.endswith("/responses"):
            blob = b"".join(
                f"event: {name}\ndata: {json.dumps(payload)}\n\n".encode()
                for name, payload in RESPONSES_EVENTS)
        else:
            blob = b"".join(f"data: {json.dumps(c)}\n\n".encode() for c in CHAT_CHUNKS)
        blob += b"data: [DONE]\n\n"

        # Split mid-frame: SSE events do not align to socket writes.
        cut = len(blob) // 3
        self.wfile.write(blob[:cut])
        self.wfile.flush()
        time.sleep(0.05)
        self.wfile.write(blob[cut:])
        self.wfile.flush()


def check(name, ok, detail=""):
    print(f"[{'  ok  ' if ok else ' FAIL '}] {name:<50} {detail}")
    return ok


def post(port, path, payload, key="tl_sk_codexcheck"):
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        data=json.dumps(payload).encode(), method="POST")
    request.add_header("content-type", "application/json")
    # Codex sends its key as a bearer token, per `env_key` in config.toml.
    request.add_header("authorization", f"Bearer {key}")
    request.add_header("originator", "codex_cli_rs")
    request.add_header("user-agent", "codex_cli_rs/0.51.0 (Mac OS 15.0.0)")
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read().decode()


def tail(spool, n=1):
    out = subprocess.run([os.path.join(BIN, "router"), "--spool", spool,
                          "tail", "-n", str(n), "--json"],
                         capture_output=True, text=True, check=True)
    return [json.loads(line) for line in out.stdout.strip().splitlines()]


def main():
    mock = HTTPServer(("127.0.0.1", 0), MockOpenAI)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-codex-")
    config = os.path.join(spool, "config.yaml")
    with open(config, "w") as f:
        f.write(f"""providers:
  - id: openai
    wire: openai_responses
    base_url: http://127.0.0.1:{upstream_port}
    api_key_env: MOCK_OPENAI_KEY
    default: true
    models:
      - gpt-5.3-codex
      - "gpt-*"
""")

    env = dict(os.environ)
    env.update({
        "ROUTER_BIND": "127.0.0.1:4334",
        "ROUTER_CONFIG": config,
        "ROUTER_SPOOL_DIR": spool,
        "ROUTER_API_KEYS": "tl_sk_codexcheck",
        "MOCK_OPENAI_KEY": "sk-mock-upstream-key",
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
                urllib.request.urlopen("http://127.0.0.1:4334/healthz", timeout=1)
                break
            except Exception:
                if proc.poll() is not None:
                    raise SystemExit("gateway exited:\n" + proc.stderr.read().decode())
                time.sleep(0.1)

        # ---- the Responses API, the shape Codex actually sends ----
        request_payload = {
            "model": "gpt-5.3-codex",
            "stream": True,
            "instructions": "You are a coding agent.",
            "input": [{"role": "user", "content": [{"type": "input_text", "text": "hi"}]}],
            "tools": [{"type": "function", "name": "shell"},
                      {"type": "function", "name": "apply_patch"}],
            "reasoning": {"effort": "medium"},
            "store": False,
            "previous_response_id": "resp_previous_turn",
        }
        sse = post(4334, "/v1/responses", request_payload)

        print("── what the gateway sent upstream ─────────────────")
        failures += [not check("path preserved", received["path"] == "/v1/responses",
                               received["path"])]
        failures += [not check(
            "body relayed byte-for-byte",
            received["raw"] == json.dumps(request_payload).encode(),
            "verbatim" if received["raw"] == json.dumps(request_payload).encode() else "REWRITTEN")]
        failures += [not check("provider credential substituted",
                               received["headers"].get("authorization") == "Bearer sk-mock-upstream-key")]
        failures += [not check("gateway key did not travel upstream",
                               "tl_sk_codexcheck" not in json.dumps(received["headers"]))]

        print("── what the client received ───────────────────────")
        kinds = [l[len("event: "):] for l in sse.splitlines() if l.startswith("event: ")]
        failures += [not check("SSE relayed intact across a split write",
                               len(kinds) == len(RESPONSES_EVENTS), f"{len(kinds)} events")]
        failures += [not check("terminal event present", kinds[-1] == "response.completed",
                               kinds[-1] if kinds else "none")]
        failures += [not check("text deltas intact", '"delta": "codex "' in sse
                               or '"delta":"codex "' in sse)]

        print("── what was captured ──────────────────────────────")
        time.sleep(1.0)
        record = tail(spool)[-1]
        usage = record["usage"]
        failures += [not check("recorded as the openai_responses format",
                               record["inbound_protocol"] == "openai_responses", record["inbound_protocol"])]
        failures += [not check("stream recognised", record["stream"] is True)]
        failures += [not check(
            "input made disjoint from the cached prefix",
            usage["input_tokens"] == 176 and usage["cache_read_tokens"] == 1024,
            f"in {usage['input_tokens']} cache_read {usage['cache_read_tokens']} (1200 - 1024 = 176)")]
        failures += [not check("output and reasoning captured",
                               usage["output_tokens"] == 96 and usage["thinking_tokens"] == 64)]
        failures += [not check("no phantom cache write on an openai turn",
                               usage["cache_creation_tokens"] == 0
                               and usage["cache_creation_5m"] == 0
                               and usage["cache_creation_1h"] == 0)]
        failures += [not check("response id captured",
                               record.get("upstream_message_id") == "resp_mock_1")]
        failures += [not check("previous_response_id captured",
                               record.get("previous_response_id") == "resp_previous_turn",
                               str(record.get("previous_response_id")))]
        failures += [not check("store captured", record.get("store") is False,
                               str(record.get("store")))]
        failures += [not check("stop reason read from status",
                               record["stop_reason"] == "completed", str(record["stop_reason"]))]
        shape = record["shape"]
        failures += [not check("shape read in the Responses vocabulary",
                               shape["message_count"] == 1 and shape["tool_count"] == 2
                               and shape["system_bytes"] == 23,
                               f"msgs {shape['message_count']} tools {shape['tool_count']} "
                               f"system {shape['system_bytes']}")]
        failures += [not check("reasoning effort captured",
                               shape.get("reasoning_effort") == "medium",
                               str(shape.get("reasoning_effort")))]
        cost = record["cost"]
        failures += [not check("turn priced", cost.get("usd") is not None,
                               f"${cost.get('usd'):.6f}" if cost.get("usd") else str(cost))]

        # ---- chat completions without include_usage ----
        print("── chat completions, no include_usage ─────────────")
        post(4334, "/v1/chat/completions", {
            "model": "gpt-5.6-terra", "stream": True,
            "messages": [{"role": "system", "content": "be terse"},
                         {"role": "user", "content": "hi"}]})
        time.sleep(1.0)
        record = tail(spool, 1)[-1]
        failures += [not check("recorded under its own path",
                               record["path"] == "/v1/chat/completions", record["path"])]
        failures += [not check("usage absent, not silently zero",
                               record["usage"]["source"] == "absent",
                               record["usage"]["source"])]
        failures += [not check("unpriced rather than free",
                               record["cost"].get("usd") is None
                               and record["cost"].get("absent") == "usage_absent",
                               str(record["cost"].get("absent")))]
        failures += [not check("finish_reason captured",
                               record["stop_reason"] == "stop", str(record["stop_reason"]))]
        failures += [not check("chat shape counts system from the array",
                               record["shape"]["system_bytes"] == 8,
                               str(record["shape"]["system_bytes"]))]

    finally:
        proc.terminate()
        proc.wait(timeout=5)

    total = len(failures)
    bad = sum(1 for f in failures if f)
    print(f"\n{total - bad}/{total} checks passed")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
