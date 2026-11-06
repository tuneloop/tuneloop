"""What a task needs before its first cell, made once and kept for every cell
of it (docs/task-replay.md §5, §9): its test command and the test baseline at
`start`.

The test command is the test half of enterprise's `toolchain.detect`, which
our `toolchain.py` didn't port (it installs; it never tests): the first marker
that matches decides, read from the task's own checkout inside its sandbox,
since the worker has no copy of it. A runner that writes JUnit writes it where
the verifier phase reads it.

The baseline is enterprise's `cell._baseline`: the suite run twice at `start`,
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

JUNIT = "/logs/verifier/junit.xml"
BASELINE = "/logs/baseline"
COPY = "/tmp/tr-start-copy"
BASELINE_TIMEOUT_S = 3600
_SPLIT = "---TR-PACKAGE-JSON---"


def _node(package: dict) -> str | None:
    raw = (package.get("scripts") or {}).get("test") or ""
    if "vitest" in raw:
        return f"npx vitest run --reporter=junit --outputFile={JUNIT}"
    if "mocha" in raw:
        return f"npx mocha --reporter xunit --reporter-option output={JUNIT}"
    return "npm test --silent" if raw else None  # jest's JUnit needs a package the lockfile lacks


def test_command(markers: set[str], package: dict) -> str | None:
    """The checkout's test command, from the files at its root (`markers`) and its package.json."""
    if markers & {"pnpm-lock.yaml", "yarn.lock", "bun.lockb", "package-lock.json", "package.json"}:
        return _node(package)
    runner = "poetry run " if "poetry.lock" in markers else "uv run --frozen " if "uv.lock" in markers else ""
    if runner or markers & {"requirements.txt", "pyproject.toml"}:
        return f"{runner}python -m pytest -q --junitxml={JUNIT}"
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
    got = sb.exec(f"cd {shlex.quote(home)} && ls -1A && echo {_SPLIT} && cat package.json 2>/dev/null", timeout=60)
    if got.code != 0:
        return None
    names, _, package = got.stdout.partition(_SPLIT)
    try:
        pkg = json.loads(package) if package.strip() else {}
    except ValueError:
        pkg = {}
    return test_command({n.strip() for n in names.splitlines() if n.strip()}, pkg if isinstance(pkg, dict) else {})


def baseline(sb: Sandbox, home: str, test_cmd: str | None, user_home: str | None = None) -> dict | None:
    """The suite at `start`, as the candidate finds it: the pass-to-pass gate's baseline. Run in `user_home`, the
    developer's, as the verifier phase runs it (`verifier.run`)."""
    if not test_cmd:
        return None
    runs = "".join(
        f"( {test_cmd.replace(JUNIT, f'{BASELINE}/junit-{i}.xml')} ) > {BASELINE}/tests-{i}.log 2>&1; "
        f"echo $? > {BASELINE}/exit-{i}; "
        for i in range(2)
    )
    sb.exec(
        f"rm -rf {COPY} {BASELINE} && mkdir -p {BASELINE} && cp -a {shlex.quote(home)} {COPY} && "
        f"cd {COPY} && {runs}rm -rf {COPY}",
        timeout=BASELINE_TIMEOUT_S,
        env={"HOME": user_home} if user_home else None,
    )
    with tempfile.TemporaryDirectory(prefix="tr-baseline-") as tmp:
        tar = sb.get_tar(BASELINE)
        if tar:
            with tarfile.open(fileobj=io.BytesIO(tar)) as t:
                t.extractall(tmp, filter="data")
        return tests_check.baseline_doc(
            Path(tmp), repeats=2, note="replay sandbox at the task's start (a copy of the task checkout)"
        )
