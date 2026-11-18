"""What the replay worker is in the middle of: study runs, their comparisons and harness layers whose leases hold.
deploy.sh asks (`python -m tuneloop_mining busy --replay`) before it restarts the `replay` Deployment, as it asks
mining, since a restart strands each one until its lease lapses, and a run's spend so far with it."""

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_study_db import ready
from tuneloop_mining.__main__ import BUSY, busy
from tuneloop_mining.replay import db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def holding(c, seconds_ago):
    """A claimed study run (of `ready`'s, which queues them), comparison and harness layer, each claimed
    `seconds_ago(its lease)`."""
    ready(c)
    c.execute("update studies set status = 'running', claimed_at = null")  # its picking done: mining's claim
    c.execute(
        "update study_runs set status = 'running', attempts = 1, claimed_at = now() - make_interval(secs => %s) "
        "where id = (select min(id) from study_runs)",
        (seconds_ago(db.STUDY_RUN_LEASE_S),),
    )
    c.execute(
        "insert into study_comparisons (org_id, id, study_id, session_id, run_a, run_b, side_a, side_b, judge_model, "
        "judge_version, status, attempts, claimed_at) select 'o1', 'scmp_1', 'std_1', 's-1', min(id), max(id), "
        "'x', 'y', 'j', 'v1', 'running', 1, now() - make_interval(secs => %s) from study_runs",
        (seconds_ago(db.JUDGE_LEASE_S),),
    )
    c.execute(
        "insert into replay_images (org_id, snapshot_key, bundle, provider, status, claimed_at, attempts) "
        "values ('o1', 'sk', 'b', 'docker', 'running', now() - make_interval(secs => %s), 1)",
        (seconds_ago(db.LAYER_LEASE_S),),
    )


def test_nothing_held_is_idle(conn):  # noqa: F811
    assert db.in_flight(conn) == {}
    assert busy(conn, replay=True) == (0, "idle")


def test_a_run_a_comparison_and_a_layer_whose_leases_hold_are_in_flight(conn):  # noqa: F811
    holding(conn, lambda lease: lease - 60)
    assert db.in_flight(conn) == {"harness layers": 1, "study runs": 1, "study comparisons": 1}
    code, line = busy(conn, replay=True)
    assert code == BUSY != 0
    assert line.startswith("in flight: 1 harness layers, 1 study runs, 1 study comparisons")
    assert busy(conn) == (0, "idle"), "mining's own question is about mining's claims"


def test_one_whose_lease_lapsed_is_not(conn):  # noqa: F811
    holding(conn, lambda lease: lease + 60)
    assert db.in_flight(conn) == {}
    assert busy(conn, replay=True) == (0, "idle")
