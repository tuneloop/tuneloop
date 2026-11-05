"""
Routing evidence (docs/task-replay.md §6), what the routing rules are read from. Enterprise's
`eval/taskreplay/replay/routing.py`, ported as it is. For each slice of the routable dimensions (task type,
complexity, repo: what a dataset is built on and the gateway routes by) that MIN_TASKS tasks share, and each two
sides: how far the cheaper is behind the dearer on the combined rating (the leaderboard's headline, both the judge's
matches and the cells' own scores), how that gap spreads over resampled tasks, and what each costs per task (the
agent's cost: what a user of the model would pay, not the replay's own). The reader applies the margin: a slice is a
win for a candidate when the gap's lower bound clears it, at a stricter level the narrower the slice
(control-plane `replay-rules.ts`).
"""

from __future__ import annotations

import itertools
import random
from collections import defaultdict

from . import pairwise

DIMENSIONS = ("task_type", "complexity", "repo")
MIN_TASKS = 10  # a slice that fewer tasks share is not reported
BOOT = 1000
QUANTILES = (0.005, 0.01, 0.025, 0.05, 0.1, 0.5, 0.9, 0.95, 0.975, 0.99, 0.995)


def slices(attrs: dict[str, dict]) -> list[dict]:
    """Every combination of dimension values that MIN_TASKS tasks share: {} (all of them), then one, two and three
    dimensions."""
    out = [{}] if len(attrs) >= MIN_TASKS else []
    for r in range(1, len(DIMENSIONS) + 1):
        for dims in itertools.combinations(DIMENSIONS, r):
            groups: dict[tuple, int] = defaultdict(int)
            for a in attrs.values():
                if all(a.get(d) for d in dims):
                    groups[tuple(a[d] for d in dims)] += 1
            out += [dict(zip(dims, k)) for k, n in sorted(groups.items()) if n >= MIN_TASKS]
    return out


def _fit(games: list[tuple[str, str, float]]) -> dict[str, float]:
    return pairwise.elo(pairwise.bradley_terry(games, iters=200)) if games else {}


def _mean(values: list[float]) -> float:
    return sum(values) / len(values)


def evidence(judgments: list[dict], cells: list[dict], boot: int = BOOT, seed: int = 7) -> list[dict]:
    """The rows of taskreplay_routing: per slice and two models, the cheaper (candidate) against the dearer
    (baseline)."""
    attrs: dict[str, dict] = {}
    cost: dict[tuple[str, str], list[float]] = defaultdict(list)
    score: dict[tuple[str, str], list[float]] = defaultdict(list)
    for c in cells:
        attrs[c["task"]] = {d: c.get(d) for d in DIMENSIONS}
        score[(c["task"], c["model"])].append(c["score"])
        if c.get("cost") is not None:
            cost[(c["task"], c["model"])].append(c["cost"])
    by_task: dict[str, list[tuple]] = defaultdict(list)  # (A, B, A's result, judged?)
    for m in judgments:
        if m["task"] in attrs:
            by_task[m["task"]].append((m["A"]["model"], m["B"]["model"], pairwise.a_score(m), True))
    for m in pairwise.score_matches(cells):
        by_task[m["task"]].append((m["A"]["model"], m["B"]["model"], pairwise.a_score(m), False))

    rng = random.Random(seed)
    rows = []
    for sl in slices(attrs):
        tasks = sorted(t for t, a in attrs.items() if by_task.get(t) and all(a.get(d) == v for d, v in sl.items()))
        if len(tasks) < MIN_TASKS:
            continue
        games = [g for t in tasks for g in by_task[t]]
        point = _fit([g[:3] for g in games])
        judged, own = _fit([g[:3] for g in games if g[3]]), _fit([g[:3] for g in games if not g[3]])
        samples: dict[tuple[str, str], list[float]] = defaultdict(list)
        for _ in range(boot):
            pick = [g[:3] for t in (rng.choice(tasks) for _ in tasks) for g in by_task[t]]
            fitted = _fit(pick)
            if len(fitted) == len(point):
                for a, b in itertools.permutations(point, 2):
                    samples[(a, b)].append(fitted[a] - fitted[b])
        for x, y in itertools.combinations(sorted(point), 2):
            both = [t for t in tasks if cost.get((t, x)) and cost.get((t, y))]
            if len(both) < MIN_TASKS or not samples.get((x, y)):
                continue
            cx, cy = _mean([_mean(cost[(t, x)]) for t in both]), _mean([_mean(cost[(t, y)]) for t in both])
            base, cand, cb, cc = (x, y, cx, cy) if cx >= cy else (y, x, cy, cx)
            gaps = sorted(samples[(cand, base)])
            record = {"wins": 0, "ties": 0, "losses": 0}
            for t in both:
                for a, b, s, is_judged in by_task[t]:
                    if is_judged and {a, b} == {cand, base}:
                        mine = s if a == cand else 1 - s
                        record["wins" if mine > 0.5 else "ties" if mine == 0.5 else "losses"] += 1
            rows.append(
                {
                    "slice": sl,
                    "baseline": base,
                    "candidate": cand,
                    "tasks": len(both),
                    "gap": round(point[cand] - point[base], 1),
                    "quantiles": {str(p): round(gaps[min(len(gaps) - 1, int(p * len(gaps)))], 1) for p in QUANTILES},
                    "parts": {
                        "pairwise": round(judged[cand] - judged[base], 1)
                        if cand in judged and base in judged
                        else None,
                        "per_cell": round(own[cand] - own[base], 1) if cand in own and base in own else None,
                        "judge": record,
                        "scores": {
                            "baseline": round(_mean([_mean(score[(t, base)]) for t in both]), 4),
                            "candidate": round(_mean([_mean(score[(t, cand)]) for t in both]), 4),
                        },
                    },
                    "cost": {
                        "baseline": round(cb, 4),
                        "candidate": round(cc, 4),
                        "savings": round(1 - cc / cb, 4) if cb else None,
                    },
                }
            )
    return rows
