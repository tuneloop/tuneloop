from test_spec import spec
from tuneloop_mining import verify
from tuneloop_mining.session import Turn
from tuneloop_mining.spec import CapturedCall, Input, Reference

ROOT = "/Users/b/router"


def facts(**over):
    base = dict(
        turns=[
            Turn(0, "r1", 1.0, "set up the repo", "Done: the repo is set up."),
            Turn(1, "r2", 2.0, "how does auth work?", "Auth is ..."),
            Turn(2, "r3", 3.0, "and the keys?", "Keys are ..."),
        ],
        summary={"start": {"dirty": [], "guessed": False}, "uncertain_files": []},
        checkouts=[ROOT],
        outside=[],
        starting_files={},
        patch="",
    )
    return verify.Facts(**{**base, **over})


def failed(checks):
    return {c.name: c.severity for c in checks if not c.ok}


def curated(kind="claims", **data):
    base = {
        "document": "Auth checks the key.",
        "accepted": "turn 2 builds on it",
        "problems": [],
        "claims": [{"claim": "auth checks the key", "citations": ["src/api.ts"], "central": True}],
    }
    return Reference(kind, "curated", {**base, **data})


def test_a_sound_explore_task_waits_for_the_verifier():
    cs = verify.checks(spec(reference=curated(), input=Input("how does auth work?", [])), facts())
    assert failed(cs) == {}
    assert verify.verdict(cs) == "pending"


def test_a_code_task_whose_own_calls_changed_nothing_is_dropped():
    """The decided "no edits": on the snapshot's diff, so shell edits count."""
    raw = Reference("text", "raw", {"final_answer": "done", "final_answer_chars": 4, "files": []})
    cs = verify.checks(spec(task_type="coding:implement", reference=raw), facts())
    assert failed(cs)["reference_has_patch"] == "drop"
    assert verify.verdict(cs) == "drop"
    code = Reference(
        "code",
        "snapshot",
        {"patch_blob": "b", "files": ["a.py"], "evidence": {"kept": 1.0}, "files_without_evidence": []},
    )
    cs = verify.checks(spec(task_type="coding:implement", reference=code), facts(patch="+x = 2\n"))
    assert "reference_has_patch" not in failed(cs)


def test_a_diagnosis_is_judged_on_its_claims_not_on_a_patch():
    """Debug delivers why something is broken and how to fix it; the fix is an implement task of its own."""
    ask = Input("why does auth reject my key?", [])
    cs = verify.checks(spec(task_type="coding:debug", reference=curated(), input=ask), facts())
    assert failed(cs) == {}
    assert "reference_has_patch" not in {c.name for c in cs}
    assert "has_central_claims" in {c.name for c in cs}
    assert verify.verdict(cs) == "pending"


def test_a_code_reference_with_lines_no_commit_holds_is_for_the_verifier():
    code = Reference(
        "code",
        "snapshot",
        {"patch_blob": "b", "files": ["a.py", "b.py"], "evidence": {"kept": 0.8}, "files_without_evidence": ["b.py"]},
    )
    assert (
        failed(verify.checks(spec(task_type="coding:implement", reference=code), facts(patch="+x\n")))[
            "reference_landed"
        ]
        == "warn"
    )


def test_a_start_from_a_dirty_tree_or_a_guessed_commit_is_for_the_verifier():
    """Work left uncommitted before the session is not in the sandbox."""
    dirty = facts(summary={"start": {"dirty": ["src/a.ts"], "guessed": False}, "uncertain_files": []})
    assert failed(verify.checks(spec(reference=curated()), dirty))["start_clean"] == "warn"
    guessed = facts(summary={"start": {"dirty": [], "guessed": True}, "uncertain_files": []})
    assert failed(verify.checks(spec(reference=curated()), guessed))["start_clean"] == "warn"


def test_files_the_snapshot_could_not_confirm_are_for_the_verifier():
    f = facts(summary={"start": {}, "uncertain_files": ["src/b.ts"], "diverged": {"before": 2, "task": 0}})
    c = next(c for c in verify.checks(spec(reference=curated()), f) if c.name == "starting_state_confirmed")
    assert (c.ok, c.severity) == (False, "warn") and "src/b.ts" in c.detail


def test_what_the_first_message_names_that_the_sandbox_lacks_is_for_the_verifier():
    assert failed(verify.checks(spec(reference=curated()), facts()))["input_issues"] == "warn"  # spec() names a URL


def test_curations_problems_decide_by_their_kind():
    rejected = curated(problems=[{"kind": "rejected", "detail": "the user threw it away", "turn": 3}])
    assert verify.verdict(verify.checks(spec(reference=rejected), facts())) == "drop"
    vague = curated(problems=[{"kind": "underspecified", "detail": "which keys?", "turn": 1}])
    assert failed(verify.checks(spec(reference=vague), facts()))["curation_found_no_problems"] == "fix"
    empty = curated(kind="text", document="  ", claims=[])
    assert (
        failed(verify.checks(spec(task_type="coding:plan", reference=empty), facts()))["reference_nonempty"] == "drop"
    )


