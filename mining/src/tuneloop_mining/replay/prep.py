"""What a task needs before its first cell, made once and kept for every cell
of it (docs/internal/task-replay.md §5, §9): its test commands and the test baseline at
`start`.

The test commands are the ones the mining verifier picked and ran, frozen into
the task (`sandbox.tests`): one per project the reference changes, each with
the folder it runs in, relative to the checkout's root. A task frozen before
the verifier picked them gets one guessed from the files at its checkout's
root: the test half of enterprise's `toolchain.detect`, which our
`toolchain.py` didn't port (it installs; it never tests), read from the task's
own checkout inside its sandbox, since the worker has no copy of it. A runner
that writes JUnit writes it to `$TR_JUNIT`, which each run sets to its own path.

The baseline is enterprise's `cell._baseline`: each suite run twice at `start`,
in a copy of the checkout so nothing the tests write reaches the tree the
candidate starts from, keeping only the tests that passed both times.
"""

from __future__ import annotations

import io
import json
import shlex
import tarfile
import tempfile
from pathlib import Path

from ..sandbox import Sandbox
from . import tests_check

BASELINE = "/logs/baseline"
COPY = "/tmp/tr-start-copy"
COPY_S = 600  # copying the checkout, on top of its runs
_SPLIT = "---TR-PACKAGE-JSON---"
_JUNIT = '"$TR_JUNIT"'


def _node(package: dict) -> str | None:
    raw = (package.get("scripts") or {}).get("test") or ""
    if "vitest" in raw:
        return f"npx vitest run --reporter=junit --outputFile={_JUNIT}"
    if "mocha" in raw:
        return f"npx mocha --reporter xunit --reporter-option output={_JUNIT}"
    return "npm test --silent" if raw else None  # jest's JUnit needs a package the lockfile lacks


def test_command(markers: set[str], package: dict) -> str | None:
    """The checkout's test command, from the files at its root (`markers`) and its package.json."""
    if markers & {"pnpm-lock.yaml", "yarn.lock", "bun.lockb", "package-lock.json", "package.json"}:
        return _node(package)
    runner = "poetry run " if "poetry.lock" in markers else "uv run --frozen " if "uv.lock" in markers else ""
    if runner or markers & {"requirements.txt", "pyproject.toml"}:
        return f"{runner}python -m pytest -q --junitxml={_JUNIT}"
    if "Cargo.toml" in markers:
        return "cargo test"
    if "go.mod" in markers:
        return "go test ./..."
    if "Gemfile.lock" in markers:
        return "bundle exec rspec"
    if "Makefile" in markers:
        return "make test"
    return None


def read_test_command(sb: Sandbox, home: str) -> str | None:
    got = sb.exec(
        f"cd {shlex.quote(home)} && ls -1A && echo {_SPLIT} && {{ cat package.json 2>/dev/null || true; }}", timeout=60
    )
    if got.code != 0:
        return None
    names, _, package = got.stdout.partition(_SPLIT)
    try:
        pkg = json.loads(package) if package.strip() else {}
    except ValueError:
        pkg = {}
    return test_command({n.strip() for n in names.splitlines() if n.strip()}, pkg if isinstance(pkg, dict) else {})


def tests_of(sb: Sandbox, sandbox: dict, home: str) -> list[dict]:
    """The task's test commands, [{workdir, command, why}]: the verifier's, when the task was frozen with them (an
    empty list is none that run here, never a cue to guess), else one from the checkout's root markers."""
    if "tests" in sandbox:
        return list(sandbox["tests"] or [])
    command = read_test_command(sb, home)
    why = "guessed from the files at the checkout's root: the task was frozen before the verifier picked its tests"
    return [{"workdir": "", "command": command, "why": why}] if command else []


def run_line(workdir_path: str, command: str, junit: str, log: str, code: str, seconds: int) -> str:
    """One run of one test command, as a shell line: in its folder, writing JUnit to `junit` when its runner can,
    stopped at `seconds`, its output in `log` and its exit in `code` (124 when it was stopped)."""
    return (
        f"( cd {shlex.quote(workdir_path)} && TR_JUNIT={junit} timeout -k 10 {seconds} bash -c {shlex.quote(command)} )"
        f" > {log} 2>&1; echo $? > {code}; "
    )


def baseline(sb: Sandbox, home: str, tests: list[dict], user_home: str | None = None) -> dict | None:
    """The suites at `start`, as the candidate finds them: the pass-to-pass gate's baseline, one per test command
    ({"tests": [...]}, in order). Run in `user_home`, the developer's, as the verifier phase runs them
    (`verifier.run`)."""
    if not tests:
        return None
    runs = "".join(
        f"mkdir -p {BASELINE}/{n} && "
        + "".join(
            run_line(
                f"{COPY}/{t.get('workdir') or ''}".rstrip("/"),
                t["command"],
                f"{BASELINE}/{n}/junit-{i}.xml",
                f"{BASELINE}/{n}/tests-{i}.log",
                f"{BASELINE}/{n}/exit-{i}",
                tests_check.TEST_S,
            )
            for i in range(2)
        )
        for n, t in enumerate(tests)
    )
    sb.exec(
        f"rm -rf {COPY} {BASELINE} && mkdir -p {BASELINE} && cp -a {shlex.quote(home)} {COPY} && {runs}rm -rf {COPY}",
        timeout=COPY_S + len(tests) * 2 * (tests_check.TEST_S + 15),
        env={"HOME": user_home} if user_home else None,
    )
    with tempfile.TemporaryDirectory(prefix="tr-baseline-") as tmp:
        tar = sb.get_tar(BASELINE)
        if tar:
            with tarfile.open(fileobj=io.BytesIO(tar)) as t:
                t.extractall(tmp, filter="data")
        note = "replay sandbox at the task's start (a copy of the task checkout)"
        return {
            "tests": [
                {
                    "workdir": t.get("workdir") or "",
                    "command": t["command"],
                    **tests_check.baseline_doc(Path(tmp) / str(n), repeats=2, note=note),
                }
                for n, t in enumerate(tests)
            ]
        }
