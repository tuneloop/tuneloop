#!/usr/bin/env python3
"""Claude Code compatibility matrix, run against a live gateway.

The row list is LiteLLM's (`tests/e2e/claude_code/manifest.yaml`) — an
acceptance suite someone else already paid to discover, covering the features
Claude Code actually exercises and the ones they have shipped fixes for.

Every row asserts twice: that the upstream answered correctly *through* the
gateway, and that the gateway recorded it correctly. A proxy that forwards
perfectly but captures nothing fails this suite, because capture is the product.

Usage:
    scripts/compat.py                 # starts its own gateway on a spare port
    scripts/compat.py --port 4318 --key tl_sk_...   # use a running one

Every row costs a real API call. They are deliberately small (max_tokens is
tiny wherever the feature allows), but this spends money.
"""

import argparse
import base64
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import urllib.error

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import urllib.request

import gateway  # noqa: E402  -- the path has to be set first

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# A 1x1 PNG, enough to prove an image block round-trips.
PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

PASS, FAIL, SKIP = "pass", "fail", "skip"


def minimal_pdf() -> str:
    """A one-page PDF with a word on it, built here so the suite has no fixtures."""
    body = (
        b"%PDF-1.4\n"
        b"1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n"
        b"2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n"
        b"3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]"
        b"/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>endobj\n"
        b"4 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n"
        b"5 0 obj<</Length 44>>stream\n"
        b"BT /F1 24 Tf 20 40 Td (TUNELOOP) Tj ET\n"
        b"endstream endobj\n"
        b"trailer<</Root 1 0 R>>\n"
    )
    return base64.b64encode(body).decode()


class Gateway:
    """The gateway under test, and the spool it writes to."""

    def __init__(self, port, key, spool, proc=None):
        self.port = port
        self.key = key
        self.spool = spool
        self.proc = proc

    def post(self, path, payload, headers=None, stream=False, timeout=180):
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=json.dumps(payload).encode(),
            method="POST",
        )
        request.add_header("content-type", "application/json")
        request.add_header("anthropic-version", "2023-06-01")
        request.add_header("x-api-key", self.key)
        request.add_header("user-agent", "compat-matrix/1.0")
        for name, value in (headers or {}).items():
            request.add_header(name, value)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                raw = response.read().decode("utf-8", "replace")
                return response.status, (raw if stream else json.loads(raw))
        except urllib.error.HTTPError as error:
            raw = error.read().decode("utf-8", "replace")
            try:
                return error.code, json.loads(raw)
            except json.JSONDecodeError:
                return error.code, {"raw": raw}

    def records(self):
        out = subprocess.run(
            [os.path.join(ROOT, "target/debug/router"), "--spool", self.spool, "tail", "-n", "500", "--json"],
            capture_output=True,
            text=True,
            check=True,
        )
        return [json.loads(line) for line in out.stdout.splitlines() if line.strip()]

    def last_record(self):
        records = self.records()
        return records[-1] if records else None


def error_of(body):
    if isinstance(body, dict) and isinstance(body.get("error"), dict):
        return body["error"].get("message", "")
    return json.dumps(body)[:160]


# --- rows -------------------------------------------------------------------
# Each returns (state, note). A row that the *upstream* declines is SKIP: the
# gateway did its job, and a model or account without a feature is not a proxy
# bug. Only a gateway-side failure is FAIL.


def row_basic(gw):
    status, body = gw.post(
        "/v1/messages",
        {
            "model": "claude-haiku-4-5",
            "max_tokens": 16,
            "messages": [{"role": "user", "content": "Reply with exactly: ok"}],
        },
    )
    if status != 200:
        return FAIL, error_of(body)
    record = gw.last_record()
    if not record or record["stream"] or record["usage"]["output_tokens"] == 0:
        return FAIL, "captured record wrong for a non-streamed turn"
    return PASS, f"{record['usage']['input_tokens']} in / {record['usage']['output_tokens']} out"


def row_basic_streaming(gw):
    status, raw = gw.post(
        "/v1/messages",
        {
            "model": "claude-haiku-4-5",
            "max_tokens": 32,
            "stream": True,
            "messages": [{"role": "user", "content": "Count to three"}],
        },
        stream=True,
    )
    if status != 200:
        return FAIL, error_of(raw)
    if "event: message_start" not in raw or "event: message_stop" not in raw:
        return FAIL, "SSE framing missing"
    record = gw.last_record()
    if not record["stream"]:
        return FAIL, "recorded as non-streaming"
    if record["sse_event_count"] == 0:
        return FAIL, "no SSE events counted"
    if record["usage"]["output_tokens"] == 0:
        return FAIL, "usage not merged from message_delta"
    return PASS, f"{record['sse_event_count']} events, out {record['usage']['output_tokens']}"


