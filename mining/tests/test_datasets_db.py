"""Mining a dataset's candidates, against a real Postgres
(TUNELOOP_TEST_DATABASE_URL): claiming the dataset, picking its sessions, and
writing what the segmenter cut."""

import gzip
import json

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from tuneloop_mining import db
from tuneloop_mining.segment import MAIN, Candidate

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")

LEASE = 300


def dataset_row(c, org, id, since_days=None, owners=None):
    c.execute("insert into datasets (org_id, id, name, created_by, size, since, owners) "
              "values (%s, %s, %s, 'u_owner', 10, now() - make_interval(days => %s), %s)",
              (org, id, id, since_days, owners))


def org(c, id):
    c.execute("insert into organizations (id, name, slug) values (%s, %s, %s)", (id, id, id))


def key_of(c, org, id, user):
    c.execute("insert into api_keys (id, org_id, user_id, name, prefix, hash) values (%s, %s, %s, %s, %s, %s)",
              (id, org, user, id, id, id))


def rebuilt_session(c, org, id, key, days, doc=True, synthetic=None):
    """A session as the rebuild leaves it, `days` old, opened on `key`; one
    without a document is still waiting. `synthetic` is the reason a client
    gave for it not being developer work."""
    c.execute("insert into sessions (org_id, session_id, source, key_id, first_request_at, last_request_at, started_at, "
              "synthetic) values (%s, %s, 'claude-code', %s, now() - make_interval(days => %s), "
              "now() - make_interval(days => %s), now() - make_interval(days => %s), %s)",
              (org, id, key, days, days, days, synthetic))
    if doc:
        c.execute("insert into session_blobs (org_id, session_id, gz) values (%s, %s, %s)",
                  (org, id, gzip.compress(json.dumps({"sessionId": id, "events": []}).encode())))


def status(c, id):
    return c.execute("select status, error, spent_usd, finished_at is not null from datasets where id = %s",
                     (id,)).fetchone()


def candidate(first, turns, last=None):
    return Candidate(MAIN, first, last or first, turns, "coding:implement", {"task_type": "coding:implement"},
                     "add the endpoint")


def test_a_dataset_is_claimed_once_and_a_lapsed_claim_is_taken_over_and_cannot_write(conn):  # noqa: F811
    """One worker has a dataset at a time. A worker whose lease lapsed has
    lost it, and cannot renew it or say how it ended."""
    dataset_row(conn, "org_alpha", "ds_1")
    first = db.claim_dataset(conn, LEASE, 3)
    assert (first.id, first.size, first.attempts) == ("ds_1", 10, 1)
    assert db.claim_dataset(conn, LEASE, 3) is None, "the lease holds"

    # A lease of nothing has lapsed at once: another worker takes it over.
    second = db.claim_dataset(conn, 0, 3)
    assert second.attempts == 2
    assert not db.renew_dataset(conn, first, 0.5)
    assert not db.finish_dataset(conn, first, "ready", None, 3)

    assert db.renew_dataset(conn, second, 0.25)
    assert db.renew_dataset(conn, second, 0.5), "a renewal moves the lease it holds"
    assert db.finish_dataset(conn, second, "ready", None, 3)
    assert status(conn, "ds_1") == ("ready", None, 0.75, True)
    assert db.claim_dataset(conn, 0, 3) is None, "a dataset that is ready is done"


def test_a_failed_attempt_is_retried_until_its_tries_run_out_and_a_refusal_is_not(conn):  # noqa: F811
    dataset_row(conn, "org_alpha", "ds_1")
    claimed = db.claim_dataset(conn, LEASE, 2)
    assert db.finish_dataset(conn, claimed, "failed", "connection reset", 2)
    assert status(conn, "ds_1")[0] == "queued"

    again = db.claim_dataset(conn, LEASE, 2)
    assert again.attempts == 2
    assert db.finish_dataset(conn, again, "failed", "connection reset", 2)
    assert status(conn, "ds_1") == ("failed", "connection reset", 0.0, True)

    dataset_row(conn, "org_alpha", "ds_2")
    claimed = db.claim_dataset(conn, LEASE, 2)
    assert claimed.id == "ds_2"
    assert db.finish_dataset(conn, claimed, "refused", "no classifier is published", 2)
    assert status(conn, "ds_2")[0] == "failed"


