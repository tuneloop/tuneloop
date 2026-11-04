#!/usr/bin/env python3
"""End-to-end check of the Bedrock path, without an AWS account.

Stands up a mock `bedrock-runtime` that speaks real AWS event-stream framing,
points the gateway at it, and asserts both directions:

* what the gateway *sent* — the rewritten body, the endpoint it chose, and a
  SigV4 signature over only the headers we control;
* what the client *received* — Anthropic SSE decoded from binary frames;
* what was *captured* — usage read back out of the stored raw frames.

The mock is the point. Bedrock's framing is exacting and its failure mode is
silent corruption, so the decoder is worth testing against bytes built
independently rather than against itself.
"""

import base64
import binascii
import json
import os
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gateway  # noqa: E402  -- the path has to be set first

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL_ID = "us.anthropic.claude-opus-4-5-v1:0"

received = {}


def frame(headers: dict, payload: bytes) -> bytes:
    """One AWS event-stream frame, built the way Bedrock builds them."""
    header_bytes = b""
    for name, value in headers.items():
        header_bytes += bytes([len(name)]) + name.encode()
        header_bytes += b"\x07" + struct.pack(">H", len(value)) + value.encode()

    total = 12 + len(header_bytes) + len(payload) + 4
    prelude = struct.pack(">II", total, len(header_bytes))
    prelude += struct.pack(">I", binascii.crc32(prelude) & 0xFFFFFFFF)
    body = prelude + header_bytes + payload
    return body + struct.pack(">I", binascii.crc32(body) & 0xFFFFFFFF)


def chunk(event: dict) -> bytes:
    wrapped = json.dumps({"bytes": base64.b64encode(json.dumps(event).encode()).decode()})
    return frame({":event-type": "chunk", ":message-type": "event"}, wrapped.encode())


EVENTS = [
    {
        "type": "message_start",
        "message": {
            "id": "msg_bedrock_1",
            "model": MODEL_ID,
            "usage": {
                "input_tokens": 42,
                "output_tokens": 1,
                "cache_read_input_tokens": 1000,
                "cache_creation_input_tokens": 7,
                "cache_creation": {"ephemeral_5m_input_tokens": 0, "ephemeral_1h_input_tokens": 7},
            },
        },
    },
    {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
    {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "bedrock "}},
    {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "works"}},
    {"type": "content_block_stop", "index": 0},
    {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"input_tokens": 42, "output_tokens": 9}},
    {"type": "message_stop"},
]


