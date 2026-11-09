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
    """Candidate `n` of s1, snapshotted, its draft job done on that snapshot and a spec kept."""
    snapshot_key = snapshotted(c, n=n)
    key = db.task_key("s1", "main", f"s1-r{n}", f"s1-r{n}", "coding:implement")
    c.execute(
        "insert into tr_draft_jobs (org_id, task_key, draft_version, session_id, agent_id, first_request_id, "
        "last_request_id, snapshot_key, dataset_id, status) values ('o1', %s, %s, 's1', 'main', %s, %s, %s, 'd1', %s)",
        (key, DRAFT, f"s1-r{n}", f"s1-r{n}", snapshot_key, status),
    )
    db.save_draft(c, "o1", key, spec(task_type="coding:implement"))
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
    db.finish_verify(
        conn,
        job,
        status="ok",
        verdict="fix",
        checks=[],
        findings={},
        model="m",
        session=None,
        reasons=[],
        input_tokens=1,
        output_tokens=1,
        seconds=1.0,
        snapshot_ref="img",
    )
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
    db.finish_verify(
        conn,
        job,
        status="failed",
        verdict="pass",
        checks=[],
        findings={"verdict": "pass"},
        model="m",
        session=None,
        reasons=["freeze: boom"],
        input_tokens=5,
        output_tokens=1,
        seconds=1.0,
        snapshot_ref="img",
    )
    again = claim(conn)
    assert (again.task_key, again.verdict) == (job.task_key, "pass"), "only the freeze is left to do"
    assert conn.execute("select attempts, input_tokens from tr_verifications").fetchone() == (2, 5)


def test_a_task_judged_on_another_snapshot_is_judged_again_from_the_start(conn):  # noqa: F811
    """A task snapshotted again (a new snapshot version: the replay fixed) has another sandbox, so what the verifier
    found in the old one doesn't stand: until it is judged again, its progress waits on the verifier, and the claim
    starts over, with no verdict to carry and its attempts back to the first."""
    seed(conn)
    with_model(conn)
    key = drafted(conn)
    job = claim(conn)
    db.finish_verify(
        conn,
        job,
        status="ok",
        verdict="pass",
        checks=[{"name": "x", "ok": True}],
        findings={"summary": "in the old sandbox"},
        model="m",
        session={"blob": "b"},
        reasons=[],
        input_tokens=3,
        output_tokens=1,
        seconds=1.0,
        snapshot_ref="img",
    )
    assert claim(conn) is None, "judged on this snapshot"
    newer = snapshotted(conn, version=SNAPSHOT_VERSION + 1)
    # drafted again on it, the same spec: its version stands (`save_draft`)
    conn.execute("update tr_draft_jobs set snapshot_key = %s", (newer,))
    db.record_versions(
        conn, snapshot_version=SNAPSHOT_VERSION + 1, draft_version=DRAFT, verify_version=VERIFY, max_rounds=2
    )
    progress = "select stage, status, verdict from tr_task_progress where task_key = %s"
    assert conn.execute(progress, (key,)).fetchone() == ("verify", "waiting", None)
    again = db.claim_verify(conn, verify_version=VERIFY, draft_version=DRAFT, snapshot_version=SNAPSHOT_VERSION + 1)
    assert (again.task_key, again.snapshot_key, again.verdict) == (key, newer, None)
    row = conn.execute("select attempts, checks, findings, model, session, reasons from tr_verifications").fetchone()
    assert row == (1, [], {}, None, None, [])


def test_a_task_drafted_on_another_snapshot_waits_to_be_drafted_on_its_own(conn):  # noqa: F811
    """Its spec took its reference from the old snapshot: the verifier judges none until the task is drafted again
    on the new one, and its progress stands at the draft."""
    seed(conn)
    with_model(conn)
    key = drafted(conn)
    snapshotted(conn, version=SNAPSHOT_VERSION + 1)
    db.record_versions(
        conn, snapshot_version=SNAPSHOT_VERSION + 1, draft_version=DRAFT, verify_version=VERIFY, max_rounds=2
    )
    assert (
        db.claim_verify(conn, verify_version=VERIFY, draft_version=DRAFT, snapshot_version=SNAPSHOT_VERSION + 1) is None
    )
    progress = "select stage, status from tr_task_progress where task_key = %s"
    assert conn.execute(progress, (key,)).fetchone() == ("draft", "waiting")


