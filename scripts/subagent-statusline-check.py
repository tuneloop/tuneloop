#!/usr/bin/env python3
"""`GET /v1/route?agent_id=...` and `deploy/subagent-statusline.sh`, end to end.

Companion to `statusline-check.py` — read that file's header first, since the
argument for doing this as a round trip through two real processes rather than
a unit test is the same one and is not repeated here.

What is specific to `agent_id` is the failure mode a unit test with a fake
`PinTable` cannot see: a lineage key that happens to collide. `PinKey` folds
`(session_id, agent_id)` into one string (`lineage.rs`'s `key_part`), and the
one thing worth a real gateway for is proving that a main thread and a
subagent sharing a `session_id` land at two different keys rather than one
overwriting the other. So this check routes *both* under the same session,
gives them different task types so they land on different models, and asserts
each is readable only under its own `agent_id`.

Usage:  scripts/subagent-statusline-check.py   (cargo build --release first,
        same reason as statusline-check.py)
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gateway  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "target/release")
gateway.use(BIN)
SCRIPT = os.path.join(ROOT, "deploy/subagent-statusline.sh")
PORT = 4340
KEY = None
SESSION = "sess-subagent-statusline-check"
# `x-claude-code-agent-id` -- the same header lineage.rs reads, seventeen hex
# characters because that is the shape a real Claude Code subagent id has, not
# because the router cares about the length.
AGENT_ID = "a4a8eebc5c38dfd6c"

PLAN_MARKER = "PLANNING-PHASE"
COMPLEXITY = "substantial"

SYSTEM = [
    {"type": "text", "text": "You are Claude Code. " + "guidance. " * 200, "cache_control": {"type": "ephemeral"}},
]

RECEIVED = []


class MockBedrockClassifier(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        raw = self.rfile.read(length)
        try:
            prompt = json.dumps(json.loads(raw).get("messages", []))
        except ValueError:
            prompt = ""

        label = "coding:plan" if PLAN_MARKER in prompt else "coding:explore"
        payload = json.dumps(
            {
                "content": [
                    {
                        "type": "tool_use",
                        "name": "classify_turn",
                        "input": {"task_type": label, "complexity": COMPLEXITY},
                    },
                ],
                "usage": {"input_tokens": 1200, "output_tokens": 9},
            }
        ).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


class MockAnthropic(BaseHTTPRequestHandler):
    """Records which model actually arrived. This is the ground truth."""

    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        raw = self.rfile.read(length)
        try:
            RECEIVED.append(json.loads(raw).get("model"))
        except ValueError:
            RECEIVED.append(None)

        events = [
            {
                "type": "message_start",
                "message": {
                    "id": "msg_sasl",
                    "model": "mock",
                    "role": "assistant",
                    "content": [],
                    "usage": {
                        "input_tokens": 10,
                        "output_tokens": 0,
                        "cache_creation_input_tokens": 4096,
                        "cache_read_input_tokens": 0,
                    },
                },
            },
            {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "ok"}},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 2}},
            {"type": "message_stop"},
        ]
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("transfer-encoding", "chunked")
        self.end_headers()
        for event in events:
            frame = "event: {}\ndata: {}\n\n".format(event["type"], json.dumps(event))
            chunk = frame.encode()
            self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
            self.wfile.flush()
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()


# The same lists as statusline-check.py's, for the same reason: haiku the
# default, opus only on the plan marker, sonnet listed so there are three prices
# -- anywhere else would be an arrangement where a wrong rank and a right one
# read the same.
CONFIG = """classifier:
  model: bedrock-claude-haiku-4-5
  timeout_ms: 5000

routing:
  model_id: tuneloop-auto
  default: [claude-haiku-4-5]
  horizon_calls: 3
  output_tokens_per_call: 350
  rules:
    - match: {{task_type: [coding:plan]}}
      models: [claude-opus-5]
    # Never fires: the mock classifier answers only plan and explore.
    - match: {{task_type: [coding:implement]}}
      models: [claude-sonnet-5]

providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{upstream}
    api_key_env: MOCK_ANTHROPIC_KEY
    models:
      - claude-haiku-4-5
      - claude-sonnet-5
      - claude-opus-5
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    base_url: http://127.0.0.1:{classifier}
    bearer_token_env: MOCK_BEDROCK_KEY
    models:
      - id: bedrock-claude-haiku-4-5
        upstream_id: us.anthropic.claude-haiku-4-5-20251001-v1:0
