"""Picking a study's sessions (docs/internal/studies.md, "Picking sessions"): label
them, route every turn with every draft, and keep those the rule touches whose
start resolves."""

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_study_db import org, session, study
from tuneloop_mining import labels
from tuneloop_mining.start import StartError
from tuneloop_mining.study import db, pick, prep

OPUS, SONNET = ["bedrock/claude-opus-5-5"], ["bedrock/claude-sonnet-5-5"]


def lists(base, cand):
    return {"base1": base, "cand1": cand}


def test_a_turn_is_touched_when_a_candidate_routes_it_to_other_models_than_the_base_routing_baseline():
    routes = {
        "r1": lists(OPUS, SONNET),  # the rule moves it
        "r2": lists(OPUS, OPUS),  # the rule doesn't reach it
        "r3": lists(SONNET, SONNET),
    }
    assert pick.touch(routes, ["cand1"], "base1") == pick.Touch(turns=3, touched=1)
    assert pick.touch({}, ["cand1"], "base1") == pick.Touch(turns=0, touched=0)


def test_a_candidate_of_one_model_routes_every_turn_to_it():
    """A config of a rule with no entries has no draft to route by: its list is its model, for every turn."""
    routes = {"r1": {"base1": OPUS}, "r2": {"base1": SONNET}}
    assert pick.touch(routes, [SONNET], "base1") == pick.Touch(turns=2, touched=1)
    assert pick.touch(routes, [SONNET], OPUS) == pick.Touch(turns=2, touched=2)


def test_with_a_one_model_baseline_a_turn_is_touched_when_a_candidate_routes_it_off_that_model():
    """A routine implement turn the published routing already sent to Sonnet:
    against an all-Opus baseline, a candidate sending it to Sonnet changes it."""
    routes = {
        "r1": {"cand1": SONNET},  # implement, routine
        "r2": {"cand1": OPUS},  # everything else
    }
    assert pick.touch(routes, ["cand1"], OPUS) == pick.Touch(turns=2, touched=1)


def test_a_candidate_at_another_effort_than_the_baseline_touches_every_turn_wherever_it_routes():
    """AL-270: the harness asks every turn at the candidate's effort, so a turn
    routed to the baseline's own models is still asked otherwise."""
    routes = {"r1": lists(OPUS, SONNET), "r2": lists(OPUS, OPUS)}
    assert pick.touch(routes, ["cand1"], "base1", every_turn=True) == pick.Touch(turns=2, touched=2)
    assert pick.touch({}, ["cand1"], "base1", every_turn=True) == pick.Touch(turns=0, touched=0)


def test_a_study_of_effort_alone_keeps_the_sessions_its_routing_does_not_move(conn):  # noqa: F811
    org(conn)
    study(conn, wanted=5, baseline_effort="medium", candidate_effort="max")
    session(conn, "o1", "s-b")
    picked(conn, db.claim_study(conn), Labeller({"s-b": UNTOUCHED}), resolver())
    assert kept_rows(conn) == [("s-b", True, None, None, 1, 1)]


class Labeller:
    """`router labels` as the study asks it: every session's turns routed by
    the drafts it names, here from a table of routes."""

    def __init__(self, routes, spent=0.1, refused=None, error=None):
        self.routes, self.spent, self.refused, self.error, self.asked = routes, spent, refused, error, []

    def __call__(self, org_id, sessions, drafts=()):
        self.asked.append((org_id, list(sessions), list(drafts)))
        if self.refused:
            raise labels.Refused(self.refused)
        if self.error:
            raise self.error
        return labels.Answer(self.spent, routes={s: self.routes[s] for s in sessions if s in self.routes})


def no_count(org_id, session_id):
    raise AssertionError("a study with a draft reads its turns from labelling")


def picked(conn, st, label, resolve, count=no_count, ask=None):  # noqa: F811
    return pick.pick_one(conn, st, label, resolve, count, ask or (lambda org_id, repos: []))


