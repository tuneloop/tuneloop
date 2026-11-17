"""A session's snapshot: its repo at the start commit, history as of then, dependencies installed."""

import dataclasses
import io
import json
import os
import subprocess
import tarfile

from tuneloop_mining import image, toolchain
from tuneloop_mining.mirror import Mirror, Mirrors
from tuneloop_mining.sandbox.base import Exec, Recorded
from tuneloop_mining.start import Checkout

DAY = lambda n: 1_700_000_000 + n * 86400


def git(d, *a, when=None):
    env = {
        **os.environ,
        **({"GIT_AUTHOR_DATE": f"{when} +0000", "GIT_COMMITTER_DATE": f"{when} +0000"} if when else {}),
    }
    return subprocess.run(["git", "-C", str(d), *a], capture_output=True, text=True, check=True, env=env).stdout.strip()


def mirror(tmp_path, partial=False):
    """main at day 1 and day 5, and a branch `fix` at day 2 and day 6.

    `partial`: the mirror as `Mirrors.open` keeps one, a bare partial clone
    holding no file contents, which it fetches from its origin when asked."""
    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    git(work, "config", "user.email", "t@t")
    git(work, "config", "user.name", "t")
    commits = {}
    for name, day, branch in (("m1", 1, "main"), ("f1", 2, "fix"), ("m5", 5, "main"), ("f6", 6, "fix")):
        if name == "f1":
            git(work, "checkout", "-q", "-b", "fix")
        elif name != "m1":
            git(work, "checkout", "-q", branch)
        (work / f"{name}.txt").write_text(name)
        (work / "package-lock.json").write_text("{}")
        git(work, "add", "-A")
        git(work, "commit", "-qm", name, when=DAY(day))
        commits[name] = git(work, "rev-parse", "HEAD")
    bare = tmp_path / "acme" / "r.git"
    if partial:
        git(work, "config", "uploadpack.allowFilter", "true")
        git(work, "config", "uploadpack.allowAnySHA1InWant", "true")
        return Mirrors(tmp_path, "o1").open("acme/r", f"file://{work}"), commits
    else:
        git(tmp_path, "clone", "-q", "--bare", str(work), str(bare))
    return Mirror(bare, "acme/r"), commits


def start(m, commit):
    return Checkout(
        path="/Users/b/r",
        cwd="/Users/b/r",
        repo="acme/r",
        commit=commit,
        branch="main",
        home="/Users/b",
        how="test",
        guessed=False,
        mirror=m,
    )


def untar(data, into):
    tarfile.open(fileobj=io.BytesIO(data)).extractall(into, filter="tar")


def test_the_checkout_is_the_start_commit_with_history_only_as_of_the_session(tmp_path):
    m, c = mirror(tmp_path)
    data = image.checkout_tar(start(m, c["m1"]), started=DAY(3))
    untar(data, tmp_path / "out")
    repo = tmp_path / "out"
    assert git(repo, "rev-parse", "HEAD") == c["m1"]
    assert git(repo, "rev-parse", "--abbrev-ref", "HEAD") == "main"
    assert git(repo, "rev-parse", "refs/tags/base") == c["m1"]
    assert git(repo, "rev-parse", "refs/remotes/origin/fix") == c["f1"], "the branch where it stood then"
    assert subprocess.run(["git", "-C", str(repo), "cat-file", "-e", c["m5"]], capture_output=True).returncode != 0, (
        "nothing from after the session started"
    )
    assert (repo / "m1.txt").read_text() == "m1" and not (repo / "f1.txt").exists()
    assert not git(repo, "status", "--porcelain"), "a clean tree at the commit"


def test_a_branch_deleted_since_the_session_is_where_it_stood_then(tmp_path):
    """Deleted on GitHub after its pull request merged, so the mirror's fetch pruned it; a sync saw it before
    (refs/tuneloop/seen/). A session from before it was deleted had it on origin, and a branch GitHub has wins."""
    m, c = mirror(tmp_path, partial=True)
    work = tmp_path / "work"
    git(work, "checkout", "-q", "main")
    Mirrors(tmp_path, "o1").open("acme/r", f"file://{work}")
    git(work, "branch", "-q", "-D", "fix")
    m = Mirrors(tmp_path, "o1").open("acme/r", f"file://{work}")
    assert m.full_sha("refs/heads/fix") is None
    assert image.tips_at(m, DAY(3)) == {"main": c["m1"], "fix": c["f1"]}
    git(work, "branch", "fix", c["m5"])  # a branch of the same name again
    m = Mirrors(tmp_path, "o1").open("acme/r", f"file://{work}")
    assert image.tips_at(m, DAY(6))["fix"] == c["m5"]


