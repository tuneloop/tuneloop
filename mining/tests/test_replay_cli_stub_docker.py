"""The outside programs' stand-ins on a real Docker daemon (`-m docker`), in the sandbox image with no network
(AL-236): a session that ran `kubectl get pods` leaves `kubectl` where `which` finds it, and a script's own call to
it gets the recorded output from the cell's environment agent through the relay, as the hook's would. A program
the session never ran gets none, and one the image has stays the image's."""

import json
from pathlib import Path

import pytest

import sandbox_under_test as sut
from tuneloop_mining.replay import cli_stub, env_agent, harness, hook, relay
from tuneloop_mining.sandbox.base import Limits

pytestmark = pytest.mark.docker

PODS = "NAME    READY   STATUS\napi-1   1/1     Running\n"


@pytest.fixture
def sandbox():
    sb = sut.provider().start(sut.IMAGE, network=False, limits=Limits(cpu=1, memory_mb=1024, timeout_s=600))
    yield sb
    sb.close()


def test_a_script_s_kubectl_gets_the_recorded_answer_in_a_sandbox_with_no_network(sandbox):
    env = env_agent.Environment(
        {
            "calls": [{"turn": 1, "kind": "infra", "tool": "kubectl", "shell": True, "input": "kubectl get pods",
                       "output": PODS, "error": False, "write": False}],
            "cache": {},
            "home": "/root",
            "checkouts": [],
        }
    )  # fmt: skip
    sandbox.put("/tr/hook.py", Path(hook.__file__).read_bytes(), mode=0o755)
    for path, data in cli_stub.files(["kubectl"], harness.TR).items():
        sandbox.put(path, data, mode=0o755)
    sandbox.put("/work/watch.sh", b"#!/bin/sh\nfor i in 1 2; do kubectl get pods; done\n", mode=0o755)
    link = relay.open_in(
        sandbox, "http://127.0.0.1:9", "tl_sk_mining", tag=lambda: "cell_1/agent-1", environment=env.dispatch
    )
    try:
        # the start of an agent run, as every adapter's command makes it
        shell = lambda script: sandbox.exec(  # noqa: E731
            f"cd /work && {harness._timed(60, 'cell_1')}sh -c {json.dumps(script)}",
            timeout=120,
            env={"TR_ENV_URL": relay.ENV_URL},
        )
        found = shell("command -v kubectl; command -v aws || echo no aws; command -v git; command -v python3")
        assert found.stdout.split("\n")[:4] == ["/tr/bin/kubectl", "no aws", "/usr/bin/git", "/usr/bin/python3"], (
            found.stdout,
            found.stderr,
        )
        got = shell("./watch.sh")
    finally:
        link.close()
    assert (got.code, got.stdout) == (0, PODS * 2), got.stderr
    assert [(e["command"], e["decision"]) for e in env.log] == [("kubectl get pods", "respond")] * 2
