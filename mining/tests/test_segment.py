"""The segmenter: a rebuilt session and its turns' labels into candidate tasks."""

from tuneloop_mining.segment import TASK_TYPE, segment

# The seed's order, which a tie goes by: routine before substantial.
SIGNALS = {
    "task_type": ["coding:implement", "coding:plan", "coding:debug", "coding:explore", "coding:testing", "other"],
    "complexity": ["trivial", "routine", "substantial", "major"],
}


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


def session(*events):
    return {"sessionId": "s1", "source": "claude-code", "events": list(events)}


def labelled(task_type, complexity=""):
    """The labels of an opening request: a task type, and a complexity unless it is empty."""
    labels = {TASK_TYPE: task_type}
    if complexity:
        labels["complexity"] = complexity
    return labels


def spans(candidates):
    return [(c.agent_id, c.first_request_id, c.last_request_id, c.turns, c.task_type) for c in candidates]


def test_a_task_is_a_run_of_turns_of_one_type():
    s = session(
        says("add the endpoint", "r1"),
        says("and its test", "r2"),
        says("how does auth work here?", "r3"),
        says("now the client", "r4"),
    )
    got = segment(
        s,
        {
            "r1": labelled("coding:implement"),
            "r2": labelled("coding:implement"),
            "r3": labelled("coding:explore"),
            "r4": labelled("coding:implement"),
        },
        SIGNALS,
    )
    assert spans(got) == [
        ("main", "r1", "r2", 2, "coding:implement"),
        ("main", "r3", "r3", 1, "coding:explore"),
        ("main", "r4", "r4", 1, "coding:implement"),
    ]
    assert got[0].first_prompt == "add the endpoint"


def test_a_message_of_tool_results_is_not_a_turn():
    """A message of tool results was placed from a continuation, which opens
    no turn: it is part of the task it falls in, not a turn of it."""
    results = says("", "c1", blocks=[{"type": "tool_result", "toolUseId": "tu_1", "isError": False, "content": "ok"}])
    s = session(says("add the endpoint", "r1"), results, says("now its test", "r2"))
    got = segment(s, {"r1": labelled("coding:implement"), "r2": labelled("coding:implement")}, SIGNALS)
    assert spans(got) == [("main", "r1", "r2", 2, "coding:implement")]


def test_an_unlabelled_turn_continues_its_task_and_those_before_any_label_open_the_first():
    s = session(says("hello", "r0"), says("plan the migration", "r1"), says("ok", "r2"), says("it fails on 024", "r3"))
    got = segment(s, {"r0": None, "r1": labelled("coding:plan"), "r2": None, "r3": labelled("coding:debug")}, SIGNALS)
    assert spans(got) == [("main", "r0", "r2", 3, "coding:plan"), ("main", "r3", "r3", 1, "coding:debug")]


def test_not_enough_data_is_not_labelled_yet_never_a_type_of_its_own():
    """A pointer ask still short of data after its re-runs: it continues the
    task it falls in, as an unlabelled turn does, and counts toward no
    majority. A type of its own would cut a false task at every pointer."""
    s = session(says("plan the migration", "r1"), says("review PR 85", "r2"), says("ok, apply it", "r3"))
    got = segment(
        s,
        {
            "r1": labelled("coding:plan", "not-enough-data"),
            "r2": labelled("not-enough-data", "not-enough-data"),
            "r3": labelled("coding:plan", "substantial"),
        },
        SIGNALS,
    )
    assert spans(got) == [("main", "r1", "r3", 3, "coding:plan")]
    assert got[0].labels["complexity"] == "substantial"


def test_what_a_rewind_left_is_not_segmented():
    s = session(
        says("add the endpoint", "r1"),
        says("explain the cache instead", "r2", abandoned=True),
        says("and its test", "r3"),
    )
    got = segment(
        s,
        {"r1": labelled("coding:implement"), "r2": labelled("coding:explore"), "r3": labelled("coding:implement")},
        SIGNALS,
    )
    assert spans(got) == [("main", "r1", "r3", 2, "coding:implement")]


def test_a_subagents_run_is_a_task_of_its_own():
    s = session(
        says("fix the writer", "r1"),
        says("Find where the writer drops records.", "a1", "ag_1"),
        says("now the docs", "r2"),
    )
    got = segment(
        s, {"r1": labelled("coding:debug"), "a1": labelled("coding:explore"), "r2": labelled("coding:debug")}, SIGNALS
    )
    assert spans(got) == [("main", "r1", "r2", 2, "coding:debug"), ("ag_1", "a1", "a1", 1, "coding:explore")]


def test_a_request_that_placed_two_messages_opened_one_turn_at_the_first():
    s = session(says("add the endpoint", "r1"), says("and mind the cache", "r1"), says("now its test", "r2"))
    got = segment(s, {"r1": labelled("coding:implement"), "r2": labelled("coding:implement")}, SIGNALS)
    assert spans(got) == [("main", "r1", "r2", 2, "coding:implement")]


def test_a_tasks_other_signals_are_its_turns_majority_and_a_tie_takes_the_first_declared():
    s = session(*(says(t, f"r{n}") for n, t in enumerate("abcde", 1)))
    got = segment(
        s,
        {
            "r1": labelled("coding:implement", "substantial"),
            "r2": labelled("coding:implement", "routine"),
            "r3": labelled("coding:implement", "substantial"),
            # A tie: the seed declares routine before substantial.
            "r4": labelled("coding:plan", "substantial"),
            "r5": labelled("coding:plan", "routine"),
        },
        SIGNALS,
    )
    assert [c.labels["complexity"] for c in got] == ["substantial", "routine"]
    assert got[0].labels[TASK_TYPE] == "coding:implement"


def test_a_tie_among_values_no_signal_declares_goes_to_the_one_seen_first():
    """A header signal's values (`repo`) are whatever the requests said."""
    s = session(says("a", "r1"), says("b", "r2"))
    got = segment(
        s,
        {"r1": {TASK_TYPE: "coding:debug", "repo": "acme/web"}, "r2": {TASK_TYPE: "coding:debug", "repo": "acme/api"}},
        {**SIGNALS, "repo": []},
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
    got = segment(s, {"r1": labelled("coding:debug")}, SIGNALS)
    assert got[0].first_prompt == "fix the flaky test"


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
    got = segment(s, {"r1": labelled("coding:implement")}, SIGNALS)
    assert got[0].first_prompt == goal


def test_a_first_prompt_is_kept_to_500_characters():
    s = session(says("x" * 600, "r1"))
    got = segment(s, {"r1": labelled("coding:implement")}, SIGNALS)
    assert got[0].first_prompt == "x" * 500
