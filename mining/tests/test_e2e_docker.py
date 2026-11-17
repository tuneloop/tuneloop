"""The whole snapshot on a real Docker daemon: a session's snapshot, a task
replayed onto it with the real driver, and the task's image started again.

E5's exit, in small: an edit made by a `python3 - <<PY` script is in the
task's snapshot, and starting the snapshot gives the tree the driver left.
Skipped unless a Docker daemon answers; it builds a small base image (network
for its first build). The image is tools alone, as an organization's own may
be: no git identity, no `safe.directory`."""

import json
import subprocess
import textwrap

import pytest

import sandbox_under_test as sut
from tuneloop_mining import image, snapshot
from tuneloop_mining.mirror import Mirrors
from tuneloop_mining.plan import build_plan
from tuneloop_mining.session import Document
from tuneloop_mining.start import resolve


def docker_answers() -> bool:
    try:
        return subprocess.run(["docker", "version"], capture_output=True, timeout=5).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


pytestmark = [pytest.mark.docker, pytest.mark.skipif(not docker_answers(), reason="no Docker daemon answers")]

BASE = "tuneloop-mining-test-base:1"
DOCKERFILE = textwrap.dedent("""\
    FROM debian:bookworm-slim
    RUN apt-get update && apt-get install -y --no-install-recommends git python3 ca-certificates \\
        && rm -rf /var/lib/apt/lists/*
""")


@pytest.fixture(scope="module")
def base_image():
    subprocess.run(
        ["docker", "build", "-q", "-t", BASE, "-"], input=DOCKERFILE.encode(), check=True, capture_output=True
    )
    return BASE


@pytest.fixture
def made():
    """The images a test commits, removed after it, children first: they are tagged, so no prune takes them."""
    refs = []
    yield refs
    sut.remove(refs[::-1])


def git(d, *a):
    env = {
        "GIT_AUTHOR_DATE": "1761700000 +0000",
        "GIT_COMMITTER_DATE": "1761700000 +0000",
        "HOME": str(d),
        "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
    }
    return subprocess.run(["git", "-C", str(d), *a], capture_output=True, text=True, check=True, env=env).stdout.strip()


def at(second):
    return f"2025-10-29T10:00:{second:02d}.000Z"


def test_a_scripted_edit_and_the_tasks_own_edit_land_in_their_snapshots(tmp_path, base_image, made):
    from tuneloop_mining.sandbox import provider_for

    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    (work / "a.py").write_text("x = 1\n")
    git(work, "add", "-A")
    git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "one")
    commit = git(work, "rev-parse", "HEAD")
    (tmp_path / "m" / "o1" / "acme").mkdir(parents=True)
    git(tmp_path, "clone", "-q", "--bare", str(work), str(tmp_path / "m" / "o1" / "acme" / "router.git"))

    script = (
        "python3 - <<'PY'\np = 'a.py'\ntext = open(p).read()\nopen(p, 'w').write(text.replace('x = 1', 'x = 10'))\nPY"
    )
    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s1",
            "startedAt": at(0),
            "project": {"cwd": "/home/dev/router"},
            "git": {
                "start": {
                    "source": "claude_code_git_status",
                    "cwd": "/home/dev/router",
                    "branch": "main",
                    "commit": commit[:7],
                }
            },
            "events": [
                {"kind": "user", "requestId": "r1", "ts": at(1), "blocks": []},
                {"kind": "assistant", "ts": at(2), "blocks": [{"type": "tool_use", "id": "c1"}]},
                {"kind": "user", "requestId": "r2", "ts": at(10), "blocks": []},
                {"kind": "assistant", "ts": at(11), "blocks": [{"type": "tool_use", "id": "c2"}]},
            ],
            "toolCalls": [
                {
                    "id": "c1",
                    "name": "Bash",
                    "action": "shell",
                    "input": {"command": f"cd /home/dev/router && {script}\ngit commit -qam scripted"},
                    "result": {"raw": ""},
                    "ts": at(2),
                },
                {
                    "id": "c2",
                    "name": "Edit",
                    "action": "file_write",
                    "input": {"file_path": "/home/dev/router/a.py", "old_string": "x = 10", "new_string": "x = 11"},
                    "result": {"raw": "ok"},
                    "ts": at(11),
                },
            ],
        }
    )
    span = doc.span("main", "r2", "r2", {"r1", "r2"})
    start = resolve(doc, Mirrors(tmp_path / "m", "o1"), started=1761730000)
    p = build_plan(doc, span, start)
    provider = provider_for("docker")

    session_ref, _ = image.session_snapshot(provider, base_image, start, started=1761730000)
    made.append(session_ref)
    ran = snapshot.run(provider, session_ref, p, image.needs_pack(start.mirror, p["needs"], have=[start.commit]))
    made.append(ran["ref"])
    v = snapshot.verdict(p, ran, "coding:implement", evidence_of=lambda files: {"kept": 1.0, "lines": 2})
    assert v["reference"]["patch"].count("+x = 11") == 1, v

    box = provider.start(ran["ref"])
    try:
        assert box.exec("cat /home/dev/router/a.py", timeout=30).stdout == "x = 10\n", (
            "the script's edit, before the task's"
        )
        head = box.exec("git -C /home/dev/router log -1 --format=%s", timeout=30)
        assert head.stdout.strip() == "scripted", (
            f"the session's own commit, made with no identity in the image: {head}"
        )
        tagged = box.exec("cd /home/dev/router && git rev-parse -q --verify refs/tags/start", timeout=30)
        assert tagged.code == 0 and tagged.stdout.strip()
        assert box.exec("test -e /rerun", timeout=30).code != 0, "nothing of the replay's own"
    finally:
        box.close()


