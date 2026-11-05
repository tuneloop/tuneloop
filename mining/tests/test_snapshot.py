"""A task's snapshot: the run in its sandbox, and the gates on what came out."""

import io
import json
import tarfile

from tuneloop_mining import snapshot
from tuneloop_mining.blobs import LocalBlobs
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

    def exec(self, command, *, timeout, env=None):
        self.commands.append(command)
        return Exec(0, "", "")

    def put(self, path, data, mode=0o644):
        self.files[path] = data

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


def test_a_task_runs_before_the_snapshot_and_its_own_calls_after(tmp_path):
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
    ran = snapshot.run(Provider(), "session-image", p, pack=b"PACK")
    assert ran["ref"] == "task-image" and box.closed
    driver_runs = [i for i, c in enumerate(box.commands) if "driver.py" in c]
    assert len(driver_runs) == 2 and driver_runs[0] < box.commands.index("<snapshot>") < driver_runs[1]
    assert any("index-pack" in c for c in box.commands[: driver_runs[0]]), "the needed commits go in first"
    assert json.loads(box.files["/rerun/plan.json"])["cwd"] == "/r/sub", "the task starts where the replay left off"

    v = snapshot.verdict(p, ran, "coding:implement", evidence_of=lambda files: {"kept": 1.0, "lines": 2})
    assert v["status"] == "ok" and v["reference"]["files"] == ["a.py"]
    row = snapshot.state_of(ran, LocalBlobs(tmp_path))
    assert row["checkouts"]["/r"]["deleted"] == ["old.py"] and row["cwd"] == "/r/sub"
    assert LocalBlobs(tmp_path).get(row["checkouts"]["/r"]["files"]["a.py"]) == b"x = 2\n"
    assert LocalBlobs(tmp_path).get(row["outside"]["/tmp/notes.md"]) == b"notes\n"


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


def test_the_files_a_task_changed_are_kept_as_they_ended_whatever_its_type(tmp_path):
    ran = {"before": {}, "task": {"ended.json": json.dumps({"docs/a.md": "# A\n"}).encode()}}
    got = snapshot.ended_of(ran, LocalBlobs(tmp_path))
    assert LocalBlobs(tmp_path).get(got["docs/a.md"]) == b"# A\n"
    assert snapshot.ended_of({"before": {}, "task": {}}, LocalBlobs(tmp_path)) == {}


def test_a_credentials_file_the_task_left_is_never_kept(tmp_path):
    ran = {
        "before": {},
        "task": {
            "ended.json": json.dumps(
                {".env": "DB_PASSWORD=hunter2\n", "app/key.pem": "x", "docs/a.md": "# A\n"}
            ).encode()
        },
    }
    assert list(snapshot.ended_of(ran, LocalBlobs(tmp_path))) == ["docs/a.md"]
