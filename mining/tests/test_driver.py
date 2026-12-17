"""The replay driver (tuneloop_mining.driver) against real git repos in a temporary folder.

The driver runs inside a sandbox as `python3 /rerun/driver.py`. Here TUNELOOP_DRIVER_ROOT moves its files into a
temporary folder, so it runs on the developer's machine against repos the test makes. This machine is a Mac: BSD
tools and no libfaketime, so a test that needs GNU behaviour is skipped with the reason.
"""

import importlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

from tuneloop_mining import driver
from tuneloop_mining.lines import line_hash, normalize
from tuneloop_mining.shims import SHIMS


@pytest.fixture
def drv(tmp_path, monkeypatch):
    """The driver module with its root in tmp_path/rerun."""
    root = tmp_path / "rerun"
    root.mkdir()
    gitconfig = tmp_path / "gitconfig"  # the developer's own git config (signing, hooks) stays out of it
    gitconfig.write_text("")
    monkeypatch.setenv("TUNELOOP_DRIVER_ROOT", str(root))
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(gitconfig))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    importlib.reload(driver)
    yield driver
    driver.REDACT = None


STARTED = 1761739200  # 2025-10-29 12:00:00 UTC
TIME = "2025-10-29 12:00:00"


def git(cwd, *args):
    r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    return r.stdout.strip()


def commit(repo, files, message):
    """`files` ({path in the repo: text}) committed in `repo`; the commit."""
    for rel, text in files.items():
        (repo / rel).parent.mkdir(parents=True, exist_ok=True)
        (repo / rel).write_text(text)
    git(repo, "add", "-A")
    git(repo, "commit", "-qm", message)
    return git(repo, "rev-parse", "HEAD")


def make_repo(repo, files):
    """A repo at `repo` with one commit of `files`; the commit."""
    repo.mkdir(parents=True)
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@example.com")
    return commit(repo, files, "first")


def checkout(path, reset_to=None, remove=False, empty=False):
    return {"path": str(path), "repo": "acme/" + path.name, "remove": remove, "reset_to": reset_to, "empty": empty}


def plan(cwd, steps=(), checkouts=(), phase="before"):
    return {
        "phase": phase,
        "checkouts": list(checkouts),
        "steps": list(steps),
        "cwd": str(cwd),
        "home": str(cwd),
        "task_checkout": str(cwd),
        "base": None,
        "started": STARTED,
        "faketime": True,
        "redact": None,
    }


def numbered(*steps):
    """Steps with the fields every step has, in order."""
    return [{"n": n, "turn": 0, "agent": "main", "tool": None, "time": TIME, **step} for n, step in enumerate(steps)]


def sh(command, **more):
    return {"kind": "shell", "tool": "Bash", "command": command, "error": False, "timeout": 30, "result": "", **more}


def run(drv, steps, cwd, checkouts=(), shell="/bin/bash", phase="before", zsh_options=None):
    """`steps` taken by run_steps from `cwd`, as main() takes them: (a log line per step, the shell's state after)."""
    p = plan(cwd, numbered(*steps), checkouts, phase)
    if zsh_options:
        p["zsh_options"] = zsh_options
    state = {**drv.start_state(p), "shell": shell}
    trees = drv.Trees([c["path"] for c in p["checkouts"] if not c.get("remove")])
    trees.changed()
    trees.follow()
    log = io.StringIO()
    drv.run_steps(p, p["steps"], state, trees, log, phase, p["faketime"])
    return [json.loads(line) for line in log.getvalue().splitlines()], state


@pytest.fixture(params=[s for s in ("/bin/bash", "/bin/zsh") if os.path.exists(s)])
def shell(request):
    """The shells the driver runs commands in (zsh where the image has it, else bash)."""
    return request.param


def test_every_file_of_the_drivers_own_is_under_its_root(drv, tmp_path):
    root = str(tmp_path / "rerun")
    assert drv.WORK == root
    assert {
        name: getattr(drv, name)
        for name in ("PLAN", "OUT", "IDX", "CWD_FILE", "SCRIPT", "SHIMS", "ASIDE", "PUSHED", "STDOUT")
    } == {
        "PLAN": f"{root}/plan.json",
        "OUT": f"{root}/out",
        "IDX": f"{root}/idx",
        "CWD_FILE": f"{root}/cwd",
        "SCRIPT": f"{root}/cmd.sh",
        "SHIMS": f"{root}/shims",
        "ASIDE": f"{root}/aside",
        "PUSHED": f"{root}/pushed",
        "STDOUT": f"{root}/stdout",
    }


def test_it_refuses_to_run_without_a_plan_and_touches_nothing(drv, tmp_path):
    app = tmp_path / "app"
    make_repo(app, {"a.py": "x = 1\n"})
    second = commit(app, {"a.py": "x = 2\n"}, "second")
    with pytest.raises(SystemExit) as refused:
        drv.main()
    assert str(tmp_path / "rerun" / "plan.json") in str(refused.value.code)
    assert git(app, "rev-parse", "HEAD") == second


# --- file edits -----------------------------------------------------------------------------


def test_an_edit_replaces_its_old_text_once(drv, tmp_path):
    path = tmp_path / "a.py"
    path.write_text("x = 1\nx = 1\n")
    assert drv.edit({"path": str(path), "old": "x = 1", "new": "x = 2"}) == ("ok", "")
    assert path.read_text() == "x = 2\nx = 1\n"


def test_an_edit_with_replace_all_replaces_every_match(drv, tmp_path):
    path = tmp_path / "a.py"
    path.write_text("x = 1\nx = 1\n")
    assert drv.edit({"path": str(path), "old": "x = 1", "new": "x = 2", "replace_all": True}) == ("ok", "")
    assert path.read_text() == "x = 2\nx = 2\n"


def test_an_edit_whose_old_text_is_missing_diverges_and_leaves_the_file(drv, tmp_path):
    path = tmp_path / "a.py"
    path.write_text("x = 1\n")
    assert drv.edit({"path": str(path), "old": "y = 1", "new": "y = 2"}) == ("diverged", "old text not found")
    assert path.read_text() == "x = 1\n"


def test_an_edit_already_in_the_file_is_taken_as_done(drv, tmp_path):
    path = tmp_path / "a.py"
    path.write_text("x = 2\n")  # the commit the tree moved to holds it
    assert drv.edit({"path": str(path), "old": "x = 1", "new": "x = 2"}) == ("ok", "already in")
    assert path.read_text() == "x = 2\n"


def test_a_codex_patch_adds_updates_deletes_and_moves_relative_to_its_cwd(drv, tmp_path):
    (tmp_path / "keep.py").write_text("a = 1\nb = 2\n")
    (tmp_path / "old.py").write_text("x = 1\n")
    (tmp_path / "gone.py").write_text("bye\n")
    text = "\n".join(
        [
            "*** Begin Patch",
            "*** Add File: pkg/new.py",
            "+print('new')",
            "*** Update File: keep.py",
            "@@",
            " a = 1",
            "-b = 2",
            "+b = 3",
            "*** Update File: old.py",
            "*** Move to: renamed.py",
            "@@",
            "-x = 1",
            "+x = 2",
            "*** Delete File: gone.py",
            "*** End Patch",
        ]
    )
    assert drv.patch({"text": text, "cwd": str(tmp_path)}) == ("ok", "")
    assert (tmp_path / "pkg" / "new.py").read_text() == "print('new')\n"
    assert (tmp_path / "keep.py").read_text() == "a = 1\nb = 3\n"
    assert not (tmp_path / "old.py").exists()
    assert (tmp_path / "renamed.py").read_text() == "x = 2\n"
    assert not (tmp_path / "gone.py").exists()


# --- reads ----------------------------------------------------------------------------------


def test_a_read_that_matches_the_file_is_ok(drv, tmp_path):
    path = tmp_path / "a.py"
    path.write_text("one\ntwo\nthree\n")
    assert drv.check_read({"path": str(path), "content": "two\nthree", "start": 2, "lines": 2}) == ("ok", "")


def test_a_read_that_differs_from_the_file_diverges_and_leaves_it(drv, tmp_path):
    path = tmp_path / "a.py"
    path.write_text("one\ntwo\nthree\n")
    step = {"path": str(path), "content": "two\nTHREE", "start": 2, "lines": 2, "total": 3}
    assert drv.check_read(step) == ("diverged", "the lines read differ")
    assert path.read_text() == "one\ntwo\nthree\n"


def test_a_read_known_to_cover_the_whole_file_puts_it_back(drv, tmp_path):
    path = tmp_path / "a.py"
    path.write_text("one\ntwo\n")
    step = {"path": str(path), "content": "uno\ntwo", "start": 1, "lines": 2, "total": 2}
    assert drv.check_read(step) == ("resynced", "the file differed from what the read showed")
    assert path.read_text() == "uno\ntwo\n"


# a read from the wire may not know the file's length (no `total`), so it can never show it covered the whole file
@pytest.mark.parametrize("counted", [{"lines": 2}, {}], ids=["lines-known", "lines-unknown"])
def test_a_read_without_the_files_length_never_puts_the_file_back(drv, tmp_path, counted):
    path = tmp_path / "a.py"
    path.write_text("one\ntwo\n")
    assert drv.check_read({"path": str(path), "content": "uno\ntwo", "start": 1, **counted}) == (
        "diverged",
        "the lines read differ",
    )
    assert path.read_text() == "one\ntwo\n"


@pytest.mark.parametrize("counted", [{"lines": 2}, {}], ids=["lines-known", "lines-unknown"])
def test_a_read_without_the_files_length_never_makes_a_missing_file(drv, tmp_path, counted):
    path = tmp_path / "a.py"
    assert drv.check_read({"path": str(path), "content": "uno\ntwo", "start": 1, **counted}) == (
        "diverged",
        "missing file",
    )
    assert not path.exists()


def test_a_redacted_read_is_compared_redacted_and_never_puts_the_file_back(drv, tmp_path):
    drv.REDACT = re.compile(r"sk-[A-Za-z0-9]{8,}")
    path = tmp_path / "a.py"
    path.write_text('key = "sk-abcdefgh1234"\n')
    step = {"path": str(path), "content": 'key = "sk--REDACTED"', "start": 1, "lines": 1, "total": 1, "redacted": True}
    assert drv.check_read(step) == ("ok", "")
    path.write_text('key = "other"\n')
    assert drv.check_read(step) == ("diverged", "the lines read differ")
    assert path.read_text() == 'key = "other"\n'


# --- shell ----------------------------------------------------------------------------------
# libfaketime is not on this machine: every step carries a recorded time, and runs at the real one.


@pytest.mark.parametrize("command, error, rc", [("true", False, 0), ("exit 3", True, 3)])
def test_a_command_that_exits_as_the_recording_did_is_ok(drv, tmp_path, shell, command, error, rc):
    (rec,), _ = run(drv, [sh(command, error=error)], tmp_path, shell=shell)
    assert (rec["status"], rec["why"], rec["rc"]) == ("ok", "", rc)


