"""What the mining service is in the middle of: claims whose leases hold, in
every step. deploy.sh asks (`python -m tuneloop_mining busy`) before it
restarts the pod, since a restart strands each one until its lease lapses."""

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_study_db import org, study
from tuneloop_mining import db
from tuneloop_mining.__main__ import BUSY, busy

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def every_step(c, seconds_ago):
    """One claim of each step, claimed `seconds_ago(its lease)`."""
    c.execute(
        "insert into tr_session_snapshots (org_id, key, session_id, provider, status, claimed_at, attempts) "
        "values ('o1', 'k1', 's1', 'docker', 'running', now() - make_interval(secs => %s), 1)",
        (seconds_ago(db.LEASE_S),),
    )
    study(c)
    c.execute(
        "update studies set status = 'selecting', claimed_at = now() - make_interval(secs => %s) where id = 'std_1'",
        (seconds_ago(db.LEASE_STUDY_S),),
    )
    c.execute(
        "insert into session_prep (org_id, session_id, version, status, claimed_at, attempts) "
        "values ('o1', 's1', 1, 'running', now() - make_interval(secs => %s), 1)",
        (seconds_ago(db.LEASE_PREP_S),),
    )


def test_nothing_claimed_is_idle(conn):  # noqa: F811
    org(conn)
    assert db.in_flight(conn) == {}
    assert busy(conn) == (0, "idle")


def test_a_claim_in_every_step_whose_lease_holds_is_in_flight(conn):  # noqa: F811
    org(conn)
    every_step(conn, lambda lease: lease - 60)
    assert db.in_flight(conn) == {"session snapshots": 1, "study picks": 1, "session preps": 1}
    code, line = busy(conn)
    assert code == BUSY != 0
    assert line.startswith("in flight: 1 session snapshots, 1 study picks, 1 session preps")


def test_a_claim_whose_lease_lapsed_or_that_finished_is_not(conn):  # noqa: F811
    org(conn)
    every_step(conn, lambda lease: lease + 60)
    conn.execute(
        "insert into session_prep (org_id, session_id, version, status, claimed_at, attempts) "
        "values ('o1', 's2', 1, 'ok', now(), 1)"
    )
    assert db.in_flight(conn) == {}