def counter(turns):
    """A session's turns from its document, as a study with no draft reads them: here from a table."""

    def count(org_id, session_id):
        return turns[session_id]

    return count


def resolver(fails=(), repos=None):
    """Each session's start placed in the repo `repos` names (else acme/app), or not, for those in `fails`."""

    def resolve(org_id, session_id):
        if session_id in fails:
            raise StartError(f"acme/app has no commit for {session_id}")
        return (repos or {}).get(session_id, "acme/app")

    return resolve


def kept_rows(c):
    return c.execute(
        "select session_id, kept, dropped, dropped_detail, turns, touched from study_sessions order by session_id"
    ).fetchall()


TOUCHED = {"r1": lists(OPUS, SONNET), "r2": lists(OPUS, OPUS)}
UNTOUCHED = {"r1": lists(OPUS, OPUS)}


def test_it_keeps_the_touched_sessions_whose_start_resolves_and_drops_the_rest_saying_why(conn):  # noqa: F811
    org(conn)
    study(conn, wanted=5)
    for s in ("s-a", "s-b", "s-c"):
        session(conn, "o1", s)
    label = Labeller({"s-a": TOUCHED, "s-b": UNTOUCHED, "s-c": TOUCHED})
    st = db.claim_study(conn)
    picked(conn, st, label, resolver(fails={"s-c"}))
    assert label.asked[0][2] == ["base1", "cand1"], "the baseline's draft first, then every candidate's"
    assert kept_rows(conn) == [
        ("s-a", True, None, None, 2, 1),
        ("s-b", False, "untouched", None, 1, 0),
        ("s-c", False, "no_start", "acme/app has no commit for s-c", 2, 1),
    ]
    assert conn.execute("select count(*) from study_runs where session_id = 's-a'").fetchone()[0] == 2
    assert conn.execute("select session_id, version, status from session_prep").fetchall() == [
        ("s-a", prep.VERSION, "queued")
    ], "its prep waits at the current version"
    status, short, spent = conn.execute("select status, short_reason, select_cost_usd from studies").fetchone()
    assert (status, short) == ("running", "1 of 5: its range has no more sessions its rule touches")
    assert float(spent) == pytest.approx(0.1)


def test_it_stops_at_the_sessions_it_wants_and_hands_back_the_rest_of_a_batch(conn):  # noqa: F811
    org(conn)
    study(conn, wanted=2)
    for n in range(6):
        session(conn, "o1", f"s-{n}")
    label = Labeller({f"s-{n}": TOUCHED for n in range(6)})
    st = db.claim_study(conn)
    picked(conn, st, label, resolver())
    assert [r[1] for r in kept_rows(conn)] == [True, True], "two kept, and the rest never looked at"
    assert conn.execute("select status, short_reason from studies").fetchone() == ("running", None)


def test_with_a_one_model_baseline_it_asks_for_the_candidates_alone_and_compares_them_with_the_model(conn):  # noqa: F811
    org(conn)
    study(conn, wanted=5, baseline_model=OPUS[0])
    for s in ("s-a", "s-b"):
        session(conn, "o1", s)
    label = Labeller({"s-a": {"r1": {"cand1": SONNET}}, "s-b": {"r1": {"cand1": OPUS}}})
    picked(conn, db.claim_study(conn), label, resolver())
    assert label.asked[0][2] == ["cand1"], "no base: the baseline is the one model"
    assert kept_rows(conn) == [("s-a", True, None, None, 1, 1), ("s-b", False, "untouched", None, 1, 0)]


def test_a_session_with_no_turns_is_untouched(conn):  # noqa: F811
    org(conn)
    study(conn, wanted=1)
    session(conn, "o1", "s-empty")
    st = db.claim_study(conn)
    picked(conn, st, Labeller({}), resolver())
    assert kept_rows(conn) == [("s-empty", False, "untouched", None, 0, 0)]
    assert conn.execute("select status from studies").fetchone()[0] == "failed"


