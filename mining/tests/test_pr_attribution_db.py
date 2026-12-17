"""Content match's store (docs/internal/artifacts.md §6): which merged PRs are due and the claim on one, the candidate slice of
the sessions' reference lines, and the ledger, rollup and link writes. Ported from enterprise's
`packages/store/src/pr-attribution.test.ts`, less its churn reads, and with the claim in place of its queue.

Against the gateway's ledger and the control plane's in one schema, as a deployment has them: `users` is the control
plane's."""

from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from tuneloop_mining import pr_attribution as pa
from tuneloop_mining import pr_attribution_db as pdb
from tuneloop_mining.lines import line_hash, normalize

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")

CP_MIGRATIONS = sorted((Path(__file__).parents[2] / "control-plane/packages/store/migrations").glob("*.sql"))
REPO = ("acme", "widgets")
PR7 = "pr:acme/widgets:7"
NOW = datetime.now(UTC).replace(microsecond=0)
MERGED = NOW - timedelta(days=1)
BEFORE = MERGED - timedelta(hours=2)


@pytest.fixture
def ledger(conn):  # noqa: F811
    """Both ledgers, and the organization o1."""
    for m in CP_MIGRATIONS:
        conn.execute(m.read_text())
    conn.execute("insert into organizations (id, name, slug) values ('o1', 'o1', 'o1')")
    return conn


def user(c, id, email, identity=None):
    """A member of o1, and their gateway key `k_<id>`."""
    c.execute(
        "insert into users (id, org_id, email, status, commit_identity) values (%s, 'o1', %s, 'active', %s)",
        (id, email, identity),
    )
    c.execute(
        "insert into api_keys (id, org_id, user_id, name, prefix, hash) values (%s, 'o1', %s, %s, %s, %s)",
        (f"k_{id}", id, id, f"p_{id}", f"h_{id}"),
    )


def session(c, id, user_id, started=BEFORE - timedelta(hours=1), synthetic=None):
    c.execute(
        "insert into sessions (org_id, session_id, source, key_id, first_request_at, last_request_at, started_at, "
        "synthetic) values ('o1', %s, 'claude-code', %s, %s, %s, %s, %s)",
        (id, f"k_{user_id}", started or BEFORE, started or BEFORE, started, synthetic),
    )


def reference(
    c,
    session_id,
    lines,
    *,
    side="added",
    path="src/a.ts",
    ts=BEFORE,
    call_id=None,
    status="ok",
    finished=None,
    repo=REPO,
    step=1,
):
    """The session's reference (as the reference loop makes it), and these lines of it: each normalized and hashed
    by `lines.py`, a copy of a line already there counted as its next `nth`. Each was written by the step `step`;
    None, by none of the session's own (git brought it in)."""
    c.execute(
        "insert into session_references (org_id, session_id, version, status, finished_at) "
        "values ('o1', %s, 1, %s, coalesce(%s, now())) on conflict (org_id, session_id) do update "
        "set status = excluded.status, finished_at = excluded.finished_at",
        (session_id, status, finished),
    )
    for line in lines:
        h = line_hash(normalize(line))
        key = ("o1", session_id, *repo, path, side, h)
        (nth,) = c.execute(
            "select count(*) from session_reference_lines where org_id = %s and session_id = %s and repo_owner = %s "
            "and repo_name = %s and path = %s and side = %s and line_hash = %s",
            key,
        ).fetchone()
        c.execute(
            "insert into session_reference_lines (org_id, session_id, repo_owner, repo_name, path, side, line_hash, "
            "nth, step, call_id, ts) values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
            (*key, nth, step, call_id, ts),
        )


def blocks(c, session_id, n, calls=None):
    """The session's `n` blocks, and `calls` ({call id: block}) as the analysis loop maps them."""
    for i in range(n):
        c.execute(
            "insert into blocks (org_id, session_id, idx, start_seq, end_seq, boundary_kind) "
            "values ('o1', %s, %s, %s, %s, 'user')",
            (session_id, i, i, i),
        )
    for call, idx in (calls or {}).items():
        c.execute(
            "insert into block_tool (org_id, session_id, call_id, block_idx) values ('o1', %s, %s, %s)",
            (session_id, call, idx),
        )


