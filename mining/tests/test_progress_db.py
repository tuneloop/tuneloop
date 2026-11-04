"""Where each of a dataset's tasks stands (`tr_task_progress`): the stage it
reached, what came of it there, and whether it has come to an end. The worker
closes datasets by it and the control plane's Benchmarks tab shows it, so
both read the one definition. Against a real Postgres
(TUNELOOP_TEST_DATABASE_URL)."""

import json

import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_drafts_db import SNAPSHOT_VERSION, snapshotted, with_model
from test_freeze_db import frozen
from test_verify_db import DRAFT, VERIFY, drafted, judged
from tuneloop_mining import db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def record(c, **kw):
    db.record_versions(
        c,
        **{
            "snapshot_version": SNAPSHOT_VERSION,
            "draft_version": DRAFT,
            "verify_version": VERIFY,
            "max_rounds": 2,
            **kw,
        },
    )


def rows(c):
    """Each candidate's (first request, stage, status, ended)."""
    return c.execute(
        "select first_request_id, stage, status, ended from tr_task_progress "
        "where org_id = 'o1' and dataset_id = 'd1' order by first_request_id"
    ).fetchall()


def row(c, n):
    names = ("stage", "status", "ended", "reasons", "dropped_by", "task_id")
    found = c.execute(
        "select " + ", ".join(names) + " from tr_task_progress where first_request_id = %s", (f"s1-r{n}",)
    ).fetchone()
    return dict(zip(names, found))


def test_a_task_with_nothing_made_waits_for_its_snapshot(conn):  # noqa: F811
    seed(conn)
    record(conn)
    assert rows(conn) == [("s1-r1", "snapshot", "waiting", False), ("s1-r2", "snapshot", "waiting", False)]


