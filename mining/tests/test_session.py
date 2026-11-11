import pytest

from tuneloop_mining.session import Document, SpanError, result_text, unix


def ts(second: int) -> str:
    return f"2026-10-29T10:00:{second:02d}.000Z"


def tool_use(id, name, input):
    return {"type": "tool_use", "id": id, "name": name, "input": input}


def call(id, name, action, input, raw="", second=0, error=False):
    return {
        "id": id,
        "name": name,
        "action": action,
        "input": input,
        "target": {},
        "result": {"ok": not error, "isError": error, "raw": raw},
        "isSidechain": False,
        "ts": ts(second),
    }


def document():
    """A main thread of three turns; the second spawns an isolated subagent."""
    return {
        "source": "claude-code",
        "sessionId": "s1",
        "git": {"start": {"source": "claude_code_git_status"}},
        "project": {"cwd": "/r"},
        "events": [
            {
                "kind": "user",
                "requestId": "r1",
                "ts": ts(1),
                "isSidechain": False,
                "blocks": [{"type": "text", "text": "look"}],
            },
            {
                "kind": "assistant",
                "ts": ts(2),
                "isSidechain": False,
                "blocks": [tool_use("c1", "Read", {"file_path": "/r/a.py"})],
            },
            {
                "kind": "user",
                "requestId": "r2",
                "ts": ts(10),
                "isSidechain": False,
                "blocks": [{"type": "text", "text": "fix it"}],
            },
            {
                "kind": "assistant",
                "ts": ts(11),
                "isSidechain": False,
                "blocks": [tool_use("c2", "Edit", {}), tool_use("c3", "Agent", {"isolation": "worktree"})],
            },
            {
                "kind": "user",
                "requestId": "rs",
                "agentId": "ag1",
                "ts": ts(12),
                "isSidechain": True,
                "blocks": [{"type": "text", "text": "review"}],
            },
            {
                "kind": "assistant",
                "agentId": "ag1",
                "ts": ts(13),
                "isSidechain": True,
                "blocks": [tool_use("c4", "Bash", {"command": "ls"})],
            },
            {
                "kind": "user",
                "requestId": "r3",
                "ts": ts(20),
                "isSidechain": False,
                "blocks": [{"type": "text", "text": "docs"}],
            },
            {"kind": "assistant", "ts": ts(21), "isSidechain": False, "blocks": [tool_use("c5", "Write", {})]},
        ],
        # As the rebuild writes them: the main thread's calls, then each subagent's.
        "toolCalls": [
            call("c1", "Read", "file_read", {"file_path": "/r/a.py"}, "1\tx = 1\n", 2),
            call("c2", "Edit", "file_write", {"file_path": "/r/a.py"}, "ok", 11),
            call("c3", "Agent", "task_spawn", {"isolation": "worktree"}, "done", 11),
            call("c5", "Write", "file_write", {"file_path": "/r/b.md"}, "ok", 21),
            call("c4", "Bash", "shell", {"command": "ls"}, "a.py", 13),
        ],
        "subagents": [{"agentId": "ag1", "toolUseId": "c3", "agentType": "general-purpose"}],
    }


OPENINGS = {"r1", "r2", "r3", "rs"}


def ids(calls):
    return [c.id for c in calls]


def test_calls_are_in_time_order_each_with_its_thread():
    doc = Document(document())
    assert ids(doc.calls) == ["c1", "c2", "c3", "c4", "c5"]
    assert [c.agent for c in doc.calls] == [None, None, None, "ag1", None]


def test_a_main_thread_task_runs_from_its_first_turn_to_the_next_one_after_its_last():
    span = Document(document()).span("main", "r2", "r2", OPENINGS)
    assert ids(span.before) == ["c1"]
    assert ids(span.task) == ["c2", "c3", "c4"], "a subagent it spawned is part of it"
    assert span.start == unix(ts(10))
    assert span.spawn is None


def test_a_subagents_task_is_its_own_calls_after_everything_before_its_spawn():
    span = Document(document()).span("ag1", "rs", "rs", OPENINGS)
    assert ids(span.before) == ["c1"], "the spawning turn's calls made at the same moment are not before it"
    assert ids(span.task) == ["c4"]
    assert span.spawn.id == "c3"
    assert span.isolated


