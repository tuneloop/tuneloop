#!/usr/bin/env python3
"""The routing shadow, checked end to end against a mock that caches.

The shadow columns are the evidence a routing rule will eventually be written
against, and a mis-wired one does not fail -- it reports a plausible number.
Two failures in particular are silent:

    probing after observing       every request reads its own entry: 100% warm
    keying on the client's name   two aliases of one model never meet: 0% warm

So this drives a real gateway against an upstream that caches the way Anthropic
does -- a prefix is built once and read thereafter -- and asserts that the
prediction on each record matches what the mock then reported on that same
record. The mock is the point: a localhost upstream that always reports zero
cache tokens would make both failures above look identical to success.

Usage:  scripts/shadow-check.py       (run cargo build --release first)
"""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gateway  # noqa: E402  -- the path has to be set first

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "target/release")
gateway.use(BIN)
PORT = 4337

# Long enough to clear a real provider's minimum cacheable prefix, so the
# fixtures stay representative of what a harness actually sends.
SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI. " * 200
MONITOR_PROMPT = "You are a security monitor for autonomous AI coding agents.\n"

# What the mock says one position is worth. The system prompt is the bulk of a
# real prefix, so it carries most of it and each message block adds a little --
# which is the point: a prefix's size has to *depend on where it ends*, or the
# per-key token count this check exists to verify cannot be wrong.
SYSTEM_TOKENS = 41928
BLOCK_TOKENS = 500
WINDOW = 20
RUNS = ("tool_use", "tool_result")


def positions(body):
    """Anthropic's position list: tools, system, then one per content block,
    with consecutive tool_use and tool_result runs collapsed to one.

    Returns [(text_key, marked, cumulative_tokens)].
    """
    flat = []
    for tool in body.get("tools") or []:
        flat.append((repr(tool), "tool", "cache_control" in tool, BLOCK_TOKENS))
    sysv = body.get("system")
    if isinstance(sysv, str):
        flat.append((sysv, "text", False, SYSTEM_TOKENS))
    elif isinstance(sysv, list):
        for block in sysv:
            flat.append((block.get("text", ""), block.get("type", "?"), "cache_control" in block, SYSTEM_TOKENS))
    for message in body.get("messages") or []:
        content = message.get("content")
        role = message.get("role", "")
        if isinstance(content, str):
            flat.append((role + ":" + content, "text", "cache_control" in message, BLOCK_TOKENS))
        elif isinstance(content, list):
            for i, block in enumerate(content):
                key = (role + ":" if i == 0 else "") + json.dumps(
                    {k: v for k, v in block.items() if k != "cache_control"}, sort_keys=True
                )
                flat.append((key, block.get("type", "?"), "cache_control" in block, BLOCK_TOKENS))

    out, previous = [], None
    for key, kind, marked, tokens in flat:
        if kind in RUNS and kind == previous and out:
            prior_key, prior_marked, prior_tokens = out[-1]
            out[-1] = (prior_key + key, prior_marked or marked, prior_tokens + tokens)
        else:
            running = out[-1][2] if out else 0
            out.append((key, marked, running + tokens))
        previous = kind

    # Make each entry's key the cumulative prefix, not just its own block.
    cumulative, prefix = [], ""
    for key, marked, tokens in out:
        prefix += key
        cumulative.append((hashlib.sha256(prefix.encode()).hexdigest(), marked, tokens))
    return cumulative


def lookup(model, pos, built):
    """Anthropic's backward walk: from the last breakpoint, back over WINDOW
    positions, resuming at any earlier breakpoint. Returns the tokens of the
    first prefix already built, or None.

    This is the mechanism the gateway now emulates, so the mock has to have it.
    A mock that only ever matched at an exact fixed position would report warm
    or cold for reasons unrelated to what a provider does, and every assertion
    below would be measuring the mock.
    """
    marks = [i for i, p in enumerate(pos) if p[1]]
    if not marks:
        return None
    seen, start = set(), marks[-1]
    while True:
        low = max(0, start - WINDOW + 1)
        for i in range(min(start, len(pos) - 1), low - 1, -1):
            if i in seen:
                continue
            seen.add(i)
            if (model, pos[i][0]) in built:
                return pos[i][2]
        earlier = [m for m in marks if m < low]
        if not earlier:
            return None
        start = earlier[-1]


