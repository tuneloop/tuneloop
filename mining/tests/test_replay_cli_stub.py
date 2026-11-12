"""The outside programs' stand-ins (AL-236): each program the session's outside calls ran (kubectl, psql, aws, …) is
first on the candidate's PATH as `/tr/bin/<name>`, so `which` finds it, and a call to it, a script's child call
too, which the hook never sees, gets what the environment agent answers. Run here as the sandbox runs them: real
processes, against a stub environment agent."""

from __future__ import annotations

import json
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from tuneloop_mining.replay import cli_stub, hook


class Environment:
    """A stub of the environment agent's /decide: `answer(body)` says what each request gets."""

    def __init__(self, answer):
        self.asked: list[dict] = []
        test = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
                test.asked.append({"path": self.path, **body})
                out = json.dumps(answer(body)).encode()
                self.send_response(200)
                self.send_header("content-length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def log_message(self, *a):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def close(self):
        self.server.shutdown()


# A program no machine has (a CI runner has a real kubectl in /usr/bin), for what a stand-in does with none behind it.
NOWHERE = "tl-nowhere-cli"


@pytest.fixture
def tr(tmp_path):
    """A TR with the hook and a stand-in for each of `kubectl`, `curl` and NOWHERE, as the cell puts them in."""
    root = tmp_path / "tr"
    (root / "bin").mkdir(parents=True)
    shutil.copy(hook.__file__, root / "hook.py")
    for path, data in cli_stub.files(["kubectl", "curl", NOWHERE], str(root)).items():
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_bytes(data)
        Path(path).chmod(0o755)
    return root


def _sh(tr: Path, script: str, env_url: str, *, path: str = "", cwd: Path | None = None):
    """`script` in a shell whose PATH starts with the stand-ins, as a harness's shell tool's does: a script the
    candidate started, whose own calls the hook never sees."""
    env = {
        "PATH": f"{tr}/bin:{path + ':' if path else ''}/usr/bin:/bin",
        "HOME": str(tr.parent),
        "TR_ENV_URL": env_url,
    }
    return subprocess.run(
        ["sh", "-c", script], env=env, cwd=cwd or tr.parent, capture_output=True, text=True, timeout=60
    )


def test_a_script_s_own_call_gets_the_recorded_answer_through_the_environment_agent(tr):
    recorded = "NAME    READY   STATUS\napi-1   1/1     Running\n"
    env = Environment(lambda b: {"decision": "respond", "stdout": recorded, "stderr": "warn\n", "exit_code": 3})
    try:
        found = _sh(tr, "command -v kubectl", env.url)
        assert (found.returncode, found.stdout.strip()) == (0, f"{tr}/bin/kubectl"), "`which` finds it"
        work = tr.parent / "work"
        work.mkdir()
        got = _sh(tr, "kubectl get pods -n 'prod east'", env.url, cwd=work)
    finally:
        env.close()
    assert (got.stdout, got.stderr, got.returncode) == (recorded, "warn\n", 3), "as recorded, its exit code too"
    assert [(a["path"], a["command"], a["cwd"]) for a in env.asked] == [
        ("/decide", "kubectl get pods -n 'prod east'", str(work))
    ], "asked once, with its command line as a shell would write it"


def test_a_refused_call_fails_with_the_refusal(tr):
    env = Environment(lambda b: {"decision": "no_access", "stderr": hook.REFUSAL, "exit_code": 1})
    try:
        got = _sh(tr, "kubectl delete pod api-1", env.url)
    finally:
        env.close()
    assert (got.stdout, got.stderr, got.returncode) == ("", hook.REFUSAL + "\n", 1)


def test_a_call_that_stays_local_runs_the_sandbox_s_own_program(tr, tmp_path):
    """The stand-in shadows a program the sandbox has (curl): what the environment agent lets run runs that one,
    with the same arguments."""
    real = tmp_path / "real"
    real.mkdir()
    (real / "curl").write_text('#!/bin/sh\necho "real curl: $*"\n')
    (real / "curl").chmod(0o755)
    env = Environment(lambda b: {"decision": "run"})
    try:
        got = _sh(tr, "curl -s localhost:3000/health", env.url, path=str(real))
    finally:
        env.close()
    assert (got.stdout, got.returncode) == ("real curl: -s localhost:3000/health\n", 0), got.stderr
    assert [a["command"] for a in env.asked] == ["curl -s localhost:3000/health"]


def test_a_call_that_stays_local_with_no_such_program_here_is_not_found(tr):
    env = Environment(lambda b: {"decision": "run"})
    try:
        got = _sh(tr, f"{NOWHERE} version --client", env.url)
    finally:
        env.close()
    assert got.returncode == 127, (got.stdout, got.stderr)
    assert got.stderr == f"{NOWHERE}: command not found\n"


def test_with_no_environment_agent_a_call_runs_as_it_would_without_the_stand_in(tr):
    got = _sh(tr, f"{NOWHERE} get pods", "http://127.0.0.1:9")  # nothing listens there
    assert (got.returncode, got.stderr) == (127, f"{NOWHERE}: command not found\n")


def test_a_name_that_is_no_plain_program_or_is_this_machine_s_own_gets_no_stand_in():
    names = ["kubectl", "../x", "a b", "", "-rf", "claude", "python3", "sh", "git"]
    assert set(cli_stub.files(names, "/tr")) == {"/tr/cli_stub.py", "/tr/bin/kubectl"}


def test_the_wrapper_hands_every_argument_over_unchanged(tr):
    env = Environment(lambda b: {"decision": "respond", "stdout": json.dumps(b["command"]), "exit_code": 0})
    try:
        got = _sh(tr, "kubectl get 'a b' \"c'd\" '' '$HOME'", env.url)
    finally:
        env.close()
    assert json.loads(got.stdout) == "kubectl get 'a b' 'c'\"'\"'d' '' '$HOME'"
