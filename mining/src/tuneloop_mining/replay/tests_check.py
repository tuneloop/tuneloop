"""What a repo's tests said (docs/task-replay.md §5.5): JUnit read back into
an outcome, and the pass-to-pass baseline a task's cells are measured
against, and the gates that read a cell against it (`evaluate_p2p`,
`evaluate_fail_on_base`). Enterprise's `eval/taskreplay/tests_check.py`, its
v2 half: a replay cell is graded against the baseline measured at its task's
`start`, never one captured per commit.
"""

from __future__ import annotations

import json
import xml.etree.ElementTree as ET
from dataclasses import asdict, dataclass, field
from pathlib import Path


@dataclass
class TestOutcome:
    ran: int
    passed: int
    failed: int
    skipped: int
    exit_code: int | None
    source: str  # "junit" | "exit-code" | "absent"
    # Ids of the tests that PASSED. A green-only gate is too brittle: this repo's
    # base commit already has one red test (`bedrock keyless probe`, a 5s timeout
    # while resolving the AWS credential chain) whose result depends on where it
    # runs. Comparing SETS excludes anything already broken, so a flaky or
    # environment-sensitive test cannot block the whole gate.
    passing: list[str] = field(default_factory=list)
    # Ids of the tests that RAN AND FAILED. Recorded separately because "not in
    # `passing`" has TWO causes and only one is a regression: a test can be absent
    # because it failed, or because the candidate DELETED or RENAMED it. Comparing
    # only against `passing` cannot tell those apart, and the difference decides
    # whether the candidate is at fault. See evaluate_p2p.
    failing: list[str] = field(default_factory=list)

    @property
    def green(self) -> bool:
        """Green means: nothing failed. Skips are NOT failures — they are missing
        coverage, reported separately so they cannot masquerade as success."""
        if self.source == "junit":
            return self.failed == 0 and self.ran > 0
        return self.exit_code == 0


def parse_junit(path: Path) -> TestOutcome | None:
    if not path.exists() or path.stat().st_size == 0:
        return None
    try:
        cases = list(ET.parse(path).getroot().iter("testcase"))
    except ET.ParseError:
        return None
    skipped = sum(1 for c in cases if any(x.tag == "skipped" for x in c))

    # <failure> is a failed assertion; <error> is "could not even run" (an import
    # or collection error). Both count against a p2p gate — either way something
    # that used to work no longer does.
    def _id(c) -> str:
        return f"{c.get('classname', '')}::{c.get('name', '')}"

    failing = sorted(_id(c) for c in cases if any(x.tag in ("failure", "error") for x in c))
    passing = sorted(_id(c) for c in cases if not any(x.tag in ("failure", "error", "skipped") for x in c))
    return TestOutcome(
        len(cases), len(cases) - skipped - len(failing), len(failing), skipped, None, "junit", passing, failing
    )


def read_trial(trial_dir: Path) -> TestOutcome | None:
    """What the in-sandbox verifier phase left behind for this cell."""
    out = parse_junit(trial_dir / "verifier" / "junit.xml")
    if out:
        code = trial_dir / "verifier" / "tests.exit"
        if code.exists():
            try:
                out.exit_code = int(code.read_text().strip())
            except ValueError:
                pass
        return out
    code = trial_dir / "verifier" / "tests.exit"
    if code.exists():
        try:
            return TestOutcome(0, 0, 0, 0, int(code.read_text().strip()), "exit-code")
        except ValueError:
            return None
    return None


def baseline_doc(folder: Path, repeats: int, note: str) -> dict:
    """A baseline from runs already made (junit-<i>.xml, exit-<i> in `folder`), by capture_baseline's
    rule: only the tests that passed on every run are gateable."""
    res, flaky, rc = None, [], None
    for attempt in range(repeats):
        code = folder / f"exit-{attempt}"
        rc = int(code.read_text().strip()) if code.exists() and code.read_text().strip().lstrip("-").isdigit() else None
        got = parse_junit(folder / f"junit-{attempt}.xml")
        if got is None:
            res = TestOutcome(0, 0, 0, 0, rc, "exit-code")
            break
        if res is None:
            res = got
        else:
            flaky.extend(sorted(set(res.passing) - set(got.passing)))
            res.passing = sorted(set(res.passing) & set(got.passing))
            res.passed = len(res.passing)
    if res is not None:
        res.exit_code = rc
    return {
        "env": note,
        "repeats": repeats,
        "flaky_excluded": sorted(set(flaky)),
        "outcome": asdict(res) if res else None,
        "usable": bool(res and (res.green or (res.source == "junit" and res.passing))),
    }


# ── the gates a cell is graded with (enterprise's, the v2 path) ───────────────


