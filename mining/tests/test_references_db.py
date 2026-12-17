"""A reference for every session (docs/internal/artifacts.md §5), in Postgres (TUNELOOP_TEST_DATABASE_URL): which sessions are
due one, the claim that takes only the sandbox capacity no study waits for, and what a reference keeps."""

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_study_db import GRADE, SETTINGS, VERSION, org, prep_done, ready
from tuneloop_mining import db as mining_db
from tuneloop_mining import references
from tuneloop_mining.study import db as study_db

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def installed(c, org_id="o1"):
    """The organization's GitHub App, installed: a reference is made only where content match can read it."""
    c.execute(
        "insert into org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type, private_key, "
        "client_secret, installation_id, installed_at, created_by) values (%s, 1, 'a', 'c', 'acme', 'Organization', "
        "'{}', '{}', 9, now() - interval '1 day', 'u') on conflict (org_id) do nothing",
        (org_id,),
    )


@pytest.fixture(autouse=True)
def _github_installed(conn):  # noqa: F811
    for org_id in ("o1", "o2"):
        installed(conn, org_id)


def rebuilt(c, id, days=1, content="h1", synthetic=None, calls=3, org_id="o1"):
    """A session the gateway rebuilt (`content_hash`), started `days` ago, with `calls` tool calls."""
    c.execute(
        "insert into sessions (org_id, session_id, source, first_request_at, last_request_at, started_at, "
        "content_hash, n_tool_calls, synthetic) values (%s, %s, 'claude-code', now() - make_interval(days => %s), "
        "now() - make_interval(days => %s), now() - make_interval(days => %s), %s, %s, %s)",
        (org_id, id, days, days, days, content, calls, synthetic),
    )


def opened(c, session_id, number, state="merged", merged_days=1, producer="outcomes-git", org_id="o1"):
    """The session opened PR `number` (a tool call's link, which the analysis writes), in the state the poll read,
    merged `merged_days` ago if merged."""
    c.execute(
        "insert into pull_requests (org_id, repo_owner, repo_name, number, artifact_id, state, merged_at) "
        "values (%s, 'acme', 'widgets', %s, %s, %s, case when %s = 'merged' then now() - make_interval(days => %s) end)",
        (org_id, number, f"pr:acme/widgets:{number}", state, state, merged_days),
    )
    c.execute(
        "insert into session_artifacts (org_id, session_id, artifact_id, role, producer) "
        "values (%s, %s, %s, 'created', %s)",
        (org_id, session_id, f"pr:acme/widgets:{number}", producer),
    )


def claimed(c):
    job = references.claim(c, VERSION)
    return job and (job.session_id, job.attempts)


def done(c, job, lines=()):
    assert references.finish(
        c, job, {"patches": [], "empty": "nothing", "flags": [], "summary": {}}, "blob", list(lines)
    )


LINE = {"repo": "Acme/Router", "path": "a.py", "side": "added", "line_hash": "ab" * 16, "nth": 0, "branch": "main",
        "step": 3, "call_id": "toolu_1", "ts": "2026-11-20 10:00:00+00:00"}  # fmt: skip


def test_the_newest_rebuilt_session_of_the_last_30_days_is_claimed_first_and_never_twice(conn):  # noqa: F811
    org(conn)
    rebuilt(conn, "older", days=3)
    rebuilt(conn, "newer", days=1)
    rebuilt(conn, "long-ago", days=31)
    rebuilt(conn, "a-replay", synthetic="replay")
    rebuilt(conn, "not-rebuilt", content=None)
    rebuilt(conn, "no-calls", calls=0)
    assert [claimed(conn) for _ in range(3)] == [("newer", 1), ("older", 1), None]


def test_a_session_from_before_the_last_30_days_is_due_if_it_opened_a_pr_merged_since(conn):  # noqa: F811
    """Content match credits a PR's lines only to a session that wrote them, so the session that opened one needs its
    reference whatever its age (docs/internal/artifacts.md §2); an open PR's opener is due once it merges. One that started
    after the merge (a replay echoing an old `gh pr create`) could claim none of its lines."""
    org(conn)
    rebuilt(conn, "opened-merged", days=60)
    rebuilt(conn, "opened-open", days=50)
    rebuilt(conn, "opened-closed", days=50)
    rebuilt(conn, "linked-otherwise", days=50)
    rebuilt(conn, "started-after-the-merge", days=40)
    opened(conn, "opened-merged", 1, merged_days=59)
    opened(conn, "opened-open", 2, state="open")
    opened(conn, "opened-closed", 3, state="closed")
    opened(conn, "linked-otherwise", 4, producer="pr-attribution")
    opened(conn, "started-after-the-merge", 5, merged_days=45)
    assert [claimed(conn) for _ in range(2)] == [("opened-merged", 1), None]
    conn.execute("update pull_requests set state = 'merged', merged_at = now() where number = 2")
    assert claimed(conn) == ("opened-open", 1)


