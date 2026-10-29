"""A command's deadline, for providers whose exec has none (docker, kubernetes).

Neither Docker's `exec_run` nor the Kubernetes exec stream takes a timeout,
and dropping the connection doesn't stop the process. So the deadline is
enforced inside the sandbox: coreutils `timeout -s KILL`, which kills the
command's whole process group, so its children go with it.

The exit status of a command killed that way is 137 (`timeout` signals its
own group too, so it dies of the KILL and doesn't get to exit 124). An OOM
kill is also 137, so a kill is a timeout only once the time is up.
"""

from __future__ import annotations

KILLED = (124, 137)


def argv(command: str, timeout: int, env: dict[str, str] | None = None) -> list[str]:
    """`bash -c command` under `timeout`, with `env` added by env(1): one argv
    for every exec API, none of which needs a shell to read it."""
    out = ["timeout", "-s", "KILL", str(timeout)]
    if env:
        out += ["env", *(f"{k}={v}" for k, v in env.items())]
    return out + ["bash", "-c", command]


def timed_out(code: int | None, elapsed: float, timeout: int) -> bool:
    return code in KILLED and elapsed >= timeout
