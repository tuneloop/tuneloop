from test_outside import Scripted
from test_spec import spec
from tuneloop_mining import db, fix
from tuneloop_mining.draft import replay_script
from tuneloop_mining.session import Document, Turn
from tuneloop_mining.spec import Input, Reference, ReplayMessage, Source

TURNS = [Turn(i, f"r{i}", float(i), f"ask {i}", f"answer {i}") for i in range(6)]
CURATED = Reference(
    "claims",
    "curated",
    {
        "document": "Auth checks the key.",
        "accepted": "turn 3",
        "problems": [],
        "claims": [{"claim": "auth checks the key", "citations": ["a.ts"], "central": True}],
        "raw": {"final_answer": "..."},
    },
)


def task(first="r2", last="r4", **over):
    """Turns 2-4 of a session: first message at 2, later messages at 3 and 4."""
    base = dict(
        source=Source("s1", "main", first, last, 3, {"task_type": "coding:explore"}, "snap1"),
        input=Input("ask 2", []),
        replay=[ReplayMessage("r3", "ask 3", "answer 2", []), ReplayMessage("r4", "ask 4", "answer 3", [])],
        reference=CURATED,
    )
    return spec(**{**base, **over})


CAND = {
    "session_id": "s1",
    "agent_id": "main",
    "first_request_id": "r2",
    "last_request_id": "r4",
    "turns": 3,
    "task_type": "coding:explore",
    "labels": {"task_type": "coding:explore"},
    "fingerprint": "fp",
    "segmenter_version": 1,
    "task_key": "root",
    "origin": "labels",
    "derived_from": None,
    "fix_root": None,
}


def verdict(*fixes, criterion="type_and_span"):
    crit = {
        c: {"verdict": "pass", "evidence": [], "fixes": []} for c in ("well_specified", "type_and_span", "no_leakage")
    }
    crit[criterion] = {"verdict": "fix", "evidence": ["turn 4 is housekeeping"], "fixes": list(fixes)}
    return {"criteria": crit, "verdict": "fix"}


def applied(answer, fixes, t=None, live=(), frozen=(), held=(), first="ask 2"):
    """`first`: the first message as a draft gives it now (a new drafting can render it otherwise)."""
    t = t or task()
    base = fix.Originals(first, lambda lo, hi: replay_script(TURNS, TURNS[lo : hi + 1]), t)
    return fix.apply(t, 3, answer, fixes, TURNS, CAND, base, list(live), set(frozen), org_id="o1", held=list(held))


def test_only_the_fixes_of_criteria_judged_fix_are_asked_for():
    v = verdict({"action": "trim_span", "detail": "end at turn 3", "turns": [2, 3]})
    v["criteria"]["no_leakage"]["fixes"] = [{"action": "edit_replay", "detail": "ignored: it passed", "turns": [3]}]
    got = fix.asked(v)
    assert [(f["action"], f["criterion"]) for f in got] == [("trim_span", "type_and_span")]
    assert got[0]["evidence"] == ["turn 4 is housekeeping"]


def test_the_model_is_asked_with_the_task_the_fixes_and_the_session_around_it():
    model = Scripted({"skipped": [], "notes": ""})
    fixes = fix.asked(verdict({"action": "edit_input", "detail": "say which keys", "turns": [2]}))
    later = task(first="r3", input=Input("ask 3", []), replay=[ReplayMessage("r4", "ask 4", "answer 3", [])])
    fix.ask(model, later, fixes, TURNS, Document({"sessionId": "s1"}))
    asked = model.asked[0]
    assert asked["tool"] == "apply_fixes"
    for text in (
        "First message (turn 3)",
        "- turn 4: <<<ask 4>>>",
        "edit_input (turns [2]): say which keys",
        "turn 4 is housekeeping",
        "=== turn 1 ===",
        "=== turn 5 ===",
    ):
        assert text in asked["prompt"], text
    assert "=== turn 0 ===" not in asked["prompt"], "two turns before the task, three after"


