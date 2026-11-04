"""Fix spans beside the segmenter's candidates, against a real Postgres
(TUNELOOP_TEST_DATABASE_URL): every claim reads both, and none reads a task a
span fix replaced."""

import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_drafts_db import SNAPSHOT_VERSION, snapshotted, with_model
from tuneloop_mining import db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def merged(c, first="s1-r1", last="s1-r2", supersedes=("s1-r1", "s1-r2")):
    """The verifier merged candidates 1 and 2 of s1 into one span."""
    root = db.task_key("s1", "main", "s1-r1", "s1-r1", "coding:implement")
    return db.save_fix_span(
        c,
        db.FixSpan(
            org_id="o1",
            session_id="s1",
            agent_id="main",
            first_request_id=first,
            last_request_id=last,
            turns=2,
            task_type="coding:implement",
            labels={"task_type": "coding:implement"},
            fingerprint="fp",
            segmenter_version=1,
            derived_from=root,
            fix_version=1,
            fix_root=root,
            supersedes=[db.task_key("s1", "main", r, r, "coding:implement") for r in supersedes],
        ),
    )


def test_the_task_key_in_python_is_the_claims(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    snapshotted(conn, n=1)
    job = db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION)
    assert job.task_key == db.task_key("s1", "main", "s1-r1", "s1-r1", "coding:implement")


def test_a_fix_span_is_snapshotted_like_a_candidate_and_the_tasks_it_replaces_are_not(conn):  # noqa: F811
    seed(conn)
    key = merged(conn)
    assert key == db.task_key("s1", "main", "s1-r1", "s1-r2", "coding:implement")
    t = db.claim_task(conn, version=1)
    assert (t.first_request_id, t.last_request_id) == ("s1-r1", "s1-r2")
    assert db.claim_task(conn, version=1) is None, "both candidates it covers are replaced"


def test_a_span_replaces_only_what_it_names(conn):  # noqa: F811
    seed(conn)
    merged(conn, last="s1-r1b", supersedes=("s1-r1",))  # a split of candidate 1
    got = []
    while t := db.claim_task(conn, version=1):
        got.append((t.first_request_id, t.last_request_id))
    assert sorted(got) == [("s1-r1", "s1-r1b"), ("s1-r2", "s1-r2")], "the span, and the candidate it left alone"


def test_a_fix_span_is_drafted_with_its_own_type_and_labels(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    merged(conn)
    key = db.snapshot_key("s1", "main", "s1-r1", "s1-r2", "coding:implement", "docker", None, SNAPSHOT_VERSION)
    conn.execute(
        "insert into tr_snapshots (org_id, key, session_id, agent_id, first_request_id, last_request_id, "
        "task_type, provider, status, version) values ('o1', %s, 's1', 'main', 's1-r1', 's1-r2', "
        "'coding:implement', 'docker', 'ok', %s)",
        (key, SNAPSHOT_VERSION),
    )
    snapshotted(conn, n=1)  # the replaced candidate's own snapshot, from before the fix
    job = db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION)
    assert (job.last_request_id, job.turns, job.labels) == ("s1-r2", 2, {"task_type": "coding:implement"})
    assert db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION) is None


def test_the_segmenters_count_of_a_dataset_is_left_alone(conn):  # noqa: F811
    """Mining oversamples by tr_candidates: a fix span is not one more."""
    seed(conn)
    merged(conn)
    assert conn.execute("select count(*) from tr_candidates").fetchone()[0] == 2
    assert conn.execute("select count(*) from tr_mining_candidates").fetchone()[0] == 1
