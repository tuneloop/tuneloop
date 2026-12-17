"""Pairwise draws and ratings (docs/internal/task-replay.md §6), ported with enterprise's tests for them
(`eval/taskreplay/replay/test_replay.py`: Pairwise)."""

from __future__ import annotations

import unittest

from tuneloop_mining.replay import pairwise

OPUS, SONNET, HAIKU = (
    "claude-code/bedrock/claude-opus-5-5",
    "claude-code/bedrock/claude-sonnet-5-5",
    "claude-code/bedrock/claude-haiku-5-5",
)


class Pairwise(unittest.TestCase):
    def test_the_sonnet_side_is_anchored_at_1000(self):
        self.assertEqual(pairwise.elo({OPUS: 2.0, SONNET: 1.0})[SONNET], 1000.0, "the sonnet side is the anchor")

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
                # Count shared evidence and both sides together, rather than applying a minimum per file.
                files = {"session.txt": "x" * (chars // 2), "b/actions.txt": "y" * (chars - chars // 2)}
                self.assertEqual(pairwise.budget(files), expected)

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
