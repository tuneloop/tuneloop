"""A study's session run (docs/studies.md, "From a kept session to its
runs"): the cell, run on a session's prep instead of a frozen task. Harness
layer on the session snapshot, the whole session driven by the simulated user,
the verifier phase, and no task grader. Real Postgres; a scripted sandbox,
relay and simulated user, as the cell's tests have them."""

import json

import pytest

from test_replay_cell import (  # noqa: F401  (conn: the schema fixture)
    HOME,
    MODEL,
    OTHER_PATCH,
    PATCH,
    PATCHES,
    SUPPORT,
    Blobs,
    Harness,
    conn,
)
from tuneloop_mining.replay import cell as cell_mod
from tuneloop_mining.sandbox.base import Exec
from tuneloop_mining.study import db as study_db
from tuneloop_mining.study import prep
from tuneloop_mining.study import run as study_run

LATER = [f"and now step {n}" for n in range(1, 11)]  # ten later messages: more than a task cell's MAX_RUNS


def seed(conn, blobs, later=LATER):  # noqa: F811
    conn.execute(
        "insert into org_sandbox (org_id, provider, max_sandboxes, mining_model, mining_key, updated_by) "
        "values ('o1', 'docker', 4, 'bedrock/claude-opus-5-5', '{\"sealed\": true}', 'u')"
    )
    conn.execute("insert into organizations (id, name, slug) values ('o1', 'o1', 'o1')")
    conn.execute(
        "insert into api_keys (id, org_id, user_id, name, prefix, hash) values ('k1', 'o1', 'u', 'm', 'p', 'h')"
    )
    conn.execute(
        "insert into routing_drafts (org_id, id, key_id, routing) values ('o1', 'cand1', 'k1', %s)",
        (json.dumps({"model_id": MODEL}),),  # served as the model the cell's harness lists
    )
    settings = {"parallel": 2, "grader": "bedrock/grader", "simulator": "bedrock/sim", "environment": "bedrock/env"}
    conn.execute(
        "insert into studies (org_id, id, label, rule, base_draft_id, sessions_wanted, settings, created_by, status) "
        "values ('o1', 'std_1', 'l', '{}', 'cand1', 1, %s, 'u', 'running')",
        (json.dumps(settings),),
    )
    conn.execute(
        "insert into study_configs (org_id, study_id, id, role, draft_id, label, position) "
        "values ('o1', 'std_1', 'cfg_c', 'candidate', 'cand1', 'planning: sonnet', 1)"
    )
    conn.execute(
        "insert into sessions (org_id, session_id, source, first_request_at, last_request_at) "
        "values ('o1', 's1', 'claude-code', now(), now())"
    )
    conn.execute(
        "insert into study_sessions (org_id, study_id, session_id, kept, labelled_at) "
        "values ('o1', 'std_1', 's1', true, now())"
    )
    session = {
        "events": [
            {"kind": "user", "text": "add a parser", "requestId": "r1", "ts": "2026-10-01T11:00:00Z", "blocks": []},
            {"kind": "assistant", "blocks": [{"type": "text", "text": "Two ways."}]},
        ]
        + [
            {"kind": "user", "text": m, "requestId": f"r{n + 2}", "ts": "2026-10-01T11:05:00Z", "blocks": []}
            for n, m in enumerate(later)
        ],
        "toolCalls": [],
    }
    sandbox = {
        "snapshot": {"provider": "docker", "ref": "img-session", "key": "sk"},
        "input": "add a parser",
        "task_type": "",
        "harness": "claude-code",
        "cwd": HOME,
        "checkouts": [{"path": HOME, "repo": "acme/app", "base": "abc"}],
        "started": 1790000000,
        "history": None,
    }
    host = {
        "source": {"first_request_id": "r1", "last_request_id": f"r{len(later) + 1}"},
        "replay": [
            {"request_id": f"r{n + 2}", "user": m, "replying_to": "", "answers": []} for n, m in enumerate(later)
        ],
        "session": {"blob": blobs.put(json.dumps(session).encode())},
        "captured_calls": [],
        "reference": {"kind": "text", "status": "raw", "data": {}},
    }
    conn.execute(
        "insert into session_prep (org_id, session_id, version, status, snapshot_key, sandbox, host, attempts) "
        "values ('o1', 's1', %s, 'ok', 'sk', %s, %s, 1)",
        (prep.VERSION, json.dumps(sandbox), json.dumps(host)),
    )
    conn.execute(
        "insert into study_runs (org_id, id, study_id, session_id, config_id, harness) "
        "values ('o1', 'srun_1', 'std_1', 's1', 'cfg_c', 'claude-code')"
    )
    return study_db.claim_run(conn, prep.VERSION)


