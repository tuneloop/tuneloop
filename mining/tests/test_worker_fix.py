"""A task judged fix through the worker's fix stage, and a span fix's new task
drafted from what it carries: real Postgres and git, a scripted model."""

import pytest

from test_curate import CLAIMS
from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_verify_db import snapshot_of
from test_worker import KEY_HEX, GitHub, mirrors, ready_session, with_mining_model  # noqa: F401  (fixtures)
from test_worker_verify import Mining
from tuneloop_mining import db, snapshot, worker
from tuneloop_mining.blobs import LocalBlobs
from tuneloop_mining.sealed import ConfigKey

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def settings(root):
    return worker.Settings(database_url=URL, mirror_dir=str(root), gateway_url="http://gateway")


def drafted_explore(conn, commit, root, tmp_path, model, last="s1-r2", doc=None):  # noqa: F811
    """s1's task from s1-r1 to `last`, explore, drafted and curated; on `doc` when given."""
    import gzip
    import json

    from test_worker import requested

    ready_session(conn, commit)
    if doc is not None:
        conn.execute(
            "update session_blobs set gz = %s where session_id = 's1'", (gzip.compress(json.dumps(doc).encode()),)
        )
        requested(conn, [e["requestId"] for e in doc["events"] if e.get("requestId") not in (None, "s1-r1", "s1-r2")])
    conn.execute("delete from tr_candidates where first_request_id = 's1-r2'")
    conn.execute("update tr_candidates set last_request_id = %s, turns = 2 where first_request_id = 's1-r1'", (last,))
    conn.execute("update tr_candidates set task_type = 'coding:explore'")
    key = db.snapshot_key("s1", "main", "s1-r1", last, "coding:explore", "docker", None, snapshot.VERSION)
    snapshotted_span(conn, commit, key, "s1-r1", last)
    with_mining_model(conn, minutes_ago=2)
    job = db.claim_draft(conn, draft_version=worker.DRAFT_VERSION, snapshot_version=snapshot.VERSION)
    assert "ok" in worker.draft_one(
        conn,
        job,
        settings(root),
        GitHub(),
        LocalBlobs(tmp_path),
        ConfigKey.from_hex(KEY_HEX),
        model_of=lambda *a: model,
    )
    return job.task_key


def snapshotted_span(conn, commit, key, first, last):  # noqa: F811
    import json

    conn.execute(
        "insert into tr_snapshots (org_id, key, session_id, agent_id, first_request_id, last_request_id, task_type, "
        "provider, status, version, ref, state, ended, summary) values ('o1', %s, 's1', 'main', %s, %s, "
        "'coding:explore', 'docker', 'ok', %s, 'img', %s, '{}', %s)",
        (
            key,
            first,
            last,
            snapshot.VERSION,
            json.dumps({"checkouts": {"/Users/b/router": {"files": {}, "deleted": [], "base": commit}}, "outside": {}}),
            json.dumps({"start": {"repo": "acme/router", "path": "/Users/b/router", "commit": commit}}),
        ),
    )


def judged_fix(conn, key, *fixes, criterion="type_and_span"):  # noqa: F811
    import json

    latest = db.latest_draft(conn, "o1", key)
    crit = {c: {"verdict": "pass", "evidence": [], "fixes": []} for c in ("well_specified", "type_and_span")}
    crit[criterion] = {"verdict": "fix", "evidence": ["seen"], "fixes": list(fixes)}
    conn.execute(
        "insert into tr_verifications (org_id, task_key, version, spec_hash, verify_version, snapshot_key, "
        "dataset_id, status, verdict, findings) values ('o1', %s, %s, %s, %s, %s, 'd1', 'ok', 'fix', %s)",
        (
            key,
            latest.version,
            latest.spec_hash,
            worker.VERIFY_VERSION,
            snapshot_of(conn, key, snapshot.VERSION),
            json.dumps({"criteria": crit, "verdict": "fix"}),
        ),
    )
    return latest.version


