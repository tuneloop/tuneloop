"""An organization's repo mirrors: bare partial clones of the repos its
GitHub App reaches, cloned once and fetched after, against local repos
standing in for GitHub's."""

import os
import subprocess
import threading
import time

import pytest

from tuneloop_mining import image
from tuneloop_mining import mirror as mirror_mod
from tuneloop_mining.github import GitHubError, Pull, Repo
from tuneloop_mining.mirror import BACKFILL_S, FILL_S, Mirrors


def git(d, *a, when=1_790_000_000):
    date = f"@{when} +0000"
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@t",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@t",
        "GIT_AUTHOR_DATE": date,
        "GIT_COMMITTER_DATE": date,
    }
    return subprocess.run(["git", "-C", str(d), *a], capture_output=True, text=True, check=True, env=env).stdout.strip()


class Upstream:
    """A repo standing in for GitHub's, which allows partial clones as GitHub does."""

    def __init__(self, root, name):
        self.dir = root / name
        self.dir.mkdir()
        git(self.dir, "init", "-q", "-b", "main")
        git(self.dir, "config", "uploadpack.allowFilter", "true")
        git(self.dir, "config", "uploadpack.allowAnySHA1InWant", "true")

    def commit(self, path, when):
        """Write `path`, commit it at `when`, and return the commit."""
        f = self.dir / path
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(f"{path} at {when}\n")
        git(self.dir, "add", path, when=when)
        git(self.dir, "commit", "-q", "-m", path, when=when)
        return git(self.dir, "rev-parse", "HEAD")

    @property
    def url(self):
        return f"file://{self.dir}"

    def repo(self, full_name, default="main"):
        return Repo(full_name, default, self.url)


@pytest.fixture
def up(tmp_path):
    return Upstream(tmp_path, "router")


def missing(mirror):
    """Objects the clone knows of and does not have: files' contents."""
    out = mirror.run("rev-list", "--objects", "--all", "--missing=print").stdout
    return sum(1 for line in out.splitlines() if line.startswith("?"))


def test_a_mirror_is_a_partial_clone_that_answers_what_resolving_a_start_asks(tmp_path, up):
    first = up.commit("src/a.rs", 1_790_000_000)
    second = up.commit("src/b.rs", 1_790_001_000)
    git(up.dir, "checkout", "-q", "-b", "feature")
    on_feature = up.commit("src/c.rs", 1_790_002_000)
    git(up.dir, "checkout", "-q", "main")

    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirror = mirrors.open("tuneloop/router", up.url)
    assert mirror.path == tmp_path / "mirrors" / "org_alpha" / "tuneloop" / "router.git"
    assert [m.name for m in mirrors.all()] == ["tuneloop/router"]
    assert missing(mirror) == 3, "every file's contents left on the server"

    assert mirror.full_sha(second[:7]) == second, "a short hash, as Claude Code shows one"
    assert mirror.full_sha("feature") == on_feature
    assert mirror.full_sha("0" * 40) is None
    assert mirrors.tip_at(mirror, "main", 1_790_000_500) == first
    assert mirrors.tip_at(mirror, "main", 1_799_000_000) == second
    assert mirrors.tip_at(mirror, "main", 1_780_000_000) is None, "before it began"
    assert mirror.default_branch() == "main"
    assert missing(mirror) == 3, "and answering fetched none"


def test_opening_a_mirror_again_fetches_what_is_new_and_pull_request_heads(tmp_path, up):
    up.commit("src/a.rs", 1_790_000_000)
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirrors.open("tuneloop/router", up.url)

    later = up.commit("src/b.rs", 1_790_001_000)
    # GitHub keeps a pull request's head under refs/pull/, where a deleted
    # branch's commits stay reachable.
    git(up.dir, "update-ref", "refs/pull/7/head", later)
    git(up.dir, "reset", "-q", "--hard", "HEAD~1")

    mirror = mirrors.open("tuneloop/router", up.url)
    assert mirror.full_sha("refs/pull/7/head") == later
    assert mirror.full_sha(later) == later


