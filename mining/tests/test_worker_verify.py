"""Drafted tasks through verify and freeze in the worker: real Postgres and git;
a scripted model and a recorded sandbox."""

import gzip
import json

import pytest

from test_curate import CLAIMS
from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_outside import Scripted
from test_verify_agent import VERDICT, Talking, reply
from test_worker import KEY_HEX, GitHub, mirrors, ready_session, with_mining_model  # noqa: F401  (fixtures)
from tuneloop_mining import db, freeze, snapshot, worker
from tuneloop_mining.blobs import LocalBlobs
from tuneloop_mining.replay import task
from tuneloop_mining.sandbox.base import Exec, Recorded
from tuneloop_mining.sealed import ConfigKey

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")
ROOT = "/Users/b/router"


class Mining(Talking, Scripted):
    """The mining model: drafts and titles ask it for structured answers, the verifier converses."""

    def __init__(self, turns=(), answers=()):
        Talking.__init__(self, *turns)
        Scripted.__init__(self, *answers)


class Provider:
    def __init__(self, box=None):
        self.box, self.started = box or Recorded(), []

    def start(self, image, *, network=False, limits=None, labels=None):
        self.started.append((image, network))
        return self.box


def snapshotted(conn, commit, rid, task_type, reference=None):  # noqa: F811
    conn.execute("update tr_candidates set task_type = %s where first_request_id = %s", (task_type, rid))
    key = db.snapshot_key("s1", "main", rid, rid, task_type, "docker", None, snapshot.VERSION)
    conn.execute(
        "insert into tr_snapshots (org_id, key, session_id, agent_id, first_request_id, last_request_id, task_type, "
        "provider, status, version, ref, state, reference, ended, summary) values ('o1', %s, 's1', 'main', %s, %s, "
        "%s, 'docker', 'ok', %s, 'task-img', %s, %s, '{}', %s)",
        (
            key,
            rid,
            rid,
            task_type,
            snapshot.VERSION,
            json.dumps({"checkouts": {ROOT: {"files": {}, "deleted": [], "base": commit}}, "outside": {}, "cwd": ROOT}),
            json.dumps(reference) if reference else None,
            json.dumps(
                {
                    "started": 1.0,
                    "start": {"repo": "acme/router", "path": ROOT, "commit": commit, "dirty": [], "guessed": False},
                    "uncertain_files": [],
                }
            ),
        ),
    )


def with_pr_view(conn, commit):  # noqa: F811
    """The task's turn also read a PR: a call to GitHub, which the sandbox lacks."""
    from test_worker import at, document

    doc = document(commit)
    doc["events"][-1]["blocks"].append({"type": "tool_use", "id": "c3"})
    doc["toolCalls"].append(
        {
            "id": "c3",
            "name": "Bash",
            "action": "shell",
            "input": {"command": "gh pr view 3"},
            "result": {"raw": "PR #3 adds the key check"},
            "ts": at(12),
        }
    )
    conn.execute("update session_blobs set gz = %s where session_id = 's1'", (gzip.compress(json.dumps(doc).encode()),))


def run(conn, model, provider, tmp_path, root, stage):  # noqa: F811
    settings = worker.Settings(database_url=URL, mirror_dir=str(root), gateway_url="http://gateway")
    key, blobs = ConfigKey.from_hex(KEY_HEX), LocalBlobs(tmp_path / "blobs")
    model_of = lambda setup, k, s, dataset: model
    worker.record_versions(conn)  # as the worker does when it starts: its freezings are the current ones
    if stage == "draft":
        job = db.claim_draft(conn, draft_version=worker.DRAFT_VERSION, snapshot_version=snapshot.VERSION)
        return worker.draft_one(conn, job, settings, GitHub(), blobs, key, model_of=model_of)
    job = db.claim_verify(
        conn,
        verify_version=worker.VERIFY_VERSION,
        draft_version=worker.DRAFT_VERSION,
        snapshot_version=snapshot.VERSION,
    )
    assert job is not None, "nothing to verify"
    return worker.verify_one(conn, job, settings, blobs, key, model_of=model_of, provider_of=lambda s, k: provider)


