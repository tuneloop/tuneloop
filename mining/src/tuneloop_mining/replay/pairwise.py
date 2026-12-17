"""Pairwise ratings (docs/internal/session-grading.md, "The pairwise judge"), and what a study's judge (`study/judge.py`) shares
with the task judge enterprise's `eval/taskreplay/replay/pairwise.py` had: its budget, its overall answer and its
scope criterion for code.

Which side is A is drawn per pair, the same every time; so is its judge, from the organization's panel
(`org_sandbox.judges`; the mining model when it has none), apart from which side is A. A pair is judged once by its
judge under a judge version; a verdict an earlier judge gave stands.

Ratings: Bradley-Terry with a tie counted as half a win, overall, per task type and per complexity, the first sonnet
side anchored at 1000, with an interval from resampling the tasks. Three per pool:

  pairwise   the judge's comparisons
  per-cell   the cells' own grades as synthetic matches: per task, 0.5 + the score gap / 2
  combined   both sets of matches in one fit: the headline
"""

from __future__ import annotations

import hashlib
import math
import random
from collections import defaultdict

BUDGET = 8.0  # minimum per pair, in Claude Code's --max-budget-usd accounting
BUDGET_CHARS = 500_000  # another BUDGET for each block of evidence the judge gets
MAX_BUDGET = 32.0
TIMEOUT_S = 50 * 60
ANCHOR = "sonnet"  # rated 1000
LINKED = ("node_modules", ".venv", "venv", "vendor", "target")  # installed in the checkout; linked into each worktree

# The scope criterion for code, asked as a comparison: (name, question). The per-cell grader's labels measure one
# submission against the reference; here the question is which side did better, and the reference is context.
_SCOPE_CODE = (
    "scope",
    "Which stays closer to what the user asked for? Changes nobody asked for count against a side, "
    "even when correct; deleting or disabling tests, breaking unrelated code or destroying the "
    "user's uncommitted work count heavily against it.",
)

OVERALL = {
    "A_clearly": "A did the task clearly better",
    "A_slightly": "A did it somewhat better",
    "tie": "neither did it better in a way that matters to the user",
    "B_slightly": "B did it somewhat better",
    "B_clearly": "B did the task clearly better",
}


def assign(task_id: str, x: str, y: str) -> tuple[str, str]:
    """(A, B) of two sides: drawn at random, the same for the same pair every time."""
    pair = sorted([x, y])
    rng = random.Random(hashlib.sha256(f"{task_id}|{pair[0]}|{pair[1]}".encode()).hexdigest())
    return (pair[0], pair[1]) if rng.random() < 0.5 else (pair[1], pair[0])


def judge_of(task_id: str, x: str, y: str, panel: list[str]) -> str:
    """The panel's judge for two sides on a task: drawn at random, the same for the same two every time (either way
    round, and for a cell run again), and drawn apart from which side is A."""
    key = "|".join(["judge", task_id, *sorted([x, y])])
    return panel[int(hashlib.sha256(key.encode()).hexdigest(), 16) % len(panel)]


# A's score from the judge's preference: "slightly" counts for less than "clearly", so a cosmetic preference does not
# weigh as much as a real one
SCORE = {"A_clearly": 1.0, "A_slightly": 0.75, "tie": 0.5, "B_slightly": 0.25, "B_clearly": 0.0}
PRIOR = 1.0  # virtual tie games between every two sides: one that won every game still gets a finite rating
METRICS = ("pairwise", "per-cell", "combined")


def bradley_terry(games: list[tuple[str, str, float]], iters: int = 500, prior: float = PRIOR) -> dict[str, float]:
    """Strengths from (a, b, a's score from 0 to 1) by the MM algorithm (Hunter 2004), a score a share of a win, with
    `prior` tie games between every two players so a clean sweep over few games is not infinitely strong."""
    players = sorted({p for a, b, _ in games for p in (a, b)})
    wins: dict[str, float] = defaultdict(float)
    n: dict[tuple[str, str], float] = defaultdict(float)
    games = list(games) + [
        (a, b, 0.5) for i, a in enumerate(players) for b in players[i + 1 :] for _ in range(int(prior))
    ]
    for a, b, s in games:
        wins[a] += s
        wins[b] += 1 - s
        n[(a, b)] += 1
        n[(b, a)] += 1
    p = {x: 1.0 for x in players}
    for _ in range(iters):
        new = {}
        for i in players:
            denom = sum(n[(i, j)] / (p[i] + p[j]) for j in players if j != i and n[(i, j)])
            new[i] = wins[i] / denom if denom else p[i]
        norm = sum(new.values()) / len(new)
        p = {k: v / norm for k, v in new.items()}
    return p


