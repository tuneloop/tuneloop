"""The host half of a Kubernetes snapshot: what `capture.sh` found in the pod
becomes one layer to append to the image it started from.

The pod sends two things: a tar of every path whose ctime is newer than its
start marker (GNU tar, no recursion), and the NUL-separated list of baseline
paths that are gone. Here the gone paths become OCI whiteouts appended to
that tar, and the result is gzipped. The whiteouts are made here, not in the
pod, so the rules for them are tested in Python rather than left to shell:

  - only the topmost gone path is whited out: `var/.wh.cache` hides all of
    `var/cache`, so nothing under it needs its own;
  - nothing goes under a path the layer replaces with a non-directory: a
    symlink or file that replaced a directory already hides what the
    directory held, and a whiteout through it would be an invalid layer.

The pod's tar goes in byte for byte up to its end-of-archive blocks, so the
owners, modes and long names GNU tar recorded are what the layer has. The
gzip has no timestamp or name, so the same capture is the same digest.
"""

from __future__ import annotations

import gzip
import hashlib
import io
import posixpath
import tarfile
from dataclasses import dataclass
from typing import BinaryIO


@dataclass(frozen=True)
class Layer:
    path: str     # the gzipped layer
    digest: str   # sha256 of the gzip: the blob's name in the manifest
    diff_id: str  # sha256 of the tar: the config's rootfs.diff_ids entry
    size: int     # bytes of the gzip


def parse_listing(data: bytes) -> list[str]:
    """Paths from `find -printf '%P\\0'`. Newlines are legal in a name."""
    return [p.decode("utf-8", "surrogateescape") for p in data.split(b"\0") if p]


def whiteouts(gone: list[str], replaced: set[str]) -> list[str]:
    """Whiteout entries for `gone`, given the paths the layer itself makes
    non-directories. A set, not a running prefix: in C order `var/cache c`
    sorts between `var/cache` and `var/cache/x`."""
    gone_set = set(gone)
    out = []
    for path in sorted(gone_set):
        parts = path.split("/")
        ancestors = ("/".join(parts[:i]) for i in range(1, len(parts)))
        if any(a in gone_set or a in replaced for a in ancestors):
            continue
        parent, name = posixpath.split(path)
        out.append(posixpath.join(parent, ".wh." + name))
    return out


class _Hashing:
    """A write-only file that hashes and counts what passes through."""

    def __init__(self, out: BinaryIO):
        self.out, self.sha, self.size = out, hashlib.sha256(), 0

    def write(self, data) -> int:
        self.sha.update(data)
        self.size += len(data)
        return self.out.write(data)

    def flush(self) -> None:
        self.out.flush()


def build_layer(tar_path: str, gone: list[str], out_path: str) -> Layer:
    """The capture's tar plus whiteouts for `gone`, gzipped into `out_path`."""
    end, replaced = _scan(tar_path)
    with open(out_path, "wb") as out:
        compressed = _Hashing(out)
        with gzip.GzipFile(filename="", mode="wb", fileobj=compressed, mtime=0, compresslevel=6) as gz:
            tar = _Hashing(gz)
            with open(tar_path, "rb") as src:
                _copy(src, tar, end)
            # Stream mode, so tarfile only writes: our headers, then the
            # end-of-archive blocks the pod's tar had.
            with tarfile.open(fileobj=tar, mode="w|", format=tarfile.GNU_FORMAT) as t:
                for name in whiteouts(gone, replaced):
                    info = tarfile.TarInfo(name)
                    info.mode, info.mtime = 0o644, 0
                    t.addfile(info, io.BytesIO(b""))
    return Layer(out_path, "sha256:" + compressed.sha.hexdigest(), "sha256:" + tar.sha.hexdigest(),
                 compressed.size)


def _scan(tar_path: str) -> tuple[int, set[str]]:
    """Where the tar's last member ends, and the names it makes
    non-directories."""
    replaced = set()
    try:
        with tarfile.open(tar_path, "r:") as t:
            for m in t:
                if not m.isdir():
                    replaced.add(m.name.removeprefix("./").strip("/"))
            return t.offset, replaced
    except tarfile.ReadError:
        # A zero-length file: tarfile wants at least one block.
        with open(tar_path, "rb") as f:
            if f.read(1):
                raise
        return 0, set()


def _copy(src: BinaryIO, dst, n: int) -> None:
    while n > 0:
        chunk = src.read(min(n, 1 << 20))
        if not chunk:
            raise ValueError("tar ended early")
        dst.write(chunk)
        n -= len(chunk)