def test_a_failure_that_may_pass_hands_the_study_back_for_another_attempt(conn):  # noqa: F811
    """A labelling crash or timeout, or a GitHub error placing a start: said, not raised into the worker's loop,
    where it ended the thread and every job it would have claimed."""
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    st = db.claim_study(conn)
    line = picked(conn, st, Labeller({}, error=RuntimeError("router labels failed: timed out")), resolver())
    assert "RuntimeError" in line
    assert conn.execute("select status, claimed_at, error from studies").fetchone() == ("selecting", None, None)

    again = db.claim_study(conn)
    assert again.attempts == 2

    def github_down(org_id, session_id):
        raise ConnectionError("api.github.com is unreachable")

    line = picked(conn, again, Labeller({"s-1": TOUCHED}), github_down)
    assert "ConnectionError" in line
    assert conn.execute("select status, claimed_at from studies").fetchone() == ("selecting", None)
    assert conn.execute("select labelled_at from study_sessions").fetchone() == (None,), "nothing half-written"


def test_a_session_whose_runs_failed_to_queue_is_looked_at_again(conn):  # noqa: F811
    """Kept, and its runs never queued: counted as kept, never revisited, and the study ended done with no run."""
    org(conn)
    study(conn, wanted=1)
    session(conn, "o1", "s-1")
    conn.execute(
        "create function refuse_runs() returns trigger language plpgsql as "
        "$$ begin raise exception 'the database went away'; end $$"
    )
    conn.execute(
        "create trigger refuse_runs before insert on study_runs for each statement execute function refuse_runs()"
    )
    line = picked(conn, db.claim_study(conn), Labeller({"s-1": TOUCHED}), resolver())
    assert "handed back" in line
    assert conn.execute("select kept, labelled_at from study_sessions").fetchone() == (None, None)

    conn.execute("drop trigger refuse_runs on study_runs")
    picked(conn, db.claim_study(conn), Labeller({"s-1": TOUCHED}), resolver())
    assert conn.execute("select count(*) from study_runs where session_id = 's-1'").fetchone()[0] == 2


def test_what_labelling_spent_is_kept_when_placing_a_start_then_fails(conn):  # noqa: F811
    """A retry's labels come from the cache and cost nothing, so a first attempt's spend not kept is lost."""
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")

    def github_down(org_id, session_id):
        raise ConnectionError("api.github.com is unreachable")

    picked(conn, db.claim_study(conn), Labeller({"s-1": TOUCHED}, spent=0.25), github_down)
    assert float(conn.execute("select select_cost_usd from studies").fetchone()[0]) == pytest.approx(0.25)
    picked(conn, db.claim_study(conn), Labeller({"s-1": TOUCHED}, spent=0.0), resolver())
    assert float(conn.execute("select select_cost_usd from studies").fetchone()[0]) == pytest.approx(0.25)


def test_what_labelling_spent_is_kept_when_the_lease_lapsed_meanwhile(conn):  # noqa: F811
    """The worker stops, its lease gone, but the classifier was paid either way."""
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    labelled = Labeller({"s-1": TOUCHED}, spent=0.25)

    def slow_label(org_id, sessions, drafts=()):
        conn.execute("update studies set claimed_at = now() - interval '1 hour'")
        assert db.claim_study(conn) is not None, "another worker takes it over"
        return labelled(org_id, sessions, drafts)

    assert "lost its lease" in picked(conn, db.claim_study(conn), slow_label, resolver())
    assert float(conn.execute("select select_cost_usd from studies").fetchone()[0]) == pytest.approx(0.25)
    assert conn.execute("select labelled_at from study_sessions").fetchone() == (None,)


def test_a_failure_on_the_last_attempt_fails_the_study_saying_why(conn):  # noqa: F811
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    conn.execute("update studies set attempts = %s", (db.PICK_ATTEMPTS - 1,))
    st = db.claim_study(conn)
    picked(conn, st, Labeller({}, error=RuntimeError("router labels failed: timed out")), resolver())
    status, error = conn.execute("select status, error from studies").fetchone()
    assert status == "failed" and "timed out" in error


