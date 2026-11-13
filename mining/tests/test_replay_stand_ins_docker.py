"""Files in a checkout that git lacks, on a real sandbox (`-m docker`, AL-235): a gitignored handoff the session
read whole is there at a run's start with the text it read, and so are an untracked file beside it and one in a
worktree (whose `.git` is a file); a file it read in part is a stand-in. None of them is ever the candidate's work.
A stand-in is one only while the file made there is untouched (AL-237)."""

import json
from pathlib import Path

import pytest

import sandbox_under_test as sut
from tuneloop_mining.replay import hook, stand_ins, verifier
from tuneloop_mining.replay import task as task_mod
from tuneloop_mining.sandbox.base import Limits

pytestmark = pytest.mark.docker

HOME, WT = "/Users/dev/app", "/Users/dev/app-wt"
SETUP = f"""set -e
mkdir -p {HOME} && cd {HOME}
git init -q -b main . && git config user.name t && git config user.email t@example.com
printf 'x = 1\\n' > a.py && printf '.claude/\\n' > .gitignore && git add -A && git commit -qm first
git worktree add -q -b wt {WT}
"""


def read_of(path, lines, limit=None):
    """A recorded Read, as the draft captures one of a file git lacks (Claude Code's numbered lines), and its blob."""
    args = {"file_path": path, **({"limit": limit} if limit else {})}
    sha = f"out:{path}"
    shown = "".join(f"{n:>6}→{t}\n" for n, t in enumerate(lines, 1))
    return {"kind": "outside-files", "detail": "Read", "found": True, "input": json.dumps(args), "output_blob": sha}, {
        sha: shown
    }


def files_of(patch: bytes) -> list[str]:
    return sorted(line.split(" b/", 1)[1] for line in patch.decode().splitlines() if line.startswith("diff --git "))


def test_a_run_starts_with_the_files_the_session_read_whole_and_none_is_in_its_patch():
    handoff, notes, plan, log = (
        f"{HOME}/.claude/x/HANDOFF.md",
        f"{HOME}/NOTES.md",
        f"{WT}/plan.md",
        f"{HOME}/.claude/log",
    )
    calls, blobs = [], {}
    for path, lines, limit in (
        (handoff, ["# Handoff", "set x to 2"], None),
        (notes, ["mine"], None),
        (plan, ["# Plan"], None),
        (log, ["one", "two"], 2),
    ):
        call, blob = read_of(path, lines, limit)
        calls.append(call)
        blobs.update(blob)
    sandbox = {
        "checkouts": [{"path": HOME, "repo": "acme/app"}, {"path": WT, "repo": "acme/app"}],
        "cwd": HOME,
        "started": 1788000000,
    }
    task = task_mod.ReplayTask("ses:s1", sandbox, {"captured_calls": calls})
    sb = sut.provider().start(sut.IMAGE, network=False, limits=Limits(cpu=1, memory_mb=1024, timeout_s=600))
    try:
        sb.put("/tmp/setup.sh", SETUP.encode())
        assert sb.exec("bash /tmp/setup.sh", timeout=60).code == 0
        made = stand_ins.make(sb, task, blobs.get, "/Users/dev")
        assert [p["path"] for p in made] == [log], "read in part: a stand-in"
        shown = sb.exec(f"cat {handoff} {notes} {plan}; stat -c %s {log}; date -u -r {handoff} +%F", timeout=30)
        assert shown.stdout == "# Handoff\nset x to 2\nmine\n# Plan\n0\n2026-08-29\n"
        stood = verifier.record(sb, HOME)

        # the candidate's work: a.py, and what it wrote into the files it found there
        work = f"printf 'x = 2\\n' > {HOME}/a.py && " + " && ".join(f"echo more >> {p}" for p in (handoff, notes, plan))
        assert sb.exec(work, timeout=30).code == 0
        found = verifier.run(sb, HOME, [], stood=stood)
        assert found["exit"] == 0, found["log"]
        assert files_of(found["files"]["agent.patch"]) == ["a.py"]
        assert "plan.md" not in json.dumps(found["patches"]), "the worktree's too"
    finally:
        sb.close()


def test_a_stand_in_is_one_only_while_the_file_made_there_is_untouched():
    """AL-237, on a real sandbox: what `make` lists of each stand-in is what the hook sees of it there, so one left
    alone is still a stand-in, and one the candidate moved away and put its own file in place of, or wrote to, is not."""
    kept, moved, written = (f"/Users/dev/.tuneloop/{n}.sqlite" for n in ("kept", "moved", "written"))
    calls = [{"kind": "local-db-read", "input": f"sqlite3 {p} .tables", "detail": "x"} for p in (kept, moved, written)]
    sandbox = {"checkouts": [], "cwd": "/Users/dev", "started": 1788000000}
    task = task_mod.ReplayTask("ses:s1", sandbox, {"captured_calls": calls})
    sb = sut.provider().start(sut.IMAGE, network=False, limits=Limits(cpu=1, memory_mb=1024, timeout_s=600))
    try:
        listed = stand_ins.make(sb, task, lambda sha: None, "/Users/dev")
        assert [p["path"] for p in listed] == [kept, moved, written]
        sb.put("/tr/hook.py", Path(hook.__file__).read_bytes())
        sb.put("/tr/placeholders.json", json.dumps(listed).encode())
        work = f"mv {moved} {moved}.empty-stub && echo real > {moved} && echo more >> {written}"
        assert sb.exec(work, timeout=30).code == 0
        shown = sb.exec("cd /tr && python3 -c 'import hook; print(hook._stand_ins())'", timeout=30)
        assert shown.stdout.strip() == repr([kept]), shown.stderr
    finally:
        sb.close()
