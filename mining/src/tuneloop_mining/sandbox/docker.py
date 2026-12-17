"""The Docker provider: for development and single-host installs
(docs/internal/session-analytics.md, E5).

A sandbox is a container idling in `sleep`, with no network unless asked
(`network_mode="none"`), and the limits' CPU and memory. Its whole life is
`Limits.timeout_s`: that is how long it sleeps, and it is started with
`auto_remove`, so when the sleep ends the container is gone even if nobody
closed it. A snapshot is `docker commit`, and its reference is the image id.
An image mounted into it (`mounts`) is Docker's own image mount, read-only
(Docker 28 and later): one this provider built, or pulled (`pull`).

A build is BuildKit's (`docker buildx build`, so the Docker CLI with buildx
must be installed), on the engine's own builder, its reference the image's
name (`tuneloop-<kind>:<short id>`, below): a build on it, as a session's
snapshot is on its repo's image, resolves `FROM` by name, and reads
`FROM sha256:<id>` as an image on Docker Hub (AL-294).
A session's snapshot is a build too (`snapshots_by_build`, `image.py`): on
Docker Desktop's containerd image store a build's step is already the image's
snapshot, where a commit compresses it and unpacks it again, so a build saved
the same session snapshot in 86 s where a commit took 139 s (AL-285). The
CLI asks a credential helper only for a registry the build pulls from.

One image is saved at a time on an engine, by every worker that saves there:
three builds at once took 549 s each, where one after another they take
about 333 s (AL-285). The lock is a Postgres advisory lock (`engine_lock`) in
the workers' database (`DATABASE_URL`), keyed on the engine's id, held while a
build runs or a commit writes. With no database there is no lock.

A commit is tagged `tuneloop-<kind>:<its short id>`, the kind from its
sandbox's `tuneloop.dev/kind` label (`tuneloop-snapshot` with none), and keeps
the sandbox's labels (organization, kind). A build is tagged the same way,
from its own labels, once it has its id (built under a name of its own first). Untagged, it would be dangling, and
`docker image prune` would delete it under the rows that name it. The tag is
the image's own id, never a key two images could share, so a tag never moves
to a later image and leaves an earlier one dangling.

A stream is a low-level exec with stdin attached, on a socket of its own.
Without a TTY Docker multiplexes the command's output: each part is an 8-byte
header (which stream, and how long) and its bytes. `demux` keeps stdout.

A control call (any but exec, commit, build and pull) waits CONTROL_TIMEOUT for
the daemon's answer. A daemon busy saving images answered them minutes late,
and a run, a prep and recipe versions failed on its 60 s timeout (AL-291). A slow
call is still running in the daemon, so it is waited for, never sent again: a
second `containers.run` would start a second container. One the daemon doesn't
answer even then is `SandboxUnavailable`, the provider's failure, not the
work's: the work is handed back without spending an attempt. An exec's or a
commit's time is the work's own (a command's child holding its output open, a
container too large to save), so running past it stays the work's failure:
handed back, the work would run into the same wall every time.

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

import contextlib
import io
import posixpath
import re
import secrets
import shlex
import socket
import subprocess
import tarfile
import tempfile
import time
from collections.abc import Callable, Iterator
from contextlib import closing
from pathlib import Path

import docker
import docker.errors
import requests

from . import deadline
from .base import KIND, Built, Exec, Limits, SandboxError, SandboxUnavailable

CONTROL_TIMEOUT = 600  # everything but exec, commit, build and pull: a busy daemon's answer (AL-291)
COMMIT_TIMEOUT = 1800  # writing a large container's layer
PULL_TIMEOUT = 3600  # a large image over a slow link
BUILD_LOG = 8  # the lines of a failed build's log its error keeps
CHECK_TIMEOUT = 5
GRACE = 60  # beyond a command's own deadline, for the reply to arrive


# A read the daemon didn't answer in time: the SDK's request (requests), its streamed body (urllib3's, raised from the
# socket's), or the version check of a client it opens (a DockerException raised from one of those).
_TIMEOUTS = (requests.exceptions.Timeout, TimeoutError)


def _timed_out(e: BaseException | None) -> bool:
    while e is not None:
        if isinstance(e, _TIMEOUTS):
            return True
        e = e.__cause__
    return False


@contextlib.contextmanager
def _answered(what: str) -> Iterator[None]:
    """A control call: one the daemon doesn't answer in CONTROL_TIMEOUT is `SandboxUnavailable`; its other failures
    are the caller's to say."""
    try:
        yield
    except Exception as e:
        if _timed_out(e):
            raise SandboxUnavailable(f"docker did not answer {what} within {CONTROL_TIMEOUT} s: {e}") from e
        raise


