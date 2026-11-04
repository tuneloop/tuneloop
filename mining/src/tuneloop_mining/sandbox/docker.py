"""The Docker provider: for development and single-host installs
(docs/session-analytics.md, E5).

A sandbox is a container idling in `sleep`, with no network unless asked
(`network_mode="none"`), and the limits' CPU and memory. Its whole life is
`Limits.timeout_s`: that is how long it sleeps, and it is started with
`auto_remove`, so when the sleep ends the container is gone even if nobody
closed it. A snapshot is `docker commit`, and its reference is the image id.

A sandbox with a sidecar (docs/task-replay.md §5.1) puts both containers on
a network of their own made with `internal`, which has no route out: main
reaches the sidecar by its name, as a network alias, and neither reaches
anything else. Closing the sandbox removes both and the network.

A stream is a low-level exec with stdin attached, on a socket of its own.
Without a TTY Docker multiplexes the command's output: each part is an 8-byte
header (which stream, and how long) and its bytes. `demux` keeps stdout.

Two things the SDK doesn't do for us:

  - `exec_run` has no timeout, and reads its output under the client's
    socket timeout (60 seconds by default), so a command quiet for a minute
    would fail. Each exec opens a client whose timeout outlasts the
    command, and the command runs under `timeout` (deadline.py).
  - `commit` keeps the container's command, which is our `sleep`. It is
    given the base image's own entrypoint and command instead, so a snapshot
    run anywhere else starts the way its base image would.

Settings are the Docker SDK's own: `DOCKER_HOST`, `DOCKER_TLS_VERIFY`,
`DOCKER_CERT_PATH`, read by `docker.from_env()`.
"""

from __future__ import annotations

import io
import posixpath
import secrets
import shlex
import socket
import tarfile
import time
from collections.abc import Iterator
from contextlib import closing
from typing import Callable

import docker
import docker.errors

from . import deadline
from .base import Container, Exec, Limits, SandboxError, Sidecar

CONTROL_TIMEOUT = 60     # everything but exec and commit
COMMIT_TIMEOUT = 1800    # writing a large container's layer
CHECK_TIMEOUT = 5
GRACE = 60               # beyond a command's own deadline, for the reply to arrive
SIDECAR_CPU = 1.0
SIDECAR_MEMORY_MB = 1024


class DockerProvider:
    name = "docker"

    def __init__(self, *, connect: Callable[[float], docker.DockerClient] | None = None,
                 clock: Callable[[], float] = time.monotonic):
        # Opening a client asks the daemon its API version, so nothing
        # connects until a sandbox is wanted.
        self._connect = connect or (lambda timeout: docker.from_env(timeout=timeout))
        self._clock = clock
        self._client: docker.DockerClient | None = None

    def client(self) -> docker.DockerClient:
        if self._client is None:
            self._client = self._connect(CONTROL_TIMEOUT)
        return self._client

    def start(self, image: str, *, network: bool = False, limits: Limits = Limits(),
              labels: dict[str, str] | None = None, sidecar: Sidecar | None = None) -> DockerSandbox:
        if sidecar is not None and network:
            raise SandboxError("a sandbox with a sidecar has no network of its own")
        client = self.client()
        net = None
        kw = {}
        if sidecar is not None:
            try:
                net = client.networks.create(f"tuneloop-cell-{secrets.token_hex(6)}", driver="bridge", internal=True)
            except docker.errors.DockerException as e:
                raise SandboxError(f"docker could not make the sandbox's network: {e}") from e
            kw["network"] = net.name
        elif not network:
            kw["network_mode"] = "none"
        container = side = None
        try:
            container = client.containers.run(
                image,
                entrypoint=["sleep"], command=[str(limits.timeout_s)],
                detach=True, auto_remove=True, **kw,
                nano_cpus=int(limits.cpu * 1e9), mem_limit=f"{limits.memory_mb}m",
                labels=labels or {},
            )
            config = container.image.attrs.get("Config") or {}
            if sidecar is not None:
                side = client.containers.run(
                    sidecar.image,
                    entrypoint=[sidecar.command[0]], command=list(sidecar.command[1:]),
                    detach=True, auto_remove=True, network=net.name,
                    networking_config={net.name: client.api.create_endpoint_config(aliases=[sidecar.name])},
                    nano_cpus=int(SIDECAR_CPU * 1e9), mem_limit=f"{SIDECAR_MEMORY_MB}m", labels=labels or {},
                )
        except docker.errors.DockerException as e:
            for c in (container, side):
                if c is not None:
                    _remove(c)
            if net is not None:
                _drop_network(net)
            which = sidecar.image if container is not None and sidecar else image
            raise SandboxError(f"docker could not start {which}: {e}") from e
        return DockerSandbox(self, container, {"Entrypoint": config.get("Entrypoint"), "Cmd": config.get("Cmd")},
                             sidecar=side, sidecar_host=sidecar.name if sidecar else None, network=net)

    def check(self) -> None:
        try:
            with closing(self._connect(CHECK_TIMEOUT)) as client:
                client.ping()
        except Exception as e:  # the daemon down, refusing, or not answering
            raise SandboxError(f"Docker is not answering (DOCKER_HOST, or the local socket): {e}") from e


