"""Content match (docs/internal/artifacts.md §6): a merged PR's lines, read from the organization's mirror, matched against
the references of its committers' sessions. Net-new lines and base containment, removal credit, exclusive assignment
with the author first, the iterated evidence floor and the inferred-link threshold, the timeline gate, and the block
cluster rule. Ported from enterprise's `apps/worker/src/pr-attribution.test.ts`, with a real git repo as the mirror in
place of its fake GitHub API, and the committer → user cases of `packages/store/src/pr-attribution.test.ts`."""

import os
import shutil
import subprocess
from datetime import timedelta

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_pr_attribution_db import (
    BEFORE,
    MERGED,
    PR7,
    blocks,
    ledger,  # noqa: F401
    pull,
    reference,
    rollup,
    session,
    user,
)
from tuneloop_mining import pr_attribution as pa
from tuneloop_mining import pr_attribution_db as pdb
from tuneloop_mining.lines import line_hash
from tuneloop_mining.mirror import Mirrors

db_test = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")

FOUR_LINES = ["const alpha = 1", "const beta = 2", "const gamma = 3", "const delta = 4"]


# ---- the block cluster rule ----


def span(lo, hi):
    return list(range(lo, hi + 1))


def test_attribute_blocks_is_empty_for_no_matches_and_the_single_block_for_one():
    assert pa.attribute_blocks([], 100) == []
    assert pa.attribute_blocks([42], 100) == [42]


def test_attribute_blocks_fills_the_cluster_span_including_internal_gaps_and_drops_far_outliers():
    # In a 350-block session the gap is 35, so 324 (222 past 102) is an outlier; 51 and 73 are filled.
    matched = [*span(35, 50), *span(52, 72), *span(74, 102), 324]
    assert pa.attribute_blocks(matched, 350) == span(35, 102)


def test_attribute_blocks_keeps_the_run_with_the_most_matched_blocks_when_two_clusters_are_far_apart():
    assert pa.attribute_blocks([*span(10, 14), *span(200, 220)], 300) == span(200, 220)  # gap 30


def test_attribute_blocks_scales_the_gap_to_the_sessions_size():
    # 5 blocks: gap 2. 0 and 2 are one run (1 filled); 0 and 3 are two runs of one, and the earliest wins the tie.
    assert pa.attribute_blocks([0, 2], 5) == [0, 1, 2]
    assert pa.attribute_blocks([0, 3], 5) == [0]


# ---- the diff ----


def test_parse_unified_diff_keeps_changed_lines_whose_content_starts_with_plus_plus_or_minus_minus():
    diff = "\n".join(
        [
            "diff --git a/q.sql b/q.sql",
            "index abc1234..def5678 100644",
            "--- a/q.sql",
            "+++ b/q.sql",
            "@@ -1,3 +1,3 @@",
            "--- fetch users",
            "-SELECT 1;",
            "+++count;",
            "+SELECT 2;",
        ]
    )
    assert pa.parse_unified_diff(diff) == [
        pa.DiffFile("q.sql", ["++count;", "SELECT 2;"], ["-- fetch users", "SELECT 1;"], "abc1234")
    ]


def test_parse_unified_diff_skips_real_headers_including_dev_null_on_create_and_delete():
    diff = "\n".join(
        [
            "diff --git a/gone.ts b/gone.ts",
            "index 1111111..0000000 100644",
            "--- a/gone.ts",
            "+++ /dev/null",
            "@@ -1 +0,0 @@",
            "-const dead = 1",
            "diff --git a/new.ts b/new.ts",
            "index 0000000..2222222 100644",
            "--- /dev/null",
            "+++ b/new.ts",
            "@@ -0,0 +1 @@",
            "+const born = 1",
        ]
    )
    assert pa.parse_unified_diff(diff) == [pa.DiffFile("new.ts", ["const born = 1"], [], "0000000")]


