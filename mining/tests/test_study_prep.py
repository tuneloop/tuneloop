"""A kept session's prep (docs/studies.md, "From a kept session to its runs"):
its session snapshot, made as task mining makes one, and `draft.draft` over
its whole main thread, frozen into the halves a run reads. Real Postgres and
git; a scripted sandbox and mining model."""

import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_outside import Scripted as ScriptedModel
from test_worker import KEY_HEX, GitHub, document, mirrors, requested, stored, with_mining_model  # noqa: F401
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


class Provider:
    name = "docker"

    def __init__(self, box):
        self.box = box

    def start(self, image, *, network=False, limits=None, labels=None):
        return self.box


def prep_one(conn, root, tmp_path, box, model=None):  # noqa: F811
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
        provider_of=lambda setup, key: Provider(box),
        model_of=lambda setup, key, settings, dataset: model or ScriptedModel(),
    )


def test_a_kept_session_is_prepped_from_its_session_snapshot_over_its_whole_main_thread(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    kept_in_a_study(conn, commit, talked(commit))
    box = Recorded()
    line = prep_one(conn, root, tmp_path, box)
    assert "ok" in line, line
    assert box.snapshots == 1, "the session snapshot, and no task snapshot after it"

    status, snapshot_key, sandbox, host = conn.execute(
        "select status, snapshot_key, sandbox, host from session_prep where session_id = 's1' and version = %s",
        (prep.VERSION,),
    ).fetchone()
    assert status == "ok"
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

    # Prepped once, for every study that runs it.
    assert study_db.claim_prep(conn, prep.VERSION) is None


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
    assert conn.execute("select count(*) from session_prep").fetchone()[0] == 0, "no attempt spent"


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
