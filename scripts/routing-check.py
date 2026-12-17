#!/usr/bin/env python3
"""§5's branch table and §2's decision, checked against a mock upstream that records what it was asked for.

R3's claim is that turn kinds route differently: a continuation and a
suggestion call serve on whatever the turn was already decided onto, while a
developer ask and an own-lineage harness call take a decision of their own.
The failure it guards against is a *silent cost increase* -- routing a
`NextPromptSuggestion` to a cheap model forks a second copy of the conversation
and pays to rebuild a median 57k-token prefix, once per user turn, which
surfaces as "auto is more expensive than Opus" and is very hard to attribute.

**The branch table is only observable where the pin differs from the
default**, and on the shipped config it never does: the default is Opus, so every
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

**R5 adds the rules and the expected-value arithmetic**, and the same "it has to
be able to fail" problem arrives a second time. §11 says so directly: *"This has
to be checked on models that differ, or it cannot fail: on the shipped config
every decision is Opus, so a rule that never fires is indistinguishable from one
that does."* Three models are reached here, by three different routes:

  security monitor -> haiku   a `harness_prompt` rule, no classifier involved
  plan ask         -> opus    a `task_type` rule, escalating past the incumbent
  harness thread   -> opus    no rule matches, and the default is the safe list

Rank is each model's output price, which `router publish` writes into the
snapshot (docs/internal/tierless-routing.md): haiku, sonnet and opus in that order.

The arithmetic is checked on **one pair of asks that differ only in what the
classifier called them**, which is what makes the EV branch observable rather
than asserted. Both are downgrades against the same warm 41,928-token prefix,
and they come out opposite ways because the incumbent differs:

  sonnet -> haiku   stay $0.0577 vs switch $0.0675   holds, and records
                    `predicted_model: claude-haiku-4-5` beside the sonnet it served
  opus   -> haiku   stay $0.0962 vs switch $0.0675   switches

Those two numbers come from the real price table and the real seeded horizon, so
a change to either flips an assertion here -- which is the point. A hold is
otherwise invisible: it records `inherited`, exactly as a continuation does.

A third step closes §3's *warmth is a question about a model, not about a
conversation*. It repeats the first pair exactly -- same rule, same models, same
41,928-token prefix -- late enough in the session that haiku is still holding
what it built earlier, and the identical turn comes out the other way:

  sonnet -> haiku   stay $0.0577 vs switch $0.0192   switches, because the
                    target's own probe credits the rebuild it will not pay

That the *first* pair's figures are unchanged by that credit is the other half
of the check, and it is a prediction rather than an assumption: nothing serves
haiku on this prefix before the step that moves to it, so its target reads cold
and the arithmetic is the one this script has always asserted.

Usage:  scripts/routing-check.py     (run cargo build --release first)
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
PORT = 4337
SESSION = "sess-r3-branch-table"
MESSAGES = "/v1/messages"
COUNT = "/v1/messages/count_tokens"
RESPONSES = "/v1/responses"

# One shared, cache-marked system prefix across every request below, so that
# requests served on the same model share a prefix digest and a scope. That is
# what makes the warmth assertion mean something: routing a suggestion call to
# another model changes the scope, and the entry stops being findable.
SYSTEM = [
    {"type": "text", "text": "billing"},
    {"type": "text", "text": "You are Claude Code. " + "guidance. " * 400, "cache_control": {"type": "ephemeral"}},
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
    HISTORY.append(
        {"role": "user", "content": [{"type": "text", "text": f"step {_i} of the migration, please continue"}]}
    )
    HISTORY.append(
        {
            "role": "assistant",
            "content": [
                {"type": "text", "text": f"looking at the schema for step {_i}"},
                {
                    "type": "tool_use",
                    "id": f"h{_i}",
                    "name": "bash",
                    "input": {"command": "rg -n 'migration' crates/core/src/store.rs"},
                },
            ],
        }
    )
    HISTORY.append(
        {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": f"h{_i}",
                    "content": "crates/core/src/store.rs:236: migration applied",
                }
            ],
        }
    )

RECEIVED = []

# The `anthropic-beta` list as each upstream call actually received it, index
# for index with RECEIVED.
BETAS_SEEN = []

# The betas Claude Code attaches to a `tuneloop-auto[1m]` session, taken from
# request 179001823424156ef0053 -- the one that came back 400 "The long context
# beta is not yet available for this subscription" on a trivial first turn.
# `context-1m-2025-08-07` sits third, exactly where the client put it.
LONG_CONTEXT_BETA = "context-1m-2025-08-07"
SESSION_BETAS = ",".join(
    [
        "claude-code-20250219",
        "oauth-2025-04-20",
        LONG_CONTEXT_BETA,
        "interleaved-thinking-2025-05-14",
        "context-management-2025-06-27",
        "effort-2025-11-24",
    ]
)

# Which upstream model names the mock refuses with a 429, and the status each
# refused request came back to the client as.
#
# Empty until the R8 phase turns it on. Several of the steps above route to
# haiku on purpose -- the rule, and the downgrade that pays back -- so refusing
# it from the start would measure the fallback instead of them.
RATE_LIMITED = set()
# Models whose 429 states when its window rolls, as epoch seconds. A refusal
# that names one must outlive the configured cooldown; one that names nothing
# -- every Bedrock 503 -- must land on it exactly as before.
RESET_STATED = {}
REFUSED = {}

# Every classifier call the gateway made, as its mock saw it. A classification
# that had gone through the gateway instead of straight to its provider would
# land on the *other* mock and be captured, which the row count below would
# catch -- the recursion `cli/classify.rs` warns about, made visible.
CLASSIFIER_CALLS = []

# What the classifier says, keyed off a marker in the ask. Two labels, because
# the rules below send them to opposite ends of the ladder and the whole point
# is that the label is what moved the request.
PLAN_MARKER = "PLANNING-PHASE"

# `classify.rs` renders one chunk per turn and ends the prompt with "Classify
# the LAST turn only", so a marker left behind by turn 3 is still in the prompt
# turn 7 sends. Reading the whole prompt would make this mock answer `plan`
# forever once a plan ask has gone past -- which is what it did, until the
# fixtures below started appending turns the way a real session does. Split on
# the last turn's `[User]:` line so the mock obeys the instruction the prompt
# carries.
TURN_TEXT = "[User]: "

# The other half of the classifier's answer, fixed rather than keyed off the
# ask: no rule here matches on complexity, so this exists to make the response
# well-formed and to give the column something to assert on.
COMPLEXITY = "substantial"


class MockBedrockClassifier(BaseHTTPRequestHandler):
    """A Bedrock `InvokeModel` upstream answering one forced tool call.

    Deliberately a separate server from the one serving traffic, so that a
    classifier call routed through the gateway would be visible as an extra
    captured row rather than silently absorbed.
    """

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
        CLASSIFIER_CALLS.append((self.path, prompt))

        last_turn = prompt.rsplit(TURN_TEXT, 1)[-1]
        label = "coding:plan" if PLAN_MARKER in last_turn else "coding:explore"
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
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        raw = self.rfile.read(length)
        try:
            model = json.loads(raw).get("model")
        except ValueError:
            model = None
        # Read back from `model`, never `RECEIVED[-1]`: requests can now arrive
        # on two connections at once.
        RECEIVED.append((self.path, model))
        # Ground truth for the beta strip, recorded separately so the `(path,
        # model)` pairing above keeps its arity. What the *client* sent is in
        # the capture record; this is what survived the forward, and only the
        # difference between the two shows the removal happened.
        BETAS_SEEN.append(
            [beta.strip() for beta in (self.headers.get("anthropic-beta") or "").split(",") if beta.strip()]
        )

        # The §3.6 shape: the model is up, it simply will not take this request
        # right now, and a sibling would. Sent as a real Anthropic error body so
        # the gateway sees what an upstream rate limit actually looks like.
        if model in RATE_LIMITED:
            payload = json.dumps(
                {
                    "type": "error",
                    "error": {"type": "rate_limit_error", "message": "mock upstream: this model is rate limited"},
                }
            ).encode()
            self.send_response(429)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(payload)))
            # A subscription refusal names the epoch its binding window rolls.
            # The gateway reads that instead of the configured sixty seconds --
            # a five-hour window avoided a minute at a time is re-probed three
            # hundred times to relearn what this one header already said.
            reset = RESET_STATED.get(model)
            if reset is not None:
                self.send_header("anthropic-ratelimit-unified-5h-status", "rejected")
                self.send_header("anthropic-ratelimit-unified-5h-reset", str(reset))
                self.send_header("anthropic-ratelimit-unified-representative-claim", "five_hour")
            self.end_headers()
            self.wfile.write(payload)
            return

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
            {
                "type": "message_start",
                "message": {
                    "id": "msg_r3",
                    "model": "mock",
                    "role": "assistant",
                    "content": [],
                    "usage": {
                        "input_tokens": 10,
                        "output_tokens": 0,
                        "cache_creation_input_tokens": 41928,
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


def check(label, ok, detail=""):
    print("[{}] {:<52} {}".format(" ok " if ok else "FAIL", label, detail))
    return ok


# The minted key, set once the gateway has been provisioned.
#
# A module-level binding because the request helpers below are module-level and
# the key is no longer a constant anybody can write down: it is minted against
# an organization at the start of the run, and only then does anything know it.
KEY = None


def post(payload, path="/v1/messages", extra_headers=None):
    headers = {
        "content-type": "application/json",
        "x-api-key": KEY,
        "anthropic-version": "2023-06-01",
        "x-claude-code-session-id": SESSION,
    }
    headers.update(extra_headers or {})
    request = urllib.request.Request(
        f"http://127.0.0.1:{PORT}{path}",
        data=json.dumps(payload).encode(),
        headers=headers,
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def turn(model, messages, stream=True):
    body = {"model": model, "max_tokens": 16, "system": SYSTEM, "messages": HISTORY + messages}
    if stream:
        body["stream"] = True
    return body


# One growing session, because that is the only shape in which warmth means
# anything. Claude Code slides its breakpoint onto the newest block and lets
# the previous one shed its marker; the provider still holds an entry at that
# older position, and walking back from the new tip is what finds it.
#
# Built as a fresh one-message body per turn instead -- which this used to do --
# every turn's tip is a position nothing has ever written, and every warmth
# assertion below reads cold by construction rather than by fault.
CONVERSATION = []


def marked(block):
    return dict(block, cache_control={"type": "ephemeral"})


def _shed(messages):
    """The breakpoint has moved on, so the blocks it used to sit on go out
    without it -- exactly as Claude Code sends them."""
    out = []
    for message in messages:
        content = message.get("content")
        if isinstance(content, list):
            content = [{k: v for k, v in b.items() if k != "cache_control"} for b in content]
        out.append(dict(message, content=content))
    return out


def _advance(new_messages):
    global CONVERSATION
    CONVERSATION = _shed(CONVERSATION) + new_messages
    return list(CONVERSATION)


def ask(text):
    return _advance([{"role": "user", "content": [marked({"type": "text", "text": text})]}])


def monitor():
    """The security monitor's own call: its own system prompt, no `task_type`.

    A `harness_prompt` rule sends it to t1 with no classifier involved, and it
    decides afresh every time rather than inheriting -- which is why the R8
    phase below uses it. The fallback has to be observable on a request that
    takes a decision, and this is the cheapest one that does.
    """
    return {
        "model": "tuneloop-auto",
        "max_tokens": 8192,
        "stream": True,
        "system": [{"type": "text", "text": "You are a security monitor for autonomous AI coding agents.\n"}],
        "messages": [{"role": "user", "content": "<transcript></transcript>"}],
    }


def tool_result():
    """The tool loop the ask before it set off, continuing the same session."""
    return _advance(
        [
            {"role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "bash", "input": {}}]},
            {"role": "user", "content": [marked({"type": "tool_result", "tool_use_id": "t1", "content": "ok"})]},
        ]
    )


# The horizon and the output figure are the shipped seeds, restated rather than
# defaulted so that the two EV assertions below can be arithmetic a reader can
# redo. Changing either here changes which way those two steps go.
CONFIG = """classifier:
  model: bedrock-claude-haiku-4-5
  timeout_ms: 5000

