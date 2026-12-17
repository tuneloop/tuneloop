"""A study's session run (docs/internal/studies.md, "From a kept session to its
runs"): the cell, run on a session's prep instead of a frozen task. Harness
layer on the session snapshot, the whole session driven by the simulated user,
the verifier phase, and no task grader. Real Postgres; a scripted sandbox,
relay and simulated user, as the cell's tests have them."""

import dataclasses
import json
import threading
import time

import psycopg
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
from tuneloop_mining.replay import attachments, grader, harness_image, rubrics
from tuneloop_mining.replay import cell as cell_mod
from tuneloop_mining.sandbox.base import Exec
from tuneloop_mining.study import db as study_db
from tuneloop_mining.study import grade, prep
from tuneloop_mining.study import run as study_run

LATER = [f"and now step {n}" for n in range(1, 11)]  # ten later messages: more than a task cell's eight agent runs
REFERENCE_PATCH = "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 3\n"
DECISIONS = [{"id": "D1", "turn": 2, "decided": "x is set in a.py", "made": "reply"}]


def session_marks() -> dict:
    """The session grader's answer: every criterion at its best, the decision honoured."""
    return {
        "decisions": [{"id": "D1", "evidence": "a.py sets x", "verdict": "honoured"}],
        "criteria": {
            c["name"]: {"evidence": "checked", "label": c["labels"][0]["label"]}
            for c in rubrics.RUBRICS["session"]["criteria"]
        },
        "environment": {"evidence": "", "gaps": [], "verdict": "no", "another_path": False},
        "analysis": "Good.",
    }


