"""A cell's sidecar (docs/task-replay.md §5.1): the second container in its
sandbox, which serves the relay and the environment agent.

It runs a stock Python image (`REPLAY_SIDECAR_IMAGE`, `python:3.12-slim` by
default), so no provider has to build an image of ours. The worker copies this
package's source into it (`install`) and starts what it serves from there.
What runs in the sidecar imports the standard library alone.

`open_relay` starts the relay server held open on a stream, and waits until
both its listeners are up: the harness's TCP port, and the environment
agent's Unix socket, made last.
"""

from __future__ import annotations

import io
import os
import shlex
import tarfile
from pathlib import Path

from ..sandbox import Sandbox, SandboxError, Sidecar, Stream

IMAGE = os.environ.get("REPLAY_SIDECAR_IMAGE", "").strip() or "python:3.12-slim"
CODE = "/opt/tuneloop"
RELAY_PORT = 8081
RELAY_SOCKET = "/run/tuneloop/relay.sock"
READY_S = 30
PACKAGE = Path(__file__).resolve().parent.parent  # tuneloop_mining/


def spec(image: str = IMAGE) -> Sidecar:
    return Sidecar(image=image)


def code_tar() -> bytes:
    """This package's Python source, as `tuneloop_mining/…`."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as t:
        for path in sorted(PACKAGE.rglob("*.py")):
            if "__pycache__" not in path.parts:
                t.add(path, arcname=str(Path("tuneloop_mining") / path.relative_to(PACKAGE)))
    return buf.getvalue()


def install(sb: Sandbox) -> None:
    sb.put_tar(CODE, code_tar(), container="sidecar")


def relay_url(sb: Sandbox) -> str:
    """Where the harness in main sends its model calls."""
    return f"http://{sb.sidecar_host}:{RELAY_PORT}"


def open_relay(sb: Sandbox) -> Stream:
    stream = sb.stream(["env", f"PYTHONPATH={CODE}", "python3", "-u", "-m", "tuneloop_mining.replay.relay_server",
                        "--port", str(RELAY_PORT), "--socket", RELAY_SOCKET])
    wait = (f"for i in $(seq {READY_S * 10}); do [ -S {shlex.quote(RELAY_SOCKET)} ] && exit 0; sleep 0.1; done; "
            "exit 1")
    if sb.exec(wait, timeout=READY_S + 10, container="sidecar").code != 0:
        stream.close()
        raise SandboxError(f"the relay never listened in the sidecar, within {READY_S}s")
    return stream
