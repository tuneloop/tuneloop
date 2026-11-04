"""What the pipeline asks of a sandbox provider (docs/session-analytics.md, E5).

A provider starts sandboxes from an image reference and snapshots one into a
new reference. References are the provider's own and opaque to everyone else:

  kubernetes   an image in the deployment's registry, by digest
               (`<registry>/<repo>@sha256:…`); a snapshot is a layer appended
               to the image the sandbox started from, pushed there
  docker       a local image id (`sha256:…`); a snapshot is `docker commit`
  modal        a registry image to start from, or a Modal image id (`im-…`);
               a snapshot is `snapshot_filesystem`, kept with no expiry

A sandbox runs as root, from the image's filesystem, with no network unless
`network` is asked for. Commands run through `bash -c`.

A sandbox may have a sidecar (docs/task-replay.md §5.1): a second container
from an image of its own, which the sandbox's own container (`main`) reaches
at `sidecar_host` and nothing else does. Neither reaches anything outside the
sandbox. Every call that touches a container takes `container`, `main` unless
said; `stream` holds a command open, its stdin and stdout piped to the caller,
which is how the worker carries a cell's model calls.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from collections.abc import Iterator
from typing import Literal, Protocol

Container = Literal["main", "sidecar"]


@dataclass(frozen=True)
class Limits:
    cpu: float = 2.0
    memory_mb: int = 8192
    # The sandbox's whole life; it is gone after this even if never closed.
    timeout_s: int = 3 * 3600


@dataclass(frozen=True)
class Exec:
    code: int | None  # None: it timed out
    stdout: str
    stderr: str


@dataclass(frozen=True)
class Sidecar:
    """A second container beside a sandbox's own. It runs `command` (idle by
    default: what it serves is started in it later, by exec or stream), and
    the sandbox's own container reaches it by `name`."""
    image: str
    command: tuple[str, ...] = ("sleep", "infinity")
    name: str = "env"


class Stream(Protocol):
    """A command held open: what is sent is its stdin, `chunks` its stdout,
    ending when it does. `close` ends its stdin."""

    def send(self, data: bytes) -> None: ...

    def chunks(self) -> Iterator[bytes]: ...

    def close(self) -> None: ...


class SandboxError(Exception):
    """The provider failed: it would not start, answer or snapshot. Not a
    command's own failure, which is an `Exec` with its exit code."""


class Sandbox(Protocol):
    # Where `main` reaches the sidecar; None when it has none.
    sidecar_host: str | None

    def exec(self, command: str, *, timeout: int, env: dict[str, str] | None = None,
             container: Container = "main") -> Exec:
        """`bash -c command`, as root, from `/`."""
        ...

    def put(self, path: str, data: bytes, mode: int = 0o644, *, container: Container = "main") -> None:
        """Write a file, making its folders."""
        ...

    def put_tar(self, directory: str, tar: bytes, *, container: Container = "main") -> None:
        """Unpack a tar into `directory`, making it."""
        ...

    def get_tar(self, directory: str, *, container: Container = "main") -> bytes:
        """A tar of `directory`'s contents, paths relative to it."""
        ...

    def stream(self, argv: list[str], *, container: Container = "sidecar") -> Stream:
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

    def start(self, image: str, *, network: bool = False, limits: Limits = Limits(),
              labels: dict[str, str] | None = None, sidecar: Sidecar | None = None) -> Sandbox:
        """A sandbox from `image`: a registry reference, or one of this
        provider's own snapshots. With a sidecar it has no network of its own:
        `network` must be False."""
        ...

    def check(self) -> None:
        """Raise `SandboxError` with a reason a person can act on when the
        provider can't be used: credentials refused, cluster unreachable."""
        ...


@dataclass
class Recorded:
    """A fake sandbox for tests of the code above providers: commands answer
    from `answers` (first match by substring), files land in `files`. What
    touched the sidecar is keyed `sidecar:<…>`. A stream is `streams`'s next,
    as given."""

    answers: list[tuple[str, Exec]] = field(default_factory=list)
    files: dict[str, bytes] = field(default_factory=dict)
    commands: list[str] = field(default_factory=list)
    streams: list = field(default_factory=list)
    opened: list[tuple[str, list[str]]] = field(default_factory=list)
    snapshots: int = 0
    closed: bool = False
    sidecar_host: str | None = "env"

    @staticmethod
    def _key(container: Container, key: str) -> str:
        return key if container == "main" else f"{container}:{key}"

    def exec(self, command: str, *, timeout: int, env: dict[str, str] | None = None,
             container: Container = "main") -> Exec:
        self.commands.append(self._key(container, command))
        return next((e for key, e in self.answers if key in command), Exec(0, "", ""))

    def put(self, path: str, data: bytes, mode: int = 0o644, *, container: Container = "main") -> None:
        self.files[self._key(container, path)] = data

    def put_tar(self, directory: str, tar: bytes, *, container: Container = "main") -> None:
        self.files[self._key(container, directory.rstrip("/") + "/<tar>")] = tar

    def get_tar(self, directory: str, *, container: Container = "main") -> bytes:
        return self.files.get(self._key(container, directory.rstrip("/") + "/<tar>"), b"")

    def stream(self, argv: list[str], *, container: Container = "sidecar") -> Stream:
        self.opened.append((container, list(argv)))
        return self.streams.pop(0)

    def snapshot(self) -> str:
        self.snapshots += 1
        return f"recorded-{self.snapshots}"

    def close(self) -> None:
        self.closed = True
