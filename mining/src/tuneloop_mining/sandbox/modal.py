"""The Modal provider: sandboxes on the organization's own Modal account
(docs/internal/session-analytics.md, E5).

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
Dockerfile alone); its reference is the built image's id. What its builder
does differently from BuildKit (checked on Modal 2026-11-19, AL-299):

  - a global `ARG` in `FROM` (`ARG BASE`, `FROM ${BASE}`) isn't filled in
    from the build args: the build stops there. So the provider writes the
    value in. An `ARG` inside a stage is filled as BuildKit fills it;
  - `RUN --mount` is skipped and the step run without it, so a step reading a
    bind mount's files reads nothing. Refused here, before the build;
  - only the files a `COPY` names are sent from the context;
  - a failed build's error names the image alone; its log, read here as it
    comes in, says what failed.

A registry image is pulled anonymously, or with `registry_secret` when the
organization names one: a Secret in its own Modal workspace, whose keys say
which registry it is for (AWS keys, or a role, for ECR; a service account for
GCP; a username and password otherwise). Its credentials never leave Modal.
`check()` makes sure it exists. It is for the organization's own base image
(`base_image`): a build whose one `FROM` is that image pulls it with the
Secret too (a recipe's, AL-299). Any other build pulls anonymously, a
multi-stage one always: Modal refuses a registry secret with more than one
`FROM`.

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
import re
import secrets
import tempfile
import time
from pathlib import Path
from typing import Any

from .base import Built, Exec, Limits, SandboxError

APP = "tuneloop-snapshots"
SNAPSHOT_TIMEOUT = 1800
TRANSFER_TIMEOUT = 600
BUILD_LOG = 8  # the lines of a failed build's log its error keeps, as Docker's does
LOG_TRIES, LOG_WAIT_S = 15, 2.0  # a failed build's log comes in over a few seconds: read until its end is in
ENDED = "Terminating task due to error"  # the builder's last line of a failed build
_sleep = time.sleep

_GLOBAL_ARG = re.compile(r"^\s*ARG\s+([A-Za-z_]\w*)(?:=(\S*))?\s*$", re.IGNORECASE)
_FROM = re.compile(r"^\s*FROM\s+(?:--\S+\s+)*(\S+)", re.IGNORECASE)
_VARIABLE = re.compile(r"\$\{(\w+)\}|\$(\w+)")
_MOUNT = re.compile(r"^\s*RUN\s+(?:--\S+\s+)*--mount=", re.IGNORECASE | re.MULTILINE)


def from_filled(dockerfile: str, args: dict[str, str]) -> str:
    """The Dockerfile with its global ARGs (those above the first `FROM`) written into its `FROM` lines, from the
    build args or the ARG's default, and left out. One with neither is left as it is."""
    values, out, head = {}, [], True
    for line in dockerfile.splitlines(keepends=True):
        if head and (m := _GLOBAL_ARG.match(line)):
            values[m.group(1)] = args.get(m.group(1), m.group(2))
            continue
        if m := _FROM.match(line):
            head = False
            image = _VARIABLE.sub(lambda v: values.get(v.group(1) or v.group(2)) or v.group(0), m.group(1))
            line = line[: m.start(1)] + image + line[m.end(1) :]
        out.append(line)
    return "".join(out)


class ModalProvider:
    name = "modal"

    def __init__(
        self,
        token_id: str,
        token_secret: str,
        *,
        registry_secret: str | None = None,
        base_image: str | None = None,
        sdk: Any = None,
        scratch: str = "/tmp",
    ):
        if not token_id or not token_secret:
            raise SandboxError("Modal needs the organization's token id and secret")
        self._token = (token_id, token_secret)
        self.registry_secret = registry_secret
        self.base_image = base_image  # the organization's own, which `registry_secret` pulls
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
        if _MOUNT.search(dockerfile):
            raise SandboxError(
                "Modal's Dockerfile builder skips `RUN --mount` and runs the step without the mount: "
                "on Modal, no step can read files through one"
            )
        if contexts:
            raise SandboxError("Modal's Dockerfile builder takes no named build contexts (a recipe's repos)")
        sdk = self.sdk
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "Dockerfile"
            filled = from_filled(dockerfile, args)
            path.write_text(filled)
            try:
                image = sdk.Image.from_dockerfile(
                    str(path),
                    context_dir=str(context or tmp),
                    build_args=args,
                    force_build=not cache,
                    registry_secret=self._secret_for(filled),
                )
                built = image.build(self.app())
            except sdk.exception.Error as e:
                raise SandboxError(f"Modal could not build the image: {self._why(e)}") from e
        return Built(built.object_id, "")

    def _secret_for(self, dockerfile: str):
        """The registry Secret to pull a build's base with: the organization's, when the build's one `FROM` is the
        image it is for; None otherwise."""
        froms = [m.group(1) for line in dockerfile.splitlines() if (m := _FROM.match(line))]
        if not self.registry_secret or not self.base_image or froms != [self.base_image]:
            return None
        return self.sdk.Secret.from_name(self.registry_secret, client=self.client())

    def _why(self, e: Exception) -> str:
        """A failed build's error line, then the last BUILD_LOG lines of its log; Modal's own error with no log."""
        image_id = getattr(e, "image_id", None)
        lines = self._build_log(image_id) if image_id else []
        if not lines:
            return str(e)
        error = [line for line in lines if line.startswith(ENDED)]
        return " | ".join(error + [line for line in lines[-BUILD_LOG:] if line not in error])

    def _build_log(self, image_id: str) -> list[str]:
        """A failed build's log, read again until its last line is in: it comes in as the build ends."""
        lines: list[str] = []
        for _ in range(LOG_TRIES):
            try:
                image = self.sdk.Image.from_id(image_id, client=self.client())
                entries = image.logs.fetch(layers=None)
                lines = [part.strip() for e in entries for part in e.message.splitlines() if part.strip()]
            except Exception:  # its log unreadable: the build's own error is said
                return lines
            if any(line.startswith(ENDED) for line in lines):
                return lines
            _sleep(LOG_WAIT_S)
        return lines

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
