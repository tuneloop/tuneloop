"""Datasets filtered by signals, holding tasks frozen for others, and mined
again when short (docs/dataset-builder.md), against a real Postgres
(TUNELOOP_TEST_DATABASE_URL)."""

import json

import pytest

from test_close_db import close
from test_datasets_db import LEASE, key_of, org, rebuilt_session
from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_drafts_db import SNAPSHOT_VERSION, snapshotted, with_model
from test_freeze_db import frozen
from test_verify_db import DRAFT, VERIFY, drafted, judged
from tuneloop_mining import db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")

SUBSTANTIAL = {"complexity": ["substantial"]}


def matches(c, labels, filters):
    return c.execute(
        "select tr_labels_match(%s::jsonb, %s::jsonb)",
        (json.dumps(labels), None if filters is None else json.dumps(filters)),
    ).fetchone()[0]


def filtered(c, filters, dataset="d1"):
    c.execute("update datasets set filters = %s where id = %s", (json.dumps(filters), dataset))


def complexity(c, n, value, session="s1"):
    """Candidate `n` of `session` labelled `value`, as `router labels` would."""
    c.execute(
        "update tr_candidates set labels = %s where first_request_id = %s",
        (json.dumps({"task_type": "coding:implement", "complexity": value}), f"{session}-r{n}"),
    )


def ready_dataset(c, id, size=5, since_days=None, filters=None):
    c.execute(
        "insert into datasets (org_id, id, name, created_by, size, status, since, filters) "
        "values ('o1', %s, %s, 'u1', %s, 'ready', now() - make_interval(days => %s), %s)",
        (id, id, size, since_days, None if filters is None else json.dumps(filters)),
    )


def frozen_task(c, tid, session, value, n=1, versions=(SNAPSHOT_VERSION, VERIFY)):
    """A task frozen from candidate `n` of `session`, labelled `value`, under `versions` (snapshot, verify)."""
    first = f"{session}-r{n}"
    key = db.task_key(session, "main", first, first, "coding:implement")
    db.save_task(
        c,
        db.Frozen(
            org_id="o1",
            id=tid,
            task_key=key,
            draft_version=1,
            spec_hash="h",
            session_id=session,
            task_type="coding:implement",
            labels={"task_type": "coding:implement", "complexity": value},
            repo="acme/router",
            spec_version=1,
            sandbox={},
            host={"source": {"agent_id": "main", "first_request_id": first, "last_request_id": first, "turns": 2}},
            frozen_by="freeze v1",
            snapshot_version=versions[0],
            verify_version=versions[1],
        ),
    )
    return tid, key


def held(c, dataset="d1"):
    return [
        r[0] for r in c.execute("select task_id from dataset_tasks where dataset_id = %s order by task_id", (dataset,))
    ]


def two_sessions(c):
    """Organization o1, and two sessions on its key: one a day old, one forty."""
    org(c, "o1")
    key_of(c, "o1", "k1", "u1")
    rebuilt_session(c, "o1", "s_new", "k1", 1)
    rebuilt_session(c, "o1", "s_old", "k1", 40)


# -- What a filter takes ------------------------------------------------------


def test_a_task_passes_when_every_signal_named_has_one_of_its_values(conn):  # noqa: F811
    labels = {"task_type": "coding:debug", "complexity": "routine", "repo": "acme/api"}
    assert matches(conn, labels, None), "no filters: every task"
    assert matches(conn, labels, {"task_type": ["coding:plan", "coding:debug"]})
    assert matches(conn, labels, {"task_type": ["coding:debug"], "repo": ["acme/api"]}), "a header signal like any"
    assert not matches(conn, labels, {"task_type": ["coding:plan"]})
    assert not matches(conn, labels, {"task_type": ["coding:debug"], "complexity": ["substantial"]}), (
        "every signal named"
    )
    assert not matches(conn, {"task_type": "coding:debug"}, {"complexity": ["routine"]}), (
        "no label for a filtered signal: a turn still short of data, or no header sent"
    )


# -- The claims take only what the filters take -------------------------------


def test_a_candidate_the_filters_do_not_take_is_never_snapshotted(conn):  # noqa: F811
    seed(conn)
    complexity(conn, 1, "routine")
    complexity(conn, 2, "substantial")
    filtered(conn, SUBSTANTIAL)
    assert db.claim_task(conn, version=1).first_request_id == "s1-r2"
    assert db.claim_task(conn, version=1) is None, "s1-r1 is cut and kept, but not this dataset's to snapshot"