def test_an_organization_that_cannot_be_labelled_fails_the_study(conn):  # noqa: F811
    org(conn)
    study(conn)
    session(conn, "o1", "s-1")
    st = db.claim_study(conn)
    picked(conn, st, Labeller({}, refused="the organization publishes no classifier"), resolver())
    status, error = conn.execute("select status, error from studies").fetchone()
    assert status == "failed" and "no classifier" in error
    assert conn.execute("select count(*) from study_runs").fetchone()[0] == 0


def chosen(c, *ids, org_id="o1", study_id="std_1"):
    """Sessions the study was given by hand, as the control plane writes them when it makes the study: unlabelled."""
    for s in ids:
        c.execute(
            "insert into study_sessions (org_id, study_id, session_id, chosen) values (%s, %s, %s, true)",
            (org_id, study_id, s),
        )


def test_a_chosen_session_is_kept_whether_or_not_the_rule_touches_it_and_wherever_it_started(conn):  # noqa: F811
    """The user picked it, so it runs (AL-258): only a start that won't resolve drops it, since then it can't."""
    org(conn)
    study(conn, wanted=0)
    session(conn, "o1", "s-old", days=60)  # before the study's range
    session(conn, "o1", "s-touched")
    session(conn, "o1", "s-nostart")
    session(conn, "o1", "s-other")  # in the range, never chosen
    chosen(conn, "s-old", "s-touched", "s-nostart")
    label = Labeller({"s-old": UNTOUCHED, "s-touched": TOUCHED, "s-nostart": TOUCHED, "s-other": TOUCHED})
    picked(conn, db.claim_study(conn), label, resolver(fails={"s-nostart"}))
    assert kept_rows(conn) == [
        ("s-nostart", False, "no_start", "acme/app has no commit for s-nostart", 2, 1),
        ("s-old", True, None, None, 1, 0),
        ("s-touched", True, None, None, 2, 1),
    ], "none picked at random, since it wants none"
    assert conn.execute("select count(*) from study_runs where session_id = 's-old'").fetchone()[0] == 2
    assert conn.execute("select status, short_reason from studies").fetchone() == ("running", None)


def test_the_chosen_sessions_are_labelled_first_then_it_picks_the_ones_it_wants_at_random(conn):  # noqa: F811
    org(conn)
    study(conn, wanted=1)
    session(conn, "o1", "s-a")
    for n in range(3):
        session(conn, "o1", f"s-{n}")
    chosen(conn, "s-a")
    label = Labeller({"s-a": UNTOUCHED, **{f"s-{n}": TOUCHED for n in range(3)}})
    picked(conn, db.claim_study(conn), label, resolver())
    assert label.asked[0][1] == ["s-a"], "the chosen session alone, before any random pick"
    rows = kept_rows(conn)
    assert [r[0] for r in rows if r[0] == "s-a"] == ["s-a"] and all(r[1] for r in rows)
    assert len(rows) == 2, "the chosen one and one at random; the rest of the batch handed back"
    assert conn.execute("select status, short_reason from studies").fetchone() == ("running", None)


def test_a_study_with_chosen_sessions_comes_short_only_of_its_random_ones(conn):  # noqa: F811
    org(conn)
    study(conn, wanted=3)
    for s in ("s-a", "s-1", "s-2"):
        session(conn, "o1", s)
    chosen(conn, "s-a")
    label = Labeller({"s-a": TOUCHED, "s-1": TOUCHED, "s-2": UNTOUCHED})
    picked(conn, db.claim_study(conn), label, resolver())
    assert conn.execute("select status, short_reason from studies").fetchone() == (
        "running",
        "1 of 3 at random: its range has no more sessions its rule touches",
    )


