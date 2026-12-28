"""A study's work in Postgres (docs/internal/studies.md), against a real one
(TUNELOOP_TEST_DATABASE_URL): picking its sessions, the per-session prep the
mining worker makes, and the runs the replay loop claims."""

import gzip
import json
import threading

import psycopg
import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from tuneloop_mining import db as mining_db
from tuneloop_mining.replay import db as replay_db
from tuneloop_mining.study import db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")

VERSION = 1  # the prep version these tests claim at
GRADE = 1  # and the grade version
SETTINGS = {"parallel": 2, "grader": "g", "simulator": "s", "environment": "e"}


def org(c, id="o1", cap=4):
    c.execute("insert into organizations (id, name, slug) values (%s, %s, %s)", (id, id, id))
    c.execute(
        "insert into api_keys (id, org_id, user_id, name, prefix, hash) values (%s, %s, 'u', 'mining', %s, %s)",
        (f"k-{id}", id, f"p-{id}", f"h-{id}"),
    )
    c.execute(
        "insert into org_sandbox (org_id, provider, max_sandboxes, updated_by) values (%s, 'docker', %s, 'u')",
        (id, cap),
    )


def draft(c, org_id, id):
    c.execute(
        "insert into routing_drafts (org_id, id, key_id, routing) values (%s, %s, %s, %s)",
        (org_id, id, f"k-{org_id}", json.dumps({"model_id": f"tuneloop-auto-{id}"})),
    )


def study(
    c,
    org_id="o1",
    id="std_1",
    wanted=2,
    since_days=30,
    baseline_model=None,
    settings=SETTINGS,
    candidate=None,
    force=False,
    baseline_effort=None,
    candidate_effort=None,
    candidate_model=None,
    max_messages=None,
):
    """A study as the control plane makes one: a candidate on a draft of its
    own, or of one model (`candidate_model`, a rule with no entries, which has
    no draft), and its baseline, the base routing's draft or one model (which
    has no base), each at its effort (None: the harness's own). Each config's
    identity is its model, or its draft's own unless `candidate` names the
    candidate's: what another study's config must share for its runs to be
    reused."""
    base = None if baseline_model else f"base{id[-1]}"
    if base:
        draft(c, org_id, base)
    if not candidate_model:
        draft(c, org_id, f"cand{id[-1]}")
    c.execute(
        "insert into studies (org_id, id, label, rule, base_draft_id, baseline_model, sessions_wanted, max_messages, "
        "since, settings, force, created_by) "
        "values (%s, %s, 'l', '{}', %s, %s, %s, %s, now() - make_interval(days => %s), %s, %s, 'u')",
        (org_id, id, base, baseline_model, wanted, max_messages, since_days, json.dumps(settings), force),
    )
    if baseline_model:
        c.execute(
            "insert into study_configs (org_id, study_id, id, role, model, identity, label, position, effort) "
            "values (%s, %s, %s, 'baseline', %s, %s, %s, 0, %s)",
            (org_id, id, f"{id}-b", baseline_model, f"model:{baseline_model}", baseline_model, baseline_effort),
        )
    else:
        c.execute(
            "insert into study_configs (org_id, study_id, id, role, draft_id, identity, label, position, effort) "
            "values (%s, %s, %s, 'baseline', %s, %s, 'Published routing', 0, %s)",
            (org_id, id, f"{id}-b", base, f"routing:{base}", baseline_effort),
        )
    if candidate_model:
        c.execute(
            "insert into study_configs (org_id, study_id, id, role, model, identity, label, position, effort) "
            "values (%s, %s, %s, 'candidate', %s, %s, %s, 1, %s)",
            (org_id, id, f"{id}-c", candidate_model, f"model:{candidate_model}", candidate_model, candidate_effort),
        )
        return
    c.execute(
        "insert into study_configs (org_id, study_id, id, role, draft_id, identity, label, position, effort) "
        "values (%s, %s, %s, 'candidate', %s, %s, 'planning: sonnet', 1, %s)",
        (org_id, id, f"{id}-c", f"cand{id[-1]}", f"routing:{candidate or 'cand' + id[-1]}", candidate_effort),
    )


def session(c, org_id, id, days=1, source="claude-code", doc=True, synthetic=None):
    c.execute(
        "insert into sessions (org_id, session_id, source, first_request_at, last_request_at, started_at, synthetic) "
        "values (%s, %s, %s, now() - make_interval(days => %s), now() - make_interval(days => %s), "
        "now() - make_interval(days => %s), %s)",
        (org_id, id, source, days, days, days, synthetic),
    )
    if doc:
        c.execute(
            "insert into session_blobs (org_id, session_id, gz) values (%s, %s, %s)",
            (org_id, id, gzip.compress(json.dumps({"sessionId": id, "events": []}).encode())),
        )


def kept(c, st, session_id, turns=10, touched=3, version=VERSION, grade_version=GRADE, repo=None):
    assert db.record_session(
        c, st, session_id, kept=True, dropped=None, detail=None, turns=turns, touched=touched, version=version,
        grade_version=grade_version, repo=repo,
    )  # fmt: skip


def prep_done(c, org_id, session_id, version=VERSION, status="ok", error=None):
    """The prep made, over the `queued` row a keep wrote at this version, or with none."""
    c.execute(
        "insert into session_prep (org_id, session_id, version, status, snapshot_key, sandbox, host, error, attempts) "
        "values (%s, %s, %s, %s, 'sk', '{}', '{}', %s, 1) on conflict (org_id, session_id, version) do update "
        "set status = excluded.status, snapshot_key = excluded.snapshot_key, sandbox = excluded.sandbox, "
        "host = excluded.host, error = excluded.error, attempts = excluded.attempts",
        (org_id, session_id, version, status, error),
    )


def statuses(c, study_id="std_1"):
    return dict(c.execute("select config_id, status from study_runs where study_id = %s", (study_id,)).fetchall())


# ---- picking ----


def test_a_selecting_study_is_claimed_once_and_a_lapsed_claim_is_taken_over(conn):  # noqa: F811
    org(conn)
    study(conn)
    st = db.claim_study(conn, lease_s=300)
    assert (st.org_id, st.id, st.base_draft_id, st.sessions_wanted, st.attempts) == ("o1", "std_1", "base1", 2, 1)
    assert (st.baseline_model, st.candidates) == (None, ["cand1"])
    assert db.claim_study(conn, lease_s=300) is None

    conn.execute("update studies set claimed_at = now() - interval '1 hour'")
    again = db.claim_study(conn, lease_s=300)
    assert again.attempts == 2
    assert not db.renew_study(conn, st), "the first worker lost it"
    assert db.renew_study(conn, again)


@pytest.mark.parametrize(
    "baseline, candidate, every_turn",
    [(None, None, False), ("high", "high", False), ("high", "max", True), (None, "high", True)],
)
def test_a_candidate_at_another_effort_than_the_baseline_reaches_every_turn(conn, baseline, candidate, every_turn):  # noqa: F811
    org(conn)
    study(conn, baseline_effort=baseline, candidate_effort=candidate)
    assert db.claim_study(conn, lease_s=300).every_turn is every_turn


def test_a_study_whose_attempts_all_stopped_is_failed(conn):  # noqa: F811
    org(conn)
    study(conn)
    conn.execute("update studies set attempts = 3, claimed_at = now() - interval '1 hour'")
    assert db.claim_study(conn, lease_s=300, max_attempts=3) is None
    assert conn.execute("select status, error is not null from studies").fetchone() == ("failed", True)


def ids(picked):
    return sorted(p.session_id for p in picked)


def test_sessions_are_picked_in_its_range_in_a_harness_replay_runs_and_never_twice(conn):  # noqa: F811
    org(conn)
    study(conn, since_days=30)
    session(conn, "o1", "s-in")
    session(conn, "o1", "s-codex", source="codex")
    session(conn, "o1", "s-old", days=60)
    session(conn, "o1", "s-hermes", source="hermes")
    session(conn, "o1", "s-replay", synthetic="mining")
    session(conn, "o1", "s-unbuilt", doc=False)
    st = db.claim_study(conn, lease_s=300)
    assert ids(db.pick_sessions(conn, st, 10)) == ["s-codex", "s-in"]
    # Picked and not yet labelled: handed back first, and nothing new.
    assert ids(db.pick_sessions(conn, st, 10)) == ["s-codex", "s-in"]
    kept(conn, st, "s-in")
    assert db.record_session(
        conn,
        st,
        "s-codex",
        kept=False,
        dropped="untouched",
        detail=None,
        turns=4,
        touched=0,
        version=VERSION,
        grade_version=GRADE,
    )
    assert db.pick_sessions(conn, st, 10) == []


