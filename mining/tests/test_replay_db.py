"""What a study's runs share in replay's tables (`replay/db.py`), against a
real Postgres: TUNELOOP_TEST_DATABASE_URL, a throwaway schema per test with
the gateway's migrations applied."""

import json

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from tuneloop_mining.replay import db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def test_a_harness_image_is_made_once_and_waited_for_meanwhile(conn):
    assert db.claim_image(conn, "o1", "docker", "cc-1") == ("mine", None)
    assert db.claim_image(conn, "o1", "docker", "cc-1") == ("wait", None)
    db.finish_image(conn, "o1", "docker", "cc-1", ref="sha256:harness", error=None)
    assert db.claim_image(conn, "o1", "docker", "cc-1") == ("ok", "sha256:harness")
    assert db.claim_image(conn, "o1", "modal", "cc-1") == ("mine", None), "another provider is another image"
    assert db.claim_image(conn, "o1", "docker", "cc-2") == ("mine", None), "another bundle is another image"
    db.finish_image(conn, "o1", "docker", "cc-2", ref=None, error="npm install failed")
    assert db.claim_image(conn, "o1", "docker", "cc-2") == ("mine", None), "a failed one is tried again"
    db.finish_image(conn, "o1", "docker", "cc-2", ref=None, error="npm install failed")
    assert db.claim_image(conn, "o1", "docker", "cc-2") == ("mine", None)
    db.finish_image(conn, "o1", "docker", "cc-2", ref=None, error="npm install failed")
    assert db.claim_image(conn, "o1", "docker", "cc-2") == ("failed", "npm install failed"), (
        "until its attempts run out"
    )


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