class SessionHarness(Harness):
    """The cell's scripted harness, cancelling the study rather than a replay run."""

    def harness_run(self, command):
        cancel, self.cancel_after = self.cancel_after, None
        got = super().harness_run(command)
        self.cancel_after = cancel
        if cancel and self.runs >= cancel:
            self.conn.execute("update studies set status = 'cancelled'")
        return got


REFUSED = "Failed to authenticate. API Error: 403 provider `anthropic-subscription` serves subscription callers only"


class FailingHarness(SessionHarness):
    """The agent run's calls, answered with these statuses by the gateway, and then the agent fails, as Claude
    Code does when the gateway refuses it."""

    def __init__(self, conn, blobs, statuses):
        super().__init__(conn, blobs)
        self.statuses = statuses

    def harness_run(self, command):
        self.runs += 1
        part = self.relay.tag()
        for status in self.statuses:
            self.relay.calls.append({"part": part, "path": "/v1/messages", "model": "m", "status": status})
        result = {"type": "result", "subtype": "success", "is_error": True, "result": REFUSED, "session_id": "s"}
        return Exec(0, json.dumps(result), "")


def test_an_agent_run_whose_every_call_the_gateway_refused_is_an_error_not_the_configs_result(conn):  # noqa: F811
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = FailingHarness(conn, blobs, statuses=[403])
    study_run.run_one(h.context(), claimed)
    status, error = conn.execute("select status, error from study_runs").fetchone()
    assert status == "error", "the gateway answered no call: nothing of the config was measured"
    assert REFUSED in error
    assert h.runs == 1


def test_an_agent_run_that_failed_after_a_call_the_gateway_served_is_the_configs_result(conn):  # noqa: F811
    blobs = Blobs()
    claimed = seed(conn, blobs)
    study_run.run_one(FailingHarness(conn, blobs, statuses=[400, 200, 403]).context(), claimed)
    status, stopped = conn.execute("select status, stopped_reason from study_runs").fetchone()
    assert status == "ok", "a call reached the model (a refusal, then its retry served): the run is the config's"
    assert stopped.startswith("agent error: ") and REFUSED in stopped


def test_a_session_runs_from_its_start_one_agent_run_per_user_turn_and_is_not_task_graded(conn):  # noqa: F811
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = SessionHarness(conn, blobs)
    line = study_run.run_one(h.context(), claimed)
    assert "ok" in line, line

    (layer_image, layer_net, _), (cell_image, cell_net, sb) = h.provider.started
    assert (layer_image, layer_net) == ("img-session", True), "the harness layer is made on the session snapshot"
    assert (cell_image, cell_net) == ("recorded-1", False)
    runs = [c for c in sb.commands if "claude -p" in c and "--json-schema" not in c]
    assert len(runs) == 1 + len(LATER), "the first message, then every later one the simulated user sent"
    assert f"--model {MODEL} " in runs[0], "the config's served id: the draft routes its calls"
    assert "--effort" not in runs[0], "a session's harness sends what it sends"
    assert not [c for c in sb.commands if "--json-schema" in c], "no task grader: the session grader replaces it"
    assert any(c.startswith("bash /tr/verify.sh") for c in sb.commands), "the verifier phase still ran"
    assert ("srun_1/simulator", "next_step") in h.asked, "its calls are tagged with the run, so costs sum by it"

    status, stopped, agent_cost, detail = conn.execute(
        "select status, stopped_reason, agent_cost_usd, detail from study_runs where id = 'srun_1'"
    ).fetchone()
    assert (status, stopped) == ("ok", "the simulated user ended")
    assert float(agent_cost) == pytest.approx(0.5 * len(runs))
    # The scripted simulated user sends its own words for each of the script's messages.
    assert [r["message"] for r in detail["runs"]] == ["add a parser", *["use option 2"] * len(LATER)]
    assert [d["script_index"] for d in detail["simulator"] if d["action"] == "send"] == list(range(len(LATER)))
    assert "history" not in detail, "it starts where the session did"
    assert conn.execute("select count(*) from replay_task_prep where task_id = 'ses:s1'").fetchone()[0] == 1


