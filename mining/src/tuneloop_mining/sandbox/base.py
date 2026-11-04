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
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol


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


class SandboxError(Exception):
    """The provider failed: it would not start, answer or snapshot. Not a
    command's own failure, which is an `Exec` with its exit code."""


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
        self, image: str, *, network: bool = False, limits: Limits = Limits(), labels: dict[str, str] | None = None
    ) -> Sandbox:
        """A sandbox from `image`: a registry reference, or one of this
        provider's own snapshots."""
        ...

    def check(self) -> None:
        """Raise `SandboxError` with a reason a person can act on when the
        provider can't be used: credentials refused, cluster unreachable."""
        ...


@dataclass
class Recorded:
    """A fake sandbox for tests of the code above providers: commands answer
    from `answers` (first match by substring), files land in `files`."""

    answers: list[tuple[str, Exec]] = field(default_factory=list)
    files: dict[str, bytes] = field(default_factory=dict)
    commands: list[str] = field(default_factory=list)
    snapshots: int = 0
    closed: bool = False

    def exec(self, command: str, *, timeout: int, env: dict[str, str] | None = None) -> Exec:
        self.commands.append(command)
        return next((e for key, e in self.answers if key in command), Exec(0, "", ""))

    def put(self, path: str, data: bytes, mode: int = 0o644) -> None:
        self.files[path] = data

    def put_tar(self, directory: str, tar: bytes) -> None:
        self.files[directory.rstrip("/") + "/<tar>"] = tar

    def get_tar(self, directory: str) -> bytes:
        return self.files.get(directory.rstrip("/") + "/<tar>", b"")

    def snapshot(self) -> str:
        self.snapshots += 1
        return f"recorded-{self.snapshots}"

    def close(self) -> None:
        self.closed = True
