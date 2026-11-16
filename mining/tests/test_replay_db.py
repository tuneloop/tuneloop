"""Claiming and finishing replay cells (docs/task-replay.md §4), against a
real Postgres: TUNELOOP_TEST_DATABASE_URL, a throwaway schema per test with
the gateway's migrations applied."""

import json
import os
import uuid
from pathlib import Path

import psycopg
import pytest

from tuneloop_mining.replay import db

URL = os.environ.get("TUNELOOP_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")
MIGRATIONS = sorted((Path(__file__).parents[2] / "migrations").glob("*.sql"))


@pytest.fixture
def conn():
    schema = f"replay_{uuid.uuid4().hex[:8]}"
    with psycopg.connect(URL, autocommit=True) as admin:
        admin.execute(f"create schema {schema}")
        try:
            with psycopg.connect(URL, autocommit=True, options=f"-c search_path={schema}") as c:
                for m in MIGRATIONS:
                    c.execute(m.read_text())
                yield c
        finally:
            admin.execute(f"drop schema {schema} cascade")


def seed(c, org="o1", cells=2, parallel=4, cap=4, run="run_1", status="queued", dataset="d1"):
    if not c.execute("select 1 from org_sandbox where org_id = %s", (org,)).fetchone():
        c.execute(
            "insert into org_sandbox (org_id, provider, max_sandboxes, updated_by) values (%s, 'docker', %s, 'u')",
            (org, cap),
        )
    if not c.execute("select 1 from datasets where org_id = %s and id = %s", (org, dataset)).fetchone():
        c.execute(
            "insert into datasets (org_id, id, name, created_by, size, status) values (%s, %s, 'd', 'u', 1, 'done')",
            (org, dataset),
        )
    settings = {"effort": None, "parallel": parallel, "grader": "g", "simulator": "s", "environment": "e"}
    c.execute(
        "insert into replay_runs (org_id, id, dataset_id, label, harness, models, settings, cells, status, created_by) "
        "values (%s, %s, %s, 'l', 'claude-code', '{m}', %s, %s, %s, 'u')",
        (org, run, dataset, json.dumps(settings), cells, status),
    )
    for n in range(cells):
        c.execute(
            "insert into replay_cells (org_id, id, run_id, task_id, model, harness) "
            "values (%s, %s, %s, %s, 'm', 'claude-code')",
            (org, f"{run}-c{n}", run, f"tr-{n}"),
        )


def test_queued_cells_are_claimed_one_at_a_time_and_their_run_starts(conn):
    seed(conn)
    a, b = db.claim_cell(conn), db.claim_cell(conn)
    assert {a.id, b.id} == {"run_1-c0", "run_1-c1"}
    assert (a.org_id, a.run_id, a.model, a.harness, a.attempts) == ("o1", "run_1", "m", "claude-code", 1)
    assert a.settings["simulator"] == "s"
    assert db.claim_cell(conn) is None
    assert conn.execute("select status, started_at is not null from replay_runs").fetchone() == ("running", True)
    assert conn.execute("select count(*) from replay_cells where status = 'running'").fetchone()[0] == 2


def test_a_run_runs_no_more_cells_at_once_than_its_parallel_setting(conn):
    seed(conn, cells=3, parallel=1)
    assert db.claim_cell(conn) is not None
    assert db.claim_cell(conn) is None


def test_an_organization_runs_no_more_sandboxes_than_its_cap_counting_mining_too(conn):
    seed(conn, cells=3, cap=2)
    conn.execute(
        "insert into tr_snapshots (org_id, key, session_id, agent_id, first_request_id, last_request_id, "
        "task_type, provider, status, version, claimed_at) values ('o1', 'k', 's', 'main', 'r', 'r', 't', "
        "'docker', 'running', 1, now())"
    )
    assert db.claim_cell(conn) is not None
    assert db.claim_cell(conn) is None, "a snapshot being made holds one of the two"


def test_a_cancelled_run_is_not_claimed_and_a_running_cell_sees_the_cancel(conn):
    seed(conn, cells=2)
    cell = db.claim_cell(conn)
    assert db.renew(conn, cell) == "mine"
    conn.execute("update replay_runs set status = 'cancelled'")
    assert db.claim_cell(conn) is None
    assert db.renew(conn, cell) == "cancelled"


def test_a_lapsed_lease_is_taken_over_and_the_old_worker_can_no_longer_write(conn):
    seed(conn, cells=1)
    old = db.claim_cell(conn)
    conn.execute("update replay_cells set claimed_at = now() - interval '1 day'")
    new = db.claim_cell(conn)
    assert (new.id, new.attempts) == (old.id, 2)
    assert db.renew(conn, old) == "lost"
    assert not db.finish_cell(conn, old, status="ok", seconds=1.0)
    assert db.finish_cell(
        conn, new, status="ok", seconds=2.0, stopped_reason="end", detail={"runs": []}, blobs={"patch": "sha"}
    )
    row = conn.execute(
        "select status, seconds, stopped_reason, detail, blobs, finished_at is not null from replay_cells"
    ).fetchone()
    assert row == ("ok", 2.0, "end", {"runs": []}, {"patch": "sha"}, True)


def test_a_cell_that_keeps_dying_stops_being_taken_over(conn):
    seed(conn, cells=1)
    for _ in range(db.MAX_ATTEMPTS):
        assert db.claim_cell(conn) is not None
        conn.execute("update replay_cells set claimed_at = now() - interval '1 day'")
    assert db.claim_cell(conn) is None


