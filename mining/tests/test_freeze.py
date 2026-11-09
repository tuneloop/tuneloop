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
    return {
        "sessionId": "s1",
        "source": "claude-code",
        "project": {"cwd": "/r"},
        "startedAt": "t0",
        "title": "the whole",
        "usage": {"total": 9},
        "events": [
            {"kind": "user", "requestId": "r1", "blocks": [{"type": "text", "text": "start"}]},
            {"kind": "assistant", "blocks": [tu("c1")]},
            {"kind": "user", "requestId": "r1x", "abandoned": True, "blocks": [{"type": "text", "text": "rewound"}]},
            {"kind": "user", "agentId": "a1", "blocks": [{"type": "text", "text": "brief"}]},
            {"kind": "assistant", "agentId": "a1", "blocks": [tu("c2")]},
            {"kind": "user", "agentId": "a1", "blocks": [{"type": "tool_result", "toolUseId": "c2"}]},
            {"kind": "user", "requestId": "r2", "blocks": [{"type": "text", "text": "the task"}]},
            {"kind": "assistant", "blocks": [tu("c3")]},
            {"kind": "user", "requestId": "r2b", "blocks": [{"type": "tool_result", "tool_use_id": "c3"}]},
            {"kind": "assistant", "blocks": [tu("c5")]},
            {"kind": "user", "requestId": "r3", "blocks": [{"type": "text", "text": "later"}]},
            {"kind": "assistant", "blocks": [tu("c4")]},
        ],
        "toolCalls": [
            {"id": "c1", "name": "Task", "action": "task_spawn", "input": {"prompt": "go"}, "result": {"raw": "ok"}},
            {"id": "c2", "name": "Read", "action": "file_read", "input": {}, "result": {"raw": "x"}},
            {
                "id": "c3",
                "name": "Bash",
                "action": "shell",
                "input": {"command": f"psql -c 'select 1' {SECRET}"},
                "result": {"raw": f"1 row {SECRET}"},
            },
            {"id": "c4", "name": "Bash", "action": "shell", "input": {"command": "ls"}, "result": {"raw": "a"}},
            {"id": "c5", "name": "Bash", "action": "shell", "input": {"command": "pwd"}, "result": {"raw": "/r"}},
        ],
        "subagents": [{"agentId": "a1", "toolUseId": "c1"}],
    }


def timed(doc):
    """Every event a second after the last, as the rebuild stamps them."""
    for n, e in enumerate(doc["events"]):
        e["ts"] = f"2026-10-29T10:00:{n:02d}Z"
    return doc


def test_the_history_is_the_session_before_the_task_and_nothing_of_it():
    h = freeze.history_slice(timed(document()), "r2")
    assert [e.get("requestId") for e in h["events"] if e["kind"] == "user" and not e.get("agentId")] == ["r1"]
    assert {c["id"] for c in h["toolCalls"]} == {"c1", "c2"}, "the subagent turn 1 spawned is part of the history"
    assert [s["agentId"] for s in h["subagents"]] == ["a1"]
    assert "title" not in h and "usage" not in h, "what sums up the whole session is left out"
    assert not any(e.get("abandoned") for e in h["events"])
    assert freeze.history_slice(document(), "r1") is None, "a task that starts the session has none"


def test_the_simulators_slice_runs_through_the_tasks_last_turn():
    s = freeze.session_slice(document(), "r2", {"r1", "r2", "r3"})
    assert [e.get("requestId") for e in s["events"] if e["kind"] == "user" and not e.get("agentId")] == [
        "r1",
        "r2",
        "r2b",
    ]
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


def test_a_recorded_call_keeps_the_source_of_the_script_it_ran_as_the_session_had_written_it(tmp_path):
    blobs = LocalBlobs(tmp_path)
    doc = document()
    doc["toolCalls"] += [
        {
            "id": "w1",
            "name": "Write",
            "action": "file_write",
            "input": {
                "file_path": "/tmp/probe.py",
                "content": f"import requests\nrequests.get('https://api.github.com/repos/x', auth='{SECRET}')\n",
            },
            "result": {"raw": "ok"},
        },
        {
            "id": "p1",
            "name": "Bash",
            "action": "shell",
            "input": {"command": "cd /tmp && python3 probe.py"},
            "result": {"raw": "200"},
        },
        {
            "id": "w2",
            "name": "Edit",
            "action": "file_write",
            "input": {"file_path": "/tmp/probe.py", "old_string": "api.github.com", "new_string": "example.com"},
            "result": {"raw": "ok"},
        },
    ]
    call = CapturedCall("p1", 1, True, "http", "python3", False, False, False, "cd /tmp && python3 probe.py", 3, "")
    [got] = freeze.recorded_calls([call], Document(doc), blobs)
    assert list(got["scripts"]) == ["/tmp/probe.py"]
    source = blobs.get(got["scripts"]["/tmp/probe.py"]).decode()
    assert "api.github.com" in source, "as it stood when the call ran"
    assert "example.com" not in source, "a later edit is not what ran"
    assert SECRET not in source
    [plain] = freeze.recorded_calls(
        [CapturedCall("c3", 1, True, "db", "psql", False, False, False, "psql", 20, "")], Document(doc), blobs
    )
    assert plain["scripts"] == {}, "a call that runs no script the session wrote has none"


