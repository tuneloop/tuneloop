"""The grader's rubrics, the host's scoring and the test gates (docs/task-replay.md §5.7), ported with
enterprise's tests for them (`eval/taskreplay/replay/test_replay.py`: Rubrics, Baseline, HostGrading,
EnvironmentJudgment)."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from tuneloop_mining.replay import rubrics, score, tests_check


def _junit(path: Path, cases: dict[str, bool]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    body = "".join(
        f'<testcase classname="t.py" name="{n}">{"" if ok else "<failure/>"}</testcase>' for n, ok in cases.items()
    )
    path.write_text(f'<testsuites><testsuite name="s" tests="{len(cases)}">{body}</testsuite></testsuites>')


class Rubrics(unittest.TestCase):
    def test_labels_are_worth_their_position_and_n_a_drops_out(self):
        answer = {
            "criteria": {
                "correctness": {"evidence": "e", "label": "minor_issues"},
                "completeness": {"evidence": "e", "label": "complete"},
                "tests": {"evidence": "no tests asked for", "label": "n_a"},
                "design": {"evidence": "e", "label": "acceptable"},
                "scope": {"evidence": "e", "label": "focused"},
            },
            "analysis": "ok",
        }
        c = rubrics.compose("implement", answer)
        self.assertEqual(c["score"], round((4 * 0.67 + 3 * 1 + 1 * 0.5 + 1 * 1) / 9, 3))
        self.assertIsNone(next(r for r in c["criteria"] if r["name"] == "tests")["score"])
        self.assertIsNone(c["cap"])
        answer["criteria"]["correctness"]["label"] = "wrong_or_broken"
        self.assertEqual(rubrics.compose("implement", answer)["cap"]["value"], 0.3)

    def test_a_review_is_counted(self):
        answer = {
            "reference_findings": [
                {"id": "R1", "evidence": "", "found": True, "valid": True},
                {"id": "R2", "evidence": "", "found": False, "valid": True},
                {"id": "R3", "evidence": "the code shows it is fine", "found": False, "valid": False},
            ],
            "candidate_issues": [
                {"issue": "a", "evidence": "", "verdict": "matched", "matches": "R1"},
                {"issue": "b", "evidence": "", "verdict": "valid", "matches": None},
                {"issue": "c", "evidence": "", "verdict": "trivial", "matches": None},
                {"issue": "d", "evidence": "", "verdict": "invalid", "matches": None},
            ],
            "criteria": {
                "verdict_match": {"evidence": "", "label": "same"},
                "specificity": {"evidence": "", "label": "general"},
            },
            "analysis": "",
        }
        rows = {r["name"]: r for r in rubrics.compose("review", answer)["criteria"]}
        self.assertEqual((rows["recall"]["score"], rows["recall"]["label"]), (0.5, "1 of 2"))  # R3 left the count
        self.assertEqual(
            (rows["precision"]["score"], rows["precision"]["label"]), (0.667, "2 of 3")
        )  # trivial counts neither way
        self.assertEqual(
            rubrics.compose("review", answer)["score"], round((4 * 0.5 + 2 * 0.667 + 2 * 1 + 1 * 0.5) / 9, 3)
        )

    def test_a_review_with_no_major_finding_to_find_is_graded_on_the_rest(self):
        ref = {"kind": "review", "data": {"findings": [{"finding": "nit", "severity": "nit", "location": None}]}}
        self.assertEqual(rubrics.reference_items("review", ref), [])
        sch = rubrics.schema("review", [])
        self.assertEqual(sch["properties"]["reference_findings"]["maxItems"], 0)
        answer = {
            "reference_findings": [],
            "candidate_issues": [],
            "criteria": {
                "verdict_match": {"evidence": "", "label": "same"},
                "specificity": {"evidence": "", "label": "precise"},
            },
            "analysis": "",
        }
        c = rubrics.compose("review", answer)
        self.assertEqual(c["score"], 1.0)
        self.assertEqual({r["name"] for r in c["criteria"] if r["score"] is None}, {"recall", "precision"})

    def test_the_rubric_follows_the_type_and_the_reference(self):
        code = {"kind": "code", "data": {"patch_blob": "abc"}}
        text = {"kind": "text", "data": {"document": "d"}}
        self.assertEqual(
            [
                rubrics.rubric_for(t, r)
                for t, r in [
                    ("coding:debug", code),
                    ("coding:debug", text),
                    ("coding:testing", text),
                    ("coding:explore", text),
                    ("coding:explore", {"kind": "claims", "data": {"claims": [{"claim": "x", "central": True}]}}),
                    ("writing:email", text),
                    ("strategy", text),
                ]
            ],
            ["debug_fix", "debug_analysis", "debug_analysis", "answer", "explore", "writing", "answer"],
        )

    def test_grade_md_lists_what_is_counted_and_every_label(self):
        items = rubrics.reference_items(
            "review",
            {
                "data": {
                    "findings": [
                        {"finding": "races on save", "severity": "major", "location": "a.ts:3"},
                        {"finding": "typo", "severity": "nit", "location": None},
                    ]
                }
            },
        )
        md = rubrics.grade_md(
            "review",
            task_type="coding:review",
            start_dir="/r",
            checkouts=[{"path": "/r", "repo": "o/r"}],
            work_dir="/r",
            reference_files=["reference.md", "findings.json"],
            ref_items=items,
            has_tests=False,
            has_baseline=False,
        )
        self.assertIn("- R1 [major]: races on save (a.ts:3)", md)
        self.assertNotIn("typo", md)
        self.assertIn("`git -C /r diff start`", md)
        self.assertIn("- `n_a`: only if the reference makes no overall call", md)
        self.assertIn("work the user did not ask for is", md)


class Baseline(unittest.TestCase):
    """Grading against the pass-to-pass baseline a cell measures at `start`."""

    def test_only_tests_passing_on_every_run_are_gated_and_a_cell_is_graded_against_its_own(self):
        with tempfile.TemporaryDirectory() as d:
            cell = Path(d)
            _junit(cell / "baseline" / "junit-0.xml", {"a": True, "b": True, "flaky": True, "broken": False})
            _junit(cell / "baseline" / "junit-1.xml", {"a": True, "b": True, "flaky": False, "broken": False})
            for i in range(2):
                (cell / "baseline" / f"exit-{i}").write_text("1\n")
            doc = tests_check.baseline_doc(cell / "baseline", 2, "test")
            self.assertEqual(
                (doc["outcome"]["passing"], doc["flaky_excluded"], doc["usable"]),
                (["t.py::a", "t.py::b"], ["t.py::flaky"], True),
            )
            (cell / "baseline.json").write_text(json.dumps({"tests": [doc]}))
            v = cell / "verifier" / "tests" / "0"
            _junit(v / "junit.xml", {"a": True, "b": False, "flaky": False, "broken": False})
            got = tests_check.evaluate_p2p(cell)
            self.assertFalse(got["passed"])  # b passed at start and now fails; flaky and broken are not counted
            self.assertIn("1 test(s) that passed at base now FAIL", got["detail"])
            _junit(v / "junit.xml", {"a": True, "b": True, "flaky": False, "broken": False})
            self.assertTrue(tests_check.evaluate_p2p(cell)["passed"])

    def test_with_no_baseline_the_gate_is_not_applied(self):
        with tempfile.TemporaryDirectory() as d:
            got = tests_check.evaluate_p2p(Path(d))
        self.assertEqual((got["passed"], got["applicable"]), (True, False))

    def test_new_tests_in_a_file_that_could_not_load_at_the_start_do_not_turn_the_suite_red(self):
        with tempfile.TemporaryDirectory() as d:
            cell = Path(d)
            doc = {"usable": True, "outcome": {"passing": ["t.py::a"], "failing": ["src/x.test.ts::src/x.test.ts"]}}
            (cell / "baseline.json").write_text(json.dumps({"tests": [doc]}))
            v = cell / "verifier" / "tests" / "0"
            v.mkdir(parents=True)
            (v / "new_tests.txt").write_text("src/x.test.ts\nsrc/y.test.ts\n")

            def run(y_ok: bool) -> dict:
                (v / "junit.xml").write_text(
                    '<testsuites><testsuite name="s" tests="3"><testcase classname="t.py" name="a"/>'
                    '<testcase classname="src/x.test.ts" name="new in x"><failure/></testcase>'
                    f'<testcase classname="src/y.test.ts" name="new in y">{"" if y_ok else "<failure/>"}</testcase>'
                    "</testsuite></testsuites>"
                )
                return tests_check.evaluate_p2p(cell)

            got = run(y_ok=True)
            self.assertTrue(got["passed"])
            self.assertIn("1 of the candidate's new tests are in files that could not load at the start", got["detail"])
            self.assertFalse(run(y_ok=False)["passed"])  # a file that loaded at the start still counts

    def test_fail_on_base_reads_only_the_test_files_that_loaded_at_the_start(self):
        with tempfile.TemporaryDirectory() as d:
            cell = Path(d)
            doc = {"usable": True, "outcome": {"passing": [], "failing": ["src/x.test.ts::src/x.test.ts"]}}
            (cell / "baseline.json").write_text(json.dumps({"tests": [doc]}))
            (cell / "verifier").mkdir()
            (cell / "verifier" / "new_tests.txt").write_text("src/x.test.ts\nsrc/y.test.ts\n")
            v = cell / "verifier" / "tests" / "0"
            v.mkdir(parents=True)
            (v / "new_tests.txt").write_text("src/x.test.ts\nsrc/y.test.ts\n")
            (v / "onbase.exit").write_text("1\n")  # x cannot load anywhere: the exit says nothing about y
            case = lambda cls, ok: f'<testcase classname="{cls}" name="t">{"" if ok else "<failure/>"}</testcase>'  # noqa: E731
            wrap = lambda body: f'<testsuites><testsuite name="s">{body}</testsuite></testsuites>'  # noqa: E731
            (v / "junit.xml").write_text(wrap(case("src/x.test.ts", False) + case("src/y.test.ts", True)))
            (v / "junit-onbase.xml").write_text(wrap(case("src/x.test.ts", False) + case("src/y.test.ts", True)))
            self.assertEqual(
                tests_check.evaluate_fail_on_base(cell)["outcome"], "decorative"
            )  # y passes without the change
            (v / "junit-onbase.xml").write_text(wrap(case("src/x.test.ts", False) + case("src/y.test.ts", False)))
            self.assertEqual(tests_check.evaluate_fail_on_base(cell)["outcome"], "real")


def _suites(cell: Path, suites: list[dict]) -> None:
    """A cell's files as prep and the verifier phase leave them for several test commands: one baseline per command
    in baseline.json, and `verifier/tests/<n>/` per command. Each suite: workdir, baseline (passing, failing,
    usable), now ({test: ok}), and optionally new_tests (the command's own, relative to its folder), onbase_exit."""
    docs = []
    for n, s in enumerate(suites):
        b = s.get("baseline") or {}
        docs.append(
            {
                "workdir": s["workdir"],
                "command": f"run {n}",
                "usable": b.get("usable", True),
                "outcome": {"passing": b.get("passing", []), "failing": b.get("failing", []), "source": "junit"},
            }
        )
        v = cell / "verifier" / "tests" / str(n)
        v.mkdir(parents=True)
        (v / "workdir").write_text(s["workdir"])
        (v / "command").write_text(f"run {n}")
        if "now" in s:
            _junit(v / "junit.xml", s["now"])
        (v / "exit").write_text("0\n" if all((s.get("now") or {}).values()) else "1\n")
        if s.get("new_tests"):
            (v / "new_tests.txt").write_text("".join(f"{t}\n" for t in s["new_tests"]))
        if "onbase_exit" in s:
            (v / "onbase.exit").write_text(f"{s['onbase_exit']}\n")
    (cell / "baseline.json").write_text(json.dumps({"tests": docs}))


class SeveralCommands(unittest.TestCase):
    """A task's tests are one command per project it changes: each is gated against its own baseline, and the gate
    says which project it read."""

    def test_a_regression_in_any_project_fails_the_gate_and_says_where(self):
        with tempfile.TemporaryDirectory() as d:
            cell = Path(d)
            _suites(
                cell,
                [
                    {"workdir": "control-plane", "baseline": {"passing": ["t.py::a"]}, "now": {"a": True}},
                    {"workdir": "mining", "baseline": {"passing": ["t.py::b"]}, "now": {"b": False}},
                ],
            )
            got = tests_check.evaluate_p2p(cell)
            self.assertEqual((got["passed"], got["applicable"]), (False, True))
            self.assertIn("mining: 1 test(s) that passed at base now FAIL", got["detail"])
            self.assertIn("control-plane: no regressions", got["detail"])
            _junit(cell / "verifier" / "tests" / "1" / "junit.xml", {"b": True})
            self.assertTrue(tests_check.evaluate_p2p(cell)["passed"])

    def test_a_command_that_measured_nothing_does_not_read_as_an_unapplied_gate(self):
        with tempfile.TemporaryDirectory() as d:
            cell = Path(d)
            _suites(
                cell,
                [
                    {"workdir": "", "baseline": {"passing": ["t.py::a"]}, "now": {"a": True}},
                    {"workdir": "mining", "baseline": {"usable": False}},
                ],
            )
            got = tests_check.evaluate_p2p(cell)
            self.assertEqual((got["passed"], got["applicable"]), (True, True))
            self.assertNotIn("not applied", got["detail"], "the Benchmark page reads that phrase as nothing checked")
            self.assertIn("1 other command measured nothing", got["detail"])

    def test_new_tests_are_checked_against_their_own_projects_command(self):
        with tempfile.TemporaryDirectory() as d:
            cell = Path(d)
            (cell / "verifier").mkdir()
            (cell / "verifier" / "new_tests.txt").write_text("control-plane/src/x.test.ts\nmining/tests/test_y.py\n")
            ok = lambda cls: f'<testcase classname="{cls}" name="t"/>'  # noqa: E731
            _suites(
                cell,
                [
                    {"workdir": "control-plane", "new_tests": ["src/x.test.ts"], "onbase_exit": 1},
                    {"workdir": "mining", "new_tests": ["tests/test_y.py"], "onbase_exit": 0},
                ],
            )
            for n, cls in ((0, "src/x.test.ts"), (1, "tests/test_y.py")):
                (cell / "verifier" / "tests" / str(n) / "junit.xml").write_text(
                    f'<testsuites><testsuite name="s">{ok(cls)}</testsuite></testsuites>'
                )
            got = tests_check.evaluate_fail_on_base(cell)
            self.assertEqual((got["applicable"], got["outcome"], got["score"]), (True, "mixed", 0.5))
            self.assertIn("mining: 1 test file(s) pass WITHOUT the change", got["detail"])
            (cell / "verifier" / "tests" / "1" / "onbase.exit").write_text("1\n")
            got = tests_check.evaluate_fail_on_base(cell)
            self.assertEqual((got["outcome"], got["score"]), ("real", 1.0))

    def test_test_files_in_no_tested_project_are_nothing_to_check(self):
        with tempfile.TemporaryDirectory() as d:
            cell = Path(d)
            (cell / "verifier").mkdir()
            (cell / "verifier" / "new_tests.txt").write_text("docs/tests/test_x.py\n")
            _suites(cell, [{"workdir": "mining", "baseline": {"passing": ["t.py::a"]}, "now": {"a": True}}])
            got = tests_check.evaluate_fail_on_base(cell)
            self.assertEqual((got["applicable"], got["outcome"]), (False, "n/a"))
            self.assertIn("in no project a test command covers", got["detail"])


class HostGrading(unittest.TestCase):
    TASK = {"type": "coding:review", "gt_git": False}

    def grade(self, doc: dict | None) -> dict:
        with tempfile.TemporaryDirectory() as d:
            if doc is not None:
                (Path(d) / "grader").mkdir()
                (Path(d) / "grader" / "grade.json").write_text(json.dumps(doc))
            return score.evaluate(self.TASK, "a review", "", "the reference", trial_dir=d)

    def test_the_score_comes_from_the_graders_answer(self):
        answer = {
            "reference_findings": [],
            "candidate_issues": [{"issue": "a", "evidence": "", "verdict": "invalid", "matches": None}],
            "criteria": {
                "verdict_match": {"evidence": "", "label": "opposite"},
                "specificity": {"evidence": "", "label": "precise"},
            },
            "analysis": "It blocked a fine PR.",
        }
        g = self.grade({"rubric": "review", "ok": True, "cost_usd": 0.8, "turns": 12, "answer": answer})
        self.assertEqual(g["score"], round((2 * 0 + 2 * 0 + 1 * 1) / 5, 4))
        self.assertEqual(g["analysis"], "It blocked a fine PR.")
        self.assertEqual(g["verdict"], "unresolved")
        self.assertEqual(
            [c["name"] for c in g["checks"] if c["kind"] == "criterion"],
            ["recall", "precision", "verdict_match", "specificity"],
        )

    def test_no_answer_leaves_the_cell_ungraded_not_zero(self):
        g = self.grade({"rubric": "review", "ok": False, "error": "no grade: budget exceeded", "answer": None})
        self.assertEqual((g["score"], g["verdict"]), (None, "ungraded"))
        self.assertIsNone(self.grade(None)["score"])

    def test_an_implement_task_is_gated_on_its_patch_and_the_suite(self):
        answer = {
            "criteria": {
                c["name"]: {"evidence": "", "label": c["labels"][0]["label"]}
                for c in rubrics.RUBRICS["implement"]["criteria"]
            },
            "analysis": "fine",
        }
        task = {"type": "coding:implement", "gt_git": True}
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "grader").mkdir()
            (Path(d) / "grader" / "grade.json").write_text(
                json.dumps({"rubric": "implement", "ok": True, "answer": answer})
            )
            empty = score.evaluate(task, "done", "", "diff --git a/x b/x", trial_dir=d)
            patch = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@\n-a\n+b\n"
            full = score.evaluate(task, "done", patch, patch, trial_dir=d)
        self.assertEqual(empty["score"], 0.0, "no patch: nothing is scored")
        self.assertEqual((full["score"], full["verdict"]), (1.0, "resolved"))

    def test_a_session_run_is_scored_by_its_grader_alone_for_now(self):
        """AL-277: a study's session run has no gates, and no fail-on-base or files_touched. A run that changed
        nothing and said nothing is the grader's to mark, whether its session's reference has patches or not."""
        off = {"patch_nonempty", "output_present", "tests_p2p", "tests_fail_on_base", "files_touched"}
        for rubric, gt_git in (("session", True), ("session_answer", False)):
            answer = {
                "decisions": [],
                "criteria": {
                    c["name"]: {"evidence": "", "label": c["labels"][0]["label"]}
                    for c in rubrics.RUBRICS[rubric]["criteria"]
                },
                "analysis": "fine",
            }
            with tempfile.TemporaryDirectory() as d:
                (Path(d) / "grader").mkdir()
                (Path(d) / "grader" / "grade.json").write_text(
                    json.dumps({"rubric": rubric, "ok": True, "answer": answer})
                )
                g = score.evaluate({"type": "session", "gt_git": gt_git}, "", "", "diff --git a/x b/x", trial_dir=d)
            self.assertEqual((g["score"], g["verdict"]), (1.0, "resolved"), rubric)
            self.assertFalse({c["name"] for c in g["checks"]} & off, rubric)


