#!/usr/bin/env python3
"""Read the shadow columns migrations 006 and 009 fill.

`scripts/routing-replay.py` replays the routing blocks over captured traffic to
correct them. This is the other half: what the deployed blocks actually recorded
while serving, which is the only place cluster traffic differs from a replay --
new models, concurrent subagents, other people's sessions.

Five questions, in the order PLAN.md §9 "Where this stands" asks them:

    mix        the distribution of turn kinds, and the drift alarm -- several
               harness classes match on strings the client owns, so a client
               release that rewords one shows up here as a class emptying out
               while `user` swells.
    warmth     what the shadow table predicted against what the provider
               reported. The number to watch is false *warm*: believing a cold
               cache warm prices staying as cheap and switching as costly on
               exactly the turns where switching was free, and it is the one
               class of error the table exists to have none of.
    pin        whether a decision was already in hand for this lineage, and
               whether it named the model that actually served. The live half
               of R1's exit criterion -- the replay's half is
               `scripts/routing-replay.py`.
    horizon    API calls governed per decision. §3 prices a rebuild over this
               and says to observe it rather than guess it.
    error      the predicted prefix size against what actually landed. Its tail
               is what would misprice a switch.

Needs `psql` on PATH and DATABASE_URL, or `--kubectl` to run psql inside the
cluster's postgres pod instead, which needs no port-forward and no local copy
of the password.

Usage:
    scripts/shadow-report.py --kubectl
    scripts/shadow-report.py --since 2026-09-12
    scripts/shadow-report.py --kubectl --false-warms   # one row per miss
"""

import argparse
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# The security monitor carries its own cache lineage and never carries a
# decision, so it is excluded from the horizon rather than counted as traffic a
# decision governs. It is left *in* the mix, which is where its share is the
# point.
NOT_A_DECISION = "coalesce(harness_prompt_kind, '') <> 'security_monitor'"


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
    sys.exit("no DATABASE_URL in the environment or ./.env; or pass --kubectl")


def querier(use_kubectl, namespace, pod):
    """A function from SQL to rows, running psql locally or in the pod."""
    def run(sql):
        if use_kubectl:
            argv = ["kubectl", "-n", namespace, "exec", pod, "--",
                    "psql", "-U", "router", "-d", "router"]
        else:
            argv = ["psql", database_url()]
        out = subprocess.run(
            argv + ["-At", "-F", "\t", "-c", sql], capture_output=True, text=True,
        )
        if out.returncode != 0:
            sys.exit(out.stderr.strip())
        return [line.split("\t") for line in out.stdout.splitlines() if line.strip()]
    return run


def table(headers, rows, aligns=None):
    if not rows:
        print("  (none)")
        return
    widths = [len(h) for h in headers]
    for r in rows:
        for i, cell in enumerate(r):
            widths[i] = max(widths[i], len(str(cell)))
    aligns = aligns or ["<"] * len(headers)
    line = "  " + "  ".join(
        "{:%s%d}" % (a, w) for a, w in zip(aligns, widths))
    print(line.format(*headers))
    print("  " + "  ".join("-" * w for w in widths))
    for r in rows:
        print(line.format(*[str(c) for c in r]))


def coverage(q, since):
    print("\n== coverage ==\n")
    rows = q(f"""
        select date_trunc('day', received_at)::date, count(*), count(turn_kind)
        from requests where received_at >= '{since}'
        group by 1 order by 1
    """)
    table(["DAY", "ROWS", "SCORED"], rows, ["<", ">", ">"])


def mix(q, since):
    print("\n== turn kinds ==\n")
    rows = q(f"""
        select coalesce(turn_kind, '(null)'), coalesce(harness_prompt_kind, '-'),
               count(*), round(100.0 * count(*) / sum(count(*)) over (), 1)
        from requests where received_at >= '{since}'
        group by 1, 2 order by 3 desc
    """)
    table(["TURN KIND", "PROMPT KIND", "N", "PCT"], rows, ["<", "<", ">", ">"])
    print("\n  A class that empties out is a client release rewording a prompt,")
    print("  not a change in how anyone works. Corpus baseline: monitor 33.8%.")


