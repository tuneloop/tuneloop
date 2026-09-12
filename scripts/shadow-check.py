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
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "target/release")
PORT = 4337

# Long enough to clear a real provider's minimum cacheable prefix, so the
# fixtures stay representative of what a harness actually sends.
SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI. " * 200
MONITOR_PROMPT = "You are a security monitor for autonomous AI coding agents.\n"
PREFIX_TOKENS = 41928


class CachingAnthropic(BaseHTTPRequestHandler):
    """Reports cache counts the way Anthropic does: built once, read after."""

    protocol_version = "HTTP/1.1"
    built = set()

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))

        if self.path.endswith("/count_tokens"):
            return self.reply({"input_tokens": 100})

        # The cacheable prefix is everything through the marked system block,
        # which is what the gateway's own anchor covers. Keyed by model as well,
        # because a provider's cache is per model and a mock that ignored that
        # would make the model half of the gateway's key untestable.
        marked = [b for b in body.get("system", []) if isinstance(b, dict)]
        digest = hashlib.sha256(
            json.dumps([body.get("model"), [b.get("text") for b in marked]],
                       sort_keys=True).encode()
        ).hexdigest()
        anchored = any(b.get("cache_control") for b in marked)

        usage = {"input_tokens": 12, "output_tokens": 5,
                 "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
        if anchored:
            if digest in CachingAnthropic.built:
                usage["cache_read_input_tokens"] = PREFIX_TOKENS
            else:
                usage["cache_creation_input_tokens"] = PREFIX_TOKENS
                CachingAnthropic.built.add(digest)

        self.reply({"id": "msg_shadow", "type": "message", "role": "assistant",
                    "model": body.get("model", "claude-haiku-4-5"),
                    "content": [{"type": "text", "text": "ok"}],
                    "stop_reason": "end_turn", "usage": usage})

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


def post(payload, path="/v1/messages"):
    request = urllib.request.Request(
        "http://127.0.0.1:{}{}".format(PORT, path),
        data=json.dumps(payload).encode(),
        headers={"content-type": "application/json",
                 "x-api-key": "tl_sk_shadowcheck",
                 "anthropic-version": "2023-06-01",
                 "user-agent": "claude-cli/2.1.263 (external, cli)"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read())


def main():
    mock = HTTPServer(("127.0.0.1", 0), CachingAnthropic)
    upstream_port = mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    spool = tempfile.mkdtemp(prefix="tlr-shadow-")
    config = os.path.join(spool, "config.yaml")
    with open(config, "w") as f:
        f.write("""providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: http://127.0.0.1:{}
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
""".format(upstream_port))

    env = dict(os.environ)
    env.update({
        "ROUTER_BIND": "127.0.0.1:{}".format(PORT),
        "ROUTER_CONFIG": config,
        "ROUTER_SPOOL_DIR": spool,
        "ROUTER_API_KEYS": "tl_sk_shadowcheck",
        "MOCK_ANTHROPIC_KEY": "sk-mock-upstream-key",
        "RUST_LOG": "warn",
    })
    env.pop("DATABASE_URL", None)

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

        base = {"model": "claude-haiku-4-5", "max_tokens": 16, "system": system()}

        # 1. A developer's ask on a prefix nobody has built.
        post(dict(base, messages=[
            {"role": "user", "content": [{"type": "text", "text": "add a retry"}]}]))
        # 2. The tool loop the ask set off.
        post(dict(base, messages=[
            {"role": "user", "content": [{"type": "text", "text": "add a retry"}]},
            {"role": "assistant", "content": [
                {"type": "tool_use", "id": "t1", "name": "bash", "input": {}}]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}]))
        # 3. A second ask, same prefix -- now warm.
        post(dict(base, messages=[
            {"role": "user", "content": [{"type": "text", "text": "now ship it"}]}]))
        # 4. The security monitor, on a lineage of its own.
        post({"model": "claude-haiku-4-5", "max_tokens": 64,
              "system": system(text=MONITOR_PROMPT),
              "messages": [{"role": "user", "content": "<transcript></transcript>"}]})
        # 5. count_tokens, which carries the whole conversation and is not a turn.
        post(dict(base, messages=[
            {"role": "user", "content": [{"type": "text", "text": "add a retry"}]}]),
            path="/v1/messages/count_tokens")

        # 6. The same prefix under a second gateway name for the same model.
        post(dict(base, model="shadow-haiku", messages=[
            {"role": "user", "content": [{"type": "text", "text": "and again"}]}]))

        time.sleep(0.6)  # the record is emitted on body drop

        out = subprocess.run(
            [os.path.join(BIN, "router"), "--spool", spool, "tail", "-n", "20", "--json"],
            capture_output=True, text=True, check=True)
        records = [json.loads(line) for line in out.stdout.splitlines() if line.strip()]
        if len(records) < 6:
            raise SystemExit("expected 6 records, captured {}".format(len(records)))
        ask, loop, second, monitor, counted, aliased = records[-6:]

        print("\n── which requests carry a decision ────────────────")
        failures += [not check("a typed ask is the developer's turn",
                               ask.get("turn_kind") == "user", str(ask.get("turn_kind")))]
        failures += [not check("the tool loop it set off is not",
                               loop.get("turn_kind") == "continuation",
                               str(loop.get("turn_kind")))]
        failures += [not check("the monitor is the harness talking to itself",
                               monitor.get("harness_prompt_kind") == "security_monitor",
                               str(monitor.get("harness_prompt_kind")))]
        failures += [not check("count_tokens is not a turn at all",
                               counted.get("turn_kind") is None,
                               str(counted.get("turn_kind")))]

        print("\n── what the table predicted, against what happened ─")
        # The first ask builds the prefix, so nothing could have been warm --
        # and this is the assertion that fails if probe ran after observe.
        failures += [not check("a prefix nobody built reads cold",
                               ask.get("cache_warmth") == "cold",
                               "{} (provider built {})".format(
                                   ask.get("cache_warmth"),
                                   ask.get("usage", {}).get("cache_creation_tokens")))]
        failures += [not check("the next ask on it reads warm",
                               second.get("cache_warmth") == "warm",
                               str(second.get("cache_warmth")))]
        failures += [not check("and predicts the prefix the provider reported",
                               second.get("cache_prefix_tokens") == PREFIX_TOKENS,
                               "{} predicted, {} read".format(
                                   second.get("cache_prefix_tokens"),
                                   second.get("usage", {}).get("cache_read_tokens")))]
        # The monitor has its own system prompt, so it shares no lineage with
        # the developer's thread -- which is what makes it cheap to move.
        failures += [not check("the monitor's own lineage starts cold",
                               monitor.get("cache_warmth") == "cold",
                               str(monitor.get("cache_warmth")))]

        print("\n── the key is the upstream's identity, not ours ───")
        failures += [not check("an alias of the same model shares its cache",
                               aliased.get("cache_warmth") == "warm",
                               "{} asked, {} served, {}".format(
                                   aliased.get("model_requested"),
                                   aliased.get("model_upstream"),
                                   aliased.get("cache_warmth")))]

        print("\n── the prediction is scoreable on its own row ─────")
        for name, r in (("first ask", ask), ("second ask", second), ("alias", aliased)):
            observed = r.get("usage", {}).get("cache_read_tokens", 0) > 0
            predicted = r.get("cache_warmth") == "warm"
            failures += [not check("{} agrees with the provider".format(name),
                                   predicted == observed,
                                   "predicted {}, observed {}".format(
                                       r.get("cache_warmth"),
                                       "warm" if observed else "cold"))]

        print("\n── nothing was routed differently ─────────────────")
        failures += [not check("every request served the model asked for",
                               all(r.get("model_upstream") == "claude-haiku-4-5"
                                   for r in records[-6:]), "shadow means shadow")]
        failures += [not check("no classifier ran",
                               all(r.get("classifier_ms") is None for r in records[-6:]))]
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
        mock.shutdown()

    bad = sum(1 for f in failures if f)
    print("\n{} checks, {} failed".format(len(failures), bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
