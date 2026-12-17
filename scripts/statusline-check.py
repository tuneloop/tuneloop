#!/usr/bin/env python3
"""`GET /v1/route`, the response headers, and `deploy/statusline.sh`, end to end.

The statusline's whole job is to name what auto-routing actually chose. That
makes it a read path over state written somewhere else -- the capture task
writes the pin, after a dispatch that succeeded -- and the failure mode most
likely to ship silently is a **key drift**: the endpoint computing a lineage key
or a tenant constant that differs from the one the request path wrote under.
Nothing about that is visible in a unit test that writes and reads through the
same helper, and nothing about it is visible in a `curl` that only ever sees
`no_decision`, because a handler hardcoded to return `no_decision` satisfies it.

So the load-bearing assertion here is a **round trip through two processes**:

  1. a routed request goes through the gateway to a mock upstream, which
     records which model actually arrived  -- ground truth, not our own report
  2. the endpoint is asked what that session is pinned to
  3. the two are compared

Step 1 is what makes this able to fail. `model` is asserted against the model
the mock received, never against a string written here, so a gateway that
pinned the wrong thing and an endpoint that read the wrong key both surface as
the same mismatch rather than as a passing check.

Three more things are checked because each has its own way of being wrong:

  the auth extractor     the endpoint reads state the proxy path never
                         exposes, so an unauthenticated 200 is a different
                         class of bug from a wrong line
  the response headers   S3's `x-tuneloop-route-model` comes off the request
                         path and the endpoint's `model` comes off the capture
                         task. They are two halves of §4's split, so agreement
                         between them is a real check rather than a tautology
  the script itself      run against this live gateway with the exact
                         environment CONNECT.md tells a developer to export.
                         A shell deliverable that has only ever been `bash -n`
                         checked has not been run: `bash -n` parses the
                         credential branch without executing it

Usage:  scripts/statusline-check.py     (run cargo build --release first --
        `cargo test` does not refresh the binary this execs, and a stale one
        reads as a real regression)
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
import gateway  # noqa: E402  -- the path has to be set first

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "target/release")
gateway.use(BIN)
SCRIPT = os.path.join(ROOT, "deploy/statusline.sh")
PORT = 4339
# Set once the gateway has been provisioned: the key is minted against an
# organization at the start of the run, so it is no longer a constant anybody
# can write down.
KEY = None
SESSION = "sess-statusline-check"

# The ask carries the marker the mock classifier keys off, so the label this
# session gets is `coding:plan` -- which the rules below send to opus. Choosing a
# model that is neither the cheapest nor the default is deliberate: it is the
# only arrangement where a wrong rank and a right one look different.
PLAN_MARKER = "PLANNING-PHASE"

# The other half of the classifier's answer, fixed rather than keyed off the
# ask: no rule here matches on complexity, so this exists to make the response
# well-formed and to give the column something to assert on.
COMPLEXITY = "substantial"

SYSTEM = [
    {"type": "text", "text": "You are Claude Code. " + "guidance. " * 200, "cache_control": {"type": "ephemeral"}},
]

RECEIVED = []
PROXY_HEADERS = []


class MockBedrockClassifier(BaseHTTPRequestHandler):
    """One forced tool call, labelling anything with the marker as a plan."""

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
                        # Both fields: the tool schema marks them required and sets
                        # `additionalProperties: false`, so a mock answering with
                        # `task_type` alone is a `parse` failure and every routed
                        # assertion below falls through to the default.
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
                    "id": "msg_sl",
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


CONFIG = """classifier:
  model: bedrock-claude-haiku-4-5
  timeout_ms: 5000

routing:
  model_id: tuneloop-auto
  default: [claude-haiku-4-5]
  horizon_calls: 3
  output_tokens_per_call: 350
  rules:
    # A plan ask escalates to the dearest model. The default is haiku, so a
    # decision that landed there instead would be visibly different -- which is
    # the whole reason the default is the cheap model here and not the safe one.
    - match: {{task_type: [coding:plan]}}
      models: [claude-opus-5]
    # Never fires: the mock classifier answers only plan and explore. It lists
    # sonnet, so the configuration names three prices and opus is the third of
    # three -- a position a wrong rank cannot land on by accident.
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