def test_a_mirror_being_cloned_isnt_one_until_its_clone_is_whole(tmp_path, up, monkeypatch):
    """git makes a clone's folder before it fetches anything. Listed then, a reader that takes no lock (drafting)
    reads a repo with no commits yet, and every path it asks about is missing (AL-200 review)."""
    up.commit("src/a.rs", 1_790_000_000)
    held, release = tmp_path / "held", tmp_path / "release"
    hook = tmp_path / "hold.sh"
    hook.write_text(f'#!/bin/sh\ntouch "{held}"\nwhile [ ! -e "{release}" ]; do sleep 0.05; done\nexec "$@"\n')
    hook.chmod(0o755)
    config = tmp_path / "gitconfig"  # upload-pack takes its hook from protected config only, not the repo's
    config.write_text(f"[uploadpack]\n\tpackObjectsHook = {hook}\n")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(config))
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    cloning = threading.Thread(target=mirrors.open, args=("acme/router", up.url))
    cloning.start()
    try:
        deadline = time.time() + 30
        while not held.exists() and time.time() < deadline:
            time.sleep(0.05)
        assert held.exists(), "the clone never reached its fetch"
        assert mirrors.named("acme/router") is None, "held partway: no commits yet"
    finally:
        release.touch()
        cloning.join(60)
    assert mirrors.named("acme/router").full_sha("main")


def test_a_clone_killed_partway_is_cloned_again(tmp_path, up):
    """A pod killed mid-clone leaves the clone's folder on the volume, which outlives the pod: the next sync starts
    the clone over rather than fail on the folder."""
    tip = up.commit("src/a.rs", 1_790_000_000)
    left = tmp_path / "mirrors" / "org_alpha" / "acme" / "router.git.cloning"
    left.mkdir(parents=True)
    (left / "HEAD").write_text("ref: refs/heads/main\n")
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    assert [m.name for m in mirrors.all()] == []
    assert mirrors.sync([up.repo("acme/router")])[0][1] is None
    assert mirrors.named("acme/router").full_sha("main") == tip
    assert not left.exists()


def test_a_branch_deleted_on_github_is_kept_where_a_sync_last_saw_it(tmp_path, up):
    """The user deletes a branch once its pull request merges, and the fetch prunes it: a session from before can't
    have it then (`git worktree add <path> <branch>`, prod 2026-11-02). Each sync first records every branch's tip
    under refs/tuneloop/seen/, which the prune never reaches, and which keeps its commits from gc."""
    up.commit("src/a.rs", 1_790_000_000)
    git(up.dir, "checkout", "-q", "-b", "feature")
    tip = up.commit("src/b.rs", 1_790_001_000)
    git(up.dir, "checkout", "-q", "main")
    git(up.dir, "tag", "v1")
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirrors.open("tuneloop/router", up.url)

    git(up.dir, "branch", "-q", "-D", "feature")
    mirror = mirrors.open("tuneloop/router", up.url)
    assert mirror.full_sha("refs/heads/feature") is None, "pruned: GitHub has it no more"
    assert mirror.full_sha("refs/tuneloop/seen/feature") == tip
    assert mirrors.tip_at(mirror, "feature", 1_799_000_000) == tip, "a session's start can name it"
    assert mirror.full_sha("refs/tags/v1") and mirror.full_sha("refs/heads/main"), "branches and tags fetched still"

    mirrors.open("tuneloop/router", up.url)
    git(mirror.path, "gc", "-q", "--prune=now")
    assert mirror.full_sha("refs/tuneloop/seen/feature") == tip, "kept by every sync after, and by gc"
    assert mirror.full_sha(tip) == tip


