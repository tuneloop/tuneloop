"""The simulated user (docs/task-replay.md §5.4): what the developer says next,
from their own later messages, after each time the candidate stops. Enterprise's
`simulator.py`, ported: the original session is rendered from our session
document, cut by request id, and the re-run from the candidate's own session,
rebuilt from capture, so every harness's reads the same way."""

from tuneloop_mining.llm import Answer, Usage
from tuneloop_mining.replay import simulator


class FakeModel:
    def __init__(self, data):
        self.data, self.seen = data, []

    def structured(self, system, context, prompt, tool, **kw):
        self.seen.append({"system": system, "context": context, "prompt": prompt, "tool": tool, **kw})
        return Answer(dict(self.data), Usage())


def user(text, rid=None, **kw):
    return {
        "kind": "user",
        "text": text,
        "blocks": [{"type": "text", "text": text}],
        "isSidechain": False,
        **({"requestId": rid} if rid else {}),
        **kw,
    }


def agent(*blocks, **kw):
    return {"kind": "assistant", "blocks": list(blocks), "isSidechain": False, **kw}


def results(*blocks):
    return {"kind": "user", "text": "", "blocks": list(blocks), "isSidechain": False}


SESSION = {
    "events": [
        user("set up the project", "r1"),
        agent({"type": "text", "text": "Done."}),
        user("add a parser <system-reminder>noise</system-reminder>", "r2"),
        agent(
            {"type": "thinking", "thinking": "hm"},
            {"type": "text", "text": "Two ways: 1) regex 2) a grammar."},
            {
                "type": "tool_use",
                "id": "q1",
                "name": "AskUserQuestion",
                "input": {"questions": [{"question": "Which?"}]},
            },
        ),
        results({"type": "tool_result", "toolUseId": "q1", "content": "User answered: the grammar"}),
        agent({"type": "tool_use", "id": "b1", "name": "Bash", "input": {"command": "pytest"}}),
        results({"type": "tool_result", "toolUseId": "b1", "content": "x" * 5000}),
        {
            "kind": "assistant",
            "isSidechain": True,
            "agentId": "a1",
            "blocks": [{"type": "text", "text": "subagent step"}],
        },
        {"kind": "system", "subtype": "compact_boundary", "isSidechain": False},
        user("use option 2", "r3"),
        agent({"type": "text", "text": "Grammar it is."}),
        user("thanks, commit it", "r4"),
    ],
    "toolCalls": [
        {"id": "q1", "name": "AskUserQuestion", "input": {}, "result": {"raw": "User answered: the grammar"}},
        {"id": "b1", "name": "Bash", "input": {"command": "pytest"}, "result": {"raw": "x" * 5000}},
    ],
}


def test_the_original_is_what_the_user_had_seen_cut_by_request():
    before = simulator.render_original(SESSION, None, "r2")
    assert before == "USER: set up the project\n\nAGENT: Done."
    upto = simulator.render_original(SESSION, "r2", "r3")
    assert upto.startswith("USER: add a parser")
    assert "noise" not in upto and "hm" not in upto, "reminders and thinking are left out"
    assert "AGENT CALLED AskUserQuestion" in upto and "RESULT: User answered: the grammar" in upto
    assert "characters cut" in upto, "a long tool result is cut"
    assert "subagent step" not in upto, "the user never saw a subagent's own steps"
    assert upto.endswith("[the conversation was compacted here]")
    assert "use option 2" not in upto, "never the message being decided on, or what came after"
    whole = simulator.render_original(SESSION, "r2", None)
    assert whole.endswith("USER: thanks, commit it")


def test_the_task_turns_go_as_increments_that_stay_the_same_text_message_after_message():
    parts = simulator.task_parts(SESSION, "r2", ["r3", "r4"])
    assert len(parts) == 3, "what came before each message, then what came after the last"
    assert parts[1] == "USER: use option 2\n\nAGENT: Grammar it is." and parts[2] == "USER: thanks, commit it"
    for k, stop in enumerate(["r3", "r4", None]):
        assert "\n\n".join(parts[: k + 1]) == simulator.render_original(SESSION, "r2", stop)


MID_TURN = (
    "The user sent a new message while you were working:\nand the dates too\n\nThis is how Claude Code surfaces …"
)