def engine_lock(database_url: str) -> Callable[[str], contextlib.AbstractContextManager]:
    """A lock per key across processes: a session-level Postgres advisory lock on a connection of its own, which
    a worker that dies lets go of with its connection."""
    import psycopg

    @contextlib.contextmanager
    def lock(key: str):
        try:
            conn = psycopg.connect(database_url, autocommit=True)
            conn.execute("select pg_advisory_lock(hashtextextended(%s, 0))", (key,))
        except psycopg.Error as e:
            raise SandboxError(f"the engine's save lock could not be taken: {e}") from e
        try:
            yield
        finally:
            conn.close()

    return lock


class DockerProvider:
    name = "docker"
    snapshots_by_build = True

    def __init__(
        self,
        *,
        connect: Callable[[float], docker.DockerClient] | None = None,
        clock: Callable[[], float] = time.monotonic,
        run: Callable[..., subprocess.CompletedProcess] = subprocess.run,
        lock: Callable[[str], contextlib.AbstractContextManager] | None = None,
    ):
        # Opening a client asks the daemon its API version, so nothing
        # connects until a sandbox is wanted.
        self._connect = connect or (lambda timeout: docker.from_env(timeout=timeout))
        self._clock = clock
        self._run = run  # the Docker CLI, for buildx
        self._lock = lock
        self._client: docker.DockerClient | None = None
        self._engine: str | None = None

    def saving(self) -> contextlib.AbstractContextManager:
        """Held while an image is saved on this engine: none of the engine's other saves run meanwhile."""
        if self._lock is None:
            return contextlib.nullcontext()
        if self._engine is None:
            try:
                with _answered("which engine it is"):
                    self._engine = self.client().info()["ID"]
            except docker.errors.DockerException as e:
                raise SandboxError(f"docker could not say which engine it is: {e}") from e
        return self._lock(f"tuneloop-docker-save:{self._engine}")

    def client(self) -> docker.DockerClient:
        if self._client is None:
            self._client = self._connect(CONTROL_TIMEOUT)
        return self._client

    def start(
        self,
        image: str,
        *,
        network: bool = False,
        limits: Limits = Limits(),
        labels: dict[str, str] | None = None,
        mounts: dict[str, str] | None = None,
    ) -> DockerSandbox:
        kw = {}
        if not network:
            kw["network_mode"] = "none"
        if mounts:
            # Raw: the SDK's `Mount` type refuses `image`, which it predates.
            kw["mounts"] = [
                {"Type": "image", "Source": ref, "Target": path, "ReadOnly": True} for path, ref in mounts.items()
            ]
        try:
            with _answered(f"the start of {image}"):
                container = self.client().containers.run(
                    image,
                    entrypoint=["sleep"],
                    command=[str(limits.timeout_s)],
                    detach=True,
                    auto_remove=True,
                    **kw,
                    nano_cpus=int(limits.cpu * 1e9),
                    mem_limit=f"{limits.memory_mb}m",
                    labels=labels or {},
                )
                config = container.image.attrs.get("Config") or {}
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker could not start {image}: {e}") from e
        base_command = {"Entrypoint": config.get("Entrypoint"), "Cmd": config.get("Cmd")}
        return DockerSandbox(self, container, base_command, f"tuneloop-{(labels or {}).get(KIND) or 'snapshot'}")

    def build(
        self,
        dockerfile: str,
        *,
        args: dict[str, str],
        labels: dict[str, str] | None = None,
        context: Path | None = None,
        contexts: dict[str, Path] | None = None,
        cache: bool = True,
        timeout: int = 3600,
    ) -> Built:
        repository = f"tuneloop-{(labels or {}).get(KIND) or 'image'}"
        pending = f"{repository}:pending-{secrets.token_hex(6)}"
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "Dockerfile").write_text(dockerfile)
            empty = Path(tmp) / "context"
            empty.mkdir()
            cmd = ["docker", "buildx", "build", "--progress=plain", "--load", "-t", pending]
            cmd += ["--iidfile", str(Path(tmp) / "iid"), "-f", str(Path(tmp) / "Dockerfile")]
            cmd += [] if cache else ["--no-cache"]
            for k, v in args.items():
                cmd += ["--build-arg", f"{k}={v}"]
            for k, v in (labels or {}).items():
                cmd += ["--label", f"{k}={v}"]
            for name, path in (contexts or {}).items():
                cmd += ["--build-context", f"{name}={path}"]
            cmd.append(str(context or empty))
            with self.saving():
                try:
                    got = self._run(cmd, capture_output=True, text=True, timeout=timeout)
                except subprocess.TimeoutExpired as e:
                    raise SandboxError(f"docker buildx build ran past {timeout} s") from e
                except OSError as e:
                    raise SandboxError(f"the Docker CLI with buildx would not run: {e}") from e
            log = (got.stdout or "") + (got.stderr or "")
            if got.returncode:
                raise SandboxError(f"docker could not build the image: {' | '.join(_log_tail(log))}")
            image_id = (Path(tmp) / "iid").read_text().strip()
        tag = image_id.removeprefix("sha256:")[:12]
        try:
            with _answered("the naming of the image it built"):
                client = self.client()
                client.images.get(image_id).tag(repository, tag=tag)
                client.images.remove(pending)  # an untag: the image keeps its own name
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker could not name the image it built: {e}") from e
        return Built(f"{repository}:{tag}", log)

    def has(self, ref: str) -> bool:
        """Whether image `ref` is on this engine already, so a sandbox started from it downloads nothing."""
        try:
            with _answered(f"whether it has {ref}"):
                self.client().images.get(ref)
        except docker.errors.ImageNotFound:
            return False
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker could not say whether it has {ref}: {e}") from e
        return True

    def pull(self, ref: str, *, timeout: int = PULL_TIMEOUT) -> str:
        """Registry image `ref` fetched onto this engine, for its own platform; the image's id. A pull saves no
        image of ours, so it holds no lock."""
        try:
            with closing(self._connect(timeout)) as client:
                return client.images.pull(ref).id
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker could not pull {ref}: {e}") from e

    def check(self) -> None:
        try:
            with closing(self._connect(CHECK_TIMEOUT)) as client:
                client.ping()
        except Exception as e:  # the daemon down, refusing, or not answering
            raise SandboxError(f"Docker is not answering (DOCKER_HOST, or the local socket): {e}") from e


