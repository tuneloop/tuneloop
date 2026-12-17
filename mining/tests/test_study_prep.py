"""A kept session's prep (docs/internal/studies.md, "From a kept session to its runs"):
its session snapshot, made as task mining makes one, `draft.draft` over its
whole main thread, frozen into the halves a run reads, and its reference: the
whole main thread replayed from the session snapshot. Real Postgres and git; a
scripted sandbox and mining model."""

import base64
import hashlib
import json
import re
import threading
import time

import psycopg
import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_outside import Scripted as ScriptedModel
from test_snapshot import Scripted as ScriptedDriver
from test_worker import KEY_HEX, GitHub, at, document, mirrors, requested, stored, with_mining_model  # noqa: F401
from tuneloop_mining import worker
from tuneloop_mining.blobs import LocalBlobs
from tuneloop_mining.llm import ModelError, Unavailable
from tuneloop_mining.sandbox.base import Exec, Recorded, SandboxUnavailable
from tuneloop_mining.sealed import ConfigKey
from tuneloop_mining.study import db as study_db
from tuneloop_mining.study import prep

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def kept_in_a_study(conn, commit, doc=None, requests=True):  # noqa: F811
    """Session s1 kept by a live study, with its document, its turns' requests (none for an import) and a mining
    model chosen."""
    seed(conn)
    conn.execute("insert into organizations (id, name, slug) values ('o1', 'o1', 'o1')")
    conn.execute(
        "insert into api_keys (id, org_id, user_id, name, prefix, hash) values ('k1', 'o1', 'u', 'm', 'p', 'h')"
    )
    conn.execute(
        "insert into routing_drafts (org_id, id, key_id, routing) values ('o1', 'base1', 'k1', "
        '\'{"model_id": "tuneloop-auto-base1"}\')'
    )
    conn.execute(
        "insert into studies (org_id, id, label, rule, base_draft_id, sessions_wanted, settings, created_by) "
        "values ('o1', 'std_1', 'l', '{}', 'base1', 1, '{}', 'u')"
    )
    stored(conn, doc or document(commit))
    if requests:
        requested(conn, ("s1-r1", "s1-r2"))
    with_mining_model(conn)
    conn.execute(
        "insert into study_sessions (org_id, study_id, session_id, kept, turns, touched, labelled_at) "
        "values ('o1', 'std_1', 's1', true, 2, 1, now())"
    )


def talked(commit):
    doc = document(commit)
    doc["events"][0]["blocks"] = [{"type": "text", "text": "read a.py"}]
    doc["events"][2]["blocks"] = [{"type": "text", "text": "now set x to 2"}]
    return doc


PATCH = "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n"
HOME = "/Users/b/router"


def replayed(records=(), patch=PATCH, files=("a.py",)):
    """The driver's two phases for a whole session: nothing before it, then its calls, which changed the checkout
    it started in (`patch`, labelled)."""
    before = {
        "log-before.jsonl": json.dumps({"phase": "before", "prepare": []}) + "\n",
        "before.json": json.dumps({"cwd": HOME, "task_checkout": HOME}),
        "state.json": json.dumps({"checkouts": {}, "outside": [], "skipped": []}),
    }
    log = [json.dumps({"phase": "task"}), *(json.dumps({"in_task": True, **r}) for r in records)]
    task = {
        "log-task.jsonl": "\n".join(log) + "\n",
        "task.json": json.dumps(
            {
                "checkout": HOME,
                "start": {HOME: "t0"},
                "patches": [
                    {"checkout": HOME, "branch": "main", "from": "start", "base": "b" * 40, "files": list(files)}
                    | {"file": "patch-0.patch"}
                ],
            }
        ),
        "reference.patch": patch,
        "patch-0.patch": patch,
    }
    return ScriptedDriver([before, task])


class Provider:
    """The session snapshot is made in `box` (with network), the replay in `replay` (without)."""

    name = "docker"

    def __init__(self, box, replay=None):
        self.box, self.replay = box, replay or replayed()

    def start(self, image, *, network=False, limits=None, labels=None):
        return self.box if network else self.replay


NO_DECISIONS = {"decisions": []}


def prep_one(conn, root, tmp_path, box, model=None, replay=None):  # noqa: F811
    job = study_db.claim_prep(conn, prep.VERSION)
    assert job is not None
    settings = worker.Settings(database_url=URL, mirror_dir=str(root), base_image="base:1", gateway_url="http://gw")
    return worker.prep_one(
        conn,
        job,
        settings,
        GitHub(),
        LocalBlobs(tmp_path / "blobs"),
        ConfigKey.from_hex(KEY_HEX),
        provider_of=lambda setup, key: Provider(box, replay),
        model_of=lambda setup, key, settings: model or ScriptedModel(NO_DECISIONS),
    )