@pytest.mark.parametrize(
    "command, error, why",
    [("echo out; exit 3", False, "exit 3; the recording succeeded"), ("true", True, "exit 0; the recording failed")],
)
def test_a_command_that_exits_unlike_the_recording_diverges(drv, tmp_path, shell, command, error, why):
    (rec,), _ = run(drv, [sh(command, error=error, result="recorded output")], tmp_path, shell=shell)
    assert (rec["status"], rec["why"]) == ("diverged", why)
    assert (rec["command"], rec["recorded"]) == (command, "recorded output")
    assert rec["out"] == ("out\n" if "echo" in command else "")


def test_ok_codes_name_the_exits_that_count_as_success(drv, tmp_path, shell):
    recs, _ = run(drv, [sh("test -e missing", ok_codes=[0, 1]), sh("test -e missing")], tmp_path, shell=shell)
    assert [(r["status"], r["rc"]) for r in recs] == [("ok", 1), ("diverged", 1)]


def test_the_shells_folder_carries_to_the_next_command_until_the_harness_resets_it(drv, tmp_path, shell):
    deeper = tmp_path / "sub" / "deeper"
    recs, state = run(
        drv,
        [
            sh("mkdir -p sub/deeper && cd sub/deeper"),
            sh("pwd > here.txt", cwd_after=str(tmp_path)),
            sh("pwd > here.txt"),
        ],
        tmp_path,
        shell=shell,
    )
    assert [r["cwd"] for r in recs] == [str(deeper), str(tmp_path), str(tmp_path)]
    assert (deeper / "here.txt").read_text() == f"{deeper}\n"
    assert (tmp_path / "here.txt").read_text() == f"{tmp_path}\n"
    assert state["cwd"] == str(tmp_path)


def test_a_line_whose_folder_is_kept_only_on_exit_0_moves_the_shell_only_when_it_exits_0(drv, tmp_path, shell):
    """Claude Code reads its shell's folder back only after a line that exits 0 (`… && eval '<line>' && pwd -P >|
    <file>`): a `cd <worktree> && grep … | grep -v x` that matched nothing left it where it was, so the session's
    next relative `cd` went from there (AL-273)."""
    sub = tmp_path / "sub"
    sub.mkdir()
    steps = [
        sh("cd sub && grep -q nothing /dev/null", ok_codes=[0, 1], cd_kept="exit 0"),
        sh("pwd > here.txt"),
        sh("cd sub && grep -q nothing /dev/null || true", ok_codes=[0, 1], cd_kept="exit 0"),
        sh("pwd > here.txt"),
    ]
    recs, state = run(drv, steps, tmp_path, shell=shell)
    assert [(r["status"], r["rc"]) for r in recs] == [("ok", 1), ("ok", 0), ("ok", 0), ("ok", 0)]
    assert [r["cwd"] for r in recs] == [str(tmp_path), str(tmp_path), str(sub), str(sub)]
    assert (tmp_path / "here.txt").read_text() == f"{tmp_path}\n"
    assert (sub / "here.txt").read_text() == f"{sub}\n"


def test_a_line_whose_folder_is_never_kept_moves_no_shell(drv, tmp_path, shell):
    """A Claude Code subagent's line starts where the main thread's shell stands, and its `cd`s are thrown away
    (AL-246); so are a main-thread line's that failed (AL-273). The next line runs where the one before it left the
    shell, and a line that keeps its folder still moves it."""
    sub = tmp_path / "sub"
    sub.mkdir()
    steps = [sh("cd sub", cd_kept="never"), sh("pwd > here.txt"), sh("cd sub"), sh("pwd > here.txt")]
    recs, state = run(drv, steps, tmp_path, shell=shell)
    assert [r["cwd"] for r in recs] == [str(tmp_path), str(tmp_path), str(sub), str(sub)]
    assert (tmp_path / "here.txt").read_text() == f"{tmp_path}\n"
    assert state["cwd"] == str(sub)


CLAUDE_CODE_ZSH = "NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_BRACE_CCL NO_MAGIC_EQUAL_SUBST"


@pytest.mark.skipif(not os.path.exists("/bin/zsh"), reason="no zsh here")
def test_zsh_runs_with_the_plans_options(drv, tmp_path):
    """Claude Code's zsh keeps `nomatch` on (its wrapper sets only the four options above), so a glob that matches
    nothing fails the line there, and must here: run, `grep … --include=*.ts | grep -v x` exited 0 where the
    recording's exited 1 (AL-273). A plan that names none keeps the driver's own, which leave such a glob as it is."""
    (rec,), _ = run(
        drv, [sh("echo --include=*.zzqq", error=True)], tmp_path, shell="/bin/zsh", zsh_options=CLAUDE_CODE_ZSH
    )
    assert (rec["status"], rec["rc"]) == ("ok", 1)
    (rec,), _ = run(drv, [sh("echo --include=*.zzqq", error=True)], tmp_path, shell="/bin/zsh")
    assert (rec["status"], rec["rc"]) == ("diverged", 0)


def test_a_command_that_outlives_its_timeout_is_killed_and_diverges(drv, tmp_path, shell):
    t0 = time.time()
    (rec,), _ = run(drv, [sh("sleep 20", timeout=1)], tmp_path, shell=shell)
    assert (rec["status"], rec["why"], rec["rc"]) == ("diverged", "timed out", None)
    assert time.time() - t0 < 10


def test_what_a_command_leaves_running_is_killed(drv, tmp_path, shell):
    (rec,), _ = run(drv, [sh("sleep 30 & echo $! > pid.txt")], tmp_path, shell=shell)
    pid = int((tmp_path / "pid.txt").read_text())
    try:
        assert rec["status"] == "ok"
        assert gone(pid)
    finally:
        if not gone(pid, wait=0):
            os.kill(pid, 9)


def gone(pid, wait=3.0):
    """The process has ended within `wait` seconds."""
    deadline = time.time() + wait
    while True:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        if time.time() >= deadline:
            return False
        time.sleep(0.05)


def put_shims(drv):
    """The shims where the host puts them."""
    os.makedirs(drv.SHIMS)
    for name, body in SHIMS.items():
        with open(os.path.join(drv.SHIMS, name), "w") as f:
            f.write(body)
        os.chmod(os.path.join(drv.SHIMS, name), 0o755)


def gnu(tool):
    """The system's own `tool` (the one a shim hands over to) is GNU's."""
    real = next((p for p in (f"/usr/bin/{tool}", f"/bin/{tool}") if os.path.exists(p)), None)
    return real is not None and subprocess.run([real, "--version"], capture_output=True).returncode == 0


def test_the_shims_come_first_on_the_commands_path(drv, tmp_path, shell):
    put_shims(drv)
    # `open` is a no-op (on a Mac the real one fails on a missing file); `python` is python3
    (rec,), _ = run(
        drv, [sh("open /nonexistent/tuneloop-test && python -c 'import sys; sys.exit(0)'")], tmp_path, shell=shell
    )
    assert (rec["status"], rec["rc"]) == ("ok", 0)


@pytest.mark.skipif(not gnu("sed"), reason="the sed shim turns BSD arguments into GNU sed's; this machine's sed is BSD")
def test_the_sed_shim_takes_bsds_in_place_suffix(drv, tmp_path, shell):
    put_shims(drv)
    (tmp_path / "a.txt").write_text("x\n")
    (rec,), _ = run(drv, [sh("sed -i '' 's/x/y/' a.txt && sed -i .bak 's/y/z/' a.txt")], tmp_path, shell=shell)
    assert rec["status"] == "ok"
    assert ((tmp_path / "a.txt").read_text(), (tmp_path / "a.txt.bak").read_text()) == ("z\n", "y\n")


# --- worktrees and moves --------------------------------------------------------------------


def test_a_worktree_the_harness_made_is_made_at_head_and_the_shell_works_there_until_it_exits(drv, tmp_path, shell):
    app, wt = tmp_path / "app", tmp_path / "wt"
    first = make_repo(app, {"a.py": "x = 1\n"})
    steps = [
        {"kind": "worktree", "tool": "EnterWorktree", "path": str(wt), "branch": "feature", "created": True},
        sh("pwd > here.txt"),
        {"kind": "exit_worktree", "tool": "ExitWorktree", "remove": True},
        sh("pwd > here.txt"),
    ]
    recs, state = run(drv, steps, app, checkouts=[checkout(app)], shell=shell)
    assert [r["status"] for r in recs] == ["ok"] * 4
    assert [recs[1]["cwd"], recs[3]["cwd"], state["cwd"]] == [str(wt), str(app), str(app)]
    assert git(app, "rev-parse", "feature") == first
    assert not wt.exists()
    assert (app / "here.txt").read_text() == f"{app}\n"


def test_a_worktree_entered_by_a_relative_path_is_found_from_where_the_shell_stands(drv, tmp_path, shell):
    """Claude Code's EnterWorktree resolves its `path` from the shell's folder (`resolve(getCwd(), path)`), so after
    a `cd crates`, `../wt` is beside `crates`, not beside the folder the session started in (AL-246)."""
    app = tmp_path / "app"
    (app / "crates").mkdir(parents=True)
    (app / "wt").mkdir()
    steps = [
        sh("cd crates"),
        {"kind": "worktree", "tool": "EnterWorktree", "path": "../wt", "created": False},
        sh("pwd > here.txt"),
    ]
    recs, state = run(drv, steps, app, shell=shell)
    assert [r["status"] for r in recs] == ["ok"] * 3
    assert (recs[2]["cwd"], state["cwd"]) == (str(app / "wt"), str(app / "wt"))
    assert (app / "wt" / "here.txt").read_text() == f"{app / 'wt'}\n"


def test_an_offline_fetch_moves_origin_where_the_plan_says_and_succeeds(drv, tmp_path, shell):
    app, sub = tmp_path / "app", tmp_path / "app" / "sub"
    first = make_repo(app, {"a.py": "x = 1\n", "sub/b.py": "y\n"})
    later = commit(app, {"a.py": "x = 2\n"}, "on origin")
    git(app, "reset", "-q", "--hard", first)
    git(app, "update-ref", "refs/remotes/origin/main", first)
    steps = [
        sh("__tr_fetched && git rev-parse origin/main > got.txt", fetch_tips={"main": later, "gone": "0" * 40}),
        sh(f"cd {sub} && __tr_fetched -C {app} 2>&1 | tail -1; git rev-parse origin/main > got2.txt", fetch_tips={}),
    ]
    recs, _ = run(drv, steps, app, checkouts=[checkout(app)], shell=shell)
    assert [r["status"] for r in recs] == ["ok", "ok"], recs
    assert (app / "got.txt").read_text().strip() == later
    assert (sub / "got2.txt").read_text().strip() == later, "a fetch that brought nothing new leaves origin be"


