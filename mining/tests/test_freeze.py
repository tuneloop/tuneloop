import json

from test_spec import spec
from tuneloop_mining import freeze
from tuneloop_mining.blobs import LocalBlobs
from tuneloop_mining.session import Document
from tuneloop_mining.spec import CapturedCall

SECRET = "sk-ant-api03-" + "k" * 40


def document():
    """Three main-thread turns (r1, r2, r3); turn 1 spawns a subagent; turn 2's call is recorded."""
    tu = lambda i: {"type": "tool_use", "id": i}
    return {"sessionId": "s1", "source": "claude-code", "project": {"cwd": "/r"}, "startedAt": "t0", "title": "the whole",
            "usage": {"total": 9},
            "events": [{"kind": "user", "requestId": "r1", "blocks": [{"type": "text", "text": "start"}]},
                       {"kind": "assistant", "blocks": [tu("c1")]},
                       {"kind": "user", "requestId": "r1x", "abandoned": True, "blocks": [{"type": "text", "text": "rewound"}]},
                       {"kind": "user", "agentId": "a1", "blocks": [{"type": "text", "text": "brief"}]},
                       {"kind": "assistant", "agentId": "a1", "blocks": [tu("c2")]},
                       {"kind": "user", "requestId": "r2", "blocks": [{"type": "text", "text": "the task"}]},
                       {"kind": "assistant", "blocks": [tu("c3")]},
                       {"kind": "user", "requestId": "r2b", "blocks": [{"type": "tool_result", "tool_use_id": "c3"}]},
                       {"kind": "assistant", "blocks": [tu("c5")]},
                       {"kind": "user", "requestId": "r3", "blocks": [{"type": "text", "text": "later"}]},
                       {"kind": "assistant", "blocks": [tu("c4")]}],
            "toolCalls": [{"id": "c1", "name": "Task", "action": "task_spawn", "input": {"prompt": "go"}, "result": {"raw": "ok"}},
                          {"id": "c2", "name": "Read", "action": "file_read", "input": {}, "result": {"raw": "x"}},
                          {"id": "c3", "name": "Bash", "action": "shell", "input": {"command": f"psql -c 'select 1' {SECRET}"},
                           "result": {"raw": f"1 row {SECRET}"}},
                          {"id": "c4", "name": "Bash", "action": "shell", "input": {"command": "ls"}, "result": {"raw": "a"}},
                          {"id": "c5", "name": "Bash", "action": "shell", "input": {"command": "pwd"}, "result": {"raw": "/r"}}],
            "subagents": [{"agentId": "a1", "toolUseId": "c1"}]}


def test_the_history_is_the_session_before_the_task_and_nothing_of_it():
    h = freeze.history_slice(document(), "r2")
    assert [e.get("requestId") for e in h["events"] if e["kind"] == "user" and not e.get("agentId")] == ["r1"]
    assert {c["id"] for c in h["toolCalls"]} == {"c1", "c2"}, "the subagent turn 1 spawned is part of the history"
    assert [s["agentId"] for s in h["subagents"]] == ["a1"]
    assert "title" not in h and "usage" not in h, "what sums up the whole session is left out"
    assert not any(e.get("abandoned") for e in h["events"])
    assert freeze.history_slice(document(), "r1") is None, "a task that starts the session has none"


def test_the_simulators_slice_runs_through_the_tasks_last_turn():
    s = freeze.session_slice(document(), "r2", {"r1", "r2", "r3"})
    assert [e.get("requestId") for e in s["events"] if e["kind"] == "user" and not e.get("agentId")] == ["r1", "r2", "r2b"]
    assert {"c3", "c5"} <= {c["id"] for c in s["toolCalls"]}, "the whole of the task's last turn"
    assert "c4" not in {c["id"] for c in s["toolCalls"]}


def test_a_recorded_call_carries_its_whole_input_and_output_redacted(tmp_path):
    blobs = LocalBlobs(tmp_path)
    call = CapturedCall("c3", 1, True, "db", "psql", False, False, False, "psql -c 'select 1'", 20, "")
    [got] = freeze.recorded_calls([call], Document(document()), blobs)
    assert SECRET not in got["input"] and "psql -c" in got["input"]
    out = blobs.get(got["output_blob"]).decode()
    assert out.startswith("1 row") and SECRET not in out
    assert got["found"] and got["output_chars"] == len(f"1 row {SECRET}")


def test_a_task_id_is_its_task_its_spec_and_its_snapshot():
    a = freeze.task_id("t1", "h1", "img1")
    assert a.startswith("tr-") and a == freeze.task_id("t1", "h1", "img1")
    assert len({a, freeze.task_id("t1", "h2", "img1"), freeze.task_id("t1", "h1", "img2")}) == 3


def test_the_two_halves_keep_the_answer_away_from_the_sandbox(tmp_path):
    blobs = LocalBlobs(tmp_path)
    s = spec(source=spec().source.__class__("s1", "main", "r2", "r2", 1, {"task_type": "coding:explore"}, "snap1"))
    row = {"provider": "docker", "ref": "img1", "state": {"cwd": "/r/sub", "checkouts": {"/r": {"base": "abc"}}},
           "summary": {"started": 5.0, "start": {"path": "/r", "repo": "acme/router"}}}
    verification = {"verdict": "pass", "findings": {"summary": "Sound.", "criteria": {"no_leakage": {"verdict": "pass"}},
                                                     "complexity": {"level": "routine"}}, "model": "m", "verify_version": 1}
    sandbox, host = freeze.halves(s, 3, document(), {"r1", "r2", "r3"}, row, verification, blobs)
    assert (sandbox["input"], sandbox["cwd"], sandbox["snapshot"]) == (s.input.text, "/r/sub",
                                                                        {"provider": "docker", "ref": "img1", "key": "snap1"})
    assert sandbox["checkouts"] == [{"path": "/r", "repo": "acme/router", "base": "abc"}]
    history = json.loads(blobs.get(sandbox["history"]["blob"]))
    assert [e.get("requestId") for e in history["events"] if e["kind"] == "user" and not e.get("agentId")] == ["r1"]
    shipped = json.dumps(sandbox)
    assert "reference" not in shipped and "replay" not in shipped and "Auth is" not in shipped
    assert host["reference"]["data"] == s.reference.data and host["replay"][0]["user"] == "and the keys?"
    assert host["verification"]["criteria"] == {"no_leakage": "pass"} and host["draft_version"] == 3
    assert host["verification"]["snapshot_ref"] == "img1"
