"""One claimed task through the whole service: document, start, session
snapshot, plan, run, gates, rows. Real Postgres and git; a scripted sandbox."""

import gzip
import json
import os
import shutil
import subprocess

import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_snapshot import Scripted
from tuneloop_mining import db, worker
from tuneloop_mining.blobs import LocalBlobs
from tuneloop_mining.sandbox.base import Exec, Recorded

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def git(d, *a):
    env = {**os.environ, "GIT_AUTHOR_DATE": "1761700000 +0000", "GIT_COMMITTER_DATE": "1761700000 +0000"}
    return subprocess.run(["git", "-C", str(d), *a], capture_output=True, text=True, check=True, env=env).stdout.strip()


def at(second):
    return f"2025-10-29T10:00:{second:02d}.000Z"  # after the repo's one commit


@pytest.fixture
def mirrors(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    (work / "a.py").write_text("x = 1\n")
    git(work, "add", "-A")
    git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "one")
    (tmp_path / "mirrors" / "o1" / "acme").mkdir(parents=True)
    git(tmp_path, "clone", "-q", "--bare", str(work), str(tmp_path / "mirrors" / "o1" / "acme" / "router.git"))
    return tmp_path / "mirrors", git(work, "rev-parse", "HEAD")


def document(commit):
    return {
        "source": "claude-code",
        "sessionId": "s1",
        "startedAt": at(0),
        "project": {"cwd": "/Users/b/router"},
        "git": {
            "start": {
                "source": "claude_code_git_status",
                "cwd": "/Users/b/router",
                "branch": "main",
                "commit": commit[:7],
            }
        },
        "events": [
            {"kind": "user", "requestId": "s1-r1", "ts": at(1), "blocks": []},
            {"kind": "assistant", "ts": at(2), "blocks": [{"type": "tool_use", "id": "c1"}]},
            {"kind": "user", "requestId": "s1-r2", "ts": at(10), "blocks": []},
            {"kind": "assistant", "ts": at(11), "blocks": [{"type": "tool_use", "id": "c2"}]},
        ],
        "toolCalls": [
            {
                "id": "c1",
                "name": "Read",
                "action": "file_read",
                "input": {"file_path": "/Users/b/router/a.py"},
                "result": {"raw": "1\tx = 1\n"},
                "ts": at(2),
            },
            {
                "id": "c2",
                "name": "Edit",
                "action": "file_write",
                "input": {"file_path": "/Users/b/router/a.py", "old_string": "x = 1", "new_string": "x = 2"},
                "result": {"raw": "ok"},
                "ts": at(11),
            },
        ],
    }


def stored(conn, doc):  # noqa: F811
    conn.execute(
        "insert into sessions (org_id, session_id, source, first_request_at, last_request_at) "
        "values ('o1', 's1', 'claude-code', now(), now())"
    )
    conn.execute(
        "insert into session_blobs (org_id, session_id, gz) values ('o1', 's1', %s)",
        (gzip.compress(json.dumps(doc).encode()),),
    )


def test_an_imported_session_opens_its_turns_where_its_document_says(conn):  # noqa: F811
    # No request rows: an import names its turns on the developer's messages (`turnKind`).
    doc = document("a" * 40)
    doc["events"][0]["turnKind"] = "user"
    doc["events"][2]["turnKind"] = "subagent"
    doc["events"].append({"kind": "user", "requestId": "s1-r1", "ts": at(12), "blocks": []})  # joins s1-r1's turn
    assert worker._openings(conn, "o1", worker.Document(doc)) == {"s1-r1", "s1-r2"}
    assert worker._openings(conn, "o1", worker.Document(document("a" * 40))) == set()


def test_a_study_that_labels_nothing_counts_a_sessions_turns_from_its_document(conn):  # noqa: F811
    """Models alone against a one-model baseline: picking reads the main thread's turns as prep does, an import's
    from what its document declares."""
    seed(conn, sessions=())
    count = worker.turn_counter(conn)
    assert count("o1", "s1") == 0, "no document"
    doc = document("a" * 40)
    doc["events"][0]["blocks"] = doc["events"][2]["blocks"] = [{"type": "text", "text": "go"}]
    doc["events"][0]["turnKind"] = doc["events"][2]["turnKind"] = "user"
    stored(conn, doc)
    assert count("o1", "s1") == 2