def test_a_branch_the_session_showed_is_made_before_the_command_that_names_it_where_the_sandbox_lacks_it(
    drv, tmp_path, shell
):
    """GitHub deleted the branch after the session, so the sandbox's checkout never had it, and `git worktree add
    <path> <branch>` exited 128 (prod, 2026-11-02). The planner names it at the commit the session's output showed;
    a ref the sandbox has is left as it is, and one whose commit isn't here isn't made."""
    app, wt = tmp_path / "app", tmp_path / "wt"
    first = make_repo(app, {"a.py": "x = 1\n"})
    later = commit(app, {"a.py": "x = 2\n"}, "on the branch")
    git(app, "reset", "-q", "--hard", first)
    git(app, "branch", "kept", first)
    refs = {
        "refs/heads/fix": later,
        "refs/remotes/origin/fix": later,
        "refs/heads/kept": later,
        "refs/heads/ghost": "1" * 40,
    }
    recs, _ = run(drv, [sh(f"git worktree add {wt} fix", refs=refs)], app, checkouts=[checkout(app)], shell=shell)
    assert recs[0]["status"] == "ok", recs
    assert git(wt, "rev-parse", "HEAD") == later
    assert git(app, "rev-parse", "refs/remotes/origin/fix") == later
    assert git(app, "rev-parse", "kept") == first, "the sandbox's own is left as it is"
    assert recs[0]["made_refs"] == ["refs/heads/fix", "refs/remotes/origin/fix"]


def test_an_offline_push_moves_origin_to_what_was_pushed_and_sets_the_upstream(drv, tmp_path, shell):
    """The sandbox has no network, and a push that succeeded moved origin's branch on the developer's machine: the
    planner made the line's `git push` the driver's offline push, which does that, and succeeds. A tag has no
    branch of origin's to move; `-d` removes one."""
    app, sub = tmp_path / "app", tmp_path / "app" / "sub"
    first = make_repo(app, {"a.py": "x = 1\n", "sub/b.py": "y\n"})
    git(app, "update-ref", "refs/remotes/origin/gone", first)
    git(app, "tag", "v1", first)
    git(app, "switch", "-q", "-c", "fix")
    fixed = commit(app, {"a.py": "x = 2\n"}, "fix")
    steps = [
        sh("__tr_pushed -u fix 2>&1 | tail -1"),
        sh(f"cd {sub} && __tr_pushed -C {app} HEAD:other"),
        sh("__tr_pushed -d gone; __tr_pushed v1"),
        sh("git commit -q --allow-empty -m more && __tr_pushed"),
    ]
    recs, _ = run(drv, steps, app, checkouts=[checkout(app)], shell=shell)
    assert [r["status"] for r in recs] == ["ok"] * 4, recs
    assert git(app, "rev-parse", "origin/other") == fixed
    assert (git(app, "config", "branch.fix.remote"), git(app, "config", "branch.fix.merge")) == (
        "origin",
        "refs/heads/fix",
    )
    assert git(app, "rev-parse", "origin/fix") == git(app, "rev-parse", "fix"), "a bare push: the branch's upstream"
    refs = git(app, "for-each-ref", "--format=%(refname)", "refs/remotes").split()
    assert refs == ["refs/remotes/origin/fix", "refs/remotes/origin/other"], "gone removed, no branch for the tag"
    assert drv.pushed_as() == {(os.path.realpath(app / ".git"), "fix"): ["fix", "other"]}, "each branch pushed, once"


def test_a_commit_that_left_the_recorded_tree_takes_the_recorded_commits_place(drv, tmp_path, shell):
    """The replay's own commit has another hash (its author, its time), so one the session's history names (`git
    show c021624`, 7124b71a) didn't resolve. When the command left HEAD on the recorded commit's tree and the pack
    brought that commit (`adopt`), the branch moves to it, and nothing on disk changes. What the same line pointed
    at the replay's commit (a push) moves with it."""
    app = tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n"})
    recorded = commit(app, {"a.py": "x = 10\n"}, "ten, as the session made it")
    git(app, "reset", "-q", "--hard", first)
    tree = git(app, "rev-parse", f"{recorded}^{{tree}}")
    (app / "a.py").write_text("x = 10\n")
    step = sh(
        "git add a.py && git commit -qm ten && __tr_pushed -u main",
        expect_commit=recorded,
        expect_tree=tree,
        adopt=True,
    )
    recs, _ = run(drv, [step], app, checkouts=[checkout(app)], shell=shell)
    assert recs[0]["status"] == "ok", recs
    assert (recs[0]["commit_tree"], recs[0]["adopted"]) == ("same", recorded)
    assert git(app, "rev-parse", "main", "origin/main").split() == [recorded, recorded]
    assert git(app, "status", "--porcelain") == ""


def test_a_commit_whose_tree_differs_or_whose_recorded_commit_isnt_here_keeps_its_own(drv, tmp_path, shell):
    app = tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n"})
    recorded = commit(app, {"a.py": "x = 10\n"}, "ten, as the session made it")
    git(app, "reset", "-q", "--hard", first)
    tree = git(app, "rev-parse", f"{recorded}^{{tree}}")
    (app / "a.py").write_text("x = 11\n")
    differs = sh("git commit -qam eleven", expect_commit=recorded, expect_tree=tree, adopt=True)
    eleven = tree_of(app, first, {"a.py": "x = 12\n"})
    missing = sh(
        "echo 'x = 12' > a.py && git commit -qam twelve", expect_commit="1" * 40, expect_tree=eleven, adopt=True
    )
    recs, _ = run(drv, [differs, missing], app, checkouts=[checkout(app)], shell=shell)
    assert [(r["status"], r["commit_tree"], "adopted" in r) for r in recs] == [
        ("ok", "differs", False),
        ("ok", "same", False),
    ]
    assert recs[1]["not_adopted"] == "the recorded commit is not here"
    assert git(app, "log", "--format=%s", "-2").split("\n") == ["twelve", "eleven"]


def test_a_commit_in_a_worktree_is_checked_there_after_the_harness_put_the_shell_back(drv, tmp_path, shell):
    """Claude Code put the shell back in the project after `cd <worktree> && git commit` ("Shell cwd was reset to
    …"): the commit is the worktree's, wherever the shell ended."""
    app, wt = tmp_path / "app", tmp_path / "wt"
    first = make_repo(app, {"a.py": "x = 1\n"})
    git(app, "worktree", "add", "-q", "-b", "fix", str(wt))
    recorded = commit(wt, {"a.py": "x = 2\n"}, "two, as the session made it")
    git(wt, "reset", "-q", "--hard", first)
    tree = git(wt, "rev-parse", f"{recorded}^{{tree}}")
    (wt / "a.py").write_text("x = 2\n")
    step = sh(
        f"cd {wt} && git commit -qam two", expect_commit=recorded, expect_tree=tree, adopt=True, cwd_after=str(app)
    )
    recs, state = run(drv, [step], app, checkouts=[checkout(app)], shell=shell)
    assert (recs[0]["status"], recs[0]["commit_tree"], recs[0].get("adopted")) == ("ok", "same", recorded), recs
    assert (git(wt, "rev-parse", "fix"), git(app, "rev-parse", "main")) == (recorded, first)
    assert state["cwd"] == str(app)


def test_package_managers_take_their_caches_and_never_wait_on_the_network(drv, tmp_path, shell):
    """The sandbox has no network, and npm, pnpm and npx retry a download for over a minute before they fail: each
    then ran to its step's timeout (`pnpm dlx`, `pnpm add`, `npx eslint`, 2026-11-05). Offline, each takes what its
    cache holds or fails at once; corepack, uv, pip and yarn as well (test_offline_docker.py runs them)."""
    app = tmp_path / "app"
    make_repo(app, {"a.py": "x\n"})
    names = ["npm_config_offline", "COREPACK_ENABLE_NETWORK", "UV_OFFLINE", "PIP_NO_INDEX", "YARN_ENABLE_OFFLINE_MODE"]
    shown = " ".join(f"{n}=${{{n}:-unset}}" for n in names)
    recs, _ = run(drv, [sh(f'echo "{shown}" > env.txt')], app, checkouts=[checkout(app)], shell=shell)
    assert recs[0]["status"] == "ok", recs
    assert (app / "env.txt").read_text().split() == [
        "npm_config_offline=true",
        "COREPACK_ENABLE_NETWORK=0",
        "UV_OFFLINE=1",
        "PIP_NO_INDEX=1",
        "YARN_ENABLE_OFFLINE_MODE=1",
    ]


