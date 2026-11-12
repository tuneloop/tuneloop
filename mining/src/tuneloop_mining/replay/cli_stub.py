#!/usr/bin/env python3
"""
A stand-in for a program the session's outside calls ran (kubectl, psql, aws, gh, …; AL-236), installed in the
replay sandbox as `/tr/bin/<name>`, which every agent run puts first on PATH (`harness._timed`). The hook sees only
the command a harness's shell tool is given, so without these a candidate that checks first (`which kubectl`) finds
nothing and gives up, and a script it starts runs its own `kubectl` as a child process the hook never sees, which
fails with "command not found". With them, each call to the program is one more request to the environment agent,
the hook's `POST /decide`, with its command line as a shell would write it:

  respond    the recorded output, its stderr and exit code, as they were
  no_access  the refusal (hook.REFUSAL), exit code 1
  run        the program the sandbox itself has by that name, next on PATH, with the same arguments; or, when it
             has none, "<name>: command not found" and 127, as without the stand-in

If the environment agent cannot be reached the call goes as `run` does (the hook's rule too).

A program's stand-in is `/tr/bin/<name>`: `exec python3 /tr/cli_stub.py <name> "$@"`. Standard library only, beside
`hook.py`, whose request it makes.
"""

from __future__ import annotations

import os
import shlex
import sys


def files(programs: list[str], tr: str) -> dict[str, bytes]:
    """{path: bytes}, each executable: this stub at `<tr>/cli_stub.py` and a stand-in per program at
    `<tr>/bin/<name>`. On the host. A name that is no plain program name gets none, and neither does one of this
    machine's own (`reach.LOCAL_PROGRAMS`: the harness, the shell and python3 these run on among them)."""
    from .. import reach

    with open(__file__, "rb") as f:
        out = {f"{tr}/cli_stub.py": f.read()}
    for name in programs:
        if reach.PROGRAM.match(name) and name not in reach.LOCAL_PROGRAMS:
            out[f"{tr}/bin/{name}"] = f'#!/bin/sh\nexec python3 {tr}/cli_stub.py {name} "$@"\n'.encode()
    return out


def _real(name: str, stubs: str) -> str | None:
    """The sandbox's own program by that name: the first on PATH outside the stand-ins' folder."""
    for d in os.environ.get("PATH", "").split(os.pathsep):
        if not d or os.path.realpath(d) == os.path.realpath(stubs):
            continue
        path = os.path.join(d, name)
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


def main(argv: list[str]) -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path.insert(0, here)
    import hook  # beside this file in the sandbox (/tr/hook.py)

    name, args = argv[0], argv[1:]
    command, cwd = shlex.join([name, *args]), os.getcwd()
    try:
        scripts, paths, stand_ins = hook._context(command, cwd)
        decision = hook._ask(
            hook.ENV,
            {
                "command": command,
                "cwd": cwd,
                "scripts": scripts,
                "paths": paths,
                "stand_ins": stand_ins,
                "home": os.path.expanduser("~"),
            },
        )
    except Exception:
        decision = {}
    kind = decision.get("decision")
    if kind == "respond":
        sys.stdout.write(decision.get("stdout") or "")
        sys.stdout.flush()
        sys.stderr.write(decision.get("stderr") or "")
        return int(decision.get("exit_code") or 0)
    if kind == "no_access":  # a refusal never says more (env_agent.REFUSAL)
        sys.stderr.write(hook.REFUSAL + "\n")
        return int(decision.get("exit_code") or 1)
    real = _real(name, os.path.join(here, "bin"))
    if real is None:
        sys.stderr.write(f"{name}: command not found\n")
        return 127
    os.execv(real, [name, *args])
    return 127  # not reached


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
