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
the ids (Postgres). An image mounted into a sandbox (`mounts`) goes in once it
is up (`Sandbox.mount_image`), by its id. A build is `Image.from_dockerfile`,
built in the app, from its context folder (none: a folder holding the
Dockerfile alone); its reference is the built image's id, and Modal gives no
log of it.

A registry image is pulled anonymously, or with `registry_secret` when the
organization names one: a Secret in its own Modal workspace, whose keys say
which registry it is for (AWS keys, or a role, for ECR; a service account for
GCP; a username and password otherwise). Its credentials never leave Modal.
`check()` makes sure it exists.

A stream is a binary exec held open, its stdin written and its stdout read,
over Modal's own channel to the sandbox: it works under `block_network`.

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
import tempfile
from pathlib import Path
from typing import Any

from .base import Built, Exec, Limits, SandboxError

APP = "tuneloop-snapshots"
SNAPSHOT_TIMEOUT = 1800
TRANSFER_TIMEOUT = 600


class ModalProvider:
    name = "modal"

    def __init__(
        self,
        token_id: str,
        token_secret: str,
        *,
        registry_secret: str | None = None,
        sdk: Any = None,
        scratch: str = "/tmp",
    ):
        if not token_id or not token_secret:
            raise SandboxError("Modal needs the organization's token id and secret")
        self._token = (token_id, token_secret)
        self.registry_secret = registry_secret
        self._sdk = sdk
        self.scratch = scratch
        self._client = self._app = None

    @property
    def sdk(self):
        if self._sdk is None:
            self._sdk = importlib.import_module("modal")  # slow to import; only when used
        return self._sdk

    def client(self):
        if self._client is None:
            self._client = self.sdk.Client.from_credentials(*self._token)
        return self._client

    def app(self):
        if self._app is None:
            self._app = self.sdk.App.lookup(APP, create_if_missing=True, client=self.client())
        return self._app

    def start(
        self,
        image: str,
        *,
        network: bool = False,
        limits: Limits = Limits(),
        labels: dict[str, str] | None = None,
        mounts: dict[str, str] | None = None,
    ) -> ModalSandbox:
        sdk = self.sdk
        try:
            client = self.client()
            app = self.app()
            if image.startswith("im-"):
                source = sdk.Image.from_id(image, client=client)
            else:
                secret = sdk.Secret.from_name(self.registry_secret, client=client) if self.registry_secret else None
                source = sdk.Image.from_registry(image, secret=secret)
            sandbox = sdk.Sandbox.create(
                "sleep",
                "infinity",
                app=app,
                image=source,
                block_network=not network,
                cpu=limits.cpu,
                memory=limits.memory_mb,
                timeout=limits.timeout_s,
                tags=labels or None,
                client=client,
            )
        except sdk.exception.Error as e:
            raise SandboxError(f"Modal could not start a sandbox from {image}: {e}") from e
        started = ModalSandbox(self, sandbox)
        for path, ref in (mounts or {}).items():
            try:
                sandbox.mount_image(path, sdk.Image.from_id(ref, client=client))
            except sdk.exception.Error as e:
                started.close()
                raise SandboxError(f"Modal could not mount {ref} at {path}: {e}") from e
        return started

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
        if contexts:
            raise SandboxError("Modal's Dockerfile builder takes no named build contexts (a recipe's repos)")
        sdk = self.sdk
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "Dockerfile"
            path.write_text(dockerfile)
            try:
                image = sdk.Image.from_dockerfile(
                    str(path), context_dir=str(context or tmp), build_args=args, force_build=not cache
                )
                built = image.build(self.app())
            except sdk.exception.Error as e:
                raise SandboxError(f"Modal could not build the image: {e}") from e
        return Built(built.object_id, "")

    def check(self) -> None:
        try:
            self.client().hello()
        except Exception as e:  # refused credentials, or Modal unreachable
            raise SandboxError(f"Modal refused the organization's credentials, or is unreachable: {e}") from e
        if self.registry_secret:
            try:
                self.sdk.Secret.from_name(self.registry_secret, client=self.client()).hydrate(client=self.client())
            except self.sdk.exception.NotFoundError as e:
                raise SandboxError(
                    f"Modal has no Secret named {self.registry_secret!r} in the token's workspace, "
                    f"to pull the base image with: {e}"
                ) from e


class ModalSandbox:
    def __init__(self, provider: ModalProvider, sandbox):
        self._provider, self._sb = provider, sandbox
        self._closed = False

    def exec(self, command: str, *, timeout: int, env: dict[str, str] | None = None) -> Exec:
        return self._exec(["bash", "-c", command], timeout, env)

    def put(self, path: str, data: bytes, mode: int = 0o644) -> None:
        self._write(path, data)  # makes its folders
        self._sh('chmod "$1" "$2"', format(mode, "o"), path)

    def put_tar(self, directory: str, tar: bytes) -> None:
        part = self._scratch_file()
        self._write(part, tar)
        self._sh('mkdir -p "$1" && tar -x -f "$2" -C "$1"; s=$?; rm -f "$2"; exit $s', directory, part)

    def get_tar(self, directory: str) -> bytes:
        part = self._scratch_file()
        try:
            self._sh('mkdir -p "$(dirname "$2")" && tar -c -f "$2" -C "$1" .', directory, part)
            try:
                return self._sb.filesystem.read_bytes(part)
            except self._provider.sdk.exception.Error as e:
                raise SandboxError(f"Modal: reading {part}: {e}") from e
        finally:
            self._sh('rm -f "$1"', part)

    def stream(self, argv: list[str]) -> ModalStream:
        sdk = self._provider.sdk
        try:
            process = self._sb.exec(*argv, text=False, stderr=sdk.stream_type.StreamType.DEVNULL)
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

    def _write(self, path: str, data: bytes) -> None:
        try:
            self._sb.filesystem.write_bytes(data, path)
        except self._provider.sdk.exception.Error as e:
            raise SandboxError(f"Modal: writing {path}: {e}") from e

    def _exec(self, argv: list[str], timeout: int, env: dict[str, str] | None = None) -> Exec:
        try:
            process = self._sb.exec(*argv, timeout=timeout, env=env, workdir="/")
            out, err = process.stdout.read(), process.stderr.read()
            code = process.wait()
        except self._provider.sdk.exception.Error as e:
            raise SandboxError(f"Modal exec failed: {e}") from e
        return Exec(None if code == -1 else code, out, err)

    def _sh(self, script: str, *args: str) -> None:
        """One of the provider's own commands, its arguments as $1…"""
        result = self._exec(["bash", "-c", script, "tuneloop", *args], TRANSFER_TIMEOUT)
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
