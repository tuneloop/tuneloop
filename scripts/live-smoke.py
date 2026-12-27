#!/usr/bin/env python3
"""Real requests, through a real gateway, to real providers.

Every other check in this directory stands a mock upstream up, and that is the
right default: a mock can assert what the gateway *sent*. What it cannot say is
whether the provider accepts it -- whether Gemini takes the tool schema Claude
Code writes, whether Together's GLM answers a second turn after a tool call,
whether Bedrock takes the `max_tokens` Claude Code asks for from a model with
an 8K output limit. This is the check that answers those, and it costs money,
so it is never run by anything but a person.

Keys come from the environment, by name, and are sealed by `router publish`
exactly as `gateway.py` does for the mocks: nothing here reads or prints one.

    # Export API keys for the providers you want to test (or source a local .env).
    cargo build
    TUNELOOP_TEST_DATABASE_URL=postgres://$USER@127.0.0.1:5432/tuneloop_check \\
        python3 scripts/live-smoke.py [--provider together] [--model glm-5.3] [--bedrock-region us-east-1]

A provider whose variables are unset is skipped and says so. Each model gets:

* a one-line streaming turn from each client wire it can be reached on --
  Anthropic Messages (Claude Code, pi) and Responses (Codex), the second at
  Codex's default `medium` effort;
* the same turn over Messages at the `max_tokens` Claude Code sends, which is
  past some models' output limit: a host that refuses it rather than capping
  fails every Claude Code turn;
* a two-turn tool call over Messages: the model is made to call a tool, and the
  result is sent back. Most adapter bugs only show on the second turn, where
  the first turn's tool call and reasoning have to survive the round trip;
* and the captured record of every call: status, usage, and a priced cost.

Spend is a few cents per full run: every turn is capped at a few hundred tokens.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

import gateway

PORT = 4351
BASE = f"http://127.0.0.1:{PORT}"
# What Claude Code asks for on every turn.
CLAUDE_CODE_MAX_TOKENS = 32000


def origin(url):
    parts = urllib.parse.urlsplit(url or "")
    return f"{parts.scheme}://{parts.netloc}" if parts.scheme and parts.netloc else None


def parse_upstream_ids(raw: str) -> dict[str, str]:
    """Parse `model=deployment,model2=deployment2` overrides for Azure deployments."""
    out: dict[str, str] = {}
    for pair in raw.split(","):
        pair = pair.strip()
        if not pair:
            continue
        model, sep, upstream = pair.partition("=")
        if sep and model.strip() and upstream.strip():
            out[model.strip()] = upstream.strip()
    return out


# Provider instance -> what it needs and what to try. `models` are catalog ids,
# chosen to cover each wire and each model family the type serves at the
# lowest cost that still exercises it; `--model` narrows to one.
PROVIDERS = {
    "openai": {
        "env": ["OPENAI_API_KEY"],
        "yaml": lambda: "  - id: openai\n    type: openai-platform\n    api_key_env: OPENAI_API_KEY\n",
        "models": ["gpt-6.3-astra"],
    },
    "together": {
        "env": ["TOGETHER_AI_KEY"],
        "yaml": lambda: "  - id: together\n    type: together\n    api_key_env: TOGETHER_AI_KEY\n",
        "models": ["glm-5.3-flash", "kimi-k3", "deepseek-v4-flash", "qwen3.8-flash", "minimax-m3", "gpt-oss-120b"],
    },
    "fireworks": {
        "env": ["FIREWORKS_API_KEY"],
        "yaml": lambda: "  - id: fireworks\n    type: fireworks\n    api_key_env: FIREWORKS_API_KEY\n",
        "models": [
            "glm-5.3-flash",
            "deepseek-v4.1-flash",
            "deepseek-v4.1-flash-1017",
            "deepseek-v4.1-flash-1214",
            "qwen3.8-max",
            "kimi-k3",
            "muse-spark-open",
        ],
    },
    "meta": {
        "env": ["META_API_KEY"],
        "yaml": lambda: "  - id: meta\n    type: meta\n    api_key_env: META_API_KEY\n",
        "models": ["muse-spark-1.3", "muse-wonder-1.0"],
    },
    "moonshot": {
        "env": ["MOONSHOT_API_KEY"],
        "yaml": lambda: "  - id: moonshot\n    type: moonshot\n    api_key_env: MOONSHOT_API_KEY\n",
        "models": ["kimi-k3.1-pro", "kimi-k3"],
    },
    "deepseek": {
        "env": ["DEEPSEEK_API_KEY"],
        "yaml": lambda: "  - id: deepseek\n    type: deepseek\n    api_key_env: DEEPSEEK_API_KEY\n",
        "models": ["deepseek-v4.1-flash-1214"],
    },
    "zai": {
        "env": ["Z_AI_API_KEY"],
        "yaml": lambda: "  - id: zai\n    type: zai\n    api_key_env: Z_AI_API_KEY\n",
        "models": ["glm-5.3", "glm-5.3-flash"],
    },
    "gemini": {
        "env": ["GEMINI_API_KEY"],
        "yaml": lambda: "  - id: gemini\n    type: gemini\n    api_key_env: GEMINI_API_KEY\n",
        "models": [
            "gemini-helium",
            "gemini-4-argon",
            "gemini-4-carbon",
            "gemini-4-hydrogen",
            "gemini-4-neon",
            "gemini-3.8-flash",
            "gemini-3.5-flash-lite",
            "gemini-3.1-pro-preview",
        ],
    },
    "bedrock": {
        "env": ["AWS_BEARER_TOKEN_BEDROCK"],
        "yaml": lambda: (
            f"  - id: bedrock\n    type: bedrock\n    region: {os.environ.get('BEDROCK_REGION') or os.environ.get('AWS_REGION') or 'us-east-1'}\n"
            "    bearer_token_env: AWS_BEARER_TOKEN_BEDROCK\n"
        ),
        # Claude through InvokeModel, and everything else on runtime's
        # /openai: GPT and the open models as global profiles over Responses,
        # and MiniMax, in-region only, over chat completions.
        # gpt-5.5 rather than 5.4: Bedrock's streaming Responses for gpt-5.4
        # stalls after `response.created`.
        "models": [
            "claude-haiku-4-5",
            "claude-fable-5-2",
            "claude-opus-5-6",
            "claude-sonnet-5-6",
            "gpt-5.5",
            "glm-5.3",
            "kimi-k3",
            "grok-4.6",
            "grok-4.7",
            "minimax-m2.5",
            "amazon-ergo-1.0",
        ],
    },
    "azure": {
        "env": ["AZURE_FOUNDRY_API_KEY", "AZURE_FOUNDRY_ENDPOINT"],
        # The endpoint is a plain field, so it is written into the document;
        # only the key is sealed. Set AZURE_FOUNDRY_UPSTREAM_IDS="model=deployment,..."
        # when your Azure deployment names differ from catalog model ids.
        "yaml": lambda: (
            "  - id: azure\n    type: azure-foundry\n"
            f"    endpoint: {origin(os.environ['AZURE_FOUNDRY_ENDPOINT'])}\n"
            "    api_key_env: AZURE_FOUNDRY_API_KEY\n"
        ),
        "models": ["gpt-5-mini", "deepseek-v4-flash"],
        "upstream_ids": lambda: parse_upstream_ids(os.environ.get("AZURE_FOUNDRY_UPSTREAM_IDS", "")),
    },
}

WEATHER_TOOL = {
    "name": "get_weather",
    "description": "Current weather for a city.",
    "input_schema": {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {"city": {"type": "string", "description": "City name"}},
        "required": ["city"],
        "additionalProperties": False,
    },
}


def config_yaml(chosen, models_for):
    lines = ["providers:"]
    for name in chosen:
        spec = PROVIDERS[name]
        lines.append(spec["yaml"]().rstrip("\n"))
        names = spec.get("upstream_ids", lambda: {})()
        entries = [json.dumps({"id": m, "upstream_id": names[m]}) if m in names else m for m in models_for[name]]
        lines.append(f"    models: [{', '.join(entries)}]")
    return "\n".join(lines) + "\n"


def post(path, key, body, timeout=120):
    request = urllib.request.Request(BASE + path, data=json.dumps(body).encode(), method="POST")
    request.add_header("content-type", "application/json")
    request.add_header("x-tuneloop-key", key)
    request.add_header("anthropic-version", "2023-06-01")
    request.add_header("user-agent", "tuneloop-live-smoke/1")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode()
    except (TimeoutError, urllib.error.URLError, ConnectionError) as error:
        return 0, f"{type(error).__name__}: {error}"


def events(sse):
    """`(event, data)` for every SSE event, data parsed where it is JSON."""
    out = []
    for block in sse.split("\n\n"):
        name, data = None, []
        for line in block.splitlines():
            if line.startswith("event:"):
                name = line[6:].strip()
            elif line.startswith("data:"):
                data.append(line[5:].strip())
        if data:
            raw = "\n".join(data)
            try:
                out.append((name, json.loads(raw)))
            except ValueError:
                out.append((name, raw))
    return out


def anthropic_text(sse):
    return "".join(
        d.get("delta", {}).get("text", "")
        for _, d in events(sse)
        if isinstance(d, dict) and d.get("type") == "content_block_delta"
    )


def anthropic_message(sse):
    """The assistant message a client would store: blocks rebuilt from deltas."""
    blocks, stop = {}, None
    for _, d in events(sse):
        if not isinstance(d, dict):
            continue
        kind = d.get("type")
        if kind == "content_block_start":
            blocks[d["index"]] = dict(d["content_block"])
            if blocks[d["index"]].get("type") == "tool_use":
                blocks[d["index"]]["_json"] = ""
        elif kind == "content_block_delta":
            block, delta = blocks.get(d["index"]), d["delta"]
            if block is None:
                continue
            if delta.get("type") == "text_delta":
                block["text"] = block.get("text", "") + delta["text"]
            elif delta.get("type") == "thinking_delta":
                block["thinking"] = block.get("thinking", "") + delta["thinking"]
            elif delta.get("type") == "signature_delta":
                block["signature"] = block.get("signature", "") + delta["signature"]
            elif delta.get("type") == "input_json_delta":
                block["_json"] += delta["partial_json"]
        elif kind == "message_delta":
            stop = d.get("delta", {}).get("stop_reason")
    content = []
    for _, block in sorted(blocks.items()):
        if block.get("type") == "tool_use":
            block["input"] = json.loads(block.pop("_json") or "{}")
        content.append(block)
    return content, stop


class Results:
    def __init__(self):
        self.rows = []

    def add(self, model, case, ok, detail=""):
        self.rows.append((model, case, ok, detail))
        mark = "\033[32mok\033[0m  " if ok else "\033[31mFAIL\033[0m"
        print(f"  {mark} {model:<34} {case:<28} {detail}")

    @property
    def failed(self):
        return [r for r in self.rows if not r[2]]


def run_model(gateway_model, key, results):
    """`gateway_model` is `provider/model`."""
    say = "Reply with exactly one word: pong"

    status, sse = post(
        "/v1/messages",
        key,
        {"model": gateway_model, "stream": True, "max_tokens": 400, "messages": [{"role": "user", "content": say}]},
    )
    text = anthropic_text(sse) if status == 200 else ""
    results.add(
        gateway_model,
        "messages: one turn",
        status == 200 and "message_stop" in sse,
        f"{status} {text.strip()[:40]!r}" if status == 200 else f"{status} {sse[:200]}",
    )

    # The reply is one word, so the size of the ask costs nothing; only a host
    # that refuses it outright fails here.
    status, sse = post(
        "/v1/messages",
        key,
        {
            "model": gateway_model,
            "stream": True,
            "max_tokens": CLAUDE_CODE_MAX_TOKENS,
            "messages": [{"role": "user", "content": say}],
        },
    )
    results.add(
        gateway_model,
        f"messages: max_tokens {CLAUDE_CODE_MAX_TOKENS}",
        status == 200 and "message_stop" in sse,
        str(status) if status == 200 else f"{status} {sse[:200]}",
    )

    # At Codex's default effort, which every Codex turn carries. Without one,
    # z.ai's `medium` went upstream unrounded and 400'd, and this turn passed.
    status, sse = post(
        "/v1/responses",
        key,
        {
            "model": gateway_model,
            "stream": True,
            "max_output_tokens": 400,
            "reasoning": {"effort": "medium"},
            "input": [{"role": "user", "content": say}],
        },
    )
    # `incomplete` is a finished stream too: a reasoning model can spend the
    # whole budget thinking, which is the model's answer, not a failure.
    done = any(
        isinstance(d, dict) and d.get("type") in ("response.completed", "response.incomplete") for _, d in events(sse)
    )
    results.add(
        gateway_model,
        "responses: one turn",
        status == 200 and done,
        str(status) if status == 200 else f"{status} {sse[:200]}",
    )

    # The second turn is the one that breaks: the first turn's tool call, and
    # any reasoning that came with it, go back upstream.
    first = {
        "model": gateway_model,
        "stream": True,
        "max_tokens": 1024,
        # `auto`, as Claude Code sends it. A forced choice is refused outright by
        # Qwen in thinking mode, and breaks gpt-oss's stream on Together.
        "tools": [WEATHER_TOOL],
        "tool_choice": {"type": "auto"},
        "messages": [{"role": "user", "content": "What is the weather in Paris? Use the tool."}],
    }
    status, sse = post("/v1/messages", key, first)
    content, stop = anthropic_message(sse) if status == 200 else ([], None)
    calls = [b for b in content if b.get("type") == "tool_use"]
    # The block types say whether reasoning came back, and so whether the
    # second turn hands the host its own thinking blocks.
    kinds = ",".join(b.get("type", "?") for b in content)
    results.add(
        gateway_model,
        "tools: call",
        status == 200 and bool(calls),
        f"{status} stop={stop} [{kinds}]" if status == 200 else f"{status} {sse[:200]}",
    )
    if not calls:
        return
    second = dict(
        first,
        messages=first["messages"]
        + [
            {"role": "assistant", "content": content},
            {
                "role": "user",
                "content": [{"type": "tool_result", "tool_use_id": c["id"], "content": "18C and sunny"} for c in calls],
            },
        ],
    )
    status, sse = post("/v1/messages", key, second)
    text = anthropic_text(sse) if status == 200 else ""
    results.add(
        gateway_model,
        "tools: result turn",
        status == 200 and "message_stop" in sse,
        f"{status} {text.strip()[:40]!r}" if status == 200 else f"{status} {sse[:300]}",
    )


def captured(spool, n):
    out = subprocess.run(
        [gateway.ROUTER, "--spool", spool, "tail", "-n", str(n), "--json"],
        cwd=gateway.ROOT,
        capture_output=True,
        text=True,
    )
    return [json.loads(line) for line in out.stdout.splitlines() if line.strip()]


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--provider", action="append", choices=sorted(PROVIDERS))
    parser.add_argument("--model", action="append", help="catalog id; repeatable")
    parser.add_argument(
        "--bedrock-region",
        default=os.environ.get("BEDROCK_REGION") or os.environ.get("AWS_REGION") or "us-east-1",
        help="AWS region for the bedrock provider (default: BEDROCK_REGION, AWS_REGION, or us-east-1)",
    )
    parser.add_argument("--bin", default="target/debug", help="where router and the gateway are")
    args = parser.parse_args()
    os.environ["BEDROCK_REGION"] = args.bedrock_region
    gateway.use(args.bin)

    chosen = []
    for name in args.provider or sorted(PROVIDERS):
        missing = [v for v in PROVIDERS[name]["env"] if not os.environ.get(v)]
        if missing:
            print(f"skip {name}: {', '.join(missing)} unset")
        else:
            chosen.append(name)
    if not chosen:
        raise SystemExit("no provider has its variables set")
    models_for = {name: [m for m in PROVIDERS[name]["models"] if not args.model or m in args.model] for name in chosen}
    chosen = [name for name in chosen if models_for[name]]

    spool = tempfile.mkdtemp(prefix="tlr-live-")
    env = dict(os.environ, ROUTER_BIND=f"127.0.0.1:{PORT}", ROUTER_SPOOL_DIR=spool, RUST_LOG="warn")
    key, env = gateway.provision(config_yaml(chosen, models_for), gateway.org_id("livesmoke"), env)
    proc = gateway.start(env, PORT)
    results = Results()
    try:
        for name in chosen:
            print(f"── {name} " + "─" * (60 - len(name)))
            for model in models_for[name]:
                run_model(f"{name}/{model}", key, results)

        time.sleep(1.5)
        print("── captured ─────────────────────────────────────────────")
        records = captured(spool, len(results.rows) + 10)
        unpriced = []
        for record in records:
            usage = record.get("usage", {})
            cost = record.get("cost", {})
            # The client's path and the wire that served it: the two differ
            # exactly when the gateway translated.
            line = (
                f"  {record['status']:<4} {record['path']:<14} {record['wire']:<24} "
                f"{record['provider_id']}/{record['model_upstream']:<44} "
                f"in={usage.get('input_tokens', 0):<6} out={usage.get('output_tokens', 0):<5} "
                f"cache_r={usage.get('cache_read_tokens', 0):<6} usd={cost.get('usd')}"
            )
            print(line)
            if record["status"] == 200 and not cost.get("usd"):
                unpriced.append(f"{record['provider_id']}/{record['model_upstream']}: {cost.get('absent')}")
        for problem in unpriced:
            results.add("captured", "priced", False, problem)
    finally:
        proc.terminate()
        proc.wait(timeout=10)
        shutil.rmtree(spool, ignore_errors=True)

    print()
    if results.failed:
        print(f"{len(results.failed)} of {len(results.rows)} failed")
        sys.exit(1)
    print(f"all {len(results.rows)} passed")


if __name__ == "__main__":
    main()
