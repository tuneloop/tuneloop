"""Claiming and keeping drafts, against a real Postgres (TUNELOOP_TEST_DATABASE_URL)."""

import hashlib
import json

import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_spec import spec
from tuneloop_mining import db
from tuneloop_mining.outside import Found
from tuneloop_mining.spec import Provenance

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")
SNAPSHOT_VERSION = 2


def snapshotted(c, org="o1", session="s1", n=1, status="ok", version=SNAPSHOT_VERSION, provider="docker"):
    """A task snapshot of candidate `n`, under the key the snapshot claim gives it."""
    key = db.snapshot_key(
        session, "main", f"{session}-r{n}", f"{session}-r{n}", "coding:implement", provider, None, version
    )
    c.execute(
        "insert into tr_snapshots (org_id, key, session_id, agent_id, first_request_id, last_request_id, task_type, "
        "provider, status, version, state, summary) values (%s, %s, %s, 'main', %s, %s, 'coding:implement', %s, %s, "
        "%s, '{}', %s)",
        (
            org,
            key,
            session,
            f"{session}-r{n}",
            f"{session}-r{n}",
            provider,
            status,
            version,
            json.dumps({"start": {"repo": "acme/router", "path": "/r"}}),
        ),
    )
    return key


def with_model(c, org="o1", seconds_ago=120):
    """The org's mining model and key, saved `seconds_ago`: long enough by
    default for its key to have reached the gateway."""
    c.execute(
        "update org_sandbox set mining_model = 'bedrock/claude-opus-5-5', mining_key_id = 'k1', "
        'mining_key = \'{"nonce": "n"}\', updated_at = now() - make_interval(secs => %s) '
        "where org_id = %s",
        (seconds_ago, org),
    )


def test_a_task_whose_snapshot_is_ok_is_claimed_once_for_drafting(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    key = snapshotted(conn, n=1)
    snapshotted(conn, n=2, status="dropped")
    job = db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION)
    assert (job.session_id, job.first_request_id, job.snapshot_key, job.dataset_id) == ("s1", "s1-r1", key, "d1")
    assert (job.task_type, job.turns, job.labels) == ("coding:implement", 1, {})
    assert db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION) is None, (
        "running, and the other dropped"
    )
    assert db.claim_draft(conn, draft_version=2, snapshot_version=SNAPSHOT_VERSION).task_key == job.task_key, (
        "a new drafting version drafts it again"
    )


def test_a_task_drafted_on_another_snapshot_is_drafted_again_from_the_start(conn):  # noqa: F811
    """A draft takes its reference and its calls' state from the snapshot it was drafted on, so a task snapshotted
    again (a new snapshot version: the replay fixed) is drafted again on the new one, with its attempts back to the
    first. A spec that comes out the same keeps its version, and its curation (`save_draft`)."""
    seed(conn)
    with_model(conn)
    snapshotted(conn, n=1)
    job = db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION)
    db.finish_draft(conn, job, status="ok", reasons=["kept"], input_tokens=5, output_tokens=1, seconds=1.0)
    assert db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION) is None, "drafted on this one"
    newer = snapshotted(conn, n=1, version=SNAPSHOT_VERSION + 1)
    again = db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION + 1)
    assert (again.task_key, again.snapshot_key) == (job.task_key, newer)
    row = conn.execute("select status, attempts, reasons, input_tokens from tr_draft_jobs").fetchone()
    assert row == ("running", 1, [], 5), "tokens add up: each was paid for"


def test_no_draft_is_claimed_without_a_mining_model_or_on_an_older_snapshot(conn):  # noqa: F811
    seed(conn)
    snapshotted(conn, n=1)
    assert db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION) is None
    with_model(conn)
    assert db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION + 1) is None
    assert db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION) is not None


def test_the_snapshot_drafted_is_the_one_the_current_provider_made(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    snapshotted(conn, n=1, provider="modal")  # before a switch to docker: no use to it
    assert db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION) is None
    key = snapshotted(conn, n=1)
    assert db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION).snapshot_key == key


def test_the_snapshot_key_in_python_is_the_claims(conn):  # noqa: F811
    seed(conn)
    conn.execute("update org_sandbox set provider = 'modal', modal_token_id = 'ak-1', modal_token_secret = '{}'")
    t = db.claim_task(conn, version=SNAPSHOT_VERSION)
    assert t.key == db.snapshot_key(
        "s1", "main", "s1-r1", "s1-r1", "coding:implement", "modal", "ak-1", SNAPSHOT_VERSION
    )


def test_no_draft_is_claimed_until_a_new_key_can_have_reached_the_gateway(conn):  # noqa: F811
    """The gateway takes up to 30s to learn a key the control plane minted; a
    draft asking before then gets a 401 and spends its attempts on nothing."""
    seed(conn)
    with_model(conn, seconds_ago=5)
    snapshotted(conn, n=1)
    assert db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION) is None
    with_model(conn, seconds_ago=db.SETTLE_S + 1)
    assert db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION) is not None


