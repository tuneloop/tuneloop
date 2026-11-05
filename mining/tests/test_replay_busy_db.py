"""What the replay worker is in the middle of: cells, comparisons and harness layers whose leases hold. deploy.sh
asks (`python -m tuneloop_mining busy --replay`) before it restarts the `replay` Deployment, as it asks mining, since
a restart strands each one until its lease lapses, and a cell's spend so far with it."""

import pytest

from test_replay_cell import URL, Blobs, conn, seed  # noqa: F401  (conn: the schema fixture)
from tuneloop_mining.__main__ import BUSY, busy
from tuneloop_mining.replay import db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def holding(c, seconds_ago):
    """A claimed cell (seed's), comparison and harness layer, each claimed `seconds_ago(its lease)`."""
    c.execute(
        "update replay_cells set claimed_at = now() - make_interval(secs => %s) where id = 'cell_1'",
        (seconds_ago(db.LEASE_S),),
    )
    c.execute(
        "insert into replay_comparisons (org_id, id, run_id, task_id, cell_a, cell_b, side_a, side_b, judge_model, "
        "judge_version, status, attempts, claimed_at) values ('o1', 'cmp_1', 'run_1', 'tr-1', 'a', 'b', 'x', 'y', "
        "'j', 'v1', 'running', 1, now() - make_interval(secs => %s))",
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


def test_a_cell_a_comparison_and_a_layer_whose_leases_hold_are_in_flight(conn):  # noqa: F811
    seed(conn, Blobs())  # claims cell_1
    holding(conn, lambda lease: lease - 60)
    assert db.in_flight(conn) == {"cells": 1, "comparisons": 1, "harness layers": 1}
    code, line = busy(conn, replay=True)
    assert code == BUSY != 0
    assert line.startswith("in flight: 1 cells, 1 comparisons, 1 harness layers")
    assert busy(conn) == (0, "idle"), "mining's own question is about mining's claims"


def test_one_whose_lease_lapsed_is_not(conn):  # noqa: F811
    seed(conn, Blobs())
    holding(conn, lambda lease: lease + 60)
    assert db.in_flight(conn) == {}
    assert busy(conn, replay=True) == (0, "idle")