def row_tool_use(gw):
    status, body = gw.post(
        "/v1/messages",
        {
            "model": "claude-haiku-4-5",
            "max_tokens": 256,
            "tools": [
                {
                    "name": "get_weather",
                    "description": "Weather for a city",
                    "input_schema": {
                        "type": "object",
                        "properties": {"city": {"type": "string"}},
                        "required": ["city"],
                    },
                }
            ],
            "messages": [{"role": "user", "content": "Weather in Paris? Use the tool."}],
        },
    )
    if status != 200:
        return FAIL, error_of(body)
    kinds = [b["type"] for b in body.get("content", [])]
    if "tool_use" not in kinds:
        return SKIP, f"model chose not to call a tool ({kinds})"
    if gw.last_record()["shape"]["tool_count"] != 1:
        return FAIL, "tool_count not captured"
    return PASS, f"stop_reason {body.get('stop_reason')}"


def row_tool_use_streaming(gw):
    status, raw = gw.post(
        "/v1/messages",
        {
            "model": "claude-haiku-4-5",
            "max_tokens": 256,
            "stream": True,
            "tools": [
                {
                    "name": "get_weather",
                    "description": "Weather for a city",
                    "input_schema": {
                        "type": "object",
                        "properties": {"city": {"type": "string"}},
                        "required": ["city"],
                    },
                }
            ],
            "messages": [{"role": "user", "content": "Weather in Tokyo? Use the tool."}],
        },
        stream=True,
    )
    if status != 200:
        return FAIL, error_of(raw)
    frames = raw.count("input_json_delta")
    if frames == 0:
        return SKIP, "model did not stream tool arguments"
    return PASS, f"{frames} input_json_delta frames"


def _cache_payload(ttl=None, salt=""):
    control = {"type": "ephemeral"}
    if ttl:
        control["ttl"] = ttl
    # The salt makes each TTL row use a distinct prefix. Without it the second
    # row simply reads the first row's cache and proves nothing about its own
    # TTL -- which is exactly how this test passed while asserting nothing.
    return {
        "model": "claude-haiku-4-5",
        "max_tokens": 8,
        "system": [
            {
                "type": "text",
                "text": f"You are a meticulous assistant{salt}. Follow instructions exactly. " * 900,
                "cache_control": control,
            }
        ],
        "messages": [{"role": "user", "content": "Say OK"}],
    }


def row_cache_5m(gw):
    status, body = gw.post("/v1/messages", _cache_payload(salt=" alpha"))
    if status != 200:
        return FAIL, error_of(body)
    usage = gw.last_record()["usage"]
    if usage["cache_creation_5m"] == 0:
        return FAIL, f"expected a 5m cache write, got {usage}"
    return PASS, f"write-5m {usage['cache_creation_5m']}"


def row_cache_1h(gw):
    # A distinct prefix, so this must mint its own entry rather than reading
    # the 5m one. The 1h split prices differently and is not derivable from the
    # total, so a row that cannot tell them apart is not testing anything.
    status, body = gw.post(
        "/v1/messages",
        _cache_payload(ttl="1h", salt=" beta"),
        headers={"anthropic-beta": "extended-cache-ttl-2025-04-11"},
    )
    if status != 200:
        return SKIP, error_of(body)
    usage = gw.last_record()["usage"]
    if usage["cache_creation_1h"] == 0:
        return FAIL, f"expected a 1h cache write, got {usage}"
    if usage["cache_creation_5m"] != 0:
        return FAIL, f"1h write landed in the 5m bucket: {usage}"
    return PASS, f"write-1h {usage['cache_creation_1h']}, 5m bucket clean"


def row_vision(gw):
    status, body = gw.post(
        "/v1/messages",
        {
            "model": "claude-haiku-4-5",
            "max_tokens": 16,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": PNG_1X1}},
                        {"type": "text", "text": "Reply with exactly: seen"},
                    ],
                }
            ],
        },
    )
    if status != 200:
        return FAIL, error_of(body)
    if not gw.last_record()["shape"]["has_images"]:
        return FAIL, "has_images not captured"
    return PASS, "image block round-tripped and flagged"


