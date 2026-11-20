"""A session's snapshot: its repo at the start commit, history as of then, dependencies installed."""

import dataclasses
import io
import json
import os
import subprocess
import tarfile
from pathlib import Path

from tuneloop_mining import image, toolchain
from tuneloop_mining.mirror import Mirror, Mirrors
from tuneloop_mining.sandbox.base import KIND, Built, Exec, Recorded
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


class Builder:
    """A provider that makes a session snapshot as a build (`snapshots_by_build`, Docker's BuildKit, AL-285): each
    build's Dockerfile, the files of its context, its labels and whether it may use the build cache. Its log is
    `log`. It starts no sandbox."""

    name = "docker"
    snapshots_by_build = True

    def __init__(self, log: str = ""):
        self.log, self.builds = log, []

    def build(self, dockerfile, *, args, labels=None, context=None, contexts=None, cache=True, timeout=None):
        files = {p.name: p.read_bytes() for p in Path(context).iterdir()} if context else {}
        self.builds.append({"dockerfile": dockerfile, "files": files, "labels": labels, "cache": cache, "args": args})
        return Built("sha256:snap", self.log)

    def start(self, *a, **kw):
        raise AssertionError("a provider that builds its snapshots starts no sandbox for one")


def run_lines(dockerfile: str) -> list[str]:
    return [line for line in dockerfile.splitlines() if line.startswith("RUN ")]


def test_a_provider_that_builds_makes_the_session_snapshot_from_a_dockerfile(tmp_path):
    """The same steps as a sandbox's (laid in, worktrees, installs, `start` tagged), as one build from the base image
    whose context holds the checkout's tar and its install script: no sandbox, no commit."""
    m, c = mirror(tmp_path)
    b = Builder()
    ref, summary = image.session_snapshot(
        b, "base:1", start(m, c["m1"]), started=DAY(3), labels={"tuneloop.dev/org": "o"}
    )
    assert ref == "sha256:snap"
    ((built),) = b.builds
    assert built["labels"] == {"tuneloop.dev/org": "o", KIND: "session-snapshot"}
    assert built["cache"] is False, "the installs run again for every snapshot, as the network gives them now"
    df = built["dockerfile"]
    assert df.startswith("FROM base:1\n")
    runs = run_lines(df)
    assert runs[0] == "RUN mkdir -p /Users/b"
    assert "source=checkout-0.tar" in runs[1] and "tar -xf" in runs[1] and "-C /Users/b/r" in runs[1]
    assert "source=install-0.sh" in runs[-1] and "HOME=/Users/b" in runs[-1] and "timeout" in runs[-1]
    script = built["files"]["install-0.sh"].decode()
    assert "npm ci" in script and "git tag -f start" in script and "git reset -q base" in script
    untar(built["files"]["checkout-0.tar"], tmp_path / "laid")
    assert (tmp_path / "laid" / "m1.txt").read_text() == "m1"
    assert summary["installs"] and summary["failed"] == []


def test_a_built_snapshot_lays_other_repos_and_worktrees_as_a_sandbox_would(tmp_path):
    """Other repos laid in by their path's length, the worktrees made from the start's checkout once it is in, and
    the installs in the sandbox's order: other repos, worktrees, then the start's, whose toolchain is left."""
    (tmp_path / "r").mkdir()
    (tmp_path / "w").mkdir()
    m, c = mirror(tmp_path / "r")
    w, cw = mirror(tmp_path / "w")
    web = Checkout(
        path="/Users/b/projects/web", cwd="/Users/b/projects/web", repo="acme/web", commit=cw["m5"], branch="main",
        home="/Users/b", how="t", guessed=True, mirror=w,
    )  # fmt: skip
    fix = Checkout(
        path="/Users/b/r-fix", cwd="/Users/b/r-fix", repo="acme/r", commit=c["f6"], branch="fix", home="/Users/b",
        how="t", guessed=True, mirror=m, worktree=True,
    )  # fmt: skip
    b = Builder()
    image.session_snapshot(b, "base:1", start(m, c["m1"]), started=DAY(6), others=[web, fix])
    ((built),) = b.builds
    runs = run_lines(built["dockerfile"])
    laid = [r for r in runs if "tar -xf" in r]
    assert [r.split("-C ")[1] for r in laid] == ["/Users/b/r", "/Users/b/projects/web"]
    add = next(i for i, r in enumerate(runs) if "worktree add" in r)
    assert runs[add] == f"RUN git -C /Users/b/r worktree add -q -B fix /Users/b/r-fix {c['f6']}"
    assert image.GIT_SYSTEM in runs[add - 1] and add > runs.index(laid[-1])
    installs = [r for r in runs if "source=install-" in r]
    scripts = [built["files"][r.split("source=")[1].split(",")[0]].decode() for r in installs]
    assert [s.split("cd ", 2)[1].split(" ")[0] for s in scripts] == [
        "/Users/b/projects/web",
        "/Users/b/r-fix",
        "/Users/b/r",
    ]
    assert runs.index(installs[0]) > add


