#!/usr/bin/env python3
"""Print a captured request body, by record id.

`router show` reads the spool, and `router prune` deletes drained day-files, so
most captured history is reachable only through Postgres and the blob store.
This is that path: look up `request_blob` by id, decompress it, and either dump
the JSON or print an outline of the shape a router sees -- how big the tool
block is, where the cache breakpoints sit, and what each turn carries.

The outline leads with the cache breakpoints, because they are what decides
whether a turn hits cache and they are otherwise scattered through a listing
hundreds of lines long. Each one shows the prefix it covers and, beside it, what
the response actually reported -- so a declared breakpoint can be checked
against the count that came back rather than trusted.

Needs `psql` and `zstd` on PATH; DATABASE_URL from the environment or ./.env.

Usage:
    scripts/show-body.py <id-or-id-suffix>          # outline, breakpoints first
    scripts/show-body.py <id-or-id-suffix> --raw    # full JSON
    scripts/show-body.py --list                     # recent ids to pick from
    scripts/show-body.py --list --session eff4484a  # ids within one session
"""

import argparse
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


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
    out = subprocess.run(["zstd", "-dc", path], capture_output=True)
    if out.returncode != 0:
        sys.exit(out.stderr.decode().strip())
    return out.stdout


def list_records(session, limit):
    where = "status = 200 and request_blob is not null"
    if session:
        where += " and session_id like '{}%'".format(session.replace("'", ""))
    rows = query("""
        select id, to_char(received_at, 'MM-DD HH24:MI:SS'), coalesce(model_requested, '-'),
               message_count, request_bytes, cache_read_tokens, cache_creation_tokens,
               coalesce(left(session_id, 8), '-'), coalesce(left(agent_id, 8), 'main')
        from requests where {}
        order by received_at desc limit {}
    """.format(where, int(limit)))
    print("{:<22} {:<15} {:<26} {:>4} {:>9} {:>9} {:>8}  {}".format(
        "ID", "TIME", "MODEL", "MSGS", "BYTES", "CACHE-R", "CACHE-W", "SESSION/AGENT"))
    for r in reversed(rows):
        print("{:<22} {:<15} {:<26} {:>4} {:>9} {:>9} {:>8}  {}/{}".format(
            r[0], r[1], r[2][:26], r[3], r[4], r[5], r[6], r[7], r[8]))


# Calibrated over 843 captured Anthropic requests: request bytes / prompt tokens
# had a median of 2.91 and sat inside 2.65-3.02 from p10 to p90. Good enough to
# size a prefix; never a substitute for the count the response reports.
BYTES_PER_TOKEN = 2.91


def cache_segments(b):
    """The request flattened into the order the cache prefix is built in --
    tools, then system, then messages -- with the breakpoints marked.

    Yields (label, serialized_bytes, ttl_or_None) per unit."""
    def size(o):
        return len(json.dumps(o, separators=(",", ":")))

    def ttl_of(o):
        cc = o.get("cache_control") if isinstance(o, dict) else None
        return (cc.get("ttl", "5m") if isinstance(cc, dict) else None)

    for i, t in enumerate(b.get("tools") or []):
        yield "tools[{}] {}".format(i, t.get("name", "")), size(t), ttl_of(t)

    system = b.get("system")
    if isinstance(system, list):
        for i, s in enumerate(system):
            yield "system[{}]".format(i), size(s), ttl_of(s)
    elif system:
        yield "system", size(system), None

    for i, m in enumerate(b.get("messages") or []):
        content = m.get("content")
        if not isinstance(content, list):
            yield "messages[{}]".format(i), size(m), ttl_of(m)
            continue
        for j, blk in enumerate(content):
            yield ("messages[{}].{} {}".format(i, j, blk.get("type", "")
                                               if isinstance(blk, dict) else ""),
                   size(blk), ttl_of(blk))


def cache_summary(b, usage=None):
    """Where the breakpoints are and how much prefix each one covers.

    This is what decides whether a turn hits cache, so it goes at the top rather
    than being scattered through the message listing."""
    running, points = 0, []
    for label, nbytes, ttl in cache_segments(b):
        running += nbytes
        if ttl is not None:
            points.append((label, running, ttl))

    if not points:
        print("\ncache breakpoints: none -- this request cannot hit or write cache")
        return

    print("\ncache breakpoints ({}):".format(len(points)))
    for n, (label, nbytes, ttl) in enumerate(points, 1):
        print("  #{}  {:<26} ttl {:<3}  prefix {:>8,}B  ~{:>7,} tok".format(
            n, label, ttl, nbytes, int(nbytes / BYTES_PER_TOKEN)))

    if usage:
        read, write, five, hour = usage
        print("  response reported:  cache_read {:,}   cache_write {:,}"
              "   (5m {:,} / 1h {:,})".format(read, write, five, hour))
        if read:
            print("  -> the live prefix was {:,} tokens; a switch to another model "
                  "rebuilds all of it".format(read + write))


