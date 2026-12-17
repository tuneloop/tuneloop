"""The relay's frames (docs/internal/task-replay.md §5.1): what the relay server in a
cell's sandbox and the worker send each other over one exec stream.

A frame is a header and a body, each length-prefixed:

    u32 header length | header (JSON) | u32 body length | body (raw bytes)

Lengths are big-endian. The body is raw, so a request or a chunk of a
response crosses as it is, with no encoding to inflate it. The kinds:

  sandbox → worker
    ready   {}: both listeners are up
    req     {id, src, method, path, headers: [[name, value], …]}, body: the request's;
            src is the listener it came in on, `harness` or `environment`
    cancel  {id}: the caller hung up
  worker → sandbox
    head    {id, status, headers}
    data    {id}, body: the next part of the response
    end     {id}
    error   {id, message}: no answer, or the answer broke off
  either way
    ping    {}: the stream is alive

Stdlib only: the relay server imports it too, in the sandbox.
"""

from __future__ import annotations

import json
import struct

LIMIT = 64 * 1024 * 1024  # one request's body, at most: a long session's history is about 1 MB
_U32 = struct.Struct(">I")


class FrameError(Exception):
    """The stream holds something that isn't a frame, or one too large to read."""


def encode(header: dict, body: bytes = b"") -> bytes:
    head = json.dumps(header, separators=(",", ":")).encode()
    return _U32.pack(len(head)) + head + _U32.pack(len(body)) + body


class Reader:
    """Frames out of a stream's bytes, however they are cut."""

    def __init__(self, limit: int = LIMIT):
        self.limit = limit
        self._buf = bytearray()

    def feed(self, data: bytes) -> list[tuple[dict, bytes]]:
        self._buf += data
        out = []
        while True:
            frame = self._next()
            if frame is None:
                return out
            out.append(frame)

    def _next(self) -> tuple[dict, bytes] | None:
        buf = self._buf
        if len(buf) < 4:
            return None
        (n,) = _U32.unpack_from(buf, 0)
        if n > self.limit:
            raise FrameError(f"a frame header of {n} bytes")
        if len(buf) < 8 + n:
            return None
        (m,) = _U32.unpack_from(buf, 4 + n)
        if m > self.limit:
            raise FrameError(f"a frame body of {m} bytes")
        if len(buf) < 8 + n + m:
            return None
        try:
            header = json.loads(bytes(buf[4 : 4 + n]))
        except ValueError:
            raise FrameError("a frame header that is not JSON") from None
        body = bytes(buf[8 + n : 8 + n + m])
        del buf[: 8 + n + m]
        return header, body