def test_text_fixes_make_a_new_version_and_edits_that_survive_a_redraft():
    fixes = fix.asked(
        verdict(
            {"action": "edit_input", "detail": "d", "turns": [2]},
            {"action": "edit_replay", "detail": "d", "turns": [4]},
            {"action": "edit_reference", "detail": "d", "turns": []},
            criterion="well_specified",
        )
    )
    answer = {
        "input": "ask 2, about the API keys",
        "replay": [{"turn": 4, "action": "drop"}],
        "reference": {"document": "Auth checks the API key."},
        "skipped": [],
        "notes": "",
    }
    out = applied(answer, fixes)
    assert out.span is None and out.result["edits"] == ["input", "replay", "reference"]
    assert out.spec.input.text == "ask 2, about the API keys"
    assert [m.request_id for m in out.spec.replay] == ["r3"]
    assert out.spec.reference.data["document"] == "Auth checks the API key."
    assert out.spec.reference.data["claims"] == CURATED.data["claims"], "what the fix didn't name is kept"
    assert out.spec.provenance.stage == "fixed"
    assert {e.field for e in out.edits} == {"input", "replay", "reference"}
    redrafted = task()
    assert fix.apply_edits(redrafted, out.edits) == []
    assert redrafted.input.text == "ask 2, about the API keys" and len(redrafted.replay) == 1


def test_an_edit_whose_original_changed_is_stale_and_left_out():
    fixes = fix.asked(verdict({"action": "edit_input", "detail": "d", "turns": [2]}, criterion="well_specified"))
    out = applied({"input": "new words", "skipped": [], "notes": ""}, fixes)
    changed = task(input=Input("ask 2, as the developer later rewrote it", []))
    assert fix.apply_edits(changed, out.edits) == ["input"]
    assert changed.input.text == "ask 2, as the developer later rewrote it"


def test_a_code_reference_is_not_edited():
    code = task(task_type="coding:implement", reference=Reference("code", "snapshot", {"patch_blob": "b", "files": []}))
    fixes = fix.asked(verdict({"action": "edit_reference", "detail": "d", "turns": []}, criterion="reference_sound"))
    out = applied({"reference": {"document": "x"}, "skipped": [], "notes": ""}, fixes, t=code)
    assert out.spec is None and out.edits == []
    assert out.result["skipped"] == [
        {"action": "edit_reference", "why": "a code reference is what the task's own calls changed: it is not edited"}
    ]


def test_a_trim_that_keeps_the_start_is_a_new_span_that_keeps_the_curated_reference():
    fixes = fix.asked(
        verdict(
            {"action": "trim_span", "detail": "end at turn 3", "turns": [2, 3]},
            {"action": "edit_input", "detail": "d", "turns": [2]},
            {"action": "edit_reference", "detail": "drop what turn 4 added", "turns": []},
        )
    )
    answer = {
        "span": {"lo": 2, "hi": 3},
        "input": "ask 2, precisely",
        "reference": {"document": "Auth, trimmed."},
        "skipped": [],
        "notes": "",
    }
    out = applied(answer, fixes)
    s = out.span
    assert (s.first_request_id, s.last_request_id, s.turns, s.supersedes) == ("r2", "r3", 2, ["root"])
    assert (s.derived_from, s.fix_version, s.fix_root, s.fingerprint) == ("root", 3, "root", "fp")
    assert s.reference["document"] == "Auth, trimmed." and "raw" not in s.reference
    assert out.result["derived"] == db.task_key("s1", "main", "r2", "r3", "coding:explore")
    assert out.spec is None, "the task itself is replaced, not fixed"
    [edit] = out.edits
    assert (edit.task_key, edit.field, edit.value) == (s.task_key, "input", "ask 2, precisely")
    later = task(first="r2", last="r3")  # the span drafted: its first message is the root's
    assert fix.apply_edits(later, out.edits) == [] and later.input.text == "ask 2, precisely"


