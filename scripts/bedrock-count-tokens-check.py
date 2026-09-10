#!/usr/bin/env python3
"""End-to-end check of the Bedrock CountTokens path, without an AWS account.

Stands up a mock `bedrock-runtime` that speaks the CountTokens API
(`/model/{modelId}/count-tokens` returning `{"inputTokens": N}`),
points the gateway at it, and asserts:

* what the gateway *sent* — the right URL path, the correct envelope shape,
  and the inner Anthropic Messages JSON inside `input.invokeModel.body`;
* what the client *received* — `{"input_tokens": N}` in Anthropic's shape,
  not Bedrock's `inputTokens`;
* what was *captured* — the request and response bodies, the path on the
  record, and the Bedrock transport tag.

This pairs with `bedrock-check.py`, which exercises the InvokeModel path.
LiteLLM's matrix cites a real Claude Code bug here (Vertex release notes
2.1.121: "count_tokens returning 400 errors for proxy gateways"), so the
"""

import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL_ID = "us.anthropic.claude-opus-4-5-v1:0"
INPUT_TOKENS = 137

received = {}


class MockBedrock(BaseHTTPRequestHandler):
    """Speaks only the CountTokens API, not InvokeModel."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        received["path"] = self.path
        received["headers"] = {k.lower(): v for k, v in self.headers.items()}
        received["body"] = json.loads(
            self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")

        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("x-amzn-requestid", "mock-count-tokens-id")
        self.end_headers()
        # Bedrock's shape, not Anthropic's. The gateway has to normalise it.
        self.wfile.write(json.dumps({"inputTokens": INPUT_TOKENS}).encode())


def check(name, ok, detail=""):
    print(f"[{'  ok  ' if ok else ' FAIL '}] {name:<48} {detail}")
    return ok


def run(credential_mode):
    """Exercise the count_tokens path once, with the given Bedrock credential style."""
    print(f"\n══ credential: {credential_mode} ══")
    mock = HTTPServer(("127.0.0.1", 0), MockBedrock)
    port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-ct-")
    config = os.path.join(spool, "config.yaml")
    credential = ("    bearer_token_env: MOCK_BEDROCK_TOKEN\n" if credential_mode == "api key"
                  else "    access_key_env: MOCK_AWS_ACCESS_KEY\n"
                       "    secret_key_env: MOCK_AWS_SECRET_KEY\n")
    with open(config, "w") as f:
        f.write(f"""providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    base_url: http://127.0.0.1:{port}
    region: us-east-1
{credential}    default: true
    models:
      - id: "claude-opus-*"
        upstream_id: "{MODEL_ID}"
