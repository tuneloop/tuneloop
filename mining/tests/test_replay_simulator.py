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


def test_each_decision_sends_the_blocks_the_one_before_sent_and_appends_what_is_new():
    """AL-220: ordered by session, the original first, each new part of the original pushed the whole re-run to a
    new place, and every decision that moved on to the next message wrote all of the re-run to the cache again."""
    shown = simulator.Shown()
    parts, runs = ["P0", "P1", "", "P3"], ["R0", "R1", "R2"]
    first = shown.blocks(parts[:1], runs[:1])  # about message 2, after the first agent run
    answered = shown.blocks(parts[:1], runs[:2])  # an answer: the same message, after another run
    sent = shown.blocks(parts[:2], runs[:3])  # the message sent: the next one, after its run
    skipped = shown.blocks(parts[:4], runs[:3])  # two skipped: no run between, and a part with nothing in it
    for before, after in [(first, answered), (answered, sent), (sent, skipped)]:
        assert after[: len(before)] == before
    assert [(b.split(",")[0], b.split("\n\n", 1)[1]) for b in skipped] == [
        ("ORIGINAL SESSION", "P0"),
        ("RE-RUN", "R0"),
        ("RE-RUN", "R1"),
        ("ORIGINAL SESSION", "P1"),
        ("RE-RUN", "R2"),
        ("ORIGINAL SESSION", "P3"),
    ]
    assert skipped[3].startswith("ORIGINAL SESSION, the user's message 2 and what the original agent did after it")
    assert skipped[4].startswith("RE-RUN, agent run 3: the message sent to the candidate and what it did")


def test_each_decision_shows_in_every_later_one_beside_what_it_decided_on():
    """AL-261 (take 3, c90e82e7): the simulated user skipped the user's approval of a fix the candidate never raised,
    then a PR review because no PR existed. Seeing neither decision, it read both as messages the user had sent,
    rewrote "fix all 7" into the approved fix, and sent "more comments from review round 2" as it was. Each decision
    now shows in every later one: one on a message right after that message's part of the original, an answer right
    before the agent run it started."""
    shown = simulator.Shown()
    parts, runs = ["P0", "P1", "P2", "P3"], ["R0", "R1", "R2"]
    first = shown.blocks(parts[:1], runs[:1])  # about message 2, after the first agent run
    shown.decided({"action": "skip", "why": "never raised"}, 0)
    skipped = shown.blocks(parts[:2], runs[:1])  # about message 3
    shown.decided({"action": "answer", "message": "use your judgment", "why": "not settled"}, 1)
    answered = shown.blocks(parts[:2], runs[:2])  # message 3 still, after the answer's run
    shown.decided({"action": "rewrite", "message": "fix the 2", "why": "the candidate found 2"}, 1)
    rewritten = shown.blocks(parts[:3], runs[:3])  # about message 4, after the rewrite's run
    for before, after in [(first, skipped), (skipped, answered), (answered, rewritten)]:
        assert after[: len(before)] == before
    assert rewritten == [
        "ORIGINAL SESSION, the user's message 1 and what the original agent did after it:\n\nP0",
        "RE-RUN, agent run 1: the message sent to the candidate and what it did:\n\nR0",
        "ORIGINAL SESSION, the user's message 2 and what the original agent did after it:\n\nP1",
        "YOUR DECISION on the user's message 2: skip, so it never reached the candidate. Why: never raised",
        "YOUR DECISION on the candidate's question: answer. Why: not settled",
        "RE-RUN, agent run 2: the message sent to the candidate and what it did:\n\nR1",
        "ORIGINAL SESSION, the user's message 3 and what the original agent did after it:\n\nP2",
        "YOUR DECISION on the user's message 3: rewrite. Why: the candidate found 2",
        "RE-RUN, agent run 3: the message sent to the candidate and what it did:\n\nR2",
    ]


def test_in_brief_a_tool_call_shows_by_its_name_and_the_start_of_its_input_without_its_result():
    """What the user decides on is mostly what the agent said: the brief form a long session's older blocks take
    keeps the messages, the agent's text and the user's own answers, and each other call by name."""
    full, brief = (simulator.task_parts(SESSION, "r2", ["r3"], brief=b)[0] for b in (False, True))
    assert 'AGENT CALLED Bash: {"command": "pytest"}' in brief and "xxxx" not in brief, "its result left out"
    assert "xxxx" in full
    assert "RESULT: User answered: the grammar" in brief, "the user's own answer stays"
    assert "AGENT: Two ways: 1) regex 2) a grammar." in brief