def warmth(q, since):
    print("\n== warm/cold against what the provider reported ==\n")
    rows = q(f"""
        select cache_warmth,
               case when cache_read_tokens > 0 then 'provider: warm'
                    else 'provider: cold' end,
               count(*)
        from requests
        where received_at >= '{since}' and cache_warmth is not null and status = 200
        group by 1, 2 order by 1, 2
    """)
    table(["PREDICTED", "ACTUAL", "N"], rows, ["<", "<", ">"])

    scored = {(r[0], r[1]): int(r[2]) for r in rows}
    right = sum(n for (p, a), n in scored.items()
                if (p == "warm") == (a == "provider: warm") and p != "unmarked")
    total = sum(n for (p, _), n in scored.items() if p != "unmarked")
    false_warm = scored.get(("warm", "provider: cold"), 0)
    if total:
        print(f"\n  accuracy {100.0 * right / total:.1f}%  "
              f"({right}/{total}, unmarked excluded)")
    print(f"  FALSE WARM {false_warm}" if false_warm else "  false warm 0")

    if false_warm:
        print("\n  where they land:\n")
        rows = q(f"""
            select provider_id, model_upstream, coalesce(turn_kind, '-'), count(*)
            from requests
            where received_at >= '{since}' and cache_warmth = 'warm'
              and cache_read_tokens = 0 and status = 200
            group by 1, 2, 3 order by 4 desc
        """)
        table(["PROVIDER", "UPSTREAM MODEL", "TURN KIND", "N"], rows,
              ["<", "<", "<", ">"])


def false_warms(q, since):
    """One row per false warm, with the concurrent sibling that explains it.

    The writer scores exchanges in *completion* order and stamps an entry's
    expiry from its own `received_at`, so a short request received later but
    finishing first writes an entry that a longer, earlier request then probes
    and finds live -- an entry from its own future. Subagents run concurrently
    with their parent, so this happens inside one conversation, which the
    original placement note assumed it could not.

    `SIBLING WROTE` matching `PREDICTED` exactly is the signature.
    """
    print("\n== false warms, with the sibling that overlapped ==\n")
    rows = q(f"""
        with fw as (
          select id, received_at, session_id, cache_prefix_tokens, duration_ms
          from requests
          where received_at >= '{since}' and cache_warmth = 'warm'
            and cache_read_tokens = 0 and status = 200
        )
        select to_char(fw.received_at, 'MM-DD HH24:MI:SS'),
               fw.cache_prefix_tokens, fw.duration_ms,
               coalesce(to_char(o.received_at, 'HH24:MI:SS'), '-'),
               coalesce(o.cache_creation_tokens::text, '-'),
               coalesce(o.duration_ms::text, '-')
        from fw left join requests o
          on o.session_id = fw.session_id
         and o.received_at > fw.received_at
         and o.cache_creation_tokens = fw.cache_prefix_tokens
         and fw.received_at + (fw.duration_ms || ' ms')::interval
             > o.received_at + (o.duration_ms || ' ms')::interval
        order by fw.received_at
    """)
    table(["TIME", "PREDICTED", "DUR MS", "SIBLING", "SIBLING WROTE", "SIB DUR"],
          rows, ["<", ">", ">", "<", ">", ">"])
    print("\n  A matching SIBLING WROTE is the completion-order inversion.")
    print("  A '-' is not: look there for a shared anchor digest instead,")
    print("  which is the other way a live entry can describe someone else's")
    print("  prefix while CacheScope::SELF_HOSTED is a constant.")


def pins(q, since):
    """What migration 009 records: was a decision already in hand?

    Three states and not two, which is the whole reason the column is nullable.
    A MISS routes to the default tier; an UNAVAILABLE table must hold instead,
    because doing the former on a Redis blip would move every in-flight
    conversation at once. Collapsing them would hide exactly that.
    """
    print("\n== the pin: was a decision already in hand? ==\n")
    rows = q(f"""
        select case when pin_hit is null then 'unavailable'
                    when pin_hit then 'hit' else 'miss' end,
               count(*),
               round(100.0 * count(*) / sum(count(*)) over (), 1)
        from requests
        where received_at >= '{since}' and turn_kind is not null
        group by 1 order by 2 desc
    """)
    table(["PIN", "N", "PCT"], rows, ["<", ">", ">"])
    print("\n  A miss on a turn that does not pin is a lineage whose opening")
    print("  was never captured, or a decision that expired with the prefix it")
    print("  protected. An UNAVAILABLE is Redis, and must never read as a miss.")

    print("\n  does the pin name what actually served?\n")
    # `coalesce(route_model, model_requested)` rather than `model_requested`
    # alone, and the difference arrived with R2. A routed request carries
    # `tuneloop-auto` in `model_requested` and the model that answered in
    # `route_model`, so comparing against the former reports DIFFERS on every
    # routed row -- a pin working exactly as intended, scored as a
    # disagreement. What is wanted on both is "what served", whoever chose it.
    rows = q(f"""
        select case when pin_model = coalesce(route_model, model_requested)
                    then 'agrees' else 'differs' end,
               count(*),
               round(100.0 * count(*) / sum(count(*)) over (), 1)
        from requests
        where received_at >= '{since}' and pin_model is not null
          and coalesce(route_model, model_requested) is not null
        group by 1 order by 2 desc
    """)
    table(["PIN vs SERVED", "N", "PCT"], rows, ["<", ">", ">"])
    print("\n  Named traffic has a ground truth, so this is the live half of")
    print("  R1's exit criterion. DIFFERS is the client changing model between")
    print("  turns -- legitimate -- unless it outruns how often that happens.")

    print("\n  how much traffic is routed, and where does it land?\n")
    # R2's own number. Everything lands on the default tier by construction
    # until R5, so what this says today is how much traffic is on the routed
    # id at all -- the rollout figure, not a distribution.
    rows = q(f"""
        select coalesce(route_tier, '(named)'),
               coalesce(route_model, model_requested, '-'),
               coalesce(route_reason, '-'),
               count(*),
               round(100.0 * count(*) / sum(count(*)) over (), 1)
        from requests
        where received_at >= '{since}'
        group by 1, 2, 3 order by 4 desc limit 12
    """)
    table(["TIER", "MODEL", "REASON", "N", "PCT"], rows, ["<", "<", "<", ">", ">"])
    print("\n  Every routed row reads `default_tier` until R5 computes a real")
    print("  one. A routed row with no reason at all would be the bug: the")
    print("  decision was taken and not written down.")