def pull(
    c,
    number=7,
    *,
    author="octocat",
    head=None,
    base_sha=None,
    merged=MERGED,
    opened=None,
    state="merged",
    commits=(("octocat", "octo@acme.com"),),
    commits_read=NOW - timedelta(hours=3),
):
    """A PR as the control plane's poll records it, with its commits as (author login, author email): each committed
    through GitHub's web flow, which is no one's. `commits_read` is when the poll read them; None, not yet."""
    c.execute(
        "insert into pull_requests (org_id, repo_owner, repo_name, number, artifact_id, title, state, author_login, "
        "html_url, head_ref, base_ref, head_sha, base_sha, opened_at, merged_at, closed_at, commits_read_at) "
        "values ('o1', 'acme', 'widgets', %s, %s, %s, %s, %s, %s, 'feature', 'main', %s, %s, %s, %s, %s, %s)",
        (
            number,
            f"pr:acme/widgets:{number}",
            f"PR {number}",
            state,
            author,
            f"https://github.com/acme/widgets/pull/{number}",
            head,
            base_sha,
            opened or (merged or NOW) - timedelta(days=2),
            merged if state == "merged" else None,
            merged if state != "open" else None,
            commits_read,
        ),
    )
    for i, (login, email) in enumerate(commits):
        c.execute(
            "insert into pr_commits (org_id, repo_owner, repo_name, number, sha, author_email, author_login, "
            "committer_email, committer_login, message, authored_at) "
            "values ('o1', 'acme', 'widgets', %s, %s, %s, %s, 'noreply@github.com', 'web-flow', 'change', %s)",
            (number, f"{number:04d}{i:036d}", email, login, BEFORE),
        )


def rollup(c, number=7):
    row = c.execute(
        "select version, computed_at, added_total, added_ai, removed_total, removed_ai, degraded, attempts, error "
        "from pr_attributions where org_id = 'o1' and repo_owner = 'acme' and repo_name = 'widgets' and number = %s",
        (number,),
    ).fetchone()
    keys = ["version", "computed_at", "added_total", "added_ai", "removed_total", "removed_ai", "degraded"]
    return dict(zip([*keys, "attempts", "error"], row)) if row else None


def computed(c, number=7, *, version=pa.ATTRIBUTION_VERSION, at=None):
    """A PR's attribution as a run left it."""
    c.execute(
        "insert into pr_attributions (org_id, repo_owner, repo_name, number, version, computed_at) "
        "values ('o1', 'acme', 'widgets', %s, %s, %s)",
        (number, version, at or NOW - timedelta(hours=1)),
    )


def claim(c):
    return pdb.claim(c, pa.ATTRIBUTION_VERSION)


def lapse(c, number=7):
    """Its claim's lease, run out."""
    c.execute(
        "update pr_attributions set claimed_at = claimed_at - make_interval(secs => %s) where number = %s",
        (pdb.LEASE_S + 1, number),
    )


def redue(c, number=7):
    """Its attribution due again, as a new ATTRIBUTION_VERSION makes it."""
    c.execute("update pr_attributions set version = 0 where number = %s", (number,))


def line(path="src/a.ts", text="x", side="added", session_id=None, user_id=None, block_idx=None):
    return pdb.Line(path, line_hash(normalize(text)), side, session_id, user_id, None, block_idx)


# ---- due, and the claim ----


def test_a_merged_pr_with_no_attribution_is_due_and_an_open_or_closed_one_is_not(ledger):
    pull(ledger, 7)
    pull(ledger, 8, state="open")
    pull(ledger, 9, state="closed")
    job = claim(ledger)
    assert (job.org_id, job.repo_owner, job.repo_name, job.number, job.attempts) == ("o1", "acme", "widgets", 7, 1)
    assert claim(ledger) is None


def test_the_newest_merge_is_claimed_first(ledger):
    pull(ledger, 7, merged=MERGED - timedelta(days=3))
    pull(ledger, 8, merged=MERGED)
    assert [claim(ledger).number, claim(ledger).number] == [8, 7]