def test_a_branch_named_where_a_deleted_one_was_a_folder_still_syncs(tmp_path, up):
    """`fix` deleted, then `fix/x` made: git can't hold refs/tuneloop/seen/fix and seen/fix/x at once, so the stale
    record gives way to the branch GitHub has."""
    up.commit("src/a.rs", 1_790_000_000)
    git(up.dir, "branch", "fix")
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirrors.open("tuneloop/router", up.url)
    mirrors.open("tuneloop/router", up.url)  # seen/fix recorded
    git(up.dir, "branch", "-q", "-D", "fix")
    git(up.dir, "branch", "fix/x")
    mirror = mirrors.open("tuneloop/router", up.url)
    mirror = mirrors.open("tuneloop/router", up.url)
    assert mirror.full_sha("refs/heads/fix/x") and mirror.full_sha("refs/tuneloop/seen/fix/x")
    assert mirror.full_sha("refs/tuneloop/seen/fix") is None


class Pulls:
    """GitHub's listing of a repo's pull requests, played: one answer per sync, and the `since` each asked from."""

    def __init__(self, *answers):
        self.answers, self.asked = list(answers), []

    def __call__(self, full_name, since):
        self.asked.append((full_name, since))
        return self.answers.pop(0) if self.answers else []


def test_a_branch_github_deleted_before_a_sync_saw_it_is_recovered_from_its_pull_request(tmp_path, up):
    """826f2adf (the first study, S6) began "create a new worktree from the branch `classifier-not-enough-data`": PR
    #114's branch, merged and deleted before the mirror kept what it saw, so its snapshot had no such branch. GitHub
    keeps every pull request's head under refs/pull/<N>/head, and its listing names the branch."""
    up.commit("src/a.rs", 1_790_000_000)
    git(up.dir, "checkout", "-q", "-b", "feature")
    design = up.commit("docs/design.md", 1_790_001_000)
    tip = up.commit("src/b.rs", 1_790_009_000)  # the session's own work, after it began
    git(up.dir, "update-ref", "refs/pull/114/head", tip)
    git(up.dir, "checkout", "-q", "main")
    git(up.dir, "branch", "-q", "-D", "feature")

    listed = Pulls([Pull(114, "feature", True, 1_790_020_000, 1_790_020_000)])
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    assert mirrors.sync([up.repo("acme/router")], pulls=listed)[0][1] is None
    ((name, since),) = listed.asked
    assert name == "acme/router" and since == pytest.approx(time.time() - BACKFILL_S, abs=60), "the backfill"
    mirror = mirrors.named("acme/router")
    assert mirror.branches()["feature"] == "refs/pull/114/head"
    assert image.tips_at(mirror, 1_790_005_000)["feature"] == design, "wound back to the session's start"
    assert mirrors.tip_at(mirror, "feature", 1_790_005_000) == design

    assert mirrors.sync([up.repo("acme/router")], pulls=listed)[0][1] is None
    assert listed.asked[1] == ("acme/router", 1_790_020_000), "from the newest update the last listing read"
    assert mirrors.named("acme/router").branches()["feature"] == "refs/pull/114/head", "kept by listings after"


def test_a_name_two_pull_requests_used_is_the_one_whose_pull_request_closed_first_after_the_start(tmp_path, up):
    """worktree-decision-warmth was PR #18's branch, then PR #20's. A session gets the one whose pull request closed
    first at or after it began: the one open then, or else the one whose branch was pushed before its pull request
    was opened. A session after both, or a read with no time, gets the last to close."""
    up.commit("src/a.rs", 1_790_000_000)
    git(up.dir, "checkout", "-q", "-b", "x")
    first = up.commit("src/b.rs", 1_790_001_000)
    git(up.dir, "update-ref", "refs/pull/18/head", first)
    git(up.dir, "checkout", "-q", "main")
    git(up.dir, "branch", "-q", "-D", "x")
    git(up.dir, "checkout", "-q", "-b", "x")
    second = up.commit("src/c.rs", 1_790_005_000)  # pushed; its pull request opened at 1_790_006_000
    git(up.dir, "update-ref", "refs/pull/20/head", second)
    git(up.dir, "checkout", "-q", "main")
    git(up.dir, "branch", "-q", "-D", "x")

    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    listed = Pulls(
        [Pull(18, "x", True, 1_790_002_000, 1_790_002_000)], [Pull(20, "x", True, 1_790_008_000, 1_790_008_000)]
    )
    mirrors.sync([up.repo("acme/router")], pulls=listed)
    mirrors.sync([up.repo("acme/router")], pulls=listed)
    mirror = mirrors.named("acme/router")
    assert image.tips_at(mirror, 1_790_001_500)["x"] == first, "PR #18 open then"
    assert image.tips_at(mirror, 1_790_005_500)["x"] == second, "PR #20's branch, pushed before PR #20 opened"
    assert image.tips_at(mirror, 1_790_009_000)["x"] == second
    assert mirror.branches()["x"] == "refs/pull/20/head"