def test_a_task_in_a_worktree_the_session_entered_has_its_reference_from_there(tmp_path, base_image, made):
    """EnterWorktree under an ignored `.claude/`, as Claude Code makes them:
    the work is the worktree's, and the main checkout never sees it."""
    from tuneloop_mining.sandbox import provider_for

    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    (work / "a.py").write_text("x = 1\n")
    (work / ".gitignore").write_text(".claude/\n")
    git(work, "add", "-A")
    git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "one")
    commit = git(work, "rev-parse", "HEAD")
    (tmp_path / "m" / "o1" / "acme").mkdir(parents=True)
    git(tmp_path, "clone", "-q", "--bare", str(work), str(tmp_path / "m" / "o1" / "acme" / "router.git"))

    wt = "/home/dev/router/.claude/worktrees/fix"
    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s1",
            "startedAt": at(0),
            "project": {"cwd": "/home/dev/router"},
            "git": {
                "start": {
                    "source": "claude_code_git_status",
                    "cwd": "/home/dev/router",
                    "branch": "main",
                    "commit": commit[:7],
                }
            },
            "events": [
                {"kind": "user", "requestId": "r1", "ts": at(1), "blocks": []},
                {"kind": "assistant", "ts": at(2), "blocks": [{"type": "tool_use", "id": "c1"}]},
                {"kind": "user", "requestId": "r2", "ts": at(10), "blocks": []},
                {"kind": "assistant", "ts": at(11), "blocks": [{"type": "tool_use", "id": "c2"}]},
            ],
            "toolCalls": [
                {
                    "id": "c1",
                    "name": "EnterWorktree",
                    "action": "other",
                    "input": {"name": "fix"},
                    "result": {
                        "raw": f"Created worktree at {wt} on branch worktree-fix. The session is now working in the worktree."
                    },
                    "ts": at(2),
                },
                {
                    "id": "c2",
                    "name": "Edit",
                    "action": "file_write",
                    "input": {"file_path": f"{wt}/a.py", "old_string": "x = 1", "new_string": "x = 2"},
                    "result": {"raw": "ok"},
                    "ts": at(11),
                },
            ],
        }
    )
    span = doc.span("main", "r2", "r2", {"r1", "r2"})
    start = resolve(doc, Mirrors(tmp_path / "m", "o1"), started=1761730000)
    p = build_plan(doc, span, start)
    provider = provider_for("docker")

    session_ref, _ = image.session_snapshot(provider, base_image, start, started=1761730000)
    made.append(session_ref)
    ran = snapshot.run(provider, session_ref, p)
    made.append(ran["ref"])
    v = snapshot.verdict(p, ran, "coding:implement", evidence_of=lambda files: {"kept": 1.0, "lines": 2})
    assert json.loads(ran["task"]["task.json"])["checkout"] == wt
    assert v["status"] == "ok" and "+x = 2" in v["reference"]["patch"], v

    box = provider.start(ran["ref"])
    try:
        assert box.exec(f"cat {wt}/a.py", timeout=30).stdout == "x = 1\n", "the task's snapshot: before the task's edit"
        assert box.exec("cat /home/dev/router/a.py", timeout=30).stdout == "x = 1\n"
    finally:
        box.close()


