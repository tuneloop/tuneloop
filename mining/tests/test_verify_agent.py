"""The verifier: its cards, and its loop of model turns and sandbox commands,
against a scripted model and a recorded sandbox."""

import copy

import pytest

from test_spec import spec
from tuneloop_mining import verify_agent
from tuneloop_mining.draft import Snapshot
from tuneloop_mining.llm import ModelError, Reply, Usage
from tuneloop_mining.sandbox.base import Exec, Recorded
from tuneloop_mining.session import Turn
from tuneloop_mining.spec import CapturedCall, Reference, ReplayMessage
from tuneloop_mining.verify import Check

ROOT = "/Users/b/router"
TURNS = [
    Turn(0, "r1", 1.0, "set up the repo", "Done."),
    Turn(1, "r2", 2.0, "how does auth work?", "Auth is ..."),
    Turn(2, "r3", 3.0, "and the keys?", "Keys are ..."),
    Turn(3, "r4", 4.0, "thanks, commit it", "Committed."),
]
SNAP = Snapshot(
    "snap1",
    "acme/router",
    ROOT,
    ROOT,
    {
        "checkouts": {ROOT: {"files": {"src/api.ts": "b1"}, "deleted": [], "base": "abc1234def"}},
        "outside": {"/Users/b/notes/plan.md": "b2"},
    },
    None,
    None,
)
VERDICT = {
    "criteria": {c: {"verdict": "pass", "evidence": ["checked"], "fixes": []} for c in verify_agent.CRITERIA},
    "complexity": {"level": "routine", "why": "a few files"},
    "task_type": {"type": "coding:explore", "why": "w"},
    "verdict": "pass",
    "summary": "Sound.",
}


def task():
    return spec(
        reference=Reference(
            "claims",
            "curated",
            {
                "document": "Auth checks the key.",
                "accepted": "turn 2 builds on it",
                "problems": [],
                "claims": [{"claim": "auth checks the key", "citations": ["src/api.ts"], "central": True}],
            },
        ),
        captured_calls=[
            CapturedCall("c1", 1, True, "github", "gh", False, False, False, "gh pr view 3", 120, ""),
            CapturedCall(
                "c2",
                2,
                True,
                "db",
                "psql",
                False,
                True,
                False,
                "psql -c 'select 1'",
                9,
                "after the task's own write to db",
            ),
        ],
    )


def test_the_task_card_is_what_a_replay_gives_the_candidate():
    card = verify_agent.task_card(task(), SNAP, TURNS, "claude-code")
    assert "turns 1-2" in card and "how does auth work?" in card
    assert '- turn 2, answering "Auth is ...":\n  "and the keys?"' in card
    assert f"- {ROOT}: acme/router at abc1234de" in card and "src/api.ts" in card and "<- the task works here" in card
    assert "- /Users/b/notes/plan.md: a file the session wrote before the task" in card
    assert "url: https://x.io" in card
    assert "turn 2 [in task] db [withheld: after the task's own write to db]: psql -c 'select 1'" in card
    assert "The session's turns 0-0" in card


def test_the_session_card_marks_the_tasks_turns():
    card = verify_agent.session_card(task(), None, TURNS, "claude-code", "s1")
    starts, ends = card.index("THE TASK STARTS (turn 1)"), card.index("THE TASK ENDS (after turn 2)")
    assert (
        card.index("=== turn 0 ===")
        < starts
        < card.index("=== turn 1 ===")
        < card.index("=== turn 2 ===")
        < ends
        < card.index("=== turn 3 ===")
    )


def test_the_checks_card_puts_failures_first_and_says_what_was_fixed_already():
    checks = [
        Check("input_issues", True, "warn", "none"),
        Check("no_leakage", False, "fix", "prior_agent 60%", {"x": 1}),
    ]
    card = verify_agent.checks_card(checks, ["Round 1: changed input."])
    assert card.index("FAILED no_leakage [fix]") < card.index("ok input_issues")
    assert "Round 1: changed input." in card and "do not propose undoing them" in card