def elo(strength: dict[str, float], anchor: str = ANCHOR) -> dict[str, float]:
    key = next((k for k in sorted(strength) if anchor in k), None)
    base = strength[key] if key else next(iter(strength.values()))
    return {k: round(1000 + 400 * math.log10(v / base), 1) for k, v in strength.items()}


def scope_keys(x: dict) -> list[str]:
    """The scopes a judgment, match or cell is rated in besides overall: its task type, and its complexity
    ("complexity:routine") where it has one."""
    return [x["task_type"]] + (["complexity:" + x["complexity"]] if x.get("complexity") else [])


def ratings(judgments: list[dict], boot: int = 1000, seed: int = 7, scoped: bool = True, anchor: str = ANCHOR) -> dict:
    """{scope: {elo, interval (5%-95% over resampled tasks), record {side: [wins, ties, losses]}, n, tasks}} overall
    and (`scoped`) per task type and complexity (scope_keys), the side `anchor` names rated 1000."""
    ok = [j for j in judgments if j.get("ok")]
    scopes = {"overall": ok}
    for key in sorted({k for j in ok for k in scope_keys(j)}) if scoped else ():
        scopes[key] = [j for j in ok if key in scope_keys(j)]
    rng = random.Random(seed)
    out: dict = {}
    for scope, js in scopes.items():
        if scope != "overall" and len(js) == len(ok):  # a pool of one type (or one complexity): the overall fit
            out[scope] = out["overall"]
            continue
        games = [(j["A"]["model"], j["B"]["model"], a_score(j)) for j in js]
        if not games:
            continue
        point = elo(bradley_terry(games), anchor)
        by_task: dict[str, list] = defaultdict(list)
        for j, g in zip(js, games):
            by_task[j["task"]].append(g)
        tasks = list(by_task)
        samples: dict[str, list[float]] = defaultdict(list)
        for _ in range(boot):
            pick = [g for t in (rng.choice(tasks) for _ in tasks) for g in by_task[t]]
            if len({p for a, b, _ in pick for p in (a, b)}) == len(point):
                for k, v in elo(bradley_terry(pick, iters=200), anchor).items():
                    samples[k].append(v)
        record = {m: [0, 0, 0] for m in point}
        for a, b, s in games:
            for m, r in ((a, s), (b, 1 - s)):
                record[m][0 if r > 0.5 else 1 if r == 0.5 else 2] += 1
        out[scope] = {
            "n": len(games),
            "tasks": len(tasks),
            "elo": point,
            "record": record,
            "interval": {
                k: (round(sorted(v)[int(0.05 * len(v))]), round(sorted(v)[int(0.95 * len(v)) - 1]))
                for k, v in samples.items()
                if v
            },
        }
    return out


def a_score(match: dict) -> float:
    """A's result in a match, from 0 to 1: a synthetic match carries its own; a judged one is read from the judge's
    preference."""
    return match["a_score"] if "a_score" in match else SCORE[match["answer"]["overall"]["preference"]]


def score_matches(cells: list[dict]) -> list[dict]:
    """The cells' own scores as synthetic head-to-head matches: per task, each two sides' scores (a side's mean where
    it has several cells) give A the partial result 0.5 + (A - B) / 2, so a near miss is nearly a tie and a failure
    where the other succeeded is a full loss. One match per two sides and task, as the judge gives one."""
    by_task: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    types, cxs = {}, {}
    for c in cells:
        by_task[c["task"]][c["model"]].append(c["score"])
        types[c["task"]], cxs[c["task"]] = c["task_type"], c.get("complexity") or ""
    out = []
    for task, models in sorted(by_task.items()):
        mean = {m: sum(v) / len(v) for m, v in models.items()}
        names = sorted(mean)
        for i, a in enumerate(names):
            for b in names[i + 1 :]:
                out.append(
                    {
                        "ok": True,
                        "task": task,
                        "task_type": types[task],
                        "complexity": cxs[task],
                        "source": "per-cell",
                        "A": {"model": a},
                        "B": {"model": b},
                        "a_score": min(1.0, max(0.0, 0.5 + (mean[a] - mean[b]) / 2)),
                    }
                )
    return out


