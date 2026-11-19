"""The mining worker's loops (`worker.run`, and its recipe agent's thread, `recipe_job.keep_writing`): a claim handed
back to wait is no work done, as in the replay worker's (`test_replay_loop.py`)."""

import threading
from types import SimpleNamespace

import pytest

from tuneloop_mining import recipe_job, worker

CAP = 50  # claims before a loop that never pauses is stopped


class Stop(BaseException):  # not an Exception: the recipe agent's loop says those and goes on
    pass


def test_a_prep_handed_back_to_wait_is_looked_at_again_after_a_pause(monkeypatch):
    claims, sleeps = [], []

    def claim(conn, version):
        claims.append(1)
        if len(claims) > CAP:
            raise Stop
        return "prep"

    def sleep(s):
        sleeps.append(s)
        if len(sleeps) == 3:
            raise Stop

    monkeypatch.setattr(worker.db, "connect", lambda url: None)
    monkeypatch.setattr(worker, "check_setups", lambda conn, key, settings: None)
    monkeypatch.setattr(worker.study_db, "claim_study", lambda conn: None)
    monkeypatch.setattr(worker.study_db, "claim_prep", claim)
    monkeypatch.setattr(
        worker, "prep_one", lambda *a: "session prep o1 s1: waiting (another worker is making its session's snapshot)"
    )
    monkeypatch.setattr(worker.study_db, "claim_title", lambda conn: None)
    monkeypatch.setattr(worker.recipe, "claim", lambda conn: None)
    monkeypatch.setattr(worker.GitHub, "keep_synced", lambda self: None)
    monkeypatch.setattr(worker.recipe_job, "thread", lambda *a: SimpleNamespace(start=lambda: None))
    monkeypatch.setattr(worker.time, "sleep", sleep)
    monkeypatch.setattr(threading, "excepthook", lambda args: None)  # Stop ends the loop's thread

    settings = worker.Settings(database_url="postgres://", gateway_url="http://gateway")
    worker.run(settings, None, None, parallel=1, label=lambda *a: None)
    assert len(claims) == 3, f"the loop took the waiting prep back {len(claims)} times without a pause"
    assert sleeps == [worker.WAIT_S] * 3


def test_a_recipe_request_handed_back_to_wait_is_looked_at_again_after_a_pause(monkeypatch):
    """Its harness image building on another worker (2026-11-18: 21,295 claims in 3m46s)."""
    claims, released, sleeps = [], [], []
    conn = SimpleNamespace(execute=lambda *a: SimpleNamespace(fetchall=lambda: []))  # no organization's repos due

    def claim(conn):
        claims.append(1)
        if len(claims) > CAP:
            raise Stop
        return recipe_job.Request("o1", 1, "repos", ["acme/api"], 1, None, None, 1)

    def sleep(s):
        sleeps.append(s)
        if len(sleeps) == 3:
            raise Stop

    monkeypatch.setattr(recipe_job.mining_db, "connect", lambda url: conn)
    monkeypatch.setattr(recipe_job, "claim", claim)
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