routing:
  model_id: tuneloop-auto
  default: [claude-opus-5]
  horizon_calls: 3
  output_tokens_per_call: 350
  # Stated rather than defaulted, because the R8 phase below rests on it: the
  # two steps there are half a second apart, so both fall inside one cooldown
  # and the second never re-probes. This is the shipped seed.
  health_cooldown_ms: 60000
  rules:
    # No classifier runs for these, so the kind the harness named is the only
    # thing there is to match on. `harness_thread` is deliberately absent.
    #
    # Two models where haiku is named, because the fallback is only observable
    # on a list that has somewhere to fall back *to* -- the same "it has to be
    # able to fail" problem the pin and the rules each hit above.
    - match: {{harness_prompt: [security_monitor, conversation_title]}}
      models: [claude-haiku-4-5, claude-haiku-4-5-backup]
    - match: {{task_type: [coding:explore]}}
      models: [claude-haiku-4-5, claude-haiku-4-5-backup]
    - match: {{task_type: [coding:plan]}}
      models: [claude-opus-5]
    # Never fires: the mock classifier answers only explore and plan. It lists
    # sonnet, which the session is opened on and later re-pinned to, so that a
    # pin on it has a rank to be inherited and compared by -- a model no list
    # names is an orphan, and its pin a miss.
    - match: {{task_type: [coding:implement]}}
      models: [claude-sonnet-5]

providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{upstream}
    api_key_env: MOCK_ANTHROPIC_KEY
    models:
      # The window is declared here for the same reason the shipped config
      # declares it: it is the only model listed here that is not 1M, and it
      # is what makes the long-context beta come off on the way to it.
      - id: claude-haiku-4-5
        max_input_tokens: 200000
      - claude-sonnet-5
      - claude-opus-5
      # The sibling haiku falls back onto. A distinct gateway id *and* a distinct
      # upstream name, so the mock can refuse one while answering the other and
      # the row still says which served. The dated alias prices identically to
      # the undated one (`pricing.rs` resolves both), which is what keeps the EV
      # arithmetic above reading the same numbers.
      - id: claude-haiku-4-5-backup
        upstream_id: claude-haiku-4-5-20251001
  # The classifier's own provider, on its own port. Bedrock because that is the
  # only transport the classifier implements.
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    base_url: http://127.0.0.1:{classifier}
    bearer_token_env: MOCK_BEDROCK_KEY
    models:
      - id: bedrock-claude-haiku-4-5
        upstream_id: us.anthropic.claude-haiku-4-5-20251001-v1:0
"""


def codex_turn(text, source):
    """A Codex `/v1/responses` turn, with the harness naming who started it."""
    return {
        "model": "tuneloop-auto",
        "stream": True,
        "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}],
    }


CODEX_METADATA = json.dumps(
    {
        "session_id": "01a08251-cd15-7373-89ba-c0a50f002f6b",
        "thread_id": "01a08251-cd15-7373-89ba-c0a50f002f6b",
        "agent_name": "/root",
        "thread_source": "system",
        "turn_id": "01a0840e-7620-7c31-9d33-2f7e6a3b1c40",
    }
)


def run(steps):
    """Send each step in order, recording a refusal rather than raising on it.

    The sleep is the capture task: the pin, the prefix entry and -- from R8 --
    the health memo are all written there, after the response has been drained,
    so the next request has to arrive after the drain. Within a real lineage
    that is free, since an agent's next call waits for the previous answer, but
    a script can outrun it.
    """
    for label, payload, path in steps:
        extra = {"x-codex-turn-metadata": CODEX_METADATA} if path == RESPONSES else None
        try:
            post(payload, path=path, extra_headers=extra)
        except urllib.error.HTTPError as refusal:
            refusal.read()
            REFUSED[label] = refusal.code
        time.sleep(0.5)


def main():
    # Threaded: the mocks speak HTTP/1.1 keep-alive, and a single-threaded server
    # serves one connection until the client closes it. A request the gateway
    # sends on a second pooled connection would wait behind an idle first one.
    mock = ThreadingHTTPServer(("127.0.0.1", 0), MockAnthropic)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    brain = ThreadingHTTPServer(("127.0.0.1", 0), MockBedrockClassifier)
    classifier_port = brain.server_address[1]
    threading.Thread(target=brain.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-routing-")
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

    org = gateway.org_id("routingcheck")
    key, env = gateway.provision(config, org, env)
    global KEY
    KEY = key

    proc = gateway.start(env, PORT)
    failures = []
    try:
        # The session opens on an explicitly named model, which is what leaves a
        # pin naming something other than the default. Everything after
        # this is `tuneloop-auto`, so every later row is the router's answer.
        #
        # The sleep after each is the capture task: the pin is written there,
        # after a dispatch that succeeded (§8), so the next request has to
        # arrive after the drain. Within a real lineage that is free -- an
        # agent's next call waits for the previous answer -- but a script can
        # outrun it.
        # Order is load-bearing, and only one arrangement tests anything. The
        # `fresh ask` re-pins the lineage away from sonnet -- that is the
        # point of it -- so everything meant to inherit `claude-sonnet-5` has to
        # run before it. Neither the suggestion, the monitor nor `count_tokens`
        # pins, so they can sit between the two asks without disturbing either.
        steps = [
            ("named opening", turn("claude-sonnet-5", ask("plan the migration")), MESSAGES),
            ("continuation", turn("tuneloop-auto", tool_result()), MESSAGES),
            (
                "suggestion",
                turn("tuneloop-auto", ask("[SUGGESTION MODE: Suggest what the user might naturally type next.]")),
                MESSAGES,
            ),
            ("count_tokens", turn("tuneloop-auto", tool_result(), stream=False), COUNT),
            ("security monitor", monitor(), MESSAGES),
            # Codex's own turn. §7 leaves it without a rule on purpose: the
            # harness does not say what it is for, and a compaction turn is
            # exactly where guessing cheap is expensive, because it writes the
            # summary the rest of the session runs on.
            ("harness thread", codex_turn("summarise the session so far", "system"), RESPONSES),
            # R5's arithmetic, both directions, on one pair of asks that differ
            # only in what the classifier called them. Order is load-bearing:
            # each pins what it served, so the second reads the first's answer
            # as its incumbent.
            #
            #   held:  sonnet -> haiku   stay $0.0577 vs switch $0.0675   holds
            #   plan:  sonnet -> opus    an escalation, never cost-gated
            #   moved: opus   -> haiku   stay $0.0962 vs switch $0.0675   switches
            (
                "explore ask held",
                turn("tuneloop-auto", ask("poke around the store module and tell me what is there")),
                MESSAGES,
            ),
            ("plan ask", turn("tuneloop-auto", ask(PLAN_MARKER + ": lay out how the migration should go")), MESSAGES),
            ("explore ask moved", turn("tuneloop-auto", ask("have another look at what the writer does")), MESSAGES),
            ("fresh ask", turn("tuneloop-auto", ask("now ship it")), MESSAGES),
            # A second named request, and the only one the latency assertion
            # below uses. The opening is this process's first request and pays
            # for whatever is lazily initialised on the way through, so
            # comparing it against `auto` rows that ran later would charge the
            # verbatim path for a cold start and call it the cost of routing.
            #
            # A developer **ask** rather than the tool result this used to send,
            # because only a developer turn pins (§3) -- and the step after this
            # one needs the lineage back on sonnet to be a downgrade at all.
            # Sent verbatim either way, so the latency claim is unchanged.
            ("named again", turn("claude-sonnet-5", ask("take it from here")), MESSAGES),
            # The switch-back, and it is only observable this late in the
            # session. §3: a cache scope carries no session, so haiku still
            # holds the prefix it built at `explore ask moved` and `fresh ask`;
            # `named again` has just put the lineage back on sonnet.
            #
            # So this is `explore ask held` again -- same rule, same pair of
            # models, same 41,928-token prefix -- with one thing different: the
            # target is warm. Held, the rebuild costs $0.0524 and the downgrade
            # does not pay back. Credited, it costs $0.0042 and the same turn
            # moves.
            (
                "explore ask switched back",
                turn("tuneloop-auto", ask("one more look at the writer before we call it")),
                MESSAGES,
            ),
        ]
        run(steps)

        # R7/R8/R9, in the only order that can tell them apart. Nothing above
        # this line has ever seen an upstream refuse, so the memo is empty and
        # every decision so far was taken on configuration alone.
        #
        # Three steps, each one a different claim:
        #
        #   t1 fell over  haiku 429s, the request is retried on its sibling and
        #                 the client never sees the refusal (R9's retry). Two
        #                 upstream calls, one row.
        #   t1 avoided    the memo learned from that, so this one goes straight
        #                 to the sibling. One upstream call -- §3.2's saving,
        #                 and the reason the memo exists rather than the retry
        #                 alone.
        #   t1 exhausted  with the sibling refusing too there is nothing left to
        #                 fall back onto, so the 429 reaches the client and
        #                 leaves a row naming the option that refused, which is
        #                 the whole of R7. One hop is still one hop: two calls,
        #                 not a walk down the list.
        cold = len(RECEIVED)
        RATE_LIMITED.add("claude-haiku-4-5")
        recovered = [("t1 fell over", monitor(), MESSAGES), ("t1 avoided", monitor(), MESSAGES)]
        run(recovered)
        # Now both models refuse, and the list has nowhere left to go. The
        # sibling's refusal states its reset; haiku's above did not -- so one
        # memo ends up holding two cooldowns that differ by two orders of
        # magnitude, which is the whole of R10.
        stated_reset = int(time.time()) + 5 * 3600
        RESET_STATED["claude-haiku-4-5-20251001"] = stated_reset
        RATE_LIMITED.add("claude-haiku-4-5-20251001")
        exhausted = [("t1 exhausted", monitor(), MESSAGES)]
        run(exhausted)
        # Read while the cooldowns are still live, since that is the only time
        # the memo has anything to say.
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/healthz", timeout=2) as resp:
            memo = json.load(resp)
        # A count, not a list. `/healthz` takes no gateway key and the memo
        # holds every organization's cooldowns, so naming the models there
        # would tell anyone who can reach the port which orgs are in trouble
        # and on what. What this script could once assert about *which* model
        # sits on which deadline is no longer observable from outside the
        # process -- `crates/core/src/health.rs` owns those assertions now.
        models_down = memo.get("models_down", 0)
        hops = [model for _, model in RECEIVED[cold:]]
        steps += recovered + exhausted

        out = subprocess.run(
            [os.path.join(BIN, "router"), "--spool", spool, "tail", "-n", "40", "--json"],
            capture_output=True,
            text=True,
            check=True,
        )
        rows = sorted(
            (json.loads(line) for line in out.stdout.splitlines() if line.strip()), key=lambda r: r["received_at_ms"]
        )
        if len(rows) != len(steps):
            raise SystemExit(f"expected {len(steps)} captured rows, got {len(rows)}")

        labels = [label for label, _, _ in steps]
        row = dict(zip(labels, rows))
        # What the upstream was actually asked for. This is the ground truth: a
        # gateway that "supported" the routed id by forwarding the string would
        # look identical from the client's side, since the mock answers
        # anything. Only the name that arrived here tells the two apart.
        #
        # One call per step, which is what makes the positional pairing sound --
        # and is true only up to `cold`. From there a step can put two calls on
        # the wire, so the R9 phase reads `hops` instead, in order.
        served = dict(zip(labels, (model for _, model in RECEIVED[:cold])))

        print("\n── the session, as the upstream saw it ────────────")
        for label in labels[:cold]:
            print(f"     {label:<20} -> {served[label]}")
        for label, hop in zip(["t1 fell over", "", "t1 avoided", "t1 exhausted", ""], hops):
            print(f"     {label:<20} -> {hop}")

        print("\n── what inherits ─────────────────────────────────")
        failures += [
            not check(
                "a continuation serves on the turn's own model",
                served["continuation"] == "claude-sonnet-5" and row["continuation"].get("route_reason") == "inherited",
                "{} / {}".format(served["continuation"], row["continuation"].get("route_reason")),
            )
        ]
        failures += [
            not check(
                "and stays on that model, not the default",
                row["continuation"].get("route_model") == "claude-sonnet-5",
                str(row["continuation"].get("route_model")),
            )
        ]

        # R3's exit criterion. Both reference gateways send this to the cheapest
        # model unconditionally, which on this traffic is a cost *increase*.
        failures += [
            not check(
                "a suggestion call rides the developer's model",
                served["suggestion"] == "claude-sonnet-5" and row["suggestion"].get("route_reason") == "inherited",
                "{} / {}".format(served["suggestion"], row["suggestion"].get("route_reason")),
            )
        ]
        failures += [
            not check(
                "it was recognised as a suggestion, not guessed at",
                row["suggestion"].get("harness_prompt_kind") == "next_prompt_suggestion",
                str(row["suggestion"].get("harness_prompt_kind")),
            )
        ]
        # The mechanism the cost claim rests on, rather than a token count the
        # mock invented: the prefix table is keyed by (tenant, provider,
        # upstream model), so a suggestion routed anywhere else could not find
        # this entry at all.
        failures += [
            not check(
                "and so it finds the main thread's prefix",
                row["suggestion"].get("cache_warmth") == "warm",
                str(row["suggestion"].get("cache_warmth")),
            )
        ]

        failures += [
            not check(
                "count_tokens inherits and never decides",
                served["count_tokens"] == "claude-sonnet-5" and row["count_tokens"].get("route_reason") == "inherited",
                "{} / {}".format(served["count_tokens"], row["count_tokens"].get("route_reason")),
            )
        ]

        print("\n── what decides ──────────────────────────────────")
        # By this point the lineage is already on haiku, and this ask's rule
        # names haiku as well -- so there is nothing to move to and it holds. It
        # is still a *decision*, which is what the two assertions below separate
        # from an inherit. Getting this wrong in the other direction would be a
        # router that re-applies its own answer every turn and reports a fresh
        # decision each time.
        failures += [
            not check(
                "a developer's ask takes a decision of its own",
                (row["fresh ask"].get("signals") or {}).get("task_type") == "coding:explore"
                and row["fresh ask"].get("classifier_ms") is not None,
                "{} / {}".format(
                    (row["fresh ask"].get("signals") or {}).get("task_type"), row["fresh ask"].get("classifier_ms")
                ),
            )
        ]
        # One call answers both fields, so the column lands on exactly the rows
        # `task_type` lands on. Nothing routes on it yet -- this is the check
        # that the distribution the first complexity rule gets written from is
        # actually being recorded.
        failures += [
            not check(
                "and both halves of the label are persisted",
                (row["fresh ask"].get("signals") or {}).get("complexity") == COMPLEXITY,
                str((row["fresh ask"].get("signals") or {}).get("complexity")),
            )
        ]
        failures += [
            not check(
                "and a rule naming the model it is already on holds",
                served["fresh ask"] == "claude-haiku-4-5"
                and row["fresh ask"].get("route_reason") == "inherited"
                and row["fresh ask"].get("predicted_model") == "claude-haiku-4-5",
                "{} / {} / {}".format(
                    served["fresh ask"], row["fresh ask"].get("route_reason"), row["fresh ask"].get("predicted_model")
                ),
            )
        ]
        # The other half of the harness split. It reads a 125KB system prompt of
        # its own, identical every time, so one cache build on a cheap model pays
        # for hundreds of calls -- and it must not ride the developer's model.
        failures += [
            not check(
                "an own-lineage harness call does not ride the developer's",
                served["security monitor"] != "claude-sonnet-5",
                served["security monitor"],
            )
        ]
        failures += [
            not check(
                "it was recognised as the security monitor",
                row["security monitor"].get("harness_prompt_kind") == "security_monitor",
                str(row["security monitor"].get("harness_prompt_kind")),
            )
        ]

        print("\n── R5: the rules, on models that differ ──────────")
        # §7's largest single thing R5 has to get right. An own-lineage harness
        # call is never classified, so it reaches the rules with no `task_type`
        # and nothing a task rule could read -- 34% of captured requests, which
        # without a rule of their own would land on the default, which is Opus,
        # for the class that belongs on the cheapest model always.
        failures += [
            not check(
                "a security monitor reaches the upstream on haiku",
                served["security monitor"] == "claude-haiku-4-5"
                and row["security monitor"].get("route_model") == "claude-haiku-4-5"
                and row["security monitor"].get("route_reason") == "rule_matched",
                "{} / {} / {}".format(
                    served["security monitor"],
                    row["security monitor"].get("route_model"),
                    row["security monitor"].get("route_reason"),
                ),
            )
        ]
        failures += [
            not check(
                "and it paid for no classification to get there",
                (row["security monitor"].get("signals") or {}).get("task_type") is None
                and (row["security monitor"].get("signals") or {}).get("complexity") is None
                and row["security monitor"].get("classifier_ms") is None,
                "{} / {} / {}".format(
                    (row["security monitor"].get("signals") or {}).get("task_type"),
                    (row["security monitor"].get("signals") or {}).get("complexity"),
                    row["security monitor"].get("classifier_ms"),
                ),
            )
        ]
        # The kind §7 leaves without a rule on purpose. The default is the
        # *safe* list, and a compaction turn is exactly where guessing cheap is
        # expensive.
        failures += [
            not check(
                "a harness thread falls through to the default",
                served["harness thread"] == "claude-opus-5"
                and row["harness thread"].get("route_model") == "claude-opus-5",
                "{} / {}".format(served["harness thread"], row["harness thread"].get("route_model")),
            )
        ]
        failures += [
            not check(
                "and says `no_rule`, not `default_tier`",
                row["harness thread"].get("route_reason") == "no_rule",
                str(row["harness thread"].get("route_reason")),
            )
        ]
        failures += [
            not check(
                "it was recognised as Codex's own turn",
                row["harness thread"].get("harness_prompt_kind") == "harness_thread",
                str(row["harness thread"].get("harness_prompt_kind")),
            )
        ]

        print("\n── R5: the classifier moves a turn ───────────────")
        failures += [
            not check(
                "a plan ask escalates to t3, and escalation is never cost-gated",
                served["plan ask"] == "claude-opus-5"
                and (row["plan ask"].get("signals") or {}).get("task_type") == "coding:plan"
                and (row["plan ask"].get("signals") or {}).get("complexity") == COMPLEXITY
                and row["plan ask"].get("route_reason") == "rule_matched",
                "{} / {} / {} / {}".format(
                    served["plan ask"],
                    (row["plan ask"].get("signals") or {}).get("task_type"),
                    (row["plan ask"].get("signals") or {}).get("complexity"),
                    row["plan ask"].get("route_reason"),
                ),
            )
        ]
        failures += [
            not check(
                "the classifier ran on the request path and was charged for",
                row["plan ask"].get("classifier_ms") is not None and row["plan ask"].get("classifier_status") == "ok",
                "{} / {}".format(row["plan ask"].get("classifier_ms"), row["plan ask"].get("classifier_status")),
            )
        ]
        # Neither mock can see the other, so a classification that went through
        # the gateway would be captured as an extra row and the count guard
        # above would already have failed. This says the calls happened at all,
        # and only on the turns that pin.
        failures += [
            not check(
                "classifications went straight to the provider, not through us",
                len(CLASSIFIER_CALLS) == 5,
                f"{len(CLASSIFIER_CALLS)} calls",
            )
        ]

        print("\n── R5: the arithmetic, both directions ───────────")
        # The whole reason `predicted_model` exists: a hold records `inherited`,
        # exactly as an ordinary continuation does, so without this column an EV
        # hold and a mid-turn call are the same row.
        failures += [
            not check(
                "a downgrade that does not pay back holds on the incumbent",
                served["explore ask held"] == "claude-sonnet-5"
                and row["explore ask held"].get("route_reason") == "inherited",
                "{} / {}".format(served["explore ask held"], row["explore ask held"].get("route_reason")),
            )
        ]
        failures += [
            not check(
                "and records what it would have moved to",
                row["explore ask held"].get("predicted_model") == "claude-haiku-4-5",
                str(row["explore ask held"].get("predicted_model")),
            )
        ]
        failures += [
            not check(
                "it was classified -- the hold is the arithmetic, not a fall-through",
                (row["explore ask held"].get("signals") or {}).get("task_type") == "coding:explore"
                and (row["explore ask held"].get("signals") or {}).get("complexity") == COMPLEXITY,
                "{} / {}".format(
                    (row["explore ask held"].get("signals") or {}).get("task_type"),
                    (row["explore ask held"].get("signals") or {}).get("complexity"),
                ),
            )
        ]
        # Same rule, same target, same prefix -- a dearer incumbent is the only
        # thing that changed, and it is enough.
        failures += [
            not check(
                "a downgrade that does pay back is taken",
                served["explore ask moved"] == "claude-haiku-4-5"
                and row["explore ask moved"].get("route_reason") == "rule_matched",
                "{} / {}".format(served["explore ask moved"], row["explore ask moved"].get("route_reason")),
            )
        ]
        failures += [
            not check(
                "the held turn really was warm, or it proved nothing",
                row["explore ask held"].get("cache_warmth") == "warm",
                str(row["explore ask held"].get("cache_warmth")),
            )
        ]
        # And the hold above was priced against a target holding nothing, which
        # is what makes it comparable to the switch-back below. `0` rather than
        # null: the arithmetic ran and found no credit, which is a different
        # fact from never having asked.
        failures += [
            not check(
                "and it was priced against a target that held nothing",
                row["explore ask held"].get("target_prefix_tokens") == 0,
                str(row["explore ask held"].get("target_prefix_tokens")),
            )
        ]

        print("\n── R5: the target's own cache, on the way back ───")
        # §3's consequence worth exploiting, and for a while the one nothing
        # exploited: *warmth is a question about a model, not about a
        # conversation.* Same rule, same pair of models, same prefix as
        # `explore ask held` -- the only difference is that haiku is still
        # holding what it built earlier in this session, so there is no rebuild
        # to pay back and the identical turn comes out the other way.
        failures += [
            not check(
                "a downgrade back onto a warm target is taken, where the cold one held",
                served["explore ask switched back"] == "claude-haiku-4-5"
                and row["explore ask switched back"].get("route_reason") == "rule_matched",
                "{} / {}".format(
                    served["explore ask switched back"], row["explore ask switched back"].get("route_reason")
                ),
            )
        ]
        failures += [
            not check(
                "the incumbent it left really was warm, or it proved nothing",
                row["explore ask switched back"].get("cache_warmth") == "warm",
                str(row["explore ask switched back"].get("cache_warmth")),
            )
        ]
        # The credit itself, which is the only trace the target's probe leaves.
        # Without it a switch-back and an ordinary downgrade are the same row,
        # exactly as a hold and a continuation were before `predicted_model`.
        failures += [
            not check(
                "and the credit that moved it is recorded, not just its effect",
                row["explore ask switched back"].get("target_prefix_tokens") == 41928,
                str(row["explore ask switched back"].get("target_prefix_tokens")),
            )
        ]

        print("\n── R9: an option that refuses is retried, then avoided ──")
        # The whole sequence in one assertion, because the *shape* is the claim
        # and any of the three steps taking a different number of calls would be
        # a different feature. Read down: two calls (refused, retried), one call
        # (avoided at decision time), two calls (retried once more and out).
        failures += [
            not check(
                "one hop on the way out, one call once the memo knows, never a walk",
                hops
                == [
                    "claude-haiku-4-5",
                    "claude-haiku-4-5-20251001",
                    "claude-haiku-4-5-20251001",
                    "claude-haiku-4-5-20251001",
                    "claude-haiku-4-5",
                ],
                " ".join(hops),
            )
        ]
        # R9's point, stated from the only side that matters: the developer's
        # turn did not fail. Under R8 this was a 429 and the client's own backoff
        # was the second attempt -- which on Claude Code means a visible stall
        # and, because the retry lands on a fresh decision, no guarantee it goes
        # anywhere better.
        failures += [
            not check(
                "the client never sees the refusal it was retried out of",
                "t1 fell over" not in REFUSED and row["t1 fell over"].get("status") == 200,
                "{} / {}".format(REFUSED.get("t1 fell over"), row["t1 fell over"].get("status")),
            )
        ]
        # One client request, one row (§4.4) -- and this is the row, naming the
        # model that answered. `len(rows) == len(steps)` above is the other half
        # of that claim: three steps left three rows, not five.
        failures += [
            not check(
                "the row names the sibling that served, from the same list",
                row["t1 fell over"].get("route_model") == "claude-haiku-4-5-backup",
                str(row["t1 fell over"].get("route_model")),
            )
        ]
        # §8: a routing decision that fails silently is worse than one that fails
        # loudly. Without these columns a successful failover is indistinguishable
        # from a config where the backup was simply the cheaper option -- the
        # feature would hide exactly the outage it exists to survive.
        failures += [
            not check(
                "and says what it stepped over, what that answered, and what it cost",
                row["t1 fell over"].get("route_reason") == "fell_back_in_tier"
                and row["t1 fell over"].get("predicted_model") == "claude-haiku-4-5"
                and row["t1 fell over"].get("failover_status") == 429
                and row["t1 fell over"].get("failover_ms") is not None,
                "{} / {} / {} / {}ms".format(
                    row["t1 fell over"].get("route_reason"),
                    row["t1 fell over"].get("predicted_model"),
                    row["t1 fell over"].get("failover_status"),
                    row["t1 fell over"].get("failover_ms"),
                ),
            )
        ]
        # The retry is charged to the gateway, where the classifier's wait
        # already goes, so `dispatch_ms + upstream_ttft_ms = ttft_ms` survives a
        # failover. Charging it to the upstream instead would keep the identity
        # and report the model that *answered* as slow.
        failures += [
            not check(
                "the refused round trip is inside dispatch, not the upstream's time",
                row["t1 fell over"].get("failover_ms") is not None
                and row["t1 fell over"].get("dispatch_ms") is not None
                and row["t1 fell over"]["dispatch_ms"] >= row["t1 fell over"]["failover_ms"],
                "dispatch {}ms >= failover {}ms".format(
                    row["t1 fell over"].get("dispatch_ms"), row["t1 fell over"].get("failover_ms")
                ),
            )
        ]
        # The reason the memo exists rather than the retry alone (§3.2). One
        # request pays for the discovery; every request after it avoids the
        # option at decision time, for free -- and leaves a clean row, with no
        # failover columns on it, because nothing was refused.
        failures += [
            not check(
                "the next one is avoided at decision time, with no round trip spent",
                row["t1 avoided"].get("route_model") == "claude-haiku-4-5-backup"
                and row["t1 avoided"].get("route_reason") == "fell_back_in_tier"
                and row["t1 avoided"].get("failover_ms") is None
                and row["t1 avoided"].get("failover_status") is None,
                "{} / {} / {}".format(
                    row["t1 avoided"].get("route_reason"),
                    row["t1 avoided"].get("failover_ms"),
                    row["t1 avoided"].get("failover_status"),
                ),
            )
        ]

        # R10. Both models refused seconds apart and both are in the memo --
        # which is now all this script can see of it.
        #
        # It used to read the two deadlines back and assert they differed by
        # two orders of magnitude, because one refusal said when it recovers
        # and the other did not. `/healthz` stopped naming them when the memo
        # became multi-tenant, so what survives here is the half that still
        # needs a live gateway: two refusals, marked through the real request
        # path, land as two live cooldowns rather than one shared entry or
        # none. That the *durations* come from the stated reset is asserted
        # against the memo directly, in `health.rs`, where the deadline can be
        # read without publishing it.
        #
        # `stated_reset` is still set above because the mock has to send the
        # header for the gateway to have anything to honour -- the refusal it
        # shapes is the input here, not the expectation.
        print("\n── R10: two refusals, marked seconds apart, are both live ──")
        print("     models_down {}   orgs_degraded {}".format(models_down, memo.get("orgs_degraded")))
        failures += [
            not check("both refusals are being routed around at once", models_down == 2, f"{models_down} down")
        ]
        # And the count is the *only* thing it said. An unauthenticated
        # endpoint that names a model names a tenant's trouble; this catches a
        # field added back later by someone who wanted the detail here again.
        leaked = [
            name for name in ("claude-haiku-4-5", "claude-haiku-4-5-backup", "self-hosted") if name in json.dumps(memo)
        ]
        failures += [not check("and healthz named nothing while doing it", not leaked, ", ".join(leaked))]
        # R7's half, and the prerequisite for everything above it: a refused
        # routed request used to return early and leave nothing behind, so the
        # one failure class this feature targets was the one class with no rows.
        # It is reached here only once the list has genuinely run out.
        failures += [
            not check(
                "a refusal with nowhere left to go reaches the client",
                REFUSED.get("t1 exhausted") == 429,
                str(REFUSED.get("t1 exhausted")),
            )
        ]
        failures += [
            not check(
                "and leaves a row naming the option that refused",
                row["t1 exhausted"].get("status") == 429
                and row["t1 exhausted"].get("route_model") == "claude-haiku-4-5",
                "{} / {}".format(row["t1 exhausted"].get("status"), row["t1 exhausted"].get("route_model")),
            )
        ]

        print("\n── the pin says what the request path found ──────")
        # Not what the capture task finds later, asking about the same instant
        # from the other side of a queue -- that read can see a write the
        # request missed, and would report a decision as found that nothing was
        # served on.
        failures += [
            not check(
                "an inheriting row records the decision it used",
                row["continuation"].get("pin_hit") is True
                and row["continuation"].get("pin_model") == "claude-sonnet-5",
                "{} / {}".format(row["continuation"].get("pin_hit"), row["continuation"].get("pin_model")),
            )
        ]
        failures += [
            not check(
                "the named opening records no routing decision",
                row["named opening"].get("route_reason") is None and row["named opening"].get("route_model") is None,
                str(row["named opening"].get("route_reason")),
            )
        ]
        failures += [
            not check(
                "model_requested still says what the client sent",
                row["continuation"].get("model_requested") == "tuneloop-auto",
                str(row["continuation"].get("model_requested")),
            )
        ]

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
        auto_ms = [row[label].get("dispatch_ms") for label in ("continuation", "suggestion")]
        print(
            "     cold start {}ms   named {}ms   auto {}".format(
                row["named opening"].get("dispatch_ms"), named_ms, ", ".join(f"{ms}ms" for ms in auto_ms)
            )
        )
        failures += [
            not check(
                "the verbatim relay is still under a millisecond",
                named_ms is not None and named_ms < 1,
                f"{named_ms}ms",
            )
        ]
        # Deliberately an order-of-magnitude bound rather than a tight one. What
        # it is there to catch is a *blocking call* appearing on the routed
        # path -- the failure mode that would not crash and would not look
        # wrong, only cost every developer a visible pause at the moment they
        # are watching for a first token. The parse itself is reported above
        # and is single-digit milliseconds; §4's tail scanner is the answer if
        # that ever stops being true, and this is the number that would say so.
        failures += [
            not check(
                "the routed path added no blocking call",
                all(ms is not None and ms < 50 for ms in auto_ms),
                f"{auto_ms}",
            )
        ]

        # ── the 1M beta, on a ladder where one rung cannot hold it ──
        #
        # A `tuneloop-auto[1m]` session attaches `context-1m-2025-08-07` to
        # every request whatever the turn weighs, so the router is free to send
        # a trivial one to t1 -- and t1 is the one model here with a 200K
        # window. Anthropic answers that pairing with a 400, which is what this
        # phase exists to make impossible.
        #
        # The unit tests in `headers.rs` prove the removal; only this proves the
        # *plumbing* -- config to `Resolved::capabilities` to the wire. A lookup
        # keyed on the wrong id would pass every one of those and still ship the
        # header.
        print("\n── the 1M beta, against a 200K rung ──────────────")
        RATE_LIMITED.clear()
        beta_start = len(RECEIVED)
        # `coding:explore` routes to haiku, `coding:plan` to opus -- two of the
        # rules in this config. Same session, same beta list, different model.
        post(
            turn("tuneloop-auto", ask("what does this repo do")),
            path=MESSAGES,
            extra_headers={"anthropic-beta": SESSION_BETAS},
        )
        post(
            turn("tuneloop-auto", ask(PLAN_MARKER + ": now lay out the whole migration")),
            path=MESSAGES,
            extra_headers={"anthropic-beta": SESSION_BETAS},
        )
        time.sleep(0.3)

        landed = list(zip((model for _, model in RECEIVED[beta_start:]), BETAS_SEEN[beta_start:]))
        for model, betas in landed:
            print("     {:<24} {}".format(model, LONG_CONTEXT_BETA if LONG_CONTEXT_BETA in betas else "(beta removed)"))

        small = [betas for model, betas in landed if model == "claude-haiku-4-5"]
        large = [betas for model, betas in landed if model == "claude-opus-5"]

        failures += [
            not check(
                "the beta never reaches the model that cannot hold it",
                bool(small) and all(LONG_CONTEXT_BETA not in betas for betas in small),
                f"t1 saw {small}",
            )
        ]
        # The removal has to be surgical. A session carrying this beta carries
        # a dozen the model *does* support, and dropping the header wholesale
        # would trade one 400 for a set of quietly missing features.
        failures += [
            not check(
                "and every other beta in the list still does",
                bool(small)
                and all(
                    {"claude-code-20250219", "oauth-2025-04-20", "effort-2025-11-24"} <= set(betas) for betas in small
                ),
                f"{len(small[0]) if small else 0} kept",
            )
        ]
        # The other half, and the one that would make this a cost regression if
        # it failed: a model with no declared window keeps the beta, so `[1m]`
        # still means something once the router escalates.
        failures += [
            not check(
                "the model that can hold it still gets it",
                bool(large) and all(LONG_CONTEXT_BETA in betas for betas in large),
                "t3 saw {}".format(LONG_CONTEXT_BETA if large and LONG_CONTEXT_BETA in large[0] else "nothing"),
            )
        ]
    finally:
        proc.terminate()
        proc.wait(timeout=5)
        mock.shutdown()
        brain.shutdown()

    total = len(failures)
    bad = sum(failures)
    print(f"\n{total - bad}/{total} checks passed")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