def test_a_kept_session_is_prepped_from_its_session_snapshot_over_its_whole_main_thread(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    steps = [
        {"n": 0, "kind": "read", "status": "ok", "secs": 0.01},
        {"n": 1, "kind": "edit", "status": "ok", "secs": 0.02, "changed": {HOME: ["M a.py"]}},
    ]
    box, replay = Recorded(), replayed(steps)
    decided = {"turn": 2, "decided": "x is 2", "made": "unprompted"}
    model = ScriptedModel({"decisions": [decided]})
    line = prep_one(conn, root, tmp_path, box, model=model, replay=replay)
    assert "ok" in line, line
    assert box.snapshots == 1, "the session snapshot"
    assert replay.snapped == 0, "and no task snapshot after it: the session snapshot is the runs' image"

    status, snapshot_key, sandbox, host, reference = conn.execute(
        "select status, snapshot_key, sandbox, host, reference from session_prep "
        "where session_id = 's1' and version = %s",
        (prep.VERSION,),
    ).fetchone()
    assert status == "ok"
    # Its reference: every call of its main thread replayed, from where the session started, with none before.
    ran = json.loads(replay.files["/rerun/plan.json"])
    assert (ran["phase"], ran["cwd"], [s["kind"] for s in ran["steps"]]) == ("task", HOME, ["read", "edit"])
    (patch,) = reference["patches"]
    assert LocalBlobs(tmp_path / "blobs").get(patch["patch_blob"]) == PATCH.encode()
    assert {k: patch[k] for k in ("checkout", "branch", "from", "base", "files")} == {
        "checkout": HOME,
        "branch": "main",
        "from": "start",
        "base": "b" * 40,
        "files": ["a.py"],
    }
    assert (reference["empty"], reference["flags"]) == (None, [])
    assert reference["summary"]["steps"] == {"before": 0, "task": 2}
    kept_steps = LocalBlobs(tmp_path / "blobs").get(reference["steps_blob"]).decode().splitlines()
    assert [json.loads(line) for line in kept_steps] == [{"in_task": True, **s} for s in steps], "every step's record"
    made = conn.execute("select key, ref from tr_session_snapshots").fetchone()
    assert snapshot_key == made[0]
    # What a run starts from: the session snapshot, at the session's start, with no history above it.
    assert sandbox["snapshot"] == {"provider": "docker", "ref": made[1], "key": made[0]}
    assert sandbox["input"] == "read a.py"
    assert sandbox["history"] is None
    assert sandbox["harness"] == "claude-code"
    assert sandbox["cwd"] == "/Users/b/router"
    assert sandbox["checkouts"] == [{"path": "/Users/b/router", "repo": "acme/router", "base": commit}]
    assert "tests" not in sandbox, "no verifier picks them: the run guesses from the checkout"
    # What the simulated user sends after: every later message of the session.
    assert [m["user"] for m in host["replay"]] == ["now set x to 2"]
    assert (host["source"]["first_request_id"], host["source"]["last_request_id"]) == ("s1-r1", "s1-r2")
    assert host["prepared_by"] == f"session prep v{prep.VERSION}"

    # The developer's decisions, from the prod session's conversation, by the mining model: one call.
    (asked,) = model.asked
    assert asked["tool"] == "record_decisions"
    assert "[turn 1] USER: read a.py" in asked["context"][0] and "[turn 2] USER: now set x to 2" in asked["context"][0]
    kept = conn.execute("select decisions from session_prep where session_id = 's1'").fetchone()[0]
    assert kept == [{"id": "D1", **decided}]

    # Prepped once, for every study that runs it.
    assert study_db.claim_prep(conn, prep.VERSION) is None


def test_an_imported_session_is_prepped_from_the_turns_its_document_declares(conn, mirrors, tmp_path):  # noqa: F811
    """An import has no request rows: its developer's messages say which open a turn (`turnKind`), and its prep
    reads them as a captured session's rows (docs/internal/local-session-import.md, piece 9)."""
    root, commit = mirrors
    doc = talked(commit)
    doc["events"][0]["turnKind"] = doc["events"][2]["turnKind"] = "user"
    kept_in_a_study(conn, commit, doc, requests=False)
    line = prep_one(conn, root, tmp_path, Recorded())
    assert "ok" in line, line
    sandbox, host = conn.execute("select sandbox, host from session_prep").fetchone()
    assert sandbox["input"] == "read a.py"
    assert [m["user"] for m in host["replay"]] == ["now set x to 2"]
    assert (host["source"]["first_request_id"], host["source"]["last_request_id"]) == ("s1-r1", "s1-r2")


def test_a_prep_shows_each_step_as_it_starts_and_logs_each_as_it_finishes(conn, mirrors, tmp_path, monkeypatch, capsys):  # noqa: F811
    """What a developer sees of a prep while it runs (AL-274): the step it is on, written for its study's page as
    each starts, and in the worker's log each step as it finishes, with how long it took."""
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    written, note = [], study_db.note_prep_progress

    def noted(c, job, progress):
        note(c, job, progress)
        written.append(progress)

    monkeypatch.setattr(study_db, "note_prep_progress", noted)
    line = prep_one(conn, root, tmp_path, Recorded())
    assert "ok" in line, line
    steps = ["snapshot", "classify", "draft", "reference", "decisions"]
    assert list(dict.fromkeys(p["step"] for p in written)) == steps, "each step, in the order it takes them"
    assert all(isinstance(p["since"], float) for p in written), "when the step began"
    assert conn.execute("select progress ->> 'step', progress_at is not null from session_prep").fetchone() == (
        "decisions",
        True,
    ), "written to its row; what a finished prep last wrote stays, unread"

    logged = [ln for ln in capsys.readouterr().out.splitlines() if ln.startswith("session prep o1 s1: ")]
    assert [re.sub(r" took \d+\.\ds$", " took", ln) for ln in logged] == [
        "session prep o1 s1: session snapshot took",
        "session prep o1 s1: call classification took",
        "session prep o1 s1: draft took",
        "session prep o1 s1: reference replay took",
        "session prep o1 s1: decision list took",
    ]


class Clock:
    def __init__(self, *times):
        self.times = list(times)

    def __call__(self):
        return self.times.pop(0)


def test_each_prep_step_is_logged_with_how_long_it_took_and_a_failure_with_the_step_it_was_in():
    logged = []
    steps = prep.Steps("session prep o1 s1", clock=Clock(100.0, 342.25, 342.25, 412.5), log=logged.append)
    steps.step("snapshot")
    steps.step("classify")
    assert logged == ["session prep o1 s1: session snapshot took 242.2s"]
    assert steps.failed("classify-calls: the model is down") == (
        "session prep o1 s1: failed in the call classification after 70.2s (classify-calls: the model is down)"
    )


def test_a_preps_step_is_written_as_it_starts_then_on_a_timer_changed_or_not():
    """Every `PROGRESS_S` though nothing moved, as a run's is: one that stops coming says its worker has stopped."""
    written, enough = [], threading.Event()

    def write(p):
        written.append(p)
        if len(written) >= 3:
            enough.set()

    steps = prep.Steps("session prep o1 s1", write, clock=lambda: 100.0, log=lambda line: None)
    with steps.ticking(every=0.01):
        steps.step("reference")
        assert written[0] == {"step": "reference", "since": 100.0}
        assert enough.wait(5), "it went on writing"
    n = len(written)
    time.sleep(0.05)
    assert len(written) == n, "and stops once the prep is done"
    assert all(w == written[0] for w in written)


def test_a_preps_progress_write_that_fails_never_stops_the_prep():
    def write(p):
        raise psycopg.OperationalError("the database went away")

    steps = prep.Steps("session prep o1 s1", write, log=lambda line: None)
    with steps.ticking(every=0.01):
        steps.step("draft")
        time.sleep(0.03)


def test_a_background_tasks_event_is_no_message_of_the_simulated_users(conn, mirrors, tmp_path):  # noqa: F811
    """A row the gateway read before AL-213 holds a Claude Code background task's event as a developer's turn: a
    message that is only a reminder. It is not in the script, so the run asks for one agent run fewer."""
    root, commit = mirrors
    doc = talked(commit)
    event = "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nA background-task event.\n</system-reminder>"
    doc["events"][2:2] = [
        {"kind": "user", "requestId": "s1-rb", "ts": at(5), "blocks": [{"type": "text", "text": event}]},
        {"kind": "assistant", "ts": at(6), "blocks": [{"type": "text", "text": "The read finished."}]},
    ]
    kept_in_a_study(conn, commit, doc)
    requested(conn, ("s1-rb",))
    line = prep_one(conn, root, tmp_path, Recorded())
    assert "ok" in line, line
    host = conn.execute("select host from session_prep").fetchone()[0]
    assert [m["user"] for m in host["replay"]] == ["now set x to 2"]


PNG = b"\x89PNG\r\n\x1a\n the error"
JPEG = b"\xff\xd8\xff the fix"


def test_each_image_a_message_carried_is_kept_on_its_entry_from_the_request_that_sent_it(conn, mirrors, tmp_path):  # noqa: F811
    """The document marks an image by the sha256 of its bytes; the bytes are in the captured request that first
    carried the message, whatever its wire spells them as. A message of nothing but an image is still a turn: the
    simulated user has its entry, with its image and no text."""
    root, commit = mirrors
    blobs = LocalBlobs(tmp_path / "blobs")
    doc = talked(commit)
    png, jpeg, url = (
        {"type": "image", "mediaType": "image/png", "sha256": hashlib.sha256(PNG).hexdigest()},
        {"type": "image", "mediaType": "image/jpeg", "sha256": hashlib.sha256(JPEG).hexdigest()},
        {"type": "image"},  # sent by URL: no request holds it
    )
    doc["events"][2]["blocks"] += [png, url]
    doc["events"] += [
        {"kind": "user", "requestId": "s1-r3", "ts": at(20), "blocks": [jpeg]},
        {"kind": "assistant", "ts": at(21), "blocks": [{"type": "text", "text": "Fixed."}]},
    ]
    kept_in_a_study(conn, commit, doc)
    requested(conn, ("s1-r3",))
    b64 = lambda b: base64.b64encode(b).decode()  # noqa: E731
    sent = {  # each request as its client sent it: Claude Code's on Messages, another's on Responses
        "s1-r2": {"messages": [{"role": "user", "content": [
            {"type": "text", "text": "now set x to 2"},
            {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": b64(PNG)}},
        ]}]},
        "s1-r3": {"input": [{"type": "message", "role": "user", "content": [
            {"type": "input_image", "image_url": f"data:image/jpeg;base64,{b64(JPEG)}"},
        ]}]},
    }  # fmt: skip
    for rid, body in sent.items():
        conn.execute("update requests set request_blob = %s where id = %s", (blobs.put(json.dumps(body).encode()), rid))

    line = prep_one(conn, root, tmp_path, Recorded())
    assert "ok" in line, line
    sandbox, host = conn.execute("select sandbox, host from session_prep").fetchone()
    assert sandbox["input_attachments"] == [], "the first message carried none"
    assert [(m["user"], m["attachments"]) for m in host["replay"]] == [
        (
            "now set x to 2",
            [
                {"type": "image", "media_type": "image/png", "blob": png["sha256"]},
                {"type": "image", "media_type": None, "blob": None},
            ],
        ),
        ("", [{"type": "image", "media_type": "image/jpeg", "blob": jpeg["sha256"]}]),
    ]
    assert blobs.get(png["sha256"]) == PNG and blobs.get(jpeg["sha256"]) == JPEG


def test_the_instruction_files_claude_code_loaded_at_the_start_are_kept_from_the_first_request(conn, mirrors, tmp_path):  # noqa: F811
    """AL-269: the user's CLAUDE.md and auto-memory index never reach the gateway as files; the first request's
    instructions block is the only copy, so each is kept, with what it is, for every run to lay in."""
    root, commit = mirrors
    blobs = LocalBlobs(tmp_path / "blobs")
    kept_in_a_study(conn, commit, talked(commit))
    memory = "/Users/b/.claude/projects/-Users-b-router/memory/MEMORY.md"
    shown = (
        "<system-reminder>\nCodebase and user instructions are shown below. Be sure to adhere to these instructions."
        " IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written."
        "\n\nContents of /Users/b/.claude/CLAUDE.md (user's private global instructions for all projects):\n\nBe terse."
        f"\n\nContents of {memory} (user's auto-memory, persists across conversations):\n\n# Memory Index"
        "\n</system-reminder>\n"
    )
    body = {
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": shown}, {"type": "text", "text": "read a.py"}]}
        ]
    }
    conn.execute("update requests set request_blob = %s where id = 's1-r1'", (blobs.put(json.dumps(body).encode()),))

    line = prep_one(conn, root, tmp_path, Recorded())
    assert "ok" in line, line
    (sandbox,) = conn.execute("select sandbox from session_prep").fetchone()
    assert [(f["path"], f["kind"], blobs.get(f["blob"])) for f in sandbox["instructions"]] == [
        ("/Users/b/.claude/CLAUDE.md", "user", b"Be terse.\n"),
        (memory, "memory", b"# Memory Index\n"),
    ]


def test_a_session_a_task_would_be_dropped_for_is_kept_with_each_gate_as_a_flag(conn, mirrors, tmp_path):  # noqa: F811
    """A misfit read, a diverged step, unlanded lines and a call the replay can't take: each is recorded on the
    prep, which is ok, so we learn how often each happens over whole sessions."""
    root, commit = mirrors
    doc = talked(commit)
    # A subagent in a worktree of its own, after the edit: its Write is left out.
    doc["events"] += [
        {"kind": "assistant", "ts": "2025-10-29T10:00:12.000Z", "blocks": [{"type": "tool_use", "id": "c3"}]},
        {
            "kind": "assistant",
            "agentId": "ag1",
            "ts": "2025-10-29T10:00:13.000Z",
            "blocks": [{"type": "tool_use", "id": "c4"}],
        },
    ]
    doc["toolCalls"] += [
        {
            "id": "c3",
            "name": "Agent",
            "action": "task_spawn",
            "input": {"isolation": "worktree", "prompt": "try it elsewhere"},
            "result": {"raw": "done"},
            "ts": "2025-10-29T10:00:12.000Z",
        },
        {
            "id": "c4",
            "name": "Write",
            "action": "file_write",
            "input": {"file_path": "/elsewhere/b.py", "content": "b = 1\n"},
            "result": {"raw": "ok"},
            "ts": "2025-10-29T10:00:13.000Z",
        },
    ]
    doc["subagents"] = [{"agentId": "ag1", "toolUseId": "c3"}]
    kept_in_a_study(conn, commit, doc)
    # Ten lines no commit holds, and the session's first read not as the snapshot has the file.
    unlanded = "diff --git a/n.py b/n.py\n--- /dev/null\n+++ b/n.py\n@@ -0,0 +1,10 @@\n" + "".join(
        f"+n{i} = {i}\n" for i in range(10)
    )
    replay = replayed(
        [
            {"n": 0, "turn": 1, "kind": "read", "status": "diverged", "path": f"{HOME}/a.py", "why": "lines differ"},
            {"n": 1, "turn": 2, "kind": "edit", "status": "ok", "path": f"{HOME}/a.py"},
        ],
        patch=unlanded,
        files=("n.py",),
    )
    line = prep_one(conn, root, tmp_path, Recorded(), replay=replay)
    assert "ok" in line, line

    status, reference = conn.execute("select status, reference from session_prep").fetchone()
    assert status == "ok"
    assert [f["kind"] for f in reference["flags"]] == ["misfit", "diverged", "unlanded", "unreplayable"]
    assert reference["flags"][0]["steps"] == [
        {"n": 0, "turn": 1, "kind": "read", "path": f"{HOME}/a.py", "why": "lines differ"}
    ]
    assert reference["flags"][2]["lines"] == 10 and reference["flags"][2]["kept"] == 0
    assert reference["flags"][3]["calls"] == [
        {
            "turn": 2,
            "agent": "ag1",
            "tool": "Write",
            "why": "a subagent in a worktree of its own, which the wire doesn't place",
        }
    ]
    assert [p["files"] for p in reference["patches"]] == [["n.py"]]
    ran = json.loads(replay.files["/rerun/plan.json"])
    assert [s["tool"] for s in ran["steps"]] == ["Read", "Edit", "Agent"], "the rest still replays"


def test_a_session_whose_git_names_a_branch_its_snapshot_lacks_is_flagged_missing_ref(conn, mirrors, tmp_path):  # noqa: F811
    """826f2adf (the first study, S6) began "create a new worktree from the branch `classifier-not-enough-data`",
    which its snapshot lacked; every run of it stopped there. Its prep is ok, and says so, naming the branch."""
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    replay = replayed(
        [
            {
                "n": 0,
                "turn": 1,
                "kind": "shell",
                "status": "diverged",
                "rc": 128,
                "why": "exit 128; the recording succeeded",
                "command": "git worktree add ../router-ned classifier-not-enough-data",
                "out": "fatal: invalid reference: classifier-not-enough-data\n",
            },
            {"n": 1, "turn": 2, "kind": "edit", "status": "ok", "path": f"{HOME}/a.py"},
        ]
    )
    line = prep_one(conn, root, tmp_path, Recorded(), replay=replay)
    assert "ok" in line, line
    status, reference = conn.execute("select status, reference from session_prep").fetchone()
    assert status == "ok"
    (flag,) = [f for f in reference["flags"] if f["kind"] == "missing_ref"]
    assert flag["refs"] == ["classifier-not-enough-data"]
    assert [s["command"] for s in flag["steps"]] == ["git worktree add ../router-ned classifier-not-enough-data"]


def test_a_replay_that_cannot_finish_fails_the_prep_to_be_tried_again(conn, mirrors, tmp_path):  # noqa: F811
    """Not a gate: the sandbox broke, so nothing is known about the session yet."""
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    broken = ScriptedDriver([{"log-before.jsonl": json.dumps({"phase": "before", "prepare": []}) + "\n"}])
    line = prep_one(conn, root, tmp_path, Recorded(), replay=broken)
    assert re.match(r"session prep o1 s1: failed in the reference replay after \d+\.\ds \(", line), line
    status, error, reference = conn.execute("select status, error, reference from session_prep").fetchone()
    assert (status, reference) == ("failed", None)
    assert "driver failed before the task" in error
    assert study_db.claim_prep(conn, prep.VERSION) is not None, "tried again"


def test_a_session_whose_start_cannot_be_placed_fails_its_prep_saying_why(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    doc = talked(commit)
    doc["git"]["start"]["cwd"] = doc["project"]["cwd"] = "/Users/b/elsewhere"
    doc["git"]["start"].pop("commit")
    kept_in_a_study(conn, commit, doc)
    line = prep_one(conn, root, tmp_path, Recorded())
    assert "failed" in line
    status, error = conn.execute("select status, error from session_prep").fetchone()
    assert status == "failed" and "no mirrored repo" in error


def test_a_session_snapshot_that_cannot_be_made_fails_the_prep(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    broken = Recorded(answers=[("git tag -f start", Exec(1, "", "the install broke"))])
    line = prep_one(conn, root, tmp_path, broken)
    assert line.startswith("session prep o1 s1: failed in the session snapshot after "), line
    status, error = conn.execute("select status, error from session_prep").fetchone()
    assert status == "failed" and "session's snapshot" in error


def test_a_prep_waiting_on_another_workers_session_snapshot_is_handed_back(conn, mirrors, tmp_path, monkeypatch):  # noqa: F811
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    monkeypatch.setattr(worker.db, "claim_session_snapshot", lambda *a, **k: False)
    monkeypatch.setattr(worker.db, "session_snapshot", lambda *a, **k: ("running", None, []))
    line = prep_one(conn, root, tmp_path, Recorded())
    assert worker.WAITING in line, "the line the loop reads as handed back to wait (`worker.run`)"
    assert conn.execute("select status, attempts from session_prep").fetchall() == [("queued", 0)], (
        "still waiting, no attempt spent"
    )


@pytest.mark.parametrize("busy", ["snapshot", "reference"])
def test_a_prep_the_daemon_does_not_answer_is_handed_back(conn, mirrors, tmp_path, monkeypatch, busy):  # noqa: F811
    """The provider's failure, not the prep's (AL-291): neither the prep nor its session's snapshot spends an attempt
    on it, and the next claim makes it from the start."""
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    start = Provider.start

    def unanswered(self, image, *, network=False, **kw):
        if network == (busy == "snapshot"):  # the snapshot is made with network, the reference replayed without
            raise SandboxUnavailable(f"docker did not answer the start of {image} within 600 s: Read timed out.")
        return start(self, image, network=network, **kw)

    monkeypatch.setattr(Provider, "start", unanswered)
    line = prep_one(conn, root, tmp_path, Recorded())
    assert worker.WAITING in line, line
    assert conn.execute("select status, attempts from session_prep").fetchall() == [("queued", 0)]

    monkeypatch.setattr(Provider, "start", start)
    assert prep_one(conn, root, tmp_path, Recorded()) == "session prep o1 s1: ok"
    assert conn.execute("select status, attempts from session_prep").fetchall() == [("ok", 1)]
    assert conn.execute("select status, attempts from tr_session_snapshots").fetchall() == [("ok", 1)]


def test_picking_resolves_a_sessions_start_against_the_mirror(conn, mirrors):  # noqa: F811
    """What picking keeps a touched session on: its start places in the
    organization's mirror, as its prep's will."""
    from tuneloop_mining.start import StartError

    root, commit = mirrors
    good = talked(commit)
    lost = talked(commit)
    lost["git"]["start"]["cwd"] = lost["project"]["cwd"] = "/Users/b/elsewhere"
    lost["git"]["start"].pop("commit")
    stored(conn, good)
    conn.execute(
        "insert into sessions (org_id, session_id, source, first_request_at, last_request_at) "
        "values ('o1', 's2', 'claude-code', now(), now())"
    )
    import gzip
    import json

    conn.execute(
        "insert into session_blobs (org_id, session_id, gz) values ('o1', 's2', %s)",
        (gzip.compress(json.dumps(lost).encode()),),
    )
    resolve = worker.start_resolver(conn, GitHub(), worker.Settings(database_url=URL, mirror_dir=str(root)))
    resolve("o1", "s1")
    with pytest.raises(StartError, match="no mirrored repo"):
        resolve("o1", "s2")
    with pytest.raises(StartError, match="gone"):
        resolve("o1", "s-missing")


def test_the_whole_main_thread_is_one_candidate():
    """The span `draft.draft` is asked for: from the session's first turn to its last."""
    from tuneloop_mining.session import Document

    doc = Document(talked("a" * 40))
    cand = prep.candidate(doc, {"s1-r1", "s1-r2"}, "s1")
    assert (cand.agent_id, cand.first_request_id, cand.last_request_id, cand.turns) == ("main", "s1-r1", "s1-r2", 2)


WEB = "/Users/b/projects/web"
WEB_PATCH = (
    "diff --git a/src/agent.py b/src/agent.py\n--- a/src/agent.py\n+++ b/src/agent.py\n"
    "@@ -2 +2 @@\n-    return 1\n+    return 2\n"
)


def web_mirror(root, texts=("def agent():\n    return 1\n",)):
    """acme/web beside acme/router in the organization's mirrors: `src/agent.py` at each of `texts` in turn, a
    commit a day, all before the session; the last commit."""
    import os
    import subprocess

    work = root.parent / "web-work"
    (work / "src").mkdir(parents=True)
    run = lambda *a, env=None: subprocess.run(["git", *a], check=True, capture_output=True, text=True, env=env)  # noqa: E731
    run("-C", str(work), "init", "-q", "-b", "main")
    for n, text in enumerate(texts):
        (work / "src" / "agent.py").write_text(text)
        when = f"2025-10-{28 - len(texts) + 1 + n}T10:00:00Z"
        env = {**os.environ, "GIT_AUTHOR_DATE": when, "GIT_COMMITTER_DATE": when}
        run("-C", str(work), "add", "-A")
        run("-C", str(work), "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", f"web {n}", env=env)
    run("clone", "-q", "--bare", str(work), str(root / "o1" / "acme" / "web.git"))
    return run("-C", str(work), "rev-parse", "HEAD").stdout.strip()


def ported(commit):
    """A session in acme/router that ports acme/web's agent with a script, then changes acme/web too."""
    doc = talked(commit)
    script = (
        f"cd {HOME} && python3 - <<'EOF'\nsrc = open('{WEB}/src/agent.py').read()\nopen('port.py', 'w').write(src)\nEOF"
    )
    doc["toolCalls"] = [
        {
            "id": "c1",
            "name": "Bash",
            "action": "shell",
            "input": {"command": script},
            "result": {"raw": ""},
            "ts": at(2),
        },
        {
            "id": "c2",
            "name": "Edit",
            "action": "file_write",
            "input": {"file_path": f"{WEB}/src/agent.py", "old_string": "return 1", "new_string": "return 2"},
            "result": {"raw": "ok"},
            "ts": at(11),
        },
    ]
    return doc


def test_a_session_that_reads_and_changes_another_mirrored_repo_has_it_everywhere_its_runs_look(
    conn, mirrors, tmp_path
):  # noqa: F811
    """AL-223, d2d481d9 (PR #119): the session's other mirrored repo is a checkout in its snapshot, at the session's
    path for it, so the script that reads it replays, the edits to it land in its own patch, labelled with its repo
    and checked against its mirror, and a run's sandbox and environment agent take its paths as the project's."""
    root, commit = mirrors
    web_commit = web_mirror(root)
    kept_in_a_study(conn, commit, ported(commit))
    port = "diff --git a/port.py b/port.py\n--- /dev/null\n+++ b/port.py\n@@ -0,0 +1 @@\n+def agent():\n"
    replay = replayed(patch=port, files=("port.py",))
    task = replay.phases[1]
    done = json.loads(task["task.json"])
    done["patches"] = [
        {**done["patches"][0], "repo": "acme/router"},
        {"repo": "acme/web", "checkout": WEB, "branch": "main", "from": "start", "base": web_commit}
        | {"files": ["src/agent.py"], "file": "patch-1.patch"},
    ]
    task["task.json"], task["patch-1.patch"] = json.dumps(done), WEB_PATCH
    box = Recorded()
    model = ScriptedModel({"calls": [{"id": "c1", "outside": False, "kind": "none"}]}, NO_DECISIONS)
    line = prep_one(conn, root, tmp_path, box, model=model, replay=replay)
    assert "ok" in line, line

    # The snapshot: both repos, each at its path.
    assert {f"{HOME}/<tar>", f"{WEB}/<tar>"} <= set(box.files)
    (kept,) = conn.execute("select checkouts from tr_session_snapshots").fetchone()
    assert kept == [
        {"path": HOME, "repo": "acme/router", "commit": commit},
        {"path": WEB, "repo": "acme/web", "commit": web_commit},
    ]
    # Classify-calls took acme/web as part of the project.
    assert WEB in model.asked[0]["prompt"] + "".join(model.asked[0]["context"])
    # The reference: the script replays as a shell step, both checkouts reset to where they stood.
    ran = json.loads(replay.files["/rerun/plan.json"])
    assert [s["kind"] for s in ran["steps"]] == ["shell", "edit"]
    assert [(c["path"], c["repo"], c["reset_to"]) for c in ran["checkouts"]] == [
        (HOME, "acme/router", commit),
        (WEB, "acme/web", web_commit),
    ]
    status, sandbox, reference = conn.execute("select status, sandbox, reference from session_prep").fetchone()
    assert status == "ok"
    assert [(p["repo"], p["checkout"], p["files"]) for p in reference["patches"]] == [
        ("acme/router", HOME, ["port.py"]),
        ("acme/web", WEB, ["src/agent.py"]),
    ]
    web_patch = reference["patches"][1]
    assert LocalBlobs(tmp_path / "blobs").get(web_patch["patch_blob"]) == WEB_PATCH.encode()
    assert web_patch["evidence"]["lines"] == 2, "checked against acme/web's mirror, which has the file"
    # A run's sandbox: both checkouts, each with its own repo.
    assert sandbox["checkouts"] == [
        {"path": HOME, "repo": "acme/router", "base": commit},
        {"path": WEB, "repo": "acme/web", "base": web_commit},
    ]
    assert not any(f["kind"] == "unmirrored_repo" for f in reference["flags"])


def test_a_session_that_ran_git_in_a_repo_no_mirror_holds_is_flagged_and_its_reads_stay_outside(
    conn, mirrors, tmp_path
):  # noqa: F811
    root, commit = mirrors
    doc = talked(commit)
    doc["toolCalls"][0] = {
        "id": "c1",
        "name": "Bash",
        "action": "shell",
        "input": {"command": "git -C /Users/b/secret log --oneline -1 && cat /Users/b/secret/notes.md"},
        "result": {"raw": "abc1234 notes\nthe plan\n"},
        "ts": at(2),
    }
    kept_in_a_study(conn, commit, doc)
    box = Recorded()
    outside = {"id": "c1", "outside": True, "kind": "outside-files", "what": "/Users/b/secret/notes.md"}
    line = prep_one(conn, root, tmp_path, box, model=ScriptedModel({"calls": [outside]}, NO_DECISIONS))
    assert "ok" in line, line
    assert not any("/Users/b/secret" in f for f in box.files)
    sandbox, reference = conn.execute("select sandbox, reference from session_prep").fetchone()
    assert [c["path"] for c in sandbox["checkouts"]] == [HOME]
    (flag,) = [f for f in reference["flags"] if f["kind"] == "unmirrored_repo"]
    assert flag["folders"] == ["/Users/b/secret"]
    assert "/Users/b/secret" in flag["why"]
    host = conn.execute("select host from session_prep").fetchone()[0]
    assert [(c["tool_id"], c["kind"]) for c in host["captured_calls"]] == [("c1", "outside-files")], "a recorded read"


def test_another_repo_starts_where_the_sessions_reads_of_it_fit_in_its_snapshot_reference_and_runs(
    conn, mirrors, tmp_path
):  # noqa: F811
    """The developer's copy of the other repo was behind its default branch: the session's Read of it shows the
    older file. It is checked out there in the snapshot, which the reference and every run start from alike."""
    root, commit = mirrors
    web_mirror(root, texts=("def agent():\n    return 1\n", "def agent():\n    return 'newer'\n"))
    older = subprocess_out(root / "o1" / "acme" / "web.git", "rev-parse", "main~1")
    doc = talked(commit)
    doc["toolCalls"][0] = {
        "id": "c1",
        "name": "Read",
        "action": "file_read",
        "input": {"file_path": f"{WEB}/src/agent.py"},
        "result": {"raw": "1\tdef agent():\n2\t    return 1\n"},
        "ts": at(2),
    }
    kept_in_a_study(conn, commit, doc)
    replay = replayed()
    line = prep_one(conn, root, tmp_path, Recorded(), model=ScriptedModel(NO_DECISIONS), replay=replay)
    assert "ok" in line, line
    (kept,) = conn.execute("select checkouts from tr_session_snapshots").fetchone()
    assert kept[1] == {"path": WEB, "repo": "acme/web", "commit": older}
    ran = json.loads(replay.files["/rerun/plan.json"])
    assert [(c["path"], c["reset_to"]) for c in ran["checkouts"]][1] == (WEB, older)
    sandbox = conn.execute("select sandbox from session_prep").fetchone()[0]
    assert sandbox["checkouts"][1] == {"path": WEB, "repo": "acme/web", "base": older}


def test_a_gitignored_file_the_session_read_whole_is_recorded_for_its_runs_and_its_reference_starts_with_it(
    conn, mirrors, tmp_path
):  # noqa: F811
    """AL-235: the session opens by reading a handoff in its checkout's gitignored `.claude/`, which a snapshot made
    from git lacks. That read is recorded for the runs (each lays the file in, `stand_ins.make`), and the reference
    starts with the file, as the session did. a.py, which git has, is the snapshot's."""
    root, commit = mirrors
    handoff = f"{HOME}/.claude/x/HANDOFF.md"
    doc = talked(commit)
    doc["events"][1]["blocks"].insert(0, {"type": "tool_use", "id": "c0"})
    doc["toolCalls"].insert(
        0,
        {
            "id": "c0",
            "name": "Read",
            "action": "file_read",
            "input": {"file_path": handoff},
            "result": {"raw": "1\t# Handoff\n2\tset x to 2\n"},
            "ts": at(2),
        },
    )
    kept_in_a_study(conn, commit, doc)
    replay = replayed()
    line = prep_one(conn, root, tmp_path, Recorded(), model=ScriptedModel(NO_DECISIONS), replay=replay)
    assert "ok" in line, line
    host = conn.execute("select host from session_prep").fetchone()[0]
    assert [(c["tool_id"], c["kind"]) for c in host["captured_calls"]] == [("c0", "outside-files")]
    before, task = replay.plans
    assert before["files"] == {handoff: "# Handoff\nset x to 2\n"}, "laid in once the checkouts are reset"
    assert "files" not in task


WORKTREE = f"{HOME}/.claude/worktrees/x"


@pytest.mark.parametrize(
    "made",
    [
        {
            "name": "Bash",
            "action": "shell",
            "input": {"command": "git worktree add .claude/worktrees/x -b x origin/main"},
            "result": {"raw": "Preparing worktree (new branch 'x')\nHEAD is now at 1234567 c\n"},
        },
        {
            "name": "EnterWorktree",
            "action": "other",
            "input": {"name": "x"},
            "result": {
                "raw": f"Created worktree at {WORKTREE} on branch worktree-x. The session is now working in it."
            },
        },
    ],
    ids=["git worktree add", "EnterWorktree"],
)
def test_a_file_in_a_worktree_the_session_made_inside_its_checkout_is_not_laid_in(conn, mirrors, tmp_path, made):  # noqa: F811
    """AL-242, 4f88c181's shape: the session makes a worktree under its checkout's gitignored `.claude/`, then reads
    a file there whole. Git lacks it at main's start commit, but the session's worktree made it: laid in, the folder
    would be there before the session's `git worktree add`, which then fails. The handoff it read first is still
    laid in (AL-235)."""
    root, commit = mirrors
    handoff = f"{HOME}/.claude/experiments/y/HANDOFF.md"
    doc = talked(commit)
    doc["events"][1]["blocks"][:0] = [{"type": "tool_use", "id": i} for i in ("c0", "w1", "w2")]
    doc["toolCalls"][:0] = [
        {
            "id": "c0",
            "name": "Read",
            "action": "file_read",
            "input": {"file_path": handoff},
            "result": {"raw": "1\t# Handoff\n2\tset x to 2\n"},
            "ts": at(2),
        },
        {"id": "w1", **made, "ts": at(2)},
        {
            "id": "w2",
            "name": "Read",
            "action": "file_read",
            "input": {"file_path": f"{WORKTREE}/a.py"},
            "result": {"raw": "1\tx = 1\n"},
            "ts": at(2),
        },
    ]
    kept_in_a_study(conn, commit, doc)
    replay = replayed()
    line = prep_one(conn, root, tmp_path, Recorded(), model=ScriptedModel(NO_DECISIONS), replay=replay)
    assert "ok" in line, line
    host = conn.execute("select host from session_prep").fetchone()[0]
    assert [(c["tool_id"], c["kind"]) for c in host["captured_calls"]] == [("c0", "outside-files")]
    before, _ = replay.plans
    assert before["files"] == {handoff: "# Handoff\nset x to 2\n"}, "nothing of the session's worktree"


def test_git_lacks_a_file_only_where_its_checkouts_mirror_holds_the_commit_and_not_the_file(mirrors):  # noqa: F811
    """What the draft records a checkout's reads of (AL-235): a.py is in the commit; a handoff is not. Of a checkout
    whose commit the mirror lacks nothing is known, so nothing there is taken for a file git lacks."""
    from tuneloop_mining.mirror import Mirror
    from tuneloop_mining.start import Checkout

    root, commit = mirrors
    mirror = Mirror(root / "o1" / "acme" / "router.git")
    at = lambda path, sha: Checkout(path, path, "acme/router", sha, "main", "/Users/b", "t", False, mirror=mirror)  # noqa: E731
    untracked = prep.untracked_of(at(HOME, commit), [at("/Users/b/gone", "0" * 40)])
    assert untracked(f"{HOME}/.claude/x/HANDOFF.md")
    assert not untracked(f"{HOME}/a.py")
    assert not untracked("/Users/b/gone/.claude/HANDOFF.md"), "its commit is unknown here"
    assert not untracked("/Users/b/notes.md"), "in no checkout"


def subprocess_out(repo, *args):
    import subprocess

    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout.strip()


SIBLING = "/Users/b/router-x"


def branch_in_router(root, name):
    """Branch `name` in acme/router's mirror, one commit from main, dated the day before the session; that commit."""
    import os
    import subprocess

    work = root.parent / f"{name}-work"
    run = lambda *a, env=None: subprocess.run(["git", *a], check=True, capture_output=True, text=True, env=env)  # noqa: E731
    run("clone", "-q", str(root / "o1" / "acme" / "router.git"), str(work))
    run("-C", str(work), "checkout", "-q", "-b", name)
    (work / "a.py").write_text("x = 'on the branch'\n")
    env = {**os.environ, "GIT_AUTHOR_DATE": "2025-10-28T10:00:00Z", "GIT_COMMITTER_DATE": "2025-10-28T10:00:00Z"}
    run("-C", str(work), "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", name, env=env)
    run("-C", str(work), "push", "-q", "origin", name)
    return run("-C", str(work), "rev-parse", "HEAD").stdout.strip()


def in_a_sibling(commit):
    """26abd7a1's shape: a session that started in the main checkout and worked in a sibling worktree of it, which an
    earlier session made, on branch `x` (its `git status` there says so, and its push names the start's repo)."""
    doc = talked(commit)
    doc["toolCalls"] = [
        {
            "id": "c1",
            "name": "Bash",
            "action": "shell",
            "input": {"command": f"cd {SIBLING} && git status && git push"},
            "result": {"raw": "On branch x\nnothing to commit, working tree clean\nTo github.com:acme/router.git\n"},
            "ts": at(2),
        },
        {
            "id": "c2",
            "name": "Edit",
            "action": "file_write",
            "input": {"file_path": f"{SIBLING}/a.py", "old_string": "on the branch", "new_string": "edited"},
            "result": {"raw": "ok"},
            "ts": at(11),
        },
    ]
    return doc


def test_a_session_that_worked_in_a_sibling_worktree_of_its_repo_has_it_everywhere_its_runs_look(
    conn, mirrors, tmp_path
):  # noqa: F811
    """AL-230, 26abd7a1 (PR #141): the sibling worktree the session worked in is a worktree of the start's checkout in
    its snapshot, on its branch where it stood when the session started, so the reference resets it there and replays
    its edits there, a run's sandbox has it as a checkout of the start's repo, and nothing is flagged `unmirrored_repo`.
    Classify-calls takes its paths as the project's: nothing there is asked about."""
    root, commit = mirrors
    x = branch_in_router(root, "x")
    kept_in_a_study(conn, commit, in_a_sibling(commit))
    box, replay = Recorded(), replayed()
    model = ScriptedModel(NO_DECISIONS)
    line = prep_one(conn, root, tmp_path, box, model=model, replay=replay)
    assert "ok" in line, line
    assert [a["tool"] for a in model.asked] == ["record_decisions"], (
        "no call asked about: the worktree is the project's"
    )

    # The snapshot: the start's checkout laid in, and the worktree made from it, on `x`.
    assert set(box.files) == {f"{HOME}/<tar>"}
    assert f"git -C {HOME} worktree add -q -B x {SIBLING} {x}" in box.commands
    (kept,) = conn.execute("select checkouts from tr_session_snapshots").fetchone()
    assert kept == [
        {"path": HOME, "repo": "acme/router", "commit": commit},
        {"path": SIBLING, "repo": "acme/router", "commit": x},
    ]
    # The reference: both reset to where they stood, the edit made in the worktree.
    ran = json.loads(replay.files["/rerun/plan.json"])
    assert [(c["path"], c["reset_to"]) for c in ran["checkouts"]] == [(HOME, commit), (SIBLING, x)]
    assert [(s["kind"], s.get("path")) for s in ran["steps"]] == [("shell", None), ("edit", f"{SIBLING}/a.py")]
    sandbox, reference = conn.execute("select sandbox, reference from session_prep").fetchone()
    assert sandbox["checkouts"] == [
        {"path": HOME, "repo": "acme/router", "base": commit},
        {"path": SIBLING, "repo": "acme/router", "base": x},
    ]
    assert not any(f["kind"] == "unmirrored_repo" for f in reference["flags"])


def with_recipe(conn, status, image_ref=None, repo="acme/router", install="make deps\n"):
    """A version of a repo's sandbox recipe for the organization's provider and the base image (AL-289)."""
    from tuneloop_mining import recipe

    v = recipe.save(
        conn, "o1", repo, dockerfile="ARG BASE\nFROM ${BASE}\n", install=install, read_at="c" * 40,
        written_by="agent", provider="docker", base_image="base:1",
    )  # fmt: skip
    conn.execute(
        "update sandbox_recipes set status = %s, image_ref = %s where org_id = 'o1' and repo = %s and version = %s",
        (status, image_ref, repo, v),
    )
    return v


class Starting(Provider):
    """The prep's provider, saying what each sandbox started from."""

    started: list

    def start(self, image, *, network=False, limits=None, labels=None):
        self.started.append(image)
        return super().start(image, network=network)


def test_a_session_snapshot_starts_from_its_repos_image_and_runs_its_script(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    with_recipe(conn, "ready", "sha256:router-image")
    with_recipe(conn, "ready", "sha256:other-image", repo="acme/other", install="go mod download\n")
    box, started = Recorded(), []
    Starting.started = started
    job = study_db.claim_prep(conn, prep.VERSION)
    settings = worker.Settings(database_url=URL, mirror_dir=str(root), base_image="base:1", gateway_url="http://gw")
    line = worker.prep_one(
        conn, job, settings, GitHub(), LocalBlobs(tmp_path / "blobs"), ConfigKey.from_hex(KEY_HEX),
        provider_of=lambda setup, key: Starting(box), model_of=lambda s, k, st: ScriptedModel(NO_DECISIONS),
    )  # fmt: skip
    assert "ok" in line, line
    assert started[0] == "sha256:router-image", "the session snapshot is made on its repo's image, not another repo's"
    script = next(c for c in box.commands if "git tag -f start" in c)
    assert "make deps" in script and "npm" not in script, "the recipe's script for its repo, not the rules"
    keyed = conn.execute("select key from tr_session_snapshots").fetchone()[0]
    assert keyed != worker._session_key(worker.db.setup(conn, "o1"), "base:1", *_start_of(conn, root, commit)), (
        "a snapshot made on another image, with another script, is another snapshot"
    )


def _start_of(conn, root, commit):
    from tuneloop_mining import image
    from tuneloop_mining.mirror import Mirrors
    from tuneloop_mining.session import Document, unix
    from tuneloop_mining.start import resolve

    raw = worker.db.document(conn, "o1", "s1")
    doc = Document(raw)
    started = unix(raw.get("startedAt")) or doc.calls[0].ts
    start = resolve(doc, Mirrors(root, "o1", None), started)
    return start, image.tips_at(start.mirror, started)


def test_a_prep_made_while_a_version_is_built_uses_the_last_one_built_or_the_rules(conn, mirrors, tmp_path):  # noqa: F811
    """A prep claimed while its repo's recipe is being built (one kept before 066, with no repo to wait on:
    `study_db.claim_prep`) goes ahead on the last version built, or on the base image with the rules."""
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    with_recipe(conn, "running")
    box, started = Recorded(), []
    Starting.started = started
    job = study_db.claim_prep(conn, prep.VERSION)
    settings = worker.Settings(database_url=URL, mirror_dir=str(root), base_image="base:1", gateway_url="http://gw")
    line = worker.prep_one(
        conn, job, settings, GitHub(), LocalBlobs(tmp_path / "blobs"), ConfigKey.from_hex(KEY_HEX),
        provider_of=lambda setup, key: Starting(box), model_of=lambda s, k, st: ScriptedModel(NO_DECISIONS),
    )  # fmt: skip
    assert "ok" in line, line
    assert started[0] == "base:1" and box.snapshots == 1
    assert not any("make deps" in c for c in box.commands), "the rules' installs: the version isn't ready"


def test_a_prep_goes_ahead_on_the_base_image_when_its_repos_version_failed(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    with_recipe(conn, "failed")
    box, started = Recorded(), []
    Starting.started = started
    job = study_db.claim_prep(conn, prep.VERSION)
    settings = worker.Settings(database_url=URL, mirror_dir=str(root), base_image="base:1", gateway_url="http://gw")
    line = worker.prep_one(
        conn, job, settings, GitHub(), LocalBlobs(tmp_path / "blobs"), ConfigKey.from_hex(KEY_HEX),
        provider_of=lambda setup, key: Starting(box), model_of=lambda s, k, st: ScriptedModel(NO_DECISIONS),
    )  # fmt: skip
    assert "ok" in line, line
    assert started[0] == "base:1"
    assert not any("make deps" in c for c in box.commands), "the rules' installs, as with no recipe"


def test_decision_extraction_model_error_falls_back_to_empty_list(conn, mirrors, tmp_path, capsys):  # noqa: F811
    """AL-326: a non-transient ModelError from decision extraction logs a warning and finishes prep with []."""
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    model = ScriptedModel(ModelError("called record_decisions with invalid input"))
    line = prep_one(conn, root, tmp_path, Recorded(), model=model)
    assert "ok" in line, line
    status, decisions = conn.execute(
        "select status, decisions from session_prep where session_id = 's1' and version = %s",
        (prep.VERSION,),
    ).fetchone()
    assert (status, decisions) == ("ok", [])
    assert "decision list skipped" in capsys.readouterr().out


def test_decision_extraction_unavailable_still_fails_prep_for_retry(conn, mirrors, tmp_path):  # noqa: F811
    """AL-326: transient Unavailable (429/5xx/unreachable) still fails prep so it retries rather than caching []."""
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    model = ScriptedModel(Unavailable("503: overloaded"))
    line = prep_one(conn, root, tmp_path, Recorded(), model=model)
    assert "failed" in line, line
    status, error = conn.execute(
        "select status, error from session_prep where session_id = 's1' and version = %s",
        (prep.VERSION,),
    ).fetchone()
    assert status == "failed" and "503: overloaded" in error