def test_a_kept_session_queues_a_run_per_config_in_its_own_harness(conn):  # noqa: F811
    org(conn)
    study(conn)
    session(conn, "o1", "s-1", source="codex")
    session(conn, "o1", "s-2")
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    kept(conn, st, "s-1", turns=10, touched=3)
    assert db.record_session(
        conn,
        st,
        "s-2",
        kept=False,
        dropped="no_start",
        detail="no commit abc",
        turns=5,
        touched=2,
        version=VERSION,
        grade_version=GRADE,
    )
    assert conn.execute(
        "select session_id, config_id, harness, status from study_runs order by session_id, config_id"
    ).fetchall() == [("s-1", "std_1-b", "codex", "queued"), ("s-1", "std_1-c", "codex", "queued")]
    assert conn.execute(
        "select session_id, kept, dropped, dropped_detail, turns, touched, labelled_at is not null "
        "from study_sessions order by session_id"
    ).fetchall() == [("s-1", True, None, None, 10, 3, True), ("s-2", False, "no_start", "no commit abc", 5, 2, True)]
    assert db.kept_count(conn, st) == 1


def test_a_worker_that_lost_its_lease_writes_no_session(conn):  # noqa: F811
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    conn.execute("update studies set claimed_at = now() - interval '1 hour'")
    db.claim_study(conn, lease_s=300)
    assert not db.record_session(
        conn, st, "s-1", kept=True, dropped=None, detail=None, turns=1, touched=1, version=VERSION, grade_version=GRADE
    )
    assert conn.execute("select count(*) from study_runs").fetchone()[0] == 0


def test_picking_ends_running_short_or_failed_with_none(conn):  # noqa: F811
    org(conn)
    study(conn, id="std_1", wanted=3)
    study(conn, id="std_2", wanted=3)
    session(conn, "o1", "s-1")
    one = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, one, 10)
    kept(conn, one, "s-1")
    assert db.finish_picking(conn, one)
    assert conn.execute("select status, short_reason, claimed_at from studies where id = 'std_1'").fetchone() == (
        "running",
        "1 of 3: its range has no more sessions its rule touches",
        None,
    )
    none = db.claim_study(conn, lease_s=300)
    assert none.id == "std_2"
    assert db.finish_picking(conn, none)
    status, error = conn.execute("select status, error from studies where id = 'std_2'").fetchone()
    assert status == "failed" and "no session" in error


def test_a_claimed_study_carries_its_max_messages_limit(conn):  # noqa: F811
    org(conn)
    study(conn, id="std_1", max_messages=15)
    study(conn, id="std_2", max_messages=None)
    assert db.claim_study(conn, lease_s=300).max_messages == 15
    assert db.claim_study(conn, lease_s=300).max_messages is None


def test_picking_short_or_empty_after_skipping_long_sessions_notes_them(conn):  # noqa: F811
    org(conn)
    study(conn, id="std_1", wanted=3, max_messages=15)
    study(conn, id="std_2", wanted=2, max_messages=15)
    for s in ("s-1", "s-2", "s-3"):
        session(conn, "o1", s)
    one = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, one, 10)
    kept(conn, one, "s-1", turns=5)
    for s in ("s-2", "s-3"):
        assert db.record_session(
            conn,
            one,
            s,
            kept=False,
            dropped="too_long",
            detail=None,
            turns=25,
            touched=0,
            version=VERSION,
            grade_version=GRADE,
        )
    assert db.finish_picking(conn, one)
    status, short = conn.execute("select status, short_reason from studies where id = 'std_1'").fetchone()
    assert status == "running" and short is not None and "1 of 3" in short and "2 skipped for length" in short

    two = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, two, 10)
    for s in ("s-1", "s-2", "s-3"):
        assert db.record_session(
            conn,
            two,
            s,
            kept=False,
            dropped="too_long",
            detail=None,
            turns=20,
            touched=0,
            version=VERSION,
            grade_version=GRADE,
        )
    assert db.finish_picking(conn, two)
    status, error = conn.execute("select status, error from studies where id = 'std_2'").fetchone()
    assert status == "failed" and error is not None and "3 skipped for length" in error


def test_unpicking_hands_back_sessions_never_labelled(conn):  # noqa: F811
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    session(conn, "o1", "s-2")
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    kept(conn, st, "s-1")
    db.unpick(conn, st)
    assert conn.execute("select session_id from study_sessions").fetchall() == [("s-1",)]


# ---- prep ----


def test_a_kept_session_is_prepped_once_for_every_study_that_runs_it(conn):  # noqa: F811
    org(conn)
    study(conn, id="std_1")
    study(conn, id="std_2")
    session(conn, "o1", "s-1")
    for st in (db.claim_study(conn, lease_s=300), db.claim_study(conn, lease_s=300)):
        db.pick_sessions(conn, st, 10)
        kept(conn, st, "s-1")
    job = db.claim_prep(conn, VERSION)
    assert (job.org_id, job.session_id, job.version, job.attempts) == ("o1", "s-1", VERSION, 1)
    assert db.claim_prep(conn, VERSION) is None, "one prep, whichever study asked"
    assert db.finish_prep(conn, job, status="ok", snapshot_key="sk", sandbox={"input": "hi"}, host={}, error=None)
    assert db.claim_prep(conn, VERSION) is None
    # A newer prep version makes it again.
    assert db.claim_prep(conn, VERSION + 1).version == VERSION + 1


def picked_and_kept(c, sessions):
    """A study that picked `sessions` ({id: repo}) and finished picking."""
    st = db.claim_study(c, lease_s=300)
    db.pick_sessions(c, st, 10)
    for sid, repo in sessions.items():
        kept(c, st, sid, repo=repo)
    return st


def save_recipe(c, repo, **kw):
    from tuneloop_mining import recipe

    return recipe.save(
        c, "o1", repo, dockerfile="ARG BASE\nFROM ${BASE}\nRUN true\n", install="npm ci\n", read_at="a" * 40,
        written_by="agent", provider="docker", base_image="base:1", **kw,
    )  # fmt: skip


def test_a_prep_waits_for_its_studys_pick_and_its_repos_image(conn):  # noqa: F811
    """AL-289: the image is a study's first step. Its sessions are prepped on it once it is built."""
    from tuneloop_mining import recipe_job

    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    st = picked_and_kept(conn, {"s-1": "acme/app"})
    assert db.claim_prep(conn, VERSION) is None, "its study is still picking: it may yet ask for the repo"
    assert db.finish_picking(conn, st)
    recipe_job.request(conn, "o1", "study", ["acme/app"])
    assert db.claim_prep(conn, VERSION) is None, "the recipe agent is writing for its repo"
    conn.execute("update recipe_requests set status = 'done'")
    save_recipe(conn, "acme/app")
    assert db.claim_prep(conn, VERSION) is None, "its repo's image is being built"
    conn.execute("update sandbox_recipes set status = 'ready', image_ref = 'sha256:app-1'")
    assert db.claim_prep(conn, VERSION).session_id == "s-1"


def test_a_prep_isnt_held_by_another_repo_a_failed_image_or_work_no_one_will_finish(conn):  # noqa: F811
    from tuneloop_mining import recipe_job

    org(conn)
    study(conn, wanted=5)
    for s in ("s-1", "s-2", "s-3", "s-4"):
        session(conn, "o1", s)
    st = picked_and_kept(conn, {"s-1": "acme/app", "s-2": "acme/web", "s-3": "acme/cli", "s-4": None})
    assert db.finish_picking(conn, st)
    recipe_job.request(conn, "o1", "study", ["acme/other"])
    # acme/web's request: its attempts spent, its worker gone.
    recipe_job.request(conn, "o1", "study", ["acme/web"])
    conn.execute(
        "update recipe_requests set status = 'running', attempts = %s, claimed_at = now() - interval '1 day' "
        "where repos ? 'acme/web'",
        (recipe_job.ATTEMPTS,),
    )
    # acme/cli's version failed its last round: nothing more comes.
    save_recipe(conn, "acme/cli", round=2)
    conn.execute("update sandbox_recipes set status = 'failed', error = 'it failed' where repo = 'acme/cli'")
    claimed = {db.claim_prep(conn, VERSION).session_id for _ in range(4)}
    assert claimed == {"s-1", "s-2", "s-3", "s-4"}, "s-4 was kept with no repo, as before 066: it waits on nothing"


def test_no_prep_for_a_cancelled_study_or_a_dropped_session(conn):  # noqa: F811
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    session(conn, "o1", "s-2")
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    db.record_session(
        conn,
        st,
        "s-2",
        kept=False,
        dropped="untouched",
        detail=None,
        turns=1,
        touched=0,
        version=VERSION,
        grade_version=GRADE,
    )
    kept(conn, st, "s-1")
    conn.execute("update studies set status = 'cancelled'")
    assert db.claim_prep(conn, VERSION) is None