def test_a_built_snapshot_says_which_install_steps_failed_from_its_log(tmp_path):
    """The build's log has each RUN step's output, as BuildKit's plain progress prints it: an install step that
    failed (and was let fail) is the start's, or another repo's by its path."""
    (tmp_path / "r").mkdir()
    (tmp_path / "w").mkdir()
    m, c = mirror(tmp_path / "r")
    w, cw = mirror(tmp_path / "w")
    web = Checkout(
        path="/Users/b/projects/web", cwd="/Users/b/projects/web", repo="acme/web", commit=cw["m5"], branch="main",
        home="/Users/b", how="t", guessed=True, mirror=w,
    )  # fmt: skip
    log = "\n".join([
        "#7 [5/6] RUN --mount=type=bind,source=install-0.sh,target=/tmp/tuneloop-snapshot/install-0.sh HOME=/Users/b",
        "#7 3.112 [install] step 0 failed: npm ERR! code E404 npm ERR! 404 Not Found",
        "#7 DONE 3.2s",
        "#8 [6/6] RUN --mount=type=bind,source=install-1.sh,target=/tmp/tuneloop-snapshot/install-1.sh HOME=/Users/b",
        "#8 9.871 [install] step 1 failed: error: no such command: `fetch`",
        "#8 9.871 [install] step 1 is not a failure line: just output",
        "#8 DONE 9.9s",
    ])  # fmt: skip
    _, summary = image.session_snapshot(Builder(log), "base:1", start(m, c["m1"]), started=DAY(6), others=[web])
    assert summary["failed"] == [
        "/Users/b/projects/web: [install] step 0 failed: npm ERR! code E404 npm ERR! 404 Not Found",
        "[install] step 1 failed: error: no such command: `fetch`",
    ]


def test_a_failed_install_step_says_its_log_on_one_line():
    """So a build's log, which splits a RUN step's output by line, keeps the whole of it with the step."""
    script = image.install_script("/r", ["false"], DAY(1), tag=False)
    assert "| tr '\\n' ' '" in script


def test_rust_is_installed_without_its_docs(tmp_path):
    """AL-283: rustup's `default` profile is rust-docs too, 1.4 GB of the toolchain on 11-17, which nothing in a
    sandbox reads. So the minimal profile, with the repo's own components and, for `default` (rustup's when the repo
    names none), rustfmt and clippy, each once."""
    (tmp_path / "Cargo.toml").write_text("[package]\n")

    def rustup(toolchain_file: str | None) -> str:
        if toolchain_file is not None:
            (tmp_path / "rust-toolchain.toml").write_text(toolchain_file)
        return next(s for s in toolchain.installs(tmp_path) if s.startswith("rustup "))

    assert (
        rustup(None)
        == "rustup toolchain install stable --profile minimal -c rustfmt -c clippy && rustup default stable"
    )
    pinned = '[toolchain]\nchannel = "1.98"\nprofile = "default"\ncomponents = ["clippy", "rust-src"]\n'
    assert rustup(pinned) == (
        "rustup toolchain install 1.98 --profile minimal -c clippy -c rust-src -c rustfmt && rustup default 1.98"
    )
    assert rustup('[toolchain]\nchannel = "1.98"\n') == (
        "rustup toolchain install 1.98 --profile minimal -c rustfmt -c clippy && rustup default 1.98"
    ), "no profile named: rustup's own, `default`"
    assert rustup('[toolchain]\nchannel = "nightly"\nprofile = "minimal"\n') == (
        "rustup toolchain install nightly --profile minimal && rustup default nightly"
    )
