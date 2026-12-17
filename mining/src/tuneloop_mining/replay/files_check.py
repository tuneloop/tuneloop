"""
Task Replay — did the candidate touch the files the work actually required?
Enterprise's `eval/taskreplay/files_check.py`, ported as it is (docs/internal/task-replay.md §5.7).

The cheapest useful signal on an implement task, and the only one that speaks to
SCOPE. p2p and f2p answer "does it still work"; the judge answers "is it any good".
Neither can separate *did less than the reference* from *did it wrong* — on the W5/W6
run three candidates whose suites were all green scored 0.14 / 0.23 / 0.24, which says
nothing about which of them actually finished the job.

No model is involved. A prose answer has to be mined by an LLM before anything can be
checked; a DIFF already names its files, so both sides come straight out of the two
patches that Evidence is already carrying.

Measured on the W5/W6 cells (18 required files):

    model     recall  precision   judge
    haiku      0.61     1.00      0.107
    opus       0.72     1.00      0.432
    sonnet     0.78     1.00      0.425

Two things that shaped the design:

  - PRECISION IS USELESS HERE. Every file every candidate touched was also touched by
    the reference — 1.00 across the board. Models do not wander off, so "did it edit
    things it shouldn't" discriminates nothing. It is still computed (free) and
    reported, never scored.
  - RECALL TRACKS QUALITY, and it is what the judge is blind to. Every candidate came
    in under 1.0, i.e. everyone did less than the reference — the very fact that
    collapsed all three judge scores to ~0.2.
"""

from __future__ import annotations

import re

# Paths whose presence or absence says nothing about the work.
_IGNORE = re.compile(
    r"(?:^|/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|"
    r"go\.sum|composer\.lock|\.gitignore)$"
    r"|^(?:dist|build|vendor|node_modules)/|/(?:dist|build|node_modules|__snapshots__)/"
    r"|\.(?:png|jpe?g|gif|svg|ico|pdf|woff2?|ttf|eot|zip|gz|map|snap|lock)$",
    re.IGNORECASE,
)

# Planning documents are the reference author's OWN bookkeeping. The W5/W6 ground truth
# contains `docs/plans/detector-global-storage.md` because the human ticked off their
# plan as they worked — no candidate was ever asked to do that, so requiring it is a
# false penalty against every model.
_PLANNING = re.compile(
    r"(?:^|/)(?:docs/plans?/|PLAN|TBD|CHANGELOG|README)"
    r"|(?:^|/)[A-Z0-9_]+\.md$",
    re.IGNORECASE,
)

# A test file's path, by each runner's own default discovery: a `test`/`spec` segment
# or suffix (`a.test.ts`, `tests/`, `src/test/java/`), Go's `_test.go`, Jest's
# `__tests__/`, pytest's `test_*.py` and `*_test.py`, RSpec's `*_spec.rb`. An extended
# regex, as the verifier script splits the candidate's patch with it too (`grep -Ei`).
TEST_PATH = (
    r"(\.|/)(test|spec)s?(\.|/)|(^|/)tests?/|_test\.go$|(^|/)__tests__/"
    r"|(^|/)test_[^/]*\.py$|_test\.py$|_spec\.rb$"
)
_TESTISH = re.compile(TEST_PATH, re.IGNORECASE)

_DIFF_PATH = re.compile(r"^diff --git a/.* b/(.+)$", re.M)

# Rust keeps unit tests in the source file (`#[cfg(test)] mod tests`), so no path names
# them. A changed line is test code when it is a test attribute (`#[test]`,
# `#[tokio::test]`, `#[cfg(test)]`) or sits in a hunk git heads `mod tests`: the
# header is the nearest line above the hunk that starts in column 0, which is how a
# test edited in place, with no attribute added, is seen.
_RUST_TEST_ATTR = re.compile(r"^[+-]\s*#\[(?:cfg\(test\)|(?:\w+::)*test\b)")
_RUST_TEST_HUNK = re.compile(r"^@@ [^@]* @@ (?:pub(?:\([^)]*\))? )?mod tests?\b")


def paths(diff: str) -> set[str]:
    """Every file a unified diff touches, from its own headers."""
    return set(_DIFF_PATH.findall(diff or ""))


def has_inline_tests(diff: str) -> bool:
    """Does this diff change Rust tests inside a source file (one no test path names)?
    Fail-on-base reverts whole files, so it cannot check these."""
    path, hunk = None, None
    for line in (diff or "").splitlines():
        if line.startswith("diff --git "):
            m = _DIFF_PATH.match(line)
            path = m.group(1) if m and m.group(1).endswith(".rs") and not _TESTISH.search(m.group(1)) else None
            hunk = None
        elif path is None:
            continue
        elif line.startswith("@@"):
            hunk = bool(_RUST_TEST_HUNK.match(line))
        elif hunk is not None and line[:1] in ("+", "-") and (hunk or _RUST_TEST_ATTR.match(line)):
            return True
    return False


def has_tests(diff: str) -> bool:
    """Does this diff touch any test/spec file, or Rust tests inline? Used to tell
    whether test-writing was part of the task (reference did it) and whether the
    candidate did too."""
    return any(_TESTISH.search(p) for p in paths(diff)) or has_inline_tests(diff)


def _keep(p: str) -> bool:
    return not _IGNORE.search(p) and not _PLANNING.search(p)


def compare(candidate_diff: str, reference_diff: str) -> dict:
    """Set overlap between what the work required and what the candidate touched."""
    req = {p for p in paths(reference_diff) if _keep(p)}
    got = {p for p in paths(candidate_diff) if _keep(p)}
    hit, missed, extra = req & got, req - got, got - req

    def split(s: set[str]) -> tuple[int, int]:
        t = sum(1 for p in s if _TESTISH.search(p))
        return len(s) - t, t

    return {
        "required": len(req),
        "touched": len(got),
        "hit": len(hit),
        # Recall is the signal; precision is recorded because it is free, and because
        # a day when it stops being 1.00 is a day worth noticing.
        "recall": round(len(hit) / len(req), 3) if req else None,
        "precision": round(len(hit) / len(got), 3) if got else None,
        "missed": sorted(missed),
        "extra": sorted(extra),
        "missed_src": split(missed)[0],
        "missed_test": split(missed)[1],
        "required_src": split(req)[0],
        "required_test": split(req)[1],
    }


def detail(r: dict) -> str:
    """The line the UI shows. Names the missed files: a reader can tell in seconds
    whether a miss is a real gap or the candidate putting the same code somewhere
    else, which a bare 0.72 can never convey."""
    if r["required"] == 0:
        return "reference diff names no gradeable files — nothing to compare"
    line = (
        f"touched {r['hit']} of {r['required']} required file(s) ({r['required_src']} src, {r['required_test']} test)"
    )
    if r["missed"]:
        shown = ", ".join(r["missed"][:4])
        line += f"; missed {r['missed_src']} src + {r['missed_test']} test: {shown}" + (
            f" (+{len(r['missed']) - 4} more)" if len(r["missed"]) > 4 else ""
        )
    if r["extra"]:
        line += f"; {len(r['extra'])} file(s) outside the reference"
    return line
