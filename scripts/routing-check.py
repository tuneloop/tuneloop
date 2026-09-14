#!/usr/bin/env python3
"""§5's branch table, checked against a mock upstream that records what it was asked for.

R3's claim is that turn kinds route differently: a continuation and a
suggestion call serve on whatever the turn was already decided onto, while a
developer ask and an own-lineage harness call take a decision of their own.
The failure it guards against is a *silent cost increase* -- routing a
`NextPromptSuggestion` to a cheap tier forks a second copy of the conversation
and pays to rebuild a median 57k-token prefix, once per user turn, which
surfaces as "auto is more expensive than Opus" and is very hard to attribute.

**The branch table is only observable where the pin differs from the default
tier**, and on the shipped config it never does: `default_tier` is t3, so every
decision is Opus and every pin names Opus. A check run that way cannot fail.
So this one creates the difference deliberately, by the same route a developer
would: the session opens on an explicitly named model, which pins it, and then
switches to `tuneloop-auto`. Everything after that is a real disagreement --
inherit serves `claude-sonnet-5`, decide serves `claude-opus-5` -- and the mock
reports which one arrived.

Two kinds of evidence, and they are not the same strength:

  which model reached the upstream   ground truth, recorded by the mock
  `cache_warmth` on the row          our own prefix table's answer, and the
                                     mechanism the cost claim rests on: the
                                     scope is (tenant, provider, upstream
                                     model), so a suggestion routed elsewhere
                                     reads cold by construction

Token counts are NOT evidence here -- the mock reports whatever it is told to,
so `cache_read_tokens` on these rows is fabricated. The design document's exit
criterion asks for that comparison *in a real session*; §11 records the query.

Usage:  scripts/routing-check.py     (run cargo build --release first)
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
PORT = 4337
SESSION = "sess-r3-branch-table"
MESSAGES = "/v1/messages"
COUNT = "/v1/messages/count_tokens"

# One shared, cache-marked system prefix across every request below, so that
# requests served on the same model share a prefix digest and a scope. That is
# what makes the warmth assertion mean something: routing a suggestion call to
# another model changes the scope, and the entry stops being findable.
SYSTEM = [
    {"type": "text", "text": "billing"},
    {"type": "text", "text": "You are Claude Code. " + "guidance. " * 400,
     "cache_control": {"type": "ephemeral"}},
]

# Prior conversation, and the reason it is built this way rather than as one
# long string: the parse §4 argues about is over the **whole** body, and a
# 150KB body made of one giant string is the cheapest 150KB serde_json will
# ever see. What makes a real Claude Code request expensive is structure --
# thousands of small objects, each with keys to match and allocate. Measuring
# against a single string would report a parse cost that no real request has
# and call the routed path free.
#
# ~1,200 blocks over ~150KB, which is the shape of a mid-session body.
HISTORY = []
for _i in range(300):
    HISTORY.append({"role": "user", "content": [
        {"type": "text", "text": "step {} of the migration, please continue".format(_i)}]})
    HISTORY.append({"role": "assistant", "content": [
        {"type": "text", "text": "looking at the schema for step {}".format(_i)},
        {"type": "tool_use", "id": "h{}".format(_i), "name": "bash",
         "input": {"command": "rg -n 'migration' crates/core/src/store.rs"}}]})
    HISTORY.append({"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": "h{}".format(_i),
         "content": "crates/core/src/store.rs:236: migration applied"}]})

RECEIVED = []


class MockAnthropic(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        raw = self.rfile.read(length)
        try:
            RECEIVED.append((self.path, json.loads(raw).get("model")))
        except ValueError:
            RECEIVED.append((self.path, None))

        if self.path.endswith("/count_tokens"):
            payload = json.dumps({"input_tokens": 41928}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        # A fixed usage report. The number is arbitrary; what matters is that
        # every response reports *something*, so each (scope, prefix) pair the
        # gateway sees gets an entry it can later probe.
        events = [
            {"type": "message_start", "message": {
                "id": "msg_r3", "model": "mock", "role": "assistant", "content": [],
                "usage": {"input_tokens": 10, "output_tokens": 0,
                          "cache_creation_input_tokens": 41928,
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


def check(label, ok, detail=""):
    print("[{}] {:<52} {}".format(" ok " if ok else "FAIL", label, detail))
    return ok


def post(payload, path="/v1/messages"):
    request = urllib.request.Request(
        "http://127.0.0.1:{}{}".format(PORT, path),
        data=json.dumps(payload).encode(),
        headers={"content-type": "application/json",
                 "x-api-key": "tl_sk_routingcheck",
                 "anthropic-version": "2023-06-01",
                 "x-claude-code-session-id": SESSION},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def turn(model, messages, stream=True):
    body = {"model": model, "max_tokens": 16, "system": SYSTEM,
            "messages": HISTORY + messages}
    if stream:
        body["stream"] = True
    return body


def ask(text):
    return [{"role": "user", "content": [{"type": "text", "text": text}]}]


def tool_result():
    return [
        {"role": "user", "content": [{"type": "text", "text": "go"}]},
        {"role": "assistant", "content": [
            {"type": "tool_use", "id": "t1", "name": "bash", "input": {}}]},
        {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]},
    ]


CONFIG = """routing:
  model_id: tuneloop-auto
  default_tier: t3
  tiers:
    - id: t1
      options: [{{model: claude-haiku-4-5}}]
    - id: t2
      options: [{{model: claude-sonnet-5}}]
    - id: t3
      options: [{{model: claude-opus-5}}]

providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{}
    api_key_env: MOCK_ANTHROPIC_KEY
    default: true
    models:
      - claude-haiku-4-5
      - claude-sonnet-5
      - claude-opus-5
"""


def main():
    mock = HTTPServer(("127.0.0.1", 0), MockAnthropic)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-routing-")
    config = os.path.join(spool, "config.yaml")
    with open(config, "w") as f:
        f.write(CONFIG.format(upstream_port))

    env = dict(os.environ)
    env.update({
        "ROUTER_BIND": "127.0.0.1:{}".format(PORT),
        "ROUTER_CONFIG": config,
        "ROUTER_SPOOL_DIR": spool,
        "ROUTER_API_KEYS": "tl_sk_routingcheck",
        "MOCK_ANTHROPIC_KEY": "sk-mock-upstream-key",
        "RUST_LOG": "warn",
    })
    env.pop("DATABASE_URL", None)
    env.pop("REDIS_URL", None)

    proc = subprocess.Popen([os.path.join(BIN, "tuneloop-gateway")],
                            cwd=ROOT, env=env, stdout=subprocess.DEVNULL,
                            stderr=subprocess.PIPE)
    failures = []
    try:
        for _ in range(200):
            try:
                urllib.request.urlopen(
                    "http://127.0.0.1:{}/healthz".format(PORT), timeout=1)
                break
            except Exception:
                if proc.poll() is not None:
                    raise SystemExit("gateway exited:\n" + proc.stderr.read().decode())
                time.sleep(0.1)

        # The session opens on an explicitly named model, which is what leaves a
        # pin naming something other than the default tier. Everything after
        # this is `tuneloop-auto`, so every later row is the router's answer.
        #
        # The sleep after each is the capture task: the pin is written there,
        # after a dispatch that succeeded (§8), so the next request has to
        # arrive after the drain. Within a real lineage that is free -- an
        # agent's next call waits for the previous answer -- but a script can
        # outrun it.
        # Order is load-bearing, and only one arrangement tests anything. The
        # `fresh ask` re-pins the lineage to the default tier -- that is the
        # point of it -- so everything meant to inherit `claude-sonnet-5` has to
        # run before it. Neither the suggestion, the monitor nor `count_tokens`
        # pins, so they can sit between the two asks without disturbing either.
        steps = [
            ("named opening", turn("claude-sonnet-5", ask("plan the migration")), MESSAGES),
            ("continuation", turn("tuneloop-auto", tool_result()), MESSAGES),
            ("suggestion", turn("tuneloop-auto", ask(
                "[SUGGESTION MODE: Suggest what the user might naturally type next.]")), MESSAGES),
            ("count_tokens", turn("tuneloop-auto", tool_result(), stream=False), COUNT),
            ("security monitor", {
                "model": "tuneloop-auto", "max_tokens": 8192, "stream": True,
                "system": [{"type": "text", "text":
                            "You are a security monitor for autonomous AI coding agents.\n"}],
                "messages": [{"role": "user", "content": "<transcript></transcript>"}]}, MESSAGES),
            ("fresh ask", turn("tuneloop-auto", ask("now ship it")), MESSAGES),
            # A second named request, and the only one the latency assertion
            # below uses. The opening is this process's first request and pays
            # for whatever is lazily initialised on the way through, so
            # comparing it against `auto` rows that ran later would charge the
            # verbatim path for a cold start and call it the cost of routing.
            ("named again", turn("claude-sonnet-5", tool_result()), MESSAGES),
        ]
        for _, payload, path in steps:
            post(payload, path=path)
            time.sleep(0.5)

        out = subprocess.run(
            [os.path.join(BIN, "router"), "--spool", spool, "tail", "-n", "20", "--json"],
            capture_output=True, text=True, check=True)
        rows = sorted(
            (json.loads(line) for line in out.stdout.splitlines() if line.strip()),
            key=lambda r: r["received_at_ms"])
        if len(rows) != len(steps):
            raise SystemExit("expected {} captured rows, got {}".format(len(steps), len(rows)))

        labels = [label for label, _, _ in steps]
        row = dict(zip(labels, rows))
        # What the upstream was actually asked for. This is the ground truth: a
        # gateway that "supported" the routed id by forwarding the string would
        # look identical from the client's side, since the mock answers
        # anything. Only the name that arrived here tells the two apart.
        served = dict(zip(labels, (model for _, model in RECEIVED)))

        print("\n── the session, as the upstream saw it ────────────")
        for label in labels:
            print("     {:<20} -> {}".format(label, served[label]))

        print("\n── what inherits ─────────────────────────────────")
        failures += [not check(
            "a continuation serves on the turn's own model",
            served["continuation"] == "claude-sonnet-5"
            and row["continuation"].get("route_reason") == "inherited",
            "{} / {}".format(served["continuation"], row["continuation"].get("route_reason")))]
        failures += [not check(
            "and on the tier that model belongs to, not the default",
            row["continuation"].get("route_tier") == "t2", str(row["continuation"].get("route_tier")))]

        # R3's exit criterion. Both reference gateways send this to the cheapest
        # tier unconditionally, which on this traffic is a cost *increase*.
        failures += [not check(
            "a suggestion call rides the developer's model",
            served["suggestion"] == "claude-sonnet-5"
            and row["suggestion"].get("route_reason") == "inherited",
            "{} / {}".format(served["suggestion"], row["suggestion"].get("route_reason")))]
        failures += [not check(
            "it was recognised as a suggestion, not guessed at",
            row["suggestion"].get("harness_prompt_kind") == "next_prompt_suggestion",
            str(row["suggestion"].get("harness_prompt_kind")))]
        # The mechanism the cost claim rests on, rather than a token count the
        # mock invented: the prefix table is keyed by (tenant, provider,
        # upstream model), so a suggestion routed anywhere else could not find
        # this entry at all.
        failures += [not check(
            "and so it finds the main thread's prefix",
            row["suggestion"].get("cache_warmth") == "warm",
            str(row["suggestion"].get("cache_warmth")))]

        failures += [not check(
            "count_tokens inherits and never decides",
            served["count_tokens"] == "claude-sonnet-5"
            and row["count_tokens"].get("route_reason") == "inherited",
            "{} / {}".format(served["count_tokens"], row["count_tokens"].get("route_reason")))]

        print("\n── what decides ──────────────────────────────────")
        failures += [not check(
            "a developer's ask takes a decision of its own",
            served["fresh ask"] == "claude-opus-5"
            and row["fresh ask"].get("route_reason") == "default_tier",
            "{} / {}".format(served["fresh ask"], row["fresh ask"].get("route_reason")))]
        # The other half of the harness split. It reads a 125KB system prompt of
        # its own, identical every time, so one cache build on a cheap tier pays
        # for hundreds of calls -- and it must not ride the developer's model.
        failures += [not check(
            "an own-lineage harness call does not ride the developer's",
            served["security monitor"] == "claude-opus-5"
            and row["security monitor"].get("route_reason") == "default_tier",
            "{} / {}".format(served["security monitor"], row["security monitor"].get("route_reason")))]
        failures += [not check(
            "it was recognised as the security monitor",
            row["security monitor"].get("harness_prompt_kind") == "security_monitor",
            str(row["security monitor"].get("harness_prompt_kind")))]

        print("\n── the pin says what the request path found ──────")
        # Not what the capture task finds later, asking about the same instant
        # from the other side of a queue -- that read can see a write the
        # request missed, and would report a decision as found that nothing was
        # served on.
        failures += [not check(
            "an inheriting row records the decision it used",
            row["continuation"].get("pin_hit") is True and row["continuation"].get("pin_model") == "claude-sonnet-5",
            "{} / {}".format(row["continuation"].get("pin_hit"), row["continuation"].get("pin_model")))]
        failures += [not check(
            "the named opening records no routing decision",
            row["named opening"].get("route_reason") is None and row["named opening"].get("route_model") is None,
            str(row["named opening"].get("route_reason")))]
        failures += [not check(
            "model_requested still says what the client sent",
            row["continuation"].get("model_requested") == "tuneloop-auto",
            str(row["continuation"].get("model_requested")))]

        print("\n── what the parse costs, on a 143KB body ─────────")
        # §4 accepts that telling a seam from a continuation puts a parse on
        # 100% of `auto` traffic rather than the ~3.5% that carries a decision,
        # and asks for the number rather than the argument. R2 could not report
        # it: nothing there told turn kinds apart, so no `auto` request parsed a
        # body at all.
        #
        # The named figure is the one the launch post publishes, and it is
        # untouched -- which is the whole point of putting the split on "does
        # anything read this during the request" rather than on the model name.
        # The routed figure is real work and shows up as such.
        #
        # One thing it understates: the pin read here is in-process, because
        # this check runs without REDIS_URL. On the cluster that is a network
        # round trip, so add it before quoting these numbers as the cost of
        # routing.
        named_ms = row["named again"].get("dispatch_ms")
        auto_ms = [row[label].get("dispatch_ms")
                   for label in ("continuation", "suggestion", "fresh ask")]
        print("     cold start {}ms   named {}ms   auto {}".format(
            row["named opening"].get("dispatch_ms"), named_ms,
            ", ".join("{}ms".format(ms) for ms in auto_ms)))
        failures += [not check(
            "the verbatim relay is still under a millisecond",
            named_ms is not None and named_ms < 1, "{}ms".format(named_ms))]
        # Deliberately an order-of-magnitude bound rather than a tight one. What
        # it is there to catch is a *blocking call* appearing on the routed
        # path -- the failure mode that would not crash and would not look
        # wrong, only cost every developer a visible pause at the moment they
        # are watching for a first token. The parse itself is reported above
        # and is single-digit milliseconds; §4's tail scanner is the answer if
        # that ever stops being true, and this is the number that would say so.
        failures += [not check(
            "the routed path added no blocking call",
            all(ms is not None and ms < 50 for ms in auto_ms),
            "{}".format(auto_ms))]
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