def test_a_failed_draft_is_tried_again_up_to_its_cap(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    snapshotted(conn, n=1)
    for _ in range(db.MAX_ATTEMPTS):
        job = db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION)
        db.finish_draft(conn, job, status="failed", reasons=["x"], input_tokens=5, output_tokens=1, seconds=1.0)
    assert db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION) is None
    row = conn.execute("select status, attempts, input_tokens from tr_draft_jobs").fetchone()
    assert row == ("failed", db.MAX_ATTEMPTS, 5 * db.MAX_ATTEMPTS), "each try was paid for"


def test_a_spec_is_kept_as_a_new_version_only_when_it_changed(conn):  # noqa: F811
    first = db.save_draft(conn, "o1", "t1", spec())
    assert first == 1
    assert db.save_draft(conn, "o1", "t1", spec()) is None, "a run that changes nothing writes nothing"
    curated = spec(provenance=Provenance("curated", "curate v1", "bedrock/claude-opus-5-5"))
    curated.reference.status = "curated"
    assert db.save_draft(conn, "o1", "t1", curated, parent=1) == 2
    assert db.save_draft(conn, "o1", "t1", spec()) is None, "the draft is unchanged, so its curation stands"
    assert db.save_draft(conn, "o1", "t1", spec(task_type="coding:debug")) == 3
    latest = db.latest_draft(conn, "o1", "t1")
    assert (latest.version, latest.stage, latest.spec["task_type"]) == (3, "draft", "coding:debug")
    assert db.latest_draft(conn, "o1", "t1", stage="curated").version == 2
    assert conn.execute("select parent_version, model from tr_task_drafts where version = 2").fetchone() == (
        1,
        "bedrock/claude-opus-5-5",
    )


def test_what_classify_calls_found_comes_back_per_session(conn):  # noqa: F811
    found = Found(
        classes=[
            {"tool_id": "a", "outside": True, "kind": "local-db-read", "write": False, "what": "db", "why": "w"},
            {"tool_id": "b", "outside": False, "kind": "none", "write": False, "what": "", "why": "edits"},
        ],
        writes=[{"tool_id": "k", "write": True, "why": "an update"}],
    )
    db.save_findings(conn, "o1", "s1", "m", found)
    db.save_findings(conn, "o1", "s1", "m", found)  # asked again: kept once
    got = db.findings(conn, "o1", "s1")
    assert got.classified == {"a", "b"} and got.judged == {"k"}
    assert got.classes == {
        "a": {"outside": True, "kind": "local-db-read", "write": False, "what": "db", "programs": []}
    }
    assert got.writes == {"k": True}
    assert db.findings(conn, "o2", "s1").classified == set(), "another organization's are not here"


def test_the_drafted_task_is_the_datasets_own_candidate_not_an_older_questions(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    # The older question's candidate is stored first, as it would have been.
    conn.execute("delete from tr_candidates where first_request_id = 's1-r1'")
    candidate = (
        "insert into tr_candidates (org_id, session_id, agent_id, first_request_id, last_request_id, turns, "
        "task_type, labels, fingerprint, segmenter_version) values ('o1', 's1', 'main', 's1-r1', 's1-r1', %s, "
        "%s, %s, %s, 1)"
    )
    conn.execute(candidate, (3, "coding:explore", '{"task_type": "coding:explore"}', "fa_old"))  # sorts first
    conn.execute(candidate, (1, "coding:implement", "{}", "fp"))
    snapshotted(conn, n=1)
    job = db.claim_draft(conn, draft_version=1, snapshot_version=SNAPSHOT_VERSION)
    assert (job.task_type, job.turns, job.labels) == ("coding:implement", 1, {})
    # A task is its span and its type: another question's type for the span is another task.
    span_and_type = "|".join(["s1", "main", "s1-r1", "s1-r1", "coding:implement"])
    assert job.task_key == hashlib.sha256(span_and_type.encode()).hexdigest()[:24]


def test_the_programs_classify_calls_named_are_the_organization_s_own(conn):  # noqa: F811
    """AL-236: what the model named across the organization's sessions, each program as the kind its calls were
    most often found, at this classify version only."""
    row = {"outside": True, "write": False, "what": "x", "why": "y"}
    db.save_findings(
        conn,
        "o1",
        "s1",
        "m",
        Found(
            classes=[
                {"tool_id": "a", "kind": "db", "programs": ["bq"], **row},
                {"tool_id": "b", "kind": "infra", "programs": ["bq", "vault"], **row},
            ]
        ),
    )
    db.save_findings(conn, "o1", "s2", "m", Found(classes=[{"tool_id": "c", "kind": "db", "programs": ["bq"], **row}]))
    db.save_findings(
        conn, "o2", "s9", "m", Found(classes=[{"tool_id": "d", "kind": "http", "programs": ["xh"], **row}])
    )
    conn.execute(
        "insert into tr_call_classes (org_id, session_id, tool_id, version, outside, kind, write, model, programs) "
        "values ('o1', 's0', 'old', 1, true, 'db', false, 'm', '{snowsql}')"
    )
    assert db.org_programs(conn, "o1") == {"bq": "db", "vault": "infra"}
