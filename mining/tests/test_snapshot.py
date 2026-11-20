"""A task's snapshot: the run in its sandbox, and the gates on what came out."""

import io
import json
import subprocess
import tarfile

from tuneloop_mining import snapshot
from tuneloop_mining.sandbox.base import Exec

H = "/r"


def recs(*rows):
    return [
        {"n": i, "kind": k, "status": st, "path": f"/r/{p}" if p else None, "in_task": t}
        for i, (k, st, p, t) in enumerate(rows)
    ]


def test_a_wrong_file_the_task_never_touches_is_kept_as_uncertain():
    r = recs(("read", "diverged", "a.py", False), ("read", "ok", "b.py", True))
    assert snapshot.start_gate(r, H) == (True, [], ["a.py"])


def test_a_wrong_file_the_task_reads_fails_unless_something_put_it_back():
    r = recs(("read", "diverged", "a.py", False), ("read", "ok", "a.py", True))
    assert not snapshot.start_gate(r, H)[0]
    r = recs(("read", "diverged", "a.py", False), ("read", "resynced", "a.py", False), ("read", "ok", "a.py", True))
    assert snapshot.start_gate(r, H)[0]


def test_a_wrong_file_the_task_changes_with_a_script_fails_it():
    """A command's changes are on its record (`changed`), not a `path`."""
    r = recs(("read", "diverged", "a.py", False))
    r.append({"n": 1, "kind": "shell", "status": "ok", "path": None, "in_task": True, "changed": {"/r": ["M a.py"]}})
    assert snapshot.start_gate(r, H)[0] is False


def test_the_tasks_own_first_read_checks_the_start_but_not_after_its_own_edit():
    assert not snapshot.start_gate(recs(("read", "diverged", "a.py", True)), H)[0]
    assert snapshot.start_gate(recs(("edit", "ok", "a.py", True), ("read", "diverged", "a.py", True)), H)[0]


def test_a_removed_line_that_starts_with_two_dashes_is_not_a_file_header():
    patch = (
        "diff --git a/m.sql b/m.sql\n--- a/m.sql\n+++ b/m.sql\n@@ -1,2 +1,1 @@\n"
        "--- lifecycle tracking (AL-103)\n-create table pull_requests ();\n+create table prs ();\n"
    )
    out = snapshot.patch_lines(patch)
    assert set(out) == {"m.sql"} and len(out["m.sql"]["removed"]) == 2


def test_the_landed_share_is_asked_only_of_a_patch_of_ten_lines_or_more():
    assert snapshot.unlanded({"kept": 0.67, "lines": 9}) is None
    assert snapshot.unlanded({"kept": 0.7, "lines": 10}) is None
    assert "0.6 of its 10" in snapshot.unlanded({"kept": 0.6, "lines": 10})
    assert "could not be checked" in snapshot.unlanded({"kept": None, "why": "no repo"})