def test_a_whole_sessions_reference_is_what_its_calls_changed_where_they_made_it(tmp_path, base_image, made):
    """A study's session prep (`study/prep.py`): its whole main thread replayed from the session snapshot. Its
    first turn edits the checkout; its second makes a worktree with a command and edits there. The reference keeps
    both, a patch per checkout labelled by where it is and what it was diffed from, and nothing is flagged."""
    from tuneloop_mining.blobs import LocalBlobs
    from tuneloop_mining.sandbox import provider_for
    from tuneloop_mining.study import prep

    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    (work / "a.py").write_text("x = 1\n")
    git(work, "add", "-A")
    git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "one")
    commit = git(work, "rev-parse", "HEAD")
    (tmp_path / "m" / "o1" / "acme").mkdir(parents=True)
    git(tmp_path, "clone", "-q", "--bare", str(work), str(tmp_path / "m" / "o1" / "acme" / "router.git"))

    home, wt = "/home/dev/router", "/home/dev/router-wt"

    def call(id, second, name, action, inp, raw="ok"):
        return {"id": id, "name": name, "action": action, "input": inp, "result": {"raw": raw}, "ts": at(second)}

    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s1",
            "startedAt": at(0),
            "project": {"cwd": home},
            "git": {"start": {"source": "claude_code_git_status", "cwd": home, "branch": "main", "commit": commit[:7]}},
            "events": [
                {"kind": "user", "requestId": "r1", "ts": at(1), "blocks": []},
                {"kind": "assistant", "ts": at(2), "blocks": [{"type": "tool_use", "id": "c1"}]},
                {"kind": "user", "requestId": "r2", "ts": at(10), "blocks": []},
                *(
                    {"kind": "assistant", "ts": at(s), "blocks": [{"type": "tool_use", "id": c}]}
                    for c, s in (("c2", 11), ("c3", 12), ("c4", 13))
                ),
            ],
            "toolCalls": [
                call(
                    "c1",
                    2,
                    "Edit",
                    "file_write",
                    {"file_path": f"{home}/a.py", "old_string": "x = 1", "new_string": "x = 2"},
                ),
                call("c2", 11, "Bash", "shell", {"command": f"git worktree add -q -b wt {wt}"}, ""),
                call("c3", 12, "Write", "file_write", {"file_path": f"{wt}/b.py", "content": "b = 1\n"}),
                call(
                    "c4",
                    13,
                    "Edit",
                    "file_write",
                    {"file_path": f"{wt}/a.py", "old_string": "x = 1", "new_string": "x = 3"},
                ),
            ],
        }
    )
    openings = {"r1", "r2"}
    start = resolve(doc, Mirrors(tmp_path / "m", "o1"), started=1761730000)
    provider = provider_for("docker")
    session_ref, _ = image.session_snapshot(provider, base_image, start, started=1761730000)
    made.append(session_ref)
    blobs = LocalBlobs(tmp_path / "blobs")

    got = prep.reference(
        doc, prep.candidate(doc, openings, "s1"), openings, start, provider, session_ref, [start.commit], blobs
    )
    assert got["flags"] == [], got["flags"]
    assert [{k: p[k] for k in ("checkout", "branch", "from", "base", "files")} for p in got["patches"]] == [
        {"checkout": wt, "branch": "wt", "from": "made", "base": commit, "files": ["a.py", "b.py"]},
        {"checkout": home, "branch": "main", "from": "start", "base": commit, "files": ["a.py"]},
    ]
    fix, main = (blobs.get(p["patch_blob"]).decode() for p in got["patches"])
    assert "-x = 1\n+x = 3\n" in fix and "+b = 1\n" in fix and "+x = 2" not in fix, fix
    assert "-x = 1\n+x = 2\n" in main and "b.py" not in main, main
    assert got["summary"]["steps"] == {"before": 0, "task": 4}