class DockerSandbox:
    def __init__(self, provider: DockerProvider, container, base_command: dict, repository: str):
        self._provider, self._container, self._base_command = provider, container, base_command
        self._repository = repository  # what its snapshots are named
        self._closed = False

    def exec(self, command: str, *, timeout: int, env: dict[str, str] | None = None) -> Exec:
        started = self._provider._clock()
        try:
            with closing(self._provider._connect(timeout + GRACE)) as client:
                result = client.containers.get(self._container.id).exec_run(
                    deadline.argv(command, timeout, env), demux=True, workdir="/", user="0"
                )
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker exec failed: {e}") from e
        out, err = result.output or (None, None)
        code = (
            None
            if deadline.timed_out(result.exit_code, self._provider._clock() - started, timeout)
            else result.exit_code
        )
        return Exec(code, _text(out), _text(err))

    def put(self, path: str, data: bytes, mode: int = 0o644) -> None:
        directory, name = posixpath.split(path)
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as t:
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(data), mode, int(time.time())
            t.addfile(info, io.BytesIO(data))
        self.put_tar(directory, buf.getvalue())

    def put_tar(self, directory: str, tar: bytes) -> None:
        self._must(f"mkdir -p {shlex.quote(directory)}")
        try:
            with _answered(f"put_archive {directory}"):
                if not self._container.put_archive(directory, tar):
                    raise SandboxError(f"docker refused the archive for {directory}")
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker put_archive {directory}: {e}") from e

    def get_tar(self, directory: str) -> bytes:
        directory = directory.rstrip("/") or "/"
        try:
            with _answered(f"get_archive {directory}"):
                stream, _ = self._container.get_archive(directory)
                raw = b"".join(stream)
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker get_archive {directory}: {e}") from e
        return _rebase(raw)

    def stream(self, argv: list[str]) -> DockerStream:
        try:
            with _answered(f"the start of {argv[0]!r}"):
                client = self._provider._connect(CONTROL_TIMEOUT)
                exec_id = client.api.exec_create(
                    self._container.id, argv, stdin=True, stdout=True, stderr=False, tty=False, workdir="/", user="0"
                )["Id"]
                sock = client.api.exec_start(exec_id, socket=True)
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker could not hold {argv[0]!r} open: {e}") from e
        raw = getattr(sock, "_sock", sock)
        raw.settimeout(None)  # quiet for as long as nobody calls a model
        return DockerStream(client, raw)

    def snapshot(self) -> str:
        try:
            with self._provider.saving(), closing(self._provider._connect(COMMIT_TIMEOUT)) as client:
                image = client.containers.get(self._container.id).commit(conf=self._base_command)
                image.tag(self._repository, tag=image.id.removeprefix("sha256:")[:12])
        except docker.errors.DockerException as e:
            raise SandboxError(f"docker could not commit and name the snapshot: {e}") from e
        return image.id

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._container.remove(force=True)
        except docker.errors.NotFound:
            pass  # its sleep ended, and auto_remove took it
        except docker.errors.APIError as e:
            if e.status_code != 409:  # already being removed
                raise SandboxError(f"docker could not remove the sandbox: {e}") from e
        except _TIMEOUTS:
            pass  # the daemon busy: the work is done or failed either way, and the container ends with its sleep

    def _must(self, script: str) -> None:
        result = self.exec(script, timeout=CONTROL_TIMEOUT)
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
            kind, data = buf[0], bytes(buf[8 : 8 + size])
            del buf[: 8 + size]
            if kind == 1 and data:
                yield data