def test_a_log_git_cant_read_is_not_checked_rather_than_nothing_landed(tmp_path):
    """The landing evidence reads every diff in its window from a partial clone. One commit whose contents can't be
    fetched fails the whole log (7124b71a and a6f94d73, 2026-11-10, read 0.0): that is "could not be checked",
    never 0."""
    import shutil
    import time

    from tuneloop_mining.mirror import Mirrors

    def g(d, *a):
        return subprocess.run(["git", "-C", str(d), *a], capture_output=True, text=True, check=True).stdout.strip()

    up, now = tmp_path / "up", int(time.time())
    up.mkdir()
    g(up, "init", "-q", "-b", "main")
    g(up, "config", "uploadpack.allowFilter", "true")
    (up / "a.py").write_text("".join(f"line {i}\n" for i in range(12)))
    g(up, "add", "a.py")
    g(up, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a")
    mirror = Mirrors(tmp_path / "mirrors", "org").open("acme/app", f"file://{up}")  # no contents fetched
    shutil.rmtree(up)
    lines = {"a.py": {"added": [f"line {i}" for i in range(12)], "removed": []}}
    ev = snapshot.evidence(mirror, lines, now)
    assert ev["kept"] is None and ev.get("lines") is None
    assert "could not be checked" in snapshot.unlanded(ev)


def _upstream(tmp_path):
    """A repo standing in for GitHub's, with a commit helper at a given time."""
    import os

    up = tmp_path / "up"
    up.mkdir()

    def g(*a, at=None):
        env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
               "GIT_COMMITTER_EMAIL": "t@t"}  # fmt: skip
        if at:
            env.update(GIT_AUTHOR_DATE=f"@{at} +0000", GIT_COMMITTER_DATE=f"@{at} +0000")
        return subprocess.run(["git", "-C", str(up), *a], capture_output=True, text=True, check=True, env=env).stdout

    def commit(files, at, message="c"):
        for name, text in files.items():
            (up / name).write_text(text)
        g("add", "-A")
        g("commit", "-qm", message, at=at)
        return g("rev-parse", "HEAD").strip()

    g("init", "-q", "-b", "main")
    g("config", "uploadpack.allowFilter", "true")
    g("config", "uploadpack.allowAnySHA1InWant", "true")
    return up, g, commit


def added(path, lines):
    """A patch that adds `path` holding `lines`."""
    body = "".join(f"+{x}\n" for x in lines)
    return f"diff --git a/{path} b/{path}\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{len(lines)} @@\n{body}"


def test_a_reference_holding_one_of_its_pushed_branchs_two_commits_covers_about_half(tmp_path):
    """4f88c181 (2026-11-10): the reference held PR #138's second commit only, and landed read 1.0. Coverage reads
    the other way: of what the session's branches changed on GitHub in its time, how much the reference holds."""
    from tuneloop_mining.mirror import Mirrors

    up, g, commit = _upstream(tmp_path)
    started = 1_790_000_000
    commit({"a.py": "a = 0\n"}, started - 86400, "main, before the session")
    g("switch", "-q", "-c", "feature")
    one = "".join(f"one = {i}\n" for i in range(12))
    commit({"one.py": one}, started + 600, "first")
    commit({"two.py": "".join(f"two = {i}\n" for i in range(12))}, started + 1200, "second")
    g("switch", "-q", "main")
    mirror = Mirrors(tmp_path / "mirrors", "org").open("acme/app", f"file://{up}")
    patch = added("one.py", [f"one = {i}" for i in range(12)])
    cov = snapshot.coverage(mirror, [{"branch": "feature", "patch": patch}], started, started + 3600)
    assert (cov["kept"], cov["lines"], cov["branches"]) == (0.5, 24, {"feature": 24})
    assert "0.5 of the 24" in snapshot.uncovered(cov)
    assert snapshot.uncovered({**cov, "kept": 0.9}) is None


def test_coverage_leaves_out_what_others_merged_into_the_branch_and_counts_stacked_branches_once(tmp_path):
    from tuneloop_mining.mirror import Mirrors

    up, g, commit = _upstream(tmp_path)
    started = 1_790_000_000
    commit({"a.py": "a = 0\n"}, started - 86400)
    g("switch", "-q", "-c", "one")
    commit({"one.py": "".join(f"one = {i}\n" for i in range(6))}, started + 600)
    g("switch", "-q", "main")
    commit({"m.py": "".join(f"m = {i}\n" for i in range(30))}, started + 900, "someone else's, on main")
    g("switch", "-q", "one")
    g("merge", "-q", "--no-edit", "main", at=started + 1000)
    g("switch", "-q", "-c", "two")
    commit({"two.py": "".join(f"two = {i}\n" for i in range(6))}, started + 1200)
    g("switch", "-q", "main")
    mirror = Mirrors(tmp_path / "mirrors", "org").open("acme/app", f"file://{up}")
    ref = [
        {"branch": "one", "patch": added("one.py", [f"one = {i}" for i in range(6)])},
        {"branch": "two", "patch": added("two.py", [f"two = {i}" for i in range(6)])},
        {"branch": "main", "patch": ""},
    ]
    cov = snapshot.coverage(mirror, ref, started, started + 3600)
    assert (cov["kept"], cov["lines"]) == (1.0, 12), "m.py is main's; one.py is one's and two's, once"