def fix(conn, root, tmp_path, model):  # noqa: F811
    job = db.claim_fix(conn, verify_version=worker.VERIFY_VERSION, max_rounds=2, snapshot_version=snapshot.VERSION)
    assert job is not None, "nothing to fix"
    return worker.fix_one(
        conn, job, settings(root), LocalBlobs(tmp_path), ConfigKey.from_hex(KEY_HEX), model_of=lambda *a: model
    )


def test_a_text_fix_is_the_tasks_next_version_and_is_judged_again(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    model = Mining(answers=[CLAIMS, {"input": "how does auth check keys?", "skipped": [], "notes": ""}])
    key = drafted_explore(conn, commit, root, tmp_path, model)
    judged = judged_fix(
        conn, key, {"action": "edit_input", "detail": "say it is about keys", "turns": [0]}, criterion="well_specified"
    )
    line = fix(conn, root, tmp_path, model)
    assert "ok" in line, line
    latest = db.latest_draft(conn, "o1", key)
    assert (latest.version, latest.stage, latest.parent_version) == (judged + 1, "fixed", judged)
    assert latest.spec["input"]["text"] == "how does auth check keys?"
    assert latest.spec["provenance"]["model"] == "bedrock/claude-opus-5-5"
    assert [e.field for e in db.edits(conn, "o1", key)] == ["input"]
    assert conn.execute("select status, round, result->'edits' from tr_llm_fixes").fetchone() == ("ok", 1, ["input"])
    again = db.claim_verify(
        conn,
        verify_version=worker.VERIFY_VERSION,
        draft_version=worker.DRAFT_VERSION,
        snapshot_version=snapshot.VERSION,
    )
    assert (again.task_key, again.version) == (key, judged + 1)


def test_a_trim_becomes_its_own_task_drafted_with_what_the_fix_kept(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    model = Mining(
        answers=[
            CLAIMS,
            {
                "span": {"lo": 0, "hi": 0},
                "input": "where are keys checked?",
                "reference": {"document": "Keys are checked in auth."},
                "skipped": [],
                "notes": "",
            },
        ]
    )
    key = drafted_explore(conn, commit, root, tmp_path, model)
    judged_fix(
        conn,
        key,
        {"action": "trim_span", "detail": "end at turn 0", "turns": [0, 0]},
        {"action": "edit_input", "detail": "d", "turns": [0]},
        {"action": "edit_reference", "detail": "d", "turns": []},
    )
    assert "ok" in fix(conn, root, tmp_path, model)
    span_key = db.task_key("s1", "main", "s1-r1", "s1-r1", "coding:explore")
    assert db.mining_candidate(conn, "o1", key) is None, "replaced"
    assert db.mining_candidate(conn, "o1", span_key)["fix_root"] == key
    task = db.claim_task(conn, version=snapshot.VERSION)
    assert (task.first_request_id, task.last_request_id) == ("s1-r1", "s1-r1")
    conn.execute("delete from tr_snapshots where key = %s", (task.key,))  # stand in for the snapshot stage
    snapshotted_span(conn, commit, task.key, "s1-r1", "s1-r1")
    job = db.claim_draft(conn, draft_version=worker.DRAFT_VERSION, snapshot_version=snapshot.VERSION)
    assert job.task_key == span_key
    asked = len(model.asked)
    assert "ok" in worker.draft_one(
        conn,
        job,
        settings(root),
        GitHub(),
        LocalBlobs(tmp_path),
        ConfigKey.from_hex(KEY_HEX),
        model_of=lambda *a: model,
    )
    assert len(model.asked) == asked, "not curated again: the trim kept its reference"
    rows = conn.execute(
        "select stage, produced_by, spec->'input'->>'text', spec->'reference'->'data'->>'document' "
        "from tr_task_drafts where task_key = %s order by version",
        (span_key,),
    ).fetchall()
    assert rows[0][:3] == ("draft", f"draft v{worker.DRAFT_VERSION}", "where are keys checked?"), (
        "the edit to its first message holds"
    )
    assert (
        rows[1][0] == "curated"
        and rows[1][1].startswith("fix v1: kept from")
        and rows[1][3] == "Keys are checked in auth."
    )


def test_a_trim_inherits_the_first_message_an_earlier_round_clarified(conn, mirrors, tmp_path):  # noqa: F811
    from tuneloop_mining import fix as fixing

    root, commit = mirrors
    model = Mining(answers=[CLAIMS, {"span": {"lo": 0, "hi": 0}, "skipped": [], "notes": ""}])
    key = drafted_explore(conn, commit, root, tmp_path, model)
    drafted = db.latest_draft(conn, "o1", key, stage="draft")
    db.save_edits(
        conn,
        "o1",
        [fixing.Edit(key, "input", fixing.sha(drafted.spec["input"]["text"]), "clarified")],
        fix_key=key,
        fix_version=1,
    )
    judged_fix(conn, key, {"action": "trim_span", "detail": "end at turn 0", "turns": [0, 0]})
    assert "ok" in fix(conn, root, tmp_path, model)
    span_key = db.task_key("s1", "main", "s1-r1", "s1-r1", "coding:explore")
    assert [(e.field, e.value) for e in db.edits(conn, "o1", span_key)] == [("input", "clarified")]


def test_a_clarification_survives_two_rounds_of_trims(conn, mirrors, tmp_path):  # noqa: F811
    """Round 1 trims and clarifies the first message; its span is drafted; round 2 trims again."""
    from test_worker import at, document

    root, commit = mirrors
    doc = document(commit)
    doc["events"] += [
        {"kind": "user", "requestId": "s1-r3", "ts": at(20), "blocks": [{"type": "text", "text": "and?"}]},
        {"kind": "assistant", "ts": at(21), "blocks": [{"type": "text", "text": "done"}]},
    ]
    model = Mining(
        answers=[
            CLAIMS,
            {"span": {"lo": 0, "hi": 1}, "input": "clarified", "skipped": [], "notes": ""},
            {"span": {"lo": 0, "hi": 0}, "skipped": [], "notes": ""},
        ]
    )
    key = drafted_explore(conn, commit, root, tmp_path, model, last="s1-r3", doc=doc)
    judged_fix(
        conn,
        key,
        {"action": "trim_span", "detail": "end at turn 1", "turns": [0, 1]},
        {"action": "edit_input", "detail": "say what to look at", "turns": [0]},
    )
    assert "ok" in fix(conn, root, tmp_path, model)
    first = db.task_key("s1", "main", "s1-r1", "s1-r2", "coding:explore")
    task = db.claim_task(conn, version=snapshot.VERSION)
    conn.execute("delete from tr_snapshots where key = %s", (task.key,))
    snapshotted_span(conn, commit, task.key, "s1-r1", "s1-r2")
    job = db.claim_draft(conn, draft_version=worker.DRAFT_VERSION, snapshot_version=snapshot.VERSION)
    assert job.task_key == first
    assert "ok" in worker.draft_one(
        conn,
        job,
        settings(root),
        GitHub(),
        LocalBlobs(tmp_path),
        ConfigKey.from_hex(KEY_HEX),
        model_of=lambda *a: model,
    )
    assert db.latest_draft(conn, "o1", first).spec["input"]["text"] == "clarified"
    judged_fix(conn, first, {"action": "trim_span", "detail": "end at turn 0", "turns": [0, 0]})
    assert "ok" in fix(conn, root, tmp_path, model)
    second = db.task_key("s1", "main", "s1-r1", "s1-r1", "coding:explore")
    assert [(e.field, e.value) for e in db.edits(conn, "o1", second)] == [("input", "clarified")]