def test_a_pull_request_from_a_fork_or_for_a_branch_the_mirror_has_records_nothing(tmp_path, up):
    """Only a branch GitHub no longer has, of which no sync kept a record, and only from the repo itself: a fork's
    branch name is another repo's."""
    up.commit("src/a.rs", 1_790_000_000)
    git(up.dir, "checkout", "-q", "-b", "live")
    on_live = up.commit("src/b.rs", 1_790_001_000)
    git(up.dir, "checkout", "-q", "main")
    git(up.dir, "branch", "gone")
    for n in (1, 2, 3):
        git(up.dir, "update-ref", f"refs/pull/{n}/head", on_live)
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirrors.sync([up.repo("acme/router")])
    mirrors.sync([up.repo("acme/router")])  # seen/gone recorded
    git(up.dir, "branch", "-q", "-D", "gone")

    listed = Pulls(
        [
            Pull(1, "live", True, 1_790_002_000, None),
            Pull(2, "gone", True, 1_790_002_000, 1_790_002_000),
            Pull(3, "theirs", False, 1_790_002_000, 1_790_002_000),
            Pull(4, "headless", True, 1_790_002_000, 1_790_002_000),  # no refs/pull/4/head in the mirror
        ]
    )
    mirrors.sync([up.repo("acme/router")], pulls=listed)
    branches = mirrors.named("acme/router").branches()
    assert (branches["live"], branches["gone"]) == ("refs/heads/live", "refs/tuneloop/seen/gone")
    assert "theirs" not in branches and "headless" not in branches
    assert mirrors.named("acme/router").recovered() == {}


def test_a_recovered_name_git_cant_hold_beside_another_branch_gives_way(tmp_path, up):
    """`fix` recovered while `fix/x` is GitHub's, or `release` and `release/1.2` both recovered: a checkout can't hold
    origin/fix and origin/fix/x, so building any of the repo's session snapshots would fail (PR #152 review). A
    branch GitHub has or a sync recorded wins, as `remember_branches` has it; of two recovered, the later to close."""
    up.commit("src/a.rs", 1_790_000_000)
    for n, branch in ((1, "fix"), (2, "release"), (3, "release/1.2")):
        git(up.dir, "checkout", "-q", "-b", branch)
        git(up.dir, "update-ref", f"refs/pull/{n}/head", up.commit(f"src/{n}.rs", 1_790_000_000 + n))
        git(up.dir, "checkout", "-q", "main")
        git(up.dir, "branch", "-q", "-D", branch)
    git(up.dir, "branch", "fix/x")
    listed = Pulls(
        [
            Pull(1, "fix", True, 1_790_005_000, 1_790_001_000),
            Pull(2, "release", True, 1_790_005_000, 1_790_002_000),
            Pull(3, "release/1.2", True, 1_790_005_000, 1_790_003_000),
        ]
    )
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirrors.sync([up.repo("acme/router")], pulls=listed)
    mirror = mirrors.named("acme/router")
    assert set(mirror.recovered()) == {"fix", "release", "release/1.2"}, "kept, in case the other goes"
    branches = mirror.branches()
    assert branches["fix/x"] == "refs/heads/fix/x" and "fix" not in branches
    assert branches["release/1.2"] == "refs/pull/3/head" and "release" not in branches
    assert "fix" not in image.tips_at(mirror, 1_790_009_000)