def test_a_claim_holds_its_lease_and_one_that_lapsed_is_taken_again(ledger):
    pull(ledger)
    assert claim(ledger).attempts == 1
    assert claim(ledger) is None
    lapse(ledger)
    assert claim(ledger).attempts == 2


def test_an_attribution_at_this_version_is_not_due_and_one_at_an_older_version_is(ledger):
    pull(ledger, 7)
    computed(ledger, 7)
    pull(ledger, 8, merged=MERGED - timedelta(days=60))
    computed(ledger, 8, version=pa.ATTRIBUTION_VERSION - 1)
    assert claim(ledger).number == 8
    assert claim(ledger) is None


def test_a_candidates_reference_newer_than_the_attribution_makes_a_recent_merge_due(ledger):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    pull(ledger, 7)
    computed(ledger, 7, at=NOW - timedelta(hours=1))
    reference(ledger, "s1", ["const a = 1"], finished=NOW - timedelta(hours=2))
    assert claim(ledger) is None, "the reference was there when the PR was matched"
    reference(ledger, "s1", [], finished=NOW - timedelta(minutes=5))
    assert claim(ledger).number == 7


def test_a_newer_reference_makes_no_pr_due_that_it_could_not_be_a_candidate_for(ledger):
    user(ledger, "u1", "octo@acme.com")
    user(ledger, "u2", "two@acme.com")
    session(ledger, "s-other-repo", "u1")
    session(ledger, "s-not-a-committer", "u2")
    session(ledger, "s-synthetic", "u1", synthetic="replay")
    session(ledger, "s-failed", "u1")
    pull(ledger, 7)
    computed(ledger, 7, at=NOW - timedelta(hours=1))
    reference(ledger, "s-other-repo", ["const a = 1"], repo=("acme", "gadgets"))
    reference(ledger, "s-not-a-committer", ["const a = 1"])
    reference(ledger, "s-synthetic", ["const a = 1"])
    reference(ledger, "s-failed", ["const a = 1"], status="failed")
    assert claim(ledger) is None


def test_a_newer_reference_makes_a_pr_due_at_any_merge_age_only_if_its_session_started_before_the_merge(ledger):
    """A session that started after the merge has no line that can claim the PR's (the timeline gate); one that
    started before may, however long ago that was: an old session's reference can come late (docs/internal/artifacts.md §5)."""
    user(ledger, "u1", "octo@acme.com")
    long_ago = NOW - timedelta(days=90)
    session(ledger, "s-after", "u1", started=long_ago + timedelta(days=1))
    pull(ledger, 7, merged=long_ago, commits_read=long_ago)
    computed(ledger, 7, at=long_ago + timedelta(days=2))
    reference(ledger, "s-after", ["const a = 1"])
    assert claim(ledger) is None
    session(ledger, "s-before", "u1", started=long_ago - timedelta(days=1))
    reference(ledger, "s-before", ["const a = 1"])
    assert claim(ledger).number == 7


@pytest.mark.parametrize(
    "identity, login, email",
    [
        (None, "someone", "Octo@Acme.com"),  # the sign-in email
        ("work@corp.com", "someone", "WORK@corp.com"),  # the profile's email
        ("OctoCat", "octocat", "x@y.z"),  # the profile's username, as GitHub resolved the commit's author
        ("octocat", None, "123+octocat@users.noreply.github.com"),  # in a noreply address
        ("octocat", None, "OctoCat@users.noreply.github.com"),  # the older noreply form
    ],
)
def test_a_newer_reference_of_each_way_a_committer_resolves_makes_the_pr_due(ledger, identity, login, email):
    """The claim's own reading of committer → user (in SQL) has to find every user `resolve_git_user` does, or a
    candidate's new reference would never be matched."""
    user(ledger, "u1", "octo@acme.com", identity)
    session(ledger, "s1", "u1")
    pull(ledger, 7, author="someone-else", commits=[(login, email)])
    computed(ledger, 7, at=NOW - timedelta(hours=1))
    reference(ledger, "s1", ["const a = 1"])
    assert claim(ledger).number == 7


