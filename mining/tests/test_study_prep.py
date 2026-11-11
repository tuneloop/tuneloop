"""A kept session's prep (docs/studies.md, "From a kept session to its runs"):
its session snapshot, made as task mining makes one, `draft.draft` over its
whole main thread, frozen into the halves a run reads, and its reference: the
whole main thread replayed from the session snapshot. Real Postgres and git; a
scripted sandbox and mining model."""

import base64
import hashlib
import json

import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_outside import Scripted as ScriptedModel
from test_snapshot import Scripted as ScriptedDriver
from test_worker import KEY_HEX, GitHub, at, document, mirrors, requested, stored, with_mining_model  # noqa: F401
from tuneloop_mining import worker
from tuneloop_mining.blobs import LocalBlobs
from tuneloop_mining.sandbox.base import Exec, Recorded
from tuneloop_mining.sealed import ConfigKey
from tuneloop_mining.study import db as study_db
from tuneloop_mining.study import prep

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def kept_in_a_study(conn, commit, doc=None):  # noqa: F811
    """Session s1 kept by a live study, with its document, its turns' requests and a mining model chosen."""
    seed(conn, sessions=())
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
        model_of=lambda setup, key, settings, dataset: model or ScriptedModel(NO_DECISIONS),
    )


def test_a_kept_session_is_prepped_from_its_session_snapshot_over_its_whole_main_thread(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    box, replay = Recorded(), replayed()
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
    assert asked["tool"] == "decisions"
    assert "[turn 1] USER: read a.py" in asked["context"][0] and "[turn 2] USER: now set x to 2" in asked["context"][0]
    kept = conn.execute("select decisions from session_prep where session_id = 's1'").fetchone()[0]
    assert kept == [{"id": "D1", **decided}]

    # Prepped once, for every study that runs it.
    assert study_db.claim_prep(conn, prep.VERSION) is None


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
    assert "failed" in line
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
    assert "failed" in line
    status, error = conn.execute("select status, error from session_prep").fetchone()
    assert status == "failed" and "session's snapshot" in error


def test_a_prep_waiting_on_another_workers_session_snapshot_is_handed_back(conn, mirrors, tmp_path, monkeypatch):  # noqa: F811
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    monkeypatch.setattr(worker.db, "claim_session_snapshot", lambda *a, **k: False)
    monkeypatch.setattr(worker.db, "session_snapshot", lambda *a, **k: ("running", None, []))
    line = prep_one(conn, root, tmp_path, Recorded())
    assert "waiting" in line
    assert conn.execute("select status, attempts from session_prep").fetchall() == [("queued", 0)], (
        "still waiting, no attempt spent"
    )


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