def test_nor_drafted_on_a_snapshot_another_dataset_made(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    complexity(conn, 1, "routine")
    complexity(conn, 2, "substantial")
    filtered(conn, SUBSTANTIAL)
    snapshotted(conn, n=1)
    assert db.claim_draft(conn, draft_version=DRAFT, snapshot_version=SNAPSHOT_VERSION) is None
    snapshotted(conn, n=2)
    assert db.claim_draft(conn, draft_version=DRAFT, snapshot_version=SNAPSHOT_VERSION).first_request_id == "s1-r2"


def test_nor_verified_or_fixed(conn):  # noqa: F811
    seed(conn)
    with_model(conn)
    complexity(conn, 1, "routine")
    filtered(conn, SUBSTANTIAL)
    key = drafted(conn, n=1)
    assert db.claim_verify(conn, verify_version=VERIFY, draft_version=DRAFT, snapshot_version=SNAPSHOT_VERSION) is None
    judged(conn, key, "fix")
    assert db.claim_fix(conn, verify_version=VERIFY, max_rounds=2, snapshot_version=SNAPSHOT_VERSION) is None


# -- Frozen tasks are reused ----------------------------------------------------


def test_a_ready_dataset_takes_a_matching_task_frozen_for_another(conn):  # noqa: F811
    """It never picked the session: the task is reused, not mined again. Not
    one its filters refuse, nor one whose session started outside its range."""
    two_sessions(conn)
    ready_dataset(conn, "d1", since_days=30, filters=SUBSTANTIAL)
    for tid, session, value, n in (
        ("tr-match", "s_new", "substantial", 1),
        ("tr-routine", "s_new", "routine", 2),
        ("tr-old", "s_old", "substantial", 1),
    ):
        db.add_to_datasets(conn, "o1", *frozen_task(conn, tid, session, value, n))
    assert held(conn) == ["tr-match"]


def test_a_dataset_made_after_a_task_froze_takes_it_at_the_next_tidy(conn):  # noqa: F811
    two_sessions(conn)
    frozen_task(conn, "tr-match", "s_new", "substantial")
    ready_dataset(conn, "d1", size=1, filters=SUBSTANTIAL)
    assert db.attach_frozen(conn) == ["d1"], "it fills the dataset"
    assert held(conn) == ["tr-match"]
    assert db.attach_frozen(conn) == []


def test_a_reused_task_stands_frozen_in_the_datasets_progress(conn):  # noqa: F811
    two_sessions(conn)
    ready_dataset(conn, "d1", filters=SUBSTANTIAL)
    tid, key = frozen_task(conn, "tr-match", "s_new", "substantial")
    conn.execute("insert into dataset_tasks (org_id, dataset_id, task_id) values ('o1', 'd1', %s)", (tid,))
    row = conn.execute(
        "select task_key, session_id, agent_id, first_request_id, turns, stage, status, ended, "
        "reused, task_id from tr_task_progress where dataset_id = 'd1'"
    ).fetchall()
    assert row == [(key, "s_new", "main", "s_new-r1", 2, "frozen", "frozen", True, True, tid)]


# -- Mined again when short ------------------------------------------------------


def short_after_round_one(c):
    """d1 asked for 3 and holds 1: of s1's two candidates, one froze and one
    was dropped at its snapshot. Every task it has has ended. `k1` is the
    organization's Mining key (`with_model`); a developer's sessions are on
    `k_dev`."""
    org(c, "o1")
    key_of(c, "o1", "k1", "u1")
    key_of(c, "o1", "k_dev", "u1")
    seed(c)
    c.execute("update datasets set size = 3")
    with_model(c)
    snapshotted(c, n=1, status="dropped")
    tid, key = frozen(c, n=2)
    db.add_to_datasets(c, "o1", tid, key)


def dataset(c):
    return c.execute(
        "select status, round, round_started_with, attempts, short_reason from datasets where id = 'd1'"
    ).fetchone()


def test_a_short_dataset_with_sessions_left_to_pick_is_mined_again(conn):  # noqa: F811
    short_after_round_one(conn)
    rebuilt_session(conn, "o1", "s2", "k_dev", 1)
    assert close(conn) == []
    assert dataset(conn) == ("queued", 2, 1, 0, None)
    assert db.claim_dataset(conn, LEASE, 3).round == 2


def test_a_short_dataset_with_no_session_left_in_its_range_is_done_short(conn):  # noqa: F811
    short_after_round_one(conn)
    assert close(conn) == ["d1"]
    assert dataset(conn)[0::4] == ("done", "no sessions left in its range")


def test_a_round_that_added_no_task_ends_the_dataset_short(conn):  # noqa: F811
    """Say every snapshot failed: mining the rest of the range would fail the same way."""
    short_after_round_one(conn)
    rebuilt_session(conn, "o1", "s2", "k_dev", 1)
    conn.execute("update datasets set round_started_with = 1")
    assert close(conn) == ["d1"]
    assert dataset(conn)[0::4] == ("done", "round 1 added no tasks")


# -- Picking sessions -------------------------------------------------------------


def test_a_session_already_cut_with_an_open_matching_candidate_is_picked_first(conn):  # noqa: F811
    """It needs no labelling and is known to match. Not one whose matching
    candidate has frozen or been dropped, nor one with no matching candidate."""
    org(conn, "o1")
    key_of(conn, "o1", "k1", "u1")
    for n in range(40):
        rebuilt_session(conn, "o1", f"s_fresh{n}", "k1", 1)
    cut = {"s_open": "substantial", "s_routine": "routine", "s_frozen": "substantial", "s_dropped": "substantial"}
    for session, value in cut.items():
        rebuilt_session(conn, "o1", session, "k1", 1)
        conn.execute(
            "insert into tr_candidates (org_id, session_id, agent_id, first_request_id, last_request_id, "
            "turns, task_type, labels, fingerprint, segmenter_version) values ('o1', %s, 'main', %s, %s, 1, "
            "'coding:implement', %s, 'fp', 1)",
            (
                session,
                f"{session}-r1",
                f"{session}-r1",
                json.dumps({"task_type": "coding:implement", "complexity": value}),
            ),
        )
    frozen_task(conn, "tr-frozen", "s_frozen", "substantial")
    snapshotted(conn, session="s_dropped", n=1, status="dropped")
    conn.execute(
        "insert into datasets (org_id, id, name, created_by, size, filters) values ('o1', 'd1', 'd1', 'u1', 5, %s)",
        (json.dumps(SUBSTANTIAL),),
    )
    ds = db.claim_dataset(conn, LEASE, 3)
    assert db.dataset_question(conn, ds, "fp", 1)
    assert db.pick_dataset_sessions(conn, ds, 1) == ["s_open"]


def test_a_task_frozen_under_older_versions_than_the_workers_is_never_reused(conn):  # noqa: F811
    """It is not what mining makes now (a snapshot replayed better, a new verifier), so its task is mined again and
    frozen as a new row; the old row stays, for the runs that replayed it. Versions not known count as older."""
    two_sessions(conn)
    ready_dataset(conn, "d1", filters=SUBSTANTIAL)
    db.record_versions(
        conn, snapshot_version=SNAPSHOT_VERSION, draft_version=DRAFT, verify_version=VERIFY, max_rounds=2
    )
    frozen_task(conn, "tr-now", "s_new", "substantial", 1)
    frozen_task(conn, "tr-old-snapshot", "s_new", "substantial", 2, versions=(SNAPSHOT_VERSION - 1, VERIFY))
    frozen_task(conn, "tr-old-verifier", "s_new", "substantial", 3, versions=(SNAPSHOT_VERSION, VERIFY - 1))
    frozen_task(conn, "tr-unknown", "s_new", "substantial", 4, versions=(None, None))
    in_range = lambda: sorted(r[0] for r in conn.execute("select task_id from tr_frozen_in_range('o1', null, null)"))
    assert in_range() == ["tr-now"]
    frozen_task(conn, "tr-again", "s_new", "substantial", 2)
    assert in_range() == ["tr-again", "tr-now"], "task 2 frozen again: the new row, not the old"
    assert db.attach_frozen(conn) == []
    assert held(conn) == ["tr-again", "tr-now"]


def test_a_session_whose_task_froze_under_older_versions_is_open_again(conn):  # noqa: F811
    """Its matching candidate is mined again (it needs no labelling), so it is picked first, as any open match is."""
    org(conn, "o1")
    key_of(conn, "o1", "k1", "u1")
    for n in range(40):
        rebuilt_session(conn, "o1", f"s_fresh{n}", "k1", 1)
    rebuilt_session(conn, "o1", "s_stale", "k1", 1)
    conn.execute(
        "insert into tr_candidates (org_id, session_id, agent_id, first_request_id, last_request_id, turns, task_type, "
        "labels, fingerprint, segmenter_version) values ('o1', 's_stale', 'main', 's_stale-r1', 's_stale-r1', 1, "
        "'coding:implement', %s, 'fp', 1)",
        (json.dumps({"task_type": "coding:implement", "complexity": "substantial"}),),
    )
    frozen_task(conn, "tr-stale", "s_stale", "substantial", versions=(SNAPSHOT_VERSION - 1, VERIFY))
    db.record_versions(
        conn, snapshot_version=SNAPSHOT_VERSION, draft_version=DRAFT, verify_version=VERIFY, max_rounds=2
    )
    conn.execute(
        "insert into datasets (org_id, id, name, created_by, size, filters) values ('o1', 'd1', 'd1', 'u1', 5, %s)",
        (json.dumps(SUBSTANTIAL),),
    )
    ds = db.claim_dataset(conn, LEASE, 3)
    assert db.dataset_question(conn, ds, "fp", 1)
    assert db.pick_dataset_sessions(conn, ds, 1) == ["s_stale"]


def test_a_task_frozen_from_a_synthetic_session_is_never_reused(conn):  # noqa: F811
    """A replay or other synthetic traffic (migration 041) is not developer
    work, so its frozen tasks fill no dataset its session is not one of."""
    two_sessions(conn)
    rebuilt_session(conn, "o1", "s_replay", "k1", 1, synthetic="replay")
    ready_dataset(conn, "d1", filters=SUBSTANTIAL)
    frozen_task(conn, "tr-replay", "s_replay", "substantial")
    frozen_task(conn, "tr-dev", "s_new", "substantial")
    db.attach_frozen(conn)
    assert held(conn) == ["tr-dev"]