def preps(c):
    return c.execute(
        "select session_id, version, status, attempts from session_prep order by session_id, version"
    ).fetchall()


def test_a_kept_session_has_its_prep_queued_at_once_and_a_made_one_is_left_alone(conn):  # noqa: F811
    """The prep is `queued` from the moment a study keeps the session, at this version: the control plane, which
    doesn't know the version, then shows the session waiting for it, not the prep an earlier study had made."""
    org(conn)
    study(conn)
    for s in ("s-1", "s-2", "s-3"):
        session(conn, "o1", s)
    prep_done(conn, "o1", "s-1", version=VERSION - 1)  # an earlier study's, at an older version
    prep_done(conn, "o1", "s-2")  # made already, for another study
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    kept(conn, st, "s-1")
    kept(conn, st, "s-2")
    db.record_session(
        conn,
        st,
        "s-3",
        kept=False,
        dropped="untouched",
        detail=None,
        turns=1,
        touched=0,
        version=VERSION,
        grade_version=GRADE,
    )
    assert preps(conn) == [("s-1", VERSION - 1, "ok", 1), ("s-1", VERSION, "queued", 0), ("s-2", VERSION, "ok", 1)]

    job = db.claim_prep(conn, VERSION)
    assert (job.session_id, job.version, job.attempts) == ("s-1", VERSION, 1)
    assert preps(conn)[1] == ("s-1", VERSION, "running", 1)
    assert db.claim_prep(conn, VERSION) is None, "s-2's is made"


def test_a_claimed_prep_says_when_it_started_and_keeps_it_once_ended(conn):  # noqa: F811
    """Its study's page times the prep step from it (AL-295): `finished_at` alone would leave a prep's time unknown,
    since its row is written when the session is kept, long before a worker takes it up."""
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    kept(conn, st, "s-1")
    conn.execute("update session_prep set created_at = now() - interval '1 hour'")
    job = db.claim_prep(conn, VERSION)
    started = lambda: conn.execute("select started_at > now() - interval '1 minute' from session_prep").fetchone()[0]  # noqa: E731
    assert started() is True, "when its claim was taken, not when it was queued"
    db.finish_prep(conn, job, status="ok", snapshot_key="sk", sandbox={}, host={}, error=None)
    assert started() is True, "kept once it has ended"


def test_a_released_prep_is_claimed_again_without_spending_an_attempt(conn):  # noqa: F811
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    kept(conn, st, "s-1")
    job = db.claim_prep(conn, VERSION)
    db.release_prep(conn, job, "waiting for its session's snapshot")
    assert preps(conn) == [("s-1", VERSION, "queued", 0)], "still waiting for its prep"
    again = db.claim_prep(conn, VERSION)
    assert again.attempts == 1


def test_a_preps_progress_is_written_only_while_its_claim_is_this_workers(conn):  # noqa: F811
    """The step its study's page shows while it runs (AL-274): a worker whose claim lapsed, or whose prep has
    ended, writes no more of it, so a late write never stands over the prep another worker now holds."""
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    kept(conn, st, "s-1")
    job = db.claim_prep(conn, VERSION)
    shown = "select progress, progress_at is not null from session_prep where session_id = 's-1'"
    db.note_prep_progress(conn, job, {"step": "classify", "since": 100.0})
    assert conn.execute(shown).fetchone() == ({"step": "classify", "since": 100.0}, True)

    conn.execute("update session_prep set claimed_at = now() - interval '5 hours'")
    taken = db.claim_prep(conn, VERSION)
    db.note_prep_progress(conn, taken, {"step": "snapshot", "since": 200.0})
    db.note_prep_progress(conn, job, {"step": "reference", "since": 150.0})
    assert conn.execute(shown).fetchone()[0] == {"step": "snapshot", "since": 200.0}, "the lapsed claim's is dropped"

    assert db.finish_prep(conn, taken, status="ok", snapshot_key="sk", sandbox={}, host={}, error=None)
    db.note_prep_progress(conn, taken, {"step": "decisions", "since": 300.0})
    assert conn.execute(shown).fetchone()[0] == {"step": "snapshot", "since": 200.0}, "nor one after it ended"


# ---- titles ----


def mining_model(c, org_id="o1"):
    c.execute(
        "update org_sandbox set mining_model = 'm', mining_key_id = %s, mining_key = '{}' where org_id = %s",
        (f"k-{org_id}", org_id),
    )


def titled(c):
    return c.execute("select session_id, title, produced_by, model, attempts from session_titles").fetchall()


def test_a_kept_session_is_titled_once_whatever_its_study_came_to(conn):  # noqa: F811
    org(conn)
    mining_model(conn)
    study(conn, id="std_1")
    study(conn, id="std_2")
    for s in ("s-1", "s-2"):
        session(conn, "o1", s)
    for st in (db.claim_study(conn, lease_s=300), db.claim_study(conn, lease_s=300)):
        db.pick_sessions(conn, st, 10)
        kept(conn, st, "s-1")
    db.record_session(
        conn,
        st,
        "s-2",
        kept=False,
        dropped="untouched",
        detail=None,
        turns=1,
        touched=0,
        version=VERSION,
        grade_version=GRADE,
    )
    conn.execute("update studies set status = 'done'")  # an ended study's sessions are titled too

    job = db.claim_title(conn, lease_s=300)
    assert (job.org_id, job.session_id, job.attempts) == ("o1", "s-1", 1)
    assert db.claim_title(conn, lease_s=300) is None, "one claim, whichever studies kept it; none for a dropped one"
    assert db.finish_title(conn, job, "Fix the writer", "session titles v1", "m", 120, 8)
    assert titled(conn) == [("s-1", "Fix the writer", "session titles v1", "m", 1)]
    conn.execute("update session_titles set claimed_at = now() - interval '1 day'")
    assert db.claim_title(conn, lease_s=300) is None, "a titled session is never asked again"


def test_no_title_is_asked_for_without_a_mining_model(conn):  # noqa: F811
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    kept(conn, st, "s-1")
    assert db.claim_title(conn, lease_s=300) is None


def test_a_title_that_failed_is_tried_again_once_its_claim_lapses_up_to_its_attempts(conn):  # noqa: F811
    org(conn)
    mining_model(conn)
    study(conn)
    session(conn, "o1", "s-1")
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    kept(conn, st, "s-1")
    lapse = "update session_titles set claimed_at = now() - interval '1 hour'"

    first = db.claim_title(conn, lease_s=300, cap=2)
    assert db.claim_title(conn, lease_s=300, cap=2) is None, "not while its claim holds"
    conn.execute(lapse)
    second = db.claim_title(conn, lease_s=300, cap=2)
    assert second.attempts == 2
    assert not db.finish_title(conn, first, "Late", "session titles v1", "m", 1, 1), "the first worker lost it"
    conn.execute(lapse)
    assert db.claim_title(conn, lease_s=300, cap=2) is None, "out of attempts"
    assert titled(conn) == [("s-1", None, None, None, 2)]


# ---- runs ----


def ready(conn, wanted=2, **kw):
    """A study with session s-1 kept and its runs queued."""
    org(conn, cap=kw.pop("cap", 4))
    study(conn, wanted=wanted, **kw)
    session(conn, "o1", "s-1")
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    kept(conn, st, "s-1")
    return st


def test_a_run_waits_for_its_sessions_prep_then_names_its_configs_model(conn):  # noqa: F811
    ready(conn)
    assert db.claim_run(conn, VERSION, GRADE) is None, "no prep yet"
    prep_done(conn, "o1", "s-1", version=VERSION - 1)
    assert db.claim_run(conn, VERSION, GRADE) is None, "a prep of another version is not its"
    prep_done(conn, "o1", "s-1")
    runs = [db.claim_run(conn, VERSION, GRADE), db.claim_run(conn, VERSION, GRADE)]
    assert {r.model for r in runs} == {"tuneloop-auto-base1", "tuneloop-auto-cand1"}
    run = runs[0]
    assert (run.org_id, run.study_id, run.session_id, run.harness, run.attempts) == (
        "o1",
        "std_1",
        "s-1",
        "claude-code",
        1,
    )
    assert run.settings == SETTINGS
    assert run.effort is None, "the harness's own"
    assert db.claim_run(conn, VERSION, GRADE) is None


def test_a_one_model_baseline_runs_on_its_model(conn):  # noqa: F811
    ready(conn, baseline_model="bedrock/claude-opus-5-5")
    prep_done(conn, "o1", "s-1")
    models = {db.claim_run(conn, VERSION, GRADE).model, db.claim_run(conn, VERSION, GRADE).model}
    assert models == {"bedrock/claude-opus-5-5", "tuneloop-auto-cand1"}