def test_the_cards_go_into_the_sandbox_with_the_code_reference_patch():
    box = Recorded()
    code = spec(
        task_type="coding:implement", reference=Reference("code", "snapshot", {"files": ["a.py"], "evidence": {}})
    )
    verify_agent.prepare(box, code, SNAP, TURNS, None, "claude-code", [], [], patch="+x = 2\n")
    assert sorted(box.files) == [
        f"/tr/verify/{n}" for n in ("CHECKS.md", "REFERENCE.md", "SESSION.md", "TASK.md", "reference.patch")
    ]
    assert box.files["/tr/verify/reference.patch"] == b"+x = 2\n"


def reply(*blocks, stop="tool_use"):
    out = []
    for i, b in enumerate(blocks):
        if b[0] == "bash":
            out.append({"type": "tool_use", "id": f"b{i}", "name": "bash", "input": {"command": b[1]}})
        elif b[0] == "verdict":
            out.append({"type": "tool_use", "id": f"v{i}", "name": "verdict", "input": b[1]})
        else:
            out.append({"type": b[0], **b[1]})
    return Reply(out, stop, Usage(100, 10, 50, 5))


class Talking:
    """A mining model that answers each turn from a script, and keeps what it was sent."""

    def __init__(self, *replies):
        self.replies, self.sent = list(replies), []

    def converse(self, system, messages, tools, **kw):
        self.sent.append(
            {"system": system, "messages": copy.deepcopy(messages), "tools": [t["name"] for t in tools], **kw}
        )
        return self.replies.pop(0)


def test_the_verifier_runs_its_commands_in_the_sandbox_and_answers_with_its_verdict():
    box = Recorded(
        answers=[
            ("git -C", Exec(0, "abc one\n", "")),
            ("cat TASK.md", Exec(0, "# Task", "warn: x")),
            ("&& false", Exec(1, "", "")),
        ]
    )
    model = Talking(
        reply(("thinking", {"thinking": "start", "signature": "s"}), ("bash", "cat TASK.md")),
        reply(("bash", "git -C /Users/b/router log -1"), ("bash", "false")),
        reply(("verdict", VERDICT)),
    )
    got = verify_agent.judge(model, box, max_turns=10)
    assert got.result == VERDICT
    assert box.commands == [
        "cd /tr/verify && cat TASK.md",
        "cd /tr/verify && git -C /Users/b/router log -1",
        "cd /tr/verify && false",
    ]
    assert (got.turns, got.tool_calls, got.usage.input, got.usage.output) == (3, 3, 300, 30)
    second = model.sent[1]["messages"]
    assert second[1]["role"] == "assistant"
    assert second[1]["content"][0] == {"type": "thinking", "thinking": "start", "signature": "s"}, (
        "sent back as it came"
    )
    result = second[2]["content"][0]
    assert (result["type"], result["tool_use_id"]) == ("tool_result", "b1")
    assert "# Task" in result["content"] and "warn: x" in result["content"]
    third = model.sent[2]["messages"][-1]["content"]
    assert [r["tool_use_id"] for r in third] == ["b0", "b1"]
    assert "abc one" in third[0]["content"] and "exit code 1" in third[1]["content"]
    assert "cache_control" in third[-1] and not any(
        "cache_control" in b for b in model.sent[2]["messages"][2]["content"]
    ), "one cache mark, on the newest turn"
    assert model.sent[0]["tools"] == ["bash", "verdict"]


def test_the_verifiers_commands_run_in_the_developers_home():
    """A tool's cache under `~` is where the session snapshot's install left it, which ran in the developer's home:
    a command run in root's misses it (corepack's pnpm, pinned by the repo, then goes for a network the sandbox
    lacks)."""
    box = Recorded()
    model = Talking(reply(("bash", "cd /Users/b/app && pnpm --version")), reply(("verdict", VERDICT)))
    verify_agent.judge(model, box, max_turns=5, home="/Users/b")
    assert box.envs == [{"HOME": "/Users/b"}]
    unknown = Recorded()
    verify_agent.judge(Talking(reply(("bash", "ls")), reply(("verdict", VERDICT))), unknown, max_turns=5)
    assert unknown.envs == [None], "no home known: the sandbox's own"