def test_a_dataset_whose_last_attempt_never_finished_fails_when_its_lease_lapses(conn):  # noqa: F811
    """A last attempt whose worker never said how it ended leaves no attempt
    to claim the dataset with. Once its lease lapses it has failed, rather
    than reading as running for good."""
    dataset_row(conn, "org_alpha", "ds_1")
    assert db.claim_dataset(conn, LEASE, 1) is not None
    # Its worker may still be on it while the lease holds.
    assert db.claim_dataset(conn, LEASE, 1) is None
    assert status(conn, "ds_1")[0] == "running"

    assert db.claim_dataset(conn, 0, 1) is None
    assert status(conn, "ds_1") == ("failed", "the last of its 1 attempts stopped without finishing", 0.0, True)


def test_a_dataset_picks_rebuilt_sessions_in_its_window_on_its_owners_keys_once(conn):  # noqa: F811
    org(conn, "org_alpha")
    org(conn, "org_beta")
    key_of(conn, "org_alpha", "k_alice", "u_alice")
    key_of(conn, "org_alpha", "k_bob", "u_bob")
    key_of(conn, "org_beta", "k_beta", "u_alice")
    rebuilt_session(conn, "org_alpha", "s_in", "k_alice", 1)
    rebuilt_session(conn, "org_alpha", "s_in2", "k_alice", 2)
    rebuilt_session(conn, "org_alpha", "s_old", "k_alice", 40)
    rebuilt_session(conn, "org_alpha", "s_bob", "k_bob", 1)
    rebuilt_session(conn, "org_alpha", "s_waiting", "k_alice", 1, doc=False)
    rebuilt_session(conn, "org_beta", "s_beta", "k_beta", 1)
    dataset_row(conn, "org_alpha", "ds_1", since_days=30, owners=["u_alice"])
    claimed = db.claim_dataset(conn, LEASE, 3)

    picked = sorted(db.pick_dataset_sessions(conn, claimed, 10))
    assert picked == ["s_in", "s_in2"]
    # Not done with yet, so an attempt that lapsed would pick them up again.
    assert sorted(db.pick_dataset_sessions(conn, claimed, 10)) == ["s_in", "s_in2"]
    for session in picked:
        assert db.session_segmented(conn, claimed, session)
    assert db.pick_dataset_sessions(conn, claimed, 10) == []


def test_a_dataset_never_picks_a_synthetic_session_whatever_its_key(conn):  # noqa: F811
    """A session a client marked as not developer work (docs/synthetic-traffic.md)
    is never picked: a replay on a developer's own key, and the mining model's
    own calls (the verifier's are many turns long), which mark themselves. The
    mark is all a pick reads, so an unmarked session on the Mining key is
    picked like anyone's."""
    org(conn, "org_alpha")
    key_of(conn, "org_alpha", "k_alice", "u_alice")
    key_of(conn, "org_alpha", "k_mining", "u_alice")
    conn.execute("insert into org_sandbox (org_id, provider, mining_model, mining_key_id, updated_by) "
                 "values ('org_alpha', 'docker', 'bedrock/claude-opus-5-5', 'k_mining', 'u_alice')")
    rebuilt_session(conn, "org_alpha", "s_dev", "k_alice", 1)
    rebuilt_session(conn, "org_alpha", "s_replay", "k_alice", 1, synthetic="replay")
    rebuilt_session(conn, "org_alpha", "s_verifier", "k_mining", 1, synthetic="mining")
    rebuilt_session(conn, "org_alpha", "s_unmarked", "k_mining", 1)
    dataset_row(conn, "org_alpha", "ds_1", owners=["u_alice"])
    claimed = db.claim_dataset(conn, LEASE, 3)
    assert sorted(db.pick_dataset_sessions(conn, claimed, 10)) == ["s_dev", "s_unmarked"]


def test_a_fix_span_is_not_a_candidate_oversampling_counts(conn):  # noqa: F811
    """A span the verifier asked for is a task of its own (`tr_fix_spans`),
    but not a candidate the segmenter cut: oversampling counts only those."""
    org(conn, "org_alpha")
    key_of(conn, "org_alpha", "k_alice", "u_alice")
    rebuilt_session(conn, "org_alpha", "s1", "k_alice", 1)
    dataset_row(conn, "org_alpha", "ds_1")
    claimed = db.claim_dataset(conn, LEASE, 3)
    db.pick_dataset_sessions(conn, claimed, 10)
    assert db.dataset_question(conn, claimed, "fp", 1)
    db.replace_candidates(conn, "org_alpha", "s1", "fp", 1, [candidate("r1", 3, last="r3")])
    conn.execute("insert into tr_fix_spans (org_id, task_key, session_id, agent_id, first_request_id, last_request_id, "
                 "turns, task_type, labels, fingerprint, segmenter_version, derived_from, fix_version, fix_root, "
                 "supersedes) values ('org_alpha', 'span', 's1', 'main', 'r1', 'r2', 2, 'coding:implement', '{}', "
                 "'fp', 1, 'root', 1, 'root', '{}'), ('org_alpha', 'split', 's1', 'main', 'r3', 'r3', 1, "
                 "'coding:implement', '{}', 'fp', 1, 'root', 1, 'root', '{}')")
    assert db.dataset_candidates(conn, claimed) == 1
    assert conn.execute("select count(*) from tr_mining_candidates").fetchone()[0] == 3, \
        "the claims see the candidate and both spans"


