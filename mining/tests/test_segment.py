"""The segmenter: a rebuilt session, its turns' labels and the mining model's
cuts into candidate tasks."""

import pytest

from tuneloop_mining import segment as seg
from tuneloop_mining.llm import Answer, Usage
from tuneloop_mining.segment import TASK_TYPE, Kept, segment

# The seed's order, which a tie goes by: routine before substantial.
SIGNALS = {
    "task_type": ["coding:implement", "coding:plan", "coding:debug", "coding:explore", "coding:testing", "other"],
    "complexity": ["trivial", "routine", "substantial", "major"],
}
DEFINITIONS = {
    "task_type": {
        "description": "the user's goal",
        "values": [{"name": v, "description": f"about {v}"} for v in SIGNALS["task_type"]],
    }
}


class Cutter:
    """The mining model, cutting: each ask pops the next list of (first turn, task type)."""

    def __init__(self, *cuts):
        self.cuts, self.asked = list(cuts), []

    def structured(self, system, context, prompt, tool, **kw):
        self.asked.append({"system": system, "context": context, "prompt": prompt, "tool": tool, **kw})
        tasks = [{"first_turn": i, "title": "a task", "labels": {TASK_TYPE: t}} for i, t in self.cuts.pop(0)]
        return Answer({"tasks": tasks}, Usage(10, 2))


def says(text, request, agent=None, **more):
    """A user message on `agent`'s thread, placed from `request`."""
    e = {
        "kind": "user",
        "isSidechain": agent is not None,
        "requestId": request,
        "text": text,
        "blocks": [{"type": "text", "text": text}],
        **more,
    }
    if agent is not None:
        e["agentId"] = agent
    return e


def did(*blocks, agent=None):
    """What the agent did: text, and tool calls as (name, input)."""
    e = {
        "kind": "assistant",
        "blocks": [
            {"type": "text", "text": b} if isinstance(b, str) else {"type": "tool_use", "name": b[0], "input": b[1]}
            for b in blocks
        ],
    }
    if agent is not None:
        e["agentId"] = agent
    return e


def session(*events):
    return {"sessionId": "s1", "source": "claude-code", "events": list(events)}


def labelled(task_type, complexity=""):
    """The labels of an opening request: a task type, and a complexity unless it is empty."""
    labels = {TASK_TYPE: task_type}
    if complexity:
        labels["complexity"] = complexity
    return labels


def cut(doc, openings, model=None, kept=None, signals=SIGNALS):
    return segment(doc, openings, signals, DEFINITIONS, model or Cutter(), kept or {})


def spans(candidates):
    return [(c.agent_id, c.first_request_id, c.last_request_id, c.turns, c.task_type) for c in candidates]


FOUR = session(
    says("add the endpoint", "r1"),
    says("and its test", "r2"),
    says("why does it fail on 024?", "r3"),
    says("ok, fix it", "r4"),
)


def test_a_thread_is_cut_where_the_mining_model_says_and_each_task_takes_its_type():
    model = Cutter([(0, "coding:implement"), (2, "coding:debug")])
    got = cut(
        FOUR,
        {
            "r1": labelled("coding:implement"),
            "r2": labelled("coding:implement"),
            "r3": labelled("coding:debug"),
            "r4": labelled("coding:implement"),
        },
        model,
    )
    assert spans(got) == [("main", "r1", "r2", 2, "coding:implement"), ("main", "r3", "r4", 2, "coding:debug")]
    assert got[1].labels[TASK_TYPE] == "coding:debug", "the model's type, not the turns' majority"
    assert got[0].first_prompt == "add the endpoint"
    assert len(model.asked) == 1, "one ask for the thread"


def test_a_tasks_other_signals_are_its_turns_majority_and_a_tie_takes_the_first_declared():
    model = Cutter([(0, "coding:implement"), (3, "coding:plan")])
    s = session(*(says(t, f"r{n}") for n, t in enumerate("abcde", 1)))
    got = cut(
        s,
        {
            "r1": labelled("coding:implement", "substantial"),
            "r2": labelled("coding:implement", "routine"),
            "r3": labelled("coding:implement", "substantial"),
            # A tie: the seed declares routine before substantial.
            "r4": labelled("coding:plan", "substantial"),
            "r5": labelled("coding:plan", "routine"),
        },
        model,
    )
    assert [c.labels["complexity"] for c in got] == ["substantial", "routine"]