def evaluate_p2p(trial_dir: Path) -> dict:
    """{passed, applicable, detail} for the pass-to-pass gate.

    The gate FAILS only on a measured regression: a baseline exists, a sandbox
    report exists, and a test that passed at the task's start now fails. Any
    ABSENCE of a measurement is a non-applicable pass. A replay cell starts from
    `start` (its base plus the session's uncommitted edits), not from a commit:
    its baseline is the one the task's first cell measured there (baseline.json).
    """
    f = Path(trial_dir) / "baseline.json"
    doc = json.loads(f.read_text()) if f.exists() else None
    if doc is None:
        return {
            "passed": True,
            "applicable": False,
            "detail": "no baseline measured at the task's start (no test command) — gate not applied",
        }
    if not doc.get("usable"):
        return {
            "passed": True,
            "applicable": False,
            "detail": "baseline has no per-test detail and is not green — gate not applied",
        }

    got = read_trial(Path(trial_dir))
    if got is None:
        return {"passed": True, "applicable": False, "detail": "no test report from the sandbox — gate not applied"}

    b = doc["outcome"]
    base_passing = set(b.get("passing") or [])
    if base_passing and got.source == "junit":
        # Asked against the FAILING set, not `base_passing - passing`: a base-passing test missing from `passing`
        # may have been deleted or renamed, which the reference may require; that is reported, never charged.
        regressed = sorted(base_passing & set(got.failing))
        vanished = sorted(base_passing - set(got.passing) - set(got.failing))
        if regressed:
            return {
                "passed": False,
                "applicable": True,
                "vanished": vanished,
                "detail": (
                    f"{len(regressed)} test(s) that passed at base now FAIL — "
                    + "; ".join(t.split("::")[-1][:48] for t in regressed[:3])
                    + (f" (+{len(regressed) - 3} more)" if len(regressed) > 3 else "")
                    + (
                        f"; {len(vanished)} other base test(s) no longer exist "
                        "(deleted/renamed — not counted as regressions)"
                        if vanished
                        else ""
                    )
                ),
            }
        # A brand-new test that fails leaves the suite red when the candidate is done: a broken deliverable,
        # unless its file could not load at the start at all (the baseline shows the whole file failing).
        unloadable = _unloadable(b)
        own_red = _own_tests_failing(Path(trial_dir) / "verifier", skip=unloadable)
        if own_red:
            return {
                "passed": False,
                "applicable": True,
                "detail": (
                    f"the candidate's own new test(s) fail on its own code "
                    f"({', '.join(own_red[:3])}) — the suite is left red"
                ),
            }
        stuck = _own_tests_failing(Path(trial_dir) / "verifier") if unloadable else []
        gained = len(set(got.passing) - base_passing)
        kept = len(base_passing) - len(vanished)
        return {
            "passed": True,
            "applicable": True,
            "vanished": vanished,
            "detail": (
                "no regressions: "
                + f"{kept} of {len(base_passing)} baseline-passing tests still pass"
                + (f", {gained} newly passing" if gained else "")
                + (
                    f"; {len(vanished)} removed or renamed by the candidate "
                    "(not a regression — the reference may require it)"
                    if vanished
                    else ""
                )
                + (
                    f"; {got.skipped} skipped ({got.skipped / max(got.ran, 1) * 100:.0f}%) did not run"
                    if got.skipped
                    else ""
                )
                + (
                    f"; {len(stuck)} of the candidate's new tests are in files that could not load at "
                    "the start (not counted)"
                    if stuck
                    else ""
                )
            ),
        }
    if got.green:
        note = (
            f"{got.passed} passed, {got.skipped} skipped of {got.ran}"
            if got.source == "junit"
            else f"suite exit {got.exit_code}"
        )
        extra = ""
        if got.source == "junit" and got.skipped:
            extra = (
                f" — {got.skipped} tests ({got.skipped / max(got.ran, 1) * 100:.0f}%) did not run, "
                "so this is partial coverage"
            )
        return {"passed": True, "applicable": True, "detail": note + extra}

    regressed = got.failed - int(b.get("failed") or 0)
    return {
        "passed": False,
        "applicable": True,
        "detail": (
            f"{got.failed} failing vs {b.get('failed', 0)} at base "
            f"(+{max(regressed, 0)} regression(s)); "
            f"{got.passed} passed, {got.skipped} skipped of {got.ran}"
        ),
    }


def _unloadable(outcome: dict) -> set[str]:
    """Test files that failed as a whole at the start (`file::file` in the baseline): they could not load
    there, so a failure in them says nothing about the candidate."""
    out = set()
    for t in outcome.get("failing") or []:
        f, _, rest = t.partition("::")
        if rest == f:
            out |= {f, Path(f).name}
    return out