def test_a_run_takes_its_configs_effort(conn):  # noqa: F811
    ready(conn, baseline_model="bedrock/claude-opus-5-5", baseline_effort="medium", candidate_effort="max")
    prep_done(conn, "o1", "s-1")
    runs = [db.claim_run(conn, VERSION, GRADE), db.claim_run(conn, VERSION, GRADE)]
    assert {(r.model, r.effort) for r in runs} == {
        ("bedrock/claude-opus-5-5", "medium"),
        ("tuneloop-auto-cand1", "max"),
    }


def test_a_study_runs_no_more_at_once_than_its_parallel_setting_or_the_sandbox_cap(conn):  # noqa: F811
    ready(conn, settings={**SETTINGS, "parallel": 1})
    prep_done(conn, "o1", "s-1")
    assert db.claim_run(conn, VERSION, GRADE) is not None
    assert db.claim_run(conn, VERSION, GRADE) is None, "parallel 1"

    conn.execute("update studies set settings = jsonb_set(settings, '{parallel}', '4')")
    conn.execute("update org_sandbox set max_sandboxes = 1")
    assert db.claim_run(conn, VERSION, GRADE) is None, "the organization's cap counts study runs"
    conn.execute("update org_sandbox set max_sandboxes = 2")
    assert db.claim_run(conn, VERSION, GRADE) is not None


def test_a_prep_and_a_harness_image_being_made_count_against_the_sandbox_cap_too(conn):  # noqa: F811
    ready(conn, cap=2)
    prep_done(conn, "o1", "s-1")
    conn.execute(
        "insert into session_prep (org_id, session_id, version, status, claimed_at, attempts) "
        "values ('o1', 's-2', %s, 'running', now(), 1)",
        (VERSION,),
    )
    conn.execute(
        "insert into harness_images (org_id, provider, bundle, status, claimed_at, attempts) "
        "values ('o1', 'docker', 'b', 'running', now(), 1)"
    )
    assert db.claim_run(conn, VERSION, GRADE) is None, "a prep and an image being built fill a cap of two"
    conn.execute("update harness_images set status = 'ok'")
    assert db.claim_run(conn, VERSION, GRADE) is not None


def test_a_running_run_sees_its_study_cancelled_and_a_lapsed_one_is_lost(conn):  # noqa: F811
    ready(conn)
    prep_done(conn, "o1", "s-1")
    run = db.claim_run(conn, VERSION, GRADE)
    assert db.renew_run(conn, run) == "mine"
    conn.execute("update studies set status = 'cancelled'")
    assert db.renew_run(conn, run) == "cancelled"
    assert db.claim_run(conn, VERSION, GRADE) is None, "nothing more runs for a cancelled study"
    conn.execute("update studies set status = 'running'")
    conn.execute("update study_runs set claimed_at = now() - interval '5 hours' where id = %s", (run.id,))
    taken = db.claim_run(conn, VERSION, GRADE)
    assert taken.id == run.id and taken.attempts == 2
    assert db.renew_run(conn, run) == "lost"
    assert not db.finish_run(conn, run, status="ok", seconds=1.0)


def test_a_runs_progress_is_written_only_while_its_claim_is_this_workers(conn):  # noqa: F811
    """What its pages show while it runs (AL-268): a worker whose claim lapsed, or whose run has ended, writes no
    more of it, so a late write never stands over the run another worker now holds, or over how it ended."""
    ready(conn)
    prep_done(conn, "o1", "s-1")
    run = db.claim_run(conn, VERSION, GRADE)
    shown = "select progress, progress_at is not null from study_runs where id = %s"
    db.note_progress(conn, run, {"phase": "agent", "agent_run": 1})
    assert conn.execute(shown, (run.id,)).fetchone() == ({"phase": "agent", "agent_run": 1}, True)

    conn.execute("update study_runs set claimed_at = now() - interval '5 hours' where id = %s", (run.id,))
    taken = db.claim_run(conn, VERSION, GRADE)
    db.note_progress(conn, taken, {"phase": "setup"})
    db.note_progress(conn, run, {"phase": "grader"})
    assert conn.execute(shown, (run.id,)).fetchone()[0] == {"phase": "setup"}, "the lapsed claim's write is dropped"

    assert db.finish_run(conn, taken, status="ok", seconds=1.0)
    db.note_progress(conn, taken, {"phase": "grader"})
    assert conn.execute(shown, (run.id,)).fetchone()[0] == {"phase": "setup"}, "nor one after it ended"


def test_a_runs_latest_calls_are_kept_apart_from_its_progress_until_it_ends(conn):  # noqa: F811
    """Its live call list (AL-297) in a column of its own, so the study's page, which reads every run's progress,
    never reads them; cleared when the run ends, when its transcript takes their place."""
    ready(conn)
    prep_done(conn, "o1", "s-1")
    run = db.claim_run(conn, VERSION, GRADE)
    shown = "select progress, recent_calls from study_runs where id = %s"
    listed = [{"at": 10.0, "ended": 12.5, "message": 1, "status": 200}]
    db.note_progress(conn, run, {"phase": "agent", "model_calls": 1, "recent_calls": listed})
    assert conn.execute(shown, (run.id,)).fetchone() == ({"phase": "agent", "model_calls": 1}, listed)
    assert db.finish_run(conn, run, status="ok", seconds=1.0)
    assert conn.execute(shown, (run.id,)).fetchone() == ({"phase": "agent", "model_calls": 1}, None)


def test_a_finished_run_keeps_what_came_of_it(conn):  # noqa: F811
    ready(conn)
    prep_done(conn, "o1", "s-1")
    run = db.claim_run(conn, VERSION, GRADE)
    assert db.finish_run(
        conn,
        run,
        status="ok",
        seconds=12.5,
        stopped_reason="the simulated user ended",
        detail={"runs": []},
        blobs={"patch": "abc"},
        costs={"agent": 1.25, "replay": 0.5},
    )
    row = conn.execute(
        "select status, seconds, stopped_reason, agent_cost_usd, replay_cost_usd, blobs, claimed_at "
        "from study_runs where id = %s",
        (run.id,),
    ).fetchone()
    assert row == (
        "ok",
        12.5,
        "the simulated user ended",
        pytest.approx(1.25),
        pytest.approx(0.5),
        {"patch": "abc"},
        None,
    )


def test_a_released_run_is_claimed_again_without_spending_an_attempt(conn):  # noqa: F811
    ready(conn)
    prep_done(conn, "o1", "s-1")
    run = db.claim_run(conn, VERSION, GRADE)
    db.release_run(conn, run, "its harness layer is being made")
    assert db.claim_run(conn, VERSION, GRADE).attempts == 1


def test_closing_fails_the_runs_of_a_prep_that_failed_for_good_and_ends_a_study_with_none_left(conn):  # noqa: F811
    st = ready(conn, wanted=1)
    db.finish_picking(conn, st)
    prep_done(conn, "o1", "s-1", status="failed", error="no commit abc in acme/app")
    conn.execute("update session_prep set attempts = 3")
    closed = db.close_studies(conn, VERSION, prep_attempts=3)
    assert statuses(conn) == {"std_1-b": "error", "std_1-c": "error"}
    assert conn.execute("select distinct error from study_runs").fetchall() == [
        ("its session could not be prepped: no commit abc in acme/app",)
    ]
    assert closed == [("o1", "std_1", "judging")]
    assert conn.execute("select status, finished_at from studies").fetchone() == ("judging", None)


def test_closing_fails_a_prep_whose_last_attempt_stopped_without_finishing(conn):  # noqa: F811
    """A worker that died mid-prep on its last attempt left it `running`, out of attempts: no claim takes it
    again, so it is failed here, and its runs with it, or the study would wait on it forever."""
    st = ready(conn, wanted=1)
    db.finish_picking(conn, st)
    for _ in range(db.PREP_ATTEMPTS):  # each attempt stops without a word
        assert db.claim_prep(conn, VERSION) is not None
        conn.execute("update session_prep set claimed_at = now() - interval '5 hours'")
    assert db.claim_prep(conn, VERSION) is None, "out of attempts"
    closed = db.close_studies(conn, VERSION)
    assert conn.execute("select status, error from session_prep").fetchone() == (
        "failed",
        "the last of its 3 attempts stopped without finishing",
    )
    assert statuses(conn) == {"std_1-b": "error", "std_1-c": "error"}
    assert closed == [("o1", "std_1", "judging")]


def test_a_prep_still_within_its_lease_is_left_alone(conn):  # noqa: F811
    st = ready(conn, wanted=1)
    db.finish_picking(conn, st)
    for _ in range(db.PREP_ATTEMPTS):
        db.claim_prep(conn, VERSION)
        conn.execute("update session_prep set claimed_at = now() - interval '5 hours'")
    conn.execute("update session_prep set claimed_at = now()")  # the last attempt is live
    assert db.close_studies(conn, VERSION) == []
    assert conn.execute("select status from session_prep").fetchone() == ("running",)