def test_pull_requests_github_wont_list_leave_the_mirror_synced_and_say_so(tmp_path, up):
    tip = up.commit("src/a.rs", 1_790_000_000)

    def refused(full_name, since):
        raise GitHubError("403: Resource not accessible by integration")

    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    ((_, error),) = mirrors.sync([up.repo("acme/router")], pulls=refused)
    assert "pull requests" in str(error) and "403" in str(error)
    assert mirrors.named("acme/router").full_sha("main") == tip
    listed = Pulls()
    mirrors.sync([up.repo("acme/router")], pulls=listed)
    assert listed.asked[0][1] == pytest.approx(time.time() - BACKFILL_S, abs=60), "the backfill, still to do"


def test_syncing_mirrors_every_repo_and_says_which_would_not_clone(tmp_path):
    router, web = Upstream(tmp_path, "router"), Upstream(tmp_path, "web")
    tip = router.commit("src/a.rs", 1_790_000_000)
    web.commit("app.ts", 1_790_000_000)
    repos = [router.repo("acme/router"), Repo("acme/gone", "main", f"file://{tmp_path}/nowhere"), web.repo("acme/web")]
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")

    synced = mirrors.sync(repos)
    assert [(r.full_name, error is None) for r, error in synced] == [
        ("acme/router", True),
        ("acme/gone", False),
        ("acme/web", True),
    ]
    assert "clone" in str(synced[1][1])

    # Again, after the repo moved on: fetched, not cloned afresh.
    later = router.commit("src/b.rs", 1_790_001_000)
    assert mirrors.sync(repos[:1])[0][1] is None
    mirror = mirrors.named("acme/router")
    assert mirror.full_sha("main") == later
    assert mirror.git("rev-list", "--parents", "-n", "1", later).split()[1:] == [tip]


def test_a_sync_fills_what_recent_commits_hold_and_after_that_only_what_is_new(tmp_path, up):
    """A partial clone fetches a file's contents when something reads them, and a read that can't fetch them fails
    (the second study's landing evidence, 2026-11-10: every commit after the newest start any snapshot filled). A
    sync fills the contents of the last FILL_S of commits, then of what each later sync brings; older history
    stays on the server."""
    now = int(time.time())
    up.commit("src/a.rs", now - FILL_S - 86400)
    up.commit("src/a.rs", now - 86400)  # a.rs again: its first contents are only in the old commit
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    assert mirrors.sync([up.repo("acme/router")])[0][1] is None
    mirror = mirrors.named("acme/router")
    assert missing(mirror) == 1, "the old commit's a.rs, and nothing recent"

    up.commit("src/b.rs", now)
    assert mirrors.sync([up.repo("acme/router")])[0][1] is None
    assert missing(mirror) == 1, "the new commit's contents too"


def test_a_sync_whose_contents_wont_come_says_so_and_the_next_fills_from_the_same_place(tmp_path, up, monkeypatch):
    now = int(time.time())
    up.commit("src/a.rs", now - 86400)
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirrors.sync([up.repo("acme/router")])
    up.commit("src/b.rs", now)

    def refused(mirror, revs):
        raise RuntimeError("git fetch into the mirror failed: 401")

    with monkeypatch.context() as m:
        m.setattr(mirror_mod, "fill_mirror", refused)
        ((_, error),) = mirrors.sync([up.repo("acme/router")])
    assert "contents" in str(error) and "401" in str(error)
    mirror = mirrors.named("acme/router")
    assert mirror.full_sha("main") and missing(mirror) == 1, "fetched, and b.rs left for the next sync"

    assert mirrors.sync([up.repo("acme/router")])[0][1] is None
    assert missing(mirror) == 0


def test_syncing_follows_a_renamed_default_branch(tmp_path, up):
    """A fetch moves branches, not which one is the default: a repo whose
    default was renamed would keep answering with the old name. Syncing takes
    the default from GitHub's own listing."""
    up.commit("src/a.rs", 1_790_000_000)
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirrors.sync([up.repo("acme/router")])
    assert mirrors.named("acme/router").default_branch() == "main"

    git(up.dir, "branch", "-m", "main", "trunk")
    assert mirrors.sync([up.repo("acme/router", default="trunk")])[0][1] is None
    mirror = mirrors.named("acme/router")
    assert mirror.default_branch() == "trunk"
    assert mirror.full_sha("trunk") is not None


