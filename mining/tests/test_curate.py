"""Curate: text references written by the mining model, from the whole session."""

from test_draft import OPENINGS, SNAP, document
from test_outside import Scripted
from tuneloop_mining.blobs import LocalBlobs
from tuneloop_mining.curate import TOOLS, curate, reference_kind, render_session, tool_line, written_files
from tuneloop_mining.draft import Candidate, Snapshot, draft
from tuneloop_mining.session import Call, Document, Turn

CLAIMS = {
    "claims": [{"claim": "auth checks the key", "citations": ["src/api.ts"], "central": True}],
    "document": "Auth checks the key.",
    "accepted": "turn 2 builds on it",
    "problems": [],
}


def call(name, action, result="", **inp):
    return Call("x", name, action, inp, result, False, 1.0, None, 0)


def test_the_reference_kind_follows_the_task_type():
    types = ("coding:explore", "coding:debug", "coding:review", "coding:plan", "writing:doc")
    assert [reference_kind(t) for t in types] == ["claims", "claims", "review", "text", "text"], (
        "a diagnosis is an answer about the code, checked like an exploration's"
    )


def test_a_turn_shows_what_the_agent_did_and_the_developers_answers():
    ask = call(
        "AskUserQuestion",
        "other",
        'User has answered your questions: "Which store?"="Postgres".',
        questions=[{"question": "Which store?"}],
    )
    assert tool_line(ask) == "asked \"Which store?\" -> 'Postgres'"
    assert tool_line(call("Read", "file_read", file_path="/r/a.py")) == "read /r/a.py"
    text = render_session(
        Document(document()), [Turn(0, "r1", None, "go", "done", [call("Bash", "shell", command="pnpm test")])]
    )
    assert "=== turn 0 ===\nUSER: go\nAGENT DID:\n  $ pnpm test\nAGENT: done" in text


def test_files_written_outside_the_checkout_are_rebuilt_from_the_tasks_writes(tmp_path):
    blobs = LocalBlobs(tmp_path)
    snap = Snapshot(**{**SNAP.__dict__, "ended": {"src/api.ts": blobs.put(b"export const api = 1\n")}})
    calls = [
        call("Write", "file_write", file_path="/tmp/plan.md", content="# Plan\nstep one"),
        call("Edit", "file_write", file_path="/tmp/plan.md", old_string="step one", new_string="step two"),
    ]
    assert written_files(snap, calls, blobs) == {
        "src/api.ts": "export const api = 1\n",
        "/tmp/plan.md": "# Plan\nstep two",
    }


def test_an_explore_task_is_curated_into_claims_from_the_whole_session(tmp_path):
    blobs = LocalBlobs(tmp_path)
    explore = Candidate("s1", "main", "r2", "r3", "coding:explore", 2, {"task_type": "coding:explore"})
    snap = Snapshot(**{**SNAP.__dict__, "ended": {"src/api.ts": blobs.put(b"export const api = 1\n")}})
    doc = Document(document())
    spec = draft(doc, explore, snap, OPENINGS, lambda base, rel: True, {}, {})
    model = Scripted(CLAIMS)
    ref, usage = curate(model, spec, doc, doc.turns(OPENINGS), snap, blobs)
    assert (ref.kind, ref.status) == ("claims", "curated")
    assert ref.data["claims"] == CLAIMS["claims"] and ref.data["raw"]["final_answer"] == "Tests pass."
    asked = model.asked[0]
    assert asked["tool"] == "write_reference"
    assert "=== turn 3 ===" in asked["context"][0], "the whole session, after the task too"
    assert "The task is turns 1-2 of the session" in asked["prompt"]
    assert "File the task wrote, as it stood at the task's end: src/api.ts" in asked["prompt"]
    assert "export const api = 1" in asked["prompt"]
    assert "sk-ant-abcdefghijklmnopqrstuvwxyz" not in asked["context"][0], "what the model reads is redacted"
    assert usage.input == 10