def test_closing_queues_a_new_versions_preps_for_live_studies_and_drops_those_none_waits_for(conn):  # noqa: F811
    """A prep version deployed while a study is live is queued for its sessions, as a keep queues one; a queued
    prep no live study waits for is dropped, since no claim takes it, and it would hide the prep an ended study's
    runs read."""
    org(conn)
    study(conn, id="std_1")
    study(conn, id="std_2")
    for s in ("s-1", "s-2"):
        session(conn, "o1", s)
    for st, s in ((db.claim_study(conn, lease_s=300), "s-1"), (db.claim_study(conn, lease_s=300), "s-2")):
        db.pick_sessions(conn, st, 10)
        kept(conn, st, s)
    conn.execute("update studies set status = 'cancelled' where id = 'std_2'")
    db.close_studies(conn, VERSION + 1)
    assert preps(conn) == [("s-1", VERSION, "queued", 0), ("s-1", VERSION + 1, "queued", 0)]


# ---- adding to a study (AL-286) ----


def reopened(c, study_id="std_1"):
    """What adding sessions or configs does to a study (`studies.ts`): back to picking, claimed afresh."""
    c.execute(
        "update studies set status = 'selecting', claimed_at = null, attempts = 0, finished_at = null where id = %s",
        (study_id,),
    )


def added(c, model="haiku", study_id="std_1", position=2):
    """A config of one model added to a study since it kept its sessions."""
    c.execute(
        "insert into study_configs (org_id, study_id, id, role, model, identity, label, position) "
        "values ('o1', %s, %s, 'candidate', %s, %s, %s, %s)",
        (study_id, f"{study_id}-{model}", model, f"model:{model}", model, position),
    )


def test_a_config_added_since_its_sessions_were_kept_has_a_run_of_each_queued_once(conn):  # noqa: F811
    org(conn)
    for s in ("s-1", "s-2"):
        session(conn, "o1", s)
    st = keeping(conn, "std_1", ["s-1", "s-2"])
    added(conn)
    reopened(conn)
    st = db.claim_study(conn, lease_s=300)
    assert db.queue_missing(conn, st, VERSION, GRADE)
    assert db.queue_missing(conn, st, VERSION, GRADE)
    rows = conn.execute("select session_id, config_id, status from study_runs order by 1, 2").fetchall()
    assert rows == [
        (s, k, "queued") for s in ("s-1", "s-2") for k in ("std_1-b", "std_1-c", "std_1-haiku")
    ]  # fmt: skip


def test_queueing_missing_runs_writes_nothing_once_the_lease_lapsed(conn):  # noqa: F811
    org(conn)
    session(conn, "o1", "s-1")
    keeping(conn, "std_1", ["s-1"])
    added(conn)
    reopened(conn)
    st = db.claim_study(conn, lease_s=300)
    conn.execute("update studies set claimed_at = now() - interval '1 hour' where id = 'std_1'")
    assert not db.queue_missing(conn, st, VERSION, GRADE)
    assert len(statuses(conn)) == 2


def test_a_config_added_since_reuses_an_earlier_studys_run_made_the_same_way(conn):  # noqa: F811
    made = first_study(conn)  # std_1's runs of s-1, its candidate routing as `sonnet` does
    keeping(conn, "std_2", ["s-1"], baseline_model="opus", candidate="other")
    added(conn, model="sonnet-routing", study_id="std_2")
    conn.execute("update study_configs set identity = 'routing:sonnet' where id = 'std_2-sonnet-routing'")
    reopened(conn, "std_2")
    st = db.claim_study(conn, lease_s=300)
    assert db.queue_missing(conn, st, VERSION, GRADE)
    assert reads(conn, "std_2")[("s-1", "std_2-sonnet-routing")] == ("reused", made["std_1-c"])


def test_closing_preps_a_reopened_studys_sessions_again_only_where_there_is_more_to_run_or_judge(conn):  # noqa: F811
    """A newer prep version for a study's kept session is wanted for runs still to make, and for judging pairs
    not judged yet; a session whose runs all ended and were judged needs none, so adding sessions to a study made
    on an older version doesn't prep its old ones again."""
    org(conn)
    for s in ("s-1", "s-2", "s-3"):
        session(conn, "o1", s)
        prep_done(conn, "o1", s)
    keeping(conn, "std_1", ["s-1", "s-2", "s-3"])
    conn.execute(
        "update study_runs set status = 'ok', score = 0.5, finished_at = now() where session_id in ('s-1', 's-3')"
    )
    a, b = (r[0] for r in conn.execute("select id from study_runs where session_id = 's-1' order by id"))
    conn.execute(
        "insert into study_comparisons (org_id, id, study_id, session_id, run_a, run_b, side_a, side_b, judge_model, "
        "judge_version, status) values ('o1', 'scmp_1', 'std_1', 's-1', %s, %s, 'std_1-b', 'std_1-c', 'j', 'v', 'ok')",
        (a, b),
    )
    db.close_studies(conn, VERSION + 1)
    newer = [r for r in preps(conn) if r[1] == VERSION + 1]
    # s-1: ended and judged; s-2: runs to make; s-3: ended, not judged yet.
    assert [r[0] for r in newer] == ["s-2", "s-3"]


def test_the_versions_runs_are_made_at_are_written_for_the_control_plane(conn):  # noqa: F811
    db.note_versions(conn, 7, 3)
    db.note_versions(conn, 8, 3)
    rows = conn.execute("select name, version from mining_versions order by name").fetchall()
    assert rows == [("study_grade", 3), ("study_prep", 8)]


def test_the_default_rubrics_are_written_for_the_control_plane_and_given_to_studies_without_their_own(conn):  # noqa: F811
    org(conn)
    study(conn, id="std_1")  # made before a study kept its own
    study(conn, id="std_2", settings={**SETTINGS, "rubrics": {"grading": {"rules": "mine"}, "judging": {"rules": "j"}}})
    db.note_defaults(conn, {"grading": {"rules": "g1"}, "judging": {"rules": "j1"}})
    db.note_defaults(conn, {"grading": {"rules": "g2"}, "judging": {"rules": "j2"}})
    (value,) = conn.execute("select value from mining_defaults where name = 'study_rubrics'").fetchone()
    assert value == {"grading": {"rules": "g2"}, "judging": {"rules": "j2"}}, "the latest start's"
    got = dict(conn.execute("select id, settings from studies").fetchall())
    assert got["std_1"] == {**SETTINGS, "rubrics": {"grading": {"rules": "g1"}, "judging": {"rules": "j1"}}}, (
        "given the defaults once, as they were then, and fixed from then on"
    )
    assert got["std_2"]["rubrics"]["grading"] == {"rules": "mine"}, "its own kept"


# ---- reusing runs (AL-245) ----


def run_all(c, score=0.7):
    """Claim every run there is to claim and finish it `ok` with this grade: their ids, by (study, config)."""
    made = {}
    while (run := db.claim_run(c, VERSION, GRADE)) is not None:
        db.finish_run(c, run, status="ok", seconds=60.0, costs={"agent": 2.0}, score=score, verdict="partial")
        made[(run.study_id, run.config_id)] = run.id
    return made


def keeping(c, id, sessions, **kw):
    """A study made now that keeps these sessions, its picking done."""
    study(c, id=id, **kw)
    st = db.claim_study(c, lease_s=300)
    assert st.id == id
    db.pick_sessions(c, st, 10)
    for s in sessions:
        kept(c, st, s)
    db.finish_picking(c, st)
    return st


def reads(c, study_id):
    """What a study holds per (session, config): its run's status, and the run it reuses."""
    rows = c.execute(
        "select session_id, config_id, status, reuses from study_runs where study_id = %s", (study_id,)
    ).fetchall()
    return {(s, k): (status, reuses) for s, k, status, reuses in rows}


def first_study(c, score=0.7):
    """std_1, all-Opus against a Sonnet rule, its runs of s-1 made: their ids by config."""
    org(c)
    session(c, "o1", "s-1")
    keeping(c, "std_1", ["s-1"], baseline_model="opus", candidate="sonnet")
    prep_done(c, "o1", "s-1")
    made = run_all(c, score=score)
    return {config: id for (_, config), id in made.items()}


def test_a_kept_session_reuses_an_earlier_studys_run_made_the_same_way_and_queues_the_rest(conn):  # noqa: F811
    """A second study with the same baseline re-ran it on every session the two shared. A keep now queues a run
    only for a config no study has run the session under the same way; for the rest, it reads the latest such run."""
    first = first_study(conn)
    assert conn.execute("select distinct prep_version, grade_version from study_runs").fetchall() == [
        (VERSION, GRADE)
    ], "made under the versions it was claimed at"
    session(conn, "o1", "s-2")
    keeping(conn, "std_2", ["s-1", "s-2"], baseline_model="opus")
    assert reads(conn, "std_2") == {
        ("s-1", "std_2-b"): ("reused", first["std_1-b"]),
        ("s-1", "std_2-c"): ("queued", None),  # a rule of its own
        ("s-2", "std_2-b"): ("queued", None),  # a session no study ran
        ("s-2", "std_2-c"): ("queued", None),
    }


