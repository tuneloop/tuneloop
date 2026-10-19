#!/usr/bin/env python3
"""Effort-aware routing (docs/effort-routing.md), checked against a mock upstream that records which reasoning rung actually arrived.

The rung a request is served at is not visible from the client's side: a
gateway that ignored a tier's floor, or re-decided a continuation's rung, would
answer exactly the same. So the mock records the effort each request carried
**as the upstream saw it** -- `output_config.effort`, or the legacy `thinking`
block -- and every assertion is against that, beside the row's
`route_effort_requested` / `route_effort_applied`, the response's
`x-tuneloop-route-effort`, and `GET /v1/route`'s `effort`.

The ladder makes each move observable rather than coincidental:

  t1  claude-haiku-capped, floor `medium`, declares [low, medium, high]
  t3  claude-opus-5, no floor, declares nothing

No classifier and no rules, so a decision with nothing to hold lands on t1 and
one with an incumbent holds it. The session walks the design's worked example:

  ask medium            -> t1 at medium
  continuation          -> t1 at medium, from the pin
  /effort high          -> t1 at high, in place (the pin is rewritten)
  /effort xhigh         -> the ask rose past t1's ceiling: t3, at xhigh

and three cases beside it:

  a session opening at xhigh   -> t1 clamped to high, requested != applied
  a request asking nothing     -> the floor, written in
  a Codex body                 -> the floor in Codex's spelling, translated

Usage:  scripts/effort-check.py     (run cargo build --release first)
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

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gateway  # noqa: E402  -- the path has to be set first

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "target/release")
gateway.use(BIN)
PORT = 4341
MESSAGES = "/v1/messages"
RESPONSES = "/v1/responses"

# `(model, effort)` per upstream call, in order. `effort` is what the body
# asked for as the upstream read it: the `output_config.effort` label, or
# `budget:<n>` for a legacy thinking block, or None.
RECEIVED = []


def effort_of(body):
    label = (body.get("output_config") or {}).get("effort")
    if label is not None:
        return label
    thinking = body.get("thinking") or {}
    if thinking.get("type") == "enabled":
        return "budget:{}".format(thinking.get("budget_tokens"))
    return None


class MockAnthropic(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length", 0)))
        try:
            body = json.loads(raw)
        except ValueError:
            body = {}
        RECEIVED.append((body.get("model"), effort_of(body)))

        events = [
            {"type": "message_start", "message": {
                "id": "msg_effort", "model": "mock", "role": "assistant", "content": [],
                "usage": {"input_tokens": 10, "output_tokens": 0,
                          "cache_creation_input_tokens": 2048,
                          "cache_read_input_tokens": 0}}},
            {"type": "content_block_start", "index": 0,
             "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_delta", "index": 0,
             "delta": {"type": "text_delta", "text": "ok"}},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
             "usage": {"output_tokens": 2}},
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


CONFIG = """routing:
  model_id: tuneloop-auto
  default_tier: t1
  tiers:
    - id: t1
      options: [{{model: claude-haiku-capped, effort: medium}}]
    - id: t3
      options: [{{model: claude-opus-5}}]

providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{upstream}
    api_key_env: MOCK_ANTHROPIC_KEY
    models:
      # A ceiling, so `xhigh` is a rung t1 cannot serve. Priced as Haiku.
      - id: claude-haiku-capped
        upstream_id: claude-haiku-4-5
        reasoning_effort_levels: [low, medium, high]
      - claude-opus-5
