"""The gateway's blob store, from Python: snapshot state files and reference
patches go where request bodies do.

The layout is `crates/core/src/blob.rs`'s, so either side reads the other's: a
blob is named by the sha256 of its bytes and kept zstd-compressed, at
`<root>/<2 hex>/<62 hex>.zst` on disk or `<prefix>/<2 hex>/<62 hex>.zst` in
S3. S3 when `BLOB_S3_BUCKET` is set (prefix `BLOB_S3_PREFIX`, default
`blobs`), as the gateway decides; otherwise `ROUTER_BLOB_DIR` (default
`blobs`).
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
from typing import Protocol

import zstandard


class Blobs(Protocol):
    def put(self, data: bytes) -> str: ...

    def get(self, ref: str) -> bytes: ...

    def save(self, ref: str, path: Path) -> None:
        """The blob's bytes, decompressed into `path` as they stream: for one too big to hold (a repo's bundle)."""
        ...


def _compress(data: bytes) -> bytes:
    return zstandard.ZstdCompressor(level=3).compress(data)


def _decompress(frame: bytes) -> bytes:
    # A stream read: the gateway's frames don't record their size.
    return zstandard.ZstdDecompressor().stream_reader(frame).read()


def _decompress_into(frame, path: Path) -> None:
    part = Path(path).with_name(Path(path).name + ".part")
    with open(part, "wb") as out:
        zstandard.ZstdDecompressor().copy_stream(frame, out)
    part.replace(path)


def s3_key(prefix: str, ref: str) -> str:
    return f"{prefix}/{ref[:2]}/{ref[2:]}.zst"


class LocalBlobs:
    def __init__(self, root: Path | str):
        self.root = Path(root)

    def _path(self, ref: str) -> Path:
        return self.root / ref[:2] / f"{ref[2:]}.zst"

    def put(self, data: bytes) -> str:
        ref = hashlib.sha256(data).hexdigest()
        path = self._path(ref)
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            part = path.with_suffix(".part")
            part.write_bytes(_compress(data))
            part.replace(path)
        return ref

    def get(self, ref: str) -> bytes:
        return _decompress(self._path(ref).read_bytes())

    def save(self, ref: str, path: Path) -> None:
        with open(self._path(ref), "rb") as frame:
            _decompress_into(frame, path)


class S3Blobs:
    def __init__(self, bucket: str, prefix: str = "blobs", client=None):
        import boto3

        self.bucket, self.prefix = bucket, prefix
        self.client = client or boto3.client("s3")

    def put(self, data: bytes) -> str:
        ref = hashlib.sha256(data).hexdigest()
        key = s3_key(self.prefix, ref)
        try:
            self.client.head_object(Bucket=self.bucket, Key=key)
        except self.client.exceptions.ClientError:
            self.client.put_object(Bucket=self.bucket, Key=key, Body=_compress(data))
        return ref

    def get(self, ref: str) -> bytes:
        body = self.client.get_object(Bucket=self.bucket, Key=s3_key(self.prefix, ref))["Body"].read()
        return _decompress(body)

    def save(self, ref: str, path: Path) -> None:
        _decompress_into(self.client.get_object(Bucket=self.bucket, Key=s3_key(self.prefix, ref))["Body"], path)


def from_env() -> Blobs:
    bucket = os.environ.get("BLOB_S3_BUCKET")
    if bucket:
        return S3Blobs(bucket, os.environ.get("BLOB_S3_PREFIX", "blobs"))
    return LocalBlobs(os.environ.get("ROUTER_BLOB_DIR", "blobs"))