def test_coverage_reads_a_branch_by_the_name_the_session_pushed_it_as(tmp_path):
    """AL-229, 0b3d2720 (PR #81): EnterWorktree's branch `worktree-deepseek-provider` was pushed with `git push -u
    origin worktree-deepseek-provider:deepseek-provider`, and GitHub has only the remote name. Coverage reads each
    patch's branch by the names it was pushed as (`pushed`); one never pushed, by its own name, which GitHub lacks."""
    from tuneloop_mining.mirror import Mirrors

    up, g, commit = _upstream(tmp_path)
    started = 1_790_000_000
    commit({"a.py": "a = 0\n"}, started - 86400, "main, before the session")
    g("switch", "-q", "-c", "x")
    commit({"one.py": "".join(f"one = {i}\n" for i in range(12))}, started + 600, "first")
    commit({"two.py": "".join(f"two = {i}\n" for i in range(12))}, started + 1200, "second")
    g("switch", "-q", "main")
    mirror = Mirrors(tmp_path / "mirrors", "org").open("acme/app", f"file://{up}")
    patch = added("one.py", [f"one = {i}" for i in range(12)])
    pushed = [{"branch": "worktree-x", "pushed": ["x"], "patch": patch}]
    cov = snapshot.coverage(mirror, pushed, started, started + 3600)
    assert (cov["kept"], cov["lines"], cov["branches"]) == (0.5, 24, {"x": 24})
    unpushed = snapshot.coverage(mirror, [{**pushed[0], "pushed": []}], started, started + 3600)
    assert (unpushed["kept"], unpushed["branches"]) == (None, {})