def test_a_study_none_of_whose_sessions_can_run_fails(conn):  # noqa: F811
    org(conn)
    study(conn, wanted=0)
    session(conn, "o1", "s-a")
    chosen(conn, "s-a")
    picked(conn, db.claim_study(conn), Labeller({"s-a": TOUCHED}), resolver(fails={"s-a"}))
    status, error = conn.execute("select status, error from studies").fetchone()
    assert (status, error) == ("failed", "none of the sessions it was given could be run")


def test_a_study_of_models_alone_labels_nothing_and_reads_its_turns_from_the_document(conn):  # noqa: F811
    """No draft to route by and no rule to touch: every turn goes to each model it tries, none the baseline's, so
    no classifier is asked and nothing is spent (docs/internal/local-session-import.md, piece 9). Exposure is 1."""
    org(conn)
    study(conn, wanted=5, baseline_model=OPUS[0], candidate_model=SONNET[0])
    for s in ("s-a", "s-b", "s-c"):
        session(conn, "o1", s)
    label = Labeller({})
    picked(conn, db.claim_study(conn), label, resolver(fails={"s-c"}), counter({"s-a": 3, "s-b": 0, "s-c": 2}))
    assert label.asked == [], "no labelling"
    assert kept_rows(conn) == [
        ("s-a", True, None, None, 3, 3),
        ("s-b", False, "untouched", None, 0, 0),
        ("s-c", False, "no_start", "acme/app has no commit for s-c", 2, 2),
    ]
    assert conn.execute("select count(*) from study_runs where session_id = 's-a'").fetchone()[0] == 2
    assert float(conn.execute("select select_cost_usd from studies").fetchone()[0]) == 0


def test_the_baselines_own_model_at_another_effort_touches_every_turn_with_nothing_labelled(conn):  # noqa: F811
    """A study of models alone that tries the baseline's model at another effort (AL-270): no draft, so nothing is
    labelled, and every turn is asked again at the candidates' effort."""
    org(conn)
    study(
        conn,
        wanted=5,
        baseline_model=OPUS[0],
        candidate_model=OPUS[0],
        baseline_effort="medium",
        candidate_effort="max",
    )
    session(conn, "o1", "s-a")
    label = Labeller({})
    picked(conn, db.claim_study(conn), label, resolver(), counter({"s-a": 3}))
    assert label.asked == []
    assert kept_rows(conn) == [("s-a", True, None, None, 3, 3)]


def test_a_candidate_of_one_model_is_compared_with_the_base_routing_turn_by_turn(conn):  # noqa: F811
    """The current routing as the baseline still labels, for the base's list on each turn; the candidate's list
    is its model, so only the base's draft is asked for."""
    org(conn)
    study(conn, wanted=5, candidate_model=SONNET[0])
    for s in ("s-a", "s-b"):
        session(conn, "o1", s)
    label = Labeller({"s-a": {"r1": {"base1": OPUS}, "r2": {"base1": SONNET}}, "s-b": {"r1": {"base1": SONNET}}})
    picked(conn, db.claim_study(conn), label, resolver())
    assert label.asked[0][2] == ["base1"]
    assert kept_rows(conn) == [("s-a", True, None, None, 2, 1), ("s-b", False, "untouched", None, 1, 0)]


def test_picking_again_queues_the_runs_of_a_config_added_since_and_runs_on(conn):  # noqa: F811
    """AL-286: a config added to a study whose sessions are kept sends it back to picking, which has no session to
    pick and queues the new config's run of each kept one."""
    org(conn)
    study(conn, wanted=1)
    session(conn, "o1", "s-a")
    picked(conn, db.claim_study(conn), Labeller({"s-a": TOUCHED}), resolver())
    conn.execute(
        "insert into study_configs (org_id, study_id, id, role, model, identity, label, position) "
        "values ('o1', 'std_1', 'std_1-h', 'candidate', 'haiku', 'model:haiku', 'haiku', 2)"
    )
    conn.execute("update studies set status = 'selecting', claimed_at = null, attempts = 0 where id = 'std_1'")
    label = Labeller({})
    picked(conn, db.claim_study(conn), label, resolver())
    assert label.asked == []
    runs = conn.execute("select config_id, status from study_runs order by config_id").fetchall()
    assert runs == [("std_1-b", "queued"), ("std_1-c", "queued"), ("std_1-h", "queued")]
    assert conn.execute("select status from studies").fetchone() == ("running",)