def test_a_run_whose_cells_have_all_ended_is_judged_next_and_a_cancelled_one_stays_cancelled(conn):
    seed(conn, cells=2)
    seed(conn, run="run_2", cells=1, status="cancelled")
    a, b = db.claim_cell(conn), db.claim_cell(conn)
    db.finish_cell(conn, a, status="ok", seconds=1.0)
    assert db.start_judging(conn) == []
    db.finish_cell(conn, b, status="error", seconds=1.0, error="sandbox died")
    assert [(r.org_id, r.id) for r in db.start_judging(conn)] == [("o1", "run_1")]
    assert db.start_judging(conn) == [], "moved once: the update is the claim"
    assert [(r.org_id, r.id) for r in db.finish_judging(conn)] == [("o1", "run_1")], "nothing queued to judge"
    assert db.finish_judging(conn) == []
    assert conn.execute("select id, status, finished_at is not null from replay_runs order by id").fetchall() == [
        ("run_1", "done", True),
        ("run_2", "cancelled", False),
    ]


def test_a_cell_handed_back_waits_without_spending_an_attempt(conn):
    seed(conn, cells=1)
    cell = db.claim_cell(conn)
    db.release_cell(conn, cell, "its harness layer is being made")
    again = db.claim_cell(conn)
    assert (again.id, again.attempts) == (cell.id, 1)


def test_a_harness_layer_is_made_once_and_waited_for_meanwhile(conn):
    assert db.claim_layer(conn, "o1", "sk", "cc-1", "docker") == ("mine", None)
    assert db.claim_layer(conn, "o1", "sk", "cc-1", "docker") == ("wait", None)
    db.finish_layer(conn, "o1", "sk", "cc-1", ref="sha256:layer", error=None)
    assert db.claim_layer(conn, "o1", "sk", "cc-1", "docker") == ("ok", "sha256:layer")
    assert db.claim_layer(conn, "o1", "sk", "cc-2", "docker") == ("mine", None), "another bundle is another layer"
    db.finish_layer(conn, "o1", "sk", "cc-2", ref=None, error="npm install failed")
    assert db.claim_layer(conn, "o1", "sk", "cc-2", "docker") == ("mine", None), "a failed one is tried again"


def test_a_tasks_prep_and_its_environment_decisions_are_kept_for_its_next_cells(conn):
    assert db.prep(conn, "o1", "tr-1", 1) is None
    tests = [{"workdir": "web", "command": "npm test", "why": "package.json"}]
    db.keep_prep(conn, "o1", "tr-1", 1, tests=tests, baseline={"tests": [{"usable": True}]})
    assert db.prep(conn, "o1", "tr-1", 1) == (tests, {"tests": [{"usable": True}]})
    db.keep_prep(conn, "o1", "tr-3", 1, tests=[], baseline=None)
    assert db.prep(conn, "o1", "tr-3", 1) == ([], None), "none is kept as none, and not made again"
    assert db.prep(conn, "o1", "tr-1", 2) is None
    assert db.prep(conn, "o2", "tr-1", 1) is None
    db.keep_decisions(conn, "o1", "tr-1", {"k1": {"decision": "run"}})
    db.keep_decisions(conn, "o1", "tr-1", {"k1": {"decision": "no_access"}, "k2": {"decision": "respond"}})
    assert db.decisions(conn, "o1", "tr-1") == {"k1": {"decision": "run"}, "k2": {"decision": "respond"}}, (
        "the first decision stands: every model gets the same answer"
    )
    assert db.decisions(conn, "o2", "tr-1") == {}


def test_what_a_cells_calls_cost_is_summed_from_the_gateways_requests_by_part(conn):
    for i, (part, cost, session) in enumerate(
        [
            ("c1/agent-1", 0.5, "sess"),
            ("c1/agent-2", 0.25, "sess"),
            ("c1/environment", 0.1, "env-s"),
            ("c1/simulator", 0.05, None),
            ("c1/grader", 0.2, None),
            ("c2/agent-1", 9.0, "other"),
        ]
    ):
        conn.execute(
            "insert into requests (id, org_id, turn_kind, received_at, key_prefix, provider_id, upstream, "
            "model_upstream, path, stream, status, duration_ms, usage_source, request_bytes, response_bytes, "
            "session_id, cost_usd, record) values (%s, 'o1', 'user', now(), 'k', 'p', 'u', 'm', '/v1/messages', "
            "true, 200, 1, 'gateway', 1, 1, %s, %s, %s)",
            (f"r{i}", session, cost, json.dumps({"request_headers": {"x-tuneloop-replay-cell": part}})),
        )
    got = db.spend(conn, "o1", "c1")
    assert got == {"agent": pytest.approx(0.75), "grade": pytest.approx(0.2), "replay": pytest.approx(0.15)}
    every = db.costs_of(conn, "o1", ["c1", "c2", "c3"])
    assert every == {
        "c1": {"agent": pytest.approx(0.75), "grade": 0.2, "replay": pytest.approx(0.15), "judge": 0.0},
        "c2": {"agent": 9.0, "grade": 0.0, "replay": 0.0, "judge": 0.0},
    }, "one read for many, and none for one capture holds nothing of"
