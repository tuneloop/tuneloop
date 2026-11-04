"""The worker's half of the relay (docs/task-replay.md §5.1).

For the life of a cell the worker holds an exec open into the sidecar, running
`relay_server`. Every model call made in the sandbox arrives on it as a frame
(`frames.py`); the worker sends it to the gateway at its own URL, which no
sandbox needs to reach, and streams the answer back the same way.

What a call carries to the gateway is decided here, never by the sandbox:
  - the organization's Mining key, as `x-tuneloop-key`; the sandbox's own
    credentials (placeholders) are dropped, and so is every `x-tuneloop-*`
    header it sent;
  - `x-tuneloop-synthetic: replay` (docs/synthetic-traffic.md);
  - `x-tuneloop-replay-cell: <cell>/<part>`, from `tag`, by the listener the
    call came in on: `harness` or `environment`. Read as each call arrives,
    so the cell can move it on from one agent run to the next.
Everything else passes through: the harness's session headers too, so the
gateway sees the candidate's session as it sees any.

The stream is the provider's: anything with `send(bytes)`, `chunks()` (an
iterator of bytes, ending when the stream does) and `close()`. `PipeStream`
is one over a local subprocess's pipes.
"""

from __future__ import annotations

import json
import subprocess
import threading
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from typing import Protocol

import requests

from . import frames

SYNTHETIC = "replay"
HEARTBEAT_S = 15.0
READ = 64 * 1024
# Not passed on: hop-by-hop, and how the body was framed, which `requests` decides again.
HOP = {"host", "connection", "keep-alive", "transfer-encoding", "content-length", "proxy-connection",
       "proxy-authorization", "te", "trailer", "upgrade", "accept-encoding"}
# The sandbox's credentials: placeholders the harness needs to start, never the key.
CREDENTIALS = {"authorization", "x-api-key", "api-key"}
# Not passed back: hop-by-hop, and an encoding `read1` has already undone.
HOP_BACK = {"connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding"}


class Stream(Protocol):
    def send(self, data: bytes) -> None: ...

    def chunks(self) -> Iterator[bytes]: ...

    def close(self) -> None: ...


class PipeStream:
    """A stream over a local subprocess's stdin and stdout."""

    def __init__(self, proc: subprocess.Popen):
        self.proc = proc

    def send(self, data: bytes) -> None:
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def chunks(self) -> Iterator[bytes]:
        while chunk := self.proc.stdout.read1(READ):
            yield chunk

    def close(self) -> None:
        try:
            self.proc.stdin.close()
        except OSError:
            pass


class Relay:
    def __init__(self, stream: Stream, gateway_url: str, key: str, tag: Callable[[str], str], *,
                 workers: int = 32, heartbeat_s: float = HEARTBEAT_S, timeout: float = 1800):
        self.stream, self.gateway, self.key, self.tag = stream, gateway_url.rstrip("/"), key, tag
        self.heartbeat_s, self.timeout = heartbeat_s, timeout
        # Each call relayed: its source, part, path, model and status, for the cell's record.
        self.calls: list[dict] = []
        self.broken: str | None = None  # why the stream ended, when it ended under the cell
        self._send_lock = threading.Lock()
        self._cancelled: set[int] = set()
        self._pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="relay")
        self._http = requests.Session()
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []

    def start(self) -> Relay:
        for target in (self._read, self._beat):
            t = threading.Thread(target=target, daemon=True)
            t.start()
            self._threads.append(t)
        return self

    def close(self) -> None:
        self._stop.set()
        self.stream.close()
        self._pool.shutdown(wait=False, cancel_futures=True)
        for t in self._threads:
            t.join(5)

    # -- the stream ----------------------------------------------------------------

    def _send(self, header: dict, body: bytes = b"") -> None:
        data = frames.encode(header, body)
        with self._send_lock:
            if not self._stop.is_set():
                self.stream.send(data)

    def _read(self) -> None:
        reader = frames.Reader()
        try:
            for chunk in self.stream.chunks():
                for header, body in reader.feed(chunk):
                    kind = header.get("t")
                    if kind == "req":
                        self._pool.submit(self._forward, header, body)
                    elif kind == "cancel":
                        self._cancelled.add(header.get("id"))
        except (OSError, ValueError, frames.FrameError) as e:
            self.broken = f"{type(e).__name__}: {e}"
        if not self._stop.is_set() and self.broken is None:
            self.broken = "the relay's stream closed"

    def _beat(self) -> None:
        while not self._stop.wait(self.heartbeat_s):
            try:
                self._send({"t": "ping"})
            except OSError as e:
                self.broken = f"{type(e).__name__}: {e}"
                return

    # -- one call ------------------------------------------------------------------

    def _forward(self, header: dict, body: bytes) -> None:
        rid, source = header["id"], header.get("src") or "harness"
        part = self.tag(source)
        call = {"source": source, "part": part, "path": header.get("path"), "model": _model(body), "status": None}
        self.calls.append(call)
        headers = {k: v for k, v in header.get("headers") or []
                   if k.lower() not in HOP and k.lower() not in CREDENTIALS and not k.lower().startswith("x-tuneloop-")}
        headers |= {"x-tuneloop-key": self.key, "x-tuneloop-synthetic": SYNTHETIC, "x-tuneloop-replay-cell": part}
        try:
            r = self._http.request(header.get("method") or "POST", self.gateway + (header.get("path") or "/"),
                                   data=body, headers=headers, stream=True, timeout=(30, self.timeout))
        except requests.RequestException as e:
            call["status"] = 502
            self._send({"t": "error", "id": rid, "message": f"the gateway did not answer: {type(e).__name__}"})
            return
        call["status"] = r.status_code
        try:
            back = [[k, v] for k, v in r.headers.items() if k.lower() not in HOP_BACK]
            self._send({"t": "head", "id": rid, "status": r.status_code, "headers": back})
            while rid not in self._cancelled and not self._stop.is_set():
                data = r.raw.read1(READ, decode_content=True)
                if not data:
                    break
                self._send({"t": "data", "id": rid}, data)
            self._send({"t": "end", "id": rid})
        except (requests.RequestException, OSError, ValueError) as e:
            call["error"] = f"{type(e).__name__}: {e}"
            try:
                self._send({"t": "error", "id": rid, "message": "the gateway's answer broke off"})
            except OSError:
                pass
        finally:
            r.close()
            self._cancelled.discard(rid)


def _model(body: bytes) -> str | None:
    """The model a call asked for, for the cell's record of which models it used."""
    try:
        model = json.loads(body).get("model")
    except (ValueError, AttributeError):
        return None
    return model if isinstance(model, str) else None