""")

    env = dict(os.environ)
    env.update({
        "ROUTER_BIND": "127.0.0.1:4334",
        "ROUTER_CONFIG": config,
        "ROUTER_SPOOL_DIR": spool,
        "ROUTER_API_KEYS": "tl_sk_ctcheck",
        "MOCK_AWS_ACCESS_KEY": "AKIDEXAMPLE",
        "MOCK_AWS_SECRET_KEY": "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
        "MOCK_BEDROCK_TOKEN": "bedrock-api-key-value",
        "RUST_LOG": "warn",
    })
    env.pop("DATABASE_URL", None)

    proc = subprocess.Popen([os.path.join(ROOT, "target/debug/tuneloop-gateway")],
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

        # Claude Code sends this shape; the gateway rewrites it on the way out.
        request_body = {
            "model": "claude-opus-5",
            "messages": [{"role": "user", "content": "how many tokens is this"}],
        }
        request = urllib.request.Request(
            "http://127.0.0.1:4334/v1/messages/count_tokens",
            data=json.dumps(request_body).encode(),
            method="POST",
        )
        request.add_header("content-type", "application/json")
        request.add_header("x-api-key", "tl_sk_ctcheck")
        request.add_header("anthropic-version", "2023-06-01")
        with urllib.request.urlopen(request, timeout=30) as response:
            client_response_body = json.loads(response.read().decode())
            client_response_status = response.status

        print("── what the gateway sent to Bedrock ────────────────")
        body, headers, path = received["body"], received["headers"], received["path"]
        failures += [not check("hit the CountTokens endpoint, not InvokeModel",
                               path == f"/model/{MODEL_ID}/count-tokens", path)]
        failures += [not check("body wrapped in input.invokeModel envelope",
                               "input" in body
                               and "invokeModel" in body["input"]
                               and "body" in body["input"]["invokeModel"])]
        inner_str = body["input"]["invokeModel"]["body"]
        failures += [not check("inner body is a JSON string",
                               isinstance(inner_str, str))]
        inner = json.loads(inner_str)
        failures += [not check("model stripped from the inner body",
                               "model" not in inner)]
        failures += [not check("anthropic_version injected in the inner body",
                               inner.get("anthropic_version") == "bedrock-2023-05-31")]
        failures += [not check("inner messages preserved",
                               len(inner.get("messages", [])) == 1
                               and inner["messages"][0]["content"] == "how many tokens is this")]
        failures += [not check("stream not relevant, never sent",
                               "stream" not in inner)]

        # Bedrock API key is a bearer token: no signing at all.
        auth = headers.get("authorization", "")
        if credential_mode == "api key":
            failures += [not check("bearer token sent, unsigned",
                                   auth == "Bearer bedrock-api-key-value")]
            failures += [not check("no SigV4 headers when none are needed",
                                   "x-amz-date" not in headers
                                   and "x-amz-content-sha256" not in headers)]
        else:
            failures += [not check("SigV4 authorization present",
                                   auth.startswith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/"))]
            failures += [not check("x-amz-date and content hash set",
                                   "x-amz-date" in headers
                                   and "x-amz-content-sha256" in headers)]
            signed = auth.split("SignedHeaders=")[1].split(",")[0] if "SignedHeaders=" in auth else ""
            failures += [not check("signs only headers we control", signed ==
                                   "content-type;host;x-amz-content-sha256;x-amz-date", signed)]

        print("── what the client received ───────────────────────")
        failures += [not check("status 200", client_response_status == 200)]
        failures += [not check("response in Anthropic shape, not Bedrock",
                               "input_tokens" in client_response_body
                               and "inputTokens" not in client_response_body)]
        failures += [not check("token count carried through",
                               client_response_body.get("input_tokens") == INPUT_TOKENS,
                               f"got {client_response_body}")]

        print("── what was captured ──────────────────────────────")
        time.sleep(1.0)
        out = subprocess.run([os.path.join(ROOT, "target/debug/router"),
                              "--spool", spool, "tail", "-n", "1", "--json"],
                             capture_output=True, text=True, check=True)
        lines = [ln for ln in out.stdout.strip().splitlines() if ln]
        if not lines:
            failures.append(True)
            print("[ FAIL ] no captured record found")
        else:
            record = json.loads(lines[-1])
            failures += [not check("path recorded as count_tokens",
                                   record["path"] == "/v1/messages/count_tokens",
                                   record["path"])]
            failures += [not check("status 200 recorded",
                                   record["status"] == 200)]
            failures += [not check("transport tagged as bedrock",
                                   record["transport"] == "bedrock")]
            failures += [not check("model upstream recorded",
                                   record["model_upstream"] == MODEL_ID)]
            failures += [not check("model requested recorded",
                                   record.get("model_requested") == "claude-opus-5")]
            failures += [not check("upstream URL points at CountTokens",
                                   record["upstream_url"].endswith("/count-tokens"))]
            failures += [not check("response bytes stored",
                                   record["response_bytes"] > 0)]

            # The request side of a trace must be the client's own bytes, not
            # the CountTokens envelope the gateway generated. Storing what we
            # wrote records our output as evidence, and every Shape measured
            # from it is measured from the wrong body.
            shown = subprocess.run([os.path.join(ROOT, "target/debug/router"),
                                    "--spool", spool, "show", record["id"],
                                    "--request"],
                                   capture_output=True, text=True, check=True)
            try:
                captured_request = json.loads(shown.stdout)
            except json.JSONDecodeError:
                captured_request = None
            failures += [not check("captured request is the client's body",
                                   captured_request == request_body,
                                   "" if captured_request == request_body
                                   else f"got {json.dumps(captured_request)[:90]}")]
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