def test_a_task_id_is_its_task_its_spec_its_snapshot_and_its_verifier():
    """A task judged again by a new verifier on the same snapshot freezes as a new row: the old one, made under the
    old verifier, is no longer reused (`tr_freezing_current`), and freezing into it again would change nothing."""
    a = freeze.task_id("t1", "h1", "img1", 1)
    assert a.startswith("tr-") and a == freeze.task_id("t1", "h1", "img1", 1)
    others = {freeze.task_id("t1", "h2", "img1", 1), freeze.task_id("t1", "h1", "img2", 1)}
    assert len({a, *others, freeze.task_id("t1", "h1", "img1", 2)}) == 4


def test_the_two_halves_keep_the_answer_away_from_the_sandbox(tmp_path):
    blobs = LocalBlobs(tmp_path)
    s = spec(source=spec().source.__class__("s1", "main", "r2", "r2", 1, {"task_type": "coding:explore"}, "snap1"))
    row = {
        "provider": "docker",
        "ref": "img1",
        "state": {"cwd": "/r/sub", "checkouts": {"/r": {"base": "abc"}}},
        "summary": {"started": 5.0, "start": {"path": "/r", "repo": "acme/router"}},
    }
    verification = {
        "verdict": "pass",
        "findings": {
            "summary": "Sound.",
            "criteria": {"no_leakage": {"verdict": "pass"}},
            "complexity": {"level": "routine"},
        },
        "model": "m",
        "verify_version": 1,
    }
    sandbox, host = freeze.halves(s, 3, document(), {"r1", "r2", "r3"}, row, verification, blobs)
    assert (sandbox["input"], sandbox["cwd"], sandbox["snapshot"]) == (
        s.input.text,
        "/r/sub",
        {"provider": "docker", "ref": "img1", "key": "snap1"},
    )
    assert sandbox["checkouts"] == [{"path": "/r", "repo": "acme/router", "base": "abc"}]
    history = json.loads(blobs.get(sandbox["history"]["blob"]))
    assert [e.get("requestId") for e in history["events"] if e["kind"] == "user" and not e.get("agentId")] == ["r1"]
    shipped = json.dumps(sandbox)
    assert "reference" not in shipped and "replay" not in shipped and "Auth is" not in shipped
    assert host["reference"]["data"] == s.reference.data and host["replay"][0]["user"] == "and the keys?"
    assert host["verification"]["criteria"] == {"no_leakage": "pass"} and host["draft_version"] == 3
    assert host["verification"]["snapshot_ref"] == "img1"
    assert "tests" not in sandbox, "verified before the verifier picked tests: replay guesses them from the checkout"


def test_the_tests_the_verifier_ran_go_to_the_sandbox_half_and_the_ones_it_dropped_to_the_host(tmp_path):
    blobs = LocalBlobs(tmp_path)
    s = spec(source=spec().source.__class__("s1", "main", "r2", "r2", 1, {"task_type": "coding:explore"}, "snap1"))
    row = {"provider": "docker", "ref": "img1", "state": {}, "summary": {"start": {"path": "/r"}}}
    kept = {"workdir": "web", "command": "npm test", "why": "package.json", "run": {"exit": 0, "seconds": 4}}
    gone = {"workdir": "api", "command": "pytest", "why": "ci", "reason": "it exited 1", "log": "refused", "run": {}}
    findings = {"tests": [kept], "tests_dropped": [gone]}
    verification = {"verdict": "pass", "findings": findings, "model": "m", "verify_version": 2}
    sandbox, host = freeze.halves(s, 3, document(), {"r1", "r2", "r3"}, row, verification, blobs)
    assert sandbox["tests"] == [{"workdir": "web", "command": "npm test", "why": "package.json"}]
    assert host["verification"]["tests_dropped"] == [{"workdir": "api", "command": "pytest", "reason": "it exited 1"}]
    findings["tests"] = []
    sandbox, _ = freeze.halves(s, 3, document(), {"r1", "r2", "r3"}, row, verification, blobs)
    assert sandbox["tests"] == [], "none ran here: replay runs none, rather than guessing one"