def test_a_reference_is_due_again_when_its_document_changes_or_under_a_new_version(conn):  # noqa: F811
    org(conn)
    rebuilt(conn, "s1")
    job = references.claim(conn, VERSION)
    assert job.content_hash == "h1"
    done(conn, job)
    assert claimed(conn) is None, "current"
    conn.execute("update sessions set content_hash = 'h2'")  # it resumed, and was rebuilt
    job = references.claim(conn, VERSION)
    assert (job.content_hash, job.attempts) == ("h2", 1)
    done(conn, job)
    job = references.claim(conn, VERSION, version=references.REFERENCE_VERSION + 1)
    assert (job.session_id, job.attempts) == ("s1", 1)


def test_a_failed_reference_is_tried_again_up_to_its_attempts_and_a_lapsed_claim_is_taken_over(conn):  # noqa: F811
    org(conn)
    rebuilt(conn, "s1")
    lost = references.claim(conn, VERSION)
    assert claimed(conn) is None, "its claim holds"
    conn.execute("update session_references set claimed_at = now() - interval '5 hours'")  # its worker is gone
    job = references.claim(conn, VERSION)
    assert job.attempts == 2
    assert not references.fail(conn, lost, "late"), "the lost claim writes nothing"
    assert references.fail(conn, job, "the replay did not finish")
    job = references.claim(conn, VERSION)
    assert references.fail(conn, job, "the replay did not finish")
    assert claimed(conn) is None, "its attempts are spent"
    conn.execute("update sessions set content_hash = 'h2'")
    assert claimed(conn) == ("s1", 1), "a new document starts again"


@pytest.mark.parametrize("then", ["its sandbox setup saved", "its GitHub App installed", "a repo import taken"])
def test_a_skipped_session_is_tried_again_once_its_organization_can_reach_more(conn, then):  # noqa: F811
    """A session skipped for no sandbox setup, or a start no mirror held, is tried again when its document changes,
    and once its organization saves its sandbox setup, installs its GitHub App or imports a repo after the skip:
    connecting GitHub reaches back 30 days (docs/internal/artifacts.md §2)."""
    org(conn)
    rebuilt(conn, "s1")
    job = references.claim(conn, VERSION)
    assert references.skip(conn, job, "no mirrored repo holds /Users/b/router")
    assert conn.execute("select status, why from session_references").fetchone() == (
        "skipped",
        "no mirrored repo holds /Users/b/router",
    )
    assert claimed(conn) is None
    later = "now() + interval '1 second'"
    if then == "its sandbox setup saved":
        conn.execute(f"update org_sandbox set updated_at = {later}")
    elif then == "its GitHub App installed":
        conn.execute(f"update org_github set installed_at = {later}")
    else:
        conn.execute(
            "insert into repo_bundles (org_id, id, user_id, key_id, machine_id, repo, refs, taken_at) "
            f"values ('o1', 'b1', 'u', 'k', 'm', 'acme/router', '{{}}', {later})"
        )
    assert claimed(conn) == ("s1", 1)


def test_no_reference_is_made_for_an_organization_without_its_github_app(conn):  # noqa: F811
    """Content match is what reads references, and it needs the App's pull requests: with none, a reference would
    spend a sandbox (often the laptop's only one, in local onboarding) on nothing but a study that happened to pick
    the same session, which makes its own. Its sessions are made once the App is installed, back 30 days."""
    org(conn)
    conn.execute("delete from org_github")
    rebuilt(conn, "s1")
    assert claimed(conn) is None
    conn.execute(
        "insert into org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type, private_key, "
        "client_secret, created_by) values ('o1', 1, 'a', 'c', 'acme', 'Organization', '{}', '{}', 'u')"
    )
    assert claimed(conn) is None, "registered, not yet installed"
    conn.execute("update org_github set installation_id = 9, installed_at = now()")
    assert claimed(conn) == ("s1", 1)