class MockBedrock(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        received["path"] = self.path
        received["headers"] = {k.lower(): v for k, v in self.headers.items()}
        received["body"] = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")

        self.send_response(200)
        self.send_header("content-type", "application/vnd.amazon.eventstream")
        self.send_header("x-amzn-requestid", "mock-request-id")
        self.end_headers()
        # Deliberately split one frame across two writes: frames do not align
        # to reads, and a decoder that assumes they do fails here.
        blob = b"".join(chunk(e) for e in EVENTS)
        cut = len(blob) // 3
        self.wfile.write(blob[:cut])
        self.wfile.flush()
        time.sleep(0.05)
        self.wfile.write(blob[cut:])
        self.wfile.flush()


def check(name, ok, detail=""):
    print(f"[{'  ok  ' if ok else ' FAIL '}] {name:<46} {detail}")
    return ok


def run(credential_mode):
    """Exercise the whole path once, with the given Bedrock credential style."""
    print(f"\n══ credential: {credential_mode} ══")
    mock = HTTPServer(("127.0.0.1", 0), MockBedrock)
    port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-bedrock-")
    credential = (
        "    bearer_token_env: MOCK_BEDROCK_TOKEN\n"
        if credential_mode == "api key"
        else "    access_key_env: MOCK_AWS_ACCESS_KEY\n    secret_key_env: MOCK_AWS_SECRET_KEY\n"
    )
    config = f"""providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    base_url: http://127.0.0.1:{port}
    region: us-east-1
{credential}    models:
      - id: "claude-opus-*"
        upstream_id: "{MODEL_ID}"
"""

    # The mock credentials have to be in the environment for the *publish*, not
    # only for the gateway: `router publish` is what reads the variables the
    # configuration names and seals them. The gateway never sees a variable
    # name -- it opens sealed material and refuses anything else.
    env = dict(os.environ)
    env.update(
        {
            "ROUTER_BIND": "127.0.0.1:4333",
            "ROUTER_SPOOL_DIR": spool,
            "MOCK_AWS_ACCESS_KEY": "AKIDEXAMPLE",
            "MOCK_AWS_SECRET_KEY": "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            "MOCK_BEDROCK_TOKEN": "bedrock-api-key-value",
            "RUST_LOG": "warn",
        }
    )
    org = gateway.org_id(f"bedrockcheck_{credential_mode.replace(' ', '')}")
    key, env = gateway.provision(config, org, env)

    proc = gateway.start(env, 4333)
    failures = []
    try:
        request = urllib.request.Request(
            "http://127.0.0.1:4333/v1/messages",
            data=json.dumps(
                {
                    "model": "claude-opus-5",
                    "stream": True,
                    "max_tokens": 64,
                    "messages": [{"role": "user", "content": "hi"}],
                }
            ).encode(),
            method="POST",
        )
        request.add_header("content-type", "application/json")
        request.add_header("x-api-key", key)
        request.add_header("anthropic-version", "2023-06-01")
        request.add_header("anthropic-beta", "context-management-2025-06-27")
        with urllib.request.urlopen(request, timeout=30) as response:
            sse = response.read().decode()

        print("── what the gateway sent to Bedrock ────────────────")
        body, headers, path = received["body"], received["headers"], received["path"]
        failures += [not check("model moved out of the body", "model" not in body)]
        failures += [not check("stream moved out of the body", "stream" not in body)]
        failures += [not check("anthropic_version injected", body.get("anthropic_version") == "bedrock-2023-05-31")]
        failures += [
            not check("streaming endpoint chosen", path == f"/model/{MODEL_ID}/invoke-with-response-stream", path)
        ]
        failures += [
            not check("everything else preserved", body.get("max_tokens") == 64 and len(body.get("messages", [])) == 1)
        ]

        auth = headers.get("authorization", "")
        if credential_mode == "api key":
            # A Bedrock API key is a bearer token: no signing at all.
            failures += [not check("bearer token sent, unsigned", auth == "Bearer bedrock-api-key-value")]
            failures += [
                not check(
                    "no SigV4 headers when none are needed",
                    "x-amz-date" not in headers and "x-amz-content-sha256" not in headers,
                )
            ]
        else:
            failures += [
                not check("SigV4 authorization present", auth.startswith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/"))
            ]
            failures += [
                not check(
                    "x-amz-date and content hash set", "x-amz-date" in headers and "x-amz-content-sha256" in headers
                )
            ]
            signed = auth.split("SignedHeaders=")[1].split(",")[0] if "SignedHeaders=" in auth else ""
            failures += [
                not check(
                    "signs only headers we control",
                    signed == "content-type;host;x-amz-content-sha256;x-amz-date",
                    signed,
                )
            ]
            failures += [
                not check(
                    "forwarded headers are NOT signed", "anthropic-beta" not in signed and "user-agent" not in signed
                )
            ]
        failures += [
            not check("forwarded headers still sent", headers.get("anthropic-beta") == "context-management-2025-06-27")
        ]
        failures += [not check("gateway key did not travel upstream", key not in json.dumps(headers))]

        print("── what the client received ───────────────────────")
        kinds = [line[len("event: ") :] for line in sse.splitlines() if line.startswith("event: ")]
        failures += [
            not check(
                "binary frames became Anthropic SSE",
                kinds[:2] == ["message_start", "content_block_start"],
                str(kinds[:3]),
            )
        ]
        failures += [
            not check(
                "every event survived the split write", len(kinds) == len(EVENTS), f"{len(kinds)} of {len(EVENTS)}"
            )
        ]
        failures += [not check("text deltas intact", '"text":"bedrock "' in sse)]

        print("── what was captured ──────────────────────────────")
        time.sleep(1.0)
        out = subprocess.run(
            [os.path.join(ROOT, "target/debug/router"), "--spool", spool, "tail", "-n", "1", "--json"],
            capture_output=True,
            text=True,
            check=True,
        )
        record = json.loads(out.stdout.strip().splitlines()[-1])
        usage = record["usage"]
        failures += [
            not check(
                "usage decoded from the stored frames",
                usage["input_tokens"] == 42 and usage["output_tokens"] == 9,
                f"in {usage['input_tokens']} out {usage['output_tokens']}",
            )
        ]
        failures += [
            not check(
                "1h cache split preserved through the transcode",
                usage["cache_creation_1h"] == 7 and usage["cache_creation_5m"] == 0,
            )
        ]
        failures += [not check("stop_reason recovered", record["stop_reason"] == "end_turn")]
        failures += [not check("body_rewritten recorded", record["body_rewritten"])]
        failures += [
            not check(
                "raw frames stored, not the SSE we emitted",
                record["response_bytes"] > 0 and record["sse_event_count"] == len(EVENTS),
            )
        ]
    finally:
        proc.send_signal(signal.SIGTERM)
        proc.wait(timeout=10)
        mock.shutdown()
        shutil.rmtree(spool, ignore_errors=True)

    bad = sum(1 for f in failures if f)
    print(f"  {len(failures) - bad} passed, {bad} failed")
    return bad


def main():
    total = sum(run(mode) for mode in ("api key", "sigv4"))
    print(f"\n{'all green' if total == 0 else f'{total} failed'}")
    return 1 if total else 0


if __name__ == "__main__":
    sys.exit(main())