def test_a_dataset_mined_under_a_new_question_or_segmenter_does_its_sessions_again(conn):  # noqa: F811
    """A dataset's candidates are those of its question and segmenter. A retry
    under another of either cannot count what an earlier attempt cut, so the
    sessions it finished are done again; under the same pair, nothing."""
    org(conn, "org_alpha")
    key_of(conn, "org_alpha", "k_alice", "u_alice")
    rebuilt_session(conn, "org_alpha", "s1", "k_alice", 1)
    dataset_row(conn, "org_alpha", "ds_1")
    claimed = db.claim_dataset(conn, LEASE, 3)

    def done_again(fingerprint, version):
        assert db.dataset_question(conn, claimed, fingerprint, version)
        again = db.pick_dataset_sessions(conn, claimed, 10)
        db.session_segmented(conn, claimed, "s1")
        return again

    assert done_again("fp1", 1) == ["s1"], "picked the first time"
    assert done_again("fp1", 1) == [], "the same pair: nothing to redo"
    assert done_again("fp2", 1) == ["s1"], "a new question"
    assert done_again("fp2", 2) == ["s1"], "a new segmenter"


def test_a_sessions_candidates_are_replaced_whole_and_counted_under_the_datasets_question(conn):  # noqa: F811
    org(conn, "org_alpha")
    key_of(conn, "org_alpha", "k_alice", "u_alice")
    rebuilt_session(conn, "org_alpha", "s1", "k_alice", 1)
    dataset_row(conn, "org_alpha", "ds_1")
    claimed = db.claim_dataset(conn, LEASE, 3)
    assert db.pick_dataset_sessions(conn, claimed, 10) == ["s1"]

    db.replace_candidates(conn, "org_alpha", "s1", "fp", 1, [candidate("r1", 2), candidate("r3", 1)])
    db.replace_candidates(conn, "org_alpha", "s1", "fp_other", 1, [candidate("r1", 1)])
    assert db.dataset_question(conn, claimed, "fp", 1)
    assert db.dataset_candidates(conn, claimed) == 2, "another question's candidates are not this dataset's"

    # Segmented again after the session grew: r3 is gone and r1 longer.
    db.replace_candidates(conn, "org_alpha", "s1", "fp", 1, [candidate("r1", 3)])
    assert db.dataset_candidates(conn, claimed) == 1
    row = conn.execute("select turns, labels, first_prompt from tr_candidates where session_id = 's1' "
                       "and fingerprint = 'fp'").fetchone()
    assert row == (3, {"task_type": "coding:implement"}, "add the endpoint")


def test_a_worker_that_lost_its_dataset_cannot_record_a_session_or_its_question(conn):  # noqa: F811
    """Its writes present the lease, so it stops at the next one rather than
    marking sessions done for the worker that took the dataset over."""
    org(conn, "org_alpha")
    key_of(conn, "org_alpha", "k_alice", "u_alice")
    rebuilt_session(conn, "org_alpha", "s1", "k_alice", 1)
    dataset_row(conn, "org_alpha", "ds_1")
    lost = db.claim_dataset(conn, 0, 3)
    assert db.pick_dataset_sessions(conn, lost, 10) == ["s1"]
    taken = db.claim_dataset(conn, 0, 3)

    assert not db.session_segmented(conn, lost, "s1")
    assert not db.dataset_question(conn, lost, "fp", 1)
    assert db.pick_dataset_sessions(conn, taken, 10) == ["s1"], "still the new worker's to do"
    assert db.session_segmented(conn, taken, "s1")


def test_a_dataset_being_mined_is_in_flight(conn):  # noqa: F811
    dataset_row(conn, "org_alpha", "ds_1")
    db.claim_dataset(conn, db.LEASE_DATASET_S, 3)
    assert db.in_flight(conn) == {"datasets": 1}
    conn.execute("update datasets set claimed_at = now() - make_interval(secs => %s)", (db.LEASE_DATASET_S + 60,))
    assert db.in_flight(conn) == {}