def test_a_session_of_an_organization_with_no_sandbox_setup_is_claimed_to_be_skipped(conn):  # noqa: F811
    rebuilt(conn, "s1", org_id="o2")
    assert claimed(conn) == ("s1", 1)


def test_a_reference_takes_only_a_sandbox_the_organization_has_spare(conn):  # noqa: F811
    org(conn, cap=2)
    rebuilt(conn, "s1")
    rebuilt(conn, "s2")
    conn.execute(
        "insert into session_prep (org_id, session_id, version, status, claimed_at, attempts) "
        "values ('o1', 'other', %s, 'running', now(), 1)",
        (VERSION,),
    )
    assert references.claim(conn, VERSION) is not None, "a prep and this reference fill a cap of two"
    assert claimed(conn) is None, "so the next waits"


def test_a_running_reference_gives_way_only_to_a_study_waiting_at_the_cap(conn):  # noqa: F811
    """A reference holds its sandbox until it is done: one a study now waits for is what gives way, so a study waits
    at most a renewal for the sandbox. Below the cap, the study's prep takes a spare one, and nothing gives way."""
    ready(conn, cap=1, settings={**SETTINGS, "parallel": 1})  # s-1 kept: its prep is queued
    assert not references.gives_way(conn, "o1", VERSION), "no reference running"
    conn.execute(
        "insert into session_references (org_id, session_id, version, status, claimed_at, attempts) "
        "values ('o1', 's1', 1, 'running', now(), 1)"
    )
    assert references.gives_way(conn, "o1", VERSION), "it holds the only sandbox the prep waits for"
    conn.execute("update org_sandbox set max_sandboxes = 2")
    assert not references.gives_way(conn, "o1", VERSION), "the prep has a sandbox to spare"
    conn.execute("update org_sandbox set max_sandboxes = 1")
    prep_done(conn, "o1", "s-1")
    conn.execute("update study_runs set status = 'ok'")
    assert not references.gives_way(conn, "o1", VERSION), "nothing of the study waits"


@pytest.mark.parametrize("table", ["sandbox_recipes", "recipe_requests"])
def test_on_docker_no_reference_starts_while_a_repo_image_is_worked_out_or_built(conn, table):  # noqa: F811
    """Docker's sandboxes and its image builds share one machine, often a laptop: a study's repo image (its recipe
    worked out, then built) runs outside the cap, so a reference waits for it rather than share the machine. On
    Modal or Kubernetes the build runs elsewhere, and references go on."""
    org(conn, cap=4)
    rebuilt(conn, "s1")
    if table == "sandbox_recipes":
        conn.execute(
            "insert into sandbox_recipes (org_id, repo, version, dockerfile, install, read_at, written_by, provider, "
            "base_image, status, claimed_at) values ('o1', 'acme/router', 1, 'FROM base:1', 'true', 'c0', 'agent', "
            "'docker', 'base:1', 'running', now())"
        )
    else:
        conn.execute("insert into recipe_requests (org_id, reason, status) values ('o1', 'study', 'queued')")
    assert claimed(conn) is None, "on Docker it waits"
    conn.execute(f"update {table} set created_at = now() - interval '2 hours'")
    if table == "sandbox_recipes":
        conn.execute("update sandbox_recipes set claimed_at = now() - interval '2 hours'")
    assert claimed(conn) is not None, "a build left an hour behind holds nothing up"
    conn.execute("delete from session_references")
    conn.execute(f"update {table} set created_at = now()")
    if table == "sandbox_recipes":
        conn.execute("update sandbox_recipes set claimed_at = now()")
    conn.execute("update org_sandbox set provider = 'kubernetes'")
    assert claimed(conn) is not None, "on a cluster it goes on"


def test_a_reference_waits_while_a_study_has_a_prep_a_run_or_a_comparison_waiting_for_a_sandbox(conn):  # noqa: F811
    st = ready(conn, cap=4, settings={**SETTINGS, "parallel": 1})  # s-1 kept: its prep is queued
    rebuilt(conn, "s1")
    assert claimed(conn) is None, "a prep waits"
    prep_done(conn, "o1", "s-1")
    assert claimed(conn) is None, "its two runs wait"
    run = study_db.claim_run(conn, VERSION, GRADE)
    assert run is not None
    assert claimed(conn) == ("s1", 1), "the second run waits on its study's parallel setting, not on a sandbox"
    conn.execute("delete from session_references")
    conn.execute("update study_runs set status = 'ok'")  # both runs made
    a, b = (r for (r,) in conn.execute("select id from study_runs order by id").fetchall())
    conn.execute(
        "insert into study_comparisons (org_id, id, study_id, session_id, run_a, run_b, side_a, side_b, judge_model, "
        "judge_version) values ('o1', 'cmp1', %s, 's-1', %s, %s, 'x', 'y', 'm', '1')",
        (st.id, a, b),
    )
    conn.execute("update studies set status = 'judging'")
    assert claimed(conn) is None, "a comparison waits"
    conn.execute("update study_comparisons set status = 'ok'")
    assert claimed(conn) == ("s1", 1)


