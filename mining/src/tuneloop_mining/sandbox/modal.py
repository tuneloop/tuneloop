"""The Modal provider: sandboxes on the organization's own Modal account
(docs/session-analytics.md, E5).

The credentials are the organization's, passed in by the caller, never read
from the environment: one deployment serves many organizations, each paying
for its own sandboxes. Sandboxes belong to one app, `tuneloop-snapshots`,
made on first use.

A sandbox idles in `sleep infinity`, with `block_network` unless network is
asked for, and the limits' CPU, memory (MiB) and lifetime. It starts from a
registry image, or from one of our snapshots by its Modal image id (`im-…`).
A snapshot is `snapshot_filesystem` with `ttl=None`, kept with no expiry, and
its reference is that image's id. Modal can't list them, so the caller keeps
the ids (Postgres).

A registry image is pulled anonymously, or with `registry_secret` when the
organization names one: a Secret in its own Modal workspace, whose keys say
which registry it is for (AWS keys, or a role, for ECR; a service account for
GCP; a username and password otherwise). Its credentials never leave Modal.
`check()` makes sure it exists.

A sandbox with a sidecar (docs/task-replay.md §5.1) is Modal's own
(`_experimental_sidecars`, as enterprise's replay used it). Neither container
gets `block_network`, which leaves a container with no address, so main could
not reach its sidecar: each gets an empty CIDR allowlist instead, which keeps
them reachable from each other and nothing else. A sidecar's image must be
built first; each is built once per provider. A stream is a binary exec held
open, its stdin written and its stdout read.

Every call here was checked against the installed SDK (1.6.3), and
test_sandbox_modal binds each one against its signatures. Two behaviours of
it that matter here:

  - an exec past its `timeout` is ended by Modal, and `wait()` answers -1,
    which no real exit status can be;
  - `snapshot_filesystem` waits 55 seconds by default, too short for a
    session's dependencies, so it is given longer.
"""

from __future__ import annotations

import importlib
import secrets
from typing import Any

from .base import Container, Exec, Limits, SandboxError, Sidecar

APP = "tuneloop-snapshots"
SNAPSHOT_TIMEOUT = 1800
TRANSFER_TIMEOUT = 600


class ModalProvider:
    name = "modal"

    def __init__(self, token_id: str, token_secret: str, *, registry_secret: str | None = None, sdk: Any = None,
                 scratch: str = "/tmp"):
        if not token_id or not token_secret:
            raise SandboxError("Modal needs the organization's token id and secret")
        self._token = (token_id, token_secret)
        self.registry_secret = registry_secret
        self._sdk = sdk
        self.scratch = scratch
        self._client = self._app = None
        self._sidecar_images: dict[str, object] = {}

    @property
    def sdk(self):
        if self._sdk is None:
            self._sdk = importlib.import_module("modal")  # slow to import; only when used
        return self._sdk

    def client(self):
        if self._client is None:
            self._client = self.sdk.Client.from_credentials(*self._token)
        return self._client

    def start(self, image: str, *, network: bool = False, limits: Limits = Limits(),
              labels: dict[str, str] | None = None, sidecar: Sidecar | None = None) -> ModalSandbox:
        if sidecar is not None and network:
            raise SandboxError("a sandbox with a sidecar has no network of its own")
        sdk = self.sdk
        net = {"block_network": False, "outbound_cidr_allowlist": []} if sidecar else {"block_network": not network}
        try:
            client = self.client()
            if self._app is None:
                self._app = sdk.App.lookup(APP, create_if_missing=True, client=client)
            if image.startswith("im-"):
                source = sdk.Image.from_id(image, client=client)
            else:
                secret = sdk.Secret.from_name(self.registry_secret, client=client) if self.registry_secret else None
                source = sdk.Image.from_registry(image, secret=secret)
            sandbox = sdk.Sandbox.create(
                "sleep", "infinity", app=self._app, image=source, **net,
                cpu=limits.cpu, memory=limits.memory_mb, timeout=limits.timeout_s, tags=labels or None,
                client=client)
        except sdk.exception.Error as e:
            raise SandboxError(f"Modal could not start a sandbox from {image}: {e}") from e
        side = None
        if sidecar is not None:
            try:
                built = self._sidecar_images.get(sidecar.image)
                if built is None:
                    built = self._sidecar_images[sidecar.image] = \
                        sdk.Image.from_registry(sidecar.image).build(self._app)
                side = sandbox._experimental_sidecars.create(*sidecar.command, name=sidecar.name, image=built,
                                                             outbound_cidr_allowlist=[])
            except sdk.exception.Error as e:
                try:
                    sandbox.terminate()
                finally:
                    raise SandboxError(f"Modal could not start the sidecar from {sidecar.image}: {e}") from e
        return ModalSandbox(self, sandbox, sidecar=side, sidecar_host=sidecar.name if sidecar else None)

    def check(self) -> None:
        try:
            self.client().hello()
        except Exception as e:  # refused credentials, or Modal unreachable
            raise SandboxError(f"Modal refused the organization's credentials, or is unreachable: {e}") from e
        if self.registry_secret:
            try:
                self.sdk.Secret.from_name(self.registry_secret, client=self.client()).hydrate(client=self.client())
            except self.sdk.exception.NotFoundError as e:
                raise SandboxError(f"Modal has no Secret named {self.registry_secret!r} in the token's workspace, "
                                   f"to pull the base image with: {e}") from e