def test_parse_unified_diff_drops_the_tab_git_ends_a_path_holding_a_space_with():
    """git ends a `---`/`+++` path that holds a space with a tab, for patch(1); the path is the name before it."""
    diff = "\n".join(
        ["diff --git a/my file.ts b/my file.ts", "--- /dev/null", "+++ b/my file.ts\t", "@@ -0,0 +1 @@", "+x"]
    )
    assert [f.path for f in pa.parse_unified_diff(diff)] == ["my file.ts"]


# ---- committer → user ----


def test_committers_resolve_through_each_way_a_user_commits_and_unknown_ones_to_no_one():
    users = [
        pdb.User("u1", "dev@acme.com", "octocat"),  # a username: the login GitHub resolved, any case
        pdb.User("u2", "two@acme.com", "Work@Corp.com"),  # an email, in place of the sign-in one
        pdb.User("u3", "three@acme.com", None),  # the sign-in email
        pdb.User("u4", "four@acme.com", "shipit"),  # a username, in a noreply address
        pdb.User("u5", "five@acme.com", "  "),  # blank: the sign-in email
        pdb.User("u6", "old@acme.com", "oldform"),  # the older noreply form
    ]
    found = pa.resolve_committers(
        users,
        [
            ("OCTOCAT", "unknown@nowhere.com"),
            (None, "work@corp.com"),
            (None, "THREE@acme.com"),
            (None, "999+shipit@users.noreply.github.com"),
            ("stranger", "five@acme.com"),
            (None, "OldForm@users.noreply.github.com"),
            (None, "stranger@else.com"),
            (None, None),
        ],
    )
    assert found == {"u1", "u2", "u3", "u4", "u5", "u6"}


def test_a_profile_identity_replaces_the_sign_in_email():
    users = [pdb.User("u1", "dev@acme.com", "dev@home.org")]
    assert pa.resolve_git_user(users, None, "dev@acme.com") is None
    assert pa.resolve_git_user(users, None, "Dev@Home.org") == "u1"


def test_a_login_outranks_an_email_as_enterprise_tries_them():
    users = [pdb.User("u1", "dev@acme.com", None), pdb.User("u2", "two@acme.com", "octocat")]
    assert pa.resolve_git_user(users, "octocat", "dev@acme.com") == "u2"


def test_the_pr_author_is_paired_with_an_email_of_their_own_commits():
    pr = pdb.PullRequest("o1", "acme", "widgets", 7, PR7, "t", "merged", author_login="octocat")
    commits = [
        pdb.Commit("a" * 40, "someone", "someone@acme.com", "web-flow", "noreply@github.com"),
        pdb.Commit("b" * 40, "octocat", "octo@acme.com", "web-flow", "noreply@github.com"),
    ]
    identities, author = pa.committers(pr, commits)
    assert author == ("octocat", "octo@acme.com")
    assert identities == [
        ("someone", "someone@acme.com"),
        ("web-flow", "noreply@github.com"),
        ("octocat", "octo@acme.com"),
        ("web-flow", "noreply@github.com"),
        ("octocat", "octo@acme.com"),
    ]


# ---- the job, against a real mirror ----


def git(d, *a, when=None):
    date = f"@{int((when or BEFORE).timestamp())} +0000"
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "dev",
        "GIT_AUTHOR_EMAIL": "dev@acme.com",
        "GIT_COMMITTER_NAME": "dev",
        "GIT_COMMITTER_EMAIL": "dev@acme.com",
        "GIT_AUTHOR_DATE": date,
        "GIT_COMMITTER_DATE": date,
    }
    return subprocess.run(["git", "-C", str(d), *a], capture_output=True, text=True, check=True, env=env).stdout.strip()