def test_claims_with_none_central_are_for_the_fixer():
    flat = curated(claims=[{"claim": "it uses a map", "citations": [], "central": False}])
    assert failed(verify.checks(spec(reference=flat), facts()))["has_central_claims"] == "fix"


def test_a_reference_already_in_front_of_the_replaying_agent_leaks():
    answer = "the gateway checks every key against the sealed table before it routes a single request upstream"
    ref = curated(document=answer, claims=[{"claim": answer, "citations": [], "central": True}])
    before = facts(turns=[Turn(0, "r1", 1.0, "look at auth", answer), *facts().turns[1:]])
    c = next(c for c in verify.checks(spec(reference=ref), before) if c.name == "no_leakage")
    assert (c.ok, c.severity) == (False, "fix") and c.data["share"]["prior_agent"] >= 0.5
    told = spec(reference=ref, input=Input(answer, []))
    assert "no_leakage" not in failed(verify.checks(told, facts())), "the user's own words are reported, not failed on"


def test_a_document_already_in_the_starting_tree_leaks():
    doc = "# Plan\n" + " ".join(f"step {i} moves the queue to postgres and drops redis entirely" for i in range(5))
    ref = curated(kind="text", document=doc)
    f = facts(starting_files={"docs/plan.md": doc})
    assert failed(verify.checks(spec(task_type="writing:doc", reference=ref), f))["no_leakage"] == "fix"


def test_a_task_that_writes_to_an_outside_system_is_for_the_verifier():
    push = CapturedCall("c9", 2, True, "github", "gh pr create", True, False, False, "gh pr create", 10, "")
    cs = verify.checks(spec(reference=curated(), captured_calls=[push]), facts())
    assert failed(cs)["no_outside_writes_in_task"] == "warn"


class Files:
    """A starting tree to resolve citations in."""

    def __init__(self, files):
        self.files = files

    def text(self, path):
        return self.files.get(path)

    def listing(self, root):
        return sorted(p[len(root) + 1 :] for p in self.files if p.startswith(root + "/"))


TREE = Files(
    {
        f"{ROOT}/src/api.ts": "export function readKey() {}\n" * 3,
        f"{ROOT}/src/deep/util.ts": "x\n",
        "/Users/b/notes/plan.md": "plan",
    }
)


def cites(*citations, central=True):
    return [{"claim": "c", "citations": list(citations), "central": central}]


def test_citations_resolve_against_the_starting_tree():
    ok = cites(
        "src/api.ts",
        "src/api.ts:2-3",
        "src/api.ts:readKey",
        "util.ts",
        "src/*.ts",
        "src/deep/",
        "turn 2",
        f"{ROOT}/src/api.ts",
        "src/api.ts — readKey and the hint",
    )
    c = verify.citations(ok, TREE, [ROOT], outside=[], n_turns=3)
    assert c.ok, c.data


def test_citations_that_dont_resolve_say_why():
    c = verify.citations(
        cites("src/api.ts:9", "src/api.ts:writeKey", "src/gone.ts", "turn 7", "/opt/elsewhere/x.py", central=True),
        TREE,
        [ROOT],
        outside=[],
        n_turns=3,
    )
    why = [u["why"] for u in c.data["unresolved"]]
    assert "line 9 is past the end of src/api.ts (4 lines)" in why
    assert any("writeKey" in w for w in why) and any("turn 7" in w for w in why)
    assert "src/gone.ts is in no checkout" in why and "/opt/elsewhere/x.py is in no checkout" in why
    assert (c.ok, c.severity) == (False, "fix"), "every citation failed"


def test_a_file_the_session_wrote_outside_the_checkouts_resolves():
    c = verify.citations(cites("/Users/b/notes/plan.md"), TREE, [ROOT], outside=["/Users/b/notes/plan.md"], n_turns=3)
    assert c.ok


def test_one_loose_citation_among_sound_ones_only_warns():
    c = verify.citations(cites("src/api.ts", "src/api.ts:readKey", "src/gone.ts"), TREE, [ROOT], outside=[], n_turns=3)
    assert (c.ok, c.severity) == (False, "warn")


def test_only_a_drop_decides_anything_short_of_the_verifier():
    """No fix is mechanical: a fix or warn failure is for the verifier to confirm or set aside."""
    C = verify.Check
    assert verify.verdict([C("a", False, "warn", ""), C("b", False, "fix", "")]) == "pending"
    assert verify.verdict([C("a", False, "fix", ""), C("b", False, "drop", "")]) == "drop"
    assert verify.verdict([C("a", True, "drop", ""), C("b", False, "warn", "")]) == "pending"


def test_only_claims_and_reviews_need_the_starting_tree():
    assert verify.needs_files(spec(reference=curated()))
    assert verify.needs_files(spec(task_type="coding:review", reference=curated(kind="review", findings=[])))
    assert not verify.needs_files(spec(task_type="writing:doc", reference=curated(kind="text")))
