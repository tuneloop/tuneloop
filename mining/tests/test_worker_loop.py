"""The mining worker's loops (`worker.run`, and its recipe agent's thread, `recipe_job.keep_writing`): a claim handed
back to wait is no work done, as in the replay worker's (`test_replay_loop.py`)."""

import threading
from types import SimpleNamespace

import pytest

from tuneloop_mining import recipe_job, worker

CAP = 50  # claims before a loop that never pauses is stopped


class Stop(BaseException):  # not an Exception: the recipe agent's loop says those and goes on
    pass


def waiting_loop(monkeypatch, prep=None, reference=None):
    """`worker.run`'s loop with every claim but one empty: that one's job handed back to wait each time. (the claims
    it made, the sleeps it took)"""
    claims, sleeps = [], []

    def claim(job):
        def take(conn, version):
            if job is not None:
                claims.append(1)
            if len(claims) > CAP:
                raise Stop
            return job

        return take

    def sleep(s):
        sleeps.append(s)
        if len(sleeps) == 3:
            raise Stop

    monkeypatch.setattr(worker.db, "connect", lambda url: None)
    monkeypatch.setattr(worker, "check_setups", lambda conn, key, settings: None)
    monkeypatch.setattr(worker.study_db, "claim_study", lambda conn: None)
    monkeypatch.setattr(worker.study_db, "claim_prep", claim(prep))
    monkeypatch.setattr(
        worker, "prep_one", lambda *a: "session prep o1 s1: waiting (another worker is making its session's snapshot)"
    )
    monkeypatch.setattr(worker.study_db, "claim_title", lambda conn: None)
    monkeypatch.setattr(worker.pr_attribution_db, "claim", lambda conn, version: None)
    monkeypatch.setattr(worker.references, "claim", claim(reference))
    monkeypatch.setattr(worker, "reference_one", lambda *a: "session reference o1 s2: waiting (SandboxUnavailable)")
    monkeypatch.setattr(worker.GitHub, "keep_synced", lambda self: None)
    monkeypatch.setattr(worker.recipe_job, "thread", lambda *a: SimpleNamespace(start=lambda: None))
    monkeypatch.setattr(worker.time, "sleep", sleep)
    monkeypatch.setattr(threading, "excepthook", lambda args: None)  # Stop ends the loop's thread

    settings = worker.Settings(database_url="postgres://", gateway_url="http://gateway")
    worker.run(settings, None, None, parallel=1, label=lambda *a: None)
    return claims, sleeps


def test_a_prep_handed_back_to_wait_is_looked_at_again_after_a_pause(monkeypatch):
    claims, sleeps = waiting_loop(monkeypatch, prep="prep")
    assert len(claims) == 3, f"the loop took the waiting prep back {len(claims)} times without a pause"
    assert sleeps == [worker.WAIT_S] * 3


def test_a_merged_pr_is_attributed_beside_the_studies_claims_with_no_mining_model(monkeypatch):
    """Content match (docs/internal/artifacts.md §6) asks no model and starts no sandbox, so it runs with no gateway: each PR
    claimed is attributed against its organization's mirrors, with the token git fetches with, and the loop pauses
    once there is none to claim."""
    jobs = iter([SimpleNamespace(org_id="o1"), None])
    done, sleeps = [], []

    def sleep(s):
        sleeps.append(s)
        raise Stop

    monkeypatch.setattr(worker.db, "connect", lambda url: None)
    monkeypatch.setattr(worker, "check_setups", lambda conn, key, settings: None)
    monkeypatch.setattr(worker.study_db, "claim_study", lambda conn: None)
    monkeypatch.setattr(worker.pr_attribution_db, "claim", lambda conn, version: next(jobs))
    monkeypatch.setattr(worker.references, "claim", lambda conn, version: None)
    monkeypatch.setattr(
        worker.pr_attribution,
        "attribute_one",
        lambda conn, job, mirrors_of: done.append(mirrors_of(job.org_id)) or "pr attribution o1 acme/widgets#7: ok",
    )
    monkeypatch.setattr(worker.GitHub, "token", lambda self, org: f"token for {org}")
    monkeypatch.setattr(worker.GitHub, "keep_synced", lambda self: None)
    monkeypatch.setattr(worker.time, "sleep", sleep)
    monkeypatch.setattr(threading, "excepthook", lambda args: None)

    worker.run(worker.Settings(database_url="postgres://", mirror_dir="/m"), None, None, label=lambda *a: None)
    assert [(str(m.root), m.org, m.token) for m in done] == [("/m", "o1", "token for o1")]
    assert sleeps == [30.0]


