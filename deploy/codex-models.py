#!/usr/bin/env python3
"""Write a Codex model catalog naming every model the gateway serves.

Codex only knows the models in its catalog. Without one, every gateway id
prints "Model metadata for '<id>' not found", and `spawn_agent` refuses to put
a subagent on any id that is not OpenAI's ("Unknown model ... for
spawn_agent"). `model_catalog_json` replaces the built-in list rather than
adding to it, so this writes one entry per id `GET /v1/models` serves.

Each entry is a copy of Codex's own entry for a reference model (`gpt-5.5` by
default) with the id swapped in, which keeps the instructions, tools and
reasoning levels Codex was built against -- including `supports_search_tool`,
which defers the subagent tools behind a `tool_search` the gateway carries to
every model. Only the context window changes: 1M for an id the gateway
advertises with `[1m]`, 200K otherwise.

Usage:
    codex debug models --bundled > /tmp/codex-bundled.json
    TUNELOOP_API_KEY=... deploy/codex-models.py \\
        --gateway https://gateway-int.tuneloop.io \\
        --bundled /tmp/codex-bundled.json > ~/.codex/tuneloop-models.json

The key is read from the environment and sent only to the gateway.
"""

import argparse
import copy
import json
import os
import sys
import urllib.request

LONG_CONTEXT = 1_000_000
DEFAULT_CONTEXT = 200_000


def gateway_models(gateway: str, key: str) -> list[str]:
    request = urllib.request.Request(
        gateway.rstrip("/") + "/v1/models",
        headers={"authorization": f"Bearer {key}", "user-agent": "tuneloop-codex-models"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return [model["id"] for model in json.load(response)["data"]]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--gateway", required=True, help="gateway origin, without /v1")
    parser.add_argument("--bundled", required=True, help="output of `codex debug models --bundled`")
    parser.add_argument("--reference", default="gpt-5.5", help="Codex model entry to copy")
    args = parser.parse_args()

    key = os.environ.get("TUNELOOP_API_KEY")
    if not key:
        print("TUNELOOP_API_KEY is not set", file=sys.stderr)
        return 1

    with open(args.bundled) as f:
        bundled = json.load(f)
    entries = bundled["models"] if isinstance(bundled, dict) else bundled
    reference = next((m for m in entries if m.get("slug") == args.reference), None)
    if reference is None:
        print(f"no `{args.reference}` entry in {args.bundled}", file=sys.stderr)
        return 1

    # One entry per model, whichever spelling the gateway advertised: `[1m]`
    # is a Claude Code picker hint, and the gateway accepts the id without it.
    windows: dict[str, int] = {}
    for advertised in gateway_models(args.gateway, key):
        model = advertised.removesuffix("[1m]")
        window = LONG_CONTEXT if advertised.endswith("[1m]") else DEFAULT_CONTEXT
        windows[model] = max(window, windows.get(model, 0))

    models = []
    for priority, (model, window) in enumerate(sorted(windows.items())):
        entry = copy.deepcopy(reference)
        entry.update(
            slug=model,
            display_name=model,
            description="via the tuneloop gateway",
            priority=priority,
            context_window=window,
            max_context_window=window,
            additional_speed_tiers=[],
            service_tiers=[],
            upgrade=None,
        )
        models.append(entry)

    json.dump({"models": models}, sys.stdout, indent=1)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