def _own_tests_failing(vdir: Path, skip: set[str] = frozenset()) -> list[str]:
    """Names of the candidate's OWN new tests that fail on its OWN tree, if any (none from files in `skip`)."""
    files = vdir / "new_tests.txt"
    if not files.exists():
        return []
    names = [line for line in files.read_text().splitlines() if line.strip()]
    if not names:
        return []
    junit = vdir / "junit.xml"
    if not junit.exists():
        return []
    try:
        cases = list(ET.parse(junit).getroot().iter("testcase"))
    except ET.ParseError:
        return []
    wanted = set(names) | {Path(f).name for f in names}
    return [
        c.get("name") or "?"
        for c in cases
        if ((c.get("classname") or "") in wanted or Path(c.get("classname") or "").name in wanted)
        and (c.get("classname") or "") not in skip
        and Path(c.get("classname") or "").name not in skip
        and any(x.tag in ("failure", "error") for x in c)
    ]


def _own_tests_pass(junit: Path, test_files: list[str]) -> tuple[bool, int]:
    """(all of the candidate's own tests passed, how many were found). A JUnit `classname` matches a changed
    path by basename as well as full path: runners report classnames inconsistently."""
    if not junit.exists():
        return False, 0
    try:
        cases = list(ET.parse(junit).getroot().iter("testcase"))
    except ET.ParseError:
        return False, 0
    wanted = set(test_files) | {Path(f).name for f in test_files}
    mine = [c for c in cases if (c.get("classname") or "") in wanted or Path(c.get("classname") or "").name in wanted]
    if not mine:
        return False, 0
    bad = sum(1 for c in mine if any(x.tag in ("failure", "error") for x in c))
    return bad == 0, len(mine)


def evaluate_fail_on_base(trial_dir: Path) -> dict:
    """Did the candidate's new tests pass with its change AND fail without it? The verifier phase re-ran just
    its test files against the base source and recorded that exit. Outcomes:
      real        passed on its tree, failed on base   -> the tests test the change
      decorative  passed on its tree, ALSO on base     -> they assert nothing about it
      broken      failed on its own tree
      n/a         wrote no tests                       -> NOT a failure
    """
    d = Path(trial_dir) / "verifier"
    files = d / "new_tests.txt"
    names = [line for line in files.read_text().splitlines() if line.strip()] if files.exists() else []
    if not names:
        return {
            "applicable": False,
            "score": None,
            "outcome": "n/a",
            "detail": "candidate wrote no test files — nothing to check",
        }
    # the cell measured the suite at its start: a test file that could not load there tells nothing
    start = Path(trial_dir) / "baseline.json"
    unloadable = _unloadable(json.loads(start.read_text()).get("outcome") or {}) if start.exists() else set()
    dropped = [n for n in names if n in unloadable or Path(n).name in unloadable]
    names = [n for n in names if n not in dropped]
    if not names:
        return {
            "applicable": False,
            "score": None,
            "outcome": "n/a",
            "detail": f"its test files could not load at the start ({', '.join(dropped[:3])}) — nothing to check",
        }

    onbase = d / "tests-onbase.exit"
    if not onbase.exists():
        return {
            "applicable": False,
            "score": None,
            "outcome": "n/a",
            "detail": f"{len(names)} test file(s) written, but no fail-on-base run recorded",
        }

    # Only the candidate's OWN test files count here: the whole suite's verdict is tests_p2p's.
    own_ok, own_seen = _own_tests_pass(Path(trial_dir) / "verifier" / "junit.xml", names)
    if not own_seen:
        return {
            "applicable": False,
            "score": None,
            "outcome": "n/a",
            "detail": (
                f"{len(names)} test file(s) written but none appear in the suite "
                "report — they may not be collected by the test command"
            ),
        }
    try:
        base_rc = int(onbase.read_text().strip())
    except ValueError:
        base_rc = None
    if dropped:  # the on-base run's exit covers the unloadable files too: read its report per file instead
        base_ok, base_seen = _own_tests_pass(d / "junit-onbase.xml", names)
        if not base_seen:
            return {
                "applicable": False,
                "score": None,
                "outcome": "n/a",
                "detail": "no per-test report of the run without the change — cannot tell",
            }
        base_rc = 0 if base_ok else 1

    listed = ", ".join(Path(n).name for n in names[:3]) + (f" (+{len(names) - 3})" if len(names) > 3 else "")
    if not own_ok:
        return {
            "applicable": False,
            "score": None,
            "outcome": "broken",
            "detail": (
                f"the candidate's own tests fail on its OWN code ({own_seen} test(s) in {listed}) — see the p2p gate"
            ),
        }
    if base_rc == 0:
        return {
            "applicable": True,
            "score": 0.0,
            "outcome": "decorative",
            "detail": (f"{len(names)} test file(s) pass WITHOUT the change too ({listed}) — they do not test it"),
        }
    return {
        "applicable": True,
        "score": 1.0,
        "outcome": "real",
        "detail": (
            f"{own_seen} test(s) across {len(names)} file(s) pass with the change "
            f"and fail without it ({listed}) — they genuinely test it"
        ),
    }