def test_a_kept_session_keeps_its_repo_and_the_study_asks_for_its_repos_once_as_picking_ends(conn):  # noqa: F811
    """AL-289: the study's first step. The repos its sessions start in are asked for together, before the pick
    ends: a prep waits for the pick, then on what the request writes and builds (`recipe.BUSY`)."""
    from test_study_db import prep_done

    org(conn)
    study(conn, wanted=5)
    for s in ("s-a", "s-b", "s-c", "s-d"):
        session(conn, "o1", s)
    prep_done(conn, "o1", "s-d", version=prep.VERSION)  # another study's prep of it is made
    label = Labeller({s: TOUCHED for s in ("s-a", "s-b", "s-c", "s-d")})
    asked = []

    def ask(org_id, repos):
        status = conn.execute("select status from studies").fetchone()[0]
        asked.append((org_id, repos, status))
        return repos

    repos = {"s-a": "acme/app", "s-b": "acme/web", "s-d": "acme/old"}
    picked(conn, db.claim_study(conn), label, resolver(fails={"s-c"}, repos=repos), ask=ask)
    rows = conn.execute("select session_id, repo from study_sessions order by session_id").fetchall()
    assert rows == [("s-a", "acme/app"), ("s-b", "acme/web"), ("s-c", None), ("s-d", "acme/old")]
    assert asked == [("o1", ["acme/app", "acme/web"], "selecting")], "once, for the sessions still to be prepped"
    assert conn.execute("select status from studies").fetchone()[0] == "running"


def test_a_scoped_study_picks_random_sessions_only_within_its_creator_scope(conn):  # noqa: F811
    """Non-admin studies record `settings.scope = {userId, teamId}` so random picks never sample colleague sessions
    outside the creator's visibility."""
    org(conn)
    study(conn, wanted=3)
    conn.execute(
        'update studies set settings = settings || \'{"scope": {"userId": "u_alice", "teamId": null}}\'::jsonb '
        "where id = 'std_1'"
    )
    conn.execute(
        "insert into api_keys (id, org_id, user_id, name, prefix, hash) values "
        "('k_alice', 'o1', 'u_alice', 'a', 'tl_sk_alice0', 'ha'), "
        "('k_bob', 'o1', 'u_bob', 'b', 'tl_sk_bob000', 'hb')"
    )
    session(conn, "o1", "s-alice")
    session(conn, "o1", "s-bob")
    session(conn, "o1", "s-nokey")
    conn.execute("update sessions set key_id = 'k_alice' where session_id = 's-alice'")
    conn.execute("update sessions set key_id = 'k_bob' where session_id = 's-bob'")

    label = Labeller({"s-alice": TOUCHED, "s-bob": TOUCHED, "s-nokey": TOUCHED})
    picked(conn, db.claim_study(conn), label, resolver())
    rows = conn.execute("select session_id from study_sessions order by session_id").fetchall()
    assert rows == [("s-alice",)]


def test_a_malformed_study_scope_fails_closed_instead_of_picking_org_wide():
    """If `scope` is present without a valid non-empty `userId`, `_pick_sql` picks nothing rather than failing open."""
    for bad in ({}, {"userId": ""}, {"userId": "   "}, {"userId": None}):
        sql, extra = db._pick_sql(bad)
        assert "and false" in sql
        assert extra == {}