def outline(b, usage=None):
    print("top-level:", ", ".join(sorted(b)))
    print("model={} max_tokens={} stream={} thinking={}".format(
        b.get("model"), b.get("max_tokens"), b.get("stream"), json.dumps(b.get("thinking"))))
    meta = b.get("metadata")
    if meta:
        print("metadata:", json.dumps(meta)[:200])

    cache_summary(b, usage)

    tools = b.get("tools") or []
    if tools:
        total = sum(len(json.dumps(t)) for t in tools)
        print("\ntools ({}, {}KB total): ".format(len(tools), total // 1024) + ", ".join(
            "{}({}KB)".format(t.get("name"), len(json.dumps(t)) // 1024) for t in tools))

    system = b.get("system")
    if system is not None:
        print("\nsystem:")
        blocks = system if isinstance(system, list) else [system]
        for i, s in enumerate(blocks):
            text = s.get("text", "") if isinstance(s, dict) else str(s)
            cc = s.get("cache_control") if isinstance(s, dict) else None
            print("  [{}] {:>7}ch  cc={}  :: {!r}".format(i, len(text), cc, text[:70]))

    msgs = b.get("messages") or b.get("input") or []
    print("\nmessages ({}):".format(len(msgs)))
    for i, m in enumerate(msgs):
        if not isinstance(m, dict):
            continue
        role = m.get("role") or m.get("type") or "?"
        content = m.get("content")
        if not isinstance(content, list):
            print("  [{:>2}] {:<9} {:>7}ch {!r}".format(
                i, role, len(str(content)), str(content)[:60]))
            continue
        for j, blk in enumerate(content):
            if not isinstance(blk, dict):
                continue
            kind = blk.get("type")
            mark = "  *CACHE*" if blk.get("cache_control") else ""
            if kind == "text":
                desc = repr(blk.get("text", "")[:60])
            elif kind == "thinking":
                desc = "[{}ch thinking, {}ch signature]".format(
                    len(blk.get("thinking", "")), len(blk.get("signature", "")))
            elif kind == "tool_use":
                desc = "{} input={}b".format(
                    blk.get("name"), len(json.dumps(blk.get("input", {}))))
            elif kind == "tool_result":
                desc = "<- {} {}b".format(
                    str(blk.get("tool_use_id", ""))[-8:], len(json.dumps(blk.get("content", ""))))
            else:
                desc = json.dumps(blk)[:60]
            print("  [{:>2}.{}] {:<9} {:<12} {}{}".format(i, j, role, kind, desc, mark))


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("id", nargs="?", help="record id, or a unique suffix of one")
    ap.add_argument("--raw", action="store_true", help="print the full JSON body")
    ap.add_argument("--list", action="store_true", help="list recent records instead")
    ap.add_argument("--session", help="with --list, only this session id prefix")
    ap.add_argument("-n", type=int, default=30, help="with --list, how many (default 30)")
    args = ap.parse_args()

    if args.list or not args.id:
        list_records(args.session, args.n)
        return

    rows = query("select id, request_blob, cache_read_tokens, cache_creation_tokens, "
                 "cache_creation_5m, cache_creation_1h from requests "
                 "where id like '%{}' and request_blob is not null limit 2"
                 .format(args.id.replace("'", "")))
    if not rows:
        sys.exit("no record matching {}".format(args.id))
    if len(rows) > 1:
        sys.exit("{} is ambiguous: {}".format(args.id, ", ".join(r[0] for r in rows)))

    raw = blob(rows[0][1])
    if args.raw:
        sys.stdout.write(json.dumps(json.loads(raw), indent=2))
        sys.stdout.write("\n")
        return
    usage = tuple(int(x) for x in rows[0][2:6])
    try:
        outline(json.loads(raw), usage)
    except json.JSONDecodeError:
        sys.stdout.buffer.write(raw)


if __name__ == "__main__":
    # This output is meant to be piped into head/less/jq, all of which close the
    # pipe early. Die quietly on SIGPIPE rather than printing a traceback.
    try:
        main()
    except BrokenPipeError:
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        sys.exit(0)
    except KeyboardInterrupt:
        sys.exit(130)