def test_a_codex_subagent_whose_task_was_sent_encrypted_is_an_error():
    """Codex encrypts `spawn_agent`'s message (a Fernet token, `gAAAAA…`) and
    hands the child its task as encrypted content: every spawn in prod through
    2026-11-02. Nothing in the session says what the subagent was asked."""
    d = document()
    d["source"] = "codex"
    d["toolCalls"][2] = call(
        "c3",
        "spawn_agent",
        "task_spawn",
        {"message": "gAAAAABq47JzP_Unaf_xcSD3", "task_name": "review"},
        '{"task_name":"/root/review"}',
        11,
    )
    with pytest.raises(SpanError, match="encrypted"):
        Document(d).span("ag1", "rs", "rs", OPENINGS)
    d["toolCalls"][2]["input"]["message"] = "Review the change."
    assert Document(d).span("ag1", "rs", "rs", OPENINGS).spawn.id == "c3", "a task sent in plain text is read"


def test_a_task_whose_first_request_is_missing_is_an_error():
    with pytest.raises(SpanError):
        Document(document()).span("main", "nope", "nope", OPENINGS)


def test_a_result_is_the_text_the_model_saw():
    assert result_text("plain") == "plain"
    assert result_text([{"type": "text", "text": "a"}, {"type": "text", "text": "b"}]) == "a\nb"
    assert result_text({"stdout": "out", "stderr": "err"}) == "out\nerr"
    assert result_text(None) == ""


def test_turns_open_at_the_developers_messages_and_hold_the_main_threads_calls_and_last_words():
    d = document()
    d["events"].insert(
        2, {"kind": "assistant", "ts": ts(3), "isSidechain": False, "blocks": [{"type": "text", "text": "a.py sets x"}]}
    )
    turns = Document(d).turns(OPENINGS)
    assert [(t.idx, t.request_id) for t in turns] == [(0, "r1"), (1, "r2"), (2, "r3")]
    assert [t.user for t in turns] == ["look", "fix it", "docs"]
    assert turns[0].agent == "a.py sets x"
    assert [ids(t.calls) for t in turns] == [["c1"], ["c2", "c3"], ["c5"]], "a subagent's calls are its run's"


def test_a_turn_reads_what_the_developer_wrote_without_reminders():
    d = document()
    d["events"][0]["blocks"] = [
        {"type": "text", "text": "<system-reminder>\nnotes\n</system-reminder>"},
        {"type": "text", "text": "look   \nat it"},
    ]
    assert Document(d).turns(OPENINGS)[0].user == "look\nat it"


MID_TURN = (
    "The user sent a new message while you were working:\nfix the docs too\n\n"
    "This is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside "
    "the next tool result, rather than as a separate conversation turn. Address the message above as you continue "
    "this turn."
)


def test_a_turn_opened_mid_turn_reads_what_the_developer_typed_without_claude_codes_wrapper():
    d = document()
    d["events"][0]["blocks"] = [
        {"type": "tool_result", "toolUseId": "x", "isError": False, "content": "ok"},
        {"type": "text", "text": MID_TURN},
    ]
    assert Document(d).turns(OPENINGS)[0].user == "fix the docs too"


def test_each_block_of_a_turns_message_is_unwrapped_before_they_are_joined():
    # A wrapped message with another block after it keeps both, and a wrapped one after another block loses its
    # wrapper too.
    d = document()
    d["events"][0]["blocks"] = [
        {"type": "tool_result", "toolUseId": "x", "isError": False, "content": "ok"},
        {"type": "text", "text": MID_TURN},
        {"type": "text", "text": "and the tests"},
        {"type": "text", "text": MID_TURN.replace("fix the docs too", "and the changelog")},
    ]
    assert Document(d).turns(OPENINGS)[0].user == "fix the docs too\nand the tests\nand the changelog"


def test_a_message_that_opens_no_turn_or_that_a_rewind_left_is_not_a_turn():
    d = document()
    d["events"][2]["abandoned"] = True
    assert [t.request_id for t in Document(d).turns({"r1", "r3"})] == ["r1", "r3"]
    assert [t.request_id for t in Document(d).turns(OPENINGS)] == ["r1", "r3"]