def test_a_verifier_out_of_turns_is_asked_for_its_verdict_and_runs_nothing_more():
    """The tools stay as they were, so the conversation keeps reading from the cache."""
    box = Recorded()
    model = Talking(reply(("bash", "ls")), reply(("bash", "ls")), reply(("bash", "pwd")), reply(("verdict", VERDICT)))
    got = verify_agent.judge(model, box, max_turns=2)
    assert got.result == VERDICT
    assert all(s["tools"] == ["bash", "verdict"] for s in model.sent)
    assert "no more commands" in model.sent[2]["messages"][-1]["content"][-1]["text"]
    assert box.commands == ["cd /tr/verify && ls", "cd /tr/verify && ls"]
    refused = model.sent[3]["messages"][-1]["content"][0]
    assert refused["tool_use_id"] == "b0" and "call verdict" in refused["content"]
    model = Talking(*[reply(("bash", "ls"))] * 4)
    with pytest.raises(ModelError, match="never called verdict"):
        verify_agent.judge(model, Recorded(), max_turns=2)


def test_a_verifier_that_stops_talking_without_a_verdict_is_asked_once():
    model = Talking(reply(("text", {"text": "It looks fine."}), stop="end_turn"), reply(("verdict", VERDICT)))
    assert verify_agent.judge(model, Recorded(), max_turns=5).result == VERDICT
    assert "Call verdict" in model.sent[1]["messages"][-1]["content"][-1]["text"]
    model = Talking(
        reply(("text", {"text": "fine"}), stop="end_turn"), reply(("text", {"text": "fine"}), stop="end_turn")
    )
    with pytest.raises(ModelError, match="never called verdict"):
        verify_agent.judge(model, Recorded(), max_turns=5)


# As prod saw it on 2026-11-02 (Opus 5.5 on Bedrock): the criteria written as
# XML-style parameters inside a string, and their fields spilled to the top.
GARBLED = {
    "criteria": '\n<parameter name="well_specified">\n<parameter name="verdict">pass</parameter>',
    "verdict": "pass",
    "summary": "Sound.",
    "evidence": ["checked"],
    "fixes": [],
    "complexity": {"level": "routine", "why": "w"},
    "task_type": {"type": "coding:explore", "why": "w"},
}


def test_a_verdict_that_breaks_its_schema_is_sent_back_and_asked_for_again():
    model = Talking(reply(("verdict", GARBLED), ("bash", "ls")), reply(("verdict", VERDICT)))
    box = Recorded()
    got = verify_agent.judge(model, box, max_turns=5)
    assert got.result == VERDICT
    assert box.commands == [], "nothing that came with the broken verdict is run"
    back = model.sent[1]["messages"][-1]["content"]
    assert [(r["tool_use_id"], r.get("is_error")) for r in back] == [("v0", True), ("b1", None)]
    assert "criteria" in back[0]["content"] and "verdict" in back[1]["content"]
    model = Talking(reply(("verdict", GARBLED)), reply(("verdict", GARBLED)))
    with pytest.raises(ModelError, match="criteria"):
        verify_agent.judge(model, Recorded(), max_turns=5)


def test_a_verdicts_problems_are_read_from_its_schema():
    assert verify_agent.problem(VERDICT, verify_agent.SCHEMA) is None
    assert verify_agent.problem(GARBLED, verify_agent.SCHEMA) == "criteria: not an object"
    missing = {**VERDICT, "criteria": {**VERDICT["criteria"]}}
    del missing["criteria"]["no_leakage"]
    assert verify_agent.problem(missing, verify_agent.SCHEMA) == "criteria: no_leakage is missing"
    wrong = {
        **VERDICT,
        "criteria": {**VERDICT["criteria"], "no_leakage": {"verdict": "maybe", "evidence": [], "fixes": []}},
    }
    assert (
        verify_agent.problem(wrong, verify_agent.SCHEMA)
        == "criteria.no_leakage.verdict: 'maybe' is not one of pass, fix, drop"
    )
    assert verify_agent.problem({**VERDICT, "why": "x"}, verify_agent.SCHEMA) == "why is not a field"
    # Half the verdicts prod accepted leave a passing criterion's fixes out, and
    # everything that reads a verdict takes an absent list for an empty one.
    bare = {**VERDICT, "criteria": {**VERDICT["criteria"], "no_leakage": {"verdict": "pass"}}}
    assert verify_agent.problem(bare, verify_agent.SCHEMA) is None
    assert verify_agent.problem({**VERDICT, "summary": None}, verify_agent.SCHEMA) == "summary: not a string"


