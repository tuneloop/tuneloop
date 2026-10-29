"""Frozen tasks and the datasets that hold them, against a real Postgres
(TUNELOOP_TEST_DATABASE_URL)."""

import psycopg
import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from tuneloop_mining import db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def frozen(c, n=1, task_id=None, spec_hash="h"):
    key = db.task_key("s1", "main", f"s1-r{n}", f"s1-r{n}", "coding:implement")
    tid = task_id or f"tr-{n}{spec_hash}"
    db.save_task(c, db.Frozen(org_id="o1", id=tid, task_key=key, draft_version=1, spec_hash=spec_hash, session_id="s1",
                              task_type="coding:implement", labels={}, repo="acme/router", spec_version=1,
                              sandbox={"input": "x"}, host={"reference": {}}, frozen_by="freeze v1"))
    return tid, key


def test_a_frozen_task_never_changes(conn):  # noqa: F811
    seed(conn)
    tid, _ = frozen(conn)
    assert db.save_task(conn, db.Frozen("o1", tid, "k", 1, "h", "s1", "t", {}, "r", 1, {}, {}, "f")) is False, \
        "frozen once: the same id again is a no-op"
    with pytest.raises(psycopg.errors.RaiseException, match="frozen"):
        conn.execute("update tr_tasks set repo = 'other' where id = %s", (tid,))


def test_a_dataset_takes_frozen_tasks_up_to_its_size_then_is_done(conn):  # noqa: F811
    seed(conn)
    conn.execute("update datasets set size = 2")
    first, k1 = frozen(conn, n=1)
    assert db.add_to_datasets(conn, "o1", first, k1) == []
    second, k2 = frozen(conn, n=2)
    assert db.add_to_datasets(conn, "o1", second, k2) == ["d1"], "the second makes it whole"
    assert conn.execute("select status, done_at is not null from datasets").fetchone() == ("done", True)
    assert [r[0] for r in conn.execute("select task_id from dataset_tasks order by added_at")] == [first, second]


def test_a_task_frozen_again_does_not_take_a_second_place(conn):  # noqa: F811
    seed(conn)
    conn.execute("update datasets set size = 2")
    old, key = frozen(conn, n=1, spec_hash="h1")
    db.add_to_datasets(conn, "o1", old, key)
    new, _ = frozen(conn, n=1, spec_hash="h2")  # fixed since, and frozen as a new row
    assert db.add_to_datasets(conn, "o1", new, key) == []
    assert conn.execute("select count(*) from dataset_tasks").fetchone()[0] == 1
    assert conn.execute("select status from datasets").fetchone()[0] == "ready"


def test_only_ready_datasets_that_hold_the_task_take_it(conn):  # noqa: F811
    seed(conn)
    conn.execute("insert into datasets (org_id, id, name, created_by, size, status, fingerprint, segmenter_version) "
                 "values ('o1', 'd2', 'other question', 'u', 5, 'ready', 'fp2', 1)")
    conn.execute("insert into dataset_sessions (org_id, dataset_id, session_id) values ('o1', 'd2', 's1')")
    tid, key = frozen(conn)
    db.add_to_datasets(conn, "o1", tid, key)
    assert [r[0] for r in conn.execute("select dataset_id from dataset_tasks")] == ["d1"], \
        "d2's sessions were cut under another question: its candidates aren't this one"