def test_a_running_reference_counts_against_a_studys_sandboxes(conn):  # noqa: F811
    ready(conn, cap=1)
    rebuilt(conn, "s1")
    conn.execute(
        "insert into session_references (org_id, session_id, version, content_hash, status, claimed_at, attempts) "
        "values ('o1', 's1', 1, 'h1', 'running', now(), 1)"
    )
    assert study_db.claim_prep(conn, VERSION) is None
    prep_done(conn, "o1", "s-1")
    assert study_db.claim_run(conn, VERSION, GRADE) is None
    assert "session references" not in mining_db.in_flight(conn), "a deploy never waits on one: its lease is short"
    conn.execute("update session_references set status = 'ok'")
    assert study_db.claim_run(conn, VERSION, GRADE) is not None


def test_a_reference_keeps_one_row_per_line_copy_and_a_skip_drops_them(conn):  # noqa: F811
    org(conn)
    rebuilt(conn, "s1")
    done(conn, references.claim(conn, VERSION), [LINE, {**LINE, "nth": 1, "step": None, "call_id": None, "ts": None}])
    rows = conn.execute(
        "select repo_owner, repo_name, path, side, nth, branch, step, call_id, ts is not null "
        "from session_reference_lines order by nth"
    ).fetchall()
    assert rows == [
        ("acme", "router", "a.py", "added", 0, "main", 3, "toolu_1", True),
        ("acme", "router", "a.py", "added", 1, "main", None, None, False),
    ]
    assert conn.execute("select status, steps_blob from session_references").fetchone() == ("ok", "blob")
    conn.execute("update sessions set content_hash = 'h2'")
    assert references.skip(conn, references.claim(conn, VERSION), "it has no shell, program or file-edit call")
    assert conn.execute("select count(*) from session_reference_lines").fetchone()[0] == 0


def test_a_studys_prep_uses_a_current_reference_and_keeps_its_own_unless_a_claim_holds_the_row(conn):  # noqa: F811
    org(conn)
    rebuilt(conn, "s1")
    made = {"patches": [], "empty": None, "flags": [], "summary": {}}
    assert references.keep(conn, "o1", "s1", "h1", made, "steps", [LINE])
    assert references.current(conn, "o1", "s1") == {**made, "steps_blob": "steps"}
    assert claimed(conn) is None, "current: no replay of its own"
    assert references.current(conn, "o1", "s1", version=references.REFERENCE_VERSION + 1) is None
    assert references.current(conn, "o1", "s1", prep_version=VERSION + 1) is None, "made under another prep"
    conn.execute("update sessions set content_hash = 'h2'")
    assert references.current(conn, "o1", "s1") is None, "made from another document"
    job = references.claim(conn, VERSION)
    assert not references.keep(conn, "o1", "s1", "h2", made, "theirs", []), "a claim holds the row"
    assert conn.execute("select count(*) from session_reference_lines").fetchone()[0] == 1
    assert references.keep(conn, "o1", "s9", None, made, "x", []) is False, "no rebuilt document to name"
    done(conn, job)


def test_a_reference_is_held_while_its_worker_renews_it_and_taken_over_soon_after_it_stops(conn):  # noqa: F811
    """References run whenever a sandbox is spare, so a deploy can't wait for none to be running (`busy`): a worker
    renews its claim as it goes, and one that stopped holds its sandbox slot for a short lease only."""
    org(conn)
    rebuilt(conn, "s1")
    job = references.claim(conn, VERSION)
    lapsed = (
        f"update session_references set claimed_at = now() - make_interval(secs => {mining_db.LEASE_REFERENCE_S + 1})"
    )
    conn.execute(lapsed)
    assert references.renew(conn, job)
    assert claimed(conn) is None, "renewed: still its worker's"
    conn.execute(lapsed)
    assert claimed(conn) == ("s1", 2), "its worker stopped: taken over"
    assert not references.renew(conn, job), "and the one that stopped no longer holds it"
