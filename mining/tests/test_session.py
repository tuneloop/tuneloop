import pytest

from tuneloop_mining.session import Document, SpanError, result_text, unix


def ts(second: int) -> str:
    return f"2026-10-29T10:00:{second:02d}.000Z"


def tool_use(id, name, input):
    return {"type": "tool_use", "id": id, "name": name, "input": input}


def call(id, name, action, input, raw="", second=0, error=False):
    return {"id": id, "name": name, "action": action, "input": input, "target": {},
            "result": {"ok": not error, "isError": error, "raw": raw}, "isSidechain": False, "ts": ts(second)}


def document():
    """A main thread of three turns; the second spawns an isolated subagent."""
    return {
        "source": "claude-code", "sessionId": "s1", "git": {"start": {"source": "claude_code_git_status"}},
        "project": {"cwd": "/r"},
        "events": [
            {"kind": "user", "requestId": "r1", "ts": ts(1), "isSidechain": False, "blocks": [{"type": "text", "text": "look"}]},
            {"kind": "assistant", "ts": ts(2), "isSidechain": False,
             "blocks": [tool_use("c1", "Read", {"file_path": "/r/a.py"})]},
            {"kind": "user", "requestId": "r2", "ts": ts(10), "isSidechain": False, "blocks": [{"type": "text", "text": "fix it"}]},
            {"kind": "assistant", "ts": ts(11), "isSidechain": False,
             "blocks": [tool_use("c2", "Edit", {}), tool_use("c3", "Agent", {"isolation": "worktree"})]},
            {"kind": "user", "requestId": "rs", "agentId": "ag1", "ts": ts(12), "isSidechain": True,
             "blocks": [{"type": "text", "text": "review"}]},
            {"kind": "assistant", "agentId": "ag1", "ts": ts(13), "isSidechain": True,
             "blocks": [tool_use("c4", "Bash", {"command": "ls"})]},
            {"kind": "user", "requestId": "r3", "ts": ts(20), "isSidechain": False, "blocks": [{"type": "text", "text": "docs"}]},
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
    d["events"].insert(2, {"kind": "assistant", "ts": ts(3), "isSidechain": False,
                           "blocks": [{"type": "text", "text": "a.py sets x"}]})
    turns = Document(d).turns(OPENINGS)
    assert [(t.idx, t.request_id) for t in turns] == [(0, "r1"), (1, "r2"), (2, "r3")]
    assert [t.user for t in turns] == ["look", "fix it", "docs"]
    assert turns[0].agent == "a.py sets x"
    assert [ids(t.calls) for t in turns] == [["c1"], ["c2", "c3"], ["c5"]], "a subagent's calls are its run's"


def test_a_turn_reads_what_the_developer_wrote_without_reminders():
    d = document()
    d["events"][0]["blocks"] = [{"type": "text", "text": "<system-reminder>\nnotes\n</system-reminder>"},
                                {"type": "text", "text": "look   \nat it"}]
    assert Document(d).turns(OPENINGS)[0].user == "look\nat it"


def test_a_message_that_opens_no_turn_or_that_a_rewind_left_is_not_a_turn():
    d = document()
    d["events"][2]["abandoned"] = True
    assert [t.request_id for t in Document(d).turns({"r1", "r3"})] == ["r1", "r3"]
    assert [t.request_id for t in Document(d).turns(OPENINGS)] == ["r1", "r3"]


def test_a_subagents_run_is_its_brief_its_calls_and_its_report():
    d = document()
    d["events"].insert(6, {"kind": "assistant", "agentId": "ag1", "ts": ts(14), "isSidechain": True,
                           "blocks": [{"type": "text", "text": "looks fine"}]})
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
    assert [path_of(c(file_path="/a")), path_of(c(filePath="/b")), path_of(c(path="/c")), path_of(c(path=3))] == \
        ["/a", "/b", "/c", None]


def test_messages_one_request_placed_are_one_turn_as_the_segmenter_counts_them():
    d = document()
    d["events"].insert(1, {"kind": "user", "requestId": "r1", "ts": ts(1), "isSidechain": False,
                           "blocks": [{"type": "text", "text": "additional context"}]})
    turns = Document(d).turns(OPENINGS)
    assert [t.request_id for t in turns] == ["r1", "r2", "r3"]
    assert turns[0].user == "look\n\nadditional context"
    assert [c.id for c in turns[0].calls] == ["c1"]


def test_every_edit_shape_the_replay_reads_rebuilds_a_file():
    from tuneloop_mining.session import Call, applied
    c = lambda **inp: Call("x", "Edit", "file_write", inp, "", False, 1.0, None, 0)
    multi = c(file_path="/p", edits=[{"old_string": "a", "new_string": "b"},
                                     {"old_string": "b", "new_string": "c", "replace_all": True}])
    assert applied("a b", multi) == "c c", "a MultiEdit's edits, in order"
    assert applied("a", c(path="/p", oldText="a", newText="b")) == "b", "pi's names"
    assert applied("a", c(file_path="/p", edits=[{"old_string": "a"}])) == "a", "an edit missing its new text"