def _sizes(blocks):
    return sum(len(b) for b in blocks)


def test_past_its_budget_the_oldest_blocks_go_brief_and_then_stay_brief():
    """A session longer than the simulated user's window once ended the run: the gateway refused the decision.
    Past its budget, the oldest blocks go brief until the whole takes half of it, so many decisions append before
    the next squeeze, each rewriting the cache from where it starts."""
    shown = simulator.Shown()
    parts, runs = [f"P{i} " + "p" * 2000 for i in range(4)], [f"R{i} " + "r" * 2000 for i in range(4)]
    brief_parts, brief_runs = [f"P{i} short" for i in range(4)], [f"R{i} short" for i in range(4)]

    def decide(n):
        return shown.blocks(parts[:n], runs[:n], brief_parts=brief_parts[:n], brief_runs=brief_runs[:n], budget=10_000)

    first = decide(1)
    assert "short" not in "".join(first), "within its budget: every block whole"
    squeezed = decide(4)
    assert _sizes(squeezed) <= 5_000, "squeezed to half its budget"
    assert squeezed[0].startswith(
        "ORIGINAL SESSION, the user's message 1 and what the original agent did after it, in brief:"
    )
    assert squeezed[0].endswith("P0 short") and squeezed[-1].endswith("r" * 2000), (
        "the oldest go brief, the newest stay"
    )
    assert squeezed[0] != first[0]
    again = decide(4)
    assert again == squeezed, "once brief, a block stays brief: the next decision reads it from the cache"


def test_past_its_budget_even_in_brief_the_oldest_blocks_are_left_out():
    shown = simulator.Shown()
    parts, runs = ["P" * 300] * 3, ["R" * 300] * 3
    got = shown.blocks(parts, runs, brief_parts=["p" * 200] * 3, brief_runs=["r" * 200] * 3, budget=1200)
    assert got[0].startswith("THE FIRST ") and "LEFT OUT" in got[0]
    assert _sizes(got) <= 600 and (shown.brief, shown.left_out) == (6, int(got[0].split()[2]))


def test_the_session_before_the_task_and_every_block_live_an_hour():
    m = FakeModel({"action": "end", "message": "", "why": "-"})
    simulator.next_step(m, "BEFORE", ["B1", "B2", "B3"], None, 0)
    seen = m.seen[0]
    assert seen["context"] == ["THE ORIGINAL SESSION BEFORE THE TASK:\n\nBEFORE", "B1", "B2", "B3"]
    # the first block too: a session's other runs read it; the last ends the entry the next decision reads
    assert seen["marks"] == [0, 1, 3] and seen["hour"] == frozenset({0, 1, 3})
    assert all(head in seen["system"] for head in ("ORIGINAL SESSION", "RE-RUN", "YOUR DECISION")), (
        "it is told how the blocks are marked"
    )
    assert seen["tool"]["name"] == "next_step"


def test_each_decision_resends_the_earlier_messages_as_they_went_and_adds_one_of_its_own():
    """AL-265: sent as one message that ended in an ask changing every decision, no decision read from OpenAI's
    cache what the one before it wrote (GPT-5.6 and later read an entry back only at a message end). Each earlier
    ask stays where it was; a squeeze, which rewrites the oldest blocks, starts the messages again as one."""
    m, asked = FakeModel({"action": "send", "message": "", "why": "-"}), simulator.Asked()
    before = simulator.before_block("BEFORE")
    simulator.next_step(m, "BEFORE", ["B1", "B2"], {"user": "one", "answers": []}, 3, asked)
    simulator.next_step(m, "BEFORE", ["B1", "B2", "B3", "D1"], {"user": "two", "answers": []}, 2, asked)
    simulator.next_step(m, "BEFORE", ["B1", "B2", "B3", "D1"], None, 0, asked)  # nothing new: the ask alone
    squeezed = ["LEFT OUT 1", "B2", "B3", "D1", "B4"]
    simulator.next_step(m, "BEFORE", squeezed, {"user": "three", "answers": []}, 1, asked)
    simulator.next_step(m, "BEFORE", [*squeezed, "B5"], {"user": "four", "answers": []}, 0, asked)
    one, two, three, four, five = m.seen
    assert (one["context"], one["starts"]) == ([before, "B1", "B2"], [])
    assert (two["context"], two["starts"]) == ([before, "B1", "B2", one["prompt"], "B3", "D1"], [4])
    assert (three["context"], three["starts"]) == ([*two["context"], two["prompt"]], [4, 7])
    assert (four["context"], four["starts"]) == ([before, *squeezed], [])
    assert (five["context"], five["starts"]) == ([before, *squeezed, four["prompt"], "B5"], [7])
    # the session before the task, the first block, and the end of the newest message's context
    assert [s["marks"] for s in m.seen] == [[0, 1, 2], [0, 1, 5], [0, 1, 6], [0, 1, 5], [0, 1, 7]]