def background():
    """A subagent spawned in turn r1 that answers during the task (r2) and after it (r3)."""
    at = lambda s: f"2026-10-29T10:00:{s:02d}Z"
    tu = lambda i, s, agent=None: {
        "kind": "assistant",
        "ts": at(s),
        **({"agentId": agent} if agent else {}),
        "blocks": [{"type": "tool_use", "id": i}],
    }
    done = lambda i, s, agent=None: {
        "kind": "user",
        "ts": at(s),
        **({"agentId": agent} if agent else {}),
        "blocks": [{"type": "tool_result", "toolUseId": i}],
    }
    call = lambda i: {
        "id": i,
        "name": "Bash",
        "action": "shell",
        "input": {"command": i},
        "result": {"raw": f"out {i}"},
    }
    return {
        "sessionId": "s1",
        "source": "claude-code",
        "events": [
            {"kind": "user", "requestId": "r1", "ts": at(0), "blocks": [{"type": "text", "text": "start"}]},
            tu("spawn", 1),
            done("spawn", 2),
            {"kind": "user", "agentId": "a1", "ts": at(3), "blocks": [{"type": "text", "text": "brief"}]},
            tu("early", 4, "a1"),
            done("early", 5, "a1"),
            tu("slow", 8, "a1"),
            {"kind": "user", "requestId": "r2", "ts": at(10), "blocks": [{"type": "text", "text": "the task"}]},
            done("slow", 12, "a1"),
            {"kind": "assistant", "agentId": "a1", "ts": at(13), "blocks": [{"type": "text", "text": "ANSWER"}]},
            {"kind": "user", "requestId": "r3", "ts": at(20), "blocks": [{"type": "text", "text": "later"}]},
            tu("after", 22, "a1"),
            done("after", 23, "a1"),
        ],
        "toolCalls": [call(i) for i in ("spawn", "early", "slow", "after")],
        "subagents": [{"agentId": "a1", "toolUseId": "spawn"}],
    }


def test_a_background_subagents_later_work_stays_out_of_the_history():
    h = freeze.history_slice(background(), "r2")
    assert "ANSWER" not in json.dumps(h), "it said that during the task"
    assert {c["id"] for c in h["toolCalls"]} == {"spawn", "early"}, "slow's output arrived after the task began"
    s = freeze.session_slice(background(), "r2", {"r1", "r2", "r3"})
    assert "ANSWER" in json.dumps(s) and "slow" in {c["id"] for c in s["toolCalls"]}
    assert "after" not in {c["id"] for c in s["toolCalls"]}, "the simulator sees nothing past the task"


def test_with_no_time_to_cut_at_no_subagent_work_is_kept():
    doc = timed(document())
    next(e for e in doc["events"] if e.get("requestId") == "r2").pop("ts")
    h = freeze.history_slice(doc, "r2")
    assert not any(e.get("agentId") for e in h["events"]) and {c["id"] for c in h["toolCalls"]} == {"c1"}


def test_the_simulators_slice_keeps_every_message_of_the_last_turns_request():
    """One request can carry several user messages (context, then the ask): one turn, cut as one."""
    text = lambda kind, rid, t, n: {
        "kind": kind,
        **({"requestId": rid} if rid else {}),
        "ts": f"2026-10-29T10:00:{n:02d}Z",
        "blocks": [{"type": "text", "text": t}],
    }
    doc = {
        "sessionId": "s1",
        "source": "claude-code",
        "toolCalls": [],
        "subagents": [],
        "events": [
            text("user", "r1", "context", 1),
            text("user", "r1", "the actual ask", 2),
            text("assistant", None, "the result", 3),
            text("user", "r2", "the next task", 4),
        ],
    }
    s = freeze.session_slice(doc, "r1", {"r1", "r2"})
    said = [b["text"] for e in s["events"] for b in e["blocks"]]
    assert said == ["context", "the actual ask", "the result"]


def test_a_subagent_a_codex_exec_program_spawned_goes_with_it():
    doc = document()
    doc["source"] = "codex"
    doc["events"][1]["blocks"] = [{"type": "tool_use", "id": "e1", "name": "exec", "input": "text(...)"}]
    doc["toolCalls"][0] = {
        "id": "e1:0",
        "parentId": "e1",
        "name": "spawn_agent",
        "action": "task_spawn",
        "input": {"task_name": "audit"},
        "result": {"raw": []},
    }
    doc["subagents"] = [{"agentId": "a1", "toolUseId": "e1:0"}]
    history = freeze.history_slice(timed(doc), "r2")
    assert [s["agentId"] for s in history["subagents"]] == ["a1"]
    assert any(e.get("agentId") == "a1" for e in history["events"]), "its thread, as far as it had run"
    assert "c2" in [c["id"] for c in history["toolCalls"]], "and its calls"


def test_the_calls_in_a_codex_exec_program_go_with_it():
    doc = document()
    doc["source"] = "codex"
    doc["events"][1]["blocks"] = [{"type": "tool_use", "id": "e1", "name": "exec", "input": "text(...)"}]
    doc["toolCalls"][0:1] = [
        {
            "id": f"e1:{n}",
            "parentId": "e1",
            "name": "exec_command",
            "action": "shell",
            "input": {"cmd": cmd},
            "result": {"raw": []},
        }
        for n, cmd in enumerate(("ls", "pwd"))
    ]
    doc["subagents"] = []
    history = freeze.history_slice(timed(doc), "r2")
    assert [c["id"] for c in history["toolCalls"]] == ["e1:0", "e1:1"]
