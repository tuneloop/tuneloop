"""What the mining service is in the middle of: claims whose leases hold, in
every step. deploy.sh asks (`python -m tuneloop_mining busy`) before it
restarts the pod, since a restart strands each one until its lease lapses."""

import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from tuneloop_mining import db
from tuneloop_mining.__main__ import BUSY, busy

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def claimed(c, table, seconds_ago, **cols):
    """A `running` row of `table`, claimed `seconds_ago`."""
    cols = {"org_id": "o1", "status": "running", **cols}
    c.execute(
        f"insert into {table} ({', '.join(cols)}, claimed_at) "
        f"values ({', '.join(['%s'] * len(cols))}, now() - make_interval(secs => %s))",
        (*cols.values(), seconds_ago),
    )


def every_step(c, seconds_ago):
    """One claim of each step but the task snapshot, which `claim_task` makes."""
    claimed(c, "tr_session_snapshots", seconds_ago(db.LEASE_S), key="k1", session_id="s1", provider="docker")
    claimed(
        c,
        "tr_draft_jobs",
        seconds_ago(db.LEASE_DRAFT_S),
        task_key="t1",
        draft_version=1,
        session_id="s1",
        agent_id="main",
        first_request_id="r",
        last_request_id="r",
        snapshot_key="k1",
        dataset_id="d1",
    )
    claimed(
        c,
        "tr_verifications",
        seconds_ago(db.LEASE_VERIFY_S),
        task_key="t1",
        version=1,
        spec_hash="h",
        verify_version=1,
        snapshot_key="k1",
        dataset_id="d1",
    )
    claimed(
        c,
        "tr_llm_fixes",
        seconds_ago(db.LEASE_FIX_S),
        task_key="t1",
        version=1,
        spec_hash="h",
        fix_root="t1",
        round=1,
        dataset_id="d1",
    )


def test_nothing_claimed_is_idle(conn):  # noqa: F811
    seed(conn)
    assert db.in_flight(conn) == {}
    assert busy(conn) == (0, "idle")


def test_a_claim_in_every_step_whose_lease_holds_is_in_flight(conn):  # noqa: F811
    seed(conn)
    db.claim_task(conn, version=1)
    every_step(conn, lambda lease: lease - 60)
    assert db.in_flight(conn) == {"snapshots": 1, "session snapshots": 1, "drafts": 1, "verifications": 1, "fixes": 1}
    code, line = busy(conn)
    assert code == BUSY != 0
    assert line.startswith("in flight: 1 snapshots, 1 session snapshots, 1 drafts, 1 verifications, 1 fixes")


def test_a_claim_whose_lease_lapsed_or_that_finished_is_not(conn):  # noqa: F811
    seed(conn)
    lapsed = db.claim_task(conn, version=1)
    finished = db.claim_task(conn, version=1)
    conn.execute(
        "update tr_snapshots set claimed_at = now() - make_interval(secs => %s) where key = %s",
        (db.LEASE_S + 60, lapsed.key),
    )
    conn.execute("update tr_snapshots set status = 'ok' where key = %s", (finished.key,))
    every_step(conn, lambda lease: lease + 60)
    assert db.in_flight(conn) == {}