class Repo:
    """acme/widgets: a working copy standing in for GitHub's repo, and the organization's mirror of it, cloned
    `--mirror` with each PR's head under `refs/pull/<n>/head` as a sync fetches them."""

    def __init__(self, root):
        self.dir = root / "widgets"
        self.dir.mkdir()
        git(self.dir, "init", "-q", "-b", "main")
        self.mirrors = Mirrors(root / "mirrors", "o1")

    def commit(self, files, when, message="change"):
        """Each file written with its lines (None: deleted), committed at `when`."""
        for path, lines in files.items():
            f = self.dir / path
            if lines is None:
                f.unlink()
                continue
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text("".join(f"{line}\n" for line in lines))
        git(self.dir, "add", "-A", when=when)
        git(self.dir, "commit", "-q", "--allow-empty", "-m", message, when=when)
        return git(self.dir, "rev-parse", "HEAD")

    def publish(self, pulls):
        path = self.mirrors.at("acme/widgets").path
        shutil.rmtree(path, ignore_errors=True)
        path.parent.mkdir(parents=True, exist_ok=True)
        git(path.parent, "clone", "-q", "--mirror", str(self.dir), str(path))
        for number, sha in pulls.items():
            git(path, "update-ref", f"refs/pull/{number}/head", sha)

    def merged(self, base, head, *, number=7, renames=()):
        """A PR from `feature` onto `main`, merged with a merge commit: `base` is main's files, `head` what the PR
        leaves them as; each (old, new) of `renames` moved first. Returns (head, base commit): main's tip as the PR
        merged, which GitHub records as its `base.sha`."""
        self.commit({"README.md": ["widgets"], **base}, MERGED - timedelta(days=3))
        git(self.dir, "checkout", "-q", "-b", "feature")
        for old, new in renames:
            git(self.dir, "mv", old, new)
        tip = self.commit(head, MERGED - timedelta(days=1))
        git(self.dir, "checkout", "-q", "main")
        onto = git(self.dir, "rev-parse", "HEAD")
        git(self.dir, "merge", "-q", "--no-ff", "-m", "Merge feature", "feature", when=MERGED)
        self.publish({number: tip})
        return tip, onto


@pytest.fixture
def repo(tmp_path):
    return Repo(tmp_path)


def attribute(c, repo, number=7):
    job = pdb.claim(c, pa.ATTRIBUTION_VERSION)
    assert job is not None and job.number == number
    return pa.attribute_one(c, job, lambda org: repo.mirrors)


def again(c, repo, number=7):
    """Attributed again, as a new ATTRIBUTION_VERSION would have it."""
    c.execute("update pr_attributions set version = 0 where number = %s", (number,))
    return attribute(c, repo, number)


def credited(c, number=7):
    rows = c.execute(
        "select distinct session_id from pr_attribution_lines where number = %s and session_id is not null "
        "order by session_id",
        (number,),
    ).fetchall()
    return [r[0] for r in rows]


def links(c):
    return c.execute(
        "select session_id, role, source, confidence, producer from session_artifacts "
        "where producer = 'pr-attribution' order by session_id"
    ).fetchall()


def ai(c, number=7):
    r = rollup(c, number)
    return {k: r[k] for k in ("added_total", "added_ai", "removed_total", "removed_ai", "degraded")}


def merged_pr(c, repo, base, head, *, number=7, author="octocat", commits=(("octocat", "octo@acme.com"),), **kw):
    tip, onto = repo.merged(base, head, number=number, **kw)
    pull(c, number, author=author, head=tip, base_sha=onto, commits=commits)
    return tip, onto