def seed(conn, blobs, later=LATER, effort=None, rubrics=None):  # noqa: F811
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
    if rubrics is not None:
        settings["rubrics"] = rubrics
    conn.execute(
        "insert into studies (org_id, id, label, rule, base_draft_id, sessions_wanted, settings, created_by, status) "
        "values ('o1', 'std_1', 'l', '{}', 'cand1', 1, %s, 'u', 'running')",
        (json.dumps(settings),),
    )
    conn.execute(
        "insert into study_configs (org_id, study_id, id, role, draft_id, label, position, effort) "
        "values ('o1', 'std_1', 'cfg_c', 'candidate', 'cand1', 'planning: sonnet', 1, %s)",
        (effort,),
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
    reference = {
        "patches": [
            {"checkout": HOME, "branch": "main", "from": "start", "base": "abc", "files": ["a.py"],
             "patch_blob": blobs.put(REFERENCE_PATCH.encode()), "evidence": None, "files_without_evidence": []}
        ],
        "empty": None,
        "flags": [],
        "summary": {},
    }  # fmt: skip
    conn.execute(
        "insert into session_prep (org_id, session_id, version, status, snapshot_key, sandbox, host, attempts, "
        "reference, decisions) values ('o1', 's1', %s, 'ok', 'sk', %s, %s, 1, %s, %s)",
        (prep.VERSION, json.dumps(sandbox), json.dumps(host), json.dumps(reference), json.dumps(DECISIONS)),
    )
    conn.execute(
        "insert into study_runs (org_id, id, study_id, session_id, config_id, harness) "
        "values ('o1', 'srun_1', 'std_1', 's1', 'cfg_c', 'claude-code')"
    )
    return study_db.claim_run(conn, prep.VERSION, grade.VERSION)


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

    def __init__(self, conn, blobs, statuses, path="/v1/messages"):
        super().__init__(conn, blobs)
        self.statuses, self.path = statuses, path

    def harness_run(self, command):
        self.runs += 1
        part = self.relay.tag()
        for n, status in enumerate(self.statuses):
            self.relay.calls.append({"part": part, "path": self.path, "model": "m", "status": status})
            self._capture(f"req-{self.runs}-{n}", part, "cand-sess", 0.0)  # the gateway keeps each, refused or not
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


def test_an_agent_run_that_failed_after_only_its_model_listing_is_an_error_not_the_configs_result(conn):  # noqa: F811
    """agy asks the relay for its model listing before anything else (AL-343): a listing served is no model reached."""
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = FailingHarness(conn, blobs, statuses=[200], path="/v1beta/models?pageSize=1000")
    study_run.run_one(h.context(), claimed)
    status, error = conn.execute("select status, error from study_runs").fetchone()
    assert status == "error", "no call reached the model: nothing of the config was measured"
    assert REFUSED in error


def test_an_agent_run_that_failed_after_a_call_the_gateway_served_is_the_configs_result(conn):  # noqa: F811
    blobs = Blobs()
    claimed = seed(conn, blobs)
    study_run.run_one(FailingHarness(conn, blobs, statuses=[400, 200, 403]).context(), claimed)
    status, stopped = conn.execute("select status, stopped_reason from study_runs").fetchone()
    assert status == "ok", "a call reached the model (a refusal, then its retry served): the run is the config's"
    assert stopped.startswith("agent error: ") and REFUSED in stopped


def test_a_session_runs_from_its_start_one_agent_run_per_user_turn(conn):  # noqa: F811
    blobs = Blobs()
    claimed = seed(conn, blobs)
    h = SessionHarness(conn, blobs, grade=session_marks())
    line = study_run.run_one(h.context(), claimed)
    assert "ok" in line, line

    ((cell_image, cell_net, sb),) = h.provider.started
    assert (cell_image, cell_net) == ("img-session", False), "the session's own snapshot, with no network"
    assert h.provider.mounts == [{"/opt/tuneloop": "sha256:harness-1"}], "and the harness image mounted"
    runs = [c for c in sb.commands if "claude -p" in c and "--json-schema" not in c]
    assert len(runs) == 1 + len(LATER), "the first message, then every later one the simulated user sent"
    assert f"--model {MODEL} " in runs[0], "the config's served id: the draft routes its calls"
    assert "--effort" not in runs[0], "a config with no effort: the harness's own"
    assert any(c.startswith("bash /tr/verify.sh") for c in sb.commands), "the verifier phase still ran"
    assert ("srun_1/simulator", "next_step") in h.asked, "its calls are tagged with the run, so costs sum by it"

    status, stopped, agent_cost, detail = conn.execute(
        "select status, stopped_reason, agent_cost_usd, detail from study_runs where id = 'srun_1'"
    ).fetchone()
    assert (status, stopped) == ("ok", "the simulated user ended")
    assert float(agent_cost) == pytest.approx(0.5 * len(runs))
    # The scripted simulated user sends its own words for each of the script's messages.
    assert [r["message"] for r in detail["runs"]] == ["add a parser", *LATER], "each sent as the developer wrote it"
    assert [d["script_index"] for d in detail["simulator"] if d["action"] == "send"] == list(range(len(LATER)))
    assert "history" not in detail, "it starts where the session did"


def test_a_run_measures_no_tests_for_now(conn):  # noqa: F811
    """AL-277: a study's run runs no tests: no baseline in its setup, and no suite or fail-on-base in the verifier
    phase, which still takes its patches. The grader is told so and gets no baseline."""
    blobs = Blobs()
    h = SessionHarness(conn, blobs, grade=session_marks())
    assert "ok" in study_run.run_one(h.context(), seed(conn, blobs))
    (_, _, sb) = h.provider.started[-1]
    assert not any("tr-start-copy" in c for c in sb.commands), "no baseline in its setup"
    assert not any(p.startswith("/tr/tests/") for p in sb.files), "the verifier phase is given no test command"
    assert any(c.startswith("bash /tr/verify.sh") for c in sb.commands), "it still takes the run's patches"
    assert "/grader/baseline.json" not in sb.files
    assert "The repo's tests were not run" in sb.files["/grader/GRADE.md"].decode()
    assert conn.execute("select count(*) from replay_task_prep").fetchone()[0] == 0, (
        "no prep kept: one kept with no tests would serve none once they are back"
    )


def test_a_run_starts_its_harness_at_its_configs_effort_every_agent_run(conn):  # noqa: F811
    blobs = Blobs()
    claimed = seed(conn, blobs, effort="max")
    h = SessionHarness(conn, blobs, grade=session_marks())
    assert "ok" in study_run.run_one(h.context(), claimed)
    runs = [c for c in h.provider.started[-1][2].commands if "claude -p" in c and "--json-schema" not in c]
    assert len(runs) == 1 + len(LATER) and all("--effort max " in c for c in runs)
    (detail,) = conn.execute("select detail from study_runs where id = 'srun_1'").fetchone()
    assert detail["settings"]["effort"] == "max", "what its run page shows"


def test_a_run_is_graded_against_its_sessions_reference_and_decisions_after_the_verifier(conn):  # noqa: F811
    blobs = Blobs()
    h = SessionHarness(conn, blobs, grade=session_marks())
    study_run.run_one(h.context(), seed(conn, blobs))
    (_, _, sb) = h.provider.started[-1]
    (graded,) = [c for c in sb.commands if "--json-schema" in c]
    assert sb.commands.index(graded) > next(i for i, c in enumerate(sb.commands) if c.startswith("bash /tr/verify")), (
        "after the verifier phase, in the run's own sandbox"
    )
    assert "--model bedrock/grader " in graded, "on the study's grader model"
    assert h.grader_parts == ["srun_1/grader"], "its calls tagged as the run's grader part"
    md = sb.files["/grader/GRADE.md"].decode()
    assert "whole session" in md and "D1 (turn 2, a reply): x is set in a.py" in md
    assert sb.files["/grader/reference/patch-0.patch"].decode() == REFERENCE_PATCH
    assert sb.files["/grader/patches/patch-1.patch"].decode() == OTHER_PATCH, "every place the candidate changed"
    assert json.loads(sb.files["/grader/decisions.json"]) == DECISIONS
    assert sb.files["/grader/session.txt"].decode().startswith("[turn 1] USER: add a parser")
    assert "and now step 1" in sb.files["/grader/simulator.txt"].decode()

    got, verdict, checks, detail, grade_cost, replay_cost = conn.execute(
        "select score, verdict, checks, detail, grade_cost_usd, replay_cost_usd from study_runs where id = 'srun_1'"
    ).fetchone()
    assert (got, verdict) == (1.0, "resolved")
    names = {c["name"] for c in checks}
    assert names >= {"grader:session", "decisions", "outcome"}
    assert not names & {"patch_nonempty", "tests_p2p", "tests_fail_on_base", "files_touched"}, "no gates (AL-277)"
    assert detail["grade"]["rubric"] == "session" and detail["grade"]["reference_items"] == ["D1"]
    assert float(grade_cost) == pytest.approx(0.25), "the grader's spend, apart from the simulated user's"
    assert float(replay_cost) == 0


def test_a_run_is_graded_and_scored_by_its_studys_own_grading(conn):  # noqa: F811
    blobs = Blobs()
    grading = grade.defaults()
    grading["rules"] = "Grade it strictly.\n"
    grading["session"] = {
        "decisions": {"weight": 0},
        "cap": None,
        "criteria": [
            {"name": "docs", "weight": 1, "question": "Are the docs kept current?", "na": None, "items": None,
             "labels": [{"label": n, "meaning": n} for n in ("great", "fair", "none")]},
        ],
    }  # fmt: skip
    marks = {
        "decisions": [{"id": "D1", "evidence": "e", "verdict": "violated"}],
        "criteria": {"docs": {"evidence": "e", "label": "fair"}},
        "environment": {"evidence": "", "gaps": [], "verdict": "no", "another_path": False},
        "analysis": "Half way.",
    }
    h = SessionHarness(conn, blobs, grade=marks)
    study_run.run_one(h.context(), seed(conn, blobs, rubrics={"grading": grading}))
    (_, _, sb) = h.provider.started[-1]
    md = sb.files["/grader/GRADE.md"].decode()
    assert "Grade it strictly." in md and "**docs**: Are the docs kept current?" in md and "**outcome**" not in md
    asked = json.loads(sb.files["/grader/schema.json"])["properties"]["criteria"]["properties"]
    assert list(asked) == ["docs"]
    got, checks = conn.execute("select score, checks from study_runs where id = 'srun_1'").fetchone()
    assert got == 0.5, "its one criterion's middle label; a violated decision that weighs nothing moves nothing"
    assert {c["name"] for c in checks} >= {"decisions", "docs"}


def test_a_grader_with_no_answer_leaves_the_run_ungraded_not_zero(conn):  # noqa: F811
    blobs = Blobs()
    study_run.run_one(SessionHarness(conn, blobs, grade=False).context(), seed(conn, blobs))
    status, got, verdict = conn.execute("select status, score, verdict from study_runs").fetchone()
    assert (status, got, verdict) == ("ok", None, "ungraded")


@pytest.mark.parametrize("down, asks, verdict", [(1, 2, "resolved"), (2, 2, "ungraded")])
def test_a_grader_whose_model_failed_is_asked_again_before_the_run_is_left_ungraded(  # noqa: F811
    conn, monkeypatch, down, asks, verdict
):
    """ff5f3a3c's candidate (the DeepSeek study, AL-247): the grader's Claude Code gave up on Bedrock's 503s, and
    the run was left ungraded. Claude Code retries as often as it allows; past that, the grader is asked once more."""
    monkeypatch.setattr(grader, "PAUSE_S", 0)
    blobs = Blobs()
    h = SessionHarness(conn, blobs, grade=session_marks(), grader_down=down)
    study_run.run_one(h.context(), seed(conn, blobs))
    status, got, detail = conn.execute("select status, verdict, detail from study_runs").fetchone()
    assert (status, got) == ("ok", verdict)
    assert len(h.grader_parts) == asks
    if verdict == "ungraded":
        assert detail["grade"]["error"] == "no grade: API Error: 503 Bedrock is unable to process your request"
    sb = h.provider.started[-1][2]
    env = next(e for c, e in zip(sb.commands, sb.envs) if "--json-schema" in c)
    assert env["CLAUDE_CODE_MAX_RETRIES"] == "15"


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


def test_a_run_waiting_on_its_harness_image_is_handed_back(conn):  # noqa: F811
    blobs = Blobs()
    claimed = seed(conn, blobs)
    conn.execute(
        "insert into harness_images (org_id, provider, bundle, status, claimed_at, attempts) "
        "values ('o1', 'docker', %s, 'running', now(), 1)",
        (harness_image.bundle(),),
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
    again = study_db.claim_run(conn, prep.VERSION, grade.VERSION)
    study_run.run_one(SessionHarness(conn, blobs, listed=unlisted).context(), again)
    status, error = conn.execute("select status, error from study_runs").fetchone()
    assert status == "error" and "does not serve" in error


class _SeenAsked:
    """The simulated user's model, the run's progress read each time it is asked for a step."""

    def __init__(self, model, test):
        self.model, self.test = model, test

    def structured(self, system, context, prompt, tool, **kw):
        if tool["name"] == "next_step":
            self.test.look("simulator")
        return self.model.structured(system, context, prompt, tool, **kw)


class WatchedHarness(SessionHarness):
    """The scripted harness, reading the run's progress from its row as each agent run, step and grader sees it."""

    def __init__(self, conn, blobs, **kw):
        super().__init__(conn, blobs, **kw)
        self.seen = []  # (what was running, the run's progress then)
        self.recent = []  # (what was running, its latest calls then)

    def look(self, during: str) -> None:
        p, recent = self.conn.execute("select progress, recent_calls from study_runs where id = 'srun_1'").fetchone()
        self.seen.append((during, p))
        self.recent.append((during, recent))

    def harness_run(self, command):
        self.look("agent")
        return super().harness_run(command)

    def grader_run(self, command):
        self.look("grader")
        return super().grader_run(command)

    def context(self):
        ctx = super().context()
        return dataclasses.replace(ctx, model_of=lambda *a: _SeenAsked(ctx.model_of(*a), self))


def test_a_running_run_shows_its_phase_agent_run_and_message_as_it_goes(conn):  # noqa: F811
    """What its pages show while it runs (AL-268), written as each phase starts: the agent run, the user message of
    the session it is on, and the calls relayed in the agent run that just ended."""
    blobs = Blobs()
    claimed = seed(conn, blobs, later=LATER[:2])
    h = WatchedHarness(conn, blobs, grade=session_marks())
    assert "ok" in study_run.run_one(h.context(), claimed)

    messages = 3  # the first, then the two later ones
    agent = [p for during, p in h.seen if during == "agent"]
    assert [(p["phase"], p["agent_run"], p["message"], p["messages"]) for p in agent] == [
        ("agent", n, n, messages) for n in (1, 2, 3)
    ], "each later message is sent in turn: agent run n is the session's nth message"
    assert [p["calls"] for p in agent] == [0, 0, 0], "written as it starts, before any call of its own"

    asked = [p for during, p in h.seen if during == "simulator"]
    assert [(p["phase"], p["agent_run"]) for p in asked] == [("simulator", n) for n in (1, 2, 3)]
    assert [(p["calls"], p["last_call_at"]) for p in asked] == [(1, 1790000000.0 + n) for n in (1, 2, 3)], (
        "the one call the agent run just made, and when the relay passed it on"
    )
    assert all(p["answers"] == 0 and p["since"] for p in asked)

    ((_, graded),) = [x for x in h.seen if x[0] == "grader"]
    assert graded["phase"] == "grader" and graded["calls"] == 0

    # its latest calls in a column of their own (AL-297), which the study's page, reading every run's progress, skips
    assert all("recent_calls" not in p for _, p in h.seen)
    ((_, listed),) = [x for x in h.recent if x[0] == "grader"]
    assert [(c["at"], c["message"]) for c in listed] == [(1790000000.0 + n, n) for n in (1, 2, 3)]
    assert conn.execute("select recent_calls from study_runs where id = 'srun_1'").fetchone() == (None,), (
        "gone once the run has ended, when its transcript takes the list's place"
    )


def test_progress_counts_its_phases_calls_and_the_environments_answers():
    written = []
    p = cell_mod.Progress(written.append, clock=lambda: 100.0)
    calls, log = [], []
    p.watch(calls, log)
    p.phase("agent", part="r/agent-2", agent_run=2, message=2, messages=5)
    calls += [{"part": "r/agent-1", "at": 10.0}, {"part": "r/agent-2", "at": 20.0}, {"part": "r/agent-2", "at": 30.0}]
    log.append({"command": "gh pr view 12"})
    p.write()
    assert written[-1] == {
        "phase": "agent",
        "since": 100.0,
        "agent_run": 2,
        "message": 2,
        "messages": 5,
        "calls": 2,
        "last_call_at": 30.0,
        "answers": 1,
        "model_calls": 0,
        "recent_calls": [],
    }, "the calls of its own agent run; the latest of any"
    p.phase("verifier")
    assert written[-1] == {
        "phase": "verifier",
        "since": 100.0,
        "calls": None,
        "last_call_at": 30.0,
        "answers": 1,
        "model_calls": 0,
        "recent_calls": [],
    }, "a phase says only its own: no agent run, and no calls of its own to count"


def test_progress_lists_the_latest_model_calls_each_with_the_message_it_was_on():
    """A running run's live call list (AL-297): every model call the relay passed on, the agent's and the grader's,
    never by its agent run but by the session's message it was on; one still answering has no end."""
    written = []
    p = cell_mod.Progress(written.append, clock=lambda: 100.0)
    calls = []
    p.watch(calls, [])
    edit = {"tools": [{"name": "Edit", "input": "/r/a.py"}], "text": None, "output_tokens": 87, "error": None}
    p.phase("agent", part="r/agent-1", agent_run=1, message=1, messages=3)
    calls += [
        {
            "part": "r/agent-1",
            "path": "/v1/messages?beta=true",
            "status": 200,
            "at": 10.0,
            "ended": 14.5,
            "reply": edit,
        },
        {"part": "r/agent-1", "path": "/v1/messages/count_tokens", "status": 200, "at": 11.0, "ended": 11.1},
    ]
    p.phase("agent", part="r/agent-2", agent_run=2, message=1, messages=3)  # an answer to its question
    calls += [
        {"part": "r/agent-2", "path": "/v1/responses", "status": 429, "at": 20.0, "ended": 20.2},
        {"part": "r/agent-2", "path": "/v1/messages", "status": 200, "at": 21.0, "ended": 22.0, "error": "cut off"},
    ]
    p.phase("agent", part="r/agent-3", agent_run=3, message=2, messages=3)
    p.phase("grader", part="r/grader")
    calls += [{"part": "r/grader", "path": "/v1/messages", "status": 200, "at": 30.0}]
    p.write()
    assert written[-1]["model_calls"] == 4, "a token count is not a model call"
    assert written[-1]["recent_calls"] == [
        {"at": 10.0, "ended": 14.5, "message": 1, "status": 200, "tools": edit["tools"], "output_tokens": 87},
        {"at": 20.0, "ended": 20.2, "message": 1, "status": 429},
        {"at": 21.0, "ended": 22.0, "message": 1, "status": 200, "error": "cut off"},
        {"at": 30.0, "grader": True, "status": 200},
    ]


def test_progress_lists_no_more_than_the_latest_hundred_calls():
    written = []
    p = cell_mod.Progress(written.append)
    calls = [{"part": "r/agent-1", "path": "/v1/messages", "status": 200, "at": float(n)} for n in range(130)]
    p.watch(calls, [])
    p.write()
    assert written[-1]["model_calls"] == 130
    assert [c["at"] for c in written[-1]["recent_calls"]] == [float(n) for n in range(30, 130)]


def test_progress_is_written_as_it_starts_then_on_a_timer_changed_or_not():
    """A snapshot every `PROGRESS_S` though nothing moved: one that stops coming says its worker has."""
    written, enough = [], threading.Event()

    def write(p):
        written.append(p)
        if len(written) >= 3:
            enough.set()

    p = cell_mod.Progress(write, clock=lambda: 100.0)
    with p.ticking(every=0.01):
        assert written == [
            {
                "phase": "setup",
                "since": 100.0,
                "calls": None,
                "last_call_at": None,
                "answers": 0,
                "model_calls": 0,
                "recent_calls": [],
            }
        ]
        assert enough.wait(5), "it went on writing"
    n = len(written)
    time.sleep(0.05)
    assert len(written) == n, "and stops once the run is done"
    assert all(w == written[0] for w in written)


def test_a_progress_write_that_fails_never_stops_the_run():
    def write(p):
        raise psycopg.OperationalError("the database went away")

    p = cell_mod.Progress(write)
    p.phase("agent", part="r/agent-1", agent_run=1)
    with p.ticking(every=0.01):
        time.sleep(0.03)


def test_session_runs_are_given_every_user_turn_and_a_lease_longer_than_an_agent_run():
    assert cell_mod.SESSION_LIMITS.max_runs is None, "as many agent runs as the session has user turns"
    assert cell_mod.SESSION_LIMITS.grade, "by the session grader its run passes"
    assert study_db.replay_db.STUDY_RUN_LEASE_S > cell_mod.SESSION_LIMITS.run_timeout_s


def test_the_grader_has_every_image_the_developer_sent_where_the_session_points_at_it(conn):  # noqa: F811
    """Each image of the session is a file in the grader's sandbox, the run's sent or not (the simulated user may
    skip its message), at the path the run's messages name, and `session.txt` points at it where it was sent."""
    blobs = Blobs()
    claimed = seed(conn, blobs, later=LATER[:2])
    png, jpeg = blobs.put(b"the error"), blobs.put(b"the fix")
    first = [{"type": "image", "media_type": "image/png", "blob": png}]
    later = [{"type": "image", "media_type": "image/jpeg", "blob": jpeg}]
    session = {
        "events": [
            {"kind": "user", "requestId": "r1", "text": "add a parser like [Image #1]",
             "blocks": [{"type": "text", "text": "add a parser like [Image #1]"},
                        {"type": "image", "mediaType": "image/png", "sha256": png}]},
            {"kind": "assistant", "blocks": [{"type": "text", "text": "Two ways."}]},
            {"kind": "user", "requestId": "r2", "text": LATER[0], "blocks": [{"type": "text", "text": LATER[0]}]},
            {"kind": "user", "requestId": "r3", "text": "", "blocks": [{"type": "image", "mediaType": "image/jpeg",
                                                                      "sha256": jpeg}]},
        ],
        "toolCalls": [],
    }  # fmt: skip
    conn.execute(
        "update session_prep set sandbox = sandbox || %s, "
        "host = jsonb_set(jsonb_set(host, '{session,blob}', %s), '{replay,1,attachments}', %s)",
        (
            json.dumps({"input": "add a parser like [Image #1]", "input_attachments": first}),
            json.dumps(blobs.put(json.dumps(session).encode())),
            json.dumps(later),
        ),
    )
    skip_the_image = [
        {"action": "send", "message": LATER[0], "why": "fits"},
        {"action": "skip", "message": "", "why": "already done"},
        {"action": "end", "message": "", "why": "done"},
    ]
    h = SessionHarness(conn, blobs, grade=session_marks(), steps=skip_the_image)
    study_run.run_one(h.context(), claimed)
    (_, _, sb) = h.provider.started[-1]
    at_png, at_jpeg = attachments.path(first[0]), attachments.path(later[0])
    assert (sb.files[at_png], sb.files[at_jpeg]) == (b"the error", b"the fix")
    told = sb.files["/grader/session.txt"].decode()
    assert told.startswith(f"[turn 1] USER: add a parser like [Image #1: {at_png}]")
    assert f"[turn 3] USER: [Image: {at_jpeg}]" in told, "an image-only message is a turn of its own"
    assert attachments.DIR in sb.files["/grader/GRADE.md"].decode()
