"""What a task needs before its first cell (docs/task-replay.md §5, §9): its
test command, read from its own checkout in the sandbox, and the test
baseline at `start`; and the verifier phase every cell ends on. The baseline's
rule is enterprise's (`tests_check.baseline_doc`), ported with its test."""

import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path

from tuneloop_mining.replay import prep, tests_check, verifier
from tuneloop_mining.sandbox.base import Exec, Recorded


def _junit(path: Path, cases: dict[str, bool]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    body = "".join(
        f'<testcase classname="t.py" name="{n}">{"" if ok else "<failure/>"}</testcase>' for n, ok in cases.items()
    )
    path.write_text(f'<testsuites><testsuite name="s" tests="{len(cases)}">{body}</testsuite></testsuites>')


class Baseline(unittest.TestCase):
    def test_only_tests_passing_on_every_run_are_gated(self):  # enterprise's, its p2p half left for grading
        with tempfile.TemporaryDirectory() as d:
            cell = Path(d)
            _junit(cell / "baseline" / "junit-0.xml", {"a": True, "b": True, "flaky": True, "broken": False})
            _junit(cell / "baseline" / "junit-1.xml", {"a": True, "b": True, "flaky": False, "broken": False})
            for i in range(2):
                (cell / "baseline" / f"exit-{i}").write_text("1\n")
            doc = tests_check.baseline_doc(cell / "baseline", 2, "test")
            self.assertEqual(
                (doc["outcome"]["passing"], doc["flaky_excluded"], doc["usable"]),
                (["t.py::a", "t.py::b"], ["t.py::flaky"], True),
            )


class TestCommand(unittest.TestCase):
    """The test half of enterprise's `toolchain.detect`: the first marker that matches decides, and a runner that
    writes JUnit writes it where the verifier phase reads it."""

    def test_the_first_marker_decides_and_junit_goes_where_the_verifier_reads_it(self):
        vitest = {"scripts": {"test": "vitest run"}}
        self.assertEqual(
            prep.test_command({"pnpm-lock.yaml", "package.json", "Makefile"}, vitest),
            "npx vitest run --reporter=junit --outputFile=/logs/verifier/junit.xml",
        )
        self.assertEqual(
            prep.test_command({"package-lock.json", "package.json"}, {"scripts": {"test": "jest"}}), "npm test --silent"
        )
        self.assertIsNone(prep.test_command({"package.json"}, {"scripts": {}}), "no test script: no test check")
        self.assertEqual(
            prep.test_command({"uv.lock", "pyproject.toml"}, {}),
            "uv run --frozen python -m pytest -q --junitxml=/logs/verifier/junit.xml",
        )
        self.assertEqual(prep.test_command({"Cargo.toml"}, {}), "cargo test")
        self.assertEqual(prep.test_command({"go.mod"}, {}), "go test ./...")
        self.assertIsNone(prep.test_command({"README.md"}, {}))


def tar_of(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as t:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            t.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def junit_bytes(cases: dict[str, bool]) -> bytes:
    body = "".join(
        f'<testcase classname="t.py" name="{n}">{"" if ok else "<failure/>"}</testcase>' for n, ok in cases.items()
    )
    return f'<testsuites><testsuite name="s">{body}</testsuite></testsuites>'.encode()


class Prepare(unittest.TestCase):
    def test_the_command_is_read_from_the_tasks_own_checkout_in_the_sandbox(self):
        sb = Recorded(answers=[("ls -1A", Exec(0, "uv.lock\npyproject.toml\nsrc\n", ""))])
        self.assertEqual(
            prep.read_test_command(sb, "/Users/dev/app"),
            "uv run --frozen python -m pytest -q --junitxml=/logs/verifier/junit.xml",
        )
        self.assertIn("cd /Users/dev/app", sb.commands[0])

    def test_the_baseline_runs_twice_in_a_copy_and_keeps_what_passed_both_times(self):
        sb = Recorded()
        sb.files["/logs/baseline/<tar>"] = tar_of(
            {
                "./junit-0.xml": junit_bytes({"a": True, "flaky": True}),
                "./exit-0": b"0\n",
                "./junit-1.xml": junit_bytes({"a": True, "flaky": False}),
                "./exit-1": b"1\n",
            }
        )
        doc = prep.baseline(sb, "/Users/dev/app", "python -m pytest -q --junitxml=/logs/verifier/junit.xml")
        self.assertEqual((doc["outcome"]["passing"], doc["flaky_excluded"]), (["t.py::a"], ["t.py::flaky"]))
        run = sb.commands[0]
        self.assertIn("cp -a /Users/dev/app /tmp/tr-start-copy", run, "nothing the tests write reaches the tree")
        self.assertIn("/logs/baseline/junit-0.xml", run)
        self.assertIn("/logs/baseline/junit-1.xml", run)
        self.assertNotIn("/logs/verifier/junit.xml", run)
        self.assertIsNone(prep.baseline(Recorded(), "/x", None), "no test command: no baseline")

    def test_the_baseline_runs_in_the_developers_home(self):
        """Where the session snapshot's install left a tool's cache (corepack's pnpm, uv's): root's home lacks it."""
        sb = Recorded()
        prep.baseline(sb, "/Users/dev/app", "npm test --silent", user_home="/Users/dev")
        self.assertEqual(sb.envs, [{"HOME": "/Users/dev"}])


STOOD = {"worktrees": {"/Users/dev/app": "4b825dc6"}, "branches": {"refs/heads/main": "a1b2c3"}}
CHANGES = (Path(verifier.__file__).parent / "changes.py").read_bytes()


class Verifier(unittest.TestCase):
    def test_the_phase_runs_enterprises_script_on_the_tasks_checkout_from_where_it_stood(self):
        sb = Recorded(answers=[("bash /tr/verify.sh", Exec(0, "ran: …", ""))])
        sb.files["/logs/verifier/<tar>"] = tar_of(
            {"./agent.patch": b"diff --git a/x b/x\n+1\n", "./agent.diffstat": b" 1 file(s) changed, 1 insertion(+)\n"}
        )
        out = verifier.run(sb, "/Users/dev/app", "npm test --silent", stood=STOOD)
        self.assertEqual(sb.files["/tr/verify.sh"], verifier.VERIFIER_SH.encode())
        self.assertEqual(sb.files["/tr/changes.py"], CHANGES)
        self.assertEqual(json.loads(sb.files["/tr/stood.json"]), STOOD, "the record the cell took before its runs")
        self.assertIn("python3 /tr/changes.py pick", verifier.VERIFIER_SH)
        self.assertIn("bash /tr/verify.sh", sb.commands[0])
        self.assertEqual(sb.envs[0], {"TR_HOME": "/Users/dev/app", "TR_TEST_CMD": "npm test --silent"})
        self.assertEqual(out["files"]["agent.patch"], b"diff --git a/x b/x\n+1\n")
        self.assertEqual(out["diffstat"], "1 file(s) changed, 1 insertion(+)")
        self.assertTrue(out["tests"])

    def test_the_phase_runs_the_tests_in_the_developers_home(self):
        sb = Recorded()
        verifier.run(sb, "/Users/dev/app", "npm test --silent", user_home="/Users/dev", stood=STOOD)
        self.assertEqual(sb.envs[0]["HOME"], "/Users/dev")

    def test_the_record_is_what_stood_in_the_checkouts_repo_read_in_the_developers_home(self):
        """The developer's git config (a global excludes file) decides what a tree holds, before and after alike."""
        sb = Recorded(answers=[("changes.py record", Exec(0, json.dumps(STOOD), ""))])
        self.assertEqual(verifier.record(sb, "/Users/dev/my app", user_home="/Users/dev"), STOOD)
        self.assertEqual(sb.files["/tr/changes.py"], CHANGES)
        self.assertEqual(sb.commands, ["python3 /tr/changes.py record '/Users/dev/my app'"])
        self.assertEqual(sb.envs, [{"HOME": "/Users/dev"}])

    def test_a_record_that_fails_says_why(self):
        sb = Recorded(answers=[("changes.py record", Exec(127, "", "python3: not found"))])
        with self.assertRaisesRegex(verifier.RecordError, "python3: not found"):
            verifier.record(sb, "/Users/dev/app")