def test_a_merge_replaces_the_tasks_it_covers_unless_one_is_frozen():
    fixes = fix.asked(verdict({"action": "merge_span", "detail": "the same task goes on to turn 5", "turns": [2, 5]}))
    neighbour = {**CAND, "first_request_id": "r5", "last_request_id": "r5", "task_key": "next"}
    elsewhere = {**CAND, "first_request_id": "r0", "last_request_id": "r1", "task_key": "before"}
    out = applied({"span": {"lo": 2, "hi": 5}, "skipped": [], "notes": ""}, fixes, live=[CAND, neighbour, elsewhere])
    assert sorted(out.span.supersedes) == ["next", "root"]
    assert out.span.reference is None, "a span that grows is curated again"
    blocked = applied(
        {"span": {"lo": 2, "hi": 5}, "skipped": [], "notes": ""}, fixes, live=[CAND, neighbour], frozen={"next"}
    )
    assert blocked.span is None
    assert "already frozen" in blocked.result["skipped"][0]["why"]


def test_a_span_fix_that_cant_be_placed_is_skipped():
    fixes = fix.asked(verdict({"action": "trim_span", "detail": "d", "turns": [2, 9]}))
    assert applied({"span": {"lo": 2, "hi": 9}, "skipped": [], "notes": ""}, fixes).span is None
    sub = task(source=Source("s1", "a1", "r2", "r2", 1, {}, "snap1"), replay=[])
    out = applied({"span": {"lo": 2, "hi": 3}, "skipped": [], "notes": ""}, fixes, t=sub)
    assert out.span is None and "subagent" in out.result["skipped"][0]["why"]


def test_only_what_the_verifier_asked_for_is_applied():
    fixes = fix.asked(verdict({"action": "edit_replay", "detail": "d", "turns": [4]}, criterion="well_specified"))
    out = applied(
        {
            "input": "unasked",
            "replay": [{"turn": 4, "action": "drop"}],
            "reference": {"document": "unasked"},
            "skipped": [],
            "notes": "",
        },
        fixes,
    )
    assert out.result["edits"] == ["replay"] and out.spec.input.text == "ask 2"
    assert out.spec.reference.data["document"] == "Auth checks the key."
    trim = fix.asked(verdict({"action": "trim_span", "detail": "end at turn 3", "turns": [2, 3]}))
    out = applied(
        {
            "span": {"lo": 2, "hi": 3},
            "input": "unasked",
            "reference": {"document": "unasked"},
            "skipped": [],
            "notes": "",
        },
        trim,
    )
    assert out.edits == [] and out.span.reference["document"] == "Auth checks the key."


def test_a_span_that_moves_the_start_leaves_the_first_messages_edit_behind():
    """Its first message is another turn's: an edit to the old one would never match."""
    fixes = fix.asked(
        verdict(
            {"action": "split_span", "detail": "the task is turns 3-4", "turns": [3, 4]},
            {"action": "edit_input", "detail": "d", "turns": [2]},
        )
    )
    out = applied({"span": {"lo": 3, "hi": 4}, "input": "ask 2, precisely", "skipped": [], "notes": ""}, fixes)
    assert out.span.first_request_id == "r3" and out.edits == [] and out.span.reference is None


def test_a_span_the_task_already_has_is_no_span_fix():
    fixes = fix.asked(
        verdict(
            {"action": "trim_span", "detail": "d", "turns": [2, 4]},
            {"action": "edit_input", "detail": "d", "turns": [2]},
        )
    )
    out = applied({"span": {"lo": 2, "hi": 4}, "input": "ask 2, precisely", "skipped": [], "notes": ""}, fixes)
    assert out.span is None and out.spec.input.text == "ask 2, precisely"


def test_a_second_rounds_message_edits_keep_the_first_rounds():
    drafted = task()
    first = fix.Edit(
        "root",
        "replay",
        fix.sha(fix.replay_key(drafted.replay)),
        [{"request_id": "r4", "action": "drop", "text": None}],
    )
    fixed = task(replay=[ReplayMessage("r3", "ask 3", "answer 2", [])])  # round 1 applied
    fixes = fix.asked(
        verdict({"action": "edit_replay", "detail": "say which keys", "turns": [3]}, criterion="well_specified")
    )
    out = applied(
        {"replay": [{"turn": 3, "action": "edit", "text": "ask 3, the API keys"}], "skipped": [], "notes": ""},
        fixes,
        t=fixed,
        held=[first],
    )
    [edit] = out.edits
    assert sorted(c["request_id"] for c in edit.value) == ["r3", "r4"]
    redrafted = task()
    assert fix.apply_edits(redrafted, out.edits) == []
    assert [(m.request_id, m.user) for m in redrafted.replay] == [("r3", "ask 3, the API keys")], "both rounds hold"


