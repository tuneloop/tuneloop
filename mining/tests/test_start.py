"""Where a session started, resolved against the organization's mirrors."""

import os
import subprocess

import pytest

from tuneloop_mining.mirror import Mirrors, repo_of_remote
from tuneloop_mining.session import Document
from tuneloop_mining.start import StartError, others, resolve

DAY = lambda n: 1_700_000_000 + n * 86400


def git(d, *a, when=None):
    env = {
        **os.environ,
        **({"GIT_AUTHOR_DATE": f"{when} +0000", "GIT_COMMITTER_DATE": f"{when} +0000"} if when else {}),
    }
    return subprocess.run(["git", "-C", str(d), *a], capture_output=True, text=True, check=True, env=env).stdout.strip()


@pytest.fixture
def mirrors(tmp_path):
    """`acme/router` with `crates/core/lib.rs` in two commits (days 1 and 3),
    mirrored as `Mirrors.open` lays it out, beside an unrelated repo."""
    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    git(work, "config", "user.email", "t@t")
    git(work, "config", "user.name", "t")
    commits = []
    for n in (1, 3):
        (work / "crates" / "core").mkdir(parents=True, exist_ok=True)
        (work / "crates" / "core" / "lib.rs").write_text(f"// day {n}\n")
        git(work, "add", "-A")
        git(work, "commit", "-qm", f"day {n}", when=DAY(n))
        commits.append(git(work, "rev-parse", "HEAD"))
    root = tmp_path / "mirrors"
    (root / "org1" / "acme").mkdir(parents=True)
    git(tmp_path, "clone", "-q", "--bare", str(work), str(root / "org1" / "acme" / "router.git"))
    other = tmp_path / "other"
    (other / "src").mkdir(parents=True)
    git(other, "init", "-q", "-b", "main")
    (other / "src" / "app.ts").write_text("export {}\n")
    git(other, "add", "-A")
    git(other, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x", when=DAY(1))
    git(tmp_path, "clone", "-q", "--bare", str(other), str(root / "org1" / "acme" / "web.git"))
    return Mirrors(root, "org1"), commits


def doc(start, calls=(), events=()):
    return Document(
        {
            "source": "claude-code",
            "sessionId": "s",
            "git": {"start": start, "events": list(events)},
            "project": {"cwd": start.get("cwd")},
            "events": [],
            "toolCalls": list(calls),
        }
    )


def read_call(path):
    return {
        "id": "c",
        "name": "Read",
        "action": "file_read",
        "input": {"file_path": path},
        "target": {"paths": [path]},
        "result": {"raw": "1\tx\n"},
        "ts": "2026-10-29T10:00:00Z",
    }


def test_remotes_in_their_forms_name_the_repo():
    for remote in (
        "git@github.com:acme/router.git",
        "https://github.com/acme/router",
        "https://x@github.com/acme/router.git/",
    ):
        assert repo_of_remote(remote) == "acme/router", remote
    assert repo_of_remote("git@gitlab.com:acme/router.git") is None


def test_a_short_hash_finds_its_repo_and_full_commit(mirrors):
    m, commits = mirrors
    got = resolve(
        doc({"source": "claude_code_git_status", "cwd": "/Users/b/router", "branch": "main", "commit": commits[0][:7]}),
        m,
        started=DAY(2),
    )
    assert (got.repo, got.commit, got.branch, got.guessed) == ("acme/router", commits[0], "main", False)
    assert (got.path, got.home) == ("/Users/b/router", "/Users/b")


def test_a_header_remote_names_the_repo(mirrors):
    m, commits = mirrors
    got = resolve(
        doc(
            {
                "source": "codex_header",
                "cwd": "/home/b/src/router",
                "remote": "git@github.com:acme/router.git",
                "commit": commits[1],
            }
        ),
        m,
        started=DAY(4),
    )
    assert (got.repo, got.commit, got.home) == ("acme/router", commits[1], "/home/b")


def test_a_session_started_in_a_subfolder_has_its_checkout_at_the_repo_root(mirrors):
    """The working directory is where the agent ran; the checkout is where the
    session's files sit in the repo."""
    m, commits = mirrors
    got = resolve(
        doc(
            {"source": "claude_code_git_status", "cwd": "/Users/b/router/crates", "commit": commits[0][:7]},
            calls=[read_call("/Users/b/router/crates/core/lib.rs")],
        ),
        m,
        started=DAY(2),
    )
    assert got.path == "/Users/b/router"


def test_a_working_directory_alone_is_the_default_branch_when_the_session_started(mirrors):
    m, commits = mirrors
    got = resolve(doc({"source": "working_directory", "cwd": "/Users/b/router"}), m, started=DAY(2))
    assert (got.repo, got.commit, got.guessed) == ("acme/router", commits[0], True)
    assert (
        resolve(doc({"source": "working_directory", "cwd": "/Users/b/router"}), m, started=DAY(4)).commit == commits[1]
    )


def test_a_session_the_mirrors_cant_place_says_why(mirrors):
    m, _ = mirrors
    with pytest.raises(StartError, match="no mirrored repo"):
        resolve(doc({"source": "working_directory", "cwd": "/Users/b/elsewhere"}), m, started=DAY(2))
    with pytest.raises(StartError, match="recorded no start"):
        resolve(Document({"source": "claude-code", "events": [], "toolCalls": []}), m, started=DAY(2))


def shell_call(command, workdir=None, raw=""):
    i = {"command": command} | ({"workdir": workdir} if workdir else {})
    return {
        "id": "s",
        "name": "Bash",
        "action": "shell",
        "input": i,
        "result": {"raw": raw},
        "ts": "2026-10-29T10:00:00Z",
    }


def started_in_router(calls):
    return doc({"source": "working_directory", "cwd": "/Users/b/router"}, calls=calls)


def test_another_mirrored_repo_the_session_reads_is_a_checkout_of_its_own(mirrors):
    """d2d481d9 (2026-11-04, PR #119) ported tuneloop-enterprise's replay into tuneloop-router with scripts that
    opened enterprise's files, and read others with `cd … && sed`. A folder below the home folder named like a mirrored
    repo, holding what the session named in it, is that repo: where its default branch stood when the session
    started."""
    m, _ = mirrors
    web = m.named("acme/web")
    d = started_in_router(
        [
            shell_call("python3 - <<'EOF'\nsrc = open('/Users/b/projects/web/src/app.ts').read()\nEOF"),
            shell_call("cd ~/projects/web/src && sed -n 1,5p app.ts"),
            read_call("/Users/b/router/crates/core/lib.rs"),
        ]
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    (web_checkout,) = found.checkouts
    assert (web_checkout.repo, web_checkout.path, web_checkout.cwd) == (
        "acme/web",
        "/Users/b/projects/web",
        "/Users/b/projects/web",
    )
    assert (web_checkout.commit, web_checkout.guessed) == (web.git("rev-parse", "main").strip(), True)
    assert (web_checkout.branch, web_checkout.home) == ("main", "/Users/b")
    assert found.unmirrored == []


def test_the_start_repo_and_folders_only_named_like_a_repo_are_no_other_checkout(mirrors):
    """What the start's checkout holds is the start's; a folder named like the start's own repo elsewhere is no second
    repo (a second checkout of it is left as it was); a folder named like a mirrored repo whose files aren't in it is
    not that repo."""
    m, _ = mirrors
    d = started_in_router(
        [
            read_call("/Users/b/router/crates/core/lib.rs"),
            read_call("/Users/b/old/router/crates/core/lib.rs"),
            read_call("/Users/b/notes/web/todo.md"),
        ]
    )
    start = resolve(d, m, started=DAY(2))
    assert others(d, start, m, started=DAY(2)).checkouts == []


def test_a_repo_the_session_ran_git_in_that_no_mirror_holds_is_named_unmirrored(mirrors):
    """Git there says it is a repo; a plain read of a folder outside says nothing, and stays an outside-file read."""
    m, _ = mirrors
    d = started_in_router(
        [
            shell_call("git -C /Users/b/secret log --oneline -3"),
            shell_call("cd ~/tools/cli && git status --short"),
            shell_call("cat /Users/b/notes/plan.md"),
            shell_call("git status", workdir="/Users/b/scratch"),
            shell_call("cd /tmp/try && git init -q"),  # scratch space, not the developer's repos
        ]
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert found.checkouts == []
    assert found.unmirrored == ["/Users/b/scratch", "/Users/b/secret", "/Users/b/tools/cli"]


def test_a_root_sessions_command_paths_find_its_other_repo(mirrors):
    """A session run as root (a devcontainer) has its home at /root, as `home_of` reads it."""
    m, _ = mirrors
    d = doc(
        {"source": "working_directory", "cwd": "/root/router"}, calls=[shell_call("cat /root/projects/web/src/app.ts")]
    )
    start = resolve(d, m, started=DAY(2))
    assert [(c.repo, c.path) for c in others(d, start, m, started=DAY(2)).checkouts] == [
        ("acme/web", "/root/projects/web")
    ]


def test_a_repo_the_session_reaches_by_a_relative_folder_is_found_too(mirrors):
    """`cd ../projects/web` from where the session ran names the folder as much as its full path does; a `git -C`
    there too, and a relative `git -C` into a folder no mirror holds is a repo the organization doesn't mirror."""
    m, _ = mirrors
    d = started_in_router(
        [
            shell_call("cd ../projects/web && cat src/app.ts"),
            shell_call("git -C ../secret log --oneline -1"),
        ]
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert [(c.repo, c.path) for c in found.checkouts] == [("acme/web", "/Users/b/projects/web")]
    assert found.unmirrored == ["/Users/b/secret"]


# --- worktrees of the start's repo (AL-230) ------------------------------------------------------


def branched(m, name, days):
    """Branch `name` in acme/router's mirror, from main, with a commit on each of `days`; its commits."""
    mirror = m.named("acme/router")
    work = mirror.path.parent / f"{name}-work"
    git(mirror.path.parent, "clone", "-q", str(mirror.path), str(work))
    git(work, "checkout", "-q", "-b", name, "origin/main")
    out = []
    for n in days:
        (work / f"{name}.txt").write_text(f"day {n}\n")
        git(work, "add", "-A")
        git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", f"{name} {n}", when=DAY(n))
        out.append(git(work, "rev-parse", "HEAD"))
    git(work, "push", "-q", "origin", name)
    return out


def test_a_worktree_of_the_start_repo_that_a_listing_names_is_a_checkout_on_its_branch(mirrors):
    """AL-230, b1be916e (PR #142): the session began in the main checkout, whose `git worktree list` named a sibling
    worktree on `feat` that an earlier session made, and then ran git in it. That folder is no repo of its own but
    a worktree of the start's, on `feat` where it stood when the session started. One the session never used isn't."""
    m, commits = mirrors
    feat = branched(m, "feat", days=(2, 4))
    listing = (
        f"/Users/b/router        {commits[0][:7]} [main]\n"
        f"/Users/b/router-x      {feat[1][:7]} [feat]\n"
        "/Users/b/router-old    abc1234 (detached HEAD) prunable\n"
    )
    d = started_in_router(
        [
            shell_call("cd /Users/b/router && git worktree list", raw=listing),
            shell_call("cd /Users/b/router-x && git status --short | head -20"),
        ]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    (wt,) = found.checkouts
    assert (wt.path, wt.cwd, wt.repo, wt.branch, wt.worktree) == (
        "/Users/b/router-x",
        "/Users/b/router-x",
        "acme/router",
        "feat",
        True,
    )
    assert (wt.commit, wt.guessed, wt.home) == (feat[0], True, "/Users/b")
    assert found.unmirrored == []


def test_a_folder_holding_the_start_repos_files_where_git_status_named_its_branch_is_a_worktree_on_it(mirrors):
    """AL-230, 26abd7a1 (PR #141): "on branch `tierless-routing` on worktree …/tuneloop-router-tierless". The
    session started in the main checkout and did all its work in a sibling worktree an earlier session made. No
    listing names it, but git ran there, its `git status` said which branch it had, and the files the session read
    there are the start repo's."""
    m, _ = mirrors
    feat = branched(m, "feat", days=(2,))
    status = (
        "On branch feat\nYour branch is ahead of 'origin/main' by 1 commit.\n\nnothing to commit, working tree clean\n"
    )
    d = started_in_router(
        [
            shell_call("cd /Users/b/router-x && git status && git log --oneline -3", raw=status),
            read_call("/Users/b/router-x/crates/core/lib.rs"),
        ]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert [(c.path, c.repo, c.branch, c.commit, c.worktree) for c in found.checkouts] == [
        ("/Users/b/router-x", "acme/router", "feat", feat[0], True)
    ]
    assert found.unmirrored == []


def test_a_worktree_the_session_made_is_its_own_and_no_unmirrored_repo(mirrors):
    """bb9e67ec (PR #118) and b1be916e made sibling worktrees with `git worktree add ../x …` and worked in them, by
    `git -C` and by `cd` into a folder below one. The replay makes them as the session did: neither a checkout to lay
    in nor a repo no mirror holds."""
    m, _ = mirrors
    d = started_in_router(
        [
            shell_call(
                "cd /Users/b/router && git worktree add -q ../router-y -b y origin/main "
                "&& git -C ../router-y log --oneline -1"
            ),
            shell_call("cd /Users/b/router-y/crates && git status --short"),
            read_call("/Users/b/router-y/crates/core/lib.rs"),
        ]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert (found.checkouts, found.unmirrored) == ([], [])


def test_a_worktree_the_session_used_before_it_removed_and_added_it_again_was_there_at_its_start(mirrors):
    """A review round after the cleanup: the worktree was there (the session ran git in it) before its own `git
    worktree add` made it again."""
    m, _ = mirrors
    feat = branched(m, "feat", days=(2,))
    d = started_in_router(
        [
            shell_call("cd /Users/b/router-x && git status", raw="On branch feat\n"),
            read_call("/Users/b/router-x/crates/core/lib.rs"),
            shell_call("cd /Users/b/router && git worktree remove ../router-x && git worktree add ../router-x feat"),
        ]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert [(c.path, c.branch, c.commit) for c in found.checkouts] == [("/Users/b/router-x", "feat", feat[0])]
    assert found.unmirrored == []


def test_a_folder_git_ran_in_that_holds_none_of_the_start_repos_files_is_still_unmirrored(mirrors):
    """A branch named and git run there aren't enough: the folder must hold the start repo's files."""
    m, _ = mirrors
    d = started_in_router(
        [
            shell_call("cd /Users/b/tools/cli && git status", raw="On branch main\n"),
            read_call("/Users/b/tools/cli/src/cli.py"),
        ]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert (found.checkouts, found.unmirrored) == ([], ["/Users/b/tools/cli"])