def post(payload):
    request = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/v1/messages",
        data=json.dumps(payload).encode(),
        headers={
            "content-type": "application/json",
            "x-tuneloop-key": KEY,
            "anthropic-version": "2023-06-01",
            "x-claude-code-session-id": SESSION,
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        headers = dict(response.headers)
        body = response.read()
    PROXY_HEADERS.append({k.lower(): v for k, v in headers.items()})
    return body


def get_route(session_id, headers=None):
    """The endpoint, returning (status, parsed body).

    `headers=None` sends the gateway key; an explicit dict is sent verbatim,
    **including an empty one**. The difference matters: `{}` is falsy, so a
    helper that treated it as "nothing given" would quietly send the key on the
    one call whose whole purpose is to arrive without it, and the auth check
    would pass against an endpoint that had no auth at all.
    """
    sent = {"x-tuneloop-key": KEY} if headers is None else dict(headers)
    request = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/v1/route?session_id={session_id}",
        headers=sent,
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, None


def run_script(stdin, env_extra, cache_dir):
    """`deploy/statusline.sh` exactly as Claude Code runs it: JSON on stdin."""
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", ""),
        "TUNELOOP_STATUSLINE_CACHE_DIR": cache_dir,
    }
    env.update(env_extra)
    done = subprocess.run([SCRIPT], input=json.dumps(stdin).encode(), env=env, capture_output=True, timeout=30)
    return done.returncode, done.stdout.decode().strip()