def test_a_worktree_the_harness_made_from_origin_is_made_where_origin_head_points(drv, tmp_path, shell):
    """Claude Code's default (`worktree.baseRef: fresh`) branches from origin/<default branch>, not the session's own
    branch: prod's sessions sat on a feature branch and their worktrees began at origin/main (2026-10-26)."""
    app, wt = tmp_path / "app", tmp_path / "wt"
    first = make_repo(app, {"a.py": "x = 1\n"})
    later = commit(app, {"a.py": "x = 2\n"}, "on main")
    git(app, "update-ref", "refs/remotes/origin/main", later)
    git(app, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    git(app, "checkout", "-q", "-b", "session", first)
    step = {"kind": "worktree", "tool": "EnterWorktree", "path": str(wt), "branch": "wt", "created": True}
    recs, _ = run(drv, [{**step, "base": "origin/HEAD"}], app, checkouts=[checkout(app)], shell=shell)
    assert recs[0]["status"] == "ok"
    assert git(wt, "rev-parse", "HEAD") == later


def test_a_worktree_made_from_a_base_the_checkout_lacks_is_made_at_head(drv, tmp_path, shell):
    app, wt = tmp_path / "app", tmp_path / "wt"
    first = make_repo(app, {"a.py": "x = 1\n"})
    step = {"kind": "worktree", "tool": "EnterWorktree", "path": str(wt), "branch": "wt", "created": True}
    recs, _ = run(drv, [{**step, "base": "origin/HEAD"}], app, checkouts=[checkout(app)], shell=shell)
    assert recs[0]["status"] == "ok"
    assert git(wt, "rev-parse", "HEAD") == first


def move(app, to):
    return {"kind": "move", "agent": "snapshot", "tool": "move", "checkout": str(app), "to": to}


def test_a_move_puts_the_checkout_on_the_commit_with_its_uncommitted_work_on_top(drv, tmp_path):
    app = tmp_path / "app"
    first = make_repo(app, {"a.py": "a = 1\n", "b.py": "b = 1\n"})
    pulled = commit(app, {"b.py": "b = 2\n"}, "a pull the session shows nowhere")
    git(app, "reset", "-q", "--hard", first)
    (app / "a.py").write_text("a = 3\n")  # the session's own work, uncommitted
    (app / "new.txt").write_text("mine\n")
    (rec,), _ = run(drv, [move(app, pulled)], app, checkouts=[checkout(app)])
    assert (rec["status"], rec["why"], rec["moved"]) == (
        "ok",
        f"moved to {pulled[:9]}",
        {"files": 2, "how": "applied", "rejected": []},
    )
    assert git(app, "rev-parse", "HEAD") == pulled
    assert [(app / f).read_text() for f in ("a.py", "b.py", "new.txt")] == ["a = 3\n", "b = 2\n", "mine\n"]
    assert git(app, "status", "--porcelain") == "M a.py\n?? new.txt"


def test_a_move_to_a_commit_the_sandbox_lacks_diverges_and_leaves_the_checkout(drv, tmp_path):
    app = tmp_path / "app"
    first = make_repo(app, {"a.py": "a = 1\n"})
    (app / "a.py").write_text("a = 3\n")
    (rec,), _ = run(drv, [move(app, "0" * 40)], app, checkouts=[checkout(app)])
    assert (rec["status"], rec["why"]) == ("diverged", "commit not here")
    assert (git(app, "rev-parse", "HEAD"), (app / "a.py").read_text()) == (first, "a = 3\n")


def test_a_carry_names_the_files_that_fail_whole_as_well_as_rejected_hunks(drv, tmp_path):
    root = tmp_path / "repo"
    make_repo(root, {"a.py": "a = 1\n", "b.py": "b = 1\n"})
    base = commit(root, {"new.md": "base has it too\n", "b.py": "b = 2\n"}, "base")
    git(root, "reset", "-q", "--hard", "HEAD~1")
    (root / "a.py").write_text("a = 3\n")  # carries
    (root / "b.py").write_text("b = 3\n")  # a hunk that does not fit
    (root / "new.md").write_text("the session's\n")  # already at the base
    rec = drv.carry(str(root), base, drv.Trees([str(root)]))
    assert (rec["how"], rec["rejected"]) == ("applied in part", ["b.py", "new.md"])
    assert (root / "a.py").read_text() == "a = 3\n"


# --- before the replay, and after it ----------------------------------------------------------


def test_prepare_resets_each_checkout_to_where_it_stood_and_removes_the_ones_made_later(drv, tmp_path):
    app, later = tmp_path / "app", tmp_path / "later-worktree"
    first = make_repo(app, {"a.py": "x = 1\n"})
    commit(app, {"a.py": "x = 2\n", "b.py": "later\n"}, "later")
    (app / "a.py").write_text("x = 3\n")  # what the image laid on top
    (app / "junk.txt").write_text("junk\n")
    later.mkdir()
    notes = drv.prepare(plan(app, checkouts=[checkout(app, reset_to=first), checkout(later, remove=True)]))
    assert notes == [f"removed {later} (made during the session)", f"{app}: reset to {first[:9]}"]
    assert (git(app, "rev-parse", "HEAD"), git(app, "status", "--porcelain")) == (first, "")
    assert (app / "a.py").read_text() == "x = 1\n"
    assert not later.exists()


def test_prepare_leaves_a_checkout_whose_commit_the_sandbox_lacks(drv, tmp_path):
    app = tmp_path / "app"
    head = make_repo(app, {"a.py": "x = 1\n"})
    (app / "a.py").write_text("x = 3\n")
    notes = drv.prepare(plan(app, checkouts=[checkout(app, reset_to="0" * 40)]))
    assert notes == [f"{app}: 000000000 is not in the sandbox's history; left as the image has it"]
    assert (git(app, "rev-parse", "HEAD"), (app / "a.py").read_text()) == (head, "x = 3\n")


def test_prepare_lays_in_the_files_the_session_found_that_git_lacks_and_no_patch_holds_them(drv, tmp_path):
    """AL-235: a gitignored handoff the session read whole, an untracked file beside it, and one in a worktree
    (whose `.git` is a file), each written as the session found it, dated its start, and listed in its repo's
    info/exclude. A file the image already has is left as it is."""
    app, wt = tmp_path / "app", tmp_path / "app-wt"
    first = make_repo(app, {"a.py": "x = 1\n", ".gitignore": ".claude/\n"})
    git(app, "worktree", "add", "-q", "-b", "wt", str(wt))
    (app / "kept.md").write_text("the image's\n")
    git(app, "add", "kept.md")
    git(app, "commit", "-qm", "kept")
    handoff, notes, there, kept = app / ".claude/x/HANDOFF.md", app / "notes.txt", wt / "plan.md", app / "kept.md"
    p = plan(app, checkouts=[checkout(app, reset_to=git(app, "rev-parse", "HEAD")), checkout(wt, reset_to=first)])
    p["files"] = {str(handoff): "# Handoff\n", str(notes): "mine\n", str(there): "# Plan\n", str(kept): "recorded\n"}
    out = drv.prepare(p)
    assert sorted(out[-3:]) == sorted(f"{f}: laid in as the session found it" for f in (handoff, notes, there))
    assert (handoff.read_text(), notes.read_text(), there.read_text()) == ("# Handoff\n", "mine\n", "# Plan\n")
    assert kept.read_text() == "the image's\n"
    assert os.stat(handoff).st_mtime == STARTED
    assert (git(app, "status", "--porcelain"), git(wt, "status", "--porcelain")) == ("", ""), "in no patch"


def test_a_repo_the_session_made_starts_empty_and_comes_back_with_what_the_session_left_uncommitted(
    drv, tmp_path, shell
):
    made = tmp_path / "made"
    real = make_repo(made, {"README": "real\n", "lib.py": "x = 1\n"})  # its real history, as the image has it
    p = plan(made, checkouts=[checkout(made, empty=True)])
    assert drv.prepare(p) == [f"{made}: made by the session; started empty"]
    assert os.listdir(made) == []
    (rec,), _ = run(
        drv,
        [
            sh(
                "git init -q && echo replayed > README && git add README"
                " && git -c user.name=t -c user.email=t@t commit -qm init && echo 'own work' > new.txt"
            )
        ],
        made,
        checkouts=p["checkouts"],
        shell=shell,
    )
    assert rec["status"] == "ok"
    out = drv.restore_made(p, drv.Trees([str(made)]))
    assert out == {
        str(made): {
            "how": "its uncommitted work carried onto the repo as the image has it",
            "files": 1,
            "applied": True,
        }
    }
    assert git(made, "rev-parse", "HEAD") == real
    # what the session committed comes from the real history; what it left uncommitted is laid over it
    assert [(made / f).read_text() for f in ("README", "lib.py", "new.txt")] == ["real\n", "x = 1\n", "own work\n"]
    assert not (tmp_path / "made.replayed").exists()


def test_mark_start_tags_the_tree_as_it_stands_on_top_of_head_without_touching_the_index(drv, tmp_path):
    app = tmp_path / "app"
    head = make_repo(app, {"a.py": "a = 1\n", "b.py": "b = 1\n"})
    (app / "a.py").write_text("a = 2\n")
    (app / "b.py").unlink()
    (app / "c.py").write_text("c = 1\n")
    git(app, "add", "a.py")  # staged, and stays staged
    status = git(app, "status", "--porcelain")
    marks = drv.mark_start(plan(app, checkouts=[checkout(app)]), drv.Trees([str(app)]))
    start = marks[str(app)]["start"]
    assert marks[str(app)]["head"] == head
    assert (git(app, "rev-parse", "start"), git(app, "rev-parse", "base")) == (start, head)
    assert git(app, "rev-parse", f"{start}^") == head
    assert git(app, "ls-tree", "-r", "--name-only", start).split() == ["a.py", "c.py"]
    assert git(app, "show", f"{start}:a.py") == "a = 2"
    assert git(app, "log", "-1", "--format=%at %ct", start) == f"{STARTED} {STARTED}"
    assert (git(app, "rev-parse", "HEAD"), git(app, "status", "--porcelain")) == (head, status)


def test_export_state_copies_what_differs_from_base_names_deletions_and_keeps_files_outside_every_checkout(
    drv, tmp_path
):
    app = tmp_path / "app"
    head = make_repo(app, {"a.py": "a = 1\n", "b.py": "b = 1\n", "same.py": "s = 1\n"})
    (app / "a.py").write_text("a = 2\n")
    (app / "b.py").unlink()
    (app / "sub").mkdir()
    (app / "sub" / "c.py").write_text("c = 1\n")
    outside = tmp_path / "home" / ".config" / "tool.json"  # the session wrote it outside every checkout
    outside.parent.mkdir(parents=True)
    outside.write_text("{}\n")
    p = plan(app, checkouts=[checkout(app)])
    os.makedirs(drv.OUT)
    marks = drv.mark_start(p, drv.Trees([str(app)]))
    written = [str(outside), str(app / "a.py"), str(tmp_path / "since-removed.txt"), str(outside)]
    state = drv.export_state(p, marks, written)
    assert state == {
        "checkouts": {str(app): {"files": ["a.py", "sub/c.py"], "deleted": ["b.py"], "base": head}},
        "outside": [str(outside)],
        "skipped": [],
    }
    assert json.loads(Path(drv.OUT, "state.json").read_text()) == state
    copied = Path(drv.OUT, "state")
    in_app = copied / "checkouts" / str(app).lstrip("/")
    assert {str(f.relative_to(copied)): f.read_text() for f in copied.rglob("*") if f.is_file()} == {
        str((in_app / "a.py").relative_to(copied)): "a = 2\n",
        str((in_app / "sub" / "c.py").relative_to(copied)): "c = 1\n",
        "outside/" + str(outside).lstrip("/"): "{}\n",
    }


# --- main(), as the host runs it ---------------------------------------------------------------


def tree_of(repo, commit_, files):
    """The tree of `commit_` with `files` changed, made without touching the repo's index or working tree."""
    env = {**os.environ, "GIT_INDEX_FILE": str(repo.parent / "expected-index")}
    subprocess.run(["git", "-C", str(repo), "read-tree", commit_], env=env, check=True)
    for rel, text in files.items():
        blob = subprocess.run(
            ["git", "-C", str(repo), "hash-object", "-w", "--stdin"],
            input=text,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        subprocess.run(
            ["git", "-C", str(repo), "update-index", "--add", "--cacheinfo", f"100644,{blob},{rel}"],
            env=env,
            check=True,
        )
    return subprocess.run(
        ["git", "-C", str(repo), "write-tree"], env=env, capture_output=True, text=True, check=True
    ).stdout.strip()


def drive(root, the_plan):
    """One phase as the host runs it: a fresh root with the driver and the plan, then `python3 <root>/driver.py`;
    what it wrote to out/, by name."""
    shutil.rmtree(root)  # the host clears its files before the snapshot, and puts them back for the next phase
    root.mkdir()
    shutil.copyfile(driver.__file__, root / "driver.py")  # the standard library only: it runs outside the package
    shutil.copyfile(Path(driver.__file__).with_name("lines.py"), root / "lines.py")  # but for lines.py beside it
    (root / "plan.json").write_text(json.dumps(the_plan))
    r = subprocess.run([sys.executable, str(root / "driver.py")], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    return {f.name: f.read_text() for f in (root / "out").iterdir() if f.is_file()}


def lines(jsonl):
    return [json.loads(line) for line in jsonl.splitlines()]


def test_the_task_phase_keeps_the_text_files_it_changed_as_they_ended(drv, tmp_path):
    root, app = tmp_path / "rerun", tmp_path / "app"
    make_repo(app, {"a.md": "# A\n", "b.md": "# B\n", "keep.md": "same\n"})
    git(app, "tag", "start")
    big = "x" * (300 * 1024)
    task = numbered(
        {"kind": "edit", "tool": "Edit", "path": str(app / "a.md"), "old": "# A", "new": "# A, written"},
        sh("rm b.md"),
        {"kind": "write", "tool": "Write", "path": str(app / "docs" / "new.md"), "content": "new\n"},
        {"kind": "write", "tool": "Write", "path": str(app / "blob.bin"), "content": "a\u0000b"},
        {"kind": "write", "tool": "Write", "path": str(app / "big.txt"), "content": big},
    )
    out = drive(root, {**plan(app, task, [checkout(app)], phase="task"), "task_checkout": str(app)})
    assert json.loads(out["ended.json"]) == {"a.md": "# A, written\n", "docs/new.md": "new\n"}


def test_files_named_beyond_plain_ascii_are_kept_as_they_ended(drv, tmp_path):
    """git quotes such names in its default listing: read unquoted, they are found."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    make_repo(app, {"résumé.md": "old\n", "notes with space.md": "old\n"})
    task = numbered(
        {"kind": "write", "tool": "Write", "path": str(app / "résumé.md"), "content": "new\n"},
        {"kind": "write", "tool": "Write", "path": str(app / "notes with space.md"), "content": "new\n"},
    )
    out = drive(root, {**plan(app, task, [checkout(app)], phase="task"), "task_checkout": str(app)})
    assert json.loads(out["ended.json"]) == {"résumé.md": "new\n", "notes with space.md": "new\n"}


def test_the_phase_before_the_task_then_the_task_itself_end_to_end(drv, tmp_path):
    root, app, notes = tmp_path / "rerun", tmp_path / "app", tmp_path / "home" / "notes.md"
    first = make_repo(app, {"a.py": "x = 1\n", "b.py": "b = 1\n"})
    commit(app, {"a.py": "x = 2\n"}, "later than the session's start")
    (app / "junk.txt").write_text("the image's, not the session's\n")
    ten = tree_of(app, first, {"a.py": "x = 10\n"})
    checkouts = [checkout(app, reset_to=first)]
    before = numbered(
        {
            "kind": "read",
            "tool": "Read",
            "path": str(app / "a.py"),
            "content": "x = 1",
            "start": 1,
            "lines": 1,
            "total": 1,
        },
        {
            "kind": "edit",
            "tool": "Edit",
            "path": str(app / "a.py"),
            "old": "x = 1",
            "new": "x = 10",
            "replace_all": False,
        },
        sh("git add a.py && git commit -qm ten", expect_commit="f" * 40, expect_tree=ten),
        {"kind": "write", "tool": "Write", "path": str(app / "c.py"), "content": "print('c')\n"},
        {"kind": "write", "tool": "Write", "path": str(notes), "content": "outside every checkout\n"},
        {"kind": "skip", "tool": "Bash", "why": "a check: tests, types, lint or build"},
    )
    out = drive(root, plan(app, before, checkouts))

    log = lines(out["log-before.jsonl"])
    assert {k: log[0][k] for k in ("phase", "prepare", "faketime")} == {
        "phase": "before",
        "prepare": [f"{app}: reset to {first[:9]}"],
        "faketime": False,
    }  # no libfaketime here
    assert [(r["n"], r["kind"], r["status"]) for r in log[1:]] == [
        (0, "read", "ok"),
        (1, "edit", "ok"),
        (2, "shell", "ok"),
        (3, "write", "ok"),
        (4, "write", "ok"),
        (5, "skip", "skipped"),
    ]
    assert log[3]["commit_tree"] == "same"
    after = json.loads(out["before.json"])
    assert set(after) == {"cwd", "made", "marks", "task_checkout", "worktrees"}
    head = git(app, "rev-parse", "HEAD")
    assert (after["cwd"], after["made"]) == (str(app), {})
    assert {k: after["marks"][str(app)][k] for k in ("head", "start")} == {
        "head": head,
        "start": git(app, "rev-parse", "start"),
    }
    assert git(app, "rev-parse", "base") == head
    assert json.loads(out["state.json"]) == {
        "checkouts": {str(app): {"files": ["c.py"], "deleted": [], "base": head}},
        "outside": [str(notes)],
        "skipped": [],
    }

    task = numbered(
        {"kind": "edit", "tool": "Edit", "path": str(app / "c.py"), "old": "print('c')", "new": "print('C')"},
        sh("rm b.py"),
        {"kind": "write", "tool": "Write", "path": str(app / "d.py"), "content": "d = 1\n"},
    )
    out = drive(root, {**plan(after["cwd"], task, checkouts, phase="task"), "task_checkout": str(app)})

    log = lines(out["log-task.jsonl"])
    assert (log[0]["phase"], log[0]["prepare"]) == ("task", [])
    assert [(r["status"], r["in_task"]) for r in log[1:]] == [("ok", True)] * 3
    assert git(app, "rev-parse", "HEAD") == head  # no reset in the task's phase
    reference = out["reference.patch"]
    assert re.findall(r"^diff --git a/(\S+)", reference, re.M) == ["b.py", "c.py", "d.py"]
    assert "-print('c')\n+print('C')\n" in reference
    done = json.loads(out["task.json"])
    assert done["start"] == {str(app): git(app, "rev-parse", "start^{tree}")}
    assert done["other_checkouts_changed"] == {}
    # the reference is what the task's calls changed: on the starting tree, it gives the tree they left
    check = tmp_path / "check"
    git(app, "worktree", "add", "-q", "--detach", str(check), "start")
    (tmp_path / "reference.patch").write_text(reference)
    git(check, "apply", str(tmp_path / "reference.patch"))
    assert [(check / f).read_text() for f in ("c.py", "d.py")] == ["print('C')\n", "d = 1\n"]
    assert not (check / "b.py").exists()


# --- worktrees, however they were made ------------------------------------------------------------


def task_phase(root, after, steps, checkouts, **more):
    """Phase task as the host runs it: from where phase before left the shell and the task's checkout. `more`: the
    plan's other fields (`needs`)."""
    the_plan = {**plan(after["cwd"], steps, checkouts, phase="task"), "task_checkout": after["task_checkout"], **more}
    return drive(root, the_plan)


def labels(out):
    """task.json's patches as the host keeps them: each one's label."""
    return [
        {k: p[k] for k in ("checkout", "branch", "from", "base", "files")}
        for p in json.loads(out["task.json"])["patches"]
    ]


def test_a_worktree_the_harness_made_is_where_the_task_works_and_what_its_reference_is_of(drv, tmp_path):
    """EnterWorktree under an ignored `.claude/`: the main checkout never sees what is done there."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n", ".gitignore": ".claude/\n"})
    wt = app / ".claude" / "worktrees" / "fix"
    checkouts = [checkout(app, reset_to=first)]
    before = numbered(
        {"kind": "worktree", "tool": "EnterWorktree", "path": str(wt), "branch": "worktree-fix", "created": True}
    )
    out = drive(root, plan(app, before, checkouts))
    after = json.loads(out["before.json"])
    assert after["task_checkout"] == str(wt)
    assert str(wt) in json.loads(out["state.json"])["checkouts"]
    assert str(wt) in after["worktrees"]

    task = numbered({"kind": "edit", "tool": "Edit", "path": str(wt / "a.py"), "old": "x = 1", "new": "x = 2"})
    out = task_phase(root, after, task, checkouts)
    assert json.loads(out["task.json"])["checkout"] == str(wt)
    assert "-x = 1\n+x = 2\n" in out["reference.patch"]
    assert (app / "a.py").read_text() == "x = 1\n"
    assert [r["status"] for r in lines(out["log-task.jsonl"])[1:]] == ["ok"]


def test_a_worktree_inside_a_checkout_that_doesnt_ignore_it_is_no_part_of_that_checkouts_work(drv, tmp_path):
    """EnterWorktree under a `.claude/` the repo doesn't ignore (AL-230): the main checkout's tree leaves the worktree
    out, as `git add -A` would take it for an embedded repository whose every commit is a change of the main
    checkout's. The reference is the worktree's alone."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n"})
    wt = app / ".claude" / "worktrees" / "fix"
    checkouts = [checkout(app, reset_to=first)]
    before = numbered(
        {"kind": "worktree", "tool": "EnterWorktree", "path": str(wt), "branch": "worktree-fix", "created": True}
    )
    after = json.loads(drive(root, plan(app, before, checkouts))["before.json"])
    task = numbered(
        {"kind": "edit", "tool": "Edit", "path": str(wt / "a.py"), "old": "x = 1", "new": "x = 2"},
        sh(f"cd {wt} && git commit -qam fix"),
    )
    out = task_phase(root, after, task, checkouts)
    assert [p["checkout"] for p in labels(out)] == [str(wt)]


def test_a_worktree_a_command_made_is_found_and_the_task_working_there_is_diffed_there(drv, tmp_path):
    root, app, wt = tmp_path / "rerun", tmp_path / "app", tmp_path / "app-wt"
    first = make_repo(app, {"a.py": "x = 1\n"})
    checkouts = [checkout(app, reset_to=first)]
    out = drive(root, plan(app, numbered(sh(f"git worktree add -q -b wt {wt} && cd {wt}")), checkouts))
    after = json.loads(out["before.json"])
    assert (after["cwd"], after["task_checkout"]) == (str(wt), str(wt))

    out = task_phase(root, after, numbered(sh("printf 'x = 3\\n' > a.py")), checkouts)
    assert json.loads(out["task.json"])["checkout"] == str(wt)
    assert "+x = 3" in out["reference.patch"]


def test_a_worktree_the_task_makes_is_diffed_from_where_it_was_made(drv, tmp_path):
    """Made and written in one command: what it holds beyond its commit is the task's."""
    root, app, wt = tmp_path / "rerun", tmp_path / "app", tmp_path / "app-new"
    first = make_repo(app, {"a.py": "x = 1\n"})
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    out = task_phase(
        root, after, numbered(sh(f"git worktree add -q -b new {wt} && cd {wt} && printf 'y\\n' > b.py")), checkouts
    )
    done = json.loads(out["task.json"])
    assert done["checkout"] == str(wt) and str(wt) in done["made"]
    assert "+++ b/b.py" in out["reference.patch"] and "a.py" not in out["reference.patch"]


def test_start_is_tagged_on_the_tasks_checkout_and_each_worktree_keeps_its_own(drv, tmp_path):
    """Tags are shared by a repo's worktrees: `start` is the task's, and each
    checkout's own start is its per-worktree `refs/worktree/start`."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n", ".gitignore": ".claude/\n"})
    wt = app / ".claude" / "worktrees" / "fix"
    before = numbered(
        {"kind": "worktree", "tool": "EnterWorktree", "path": str(wt), "branch": "worktree-fix", "created": True},
        {"kind": "write", "tool": "Write", "path": str(wt / "n.py"), "content": "n = 1\n"},
    )
    drive(root, plan(app, before, [checkout(app, reset_to=first)]))
    assert git(wt, "rev-parse", "start") == git(wt, "rev-parse", "refs/worktree/start")
    assert git(app, "rev-parse", "refs/worktree/start") != git(wt, "rev-parse", "refs/worktree/start")
    assert git(wt, "show", "start:n.py") == "n = 1"


def test_a_worktree_made_edited_and_committed_in_one_command_is_diffed_from_where_it_was_made(drv, tmp_path):
    """Found after the command, its HEAD is already the task's commit: where it
    was made is its reflog's oldest entry."""
    root, app, wt = tmp_path / "rerun", tmp_path / "app", tmp_path / "app-fix"
    first = make_repo(app, {"a.py": "x = 1\n"})
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    command = f"git worktree add -q -b fix {wt} && cd {wt} && printf 'x = 2\\n' > a.py && git commit -qam fix"
    out = task_phase(root, after, numbered(sh(command)), checkouts)
    done = json.loads(out["task.json"])
    assert (done["checkout"], done["made"][str(wt)]) == (str(wt), first)
    assert "-x = 1\n+x = 2\n" in out["reference.patch"]


def test_a_worktree_the_task_adds_under_claude_from_origin_is_where_its_edits_land(drv, tmp_path):
    """As prod's sessions make them (2026-11-02): `git worktree add .claude/worktrees/<name> -b <name> origin/main`
    from the repo's root, `-b` after the path, then Write and Edit calls into it, not commands."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n", ".gitignore": ".claude\n"})
    git(app, "update-ref", "refs/remotes/origin/main", first)
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    wt = app / ".claude" / "worktrees" / "feature"
    task = numbered(
        sh(f"cd {app} && git worktree add .claude/worktrees/feature -b feature origin/main"),
        {"kind": "write", "tool": "Write", "path": str(wt / "new.ts"), "content": "export const n = 1\n"},
        {"kind": "edit", "tool": "Edit", "path": str(wt / "a.py"), "old": "x = 1", "new": "x = 2"},
    )
    out = task_phase(root, after, task, checkouts)
    assert [r["status"] for r in lines(out["log-task.jsonl"])[1:]] == ["ok", "ok", "ok"]
    assert json.loads(out["task.json"])["checkout"] == str(wt)
    assert "+++ b/new.ts" in out["reference.patch"] and "-x = 1\n+x = 2\n" in out["reference.patch"]


def test_a_worktree_the_task_removes_at_the_end_is_still_what_its_reference_is_of(drv, tmp_path):
    """The developer's cleanup (2026-11-02, prod): work in a worktree, commit there, then `git worktree remove` it
    as the task's last command. Its folder is gone when the run ends; its last tree is in the repo's own store."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n", ".gitignore": ".claude\n"})
    git(app, "update-ref", "refs/remotes/origin/main", first)
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    wt = app / ".claude" / "worktrees" / "feature"
    task = numbered(
        sh(f"cd {app} && git worktree add .claude/worktrees/feature -b feature origin/main"),
        {"kind": "write", "tool": "Write", "path": str(wt / "new.ts"), "content": "export const n = 1\n"},
        {"kind": "edit", "tool": "Edit", "path": str(wt / "a.py"), "old": "x = 1", "new": "x = 2"},
        sh(f"cd {wt} && git add -A && git commit -qm feature"),
        sh(f"cd {app} && git worktree remove .claude/worktrees/feature"),
    )
    out = task_phase(root, after, task, checkouts)
    assert [r["status"] for r in lines(out["log-task.jsonl"])[1:]] == ["ok"] * 5
    assert not wt.exists()
    assert json.loads(out["task.json"])["checkout"] == str(wt)
    assert "+++ b/new.ts" in out["reference.patch"] and "-x = 1\n+x = 2\n" in out["reference.patch"]
    assert json.loads(out["ended.json"]) == {"a.py": "x = 2\n", "new.ts": "export const n = 1\n"}


