"""Pairwise judging, ratings and routing evidence (docs/task-replay.md §6), ported with enterprise's tests for them
(`eval/taskreplay/replay/test_replay.py`: Pairwise, Routing). A side is a model in a harness."""

from __future__ import annotations

import unittest

from tuneloop_mining.replay import pairwise, routing
from tuneloop_mining.replay import task as task_mod
from tuneloop_mining.sandbox.base import Exec, Recorded

OPUS, SONNET, HAIKU = (
    "claude-code/bedrock/claude-opus-5-5",
    "claude-code/bedrock/claude-sonnet-5-5",
    "claude-code/bedrock/claude-haiku-5-5",
)


class Pairwise(unittest.TestCase):
    def test_budget_grows_with_the_supplied_evidence_and_stays_bounded(self):
        for chars, expected in (
            (0, 8.0),
            (500_000, 8.0),
            (500_001, 16.0),
            (904_687, 16.0),  # the successful long pair beside AL-267
            (1_163_402, 24.0),  # AL-267: this pair exhausted $8 before returning a verdict
            (1_500_001, 32.0),
            (2_000_001, 32.0),
        ):
            with self.subTest(chars=chars):
                # The allowance depends on both sides and the shared evidence, regardless of file order.
                files = {"session.txt": "x" * (chars // 2), "b/actions.txt": "y" * (chars - chars // 2)}
                self.assertEqual(pairwise.budget(files), expected)
                self.assertEqual(pairwise.budget(dict(reversed(list(files.items())))), expected)

    def test_a_task_pair_uses_the_same_larger_allowance_for_long_evidence(self):
        task = task_mod.ReplayTask(
            "tr-x",
            {"cwd": "/repo", "checkouts": [{"path": "/repo"}]},
            {"reference": {"kind": "text", "data": {"document": "x" * 1_160_000}}},
        )
        final = '{"type":"result","structured_output":{"overall":{"preference":"tie"}},"num_turns":1}'
        sb = Recorded(answers=[("claude -p", Exec(0, final, ""))])
        got = pairwise.run(sb, lambda ref: None, task, "judge", {}, {})
        command = next(c for c in sb.commands if "claude -p" in c)
        self.assertIn("--max-budget-usd 24.0", command)
        self.assertIn(f"timeout -k 10 {pairwise.TIMEOUT_S}", command)
        self.assertEqual(got["answer"]["overall"]["preference"], "tie")
        self.assertIsNone(got["error"])

    def test_every_rubric_is_asked_as_a_comparison_with_an_answer_shape(self):
        self.assertEqual(pairwise.pair_rubric("strategy", {"kind": "text"}), "strategy")
        self.assertEqual(pairwise.pair_rubric("coding:testing", {"kind": "text"}), "answer")
        self.assertEqual(
            pairwise.pair_rubric("coding:testing", {"kind": "code", "data": {"patch_blob": "x"}}), "testing"
        )
        self.assertIn(
            "strategy or decision question",
            pairwise.judge_md(
                "strategy",
                task_type="strategy",
                home={"path": "/r", "repo": "o/r"},
                checkouts=[{"path": "/r"}],
                reference_files=["reference.md"],
                written={},
                patched={},
            ),
        )
        for name in pairwise.CRITERIA:
            s = pairwise.schema(name)
            self.assertEqual(set(s["properties"]["criteria"]["properties"]), {c for c, _ in pairwise.CRITERIA[name]})
            self.assertEqual(
                s["properties"]["overall"]["properties"]["preference"]["enum"],
                ["A_clearly", "A_slightly", "tie", "B_slightly", "B_clearly"],
            )
        md = pairwise.judge_md(
            "review",
            task_type="coding:review",
            home={"path": "/r", "repo": "o/r"},
            checkouts=[{"path": "/r"}, {"path": "/s"}],
            reference_files=["findings.json"],
            written={"a": [], "b": ["/tmp/x.md"]},
            patched={"b": "part of its patch did not apply here"},
        )
        for bit in ("/judge/a/repo", "/judge/b/repo", "dismissing", "`/s`", "Side A wrote no files", "did not apply"):
            self.assertIn(bit, md)
        self.assertNotIn("Side B wrote no files", md)

    def test_sides_are_drawn_at_random_but_the_same_each_time(self):
        self.assertEqual(pairwise.assign("t", OPUS, SONNET), pairwise.assign("t", SONNET, OPUS))
        self.assertEqual({pairwise.assign(f"t{i}", OPUS, SONNET)[0] for i in range(40)}, {OPUS, SONNET})

    def test_each_pair_gets_one_judge_from_the_panel_drawn_apart_from_the_sides(self):
        panel = ["bedrock/claude-opus-5-5", "openai/gpt-6.1-sol"]
        self.assertEqual(pairwise.judge_of("t", SONNET, OPUS, panel), pairwise.judge_of("t", OPUS, SONNET, panel))
        draws = [pairwise.judge_of(f"t{i}", SONNET, OPUS, panel) for i in range(200)]
        self.assertTrue(80 <= draws.count("openai/gpt-6.1-sol") <= 120)
        seen = {(pairwise.assign(f"t{i}", SONNET, OPUS)[0] == SONNET, d) for i, d in enumerate(draws)}
        self.assertEqual(len(seen), 4)  # either judge with either side as A
        self.assertEqual({pairwise.judge_of(f"t{i}", SONNET, OPUS, ["j"]) for i in range(20)}, {"j"})

    def test_a_share_of_pairs_is_stable_nested_and_its_own_draw(self):
        pairs = [(f"t{i}", f"m{j}", f"m{k}") for i in range(40) for j in range(6) for k in range(j + 1, 6)]
        at = lambda share: {p for p in pairs if pairwise.in_share(*p, share)}  # noqa: E731
        self.assertEqual(at(0.6), at(0.6))
        self.assertTrue(at(0.3) <= at(0.6) <= at(1.0))
        self.assertEqual(len(at(1.0)), len(pairs))
        self.assertAlmostEqual(len(at(0.6)) / len(pairs), 0.6, delta=0.05)
        self.assertTrue(all(pairwise.in_share(t, a, b, 0.5) == pairwise.in_share(t, b, a, 0.5) for t, a, b in pairs))

    def test_a_side_is_a_model_in_a_harness(self):
        self.assertEqual(pairwise.side_key("bedrock/claude-opus-5-5", "codex"), "codex/bedrock/claude-opus-5-5")
        self.assertEqual(pairwise.side_parts("codex/bedrock/claude-opus-5-5"), ("bedrock/claude-opus-5-5", "codex"))
        self.assertEqual(pairwise.elo({OPUS: 2.0, SONNET: 1.0})[SONNET], 1000.0, "the sonnet side is the anchor")

    def test_cell_scores_become_one_partial_match_per_two_models_and_task(self):
        cells = [
            {"task": "t1", "task_type": "coding:x", "model": "opus", "score": 1.0},
            {"task": "t1", "task_type": "coding:x", "model": "sonnet", "score": 0.96},  # a near miss: nearly a tie
            {"task": "t1", "task_type": "coding:x", "model": "haiku", "score": 0.0},  # a failure: a full loss
            {"task": "t2", "task_type": "writing:y", "model": "opus", "score": 0.5},
            {"task": "t2", "task_type": "writing:y", "model": "opus", "score": 0.9},  # two cells: their mean, 0.7
            {"task": "t2", "task_type": "writing:y", "model": "sonnet", "score": 0.8},
        ]
        got = {
            (m["task"], m["A"]["model"], m["B"]["model"]): round(pairwise.a_score(m), 3)
            for m in pairwise.score_matches(cells)
        }
        self.assertEqual(
            got,
            {
                ("t1", "haiku", "opus"): 0.0,
                ("t1", "haiku", "sonnet"): 0.02,
                ("t1", "opus", "sonnet"): 0.52,
                ("t2", "opus", "sonnet"): 0.45,
            },
        )
        self.assertEqual(pairwise.mean_scores(cells)["writing:y"], {"opus": 0.7, "sonnet": 0.8})
        self.assertAlmostEqual(pairwise.mean_scores(cells)["overall"]["opus"], 0.85)

    def test_ratings_and_mean_scores_are_scoped_by_complexity_too(self):
        cells = [
            {"task": t, "task_type": "coding:x", "complexity": cx, "model": m, "score": s}
            for t, cx, scores in (
                ("t1", "routine", {"opus": 1.0, "haiku": 0.9}),
                ("t2", "substantial", {"opus": 1.0, "haiku": 0.2}),
            )
            for m, s in scores.items()
        ]
        matches = pairwise.score_matches(cells)
        r = pairwise.ratings(matches, boot=20)
        self.assertEqual(set(r), {"overall", "coding:x", "complexity:routine", "complexity:substantial"})
        self.assertEqual((r["complexity:routine"]["n"], r["overall"]["n"]), (1, 2))
        gap = lambda s: r[s]["elo"]["opus"] - r[s]["elo"]["haiku"]  # noqa: E731
        self.assertLess(gap("complexity:routine"), gap("complexity:substantial"))
        self.assertEqual(pairwise.mean_scores(cells)["complexity:substantial"], {"opus": 1.0, "haiku": 0.2})
        self.assertEqual(set(pairwise.ratings(matches, boot=20, scoped=False)), {"overall"})

    def test_a_judged_match_counts_a_slight_preference_for_less(self):
        judged = lambda p: {"answer": {"overall": {"preference": p}}}  # noqa: E731
        self.assertEqual(
            [pairwise.a_score(judged(p)) for p in ("A_clearly", "A_slightly", "tie", "B_slightly", "B_clearly")],
            [1.0, 0.75, 0.5, 0.25, 0.0],
        )

    def test_the_combined_rating_lies_between_the_judge_and_the_cells_scores(self):
        js, cells = [], []
        for i in range(8):  # the judge prefers opus every time; the cells' own scores tie
            js.append(
                {
                    "ok": True,
                    "task": f"t{i}",
                    "task_type": "coding:x",
                    "A": {"model": "opus"},
                    "B": {"model": "sonnet"},
                    "answer": {"overall": {"preference": "A_slightly"}},
                }
            )
            cells += [{"task": f"t{i}", "task_type": "coding:x", "model": m, "score": 1.0} for m in ("opus", "sonnet")]
        judged = pairwise.ratings(js, boot=20)["overall"]["elo"]["opus"]
        cell = pairwise.ratings(pairwise.score_matches(cells), boot=20)["overall"]["elo"]["opus"]
        both = pairwise.ratings(js + pairwise.score_matches(cells), boot=20)["overall"]["elo"]["opus"]
        self.assertEqual(cell, 1000)
        self.assertLess(cell, both)
        self.assertLess(both, judged)

    def test_ratings_order_models_by_their_record_and_count_a_tie_as_half(self):
        js = []
        for i in range(6):  # opus beats sonnet 5 of 6; both beat haiku; one sonnet-opus tie
            pref = "tie" if i == 0 else "A_slightly"
            js += [
                {
                    "ok": True,
                    "task": f"t{i}",
                    "task_type": "coding:x",
                    "A": {"model": "opus"},
                    "B": {"model": "sonnet"},
                    "answer": {"overall": {"preference": pref}},
                },
                {
                    "ok": True,
                    "task": f"t{i}",
                    "task_type": "coding:x",
                    "A": {"model": "haiku"},
                    "B": {"model": "sonnet"},
                    "answer": {"overall": {"preference": "B_clearly"}},
                },
                {
                    "ok": True,
                    "task": f"t{i}",
                    "task_type": "coding:x",
                    "A": {"model": "opus"},
                    "B": {"model": "haiku"},
                    "answer": {"overall": {"preference": "A_clearly"}},
                },
            ]
        r = pairwise.ratings(js, boot=50)["overall"]
        self.assertEqual(r["elo"]["sonnet"], 1000)
        self.assertGreater(r["elo"]["opus"], r["elo"]["sonnet"])
        self.assertGreater(r["elo"]["sonnet"], r["elo"]["haiku"])
        self.assertEqual(r["record"]["opus"], [11, 1, 0])

    def test_each_side_gets_a_worktree_at_start_with_its_patch_and_files(self):
        t = task_mod.ReplayTask(
            "tr-x", {"checkouts": [{"path": "/Users/dev/app", "repo": "acme/app"}], "cwd": "/Users/dev/app"}, {}
        )
        sb = Recorded(
            answers=[
                ("git -C /Users/dev/app ls-files", Exec(0, "node_modules/\n.venv/\ndist/\n", "")),
                ("git apply --whitespace=nowarn /tmp/b.patch", Exec(1, "", "error: patch failed: a.py:1")),
            ]
        )
        notes = pairwise.prepare(
            sb,
            t,
            {"a": {"patch": "diff a", "written": {"/tmp/notes.md": "aGk="}}, "b": {"patch": "diff b", "written": {}}},
        )
        self.assertTrue(
            any("git -C /Users/dev/app worktree add --detach /judge/a/repo start" in c for c in sb.commands)
        )
        self.assertTrue(any("ln -sfn /Users/dev/app/node_modules" in c for c in sb.commands))
        self.assertFalse(
            any("dist" in c and "ln -sfn" in c for c in sb.commands), "only installed dependencies are linked"
        )
        self.assertEqual(sb.files["/judge/a/written/tmp/notes.md"], b"hi")
        self.assertIn("did not apply", notes["b"])
        self.assertNotIn("a", notes)
        for key in ("a", "b"):  # a file a patch adds shows in `git diff start`, as the rest of its changes do
            self.assertTrue(any(f"cd /judge/{key}/repo && git add -A --intent-to-add" in c for c in sb.commands), key)


class Routing(unittest.TestCase):
    def test_slices_are_the_dimension_values_enough_tasks_share(self):
        attrs = {
            f"t{i}": {
                "task_type": "coding:explore" if i < 12 else "writing:doc",
                "complexity": "routine" if i % 2 else "trivial",
                "repo": "a/b",
            }
            for i in range(20)
        }
        got = routing.slices(attrs)
        self.assertIn({}, got)
        self.assertIn({"task_type": "coding:explore"}, got)
        self.assertIn({"repo": "a/b"}, got)
        self.assertIn({"complexity": "routine", "repo": "a/b"}, got)
        self.assertNotIn({"task_type": "writing:doc"}, got)  # 8 tasks: too few
        self.assertNotIn({"task_type": "coding:explore", "complexity": "routine"}, got)  # 6

    def test_the_cheaper_model_is_the_candidate_and_its_gap_is_bounded(self):
        cells, js = [], []
        for i in range(12):  # the cheap model fails one task in four; the judge agrees
            t = {"task": f"t{i}", "task_type": "coding:x", "complexity": "routine", "repo": "a/b"}
            cheap = 0.0 if i % 4 == 0 else 1.0
            cells += [
                {**t, "model": "dear", "score": 1.0, "cost": 2.0},
                {**t, "model": "cheap", "score": cheap, "cost": 0.5},
            ]
            js.append(
                {
                    "ok": True,
                    "task": f"t{i}",
                    "task_type": "coding:x",
                    "A": {"model": "cheap"},
                    "B": {"model": "dear"},
                    "answer": {"overall": {"preference": "B_clearly" if cheap == 0 else "tie"}},
                }
            )
        rows = routing.evidence(js, cells, boot=200)
        everything = next(r for r in rows if r["slice"] == {})
        self.assertEqual((everything["candidate"], everything["baseline"], everything["tasks"]), ("cheap", "dear", 12))
        self.assertLess(everything["gap"], 0)
        self.assertLessEqual(everything["quantiles"]["0.05"], everything["gap"])
        self.assertEqual(everything["cost"]["savings"], 0.75)
        self.assertEqual(everything["parts"]["judge"], {"wins": 0, "ties": 9, "losses": 3})


def test_a_pool_can_be_anchored_on_any_side_and_rated_overall_only():
    """A study's pool: its baseline config is rated 1000, and a session has no task type to slice by."""
    judgments = [
        {"ok": True, "task": t, "task_type": "session", "A": {"model": "cfg_c"}, "B": {"model": "cfg_b"},
         "answer": {"overall": {"preference": "A_clearly"}}, "judge": "j", "judge_version": "v"}
        for t in ("s1", "s2", "s3")
    ]  # fmt: skip
    cells = [
        {"task": t, "task_type": "session", "model": m, "score": s}
        for t in ("s1", "s2", "s3")
        for m, s in (("cfg_b", 0.4), ("cfg_c", 0.9))
    ]
    rows = pairwise.rated(judgments, cells, ["j"], boot=50, anchor="cfg_b", scoped=False)
    assert {(r["metric"], r["scope"]) for r in rows} == {("pairwise", "overall"), ("per-cell", "overall"),
                                                         ("combined", "overall")}  # fmt: skip
    combined = next(r for r in rows if r["metric"] == "combined")
    assert combined["ratings"]["cfg_b"]["elo"] == 1000 and combined["ratings"]["cfg_c"]["elo"] > 1000
    assert combined["ratings"]["cfg_c"]["score"] == 0.9
    assert combined["method"]["anchor"] == "cfg_b"