class ModalSandbox:
    def __init__(self, provider: ModalProvider, sandbox, *, sidecar=None, sidecar_host: str | None = None):
        self._provider, self._sb, self._sidecar = provider, sandbox, sidecar
        self.sidecar_host = sidecar_host
        self._closed = False

    def _target(self, container: Container):
        if container == "main":
            return self._sb
        if self._sidecar is None:
            raise SandboxError("this sandbox has no sidecar")
        return self._sidecar

    def exec(self, command: str, *, timeout: int, env: dict[str, str] | None = None,
             container: Container = "main") -> Exec:
        return self._exec(["bash", "-c", command], timeout, env, container)

    def put(self, path: str, data: bytes, mode: int = 0o644, *, container: Container = "main") -> None:
        self._write(path, data, container)  # makes its folders
        self._sh('chmod "$1" "$2"', format(mode, "o"), path, container=container)

    def put_tar(self, directory: str, tar: bytes, *, container: Container = "main") -> None:
        part = self._scratch_file()
        self._write(part, tar, container)
        self._sh('mkdir -p "$1" && tar -x -f "$2" -C "$1"; s=$?; rm -f "$2"; exit $s', directory, part,
                 container=container)

    def get_tar(self, directory: str, *, container: Container = "main") -> bytes:
        part = self._scratch_file()
        try:
            self._sh('mkdir -p "$(dirname "$2")" && tar -c -f "$2" -C "$1" .', directory, part, container=container)
            try:
                return self._target(container).filesystem.read_bytes(part)
            except self._provider.sdk.exception.Error as e:
                raise SandboxError(f"Modal: reading {part}: {e}") from e
        finally:
            self._sh('rm -f "$1"', part, container=container)

    def stream(self, argv: list[str], *, container: Container = "sidecar") -> ModalStream:
        sdk = self._provider.sdk
        try:
            process = self._target(container).exec(*argv, text=False, stderr=sdk.stream_type.StreamType.DEVNULL)
        except sdk.exception.Error as e:
            raise SandboxError(f"Modal could not hold {argv[0]!r} open: {e}") from e
        return ModalStream(process, sdk.exception.Error)

    def snapshot(self) -> str:
        try:
            image = self._sb.snapshot_filesystem(timeout=SNAPSHOT_TIMEOUT, ttl=None)
        except self._provider.sdk.exception.Error as e:
            raise SandboxError(f"Modal could not snapshot the sandbox: {e}") from e
        return image.object_id

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._sb.terminate()
        except self._provider.sdk.exception.Error as e:
            raise SandboxError(f"Modal could not terminate the sandbox: {e}") from e

    def _scratch_file(self) -> str:
        return f"{self._provider.scratch}/.tuneloop-{secrets.token_hex(8)}.tar"

    def _write(self, path: str, data: bytes, container: Container = "main") -> None:
        try:
            self._target(container).filesystem.write_bytes(data, path)
        except self._provider.sdk.exception.Error as e:
            raise SandboxError(f"Modal: writing {path}: {e}") from e

    def _exec(self, argv: list[str], timeout: int, env: dict[str, str] | None = None,
              container: Container = "main") -> Exec:
        target = self._target(container)
        try:
            process = target.exec(*argv, timeout=timeout, env=env, workdir="/")
            out, err = process.stdout.read(), process.stderr.read()
            code = process.wait()
        except self._provider.sdk.exception.Error as e:
            raise SandboxError(f"Modal exec failed: {e}") from e
        return Exec(None if code == -1 else code, out, err)

    def _sh(self, script: str, *args: str, container: Container = "main") -> None:
        """One of the provider's own commands, its arguments as $1…"""
        result = self._exec(["bash", "-c", script, "tuneloop", *args], TRANSFER_TIMEOUT, container=container)
        if result.code != 0:
            raise SandboxError(f"{script!r} failed in the Modal sandbox: {result.code} {result.stderr.strip()[:500]}")


class ModalStream:
    """A binary exec held open: stdin written and drained, stdout read as it comes."""

    def __init__(self, process, error: type[Exception]):
        self._process, self._error = process, error
        self._closed = False

    def send(self, data: bytes) -> None:
        try:
            self._process.stdin.write(data)
            self._process.stdin.drain()
        except self._error as e:
            raise OSError(f"Modal: the stream's stdin: {e}") from e

    def chunks(self):
        try:
            for chunk in self._process.stdout:
                if chunk:
                    yield chunk
        except self._error:
            return

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._process.stdin.write_eof()
            self._process.stdin.drain()
        except self._error:
            pass
