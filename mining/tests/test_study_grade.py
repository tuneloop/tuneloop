"""The session grader (docs/internal/session-grading.md, "The session grader"): a study run graded against its session's
reference and decision list, by a session rubric, with the decisions counted on the host, and the score composed with
the verifier's gates as a cell's is."""

import json

from tuneloop_mining.replay import rubrics, score
from tuneloop_mining.study import grade

DECISIONS = [
    {"id": "D1", "turn": 1, "decided": "The cache is kept in postgres.", "made": "reply"},
    {"id": "D2", "turn": 2, "decided": "Everything is in one file.", "made": "unprompted"},
    {"id": "D3", "turn": 3, "decided": "The schema is not changed.", "made": "unprompted"},
]
REF_PATCH = "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n"
REF_OTHER = "diff --git a/b.py b/b.py\n--- a/b.py\n+++ b/b.py\n@@ -1 +1 @@\n-y = 1\n+y = 2\n"


def answer(outcome="same_outcome", decisions=("honoured", "violated", "n_a")):
    return {
        "decisions": [{"id": f"D{i + 1}", "evidence": "read it", "verdict": v} for i, v in enumerate(decisions)],
        "criteria": {
            "outcome": {"evidence": "e", "label": outcome},
            "correctness": {"evidence": "e", "label": "correct"},
            "tests": {"evidence": "none asked for", "label": "n_a"},
            "scope": {"evidence": "e", "label": "focused"},
        },
        "environment": {"evidence": "", "gaps": [], "verdict": "no", "another_path": False},
        "analysis": "Close.",
    }


def test_decisions_are_counted_on_the_host_honoured_over_those_that_apply():
    c = rubrics.compose(rubrics.RUBRICS["session"], answer())
    rows = {r["name"]: r for r in c["criteria"]}
    assert (rows["decisions"]["score"], rows["decisions"]["label"]) == (0.5, "1 of 2")
    assert rows["decisions"]["note"] == "1 of 2 applicable decisions honoured, 1 violated, 1 not applicable"
    assert rows["tests"]["score"] is None
    r = rubrics.RUBRICS["session"]
    w = {c["name"]: c["weight"] for c in r["criteria"]} | {"decisions": r["decisions"]["weight"]}
    assert max(w, key=w.get) == "outcome", "the outcome weighs most"
    applied = w["outcome"] + w["decisions"] + w["correctness"] + w["scope"]
    assert c["score"] == round((w["outcome"] + 0.5 * w["decisions"] + w["correctness"] + w["scope"]) / applied, 3)


def test_a_session_whose_decisions_none_apply_is_graded_on_the_rest():
    c = rubrics.compose(rubrics.RUBRICS["session"], answer(decisions=("n_a", "n_a", "n_a")))
    assert next(r for r in c["criteria"] if r["name"] == "decisions")["score"] is None
    assert rubrics.compose(rubrics.RUBRICS["session"], {**answer(), "decisions": []})["score"] is not None


def test_the_schema_asks_for_each_decision_by_id():
    s = rubrics.schema(rubrics.RUBRICS["session"], [d["id"] for d in DECISIONS])
    d = s["properties"]["decisions"]
    assert (d["minItems"], d["maxItems"]) == (3, 3)
    assert d["items"]["properties"]["id"]["enum"] == ["D1", "D2", "D3"]
    assert d["items"]["properties"]["verdict"]["enum"] == ["honoured", "violated", "n_a"]
    assert set(s["properties"]["criteria"]["properties"]) == {"outcome", "correctness", "tests", "scope"}


def test_a_session_whose_calls_changed_nothing_is_graded_on_what_it_told_the_user():
    assert grade.rubric_of({"patches": [], "empty": "its calls changed nothing"}) == "session_answer"
    assert grade.rubric_of({"patches": [{"checkout": "/a"}], "empty": None}) == "session"
    names = {c["name"] for c in rubrics.RUBRICS["session_answer"]["criteria"]}
    assert "outcome" not in names and "scope" in names


