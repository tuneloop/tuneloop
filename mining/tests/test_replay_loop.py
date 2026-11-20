"""The replay worker's loop (`replay/loop.py`): a claim handed back to wait is no work done."""

import threading
from types import SimpleNamespace

from tuneloop_mining.replay import loop


class Stop(Exception):
    pass


def test_a_claim_handed_back_to_wait_is_looked_at_again_after_a_pause(monkeypatch):
    claims, sleeps = [], []

    def claim(conn, prep_version, grade_version):
        claims.append(1)
        return "run"

    def sleep(s):
        sleeps.append(s)
        if len(sleeps) == 3:
            raise Stop

    monkeypatch.setattr(loop.mining_db, "connect", lambda url: SimpleNamespace(close=lambda: None))
    monkeypatch.setattr(loop, "context", lambda *a: None)
    monkeypatch.setattr(loop.study_db, "note_versions", lambda conn, prep, grade: None)
    monkeypatch.setattr(loop.study_db, "note_defaults", lambda conn, rubrics: None)
    monkeypatch.setattr(loop.study_db, "claim_run", claim)
    monkeypatch.setattr(
        loop.study_run, "run_one", lambda ctx, c: "study run o r1: waiting (its harness image is being built)"
    )
    monkeypatch.setattr(loop.study_judging, "close", lambda conn, version: {})
    monkeypatch.setattr(loop.time, "sleep", sleep)
    monkeypatch.setattr(threading, "excepthook", lambda args: None)  # Stop ends the worker's thread

    settings = SimpleNamespace(gateway_url="http://gateway", database_url="postgres://")
    t = threading.Thread(target=loop.run, args=(settings, None, None), kwargs={"parallel": 1}, daemon=True)
    t.start()
    t.join(timeout=10)
    assert not t.is_alive(), f"the loop took the waiting claim back {len(claims)} times without a pause"
    assert len(claims) == 3
    assert sleeps == [loop.WAIT_S] * 3


def test_the_loop_builds_harness_images_beside_its_runs(monkeypatch):
    """On a thread of its own, so a build that takes half an hour holds no run's thread."""
    built, threads = [], []
    conn = SimpleNamespace(close=lambda: None)
    monkeypatch.setattr(loop.mining_db, "connect", lambda url: conn)
    monkeypatch.setattr(loop.study_db, "note_versions", lambda conn, prep, grade: None)
    monkeypatch.setattr(loop.study_db, "note_defaults", lambda conn, rubrics: None)
    monkeypatch.setattr(loop, "context", lambda *a: SimpleNamespace(provider_of="the organizations' providers"))
    monkeypatch.setattr(loop.study_db, "claim_run", lambda conn, p, g: None)
    monkeypatch.setattr(loop.study_db, "claim_comparison", lambda conn: None)
    monkeypatch.setattr(loop.study_judging, "close", lambda conn, version: {})

    def prebuild(conn, provider_of):
        built.append((conn, provider_of))
        threads.append(threading.current_thread().name)
        return ["harness image o1 docker: ok"]

    monkeypatch.setattr(loop.harness_image, "prebuild", prebuild)
    settings = SimpleNamespace(gateway_url="http://gateway", database_url="postgres://")
    loop.run(settings, None, None, once=True, parallel=1)
    assert built == [(conn, "the organizations' providers")]
    assert threads == ["harness-images"]


def test_it_writes_the_versions_it_makes_runs_at_and_what_a_study_starts_from_as_it_starts(monkeypatch):
    """AL-286: the control plane refuses configs for a study whose runs were made at older ones."""
    noted = []

    def claim(conn, prep_version, grade_version):
        raise Stop

    conn = SimpleNamespace(close=lambda: None)
    monkeypatch.setattr(loop.mining_db, "connect", lambda url: conn)
    monkeypatch.setattr(loop, "context", lambda *a: None)
    monkeypatch.setattr(loop.study_db, "note_versions", lambda conn, prep, grade: noted.append((conn, prep, grade)))
    monkeypatch.setattr(loop.study_db, "note_defaults", lambda conn, rubrics: noted.append((conn, rubrics)))
    monkeypatch.setattr(loop.study_db, "claim_run", claim)
    monkeypatch.setattr(threading, "excepthook", lambda args: None)

    settings = SimpleNamespace(gateway_url="http://gateway", database_url="postgres://")
    t = threading.Thread(target=loop.run, args=(settings, None, None), kwargs={"parallel": 1}, daemon=True)
    t.start()
    t.join(timeout=10)
    assert noted == [
        (conn, loop.study_prep.VERSION, loop.study_grade.VERSION),
        (conn, {"grading": loop.study_grade.defaults(), "judging": loop.study_judge.defaults()}),
    ], "and the grading and judging a new study starts from"