def test_a_credited_sessions_newer_reference_makes_the_pr_due_even_with_no_lines_left_in_its_repo(ledger):
    """Enterprise re-attributes when a session's evidence is cleared too, so a ledger crediting it converges back."""
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    pull(ledger, 7)
    computed(ledger, 7, at=NOW - timedelta(hours=1))
    ledger.execute(
        "insert into pr_attribution_lines (org_id, repo_owner, repo_name, number, path, line_hash, side, session_id) "
        "values ('o1', 'acme', 'widgets', 7, 'src/a.ts', 'h', 'added', 's1')"
    )
    reference(ledger, "s1", [], status="failed")
    assert claim(ledger).number == 7


def test_a_credited_session_analysed_again_makes_the_pr_due_and_one_analysed_before_does_not(ledger):
    """The PR's block rows are the session's blocks, which the control plane's analysis writes. A re-analysis (or a
    first one, after the attribution ran) can move them without a new reference, so the PR is matched again,
    however long ago it merged: its cost would otherwise be read off blocks that are now other work."""
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    pull(ledger, 7, merged=NOW - timedelta(days=40))
    computed(ledger, 7, at=NOW - timedelta(hours=1))
    ledger.execute(
        "insert into pr_attribution_lines (org_id, repo_owner, repo_name, number, path, line_hash, side, session_id) "
        "values ('o1', 'acme', 'widgets', 7, 'src/a.ts', 'h', 'added', 's1')"
    )
    ledger.execute(
        "insert into session_analysis (org_id, session_id, version, analyzed_at) values ('o1', 's1', 1, %s)",
        (NOW - timedelta(hours=2),),
    )
    assert claim(ledger) is None
    ledger.execute("update session_analysis set analyzed_at = %s where session_id = 's1'", (NOW,))
    assert claim(ledger).number == 7


def test_a_merged_pr_waits_for_its_commits_and_reading_them_again_makes_it_due(ledger):
    """Its committers come from its commits, which the poll reads after it lists the PR (and perhaps a pass later):
    matched before they arrive, nobody resolves and the PR reads 0% AI, so it waits. Commits read after a match
    (new pushes, or the first read) make the PR due again."""
    pull(ledger, 7, commits_read=None)
    assert claim(ledger) is None, "its commits aren't read yet"
    ledger.execute("update pull_requests set commits_read_at = now() where number = 7")
    assert claim(ledger).number == 7

    pull(ledger, 8)
    computed(ledger, 8, at=NOW - timedelta(hours=1))
    assert claim(ledger) is None
    ledger.execute("update pull_requests set commits_read_at = now() where number = 8")
    assert claim(ledger).number == 8


def test_a_person_setting_the_identity_they_commit_under_makes_their_prs_due(ledger):
    """Commits under a personal email credit nobody until the person says it's theirs; their PRs are matched again
    then, however long ago they merged."""
    user(ledger, "u1", "octo@acme.com")
    pull(ledger, 7, commits=(("octocat", "octo@home.example"),), merged=NOW - timedelta(days=40))
    computed(ledger, 7, at=NOW - timedelta(hours=1))
    assert claim(ledger) is None
    ledger.execute("update users set commit_identity = 'octo@home.example', commit_identity_at = now() where id = 'u1'")
    assert claim(ledger).number == 7


def test_a_failure_spends_an_attempt_and_is_tried_again_once_its_lease_lapses_until_the_attempts_run_out(ledger):
    pull(ledger)
    for n in range(1, pdb.ATTEMPTS + 1):
        job = claim(ledger)
        assert job.attempts == n
        pdb.fail(ledger, job, "it broke", version=pa.ATTRIBUTION_VERSION)
        assert claim(ledger) is None, "a failure waits out its lease"
        lapse(ledger)
    assert claim(ledger) is None
    assert rollup(ledger)["error"] == "it broke"


def test_a_pr_that_used_up_its_attempts_is_tried_again_with_fresh_ones_under_a_new_version(ledger):
    """A fix that ships with a new ATTRIBUTION_VERSION reaches a PR the old code gave up on, as the analysis loop's
    giving up does: what gave up is this version, not the PR for good."""
    pull(ledger)
    for _ in range(pdb.ATTEMPTS):
        pdb.fail(ledger, claim(ledger), "it broke", version=pa.ATTRIBUTION_VERSION)
        lapse(ledger)
    assert claim(ledger) is None
    job = pdb.claim(ledger, pa.ATTRIBUTION_VERSION + 1)
    assert job is not None and job.attempts == 1