def test_the_message_being_decided_on_carries_its_answers_and_how_many_remain():
    m = FakeModel({"action": "send", "message": "use option 2", "why": "fits"})
    got = simulator.next_step(
        m, "", ["P"], {"user": "use option 2", "answers": [{"question": "Which?", "answer": "2"}]}, 1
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


def test_a_rebuild_holds_the_runs_once_the_last_ends_in_the_reply_the_harness_printed():
    """Capture writes behind the calls (AL-263): a session rebuilt as a run ends can hold every message sent and
    not yet the run's last call, so the reply the harness printed says whether the rebuild has caught up."""
    looking = agent(
        {"type": "text", "text": "Looking."},
        {"type": "tool_use", "id": "c1", "name": "shell", "input": {"command": ["ls"]}},
    )
    behind = {"events": [user("add a parser"), agent({"type": "text", "text": "Two ways."}), user("use 2"), looking]}
    caught_up = {"events": [*behind["events"], agent({"type": "text", "text": "Done:\nthe parser  is in."})]}
    assert simulator.holds_runs(caught_up, 2, "Done: the parser is in."), "spacing aside"
    assert simulator.holds_runs(caught_up, 2, "Done: the parser is in."[:9]), "a reply kept clipped"
    assert not simulator.holds_runs(behind, 2, "Done: the parser is in."), "the run's last call not yet in"
    assert not simulator.holds_runs({"events": behind["events"][:2]}, 2, "Two ways."), "nor its message"
    assert simulator.holds_runs(behind, 2, ""), "a run that printed no reply (cut off) is held by its message"


def test_a_cheap_look_says_whether_the_candidate_is_waiting_on_its_user():
    m = FakeModel({"waiting": True, "why": "it asked"})
    assert simulator.waiting_on_user(m, "Which file should I change?") is True
    assert m.seen[0]["effort"] == "low"


def test_the_images_a_message_carried_are_named_though_the_simulated_user_cannot_see_them():
    """It sends the developer's words and the run attaches the images; an image-only message is still one to
    send, not an empty one to skip."""
    png = {"type": "image", "mediaType": "image/png", "sha256": "a" * 64}
    session = {
        "events": [
            {**user("what's this error? [Image #1]", "r1"), "blocks": [{"type": "text", "text": "what's this error? [Image #1]"}, png]},
            agent({"type": "text", "text": "A typo."}),
            {"kind": "user", "text": "", "requestId": "r2", "blocks": [png, png], "isSidechain": False},
        ],
        "toolCalls": [],
    }  # fmt: skip
    assert simulator.render_original(session, None, None) == (
        "USER: what's this error? [Image #1]\n[1 image attached]\n\nAGENT: A typo.\n\nUSER: [2 images attached]"
    )
    m = FakeModel({"action": "send", "message": "", "why": "fits"})
    one = {"type": "image", "media_type": "image/png", "blob": "a" * 64}
    simulator.next_step(m, "", ["P"], {"user": "", "answers": [], "attachments": [one]}, 0)
    assert "<<<\n\n>>>\n(with it, the user sent 1 image, which goes with the message" in m.seen[0]["prompt"]
    simulator.next_step(m, "", ["P"], {"user": "fix it", "answers": []}, 0)
    assert "the user sent" not in m.seen[1]["prompt"]
