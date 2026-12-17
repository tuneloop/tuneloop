"""Each line of a session's reference, with the step that last wrote it (docs/internal/artifacts.md §5): the driver's
per-step lines (`driver.py`), read by `snapshot.reference_lines`. Real git repos in a temporary folder, the driver run
as the host runs it, and no sandbox."""

import json

import pytest

from test_driver import checkout, commit, drive, drv, git, make_repo, numbered, plan, sh  # noqa: F401  (drv: the fixture)
from tuneloop_mining import snapshot
from tuneloop_mining.lines import line_hash, normalize


def session(root, app, steps, checkouts=None):
    """`steps` (each named by its call, `c<n>`) as a whole session's reference replays them, from where `app` stands:
    (the plan, what the driver wrote, the reference's patches with their text)."""
    checkouts = checkouts or [checkout(app, reset_to=None)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    task = [{**s, "call": f"c{s['n']}"} for s in numbered(*steps)]
    the_plan = {**plan(after["cwd"], task, checkouts, phase="task"), "task_checkout": after["task_checkout"]}
    out = drive(root, the_plan)
    statuses = [json.loads(line).get("status") for line in out["log-task.jsonl"].splitlines()[1:]]
    assert set(statuses) <= {"ok", "resynced"}, out["log-task.jsonl"]
    ran = {"before": {}, "task": {k: v.encode() for k, v in out.items()}}
    patches = [{**p, "patch": out[p["file"]]} for p in json.loads(out["task.json"])["patches"]]
    return {"task": task, "before": [], "repo": "acme/app"}, ran, patches


def h(text):
    return line_hash(normalize(text))


def steps_of(rows, branch=None):
    """{(side, path, line text's hash, nth): the step's call} of the rows of one branch's patch."""
    return {(r["side"], r["path"], r["line_hash"], r["nth"]): r["call_id"] for r in rows if r["branch"] == branch}


def edit(app, rel, old, new):
    return {"kind": "edit", "tool": "Edit", "path": str(app / rel), "old": old, "new": new}


def test_a_session_that_edited_only_through_edit_has_each_line_on_the_edit_that_wrote_it(drv, tmp_path):
    """docs/internal/artifacts.md §10: every line of the reference points to the Edit call whose new_string holds it (or, removed,
    whose old_string did). A line one Edit wrote and a later one rewrote is the later one's; one written and taken
    out again is in no patch."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    make_repo(app, {"a.py": "x = 1\nkeep = 1\n"})
    the_plan, ran, patches = session(
        root,
        app,
        [
            edit(app, "a.py", "x = 1", "x = 2\ny = 3"),
            edit(app, "a.py", "y = 3", "y = 4\nz = 5"),
            sh("git status --short"),
        ],
    )
    rows = snapshot.reference_lines(the_plan, ran, patches)
    assert steps_of(rows, "main") == {
        ("removed", "a.py", h("x = 1"), 0): "c0",
        ("added", "a.py", h("x = 2"), 0): "c0",
        ("added", "a.py", h("y = 4"), 0): "c1",
        ("added", "a.py", h("z = 5"), 0): "c1",
    }
    assert {(r["repo"], r["step"], r["ts"]) for r in rows if r["call_id"] == "c1"} == {
        ("acme/app", 1, "2025-10-29 12:00:00+00:00")
    }


def test_a_shell_script_that_edits_has_its_lines_on_that_shell_step(drv, tmp_path):
    """§10's red→green: edits made by `python3 - <<EOF` scripts, which enterprise's index, reading edit tools' inputs,
    credits to nobody."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    make_repo(app, {"a.py": "x = 1\n"})
    script = "python3 - <<'EOF'\nopen('a.py', 'w').write('x = 2\\nfrom_script = 1\\n')\nEOF"
    the_plan, ran, patches = session(root, app, [sh("git status --short"), sh(script)])
    assert steps_of(snapshot.reference_lines(the_plan, ran, patches), "main") == {
        ("removed", "a.py", h("x = 1"), 0): "c1",
        ("added", "a.py", h("x = 2"), 0): "c1",
        ("added", "a.py", h("from_script = 1"), 0): "c1",
    }


def test_a_line_git_moved_points_to_the_step_that_first_wrote_it(drv, tmp_path):
    """A cherry-pick, a stash and its pop bring back lines git already holds: on whatever branch they land, each is
    the step's that wrote it, never the git command's."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    make_repo(app, {"a.py": "x = 1\n"})
    the_plan, ran, patches = session(
        root,
        app,
        [
            sh("git switch -q -c feature"),
            edit(app, "a.py", "x = 1", "x = 1\ny = 2"),
            sh("git commit -qam y"),
            sh("git switch -q main"),
            sh("git cherry-pick feature >/dev/null"),
            edit(app, "a.py", "y = 2", "y = 2\nz = 3"),
            sh("git stash -q"),
            sh("git stash pop -q"),
        ],
    )
    rows = snapshot.reference_lines(the_plan, ran, patches)
    assert steps_of(rows, "main") == {("added", "a.py", h("y = 2"), 0): "c1", ("added", "a.py", h("z = 3"), 0): "c5"}
    assert steps_of(rows, "feature") == {("added", "a.py", h("y = 2"), 1): "c1"}, "the copy on feature: nth 1"


def test_two_copies_of_one_line_written_by_two_steps_go_one_to_each_newest_first(drv, tmp_path):
    """Copies are counted: the file's two `return err`s are one each of the steps that wrote one, and a third copy no
    step is left for (a file checked out from another branch) has none."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    make_repo(app, {"a.py": "def f():\n    pass\n"})
    git(app, "switch", "-q", "-c", "other")
    commit(app, {"b.py": "def b():\n    return err\n"}, "other's")
    git(app, "switch", "-q", "main")
    the_plan, ran, patches = session(
        root,
        app,
        [
            edit(app, "a.py", "    pass", "    return err"),
            sh("printf 'def g():\\n    return err\\n' >> a.py"),
            sh("git checkout other -- b.py && cat b.py >> a.py && rm b.py"),
        ],
    )
    rows = snapshot.reference_lines(the_plan, ran, patches)
    assert [(r["nth"], r["call_id"]) for r in rows if r["line_hash"] == h("return err")] == [
        (0, "c1"),
        (1, "c0"),
        (2, None),
    ]


def test_a_checkout_back_to_a_branch_claims_none_of_its_lines(drv, tmp_path):
    """Switching away takes a branch's lines out of the tree and switching back puts them in: the switch is in the
    step's diff, but the lines stay the edit's."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    make_repo(app, {"a.py": "x = 1\n"})
    the_plan, ran, patches = session(
        root,
        app,
        [
            sh("git switch -q -c feature"),
            edit(app, "a.py", "x = 1", "x = 2"),
            sh("git commit -qam two"),
            sh("git checkout -q main"),
            sh("git checkout -q feature"),
        ],
    )
    log = [json.loads(line) for line in ran["task"]["log-task.jsonl"].decode().splitlines()[1:]]
    assert log[4]["lines"], "the checkout's diff is taken"
    assert steps_of(snapshot.reference_lines(the_plan, ran, patches), "feature") == {
        ("removed", "a.py", h("x = 1"), 0): "c1",
        ("added", "a.py", h("x = 2"), 0): "c1",
    }


def test_a_line_no_authoring_step_wrote_has_no_step(drv, tmp_path):
    """A file checked out from another branch brings in lines the session never wrote: still lines of the reference,
    with no step, so they charge no block."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    make_repo(app, {"a.py": "x = 1\n"})
    git(app, "switch", "-q", "-c", "other")
    commit(app, {"a.py": "x = 9\n"}, "other's")
    git(app, "switch", "-q", "main")
    the_plan, ran, patches = session(root, app, [sh("git checkout other -- a.py")])
    rows = snapshot.reference_lines(the_plan, ran, patches)
    assert [(r["side"], r["line_hash"], r["step"], r["call_id"], r["ts"]) for r in rows] == [
        ("removed", h("x = 1"), None, None, None),
        ("added", h("x = 9"), None, None, None),
    ]


@pytest.mark.parametrize(
    "step, authoring",
    [
        ({"kind": "edit"}, True),
        ({"kind": "write"}, True),
        ({"kind": "patch"}, True),
        ({"kind": "shell", "command": "python3 - <<'EOF'\n# git checkout main\nEOF"}, True),
        ({"kind": "shell", "command": "git mv a.py b.py && git apply ../fix.patch"}, True),
        ({"kind": "shell", "command": "cargo fmt"}, True),
        ({"kind": "shell", "command": "cd /r && git -C /r/wt checkout -q main"}, False),
        ({"kind": "shell", "command": "git stash pop"}, False),
        ({"kind": "shell", "command": "git restore a.py; sed -i s/a/b/ b.py"}, False),
        ({"kind": "shell", "command": "echo $(git rebase origin/main)"}, False),
        ({"kind": "shell", "command": "(cd wt && git reset --hard origin/main)"}, False),
        ({"kind": "shell", "command": "git merge -q --ff-only 1234567"}, False),
        ({"kind": "shell", "command": "git -c core.editor=true revert HEAD"}, False),
        ({"kind": "program", "source": 'await tools.exec_command({cmd: "git switch main"})'}, False),
        ({"kind": "program", "source": 'await tools.apply_patch("*** Begin Patch")'}, True),
        ({"kind": "move"}, False),
        ({"kind": "worktree"}, False),
        ({"kind": "exit_worktree"}, False),
        ({"kind": "read"}, False),
    ],
)
def test_a_step_that_only_moves_what_git_holds_never_authors(step, authoring):
    assert snapshot.authoring(step) is authoring