def test_long_or_secret_command_output_is_clipped_and_redacted():
    box = Recorded(answers=[("cat .env", Exec(0, "KEY=sk-ant-api03-" + "a" * 40 + "\n" + "x" * 50_000, ""))])
    model = Talking(reply(("bash", "cat .env")), reply(("verdict", VERDICT)))
    verify_agent.judge(model, box, max_turns=5)
    out = model.sent[1]["messages"][-1]["content"][0]["content"]
    assert "a" * 40 not in out and len(out) < 25_000


def test_the_verdict_is_the_worst_of_the_verifiers_and_its_criteria():
    mixed = {
        **VERDICT,
        "criteria": {**VERDICT["criteria"], "no_leakage": {"verdict": "fix", "evidence": [], "fixes": []}},
    }
    assert verify_agent.verdict_of(VERDICT) == "pass"
    assert verify_agent.verdict_of(mixed) == "fix", "a criterion it judged fix outranks a pass it wrote"
    assert verify_agent.verdict_of({**mixed, "verdict": "drop"}) == "drop"


def test_the_replay_card_numbers_later_messages_by_their_turn():
    t = task()
    t.replay = [ReplayMessage("r3", "and the keys?", "Auth is ...", [{"question": "Which?", "answer": "All"}])]
    assert "(asked: Which? -> 'All')" in verify_agent.task_card(t, SNAP, TURNS, "claude-code")


def test_a_turn_cut_off_at_its_limit_is_asked_again_with_twice_the_room():
    """Its call stopped part way through its input: it can't be run or sent back."""
    cut = Reply(
        [{"type": "text", "text": "checking"}, {"type": "tool_use", "id": "b9", "name": "bash", "cut": True}],
        "max_tokens",
        Usage(100, 10, 0, 0),
    )
    model = Talking(cut, reply(("verdict", VERDICT)))
    got = verify_agent.judge(model, Recorded(), max_turns=5, max_tokens=1000)
    assert got.result == VERDICT and got.usage.input == 200
    assert [s["max_tokens"] for s in model.sent] == [1000, 2000]
    assert len(model.sent[1]["messages"]) == 1, "the cut reply is not part of the conversation"
    model = Talking(cut, cut)
    with pytest.raises(ModelError, match="cut off"):
        verify_agent.judge(model, Recorded(), max_turns=5, max_tokens=1000)


def test_each_recorded_call_goes_in_with_what_it_returned():
    """The sandbox has no network: the recordings are the verifier's only view of what an outside call said."""
    from tuneloop_mining.session import Call

    secret = "sk-ant-api03-" + "s" * 40
    calls = [
        Call("c1", "Bash", "shell", {"command": "gh pr view 3"}, "PR #3: 5 files", False, 1.0, None, 0),
        Call(
            "c2",
            "Bash",
            "shell",
            {"command": f"psql -c 'select 1' {secret}"},
            f"count\n-----\n5\n{secret}",
            False,
            2.0,
            None,
            1,
        ),
    ]
    recorded = verify_agent.recordings(task(), calls)
    assert sorted(recorded) == ["001-github.txt", "002-db.txt"]
    db_call = recorded["002-db.txt"]
    assert "count\n-----\n5" in db_call and "withheld: after the task's own write to db" in db_call
    assert secret not in db_call and "psql -c" in db_call
    box = Recorded()
    verify_agent.prepare(box, task(), SNAP, TURNS, None, "claude-code", [], [], recorded=recorded)
    assert box.files["/tr/verify/recorded/001-github.txt"].startswith(b"turn 1 [in task] github")
    card = box.files["/tr/verify/TASK.md"].decode()
    assert "gh pr view 3 -> recorded/001-github.txt" in card
    assert "recorded/" in verify_agent.SYSTEM


# --- the task's tests ------------------------------------------------------------------------

NAMED = [
    {"workdir": "control-plane", "command": 'pnpm vitest run --reporter=junit --outputFile="$TR_JUNIT"', "why": "ci"},
    {"workdir": "mining", "command": "uv run pytest -q", "why": "ci"},
]