@db_test
def test_a_clean_case_end_to_end_writes_the_ledger_rollup_link_and_artifact(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", FOUR_LINES)
    merged_pr(ledger, repo, {}, {"src/a.ts": [*FOUR_LINES, "const human = 9"]})
    line = attribute(ledger, repo)
    assert "4/5 lines across 1 session" in line
    assert ai(ledger) == {"added_total": 5, "added_ai": 4, "removed_total": 0, "removed_ai": 0, "degraded": False}
    assert rollup(ledger)["version"] == pa.ATTRIBUTION_VERSION
    [(sid, role, source, confidence, producer)] = links(ledger)
    assert (sid, role, source, producer) == ("s1", "edited", "derived", "pr-attribution")
    assert confidence == pytest.approx(0.8)
    assert ledger.execute("select status, producer from artifacts where id = %s", (PR7,)).fetchone() == (
        "merged",
        "pr-attribution",
    )


@db_test
def test_a_session_whose_edits_were_python_heredocs_is_credited_on_a_pr_opened_by_hand(ledger, repo):
    """docs/internal/artifacts.md §10's red→green pair. The session made its changes with `python3 - <<EOF` scripts, so no
    edit tool's input holds its lines, and its developer opened and merged the PR by hand, so no tool call links it:
    enterprise's index would credit nobody. Its reference holds the lines, each pointing to the shell call that wrote
    it, so content match credits the session, its AI% counts them, and the call's block is charged to the PR."""
    script = ["def parse(raw):", "    fields = raw.split(',')", "    return [f.strip() for f in fields]"]
    user(ledger, "u1", "dev@acme.com")
    session(ledger, "s1", "u1")
    blocks(ledger, "s1", 4, {"toolu_python_heredoc": 2})
    reference(ledger, "s1", script, path="widgets/parse.py", call_id="toolu_python_heredoc")
    merged_pr(
        ledger,
        repo,
        {},
        {"widgets/parse.py": [*script, "", "def unused():", "    pass"]},
        author="devlogin",
        commits=[("devlogin", "dev@acme.com")],
    )
    attribute(ledger, repo)
    assert ai(ledger) == {"added_total": 5, "added_ai": 3, "removed_total": 0, "removed_ai": 0, "degraded": False}
    assert [(s, r, src, p) for s, r, src, _, p in links(ledger)] == [("s1", "edited", "derived", "pr-attribution")]
    assert ledger.execute("select distinct block_idx from pr_attribution_lines where session_id = 's1'").fetchall() == [
        (2,)
    ]
    assert ledger.execute(
        "select session_id, block_idx, artifact_id, producer from block_artifacts_resolved"
    ).fetchall() == [("s1", 2, PR7, "pr-attribution")]


@db_test
def test_block_rows_are_the_attributed_cluster_with_an_outlier_block_dropped(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    # 6 blocks: gap max(2, ceil(0.6)) = 2. Three lines in blocks 1-2, a straggler in block 5.
    blocks(ledger, "s1", 6, {"c1": 1, "c2": 2, "c5": 5})
    reference(ledger, "s1", FOUR_LINES[:1], call_id="c1")
    reference(ledger, "s1", FOUR_LINES[1:3], call_id="c2")
    reference(ledger, "s1", FOUR_LINES[3:], call_id="c5")
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES})
    attribute(ledger, repo)
    held = ledger.execute(
        "select block_idx from block_artifacts where session_id = 's1' and artifact_id = %s order by block_idx",
        (PR7,),
    ).fetchall()
    assert [b for (b,) in held] == [1, 2]


@db_test
def test_base_containment_a_line_that_existed_at_the_base_earns_nobody_credit(ledger, repo):
    moved = "const moved = 42"
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", [moved, *FOUR_LINES])
    base = [moved, "unrelated old content"]
    merged_pr(ledger, repo, {"src/a.ts": base}, {"src/a.ts": [*base, moved, *FOUR_LINES]})
    attribute(ledger, repo)
    # The copied line is out of the numerator and the denominator.
    assert ai(ledger) == {"added_total": 4, "added_ai": 4, "removed_total": 0, "removed_ai": 0, "degraded": False}


@db_test
def test_base_containment_reads_a_renamed_files_base_under_its_old_name(ledger, repo):
    """Enterprise read a base by its path at the base ref, and a renamed file had none there: it degraded. The
    mirror reads the diff's own pre-image blob."""
    old = "const kept = 0"
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", FOUR_LINES, path="src/b.ts")
    base = [f"const old{i} = {i}" for i in range(8)]
    merged_pr(
        ledger,
        repo,
        {"src/a.ts": [*base, old]},
        {"src/b.ts": [*base, old, old, *FOUR_LINES]},
        renames=[("src/a.ts", "src/b.ts")],
    )
    attribute(ledger, repo)
    assert ai(ledger) == {"added_total": 4, "added_ai": 4, "removed_total": 0, "removed_ai": 0, "degraded": False}


