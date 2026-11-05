"""Claiming snapshots, against a real Postgres: TUNELOOP_TEST_DATABASE_URL, a
throwaway schema per test with the gateway's migrations applied."""

import os
import uuid
from pathlib import Path

import psycopg
import pytest

from tuneloop_mining import db

URL = os.environ.get("TUNELOOP_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")
MIGRATIONS = sorted((Path(__file__).parents[2] / "migrations").glob("*.sql"))


@pytest.fixture
def conn():
    schema = f"mining_{uuid.uuid4().hex[:8]}"
    with psycopg.connect(URL, autocommit=True) as admin:
        admin.execute(f"create schema {schema}")
        try:
            with psycopg.connect(URL, autocommit=True, options=f"-c search_path={schema}") as c:
                for m in MIGRATIONS:
                    c.execute(m.read_text())
                yield c
        finally:
            admin.execute(f"drop schema {schema} cascade")


def seed(c, org="o1", sessions=("s1",), status="ready", cap=4):
    c.execute(
        "insert into datasets (org_id, id, name, created_by, size, status, fingerprint, segmenter_version) "
        "values (%s, 'd1', 'd', 'u', 1, %s, 'fp', 1)",
        (org, status),
    )
    c.execute(
        "insert into org_sandbox (org_id, provider, max_sandboxes, updated_by) values (%s, 'docker', %s, 'u')",
        (org, cap),
    )
    for s in sessions:
        c.execute("insert into dataset_sessions (org_id, dataset_id, session_id) values (%s, 'd1', %s)", (org, s))
        for n in (1, 2):
            c.execute(
                "insert into tr_candidates (org_id, session_id, agent_id, first_request_id, last_request_id, turns, "
                "task_type, labels, fingerprint, segmenter_version) values (%s, %s, 'main', %s, %s, 1, "
                "'coding:implement', '{}', 'fp', 1)",
                (org, s, f"{s}-r{n}", f"{s}-r{n}"),
            )


def test_a_ready_datasets_candidates_are_claimed_one_at_a_time(conn):
    seed(conn)
    first = db.claim_task(conn, version=1)
    second = db.claim_task(conn, version=1)
    assert (first.session_id, first.first_request_id, first.task_type) == ("s1", "s1-r1", "coding:implement")
    assert second.first_request_id == "s1-r2"
    assert db.claim_task(conn, version=1) is None
    row = conn.execute("select status, attempts, provider from tr_snapshots where key = %s", (first.key,)).fetchone()
    assert row == ("running", 1, "docker")


def test_a_dataset_still_mining_is_left_alone(conn):
    seed(conn, status="running")
    assert db.claim_task(conn, version=1) is None


def test_an_organization_runs_no_more_sandboxes_than_its_cap(conn):
    seed(conn, cap=1)
    assert db.claim_task(conn, version=1) is not None
    assert db.claim_task(conn, version=1) is None


def test_a_finished_snapshot_is_not_claimed_again_but_a_lapsed_one_is(conn):
    seed(conn)
    t = db.claim_task(conn, version=1)
    db.finish_task(
        conn, t, status="ok", ref="img", reasons=[], state={}, reference=None, summary={}, seconds=1.0, session_key="sk"
    )
    lapsing = db.claim_task(conn, version=1)
    conn.execute("update tr_snapshots set claimed_at = now() - interval '1 day' where key = %s", (lapsing.key,))
    again = db.claim_task(conn, version=1, cap_attempts=3)
    assert again.key == lapsing.key
    assert conn.execute("select attempts from tr_snapshots where key = %s", (again.key,)).fetchone()[0] == 2
    assert conn.execute("select status, ref from tr_snapshots where key = %s", (t.key,)).fetchone() == ("ok", "img")