"""

KEY = None


def check(label, ok, detail=""):
    print("[{}] {:<58} {}".format(" ok " if ok else "FAIL", label, detail))
    return ok


def post(payload, session, path=MESSAGES):
    """Send one request; return the response headers, lower-cased."""
    headers = {"content-type": "application/json",
               "x-api-key": KEY,
               "anthropic-version": "2023-06-01"}
    if session is not None:
        headers["x-claude-code-session-id"] = session
    request = urllib.request.Request(
        "http://127.0.0.1:{}{}".format(PORT, path),
        data=json.dumps(payload).encode(),
        headers=headers,
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        response.read()
        return {k.lower(): v for k, v in response.headers.items()}


def get_route(session):
    request = urllib.request.Request(
        "http://127.0.0.1:{}/v1/route?session_id={}".format(PORT, session),
        headers={"x-api-key": KEY})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.loads(response.read())


def ask(text, effort=None):
    body = {"model": "tuneloop-auto", "max_tokens": 16000, "stream": True,
            "messages": [{"role": "user", "content": [{"type": "text", "text": text}]}]}
    if effort is not None:
        body["output_config"] = {"effort": effort}
    return body


def continuation(effort=None):
    body = ask("go", effort)
    body["messages"] += [
        {"role": "assistant", "content": [
            {"type": "tool_use", "id": "t1", "name": "bash", "input": {}}]},
        {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]},
    ]
    return body


def codex(effort):
    return {"model": "tuneloop-auto", "stream": True, "max_output_tokens": 16000,
            "reasoning": {"effort": effort},
            "input": [{"type": "message", "role": "user",
                       "content": [{"type": "input_text", "text": "go"}]}]}


def main():
    mock = HTTPServer(("127.0.0.1", 0), MockAnthropic)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-effort-")
    env = dict(os.environ)
    env.update({
        "ROUTER_BIND": "127.0.0.1:{}".format(PORT),
        "ROUTER_SPOOL_DIR": spool,
        "MOCK_ANTHROPIC_KEY": "sk-mock-upstream-key",
        "RUST_LOG": "warn",
    })
    env.pop("REDIS_URL", None)

    org = gateway.org_id("effortcheck")
    key, env = gateway.provision(CONFIG.format(upstream=upstream_port), org, env)
    global KEY
    KEY = key

    proc = gateway.start(env, PORT)
    failures = []
    try:
        # Each step: (label, payload, session, path). The sleep is the capture
        # task: the pin is written after the response drains, and the next
        # step of a lineage has to find it.
        steps = [
            ("ask medium", ask("look around", "medium"), "sess-example", MESSAGES),
            ("continuation", continuation("medium"), "sess-example", MESSAGES),
            ("/effort high", ask("now dig in", "high"), "sess-example", MESSAGES),
            ("/effort xhigh", ask("all the way", "xhigh"), "sess-example", MESSAGES),
            ("opens at xhigh", ask("go hard", "xhigh"), "sess-opening", MESSAGES),
            ("asks nothing", ask("anything"), "sess-silent", MESSAGES),
            ("codex asks low", codex("low"), None, RESPONSES),
        ]
        headers = {}
        routes = {}
        for label, payload, session, path in steps:
            headers[label] = post(payload, session, path)
            time.sleep(0.5)
            if session is not None:
                routes[label] = get_route(session)

        out = subprocess.run(
            [os.path.join(BIN, "router"), "--spool", spool, "tail", "-n", "40", "--json"],
            capture_output=True, text=True, check=True)
        rows = sorted(
            (json.loads(line) for line in out.stdout.splitlines() if line.strip()),
            key=lambda r: r["received_at_ms"])
        if len(rows) != len(steps) or len(RECEIVED) != len(steps):
            raise SystemExit("expected {} rows and calls, got {} and {}".format(
                len(steps), len(rows), len(RECEIVED)))
        labels = [label for label, _, _, _ in steps]
        row = dict(zip(labels, rows))
        sent = dict(zip(labels, RECEIVED))

        print("\n── what the upstream received ─────────────────────")
        for label in labels:
            print("     {:<16} -> {}".format(label, sent[label]))
        print()

        def served(label, model, effort, requested, applied, reason=None):
            got = sent[label]
            r = row[label]
            ok = (got == (model, effort)
                  and r.get("route_effort_requested") == requested
                  and r.get("route_effort_applied") == applied
                  and headers[label].get("x-tuneloop-route-effort") == applied
                  and (reason is None or r.get("route_reason") == reason))
            return ok, "{} / {} -> {} [{}]".format(
                got, r.get("route_effort_requested"), r.get("route_effort_applied"),
                r.get("route_reason"))

        # --- the worked example ----------------------------------------------
        failures += [not check(
            "ask medium: t1, at medium",
            *served("ask medium", "claude-haiku-4-5", "medium", "medium", "medium"))]
        failures += [not check(
            "continuation: the pinned rung, on the pinned model",
            *served("continuation", "claude-haiku-4-5", "medium", "medium", "medium",
                    "inherited"))]
        failures += [not check(
            "/effort high: the same model, at high",
            *served("/effort high", "claude-haiku-4-5", "high", "high", "high"))]
        pinned = routes["/effort high"].get("effort")
        failures += [not check(
            "and the pin is rewritten in place",
            pinned == {"requested": "high", "applied": "high"}
            and routes["/effort high"].get("model") == "claude-haiku-capped",
            "{} on {}".format(pinned, routes["/effort high"].get("model")))]

        # The ask rose above the last decision's recorded `high`, and t1 tops
        # out there, so the lineage moves up to the first tier that serves it.
        failures += [not check(
            "/effort xhigh past the ceiling: up a tier, at xhigh",
            *served("/effort xhigh", "claude-opus-5", "xhigh", "xhigh", "xhigh",
                    "ask_escalated"))]
        failures += [not check(
            "and the escalation says what it moved off",
            row["/effort xhigh"].get("predicted_model") == "claude-haiku-capped"
            and routes["/effort xhigh"].get("tier", {}).get("id") == "t3",
            "{} / {}".format(row["/effort xhigh"].get("predicted_model"),
                             routes["/effort xhigh"].get("tier")))]

        # --- beside it -------------------------------------------------------
        # A first turn has no level to have risen from: a session *opening* at
        # xhigh is a session default, so it clamps in place and the row says
        # so with the pair.
        failures += [not check(
            "a session opening at xhigh clamps in place",
            *served("opens at xhigh", "claude-haiku-4-5", "high", "xhigh", "high"))]
        failures += [not check(
            "a request asking nothing is served at the floor",
            *served("asks nothing", "claude-haiku-4-5", "medium", None, "medium"))]
        # Codex's own spelling on the way in, Anthropic's on the way out: the
        # floor is written as `reasoning.effort` and translation carries it.
        failures += [not check(
            "a Codex ask below the floor is raised to it",
            *served("codex asks low", "claude-haiku-4-5", "medium", "low", "medium"))]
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