def test_a_span_keeps_the_edits_earlier_rounds_made():
    """Round 1 clarified the first message and a later one; round 2 only trims."""
    drafted = task()
    held = [
        fix.Edit("root", "input", fix.sha(drafted.input.text), "ask 2, about the API keys"),
        fix.Edit(
            "root",
            "replay",
            fix.sha(fix.replay_key(drafted.replay)),
            [
                {"request_id": "r3", "action": "edit", "text": "ask 3, clearer"},
                {"request_id": "r4", "action": "drop", "text": None},
            ],
        ),
    ]
    fixes = fix.asked(verdict({"action": "trim_span", "detail": "end at turn 3", "turns": [2, 3]}))
    out = applied({"span": {"lo": 2, "hi": 3}, "skipped": [], "notes": ""}, fixes, held=held)
    edits = {e.field: e for e in out.edits}
    assert edits["input"].value == "ask 2, about the API keys" and edits["input"].task_key == out.span.task_key
    assert edits["replay"].value == [{"request_id": "r3", "action": "edit", "text": "ask 3, clearer"}], (
        "r4 is past the span's end"
    )
    span = task(last="r3", replay=[ReplayMessage("r3", "ask 3", "answer 2", [])])  # the span, drafted
    assert fix.apply_edits(span, out.edits) == []
    assert (span.input.text, span.replay[0].user) == ("ask 2, about the API keys", "ask 3, clearer")
    moved = applied(
        {"span": {"lo": 3, "hi": 4}, "skipped": [], "notes": ""},
        fix.asked(verdict({"action": "split_span", "detail": "d", "turns": [3, 4]})),
        held=held,
    )
    assert "input" not in {e.field for e in moved.edits}, "another first message: the old edit can't apply"


def test_an_earlier_edit_a_new_drafting_made_stale_is_not_carried():
    held = [fix.Edit("root", "input", fix.sha("ask 2"), "ask 2, about the API keys")]
    fixes = fix.asked(verdict({"action": "trim_span", "detail": "end at turn 3", "turns": [2, 3]}))
    out = applied(
        {"span": {"lo": 2, "hi": 3}, "skipped": [], "notes": ""},
        fixes,
        held=held,
        first="ask 2, as drafting renders it since",
    )
    assert out.edits == []


def test_a_reference_edit_keeps_what_an_earlier_round_changed():
    held = [fix.Edit("root", "reference", fix.sha(fix.ref_fields(task())), {"document": "Auth checks the API key."})]
    fixes = fix.asked(verdict({"action": "edit_reference", "detail": "d", "turns": []}, criterion="reference_sound"))
    out = applied(
        {"reference": {"claims": [{"claim": "keys", "citations": [], "central": True}]}, "skipped": [], "notes": ""},
        fixes,
        held=held,
    )
    assert set(out.edits[0].value) == {"document", "claims"}


def test_a_merged_span_keeps_the_replay_edits_it_inherits():
    """The child's replay has the merged turns' messages too: its edit is held against all of them."""
    drafted = task()
    held = [
        fix.Edit(
            "root",
            "replay",
            fix.sha(fix.replay_key(drafted.replay)),
            [{"request_id": "r3", "action": "edit", "text": "ask 3, clearer"}],
        )
    ]
    fixes = fix.asked(verdict({"action": "merge_span", "detail": "the task goes on to turn 5", "turns": [2, 5]}))
    out = applied({"span": {"lo": 2, "hi": 5}, "skipped": [], "notes": ""}, fixes, held=held)
    child = task(
        last="r5",
        replay=[
            ReplayMessage("r3", "ask 3", "answer 2", []),
            ReplayMessage("r4", "ask 4", "answer 3", []),
            ReplayMessage("r5", "ask 5", "answer 4", []),
        ],
    )  # the span, drafted
    assert fix.apply_edits(child, out.edits) == []
    assert child.replay[0].user == "ask 3, clearer"