def test_waiting_for_the_mirror_spends_no_attempt(ledger):
    pull(ledger)
    for _ in range(pdb.ATTEMPTS + 1):
        job = claim(ledger)
        assert job.attempts == 1
        pdb.fail(ledger, job, "the mirror lacks it", spend=False, version=pa.ATTRIBUTION_VERSION)
        assert claim(ledger) is None
        lapse(ledger)
    assert rollup(ledger)["error"] == "the mirror lacks it"


# ---- the candidate slice of the references ----


def test_reference_lines_are_scoped_to_the_given_users_paths_and_repo(ledger):
    user(ledger, "u1", "octo@acme.com")
    user(ledger, "u2", "two@acme.com")
    session(ledger, "s1", "u1", started=BEFORE - timedelta(hours=3))
    session(ledger, "s2", "u2")
    reference(ledger, "s1", ["const a = 1"], ts=None)
    reference(ledger, "s1", ["const b = 2"], path="src/b.ts")
    reference(ledger, "s1", ["const c = 3"], repo=("acme", "gadgets"))
    reference(ledger, "s2", ["const a = 1"])
    hits = pdb.reference_lines(ledger, "o1", "acme", "widgets", ["u1"], ["src/a.ts"])
    assert [(h.session_id, h.user_id, h.path, h.line_hash, h.side) for h in hits] == [
        ("s1", "u1", "src/a.ts", line_hash("const a = 1"), "added")
    ]
    # No step time: the session's start feeds the timeline gate, as enterprise's `first_ts` fell back.
    assert hits[0].ts == BEFORE - timedelta(hours=3)


def test_a_line_none_of_the_sessions_own_steps_wrote_is_no_candidate(ledger):
    """A line git brought in (a pull, a merge, a checkout of someone's branch) is in the session's patch, but the
    session didn't write it: its start time would beat the real author's edit (docs/internal/artifacts.md §6)."""
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", ["const a = 1"], ts=None, step=None)
    reference(ledger, "s1", ["const b = 2"])
    hits = pdb.reference_lines(ledger, "o1", "acme", "widgets", ["u1"], ["src/a.ts"])
    assert [h.line_hash for h in hits] == [line_hash("const b = 2")]


def test_reference_lines_leave_out_synthetic_sessions_and_references_not_ok(ledger):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s-synthetic", "u1", synthetic="replay")
    session(ledger, "s-running", "u1")
    reference(ledger, "s-synthetic", ["const a = 1"])
    reference(ledger, "s-running", ["const a = 1"], status="running")
    assert pdb.reference_lines(ledger, "o1", "acme", "widgets", ["u1"], ["src/a.ts"]) == []


def test_a_reference_lines_block_is_its_calls(ledger):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    blocks(ledger, "s1", 3, {"toolu_1": 2})
    reference(ledger, "s1", ["const a = 1"], call_id="toolu_1")
    reference(ledger, "s1", ["const b = 2"], call_id="toolu_unmapped")
    reference(ledger, "s1", ["const c = 3"], ts=None)
    hits = pdb.reference_lines(ledger, "o1", "acme", "widgets", ["u1"], ["src/a.ts"])
    assert sorted((h.line_hash, h.block_idx) for h in hits) == sorted(
        [(line_hash("const a = 1"), 2), (line_hash("const b = 2"), None), (line_hash("const c = 3"), None)]
    )
    assert pdb.block_counts(ledger, "o1", ["s1", "s-none"]) == {"s1": 3}


# ---- the ledger, the rollup and the links ----


