"""Claiming verifications, fixes and freezes, against a real Postgres
(TUNELOOP_TEST_DATABASE_URL)."""

import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_drafts_db import SNAPSHOT_VERSION, snapshotted, with_model
from test_spec import spec
from tuneloop_mining import db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")
VERIFY, DRAFT = 1, 1


def drafted(c, n=1, status="ok"):
    """Candidate `n` of s1, snapshotted, its draft job done and a spec kept."""
    snapshotted(c, n=n)
    key = db.task_key("s1", "main", f"s1-r{n}", f"s1-r{n}", "coding:implement")
    c.execute("insert into tr_draft_jobs (org_id, task_key, draft_version, session_id, agent_id, first_request_id, "
              "last_request_id, snapshot_key, dataset_id, status) values ('o1', %s, %s, 's1', 'main', %s, %s, 'k', 'd1', %s)",
              (key, DRAFT, f"s1-r{n}", f"s1-r{n}", status))
    db.save_draft(c, "o1", key, spec(task_type=f"coding:implement"))
    return key


def claim(c, **kw):
    return db.claim_verify(c, verify_version=VERIFY, draft_version=DRAFT, snapshot_version=SNAPSHOT_VERSION, **kw)


def test_a_drafted_task_is_claimed_once_to_verify_its_latest_version(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    key = drafted(conn)
    drafted(conn, n=2, status="running")  # still drafting: its latest version may change
    job = claim(conn)
    assert (job.task_key, job.version, job.dataset_id, job.verdict) == (key, 1, "d1", None)
    assert job.spec_hash == spec(task_type="coding:implement").content_hash()
    assert claim(conn) is None
    db.finish_verify(conn, job, status="ok", verdict="fix", checks=[], findings={}, model="m", session=None, reasons=[],
                     input_tokens=1, output_tokens=1, seconds=1.0, snapshot_ref="img")
    assert claim(conn) is None, "judged"
    db.save_draft(conn, "o1", key, spec(task_type="coding:debug"))  # a fix wrote a new version
    assert claim(conn).version == 2


def test_a_verification_takes_a_sandbox_from_the_organizations_cap(conn):  # noqa: F811
    seed(conn, cap=1)
    with_model(conn)
    drafted(conn)
    drafted(conn, n=2)
    assert claim(conn) is not None
    assert claim(conn) is None, "the one sandbox is in use"
    assert db.claim_task(conn, version=SNAPSHOT_VERSION) is None, "and snapshots wait for it too"


def test_a_failed_verification_is_tried_again_and_a_pass_that_never_froze_keeps_its_verdict(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    drafted(conn)
    job = claim(conn)
    db.finish_verify(conn, job, status="failed", verdict="pass", checks=[], findings={"verdict": "pass"}, model="m",
                     session=None, reasons=["freeze: boom"], input_tokens=5, output_tokens=1, seconds=1.0,
                     snapshot_ref="img")
    again = claim(conn)
    assert (again.task_key, again.verdict) == (job.task_key, "pass"), "only the freeze is left to do"
    assert conn.execute("select attempts, input_tokens from tr_verifications").fetchone() == (2, 5)


def test_a_judged_task_does_not_hold_up_the_next(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    drafted(conn)
    second = drafted(conn, n=2)
    job = claim(conn)
    db.finish_verify(conn, job, status="ok", verdict="drop", checks=[], findings={}, model=None, session=None,
                     reasons=[], input_tokens=0, output_tokens=0, seconds=0.1, snapshot_ref=None)
    assert claim(conn).task_key == second
