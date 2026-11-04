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

`--spool` reads the same traffic out of the local spool instead, which needs
no database and no blob store: a spool frame carries the record, the raw
request and the raw response together, so the join Postgres is otherwise
needed for is already done. Two things to know about it. It is a **rolling
window** -- `router prune` deletes drained day-files -- so it holds whatever
has not been pruned rather than the whole corpus. And it is the only source
available on a machine that cannot reach the cluster, which is what makes a
replay number in a design document reproducible by the person reading it.

Needs `cargo` on PATH, plus `psql` and `zstd` unless `--spool` is used;
DATABASE_URL from the environment or ./.env.

Usage:
    scripts/routing-replay.py                        # everything captured
    scripts/routing-replay.py --spool                # from the local spool
    scripts/routing-replay.py --harness claude-cli   # one harness
    scripts/routing-replay.py --provider anthropic   # one provider
    scripts/routing-replay.py --since 2026-09-10     # one window
"""

import argparse
import glob
import json
import os
import struct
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
        capture_output=True,
        text=True,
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


def spool_frames(spool_dir):
    """Every captured exchange in the spool, as (record, request bytes).

    The frame layout is `crates/core/src/spool.rs`: little-endian "TLR1",
    meta_len, req_len, resp_len, then the three payloads. A torn tail ends
    iteration rather than failing -- the gateway flushes to the OS but does not
    fsync, so the last frame of a file a process died mid-write on is expected
    to be short.
    """
    for path in sorted(glob.glob(os.path.join(spool_dir, "*.tlr"))):
        with open(path, "rb") as f:
            data = f.read()
        off = 0
        while off + 16 <= len(data):
            if data[off : off + 4] != b"TLR1":
                break
            meta_len, req_len, resp_len = struct.unpack_from("<III", data, off + 4)
            start = off + 16
            end = start + meta_len + req_len + resp_len
            if end > len(data):
                break
            yield (json.loads(data[start : start + meta_len]), data[start + meta_len : start + meta_len + req_len])
            off = end


def from_spool(args):
    rows = []
    for meta, request in spool_frames(os.path.join(ROOT, "spool")):
        usage = meta.get("usage") or {}
        if meta.get("status") != 200 or usage.get("source") != "reported" or not request:
            continue
        if args.harness and meta.get("harness") != args.harness:
            continue
        if args.provider and meta.get("provider_id") != args.provider:
            continue
        rows.append(
            (
                meta.get("path") or "",
                meta.get("provider_id") or "",
                meta.get("model_upstream") or "",
                meta.get("received_at_ms") or 0,
                usage.get("cache_read_tokens") or 0,
                usage.get("cache_creation_tokens") or 0,
                request,
                json.dumps(meta.get("request_headers") or {}),
                meta.get("ttft_ms") or 0,
            )
        )
    rows.sort(key=lambda row: row[3])
    return rows[: args.limit]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--spool", action="store_true", help="read the local spool instead of Postgres")
    ap.add_argument("--harness", help="only this harness")
    ap.add_argument("--provider", help="only this provider")
    ap.add_argument("--since", help="only requests on or after this date")
    ap.add_argument("--limit", type=int, default=100000)
    args = ap.parse_args()

    if args.spool:
        if args.since:
            sys.exit("--since filters on a Postgres column; the spool is already a window")
        rows = from_spool(args)
    else:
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
            where {" and ".join(where)}
            order by received_at
            limit {args.limit}
        """)

    lines, missing = [], 0
    for path, provider_id, upstream_model, at_ms, read, creation, ref, headers, ttft in rows:
        wire = WIRE_BY_PATH.get(path)
        if wire is None:
            continue
        # A spool frame carries the bytes; a Postgres row carries a digest to
        # look them up by, and the blob may have been pruned out from under it.
        body = ref if isinstance(ref, bytes) else blob(ref)
        if body is None:
            missing += 1
            continue
        lines.append(
            json.dumps(
                {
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
                }
            )
        )

    print(
        f"replaying {len(lines)} captured requests"
        + (f" ({missing} bodies no longer in the blob store)" if missing else "")
    )

    run = subprocess.run(
        ["cargo", "run", "--quiet", "--release", "-p", "tuneloop-core", "--example", "routing-replay"],
        cwd=ROOT,
        input="\n".join(lines),
        text=True,
    )
    sys.exit(run.returncode)


if __name__ == "__main__":
    main()