def test_the_checkout_has_an_origin_and_its_default_branch_as_a_developers_clone_does(tmp_path):
    """A clone's commands lean on both: `git log main`, `git worktree add <path> <branch>` (git makes the local
    branch from origin/<branch> only when origin is a remote) and EnterWorktree's origin/HEAD. Prod, 2026-11-05:
    without them each exited 128, and the worktree a task worked in was never made."""
    m, c = mirror(tmp_path)
    git(m.path, "symbolic-ref", "HEAD", "refs/heads/main")  # the fixture's clone was left on fix; GitHub's is main
    untar(image.checkout_tar(dataclasses.replace(start(m, c["f1"]), branch="fix"), started=DAY(3)), tmp_path / "out")
    repo = tmp_path / "out"
    assert git(repo, "rev-parse", "--abbrev-ref", "HEAD") == "fix"
    assert git(repo, "remote") == "origin"
    assert git(repo, "remote", "get-url", "origin") == "https://github.com/acme/r.git"
    assert git(repo, "symbolic-ref", "refs/remotes/origin/HEAD") == "refs/remotes/origin/main"
    assert git(repo, "rev-parse", "refs/heads/main") == c["m1"], "the default branch where origin had it then"
    git(repo, "branch", "-q", "-D", "main")
    git(repo, "worktree", "add", "-q", str(tmp_path / "wt"), "main")
    assert git(tmp_path / "wt", "rev-parse", "HEAD") == c["m1"], "git makes the branch from origin's"


def test_a_partial_mirror_fetches_the_contents_the_checkout_needs(tmp_path):
    # Git (2.39.4 on) won't let upload-pack fetch what a partial clone lacks
    # unless told to: every session snapshot failed so, on the first prod run.
    m, c = mirror(tmp_path, partial=True)
    assert git(m.path, "config", "remote.origin.promisor") == "true"
    untar(image.checkout_tar(start(m, c["m1"]), started=DAY(3)), tmp_path / "out")
    assert (tmp_path / "out" / "m1.txt").read_text() == "m1"
    assert not git(tmp_path / "out", "status", "--porcelain")
    assert image.fill_mirror(m, [c["m1"]]) == 0, "fetched once, then held"
    assert image.fill_mirror(m, [c["m5"]]) == 1, "only m5.txt is new; the lockfile's contents are m1's"


def test_commits_a_replay_needs_later_go_in_as_a_pack(tmp_path):
    m, c = mirror(tmp_path)
    untar(image.checkout_tar(start(m, c["m1"]), started=DAY(3)), tmp_path / "out")
    pack = image.needs_pack(m, [c["m5"], c["m1"]], have=[c["m1"]])
    subprocess.run(
        ["git", "-C", str(tmp_path / "out"), "index-pack", "--stdin"], input=pack, check=True, capture_output=True
    )
    assert git(tmp_path / "out", "cat-file", "-t", c["m5"]) == "commit"
    assert image.needs_pack(m, [c["m1"]], have=[c["m1"]]) == b"", "nothing it already has"


def test_install_commands_come_from_the_repos_own_files(tmp_path):
    (tmp_path / "package-lock.json").write_text("{}")
    (tmp_path / "Cargo.toml").write_text("[package]\n")
    (tmp_path / "rust-toolchain.toml").write_text('[toolchain]\nchannel = "1.85"\ncomponents = ["clippy"]\n')
    (tmp_path / ".nvmrc").write_text("20\n")
    (tmp_path / "web").mkdir()
    (tmp_path / "web" / "pnpm-lock.yaml").write_text("")
    (tmp_path / "node_modules" / "x").mkdir(parents=True)
    (tmp_path / "node_modules" / "x" / "yarn.lock").write_text("")
    steps = toolchain.installs(tmp_path)
    text = "\n".join(steps)
    assert "npm ci" in text and "npm install" in text, "frozen, falling back to resolving"
    assert "cd web" in text and "pnpm install --frozen-lockfile" in text
    assert "node_modules" not in text
    assert "rustup toolchain install 1.85" in text and "-c clippy" in text and "cargo fetch" in text
    assert "cargo test" not in text, "no build output in a session snapshot"
    assert toolchain.node_major(tmp_path) == 20