def test_a_run_keeps_every_place_its_candidate_changed_each_labelled(conn):  # noqa: F811
    blobs = Blobs()
    study_run.run_one(SessionHarness(conn, blobs).context(), seed(conn, blobs))
    detail, kept = conn.execute("select detail, blobs from study_runs where id = 'srun_1'").fetchone()
    assert detail["verifier"]["patches"] == PATCHES, "each place, labelled as the session's reference is"
    assert [blobs.get(kept[f"verifier/patches/{p['file']}"]).decode() for p in PATCHES] == [PATCH, OTHER_PATCH]


def test_a_cancelled_study_stops_its_run_after_the_agent_run_in_progress(conn):  # noqa: F811
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = SessionHarness(conn, blobs, cancel_after=2)
    study_run.run_one(h.context(), claimed)
    status, stopped = conn.execute("select status, stopped_reason from study_runs").fetchone()
    assert (status, stopped) == ("cancelled", "the run was cancelled")
    assert h.runs == 2


def test_a_run_waiting_on_its_harness_layer_is_handed_back(conn):  # noqa: F811
    blobs = Blobs()
    claimed = seed(conn, blobs)
    conn.execute(
        "insert into replay_images (org_id, snapshot_key, bundle, provider, status, claimed_at, attempts) "
        "values ('o1', 'sk', %s, 'docker', 'running', now(), 1)",
        (cell_mod.layer.bundle(),),
    )
    line = study_run.run_one(SessionHarness(conn, blobs).context(), claimed)
    assert "waiting" in line
    assert conn.execute("select status, attempts from study_runs").fetchone() == ("queued", 0)


def test_a_draft_the_gateway_has_not_loaded_yet_waits_and_one_that_never_loads_is_an_error(conn):  # noqa: F811
    """The gateway loads drafts on its reconcile, every 30 seconds. A session prepped for an earlier study can
    have its runs claimed sooner than that: the run waits, without spending an attempt, while its draft is new."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    unlisted = {m: {"id": m} for m in SUPPORT}  # the gateway lists the support models, not the draft yet
    line = study_run.run_one(SessionHarness(conn, blobs, listed=unlisted).context(), claimed)
    assert "waiting" in line
    assert conn.execute("select status, attempts from study_runs").fetchone() == ("queued", 0)

    conn.execute("update routing_drafts set created_at = now() - interval '1 hour'")  # it should have loaded by now
    again = study_db.claim_run(conn, prep.VERSION)
    study_run.run_one(SessionHarness(conn, blobs, listed=unlisted).context(), again)
    status, error = conn.execute("select status, error from study_runs").fetchone()
    assert status == "error" and "does not serve" in error


def test_session_runs_are_given_longer_than_a_task_cell():
    assert cell_mod.SESSION_LIMITS.max_runs is None, "as many agent runs as the session has user turns"
    assert cell_mod.SESSION_LIMITS.run_timeout_s > cell_mod.TASK_LIMITS.run_timeout_s
    assert cell_mod.SESSION_LIMITS.sandbox_s > cell_mod.TASK_LIMITS.sandbox_s
    assert not cell_mod.SESSION_LIMITS.grade and cell_mod.TASK_LIMITS.grade
    assert study_db.replay_db.STUDY_RUN_LEASE_S > cell_mod.SESSION_LIMITS.run_timeout_s