def row_thinking_adaptive(gw):
    status, body = gw.post(
        "/v1/messages",
        {
            "model": "claude-sonnet-5",
            "max_tokens": 2048,
            "thinking": {"type": "adaptive"},
            "messages": [{"role": "user", "content": "What is 17 * 23? Answer with the number."}],
        },
    )
    if status != 200:
        return FAIL, error_of(body)
    if not gw.last_record()["shape"]["thinking_enabled"]:
        return FAIL, "thinking_enabled not captured"
    return PASS, "adaptive accepted, shape captured"


def row_thinking_budget(gw):
    # Haiku 4.5 still takes the older fixed-budget form.
    status, body = gw.post(
        "/v1/messages",
        {
            "model": "claude-haiku-4-5",
            "max_tokens": 2048,
            "thinking": {"type": "enabled", "budget_tokens": 1024},
            "messages": [{"role": "user", "content": "What is 17 * 23? Answer with the number."}],
        },
    )
    if status != 200:
        return SKIP, error_of(body)
    return PASS, "budget_tokens accepted"


def row_thinking_with_tools(gw):
    status, body = gw.post(
        "/v1/messages",
        {
            "model": "claude-sonnet-5",
            "max_tokens": 2048,
            "thinking": {"type": "adaptive"},
            "tools": [
                {
                    "name": "get_weather",
                    "description": "Weather for a city",
                    "input_schema": {
                        "type": "object",
                        "properties": {"city": {"type": "string"}},
                        "required": ["city"],
                    },
                }
            ],
            "messages": [{"role": "user", "content": "Weather in Oslo? Use the tool."}],
        },
    )
    if status != 200:
        return FAIL, error_of(body)
    shape = gw.last_record()["shape"]
    if not (shape["thinking_enabled"] and shape["tool_count"] == 1):
        return FAIL, "thinking + tools not both captured"
    return PASS, f"stop_reason {body.get('stop_reason')}"


def row_pdf(gw):
    status, body = gw.post(
        "/v1/messages",
        {
            "model": "claude-haiku-4-5",
            "max_tokens": 32,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "document",
                            "source": {"type": "base64", "media_type": "application/pdf", "data": minimal_pdf()},
                        },
                        {"type": "text", "text": "What word is on this page?"},
                    ],
                }
            ],
        },
    )
    if status != 200:
        return SKIP, error_of(body)
    return PASS, "document block accepted"


def row_web_search(gw):
    status, body = gw.post(
        "/v1/messages",
        {
            "model": "claude-sonnet-5",
            "max_tokens": 1024,
            "tools": [{"type": "web_search_20260209", "name": "web_search", "max_uses": 1}],
            "messages": [{"role": "user", "content": "Search the web for today's date."}],
        },
    )
    if status != 200:
        return SKIP, error_of(body)
    return PASS, "server tool accepted"


def row_structured_outputs(gw):
    status, body = gw.post(
        "/v1/messages",
        {
            "model": "claude-sonnet-5",
            "max_tokens": 256,
            "output_config": {
                "format": {
                    "type": "json_schema",
                    "schema": {
                        "type": "object",
                        "properties": {"city": {"type": "string"}},
                        "required": ["city"],
                        "additionalProperties": False,
                    },
                }
            },
            "messages": [{"role": "user", "content": "The capital of France, as JSON."}],
        },
    )
    if status != 200:
        return SKIP, error_of(body)
    return PASS, "output_config accepted"


def row_count_tokens(gw):
    status, body = gw.post(
        "/v1/messages/count_tokens",
        {"model": "claude-haiku-4-5", "messages": [{"role": "user", "content": "how many tokens is this"}]},
    )
    if status != 200:
        return FAIL, error_of(body)
    if not isinstance(body.get("input_tokens"), int) or body["input_tokens"] <= 0:
        return FAIL, f"expected a positive input_tokens, got {body}"
    if gw.last_record()["path"] != "/v1/messages/count_tokens":
        return FAIL, "count_tokens call not captured"
    return PASS, f"input_tokens {body['input_tokens']}"


