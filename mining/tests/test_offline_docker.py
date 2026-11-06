"""A session's own tools in a sandbox with no network, on the sandbox image itself (`-m docker`). A session snapshot's
install runs with network, in the developer's home, and leaves there what the tools cached: the pnpm a repo pins, in
corepack's cache under `~`. Offline, that pnpm still runs, in the developer's home and not in root's; a command that
would download fails at once, where npm and pnpm used to retry for over a minute and run to the step's timeout.

Slow: the image runs under emulation on an arm64 host, and corepack downloads pnpm once. It runs with `--slow`,
nightly in CI (`.github/workflows/nightly.yml`)."""

import json

import pytest

import sandbox_under_test as sut
from tuneloop_mining import snapshot, verify_agent
from tuneloop_mining.sandbox.base import Limits

pytestmark = [pytest.mark.docker, pytest.mark.slow]

HOME = "/home/dev"
APP = f"{HOME}/app"


@pytest.fixture(scope="module")
def cached():
    """(provider, image): a sandbox as a session snapshot leaves one, its repo pinning pnpm, and the install having
    fetched it into the developer's home."""
    provider = sut.provider()
    box = provider.start(sut.IMAGE, network=True, limits=Limits(), labels={"tuneloop.dev/kind": "test"})
    try:
        box.exec(f"mkdir -p {APP}", timeout=60)
        box.put(f"{APP}/package.json", json.dumps({"name": "app", "packageManager": "pnpm@9.15.4"}).encode())
        got = box.exec(f"cd {APP} && pnpm --version", timeout=600, env={"HOME": HOME})
        assert got.code == 0 and "9.15.4" in got.stdout, got
        ref = box.snapshot()
    finally:
        box.close()
    yield provider, ref
    sut.remove([ref])


def test_the_verifier_finds_the_pnpm_the_install_cached(cached):
    provider, ref = cached
    box = provider.start(ref, network=False, labels={"tuneloop.dev/kind": "test"})
    try:
        box.exec(f"mkdir -p {verify_agent.HOME}", timeout=60)
        mine = verify_agent._run(box, f"cd {APP} && pnpm --version", home=HOME)
        assert "9.15.4" in mine and "[exit code 0]" in mine, mine
        roots = verify_agent._run(box, f"cd {APP} && pnpm --version")
        assert "[exit code 0]" not in roots, f"root's home has no pnpm cached; corepack goes for the network: {roots}"
    finally:
        box.close()


NETWORK = [
    f"cd {APP} && pnpm dlx cowsay@1.6.0 hi",
    f"cd {APP} && npx -y cowsay@1.6.0 hi",
    "uvx ruff@0.6.0 --version",
    "pip install requests==2.31.0",
    "cd /tmp && corepack yarn@1.22.22 --version",
]


def test_offline_a_download_fails_at_once_and_the_cached_pnpm_runs(cached):
    provider, ref = cached
    steps = [
        {"n": n, "turn": 0, "agent": "main", "tool": "Bash", "time": None, "kind": "shell", "command": command}
        | {"error": False, "timeout": 60, "result": ""}
        for n, command in enumerate([f"cd {APP} && pnpm --version", *NETWORK])
    ]
    the_plan = {
        "checkouts": [],
        "before": steps,
        "task": [],
        "cwd": APP,
        "home": APP,
        "task_checkout": APP,
        "base": None,
        "started": None,
        "faketime": False,
        "redact": None,
    }
    box = provider.start(ref, network=False, labels={"tuneloop.dev/kind": "test"})
    try:
        snapshot._setup(box)
        ran, out = snapshot._phase(box, the_plan, "before", APP, {"HOME": HOME}, timeout=900)
        assert ran.code == 0, ran
    finally:
        box.close()
    recs = [json.loads(line) for line in out["log-before.jsonl"].decode().splitlines()][1:]
    assert recs[0]["status"] == "ok", recs[0]
    for rec, command in zip(recs[1:], NETWORK):
        assert rec["status"] == "diverged" and rec["why"].startswith("exit "), (command, rec)
        assert rec["secs"] < 8, f"{command} waited {rec['secs']}s on a network the sandbox lacks"