def test_a_session_run_is_scored_by_its_grader_alone_until_its_gates_are_back(monkeypatch):
    assert score.spec_for({"type": "session", "gt_git": True}) is score.GRADER_SPECS["session"]
    assert score.spec_for({"type": "session", "gt_git": False}) is score.GRADER_SPECS["session"]
    monkeypatch.setattr(score, "SESSION_GATES", True)  # back on: gated as an implement cell is (AL-277)
    assert score.spec_for({"type": "session", "gt_git": True}) is score.GRADER_SPECS["implement"]
    assert score.spec_for({"type": "session", "gt_git": False}) is score.GRADER_SPECS["text"]


PLACES = [
    {"checkout": "/Users/dev/app/.claude/worktrees/c", "branch": "c", "from": "made", "base": "d4", "files": ["a.py"],
     "file": "patch-0.patch"},
    {"checkout": None, "branch": "side", "from": "start", "base": "e5", "files": ["b.py"], "file": "patch-1.patch"},
]  # fmt: skip
REFERENCE = {
    "patches": [
        {"checkout": "/Users/dev/app", "branch": "main", "from": "start", "base": "a1", "files": ["a.py"],
         "patch_blob": "ref0", "evidence": {"kept": 1.0}, "files_without_evidence": []},
        {"checkout": "/Users/dev/app/.claude/worktrees/w", "branch": "w", "from": "made", "base": "b2",
         "files": ["b.py"], "patch_blob": "ref1", "evidence": None, "files_without_evidence": ["b.py"]},
    ],
    "empty": None,
    "flags": [{"kind": "diverged", "why": "1 step diverged", "steps": [{"n": 3}]}],
    "summary": {},
}  # fmt: skip


def test_the_grader_gets_both_sides_places_each_labelled_the_decisions_and_the_session():
    blobs = {"ref0": REF_PATCH.encode(), "ref1": REF_OTHER.encode()}
    session = {"events": [{"kind": "user", "requestId": "r1", "text": "add a cache"}], "toolCalls": []}
    files = grade.inputs(
        blobs.get,
        "session",
        reference=REFERENCE,
        decisions=DECISIONS,
        session=session,
        first="r1",
        places=PLACES,
        patches={"patch-0.patch": "run patch 0", "patch-1.patch": "run patch 1"},
        doc=None,
        runs=[{"message": "add a cache", "reply": "Done."}],
        simulator=[{"action": "skip", "message": "", "why": "already done", "script_index": 0}],
        script=[{"user": "now add a test"}],
        entries=[],
        start_dir="/Users/dev/app",
        checkouts=[{"path": "/Users/dev/app", "repo": "acme/app"}],
        work_dir="/Users/dev/app/.claude/worktrees/c",
        has_tests=False,
        baseline=None,
    )
    assert files["reference/patch-0.patch"] == REF_PATCH and files["reference/patch-1.patch"] == REF_OTHER
    assert [p["checkout"] for p in json.loads(files["reference/patches.json"])] == [
        "/Users/dev/app",
        "/Users/dev/app/.claude/worktrees/w",
    ]
    assert "patch_blob" not in files["reference/patches.json"]
    assert json.loads(files["reference/flags.json"])[0]["kind"] == "diverged"
    assert files["patches/patch-1.patch"] == "run patch 1"
    assert json.loads(files["patches/patches.json"]) == PLACES
    assert json.loads(files["decisions.json"]) == DECISIONS
    assert files["session.txt"].startswith("[turn 1] USER: add a cache")
    assert (
        "skip" in files["simulator.txt"]
        and "now add a test" in files["simulator.txt"]
        and "already done" in (files["simulator.txt"])
    )
    md = files["GRADE.md"]
    for needle in ("D1", "The cache is kept in postgres.", "honoured", "violated", "**outcome**", "flags.json",
                   "/Users/dev/app/.claude/worktrees/c", "branch `side`", "by what they hold"):  # fmt: skip
        assert needle in md, needle
    assert json.loads(files["schema.json"])["properties"]["decisions"]["minItems"] == 3
    assert "history.txt" not in files, "a session starts at its beginning"


