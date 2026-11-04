"""Where a session started, resolved against the organization's mirrors."""

import os
import subprocess

import pytest

from tuneloop_mining.mirror import Mirrors, repo_of_remote
from tuneloop_mining.session import Document
from tuneloop_mining.start import StartError, resolve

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
    other.mkdir()
    git(other, "init", "-q", "-b", "main")
    git(other, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x")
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