class InlineTests(unittest.TestCase):
    """Rust tests in a source file: they count as tests, and fail-on-base says why it can't check them."""

    SRC = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@ pub fn f() {\n-a\n+b\n"
    TESTED = (
        SRC
        + "@@ -40,3 +40,7 @@ mod tests {\n+    #[test]\n+    fn f_is_b() {\n+        assert_eq!(f(), 'b');\n+    }\n"
    )

    def fail_on_base(self, diff: str, reference: str) -> dict:
        answer = {
            "criteria": {
                c["name"]: {"evidence": "", "label": c["labels"][0]["label"]}
                for c in rubrics.RUBRICS["implement"]["criteria"]
            },
            "analysis": "fine",
        }
        with tempfile.TemporaryDirectory() as d:
            cell = Path(d)
            (cell / "grader").mkdir()
            (cell / "grader" / "grade.json").write_text(
                json.dumps({"rubric": "implement", "ok": True, "answer": answer})
            )
            # what the verifier leaves when a command ran and the patch named no test file
            (cell / "verifier").mkdir()
            (cell / "verifier" / "new_tests.txt").write_text("")
            _suites(cell, [{"workdir": "", "baseline": {"passing": ["t.py::a"]}, "now": {"a": True}}])
            g = score.evaluate({"type": "coding:implement", "gt_git": True}, "done", diff, reference, trial_dir=d)
        return next(c for c in g["checks"] if c["name"].startswith("tests_fail_on_base"))

    def test_a_candidates_inline_tests_are_not_applied_not_absent(self):
        c = self.fail_on_base(self.TESTED, self.TESTED)
        self.assertEqual((c["name"], c["weight"]), ("tests_fail_on_base", 0.0))
        self.assertIn("inline", c["detail"])
        self.assertNotIn("wrote no test", c["detail"])

    def test_a_candidate_without_the_references_inline_tests_is_charged(self):
        c = self.fail_on_base(self.SRC, self.TESTED)
        self.assertEqual((c["name"], c["score"]), ("tests_fail_on_base:no_tests", 0.2))


class EnvironmentJudgment(unittest.TestCase):
    def test_the_environment_answer_is_kept_and_never_scored(self):
        answer = {
            "reference_claims": [],
            "candidate_claims": [{"claim": "x", "evidence": "", "verdict": "valid", "matches": None}],
            "environment": {
                "evidence": "every query refused",
                "gaps": ["queries on insights refused"],
                "verdict": "blocked",
                "another_path": False,
            },
            "analysis": "",
        }
        self.assertEqual(
            rubrics.schema("explore", [])["properties"]["environment"]["properties"]["verdict"]["enum"],
            ["no", "worked_around", "blocked"],
        )
        self.assertEqual(rubrics.compose("explore", answer)["environment"]["verdict"], "blocked")
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "grader").mkdir()
            (Path(d) / "grader" / "grade.json").write_text(
                json.dumps({"rubric": "explore", "ok": True, "answer": answer})
            )
            g = score.evaluate({"type": "coding:explore", "gt_git": False}, "an answer", "", "ref", trial_dir=d)
        env = next(c for c in g["checks"] if c["name"] == "environment")
        self.assertEqual((env["informational"], env["weight"], env["passed"]), (True, 0.0, False))
        self.assertIn("blocked: queries on insights refused | every query refused | no other path", env["detail"])
        without = {k: v for k, v in answer.items() if k != "environment"}
        self.assertEqual(
            g["score"], rubrics.compose("explore", without)["score"]
        )  # the environment never moves the score