def test_a_worktree_removed_and_added_again_at_its_path_is_diffed_from_where_it_was_first_made(drv, tmp_path):
    """The cleanup rule meeting a review round (2026-11-10, prod, AL-217): commit in a worktree, remove it, add it
    again at the same path on the same branch for the fix, commit, remove it again. The second life's HEAD reflog
    starts at the first life's commit, so both lives' commits are the worktree's only from where it was first made."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n", ".gitignore": ".claude\n"})
    git(app, "update-ref", "refs/remotes/origin/main", first)
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    wt = app / ".claude" / "worktrees" / "feature"
    task = numbered(
        sh(f"cd {app} && git worktree add .claude/worktrees/feature -b feature origin/main"),
        {"kind": "write", "tool": "Write", "path": str(wt / "new.ts"), "content": "export const n = 1\n"},
        sh(f"cd {wt} && git add -A && git commit -qm one"),
        sh(f"cd {app} && git worktree remove .claude/worktrees/feature"),
        sh(f"cd {app} && git worktree add .claude/worktrees/feature feature"),
        {"kind": "edit", "tool": "Edit", "path": str(wt / "a.py"), "old": "x = 1", "new": "x = 2"},
        sh(f"cd {wt} && git commit -qam two"),
        sh(f"cd {app} && git worktree remove .claude/worktrees/feature"),
    )
    out = task_phase(root, after, task, checkouts)
    assert [r["status"] for r in lines(out["log-task.jsonl"])[1:]] == ["ok"] * 8
    done = json.loads(out["task.json"])
    assert done["made"][str(wt)] == first
    assert labels(out) == [
        {"checkout": None, "branch": "feature", "from": "made", "base": first, "files": ["a.py", "new.ts"]}
    ]
    assert "+++ b/new.ts" in out["reference.patch"] and "-x = 1\n+x = 2\n" in out["reference.patch"]


def test_a_worktree_the_harness_removes_on_exit_keeps_what_was_done_in_it(drv, tmp_path):
    """ExitWorktree with remove: the driver removes it itself, right after an edit no command has looked at."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n", ".gitignore": ".claude/\n"})
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    wt = app / ".claude" / "worktrees" / "fix"
    task = numbered(
        {"kind": "worktree", "tool": "EnterWorktree", "path": str(wt), "branch": "worktree-fix", "created": True},
        {"kind": "edit", "tool": "Edit", "path": str(wt / "a.py"), "old": "x = 1", "new": "x = 3"},
        {"kind": "exit_worktree", "tool": "ExitWorktree", "remove": True},
    )
    out = task_phase(root, after, task, checkouts)
    assert not wt.exists()
    assert json.loads(out["task.json"])["checkout"] == str(wt)
    assert "-x = 1\n+x = 3\n" in out["reference.patch"]


