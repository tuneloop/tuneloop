#!/usr/bin/env python3
"""The latency split, checked against upstreams that are slow on purpose.

`ttft_ms` and `duration_ms` are dominated by the provider, so they cannot say
what the gateway costs. `dispatch_ms` and `upstream_ttft_ms` split that, and the
product publishes the difference -- which makes a silently mis-wired mark
expensive: it would not fail, it would just report a flattering number.

A localhost mock answers in under a millisecond, so every timing reads zero and
a mark placed on the wrong line looks identical to a correct one. Both mocks
here therefore stall a known number of milliseconds, and every assertion is
about which bucket a stall landed in:

    dispatch_ms      ours: the parse, the pin read, and the classifier
    classifier_ms    the share of dispatch the blocking classifier took
    upstream_ttft_ms theirs: dispatch to the provider's first byte
    the two must sum to ttft_ms       -- the identity the published figure rests on

**R4 adds a second slow upstream: the classifier itself.** It blocks in front of
a developer's first token, so `classifier_ms` is the number the launch post's
"with smart routing" figure is made of, and a timing bug there does not crash --
it reports a flattering number. Two cases are forced rather than waited for:

    a fast classification   the label lands, the turn decides, classifier_ms
                            carries the stall and dispatch_ms contains it
    a slow one              the deadline fires, the turn HOLDS what its lineage
                            was already on, and says `classifier_timeout`

The second is the one worth the machinery. A fall-through that quietly took the
default tier instead of holding would serve a plausible model, return a 200, and
move every conversation at once the day the classifier slowed down.

Usage:  scripts/latency-check.py          (builds nothing; run cargo build --release first)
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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gateway  # noqa: E402  -- the path has to be set first

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "target/release")
gateway.use(BIN)
PORT = 4336

# Long enough to dwarf both scheduler jitter and the gateway's own work, short
# enough that the suite stays quick.
UPSTREAM_STALL_MS = 400

# What the mock classifier costs when it answers. Stands in for the 908ms p50
# measured off the path -- shrunk so the suite stays quick, and still far enough
# above scheduler noise that `classifier_ms` cannot read it by accident.
CLASSIFIER_STALL_MS = 250

# The gateway's deadline, set between the two stalls so that one ask classifies
# and the other falls through. Shipped config uses 1200ms (the top of §4's
# budget); this is small for the same reason every other number here is.
CLASSIFIER_DEADLINE_MS = 600

# How long the mock takes on the ask that is meant to lose the race. Comfortably
# past the deadline, so the fall-through is the deadline firing rather than a
# scheduling accident.
CLASSIFIER_SLOW_MS = 1500

# An ask carrying this reaches the classifier mock inside the rendered prompt,
# which is what lets one gateway process exercise both cases against its real
# configured deadline -- rather than restarting it with a second config, where
# a deadline bug could hide in whichever run was not being looked at.
SLOW_MARKER = "TAKE-YOUR-TIME"

SESSION = "sess-r4-classifier"

# Every classifier call the gateway made, as the mock saw it: (path, prompt).
# A recursion would show up here as a classification whose prompt is itself a
# classification prompt -- and, more visibly, as extra captured rows.
CLASSIFIER_CALLS = []


class SlowBedrockClassifier(BaseHTTPRequestHandler):
    """A Bedrock `InvokeModel` upstream that answers one forced tool call.

    Deliberately a *separate* server from the one serving traffic. The
    classifier must reach its provider directly rather than through this
    gateway's own inbound route -- a classification arriving as a captured
    request satisfies the offline queue's predicate and schedules another, and
    on the request path it would be a live relay calling itself. Keeping the two
    mocks apart is what makes that testable: any classifier call that went
    through the gateway would land on the *other* server and be captured.
    """

    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw)
            prompt = json.dumps(body.get("messages", []))
        except ValueError:
            prompt = ""
        CLASSIFIER_CALLS.append((self.path, prompt))

        slow = SLOW_MARKER in prompt
        time.sleep((CLASSIFIER_SLOW_MS if slow else CLASSIFIER_STALL_MS) / 1000.0)

        payload = json.dumps(
            {
                "content": [
                    {
                        "type": "tool_use",
                        "name": "classify_turn",
                        # Both fields: the tool schema marks them required, so a mock
                        # answering with `task_type` alone is a `parse` failure rather
                        # than a label.
                        "input": {"task_type": "coding:plan", "complexity": "substantial"},
                    },
                ],
                "usage": {"input_tokens": 1200, "output_tokens": 9},
            }
        ).encode()
        try:
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            # The gateway gave up on the deadline and dropped the connection,
            # which is exactly what the slow case is for.
            pass


EVENTS = [
    {
        "type": "message_start",
        "message": {
            "id": "msg_lat",
            "model": "claude-haiku-4-5",
            "role": "assistant",
            "content": [],
            "usage": {"input_tokens": 10, "output_tokens": 0},
        },
    },
    {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
    {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "ok"}},
    {"type": "content_block_stop", "index": 0},
    {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 2}},
    {"type": "message_stop"},
]


# Every model name this upstream was actually asked for, in order.
#
# The routing half of this check rests entirely on it: a gateway that
# "supported" `tuneloop-auto` by forwarding the string verbatim would look
# identical from the client's side, since this mock answers anything. What
# separates the two is which name arrived here.
RECEIVED_MODELS = []


class SlowAnthropic(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        raw = self.rfile.read(length)
        try:
            RECEIVED_MODELS.append(json.loads(raw).get("model"))
        except ValueError:
            RECEIVED_MODELS.append(None)

        # The stall goes here: after the request is fully received, before any
        # byte goes back. That is exactly the window `upstream_ttft_ms` claims
        # to measure, and it is outside anything the gateway does.
        time.sleep(UPSTREAM_STALL_MS / 1000.0)

        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("transfer-encoding", "chunked")
        self.end_headers()
        for event in EVENTS:
            frame = "event: {}\ndata: {}\n\n".format(event["type"], json.dumps(event))
            chunk = frame.encode()
            self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
            self.wfile.flush()
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()


def check(label, ok, detail=""):
    print("[{}] {:<44} {}".format(" ok " if ok else "FAIL", label, detail))
    return ok


# The minted key, set once the gateway has been provisioned.
#
# A module-level binding because the request helpers below are module-level and
# the key is no longer a constant anybody can write down: it is minted against
# an organization at the start of the run, and only then does anything know it.
KEY = None


def post(payload):
    request = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/v1/messages",
        data=json.dumps(payload).encode(),
        headers={
            "content-type": "application/json",
            "x-api-key": KEY,
            "anthropic-version": "2023-06-01",
            # One session for the whole run, so a pin written by one
            # request is there for the next. The fall-through case needs
            # something to hold.
            "x-claude-code-session-id": SESSION,
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def ask(model, text):
    return {"model": model, "max_tokens": 16, "stream": True, "messages": [{"role": "user", "content": text}]}


def tool_result(model):
    """Mid-turn: the harness answering the model, not a person asking."""
    return {
        "model": model,
        "max_tokens": 16,
        "stream": True,
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": "go"}]},
            {"role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "bash", "input": {}}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]},
        ],
    }


def main():
    # Threaded: the mocks speak HTTP/1.1 keep-alive, and a single-threaded server
    # serves one connection until the client closes it. A request the gateway
    # sends on a second pooled connection would wait behind an idle first one.
    mock = ThreadingHTTPServer(("127.0.0.1", 0), SlowAnthropic)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    classifier_mock = ThreadingHTTPServer(("127.0.0.1", 0), SlowBedrockClassifier)
    classifier_port = classifier_mock.server_address[1]
    threading.Thread(target=classifier_mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-latency-")
    config = f"""classifier:
  model: bedrock-claude-haiku-4-5
  timeout_ms: {CLASSIFIER_DEADLINE_MS}