@db_test
def test_a_pr_with_no_base_commit_recorded_reads_its_base_branch_as_it_opened_and_is_marked_degraded(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", FOUR_LINES)
    base = ["const moved = 42"]
    tip, _ = repo.merged({"src/a.ts": base}, {"src/a.ts": [*base, "const moved = 42", *FOUR_LINES]})
    pull(ledger, head=tip, base_sha=None)
    attribute(ledger, repo)
    assert ai(ledger) == {"added_total": 4, "added_ai": 4, "removed_total": 0, "removed_ai": 0, "degraded": True}


@db_test
def test_a_squash_merge_reads_the_same_lines_as_its_pr(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", FOUR_LINES)
    repo.commit({"README.md": ["widgets"]}, MERGED - timedelta(days=3))
    git(repo.dir, "checkout", "-q", "-b", "feature")
    repo.commit({"src/a.ts": FOUR_LINES[:2]}, MERGED - timedelta(days=2))
    tip = repo.commit({"src/a.ts": FOUR_LINES}, MERGED - timedelta(days=1))
    git(repo.dir, "checkout", "-q", "main")
    repo.commit({"NEWS.md": ["main moved on"]}, MERGED - timedelta(hours=12))
    onto = git(repo.dir, "rev-parse", "HEAD")
    git(repo.dir, "merge", "-q", "--squash", "feature")
    repo.commit({}, MERGED, "Squashed")
    repo.publish({7: tip})
    pull(ledger, head=tip, base_sha=onto)
    attribute(ledger, repo)
    assert ai(ledger) == {"added_total": 4, "added_ai": 4, "removed_total": 0, "removed_ai": 0, "degraded": False}


@db_test
def test_a_branch_that_took_main_in_after_opening_counts_none_of_mains_lines(ledger, repo):
    """Main gained a file after the PR opened, and the branch merged main in. Diffed from its base commit (GitHub's
    `base.sha`), the PR is its own four lines; from the base branch as it stood at opening, main's would count too."""
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", FOUR_LINES)
    repo.commit({"README.md": ["widgets"]}, MERGED - timedelta(days=3))
    git(repo.dir, "checkout", "-q", "-b", "feature")
    repo.commit({"src/a.ts": FOUR_LINES}, MERGED - timedelta(days=2))
    git(repo.dir, "checkout", "-q", "main")
    onto = repo.commit({"src/b.ts": ["const b = 1", "const c = 2", "const d = 3"]}, MERGED - timedelta(hours=36))
    git(repo.dir, "checkout", "-q", "feature")
    git(repo.dir, "merge", "-q", "--no-ff", "-m", "Take main in", "main", when=MERGED - timedelta(days=1))
    tip = git(repo.dir, "rev-parse", "HEAD")
    git(repo.dir, "checkout", "-q", "main")
    git(repo.dir, "merge", "-q", "--no-ff", "-m", "Merge feature", "feature", when=MERGED)
    repo.publish({7: tip})
    pull(ledger, head=tip, base_sha=onto, opened=MERGED - timedelta(days=2))
    attribute(ledger, repo)
    assert ai(ledger) == {"added_total": 4, "added_ai": 4, "removed_total": 0, "removed_ai": 0, "degraded": False}


@db_test
def test_the_diff_is_read_the_same_whatever_the_mirrors_git_config_says_of_prefixes(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", FOUR_LINES, path="src/my widget.ts")
    merged_pr(ledger, repo, {}, {"src/my widget.ts": FOUR_LINES})
    git(repo.mirrors.at("acme/widgets").path, "config", "diff.noprefix", "true")
    attribute(ledger, repo)
    assert ai(ledger)["added_ai"] == 4


@db_test
def test_the_timeline_gate_an_edit_at_or_after_the_merge_cannot_claim_the_line(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", FOUR_LINES, ts=MERGED)
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES})
    attribute(ledger, repo)
    assert ai(ledger)["added_ai"] == 0


@db_test
def test_the_timeline_gate_keeps_an_unknown_time_and_falls_back_to_the_sessions_start(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    user(ledger, "u2", "two@acme.com", "twologin")
    session(ledger, "s-unknown", "u1", started=None)
    session(ledger, "s-started-after", "u2", started=MERGED + timedelta(hours=1))
    reference(ledger, "s-unknown", FOUR_LINES[:3], ts=None)
    reference(ledger, "s-started-after", FOUR_LINES, ts=None)
    commits = [("octocat", "octo@acme.com"), ("twologin", "two@acme.com")]
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES}, commits=commits)
    attribute(ledger, repo)
    assert credited(ledger) == ["s-unknown"]
    assert ai(ledger)["added_ai"] == 3


@db_test
def test_a_session_that_only_pulled_the_lines_in_gets_none_of_them_however_early_it_started(ledger, repo):
    """The writer's session started after the puller's, so the puller's start would win the earliest edit; but no step
    of the puller's wrote them (git did), so they are the writer's."""
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s-puller", "u1", started=BEFORE - timedelta(days=1))
    session(ledger, "s-writer", "u1", started=BEFORE - timedelta(hours=1))
    reference(ledger, "s-puller", FOUR_LINES, ts=None, step=None)
    reference(ledger, "s-writer", FOUR_LINES[:3], ts=BEFORE)
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES})
    attribute(ledger, repo)
    assert credited(ledger) == ["s-writer"]
    assert ai(ledger)["added_ai"] == 3