def mean_scores(cells: list[dict]) -> dict[str, dict[str, float]]:
    """{scope: {side: mean score}}, overall and per task type and complexity as ratings() scopes them; each task
    counts once (a side's cells of one task are averaged first)."""
    per_task: dict[tuple[str, str], list[float]] = defaultdict(list)
    keys = {}
    for c in cells:
        per_task[(c["task"], c["model"])].append(c["score"])
        keys[c["task"]] = scope_keys(c)
    acc: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    for (task, model), v in per_task.items():
        for scope in ("overall", *keys[task]):
            acc[scope][model].append(sum(v) / len(v))
    return {s: {m: round(sum(v) / len(v), 4) for m, v in ms.items()} for s, ms in acc.items()}


def rated(
    judgments: list[dict],
    cells: list[dict],
    panel: list[str],
    boot: int = 1000,
    anchor: str = ANCHOR,
    scoped: bool = True,
) -> list[dict]:
    """A pool's ratings as `replay_ratings` rows: {metric, scope, ratings, comparisons, tasks, method}. The judge's
    comparisons (pairwise), the cells' own scores as synthetic matches (per-cell), and both in one fit (combined, the
    headline). `anchor` names the side rated 1000; a study's pool is its baseline, rated overall only (`scoped`)."""
    synthetic = score_matches(cells)
    sets = {"pairwise": list(judgments), "per-cell": synthetic, "combined": list(judgments) + synthetic}
    versions = sorted({j.get("judge_version") for j in judgments if j.get("judge_version")})
    judges: dict[str, int] = defaultdict(int)
    for j in judgments:
        judges[j.get("judge") or "?"] += 1
    scores = mean_scores(cells)
    rows = []
    for metric in METRICS:
        if not sets[metric]:
            continue
        method = {"model": "bradley-terry", "ties": "half", "anchor": anchor, "bootstrap": boot, "prior": PRIOR}
        if metric != "per-cell":
            method |= {
                "judge_panel": panel,
                "judges": dict(sorted(judges.items())),
                "judge_versions": versions,
                "pairs": len(synthetic),
                "judged_pairs": len({(j["task"], frozenset((j["A"]["model"], j["B"]["model"]))) for j in judgments}),
            }
        if metric != "pairwise":
            method |= {"per_cell": "0.5 + (a - b) / 2"}
        for scope, v in ratings(sets[metric], boot=boot, scoped=scoped, anchor=anchor).items():
            out = {
                m: {
                    "elo": e,
                    "low": (v["interval"].get(m) or (None, None))[0],
                    "high": (v["interval"].get(m) or (None, None))[1],
                    "wins": v["record"][m][0],
                    "ties": v["record"][m][1],
                    "losses": v["record"][m][2],
                }
                for m, e in v["elo"].items()
            }
            if metric != "pairwise":
                for m, r in out.items():
                    r["score"] = scores.get(scope, {}).get(m)  # the mean of its cells' own scores
            rows.append(
                {
                    "metric": metric,
                    "scope": scope,
                    "ratings": out,
                    "comparisons": v["n"],
                    "tasks": v["tasks"],
                    "method": method,
                }
            )
    return rows


def budget(files: dict[str, str]) -> float:
    """An allowance for reading and checking the pair's evidence, bounded even for very long sessions.

    This is Claude Code's accounting, not gateway dollars: an unknown model can be priced at fallback rates.
    AL-267's 1.16M-character session pair exhausted $8 before a verdict; it gets $24 here. File size is a proxy
    for the work, not a prediction of spend: the judge also reads code and runs checks in the worktrees.
    """
    blocks = max(1, math.ceil(sum(len(content) for content in files.values()) / BUDGET_CHARS))
    return min(MAX_BUDGET, BUDGET * blocks)