EVENT = (
    "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n"
    "This is an automated background-task event, NOT a message from the user.\n</system-reminder>"
)


def with_an_event():
    """The document with a background task's event after the second turn, as a row the gateway read before AL-213
    opens one: a message that is only a reminder, and the agent's call answering it."""
    d = document()
    d["events"][6:6] = [
        {
            "kind": "user",
            "requestId": "rb",
            "ts": ts(15),
            "isSidechain": False,
            "blocks": [{"type": "text", "text": EVENT}],
        },
        {
            "kind": "assistant",
            "ts": ts(16),
            "isSidechain": False,
            "blocks": [tool_use("c6", "Bash", {"command": "cat o"})],
        },
    ]
    d["toolCalls"].insert(3, call("c6", "Bash", "shell", {"command": "cat o"}, "ok", 16))
    return d


def test_an_opening_with_nothing_sent_in_it_is_no_ask():
    assert Document(with_an_event()).asks(OPENINGS | {"rb"}) == OPENINGS, "and a subagent's opening is its own"


def test_a_message_with_anything_but_text_is_an_ask_however_little_it_says():
    d = with_an_event()
    d["events"][6]["blocks"].append({"type": "image"})
    assert "rb" in Document(d).asks(OPENINGS | {"rb"}), "an image the developer pasted"
    d["events"][6]["blocks"] = [
        {"type": "tool_result", "toolUseId": "p1", "isError": False, "content": "User has approved your plan."}
    ]
    assert "rb" in Document(d).asks(OPENINGS | {"rb"}), "the tool result approving a plan"


def test_a_background_events_calls_are_the_turn_befores_and_its_task_runs_on_to_the_next_ask():
    doc = Document(with_an_event())
    asks = doc.asks(OPENINGS | {"rb"})
    turns = doc.turns(asks)
    assert [(t.request_id, t.user) for t in turns] == [("r1", "look"), ("r2", "fix it"), ("r3", "docs")]
    assert ids(turns[1].calls) == ["c2", "c3", "c6"]
    assert ids(doc.span("main", "r2", "r2", asks).task) == ["c2", "c3", "c4", "c6"]


def test_a_subagents_run_is_its_brief_its_calls_and_its_report():
    d = document()
    d["events"].insert(
        6,
        {
            "kind": "assistant",
            "agentId": "ag1",
            "ts": ts(14),
            "isSidechain": True,
            "blocks": [{"type": "text", "text": "looks fine"}],
        },
    )
    run = Document(d).run("ag1")
    assert (run.brief, run.report, ids(run.calls), run.spawn.id) == ("review", "looks fine", ["c4"], "c3")


def test_a_write_sets_a_file_and_an_edit_changes_it_even_to_nothing():
    from tuneloop_mining.session import Call, applied, path_of

    c = lambda **inp: Call("x", "Edit", "file_write", inp, "", False, 1.0, None, 0)
    assert applied(None, c(file_path="/p", content="keep\nremove\n")) == "keep\nremove\n"
    assert applied("keep\nremove\n", c(file_path="/p", old_string="remove\n", new_string="")) == "keep\n"
    assert applied("a a", c(filePath="/p", oldString="a", newString="b")) == "b a", "opencode's names"
    assert applied("a a", c(file_path="/p", old_string="a", new_string="b", replace_all=True)) == "b b"
    assert applied(None, c(file_path="/p", old_string="a", new_string="b")) is None, "an edit of a file never seen"
    assert applied("x", c(file_path="/p", old_string="a", new_string="b")) == "x", "an edit that doesn't fit"
    assert [path_of(c(file_path="/a")), path_of(c(filePath="/b")), path_of(c(path="/c")), path_of(c(path=3))] == [
        "/a",
        "/b",
        "/c",
        None,
    ]


