"""What a harness's run leaves behind when it is stopped at its time limit, on a real Docker daemon (`-m docker`):
a harness whose shell tool starts each command in a session of its own (opencode's does) leaves them running past
`timeout`, which signals only its own process group. Each adapter's command kills them too
(docs/task-replay.md §5.2)."""

import pytest

from test_sandbox_fakes import docker_answers
from tuneloop_mining.replay import harness
from tuneloop_mining.sandbox.base import Limits
from tuneloop_mining.sandbox.docker import DockerProvider

IMAGE = "ghcr.io/tuneloop/sandbox:1"

pytestmark = pytest.mark.docker


@pytest.fixture
def sandbox():
    if not docker_answers():
        pytest.skip("`docker version` did not answer within 5 seconds")
    sb = DockerProvider().start(IMAGE, limits=Limits(cpu=1, memory_mb=1024, timeout_s=600))
    yield sb
    sb.close()


def _running(sb, command: str) -> bool:
    """Whether a process runs `command`; `[x]y` so that pgrep's own shell, whose command line holds the pattern,
    is no match."""
    return sb.exec(f"pgrep -f '[{command[0]}]{command[1:]}'", timeout=30).code == 0


def test_a_run_stopped_at_its_limit_leaves_nothing_it_started_running(sandbox):
    sandbox.exec("nohup sleep 401 >/dev/null 2>&1 &", timeout=30)  # not the run's: left alone
    # a stand-in harness: its "shell tool" starts a command in a session of its own, then it outlives its limit
    run = harness._reaped(
        f"cd /tmp && {harness._timed(2, 'cell_x')}bash -c 'setsid sleep 402 >/dev/null 2>&1 & sleep 403'", "cell_x"
    )
    got = sandbox.exec(run, timeout=60)
    assert got.code == 124, (got.code, got.stderr)
    assert not _running(sandbox, "sleep 402"), "the command the run started is gone"
    assert not _running(sandbox, "sleep 403")
    assert _running(sandbox, "sleep 401"), "what the run did not start is not touched"


def test_a_run_that_ends_in_time_is_left_as_it_ended(sandbox):
    run = harness._reaped(
        f"cd /tmp && {harness._timed(30, 'cell_y')}bash -c 'setsid sleep 404 >/dev/null 2>&1 &'", "cell_y"
    )
    got = sandbox.exec(run, timeout=60)
    assert got.code == 0, (got.code, got.stderr)
    assert _running(sandbox, "sleep 404"), "a run that ended by itself is not cleaned up after"