class GitHub:
    def sync(self, org):
        pass

    def token(self, org):
        return None


def test_a_claimed_task_ends_as_a_snapshot_row(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    seed(conn, sessions=("s1",))
    stored(conn, document(commit))
    for rid in ("s1-r1", "s1-r2"):
        conn.execute(
            "insert into requests (id, org_id, turn_kind, received_at, key_prefix, provider_id, upstream, "
            "model_upstream, path, stream, status, duration_ms, usage_source, request_bytes, response_bytes, "
            "record) values (%s, 'o1', 'user', now(), 'k', 'p', 'u', 'm', '/v1/messages', false, 200, 1, "
            "'gateway', 1, 1, '{}')",
            (rid,),
        )

    before = {
        "log-before.jsonl": json.dumps({"phase": "before", "prepare": []}) + "\n",
        "before.json": json.dumps({"cwd": "/Users/b/router"}),
        "state.json": json.dumps({"checkouts": {}, "outside": [], "skipped": []}),
    }
    task = {
        "log-task.jsonl": json.dumps({"phase": "task"}) + "\n",
        "task.json": "{}",
        "ended.json": json.dumps({"a.py": "x = 2\n"}),
        "reference.patch": "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n",
    }
    session_box, task_boxes = Recorded(), []

    class Provider:
        name = "docker"

        def start(self, image, *, network=False, limits=None, labels=None):
            if network:
                return session_box
            task_boxes.append(Scripted([before, task]))
            return task_boxes[-1]

        def check(self):
            pass

    settings = worker.Settings(database_url=URL, mirror_dir=str(root), base_image="base:1")
    t = db.claim_task(conn, version=worker.VERSION)
    line = worker.snapshot_one(
        conn, t, settings, GitHub(), LocalBlobs(tmp_path / "blobs"), key=None, provider_of=lambda setup, key: Provider()
    )
    assert "ok" in line, line
    status, ref, reference, ended, session_key = conn.execute(
        "select status, ref, reference, ended, session_key from tr_snapshots where key = %s", (t.key,)
    ).fetchone()
    assert (status, ref) == ("ok", "task-image")
    assert reference["files"] == ["a.py"]
    assert LocalBlobs(tmp_path / "blobs").get(ended["a.py"]) == b"x = 2\n"
    assert conn.execute("select status, ref from tr_session_snapshots where key = %s", (session_key,)).fetchone() == (
        "ok",
        "recorded-1",
    )

    # The session's next task reuses its snapshot: one session sandbox, ever.
    t2 = db.claim_task(conn, version=worker.VERSION)
    worker.snapshot_one(
        conn,
        t2,
        settings,
        GitHub(),
        LocalBlobs(tmp_path / "blobs"),
        key=None,
        provider_of=lambda setup, key: Provider(),
    )
    assert session_box.snapshots == 1 and len(task_boxes) == 2


def test_a_task_whose_session_cant_be_placed_is_dropped_with_why(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    seed(conn, sessions=("s1",))
    doc = document(commit)
    doc["git"]["start"]["cwd"] = doc["project"]["cwd"] = "/Users/b/elsewhere"
    doc["git"]["start"].pop("commit")
    stored(conn, doc)
    t = db.claim_task(conn, version=worker.VERSION)
    line = worker.snapshot_one(
        conn,
        t,
        worker.Settings(database_url=URL, mirror_dir=str(root), base_image="b"),
        GitHub(),
        LocalBlobs(tmp_path),
        key=None,
        provider_of=lambda setup, key: None,
    )
    assert "dropped" in line
    status, reasons = conn.execute("select status, reasons from tr_snapshots where key = %s", (t.key,)).fetchone()
    assert status == "dropped" and "no mirrored repo" in reasons[0]


def requested(conn, ids):  # noqa: F811
    for rid in ids:
        conn.execute(
            "insert into requests (id, org_id, turn_kind, received_at, key_prefix, provider_id, upstream, "
            "model_upstream, path, stream, status, duration_ms, usage_source, request_bytes, response_bytes, "
            "record) values (%s, 'o1', 'user', now(), 'k', 'p', 'u', 'm', '/v1/messages', false, 200, 1, "
            "'gateway', 1, 1, '{}')",
            (rid,),
        )


def ready_session(conn, commit):
    seed(conn, sessions=("s1",))
    stored(conn, document(commit))
    requested(conn, ("s1-r1", "s1-r2"))


def scripted_provider(session_box, task_boxes):
    before = {
        "log-before.jsonl": json.dumps({"phase": "before", "prepare": []}) + "\n",
        "before.json": json.dumps({"cwd": "/Users/b/router"}),
        "state.json": json.dumps({"checkouts": {}, "outside": [], "skipped": []}),
    }
    task = {"log-task.jsonl": json.dumps({"phase": "task"}) + "\n", "task.json": "{}", "reference.patch": ""}

    class Provider:
        def start(self, image, *, network=False, limits=None, labels=None):
            if network:
                return session_box
            task_boxes.append(Scripted([before, task]))
            return task_boxes[-1]

    return Provider()


def test_a_task_whose_session_snapshot_another_worker_is_making_is_handed_back(conn, mirrors, tmp_path, monkeypatch):  # noqa: F811
    root, commit = mirrors
    ready_session(conn, commit)
    monkeypatch.setattr(db, "claim_session_snapshot", lambda *a, **k: False)
    monkeypatch.setattr(db, "session_snapshot", lambda *a, **k: ("running", None, []))
    t = db.claim_task(conn, version=worker.VERSION)
    line = worker.snapshot_one(
        conn,
        t,
        worker.Settings(database_url=URL, mirror_dir=str(root), base_image="b"),
        GitHub(),
        LocalBlobs(tmp_path),
        key=None,
        provider_of=lambda setup, key: scripted_provider(Recorded(), []),
    )
    assert "waiting" in line
    assert conn.execute("select attempts from tr_snapshots where key = %s", (t.key,)).fetchone()[0] == 0


def test_a_provider_switch_makes_the_session_snapshot_again(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    ready_session(conn, commit)
    settings = worker.Settings(database_url=URL, mirror_dir=str(root), base_image="base:1")
    session_box = Recorded()
    run = lambda: worker.snapshot_one(
        conn,
        db.claim_task(conn, version=worker.VERSION),
        settings,
        GitHub(),
        LocalBlobs(tmp_path),
        key=None,
        provider_of=lambda setup, key: scripted_provider(session_box, []),
    )
    run()
    conn.execute("update org_sandbox set provider = 'modal', modal_token_id = 'ak-1', modal_token_secret = '{}'")
    run()
    assert session_box.snapshots == 2, "the Docker image is nothing to Modal"
    assert conn.execute("select count(distinct key) from tr_session_snapshots").fetchone()[0] == 2


def test_tasks_whose_session_snapshot_cant_be_made_fail_rather_than_wait_forever(conn, mirrors, tmp_path):  # noqa: F811
    """A session snapshot out of attempts is no one's to make: waiting on it
    would hand its tasks back, and claim them again, without end."""
    root, commit = mirrors
    ready_session(conn, commit)
    broken = Recorded(answers=[("git tag -f start", Exec(1, "", "the install broke"))])
    settings = worker.Settings(database_url=URL, mirror_dir=str(root), base_image="b")
    for _ in range(12):
        t = db.claim_task(conn, version=worker.VERSION)
        if t is None:
            break
        worker.snapshot_one(
            conn,
            t,
            settings,
            GitHub(),
            LocalBlobs(tmp_path),
            key=None,
            provider_of=lambda setup, key: scripted_provider(broken, []),
        )
    else:
        pytest.fail("the claims never ended")
    rows = conn.execute("select first_request_id, status, attempts from tr_snapshots order by 1").fetchall()
    assert rows == [("s1-r1", "failed", 3), ("s1-r2", "failed", 3)]


# --- drafting ---------------------------------------------------------------------------

from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # noqa: E402

from test_curate import CLAIMS  # noqa: E402
from test_outside import Scripted as ScriptedModel  # noqa: E402
from tuneloop_mining import snapshot  # noqa: E402
from tuneloop_mining.sealed import ConfigKey  # noqa: E402

KEY_HEX = "11" * 32


def sealed(text, org):
    nonce = os.urandom(12)
    return {
        "nonce": nonce.hex(),
        "ciphertext": AESGCM(bytes.fromhex(KEY_HEX)).encrypt(nonce, text.encode(), org.encode()).hex(),
        "key_version": 1,
    }


def with_mining_model(conn, minutes_ago=0):  # noqa: F811
    conn.execute(
        "update org_sandbox set mining_model = 'bedrock/claude-opus-5-5', mining_key_id = 'k1', mining_key = %s, "
        "updated_at = now() - make_interval(mins => %s) where org_id = 'o1'",
        (json.dumps(sealed("tl_sk_mining", "o1")), minutes_ago),
    )


def snapshotted(conn, commit, first_message=None):  # noqa: F811
    """A session whose task s1-r2 is snapshotted at `commit` in acme/router, with a mining model chosen: the claimed
    draft job. `first_message`: the task's first message's text."""
    doc = document(commit)
    if first_message:
        doc["events"][2]["blocks"] = [{"type": "text", "text": first_message}]
    seed(conn, sessions=("s1",))
    stored(conn, doc)
    requested(conn, ("s1-r1", "s1-r2"))
    conn.execute("update tr_candidates set task_type = 'coding:explore' where first_request_id = 's1-r2'")
    with_mining_model(conn, minutes_ago=2)
    key = db.snapshot_key("s1", "main", "s1-r2", "s1-r2", "coding:explore", "docker", None, snapshot.VERSION)
    conn.execute(
        "insert into tr_snapshots (org_id, key, session_id, agent_id, first_request_id, last_request_id, task_type, "
        "provider, status, version, state, ended, summary) values ('o1', %s, 's1', 'main', 's1-r2', 's1-r2', "
        "'coding:explore', 'docker', 'ok', %s, %s, '{}', %s)",
        (
            key,
            snapshot.VERSION,
            json.dumps({"checkouts": {"/Users/b/router": {"files": {}, "deleted": [], "base": commit}}, "outside": {}}),
            json.dumps({"start": {"repo": "acme/router", "path": "/Users/b/router", "commit": commit}}),
        ),
    )
    return db.claim_draft(conn, draft_version=worker.DRAFT_VERSION, snapshot_version=snapshot.VERSION)


def test_a_snapshotted_task_is_drafted_and_its_text_reference_curated(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    job = snapshotted(conn, commit)
    model, made = ScriptedModel(CLAIMS), []

    def model_of(setup, key, settings, dataset):
        made.append((setup.mining_model, key.open(setup.mining_key, setup.org_id), dataset))
        return model

    settings = worker.Settings(database_url=URL, mirror_dir=str(root), gateway_url="http://gateway")
    key = ConfigKey.from_hex(KEY_HEX)
    line = worker.draft_one(conn, job, settings, GitHub(), LocalBlobs(tmp_path), key, model_of=model_of)
    assert "ok" in line, line
    assert made == [("bedrock/claude-opus-5-5", "tl_sk_mining", "d1")]
    rows = conn.execute(
        "select version, stage, parent_version, model, spec->'reference'->>'kind' from tr_task_drafts order by version"
    ).fetchall()
    assert rows == [(1, "draft", None, None, "text"), (2, "curated", 1, "bedrock/claude-opus-5-5", "claims")]
    assert conn.execute("select status, input_tokens from tr_draft_jobs").fetchone() == ("ok", 10)

    # Done again, nothing changed: no new version, and the model isn't asked.
    worker.draft_one(conn, job, settings, GitHub(), LocalBlobs(tmp_path), key, model_of=model_of)
    assert conn.execute("select count(*) from tr_task_drafts").fetchone()[0] == 2
    assert len(model.asked) == 1


class NewVolume(GitHub):
    """The worker's GitHub on a pod whose mirror volume is new: no mirror is there until a sync clones it (here, a
    copy of `source`'s; none when `source` is None, as for a repo the App no longer reaches)."""

    def __init__(self, source, into):
        self.source, self.into, self.synced = source, into, []

    def sync(self, org):
        self.synced.append(org)
        if self.source is not None:
            shutil.copytree(self.source / org, self.into / org, dirs_exist_ok=True)


def test_a_draft_on_a_new_volume_syncs_before_it_looks_up_the_files_the_first_message_names(conn, mirrors, tmp_path):  # noqa: F811
    """The draft stage reads the mirror's trees to tell whether a file the first message @-mentions was there at the
    snapshot's base. Read with no mirror (a pod replaced since the snapshot, prod's emptyDir until AL-200), every
    mention was "no such path", and the verifier was told so (`missing_mention`)."""
    root, commit = mirrors
    job = snapshotted(conn, commit, "Why does @a.py set x to 1?")
    gh = NewVolume(root, tmp_path / "new-volume")
    settings = worker.Settings(database_url=URL, mirror_dir=str(tmp_path / "new-volume"), gateway_url="http://gateway")
    line = worker.draft_one(
        conn,
        job,
        settings,
        gh,
        LocalBlobs(tmp_path),
        ConfigKey.from_hex(KEY_HEX),
        model_of=lambda *a: ScriptedModel(CLAIMS),
    )
    assert "ok" in line, line
    issues = conn.execute("select spec->'input'->'issues' from tr_task_drafts where version = 1").fetchone()[0]
    assert issues == [], "a.py is in the base commit"
    assert gh.synced == ["o1"]


def test_a_draft_whose_repo_is_not_mirrored_even_after_a_sync_fails_before_the_model_is_asked(conn, mirrors, tmp_path):  # noqa: F811
    """No mirror isn't no such path: the draft fails, and is tried again up to its cap, rather than flag every
    mention. Nothing is spent: the model isn't asked yet."""
    root, commit = mirrors
    job = snapshotted(conn, commit, "Why does @a.py set x to 1?")
    gh, made = NewVolume(None, tmp_path / "new-volume"), []
    settings = worker.Settings(database_url=URL, mirror_dir=str(tmp_path / "new-volume"), gateway_url="http://gateway")
    line = worker.draft_one(
        conn, job, settings, gh, LocalBlobs(tmp_path), ConfigKey.from_hex(KEY_HEX), model_of=lambda *a: made.append(a)
    )
    assert "draft failed" in line and "acme/router" in line, line
    assert gh.synced == ["o1"] and made == []
    assert conn.execute("select count(*) from tr_task_drafts").fetchone()[0] == 0


def test_the_setup_check_asks_the_mining_model_once_its_key_has_reached_the_gateway(conn):  # noqa: F811
    seed(conn)
    settings = worker.Settings(database_url=URL, gateway_url="http://gateway")

    class Provider:
        def check(self):
            pass

    class Refusing:
        def ping(self):
            raise RuntimeError("the gateway answered 401: unknown key")

    check = lambda: worker.check_setups(
        conn,
        ConfigKey.from_hex(KEY_HEX),
        settings,
        provider_of=lambda s, k: Provider(),
        model_of=lambda s, k, st, d: Refusing(),
    )
    check()
    assert conn.execute("select checked_at is not null, check_error from org_sandbox").fetchone() == (False, None), (
        "saved just now: its key may not be live yet"
    )
    conn.execute("update org_sandbox set updated_at = now() - interval '2 minutes'")
    check()
    assert "no mining model" in conn.execute("select check_error from org_sandbox").fetchone()[0]
    with_mining_model(conn, minutes_ago=2)
    conn.execute("update org_sandbox set checked_at = null")
    check()
    assert (
        "the mining model: RuntimeError: the gateway answered 401"
        in conn.execute("select check_error from org_sandbox").fetchone()[0]
    )


def test_a_modal_setup_pulls_with_the_registry_secret_it_names(conn):  # noqa: F811
    seed(conn)
    conn.execute(
        "update org_sandbox set provider = 'modal', modal_token_id = 'ak-1', modal_token_secret = %s, "
        "base_image = 'acme.example/base:1', modal_registry_secret = 'ecr-pull'",
        (json.dumps(sealed("as-2", "o1")),),
    )
    provider = worker.provider_for_setup(db.setup(conn, "o1"), ConfigKey.from_hex(KEY_HEX))
    assert provider.name == "modal" and provider.registry_secret == "ecr-pull"


def test_sessions_start_from_our_published_image_unless_the_deployment_names_its_own(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", URL)
    monkeypatch.delenv("SANDBOX_BASE_IMAGE", raising=False)
    assert worker.Settings.from_env().base_image == "ghcr.io/tuneloop/sandbox:1"
    monkeypatch.setenv("SANDBOX_BASE_IMAGE", " ")
    assert worker.Settings.from_env().base_image == "ghcr.io/tuneloop/sandbox:1"
    monkeypatch.setenv("SANDBOX_BASE_IMAGE", "registry.internal/sandbox:7")
    assert worker.Settings.from_env().base_image == "registry.internal/sandbox:7"