@db_test
def test_exclusive_assignment_the_pr_author_beats_an_earlier_non_author_session(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    user(ledger, "u2", "two@acme.com", "twologin")
    session(ledger, "s-author", "u1")
    session(ledger, "s-other", "u2")
    reference(ledger, "s-author", FOUR_LINES, ts=BEFORE + timedelta(hours=1))
    reference(ledger, "s-other", FOUR_LINES, ts=BEFORE)
    commits = [("octocat", "octo@acme.com"), ("twologin", "two@acme.com")]
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES}, commits=commits)
    attribute(ledger, repo)
    assert credited(ledger) == ["s-author"]


@db_test
def test_exclusive_assignment_without_the_author_goes_to_the_earliest_edit_then_the_session_id(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    user(ledger, "u2", "two@acme.com", "twologin")
    session(ledger, "s-b", "u1")
    session(ledger, "s-a", "u2")
    session(ledger, "s-c", "u2")
    reference(ledger, "s-b", FOUR_LINES, ts=BEFORE - timedelta(hours=1))
    reference(ledger, "s-a", FOUR_LINES, ts=BEFORE)
    reference(ledger, "s-c", FOUR_LINES, ts=BEFORE - timedelta(hours=1))
    commits = [("octocat", "octo@acme.com"), ("twologin", "two@acme.com")]
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES}, author="someone-else", commits=commits)
    attribute(ledger, repo)
    assert credited(ledger) == ["s-b"]


@db_test
def test_the_iterated_evidence_floor_reflows_a_pruned_sessions_lines_to_the_runner_up(ledger, repo):
    """The author's session wrote 2 of the 4 lines, which can never reach the floor; it must not starve the session
    that wrote all 4."""
    user(ledger, "u1", "octo@acme.com")
    user(ledger, "u2", "two@acme.com", "twologin")
    session(ledger, "s1", "u1")
    session(ledger, "s2", "u2")
    reference(ledger, "s1", FOUR_LINES[:2], ts=BEFORE)
    reference(ledger, "s2", FOUR_LINES, ts=BEFORE + timedelta(hours=1))
    commits = [("octocat", "octo@acme.com"), ("twologin", "two@acme.com")]
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES}, commits=commits)
    attribute(ledger, repo)
    rows = ledger.execute("select session_id from pr_attribution_lines where session_id is not null").fetchall()
    assert sorted(rows) == [("s2",)] * 4


