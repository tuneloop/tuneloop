"""The sandbox's half of the relay (docs/internal/task-replay.md §5.1):
`python3 -m tuneloop_mining.replay.relay_server`, started by the worker in
the candidate's own container through the provider's exec, and held open for
the life of a cell.

The sandbox has no network. What it asks of the world comes here instead,
over HTTP on loopback, and each request becomes a frame on stdout
(`frames.py`), which the worker reads and answers on stdin, part by part, so
a streamed answer streams.

Two listeners, and the one a call came in on is its source:
  --port      the harness's model calls (`ANTHROPIC_BASE_URL` and the like),
              which the worker sends on to the gateway
  --env-port  the hook's and the MCP stub's (`/decide`, `/read`, `/call`),
              which the worker answers from the cell's environment agent
The worker decides what each source may ask for: a model call on the
environment's port is refused, so the candidate's spend is always its own.

Once both listen, a `ready` frame says so. HTTP/1.1 with keep-alive. A
request's body is read whole (Content-Length or chunked); a response goes
back chunked. The server exits when its stdin closes: the worker is gone,
and so is every caller's model.

Stdlib only, on the image's python3: nothing of the worker's is in the
sandbox but this file and `frames.py`.
"""

from __future__ import annotations

import argparse
import asyncio
import itertools
import json
import sys
import threading
from http import HTTPStatus

from . import frames

HEARTBEAT_S = 15.0
MAX_HEAD = 64 * 1024
HOP = {
    "connection",
    "keep-alive",
    "transfer-encoding",
    "content-length",
    "content-encoding",
    "proxy-connection",
    "te",
    "trailer",
    "upgrade",
}


