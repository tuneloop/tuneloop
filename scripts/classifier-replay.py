#!/usr/bin/env python3
"""Label captured turns with the classifier prompt before and after the
per-signal split, and say what moved.

The split (docs/classifier-models.md §3) changed every label's fingerprint and
moved the definitions the classifier is given, and no unit test can say
whether labels moved with them: there is no ground truth for a `task_type`.
So this replays real turns from the local spool through
`cargo run --example classifier-replay`, which renders each call and reads each
answer with the gateway's own code, and reports:

* the LLM's labels before and after, and every turn they disagree on, with
  the ask, for a person to judge;
* each decision model's labels under the new layout against the LLM's;
* **continuations**: short follow-ups ("ok", "yes, do it", pasted output)
  should keep the label of the task in flight. Without `starts_new_task` and
  label pinning, that is now the prompt's job alone, for every classifier --
  and a decision model labelling each message by its own ask files them as
  `other`.

It costs money -- a few dollars for the default sample -- so nothing runs it
but a person. Keys come from the environment by name; a classifier whose key
is unset is skipped and says so.

    set -a; . ~/projects/tuneloop-enterprise/eval/.env; set +a
    python3 scripts/classifier-replay.py [--turns 200] [--dry-run]
    python3 scripts/classifier-replay.py --prod --turns 250 --per-session 12 --min-run 5
    python3 scripts/classifier-replay.py --prod --ids <a previous run's labels.jsonl>

The spool is a rolling window (see routing-replay.py), so the sample is
whatever it holds. `--prod` samples the cluster instead -- rows from its
Postgres through `kubectl exec`, bodies from S3 with the admin profile -- and
`--ids` repeats a run on exactly the same turns, which is how a change is told
from Haiku's run-to-run noise: replay the unchanged arm twice. Results land in a
directory of their own, printed at the end, beside the report.
"""

import argparse
import collections
import concurrent.futures
import glob
import json
import os
import random
import re
import ssl
import struct
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXAMPLE = os.path.join(ROOT, "target", "release", "examples", "classifier-replay")

# The bearer each classifier is called with, by environment variable name.
KEYS = {
    "haiku": ["AWS_BEARER_TOKEN_BEDROCK"],
    "gpt-6-luna": ["OPENAI_API_KEY"],
    "jev": ["TYPESAFE_API_KEY"],
}

# A follow-up that only makes sense as part of the task in flight.
CONTINUATION = re.compile(
    r"^\s*(y(es|ep|eah)?|ok(ay)?|sure|go( on| ahead)?|continue|proceed|do it|lgtm|"
    r"looks good|sounds good|perfect|great|thanks?|thank you|next|keep going|"
    r"use your judge?ment|try again|read again|that works)\b",
    re.IGNORECASE,
)
# opencode opens every ask with the time.
HARNESS_PREFIX = re.compile(r"^\s*\[Current time: [^\]]*\]\s*")


def follows_up(ask):
    ask = HARNESS_PREFIX.sub("", ask)
    return bool(CONTINUATION.match(ask)) or len(ask.strip()) <= 12


def spool_frames(spool_dir):
    """(record, request bytes) per captured exchange; see routing-replay.py."""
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


WIRES = {"/v1/messages": "anthropic_messages", "/v1/responses": "openai_responses"}


def captured(spool_dir):
    lines = {}
    for index, (meta, request) in enumerate(spool_frames(spool_dir)):
        wire = WIRES.get(meta.get("path"))
        if wire is None or meta.get("status") != 200 or not request:
            continue
        headers = meta.get("request_headers") or {}
        lines[str(index)] = {
            "id": str(index),
            "wire": wire,
            "headers": headers,
            "body": request.decode("utf-8", "replace"),
            "session": meta.get("session_id") or headers.get("x-claude-code-session-id"),
            "agent": meta.get("agent_id"),
            "at": meta.get("received_at_ms") or 0,
        }
    return lines


# The cluster: its Postgres holds the rows, S3 the bodies (zstd, keyed by digest).
NAMESPACE = "tuneloop"
BUCKET = "tuneloop-blobs-762233744949"
PROFILE = "AdministratorAccess-762233744949"


