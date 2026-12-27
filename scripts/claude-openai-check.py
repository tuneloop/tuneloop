#!/usr/bin/env python3
"""End-to-end check of Claude Code talking to a gpt model through the adapter.

The mirror of `codex-anthropic-check.py`. Sends the request shape a real Claude
Code turn has — a system prompt, tool_use and tool_result nested as blocks
inside messages, an image, and a signed thinking block that cannot travel — and
asserts all three hops.

The interesting asymmetries this covers:

* Anthropic nests tool calls inside a message; the Responses shape lifts them
  out as top-level items, so this direction expands where the other collapsed.
* Anthropic thinking blocks carry a signature only Anthropic verifies, so they
  are dropped. OpenAI reasoning comes back as a summary to show and ciphertext
  only the issuing provider reads, and it is the model's record of why it made
  its next call, so it is carried: the client gets a thinking block showing the
  summary, whose signature holds the item, sends it back as history, and the
  next request to that same provider and model has the item in place again. An
  Anthropic upstream never sees it.
* Usage runs the other way: Responses reports `input_tokens` inclusive, and an
  Anthropic client expects the three counts disjoint.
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

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gateway  # noqa: E402  -- the path has to be set first

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "target/release")
gateway.use(BIN)
PORT = 4336

received = {}

# What a gpt model streams back for a turn that reasons, speaks, then calls a tool.
RESPONSES_EVENTS = [
    (
        "response.created",
        {
            "type": "response.created",
            "sequence_number": 1,
            "response": {"id": "resp_x1", "model": "gpt-5.6-sol", "status": "in_progress"},
        },
    ),
    (
        "response.output_item.added",
        {
            "type": "response.output_item.added",
            "output_index": 0,
            "item": {"id": "rs_1", "type": "reasoning", "summary": []},
        },
    ),
    (
        "response.reasoning_summary_part.added",
        {
            "type": "response.reasoning_summary_part.added",
            "item_id": "rs_1",
            "output_index": 0,
            "summary_index": 0,
            "part": {"type": "summary_text", "text": ""},
        },
    ),
    (
        "response.reasoning_summary_text.delta",
        {
            "type": "response.reasoning_summary_text.delta",
            "item_id": "rs_1",
            "output_index": 0,
            "summary_index": 0,
            "delta": "Look at the ",
        },
    ),
    (
        "response.reasoning_summary_text.delta",
        {
            "type": "response.reasoning_summary_text.delta",
            "item_id": "rs_1",
            "output_index": 0,
            "summary_index": 0,
            "delta": "repo first.",
        },
    ),
    (
        "response.reasoning_summary_part.done",
        {"type": "response.reasoning_summary_part.done", "item_id": "rs_1", "output_index": 0, "summary_index": 0},
    ),
    # Both kinds at once, as OpenAI sends when a summary is asked for: text to
    # show, and ciphertext only OpenAI reads.
    (
        "response.output_item.done",
        {
            "type": "response.output_item.done",
            "output_index": 0,
            "item": {
                "id": "rs_1",
                "type": "reasoning",
                "encrypted_content": "gAAAAABopaque",
                "summary": [{"type": "summary_text", "text": "Look at the repo first."}],
            },
        },
    ),
    (
        "response.output_item.added",
        {
            "type": "response.output_item.added",
            "output_index": 1,
            "item": {"id": "msg_1", "type": "message", "role": "assistant", "content": []},
        },
    ),
    ("response.output_text.delta", {"type": "response.output_text.delta", "output_index": 1, "delta": "Checking the "}),
    ("response.output_text.delta", {"type": "response.output_text.delta", "output_index": 1, "delta": "directory."}),
    (
        "response.output_item.done",
        {"type": "response.output_item.done", "output_index": 1, "item": {"id": "msg_1", "type": "message"}},
    ),
    (
        "response.output_item.added",
        {
            "type": "response.output_item.added",
            "output_index": 2,
            "item": {"id": "fc_1", "type": "function_call", "call_id": "call_77", "name": "list_dir"},
        },
    ),
    (
        "response.function_call_arguments.delta",
        {"type": "response.function_call_arguments.delta", "output_index": 2, "delta": '{"path":'},
    ),
    (
        "response.function_call_arguments.delta",
        {"type": "response.function_call_arguments.delta", "output_index": 2, "delta": '"/repo"}'},
    ),
    (
        "response.output_item.done",
        {"type": "response.output_item.done", "output_index": 2, "item": {"id": "fc_1", "type": "function_call"}},
    ),
    (
        "response.completed",
        {
            "type": "response.completed",
            "response": {
                "id": "resp_x1",
                "status": "completed",
                "usage": {
                    "input_tokens": 5000,
                    "input_tokens_details": {"cached_tokens": 4200, "cache_write_tokens": 300},
                    "output_tokens": 88,
                },
            },
        },
    ),
]


class MockOpenAI(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length", 0)) or 0)
        received["path"] = self.path
        received["headers"] = {k.lower(): v for k, v in self.headers.items()}
        received["body"] = json.loads(raw or b"{}")

        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("x-request-id", "req_mock_openai")
        self.end_headers()
        blob = b"".join(
            f"event: {name}\ndata: {json.dumps(payload)}\n\n".encode() for name, payload in RESPONSES_EVENTS
        )
        blob += b"data: [DONE]\n\n"
        cut = len(blob) // 2
        self.wfile.write(blob[:cut])
        self.wfile.flush()
        time.sleep(0.05)
        self.wfile.write(blob[cut:])
        self.wfile.flush()


# The reasoning item as the upstream finished it, which is what is carried.
REASONING_ITEM = next(
    p["item"]
    for name, p in RESPONSES_EVENTS
    if name == "response.output_item.done" and p["item"]["type"] == "reasoning"
)


def carried(signature):
    """The carrier a thinking block's signature holds, or None."""
    prefix = "tuneloop:responses:"
    if not signature.startswith(prefix):
        return None
    return json.loads(signature[len(prefix) :])