def test_messages_one_request_placed_are_one_turn_as_the_segmenter_counts_them():
    d = document()
    d["events"].insert(
        1,
        {
            "kind": "user",
            "requestId": "r1",
            "ts": ts(1),
            "isSidechain": False,
            "blocks": [{"type": "text", "text": "additional context"}],
        },
    )
    turns = Document(d).turns(OPENINGS)
    assert [t.request_id for t in turns] == ["r1", "r2", "r3"]
    assert turns[0].user == "look\n\nadditional context"
    assert [c.id for c in turns[0].calls] == ["c1"]


def test_every_edit_shape_the_replay_reads_rebuilds_a_file():
    from tuneloop_mining.session import Call, applied

    c = lambda **inp: Call("x", "Edit", "file_write", inp, "", False, 1.0, None, 0)
    multi = c(
        file_path="/p",
        edits=[{"old_string": "a", "new_string": "b"}, {"old_string": "b", "new_string": "c", "replace_all": True}],
    )
    assert applied("a b", multi) == "c c", "a MultiEdit's edits, in order"
    assert applied("a", c(path="/p", oldText="a", newText="b")) == "b", "pi's names"
    assert applied("a", c(file_path="/p", edits=[{"old_string": "a"}])) == "a", "an edit missing its new text"


# --- Codex: the calls in an `exec` program ---------------------------------


def printed(*results):
    """The blocks an `exec` call printed for one of its calls, as the rebuild gives them."""
    return [r if isinstance(r, str) and not r.startswith("{") else {"type": "input_text", "text": r} for r in results]


def ran(exit_code, output, **more):
    import json

    return json.dumps({"chunk_id": "a1", "wall_time_seconds": 0.1, "exit_code": exit_code, "output": output, **more})


def running(session_id, output):
    import json

    return json.dumps({"chunk_id": "b2", "wall_time_seconds": 1.0, "session_id": session_id, "output": output})


def child(id, parent, name, action, input, raw, second, error=False):
    return {**call(id, name, action, input, raw, second, error), "parentId": parent}


def codex_document(calls, subagent_blocks=()):
    return {
        "source": "codex",
        "sessionId": "s1",
        "git": {},
        "project": {"cwd": "/r"},
        "events": [
            {
                "kind": "user",
                "requestId": "r1",
                "ts": ts(1),
                "isSidechain": False,
                "blocks": [{"type": "text", "text": "fix it"}],
            },
            {"kind": "assistant", "ts": ts(2), "isSidechain": False, "blocks": [tool_use("e1", "exec", "text(...)")]},
            {
                "kind": "user",
                "requestId": "rs",
                "agentId": "th_2",
                "ts": ts(5),
                "isSidechain": True,
                "blocks": [{"type": "text", "text": "audit"}],
            },
            {
                "kind": "assistant",
                "agentId": "th_2",
                "ts": ts(6),
                "isSidechain": True,
                "blocks": [tool_use("e1", "exec", "text(...)"), *subagent_blocks],
            },
        ],
        "toolCalls": calls,
    }


def test_a_call_in_an_exec_program_is_made_by_its_envelopes_thread_in_its_turn():
    doc = Document(
        codex_document(
            [
                child("e1:0", "e1", "exec_command", "shell", {"cmd": "ls"}, printed(ran(0, "a.py\n")), 2),
                child("e2:0", "e2", "exec_command", "shell", {"cmd": "pwd"}, printed(ran(0, "/r\n")), 6),
            ],
            [tool_use("e2", "exec", "text(...)")],
        )
    )
    assert [(c.id, c.parent, c.agent) for c in doc.calls] == [("e1:0", "e1", None), ("e2:0", "e2", "th_2")]
    assert [c.id for c in doc.turns({"r1"})[0].calls] == ["e1:0"]


def test_a_call_a_forked_thread_copied_is_the_thread_that_made_it_first():
    """The fork's history holds the parent's `exec` call too: the call is the parent's."""
    d = codex_document(
        [
            child("e1:0", "e1", "exec_command", "shell", {"cmd": "ls"}, printed(ran(0, "")), 2),
            call("c9", "update_plan", "todo", {}, "", 3),
        ],
        [tool_use("c9", "update_plan", {})],
    )
    d["events"].insert(
        2, {"kind": "assistant", "ts": ts(3), "isSidechain": False, "blocks": [tool_use("c9", "update_plan", {})]}
    )
    doc = Document(d)
    assert [c.agent for c in doc.calls] == [None, None]
    assert doc.run("th_2").calls == []