def test_a_task_stands_at_the_first_stage_not_done(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    record(conn)
    snapshotted(conn, n=1)
    assert row(conn, 1)["stage"] == "draft" and row(conn, 1)["status"] == "waiting"
    key = drafted(conn, n=2, status="running")
    assert (row(conn, 2)["stage"], row(conn, 2)["status"]) == ("draft", "running")
    conn.execute("update tr_draft_jobs set status = 'ok' where task_key = %s", (key,))
    assert (row(conn, 2)["stage"], row(conn, 2)["status"]) == ("verify", "waiting")
    judged(conn, key, "pass")
    assert (row(conn, 2)["stage"], row(conn, 2)["status"], row(conn, 2)["ended"]) == ("freeze", "waiting", False)


def test_a_drop_says_why_at_the_stage_it_happened(conn):  # noqa: F811
    seed(conn)
    record(conn)
    key = snapshotted(conn, n=1, status="dropped")
    conn.execute(
        "update tr_snapshots set reasons = %s where key = %s",
        (json.dumps(["subagent /root/a's task was sent encrypted, so nothing says what it was asked"]), key),
    )
    r = row(conn, 1)
    assert (r["stage"], r["status"], r["ended"]) == ("snapshot", "dropped", True)
    assert r["reasons"] == ["subagent /root/a's task was sent encrypted, so nothing says what it was asked"]


def test_a_verifiers_drop_names_the_checks_and_criteria_that_dropped_it(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    record(conn)
    key = drafted(conn, n=1)
    judged(conn, key, "drop")
    conn.execute(
        "update tr_verifications set checks = %s, findings = %s where task_key = %s",
        (
            json.dumps(
                [
                    {"name": "start_clean", "ok": False, "severity": "drop", "detail": "dirty"},
                    {"name": "placement", "ok": False, "severity": "warn", "detail": "w"},
                    {"name": "has_snapshot", "ok": True, "severity": "drop", "detail": ""},
                ]
            ),
            json.dumps(
                {
                    "summary": "It needs a database.",
                    "criteria": {
                        "environment_sufficient": {"verdict": "drop"},
                        "well_specified": {"verdict": "fix"},
                        "no_leakage": {"verdict": "pass"},
                    },
                }
            ),
            key,
        ),
    )
    r = row(conn, 1)
    assert (r["stage"], r["status"], r["ended"]) == ("verify", "dropped", True)
    assert sorted(r["dropped_by"]) == ["environment_sufficient", "start_clean"]


@pytest.mark.parametrize(
    "ending,status",
    [
        ("rounds", "out_of_rounds"),
        ("unchanged", "unchanged"),
        ("gave_up", "gave_up"),
        ("retrying", "retrying"),
        ("waiting", "waiting"),
    ],
)
def test_a_task_judged_fix(conn, ending, status):  # noqa: F811
    seed(conn)
    with_model(conn)
    record(conn)
    key = drafted(conn, n=1)
    judged(conn, key, "fix")
    fix = (
        "insert into tr_llm_fixes (org_id, task_key, version, spec_hash, fix_root, round, dataset_id, status, attempts) "
        "values ('o1', %s, %s, 'h', %s, %s, 'd1', %s, %s)"
    )
    if ending == "rounds":  # two earlier fixes on the line, on versions since replaced
        for r in (1, 2):
            conn.execute(fix, (key, 10 + r, key, r, "ok", 1))
    elif ending == "unchanged":  # it ran, and wrote no new version: nothing it applied changed the task
        conn.execute(fix, (key, 1, key, 1, "ok", 1))
    elif ending == "gave_up":
        conn.execute(fix, (key, 1, key, 1, "failed", db.MAX_ATTEMPTS))
    elif ending == "retrying":
        conn.execute(fix, (key, 1, key, 1, "failed", 1))
    r = row(conn, 1)
    assert (r["stage"], r["status"]) == ("fix", status)
    assert r["ended"] is (status in ("out_of_rounds", "unchanged", "gave_up"))


def test_a_job_that_keeps_failing_gives_up_at_the_cap_the_worker_recorded(conn):  # noqa: F811
    seed(conn)
    record(conn)
    key = snapshotted(conn, n=1, status="failed")
    conn.execute("update tr_snapshots set attempts = 2 where key = %s", (key,))
    assert (row(conn, 1)["status"], row(conn, 1)["ended"]) == ("retrying", False)
    record(conn, max_attempts=2)
    assert (row(conn, 1)["status"], row(conn, 1)["ended"]) == ("gave_up", True)


def test_a_task_frozen_into_the_dataset_has_ended_and_names_its_frozen_task(conn):  # noqa: F811
    seed(conn)
    record(conn)
    tid, key = frozen(conn, n=1)
    assert row(conn, 1)["stage"] == "snapshot", "frozen for another dataset: not this one's end"
    db.add_to_datasets(conn, "o1", tid, key)
    r = row(conn, 1)
    assert (r["stage"], r["status"], r["ended"], r["task_id"]) == ("frozen", "frozen", True, tid)


def test_rows_are_read_at_the_versions_the_worker_recorded(conn):  # noqa: F811
    seed(conn)
    record(conn)
    snapshotted(conn, n=1)
    assert row(conn, 1)["stage"] == "draft"
    record(conn, snapshot_version=SNAPSHOT_VERSION + 1)
    assert (row(conn, 1)["stage"], row(conn, 1)["status"]) == ("snapshot", "waiting"), (
        "a new planner snapshots every task again"
    )


def test_recording_versions_replaces_the_last_record(conn):  # noqa: F811
    record(conn, snapshot_version=7)
    record(conn, snapshot_version=8, max_attempts=5)
    assert conn.execute(
        "select snapshot_version, draft_version, verify_version, max_rounds, max_attempts from tr_mining_versions"
    ).fetchall() == [(8, DRAFT, VERIFY, 2, 5)]


def test_without_a_sandbox_setup_a_task_waits_rather_than_ending(conn):  # noqa: F811
    seed(conn)
    record(conn)
    snapshotted(conn, n=1, status="dropped")
    conn.execute("delete from org_sandbox")
    assert rows(conn) == [("s1-r1", "snapshot", "waiting", False), ("s1-r2", "snapshot", "waiting", False)]


def test_the_worker_records_the_versions_its_claims_take(conn):  # noqa: F811
    from tuneloop_mining import fix, worker

    worker.record_versions(conn)
    assert conn.execute(
        "select snapshot_version, draft_version, verify_version, max_rounds, max_attempts from tr_mining_versions"
    ).fetchone() == (worker.VERSION, worker.DRAFT_VERSION, worker.VERIFY_VERSION, fix.MAX_ROUNDS, db.MAX_ATTEMPTS)
