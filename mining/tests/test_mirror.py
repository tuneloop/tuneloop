"""An organization's repo mirrors: bare partial clones of the repos its
GitHub App reaches, cloned once and fetched after, against local repos
standing in for GitHub's."""

import os
import subprocess
import threading
import time

import pytest

from tuneloop_mining.github import Repo
from tuneloop_mining.mirror import Mirrors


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