def test_the_turn_where_the_online_labels_reach_the_tasks_type_is_recorded_and_none_when_they_never_do():
    """Drift the online classifier catches up on is accepted, and flagged on
    the task: from 0, the first of its turns labelled with its type."""
    model = Cutter([(0, "coding:implement"), (2, "coding:debug")])
    got = cut(
        FOUR,
        {
            "r1": labelled("coding:review"),
            "r2": labelled("coding:implement"),
            "r3": labelled("coding:explore"),
            "r4": labelled("coding:implement"),
        },
        model,
        signals={**SIGNALS, "task_type": [*SIGNALS["task_type"], "coding:review"]},
    )
    assert [c.type_reached_at for c in got] == [1, None]


def test_a_thread_of_one_turn_keeps_its_online_labels_without_an_ask():
    model = Cutter()
    s = session(
        says("fix the writer", "r1"),
        says("Find where the writer drops records.", "a1", "ag_1"),
        says("what's this?", "a2", "ag_2"),
    )
    got = cut(s, {"r1": labelled("coding:debug", "routine"), "a1": labelled("coding:explore"), "a2": None}, model)
    assert spans(got) == [("main", "r1", "r1", 1, "coding:debug"), ("ag_1", "a1", "a1", 1, "coding:explore")], (
        "a lone unlabelled turn has nothing to type it by"
    )
    assert got[0].labels == {TASK_TYPE: "coding:debug", "complexity": "routine"}
    assert [c.type_reached_at for c in got] == [0, 0]
    assert model.asked == []


def test_an_unlabelled_thread_is_cut_and_typed_by_the_model():
    model = Cutter([(0, "coding:plan")])
    got = cut(session(says("hello", "r1"), says("plan the migration", "r2")), {"r1": None, "r2": None}, model)
    assert spans(got) == [("main", "r1", "r2", 2, "coding:plan")]
    assert got[0].labels == {TASK_TYPE: "coding:plan"}
    assert got[0].type_reached_at is None


def test_the_model_reads_the_thread_with_the_questions_definitions_and_types_by_its_values():
    model = Cutter([(0, "coding:implement")])
    s = session(
        says("add the endpoint", "r1"),
        did("Reading the router first.", ("Read", {"file_path": "/r/src/api.ts"}), ("Bash", {"command": "pytest -q"})),
        did("Added it; tests pass."),
        says("and its test", "r2"),
    )
    cut(s, {"r1": labelled("coding:implement"), "r2": None}, model)
    ask = model.asked[0]
    definitions, thread = ask["context"]
    assert "## task_type: the user's goal" in definitions
    assert "- coding:debug: about coding:debug" in definitions
    assert "[Turn 0] Developer:\nadd the endpoint" in thread and "[Turn 1] Developer:\nand its test" in thread
    assert "Agent: 2 tool calls" in thread and "  - Bash(pytest -q)" in thread
    assert "Agent's last words: Added it; tests pass." in thread
    item = ask["tool"]["input_schema"]["properties"]["tasks"]["items"]
    assert item["properties"]["labels"]["properties"] == {TASK_TYPE: {"type": "string", "enum": SIGNALS["task_type"]}}
    assert "**primary** deliverable" in ask["prompt"] and ask["effort"] == "medium"
    assert "benchmark replays" in ask["system"]


def test_an_answer_is_read_in_order_from_turn_0():
    """Turns out of order, twice, out of range, or a first task after turn 0."""
    model = Cutter([(3, "coding:debug"), (1, "coding:implement"), (1, "coding:plan"), (9, "coding:debug")])
    got = cut(FOUR, {r: None for r in ("r1", "r2", "r3", "r4")}, model)
    assert spans(got) == [("main", "r1", "r3", 3, "coding:implement"), ("main", "r4", "r4", 1, "coding:debug")]


