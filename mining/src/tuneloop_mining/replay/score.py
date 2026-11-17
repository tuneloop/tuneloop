"""A cell's score (docs/task-replay.md §5.7): the grader's answer, scored by its rubric, composed with the
mechanical gates. Enterprise's `eval/taskreplay/verify.py`, its v2 path (`GRADER_SPECS`, `spec_for` for a v2
task, `evaluate`) with only the checks that path runs; the judge checks of its older replays stay behind.

A check may `requires` others; a dependent whose prerequisite didn't pass is skipped (scored 0). Every gate is
weight 0: it decides whether to score, never adds to the score.

`evaluate` reads the cell's files from a folder laid out as enterprise's cell folder was:
  baseline.json        each test command's suite at the task's start ({"tests": [...]})
  verifier/            what the verifier phase left (agent.patch, new_tests.txt, and tests/<n>/ per command:
                       exit, junit.xml, new_tests.txt, onbase.exit, ...)
  grader/grade.json    the grader's answer (`grader.py`)
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from . import files_check, rubrics, tests_check


@dataclass
class Evidence:
    """What checks read, built once per cell."""

    task: dict  # {type, gt_git}: the task type, and whether its reference is a diff
    produced: str  # what the candidate told the user
    diff: str  # the candidate's patch from `start`
    reference: str  # the reference: its patch for a code task, else its text
    scratch: dict = field(default_factory=dict)


@dataclass
class CheckResult:
    name: str
    kind: str  # "deterministic" | "judge" | "criterion"
    score: float  # 0..1
    weight: float
    passed: bool
    detail: str
    informational: bool = False  # criterion sub-rows: shown for audit, excluded from compose


CheckFn = Callable[[Evidence, dict], CheckResult]
REGISTRY: dict[str, CheckFn] = {}


def register(name: str) -> Callable[[CheckFn], CheckFn]:
    def deco(fn: CheckFn) -> CheckFn:
        REGISTRY[name] = fn
        return fn

    return deco


def _clamp01(x: float) -> float:
    return 0.0 if x < 0 else 1.0 if x > 1 else x


def verdict_from_score(s: float) -> str:
    return "resolved" if s >= 0.8 else "partial" if s >= 0.4 else "unresolved"


# ── checks ────────────────────────────────────────────────────────────────────


@register("patch_nonempty")
def check_patch_nonempty(ev: Evidence, args: dict) -> CheckResult:
    """The candidate actually changed code: a gate for code tasks."""
    n = len([ln for ln in ev.diff.splitlines() if ln.startswith(("+", "-")) and not ln.startswith(("+++", "---"))])
    return CheckResult(
        "patch_nonempty",
        "deterministic",
        1.0 if n else 0.0,
        float(args.get("weight", 1)),
        n > 0,
        f"{n} changed line(s)",
    )


@register("output_present")
def check_output_present(ev: Evidence, args: dict) -> CheckResult:
    """Did the candidate produce a deliverable at all: any answer text, or any files it wrote. No minimum
    length: a short answer is the grader's to score low, not the gate's to block."""
    words = len((ev.produced or "").split())
    wrote_files = bool((ev.diff or "").strip())
    ok = words > 0 or wrote_files
    detail = f"{words} words" + ("; authored files" if wrote_files else "") + (" (empty)" if not ok else "")
    return CheckResult("output_present", "deterministic", 1.0 if ok else 0.0, float(args.get("weight", 1)), ok, detail)


@register("grader")
def check_grader(ev: Evidence, args: dict) -> CheckResult:
    """The in-sandbox grader's answer (`grader.py`), scored by its rubric (`rubrics.compose`). Its criteria
    become informational sub-rows. No answer (the grader failed or did not run) leaves the cell ungraded
    rather than scored 0, so it can be graded later."""
    weight = float(args.get("weight", 1))
    trial = ev.scratch.get("trial_dir")
    path = Path(trial) / "grader" / "grade.json" if trial else None
    doc = json.loads(path.read_text()) if path and path.exists() else {}
    if not doc.get("ok") or not isinstance(doc.get("answer"), dict):
        ev.scratch["ungraded"] = doc.get("error") or "the grader did not run"
        return CheckResult("grader", "judge", 0.0, weight, False, f"not graded: {ev.scratch['ungraded']}")
    c = rubrics.compose(doc["rubric"], doc["answer"])
    ev.scratch["analysis"] = c["analysis"]
    ev.scratch["criteria"] = [
        {
            "name": r["name"],
            "weight": r["weight"],
            "score": r["score"],
            "note": f"{r['label']}: {r['note']}" if r["note"] else r["label"],
        }
        for r in c["criteria"]
    ]
    if c["cap"]:
        ev.scratch["cap"] = c["cap"]
    if c["environment"]:
        ev.scratch["environment"] = c["environment"]
    if c["score"] is None:
        ev.scratch["ungraded"] = "no criterion of the rubric applies"
        return CheckResult(f"grader:{doc['rubric']}", "judge", 0.0, weight, False, ev.scratch["ungraded"])
    return CheckResult(
        f"grader:{doc['rubric']}",
        "judge",
        c["score"],
        weight,
        c["score"] >= float(args.get("threshold", 0.4)),
        f"{doc['rubric']} rubric, graded in the sandbox ({doc.get('turns')} turns)",
    )


@register("files_touched")
def check_files_touched(ev: Evidence, args: dict) -> CheckResult:
    """Scope: how much of the work the reference did was even attempted. A diagnostic at weight 0: a candidate
    may put the same change in other files, so partial coverage is information, not a failure."""
    weight = float(args.get("weight", 0))
    r = files_check.compare(ev.diff, ev.reference)
    if r["required"] == 0:
        return CheckResult("files_touched", "deterministic", 0.0, weight, True, files_check.detail(r))
    ev.scratch["files_touched"] = r
    recall = r["recall"] or 0.0
    floor = float(args.get("floor", 0.2))
    return CheckResult(
        "files_touched", "deterministic", round(recall, 3), weight, recall >= floor, files_check.detail(r)
    )


@register("tests_p2p")
def check_tests_p2p(ev: Evidence, args: dict) -> CheckResult:
    """Pass-to-pass gate: did the candidate break a test that passed at the start? Weight 0: a regression
    decides whether to score. An absent measurement passes: it must never be charged to the model."""
    trial = ev.scratch.get("trial_dir")
    if not trial:
        return CheckResult(
            "tests_p2p",
            "deterministic",
            1.0,
            float(args.get("weight", 0)),
            True,
            "no trial dir available — gate not applied",
        )
    r = tests_check.evaluate_p2p(Path(trial))
    ev.scratch["p2p"] = r
    return CheckResult(
        "tests_p2p",
        "deterministic",
        1.0 if r["passed"] else 0.0,
        float(args.get("weight", 0)),
        r["passed"],
        r["detail"],
    )


@register("tests_fail_on_base")
def check_tests_fail_on_base(ev: Evidence, args: dict) -> CheckResult:
    """Are the candidate's own new tests real? Scores; n/a when it wrote none, unless the reference wrote
    tests and the candidate didn't (then a small penalty)."""
    weight = float(args.get("weight", 1))
    if files_check.has_tests(ev.reference) and not files_check.has_tests(ev.diff):
        pen = float(args.get("no_test_penalty", 0.2))
        return CheckResult(
            "tests_fail_on_base:no_tests",
            "deterministic",
            pen,
            weight,
            False,
            "the reference added test(s) but the candidate wrote none — test-writing was part of this task",
        )
    trial = ev.scratch.get("trial_dir")
    if not trial:
        return CheckResult("tests_fail_on_base", "deterministic", 1.0, 0.0, True, "no trial dir — not applied")
    r = tests_check.evaluate_fail_on_base(Path(trial), inline=files_check.has_inline_tests(ev.diff))
    ev.scratch["fail_on_base"] = r
    if not r["applicable"]:
        # weight 0: an n/a neither helps nor hurts
        return CheckResult("tests_fail_on_base", "deterministic", 0.0, 0.0, True, r["detail"])
    return CheckResult(
        f"tests_fail_on_base:{r['outcome']}", "deterministic", r["score"], weight, r["score"] >= 1.0, r["detail"]
    )