"""


def check(label, ok, detail=""):
    print("[{}] {:<56} {}".format(" ok " if ok else "FAIL", label, detail))
    return ok


def routed_turn(text):
    return {
        "model": "tuneloop-auto",
        "max_tokens": 16,
        "stream": True,
        "system": SYSTEM,
        "messages": [{"role": "user", "content": [{"type": "text", "text": text}]}],
    }


def post(payload, agent_id=None):
    """Route one turn. `agent_id=None` is the main thread -- Claude Code sends
    no `x-claude-code-agent-id` header at all on it, not an empty one."""
    headers = {
        "content-type": "application/json",
        "x-tuneloop-key": KEY,
        "anthropic-version": "2023-06-01",
        "x-claude-code-session-id": SESSION,
    }
    if agent_id is not None:
        headers["x-claude-code-agent-id"] = agent_id
    request = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/v1/messages", data=json.dumps(payload).encode(), headers=headers
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def get_route(session_id, agent_id=None):
    query = f"session_id={session_id}"
    if agent_id is not None:
        query += f"&agent_id={agent_id}"
    request = urllib.request.Request(f"http://127.0.0.1:{PORT}/v1/route?{query}", headers={"x-tuneloop-key": KEY})
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, None


def run_script(stdin_obj, env_extra, cache_dir):
    """`subagent-statusline.sh` exactly as Claude Code runs it: the whole
    refresh-tick payload on stdin, zero or more `{"id", "content"}` lines out.
    """
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", ""),
        "TUNELOOP_STATUSLINE_CACHE_DIR": cache_dir,
    }
    env.update(env_extra)
    done = subprocess.run([SCRIPT], input=json.dumps(stdin_obj).encode(), env=env, capture_output=True, timeout=30)
    lines = [line for line in done.stdout.decode().splitlines() if line.strip()]
    parsed = []
    for line in lines:
        try:
            parsed.append(json.loads(line))
        except ValueError:
            parsed.append({"_unparseable": line})
    return done.returncode, parsed


def task_payload(task_id, model, label="Explore the widget module", status="running"):
    return {
        "session_id": SESSION,
        "columns": 200,
        "tasks": [
            {
                "id": task_id,
                "type": "local_agent",
                "status": status,
                "model": model,
                "label": label,
                "description": label,
            }
        ],
    }


def subagent_statusline(task_id, env_extra, cache_dir, model="tuneloop-auto"):
    """One tick, then a second after the detached refresh has landed -- the
    same two-tick shape `statusline-check.py`'s `statusline()` uses, and for
    the same reason: the first tick can only ever show the placeholder."""
    stdin_obj = task_payload(task_id, model)
    code, first = run_script(stdin_obj, env_extra, cache_dir)
    if code != 0:
        return code, first
    time.sleep(2.5)
    return run_script(stdin_obj, env_extra, cache_dir)


def main():
    if not os.path.exists(os.path.join(BIN, "tuneloop-gateway")):
        raise SystemExit("build first: cargo build --release")

    # Threaded: the mocks speak HTTP/1.1 keep-alive, and a single-threaded server
    # serves one connection until the client closes it. A request the gateway
    # sends on a second pooled connection would wait behind an idle first one.
    mock = ThreadingHTTPServer(("127.0.0.1", 0), MockAnthropic)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    brain = ThreadingHTTPServer(("127.0.0.1", 0), MockBedrockClassifier)
    classifier_port = brain.server_address[1]
    threading.Thread(target=brain.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-subagent-sl-")
    cache_dir = tempfile.mkdtemp(prefix="tlr-subagent-sl-cache-")
    config = CONFIG.format(upstream=upstream_port, classifier=classifier_port)

    env = dict(os.environ)
    env.update(
        {
            "ROUTER_BIND": f"127.0.0.1:{PORT}",
            "ROUTER_SPOOL_DIR": spool,
            "MOCK_ANTHROPIC_KEY": "sk-mock-upstream-key",
            "MOCK_BEDROCK_KEY": "sk-mock-bedrock-key",
            "RUST_LOG": "warn",
        }
    )
    env.pop("REDIS_URL", None)

    base_url = f"http://127.0.0.1:{PORT}"
    org = gateway.org_id("subagentstatuslinecheck")
    key, env = gateway.provision(config, org, env)
    global KEY
    KEY = key

    proc = gateway.start(env, PORT)
    failures = []
    try:
        # --- the round trip, both halves of one session -----------------------
        # The main thread, unmarked -- lands on the default, haiku.
        post(routed_turn("look around the auth module"))
        # The subagent, marked -- escalates to opus. Same `session_id`, different
        # `agent_id`, so if the key folded to `session_id` alone this would
        # overwrite the main thread's pin instead of writing a second one.
        post(routed_turn(PLAN_MARKER + ": plan the migration"), agent_id=AGENT_ID)
        time.sleep(2.0)  # the capture task writes after the response, not before

        served = list(RECEIVED)
        failures += [not check("both turns reached an upstream", len(served) == 2, f"{served}")]

        main_served, sub_served = served[0], served[1]
        failures += [
            not check(
                "the main thread and the subagent served different models",
                main_served != sub_served,
                f"main {main_served} vs subagent {sub_served}",
            )
        ]

        status, main_pin = get_route(SESSION)
        failures += [
            not check(
                "no agent_id reads the main thread's own pin",
                status == 200 and (main_pin or {}).get("model") == main_served,
                f"{status} {main_pin}",
            )
        ]

        status, sub_pin = get_route(SESSION, agent_id=AGENT_ID)
        failures += [
            not check(
                "agent_id reads the subagent's own pin, not the main thread's",
                status == 200
                and (sub_pin or {}).get("model") == sub_served
                and (sub_pin or {}).get("model") != main_served,
                f"{status} {sub_pin}",
            )
        ]
        failures += [
            not check(
                "the subagent's rank reflects its own escalation",
                ((sub_pin or {}).get("rank") or {}).get("position") == 2,
                "{}".format((sub_pin or {}).get("rank")),
            )
        ]

        # The id half of the key, isolated: an agent_id that was never routed
        # under this session is a miss, even though the session itself has a
        # pin. If the key folded to `session_id` alone, this would come back
        # `pinned` with the main thread's answer instead.
        status, unrouted = get_route(SESSION, agent_id="never-routed-agent-id")
        failures += [
            not check(
                "an unrouted agent_id under a pinned session is still a miss",
                status == 200 and unrouted.get("state") == "no_decision",
                f"{status} {unrouted}",
            )
        ]

        # --- the script, against this live gateway ----------------------------
        documented = {"ANTHROPIC_BASE_URL": base_url, "ANTHROPIC_CUSTOM_HEADERS": "x-tuneloop-key: " + KEY}

        code, rows = subagent_statusline(AGENT_ID, documented, cache_dir)
        row = next((r for r in rows if r.get("id") == AGENT_ID), None)
        content = (row or {}).get("content", "")
        failures += [
            not check(
                "the script overrides the subagent's own row", code == 0 and row is not None, f"exit {code} -> {rows}"
            )
        ]
        failures += [not check("and names the model that actually served it", sub_served in content, f"{content!r}")]
        failures += [
            not check(
                "and carries the rank and task type, same as the main line",
                "3/3" in content and "coding:plan/" + COMPLEXITY in content,
                f"{content!r}",
            )
        ]
        failures += [
            not check(
                "and leads with the task's own label", content.startswith("Explore the widget module ·"), f"{content!r}"
            )
        ]

        # A task on a named model has nothing to disambiguate -- no override
        # line at all, so Claude Code's own rendering of that row stands.
        code, rows = subagent_statusline(
            "named-model-task-id", documented, tempfile.mkdtemp(prefix="tlr-sasl-named-"), model="bedrock-claude-opus-5"
        )
        failures += [
            not check("a named-model task gets no override, ever", code == 0 and rows == [], f"exit {code} -> {rows}")
        ]

        # A task on `tuneloop-auto` for a lineage this gateway has never seen
        # still renders the mark rather than nothing, on the very first tick.
        code, rows = run_script(
            task_payload("brand-new-task-id", "tuneloop-auto"), documented, tempfile.mkdtemp(prefix="tlr-sasl-first-")
        )
        row = next((r for r in rows if r.get("id") == "brand-new-task-id"), None)
        failures += [
            not check(
                "an unresolved task still gets a placeholder, not silence",
                code == 0 and row is not None and row.get("content", "").endswith("auto"),
                f"exit {code} -> {rows}",
            )
        ]

    finally:
        proc.terminate()
        proc.wait(timeout=5)
        mock.shutdown()
        brain.shutdown()
        shutil.rmtree(spool, ignore_errors=True)
        shutil.rmtree(cache_dir, ignore_errors=True)

    total = len(failures)
    bad = sum(failures)
    print(f"\n{total - bad}/{total} checks passed")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