def horizon(q, since):
    print("\n== horizon: API calls governed per decision ==\n")
    rows = q(f"""
        with marked as (
          select session_id, agent_id, received_at,
                 sum(case when turn_kind in ('user', 'subagent') then 1 else 0 end)
                   over (partition by session_id, coalesce(agent_id, '-')
                         order by received_at rows unbounded preceding) as decision_no
          from requests
          where received_at >= '{since}' and turn_kind is not null and {NOT_A_DECISION}
        ), spans as (
          select session_id, agent_id, decision_no, count(*) as n
          from marked where decision_no > 0 group by 1, 2, 3
        )
        select count(*),
               round(percentile_cont(0.5) within group (order by n)),
               round(avg(n), 1),
               round(percentile_cont(0.9) within group (order by n)),
               max(n)
        from spans
    """)
    table(["DECISIONS", "MEDIAN", "MEAN", "P90", "MAX"], rows, [">"] * 5)
    print("\n  Corpus: median 6, mean 16.2, p90 58, max 63. A rebuild amortises")
    print("  over this, so a shorter horizon makes fewer switches EV-positive.")
    print("\n  Partitioned by LINEAGE, not session, and marking `subagent` as a")
    print("  decision alongside `user` -- both follow R1's `pins()`. Keyed on")
    print("  session alone, a subagent's calls landed inside its parent's span")
    print("  and inflated the one number the EV arithmetic multiplies by.")
    print("  Rows written before R1 have a null agent_id on every Codex")
    print("  request, so a window spanning that change mixes two meanings.")


def error(q, since):
    print("\n== predicted prefix size against what landed ==\n")
    rows = q(f"""
        select count(*),
               round((percentile_cont(0.5) within group (order by err))::numeric * 100, 1),
               round((percentile_cont(0.9) within group (order by err))::numeric * 100, 1),
               round(max(err)::numeric * 100, 1)
        from (
          select abs(cache_prefix_tokens::numeric
                     - (cache_read_tokens + cache_creation_tokens))
                 / nullif(cache_read_tokens + cache_creation_tokens, 0) as err
          from requests
          where received_at >= '{since}' and cache_warmth = 'warm' and status = 200
            and cache_prefix_tokens is not null and cache_read_tokens > 0
        ) e
    """)
    table(["N", "MEDIAN %", "P90 %", "MAX %"], rows, [">"] * 4)


def main():
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--since", default="2026-09-12",
                   help="ignore rows before this; the default is the first day "
                        "the shadow columns were filled")
    p.add_argument("--kubectl", action="store_true",
                   help="run psql inside the cluster's postgres pod")
    p.add_argument("--namespace", default="tuneloop")
    p.add_argument("--pod", default="postgres-0")
    p.add_argument("--false-warms", action="store_true",
                   help="one row per false warm, with the overlapping sibling")
    args = p.parse_args()

    q = querier(args.kubectl, args.namespace, args.pod)
    coverage(q, args.since)
    mix(q, args.since)
    warmth(q, args.since)
    if args.false_warms:
        false_warms(q, args.since)
    pins(q, args.since)
    horizon(q, args.since)
    error(q, args.since)
    print()


if __name__ == "__main__":
    main()