_JUDGED = ("grader",)


def _run_check(sc: dict, ev: Evidence) -> CheckResult:
    """Run one spec check; unknown names and check bugs fail closed (score 0)."""
    fn = REGISTRY.get(sc.get("name", ""))
    args = dict(sc.get("args") or {})
    args.setdefault("weight", sc.get("weight", 1))
    kind = "judge" if sc.get("name") in _JUDGED else "deterministic"
    if not fn:
        return CheckResult(
            sc.get("name", "?"), kind, 0.0, float(sc.get("weight", 1)), False, f"unknown check '{sc.get('name')}'"
        )
    try:
        return fn(ev, args)
    except Exception as e:  # a check bug scores 0, never aborts grading
        return CheckResult(sc.get("name", "?"), kind, 0.0, float(sc.get("weight", 1)), False, f"check error: {e}")


def _compose(mode: str, results: list[CheckResult]) -> float:
    scored = [r for r in results if not r.informational]
    if not scored:
        return 0.0
    if mode == "gate":
        return 1.0 if all(r.passed for r in scored) else 0.0
    total = sum(r.weight for r in scored)
    return sum(r.score * r.weight for r in scored) / total if total > 0 else 0.0


# ── per-type specs ────────────────────────────────────────────────────────────


def _graded(gate: str) -> dict:
    return {
        "mode": "weighted",
        "checks": [
            {"name": gate, "weight": 0},
            {"name": "grader", "weight": 3, "requires": [gate]},
        ],
    }