def test_a_session_snapshot_lays_the_checkout_in_installs_and_snapshots(tmp_path):
    m, c = mirror(tmp_path)
    box = Recorded(answers=[("ls-files", Exec(0, "package-lock.json\n", ""))])

    class Provider:
        name = "recorded"
        started = []

        def start(self, image_ref, *, network=False, limits=None, labels=None):
            self.started.append((image_ref, network))
            return box

    ref, summary = image.session_snapshot(Provider(), "base:1", start(m, c["m1"]), started=DAY(3))
    assert ref == "recorded-1"
    assert Provider.started == [("base:1", True)], "network for the installs only"
    assert "/Users/b/r/<tar>" in box.files
    script = next(cmd for cmd in box.commands if "npm ci" in cmd)
    assert "git tag -f start" in script and "git reset -q base" in script
    assert box.closed
    assert json.loads(json.dumps(summary))["installs"]


def test_a_session_snapshot_sandbox_says_what_it_makes(tmp_path):
    """AL-275: the Docker provider names the image it commits by its sandbox's kind."""
    m, c = mirror(tmp_path)

    class Provider:
        name = "recorded"
        labels = []

        def start(self, image_ref, *, network=False, limits=None, labels=None):
            self.labels.append(labels)
            return Recorded()

    image.session_snapshot(Provider(), "base:1", start(m, c["m1"]), started=DAY(3), labels={"tuneloop.dev/org": "o"})
    assert Provider.labels == [{"tuneloop.dev/org": "o", "tuneloop.dev/kind": "session-snapshot"}]


def test_a_session_snapshot_holds_each_other_repo_the_session_used_at_its_own_path(tmp_path):
    """AL-223: the session's other mirrored repos are checkouts too, each at the session's path for it, installed and
    tagged `start` as the start's is. The start's installs run last, so its toolchain is the one left as the default."""
    (tmp_path / "r").mkdir()
    (tmp_path / "w").mkdir()
    m, c = mirror(tmp_path / "r")
    w, cw = mirror(tmp_path / "w")
    web = Checkout(
        path="/Users/b/projects/web",
        cwd="/Users/b/projects/web",
        repo="acme/web",
        commit=cw["m5"],
        branch="main",
        home="/Users/b",
        how="main when the session started",
        guessed=True,
        mirror=w,
    )
    box = Recorded(answers=[("ls-files", Exec(0, "package-lock.json\n", ""))])

    class Provider:
        name = "recorded"

        def start(self, image_ref, *, network=False, limits=None, labels=None):
            return box

    ref, summary = image.session_snapshot(Provider(), "base:1", start(m, c["m1"]), started=DAY(6), others=[web])
    assert ref == "recorded-1"
    assert {"/Users/b/r/<tar>", "/Users/b/projects/web/<tar>"} <= set(box.files)
    scripts = [cmd for cmd in box.commands if "git tag -f start" in cmd]
    assert [s.split("cd ", 2)[1].split(" ")[0] for s in scripts] == ["/Users/b/projects/web", "/Users/b/r"]
    assert summary["checkouts"] == [
        {"path": "/Users/b/r", "repo": "acme/r", "commit": c["m1"]},
        {"path": "/Users/b/projects/web", "repo": "acme/web", "commit": cw["m5"]},
    ]


def test_a_session_snapshot_makes_each_worktree_of_the_start_from_its_checkout(tmp_path):
    """AL-230: a worktree of the start's repo (a sibling the developer worked in, `Checkout.worktree`) is no clone of
    its own. Once the start's checkout is laid in, it is made from it, on its branch at its commit (which the start's
    history then holds, though no branch reached it when the session started), or detached, and installed. It tags
    nothing: a repo's worktrees share their tags, and `start` and `base` are the start's."""
    m, c = mirror(tmp_path)
    fix = Checkout(
        path="/Users/b/r-fix",
        cwd="/Users/b/r-fix",
        repo="acme/r",
        commit=c["f6"],
        branch="fix",
        home="/Users/b",
        how="where the session's reads of it fit",
        guessed=True,
        mirror=m,
        worktree=True,
    )
    old = dataclasses.replace(fix, path="/Users/b/r-old", cwd="/Users/b/r-old", commit=c["f1"], branch=None)
    box = Recorded()

    class Provider:
        name = "recorded"

        def start(self, image_ref, *, network=False, limits=None, labels=None):
            return box

    ref, summary = image.session_snapshot(Provider(), "base:1", start(m, c["m1"]), started=DAY(3), others=[fix, old])
    assert ref == "recorded-1"
    assert set(box.files) == {"/Users/b/r/<tar>"}, "no clone of their own"
    adds = [cmd for cmd in box.commands if "worktree add" in cmd]
    assert adds == [
        f"git -C /Users/b/r worktree add -q -B fix /Users/b/r-fix {c['f6']}",
        f"git -C /Users/b/r worktree add -q --detach /Users/b/r-old {c['f1']}",
    ]
    installs = [cmd for cmd in box.commands if "npm ci" in cmd]
    assert [s.split("cd ", 2)[1].split(" ")[0] for s in installs] == ["/Users/b/r-fix", "/Users/b/r-old", "/Users/b/r"]
    assert box.commands.index(adds[-1]) < box.commands.index(installs[0])
    assert not any("git tag" in s or "git reset" in s for s in installs[:2])
    assert "git tag -f start" in installs[2]
    untar(box.files["/Users/b/r/<tar>"], tmp_path / "laid")
    git(tmp_path / "laid", "cat-file", "-e", f"{c['f6']}^{{commit}}")
    assert summary["checkouts"] == [
        {"path": "/Users/b/r", "repo": "acme/r", "commit": c["m1"]},
        {"path": "/Users/b/r-fix", "repo": "acme/r", "commit": c["f6"]},
        {"path": "/Users/b/r-old", "repo": "acme/r", "commit": c["f1"]},
    ]