def test_a_branch_the_image_already_holds_is_made_again_wherever_worktree_adds_b(drv, tmp_path):
    """The image holds the session's later branches, so `-b` is forced to `-B` after the path as well as before it."""
    assert (
        drv.new_branches("git worktree add .claude/worktrees/x -b x origin/main")
        == "git worktree add .claude/worktrees/x -B x origin/main"
    )
    assert drv.new_branches("git worktree add -b x ../x") == "git worktree add -B x ../x"
    assert drv.new_branches("git worktree add ../x --detach") == "git worktree add ../x --detach"


def test_a_command_whose_recording_kept_no_exit_takes_any(drv, tmp_path, shell):
    recs, _ = run(drv, [sh("exit 3", exit_unknown=True), sh("exit 3")], tmp_path, shell=shell)
    assert [(r["status"], r["rc"]) for r in recs] == [("ok", 3), ("diverged", 3)]


# --- Codex programs the planner can't read -------------------------------------------------------


def program(source, calls=(), cwd=None, **more):
    return {"kind": "program", "tool": "exec", "source": source, "calls": list(calls), "timeout": 60, **more}


needs_node = pytest.mark.skipif(not shutil.which("node"), reason="needs node, as the sandbox image has it")


@needs_node
def test_a_codex_program_runs_in_node_with_each_tool_taken_here(drv, tmp_path):
    """A patch built in code and a loop over what a command printed (prod, 2026-11-05) run as they ran in Codex:
    the program runs, and each `tools.<name>(arg)` is the driver's own step."""
    app = tmp_path / "app"
    make_repo(app, {"a.py": "x = 1\n"})
    source = (
        'const content = ["x = 2"].join("\\n")\n'
        'text(await tools.apply_patch("*** Begin Patch\\n*** Update File: a.py\\n@@\\n-x = 1\\n+" + content'
        ' + "\\n*** End Patch"))\n'
        'const r = await tools.exec_command({cmd: "cat a.py"})\n'
        'for (const f of ["one", "two"]) if (r.output.includes("x = 2")) await tools.exec_command({cmd: `echo ${f} >> done.txt`})\n'
        "await tools.update_plan({plan: []})\n"
        'console.log("the program\'s own output")\n'
    )
    recorded = [{"tool": "apply_patch", "exit_code": None, "error": False}, {"tool": "exec_command", "exit_code": 0}]
    recs, state = run(drv, [program(source, recorded, cwd_after=str(app))], app, checkouts=[checkout(app)])
    rec = recs[0]
    assert rec["status"] == "ok", rec
    assert (app / "a.py").read_text() == "x = 2\n"
    assert (app / "done.txt").read_text() == "one\ntwo\n"
    assert [c["tool"] for c in rec["calls"]] == [
        "apply_patch",
        "exec_command",
        "exec_command",
        "exec_command",
        "update_plan",
    ]
    assert [c["status"] for c in rec["calls"]] == ["ok", "ok", "ok", "ok", "skipped"]
    assert rec["changed"], "what it changed in the checkout is logged, as a command's is"
    assert state["cwd"] == str(app)


@needs_node
def test_a_codex_program_whose_call_exits_unlike_the_recording_or_that_throws_diverges(drv, tmp_path):
    app = tmp_path / "app"
    make_repo(app, {"a.py": "x = 1\n"})
    exits = program('await tools.exec_command({cmd: "exit 3"})', [{"tool": "exec_command", "exit_code": 0}])
    throws = program('await tools.exec_command({cmd: "true"})\nthrow new Error("boom")')
    recs, _ = run(drv, [exits, throws], app, checkouts=[checkout(app)])
    assert [r["status"] for r in recs] == ["diverged", "diverged"]
    assert "exit 3" in recs[0]["calls"][0]["why"]
    assert "boom" in recs[1]["why"]