def test_the_ledger_and_rollup_are_written_whole_and_idempotently_counting_sides(ledger):
    pull(ledger)
    lines = [
        line(text="a", session_id="s1", user_id="u1"),
        line(text="b"),  # no session wrote it
        line(text="c", side="removed", session_id="s1", user_id="u1"),
    ]
    for _ in range(2):
        redue(ledger)
        job = claim(ledger)
        assert pdb.save(ledger, job, pdb.pull_request(ledger, job), pa.ATTRIBUTION_VERSION, lines, False, [])
    assert rollup(ledger) | {"computed_at": None} == {
        "version": pa.ATTRIBUTION_VERSION,
        "computed_at": None,
        "added_total": 2,
        "added_ai": 1,
        "removed_total": 1,
        "removed_ai": 1,
        "degraded": False,
        "attempts": 0,
        "error": None,
    }
    assert rollup(ledger)["computed_at"] == job.claimed_at
    assert ledger.execute("select count(*) from pr_attribution_lines where number = 7").fetchone() == (3,)


def test_a_recompute_that_drops_a_session_leaves_no_stale_claims(ledger):
    pull(ledger)
    job = claim(ledger)
    pr = pdb.pull_request(ledger, job)
    share = pdb.Share("s1", "u1", 1.0, True, [0])
    credited = [line(text="a", session_id="s1", user_id="u1", block_idx=0)]
    assert pdb.save(ledger, job, pr, pa.ATTRIBUTION_VERSION, credited, False, [share])
    redue(ledger)
    assert pdb.save(ledger, claim(ledger), pr, pa.ATTRIBUTION_VERSION + 1, [line(text="a")], True, [])
    assert rollup(ledger) | {"computed_at": None} == {
        "version": pa.ATTRIBUTION_VERSION + 1,
        "computed_at": None,
        "added_total": 1,
        "added_ai": 0,
        "removed_total": 0,
        "removed_ai": 0,
        "degraded": True,
        "attempts": 0,
        "error": None,
    }
    assert ledger.execute("select session_id from pr_attribution_lines").fetchall() == [(None,)]
    assert ledger.execute("select count(*) from session_artifacts").fetchone() == (0,)
    assert ledger.execute("select count(*) from block_artifacts").fetchone() == (0,)


def test_a_save_whose_claim_is_no_longer_its_own_writes_nothing(ledger):
    pull(ledger)
    stale = claim(ledger)
    pr = pdb.pull_request(ledger, stale)
    lapse(ledger)
    assert claim(ledger) is not None
    share = [pdb.Share("s1", "u1", 1.0, True, [0])]
    assert not pdb.save(ledger, stale, pr, pa.ATTRIBUTION_VERSION, [line(text="a")], False, share)
    assert rollup(ledger)["computed_at"] is None
    assert ledger.execute("select count(*) from pr_attribution_lines").fetchone() == (0,)
    assert ledger.execute("select count(*) from session_artifacts").fetchone() == (0,)


def test_block_rows_are_the_attributed_span_and_are_rewritten_on_recompute(ledger):
    pull(ledger)
    job = claim(ledger)
    pr = pdb.pull_request(ledger, job)
    assert pdb.save(ledger, job, pr, pa.ATTRIBUTION_VERSION, [], False, [pdb.Share("s1", "u1", 0.5, True, [2, 3, 4])])

    def held():
        return ledger.execute(
            "select block_idx, role, source, confidence, producer from block_artifacts "
            "where session_id = 's1' and artifact_id = %s order by block_idx",
            (PR7,),
        ).fetchall()

    assert held() == [(b, "contributed", "derived", None, "pr-attribution") for b in (2, 3, 4)]
    link = ledger.execute(
        "select role, source, confidence, producer from session_artifacts where session_id = 's1' and artifact_id = %s",
        (PR7,),
    ).fetchall()
    assert link == [("edited", "derived", 0.5, "pr-attribution")]
    redue(ledger)
    assert pdb.save(
        ledger, claim(ledger), pr, pa.ATTRIBUTION_VERSION, [], False, [pdb.Share("s1", "u1", 0.5, True, [5, 6])]
    )
    assert [b for b, *_ in held()] == [5, 6]