def test_a_worktree_inside_the_start_checkout_is_left_out_of_the_starts_tag(tmp_path):
    """A worktree an earlier session made inside the start's checkout (`.claude/worktrees/<name>`) is made there before
    the start's installs, so tagging `start` leaves it out: `git add -A` would take it for an embedded repository."""
    m, c = mirror(tmp_path)
    fix = Checkout(
        path="/Users/b/r/.claude/worktrees/fix",
        cwd="/Users/b/r/.claude/worktrees/fix",
        repo="acme/r",
        commit=c["f6"],
        branch="fix",
        home="/Users/b",
        how="fix when the session started",
        guessed=True,
        mirror=m,
        worktree=True,
    )
    box = Recorded()

    class Provider:
        name = "recorded"

        def start(self, image_ref, *, network=False, limits=None, labels=None):
            return box

    image.session_snapshot(Provider(), "base:1", start(m, c["m1"]), started=DAY(3), others=[fix])
    (tag,) = [cmd for cmd in box.commands if "git tag -f start" in cmd]
    assert "':(exclude,literal).claude/worktrees/fix'" in tag, tag


def with_worktree_inside(tmp_path, gitignore):
    """A checkout with `base` tagged, a worktree of its own at `.claude/worktrees/x`, and a lockfile an install
    rewrote."""
    repo = tmp_path / "r"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.email", "t@t")
    git(repo, "config", "user.name", "t")
    (repo / ".gitignore").write_text(gitignore)
    (repo / "package-lock.json").write_text("{}")
    git(repo, "add", "-A")
    git(repo, "commit", "-qm", "m1", when=DAY(1))
    git(repo, "tag", "base")
    git(repo, "worktree", "add", "-q", "-b", "x", str(repo / ".claude/worktrees/x"))
    (repo / "package-lock.json").write_text('{"lockfileVersion": 3}')
    return repo


def install(tmp_path, repo, inside):
    """`install_script` with no installs, run as the sandbox runs it (`bash -c`), git's system config a file of the
    test's own."""
    env = {**os.environ, "GIT_CONFIG_SYSTEM": str(tmp_path / "gitconfig"), "GIT_CONFIG_GLOBAL": os.devnull}
    script = image.install_script(str(repo), [], DAY(3), inside=[str(p) for p in inside])
    return subprocess.run(["bash", "-c", script], capture_output=True, text=True, env=env)


def test_a_worktree_inside_under_an_ignored_folder_leaves_the_start_tagged(tmp_path):
    """AL-241: with `.claude` ignored, excluding `.claude/worktrees/x` from `git add -A` makes git print its "paths are
    ignored" advice and exit 1, though it staged the rest, and the snapshot's setup failed. An ignored checkout isn't
    added anyway, so it needs no exclude."""
    repo = with_worktree_inside(tmp_path, ".claude\n")
    ran = install(tmp_path, repo, [repo / ".claude/worktrees/x"])
    assert ran.returncode == 0, ran.stdout + ran.stderr
    assert git(repo, "ls-tree", "-r", "--name-only", "start").split() == [".gitignore", "package-lock.json"]
    assert git(repo, "show", "start:package-lock.json") == '{"lockfileVersion": 3}', "the install's rewrite is in it"


def test_a_worktree_inside_that_git_doesnt_ignore_stays_out_of_the_start(tmp_path):
    """A nested checkout git doesn't ignore is still excluded: `git add -A` would take it for an embedded repository
    and put a gitlink in `start`."""
    repo = with_worktree_inside(tmp_path, "node_modules\n")
    ran = install(tmp_path, repo, [repo / ".claude/worktrees/x"])
    assert ran.returncode == 0, ran.stdout + ran.stderr
    assert git(repo, "ls-tree", "-r", "--name-only", "start").split() == [".gitignore", "package-lock.json"]