def test_an_exec_programs_call_reads_as_what_its_command_printed():
    settled = '{"i": 1, "status": "fulfilled", "value": ' + ran(2, "no match\n") + "}"
    d = codex_document(
        [
            child("e1:0", "e1", "exec_command", "shell", {"cmd": "make"}, printed(ran(1, "boom\n")), 2),
            child("e1:1", "e1", "exec_command", "shell", {"cmd": "grep x a"}, printed(settled), 2),
            child("e1:2", "e1", "exec_command", "shell", {"cmd": "npm test"}, printed(running(42, "> test\n")), 2),
            child(
                "e1:3", "e1", "exec_command", "shell", {"cmd": "npm run dev"}, printed(running(43, "listening\n")), 2
            ),
            child("e1:4", "e1", "exec_command", "shell", {"cmd": "sleep 60"}, ["aborted by user after 24.4s"], 2),
            child("e1:5", "e1", "exec_command", "shell", {"cmd": "ls"}, None, 2),
            # Later polls: this thread's, of `npm test`; another thread's, of a process it shares a number with.
            child(
                "e2:0",
                "e2",
                "write_stdin",
                "other",
                {"session_id": 42, "chars": ""},
                printed(running(42, "1 passing\n")),
                4,
            ),
            child(
                "e2:1", "e2", "write_stdin", "other", {"session_id": 42, "chars": ""}, printed(ran(1, "1 failing\n")), 4
            ),
            child("e3:0", "e3", "write_stdin", "other", {"session_id": 43, "chars": ""}, printed(ran(0, "")), 6),
        ],
        [tool_use("e3", "exec", "text(...)")],
    )
    d["events"].insert(
        2, {"kind": "assistant", "ts": ts(4), "isSidechain": False, "blocks": [tool_use("e2", "exec", "text(...)")]}
    )
    doc = Document(d)
    got = {c.id: (c.result, c.exit_code, c.is_error, c.polled, c.left_running) for c in doc.calls}
    assert got == {
        "e1:0": ("boom\n", 1, False, False, False),
        "e1:1": ("no match\n", 2, False, False, False),
        # What the poll printed stays the poll's; its exit code is the command's.
        "e1:2": ("> test\n", 1, True, True, False),
        "e1:3": ("listening\n", None, False, False, True),
        "e1:4": ("aborted by user after 24.4s", None, False, False, False),
        "e1:5": ("", None, False, False, False),
        "e2:0": ("1 passing\n", None, False, False, False),
        "e2:1": ("1 failing\n", 1, False, False, False),
        "e3:0": ("", 0, False, False, False),
    }


def test_a_call_outside_an_exec_program_keeps_its_result_as_it_is():
    doc = Document(document())
    assert [c.exit_code for c in doc.calls] == [None] * 5
    assert doc.calls[0].result == "1\tx = 1\n"


def test_what_a_turns_messages_carried_are_its_attachments_in_order():
    """A request that placed several messages is one turn: their images and files, as the rebuild marks them, in
    the order sent. A subagent's message or one a rewind left is not the developer's turn."""
    png = {"type": "image", "mediaType": "image/png", "sha256": "a" * 64}
    pdf = {"type": "document", "mediaType": "application/pdf", "sha256": "b" * 64}
    jpeg = {"type": "image", "mediaType": "image/jpeg", "sha256": "c" * 64}
    d = document()
    d["events"][2]["blocks"].append(png)
    d["events"].insert(3, {"kind": "user", "requestId": "r2", "ts": ts(10), "isSidechain": False, "blocks": [pdf]})
    d["events"].insert(4, {"kind": "user", "requestId": "r2", "abandoned": True, "ts": ts(10), "blocks": [jpeg]})
    d["events"][6]["blocks"].append(jpeg)  # the subagent's brief
    doc = Document(d)
    assert doc.attached("r2") == [png, pdf]
    assert doc.attached("r1") == [] and doc.attached("rs") == []
