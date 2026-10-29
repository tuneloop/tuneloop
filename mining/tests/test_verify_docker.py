"""The verifier's loop and the citation checks against a real sandbox
(`-m docker`): the cards go in, the model's commands run there with no
network, and what they print comes back."""

import pytest

from test_sandbox_fakes import docker_answers
from test_verify_agent import SNAP, TURNS, VERDICT, Talking, reply, task
from tuneloop_mining import verify, verify_agent
from tuneloop_mining.sandbox.base import Limits
from tuneloop_mining.sandbox.docker import DockerProvider

ROOT = "/Users/b/router"


@pytest.mark.docker
def test_the_verifier_reads_the_tasks_own_sandbox_and_nothing_beyond_it():
    if not docker_answers():
        pytest.skip("`docker version` did not answer within 5 seconds")
    box = DockerProvider().start("debian:bookworm-slim", limits=Limits(cpu=1, memory_mb=512, timeout_s=300))
    try:
        box.put(f"{ROOT}/src/api.ts", b"export function readKey() {}\n")
        verify_agent.prepare(box, task(), SNAP, TURNS, None, "claude-code", [], [])
        model = Talking(reply(("bash", "head -3 TASK.md")), reply(("bash", f"cat {ROOT}/src/api.ts"),
                                                                    ("bash", "getent hosts example.com")),
                        reply(("verdict", VERDICT)))
        got = verify_agent.judge(model, box, max_turns=5)
        assert got.result == VERDICT and got.tool_calls == 3
        first, second = model.sent[1]["messages"][-1]["content"], model.sent[2]["messages"][-1]["content"]
        assert "# Task" in first[0]["content"] and "[exit code 0]" in first[0]["content"]
        assert "readKey" in second[0]["content"]
        assert "[exit code 0]" not in second[1]["content"], "no network: the name does not resolve"
        files = verify.SandboxFiles(box)
        assert files.text(f"{ROOT}/src/api.ts") == "export function readKey() {}\n"
        assert files.text(f"{ROOT}/src/gone.ts") is None and files.text(f"{ROOT}/src") is None
    finally:
        box.close()
