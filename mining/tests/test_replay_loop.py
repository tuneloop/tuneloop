"""The replay worker's loop (`replay/loop.py`): a claim handed back to wait is no work done."""

import threading
from types import SimpleNamespace

from tuneloop_mining.replay import loop


class Stop(Exception):
    pass


def test_a_claim_handed_back_to_wait_is_looked_at_again_after_a_pause(monkeypatch):
    claims, sleeps = [], []

    def claim(conn):
        claims.append(1)
        return "cell"

    def sleep(s):
        sleeps.append(s)
        if len(sleeps) == 3:
            raise Stop

    monkeypatch.setattr(loop.mining_db, "connect", lambda url: None)
    monkeypatch.setattr(loop, "context", lambda *a: None)
    monkeypatch.setattr(loop.db, "claim_cell", claim)
    monkeypatch.setattr(loop, "replay_one", lambda ctx, c: "cell o c1: waiting (its harness layer is being made)")
    monkeypatch.setattr(loop, "close", lambda conn: {})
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