def prod_rows():
    """Every developer turn on the cluster with a stored body: the row, not the body."""
    sql = """select json_build_object(
                 'id', id, 'path', path, 'session', session_id, 'agent', agent_id,
                 'at', (extract(epoch from received_at) * 1000)::bigint, 'blob', request_blob,
                 'headers', coalesce(record->'request_headers', '{}'::jsonb))
             from requests
             where turn_kind in ('user', 'subagent') and status = 200
               and request_blob is not null and path in ('/v1/messages', '/v1/responses')"""
    out = subprocess.run(
        [
            "kubectl",
            "exec",
            "-n",
            NAMESPACE,
            "postgres-0",
            "--",
            "psql",
            "-U",
            "router",
            "-d",
            "router",
            "-At",
            "-c",
            sql,
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    return [json.loads(line) for line in out.stdout.splitlines() if line.strip()]


def prod_body(ref):
    fetched = subprocess.run(
        ["aws", "s3", "cp", f"s3://{BUCKET}/blobs/{ref[:2]}/{ref[2:]}.zst", "-", "--profile", PROFILE],
        capture_output=True,
        check=True,
    )
    return subprocess.run(["zstd", "-dc"], input=fetched.stdout, capture_output=True, check=True).stdout.decode(
        "utf-8", "replace"
    )


def from_prod(turns, per_session, seed, min_run, workers, ids=None):
    """A window of consecutive turns from each of a random set of lineages, from a
    random point in it, so that continuations deep in a session are sampled and not
    only openings. Bodies are fetched for the sample alone. With `ids`, exactly
    those turns, to repeat a run on the same sample."""
    lineages = collections.defaultdict(list)
    for row in prod_rows():
        if ids is None or row["id"] in ids:
            lineages[(row["session"] or f"none-{row['id']}", row["agent"])].append(row)
    rng = random.Random(seed)
    runs = []
    for _, rows in sorted(lineages.items(), key=lambda item: str(item[0])):
        if ids is not None:
            runs.append(sorted(rows, key=lambda row: row["at"]))
            continue
        if len(rows) < min_run:
            continue
        rows.sort(key=lambda row: row["at"])
        start = rng.randrange(len(rows) - per_session + 1) if len(rows) > per_session else 0
        runs.append(rows[start : start + per_session])
    rng.shuffle(runs)
    chosen = []
    for run in runs:
        if len(chosen) >= turns:
            break
        chosen.extend(run)
    with concurrent.futures.ThreadPoolExecutor(workers) as pool:
        bodies = list(pool.map(lambda row: prod_body(row["blob"]), chosen))
    return {
        row["id"]: {
            "id": row["id"],
            "wire": WIRES[row["path"]],
            "headers": row["headers"],
            "body": body,
            "session": row["session"],
            "agent": row["agent"],
            "at": row["at"],
        }
        for row, body in zip(chosen, bodies)
    }, len(lineages)


def example(mode, rows):
    out = subprocess.run(
        [EXAMPLE, mode], input="".join(json.dumps(r) + "\n" for r in rows), capture_output=True, text=True, check=True
    )
    return [json.loads(line) for line in out.stdout.splitlines() if line.strip()]


def sample(lines, turns, per_session, seed, min_run):
    """Whole runs of consecutive turns, so that a continuation has the turn it
    continues in the sample too."""
    found = {row["id"]: row for row in example("turns", lines.values())}
    sessions = collections.defaultdict(list)
    for id in found:
        line = lines[id]
        # No session id: a lineage of one, labelled but never paired.
        sessions[(line["session"] or f"none-{id}", line["agent"])].append(id)
    runs = []
    for ids in sessions.values():
        ids.sort(key=lambda id: lines[id]["at"])
        if len(ids) >= min_run:
            runs.append(ids[:per_session])
    random.Random(seed).shuffle(runs)
    chosen = []
    for run in runs:
        if len(chosen) >= turns:
            break
        chosen.extend(run)
    return chosen, found, len(sessions)


def context():
    cafile = os.environ.get("SSL_CERT_FILE") or ("/etc/ssl/cert.pem" if os.path.exists("/etc/ssl/cert.pem") else None)
    return ssl.create_default_context(cafile=cafile)


def send(call, key, tls):
    request = urllib.request.Request(call["url"], data=json.dumps(call["body"]).encode(), method="POST")
    for name, value in call["headers"].items():
        request.add_header(name, value)
    request.add_header("authorization", f"Bearer {key}")
    try:
        with urllib.request.urlopen(request, timeout=90, context=tls) as response:
            return json.loads(response.read()), None
    except urllib.error.HTTPError as error:
        return None, f"{error.code} {error.read().decode('utf-8', 'replace')[:300]}"
    except Exception as error:  # noqa: BLE001 -- recorded, not raised
        return None, f"{type(error).__name__}: {error}"


def agreement(a, b, ids, signal):
    both = [id for id in ids if id in a and id in b]
    same = sum(1 for id in both if a[id][signal] == b[id][signal])
    return same, len(both)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--turns", type=int, default=200)
    parser.add_argument("--per-session", type=int, default=30)
    parser.add_argument("--min-run", type=int, default=1, help="skip lineages with fewer labellable turns than this")
    parser.add_argument("--seed", type=int, default=56)
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--spool", default=os.path.join(ROOT, "spool"))
    parser.add_argument(
        "--prod", action="store_true", help="sample the cluster's captured turns instead of the local spool"
    )
    parser.add_argument("--ids", help="with --prod: replay the turns in this labels.jsonl")
    parser.add_argument("--dry-run", action="store_true", help="sample and render, and stop before any call is made")
    args = parser.parse_args()

    subprocess.run(
        ["cargo", "build", "--release", "-q", "-p", "tuneloop-core", "--example", "classifier-replay"],
        cwd=ROOT,
        check=True,
    )

    keys = {}
    for classifier, names in KEYS.items():
        key = next((os.environ[n] for n in names if os.environ.get(n)), None)
        if key or args.dry_run:
            keys[classifier] = key
        else:
            print(f"skip {classifier}: {' / '.join(names)} unset")
    if not keys:
        sys.exit("no classifier has a key set")

    if args.prod:
        source = "the cluster"
        ids = None
        if args.ids:
            with open(args.ids) as f:
                ids = {json.loads(line)["id"] for line in f if line.strip()}
        lines, sessions = from_prod(
            args.turns if ids is None else len(ids), args.per_session, args.seed, args.min_run, args.workers, ids
        )
        found = {row["id"]: row for row in example("turns", lines.values())}
        chosen = sorted(found, key=lambda id: (lines[id]["session"] or "", lines[id]["at"]))
        print(
            f"{sessions} lineages on the cluster; {len(lines)} turns sampled, "
            f"{len(found)} labellable; replaying {len(chosen)}"
        )
    else:
        source = args.spool
        lines = captured(args.spool)
        chosen, found, sessions = sample(lines, args.turns, args.per_session, args.seed, args.min_run)
        print(
            f"{len(lines)} captured requests, {len(found)} labellable turns in {sessions} "
            f"lineages; replaying {len(chosen)}"
        )

    calls = [c for c in example("render", [lines[id] for id in chosen]) if c["classifier"] in keys]
    if args.dry_run:
        sizes = collections.defaultdict(list)
        for call in calls:
            sizes[(call["arm"], call["classifier"], call["url"])].append(len(json.dumps(call["body"])))
        for (arm, classifier, url), n in sorted(sizes.items()):
            print(
                f"  {classifier:<11} {arm:<6} {len(n)} calls to {url}, "
                f"median body {sorted(n)[len(n) // 2]:,} bytes, max {max(n):,}"
            )
        print(f"  asks: {sum(1 for id in chosen if follows_up(found[id]['ask']))} read as a follow-up")
        return
    tls = context()
    out_dir = tempfile.mkdtemp(prefix="classifier-replay-")
    responses, failures = [], collections.Counter()
    with concurrent.futures.ThreadPoolExecutor(args.workers) as pool:
        futures = {pool.submit(send, c, keys[c["classifier"]], tls): c for c in calls}
        for done, future in enumerate(concurrent.futures.as_completed(futures), 1):
            call = futures[future]
            response, error = future.result()
            if error:
                failures[(call["arm"], call["classifier"], error[:120])] += 1
            else:
                responses.append(
                    {"id": call["id"], "arm": call["arm"], "classifier": call["classifier"], "response": response}
                )
            if done % 100 == 0:
                print(f"  {done}/{len(calls)} calls")

    read = example("read", responses)
    with open(os.path.join(out_dir, "labels.jsonl"), "w") as f:
        for row in read:
            f.write(json.dumps(row) + "\n")
    with open(os.path.join(out_dir, "turns.jsonl"), "w") as f:
        for id in chosen:
            f.write(
                json.dumps(
                    {
                        "id": id,
                        "ask": found[id]["ask"],
                        "session": lines[id]["session"],
                        "agent": lines[id]["agent"],
                        "at": lines[id]["at"],
                    }
                )
                + "\n"
            )
    labels = collections.defaultdict(dict)
    for row in read:
        if "labels" in row:
            labels[(row["arm"], row["classifier"])][row["id"]] = row["labels"]
        else:
            failures[(row["arm"], row["classifier"], row["error"][:120])] += 1

    report = []
    say = report.append
    say(f"# Classifier replay\n\n{len(chosen)} turns from {source}, seed {args.seed}.\n")
    say("## Answered\n")
    for (arm, classifier), got in sorted(labels.items()):
        say(f"- {classifier} / {arm}: {len(got)} of {len(chosen)}")
    for (arm, classifier, error), n in sorted(failures.items()):
        say(f"- {classifier} / {arm} failed {n}x: {error}")

    say("\n## Agreement\n")
    say("| A | B | task_type | complexity |\n|---|---|---|---|")
    pairs = [(("before", "haiku"), ("after", "haiku"))]
    for decision in ("gpt-6-luna", "jev"):
        pairs += [(("before", "haiku"), ("after", decision)), (("after", "haiku"), ("after", decision))]
    for a, b in pairs:
        if a in labels and b in labels:
            cells = []
            for signal in ("task_type", "complexity"):
                same, n = agreement(labels[a], labels[b], chosen, signal)
                cells.append(f"{same}/{n} ({100 * same / n:.0f}%)" if n else "-")
            say(f"| {a[1]} {a[0]} | {b[1]} {b[0]} | {cells[0]} | {cells[1]} |")

    say("\n## Distribution of task_type\n")
    for key, got in sorted(labels.items()):
        counts = collections.Counter(v["task_type"] for v in got.values())
        say(f"- {key[1]} / {key[0]}: " + ", ".join(f"{t} {n}" for t, n in counts.most_common()))

    # Continuations: a short follow-up and the turn before it in its lineage.
    previous = {}
    by_lineage = collections.defaultdict(list)
    for id in chosen:
        by_lineage[(lines[id]["session"], lines[id]["agent"])].append(id)
    for ids in by_lineage.values():
        for before_id, id in zip(ids, ids[1:]):
            previous[id] = before_id
    follow_ups = [id for id in chosen if id in previous and follows_up(found[id]["ask"])]
    say(
        f"\n## Continuations\n\n{len(follow_ups)} turns are a short follow-up "
        '("ok", "yes", "use your judgment", or 12 characters or fewer, after any '
        "harness timestamp) to a turn in the sample.\n"
    )
    say("| classifier | keeps the previous turn's task_type | labelled `other` |\n|---|---|---|")
    for key, got in sorted(labels.items()):
        scored = [id for id in follow_ups if id in got and previous[id] in got]
        kept = sum(1 for id in scored if got[id]["task_type"] == got[previous[id]]["task_type"])
        other = sum(1 for id in scored if got[id]["task_type"] == "other")
        if scored:
            say(f"| {key[1]} / {key[0]} | {kept}/{len(scored)} | {other}/{len(scored)} |")
    say("\n| ask | previous ask | " + " | ".join(f"{k[1]} {k[0]}" for k in sorted(labels)) + " |")
    say("|---|---|" + "---|" * len(labels))
    for id in follow_ups:
        cells = []
        for key in sorted(labels):
            got = labels[key]
            here = got.get(id, {}).get("task_type", "-")
            there = got.get(previous[id], {}).get("task_type", "-")
            cells.append(here if here == there else f"**{here}** (was {there})")
        ask = found[id]["ask"].strip().replace("\n", " ").replace("|", "/")[:60]
        prior = found[previous[id]]["ask"].strip().replace("\n", " ").replace("|", "/")[:60]
        say(f"| {ask} | {prior} | " + " | ".join(cells) + " |")

    if ("before", "haiku") in labels and ("after", "haiku") in labels:
        a, b = labels[("before", "haiku")], labels[("after", "haiku")]
        moved = [id for id in chosen if id in a and id in b and a[id] != b[id]]
        say(f"\n## Haiku before vs after: {len(moved)} turns moved\n")
        say("| ask | before | after |\n|---|---|---|")
        for id in moved:
            ask = found[id]["ask"].strip().replace("\n", " ").replace("|", "/")[:100]
            fmt = lambda label: f"{label['task_type']} / {label['complexity']}"  # noqa: E731
            say(f"| {ask} | {fmt(a[id])} | {fmt(b[id])} |")

    text = "\n".join(report) + "\n"
    with open(os.path.join(out_dir, "report.md"), "w") as f:
        f.write(text)
    print(text)
    print(f"written to {out_dir}")


if __name__ == "__main__":
    main()