def test_a_forced_study_runs_every_config_again(conn):  # noqa: F811
    first_study(conn)
    keeping(conn, "std_2", ["s-1"], baseline_model="opus", candidate="sonnet", force=True)
    assert reads(conn, "std_2") == {("s-1", "std_2-b"): ("queued", None), ("s-1", "std_2-c"): ("queued", None)}


NOT_THE_SAME_WAY = {
    "another model": ({"baseline_model": "sonnet"}, None),
    "another simulated user": ({"settings": {**SETTINGS, "simulator": "s2"}}, None),
    "another environment agent": ({"settings": {**SETTINGS, "environment": "e2"}}, None),
    "another grader": ({"settings": {**SETTINGS, "grader": "g2"}}, None),
    "another grading rubric": ({"settings": {**SETTINGS, "rubrics": {"grading": {"rules": "strict"}}}}, None),
    "an older prep": ({}, "update study_runs set prep_version = prep_version - 1"),
    "another grade version": ({}, "update study_runs set grade_version = grade_version + 1"),
    "a run claimed before 056": ({}, "update study_runs set prep_version = null, grade_version = null"),
    "a config made before 056": ({}, "update study_configs set identity = null where study_id = 'std_1'"),
    "a run that failed": ({}, "update study_runs set status = 'error'"),
    "a run no grader answered for": ({}, "update study_runs set score = null"),
}


@pytest.mark.parametrize("why", sorted(NOT_THE_SAME_WAY))
def test_a_run_made_another_way_is_not_reused(conn, why):  # noqa: F811
    second, change = NOT_THE_SAME_WAY[why]
    first_study(conn)
    if change:
        conn.execute(change)
    keeping(conn, "std_2", ["s-1"], **{"baseline_model": "opus", "candidate": "sonnet", **second})
    assert reads(conn, "std_2")[("s-1", "std_2-b")] == ("queued", None)


def test_a_run_graded_by_the_same_rubric_is_reused_whatever_the_studys_judging(conn):  # noqa: F811
    """A study's judge re-judges the runs it reuses (`judge.version`), so its judging never stops a reuse."""
    org(conn)
    session(conn, "o1", "s-1")
    own = lambda judging: {**SETTINGS, "rubrics": {"grading": {"rules": "strict"}, "judging": {"rules": judging}}}  # noqa: E731
    keeping(conn, "std_1", ["s-1"], baseline_model="opus", candidate="sonnet", settings=own("lenient"))
    prep_done(conn, "o1", "s-1")
    first = run_all(conn)
    keeping(conn, "std_2", ["s-1"], baseline_model="opus", candidate="sonnet", settings=own("harsh"))
    assert reads(conn, "std_2")[("s-1", "std_2-b")] == ("reused", first[("std_1", "std_1-b")])


def test_the_latest_run_made_the_same_way_is_read_and_a_later_one_moves_no_earlier_study(conn):  # noqa: F811
    first = first_study(conn)
    conn.execute("update study_runs set finished_at = now() - interval '1 day'")
    keeping(conn, "std_2", ["s-1"], baseline_model="opus", candidate="sonnet", force=True)
    again = run_all(conn)
    keeping(conn, "std_3", ["s-1"], baseline_model="opus", candidate="sonnet")
    assert reads(conn, "std_3") == {
        ("s-1", "std_3-b"): ("reused", again[("std_2", "std_2-b")]),
        ("s-1", "std_3-c"): ("reused", again[("std_2", "std_2-c")]),
    }
    assert {r["id"] for r in db.graded_runs(conn, "o1", "std_1")} == set(first.values()), "std_1 reads its own"


def test_a_study_whose_every_run_is_reused_claims_none_and_is_judged_once_picked(conn):  # noqa: F811
    first_study(conn)
    assert db.close_studies(conn, VERSION) == [("o1", "std_1", "judging")]
    keeping(conn, "std_2", ["s-1"], baseline_model="opus", candidate="sonnet")
    assert db.claim_run(conn, VERSION, GRADE) is None, "a reused run is never claimed"
    assert db.close_studies(conn, VERSION) == [("o1", "std_2", "judging")]


def test_a_study_judges_and_rates_the_runs_it_reuses_as_its_own_configs(conn):  # noqa: F811
    """A reused run is a side of the study that reads it, under that study's config. A pair another study judged,
    or is judging, is not judged again: its judgment counts for both, so the second waits for it."""
    first = first_study(conn, score=0.8)
    db.close_studies(conn, VERSION)
    queue_all(conn, db.judging_study(conn, "o1", "std_1"))
    keeping(conn, "std_2", ["s-1"], baseline_model="opus", candidate="sonnet")  # both reused
    keeping(conn, "std_3", ["s-1"], baseline_model="opus", candidate="deepseek")  # the baseline reused
    own = run_all(conn, score=0.4)[("std_3", "std_3-c")]
    assert db.close_studies(conn, VERSION) == [("o1", "std_2", "judging"), ("o1", "std_3", "judging")]

    assert {(r["id"], r["model"], r["score"]) for r in db.graded_runs(conn, "o1", "std_2")} == {
        (first["std_1-b"], "std_2-b", 0.8),
        (first["std_1-c"], "std_2-c", 0.8),
    }
    assert {(r["id"], r["model"]) for r in db.graded_runs(conn, "o1", "std_3")} == {
        (first["std_1-b"], "std_3-b"),
        (own, "std_3-c"),
    }
    pair = frozenset(first.values())
    assert db.judged(conn, "o1", "std_2") == {(pair, "v1")}, "std_1's, on its way"
    assert db.judged(conn, "o1", "std_3") == set(), "its candidate is new: judged against the reused baseline"
    assert [j.id for j in db.finish_judging(conn)] == ["std_3"], "std_2 waits for std_1's comparison"

    cmp = db.claim_comparison(conn)
    assert cmp.study_id == "std_1"
    db.finish_comparison(conn, cmp, status="ok", preference="A_slightly")
    assert sorted(j.id for j in db.finish_judging(conn)) == ["std_1", "std_2"]
    as_std_2 = {first["std_1-b"]: "std_2-b", first["std_1-c"]: "std_2-c"}
    assert [(j["A"]["model"], j["B"]["model"], j["answer"]) for j in db.judgments(conn, "o1", "std_2")] == [
        (as_std_2[cmp.run_a], as_std_2[cmp.run_b], {"overall": {"preference": "A_slightly"}})
    ]
    assert db.judgments(conn, "o1", "std_3") == [], "std_1's pair is not one of std_3's"


def test_a_comparison_of_a_study_no_longer_judging_is_not_waited_for(conn):  # noqa: F811
    """std_1 was cancelled while its comparison ran, and that worker died: no claim takes the comparison again
    (its study isn't judging), so a study reading the same two runs would wait on it forever."""
    first_study(conn)
    db.close_studies(conn, VERSION)
    queue_all(conn, db.judging_study(conn, "o1", "std_1"))
    assert db.claim_comparison(conn) is not None
    conn.execute("update studies set status = 'cancelled' where id = 'std_1'")
    keeping(conn, "std_2", ["s-1"], baseline_model="opus", candidate="sonnet")
    db.close_studies(conn, VERSION)
    assert db.judged(conn, "o1", "std_2") == set(), "not on its way: std_2 may queue the pair itself"
    assert [j.id for j in db.finish_judging(conn)] == ["std_2"]


# ---- claims take turns ----


def other_connection(conn):  # noqa: F811
    """A second worker's connection, on this test's schema."""
    schema = conn.execute("select current_schema()").fetchone()[0]
    return psycopg.connect(URL, autocommit=True, options=f"-c search_path={schema}")


def test_two_claims_at_once_cannot_both_pass_a_studys_parallel_setting(conn):  # noqa: F811
    """Each claim counts what is running and takes a row it locks. Two at once each counted none running, and
    each took a row: both ran. They take turns now, so the second sees the first's."""
    ready(conn, settings={**SETTINGS, "parallel": 1})
    prep_done(conn, "o1", "s-1")
    got = {}
    with other_connection(conn) as other:
        with conn.transaction():  # the first claim, not yet committed
            got["first"] = db.claim_run(conn, VERSION, GRADE)
            second = threading.Thread(target=lambda: got.__setitem__("second", db.claim_run(other, VERSION, GRADE)))
            second.start()
            second.join(1.0)
            assert second.is_alive(), "the second claim waits for the first"
        second.join(10)
    assert got["first"] is not None and got["second"] is None