class DockerSandbox:
    def __init__(self, provider: DockerProvider, container, base_command: dict, *, sidecar=None,
                 sidecar_host: str | None = None, network=None):
        self._provider, self._container, self._base_command = provider, container, base_command
        self._sidecar, self._network = sidecar, network
        self.sidecar_host = sidecar_host
        self._closed = False

    def _target(self, container: Container):
        if container == "main":
            return self._container
        if self._sidecar is None:
            raise SandboxError("this sandbox has no sidecar")
        return self._sidecar

    def exec(self, command: str, *, timeout: int, env: dict[str, str] | None = None,
             container: Container = "main") -> Exec:
        target = self._target(container)
        started = self._provider._clock()
        try:
            with closing(self._provider._connect(timeout + GRACE)) as client:
                result = client.containers.get(target.id).exec_run(
                    deadline.argv(command, timeout, env), demux=True, workdir="/", user="0")
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker exec failed: {e}") from e
        out, err = result.output or (None, None)
        code = None if deadline.timed_out(result.exit_code, self._provider._clock() - started, timeout) \
            else result.exit_code
        return Exec(code, _text(out), _text(err))

    def put(self, path: str, data: bytes, mode: int = 0o644, *, container: Container = "main") -> None:
        directory, name = posixpath.split(path)
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as t:
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(data), mode, int(time.time())
            t.addfile(info, io.BytesIO(data))
        self.put_tar(directory, buf.getvalue(), container=container)

    def put_tar(self, directory: str, tar: bytes, *, container: Container = "main") -> None:
        target = self._target(container)
        self._must(f"mkdir -p {shlex.quote(directory)}", container)
        try:
            if not target.put_archive(directory, tar):
                raise SandboxError(f"docker refused the archive for {directory}")
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker put_archive {directory}: {e}") from e

    def get_tar(self, directory: str, *, container: Container = "main") -> bytes:
        target = self._target(container)
        directory = directory.rstrip("/") or "/"
        try:
            stream, _ = target.get_archive(directory)
            raw = b"".join(stream)
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker get_archive {directory}: {e}") from e
        return _rebase(raw)

    def stream(self, argv: list[str], *, container: Container = "sidecar") -> DockerStream:
        target = self._target(container)
        try:
            client = self._provider._connect(CONTROL_TIMEOUT)
            exec_id = client.api.exec_create(target.id, argv, stdin=True, stdout=True, stderr=False, tty=False,
                                             workdir="/", user="0")["Id"]
            sock = client.api.exec_start(exec_id, socket=True)
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker could not hold {argv[0]!r} open: {e}") from e
        raw = getattr(sock, "_sock", sock)
        raw.settimeout(None)  # quiet for as long as nobody calls a model
        return DockerStream(client, raw)

    def snapshot(self) -> str:
        try:
            with closing(self._provider._connect(COMMIT_TIMEOUT)) as client:
                image = client.containers.get(self._container.id).commit(conf=self._base_command)
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker commit failed: {e}") from e
        return image.id

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            for c in (self._sidecar, self._container):
                if c is not None:
                    _remove(c)
        finally:
            if self._network is not None:
                _drop_network(self._network)

    def _must(self, script: str, container: Container = "main") -> None:
        result = self.exec(script, timeout=CONTROL_TIMEOUT, container=container)
        if result.code != 0:
            raise SandboxError(f"{script!r} failed in the sandbox: {result.code} {result.stderr.strip()}")


class DockerStream:
    """A command held open on an exec's own socket."""

    def __init__(self, client, sock):
        self._client, self._sock = client, sock
        self._closed = False

    def send(self, data: bytes) -> None:
        self._sock.sendall(data)

    def chunks(self) -> Iterator[bytes]:
        def raw() -> Iterator[bytes]:
            while True:
                try:
                    data = self._sock.recv(65536)
                except OSError:
                    return
                if not data:
                    return
                yield data

        yield from demux(raw())

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._sock.shutdown(socket.SHUT_WR)  # the command's stdin ends; its output still drains
        except OSError:
            pass


def demux(parts: Iterator[bytes]) -> Iterator[bytes]:
    """Docker's multiplexed exec output, its stdout alone."""
    buf = bytearray()
    for part in parts:
        buf += part
        while len(buf) >= 8:
            size = int.from_bytes(buf[4:8], "big")
            if len(buf) < 8 + size:
                break
            kind, data = buf[0], bytes(buf[8:8 + size])
            del buf[:8 + size]
            if kind == 1 and data:
                yield data


def _remove(container) -> None:
    try:
        container.remove(force=True)
    except docker.errors.NotFound:
        pass  # its sleep ended, and auto_remove took it
    except docker.errors.APIError as e:
        if e.status_code != 409:  # already being removed
            raise SandboxError(f"docker could not remove the sandbox: {e}") from e


def _drop_network(net) -> None:
    try:
        net.remove()
    except docker.errors.DockerException:
        pass  # a container not yet gone holds it; Docker keeps an empty network, and it costs nothing


def _text(data: bytes | None) -> str:
    return (data or b"").decode("utf-8", "replace")


def _rebase(raw: bytes) -> bytes:
    """Docker's archive of `/a/b` is rooted at `b`; ours, like `tar -C /a/b .`,
    at `.`."""
    out = io.BytesIO()
    with tarfile.open(fileobj=io.BytesIO(raw)) as src, tarfile.open(fileobj=out, mode="w",
                                                                      format=tarfile.PAX_FORMAT) as dst:
        for m in src:
            _, _, rest = m.name.partition("/")
            m.name = "./" + rest if rest else "."
            if m.islnk():  # hard links name a path in the same archive
                _, _, target = m.linkname.partition("/")
                m.linkname = "./" + target
            dst.addfile(m, src.extractfile(m) if m.isfile() else None)
    return out.getvalue()