def post(key, body):
    """Send one Claude Code request and read the whole response."""
    request = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/v1/messages", data=json.dumps(body).encode(), method="POST"
    )
    request.add_header("content-type", "application/json")
    request.add_header("x-api-key", key)
    request.add_header("anthropic-version", "2023-06-01")
    request.add_header("x-claude-code-session-id", "sess-reverse")
    request.add_header("user-agent", "claude-cli/2.1.263 (external, cli)")
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def check(name, ok, detail=""):
    print(f"[{'  ok  ' if ok else ' FAIL '}] {name:<52} {detail}")
    return ok


# The shape a real Claude Code turn has, trimmed to what matters here.
CLAUDE_REQUEST = {
    "model": "gpt-5.6-sol",
    "max_tokens": 4096,
    "stream": True,
    "system": [{"type": "text", "text": "You are Claude Code."}],
    "thinking": {"type": "enabled", "budget_tokens": 10000},
    "tools": [
        {
            "name": "list_dir",
            "description": "List a directory.",
            "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}},
        }
    ],
    "messages": [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "what is in this repo?"},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAAA"}},
            ],
        },
        {
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "I should look.", "signature": "EqQBCgIYAhIM"},
                {"type": "text", "text": "Let me look."},
                {"type": "tool_use", "id": "toolu_prev", "name": "list_dir", "input": {"path": "."}},
            ],
        },
        {
            "role": "user",
            "content": [{"type": "tool_result", "tool_use_id": "toolu_prev", "content": "src/ Cargo.toml"}],
        },
    ],
}