def test_random_sessions_over_max_messages_are_skipped_without_labelling_and_replaced(conn):  # noqa: F811
    """Random picks with more than `max_messages` user messages are dropped as `too_long`, never sent to the
    classifier, and replaced by later random picks while the range has any left; sessions right at `max_messages`
    still run."""
    org(conn)
    study(conn, wanted=2, max_messages=15)
    turns = {"s-05": 5, "s-15": 15, "s-16": 16, "s-21": 21, "s-25": 25, "s-30": 30, "s-33": 33}
    for s in turns:
        session(conn, "o1", s)
    label = Labeller({s: TOUCHED for s in turns})
    picked(conn, db.claim_study(conn), label, resolver(), counter(turns))

    asked_ids = {s for _, batch, _ in label.asked for s in batch}
    assert asked_ids <= {"s-05", "s-15"}, "sessions over the message cap are skipped before classifier labelling"
    rows = kept_rows(conn)
    assert [r[0] for r in rows if r[1]] == ["s-05", "s-15"], "15 messages is kept; skipped sessions are replaced"
    for sid, is_kept, why, _, n_turns, n_touched in rows:
        if not is_kept:
            assert (why, n_turns, n_touched) == ("too_long", turns[sid], 0)
    assert conn.execute("select status, short_reason from studies").fetchone() == ("running", None)


def test_uninspected_long_sessions_after_target_is_met_are_handed_back_not_counted_skipped(conn):  # noqa: F811
    """Once `wanted` random sessions are kept, remaining sessions in the batch are handed back unlabelled rather
    than being recorded as `too_long`."""
    org(conn)
    study(conn, wanted=1, max_messages=15)
    turns = {"s-1-long": 20, "s-2-short": 6, "s-3-long": 40}
    for i, s in enumerate(("s-1-long", "s-2-short", "s-3-long")):
        session(conn, "o1", s)
        conn.execute(
            "insert into study_sessions (org_id, study_id, session_id, picked_at) "
            "values ('o1', 'std_1', %s, now() + make_interval(secs => %s))",
            (s, i),
        )
    label = Labeller({s: TOUCHED for s in turns})
    picked(conn, db.claim_study(conn), label, resolver(), counter(turns))
    assert label.asked == [("o1", ["s-2-short"], ["base1", "cand1"])]
    assert kept_rows(conn) == [
        ("s-1-long", False, "too_long", None, 20, 0),
        ("s-2-short", True, None, None, 2, 1),
    ]


def test_a_chosen_session_over_max_messages_always_runs(conn):  # noqa: F811
    """Sessions chosen by hand ignore `max_messages`; only random picks are skipped for length."""
    org(conn)
    study(conn, wanted=2, max_messages=15)
    turns = {"s-chosen-long": 33, "s-rand-long": 18, "s-rand-ok": 7}
    for s in turns:
        session(conn, "o1", s)
    chosen(conn, "s-chosen-long")
    label = Labeller({s: TOUCHED for s in turns})
    picked(conn, db.claim_study(conn), label, resolver(), counter(turns))
    assert kept_rows(conn) == [
        ("s-chosen-long", True, None, None, 2, 1),
        ("s-rand-long", False, "too_long", None, 18, 0),
        ("s-rand-ok", True, None, None, 2, 1),
    ]
    assert ["s-chosen-long"] == label.asked[0][1]


def test_a_model_only_study_skips_random_sessions_over_max_messages_and_replaces_them(conn):  # noqa: F811
    org(conn)
    study(conn, wanted=1, baseline_model=OPUS[0], candidate_model=SONNET[0], max_messages=10)
    for i, s in enumerate(("s-1-long", "s-2-ok")):
        session(conn, "o1", s)
        conn.execute(
            "insert into study_sessions (org_id, study_id, session_id, picked_at) "
            "values ('o1', 'std_1', %s, now() + make_interval(secs => %s))",
            (s, i),
        )
    picked(conn, db.claim_study(conn), Labeller({}), resolver(), counter({"s-1-long": 11, "s-2-ok": 10}))
    assert kept_rows(conn) == [
        ("s-1-long", False, "too_long", None, 11, 0),
        ("s-2-ok", True, None, None, 10, 10),
    ]
