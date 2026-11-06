"""A task's test commands in a real sandbox (`-m docker`): the fallback read of
a checkout with no package.json at its root, and two projects' suites through
prep's baseline, the verifier phase's real script and the gates: a regression
in one project fails pass-to-pass and says which, and a new test in the other
is re-run against the base source. The suites are a small Python runner that
writes JUnit to the path the command passes it, so nothing needs a network."""

from __future__ import annotations

import json
import tempfile
from pathlib import Path

import pytest

import sandbox_under_test as sut
from tuneloop_mining.replay import prep, tests_check, verifier
from tuneloop_mining.sandbox.base import Limits

pytestmark = pytest.mark.docker

HOME = "/work/app"
# runs each test file (the ones given, else every tests/test_*.py here) and writes a JUnit report to --junit
RUNNER = """
import glob, os, subprocess, sys
args = sys.argv[1:]
junit = args.pop(args.index("--junit") + 1) if "--junit" in args else None
args = [a for a in args if a != "--junit"]
cases, bad = [], 0
for f in args or sorted(glob.glob("tests/test_*.py")):
    ok = subprocess.run([sys.executable, f], env={**os.environ, "PYTHONPATH": "."}).returncode == 0
    bad += not ok
    cases.append(f'<testcase classname="{f}" name="t">{"" if ok else "<failure/>"}</testcase>')
if junit:
    open(junit, "w").write("<testsuites><testsuite name='s'>" + "".join(cases) + "</testsuite></testsuites>")
sys.exit(1 if bad else 0)
"""
COMMAND = 'python ../run.py --junit "$TR_JUNIT"'
TESTS = [{"workdir": "a", "command": COMMAND, "why": "t"}, {"workdir": "b", "command": COMMAND, "why": "t"}]


@pytest.fixture(scope="module")
def box():
    sb = sut.provider().start(sut.IMAGE, limits=Limits(cpu=1, memory_mb=1024, timeout_s=900))
    try:
        yield sb
    finally:
        sb.close()


def _must(sb, command: str) -> str:
    got = sb.exec(command, timeout=120)
    assert got.code == 0, got.stdout + got.stderr
    return got.stdout


def test_a_checkout_with_no_root_package_json_still_gets_a_fallback_command(box):
    box.put("/work/rust/Cargo.toml", b'[package]\nname = "x"\n')
    assert prep.read_test_command(box, "/work/rust") == "cargo test"


def test_two_projects_each_run_their_own_suite_and_are_gated_on_their_own_baseline(box):
    files = {
        "run.py": RUNNER,
        "a/lib.py": "def f():\n    return 1\n",
        "a/tests/test_f.py": "from lib import f\nassert f() == 1\n",
        "b/util.py": "def g():\n    return 2\n",
        "b/tests/test_g.py": "from util import g\nassert g() == 2\n",
    }
    for rel, text in files.items():
        box.put(f"{HOME}/{rel}", text.encode())
    _must(
        box,
        f"cd {HOME} && git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm start "
        "&& git tag start",
    )
    doc = prep.baseline(box, HOME, TESTS)
    assert [(t["workdir"], t["usable"], t["outcome"]["passing"]) for t in doc["tests"]] == [
        ("a", True, ["tests/test_f.py::t"]),
        ("b", True, ["tests/test_g.py::t"]),
    ]
    assert _must(box, f"cd {HOME} && git status --porcelain") == "", "the baseline ran in a copy"
    stood = verifier.record(box, HOME)  # as the cell does, once prep is done

    # the candidate: a new function in a with a test of it, and a change in b that breaks b's test
    box.put(f"{HOME}/a/lib.py", b"def f():\n    return 1\n\n\ndef h():\n    return 3\n")
    box.put(f"{HOME}/a/tests/test_h.py", b"from lib import h\nassert h() == 3\n")
    box.put(f"{HOME}/b/util.py", b"def g():\n    return 5\n")
    found = verifier.run(box, HOME, TESTS, stood=stood)
    with tempfile.TemporaryDirectory() as d:
        trial = Path(d)
        (trial / "baseline.json").write_text(json.dumps(doc))
        for name, data in found["files"].items():
            (trial / "verifier" / name).parent.mkdir(parents=True, exist_ok=True)
            (trial / "verifier" / name).write_bytes(data)
        assert (trial / "verifier" / "tests" / "0" / "new_tests.txt").read_text() == "tests/test_h.py\n"
        assert not (trial / "verifier" / "tests" / "1" / "new_tests.txt").exists()
        p2p = tests_check.evaluate_p2p(trial)
        assert (p2p["passed"], p2p["applicable"]) == (False, True), p2p
        assert "b: 1 test(s) that passed at base now FAIL" in p2p["detail"]
        assert "a: no regressions" in p2p["detail"]
        base = tests_check.evaluate_fail_on_base(trial)
        assert (base["outcome"], base["score"]) == ("real", 1.0), base
    assert "return 3" in _must(box, f"cat {HOME}/a/lib.py"), "the candidate's source is put back for the grader"


def test_the_verifier_drops_a_command_that_needs_a_service_or_runs_too_long_and_keeps_one_that_ran(box):
    from tuneloop_mining import verify_agent

    root = "/work/named"
    box.put(f"{root}/web/README", b"x\n")
    case = "<testsuites><testsuite><testcase classname='t' name='a'/></testsuite></testsuites>"
    named = [
        {"workdir": "web", "command": f'printf "{case}" > "$TR_JUNIT"', "why": "a suite that writes JUnit"},
        {
            "workdir": "",
            "command": "python3 -c \"import socket; socket.create_connection(('127.0.0.1', 5432), timeout=2)\"",
            "why": "a suite that needs Postgres",
        },
        {"workdir": "", "command": "sleep 30", "why": "a suite too slow for the limit"},
    ]
    kept, dropped = verify_agent.run_tests(box, named, root, test_s=3)
    assert [(t["workdir"], t["run"]["source"], t["run"]["passed"]) for t in kept] == [("web", "junit", 1)]
    assert [t["reason"] for t in dropped] == [
        "it exited 1 at the task's start, with no per-test report",
        "it took longer than 3 seconds",
    ]
    assert "Connection refused" in dropped[0]["log"], "what it printed says why"
    assert _must(box, f"ls -A {root}").split() == ["web"], "the runs happened in a copy"
