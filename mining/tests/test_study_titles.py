"""A kept session's title (`titles.of_session`), written by the mining worker
for every session a study keeps, and kept beside the gateway's row for it."""

import pytest

from test_db import URL, conn, seed  # noqa: F401  (the schema fixture)
from test_outside import Scripted
from test_study_prep import kept_in_a_study, talked
from test_worker import KEY_HEX
from tuneloop_mining import worker
from tuneloop_mining.messages import ModelError
from tuneloop_mining.sealed import ConfigKey
from tuneloop_mining.study import db as study_db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")

COMMIT = "a" * 40


def title_one(conn, model):  # noqa: F811
    job = study_db.claim_title(conn)
    assert job is not None
    settings = worker.Settings(database_url=URL, gateway_url="http://gw")
    return worker.title_one(
        conn, job, settings, ConfigKey.from_hex(KEY_HEX), model_of=lambda setup, key, settings, dataset: model
    )


def test_a_kept_session_is_titled_from_its_main_thread(conn):  # noqa: F811
    doc = talked(COMMIT)
    # Before the main thread's first turn: no request of the session opened a turn with it.
    doc["events"].insert(0, {"kind": "user", "requestId": "s1-r0", "text": "a background task finished"})
    kept_in_a_study(conn, COMMIT, doc)
    model = Scripted({"title": "set x to 2 in a.py"})

    line = title_one(conn, model)
    assert line.endswith("Set x to 2 in a.py"), line
    prompt = model.asked[0]["prompt"]
    assert "read a.py" in prompt and "now set x to 2" in prompt
    assert "a background task finished" not in prompt
    row = conn.execute("select title, produced_by, model, input_tokens, output_tokens from session_titles").fetchone()
    assert row == ("Set x to 2 in a.py", "session titles v1", "bedrock/claude-opus-5-5", 10, 2)


@pytest.mark.parametrize("answer", [ModelError("overloaded"), {"title": "  "}])
def test_a_model_that_gives_no_title_leaves_the_session_to_be_tried_again(conn, answer):  # noqa: F811
    kept_in_a_study(conn, COMMIT, talked(COMMIT))
    line = title_one(conn, Scripted(answer))
    assert "no title" in line, line
    assert conn.execute("select title, attempts from session_titles").fetchone() == (None, 1)
    conn.execute("update session_titles set claimed_at = now() - interval '1 hour'")
    assert study_db.claim_title(conn).attempts == 2