def test_the_repo_holding_a_commit_is_the_one_whose_history_has_it(tmp_path):
    router, web = Upstream(tmp_path, "router"), Upstream(tmp_path, "web")
    router.commit("src/a.rs", 1_790_000_000)
    in_web = web.commit("app.ts", 1_790_000_000)
    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirrors.sync([router.repo("acme/router"), web.repo("acme/web")])

    mirror, sha = mirrors.holding(in_web[:8])
    assert (mirror.name, sha) == ("acme/web", in_web)
    assert mirrors.holding("f" * 40) is None


def test_syncing_moves_a_renamed_repos_mirror_in_place_and_keeps_an_alias_for_its_old_name(tmp_path, up):
    up.commit("src/a.rs", 1_790_000_000)
    git(up.dir, "checkout", "-q", "-b", "gone")
    gone_tip = up.commit("src/gone.rs", 1_790_001_000)
    git(up.dir, "checkout", "-q", "main")

    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    assert mirrors.sync([Repo("tuneloop/tuneloop-router", "main", up.url, id=77001)])[0][1] is None

    # Delete `gone` upstream after one sync recorded it under SEEN, then rename the repo and push a new commit.
    git(up.dir, "branch", "-D", "gone")
    assert mirrors.sync([Repo("tuneloop/tuneloop-router", "main", up.url, id=77001)])[0][1] is None
    post_rename = up.commit("src/after.rs", 1_790_002_000)

    assert mirrors.sync([Repo("tuneloop/tuneloop", "main", up.url, id=77001)])[0][1] is None

    assert [m.name for m in mirrors.all()] == ["tuneloop/tuneloop"]
    live = mirrors.named("tuneloop/tuneloop")
    assert live is not None
    assert live.full_sha(post_rename[:8]) == post_rename
    assert live.branches().get("gone") == "refs/tuneloop/seen/gone", "SEEN history carried over without re-cloning"
    assert live.full_sha("refs/tuneloop/seen/gone") == gone_tip
    aliased = mirrors.named("tuneloop/tuneloop-router")
    assert aliased is not None and aliased.name == "tuneloop/tuneloop"


def test_syncing_orders_a_double_rename_without_mixing_the_two_mirrors(tmp_path):
    legacy_up, gateway_up = Upstream(tmp_path, "legacy"), Upstream(tmp_path, "gateway")
    legacy_sha = legacy_up.commit("cli.py", 1_790_000_000)
    gateway_sha = gateway_up.commit("src/main.rs", 1_790_001_000)

    mirrors = Mirrors(tmp_path / "mirrors", "org_alpha")
    mirrors.sync(
        [
            Repo("tuneloop/tuneloop", "main", legacy_up.url, id=111),
            Repo("tuneloop/tuneloop-router", "main", gateway_up.url, id=222),
        ]
    )

    # Rename 111 -> tuneloop-session-analyzer and 222 -> tuneloop in one sync pass.
    results = mirrors.sync(
        [
            Repo("tuneloop/tuneloop-session-analyzer", "main", legacy_up.url, id=111),
            Repo("tuneloop/tuneloop", "main", gateway_up.url, id=222),
        ]
    )
    assert [err for _, err in results] == [None, None]
    assert [m.name for m in mirrors.all()] == ["tuneloop/tuneloop", "tuneloop/tuneloop-session-analyzer"]
    assert mirrors.named("tuneloop/tuneloop").full_sha(gateway_sha) == gateway_sha
    assert mirrors.named("tuneloop/tuneloop").full_sha(legacy_sha) is None
    assert mirrors.named("tuneloop/tuneloop-session-analyzer").full_sha(legacy_sha) == legacy_sha
    assert mirrors.named("tuneloop/tuneloop-router").name == "tuneloop/tuneloop"