class CachingAnthropic(BaseHTTPRequestHandler):
    """Reports cache counts the way Anthropic does: written at the last
    breakpoint, found by walking backward from it."""

    protocol_version = "HTTP/1.1"
    built = set()

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))

        if self.path.endswith("/count_tokens"):
            return self.reply({"input_tokens": 100})

        # Keyed by model as well as by prefix, because a provider's cache is
        # per model and a mock that ignored that would make the model half of
        # the gateway's key untestable.
        model = body.get("model")
        pos = positions(body)
        marks = [i for i, p in enumerate(pos) if p[1]]

        usage = {"input_tokens": 12, "output_tokens": 5, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
        if marks:
            tip = pos[marks[-1]]
            found = lookup(model, pos, CachingAnthropic.built)
            if found is not None:
                # Read what was already there, and extend to this breakpoint.
                usage["cache_read_input_tokens"] = found
                usage["cache_creation_input_tokens"] = tip[2] - found
            else:
                usage["cache_creation_input_tokens"] = tip[2]
            # A write happens at every breakpoint the request declares.
            for i in marks:
                CachingAnthropic.built.add((model, pos[i][0]))

        self.reply(
            {
                "id": "msg_shadow",
                "type": "message",
                "role": "assistant",
                "model": body.get("model", "claude-haiku-4-5"),
                "content": [{"type": "text", "text": "ok"}],
                "stop_reason": "end_turn",
                "usage": usage,
            }
        )

    def reply(self, payload):
        raw = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
        self.wfile.flush()


def check(label, ok, detail=""):
    print("[{}] {:<48} {}".format(" ok " if ok else "FAIL", label, detail))
    return ok


def system(marked=True, text=None):
    block = {"type": "text", "text": text or SYSTEM_PROMPT}
    if marked:
        block["cache_control"] = {"type": "ephemeral"}
    return [{"type": "text", "text": "x-anthropic-billing-header: cc_version=2.1.263;"}, block]


# The minted key, set once the gateway has been provisioned.
#
# A module-level binding because the request helpers below are module-level and
# the key is no longer a constant anybody can write down: it is minted against
# an organization at the start of the run, and only then does anything know it.
KEY = None


def post(payload, path="/v1/messages"):
    request = urllib.request.Request(
        f"http://127.0.0.1:{PORT}{path}",
        data=json.dumps(payload).encode(),
        headers={
            "content-type": "application/json",
            "x-api-key": KEY,
            "anthropic-version": "2023-06-01",
            "user-agent": "claude-cli/2.1.263 (external, cli)",
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read())


def main():
    # Threaded: the mocks speak HTTP/1.1 keep-alive, and a single-threaded server
    # serves one connection until the client closes it. A request the gateway
    # sends on a second pooled connection would wait behind an idle first one.
    mock = ThreadingHTTPServer(("127.0.0.1", 0), CachingAnthropic)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-shadow-")
    config = f"""providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{upstream_port}
    api_key_env: MOCK_ANTHROPIC_KEY
    models:
      - claude-haiku-4-5
      # A second gateway name for the same upstream model. One cache upstream,
      # so the shadow table has to treat them as one -- which it only does if
      # the key is built from what was resolved rather than from what was asked
      # for.
      - id: shadow-haiku
        upstream_id: claude-haiku-4-5
      - "claude-*"
"""

    env = dict(os.environ)
    env.update(
        {
            "ROUTER_BIND": f"127.0.0.1:{PORT}",
            "ROUTER_SPOOL_DIR": spool,
            "MOCK_ANTHROPIC_KEY": "sk-mock-upstream-key",
            "RUST_LOG": "warn",
        }
    )

    org = gateway.org_id("shadowcheck")
    key, env = gateway.provision(config, org, env)
    global KEY
    KEY = key

    proc = gateway.start(env, PORT)
    failures = []
    try:
        base = {"model": "claude-haiku-4-5", "max_tokens": 16, "system": system()}

        # One session, appending -- which is what Claude Code actually sends.
        # The sliding breakpoint rides the last message and every earlier one
        # sheds its marker, so each turn's tip is a position no request has
        # asked about before. A turn reads warm only by walking back.
        def marked(text, kind="text", **extra):
            return dict({"type": kind, "text": text, "cache_control": {"type": "ephemeral"}}, **extra)

        turn_1 = [{"role": "user", "content": [marked("add a retry")]}]
        # 1. A developer's ask on a prefix nobody has built.
        post(dict(base, messages=turn_1))

        turn_2 = [
            {"role": "user", "content": [{"type": "text", "text": "add a retry"}]},
            {"role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "bash", "input": {}}]},
            {
                "role": "user",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": "t1",
                        "content": "ok",
                        "cache_control": {"type": "ephemeral"},
                    }
                ],
            },
        ]
        # 2. The tool loop the ask set off.
        post(dict(base, messages=turn_2))

        turn_3 = turn_2[:-1] + [
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]},
            {"role": "assistant", "content": [{"type": "text", "text": "done"}]},
            {"role": "user", "content": [marked("now ship it")]},
        ]
        # 3. A second ask on the conversation so far -- now warm.
        post(dict(base, messages=turn_3))

        # 4. The security monitor, on a lineage of its own.
        post(
            {
                "model": "claude-haiku-4-5",
                "max_tokens": 64,
                "system": system(text=MONITOR_PROMPT),
                "messages": [{"role": "user", "content": "<transcript></transcript>"}],
            }
        )
        # 5. count_tokens, which carries the whole conversation and is not a turn.
        post(dict(base, messages=turn_1), path="/v1/messages/count_tokens")

        # 6. The same conversation under a second gateway name for the same
        #    model, continuing from turn 3.
        turn_6 = turn_3[:-1] + [
            {"role": "user", "content": [{"type": "text", "text": "now ship it"}]},
            {"role": "assistant", "content": [{"type": "text", "text": "shipped"}]},
            {"role": "user", "content": [marked("and again")]},
        ]
        post(dict(base, model="shadow-haiku", messages=turn_6))

        # 7. A DIFFERENT session on the same machine: same system prompt, a
        #    conversation of its own. The system prefix really is warm at the
        #    provider -- it was built by the session above -- and this request
        #    must still read cold, because nothing we wrote describes it.
        #
        #    This is the case that discriminates. Writing the request's total to
        #    every anchor, as the table used to, leaves the shared system anchor
        #    holding the *other* session's conversation length; this request
        #    matches it and gets priced against a conversation it has no part
        #    in. Every other check here passes under that bug.
        post(dict(base, messages=[{"role": "user", "content": [marked("unrelated: fix the flaky test")]}]))

        time.sleep(0.6)  # the record is emitted on body drop

        out = subprocess.run(
            [os.path.join(BIN, "router"), "--spool", spool, "tail", "-n", "20", "--json"],
            capture_output=True,
            text=True,
            check=True,
        )
        records = [json.loads(line) for line in out.stdout.splitlines() if line.strip()]
        if len(records) < 7:
            raise SystemExit(f"expected 7 records, captured {len(records)}")
        ask, loop, second, monitor, counted, aliased, stranger = records[-7:]

        print("\n── which requests carry a decision ────────────────")
        failures += [
            not check("a typed ask is the developer's turn", ask.get("turn_kind") == "user", str(ask.get("turn_kind")))
        ]
        failures += [
            not check(
                "the tool loop it set off is not", loop.get("turn_kind") == "continuation", str(loop.get("turn_kind"))
            )
        ]
        failures += [
            not check(
                "the monitor is the harness talking to itself",
                monitor.get("harness_prompt_kind") == "security_monitor",
                str(monitor.get("harness_prompt_kind")),
            )
        ]
        failures += [
            not check(
                "count_tokens is not a turn at all", counted.get("turn_kind") is None, str(counted.get("turn_kind"))
            )
        ]

        print("\n── what the table predicted, against what happened ─")
        # The first ask builds the prefix, so nothing could have been warm --
        # and this is the assertion that fails if probe ran after observe.
        failures += [
            not check(
                "a prefix nobody built reads cold",
                ask.get("cache_warmth") == "cold",
                "{} (provider built {})".format(
                    ask.get("cache_warmth"), ask.get("usage", {}).get("cache_creation_tokens")
                ),
            )
        ]
        failures += [
            not check(
                "the next ask on it reads warm", second.get("cache_warmth") == "warm", str(second.get("cache_warmth"))
            )
        ]
        # Not "warm" but *how much* -- and to the token. The count is a property
        # of the key now, so the figure the table hands back has to be the size
        # of the prefix the provider actually found, not of the request that
        # last wrote there. Writing one request's total to every anchor passes
        # the warm/cold check above and fails this one. See migration 015.
        failures += [
            not check(
                "and predicts the prefix the provider reported",
                second.get("cache_prefix_tokens") == second.get("usage", {}).get("cache_read_tokens"),
                "{} predicted, {} read".format(
                    second.get("cache_prefix_tokens"), second.get("usage", {}).get("cache_read_tokens")
                ),
            )
        ]
        # The monitor has its own system prompt, so it shares no lineage with
        # the developer's thread -- which is what makes it cheap to move.
        failures += [
            not check(
                "the monitor's own lineage starts cold",
                monitor.get("cache_warmth") == "cold",
                str(monitor.get("cache_warmth")),
            )
        ]

        print("\n── the key is the upstream's identity, not ours ───")
        failures += [
            not check(
                "an alias of the same model shares its cache",
                aliased.get("cache_warmth") == "warm",
                "{} asked, {} served, {}".format(
                    aliased.get("model_requested"), aliased.get("model_upstream"), aliased.get("cache_warmth")
                ),
            )
        ]

        print("\n── a shared preamble is not a shared conversation ──")
        # The discriminating case, and the only one here that fails under the
        # bug migration 015 describes. A second session on the same machine
        # sends the same system prompt, so the provider genuinely reads warm on
        # it -- note the observed figure below is non-zero. What this request
        # must not do is inherit the *other* session's conversation length.
        #
        # Under write-to-every-anchor the shared system digest holds that
        # length, this request matches it, and a downgrade gets priced against
        # a conversation it has no part in. Under tip-only writing the system
        # anchor is never written at all, so the answer is cold.
        failures += [
            not check(
                "a fresh session is not priced against another's",
                stranger.get("cache_warmth") == "cold" and stranger.get("cache_prefix_tokens") is None,
                "{} / {} predicted, provider read {}".format(
                    stranger.get("cache_warmth"),
                    stranger.get("cache_prefix_tokens"),
                    stranger.get("usage", {}).get("cache_read_tokens"),
                ),
            )
        ]
        # And the cost of that: §4.4's deliberate under-report. The provider is
        # holding the system prefix and we say cold. A false cold buys one
        # rebuild; a false warm holds a conversation against a prefix that is
        # not there. This asserts the loss is in the safe direction, so that a
        # future change moving it to the other one fails here.
        failures += [
            not check(
                "  and the miss is an under-report, not an over-",
                (stranger.get("cache_prefix_tokens") or 0) <= stranger.get("usage", {}).get("cache_read_tokens", 0),
                "§4.4's accepted coverage loss",
            )
        ]

        print("\n── the prediction is scoreable on its own row ─────")
        for name, r in (("first ask", ask), ("second ask", second), ("alias", aliased)):
            observed = r.get("usage", {}).get("cache_read_tokens", 0) > 0
            predicted = r.get("cache_warmth") == "warm"
            failures += [
                not check(
                    f"{name} agrees with the provider",
                    predicted == observed,
                    "predicted {}, observed {}".format(r.get("cache_warmth"), "warm" if observed else "cold"),
                )
            ]

        print("\n── nothing was routed differently ─────────────────")
        failures += [
            not check(
                "every request served the model asked for",
                all(r.get("model_upstream") == "claude-haiku-4-5" for r in records[-7:]),
                "shadow means shadow",
            )
        ]
        failures += [not check("no classifier ran", all(r.get("classifier_ms") is None for r in records[-7:]))]
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
        mock.shutdown()

    bad = sum(1 for f in failures if f)
    print(f"\n{len(failures)} checks, {bad} failed")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
