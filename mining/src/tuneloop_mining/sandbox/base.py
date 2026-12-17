"""What the pipeline asks of a sandbox provider (docs/internal/session-analytics.md, E5).

A provider starts sandboxes from an image reference and snapshots one into a
new reference. References are the provider's own and opaque to everyone else:

  kubernetes   an image in the deployment's registry, by digest
               (`<registry>/<repo>@sha256:…`); a snapshot is a layer appended
               to the image the sandbox started from, pushed there
  docker       a local image id (`sha256:…`), or a built image's name
               (`tuneloop-<kind>:<short id>`); a snapshot is `docker commit`
  modal        a registry image to start from, or a Modal image id (`im-…`);
               a snapshot is `snapshot_filesystem`, kept with no expiry

A sandbox runs as root, from the image's filesystem, with no network unless
`network` is asked for, and with other images mounted read-only at paths of
their own when `mounts` asks (the harness image, AL-284: an image mount on
Docker, `mount_image` on Modal, an image volume on Kubernetes). A provider also builds an image from a Dockerfile (`build`),
with a context folder when one is given. One whose `snapshots_by_build` is
true makes a session's snapshot as a build rather than in a sandbox it then
snapshots (`image.session_snapshot`; Docker's BuildKit, AL-285). Commands run through `bash -c`. `stream` holds a
command open, its stdin and stdout piped to the caller, over the provider's
own exec channel, so it works in a sandbox with no network: that is how a
replay cell's model calls reach the worker (docs/internal/task-replay.md §5.1).
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

# The label a sandbox that makes an image carries, or a build, saying what the
# image will be: `session-snapshot`, `task-snapshot` or `harness-image`. The
# Docker provider names the images it commits or builds after it.
KIND = "tuneloop.dev/kind"


@dataclass(frozen=True)
class Limits:
    cpu: float = 2.0
    memory_mb: int = 8192
    # The sandbox's whole life; it is gone after this even if never closed.
    timeout_s: int = 3 * 3600


@dataclass(frozen=True)
class Built:
    ref: str  # the provider's reference to the image
    log: str  # what the build printed, its steps' output among it ('' when the provider gives none)


@dataclass(frozen=True)
class Exec:
    code: int | None  # None: it timed out
    stdout: str
    stderr: str


class Stream(Protocol):
    """A command held open: what is sent is its stdin, `chunks` its stdout,
    ending when it does. `close` ends its stdin."""

    def send(self, data: bytes) -> None: ...

    def chunks(self) -> Iterator[bytes]: ...

    def close(self) -> None: ...


class SandboxError(Exception):
    """The provider failed: it would not start, answer or snapshot. Not a
    command's own failure, which is an `Exec` with its exit code."""


class SandboxUnavailable(SandboxError):
    """The provider didn't answer a call in its time (AL-291): nothing the work did, so the work is handed back
    without spending an attempt, to be tried again from the start."""


class Sandbox(Protocol):
    def exec(self, command: str, *, timeout: int, env: dict[str, str] | None = None) -> Exec:
        """`bash -c command`, as root, from `/`."""
        ...

    def put(self, path: str, data: bytes, mode: int = 0o644) -> None:
        """Write a file, making its folders."""
        ...

    def put_tar(self, directory: str, tar: bytes) -> None:
        """Unpack a tar into `directory`, making it."""
        ...

    def get_tar(self, directory: str) -> bytes:
        """A tar of `directory`'s contents, paths relative to it."""
        ...

    def stream(self, argv: list[str]) -> Stream:
        """`argv` held open, its stdin and stdout piped to the caller, its
        stderr dropped. It lives until it exits or the stream is closed."""
        ...

    def snapshot(self) -> str:
        """A reference to a new image of the filesystem as it is now. The
        sandbox keeps running."""
        ...

    def close(self) -> None:
        """Stop it and free what it held. Safe to call twice."""
        ...


class Provider(Protocol):
    name: str

    def start(
        self,
        image: str,
        *,
        network: bool = False,
        limits: Limits = Limits(),
        labels: dict[str, str] | None = None,
        mounts: dict[str, str] | None = None,
    ) -> Sandbox:
        """A sandbox from `image`: a registry reference, or one of this
        provider's own snapshots or builds. `mounts`: {path: an image of this
        provider's own}, each image's filesystem at its path, read-only."""
        ...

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
        """A new image built from `dockerfile` and its build arguments, from
        `context` (none: nothing to read) and the named build contexts
        `contexts` (`--build-context`), using the build cache unless told
        not to, within `timeout` seconds. A failed build is a `SandboxError`
        with the end of its log."""
        ...

    def check(self) -> None:
        """Raise `SandboxError` with a reason a person can act on when the
        provider can't be used: credentials refused, cluster unreachable."""
        ...


@dataclass
class Recorded:
    """A fake sandbox for tests of the code above providers: commands answer
    from `answers` (first match by substring), files land in `files`. A
    stream is `streams`'s next, as given."""

    answers: list[tuple[str, Exec]] = field(default_factory=list)
    files: dict[str, bytes] = field(default_factory=dict)
    commands: list[str] = field(default_factory=list)
    envs: list[dict[str, str] | None] = field(default_factory=list)
    streams: list = field(default_factory=list)
    opened: list[list[str]] = field(default_factory=list)
    snapshots: int = 0
    closed: bool = False

    def exec(self, command: str, *, timeout: int, env: dict[str, str] | None = None) -> Exec:
        self.commands.append(command)
        self.envs.append(env)
        return next((e for key, e in self.answers if key in command), Exec(0, "", ""))

    def put(self, path: str, data: bytes, mode: int = 0o644) -> None:
        self.files[path] = data

    def put_tar(self, directory: str, tar: bytes) -> None:
        self.files[directory.rstrip("/") + "/<tar>"] = tar

    def get_tar(self, directory: str) -> bytes:
        return self.files.get(directory.rstrip("/") + "/<tar>", b"")

    def stream(self, argv: list[str]) -> Stream:
        self.opened.append(list(argv))
        return self.streams.pop(0)

    def snapshot(self) -> str:
        self.snapshots += 1
        return f"recorded-{self.snapshots}"

    def close(self) -> None:
        self.closed = True