def tar_of(files: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for name, text in files.items():
            data = text.encode()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


class Scripted:
    """A sandbox whose driver runs answer with prepared outputs, one phase at a time."""

    def __init__(self, phases):
        self.phases, self.commands, self.files, self.closed, self.snapped = list(phases), [], {}, False, 0
        self.plans = []  # each phase's plan, in order

    def exec(self, command, *, timeout, env=None):
        self.commands.append(command)
        return Exec(0, "", "")

    def put(self, path, data, mode=0o644):
        self.files[path] = data
        if path == "/rerun/plan.json":
            self.plans.append(json.loads(data))

    def put_tar(self, directory, tar):
        self.files[directory] = tar

    def get_tar(self, directory):
        return tar_of(self.phases.pop(0))

    def snapshot(self):
        self.snapped += 1
        self.commands.append("<snapshot>")
        return "task-image"

    def close(self):
        self.closed = True


def test_a_task_runs_before_the_snapshot_and_its_own_calls_after():
    before = {
        "log-before.jsonl": json.dumps({"phase": "before", "prepare": []})
        + "\n"
        + json.dumps({"n": 0, "turn": 1, "kind": "read", "status": "ok", "path": "/r/a.py", "in_task": False})
        + "\n",
        "before.json": json.dumps({"cwd": "/r/sub", "made": {}, "marks": {}}),
        "state.json": json.dumps(
            {
                "checkouts": {"/r": {"files": ["a.py"], "deleted": ["old.py"], "base": "b" * 40}},
                "outside": ["/tmp/notes.md"],
                "skipped": [],
            }
        ),
        "state/checkouts/r/a.py": "x = 2\n",
        "state/outside/tmp/notes.md": "notes\n",
    }
    task = {
        "log-task.jsonl": json.dumps({"phase": "task"})
        + "\n"
        + json.dumps({"n": 1, "turn": 2, "kind": "edit", "status": "ok", "path": "/r/a.py", "in_task": True})
        + "\n",
        "task.json": json.dumps({"cwd": "/r/sub"}),
        "reference.patch": "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 2\n+x = 3\n",
    }
    box = Scripted([before, task])

    class Provider:
        def start(self, image, *, network=False, limits=None, labels=None):
            assert (image, network) == ("session-image", False)
            # AL-275: the Docker provider names the image it commits by its sandbox's kind.
            assert labels == {"tuneloop.dev/org": "o", "tuneloop.dev/kind": "task-snapshot"}
            return box

    p = {
        "checkouts": [{"path": "/r"}],
        "before": [{"n": 0}],
        "task": [{"n": 1}],
        "cwd": "/r",
        "home": "/r",
        "task_checkout": "/r",
        "base": "b" * 40,
        "repo": "acme/r",
        "started": 1,
        "faketime": True,
        "redact": "x",
        "user_home": "/Users/b",
        "needs": [],
    }
    ran = snapshot.run(Provider(), "session-image", p, pack=b"PACK", labels={"tuneloop.dev/org": "o"})
    assert ran["ref"] == "task-image" and box.closed
    driver_runs = [i for i, c in enumerate(box.commands) if "driver.py" in c]
    assert len(driver_runs) == 2 and driver_runs[0] < box.commands.index("<snapshot>") < driver_runs[1]
    assert any("index-pack" in c for c in box.commands[: driver_runs[0]]), "the needed commits go in first"
    assert json.loads(box.files["/rerun/plan.json"])["cwd"] == "/r/sub", "the task starts where the replay left off"

    v = snapshot.verdict(p, ran, "coding:implement", evidence_of=lambda files: {"kept": 1.0, "lines": 2})
    assert v["status"] == "ok" and v["reference"]["files"] == ["a.py"]


def test_the_task_runs_in_the_checkout_the_replay_says_and_is_judged_there():
    """A worktree the session entered, or made with a command, is the driver's
    to find: the plan names only where the session started."""
    before = {
        "log-before.jsonl": json.dumps({"phase": "before", "prepare": []}) + "\n",
        "before.json": json.dumps({"cwd": "/r/.claude/worktrees/fix", "task_checkout": "/r/.claude/worktrees/fix"}),
        "state.json": json.dumps({"checkouts": {}, "outside": [], "skipped": []}),
    }
    task = {
        "log-task.jsonl": json.dumps({"phase": "task"})
        + "\n"
        + json.dumps(
            {
                "n": 1,
                "turn": 2,
                "kind": "edit",
                "status": "diverged",
                "path": "/r/.claude/worktrees/fix/a.py",
                "in_task": True,
            }
        )
        + "\n",
        "task.json": json.dumps({"checkout": "/r/.claude/worktrees/fix"}),
        "reference.patch": "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n",
    }
    box = Scripted([before, task])

    class Provider:
        def start(self, image, *, network=False, limits=None, labels=None):
            return box

    p = {
        "checkouts": [{"path": "/r"}],
        "before": [],
        "task": [{"n": 1}],
        "cwd": "/r",
        "home": "/r",
        "task_checkout": "/r",
        "base": "b" * 40,
        "repo": "acme/r",
        "started": 1,
        "faketime": True,
        "redact": "x",
        "user_home": None,
        "needs": [],
    }
    ran = snapshot.run(Provider(), "img", p)
    assert json.loads(box.files["/rerun/plan.json"])["task_checkout"] == "/r/.claude/worktrees/fix"
    v = snapshot.verdict(p, ran, "coding:implement", evidence_of=lambda files: {"kept": 1.0, "lines": 2})
    assert any("do not fit the starting tree" in r for r in v["reasons"]), v["reasons"]


# --- a whole session (a study's prep) ----------------------------------------------------------

MAIN = "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n"
FIX = (
    "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x = 1\n+x = 3\n"
    "diff --git a/c.py b/c.py\n--- /dev/null\n+++ b/c.py\n@@ -0,0 +1 @@\n+c = 1\n"
)
FIX_LABEL = {"checkout": "/r-fix", "branch": "fix", "from": "made", "base": "f" * 40, "files": ["a.py", "c.py"]}
MAIN_LABEL = {"checkout": "/r", "branch": "main", "from": "start", "base": "b" * 40, "files": ["a.py"]}


def ran_of(records, patches=((FIX_LABEL, FIX), (MAIN_LABEL, MAIN))):
    """A session's run as the driver leaves it: no step before, its whole main thread as phase task, and a
    labelled patch per checkout its calls changed, the most changed first (`reference.patch`)."""
    log = [json.dumps({"phase": "task"}), *(json.dumps({"in_task": True, **r}) for r in records)]
    labels = [{**label, "file": f"patch-{i}.patch"} for i, (label, _) in enumerate(patches)]
    done = {"checkout": labels[0]["checkout"] if labels else "/r", "start": {"/r": "t0"}, "patches": labels}
    task = {"log-task.jsonl": ("\n".join(log) + "\n").encode(), "task.json": json.dumps(done).encode()}
    task["reference.patch"] = (patches[0][1] if patches else "").encode()
    for label, (_, text) in zip(labels, patches, strict=True):
        task[label["file"]] = text.encode()
    return {"before": {"log-before.jsonl": json.dumps({"phase": "before", "prepare": []}).encode()}, "task": task}


def session_plan(skipped=()):
    return {"before": [], "task": [{"n": 0}], "task_checkout": "/r", "started": 1, "skipped": list(skipped)}


def landed(files, repo=None):
    """Landing evidence by patch: the worktree's lines mostly unlanded, the checkout's half."""
    if "c.py" in files:
        return {"kept": 0.1, "lines": 10, "files": {"a.py": {"lines": 4, "kept": 1}, "c.py": {"lines": 6, "kept": 0}}}
    return {"kept": 0.5, "lines": 10, "files": {"a.py": {"lines": 10, "kept": 5}}}


def test_a_sessions_reference_is_a_patch_per_checkout_it_changed_whatever_it_did_and_its_gates_are_flags():
    """A session (`task_type` None) is never dropped: each gate a task would be dropped by is a flag, with what it
    found, in any checkout it worked in. Its reference keeps every checkout's patch, labelled, even where a task
    of its kind would have none: a dropped worktree would mis-grade every run of the session."""
    records = [
        {"n": 0, "turn": 1, "kind": "read", "status": "diverged", "path": "/r/a.py", "why": "its lines differ"},
        {"n": 1, "turn": 1, "kind": "edit", "status": "ok", "path": "/r/a.py"},
        {"n": 2, "turn": 2, "kind": "shell", "status": "diverged", "command": "make", "why": "exit 2, recorded 0"},
        {"n": 3, "turn": 2, "kind": "read", "status": "diverged", "path": "/r-fix/b.py", "why": "its lines differ"},
        {"n": 4, "turn": 2, "kind": "patch", "status": "diverged", "path": "/r-fix/c.py", "why": "no context"},
    ]
    skipped = [{"turn": 2, "agent": "ag1", "tool": "Write", "why": "a subagent in a worktree of its own"}]
    ran = ran_of(records)
    ran["task"]["task.json"] = json.dumps(
        {**json.loads(ran["task"]["task.json"]), "end": {"/r": "t1", "/r-fix": "t2"}}
    ).encode()

    v = snapshot.verdict(session_plan(skipped), ran, None, evidence_of=landed)
    assert v["status"] == "ok"
    ref = v["reference"]
    assert [{k: p[k] for k in FIX_LABEL} for p in ref["patches"]] == [FIX_LABEL, MAIN_LABEL]
    fix, main = ref["patches"]
    assert (fix["patch"], main["patch"]) == (FIX, MAIN)
    assert (fix["evidence"]["kept"], main["evidence"]["kept"]) == (0.1, 0.5)
    assert (fix["files_without_evidence"], main["files_without_evidence"]) == (["c.py"], [])
    assert ref["empty"] is None

    assert [f["kind"] for f in v["flags"]] == ["misfit", "diverged", "unlanded", "unreplayable"]
    misfit, diverged, unlanded, unreplayable = v["flags"]
    assert [s["path"] for s in misfit["steps"]] == ["/r/a.py", "/r-fix/b.py"], "in every checkout it worked in"
    assert [s["n"] for s in diverged["steps"]] == [0, 3, 4], "in its checkouts: a command's exit is not a file's"
    assert (unlanded["kept"], unlanded["lines"]) == (0.3, 20), "over every patch: 6 of their 20 lines"
    assert "0.3 of its 20" in unlanded["why"]
    assert unreplayable["calls"] == skipped and "1 call" in unreplayable["why"]
    assert v["reasons"] == [f["why"] for f in v["flags"]]
    assert "of the session's own" in misfit["why"] and "of the session's own" in diverged["why"]

    # The same run as a task: one patch, its checkout's, as task mining keeps it; misfits only there.
    task = snapshot.verdict(session_plan(), ran, "coding:implement", evidence_of=landed)
    assert task["status"] == "dropped" and task["reference"]["patch"] == FIX
    assert "patches" not in task["reference"]
    assert [s["path"] for s in task["flags"][0]["steps"]] == ["/r-fix/b.py"]
    review = snapshot.verdict(session_plan(), ran, "coding:review", evidence_of=landed)
    assert (review["status"], review["reference"]) == ("dropped", None)
    assert review["reasons"] == ["1 of the task's own reads or edits do not fit the starting tree"]


def test_a_session_that_changed_nothing_has_an_empty_reference_saying_why():
    read = {"n": 0, "turn": 1, "kind": "read", "status": "ok", "path": "/r/a.py"}
    edit = {"n": 1, "turn": 1, "kind": "edit", "status": "ok", "path": "/r/a.py"}
    for records, why in (
        ([read], "the session's calls write no files"),
        ([read, edit], "its calls left its checkouts as they started"),
    ):
        v = snapshot.verdict(session_plan(), ran_of(records, patches=()), None)
        assert v["status"] == "ok" and v["flags"] == []
        assert v["reference"] == {"patches": [], "empty": why}


# What git says of a ref it lacks, by the command that names it, as the replay's diverged step keeps it.
NAMING = [
    ("git worktree add ../wt classifier-not-enough-data", "classifier-not-enough-data"),  # 826f2adf's start
    ("git checkout feature-a", "feature-a"),
    ("git switch -c mine origin/feature-b", "origin/feature-b"),
    ("git log --oneline main..feature-c", "main..feature-c"),
    ("git branch mine feature-d", "feature-d"),
    ("git merge feature-e", "feature-e"),
    ("git rebase feature-f", "feature-f"),
    ("git show feature-g:docs/x.md", "feature-g"),
    ("git cherry-pick feature-h", "feature-h"),
    ("git checkout -b mine origin/feature-i", "origin/feature-i"),
    ("cd /r && git diff feature-j --stat", "feature-j"),
]


def test_a_ref_the_sessions_own_git_commands_name_and_its_snapshot_lacks_is_a_missing_ref_flag(tmp_path):
    """826f2adf (the first study, S6) began on a branch its snapshot didn't have, and no flag said so. A command of
    the session's that succeeded when recorded and failed replayed, because git has no such ref, names it; git's
    own words say which. The flag catches what recovering branches from pull requests can't: a branch never
    pushed, or deleted with no pull request."""
    repo = tmp_path / "r"
    repo.mkdir()
    for args in (["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "a"]):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-C", str(repo), *args], check=True)
    subprocess.run(["git", "-C", str(repo), "remote", "add", "origin", "https://github.com/acme/app.git"], check=True)
    records = []
    for n, (command, _) in enumerate(NAMING):
        said = subprocess.run(command.replace("cd /r && ", ""), shell=True, cwd=repo, capture_output=True, text=True)
        assert said.returncode, command
        records.append(
            {
                "n": n,
                "turn": 1,
                "kind": "shell",
                "status": "diverged",
                "rc": said.returncode,
                "why": f"exit {said.returncode}; the recording succeeded",
                "command": command,
                "out": said.stdout + said.stderr,
            }
        )
    a_file = "error: pathspec 'a.txt' did not match any file(s) known to git\n"
    records += [
        # a file, not a ref: the same words as `git checkout <branch>`
        {
            "n": 20,
            "turn": 2,
            "kind": "shell",
            "status": "diverged",
            "rc": 1,
            "command": "git checkout -- a.txt",
            "out": a_file,
        },
        {
            "n": 21,
            "turn": 2,
            "kind": "shell",
            "status": "diverged",
            "rc": 1,
            "command": "git checkout a.txt b.txt",
            "out": a_file,
        },
        # not git's words: a program's output that happens to read like them
        {
            "n": 22,
            "turn": 2,
            "kind": "shell",
            "status": "diverged",
            "rc": 2,
            "command": "make",
            "out": "invalid reference: x",
        },
        # timed out, with what it printed so far
        {
            "n": 23,
            "turn": 2,
            "kind": "shell",
            "status": "diverged",
            "rc": None,
            "command": "git merge x",
            "out": "merge: x - not something we can merge",
        },
    ]

    v = snapshot.verdict(session_plan(), ran_of(records, patches=()), None)
    assert v["status"] == "ok"
    (flag,) = [f for f in v["flags"] if f["kind"] == "missing_ref"]
    assert flag["refs"] == [name for _, name in NAMING]
    assert [s["n"] for s in flag["steps"]] == list(range(len(NAMING)))[:12]
    assert flag["why"].startswith("11 refs the session's git commands name are not in its snapshot: classifier-")

    task = snapshot.verdict(session_plan(), ran_of(records, patches=()), "coding:implement")
    assert "missing_ref" not in [f["kind"] for f in task["flags"]], "task mining's gates are unchanged"


def test_a_session_whose_reference_holds_too_little_of_its_branches_is_flagged_uncovered():
    patch = added("a.py", [f"a = {i}" for i in range(10)])
    label = {"checkout": "/app", "branch": "feature", "from": "made", "base": "b0", "files": ["a.py"]}
    task = {
        "task.json": json.dumps({"patches": [{**label, "file": "patch-0.patch"}]}).encode(),
        "patch-0.patch": patch.encode(),
    }
    seen = []

    def cov(patches):
        seen.append(patches)
        return {"kept": 0.2, "lines": 50, "branches": {"feature": 50}}

    plan = {"task_checkout": "/app", "started": 1, "before": [], "task": []}
    landed = lambda files, repo=None: {"kept": 1.0, "lines": 10, "files": {"a.py": {"lines": 10, "kept": 10}}}  # noqa: E731
    v = snapshot.verdict(plan, {"before": {}, "task": task}, None, evidence_of=landed, coverage_of=cov)
    assert [f["kind"] for f in v["flags"]] == ["uncovered"]
    assert (v["flags"][0]["kept"], v["flags"][0]["lines"]) == (0.2, 50)
    assert v["summary"]["coverage"]["branches"] == {"feature": 50}
    assert seen[0][0]["branch"] == "feature" and "+a = 0" in seen[0][0]["patch"]


def test_the_driver_is_told_which_commits_came_from_origin():
    """`needs` are origin's commits the host brought in (a fetch's tips, a pull's fast-forward): the driver's
    `own_start` must not take them for the session's own."""
    plan = {"checkouts": [], "task": [], "home": "/app", "task_checkout": "/app", "base": None, "started": 1,
            "faketime": True, "redact": None, "needs": ["c0ffee"]}  # fmt: skip
    assert snapshot._driver_plan(plan, "task", "/app")["needs"] == ["c0ffee"]


def test_the_driver_is_told_the_zsh_options_the_harness_ran_its_lines_with():
    plan = {"checkouts": [], "task": [], "home": "/app", "task_checkout": "/app", "base": None, "started": 1,
            "faketime": True, "redact": None}  # fmt: skip
    assert "zsh_options" not in snapshot._driver_plan(plan, "task", "/app")
    told = snapshot._driver_plan({**plan, "zsh_options": "NO_EXTENDED_GLOB"}, "task", "/app")
    assert told["zsh_options"] == "NO_EXTENDED_GLOB"


def test_a_sessions_patch_in_another_repo_keeps_its_repo_and_is_checked_against_that_repo():
    """AL-223: a session that changed two repos has a patch in each, labelled with its repo, and each patch's
    landing evidence comes from its own repo's mirror."""
    web = {**FIX_LABEL, "repo": "acme/web", "checkout": "/web", "branch": "port"}
    router = {**MAIN_LABEL, "repo": "acme/router"}
    asked = []

    def evidence_of(files, repo=None):
        asked.append((sorted(files), repo))
        return landed(files)

    v = snapshot.verdict(
        session_plan(), ran_of([], patches=((web, FIX), (router, MAIN))), None, evidence_of=evidence_of
    )
    assert [(p["repo"], p["checkout"]) for p in v["reference"]["patches"]] == [
        ("acme/web", "/web"),
        ("acme/router", "/r"),
    ]
    assert asked == [(["a.py", "c.py"], "acme/web"), (["a.py"], "acme/router")]


def test_coverage_over_several_repos_weighs_each_repos_by_its_lines():
    by_repo = {
        "acme/router": {"kept": 0.5, "lines": 100, "branches": {"fix": 100}},
        "acme/web": {"kept": 1.0, "lines": 300, "branches": {"port": 300}},
        "acme/docs": {"kept": None, "why": "no branch of its on GitHub holds commits from its time", "branches": {}},
    }
    got = snapshot.combined_coverage(by_repo)
    assert (got["kept"], got["lines"]) == (0.88, 400)
    assert got["repos"] == by_repo
    assert snapshot.combined_coverage({"acme/router": by_repo["acme/router"]}) == by_repo["acme/router"]
    assert snapshot.combined_coverage({"acme/docs": by_repo["acme/docs"]})["kept"] is None


def test_a_sessions_step_log_is_every_record_with_each_shell_steps_command():
    """AL-282: what a reference keeps of its run, so where its time went and which commands changed nothing can be
    read later: the driver's record of every step, both phases in order, each shell step's with the whole command it
    ran (the driver's own keeps only a failed one's, clipped)."""
    plan = {
        "before": [{"n": 0, "kind": "shell", "command": "git switch -c fix"}],
        "task": [
            {"n": 1, "kind": "shell", "command": "uv run --with httpx python3 gen.py"},
            {"n": 2, "kind": "skip", "why": "a check: tests, types, lint or build"},
            {"n": 3, "kind": "edit", "path": "/r/a.py", "old": "x = 1", "new": "x = 2"},
        ],
    }
    ran = ran_of(
        [
            {"n": 1, "kind": "shell", "status": "diverged", "secs": 41.2, "command": "uv run --with htt", "rc": 1},
            {"n": 2, "kind": "skip", "status": "skipped", "why": "a check: tests, types, lint or build", "secs": 0},
            {"n": 3, "kind": "edit", "status": "ok", "path": "/r/a.py", "secs": 0.01, "changed": {"/r": ["M a.py"]}},
        ]
    )
    before = {"n": 0, "kind": "shell", "status": "ok", "secs": 0.1, "refs_moved": {"/r": ["fix made at abc"]}}
    ran["before"]["log-before.jsonl"] += ("\n" + json.dumps(before) + "\n").encode()
    assert snapshot.step_log(plan, ran) == [
        {**before, "command": "git switch -c fix"},
        {"in_task": True, "n": 1, "kind": "shell", "status": "diverged", "secs": 41.2, "rc": 1}
        | {"command": "uv run --with httpx python3 gen.py"},
        {"in_task": True, "n": 2, "kind": "skip", "status": "skipped", "why": "a check: tests, types, lint or build"}
        | {"secs": 0},
        {"in_task": True, "n": 3, "kind": "edit", "status": "ok", "path": "/r/a.py", "secs": 0.01}
        | {"changed": {"/r": ["M a.py"]}},
    ]