# A failed RUN in BuildKit's error: its command, whole.
_COMMAND = re.compile(r'process "(.{60}).*" did not complete')


def _log_tail(log: str) -> list[str]:
    """A failed build's error, what its failed step printed, then the last BUILD_LOG lines of its log (the Dockerfile's
    lines around the step). BuildKit says its error after an excerpt of the Dockerfile, and a session snapshot's long
    RUN lines in it filled what a prep keeps of the error before the cause (AL-294); the step's command, whole in the
    error, is cut short for the same reason."""
    lines = [line.strip() for line in log.splitlines() if line.strip()]
    error = [line for line in lines if line.startswith("ERROR:")]
    # BuildKit says the step's last output again between two rules, under the step's name.
    rules = [i for i, line in enumerate(lines) if line == "------"]
    printed = lines[rules[0] + 2 : rules[1]] if len(rules) > 1 else []
    tail = [line for line in lines[-BUILD_LOG:] if line not in error and line not in printed]
    return [_COMMAND.sub(r'process "\1…" did not complete', line) for line in error] + printed + tail


def _text(data: bytes | None) -> str:
    return (data or b"").decode("utf-8", "replace")


def _rebase(raw: bytes) -> bytes:
    """Docker's archive of `/a/b` is rooted at `b`; ours, like `tar -C /a/b .`,
    at `.`."""
    out = io.BytesIO()
    with (
        tarfile.open(fileobj=io.BytesIO(raw)) as src,
        tarfile.open(fileobj=out, mode="w", format=tarfile.PAX_FORMAT) as dst,
    ):
        for m in src:
            _, _, rest = m.name.partition("/")
            m.name = "./" + rest if rest else "."
            if m.islnk():  # hard links name a path in the same archive
                _, _, target = m.linkname.partition("/")
                m.linkname = "./" + target
            dst.addfile(m, src.extractfile(m) if m.isfile() else None)
    return out.getvalue()