class Server:
    def __init__(self, out):
        self._out = out  # a binary file: frames go to the worker
        self._lock = threading.Lock()
        self._ids = itertools.count(1)
        self._waiting: dict[int, asyncio.Queue] = {}
        self.loop: asyncio.AbstractEventLoop | None = None
        self.closed = asyncio.Event()

    # -- to the worker -----------------------------------------------------------

    def send(self, header: dict, body: bytes = b"") -> None:
        data = memoryview(frames.encode(header, body))
        with self._lock:
            try:
                # stdout is raw (`python3 -u`): a write may take only part of what it is given, and says how much. A
                # gVisor sandbox's exec takes 64 KiB at most, often 32: what isn't written again is lost, and the
                # worker reads the frames after it out of step.
                while data:
                    data = data[self._out.write(data) :]
                self._out.flush()
            except (BrokenPipeError, ValueError, OSError):
                self.loop.call_soon_threadsafe(self.closed.set)

    # -- from the worker ---------------------------------------------------------

    def read_stdin(self, stdin) -> None:
        """A thread: frames from the worker, handed to whichever call they answer."""
        reader = frames.Reader()
        try:
            while chunk := stdin.read1(65536):
                for header, body in reader.feed(chunk):
                    q = self._waiting.get(header.get("id"))
                    if q is not None:
                        self.loop.call_soon_threadsafe(q.put_nowait, (header, body))
        except (OSError, frames.FrameError) as e:
            print(f"relay: stdin: {e}", file=sys.stderr, flush=True)
        self.loop.call_soon_threadsafe(self.closed.set)

    async def heartbeat(self) -> None:
        while not self.closed.is_set():
            self.send({"t": "ping"})
            try:
                await asyncio.wait_for(self.closed.wait(), HEARTBEAT_S)
            except TimeoutError:
                pass

    # -- the callers -------------------------------------------------------------

    def serving(self, source: str):
        async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            try:
                while not self.closed.is_set():
                    request = await read_request(reader)
                    if request is None:
                        break
                    keep = await self.answer(source, request, writer)
                    if not keep:
                        break
            except (ConnectionError, asyncio.IncompleteReadError, ValueError):
                pass
            finally:
                writer.close()

        return handle

    async def answer(self, source: str, request: tuple, writer: asyncio.StreamWriter) -> bool:
        method, path, headers, body, keep = request
        rid = next(self._ids)
        q: asyncio.Queue = asyncio.Queue()
        self._waiting[rid] = q
        self.send({"t": "req", "id": rid, "src": source, "method": method, "path": path, "headers": headers}, body)
        started = False
        try:
            while True:
                header, data = await q.get()
                kind = header.get("t")
                if kind == "head":
                    started = True
                    reason = _reason(header["status"])
                    lines = [f"HTTP/1.1 {header['status']} {reason}"]
                    lines += [f"{k}: {v}" for k, v in header.get("headers") or [] if k.lower() not in HOP]
                    lines += ["transfer-encoding: chunked", f"connection: {'keep-alive' if keep else 'close'}"]
                    writer.write(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1"))
                    await writer.drain()
                elif kind == "data" and data:
                    writer.write(b"%x\r\n%s\r\n" % (len(data), data))
                    await writer.drain()
                elif kind == "end":
                    writer.write(b"0\r\n\r\n")
                    await writer.drain()
                    return keep
                elif kind == "error":
                    if started:
                        return False  # the answer broke off: the caller sees the connection close
                    text = json.dumps(
                        {
                            "type": "error",
                            "error": {"type": "api_error", "message": header.get("message") or "relay error"},
                        }
                    )
                    writer.write(
                        f"HTTP/1.1 502 Bad Gateway\r\ncontent-type: application/json\r\n"
                        f"content-length: {len(text)}\r\nconnection: close\r\n\r\n{text}".encode()
                    )
                    await writer.drain()
                    return False
        except (ConnectionError, asyncio.CancelledError):
            self.send({"t": "cancel", "id": rid})
            raise
        finally:
            self._waiting.pop(rid, None)


def _reason(status: int) -> str:
    try:
        return HTTPStatus(status).phrase
    except ValueError:
        return "Status"


async def read_request(reader: asyncio.StreamReader):
    """(method, path, headers, body, keep-alive), or None once the caller is done."""
    line = await reader.readline()
    if not line:
        return None
    try:
        method, path, version = line.decode("latin-1").split()
    except ValueError:
        raise ValueError("not an HTTP request line") from None
    headers, size = [], len(line)
    while True:
        h = await reader.readline()
        size += len(h)
        if size > MAX_HEAD:
            raise ValueError("request head too large")
        if h in (b"\r\n", b"\n", b""):
            break
        name, _, value = h.decode("latin-1").partition(":")
        headers.append([name.strip(), value.strip()])
    names = {k.lower(): v for k, v in headers}
    if "chunked" in names.get("transfer-encoding", "").lower():
        body = bytearray()
        while True:
            n = int((await reader.readline()).split(b";")[0].strip() or b"0", 16)
            if n == 0:
                while (await reader.readline()) not in (b"\r\n", b"\n", b""):
                    pass  # trailers
                break
            body += await reader.readexactly(n)
            await reader.readexactly(2)
        body = bytes(body)
    else:
        body = await reader.readexactly(int(names.get("content-length") or 0))
    conn = names.get("connection", "").lower()
    keep = conn != "close" if version == "HTTP/1.1" else conn == "keep-alive"
    return method, path, [h for h in headers if h[0].lower() not in HOP], body, keep


async def serve(host: str, port: int, env_port: int) -> None:
    server = Server(sys.stdout.buffer)
    server.loop = asyncio.get_running_loop()
    threading.Thread(target=server.read_stdin, args=(sys.stdin.buffer,), daemon=True).start()
    listeners = [
        await asyncio.start_server(server.serving("harness"), host, port),
        await asyncio.start_server(server.serving("environment"), host, env_port),
    ]
    server.send({"t": "ready"})
    beat = asyncio.create_task(server.heartbeat())
    await server.closed.wait()
    beat.cancel()
    for listener in listeners:
        listener.close()


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8081)
    p.add_argument("--env-port", type=int, default=8080)
    args = p.parse_args(argv)
    asyncio.run(serve(args.host, args.port, args.env_port))


if __name__ == "__main__":
    main()