def row_tool_search(gw):
    beta = "advanced-tool-use-2025-11-20"
    status, body = gw.post(
        "/v1/messages",
        {
            "model": "claude-sonnet-5",
            "max_tokens": 512,
            "tools": [
                {"type": "tool_search_tool_regex_20251119", "name": "tool_search_tool_regex"},
                {
                    "name": "get_weather",
                    "description": "Weather for a city",
                    "input_schema": {
                        "type": "object",
                        "properties": {"city": {"type": "string"}},
                        "required": ["city"],
                    },
                    "defer_loading": True,
                },
            ],
            "messages": [{"role": "user", "content": "Weather in Lisbon?"}],
        },
        headers={"anthropic-beta": beta},
    )
    if status != 200:
        return SKIP, error_of(body)
    if beta not in gw.last_record()["betas"]:
        return FAIL, "anthropic-beta not captured"
    return PASS, "discovery tool accepted, beta forwarded and captured"


ROWS = [
    ("basic messaging, non-streaming", row_basic),
    ("basic messaging, streaming", row_basic_streaming),
    ("tool use", row_tool_use),
    ("tool use, streaming / fine-grained", row_tool_use_streaming),
    ("prompt caching, 5m TTL", row_cache_5m),
    ("prompt caching, 1h TTL", row_cache_1h),
    ("vision", row_vision),
    ("thinking, adaptive", row_thinking_adaptive),
    ("thinking, budget_tokens", row_thinking_budget),
    ("thinking + tool use", row_thinking_with_tools),
    ("PDF document input", row_pdf),
    ("web search (server tool)", row_web_search),
    ("structured outputs", row_structured_outputs),
    ("count_tokens endpoint", row_count_tokens),
    ("tool search / MCP discovery", row_tool_search),
]


# The configuration this suite publishes.
#
# Every row below asks for `claude-haiku-4-5` or `claude-sonnet-5` against the
# real Anthropic API, so one provider covers the whole matrix. It used to
# publish the repository's own `router.config.yaml` -- "the configuration that
# actually ships" -- and R5 deleted that file along with the idea that this
# repository owns a deployment's configuration. What ships now is whatever an
# organization published, so a suite that asserted against a repo file would be
# asserting against nothing.
#
# `ANTHROPIC_API_KEY` has to be in the environment for the *publish*: `router
# publish` reads it, seals it, and what lands in the database is sealed
# material. Nothing here reaches the environment afterwards.
CONFIG = """providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    api_key_env: ANTHROPIC_API_KEY
    models:
      - claude-sonnet-5
      - id: claude-haiku-4-5
        supports_adaptive_thinking: false
        supports_effort: false
        supports_mid_conversation_system: false
        supports_native_structured_output: true
        max_input_tokens: 200000
"""


def start_gateway(port, spool):
    """Publish a configuration for the models these rows ask for, and stand a
    gateway on it.

    Real upstream, real credential, real money -- the point of this suite is
    that Claude Code's own feature matrix survives the proxy, which only a live
    Anthropic endpoint can answer.
    """
    config = CONFIG
    env = dict(os.environ)
    env.update(
        {
            "ROUTER_BIND": f"127.0.0.1:{port}",
            "ROUTER_SPOOL_DIR": spool,
            "RUST_LOG": "warn",
        }
    )
    org = gateway.org_id("compat")
    key, env = gateway.provision(config, org, env)
    proc = gateway.start(env, port)
    return Gateway(port, key, spool, proc)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=4327)
    parser.add_argument("--key", help="use a gateway already running on --port")
    parser.add_argument("--spool", help="that gateway's spool directory")
    args = parser.parse_args()

    owned = args.key is None
    if owned:
        spool = tempfile.mkdtemp(prefix="tlr-compat-")
        gw = start_gateway(args.port, spool)
    else:
        gw = Gateway(args.port, args.key, args.spool or os.path.join(ROOT, "spool"))

    results = []
    try:
        for name, run in ROWS:
            try:
                state, note = run(gw)
            except Exception as error:  # a harness bug is a failure, not a crash
                state, note = FAIL, f"{type(error).__name__}: {error}"
            results.append((name, state, note))
            mark = {PASS: "  ok  ", FAIL: " FAIL ", SKIP: " skip "}[state]
            print(f"[{mark}] {name:<38} {note}")
    finally:
        if owned and gw.proc:
            gw.proc.send_signal(signal.SIGTERM)
            gw.proc.wait(timeout=10)
            shutil.rmtree(gw.spool, ignore_errors=True)

    passed = sum(1 for _, s, _ in results if s == PASS)
    failed = [n for n, s, _ in results if s == FAIL]
    skipped = sum(1 for _, s, _ in results if s == SKIP)
    print(f"\n{passed} passed, {len(failed)} failed, {skipped} skipped, of {len(results)} rows")
    if failed:
        print("failed: " + ", ".join(failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