def test_another_producers_rows_are_never_touched(ledger):
    pull(ledger)
    ledger.execute(
        "insert into session_artifacts (org_id, session_id, artifact_id, role, source, producer) "
        "values ('o1', 's1', %s, 'created', 'explicit', 'outcomes-git')",
        (PR7,),
    )
    ledger.execute(
        "insert into block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, producer) "
        "values ('o1', 's1', 0, %s, 'contributed', 'explicit', 'outcomes-git')",
        (PR7,),
    )
    job = claim(ledger)
    assert pdb.save(ledger, job, pdb.pull_request(ledger, job), pa.ATTRIBUTION_VERSION, [], False, [])
    assert ledger.execute("select producer from session_artifacts").fetchall() == [("outcomes-git",)]
    assert ledger.execute("select producer from block_artifacts").fetchall() == [("outcomes-git",)]
    assert pdb.explicit(ledger, "o1", PR7) == {"s1"}


def test_the_pr_artifact_is_made_from_its_record_when_a_session_is_credited(ledger):
    pull(ledger, head="h" * 40, base_sha="b" * 40)
    job = claim(ledger)
    pr = pdb.pull_request(ledger, job)
    assert pdb.save(ledger, job, pr, pa.ATTRIBUTION_VERSION, [], False, [pdb.Share("s1", "u1", 1.0, True, [])])
    row = ledger.execute(
        "select kind, repo, ident, external_id, source, title, owner, status, created_at, completed_at, producer "
        "from artifacts where org_id = 'o1' and id = %s",
        (PR7,),
    ).fetchone()
    assert row == (
        "pr",
        "acme/widgets",
        "7",
        "https://github.com/acme/widgets/pull/7",
        "github",
        "PR 7",
        "octocat",
        "merged",
        MERGED - timedelta(days=2),
        MERGED,
        "pr-attribution",
    )


def test_the_pr_artifact_the_poll_made_keeps_its_fields(ledger):
    pull(ledger)
    ledger.execute(
        "insert into artifacts (org_id, id, kind, repo, ident, title, owner, status, producer) "
        "values ('o1', %s, 'pr', 'acme/widgets', '7', 'Its own title', 'octocat', 'open', 'github-poll')",
        (PR7,),
    )
    job = claim(ledger)
    assert pdb.save(
        ledger,
        job,
        pdb.pull_request(ledger, job),
        pa.ATTRIBUTION_VERSION,
        [],
        False,
        [pdb.Share("s1", "u1", 1.0, True, [])],
    )
    assert ledger.execute("select title, status, completed_at, producer from artifacts").fetchone() == (
        "Its own title",
        "merged",
        MERGED,
        "github-poll",
    )


def test_content_match_outranks_the_tool_call_fill_on_a_block_and_the_lower_pr_wins_a_tie(ledger):
    """Enterprise reconciled each write (`reconcileBlockArtifact`); here each writer keeps its own rows and
    `block_artifacts_resolved` decides, so the outcome must not depend on the order the PRs are attributed in."""
    pull(ledger, 1)
    pull(ledger, 7, merged=MERGED - timedelta(hours=1))
    pull(ledger, 9)
    ledger.execute(
        "insert into artifacts (org_id, id, kind, repo, ident, status) "
        "values ('o1', 'pr:acme/widgets:1', 'pr', 'acme/widgets', '1', 'merged')"
    )
    ledger.execute(
        "insert into block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, producer) "
        "values ('o1', 's1', 0, 'pr:acme/widgets:1', 'contributed', 'explicit', 'outcomes-git')"
    )
    jobs = {}
    while (job := claim(ledger)) is not None:
        jobs[job.number] = job
    share = [pdb.Share("s1", "u1", 1.0, True, [0])]

    def held():
        return ledger.execute(
            "select artifact_id, producer from block_artifacts_resolved where session_id = 's1' and block_idx = 0"
        ).fetchall()

    assert pdb.save(ledger, jobs[9], pdb.pull_request(ledger, jobs[9]), pa.ATTRIBUTION_VERSION, [], False, share)
    assert held() == [("pr:acme/widgets:9", "pr-attribution")]
    assert pdb.save(ledger, jobs[7], pdb.pull_request(ledger, jobs[7]), pa.ATTRIBUTION_VERSION, [], False, share)
    assert held() == [("pr:acme/widgets:7", "pr-attribution")]
    redue(ledger, 9)
    again = claim(ledger)
    assert pdb.save(ledger, again, pdb.pull_request(ledger, again), pa.ATTRIBUTION_VERSION, [], False, share)
    assert held() == [("pr:acme/widgets:7", "pr-attribution")]