@needs_node
def test_a_codex_program_that_hangs_between_its_calls_is_ended_at_its_timeout(drv, tmp_path):
    app = tmp_path / "app"
    make_repo(app, {"a.py": "x = 1\n"})
    t0 = time.time()
    recs, _ = run(drv, [{**program("await new Promise(() => {})"), "timeout": 2}], app, checkouts=[checkout(app)])
    assert recs[0]["status"] == "diverged" and time.time() - t0 < 15


@needs_node
def test_a_branch_the_session_committed_to_and_left_is_a_patch_of_its_own(drv, tmp_path):
    """1f2ec641 (2026-11-10, PRs #78 and #80): it worked on branches in the main checkout and ended with `git checkout
    main && git pull`. The checkout ends as it started; the work is on the branches it left, each a patch from where
    it was made. What the checkout holds uncommitted at the end is on the branch it has."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n"})
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    task = numbered(
        sh("git switch -q -c feature"),
        {"kind": "edit", "tool": "Edit", "path": str(app / "a.py"), "old": "x = 1", "new": "x = 2"},
        sh("git commit -qam feature"),
        sh("git switch -q main"),
        {"kind": "write", "tool": "Write", "path": str(app / "notes.md"), "content": "left uncommitted\n"},
    )
    out = task_phase(root, after, task, checkouts)
    assert labels(out) == [
        {"checkout": str(app), "branch": "main", "from": "start", "base": first, "files": ["notes.md"]},
        {"checkout": None, "branch": "feature", "from": "made", "base": first, "files": ["a.py"]},
    ]
    feature = out[json.loads(out["task.json"])["patches"][1]["file"]]
    assert "-x = 1\n+x = 2\n" in feature and "notes.md" not in feature


def test_branches_made_in_turn_in_one_worktree_are_a_patch_each_from_where_each_was_made(drv, tmp_path):
    """7124b71a (2026-11-10): four stacked branches, one after another in one worktree, came out as one patch."""
    root, app, wt = tmp_path / "rerun", tmp_path / "app", tmp_path / "app-wt"
    first = make_repo(app, {"a.py": "x = 1\n"})
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    task = numbered(
        sh(f"git worktree add -q -b one {wt}"),
        sh(f"cd {wt} && printf 'one\\n' > one.py && git add -A && git commit -qm one"),
        sh(f"cd {wt} && git switch -q -c two && printf 'two\\n' > two.py && git add -A && git commit -qm two"),
    )
    out = task_phase(root, after, task, checkouts)
    one = git(app, "rev-parse", "one")
    assert labels(out) == [
        {"checkout": str(wt), "branch": "two", "from": "made", "base": one, "files": ["two.py"]},
        {"checkout": None, "branch": "one", "from": "made", "base": first, "files": ["one.py"]},
    ]


def test_what_came_from_origin_is_not_the_sessions_work_however_it_came_in(drv, tmp_path):
    """Once a fetch finds origin as it stood at its call (AL-218), others' merges come in: a merge of origin/main
    into the session's branch, a pull on main. A branch is diffed from the newest commit from origin it builds on, as
    its pull request shows it; main, moved only by the pull, has nothing of the session's."""
    root, app, wt = tmp_path / "rerun", tmp_path / "app", tmp_path / "app-wt"
    first = make_repo(app, {"a.py": "x = 1\n", "m.py": "m = 1\n"})
    later = commit(app, {"m.py": "m = 2\n"}, "someone else's, merged on GitHub meanwhile")
    git(app, "reset", "-q", "--hard", first)  # the host brings it in (`needs`); no ref names it yet
    git(app, "update-ref", "refs/remotes/origin/main", first)
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    task = numbered(
        sh(f"git worktree add -q -b feature {wt} origin/main"),
        sh(f"cd {wt} && printf 'x = 2\\n' > a.py && git commit -qam feature"),
        sh(f"git update-ref refs/remotes/origin/main {later}"),  # what an offline fetch does
        sh(f"cd {wt} && git merge -q --no-edit origin/main"),
        sh("git merge -q --ff-only origin/main"),
    )
    out = task_phase(root, after, task, checkouts, needs=[later])
    assert [r["status"] for r in lines(out["log-task.jsonl"])[1:]] == ["ok"] * 5
    assert labels(out) == [
        {"checkout": str(wt), "branch": "feature", "from": "upstream", "base": later, "files": ["a.py"]}
    ]


def test_a_stacked_branch_that_merged_a_moved_origin_main_holds_only_its_own_work(drv, tmp_path):
    """7124b71a's shape once fetches move (AL-218): `two`, made from `one`, merges origin/main. Neither one's tip nor
    origin/main alone is where its own work begins; the two merged are."""
    root, app, wt = tmp_path / "rerun", tmp_path / "app", tmp_path / "app-wt"
    first = make_repo(app, {"a.py": "x = 1\n", "m.py": "m = 1\n"})
    later = commit(app, {"m.py": "m = 2\n"}, "someone else's, merged on GitHub meanwhile")
    git(app, "reset", "-q", "--hard", first)
    git(app, "update-ref", "refs/remotes/origin/main", first)
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    task = numbered(
        sh(f"git worktree add -q -b one {wt} origin/main"),
        sh(f"cd {wt} && printf 'one\\n' > one.py && git add -A && git commit -qm one"),
        sh(f"cd {wt} && git switch -q -c two && printf 'two\\n' > two.py && git add -A && git commit -qm two"),
        sh(f"git update-ref refs/remotes/origin/main {later}"),
        sh(f"cd {wt} && git merge -q --no-edit origin/main"),
    )
    out = task_phase(root, after, task, checkouts, needs=[later])
    one = git(app, "rev-parse", "one")
    assert labels(out) == [
        {"checkout": str(wt), "branch": "two", "from": "made", "base": one, "files": ["two.py"]},
        {"checkout": None, "branch": "one", "from": "made", "base": first, "files": ["one.py"]},
    ]


def test_a_pull_of_the_sessions_own_pushed_branch_is_no_base_for_it(drv, tmp_path):
    """The session pushed its branch, a reviewer's commit landed on it on GitHub, and the session pulled. What the
    pull merged holds the session's own commit (as GitHub has it, the recorded hash), so it can't be where the
    session's work begins: the branch is still diffed from where it was made."""
    root, app, wt = tmp_path / "rerun", tmp_path / "app", tmp_path / "app-wt"
    first = make_repo(app, {"a.py": "x = 1\n"})
    git(app, "switch", "-q", "-c", "on-github")
    pushed = commit(app, {"a.py": "x = 2\n"}, "feature, as GitHub has it")
    reviewed = commit(app, {"b.py": "b = 1\n"}, "a reviewer's suggestion")
    git(app, "switch", "-q", "main")
    git(app, "branch", "-q", "-D", "on-github")  # the host brings it in (`needs`)
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    task = numbered(
        sh(f"git worktree add -q -b feature {wt}"),
        sh(f"cd {wt} && printf 'x = 2\\n' > a.py && git commit -qam feature", expect_commit=pushed),
        sh(f"git update-ref refs/remotes/origin/feature {reviewed}"),
        sh(f"cd {wt} && git merge -q --no-edit origin/feature"),
    )
    out = task_phase(root, after, task, checkouts, needs=[reviewed])
    assert labels(out) == [
        {"checkout": str(wt), "branch": "feature", "from": "made", "base": first, "files": ["a.py", "b.py"]}
    ]


def test_a_branch_the_session_made_and_deleted_keeps_its_last_tip(drv, tmp_path):
    """The cleanup once its pull request merged: `git branch -D` after switching back."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n"})
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    task = numbered(
        sh("git switch -q -c fix && printf 'y\\n' > b.py && git add -A && git commit -qm fix"),
        sh("git switch -q main && git branch -q -D fix"),
    )
    out = task_phase(root, after, task, checkouts)
    assert labels(out) == [{"checkout": None, "branch": "fix", "from": "made", "base": first, "files": ["b.py"]}]


def test_what_a_checkout_held_uncommitted_when_the_run_began_is_not_the_runs_on_any_branch(drv, tmp_path):
    """A session snapshot's install can leave changes in the checkout; a task starts with the session's own work
    uncommitted. Untouched, it is no branch's work, whichever branch the checkout ends on; touched, only the touch."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n", "lock.txt": "v1\n", "c.py": "c = 1\n"})
    checkouts = [checkout(app, reset_to=first)]
    before = numbered(
        {"kind": "write", "tool": "Write", "path": str(app / "lock.txt"), "content": "v2\n"},
        {"kind": "write", "tool": "Write", "path": str(app / "c.py"), "content": "c = 2\n"},
    )
    after = json.loads(drive(root, plan(app, before, checkouts))["before.json"])
    task = numbered(
        sh("git switch -q -c feature"),
        {"kind": "edit", "tool": "Edit", "path": str(app / "a.py"), "old": "x = 1", "new": "x = 2"},
        {"kind": "edit", "tool": "Edit", "path": str(app / "c.py"), "old": "c = 2", "new": "c = 3"},
    )
    out = task_phase(root, after, task, checkouts)
    assert labels(out) == [
        {"checkout": str(app), "branch": "feature", "from": "made", "base": first, "files": ["a.py", "c.py"]}
    ]
    feature = out[json.loads(out["task.json"])["patches"][0]["file"]]
    assert "-c = 2\n+c = 3\n" in feature and "lock.txt" not in feature


def test_a_codex_programs_patch_that_failed_in_the_recording_is_not_applied(drv, tmp_path):
    """As a failed or refused edit is skipped outside a program (PR #124 review): a refused deletion must not delete
    the file. The program is told it failed, as it was then."""
    app = tmp_path / "app"
    make_repo(app, {"a.py": "x = 1\n"})
    source = (
        'const r = await tools.apply_patch("*** Begin Patch\\n*** Delete File: a.py\\n*** End Patch")\n'
        'if (r.exit_code !== 0) await tools.exec_command({cmd: "echo failed > seen.txt"})\n'
    )
    recorded = [{"tool": "apply_patch", "exit_code": None, "error": True}, {"tool": "exec_command", "exit_code": 0}]
    recs, _ = run(drv, [program(source, recorded)], app, checkouts=[checkout(app)])
    assert (app / "a.py").read_text() == "x = 1\n"
    assert (app / "seen.txt").read_text() == "failed\n", "the program took the branch it took in the recording"
    assert recs[0]["status"] == "ok" and recs[0]["calls"][0]["status"] == "skipped"