def test_a_sound_task_is_verified_in_its_own_sandbox_frozen_and_fills_its_dataset(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    ready_session(conn, commit)
    with_pr_view(conn, commit)
    conn.execute("delete from tr_candidates where first_request_id = 's1-r1'")
    snapshotted(conn, commit, "s1-r2", "coding:explore")
    with_mining_model(conn, minutes_ago=2)
    model = Mining(
        turns=[reply(("bash", "cat TASK.md")), reply(("verdict", VERDICT))],
        answers=[CLAIMS, {"title": "how auth checks keys."}],
    )
    assert "ok" in run(conn, model, None, tmp_path, root, "draft")
    box = Recorded(answers=[("ls-files", Exec(0, "src/api.ts\n", "")), ("src/api.ts", Exec(0, "check(key)\n", ""))])
    provider = Provider(box)
    line = run(conn, model, provider, tmp_path, root, "verify")
    assert "pass" in line, line
    assert provider.started == [("task-img", False)] and box.closed, "the task's own snapshot, offline, and let go"
    assert "/tr/verify/TASK.md" in box.files and "cd /tr/verify && cat TASK.md" in box.commands
    assert box.envs[box.commands.index("cd /tr/verify && cat TASK.md")] == {"HOME": "/Users/b"}, (
        "the verifier's commands run in the developer's home, as the session's install did"
    )
    assert b"PR #3 adds the key check" in box.files["/tr/verify/recorded/001-github.txt"], "what the PR said, recorded"
    status, verdict, checks, findings, session = conn.execute(
        "select status, verdict, checks, findings, session from tr_verifications"
    ).fetchone()
    assert (status, verdict, findings["verify_version"]) == ("ok", "pass", worker.VERIFY_VERSION)
    assert {c["name"]: c["ok"] for c in checks}["citations_resolve"] is True
    assert LocalBlobs(tmp_path / "blobs").get(session["blob"]), "the verifier's conversation is kept"
    task_id, task_key, spec_hash, sandbox, host, versions = conn.execute(
        "select id, task_key, spec_hash, sandbox, host, array[snapshot_version, verify_version] from tr_tasks"
    ).fetchone()
    assert sandbox["snapshot"]["ref"] == "task-img" and host["verification"]["verdict"] == "pass"
    assert task_id == freeze.task_id(task_key, spec_hash, "task-img", worker.VERIFY_VERSION)
    assert versions == [snapshot.VERSION, worker.VERIFY_VERSION], "what it was made under, for its reuse"
    assert conn.execute("select title from tr_task_titles").fetchone()[0] == "How auth checks keys"
    assert conn.execute("select task_id from dataset_tasks").fetchone()[0] == task_id
    assert conn.execute("select status from datasets").fetchone()[0] == "done", "it asked for one task"


def test_a_code_task_that_changed_nothing_is_dropped_without_a_sandbox_or_a_curation(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    ready_session(conn, commit)
    conn.execute("delete from tr_candidates where first_request_id = 's1-r1'")
    snapshotted(conn, commit, "s1-r2", "coding:implement")
    with_mining_model(conn, minutes_ago=2)
    model, provider = Mining(), Provider()
    assert "ok" in run(conn, model, None, tmp_path, root, "draft"), "verify drops it: curating it is spend for nothing"
    line = run(conn, model, provider, tmp_path, root, "verify")
    assert "drop" in line, line
    assert provider.started == [] and model.asked == [] and model.sent == []
    checks = conn.execute("select checks from tr_verifications").fetchone()[0]
    assert {c["name"]: c["ok"] for c in checks}["reference_has_patch"] is False


def test_a_diagnosis_that_changed_nothing_is_curated_into_claims_and_verified(conn, mirrors, tmp_path):  # noqa: F811
    root, commit = mirrors
    ready_session(conn, commit)
    conn.execute("delete from tr_candidates where first_request_id = 's1-r1'")
    snapshotted(conn, commit, "s1-r2", "coding:debug")
    with_mining_model(conn, minutes_ago=2)
    model = Mining(turns=[reply(("verdict", VERDICT))], answers=[CLAIMS, {"title": "why auth rejects keys"}])
    assert "ok" in run(conn, model, None, tmp_path, root, "draft")
    assert model.asked, "curated: its reference is written, not taken from a patch"
    box = Recorded(answers=[("ls-files", Exec(0, "src/api.ts\n", "")), ("src/api.ts", Exec(0, "check(key)\n", ""))])
    line = run(conn, model, Provider(box), tmp_path, root, "verify")
    assert "pass" in line, line
    checks = {c["name"]: c["ok"] for c in conn.execute("select checks from tr_verifications").fetchone()[0]}
    assert "reference_has_patch" not in checks
    assert checks["citations_resolve"] is True, "its claims are checked against the code, as an exploration's are"


def test_a_pass_whose_freeze_failed_is_frozen_on_the_next_try_without_asking_again(
    conn, mirrors, tmp_path, monkeypatch
):  # noqa: F811
    root, commit = mirrors
    ready_session(conn, commit)
    conn.execute("delete from tr_candidates where first_request_id = 's1-r1'")
    snapshotted(conn, commit, "s1-r2", "coding:explore")
    with_mining_model(conn, minutes_ago=2)
    model = Mining(turns=[reply(("verdict", VERDICT))], answers=[CLAIMS, {"title": "auth"}])
    run(conn, model, None, tmp_path, root, "draft")
    real = db.save_task
    monkeypatch.setattr(db, "save_task", lambda *a: (_ for _ in ()).throw(RuntimeError("the database went away")))
    assert "failed" in run(conn, model, Provider(), tmp_path, root, "verify")
    monkeypatch.setattr(db, "save_task", real)
    provider = Provider()
    assert "pass" in run(conn, model, provider, tmp_path, root, "verify")
    assert provider.started == [], "judged already: only the freeze was left"
    assert conn.execute("select count(*) from tr_tasks").fetchone()[0] == 1
    checks = conn.execute("select checks from tr_verifications").fetchone()[0]
    assert checks, "the first try's checks are kept"


def test_a_worker_with_nothing_to_claim_closes_the_datasets_whose_tasks_all_ended(conn, tmp_path):  # noqa: F811
    from test_db import seed

    seed(conn)
    conn.execute("delete from tr_candidates")  # its sessions gave no task
    schema = conn.execute("show search_path").fetchone()[0]
    url = f"{URL}{'&' if '?' in URL else '?'}options=-csearch_path%3D{schema}"
    worker.run(worker.Settings(database_url=url, mirror_dir=str(tmp_path)), LocalBlobs(tmp_path), None, once=True)
    assert conn.execute("select status from datasets").fetchone()[0] == "done"


def test_the_tidy_attaches_frozen_tasks_before_it_closes_a_dataset(conn, tmp_path):  # noqa: F811
    from test_db import seed
    from test_freeze_db import frozen

    seed(conn)
    conn.execute("delete from tr_candidates where first_request_id = 's1-r2'")
    tid, key = frozen(conn)  # frozen for another dataset, before this one picked s1
    worker.Tidy(every=60)(conn, idle=True)
    assert conn.execute("select status from datasets").fetchone()[0] == "done"
    assert conn.execute("select task_id from dataset_tasks").fetchall() == [(tid,)], "not done empty"


def test_the_tidy_runs_on_a_busy_worker_once_it_is_due(monkeypatch):
    ran, now = [], [1000.0]
    monkeypatch.setattr(worker.db, "close_datasets", lambda conn, **kw: ran.append("settle") or [])
    tidy = worker.Tidy(every=60, clock=lambda: now[0])
    tidy(None, idle=False)
    assert len(ran) == 1, "never run yet: due"
    now[0] += 30
    tidy(None, idle=False)
    assert len(ran) == 1, "busy, and not due"
    tidy(None, idle=True)
    assert len(ran) == 2, "idle: always"
    now[0] += 61
    tidy(None, idle=False)
    assert len(ran) == 3


TESTS = [
    {"workdir": "web", "command": "npm test --silent", "why": "package.json's test script"},
    {"workdir": "api", "command": "uv run pytest -q", "why": "ci.yml"},
]


def _verified(conn, mirrors, tmp_path, verdict, box):  # noqa: F811
    root, commit = mirrors
    ready_session(conn, commit)
    conn.execute("delete from tr_candidates where first_request_id = 's1-r1'")
    snapshotted(conn, commit, "s1-r2", "coding:explore")
    with_mining_model(conn, minutes_ago=2)
    model = Mining(turns=[reply(("verdict", verdict))], answers=[CLAIMS, {"title": "auth"}])
    run(conn, model, None, tmp_path, root, "draft")
    return run(conn, model, Provider(box), tmp_path, root, "verify")


def test_a_passed_tasks_tests_are_run_once_and_the_ones_that_ran_are_frozen_into_it(conn, mirrors, tmp_path):  # noqa: F811
    from test_replay_prep import tar_of

    box = Recorded(answers=[("ls-files", Exec(0, "src/api.ts\n", "")), ("src/api.ts", Exec(0, "check(key)\n", ""))])
    box.files["/tr/tests-run/0/<tar>"] = tar_of({"./exit-0": b"0\n", "./seconds": b"4\n", "./log": b""})
    box.files["/tr/tests-run/1/<tar>"] = tar_of(
        {"./exit-0": b"1\n", "./seconds": b"2\n", "./log": b"connection refused: 127.0.0.1:5432\n"}
    )
    line = _verified(conn, mirrors, tmp_path, {**VERDICT, "tests": TESTS}, box)
    assert "pass" in line, line
    runs = [c for c in box.commands if "tr-tests-copy" in c]
    assert len(runs) == 2 and f"cp -a {ROOT} /tmp/tr-tests-copy" in runs[0], "each once, in the task's own sandbox"
    assert box.closed
    findings = conn.execute("select findings from tr_verifications").fetchone()[0]
    assert [(t["workdir"], t["run"]["exit"]) for t in findings["tests"]] == [("web", 0)]
    assert [(t["workdir"], t["reason"]) for t in findings["tests_dropped"]] == [
        ("api", "it exited 1 at the task's start, with no per-test report")
    ]
    assert "connection refused" in findings["tests_dropped"][0]["log"]
    sandbox, host = conn.execute("select sandbox, host from tr_tasks").fetchone()
    assert sandbox["tests"] == [TESTS[0]]
    assert host["verification"]["tests_dropped"][0]["workdir"] == "api"


def test_a_task_that_did_not_pass_runs_no_tests(conn, mirrors, tmp_path):  # noqa: F811
    box = Recorded(answers=[("ls-files", Exec(0, "src/api.ts\n", "")), ("src/api.ts", Exec(0, "check(key)\n", ""))])
    criteria = {**VERDICT["criteria"], "environment_sufficient": {"verdict": "drop", "evidence": ["x"], "fixes": []}}
    line = _verified(conn, mirrors, tmp_path, {**VERDICT, "criteria": criteria, "verdict": "drop", "tests": TESTS}, box)
    assert "drop" in line, line
    assert not any("tr-tests-copy" in c for c in box.commands), "it is not frozen: nothing reads them"


def test_a_task_that_starts_in_a_worktree_has_its_tests_run_there(conn, mirrors, tmp_path):  # noqa: F811
    """Replay runs a task's tests in the checkout holding its start folder (`ReplayTask.home`): a worktree the session
    moved into, not the session's first checkout."""
    from test_replay_prep import tar_of

    root, commit = mirrors
    ready_session(conn, commit)
    conn.execute("delete from tr_candidates where first_request_id = 's1-r1'")
    snapshotted(conn, commit, "s1-r2", "coding:explore")
    with_mining_model(conn, minutes_ago=2)
    model = Mining(turns=[reply(("verdict", {**VERDICT, "tests": TESTS[:1]}))], answers=[CLAIMS, {"title": "auth"}])
    run(conn, model, None, tmp_path, root, "draft")
    worktree = f"{ROOT}/.claude/worktrees/auth"
    checkout = {"files": {}, "deleted": [], "base": commit}
    state = {"checkouts": {ROOT: checkout, worktree: checkout}, "outside": {}, "cwd": f"{worktree}/src"}
    conn.execute("update tr_snapshots set state = %s", (json.dumps(state),))
    box = Recorded(answers=[("ls-files", Exec(0, "src/api.ts\n", "")), ("src/api.ts", Exec(0, "check(key)\n", ""))])
    box.files["/tr/tests-run/0/<tar>"] = tar_of({"./exit-0": b"0\n", "./seconds": b"4\n", "./log": b""})
    assert "pass" in run(conn, model, Provider(box), tmp_path, root, "verify")
    (ran,) = [c for c in box.commands if "tr-tests-copy" in c]
    assert f"cp -a {worktree} /tmp/tr-tests-copy" in ran, ran
    sandbox = conn.execute("select sandbox from tr_tasks").fetchone()[0]
    assert task.ReplayTask("t", sandbox, {}).home == worktree, "where replay will run them"
