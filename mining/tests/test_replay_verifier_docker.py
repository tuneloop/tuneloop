"""The verifier phase's script on a real sandbox (`-m docker`): the cell's record before the candidate runs, then
`verify.sh` on a repo laid out as a replay's is (the session's branch checked out, a local `main` and
`origin/main` ahead of it, a branch an earlier step left). What it captures is the candidate's alone, and
fail-on-base reverts the candidate's source to the base its own patch is from."""

import pytest

import sandbox_under_test as sut
from tuneloop_mining.replay import score, verifier
from tuneloop_mining.sandbox.base import Limits

pytestmark = pytest.mark.docker

HOME = "/Users/dev/app"

SETUP = f"""set -e
mkdir -p {HOME} && cd {HOME}
git init -q -b main . && git config user.name t && git config user.email t@example.com
printf 'a = 1\\n' > a.py && git add -A && git commit -qm first
git checkout -q -b feature && printf 'a = 2\\n' > a.py && git commit -qam "the session's"
git checkout -q main && for i in 0 1 2 3 4; do printf 'm = %s\\n' $i > m$i.py; done
git add -A && git commit -qm 'main, ahead' && git update-ref refs/remotes/origin/main main
git checkout -q -b synthetic-traffic feature && for i in 0 1 2; do printf 's = %s\\n' $i > s$i.py; done
git add -A && git commit -qm "an earlier step's branch" && git checkout -q feature
printf 'the session, uncommitted\\n' > notes.txt
"""

# The candidate's test, run as the suite and then by fail-on-base; it notes the a.py it ran against.
TEST = b"cat a.py >> /logs/verifier/seen-a.txt; grep -q cand a.py\n"


def files_of(patch: bytes) -> list[str]:
    lines = patch.decode().splitlines()
    return sorted(line.split(" b/", 1)[1] for line in lines if line.startswith("diff --git "))


def test_the_phase_captures_the_candidates_own_change_and_reverts_it_to_its_own_base():
    sb = sut.provider().start(sut.IMAGE, limits=Limits(cpu=1, memory_mb=1024, timeout_s=600))
    try:
        sb.put("/tmp/setup.sh", SETUP.encode())
        assert sb.exec("bash /tmp/setup.sh", timeout=60).code == 0
        stood = verifier.record(sb, HOME)

        # nothing done: nothing captured, however far `main` and the earlier branch are from the session's
        found = verifier.run(sb, HOME, [], stood=stood)
        assert found["exit"] == 0, found["log"]
        assert (found["files"]["agent.patch"], found["files"]["work_dir"]) == (b"", f"{HOME}\n".encode())
        evidence = score.Evidence({"type": "implement", "gt_git": True}, "Done.", "", "")
        assert not score.check_patch_nonempty(evidence, {}).passed

        # a worktree from origin/main, as EnterWorktree makes it: its edits alone
        cand = f"{HOME}/.claude/worktrees/cand"
        work = (
            f"set -e\ngit -C {HOME} worktree add -q {cand} -b worktree-cand origin/main\ncd {cand}\n"
            "printf \"a = 'cand'\\n\" > a.py\nmkdir tests\nprintf 'x\\n' > tests/test_a.py\n"
        )
        sb.put("/tmp/work.sh", work.encode())
        assert sb.exec("bash /tmp/work.sh", timeout=60).code == 0
        sb.put("/tr/t.sh", TEST)
        found = verifier.run(sb, HOME, [{"workdir": "", "command": "sh /tr/t.sh"}], stood=stood)
        files = found["files"]
        assert found["exit"] == 0, found["log"]
        assert files_of(files["agent.patch"]) == ["a.py", "tests/test_a.py"], files["agent.patch"].decode()
        assert files["work_dir"] == f"{cand}\n".encode()
        assert (files["tests/0/exit"], files["tests/0/onbase.exit"]) == (b"0\n", b"1\n")
        assert files["seen-a.txt"] == b"a = 'cand'\na = 1\n", "origin/main's a.py on base, not the session's a = 2"
        assert sb.exec(f"cat {cand}/a.py", timeout=30).stdout == "a = 'cand'\n", "the candidate's source put back"
    finally:
        sb.close()
