"""What a repo's tests said (docs/task-replay.md §5.5): JUnit read back into
an outcome, and the pass-to-pass baseline a task's cells are measured
against. Enterprise's `eval/taskreplay/tests_check.py`, its v2 half; the
gates that read a cell against its baseline (`evaluate_p2p`,
`evaluate_fail_on_base`) come with grading.
"""

from __future__ import annotations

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
    source: str                      # "junit" | "exit-code" | "absent"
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
        return f"{c.get('classname','')}::{c.get('name','')}"

    failing = sorted(_id(c) for c in cases
                     if any(x.tag in ("failure", "error") for x in c))
    passing = sorted(_id(c) for c in cases
                     if not any(x.tag in ("failure", "error", "skipped") for x in c))
    return TestOutcome(len(cases), len(cases) - skipped - len(failing), len(failing),
                       skipped, None, "junit", passing, failing)


def read_trial(trial_dir: Path) -> TestOutcome | None:
    """What the in-sandbox verifier phase left behind for this cell."""
    out = parse_junit(trial_dir / "verifier" / "junit.xml")
    if out:
        code = (trial_dir / "verifier" / "tests.exit")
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
    return {"env": note, "repeats": repeats, "flaky_excluded": sorted(set(flaky)),
            "outcome": asdict(res) if res else None,
            "usable": bool(res and (res.green or (res.source == "junit" and res.passing)))}