@pytest.mark.parametrize("failing", ["pr_attribution_db", "references"])
def test_a_content_match_or_reference_claim_that_fails_is_said_and_the_loop_goes_on(monkeypatch, capsys, failing):
    """These two are beside a study's work, never in its way: one failing (a column the control plane's migrations
    haven't added yet, as when mining rolls before them) is printed, and the loop reaches its pause, rather than its
    thread dying and, with every thread, the whole service. A study's own claims are as they were."""
    sleeps, errors = [], []

    def sleep(s):
        sleeps.append(s)
        raise Stop

    def broken(conn, version):
        raise RuntimeError("column u.commit_identity does not exist")

    monkeypatch.setattr(worker.db, "connect", lambda url: None)
    monkeypatch.setattr(worker, "check_setups", lambda conn, key, settings: None)
    monkeypatch.setattr(worker.study_db, "claim_study", lambda conn: None)
    monkeypatch.setattr(worker.pr_attribution_db, "claim", lambda conn, version: None)
    monkeypatch.setattr(worker.references, "claim", lambda conn, version: None)
    monkeypatch.setattr(getattr(worker, failing), "claim", broken)
    monkeypatch.setattr(worker.GitHub, "keep_synced", lambda self: None)
    monkeypatch.setattr(worker.time, "sleep", sleep)
    monkeypatch.setattr(threading, "excepthook", lambda args: errors.append(args.exc_type))

    worker.run(worker.Settings(database_url="postgres://", mirror_dir="/m"), None, None, label=lambda *a: None)
    assert errors == [Stop], "only the test's own stop ends the loop"
    assert sleeps, "the loop reached its pause"
    assert "commit_identity does not exist" in capsys.readouterr().out


def test_a_reference_handed_back_to_wait_is_looked_at_again_after_a_pause(monkeypatch):
    """A session's reference whose snapshot another worker is making, or whose provider didn't answer."""
    claims, sleeps = waiting_loop(monkeypatch, reference="reference")
    assert len(claims) == 3, f"the loop took the waiting reference back {len(claims)} times without a pause"
    assert sleeps == [worker.WAIT_S] * 3


def test_a_recipe_request_handed_back_to_wait_is_looked_at_again_after_a_pause(monkeypatch):
    """Its harness image building on another worker (2026-11-18: 21,295 claims in 3m46s)."""
    claims, released, sleeps = [], [], []
    conn = SimpleNamespace()

    def claim(conn):
        claims.append(1)
        if len(claims) > CAP:
            raise Stop
        return recipe_job.Request("o1", 1, "study", ["acme/api"], 1, None, None, 1)

    def sleep(s):
        sleeps.append(s)
        if len(sleeps) == 3:
            raise Stop

    monkeypatch.setattr(recipe_job.mining_db, "connect", lambda url: conn)
    monkeypatch.setattr(recipe_job, "claim", claim)
    monkeypatch.setattr(recipe_job.recipe, "claim", lambda conn: None)  # no version to build
    monkeypatch.setattr(recipe_job.mining_db, "setup", lambda c, org: SimpleNamespace(mining_model="m", mining_key="k"))
    monkeypatch.setattr(worker, "provider_for_setup", lambda setup, key: SimpleNamespace(name="docker"))
    monkeypatch.setattr(recipe_job.harness_image, "ensure", lambda c, provider, org: ("wait", None))
    monkeypatch.setattr(recipe_job, "release", lambda c, req: released.append(req.id))

    settings = worker.Settings(database_url="postgres://", gateway_url="http://gateway")
    with pytest.raises(Stop):
        recipe_job.keep_writing(settings, None, None, sleep=sleep)
    assert len(claims) == 3, f"the loop took the waiting request back {len(claims)} times without a pause"
    assert released == [1, 1, 1]
    assert sleeps == [recipe_job.WAIT_S] * 3