def test_the_verdict_names_a_test_command_per_project():
    assert verify_agent.problem({**VERDICT, "tests": NAMED}, verify_agent.SCHEMA) is None
    assert verify_agent.problem({**VERDICT, "tests": [{"workdir": "", "why": "x"}]}, verify_agent.SCHEMA) == (
        "tests[0]: command is missing"
    )
    assert "$TR_JUNIT" in verify_agent.SYSTEM and "10 minutes" in verify_agent.SYSTEM


def _ran(box, n: int, *, code: int, seconds: int = 3, junit: bytes | None = None, log: bytes = b"") -> None:
    """What one run left in its folder, as `run_tests` reads it back."""
    from test_replay_prep import tar_of

    files = {"./exit-0": f"{code}\n".encode(), "./seconds": f"{seconds}\n".encode(), "./log": log}
    if junit is not None:
        files["./junit-0.xml"] = junit
    box.files[f"/tr/tests-run/{n}/<tar>"] = tar_of(files)


def _cases(**cases: bool) -> bytes:
    body = "".join(
        f'<testcase classname="t" name="{k}">{"" if ok else "<error/>"}</testcase>' for k, ok in cases.items()
    )
    return f"<testsuites><testsuite>{body}</testsuite></testsuites>".encode()


def test_each_named_command_runs_once_at_the_start_and_one_with_nothing_to_gate_on_is_dropped():
    box = Recorded()
    named = [
        *NAMED,
        {"workdir": f"{ROOT}/docs", "command": "make test", "why": "Makefile"},  # absolute, in the checkout
        {"workdir": "web", "command": "npm test", "why": "package.json"},
        {"workdir": "../other", "command": "npm test", "why": "x"},
        {**NAMED[0]},  # named twice: run once
    ]
    _ran(box, 0, code=1, junit=_cases(a=True, b=False))  # a test failing at the start: the rest still gate
    _ran(box, 1, code=1, log=b"psycopg.OperationalError: connection refused (127.0.0.1:5432)\n")
    _ran(box, 2, code=124, seconds=600)
    _ran(box, 3, code=0, junit=_cases())
    kept, dropped = verify_agent.run_tests(box, named, ROOT, home="/Users/b")
    assert [(t["workdir"], t["command"]) for t in kept] == [("control-plane", NAMED[0]["command"])]
    assert kept[0]["run"] == {"exit": 1, "seconds": 3, "source": "junit", "ran": 2, "passed": 1, "failed": 1}
    assert [(t["workdir"], t["reason"]) for t in dropped] == [
        ("mining", "it exited 1 at the task's start, with no per-test report"),
        ("docs", "it took longer than 10 minutes"),
        ("web", "it ran no tests at the task's start"),
        ("../other", "its folder is not in the checkout"),
    ]
    assert "connection refused" in dropped[0]["log"], "what it printed is kept, to say why"
    assert len(box.commands) == 4, "one run each, and none for a folder outside the checkout"
    first = box.commands[0]
    assert f"cp -a {ROOT} /tmp/tr-tests-copy" in first, "in a copy: as the replay's baseline runs it"
    assert "cd /tmp/tr-tests-copy/control-plane" in first and "TR_JUNIT=/tr/tests-run/0/junit-0.xml" in first
    assert "timeout -k 10 600 bash -c" in first
    assert "cd /tmp/tr-tests-copy/docs" in box.commands[2]
    assert box.envs == [{"HOME": "/Users/b"}] * 4


def test_no_more_than_a_handful_of_commands_are_run():
    box = Recorded()
    named = [{"workdir": f"p{i}", "command": "make test", "why": "x"} for i in range(verify_agent.MAX_TESTS + 2)]
    for n in range(verify_agent.MAX_TESTS):
        _ran(box, n, code=0)
    kept, dropped = verify_agent.run_tests(box, named, ROOT)
    assert len(kept) == verify_agent.MAX_TESTS and len(box.commands) == verify_agent.MAX_TESTS
    assert [t["reason"] for t in dropped] == [f"more than {verify_agent.MAX_TESTS} test commands"] * 2