def test_a_judged_task_does_not_hold_up_the_next(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    drafted(conn)
    second = drafted(conn, n=2)
    job = claim(conn)
    db.finish_verify(
        conn,
        job,
        status="ok",
        verdict="drop",
        checks=[],
        findings={},
        model=None,
        session=None,
        reasons=[],
        input_tokens=0,
        output_tokens=0,
        seconds=0.1,
        snapshot_ref=None,
    )
    assert claim(conn).task_key == second


# --- fixes -------------------------------------------------------------------------------


def snapshot_of(c, key, version=SNAPSHOT_VERSION):
    """The task's snapshot at `version`: the one a verification of it records being judged on."""
    rows = c.execute(
        "select key, session_id, agent_id, first_request_id, last_request_id, task_type from tr_snapshots "
        "where version = %s",
        (version,),
    ).fetchall()
    return next((k for k, *span in rows if db.task_key(*span) == key), "k")


def judged(c, key, verdict, version=1):
    c.execute(
        "insert into tr_verifications (org_id, task_key, version, spec_hash, verify_version, snapshot_key, "
        "dataset_id, status, verdict) select 'o1', %s, %s, spec_hash, %s, %s, 'd1', 'ok', %s from tr_task_drafts "
        "where task_key = %s and version = %s",
        (key, version, VERIFY, snapshot_of(c, key), verdict, key, version),
    )


def claim_fix(c, snapshot_version=SNAPSHOT_VERSION):
    return db.claim_fix(c, verify_version=VERIFY, max_rounds=2, snapshot_version=snapshot_version)


def test_a_fix_asked_for_in_another_snapshots_sandbox_is_not_made(conn):  # noqa: F811
    """What the verifier asked of the old sandbox doesn't stand in the new one: the task is judged there first."""
    seed(conn)
    with_model(conn)
    key = drafted(conn)
    judged(conn, key, "fix")
    snapshotted(conn, version=SNAPSHOT_VERSION + 1)
    assert claim_fix(conn, snapshot_version=SNAPSHOT_VERSION + 1) is None
    assert claim_fix(conn).task_key == key, "on the snapshot it was judged on"


def test_a_task_judged_fix_is_claimed_once_to_fix(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    key = drafted(conn)
    other = drafted(conn, n=2)
    judged(conn, other, "pass")
    assert claim_fix(conn) is None, "nothing judged fix"
    judged(conn, key, "fix")
    job = claim_fix(conn)
    assert (job.task_key, job.version, job.fix_root, job.round, job.dataset_id) == (key, 1, key, 1, "d1")
    assert claim_fix(conn) is None
    db.finish_fix(
        conn,
        job,
        status="ok",
        actions=[],
        result={"edits": ["input"]},
        model="m",
        reasons=[],
        input_tokens=1,
        output_tokens=1,
        seconds=1.0,
    )
    assert claim_fix(conn) is None, "fixed"


def test_a_line_of_fixes_stops_after_its_rounds_whichever_task_of_it_is_judged(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    key = drafted(conn)
    for version in (1, 2):
        if version == 2:
            db.save_draft(conn, "o1", key, spec(task_type="coding:debug"))
        judged(conn, key, "fix", version=version)
        job = claim_fix(conn)
        assert job.round == version
        db.finish_fix(
            conn,
            job,
            status="ok",
            actions=[],
            result={},
            model="m",
            reasons=[],
            input_tokens=0,
            output_tokens=0,
            seconds=0.1,
        )
    db.save_draft(conn, "o1", key, spec(task_type="coding:testing"))
    judged(conn, key, "fix", version=3)
    assert claim_fix(conn) is None, "two rounds spent"


def test_an_edit_is_kept_per_task_and_field(conn):  # noqa: F811
    from tuneloop_mining.fix import Edit

    db.save_edits(
        conn,
        "o1",
        [Edit("t1", "input", "sha1", "new words"), Edit("t1", "replay", "sha2", [{"x": 1}])],
        fix_key="t1",
        fix_version=1,
    )
    db.save_edits(conn, "o1", [Edit("t1", "input", "sha3", "newer words")], fix_key="t1", fix_version=2)
    got = sorted(db.edits(conn, "o1", "t1"), key=lambda e: e.field)
    assert [(e.field, e.original_sha, e.value) for e in got] == [
        ("input", "sha3", "newer words"),
        ("replay", "sha2", [{"x": 1}]),
    ]
    assert db.edits(conn, "o2", "t1") == []


def test_a_fixed_task_does_not_hold_up_the_next(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    first, second = drafted(conn), drafted(conn, n=2)
    judged(conn, first, "fix")
    judged(conn, second, "fix")
    job = claim_fix(conn)
    db.finish_fix(
        conn,
        job,
        status="ok",
        actions=[],
        result={},
        model="m",
        reasons=[],
        input_tokens=0,
        output_tokens=0,
        seconds=0.1,
    )
    assert claim_fix(conn).task_key == second