def test_at_a_cap_of_one_claims_at_once_start_one_sandbox_whatever_the_workers_threads(conn):  # noqa: F811
    """AL-299: compose runs each worker with several threads, and the cap alone holds a Docker organization to
    one sandbox. While one claim is uncommitted, a run and a prep claimed at once wait for it, then find the cap
    full, though the study's parallel setting and the queue have room for both."""
    org(conn, cap=1)
    study(conn, wanted=2, settings={**SETTINGS, "parallel": 4})
    session(conn, "o1", "s-1")
    session(conn, "o1", "s-2")
    st = db.claim_study(conn, lease_s=300)
    db.pick_sessions(conn, st, 10)
    kept(conn, st, "s-1")
    kept(conn, st, "s-2")  # its prep queued
    prep_done(conn, "o1", "s-1")  # its two runs ready
    got = {}
    claims = {"run": lambda c: db.claim_run(c, VERSION, GRADE), "prep": lambda c: db.claim_prep(c, VERSION)}
    with other_connection(conn) as a, other_connection(conn) as b:
        with conn.transaction():  # the first claim, not yet committed
            got["first"] = db.claim_run(conn, VERSION, GRADE)
            threads = [
                threading.Thread(target=lambda k=k, c=c: got.__setitem__(k, claims[k](c)))
                for k, c in (("run", a), ("prep", b))
            ]
            for t in threads:
                t.start()
            for t in threads:
                t.join(1.0)
            assert all(t.is_alive() for t in threads), "the other claims wait for the first"
        for t in threads:
            t.join(10)
    assert got["first"] is not None
    assert (got["run"], got["prep"]) == (None, None), "the first filled the cap"


CLAIMS_UNDER_THE_CAP = {
    "study comparison": lambda c: db.claim_comparison(c),
    "session prep": lambda c: db.claim_prep(c, VERSION),
    "session run": lambda c: db.claim_run(c, VERSION, GRADE),
}


@pytest.mark.parametrize("kind", sorted(CLAIMS_UNDER_THE_CAP))
def test_every_claim_held_to_the_sandbox_cap_takes_the_one_claims_lock(conn, kind):  # noqa: F811
    """They share one cap, so they take turns with each other, not only among their own kind."""
    done = threading.Event()
    with other_connection(conn) as other:
        with mining_db.claiming(conn):
            t = threading.Thread(target=lambda: (CLAIMS_UNDER_THE_CAP[kind](other), done.set()))
            t.start()
            assert not done.wait(0.5), f"a {kind} claim waits while another claim holds the lock"
        assert done.wait(10)
        t.join()


def test_a_study_still_picking_or_running_is_not_closed(conn):  # noqa: F811
    st = ready(conn, wanted=1)
    prep_done(conn, "o1", "s-1")
    run = db.claim_run(conn, VERSION, GRADE)
    db.finish_run(conn, run, status="ok", seconds=1.0)
    assert db.close_studies(conn, VERSION, prep_attempts=3) == [], "still picking"
    db.finish_picking(conn, st)
    assert db.close_studies(conn, VERSION, prep_attempts=3) == [], "a run is still queued"
    other = db.claim_run(conn, VERSION, GRADE)
    db.finish_run(conn, other, status="error", seconds=1.0, error="boom")
    assert db.close_studies(conn, VERSION, prep_attempts=3) == [("o1", "std_1", "judging")], "judged, then rated"
    assert db.close_studies(conn, VERSION, prep_attempts=3) == [], "once"


# ---- judging ----


def judged_ready(conn, configs=2, scores=(0.8, 0.5)):  # noqa: F811
    """A study done running: session s-1 kept, a graded run per config, its comparisons not yet queued."""
    st = ready(conn, wanted=1)
    for n in range(2, configs):
        draft(conn, "o1", f"cand{n}")
        conn.execute(
            "insert into study_configs (org_id, study_id, id, role, draft_id, label, position) "
            "values ('o1', 'std_1', %s, 'candidate', %s, 'more', %s)",
            (f"std_1-c{n}", f"cand{n}", n),
        )
        conn.execute(
            "insert into study_runs (org_id, id, study_id, session_id, config_id, harness) "
            "values ('o1', %s, 'std_1', 's-1', %s, 'claude-code')",
            (f"srun_c{n}", f"std_1-c{n}"),
        )
    db.finish_picking(conn, st)
    prep_done(conn, "o1", "s-1")
    for score in [*scores, *[0.6] * (configs - len(scores))]:
        run = db.claim_run(conn, VERSION, GRADE)
        db.finish_run(conn, run, status="ok", seconds=60.0, costs={"agent": 2.0}, score=score, verdict="partial")
    assert db.close_studies(conn, VERSION) == [("o1", "std_1", "judging")]
    return db.judging_study(conn, "o1", "std_1")


def queue_all(conn, st):  # noqa: F811
    runs = db.graded_runs(conn, st.org_id, st.id)
    for i, x in enumerate(runs):
        for y in runs[i + 1 :]:
            db.queue_comparison(
                conn, st, session_id="s-1", run_a=x["id"], run_b=y["id"], side_a=x["model"], side_b=y["model"],
                judge_model="j", judge_version="v1", rubric="session",
            )  # fmt: skip
    return runs


def test_a_judging_study_names_its_baseline_and_its_graded_runs_by_config(conn):  # noqa: F811
    st = judged_ready(conn)
    assert (st.org_id, st.id, st.baseline) == ("o1", "std_1", "std_1-b")
    runs = db.graded_runs(conn, "o1", "std_1")
    assert {(r["task"], r["task_type"], r["model"]) for r in runs} == {
        ("s-1", "session", "std_1-b"),
        ("s-1", "session", "std_1-c"),
    }, "a side is its config; a session is the task it is matched on"
    assert sorted(r["score"] for r in runs) == [0.5, 0.8]
    assert {(r["cost"], r["seconds"]) for r in runs} == {(2.0, 60.0)}


def test_comparisons_are_claimed_while_the_study_judges_and_kept_once_judged(conn):  # noqa: F811
    st = judged_ready(conn)
    queue_all(conn, st)
    cmp = db.claim_comparison(conn)
    assert (cmp.study_id, cmp.session_id, cmp.judge_model, cmp.attempts) == ("std_1", "s-1", "j", 1)
    assert db.claim_comparison(conn) is None, "one pair"
    assert db.finish_comparison(
        conn, cmp, status="ok", preference="A_slightly", criteria={"outcome": {"preference": "A"}}, analysis="A.",
        cost=0.4, turns=9, rubric="session", blobs={"judge": "j1"}, detail={"patch_notes": {}},
    )  # fmt: skip
    assert db.judgments(conn, "o1", "std_1") == [
        {
            "ok": True,
            "task": "s-1",
            "task_type": "session",
            "complexity": "",
            "A": {"model": cmp.side_a},
            "B": {"model": cmp.side_b},
            "answer": {"overall": {"preference": "A_slightly"}},
            "judge_version": "v1",
            "judge": "j",
            "rubric": "session",
        }
    ]
    assert db.judged(conn, "o1", "std_1") == {(frozenset((cmp.run_a, cmp.run_b)), "v1")}


def test_a_claimed_comparison_says_when_it_started_and_keeps_its_first_claims_time(conn):  # noqa: F811
    """Its study's page times the pairwise judging step from it (AL-296): `claimed_at` is renewed while the judge
    runs and cleared at its end, so it says nothing of when judging began."""
    st = judged_ready(conn)
    queue_all(conn, st)
    started = lambda: conn.execute("select started_at from study_comparisons").fetchone()[0]  # noqa: E731
    assert started() is None, "queued, not begun"
    cmp = db.claim_comparison(conn)
    first = started()
    assert first is not None, "when its claim was taken"
    db.release_comparison(conn, cmp, "its harness layer is being made")
    cmp = db.claim_comparison(conn)
    db.finish_comparison(conn, cmp, status="ok", preference="tie")
    assert started() == first, "its first claim's, kept once it has ended"


def test_a_failed_comparison_is_queued_again_and_a_released_one_spends_no_attempt(conn):  # noqa: F811
    st = judged_ready(conn)
    queue_all(conn, st)
    cmp = db.claim_comparison(conn)
    db.release_comparison(conn, cmp, "its harness layer is being made")
    cmp = db.claim_comparison(conn)
    assert cmp.attempts == 1
    db.finish_comparison(conn, cmp, status="error", error="no judgment")
    queue_all(conn, st)
    assert db.claim_comparison(conn) is not None, "an error is judged again"


def test_no_comparison_is_claimed_for_a_study_not_judging(conn):  # noqa: F811
    st = judged_ready(conn)
    queue_all(conn, st)
    conn.execute("update studies set status = 'cancelled'")
    assert db.claim_comparison(conn) is None