def statusline(env_extra, cache_dir, session_id=SESSION, model_id="tuneloop-auto"):
    """One tick, then a second after the detached refresh has landed.

    Which is how the script actually behaves: the foreground serves the cache
    and forks the refresh, so the first tick of a session shows the mark and
    the one after it shows the answer. Asserting on the first would be testing
    a different program.
    """
    stdin = {
        "session_id": session_id,
        "model": {"id": model_id, "display_name": model_id},
        "cost": {"total_cost_usd": 12.34},
    }
    code, first = run_script(stdin, env_extra, cache_dir)
    if code != 0:
        return code, first
    time.sleep(2.5)
    return run_script(stdin, env_extra, cache_dir)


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

    spool = tempfile.mkdtemp(prefix="tlr-statusline-")
    cache_dir = tempfile.mkdtemp(prefix="tlr-statusline-cache-")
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
    org = gateway.org_id("statuslinecheck")
    key, env = gateway.provision(config, org, env)
    global KEY
    KEY = key

    proc = gateway.start(env, PORT)
    failures = []
    try:
        # --- before anything is routed ---------------------------------------
        # Asked first, so that "no decision held" is observed on a lineage that
        # genuinely has none rather than inferred from an unknown session id.
        status, body = get_route(SESSION)
        failures += [
            not check(
                "an unrouted session holds no decision",
                status == 200 and body.get("state") == "no_decision",
                f"{status} {body}",
            )
        ]
        failures += [
            not check(
                "a miss names no model rather than a stale one",
                body is not None
                and body.get("model") is None
                and body.get("rank") is None
                and body.get("tier") is None,
                f"{body}",
            )
        ]

        # --- the round trip --------------------------------------------------
        post(routed_turn(PLAN_MARKER + ": plan the migration"))
        # The pin is written by the capture task, after a dispatch that
        # succeeded, so the read has to arrive after the drain.
        time.sleep(2.0)

        served = RECEIVED[-1] if RECEIVED else None
        status, pinned = get_route(SESSION)
        failures += [not check("the routed request reached an upstream", served is not None, f"{served}")]
        failures += [
            not check(
                "a routed session is pinned",
                status == 200 and pinned is not None and pinned.get("state") == "pinned",
                f"{status} {pinned}",
            )
        ]

        endpoint_model = (pinned or {}).get("model")
        # THE assertion. Compared against what the mock received, never against
        # a string written in this file: a lineage-key or tenant-constant drift
        # shows up here and nowhere else.
        failures += [
            not check(
                "the endpoint names the model that actually served",
                endpoint_model is not None and endpoint_model == served,
                f"endpoint {endpoint_model} vs upstream {served}",
            )
        ]
        failures += [
            not check(
                "the endpoint carries the task type, which is on no wire",
                (pinned or {}).get("task_type") == "coding:plan",
                "{}".format((pinned or {}).get("task_type")),
            )
        ]
        # The same argument for the second label: it rides the pin and appears
        # on no wire, so the endpoint is the only thing that can show it. Note
        # it survives a *round trip through the pin encoding* to get here,
        # which no unit test of the endpoint alone would exercise.
        failures += [
            not check(
                "and the complexity, which rode the pin to get here",
                (pinned or {}).get("predicted_complexity") == COMPLEXITY,
                "{}".format((pinned or {}).get("predicted_complexity")),
            )
        ]

        # docs/internal/tierless-routing.md: a position among the distinct rank prices
        # the configuration names, and `tier` kept null for older statuslines.
        rank = (pinned or {}).get("rank") or {}
        failures += [
            not check(
                "the rank is derived at read time, as a position among the prices",
                rank.get("position") == 2 and rank.get("of") == 3 and (pinned or {}).get("tier") is None,
                f"{rank} / tier {(pinned or {}).get('tier')}",
            )
        ]

        # --- S3, and the agreement between the two halves --------------------
        headers = PROXY_HEADERS[-1] if PROXY_HEADERS else {}
        failures += [
            not check(
                "the proxy response names what served, for clients with no statusline",
                headers.get("x-tuneloop-route-model") == served,
                "{}".format(headers.get("x-tuneloop-route-model")),
            )
        ]
        failures += [
            not check(
                "the header and the endpoint agree",
                headers.get("x-tuneloop-route-model") == endpoint_model
                and headers.get("x-tuneloop-task-type") == (pinned or {}).get("task_type"),
                "{} / {}".format(headers.get("x-tuneloop-route-model"), headers.get("x-tuneloop-task-type")),
            )
        ]

        # --- auth ------------------------------------------------------------
        status, _ = get_route(SESSION, headers={})
        failures += [not check("the endpoint refuses a caller with no credential", status == 401, f"{status}")]
        status, _ = get_route(SESSION, headers={"x-tuneloop-key": "tl_sk_wrong"})
        failures += [not check("the endpoint refuses a key it does not know", status == 401, f"{status}")]
        for name, value in [("x-tuneloop-key", KEY), ("x-api-key", KEY), ("authorization", "Bearer " + KEY)]:
            status, _ = get_route(SESSION, headers={name: value})
            failures += [not check("the endpoint accepts the key in " + name, status == 200, f"{status}")]

        # --- the script, with the environment CONNECT.md produces ------------
        documented = {"ANTHROPIC_BASE_URL": base_url, "ANTHROPIC_CUSTOM_HEADERS": "x-tuneloop-key: " + KEY}

        code, line = statusline(documented, cache_dir)
        failures += [
            not check(
                "the script renders the pinned line",
                code == 0 and served in line and "3/3" in line and "coding:plan" in line,
                f"exit {code} -> {line!r}",
            )
        ]
        failures += [
            not check(
                "and the complexity rides alongside the task type, not apart from it",
                "coding:plan/" + COMPLEXITY in line,
                f"{line!r}",
            )
        ]
        failures += [
            not check(
                "and quotes no dollar figure, though stdin offered one",
                "12.34" not in line and "$" not in line,
                f"{line!r}",
            )
        ]

        # CONNECT.md's two-header form, one header per line as Claude Code
        # reads the variable, which a key-parsing script gets wrong. The script
        # replays the whole string as headers instead. The comma-separated list
        # CONNECT.md used to show still works here too.
        for name, headers in [
            ("the two-header form works unchanged", "x-tuneloop-key: " + KEY + "\nx-tuneloop-repo: router"),
            ("a comma-separated list still works", "x-tuneloop-key: " + KEY + ", x-tuneloop-repo: router"),
        ]:
            two_header = dict(documented)
            two_header["ANTHROPIC_CUSTOM_HEADERS"] = headers
            code, line = statusline(two_header, tempfile.mkdtemp(prefix="tlr-sl-two-"))
            failures += [not check(name, code == 0 and served in line, f"exit {code} -> {line!r}")]

        # The `Authorization: Bearer` fallback, which is what
        # `.claude.env.example` sets.
        token_only = {"ANTHROPIC_BASE_URL": base_url, "ANTHROPIC_AUTH_TOKEN": KEY}
        code, line = statusline(token_only, tempfile.mkdtemp(prefix="tlr-sl-tok-"))
        failures += [
            not check("the auth-token fallback works", code == 0 and served in line, f"exit {code} -> {line!r}")
        ]

        # --- the ladder, forced ----------------------------------------------
        # Each rung is a shorter true statement, and none of them may blank the
        # line -- which means a zero exit AND non-empty stdout, since Claude
        # Code blanks on either.
        rungs = [
            ("no decision held", documented, "sess-never-routed", "no decision held"),
            # A closed port: curl fails, and the line says so rather than
            # showing the last model we happened to remember.
            (
                "gateway unreachable",
                {"ANTHROPIC_BASE_URL": "http://127.0.0.1:9", "ANTHROPIC_CUSTOM_HEADERS": "x-tuneloop-key: " + KEY},
                "sess-unreachable",
                "?",
            ),
            # Neither credential variable set. The previous implementation of
            # this script exited non-zero here, under `set -u`, and rendered
            # nothing at all.
            ("neither credential variable set", {"ANTHROPIC_BASE_URL": base_url}, "sess-nocreds", "auto"),
        ]
        for label, env_extra, session, expected in rungs:
            code, line = statusline(env_extra, tempfile.mkdtemp(prefix="tlr-sl-rung-"), session_id=session)
            failures += [
                not check("rung: " + label, code == 0 and line != "" and expected in line, f"exit {code} -> {line!r}")
            ]

        # A named model short-circuits before the network, so this must hold
        # with no credential and no base URL at all.
        code, line = statusline({}, tempfile.mkdtemp(prefix="tlr-sl-named-"), model_id="bedrock-claude-opus-5")
        failures += [
            not check(
                "a named model is displayed without asking the gateway",
                code == 0 and line == "bedrock-claude-opus-5",
                f"exit {code} -> {line!r}",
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