def test_an_author_session_that_can_never_reach_the_floor_is_pruned_before_it_starves_the_one_that_can():
    """The author's session wrote 2 of the 3 lines another session wrote all of. Taken by rank alone, the author wins
    its 2, the other is left with 1 and pruned first as the weakest, and then the author goes too: nobody. Pruned up
    front for having only 2 candidacies, the author leaves all 3 to the session that wrote them."""
    t = [f"const l{i} = {i}" for i in range(3)]
    hits = [
        *[pdb.Hit("s-author", "author", "a.ts", line_hash(t[i]), "added", BEFORE, None) for i in (0, 1)],
        *[pdb.Hit("s-other", "u2", "a.ts", line_hash(t[i]), "added", BEFORE, None) for i in (0, 1, 2)],
    ]
    assigned = pa.assign_lines([("a.ts", x, "added") for x in t], hits, "author", MERGED)
    assert [a.session_id for a in assigned] == ["s-other"] * 3


def test_the_iterated_floor_prunes_one_weakest_session_a_round_so_a_runner_up_can_be_lifted_over_it():
    """None of the three is under the floor up front. The author's s1 wins the lines it shares; s2 then holds 2 and
    s3 holds 1, both under it. Pruned together, both would lose their lines. Pruned weakest first, s3 goes, its line
    flows to s2, and s2 stands with 3."""
    t = [f"const l{i} = {i}" for i in range(6)]
    at = lambda minutes: BEFORE + timedelta(minutes=minutes)
    hit = lambda sid, uid, i, minutes: pdb.Hit(sid, uid, "a.ts", line_hash(t[i]), "added", at(minutes), None)
    hits = [
        *[hit("s1", "author", i, 0) for i in (0, 1, 2)],
        *[hit("s2", "u2", i, 20) for i in (0, 3, 4, 5)],
        *[hit("s3", "u3", i, 10) for i in (0, 1, 5)],
    ]
    assigned = pa.assign_lines([("a.ts", x, "added") for x in t], hits, "author", MERGED)
    assert [a.session_id for a in assigned] == ["s1", "s1", "s1", "s2", "s2", "s2"]
    assert [a.edit_ts for a in assigned] == [at(0)] * 3 + [at(20)] * 3


@db_test
def test_the_evidence_floor_ignores_reference_lines_the_pr_does_not_contain(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", [FOUR_LINES[0], *[f"const elsewhere{i} = {i}" for i in range(5)]])
    merged_pr(ledger, repo, {}, {"src/a.ts": [*FOUR_LINES, "const more1 = 1", "const more2 = 2"]})
    attribute(ledger, repo)
    assert ai(ledger)["added_total"] == 6
    assert ai(ledger)["added_ai"] == 0


@db_test
def test_deletions_are_credited_agent_removed_lines_count_on_their_side(ledger, repo):
    dead = ["const dead1 = 0", "const dead2 = 0", "const dead3 = 0"]
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", dead, side="removed")
    merged_pr(
        ledger, repo, {"src/a.ts": ["const first = 1", *dead]}, {"src/a.ts": ["const first = 1", "const kept = 1"]}
    )
    attribute(ledger, repo)
    assert ai(ledger) == {"added_total": 1, "added_ai": 0, "removed_total": 3, "removed_ai": 3, "degraded": False}


@db_test
def test_generated_files_are_left_out(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", FOUR_LINES)
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES, "package-lock.json": ['"lockfileVersion": 3']})
    attribute(ledger, repo)
    assert ai(ledger)["added_total"] == 4