def test_a_snapshot_that_keeps_failing_stops_being_tried(conn):
    seed(conn, sessions=("s1",))
    for _ in range(2):  # a failure is tried again at once, not after its lease
        t = db.claim_task(conn, version=1, cap_attempts=2)
        assert t.first_request_id == "s1-r1"
        db.finish_task(
            conn,
            t,
            status="failed",
            ref=None,
            reasons=["boom"],
            state=None,
            reference=None,
            summary=None,
            seconds=0.0,
            session_key=None,
        )
    assert db.claim_task(conn, version=1, cap_attempts=2).first_request_id == "s1-r2", "one at its cap is passed over"


def test_a_sessions_tasks_wait_while_its_snapshot_is_made(conn):
    """A sibling claimed while its session's snapshot installs would only
    fail, and fail again, until its attempts run out."""
    seed(conn)
    db.claim_task(conn, version=1)
    assert db.claim_session_snapshot(conn, "o1", "sk", "s1", "docker", [])
    assert db.claim_task(conn, version=1) is None, "its sibling waits"
    db.finish_session_snapshot(conn, "o1", "sk", status="ok", ref="img", reasons=[], seconds=1.0)
    sibling = db.claim_task(conn, version=1)
    assert sibling.first_request_id == "s1-r2"
    assert conn.execute("select attempts from tr_snapshots where key = %s", (sibling.key,)).fetchone()[0] == 1


def test_a_task_handed_back_keeps_its_attempts(conn):
    seed(conn, sessions=("s1",))
    t = db.claim_task(conn, version=1)
    db.release_task(conn, t, "waiting for its session's snapshot")
    again = db.claim_task(conn, version=1)
    assert again.key == t.key
    assert conn.execute("select attempts from tr_snapshots where key = %s", (t.key,)).fetchone()[0] == 1


def test_a_provider_switch_snapshots_the_task_again(conn):
    """A snapshot is the provider's own: a Docker image id is nothing to Modal."""
    seed(conn, sessions=("s1",))
    t = db.claim_task(conn, version=1)
    db.finish_task(
        conn, t, status="ok", ref="img", reasons=[], state={}, reference=None, summary={}, seconds=1.0, session_key="sk"
    )
    conn.execute("update org_sandbox set provider = 'modal', modal_token_id = 'ak-1', modal_token_secret = '{}'")
    again = db.claim_task(conn, version=1)
    assert (again.first_request_id, again.provider) == ("s1-r1", "modal")
    assert again.key != t.key


def test_the_claim_carries_the_claimed_candidates_own_type(conn):
    """Candidates of an older labelling share the span's start; the claimed
    one's type decides which gates run."""
    conn.execute(
        "insert into tr_candidates (org_id, session_id, agent_id, first_request_id, last_request_id, turns, "
        "task_type, labels, fingerprint, segmenter_version) values ('o1', 's1', 'main', 's1-r1', 's1-r1', 1, "
        "'planning', '{}', 'old', 1)"
    )
    seed(conn, sessions=("s1",))
    t = db.claim_task(conn, version=1)
    assert (t.first_request_id, t.task_type) == ("s1-r1", "coding:implement")
    stored = conn.execute("select task_type from tr_snapshots where key = %s", (t.key,)).fetchone()[0]
    assert stored == "coding:implement"


def test_replay_cells_and_harness_layers_count_against_the_cap_too(conn):
    seed(conn, cap=2)
    conn.execute(
        "insert into replay_runs (org_id, id, dataset_id, label, harness, models, settings, cells, status, "
        "created_by) values ('o1', 'run_1', 'd1', 'l', 'claude-code', '{m}', '{}', 1, 'running', 'u')"
    )
    conn.execute(
        "insert into replay_cells (org_id, id, run_id, task_id, model, harness, status, claimed_at) "
        "values ('o1', 'c1', 'run_1', 'tr-1', 'm', 'claude-code', 'running', now())"
    )
    conn.execute(
        "insert into replay_images (org_id, snapshot_key, bundle, provider, status, claimed_at) "
        "values ('o1', 'sk', 'b', 'docker', 'running', now())"
    )
    assert db.claim_task(conn, version=1) is None
