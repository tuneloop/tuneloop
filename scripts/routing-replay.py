#!/usr/bin/env python3
"""Replay captured traffic through the routing building blocks.

The three questions this answers -- what fraction of requests carry a routing
decision, whether the cache shadow table's warm/cold answer matches the
provider's, and whether the pin at turn N names the model that actually served
turn N+1 -- cannot be answered by a fixture. Both depend on what a real
harness actually sends, and both have already been wrong in a way only a
replay caught: the plan's security-monitor signal (`max_tokens: 64` and a
125KB system prompt) missed four captured monitor calls that arrived with
`max_tokens: 8192`.

This is the feeder. It pulls request bodies out of Postgres and the blob
store, hands them to `cargo run --example routing-replay`, and prints what
comes back. Re-run it as the corpus grows; the numbers should not move, and
if they do it is the client that changed.

Needs `psql`, `zstd` and `cargo` on PATH; DATABASE_URL from the environment
or ./.env.

Usage:
    scripts/routing-replay.py                        # everything captured
    scripts/routing-replay.py --harness claude-cli   # one harness
    scripts/routing-replay.py --provider anthropic   # one provider
    scripts/routing-replay.py --since 2026-09-10     # one window
"""

import argparse
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# The record's `wire` field arrived with the wire/transport split; rows older
# than that named the upstream instead. Mapping them keeps the corpus whole
# rather than silently replaying only recent traffic.
WIRE_BY_PATH = {
    "/v1/messages": "anthropic_messages",
    "/v1/responses": "openai_responses",
    "/v1/chat/completions": "openai_chat_completions",
}


def database_url():
    if os.environ.get("DATABASE_URL"):
        return os.environ["DATABASE_URL"]
    try:
        with open(os.path.join(ROOT, ".env")) as f:
            for line in f:
                if line.startswith("DATABASE_URL="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    sys.exit("no DATABASE_URL in the environment or ./.env")


def query(sql):
    out = subprocess.run(
        ["psql", database_url(), "-At", "-F", "\t", "-c", sql],
        capture_output=True, text=True,
    )
    if out.returncode != 0:
        sys.exit(out.stderr.strip())
    return [line.split("\t") for line in out.stdout.splitlines() if line.strip()]


def blob(ref):
    path = os.path.join(ROOT, "blobs", ref[:2], ref[2:] + ".zst")
    if not os.path.exists(path):
        return None
    out = subprocess.run(["zstd", "-dc", path], capture_output=True)
    return out.stdout if out.returncode == 0 else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--harness", help="only this harness")
    ap.add_argument("--provider", help="only this provider")
    ap.add_argument("--since", help="only requests on or after this date")
    ap.add_argument("--limit", type=int, default=100000)
    args = ap.parse_args()

    where = ["request_blob is not null", "status = 200", "usage_source = 'reported'"]
    if args.harness:
        where.append(f"harness = '{args.harness}'")
    if args.provider:
        where.append(f"provider_id = '{args.provider}'")
    if args.since:
        where.append(f"received_at >= '{args.since}'")

    rows = query(f"""
        select path, provider_id, model_upstream, (record->>'received_at_ms')::bigint,
               cache_read_tokens, cache_creation_tokens, request_blob,
               coalesce(record->'request_headers', '{{}}'::jsonb)::text,
               coalesce(ttft_ms, 0)
        from requests
        where {' and '.join(where)}
        order by received_at
        limit {args.limit}
    """)

    lines, missing = [], 0
    for (path, provider_id, upstream_model, at_ms, read, creation, ref, headers,
         ttft) in rows:
        wire = WIRE_BY_PATH.get(path)
        if wire is None:
            continue
        body = blob(ref)
        if body is None:
            missing += 1
            continue
        lines.append(json.dumps({
            "wire": wire,
            "provider_id": provider_id,
            "upstream_model": upstream_model,
            "at_ms": int(at_ms),
            "cache_read": int(read),
            "cache_creation": int(creation),
            # Arrival to `message_start`. The pin is stamped from there, so it
            # expires with the prefix it protects rather than from arrival --
            # the clock correction R0 made to the cache table.
            "ttft_ms": int(ttft),
            "headers": json.loads(headers),
            "body": body.decode("utf-8", "replace"),
        }))

    print(f"replaying {len(lines)} captured requests"
          + (f" ({missing} bodies no longer in the blob store)" if missing else ""))

    run = subprocess.run(
        ["cargo", "run", "--quiet", "--release", "-p", "tuneloop-core",
         "--example", "routing-replay"],
        cwd=ROOT, input="\n".join(lines), text=True,
    )
    sys.exit(run.returncode)


if __name__ == "__main__":
    main()