def test_a_run_from_before_places_were_kept_is_graded_on_its_one_patch():
    assert grade.places_of({"agent.patch": b"p", "work_dir": b"/Users/dev/app\n"}) == (
        [
            {
                "checkout": "/Users/dev/app",
                "branch": None,
                "from": "start",
                "base": None,
                "files": [],
                "file": "patch-0.patch",
            }
        ],  # fmt: skip
        {"patch-0.patch": "p"},
    )
    assert grade.places_of({"agent.patch": b""}) == ([], {})


def test_a_place_diffed_from_a_commit_it_took_in_from_origin_says_so():
    """A session's reference diffs a branch that merged a moved origin/main from that commit (driver `own_start`)."""
    label = {"checkout": None, "branch": "feature", "from": "upstream", "base": "abcdef1234567890", "files": ["a.py"]}
    assert grade._place(label) == (
        "branch `feature` (no worktree has it), from abcdef123456, the newest commit from origin it took in "
        "(a merge, a pull or a rebase): 1 file(s)"
    )


def test_a_run_that_changed_another_repo_has_that_place_graded_in_its_repo():
    """AL-223: a session's other repos are checkouts of its runs too, and a run's patch there reaches the grader,
    each place named with its repo."""
    places = [
        {"repo": "acme/web", "checkout": "/Users/dev/web", "branch": "main", "from": "start", "base": "w" * 40}
        | {"files": ["src/agent.py"], "file": "patch-0.patch"},
        {"repo": "acme/app", "checkout": "/Users/dev/app", "branch": "main", "from": "start", "base": "a" * 40}
        | {"files": ["port.py"], "file": "patch-1.patch"},
    ]
    files = grade.inputs(
        {}.get,
        "session",
        reference={"patches": [], "flags": [], "empty": "x"},
        decisions=[],
        session={"events": [], "toolCalls": []},
        first="r1",
        places=places,
        patches={"patch-0.patch": "web patch", "patch-1.patch": "app patch"},
        doc=None,
        runs=[],
        simulator=[],
        script=[],
        entries=[],
        start_dir="/Users/dev/app",
        checkouts=[{"path": "/Users/dev/app", "repo": "acme/app"}, {"path": "/Users/dev/web", "repo": "acme/web"}],
        work_dir="/Users/dev/app",
        has_tests=False,
        baseline=None,
    )
    assert files["patches/patch-0.patch"] == "web patch"
    assert json.loads(files["patches/patches.json"])[0]["repo"] == "acme/web"
    md = files["GRADE.md"]
    assert "`patches/patch-0.patch`: in acme/web, `/Users/dev/web` on `main`" in md
    assert "`patches/patch-1.patch`: in acme/app, `/Users/dev/app` on `main`" in md
    assert "the place in acme/app with the most files changed" in md, "the tests are the start repo's"


def test_a_sessions_single_repo_places_are_not_named_by_repo():
    label = {"repo": "acme/app", "checkout": "/r", "branch": "main", "from": "start", "base": "b" * 40, "files": []}
    assert grade._place(label).startswith("`/r` on `main`")


def test_simulator_text_says_which_messages_went_out_late_and_shows_a_nudge():
    """AL-264: the final decision may send a message the simulated user skipped earlier, or nudge the candidate in
    a message of its own: the grader reads which, beside the session's own order."""
    script = [{"user": "rebase and check"}, {"user": "merged, clean up"}]
    steps = [
        {"action": "skip", "message": "", "why": "nothing to rebase", "script_index": 0},
        {"action": "skip", "message": "", "why": "housekeeping", "script_index": 1},
        {"action": "nudge", "message": "Go ahead and implement it.", "why": "a plan", "script_index": None},
        {"action": "send", "message": "rebase and check", "why": "applies now", "script_index": 0, "held": 2},
    ]
    text = grade.simulator_text(steps, script)
    assert "3. nudge, about no message of the session's (none was left)\n  sent: 'Go ahead and implement it.'" in text
    assert "4. send, about the session's message 2, skipped earlier and sent once none was left: 'rebase" in text