def test_a_message_typed_mid_turn_renders_the_call_before_it_the_same_in_every_cut():
    """a6f94d73 (the second study, S8): a message the developer types while the agent works reaches Claude Code in
    the user event that carries the next tool result. A cut just before that message left the result out, and the
    call showed the harness's record of it; a later cut showed the result the agent read. The renderings no
    longer extended each other, and the cell sent the whole session as one block that changed every decision."""
    session = {
        "events": [
            user("read the notes", "r1"),
            agent({"type": "tool_use", "id": "m1", "name": "Read", "input": {"file_path": "notes.md"}}),
            {
                **user(MID_TURN, "r2"),
                "blocks": [
                    {"type": "tool_result", "toolUseId": "m1", "content": "1\t---\n2\tname: notes"},
                    {"type": "text", "text": MID_TURN},
                ],
            },
            agent({"type": "text", "text": "The dates are fine."}),
            user("thanks", "r3"),
            agent({"type": "text", "text": "Anytime."}),
        ],
        "toolCalls": [
            {
                "id": "m1",
                "name": "Read",
                "input": {"file_path": "notes.md"},
                "result": {"raw": "<system-reminder>This memory is 5 days old.</system-reminder>"},
            }
        ],
    }
    cuts = [simulator.render_original(session, "r1", stop) for stop in ("r2", "r3", None)]
    assert "RESULT: 1\t---\n2\tname: notes" in cuts[0], "the result the agent read, though its event is cut off"
    assert cuts[1].startswith(cuts[0]) and cuts[2].startswith(cuts[1])
    parts = simulator.task_parts(session, "r1", ["r2", "r3"])
    assert ["\n\n".join(parts[: k + 1]) for k in range(3)] == cuts


def test_a_message_the_main_thread_does_not_hold_adds_nothing_and_shows_nothing_early():
    """A cut by a request the session's main thread lacks once ran to the session's end: the original agent's
    answer to the very message being decided on, and every message after it."""
    parts = simulator.task_parts(SESSION, "r2", ["r3", "gone", "r4"])
    assert parts[1] == "", "cut where the message before it was"
    assert parts[2] == "USER: use option 2\n\nAGENT: Grammar it is." and parts[3] == "USER: thanks, commit it"


def test_what_changes_least_comes_first_and_the_session_lives_an_hour():
    m = FakeModel({"action": "end", "message": "", "why": "-"})
    simulator.next_step(m, "BEFORE", ["UP TO 1", "TO 2"], None, 0, ["RUN 1", "RUN 2"])
    seen = m.seen[0]
    assert [c.split(":")[-1].strip() for c in seen["context"]] == ["BEFORE", "UP TO 1", "TO 2", "RUN 1", "RUN 2"]
    assert seen["marks"] == [0, 2, 4]
    # the re-run too: a session's agent run often outlasts 5 minutes, and then each decision wrote all of it again
    assert seen["hour"] == frozenset({0, 2, 4})
    assert "RUN" not in seen["prompt"]
    assert seen["tool"]["name"] == "next_step"


def test_the_message_being_decided_on_carries_its_answers_and_how_many_remain():
    m = FakeModel({"action": "send", "message": "use option 2", "why": "fits"})
    got = simulator.next_step(
        m, "", ["P"], {"user": "use option 2", "answers": [{"question": "Which?", "answer": "2"}]}, 1, []
    )
    assert got["action"] == "send"
    assert "use option 2" in m.seen[0]["prompt"] and "Which? -> '2'" in m.seen[0]["prompt"]
    assert "1 more of the user's messages remain" in m.seen[0]["prompt"]


def test_the_rerun_is_one_text_per_agent_run_from_the_candidates_own_session():
    sent = ["[Current time: Mon]\n\nadd a parser", "use the grammar"]
    candidate = {
        "events": [
            user("This continues an earlier session…\n<transcript>…</transcript>\n\n" + sent[0]),
            agent(
                {"type": "text", "text": "On it."},
                {"type": "tool_use", "id": "c1", "name": "shell", "input": {"command": ["pytest"]}},
            ),
            results({"type": "tool_result", "toolUseId": "c1", "content": "1 passed", "isError": False}),
            user(sent[1]),
            agent({"type": "text", "text": "Done."}),
        ],
        "toolCalls": [{"id": "c1", "name": "shell", "input": {"command": ["pytest"]}, "result": {"raw": "1 passed"}}],
    }
    runs = simulator.render_runs(candidate, sent)
    assert len(runs) == 2
    assert runs[0].startswith(f"USER: {sent[0]}"), "the message as sent, not the history it carried"
    assert "<transcript>" not in runs[0]
    assert "CANDIDATE: On it." in runs[0] and "CANDIDATE CALLED shell" in runs[0] and "RESULT: 1 passed" in runs[0]
    assert runs[1] == f"USER: {sent[1]}\n\nCANDIDATE: Done."


def test_a_cheap_look_says_whether_the_candidate_is_waiting_on_its_user():
    m = FakeModel({"waiting": True, "why": "it asked"})
    assert simulator.waiting_on_user(m, "Which file should I change?") is True
    assert m.seen[0]["effort"] == "low"