@pytest.mark.parametrize("answer", [[], [(0, "coding:nonsense")]])
def test_an_answer_with_no_task_or_an_undeclared_type_is_an_error(answer):
    with pytest.raises(ValueError):
        cut(FOUR, {r: None for r in ("r1", "r2", "r3", "r4")}, Cutter(answer))


def test_a_cut_made_before_for_the_same_turns_is_kept_and_one_the_thread_outgrew_is_made_again():
    """Asking again would cost a call and could move the cuts under tasks in flight."""
    kept = {"main": [Kept("r1", "r2", 2, "coding:implement"), Kept("r3", "r4", 2, "coding:debug")]}
    openings = {r: labelled("coding:implement") for r in ("r1", "r2", "r3", "r4")}
    model = Cutter()
    got = cut(FOUR, openings, model, kept)
    assert spans(got) == [("main", "r1", "r2", 2, "coding:implement"), ("main", "r3", "r4", 2, "coding:debug")]
    assert model.asked == []
    assert [c.type_reached_at for c in got] == [0, None], "worked out from the labels as they are now"

    grown = session(*FOUR["events"], says("and the docs", "r5"))
    model = Cutter([(0, "coding:implement")])
    got = cut(grown, {**openings, "r5": None}, model, kept)
    assert spans(got) == [("main", "r1", "r5", 5, "coding:implement")] and len(model.asked) == 1


def test_a_thread_too_long_for_one_ask_is_asked_in_windows(monkeypatch):
    monkeypatch.setattr(seg, "MAX_RENDER", 300)
    s = session(*(says(c * 100, f"r{n}") for n, c in enumerate("abcd", 1)))
    model = Cutter([(0, "coding:implement")], [(0, "coding:debug"), (1, "coding:plan")])
    got = cut(s, {f"r{n}": None for n in range(1, 5)}, model)
    assert len(model.asked) == 2 and "[Turn 0] Developer:\nccc" in model.asked[1]["context"][1], "numbered afresh"
    assert spans(got) == [
        ("main", "r1", "r2", 2, "coding:implement"),
        ("main", "r3", "r3", 1, "coding:debug"),  # a window's first turn starts a task
        ("main", "r4", "r4", 1, "coding:plan"),
    ]


def test_a_message_of_tool_results_is_not_a_turn():
    """A message of tool results was placed from a continuation, which opens
    no turn: it is part of the task it falls in, not a turn of it."""
    results = says("", "c1", blocks=[{"type": "tool_result", "toolUseId": "tu_1", "isError": False, "content": "ok"}])
    s = session(says("add the endpoint", "r1"), results, says("now its test", "r2"))
    model = Cutter([(0, "coding:implement")])
    got = cut(s, {"r1": labelled("coding:implement"), "r2": labelled("coding:implement")}, model)
    assert spans(got) == [("main", "r1", "r2", 2, "coding:implement")]


def test_not_enough_data_counts_toward_no_majority_and_types_no_lone_turn():
    model = Cutter([(0, "coding:plan")])
    s = session(says("plan the migration", "r1"), says("review PR 85", "r2"), says("ok, apply it", "r3"))
    got = cut(
        s,
        {
            "r1": labelled("coding:plan", "not-enough-data"),
            "r2": labelled("not-enough-data", "not-enough-data"),
            "r3": labelled("coding:plan", "substantial"),
        },
        model,
    )
    assert got[0].labels["complexity"] == "substantial"
    assert cut(session(says("see the doc", "r1")), {"r1": labelled("not-enough-data")}) == []


def test_what_a_rewind_left_is_not_segmented():
    s = session(
        says("add the endpoint", "r1"),
        says("explain the cache instead", "r2", abandoned=True),
        says("and its test", "r3"),
    )
    model = Cutter([(0, "coding:implement")])
    got = cut(s, {"r1": labelled("coding:implement"), "r2": labelled("coding:explore"), "r3": None}, model)
    assert spans(got) == [("main", "r1", "r3", 2, "coding:implement")]


