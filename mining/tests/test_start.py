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


def doc(start, calls=(), events=(), source="claude-code", threads=None, subagents=()):
    """`threads`: {call id: the subagent that made it}; the rest are the main thread's."""
    return Document(
        {
            "source": source,
            "sessionId": "s",
            "git": {"start": start, "events": list(events)},
            "project": {"cwd": start.get("cwd")},
            "subagents": list(subagents),
            "events": [
                {"kind": "assistant", "agentId": agent, "blocks": [{"type": "tool_use", "id": call_id}]}
                for call_id, agent in (threads or {}).items()
            ],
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
        "github.com:acme/router.git",  # an ssh remote as `git push` prints it (`To github.com:…`)
    ):
        assert repo_of_remote(remote) == "acme/router", remote
    assert repo_of_remote("git@gitlab.com:acme/router.git") == "gitlab.com/acme/router", (
        "another host's: its own mirror"
    )


def test_a_working_directory_named_like_another_hosts_mirror_starts_there(mirrors, tmp_path):
    m, commits = mirrors
    deep = tmp_path / "mirrors" / "org1" / "gitlab.example.com" / "group" / "sub"
    deep.mkdir(parents=True)
    git(tmp_path, "clone", "-q", "--bare", str(tmp_path / "work"), str(deep / "tools.git"))
    got = resolve(doc({"source": "working_directory", "cwd": "/Users/b/src/tools"}), m, started=DAY(2))
    assert (got.repo, got.commit, got.guessed) == ("gitlab.example.com/group/sub/tools", commits[0], True)


def test_a_start_no_mirror_holds_says_how_to_bring_its_repo_in(mirrors):
    m, _ = mirrors
    with pytest.raises(StartError, match="import it from the Import tab, or install the GitHub App on it"):
        resolve(doc({"source": "working_directory", "cwd": "/Users/b/src/elsewhere"}), m, started=DAY(2))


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


def shell_call(command, workdir=None, raw="", id="s", background=False, error=False):
    i = (
        {"command": command}
        | ({"workdir": workdir} if workdir else {})
        | ({"run_in_background": True} if background else {})
    )
    return {
        "id": id,
        "name": "Bash",
        "action": "shell",
        "input": i,
        "result": {"raw": raw} | ({"isError": True} if error else {}),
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
    there too, and a relative `git -C` into a folder no mirror holds is a repo the organization doesn't mirror. (Out
    of the session's folder, Claude Code puts the shell back after the line.)"""
    m, _ = mirrors
    d = started_in_router(
        [
            shell_call("cd ../projects/web && cat src/app.ts", raw="export {}\nShell cwd was reset to /Users/b/router"),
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


@pytest.mark.parametrize(
    "command, raw",
    [
        ("git push -u origin feat", "To github.com:acme/router.git\n * [new branch]      feat -> feat\n"),
        ("git fetch origin", "From https://github.com/acme/router\n   1a2b3c4..5d6e7f8  main       -> origin/main\n"),
    ],
)
def test_a_folder_whose_remote_git_printed_is_the_start_repos_is_a_worktree_on_the_branch_its_status_named(
    mirrors, command, raw
):
    """AL-230, 26abd7a1 (PR #141): "on branch `tierless-routing` on worktree …/tuneloop-router-tierless". The
    session started in the main checkout and did all its work in a sibling worktree an earlier session made. No
    listing names it, but its `git status` said which branch it had, and its `git push` printed the start repo's
    remote (`To github.com:tuneloop/tuneloop-router.git`); a fetch's `From` line names it too."""
    m, _ = mirrors
    feat = branched(m, "feat", days=(2,))
    status = (
        "On branch feat\nYour branch is ahead of 'origin/main' by 1 commit.\n\nnothing to commit, working tree clean\n"
    )
    d = started_in_router(
        [
            shell_call("cd /Users/b/router-x && git status && git log --oneline -3", raw=status),
            shell_call(f"cd /Users/b/router-x && {command}", raw=raw),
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
            shell_call(
                "cd /Users/b/router-x && git status && git push",
                raw="On branch feat\nTo github.com:acme/router.git\n   1a2b3c4..5d6e7f8  feat -> feat\n",
            ),
            shell_call("cd /Users/b/router && git worktree remove ../router-x && git worktree add ../router-x feat"),
        ]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert [(c.path, c.branch, c.commit) for c in found.checkouts] == [("/Users/b/router-x", "feat", feat[0])]
    assert found.unmirrored == []


def test_a_folder_holding_files_the_start_repo_has_whose_remote_is_another_repo_is_still_unmirrored(mirrors):
    """A folder's files tie it to no repo (any repo can have a `README.md`, a `src`), nor do a branch named and git
    run there: only a remote git printed there does. This folder holds a file the start repo has, and its push went
    to another repo."""
    m, _ = mirrors
    d = started_in_router(
        [
            shell_call("cd /Users/b/tools/cli && git status", raw="On branch main\n"),
            read_call("/Users/b/tools/cli/crates/core/lib.rs"),
            shell_call(
                "cd /Users/b/tools/cli && git push", raw="To github.com:b/cli.git\n   1a2b3c4..5d6e7f8  main -> main\n"
            ),
        ]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert (found.checkouts, found.unmirrored) == ([], ["/Users/b/tools/cli"])


def test_a_remote_printed_by_a_call_that_pushed_from_two_folders_ties_neither_to_the_start_repo(mirrors):
    """A push with nothing to send prints no remote (`Everything up-to-date`), so the one line a call that pushed
    from two folders printed could be either's."""
    m, _ = mirrors
    branched(m, "feat", days=(2,))
    d = started_in_router(
        [
            shell_call("cd /Users/b/router-x && git status", raw="On branch feat\n"),
            shell_call("cd /Users/b/tools/cli && git status", raw="On branch main\n"),
            shell_call(
                "git -C /Users/b/tools/cli push && git -C /Users/b/router-x push",
                raw="Everything up-to-date\nTo github.com:acme/router.git\n   1a2b3c4..5d6e7f8  feat -> feat\n",
            ),
        ]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert (found.checkouts, found.unmirrored) == ([], ["/Users/b/router-x", "/Users/b/tools/cli"])


NESTED = "/Users/b/router/.claude/worktrees/fix"


def test_a_worktree_inside_the_start_checkout_that_a_listing_names_is_a_checkout_on_its_branch(mirrors):
    """bb9e67ec's `git worktree list` named worktrees earlier sessions made inside the main checkout (Claude Code's
    `.claude/worktrees/<name>`). One the session then worked in is a worktree of the start's, as a sibling is."""
    m, commits = mirrors
    fix = branched(m, "fix", days=(2,))
    listing = f"/Users/b/router  {commits[0][:7]} [main]\n{NESTED}  {fix[0][:7]} [fix]\n"
    d = started_in_router([shell_call("git worktree list", raw=listing), read_call(f"{NESTED}/crates/core/lib.rs")])
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert [(c.path, c.cwd, c.repo, c.branch, c.commit, c.worktree) for c in found.checkouts] == [
        (NESTED, NESTED, "acme/router", "fix", fix[0], True)
    ]
    assert found.unmirrored == []


def test_a_push_from_a_folder_inside_the_start_checkout_ties_no_worktree_to_it(mirrors):
    """Every folder of the start's checkout pushes to the start repo's remote: inside it, only a listing tells a
    worktree from a folder. (A checkout named unlike its repo, so that no folder below it is named like a mirror.)"""
    m, commits = mirrors
    branched(m, "fix", days=(2,))
    inner = "/Users/b/work/rtr/.claude/worktrees/fix"
    started = {"source": "codex_header", "cwd": "/Users/b/work/rtr", "remote": "git@github.com:acme/router.git"}
    d = doc(
        started | {"commit": commits[1]},
        calls=[
            shell_call(f"cd {inner} && git status && git push", raw="On branch fix\nTo github.com:acme/router.git\n")
        ],
    )
    start = resolve(d, m, started=DAY(3))
    assert start.path == "/Users/b/work/rtr"
    found = others(d, start, m, started=DAY(3))
    assert (found.checkouts, found.unmirrored) == ([], [])


def test_a_worktree_enter_worktree_made_is_the_sessions_own_though_a_listing_names_it_after(mirrors):
    """Claude Code's EnterWorktree makes `.claude/worktrees/<name>`, and the replay makes it again, as a `git worktree
    add` of the session's: a listing that names it afterwards names no worktree that was there before."""
    m, commits = mirrors
    made = "/Users/b/router/.claude/worktrees/y"
    entered = {
        "id": "e",
        "name": "EnterWorktree",
        "action": "other",
        "input": {"name": "y"},
        "result": {"raw": f"Created worktree at “{made}” on branch “worktree-y”. The session is now working in it."},
        "ts": "2026-10-29T10:00:00Z",
    }
    listing = f"/Users/b/router  {commits[0][:7]} [main]\n{made}  {commits[1][:7]} [worktree-y]\n"
    d = started_in_router(
        [entered, shell_call("git worktree list", raw=listing), read_call(f"{made}/crates/core/lib.rs")]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert (found.checkouts, found.unmirrored) == ([], [])


# --- folders a shell variable names (AL-234) ------------------------------------------------------


def test_a_folder_a_shell_variable_names_is_no_unmirrored_repo(mirrors):
    """AL-234, bb9e67ec: a loop over worktrees from the projects folder ran `git -C $w status`, which was taken as
    the folder `$w` there and flagged as a repo no mirror holds. Where `$w` went isn't known."""
    m, _ = mirrors
    d = started_in_router(
        [
            shell_call(
                "cd /Users/b/projects && for w in router/.claude/worktrees/a test-pi /private/tmp/x; do "
                'echo "== $w"; git -C $w status --short | head -5; du -sh $w 2>/dev/null; done'
            )
        ]
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert (found.checkouts, found.unmirrored) == ([], [])


def test_a_remote_printed_by_a_call_that_also_pushed_from_a_folder_a_variable_names_ties_no_folder(mirrors):
    """The one remote line could be the push's from `$w`, wherever that was, as with two known folders."""
    m, _ = mirrors
    branched(m, "feat", days=(2,))
    d = started_in_router(
        [
            shell_call("cd /Users/b/router-x && git status", raw="On branch feat\n"),
            shell_call(
                "git -C $w push && git -C /Users/b/router-x push",
                raw="Everything up-to-date\nTo github.com:acme/router.git\n   1a2b3c4..5d6e7f8  feat -> feat\n",
            ),
        ]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert (found.checkouts, found.unmirrored) == ([], ["/Users/b/router-x"])


def test_a_branch_a_status_names_beside_a_status_in_a_folder_a_variable_names_is_no_worktrees(mirrors):
    """The one `On branch` line could be the status's in `$w`: the worktree its push tied to the start repo has no
    branch git showed, so it stays a repo no mirror holds."""
    m, _ = mirrors
    branched(m, "feat", days=(2,))
    d = started_in_router(
        [
            shell_call(
                "cd /Users/b/router-x && git push",
                raw="To github.com:acme/router.git\n   1a2b3c4..5d6e7f8  feat -> feat\n",
            ),
            shell_call("git -C /Users/b/router-x status; git -C $w status", raw="On branch feat\n"),
        ]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert (found.checkouts, found.unmirrored) == ([], ["/Users/b/router-x"])


# --- where the shell stood (AL-244) ---------------------------------------------------------------

INNER = "/Users/b/router/.claude/worktrees/x"


def worktree_call(tool, raw, **input):
    return {
        "id": "w",
        "name": tool,
        "action": "other",
        "input": input,
        "result": {"raw": raw},
        "ts": "2026-10-29T10:00:00Z",
    }


def test_a_relative_cd_goes_from_where_the_lines_before_left_the_shell(mirrors):
    """AL-244, 826f2adf (fifth study): Claude Code's Bash keeps its folder from one call to the next. The session cd'd
    into a worktree inside the main checkout, then `cd mining`, then ran `cd .. && cargo fmt --all; git status`: git
    ran at the worktree's root, not above where the session started, a folder no mirror holds."""
    m, _ = mirrors
    d = started_in_router(
        [
            shell_call(f"cd {INNER}"),
            shell_call("cd mining && ls"),
            shell_call("cd .. && cargo fmt --all; git status --short"),
        ]
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert (found.checkouts, found.unmirrored) == ([], [])


def test_a_failed_lines_cd_leaves_the_shell_where_it_was(mirrors):
    """Claude Code reads its shell's folder back only after a line that exits 0 (`… && eval '<line>' && pwd -P >|
    <file>`): a `cd crates && cargo build` that failed left the shell where the session started, so the next line's
    `cd ../projects/web` went from there (AL-273)."""
    m, _ = mirrors
    d = started_in_router(
        [
            shell_call("cd crates && cargo build", raw="error[E0425]: cannot find value", error=True),
            shell_call("cd ../projects/web && cat src/app.ts", raw="export {}\nShell cwd was reset to /Users/b/router"),
        ]
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert [(c.repo, c.path) for c in found.checkouts] == [("acme/web", "/Users/b/projects/web")]


def test_what_git_printed_after_a_relative_cd_is_from_where_the_shell_stood(mirrors):
    """The branch a `git status` named and the remote a `git push` printed tie the folder the shell stood in to the
    start repo, here a sibling worktree (one added to the session's folders, so Claude Code leaves the shell there)."""
    m, _ = mirrors
    feat = branched(m, "feat", days=(2,))
    d = started_in_router(
        [
            shell_call("cd /Users/b/router-x/crates && ls"),
            shell_call("cd .. && git status", raw="On branch feat\n"),
            shell_call("git push", raw="To github.com:acme/router.git\n   1a2b3c4..5d6e7f8  feat -> feat\n"),
        ]
    )
    start = resolve(d, m, started=DAY(3))
    found = others(d, start, m, started=DAY(3))
    assert [(c.path, c.branch, c.commit, c.worktree) for c in found.checkouts] == [
        ("/Users/b/router-x", "feat", feat[0], True)
    ]
    assert found.unmirrored == []


def test_a_reset_the_result_reports_sends_the_next_relative_cd_from_there(mirrors):
    """Claude Code puts the shell back when a line leaves it outside the session's folders, and says so at the end of
    the result ("Shell cwd was reset to …"), before any note of its own. A file a line printed that quotes the words
    (mid-line, as this code's own source does) moves nothing."""
    m, _ = mirrors
    reset = "\nShell cwd was reset to /Users/b/router"
    note = "\n[This command modified 1 file you've previously read: x.md. Call Read before editing.]"
    quoted = '64:_CWD_RESET = re.compile(r"Shell cwd was reset to (\\S+)")'
    d = started_in_router(
        [
            shell_call("cd /Users/b/router/crates && ls"),
            shell_call("cd /Users/b/tools/cli && git status", raw="On branch main" + reset + note),
            shell_call("cd ../secret && git log --oneline -1", raw="abc1234 x" + reset),
            shell_call("cd crates && grep -n reset plan.py", raw=quoted),
            shell_call("git -C ../../vault log --oneline -1"),
        ]
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert found.unmirrored == ["/Users/b/secret", "/Users/b/tools/cli", "/Users/b/vault"]


def test_a_cd_to_a_folder_the_line_doesnt_say_leaves_the_shell_unknown_until_an_absolute_one(mirrors):
    """`cd "$(git rev-parse --show-toplevel)/crates"`: where the shell went isn't known, nor is a relative folder after
    it, until a `cd` to a full path."""
    m, _ = mirrors
    d = started_in_router(
        [
            shell_call('cd "$(git rev-parse --show-toplevel)/crates" && ls'),
            shell_call("git -C ../secret log --oneline -1"),
            shell_call("cd /Users/b/router/crates"),
            shell_call("git -C ../../vault log --oneline -1"),
        ]
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert found.unmirrored == ["/Users/b/vault"]


def test_enter_worktree_moves_the_shell_into_its_worktree_and_exit_worktree_back(mirrors):
    """Claude Code's EnterWorktree switches the session into the worktree it made, and ExitWorktree back to where it
    started: a relative `cd` after each goes from there."""
    m, _ = mirrors
    d = started_in_router(
        [
            worktree_call("EnterWorktree", f"Created worktree at “{INNER}” on branch “worktree-x”.", name="x"),
            shell_call("cd .. && git worktree list"),
            shell_call("cd x/crates && ls"),
            worktree_call("ExitWorktree", f"Exited worktree at {INNER}.", action="keep"),
            shell_call("cd ../secret && git log --oneline -1"),
        ]
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert (found.checkouts, found.unmirrored) == ([], ["/Users/b/secret"])


def test_enter_worktree_into_an_existing_one_by_a_relative_path_goes_from_where_the_shell_stood(mirrors):
    """EnterWorktree's `path` to a worktree that exists may be relative: Claude Code resolves it from the shell's
    folder, and a relative folder after it goes from the worktree, here to another mirrored repo beside it."""
    m, _ = mirrors
    d = started_in_router(
        [
            shell_call("cd /Users/b/router/crates && ls"),
            worktree_call("EnterWorktree", "Switched to the worktree.", path="../../router-x"),
            shell_call("git -C ../web log --oneline -1"),
        ]
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert [(c.repo, c.path) for c in found.checkouts] == [("acme/web", "/Users/b/web")]


def test_a_subagents_line_starts_where_the_main_threads_shell_stands_and_moves_no_shell(mirrors):
    """Claude Code runs a subagent's line in the session's folder, where the main thread's shell stands, and throws
    its `cd`s away (`preventCwdChanges` for a call with an `agentId`: "Agent threads always have their cwd reset
    between bash calls"). Nor does a line it left running in the background move the shell (it reads the folder back
    only from a line that ended)."""
    m, _ = mirrors
    d = doc(
        {"source": "working_directory", "cwd": "/Users/b/router"},
        calls=[
            shell_call(f"cd {INNER}/mining", id="m1"),
            shell_call("cd .. && git status", id="a1"),
            shell_call("cd /Users/b/tools/cli && git status", id="a2"),
            shell_call("cd /Users/b/router && npm run dev", id="m2", background=True),
            shell_call("git -C ../secret log --oneline -1", id="a3"),
            shell_call("cd .. && git status", id="m3"),
        ],
        threads={"a1": "agent-1", "a2": "agent-1", "a3": "agent-1"},
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert found.unmirrored == ["/Users/b/tools/cli"]


def test_a_subagent_in_a_worktree_of_its_own_runs_where_the_session_doesnt_say(mirrors):
    """One spawned with `isolation: "worktree"` runs in its own worktree, which the wire never names: a relative
    folder of its lines isn't known."""
    m, _ = mirrors
    spawn = {
        "id": "t1",
        "name": "Agent",
        "action": "task_spawn",
        "input": {"prompt": "x", "isolation": "worktree"},
        "result": {"raw": "done"},
        "ts": "2026-10-29T10:00:00Z",
    }
    d = doc(
        {"source": "working_directory", "cwd": "/Users/b/router"},
        calls=[spawn, shell_call("cd .. && git status", id="a1")],
        threads={"a1": "agent-1"},
        subagents=[{"agentId": "agent-1", "toolUseId": "t1"}],
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert found.unmirrored == []


@pytest.mark.parametrize("source", ["codex", "opencode", "pi"])
def test_a_harness_that_starts_each_command_afresh_runs_it_from_its_workdir_or_the_start(mirrors, source):
    """Codex, opencode and pi start each command in its own `workdir`, else where the session started: a `cd` moves
    only the line it is in."""
    m, _ = mirrors
    d = doc(
        {"source": "working_directory", "cwd": "/Users/b/router"},
        calls=[
            shell_call("cd /Users/b/router/crates && ls"),
            shell_call("git -C ../secret log --oneline -1"),
            shell_call("cd src && ls", workdir="/Users/b/tools/cli"),
            shell_call("git -C ../vault log --oneline -1", workdir="/Users/b/tools/cli"),
        ],
        source=source,
    )
    start = resolve(d, m, started=DAY(2))
    found = others(d, start, m, started=DAY(2))
    assert found.unmirrored == ["/Users/b/secret", "/Users/b/tools/vault"]


def test_a_new_commit_pushed_after_a_repo_rename_resolves_even_when_the_checkout_keeps_the_old_remote(
    mirrors, tmp_path
):
    """When a repo is renamed (`acme/router` -> `acme/platform`), a stale mirror under the old name may lack a new
    commit while the developer's local checkout still sends the old remote URL. `resolve` falls back to the mirror
    holding the commit rather than failing on the frozen old mirror."""
    m, commits = mirrors
    work = tmp_path / "work"
    (work / "crates" / "core" / "lib.rs").write_text("// post-rename\n")
    git(work, "add", "-A")
    git(work, "commit", "-qm", "after rename", when=DAY(5))
    post_rename = git(work, "rev-parse", "HEAD")

    # Clone the updated repo as `acme/platform.git` while leaving `acme/router.git` frozen at DAY(3).
    git(tmp_path, "clone", "-q", "--bare", str(work), str(tmp_path / "mirrors" / "org1" / "acme" / "platform.git"))

    got = resolve(
        doc(
            {
                "source": "codex_header",
                "cwd": "/Users/b/projects/router",
                "remote": "git@github.com:acme/router.git",
                "branch": "main",
                "commit": post_rename,
            }
        ),
        m,
        started=DAY(6),
    )
    assert (got.repo, got.commit, got.guessed) == ("acme/platform", post_rename, False)


def test_a_recorded_rename_alias_resolves_old_remotes_and_old_folder_names(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    git(work, "config", "user.email", "t@t")
    git(work, "config", "user.name", "t")
    (work / "README.md").write_text("# tuneloop\n")
    git(work, "add", "-A")
    git(work, "commit", "-qm", "init", when=DAY(1))
    sha = git(work, "rev-parse", "HEAD")

    root = tmp_path / "mirrors"
    (root / "org1" / "tuneloop").mkdir(parents=True)
    git(tmp_path, "clone", "-q", "--bare", str(work), str(root / "org1" / "tuneloop" / "tuneloop.git"))
    m = Mirrors(root, "org1")
    m.record_alias("tuneloop/tuneloop-router", "tuneloop/tuneloop")

    # 1. Session whose remote still says tuneloop-router.git
    by_remote = resolve(
        doc(
            {
                "source": "codex_header",
                "cwd": "/Users/b/projects/tuneloop-router",
                "remote": "git@github.com:tuneloop/tuneloop-router.git",
                "commit": sha,
            }
        ),
        m,
        started=DAY(2),
    )
    assert (by_remote.repo, by_remote.commit) == ("tuneloop/tuneloop", sha)

    # 2. Session with working directory alone (`rev=None`) still named `tuneloop-router`
    by_folder = resolve(
        doc({"source": "working_directory", "cwd": "/Users/b/projects/tuneloop-router"}),
        m,
        started=DAY(2),
    )
    assert (by_folder.repo, by_folder.commit, by_folder.guessed) == ("tuneloop/tuneloop", sha, True)