def main():
    mock = HTTPServer(("127.0.0.1", 0), MockOpenAI)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-revproto-")
    config = f"""providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{upstream_port}
    api_key_env: MOCK_ANTHROPIC_KEY
    models:
      - "claude-*"
  - id: openai
    wire: openai_responses
    base_url: http://127.0.0.1:{upstream_port}
    api_key_env: MOCK_OPENAI_KEY
    models:
      - gpt-5.6-sol
"""

    env = dict(os.environ)
    env.update(
        {
            "ROUTER_BIND": f"127.0.0.1:{PORT}",
            "ROUTER_SPOOL_DIR": spool,
            "MOCK_ANTHROPIC_KEY": "sk-ant-mock",
            "MOCK_OPENAI_KEY": "sk-openai-mock",
            "RUST_LOG": "warn",
        }
    )

    org = gateway.org_id("revcheck")
    key, env = gateway.provision(config, org, env)

    proc = gateway.start(env, PORT)
    failures = []
    try:
        request = urllib.request.Request(
            f"http://127.0.0.1:{PORT}/v1/messages", data=json.dumps(CLAUDE_REQUEST).encode(), method="POST"
        )
        request.add_header("content-type", "application/json")
        request.add_header("x-api-key", key)
        request.add_header("anthropic-version", "2023-06-01")
        request.add_header("x-claude-code-session-id", "sess-reverse")
        request.add_header("user-agent", "claude-cli/2.1.263 (external, cli)")
        with urllib.request.urlopen(request, timeout=30) as response:
            sse = response.read().decode()

        print("── what the OpenAI upstream received ──────────────")
        body, path = received["body"], received["path"]
        failures += [not check("routed to the Responses endpoint", path == "/v1/responses", path)]
        failures += [
            not check("model is the resolved OpenAI name", body.get("model") == "gpt-5.6-sol", str(body.get("model")))
        ]
        failures += [
            not check(
                "system leads the input as a developer item",
                "instructions" not in body
                and body["input"][0]
                == {"role": "developer", "content": [{"type": "input_text", "text": "You are Claude Code."}]},
                str(body["input"][0]),
            )
        ]
        failures += [not check("max_tokens became max_output_tokens", body.get("max_output_tokens") == 4096)]
        failures += [not check("nothing persisted at the provider", body.get("store") is False)]

        items = body.get("input", [])
        kinds = [i.get("type", "message:" + i.get("role", "?")) for i in items]
        failures += [
            not check(
                "tool call lifted out of its message",
                "function_call" in kinds and "function_call_output" in kinds,
                str(kinds),
            )
        ]
        call = next(i for i in items if i.get("type") == "function_call")
        failures += [
            not check(
                "tool arguments serialised as a JSON string",
                call["arguments"] == '{"path":"."}',
                repr(call["arguments"]),
            )
        ]
        failures += [not check("tool call keeps its id", call["call_id"] == "toolu_prev")]
        out = next(i for i in items if i.get("type") == "function_call_output")
        failures += [not check("tool result carried across", out["output"] == "src/ Cargo.toml", repr(out["output"]))]
        first = items[1]
        failures += [
            not check(
                "image re-spelled as a data URL",
                any(
                    c.get("type") == "input_image" and c["image_url"].startswith("data:image/png;base64,")
                    for c in first["content"]
                ),
            )
        ]
        failures += [
            not check(
                "assistant text marked as output_text",
                any(
                    c.get("type") == "output_text"
                    for i in items
                    if i.get("role") == "assistant"
                    for c in i.get("content", [])
                ),
            )
        ]
        failures += [not check("signed thinking did not travel", "EqQBCgIYAhIM" not in json.dumps(body))]
        # This asserted the opposite until `3bf10b3`: a budget was dropped rather
        # than guessed at, on the grounds that the two units do not convert. They
        # do not convert exactly, but dropping it loses the whole intent -- a
        # client asking for 10k tokens of thought got a model that did none --
        # and "guess" overstates it. `Effort::from_thinking_budget` is a fixed
        # ladder with a stated floor per rung, and 10,000 is in the band from
        # 8,192 up, so `xhigh` is the only answer it can give.
        failures += [
            not check(
                "a token budget arrives as the effort rung it means",
                body.get("reasoning") == {"effort": "xhigh"},
                json.dumps(body.get("reasoning")),
            )
        ]
        failures += [
            not check(
                "tools carried their schema",
                body["tools"][0]["type"] == "function"
                and body["tools"][0]["parameters"]["properties"]["path"]["type"] == "string",
            )
        ]

        print("── what the Claude Code client received ───────────")
        kinds = [line[len("event: ") :] for line in sse.splitlines() if line.startswith("event: ")]
        failures += [
            not check("stream opens with message_start", kinds[0] == "message_start", kinds[0] if kinds else "none")
        ]
        failures += [
            not check(
                "ends with message_delta then message_stop",
                kinds[-2:] == ["message_delta", "message_stop"],
                str(kinds[-2:]),
            )
        ]
        payloads = [
            json.loads(line[len("data: ") :])
            for line in sse.splitlines()
            if line.startswith("data: ") and line[len("data: ") :].strip() != "[DONE]"
        ]
        starts = [p for p in payloads if p["type"] == "content_block_start"]
        failures += [
            not check(
                "block indices are contiguous",
                [s["index"] for s in starts] == [0, 1, 2],
                str([s["index"] for s in starts]),
            )
        ]
        failures += [
            not check(
                "thinking, then text, then tool_use",
                [s["content_block"]["type"] for s in starts] == ["thinking", "text", "tool_use"],
                str([s["content_block"]["type"] for s in starts]),
            )
        ]
        signature = "".join(
            p["delta"]["signature"]
            for p in payloads
            if p["type"] == "content_block_delta" and p["delta"]["type"] == "signature_delta"
        )
        thought = "".join(
            p["delta"]["thinking"]
            for p in payloads
            if p["type"] == "content_block_delta" and p["delta"]["type"] == "thinking_delta"
        )
        failures += [
            not check("the readable summary is shown as thinking", thought == "Look at the repo first.", repr(thought))
        ]
        failures += [
            not check(
                "the reasoning item rides in the signature",
                carried(signature) == {"provider": "openai", "model": "gpt-5.6-sol", "item": REASONING_ITEM},
                signature[:60],
            )
        ]
        tool_start = starts[2]
        failures += [
            not check(
                "tool_use keeps id and name",
                tool_start["content_block"]["id"] == "call_77" and tool_start["content_block"]["name"] == "list_dir",
            )
        ]
        json_deltas = "".join(
            p["delta"]["partial_json"]
            for p in payloads
            if p["type"] == "content_block_delta" and p["delta"]["type"] == "input_json_delta"
        )
        failures += [
            not check("tool arguments reassemble as partial JSON", json_deltas == '{"path":"/repo"}', repr(json_deltas))
        ]
        text = "".join(
            p["delta"]["text"]
            for p in payloads
            if p["type"] == "content_block_delta" and p["delta"]["type"] == "text_delta"
        )
        failures += [not check("text deltas reassemble", text == "Checking the directory.", repr(text))]

        delta = next(p for p in payloads if p["type"] == "message_delta")
        failures += [
            not check(
                "a tool call reports tool_use as the stop reason",
                delta["delta"]["stop_reason"] == "tool_use",
                str(delta["delta"]["stop_reason"]),
            )
        ]
        usage = delta["usage"]
        failures += [
            not check(
                "usage made disjoint for an Anthropic client",
                usage["input_tokens"] == 500
                and usage["cache_read_input_tokens"] == 4200
                and usage["cache_creation_input_tokens"] == 300,
                f"5000 - 4200 cached - 300 written = {usage['input_tokens']}",
            )
        ]

        print("── what was captured ──────────────────────────────")
        time.sleep(1.0)
        out = subprocess.run(
            [os.path.join(BIN, "router"), "--spool", spool, "tail", "-n", "1", "--json"],
            capture_output=True,
            text=True,
            check=True,
        )
        record = json.loads(out.stdout.strip().splitlines()[-1])
        failures += [
            not check(
                "recorded under the inbound format",
                record["inbound_protocol"] == "anthropic_messages",
                record["inbound_protocol"],
            )
        ]
        failures += [not check("marked as rewritten", record["body_rewritten"] is True)]
        shape = record["shape"]
        failures += [
            not check(
                "shape measured from the client's body, not ours",
                shape["message_count"] == 3 and shape["has_images"] is True,
                f"msgs {shape['message_count']} images {shape['has_images']}",
            )
        ]
        failures += [
            not check(
                "stored request is what the client sent",
                record["request_bytes"] == len(json.dumps(CLAUDE_REQUEST)),
                f"{record['request_bytes']} bytes",
            )
        ]
        failures += [not check("provider recorded", record["provider_id"] == "openai", record["provider_id"])]
        u = record["usage"]
        failures += [
            not check(
                "usage read from the provider's own bytes",
                u["input_tokens"] == 500
                and u["cache_read_tokens"] == 4200
                and u["cache_creation_tokens"] == 300
                and u["output_tokens"] == 88,
                f"in {u['input_tokens']} read {u['cache_read_tokens']} "
                f"write {u['cache_creation_tokens']} out {u['output_tokens']}",
            )
        ]
        failures += [
            not check(
                "turn priced at OpenAI rates",
                record["cost"].get("usd") is not None,
                f"${record['cost'].get('usd'):.6f}" if record["cost"].get("usd") else str(record["cost"]),
            )
        ]
        failures += [not check("not misread as a client abort", record["client_aborted"] is False)]
        failures += [
            not check("session correlated", record.get("session_id") == "sess-reverse", str(record.get("session_id")))
        ]

        # Claude Code's fallback when a stream fails: the same request, not
        # streamed. The upstream is asked to stream anyway, and the client gets
        # the stream folded into one message.
        print("── the same turn, not streamed ────────────────────")
        unstreamed = dict(CLAUDE_REQUEST, stream=False)
        request = urllib.request.Request(
            f"http://127.0.0.1:{PORT}/v1/messages", data=json.dumps(unstreamed).encode(), method="POST"
        )
        request.add_header("content-type", "application/json")
        request.add_header("x-api-key", key)
        request.add_header("anthropic-version", "2023-06-01")
        request.add_header("x-claude-code-session-id", "sess-reverse")
        request.add_header("user-agent", "claude-cli/2.1.263 (external, cli)")
        with urllib.request.urlopen(request, timeout=30) as response:
            content_type = response.headers.get("content-type", "")
            raw = response.read().decode()
        failures += [
            not check(
                "the upstream was still asked to stream",
                received["body"].get("stream") is True,
                str(received["body"].get("stream")),
            )
        ]
        failures += [not check("answered as JSON, not SSE", content_type.startswith("application/json"), content_type)]
        message = json.loads(raw)
        failures += [not check("one message", message.get("type") == "message", str(message.get("type")))]
        content = message.get("content", [])
        failures += [
            not check(
                "reasoning, text, then the tool call with its input parsed",
                content[1:]
                == [
                    {"type": "text", "text": "Checking the directory."},
                    {"type": "tool_use", "id": "call_77", "name": "list_dir", "input": {"path": "/repo"}},
                ]
                and content[0].get("type") == "thinking"
                and content[0].get("thinking") == "Look at the repo first."
                and carried(content[0].get("signature", ""))["item"] == REASONING_ITEM,
                json.dumps(content)[:120],
            )
        ]
        failures += [
            not check("stop reason carried", message.get("stop_reason") == "tool_use", str(message.get("stop_reason")))
        ]
        usage = message.get("usage", {})
        failures += [
            not check(
                "usage disjoint, as when streamed",
                usage.get("input_tokens") == 500
                and usage.get("cache_read_input_tokens") == 4200
                and usage.get("cache_creation_input_tokens") == 300
                and usage.get("output_tokens") == 88,
                json.dumps(usage),
            )
        ]
        time.sleep(1.0)
        out = subprocess.run(
            [os.path.join(BIN, "router"), "--spool", spool, "tail", "-n", "1", "--json"],
            capture_output=True,
            text=True,
            check=True,
        )
        record = json.loads(out.stdout.strip().splitlines()[-1])
        u = record["usage"]
        failures += [
            not check(
                "recorded from the provider's stream",
                record["status"] == 200 and u["output_tokens"] == 88 and u["cache_read_tokens"] == 4200,
                f"status {record['status']} out {u['output_tokens']}",
            )
        ]

        # The turn as Claude Code keeps it, sent back as history.
        print("── the next turn, carrying the reasoning back ─────")
        follow_up = dict(
            CLAUDE_REQUEST,
            messages=CLAUDE_REQUEST["messages"]
            + [
                {"role": "assistant", "content": content},
                {
                    "role": "user",
                    "content": [{"type": "tool_result", "tool_use_id": "call_77", "content": "README.md"}],
                },
            ],
        )
        post(key, follow_up)
        items = received["body"].get("input", [])
        kinds = [i.get("type", "message:" + i.get("role", "?")) for i in items]
        failures += [not check("the item goes back exactly as it came", REASONING_ITEM in items, str(kinds))]
        at = items.index(REASONING_ITEM) if REASONING_ITEM in items else -1
        failures += [
            not check(
                "ahead of the turn it led to",
                kinds[at + 1 : at + 3] == ["message:assistant", "function_call"]
                and items[at + 2].get("call_id") == "call_77",
                str(kinds[at : at + 3]),
            )
        ]
        failures += [
            not check(
                "Anthropic's signed thinking still did not travel", "EqQBCgIYAhIM" not in json.dumps(received["body"])
            )
        ]

        post(key, dict(follow_up, model="claude-sonnet-5"))
        failures += [
            not check(
                "an Anthropic upstream is not shown the item",
                "gAAAAABopaque" not in json.dumps(received["body"]) and "tuneloop:" not in json.dumps(received["body"]),
                received["path"],
            )
        ]

    finally:
        proc.terminate()
        proc.wait(timeout=5)

    total = len(failures)
    bad = sum(1 for f in failures if f)
    print(f"\n{total - bad}/{total} checks passed")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