def test_a_subagents_task_is_curated_from_its_run():
    sub = Candidate("s1", "ag1", "ra", "ra", "writing:doc", 1, {"task_type": "writing:doc"})
    doc = Document(document())
    spec = draft(doc, sub, SNAP, OPENINGS, lambda base, rel: True, {}, {})
    model = Scripted({"document": "X.", "source": "answer", "accepted": "used", "problems": []})
    ref, _ = curate(model, spec, doc, doc.turns(OPENINGS), Snapshot(**{**SNAP.__dict__, "ended": {}}), None)
    assert (ref.kind, ref.data["document"]) == ("text", "X.")
    assert "The task is the subagent run ag1" in model.asked[0]["prompt"]
    assert "REPORT (in full):\nThe docs say X." in model.asked[0]["context"][1]
    assert TOOLS["text"]["name"] == "write_reference"


def test_a_deletion_is_kept_when_a_file_is_rebuilt():
    calls = [
        call("Write", "file_write", file_path="/tmp/plan.md", content="keep\nremove\n"),
        call("Edit", "file_write", file_path="/tmp/plan.md", old_string="remove\n", new_string=""),
    ]
    assert written_files(Snapshot(**{**SNAP.__dict__, "ended": {}}), calls, None) == {"/tmp/plan.md": "keep\n"}


def test_a_credentials_file_is_never_rebuilt_or_sent(tmp_path):
    calls = [
        call("Write", "file_write", file_path="/tmp/.env", content="DB_PASSWORD=my-database-password\n"),
        call("Write", "file_write", file_path="/tmp/plan.md", content="the plan\n"),
    ]
    snap = Snapshot(**{**SNAP.__dict__, "ended": {}})
    assert written_files(snap, calls, None) == {"/tmp/plan.md": "the plan\n"}
    blobs = LocalBlobs(tmp_path)
    stored = Snapshot(**{**SNAP.__dict__, "ended": {".env": blobs.put(b"DB_PASSWORD=x\n")}})  # kept before this rule
    assert written_files(stored, [], blobs) == {}


def test_curation_never_sends_a_password_the_task_wrote():
    d = document()
    d["toolCalls"].append(
        {
            "id": "env",
            "name": "Write",
            "action": "file_write",
            "ts": "2026-10-29T10:00:31.500Z",
            "input": {"file_path": "/tmp/.env", "content": "DB_PASSWORD=my-database-password\n"},
            "result": {"isError": False, "raw": "ok"},
        }
    )
    d["events"][-4]["blocks"].append({"type": "tool_use", "id": "env", "name": "Write", "input": {}})
    doc = Document(d)
    explore = Candidate("s1", "main", "r2", "r3", "coding:explore", 2, {"task_type": "coding:explore"})
    snap = Snapshot(**{**SNAP.__dict__, "ended": {}})
    spec = draft(doc, explore, snap, OPENINGS, lambda base, rel: True, {}, {})
    model = Scripted(CLAIMS)
    curate(model, spec, doc, doc.turns(OPENINGS), snap, None)
    assert "my-database-password" not in model.asked[0]["prompt"] + "".join(model.asked[0]["context"])


def test_a_plan_a_shell_heredoc_wrote_outside_the_checkout_is_curated_from(tmp_path):
    cmd = "cat > /tmp/launch-plan.md <<'EOF'\n# Launch\nFriday\nEOF"
    calls = [Call("h", "Bash", "shell", {"command": cmd}, "", False, 1.0, None, 0)]
    snap = Snapshot(**{**SNAP.__dict__, "ended": {}})
    assert written_files(snap, calls, None) == {"/tmp/launch-plan.md": "# Launch\nFriday\n"}


def test_an_outside_file_the_task_only_edits_starts_from_the_starting_state(tmp_path):
    blobs = LocalBlobs(tmp_path)
    state = {**SNAP.state, "outside": {"/tmp/launch-plan.md": blobs.put(b"Launch Friday\nOwner Alice\n")}}
    snap = Snapshot(**{**SNAP.__dict__, "state": state, "ended": {}})
    calls = [call("Edit", "file_write", file_path="/tmp/launch-plan.md", old_string="Friday", new_string="Monday")]
    assert written_files(snap, calls, blobs) == {"/tmp/launch-plan.md": "Launch Monday\nOwner Alice\n"}
