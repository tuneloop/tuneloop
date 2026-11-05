"""When a dataset is done short of its size: every task its sessions gave has
come to an end. Against a real Postgres (TUNELOOP_TEST_DATABASE_URL)."""

import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_drafts_db import SNAPSHOT_VERSION, snapshotted, with_model
from test_freeze_db import frozen
from test_verify_db import DRAFT, VERIFY, drafted, judged
from tuneloop_mining import db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def close(c):
    db.record_versions(c, snapshot_version=SNAPSHOT_VERSION, draft_version=DRAFT, verify_version=VERIFY, max_rounds=2)
    return db.close_datasets(c)


def status(c):
    return c.execute("select status from datasets").fetchone()[0]


def test_a_dataset_with_a_task_still_on_its_way_stays_ready(conn):  # noqa: F811
    seed(conn)
    conn.execute("update datasets set size = 5")
    with_model(conn)
    snapshotted(conn, n=1, status="dropped")
    assert close(conn) == [] and status(conn) == "ready", "candidate 2 has no snapshot yet"


def test_a_dataset_whose_every_task_ended_is_done_short(conn):  # noqa: F811
    seed(conn)
    conn.execute("update datasets set size = 5")
    with_model(conn)
    snapshotted(conn, n=1, status="dropped")
    key = drafted(conn, n=2)
    judged(conn, key, "pass")
    tid, _ = frozen(conn, n=2)
    db.add_to_datasets(conn, "o1", tid, key)
    assert close(conn) == ["d1"] and status(conn) == "done"


@pytest.mark.parametrize("ending", ["drop", "rounds", "failed"])
def test_every_way_a_task_ends(conn, ending):  # noqa: F811
    seed(conn)
    with_model(conn)
    snapshotted(conn, n=1, status="dropped")
    key = drafted(conn, n=2)
    if ending == "drop":
        judged(conn, key, "drop")
    elif ending == "rounds":
        judged(conn, key, "fix")
        for r in (1, 2):
            conn.execute(
                "insert into tr_llm_fixes (org_id, task_key, version, spec_hash, fix_root, round, dataset_id, "
                "status) values ('o1', %s, %s, 'h', %s, %s, 'd1', 'ok')",
                (key, 10 + r, key, r),
            )
    else:
        conn.execute(
            "update tr_draft_jobs set status = 'failed', attempts = %s where task_key = %s", (db.MAX_ATTEMPTS, key)
        )
    assert close(conn) == ["d1"]


def test_a_task_judged_fix_with_rounds_left_is_still_on_its_way(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    snapshotted(conn, n=1, status="dropped")
    judged(conn, drafted(conn, n=2), "fix")
    assert close(conn) == []


def test_a_pass_not_frozen_yet_is_still_on_its_way(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    snapshotted(conn, n=1, status="dropped")
    judged(conn, drafted(conn, n=2), "pass")
    assert close(conn) == []


def test_after_a_provider_switch_a_task_waits_for_its_new_snapshot(conn):  # noqa: F811
    """Its old snapshot's verdict is no use: the task is snapshotted, and judged, again."""
    seed(conn)
    with_model(conn)
    gone = db.snapshot_key("s1", "main", "s1-r1", "s1-r1", "coding:implement", "modal", "ak", SNAPSHOT_VERSION)
    conn.execute(
        "insert into tr_snapshots (org_id, key, session_id, agent_id, first_request_id, last_request_id, "
        "task_type, provider, status, version) values ('o1', %s, 's1', 'main', 's1-r1', 's1-r1', "
        "'coding:implement', 'modal', 'dropped', %s)",
        (gone, SNAPSHOT_VERSION),
    )
    judged(conn, drafted(conn, n=2), "drop")
    conn.execute("update org_sandbox set provider = 'modal', modal_token_id = 'ak', modal_token_secret = '{}'")
    assert close(conn) == [], "candidate 2 has no modal snapshot yet"


def test_closing_a_dataset_first_gives_it_the_tasks_already_frozen(conn):  # noqa: F811
    """A dataset that turned ready after this tidy's attach step: the close step attaches for it."""
    seed(conn)
    conn.execute("delete from tr_candidates where first_request_id = 's1-r2'")
    tid, _ = frozen(conn)  # frozen for another dataset
    assert close(conn) == ["d1"]
    assert conn.execute("select task_id from dataset_tasks where dataset_id = 'd1'").fetchall() == [(tid,)]


def test_a_frozen_task_the_dataset_lacks_is_not_an_end_for_it(conn, monkeypatch):  # noqa: F811
    """Whatever kept it out (a race with another worker, a failed attach), the dataset is not done empty."""
    seed(conn)
    conn.execute("delete from tr_candidates where first_request_id = 's1-r2'")
    frozen(conn)
    monkeypatch.setattr(db, "add_to_datasets", lambda *a: [])
    assert close(conn) == []
    assert conn.execute("select status from datasets").fetchone()[0] == "ready"