def test_a_request_that_placed_two_messages_opened_one_turn_at_the_first():
    s = session(says("add the endpoint", "r1"), says("and mind the cache", "r1"), says("now its test", "r2"))
    model = Cutter([(0, "coding:implement")])
    got = cut(s, {"r1": labelled("coding:implement"), "r2": labelled("coding:implement")}, model)
    assert spans(got) == [("main", "r1", "r2", 2, "coding:implement")]


def test_a_tie_among_values_no_signal_declares_goes_to_the_one_seen_first():
    """A header signal's values (`repo`) are whatever the requests said."""
    model = Cutter([(0, "coding:debug")])
    got = cut(
        session(says("a", "r1"), says("b", "r2")),
        {"r1": {TASK_TYPE: "coding:debug", "repo": "acme/web"}, "r2": {TASK_TYPE: "coding:debug", "repo": "acme/api"}},
        model,
        signals={**SIGNALS, "repo": []},
    )
    assert got[0].labels == {TASK_TYPE: "coding:debug", "repo": "acme/web"}


def test_a_tasks_first_prompt_leaves_out_reminders_and_machinery():
    """What the developer asked, without what the agent wrapped it in."""
    s = session(
        says(
            "",
            "r1",
            blocks=[
                {"type": "text", "text": "<system-reminder>CLAUDE.md says…</system-reminder>"},
                {"type": "text", "text": "[Request interrupted by user]"},
                {"type": "text", "text": "fix   the\nflaky test"},
            ],
        )
    )
    got = cut(s, {"r1": labelled("coding:debug")})
    assert got[0].first_prompt == "fix the flaky test"


def test_a_first_prompt_that_quotes_machinery_is_still_the_developers():
    """Only a block that opens with the harness's text is the harness's."""
    asked = 'why does `<command-name>` or "The user doesn\'t want to proceed with this tool use" hide my prompt?'
    got = cut(session(says(asked, "r1")), {"r1": labelled("coding:debug")})
    assert got[0].first_prompt == asked


def test_a_tool_search_result_is_not_a_mid_turn_note_but_a_message_sent_mid_turn_is():
    """Claude Code writes "Tool loaded." beside a ToolSearch result, and wraps what the developer types while the
    agent works beside a tool result too: only the second is the developer's."""
    loaded = says("Tool loaded.", "c1")
    loaded["blocks"].insert(0, {"type": "tool_result", "toolUseId": "s", "content": [{"type": "tool_reference"}]})
    typed = (
        "The user sent a new message while you were working:\nbranch off from main please\n\nThis is how Claude Code "
        "surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, "
        "rather than as a separate conversation turn. Address the message above as you continue this turn."
    )
    mid = says(typed, "c2")
    mid["blocks"].insert(0, {"type": "tool_result", "toolUseId": "b", "content": "ok"})
    model = Cutter([(0, "coding:implement")])
    s = session(says("add the endpoint", "r1"), did(("ToolSearch", {})), loaded, mid, says("and its test", "r2"))
    cut(s, {"r1": labelled("coding:implement"), "r2": None}, model)
    _, thread = model.asked[0]["context"]
    assert "Tool loaded." not in thread
    assert "(developer, mid-turn) branch off from main please" in thread
    assert "while you were working" not in thread, "Claude Code's wrapper is not the developer's"


def test_codex_machinery_is_not_a_prompt_but_a_goal_the_developer_set_is():
    goal = '<codex_internal_context source="user_goal">User set the goal: "ship it"</codex_internal_context>'
    s = session(
        says(
            "",
            "r1",
            blocks=[
                {"type": "text", "text": "<environment_context>cwd</environment_context>"},
                {"type": "text", "text": '<codex_internal_context source="goal">go on</codex_internal_context>'},
                {"type": "text", "text": goal},
            ],
        )
    )
    got = cut(s, {"r1": labelled("coding:implement")})
    assert got[0].first_prompt == goal


def test_a_first_prompt_is_kept_to_500_characters():
    got = cut(session(says("x" * 600, "r1")), {"r1": labelled("coding:implement")})
    assert got[0].first_prompt == "x" * 500