@db_test
def test_a_pr_the_mirror_lacks_fails_clearly_writes_nothing_and_is_tried_again_later(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", FOUR_LINES)
    tip, onto = repo.merged({}, {"src/a.ts": FOUR_LINES})
    pull(ledger, head="f" * 40, base_sha=onto)
    line = attribute(ledger, repo)
    assert "the mirror of acme/widgets lacks" in line
    r = rollup(ledger)
    assert r["computed_at"] is None and r["attempts"] == 0 and "lacks" in r["error"]
    assert ledger.execute("select count(*) from pr_attribution_lines").fetchone() == (0,)
    assert pdb.claim(ledger, pa.ATTRIBUTION_VERSION) is None, "it waits out its lease"

    ledger.execute("update pull_requests set head_sha = %s", (tip,))
    ledger.execute("update pr_attributions set claimed_at = claimed_at - interval '1 day'")
    attribute(ledger, repo)
    assert ai(ledger)["added_ai"] == 4
    assert rollup(ledger)["error"] is None


@db_test
def test_a_base_commit_the_mirror_lacks_waits_for_the_next_sync(ledger, repo):
    tip, _ = repo.merged({}, {"src/a.ts": FOUR_LINES})
    pull(ledger, head=tip, base_sha="e" * 40)
    assert "lacks its base commit" in attribute(ledger, repo)
    assert rollup(ledger)["computed_at"] is None


@db_test
def test_a_repo_with_no_mirror_waits_for_one(ledger, repo):
    pull(ledger, head="f" * 40, base_sha="e" * 40)
    assert "no mirror of acme/widgets" in attribute(ledger, repo)


@db_test
def test_a_recompute_converges_a_reference_with_the_lines_gone_drops_the_link(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    blocks(ledger, "s1", 2, {"c1": 1})
    reference(ledger, "s1", FOUR_LINES, call_id="c1")
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES})
    attribute(ledger, repo)
    assert len(links(ledger)) == 1
    ledger.execute("delete from session_reference_lines where session_id = 's1'")
    reference(ledger, "s1", [])  # remade, finished now
    attribute(ledger, repo)
    assert links(ledger) == []
    assert ledger.execute("select count(*) from block_artifacts").fetchone() == (0,)
    assert ai(ledger)["added_total"] == 4 and ai(ledger)["added_ai"] == 0


@db_test
@pytest.mark.parametrize("role", ["created", "reviewed"])
def test_a_tool_call_link_keeps_a_share_below_the_threshold_where_an_inferred_one_would_not(ledger, repo, role):
    mine = ["const mine1 = 1", "const mine2 = 2", "const mine3 = 3"]
    rest = [f"const filler{i} = {i}" for i in range(37)]
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", mine)
    merged_pr(ledger, repo, {}, {"src/a.ts": [*mine, *rest]})
    # Inferred: 3 of 40 lines is 0.075, under CONF_THRESHOLD. The ledger keeps the lines regardless.
    attribute(ledger, repo)
    assert links(ledger) == []
    assert ai(ledger)["added_ai"] == 3

    ledger.execute(
        "insert into session_artifacts (org_id, session_id, artifact_id, role, source, producer) "
        "values ('o1', 's1', %s, %s, 'explicit', 'outcomes-git')",
        (PR7, role),
    )
    again(ledger, repo)
    [(sid, *_, confidence, _)] = links(ledger)
    assert sid == "s1" and confidence == pytest.approx(0.075)


@db_test
def test_a_committer_nobody_resolves_adds_no_candidates(ledger, repo):
    user(ledger, "u1", "dev@acme.com")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", FOUR_LINES)
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES}, author="dev", commits=[("dev", "dev@personal.example")])
    attribute(ledger, repo)
    assert ai(ledger)["added_ai"] == 0
    assert credited(ledger) == []


@db_test
def test_a_profile_identity_brings_in_a_developer_who_commits_under_another_email(ledger, repo):
    user(ledger, "u1", "dev@acme.com", "dev@personal.example")
    session(ledger, "s1", "u1")
    reference(ledger, "s1", FOUR_LINES)
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES}, author="dev", commits=[("dev", "dev@personal.example")])
    attribute(ledger, repo)
    assert credited(ledger) == ["s1"]


@db_test
def test_a_synthetic_session_is_left_out(ledger, repo):
    user(ledger, "u1", "octo@acme.com")
    session(ledger, "s-replay", "u1", synthetic="replay")
    reference(ledger, "s-replay", FOUR_LINES)
    merged_pr(ledger, repo, {}, {"src/a.ts": FOUR_LINES})
    attribute(ledger, repo)
    assert credited(ledger) == []