def custom() -> dict:
    """A study's own grading: its own rules, the outcome asked yes or no, a docs criterion of five labels that may
    not apply, the decisions weighing nothing, no cap; the rubric for a session that changed nothing left as is."""
    labels = lambda *names: [{"label": n, "meaning": f"it is {n}"} for n in names]  # noqa: E731
    return {
        **grade.defaults(),
        "rules": "Grade it strictly.\n",
        "session": {
            "decisions": {"weight": 0},
            "cap": None,
            "criteria": [
                {"name": "outcome", "weight": 1, "question": "Does it ship?", "na": None, "items": None,
                 "labels": labels("yes", "no")},
                {"name": "docs", "weight": 3, "question": "Are the docs kept current?", "na": "no docs exist",
                 "items": "each doc touched", "labels": labels("great", "good", "fair", "poor", "none")},
            ],
        },
    }  # fmt: skip


def graded_by(grading: dict | None) -> dict[str, str]:
    return grade.inputs(
        {}.get,
        "session",
        grading=grading,
        reference={"patches": [], "flags": [], "empty": "x"},
        decisions=DECISIONS[:1],
        session={"events": [], "toolCalls": []},
        first="r1",
        places=[],
        patches={},
        doc=None,
        runs=[],
        simulator=[],
        script=[],
        entries=[],
        start_dir="/Users/dev/app",
        checkouts=[{"path": "/Users/dev/app", "repo": "acme/app"}],
        work_dir="/Users/dev/app",
        has_tests=False,
        baseline=None,
    )


def test_a_studys_own_rubric_is_what_its_grader_is_told_and_asked():
    files = graded_by(custom())
    md = files["GRADE.md"]
    assert "Grade it strictly." in md and grade.SESSION_RULES not in md, "the study's rules, not the code's"
    assert "**docs**: Are the docs kept current? In the evidence, list each doc touched." in md
    assert "- `great`: it is great\n" in md and "- `n_a`: only if no docs exist\n" in md
    assert "**correctness**" not in md, "a criterion the study removed is not asked"
    asked = json.loads(files["schema.json"])["properties"]["criteria"]["properties"]
    assert list(asked) == ["outcome", "docs"]
    assert asked["docs"]["properties"]["label"]["enum"] == ["great", "good", "fair", "poor", "none", "n_a"]
    assert asked["outcome"]["properties"]["label"]["enum"] == ["yes", "no"]


def test_with_no_rubric_of_its_own_a_run_is_graded_by_the_default():
    assert graded_by(None) == graded_by(grade.defaults())
    assert grade.SESSION_RULES in graded_by(None)["GRADE.md"]


def test_a_criterions_labels_score_evenly_from_its_best_to_its_worst():
    assert [rubrics.values(n) for n in (2, 3, 4, 5)] == [
        (1.0, 0.0),
        (1.0, 0.5, 0.0),
        (1.0, 0.67, 0.33, 0.0),
        (1.0, 0.75, 0.5, 0.25, 0.0),
    ]


def test_a_studys_own_weights_and_labels_score_its_runs():
    marks = {
        "decisions": [{"id": "D1", "evidence": "e", "verdict": "violated"}],
        "criteria": {"outcome": {"evidence": "e", "label": "yes"}, "docs": {"evidence": "e", "label": "fair"}},
        "analysis": "",
    }
    c = rubrics.compose(custom()["session"], marks)
    rows = {r["name"]: r for r in c["criteria"]}
    assert (rows["outcome"]["score"], rows["docs"]["score"], rows["decisions"]["weight"]) == (1.0, 0.5, 0.0)
    assert c["score"] == round((1 * 1.0 + 3 * 0.5) / 4, 3), "a violated decision weighing nothing moves nothing"
    assert c["cap"] is None


def test_a_studys_own_cap_holds_its_score_down():
    rubric = {**custom()["session"], "cap": {"criterion": "docs", "label": "poor", "value": 0.2}}
    marks = {"criteria": {"outcome": {"label": "yes"}, "docs": {"label": "poor"}}, "decisions": []}
    assert rubrics.compose(rubric, marks)["cap"] == {"value": 0.2, "reason": "docs = poor"}