@pytest.mark.parametrize("wt", ["/home/dev/router-b", "/home/dev/router/.claude/worktrees/b"])
def test_a_session_that_worked_in_a_worktree_made_before_it_has_its_reference_there(tmp_path, base_image, wt, made):
    """AL-230, 26abd7a1 (PR #141): the session started in the main checkout and worked in a sibling worktree an
    earlier session made, on branch `b` (the main checkout's `git worktree list` says so); or in one inside the main
    checkout, as Claude Code makes them, which this repo doesn't ignore. The snapshot has it, made from the start's
    checkout on `b` where it stood when the session started; the session's edit and commit there land in it, the
    reference is a patch of `b` alone, and nothing is flagged."""
    from tuneloop_mining.blobs import LocalBlobs
    from tuneloop_mining.sandbox import provider_for
    from tuneloop_mining.start import others
    from tuneloop_mining.study import prep

    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    (work / "a.py").write_text("x = 1\n")
    git(work, "add", "-A")
    git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "one")
    commit = git(work, "rev-parse", "HEAD")
    git(work, "checkout", "-q", "-b", "b")
    (work / "a.py").write_text("x = 'b'\n")
    git(work, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "on b")
    on_b = git(work, "rev-parse", "HEAD")
    git(work, "checkout", "-q", "main")
    (tmp_path / "m" / "o1" / "acme").mkdir(parents=True)
    git(tmp_path, "clone", "-q", "--bare", str(work), str(tmp_path / "m" / "o1" / "acme" / "router.git"))

    home = "/home/dev/router"
    listing = f"{home}  {commit[:7]} [main]\n{wt}  {on_b[:7]} [b]\n"

    def call(id, second, name, action, inp, raw="ok"):
        return {"id": id, "name": name, "action": action, "input": inp, "result": {"raw": raw}, "ts": at(second)}

    doc = Document(
        {
            "source": "claude-code",
            "sessionId": "s1",
            "startedAt": at(0),
            "project": {"cwd": home},
            "git": {"start": {"source": "claude_code_git_status", "cwd": home, "branch": "main", "commit": commit[:7]}},
            "events": [
                {"kind": "user", "requestId": "r1", "ts": at(1), "blocks": []},
                *(
                    {"kind": "assistant", "ts": at(s), "blocks": [{"type": "tool_use", "id": c}]}
                    for c, s in (("c1", 2), ("c2", 3), ("c3", 4))
                ),
            ],
            "toolCalls": [
                call("c1", 2, "Bash", "shell", {"command": f"cd {home} && git worktree list"}, listing),
                call(
                    "c2",
                    3,
                    "Edit",
                    "file_write",
                    {"file_path": f"{wt}/a.py", "old_string": "x = 'b'", "new_string": "x = 'edited'"},
                ),
                call("c3", 4, "Bash", "shell", {"command": f"cd {wt} && git commit -qam edit"}, ""),
            ],
        }
    )
    openings = {"r1"}
    mirrors = Mirrors(tmp_path / "m", "o1")
    start = resolve(doc, mirrors, started=1761730000)
    found = others(doc, start, mirrors, started=1761730000)
    assert [(c.path, c.branch, c.commit, c.worktree) for c in found.checkouts] == [(wt, "b", on_b, True)]
    provider = provider_for("docker")
    session_ref, _ = image.session_snapshot(provider, base_image, start, started=1761730000, others=found.checkouts)
    made.append(session_ref)
    blobs = LocalBlobs(tmp_path / "blobs")

    got = prep.reference(
        doc,
        prep.candidate(doc, openings, "s1"),
        openings,
        start,
        provider,
        session_ref,
        [start.commit],
        blobs,
        others=found,
    )
    assert got["flags"] == [], got["flags"]
    assert [{k: p[k] for k in ("checkout", "branch", "from", "base", "files")} for p in got["patches"]] == [
        {"checkout": wt, "branch": "b", "from": "start", "base": on_b, "files": ["a.py"]},
    ]
    (patch,) = (blobs.get(p["patch_blob"]).decode() for p in got["patches"])
    assert "-x = 'b'\n+x = 'edited'\n" in patch, patch