def test_every_checkout_the_task_changed_has_a_patch_of_its_own_labelled_by_where_and_from_what(drv, tmp_path):
    """A whole session (a study's reference) often changes several worktrees, one per change. Each checkout the
    calls changed gets its own patch: where it is, its branch, and what it was diffed from (where it stood when the
    phase started, or the commit a worktree was made at). The most-changed comes first, and is `reference.patch`."""
    root, app, wt = tmp_path / "rerun", tmp_path / "app", tmp_path / "app-fix"
    first = make_repo(app, {"a.py": "x = 1\n", "b.py": "b = 1\n"})
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    task = numbered(
        {"kind": "edit", "tool": "Edit", "path": str(app / "a.py"), "old": "x = 1", "new": "x = 2"},
        sh(f"git worktree add -q -b fix {wt}"),
        {"kind": "edit", "tool": "Edit", "path": str(wt / "a.py"), "old": "x = 1", "new": "x = 3"},
        {"kind": "write", "tool": "Write", "path": str(wt / "c.py"), "content": "c = 1\n"},
        sh(f"cd {wt} && git add -A && git commit -qm fix"),
    )
    out = task_phase(root, after, task, checkouts)
    done = json.loads(out["task.json"])
    assert done["checkout"] == str(wt)
    assert [{k: p[k] for k in ("checkout", "branch", "from", "base", "files")} for p in done["patches"]] == [
        {"checkout": str(wt), "branch": "fix", "from": "made", "base": first, "files": ["a.py", "c.py"]},
        {"checkout": str(app), "branch": "main", "from": "start", "base": first, "files": ["a.py"]},
    ]
    fix, main = (out[p["file"]] for p in done["patches"])
    assert fix == out["reference.patch"]
    assert "-x = 1\n+x = 3\n" in fix and "+c = 1\n" in fix
    assert "-x = 1\n+x = 2\n" in main and "c.py" not in main


def test_each_branchs_patch_names_what_the_run_pushed_it_as(drv, tmp_path):
    """AL-229, 0b3d2720 (PR #81): EnterWorktree's branch `worktree-deepseek-provider` was pushed with `git push -u
    origin worktree-deepseek-provider:deepseek-provider`, and GitHub has only the remote name. Each patch is
    labelled with the origin branches its branch was pushed to, however the push named them: a refspec, its
    upstream (a bare push), HEAD. One never pushed has none, and a deleted remote branch is nobody's."""
    root, app = tmp_path / "rerun", tmp_path / "app"
    wt = app / ".claude" / "worktrees" / "x"
    first = make_repo(app, {"a.py": "x = 1\n", ".gitignore": ".claude/\n"})
    git(app, "update-ref", "refs/remotes/origin/gone", first)
    checkouts = [checkout(app, reset_to=first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    task = numbered(
        sh(f"git worktree add -q -b worktree-x {wt}"),
        sh(f"cd {wt} && echo x > x.py && git add -A && git commit -qm x && __tr_pushed -u worktree-x:x"),
        sh(f"cd {wt} && echo more >> x.py && git commit -qam more && __tr_pushed"),
        sh(
            f"cd {app} && git switch -q -c y && echo y > y.py && git add -A && git commit -qm y && __tr_pushed HEAD:y-pr"
        ),
        sh(f"cd {app} && git switch -q -c z && echo z > z.py && git add -A && git commit -qm z && __tr_pushed -d gone"),
    )
    out = task_phase(root, after, task, checkouts)
    assert [(p["branch"], p["pushed"]) for p in json.loads(out["task.json"])["patches"]] == [
        ("worktree-x", ["x"]),
        ("z", []),
        ("y", ["y-pr"]),
    ]


def test_a_script_reading_another_repo_runs_and_each_repos_patch_is_labelled_with_its_repo(drv, tmp_path):
    """AL-223, d2d481d9 (PR #119): a script in the start's repo opened another repo's file to port it, and later the
    session changed that repo too. With both checkouts in the sandbox, the script runs, and each repo's work is a
    patch labelled with its repo."""
    root, app, web = tmp_path / "rerun", tmp_path / "app", tmp_path / "web"
    first = make_repo(app, {"a.py": "x = 1\n"})
    web_first = make_repo(web, {"src/agent.py": "def agent():\n    return 1\n"})
    checkouts = [checkout(app, reset_to=first), checkout(web, reset_to=web_first)]
    after = json.loads(drive(root, plan(app, [], checkouts))["before.json"])
    port = f"python3 - <<'EOF'\nsrc = open('{web}/src/agent.py').read()\nopen('port.py', 'w').write(src)\nEOF"
    task = numbered(
        sh(f"cd {app} && {port}"),
        {"kind": "edit", "tool": "Edit", "path": str(web / "src" / "agent.py"), "old": "return 1", "new": "return 2"},
    )
    out = task_phase(root, after, task, checkouts)
    recs = lines(out["log-task.jsonl"])[1:]
    assert [r["status"] for r in recs] == ["ok", "ok"], recs
    assert [{k: p[k] for k in ("repo", "checkout", "files")} for p in json.loads(out["task.json"])["patches"]] == [
        {"repo": "acme/app", "checkout": str(app), "files": ["port.py"]},
        {"repo": "acme/web", "checkout": str(web), "files": ["src/agent.py"]},
    ]


def test_each_step_logs_what_it_moved_in_git_beside_what_it_changed_and_how_long_it_took(drv, tmp_path):
    """AL-282: a step's log line says which branches it made, moved or deleted and where it left HEAD (`refs_moved`),
    beside the files it changed (`changed`) and its seconds, so a reference's log shows which commands changed
    nothing. HEAD on a branch whose tip moved is the branch's line alone."""
    app = tmp_path / "app"
    first = make_repo(app, {"a.py": "x = 1\n"})
    recs, _ = run(
        drv,
        [
            sh("git switch -q -c feat"),
            sh("echo 'x = 2' > a.py && git commit -qam two"),
            sh("git status --short && sleep 0.2"),
            sh("git switch -q main && git branch -q -D feat"),
            sh("git switch -q --detach && git commit -q --allow-empty -m three"),
        ],
        app,
        checkouts=[checkout(app)],
    )
    assert [r["status"] for r in recs] == ["ok"] * 5, recs
    switched, committed, read, deleted, detached = recs
    # feat is gone by the end: the commit it moved to, from HEAD's reflog
    two = next(
        line.split()[0] for line in git(app, "log", "-g", "--format=%H %gs").splitlines() if "commit: two" in line
    )[:9]
    three = git(app, "rev-parse", "HEAD")
    assert switched["refs_moved"] == {str(app): [f"feat made at {first[:9]}", "HEAD main -> feat"]}
    assert "changed" not in switched
    assert committed["refs_moved"] == {str(app): [f"feat {first[:9]} -> {two}"]}
    assert committed["changed"]
    assert "refs_moved" not in read and "changed" not in read
    assert read["secs"] >= 0.2
    assert deleted["refs_moved"] == {str(app): [f"feat deleted at {two}", "HEAD feat -> main"]}
    assert detached["refs_moved"] == {str(app): [f"HEAD main -> {three[:9]}"]}


# --- each step's lines (docs/internal/artifacts.md §5) ---------------------------------------------------


def hashed(*added_or_removed):
    """Lines as a step's record names them: "+text" or "-text", each normalized and hashed as content match keys it."""
    return [x[0] + line_hash(normalize(x[1:])) for x in added_or_removed]


def test_each_step_logs_the_lines_it_added_and_removed_and_a_file_tools_step_has_a_diff_of_its_own(drv, tmp_path):
    """A step's line edits come from the same tree diff as the files it changed (`changed`): each line added or
    removed in each file, normalized and hashed (`lines.py`), by checkout. A lockfile, and a line that means nothing
    alone (blank, a brace), are left out. An Edit's change is its own step's, not the next command's: the tree diff,
    not the call's text, since a misfit edit lands differently from how it was written."""
    app = tmp_path / "app"
    make_repo(app, {"a.py": "def f():\n    return 1\n", "Cargo.lock": "x\n"})
    recs, _ = run(
        drv,
        [
            {
                "kind": "edit",
                "tool": "Edit",
                "path": str(app / "a.py"),
                "old": "    return 1",
                "new": "    return  2\n}",
            },
            {"kind": "write", "tool": "Write", "path": str(app / "c.py"), "content": "c = 1\n"},
            sh("printf 'y\\n' >> Cargo.lock && printf 'def g():\\n\\n    pass\\n' > b.py"),
            sh("git status --short"),
        ],
        app,
        checkouts=[checkout(app)],
    )
    assert [r["status"] for r in recs] == ["ok"] * 4, recs
    edited, wrote, ran, read = recs
    assert edited["changed"] == {str(app): ["M a.py"]}
    assert edited["lines"] == {str(app): {"a.py": hashed("-return 1", "+return 2")}}
    assert wrote["lines"] == {str(app): {"c.py": hashed("+c = 1")}}
    assert ran["changed"] == {str(app): ["M Cargo.lock", "A b.py"]}, "the Write's c.py is not the command's"
    assert ran["lines"] == {str(app): {"b.py": hashed("+def g():", "+pass")}}
    assert "lines" not in read and "changed" not in read


def test_an_edit_that_puts_its_recorded_original_back_first_keeps_only_its_own_change(drv, tmp_path):
    """An edit that recorded the whole file before it (Claude Code's originalFile) puts the file back first when
    the replay's differs (`resynced`): the developer may have changed it by hand meanwhile. What putting it back
    changed is no part of the edit's lines."""
    app = tmp_path / "app"
    make_repo(app, {"a.py": "x = 1\n"})
    recs, _ = run(
        drv,
        [
            {
                "kind": "edit",
                "tool": "Edit",
                "path": str(app / "a.py"),
                "old": "x = 1",
                "new": "x = 2",
                "original": "x = 1\nby_hand = 1\n",
            }
        ],
        app,
        checkouts=[checkout(app)],
    )
    (edited,) = recs
    assert edited["status"] == "resynced", edited
    assert (app / "a.py").read_text() == "x = 2\nby_hand = 1\n"
    assert edited["lines"] == {str(app): {"a.py": hashed("-x = 1", "+x = 2")}}


def test_a_worktree_made_and_written_in_one_command_has_what_it_wrote_on_that_step(drv, tmp_path):
    """Found after the command, a worktree's first tree is diffed from the commit it was made at, so what the command
    wrote there is the command's lines, as any checkout's would be."""
    app, wt = tmp_path / "app", tmp_path / "app-new"
    make_repo(app, {"a.py": "x = 1\n"})
    recs, _ = run(
        drv,
        [sh(f"git worktree add -q -b new {wt} && cd {wt} && printf 'y = 1\\n' > b.py"), sh("printf 'y = 2\\n' > b.py")],
        app,
        checkouts=[checkout(app)],
    )
    made, wrote = recs
    assert made["lines"] == {str(wt): {"b.py": hashed("+y = 1")}}
    assert wrote["lines"] == {str(wt): {"b.py": hashed("-y = 1", "+y = 2")}}