GRADER_SPECS: dict[str, dict] = {
    "implement": {
        "mode": "weighted",
        "checks": [
            {"name": "patch_nonempty", "weight": 0},
            {"name": "tests_p2p", "weight": 0, "requires": ["patch_nonempty"]},
            {"name": "grader", "weight": 3, "requires": ["patch_nonempty", "tests_p2p"]},
            {"name": "tests_fail_on_base", "weight": 1, "requires": ["patch_nonempty", "tests_p2p"]},
            {"name": "files_touched", "weight": 0, "role": "diagnostic"},
        ],
    },
    "code": _graded("patch_nonempty"),  # debug or testing whose reference is a fix or tests
    "text": _graded("output_present"),
    # A study's session run while SESSION_GATES is off (AL-277): the grader alone.
    "session": {"mode": "weighted", "checks": [{"name": "grader", "weight": 3}]},
}

# Whether a study's session run is gated and checked as a task is (AL-277: off for now). Off, it is scored by its
# grader alone: no patch_nonempty, output_present or tests_p2p gate, no tests_fail_on_base, no files_touched. The
# tests those read are off with it (`cell.SESSION_LIMITS.tests`).
SESSION_GATES = False


def _validate_specs() -> None:
    """A weight-0 gate must gate everything that scores: wiring `requires` by hand fails silently in the
    direction that inflates scores, so it is asserted. A diagnostic (role="diagnostic") blocks nothing."""
    for name, spec in GRADER_SPECS.items():
        checks = spec["checks"]
        gates = {c["name"] for c in checks if not c.get("weight") and c.get("role") != "diagnostic"}
        for c in checks:
            if not c.get("weight"):
                continue
            missing = gates - set(c.get("requires") or ())
            if missing:
                raise AssertionError(
                    f"grader {name}: scoring check {c['name']!r} (weight {c['weight']}) does "
                    f"not require gate(s) {sorted(missing)} — it can score around them"
                )


_validate_specs()


def spec_for(task: dict) -> dict:
    """A task type's checks. A study's session run (`session`) is scored by its grader alone while SESSION_GATES is
    off. On, it is gated as an implement cell is when its session's reference has patches (a run that changed
    nothing, or broke a passing test, is not scored), and on its output otherwise."""
    ttype = task.get("type")
    if ttype == "session" and not SESSION_GATES:
        return GRADER_SPECS["session"]
    if ttype == "coding:implement" or (ttype == "session" and task.get("gt_git")):
        return GRADER_SPECS["implement"]
    code = ttype in ("coding:debug", "coding:testing") and bool(task.get("gt_git"))
    return GRADER_SPECS["code" if code else "text"]


