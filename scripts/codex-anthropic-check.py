#!/usr/bin/env python3
"""End-to-end check of Codex talking to a Claude model through the adapter.

Stands up a mock Anthropic, points the gateway at it, and sends the request
shape a real Codex turn has — developer-role items instead of `instructions`,
tools grouped inside an `additional_tools` item, a custom tool call whose input
is freeform JavaScript, and an OpenAI reasoning blob that cannot travel.

Asserts all three hops:

* what the **upstream received** — a valid Anthropic Messages body, with the
  system prompt assembled, messages alternating by role, and tool descriptions
  carried whole;
* what the **client received** — Responses SSE, with the tool call unwrapped
  back out of the `{code}` schema the request side wrapped it in;
* what was **captured** — the provider's own bytes read back for usage, priced,
  and marked as rewritten.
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
PORT = 4335

received = {}

# What a Claude model streams back for a turn that calls one tool.
ANTHROPIC_EVENTS = [
    (
        "message_start",
        {
            "type": "message_start",
            "message": {
                "id": "msg_01",
                "model": "claude-haiku-4-5",
                "role": "assistant",
                "usage": {
                    "input_tokens": 120,
                    "cache_read_input_tokens": 4000,
                    "cache_creation_input_tokens": 60,
                    "output_tokens": 1,
                },
            },
        },
    ),
    ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
    (
        "content_block_delta",
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Listing files."}},
    ),
    ("content_block_stop", {"type": "content_block_stop", "index": 0}),
    (
        "content_block_start",
        {
            "type": "content_block_start",
            "index": 1,
            "content_block": {"type": "tool_use", "id": "toolu_9", "name": "exec", "input": {}},
        },
    ),
    (
        "content_block_delta",
        {
            "type": "content_block_delta",
            "index": 1,
            "delta": {"type": "input_json_delta", "partial_json": '{"code":"await tools.exec_'},
        },
    ),
    (
        "content_block_delta",
        {
            "type": "content_block_delta",
            "index": 1,
            "delta": {"type": "input_json_delta", "partial_json": 'command({\\"cmd\\":\\"ls\\"})"}'},
        },
    ),
    ("content_block_stop", {"type": "content_block_stop", "index": 1}),
    ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 42}}),
    ("message_stop", {"type": "message_stop"}),
]


class MockAnthropic(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length", 0)) or 0)
        received["path"] = self.path
        received["headers"] = {k.lower(): v for k, v in self.headers.items()}
        received["body"] = json.loads(raw or b"{}")

        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("request-id", "req_mock_anthropic")
        self.end_headers()
        blob = b"".join(
            f"event: {name}\ndata: {json.dumps(payload)}\n\n".encode() for name, payload in ANTHROPIC_EVENTS
        )
        # Split mid-event: SSE does not align to socket writes, and the
        # buffering in TranslatedBody is exactly what this exercises.
        cut = len(blob) // 2
        self.wfile.write(blob[:cut])
        self.wfile.flush()
        time.sleep(0.05)
        self.wfile.write(blob[cut:])
        self.wfile.flush()


def check(name, ok, detail=""):
    print(f"[{'  ok  ' if ok else ' FAIL '}] {name:<52} {detail}")
    return ok


# The shape a real Codex turn has, trimmed to what matters here.
CODEX_REQUEST = {
    "model": "claude-haiku-4-5",
    "stream": True,
    "store": False,
    "include": ["reasoning.encrypted_content"],
    "prompt_cache_key": "01a08239-be14-7503",
    "reasoning": {"context": "all_turns", "effort": "xhigh"},
    "text": {"verbosity": "low"},
    "tool_choice": "auto",
    # Top-level, and with no `type` field, which is how Codex 0.153.4 actually
    # sends them. The fixture below carries the older `additional_tools` shape
    # as well; reading only that one is how every real Codex turn reached the
    # upstream with no tools while this script stayed green.
    "tools": [
        {
            "name": "exec_command",
            "description": "Runs a command in a PTY.",
            "parameters": {"type": "object", "additionalProperties": False, "properties": {"cmd": {"type": "string"}}},
        },
    ],
    "input": [
        {
            "type": "additional_tools",
            "role": "developer",
            "tools": [
                {
                    "name": "functions",
                    "tools": [
                        {
                            "name": "exec",
                            "type": "custom",
                            "description": "Run JavaScript to orchestrate tool calls. "
                            "### `exec_command`\nRuns a shell command.",
                            "format": {"type": "grammar", "definition": "start: source"},
                        },
                        {
                            "name": "wait",
                            "type": "function",
                            "description": "Wait on a cell.",
                            "parameters": {"type": "object", "properties": {"cell_id": {"type": "string"}}},
                        },
                    ],
                }
            ],
        },
        {"role": "developer", "content": [{"type": "input_text", "text": "You are a coding agent."}]},
        {"role": "user", "content": [{"type": "input_text", "text": "list the files"}]},
        {"type": "reasoning", "encrypted_content": "gAAAAABqoFBw_opaque_", "summary": []},
        {
            "type": "custom_tool_call",
            "call_id": "call_prev",
            "name": "exec",
            "input": 'await tools.exec_command({"cmd":"pwd"})',
        },
        {"type": "custom_tool_call_output", "call_id": "call_prev", "output": "/repo"},
    ],
}


def main():
    mock = HTTPServer(("127.0.0.1", 0), MockAnthropic)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-xproto-")
    config = f"""providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{upstream_port}
    api_key_env: MOCK_ANTHROPIC_KEY
    models:
      - claude-haiku-4-5
  - id: openai
    wire: openai_responses
    base_url: http://127.0.0.1:{upstream_port}
    api_key_env: MOCK_OPENAI_KEY
    models:
      - "gpt-*"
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

    org = gateway.org_id("xprotocheck")
    key, env = gateway.provision(config, org, env)

    proc = gateway.start(env, PORT)
    failures = []
    try:
        request = urllib.request.Request(
            f"http://127.0.0.1:{PORT}/v1/responses", data=json.dumps(CODEX_REQUEST).encode(), method="POST"
        )
        request.add_header("content-type", "application/json")
        request.add_header("authorization", f"Bearer {key}")
        request.add_header("session-id", "01a08239-be14-7503")
        request.add_header("user-agent", "codex-tui/0.153.4 (Mac OS 14.7.3)")
        with urllib.request.urlopen(request, timeout=30) as response:
            sse = response.read().decode()

        print("── what the Anthropic upstream received ───────────")
        body, path = received["body"], received["path"]
        failures += [not check("routed to the Messages endpoint", path == "/v1/messages", path)]
        failures += [
            not check(
                "model is the resolved Anthropic name", body.get("model") == "claude-haiku-4-5", str(body.get("model"))
            )
        ]
        failures += [
            not check(
                "max_tokens supplied, which Anthropic requires",
                isinstance(body.get("max_tokens"), int),
                str(body.get("max_tokens")),
            )
        ]
        system = body.get("system") or []
        failures += [
            not check(
                "developer items became the system prompt",
                any("coding agent" in b.get("text", "") for b in system),
                f"{len(system)} block(s)",
            )
        ]
        roles = [m["role"] for m in body.get("messages", [])]
        failures += [not check("messages alternate by role", roles == ["user", "assistant", "user"], str(roles))]
        blocks = [b["type"] for m in body["messages"] for b in m["content"]]
        failures += [
            not check("tool call and result converted", "tool_use" in blocks and "tool_result" in blocks, str(blocks))
        ]
        tool_use = next(b for m in body["messages"] for b in m["content"] if b["type"] == "tool_use")
        failures += [
            not check(
                "freeform tool input wrapped in the declared schema",
                tool_use["input"].get("code", "").startswith("await tools."),
                str(tool_use["input"])[:60],
            )
        ]
        tools = body.get("tools") or []
        names = [t["name"] for t in tools]
        failures += [not check("tools flattened out of their groups", len(tools) == 3, str(names))]
        failures += [not check("top-level tools carried, not only grouped ones", "exec_command" in names, str(names))]
        exec_tool = next((t for t in tools if t["name"] == "exec"), {})
        failures += [
            not check(
                "exec description carried whole",
                "exec_command" in exec_tool.get("description", ""),
                f"{len(exec_tool.get('description', ''))} chars",
            )
        ]
        failures += [
            not check(
                "exec given a code schema Anthropic can express",
                exec_tool.get("input_schema", {}).get("properties", {}).get("code", {}).get("type") == "string",
            )
        ]
        failures += [not check("foreign reasoning did not travel", "gAAAAAB" not in json.dumps(body))]
        # `tool_choice` is deliberately absent from this list. It was on it when
        # this check was written and the adapter dropped the field; `3bf10b3`
        # started carrying it, and the next assertion is the one that matters --
        # a *leak* is the OpenAI spelling arriving unconverted, not the key
        # existing. The list below is the adapter's own drop list, verbatim
        # (`translate.rs`, the `for field in [...]` beside `mark_anthropic_cache_points`):
        # fields with no Anthropic counterpart at all.
        leaked = [
            k
            for k in (
                "store",
                "previous_response_id",
                "include",
                "prompt_cache_key",
                "parallel_tool_calls",
                "text",
                "client_metadata",
            )
            if k in body
        ]
        failures += [not check("no OpenAI-only fields leaked upstream", not leaked, str(leaked))]
        # Codex sends the bare string `"auto"`; Anthropic only understands the
        # object. Forwarding the string would 400, and dropping it would let a
        # model that was told it may answer directly call a tool anyway.
        failures += [
            not check(
                "tool_choice re-spelled into Anthropic's shape",
                body.get("tool_choice") == {"type": "auto"},
                json.dumps(body.get("tool_choice")),
            )
        ]

        print("── what the Codex client received ─────────────────")
        kinds = [line[len("event: ") :] for line in sse.splitlines() if line.startswith("event: ")]
        failures += [
            not check(
                "stream opens with response.created",
                kinds[:2] == ["response.created", "response.in_progress"],
                str(kinds[:2]),
            )
        ]
        failures += [not check("text arrived as output_text deltas", "response.output_text.delta" in kinds)]
        failures += [
            not check("tool call arrived as a custom_tool_call", "response.custom_tool_call_input.done" in kinds)
        ]
        failures += [
            not check(
                "stream ends completed then [DONE]",
                kinds[-1] == "response.completed" and sse.rstrip().endswith("[DONE]"),
                kinds[-1] if kinds else "none",
            )
        ]

        payloads = [
            json.loads(line[len("data: ") :])
            for line in sse.splitlines()
            if line.startswith("data: ") and line[len("data: ") :].strip() != "[DONE]"
        ]
        done = next(p for p in payloads if p["type"] == "response.custom_tool_call_input.done")
        failures += [
            not check(
                "tool input unwrapped back out of {code}",
                done["input"] == 'await tools.exec_command({"cmd":"ls"})',
                repr(done["input"])[:60],
            )
        ]
        item = next(
            p for p in payloads if p["type"] == "response.output_item.done" and p["item"]["type"] == "custom_tool_call"
        )
        failures += [
            not check(
                "tool call keeps its id and name",
                item["item"]["call_id"] == "toolu_9" and item["item"]["name"] == "exec",
            )
        ]
        seqs = [p["sequence_number"] for p in payloads]
        failures += [
            not check("sequence numbers strictly increase", all(b > a for a, b in zip(seqs, seqs[1:])), str(seqs[:6]))
        ]
        completed = payloads[-1]
        usage = completed["response"]["usage"]
        failures += [
            not check(
                "usage made inclusive for the client",
                usage["input_tokens"] == 4180 and usage["input_tokens_details"]["cached_tokens"] == 4000,
                f"120 + 4000 read + 60 written = {usage['input_tokens']}",
            )
        ]
        failures += [
            not check(
                "final output count, not the placeholder", usage["output_tokens"] == 42, str(usage["output_tokens"])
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
                "recorded under the inbound protocol",
                record["inbound_protocol"] == "openai_responses",
                record["inbound_protocol"],
            )
        ]
        failures += [not check("marked as rewritten, not passthrough", record["body_rewritten"] is True)]
        failures += [
            not check(
                "provider and upstream model recorded",
                record["provider_id"] == "anthropic" and record["model_upstream"] == "claude-haiku-4-5",
                f"{record['provider_id']} / {record['model_upstream']}",
            )
        ]
        u = record["usage"]
        failures += [
            not check(
                "usage read from Anthropic's own bytes",
                u["input_tokens"] == 120
                and u["cache_read_tokens"] == 4000
                and u["cache_creation_tokens"] == 60
                and u["output_tokens"] == 42,
                f"in {u['input_tokens']} read {u['cache_read_tokens']} "
                f"write {u['cache_creation_tokens']} out {u['output_tokens']}",
            )
        ]
        failures += [not check("stored bytes are the provider's, not ours", record["response_bytes"] > 0)]
        failures += [
            not check(
                "turn priced at Anthropic rates",
                record["cost"].get("usd") is not None,
                f"${record['cost'].get('usd'):.6f}" if record["cost"].get("usd") else str(record["cost"]),
            )
        ]
        failures += [not check("not misread as a client abort", record["client_aborted"] is False)]
        failures += [
            not check(
                "session correlated from the Codex header",
                record.get("session_id") == "01a08239-be14-7503",
                str(record.get("session_id")),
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