routing:
  model_id: tuneloop-auto
  default_tier: t2
  tiers:
    - id: t1
      options: [{{model: claude-haiku-4-5}}]
    - id: t2
      options: [{{model: claude-sonnet-5}}]
  rules:
    - match: {{task_type: [coding:plan]}}
      tier: t2

providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{upstream_port}
    api_key_env: MOCK_ANTHROPIC_KEY
    models:
      - claude-haiku-4-5
      - claude-sonnet-5
      - "claude-*"
  # The classifier's own provider, on its own port. Bedrock because that is the
  # only transport the classifier implements -- the body is Anthropic Messages
  # either way, but the URL and the auth are not.
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    base_url: http://127.0.0.1:{classifier_port}
    bearer_token_env: MOCK_BEDROCK_KEY
    models:
      - id: bedrock-claude-haiku-4-5
        upstream_id: us.anthropic.claude-haiku-4-5-20251001-v1:0
"""

    env = dict(os.environ)
    env.update(
        {
            "ROUTER_BIND": f"127.0.0.1:{PORT}",
            "ROUTER_SPOOL_DIR": spool,
            "MOCK_ANTHROPIC_KEY": "sk-mock-upstream-key",
            "MOCK_BEDROCK_KEY": "bedrock-mock-key",
            "RUST_LOG": "warn",
        }
    )
    env.pop("REDIS_URL", None)

    org = gateway.org_id("latencycheck")
    key, env = gateway.provision(config, org, env)
    global KEY
    KEY = key

    proc = gateway.start(env, PORT)
    failures = []
    try:
        # Order is load-bearing. Each named request re-pins the lineage to
        # `claude-haiku-4-5`, which is *not* the default tier -- so a routed
        # request that decides and one that holds land on visibly different
        # models. Without that difference the fall-through case could not fail.
        #
        # The sleep after each is the capture task: the pin is written there,
        # after a dispatch that succeeded (§8), so the next request has to
        # arrive after the drain. Within a real lineage that is free, since an
        # agent's next call waits for the previous answer; a script can outrun
        # it.
        steps = [
            ("named", ask("claude-haiku-4-5", "hi")),
            # The same turn, asking the router to choose. Everything the client
            # sends is identical but the model name.
            ("routed", ask("tuneloop-auto", "plan the migration")),
            # Mid-turn, and the reason the classifier-call count below means
            # something: a continuation serves on a decision already taken, so
            # asking what kind of work it is would buy nothing and cost a
            # developer the deadline on every call of a tool loop -- which is
            # most of the traffic a coding agent sends.
            ("continuation", tool_result("tuneloop-auto")),
            # An own-lineage harness call: it **decides** but does not pin, so
            # it is the one class that reaches the decision branch and still
            # gets no classifier call. It is also the class that matters -- on
            # captured traffic these outnumber real asks four to one, and their
            # tier is already deterministic from `harness_prompt_kind`, so
            # spending a Haiku call to learn what a string match already said
            # would quadruple the classifier bill for nothing.
            (
                "security monitor",
                {
                    "model": "tuneloop-auto",
                    "max_tokens": 8192,
                    "stream": True,
                    "system": [
                        {"type": "text", "text": "You are a security monitor for autonomous AI coding agents.\n"}
                    ],
                    "messages": [{"role": "user", "content": "<transcript></transcript>"}],
                },
            ),
            # Re-pin to haiku, so the fall-through below has something to hold
            # that differs from the default tier.
            ("named again", ask("claude-haiku-4-5", "hi")),
            ("routed, slow classifier", ask("tuneloop-auto", "plan the migration " + SLOW_MARKER)),
        ]
        for _, payload in steps:
            post(payload)
            time.sleep(0.4)  # the record is emitted on body drop

        out = subprocess.run(
            [os.path.join(BIN, "router"), "--spool", spool, "tail", "-n", "20", "--json"],
            capture_output=True,
            text=True,
            check=True,
        )
        records = sorted(
            (json.loads(line) for line in out.stdout.splitlines() if line.strip()), key=lambda r: r["received_at_ms"]
        )
        if not records:
            raise SystemExit("nothing captured")
        # A classifier call that went back through the gateway would be captured
        # like any other request, so the count is the recursion check.
        if len(records) != len(steps):
            raise SystemExit(
                f"expected {len(steps)} captured rows, got {len(records)} -- a classifier call that "
                "recursed through the gateway would show up here"
            )

        labels = [label for label, _ in steps]
        row = dict(zip(labels, records))
        served = dict(zip(labels, RECEIVED_MODELS))
        r = row["named"]
        routed = row["routed"]
        slow = row["routed, slow classifier"]

        ttft = r.get("ttft_ms")
        dispatch = r.get("dispatch_ms")
        upstream = r.get("upstream_ttft_ms")

        print("\n── the split ──────────────────────────────────────")
        failures += [not check("dispatch_ms recorded", dispatch is not None, str(dispatch))]
        failures += [not check("upstream_ttft_ms recorded", upstream is not None, str(upstream))]
        if dispatch is None or upstream is None or ttft is None:
            raise SystemExit("timings missing; the rest of the suite cannot run")

        failures += [
            not check("the two halves sum to ttft", dispatch + upstream == ttft, f"{dispatch} + {upstream} == {ttft}")
        ]

        print("\n── which bucket the stall landed in ───────────────")
        # The point of the whole suite: the upstream's stall must be charged to
        # the upstream. A mark taken after the response returns would put all of
        # it in dispatch_ms and report a gateway that looks 400ms slow.
        failures += [
            not check(
                "upstream absorbed the stall",
                upstream >= UPSTREAM_STALL_MS - 50,
                f"{upstream}ms >= {UPSTREAM_STALL_MS - 50}ms",
            )
        ]
        # Generous: this is a debug binary's first request on a cold pool, and
        # the assertion that matters is the order of magnitude, not the value.
        failures += [
            not check(
                "dispatch stayed ours",
                dispatch < UPSTREAM_STALL_MS / 2,
                f"{dispatch}ms, well under the {UPSTREAM_STALL_MS}ms stall",
            )
        ]
        failures += [
            not check("gateway overhead is the subtraction", ttft - upstream == dispatch, f"{ttft - upstream}ms")
        ]

        print("\n── what the client saw, unchanged ─────────────────")
        failures += [not check("ttft still includes the upstream", ttft >= UPSTREAM_STALL_MS - 50, f"{ttft}ms")]
        failures += [
            not check("classifier absent on a named model", r.get("classifier_ms") is None, str(r.get("classifier_ms")))
        ]

        print("\n── tuneloop-auto resolves and forwards ────────────")
        # R2's exit criterion. The failure it guards against is a gateway that
        # appears to support the routed id by forwarding the string: this mock
        # answers any model, so only the name that reached it tells them apart.
        failures += [
            not check(
                "the routed request was served",
                routed is not None,
                "status {}".format(routed.get("status") if routed else "not captured"),
            )
        ]
        if routed is None:
            raise SystemExit("the routed request never arrived; the rest cannot run")

        failures += [
            not check(
                "the upstream was asked for the tier's model, not the routed id",
                served["routed"] == "claude-sonnet-5",
                f"upstream saw {RECEIVED_MODELS}",
            )
        ]
        # `default_tier` is t2 and t1 is listed first, on purpose: a router that
        # took "the first tier" instead of "the configured default" would send
        # claude-haiku-4-5 here and pass a laxer check.
        failures += [
            not check(
                "the default tier decided it, not the first one",
                routed.get("route_tier") == "t2",
                str(routed.get("route_tier")),
            )
        ]
        failures += [
            not check(
                "the decision is recorded as a gateway model id",
                routed.get("route_model") == "claude-sonnet-5",
                str(routed.get("route_model")),
            )
        ]
        # From R5 the rules are consulted and this config has one for
        # `coding:plan` -- naming t2, which is *also* the default tier. The
        # model is therefore identical either way and only this column says
        # which happened, which is the entire argument for having it.
        failures += [
            not check("and why", routed.get("route_reason") == "rule_matched", str(routed.get("route_reason")))
        ]
        # The client's own word survives, which is what keeps "how often was the
        # router consulted" a query rather than a guess.
        failures += [
            not check(
                "model_requested still says what the client sent",
                routed.get("model_requested") == "tuneloop-auto",
                str(routed.get("model_requested")),
            )
        ]
        failures += [
            not check(
                "a named request records no decision",
                r.get("route_model") is None and r.get("route_tier") is None,
                "{} / {}".format(r.get("route_tier"), r.get("route_model")),
            )
        ]

        print("\n── what the routing costs, measured ───────────────")
        auto_dispatch = routed.get("dispatch_ms")
        failures += [
            not check("dispatch_ms recorded on the routed request", auto_dispatch is not None, str(auto_dispatch))
        ]
        # Reported rather than asserted against a threshold in milliseconds.
        # The number that matters is measured on the cluster over a real
        # session; what a single localhost request can prove is that routing
        # added no blocking call, which the bound below is.
        print(f"     named {dispatch}ms   routed {auto_dispatch}ms")
        # R4 puts a blocking call on this path deliberately, so the old bound
        # ("routing added no blocking call") is gone -- replaced below by the
        # far stronger claim that the blocking call is *accounted for*.
        failures += [
            not check(
                "dispatch on the routed request is still the gateway's own work",
                auto_dispatch is not None and auto_dispatch < UPSTREAM_STALL_MS,
                f"{auto_dispatch}ms, under the {UPSTREAM_STALL_MS}ms upstream stall",
            )
        ]

        print("\n── the classifier, blocking, measured ─────────────")
        # `classifier_ms` is the gap between the two latency figures the launch
        # post quotes -- with smart routing and without. A mark on the wrong
        # line does not crash and does not look wrong; it reports a flattering
        # number. So the mock stalls a known amount and this asserts where it
        # landed.
        classifier_ms = routed.get("classifier_ms")
        failures += [
            not check(
                "classifier_ms recorded on a routed turn that decided", classifier_ms is not None, str(classifier_ms)
            )
        ]
        failures += [
            not check(
                "a named request pays no classifier at all",
                r.get("classifier_ms") is None and r.get("classifier_status") is None,
                "{} / {}".format(r.get("classifier_ms"), r.get("classifier_status")),
            )
        ]
        if classifier_ms is None:
            raise SystemExit("no classifier timing; the rest of the suite cannot run")

        failures += [
            not check(
                "it absorbed the classifier's stall",
                classifier_ms >= CLASSIFIER_STALL_MS - 50,
                f"{classifier_ms}ms >= {CLASSIFIER_STALL_MS - 50}ms",
            )
        ]
        # The nesting, which is what makes one row answer "what did routing
        # cost": the classifier runs before the upstream call, so its wait is
        # inside the window dispatch_ms measures. Reported as a sibling instead,
        # the two would double-count and ttft would stop adding up.
        failures += [
            not check(
                "and dispatch_ms contains it rather than sitting beside it",
                auto_dispatch >= classifier_ms,
                f"dispatch {auto_dispatch}ms >= classifier {classifier_ms}ms",
            )
        ]
        failures += [
            not check(
                "the identity still holds with a classifier in the way",
                routed.get("dispatch_ms") + routed.get("upstream_ttft_ms") == routed.get("ttft_ms"),
                "{} + {} == {}".format(
                    routed.get("dispatch_ms"), routed.get("upstream_ttft_ms"), routed.get("ttft_ms")
                ),
            )
        ]
        # The upstream's stall must still be charged to the upstream. A
        # classifier wrongly folded into upstream_ttft_ms would inflate the
        # provider's share and flatter the gateway's.
        failures += [
            not check(
                "the upstream's share is untouched by the classifier",
                abs(routed.get("upstream_ttft_ms") - UPSTREAM_STALL_MS) < 100,
                "{}ms against a {}ms stall".format(routed.get("upstream_ttft_ms"), UPSTREAM_STALL_MS),
            )
        ]

        failures += [
            not check(
                "the label reached the row, both halves of it",
                (routed.get("signals") or {}).get("task_type") == "coding:plan"
                and (routed.get("signals") or {}).get("complexity") == "substantial",
                "{} / {}".format(
                    (routed.get("signals") or {}).get("task_type"), (routed.get("signals") or {}).get("complexity")
                ),
            )
        ]
        failures += [
            not check(
                "and the row says the classifier succeeded, so the queue skips it",
                routed.get("classifier_status") == "ok",
                str(routed.get("classifier_status")),
            )
        ]
        failures += [
            not check(
                "the classifier's own spend is recorded, not silently zero",
                routed.get("classifier_cost_usd") is not None and routed.get("classifier_cost_usd") > 0,
                str(routed.get("classifier_cost_usd")),
            )
        ]
        failures += [
            not check(
                "which model produced the label",
                routed.get("classifier_model") == "bedrock-claude-haiku-4-5",
                str(routed.get("classifier_model")),
            )
        ]
        # R4 recorded the label and did not spend it; R5 spends it. `coding:plan`
        # names t2 here, which is also the default tier, so the tier cannot tell
        # the two apart and the reason is the whole signal. This assertion read
        # `default_tier` through R4 and the comment beside it said R5's arrival
        # would be visible here. It was.
        failures += [
            not check(
                "the label is spent -- the rules are live",
                routed.get("route_reason") == "rule_matched",
                str(routed.get("route_reason")),
            )
        ]

        print("\n── the deadline fires, and the turn holds ─────────")
        # The expensive failure to get wrong, and the reason this case is forced
        # rather than waited for: a fall-through that took the default tier
        # would serve a plausible model, return a 200, and move every
        # conversation at once the day the classifier slowed down.
        failures += [
            not check(
                "a slow classification does not decide blind",
                slow.get("route_reason") == "classifier_timeout",
                str(slow.get("route_reason")),
            )
        ]
        failures += [
            not check(
                "it holds the model its lineage was already on",
                served["routed, slow classifier"] == "claude-haiku-4-5"
                and slow.get("route_model") == "claude-haiku-4-5",
                "upstream saw {}, row says {}".format(served["routed, slow classifier"], slow.get("route_model")),
            )
        ]
        failures += [
            not check(
                "and on that model's tier, not the default", slow.get("route_tier") == "t1", str(slow.get("route_tier"))
            )
        ]
        failures += [
            not check(
                "the fall-through read the pin -- it is the only thing that can hold",
                slow.get("pin_hit") is True and slow.get("pin_model") == "claude-haiku-4-5",
                "{} / {}".format(slow.get("pin_hit"), slow.get("pin_model")),
            )
        ]
        failures += [
            not check(
                "a timeout is told apart from an error that answered badly",
                slow.get("classifier_status") == "timeout",
                str(slow.get("classifier_status")),
            )
        ]
        failures += [
            not check(
                "no label was invented for it, in either field",
                (slow.get("signals") or {}).get("task_type") is None
                and (slow.get("signals") or {}).get("complexity") is None,
                "{} / {}".format(
                    (slow.get("signals") or {}).get("task_type"), (slow.get("signals") or {}).get("complexity")
                ),
            )
        ]
        # The deadline is the promise. Waiting past it would mean the timeout is
        # not doing what it claims, which is the whole point of this case.
        slow_ms = slow.get("classifier_ms")
        failures += [
            not check(
                "the wait is the deadline and no more",
                slow_ms is not None and CLASSIFIER_DEADLINE_MS - 50 <= slow_ms < CLASSIFIER_SLOW_MS,
                f"{slow_ms}ms against a {CLASSIFIER_DEADLINE_MS}ms deadline and a {CLASSIFIER_SLOW_MS}ms upstream",
            )
        ]

        print("\n── the classifier did not go through the gateway ──")
        # Constraint one of three, from §6: a classification arriving as a
        # captured request satisfies the offline queue's own predicate and
        # schedules another. The count check above already caught extra rows;
        # this says the calls went where they were supposed to.
        # **A request classifies iff it pins.** Six requests reach the gateway;
        # three of them decide; two of those three pin. So this reads 2, and
        # each wrong wiring reads something else: classify-every-routed-request
        # reads 3 (the monitor joins), classify-iff-decides reads 3 likewise,
        # and classifying continuations too would read 4.
        failures += [
            not check(
                "it called its provider directly, once per *pinning* turn and no more",
                len(CLASSIFIER_CALLS) == 2,
                f"{len(CLASSIFIER_CALLS)} calls",
            )
        ]
        failures += [
            not check(
                "a continuation paid for no classification",
                row["continuation"].get("classifier_ms") is None
                and row["continuation"].get("route_reason") == "inherited",
                "{} / {}".format(row["continuation"].get("classifier_ms"), row["continuation"].get("route_reason")),
            )
        ]
        # `no_rule` rather than `default_tier`: this config has no
        # `harness_prompt` rule, so the monitor named a kind, consulted the
        # rules and matched none. The tier is the same; the reason is not.
        failures += [
            not check(
                "an own-lineage harness call decided without paying for one",
                row["security monitor"].get("classifier_ms") is None
                and row["security monitor"].get("route_reason") == "no_rule",
                "{} / {}".format(
                    row["security monitor"].get("classifier_ms"), row["security monitor"].get("route_reason")
                ),
            )
        ]
        failures += [
            not check(
                "and it was recognised as the monitor, not guessed at",
                row["security monitor"].get("harness_prompt_kind") == "security_monitor",
                str(row["security monitor"].get("harness_prompt_kind")),
            )
        ]
        failures += [
            not check(
                "on Bedrock's non-streaming invoke path",
                all(path.endswith("/invoke") for path, _ in CLASSIFIER_CALLS),
                str([path for path, _ in CLASSIFIER_CALLS]),
            )
        ]

        print("\n── the CLI reports it ─────────────────────────────")
        latency = subprocess.run(
            [os.path.join(BIN, "router"), "--spool", spool, "latency"], capture_output=True, text=True, check=True
        ).stdout
        failures += [
            not check("router latency shows the row", "http" in latency, latency.strip().splitlines()[-3].strip())
        ]
    finally:
        proc.terminate()
        proc.wait(timeout=5)
        mock.shutdown()

    total = len(failures)
    bad = sum(failures)
    print(f"\n{total - bad}/{total} checks passed")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