def evaluate(task: dict, produced: str, diff: str, reference: str, trial_dir: str | None = None) -> dict:
    """Grade one cell: run the task type's checks (honouring `requires`) and compose the score.
    {score (None when ungraded), verdict, analysis, checks[]}."""
    spec = spec_for(task)
    ev = Evidence(task=task, produced=produced or "", diff=diff or "", reference=reference or "")
    if trial_dir:
        ev.scratch["trial_dir"] = trial_dir
    results: list[CheckResult] = []
    passed: set[str] = set()
    for sc in spec.get("checks", []):
        unmet = [r for r in (sc.get("requires") or []) if r not in passed]
        if unmet:
            kind = "judge" if sc.get("name") in _JUDGED else "deterministic"
            results.append(
                CheckResult(
                    sc.get("name", "?"),
                    kind,
                    0.0,
                    float(sc.get("weight", 1)),
                    False,
                    f"skipped: requires {', '.join(unmet)}",
                )
            )
            continue
        r = _run_check(sc, ev)
        results.append(r)
        if r.passed:
            passed.add(sc.get("name", r.name))
            passed.add(r.name)

    # the rubric's criteria as informational sub-rows: which dimension drove the score
    for c in ev.scratch.get("criteria", []):
        cs = c.get("score")
        if cs is None:  # n/a: shown, and already left out of the rubric's own weights
            results.append(
                CheckResult(
                    c["name"],
                    "criterion",
                    0.0,
                    float(c.get("weight", 1)),
                    True,
                    c.get("note") or "n/a",
                    informational=True,
                )
            )
            continue
        results.append(
            CheckResult(
                c["name"],
                "criterion",
                _clamp01(float(cs)),
                float(c.get("weight", 1)),
                float(cs) >= 0.4,
                c.get("note", ""),
                informational=True,
            )
        )

    env = ev.scratch.get("environment")
    if env:  # whether the synthetic environment affected the run: shown and filterable, never scored
        verdict = env.get("verdict") or ""
        detail = (
            f"{verdict}: " + "; ".join(env.get("gaps") or []) + (f" | {env['evidence']}" if env.get("evidence") else "")
        )
        if verdict == "blocked":
            detail += " | another path existed" if env.get("another_path") else " | no other path"
        results.append(
            CheckResult(
                "environment",
                "deterministic",
                {"no": 1.0, "worked_around": 0.5}.get(verdict, 0.0),
                0.0,
                verdict != "blocked",
                detail[:2000],
                informational=True,
            )
        )

    reward = _compose(spec.get("mode", "weighted"), results)
    cap = ev.scratch.get("cap")
    if cap and reward > cap["value"]:  # a label bad enough that weighting alone would hide it
        results.append(
            CheckResult(
                "cap",
                "deterministic",
                cap["value"],
                0.0,
                False,
                f"score capped at {cap['value']}: {cap['reason']}",
                informational=True,
            )
        )
        reward = cap["value"]
    reward = round(reward, 4)
    analysis = ev.scratch.get("analysis") or "; ".join(f"{r.name}: {r.detail}" for r in results)
    ungraded = ev.scratch.get("ungraded") and any(
        r.name == "grader" or r.name.startswith("grader:") for r in results if not r.detail.startswith("skipped")
    )
    return {
        "score": None if ungraded else reward,
        "verdict": "ungraded" if ungraded else verdict_from_score(reward),
        "analysis": (f"Not graded: {ev.scratch['ungraded']}" if ungraded else analysis) or "No output produced.",
        "checks": [
            {
                "name": r.name,
                "kind": r.kind,
                "score": round(r.score, 4),
                "weight": r.weight,
                "passed": r.passed,
                "detail": r.detail,
                "informational": r.informational,
            }
            for r in results
        ],
    }