def test_a_judging_study_with_no_comparison_left_is_done_once(conn):  # noqa: F811
    st = judged_ready(conn)
    queue_all(conn, st)
    assert db.finish_judging(conn) == [], "a comparison is still queued"
    cmp = db.claim_comparison(conn)
    db.finish_comparison(conn, cmp, status="ok", preference="tie")
    (done,) = db.finish_judging(conn)
    assert (done.id, done.baseline) == ("std_1", "std_1-b")
    assert conn.execute("select status, finished_at is not null, rated_at is not null from studies").fetchone() == (
        "done",
        True,
        True,
    )
    assert db.finish_judging(conn) == []


def test_a_comparison_whose_worker_died_on_its_last_attempt_ends_and_lets_the_study_finish(conn):  # noqa: F811
    st = judged_ready(conn)
    queue_all(conn, st)
    for _ in range(replay_db.MAX_ATTEMPTS):
        db.claim_comparison(conn)
        conn.execute(
            "update study_comparisons set claimed_at = now() - make_interval(secs => %s)",
            (replay_db.JUDGE_LEASE_S + 60,),
        )
    (done,) = db.finish_judging(conn)
    assert conn.execute("select status, error from study_comparisons").fetchone() == (
        "error",
        "its worker stopped answering, 2 times",
    )


def test_at_a_cap_of_one_runs_and_preps_always_go_before_a_running_studys_comparisons(conn):  # noqa: F811
    """AL-368: on local Docker (max_sandboxes=1), a comparison queued for s-1 never claims the one sandbox while
    s-2's prep or runs wait for it or run in it, and a running comparison holds the cap for its full 3h lease."""
    org(conn, cap=1)
    for s in ("s-1", "s-2"):
        session(conn, "o1", s)
    keeping(conn, "std_1", ["s-1", "s-2"], settings={**SETTINGS, "parallel": 4})
    prep_done(conn, "o1", "s-1")
    for score in (0.8, 0.5):
        r = db.claim_run(conn, VERSION, GRADE)
        db.finish_run(conn, r, status="ok", seconds=30.0, score=score, verdict="partial")
    st = db.judging_study(conn, "o1", "std_1")
    queue_all(conn, st)

    # s-2's prep is still queued: it goes before s-1's comparison.
    assert db.claim_comparison(conn, VERSION) is None, "s-2's prep is waiting for the one sandbox"
    prep_job = db.claim_prep(conn, VERSION)
    assert prep_job is not None and prep_job.session_id == "s-2"
    assert db.claim_comparison(conn, VERSION) is None, "s-2's prep holds the one sandbox"
    assert db.finish_prep(conn, prep_job, status="ok", snapshot_key="sk", sandbox={}, host={}, error=None)

    # Now s-2's two runs are queued: both go before s-1's comparison.
    assert db.claim_comparison(conn, VERSION) is None, "s-2's runs are waiting for the one sandbox"
    first_run = db.claim_run(conn, VERSION, GRADE)
    assert first_run is not None and first_run.session_id == "s-2"
    assert db.claim_comparison(conn, VERSION) is None
    db.finish_run(conn, first_run, status="ok", seconds=30.0, score=0.7, verdict="partial")

    assert db.claim_comparison(conn, VERSION) is None, "s-2's second run is still waiting"
    second_run = db.claim_run(conn, VERSION, GRADE)
    assert second_run is not None and second_run.session_id == "s-2"
    db.finish_run(conn, second_run, status="ok", seconds=30.0, score=0.6, verdict="partial")

    # A running Docker repo build 70m into its 130m lease still holds off comparisons on the one machine.
    save_recipe(conn, "acme/app")
    conn.execute(
        "update sandbox_recipes set status = 'running', claimed_at = now() - interval '70 minutes', attempts = 1"
    )
    assert db.claim_comparison(conn, VERSION) is None, "a Docker recipe build within its 130m lease is still busy"
    conn.execute("update sandbox_recipes set status = 'ready', image_ref = 'sha256:app-1', claimed_at = null")

    # With no prep, run or Docker build waiting, s-1's comparison claims the one sandbox while std_1 is still running.
    cmp = db.claim_comparison(conn, VERSION)
    assert cmp is not None and cmp.session_id == "s-1"

    # Two hours into the judge's 3-hour lease, a newly added session's prep still sees the one sandbox occupied.
    conn.execute("update study_comparisons set claimed_at = now() - interval '2 hours' where id = %s", (cmp.id,))
    session(conn, "o1", "s-3")
    conn.execute(
        "insert into study_sessions (org_id, study_id, session_id, kept, labelled_at) "
        "values ('o1', 'std_1', 's-3', true, now())"
    )
    conn.execute(
        "insert into session_prep (org_id, session_id, version, status) values ('o1', 's-3', %s, 'queued')",
        (VERSION,),
    )
    assert db.claim_prep(conn, VERSION) is None, "the running comparison still holds its 3h lease"


def test_with_spare_sandboxes_comparisons_wait_for_due_runs_and_preps_then_share_the_studys_parallel_cap(conn):  # noqa: F811
    """AL-368: even with 4 sandboxes, comparisons wait while any prep or run is due to be claimed; once every due
    prep and run has been claimed into a sandbox, comparisons fill the study's remaining `parallel` slots."""
    org(conn, cap=4)
    for s in ("s-1", "s-2", "s-3"):
        session(conn, "o1", s)
    keeping(conn, "std_1", ["s-1", "s-2", "s-3"], settings={**SETTINGS, "parallel": 2})
    for s in ("s-1", "s-2"):
        prep_done(conn, "o1", s)
        for _ in range(2):
            r = db.claim_run(conn, VERSION, GRADE)
            db.finish_run(conn, r, status="ok", seconds=30.0, score=0.8, verdict="partial")
    st = db.judging_study(conn, "o1", "std_1")
    runs_by_session = {}
    for r in db.graded_runs(conn, "o1", "std_1"):
        runs_by_session.setdefault(r["task"], []).append(r)
    for s, sides in runs_by_session.items():
        db.queue_comparison(
            conn,
            st,
            session_id=s,
            run_a=sides[0]["id"],
            run_b=sides[1]["id"],
            side_a=sides[0]["model"],
            side_b=sides[1]["model"],
            judge_model="j",
            judge_version="v1",
            rubric="session",
        )

    assert db.claim_comparison(conn, VERSION) is None, "s-3's prep is waiting to be claimed"
    prep_job = db.claim_prep(conn, VERSION)
    assert prep_job is not None and prep_job.session_id == "s-3"
    assert db.finish_prep(conn, prep_job, status="ok", snapshot_key="sk", sandbox={}, host={}, error=None)

    assert db.claim_comparison(conn, VERSION) is None, "s-3's two runs are waiting to be claimed"
    r1 = db.claim_run(conn, VERSION, GRADE)
    assert r1 is not None
    assert db.claim_comparison(conn, VERSION) is None, "s-3's second run is still due under parallel=2"
    db.finish_run(conn, r1, status="ok", seconds=30.0, score=0.7, verdict="partial")

    r2 = db.claim_run(conn, VERSION, GRADE)
    assert r2 is not None
    # r2 is running (1 of parallel=2), and no prep or run is waiting: one comparison fills the second slot.
    c1 = db.claim_comparison(conn, VERSION)
    assert c1 is not None
    assert db.claim_comparison(conn, VERSION) is None, "1 running run + 1 running comparison = parallel 2"


def test_a_reusing_study_waits_for_a_comparison_a_running_study_already_queued(conn):  # noqa: F811
    """AL-368 + AL-245: std_1 queued s-1's comparison while still running s-2. std_2 reuses both runs of s-1 and
    moves to judging: it sees std_1's comparison on its way and waits for it instead of finishing unjudged."""
    org(conn, cap=4)
    session(conn, "o1", "s-1")
    session(conn, "o1", "s-2")
    keeping(conn, "std_1", ["s-1", "s-2"], baseline_model="opus", candidate="sonnet")
    prep_done(conn, "o1", "s-1")
    for _ in range(2):
        r = db.claim_run(conn, VERSION, GRADE)
        db.finish_run(conn, r, status="ok", seconds=30.0, score=0.8, verdict="partial")
    queue_all(conn, db.judging_study(conn, "o1", "std_1"))

    keeping(conn, "std_2", ["s-1"], baseline_model="opus", candidate="sonnet")
    assert db.close_studies(conn, VERSION) == [("o1", "std_2", "judging")]
    assert len(db.judged(conn, "o1", "std_2")) == 1, "std_1's queued comparison is on its way while std_1 runs"
    assert db.finish_judging(conn) == [], "std_2 waits for std_1's comparison"
