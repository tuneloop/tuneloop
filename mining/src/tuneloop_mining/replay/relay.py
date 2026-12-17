"""The worker's half of the relay (docs/internal/task-replay.md §5.1).

For the life of a cell the worker holds an exec open into the candidate's own
container, running `relay_server`. What the sandbox asks of the world arrives
on it as a frame (`frames.py`), by the listener it came in on:

  harness      a model call: sent to the gateway at the worker's own URL,
               which no sandbox needs to reach, and its answer streamed back
  environment  the hook's or the MCP stub's (`/decide`, `/read`, `/call`):
               answered by the cell's environment agent, here in the worker,
               which holds the recordings the sandbox never sees

What a model call carries to the gateway is decided here, never by the sandbox:
  - the organization's Mining key, as `x-tuneloop-key`; the sandbox's own
    credentials (placeholders) are dropped, and so is every `x-tuneloop-*`
    header it sent;
  - `x-tuneloop-synthetic: replay` (docs/internal/synthetic-traffic.md);
  - `x-tuneloop-replay-cell: <cell>/agent-<n>`, from `tag`, read as each call
    arrives, so the cell moves it on from one agent run to the next.
Everything else passes through: the harness's session headers too, so the
gateway sees the candidate's session as it sees any. One answer is the relay's
own: given the cell's candidate (`only_model`), agy's Gemini model listing is
the gateway's entry for that one model, since agy keeps only the first 32 a
gateway lists (AL-343). A model call is only ever
the harness's: one on the environment's port is refused, so the candidate's
spend is always its own.

The stream is the provider's (`sandbox.Stream`). `open_in` puts the relay
server into a sandbox (two stdlib files, nothing else of the worker's), holds
it open and waits for it; `PipeStream` is a stream over a local subprocess's
pipes.
"""

from __future__ import annotations

import io
import json
import subprocess
import tarfile
import threading
import time
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote

import requests

from . import frames, tap

SYNTHETIC = "replay"
# The gateway's model calls, by path (its query left off); the rest a harness sends are not a step of its loop:
# `/v1/messages/count_tokens`, `/v1/models`.
MODEL_PATHS = ("/v1/messages", "/v1/responses")


def is_model_path(path: str | None) -> bool:
    """Whether `path` is a model generation call (and not `/v1/models`, `/v1beta/models`, or `:countTokens`)."""
    bare = (path or "").split("?", 1)[0]
    if bare in MODEL_PATHS:
        return True
    return bare.startswith("/v1beta/models/") and bare.endswith((":generateContent", ":streamGenerateContent"))


# Where the relay server's code goes in the sandbox, and where it listens, on loopback.
CODE = "/tr/relay"
HARNESS_PORT, ENV_PORT = 8081, 8080
HARNESS_URL, ENV_URL = f"http://127.0.0.1:{HARNESS_PORT}", f"http://127.0.0.1:{ENV_PORT}"
_PACKAGE = Path(__file__).resolve().parent.parent  # tuneloop_mining/
HEARTBEAT_S = 15.0
READY_S = 60.0
READ = 64 * 1024
# Not passed on: hop-by-hop, and how the body was framed, which `requests` decides again.
HOP = {
    "host",
    "connection",
    "keep-alive",
    "transfer-encoding",
    "content-length",
    "proxy-connection",
    "proxy-authorization",
    "te",
    "trailer",
    "upgrade",
    "accept-encoding",
}
# The sandbox's credentials: placeholders the harness needs to start, never the key.
CREDENTIALS = {"authorization", "x-api-key", "api-key", "x-goog-api-key"}
# Not passed back: hop-by-hop, and an encoding `read1` has already undone.
HOP_BACK = {"connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding"}

# (method, path, body) -> (status, JSON body): the cell's environment agent.
Environment = Callable[[str, str, bytes], tuple[int, object]]


class RelayError(Exception):
    """The relay never came up in the sandbox."""


def code_tar() -> bytes:
    """The relay server and its frames, as the package they import from: all the sandbox gets of the worker."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as t:
        for rel, data in (
            ("tuneloop_mining/__init__.py", b""),
            ("tuneloop_mining/replay/__init__.py", b""),
            ("tuneloop_mining/replay/frames.py", (_PACKAGE / "replay" / "frames.py").read_bytes()),
            ("tuneloop_mining/replay/relay_server.py", (_PACKAGE / "replay" / "relay_server.py").read_bytes()),
        ):
            info = tarfile.TarInfo(rel)
            info.size, info.mode = len(data), 0o644
            t.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def open_in(sb, gateway_url: str, key: str, tag: Callable[[], str], environment: Environment | None, **kw) -> Relay:
    """The relay, running in the sandbox's own container and ready: its two ports listen on loopback."""
    sb.put_tar(CODE, code_tar())
    stream = sb.stream(
        [
            "env",
            f"PYTHONPATH={CODE}",
            "python3",
            "-u",
            "-m",
            "tuneloop_mining.replay.relay_server",
            "--port",
            str(HARNESS_PORT),
            "--env-port",
            str(ENV_PORT),
        ]
    )
    return Relay(stream, gateway_url, key, tag, environment=environment, **kw).start()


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
    def __init__(
        self,
        stream,
        gateway_url: str,
        key: str,
        tag: Callable[[], str],
        *,
        environment: Environment | None = None,
        workers: int = 32,
        heartbeat_s: float = HEARTBEAT_S,
        ready_s: float = READY_S,
        timeout: float = 1800,
        only_model: str | None = None,
    ):
        self.stream, self.gateway, self.key, self.tag = stream, gateway_url.rstrip("/"), key, tag
        self.environment = environment
        # The candidate a cell runs, which a Gemini model listing names alone (AL-343): agy keeps the first 32 models a
        # gateway lists and refuses `--model` for the rest. None for a judge's or a recipe agent's relay.
        self.only_model = only_model
        self.heartbeat_s, self.ready_s, self.timeout = heartbeat_s, ready_s, timeout
        # Each model call relayed: its part, path, model and status, for the cell's record; and for a study run's
        # progress (`cell.Progress`), when it came and when it ended (none while it is answered), and what its reply
        # asked for (`tap.py`: none for a refusal).
        self.calls: list[dict] = []
        self.broken: str | None = None  # why the stream ended, when it ended under the cell
        self._ready = threading.Event()
        self._send_lock = threading.Lock()
        self._cancelled: set[int] = set()
        self._pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="relay")
        self._http = requests.Session()
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []

    def start(self) -> Relay:
        """Read the stream, and return once the relay server says both its ports listen."""
        for target in (self._read, self._beat):
            t = threading.Thread(target=target, daemon=True)
            t.start()
            self._threads.append(t)
        if not self._ready.wait(self.ready_s):
            self.close()
            raise RelayError(self.broken or f"the relay did not come up in the sandbox within {self.ready_s:g}s")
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
                        self._pool.submit(self._handle, header, body)
                    elif kind == "cancel":
                        self._cancelled.add(header.get("id"))
                    elif kind == "ready":
                        self._ready.set()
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

    def _handle(self, header: dict, body: bytes) -> None:
        if header.get("src") == "environment":
            self._answer(header, body)
        else:
            self._forward(header, body)

    # -- the environment's ---------------------------------------------------------

    def _answer(self, header: dict, body: bytes) -> None:
        rid, method, path = header["id"], header.get("method") or "POST", (header.get("path") or "/").split("?")[0]
        if self.environment is None or path.startswith(("/v1/", "/v1beta/")):
            status, reply = 404, {"error": "no such route"}
        else:
            try:
                status, reply = self.environment(method, path, body)
            except Exception as e:  # a decision that broke is a refusal for this call, not a dead cell
                status, reply = 500, {"error": f"{type(e).__name__}: {e}"}
        data = json.dumps(reply).encode()
        self._send({"t": "head", "id": rid, "status": status, "headers": [["content-type", "application/json"]]})
        self._send({"t": "data", "id": rid}, data)
        self._send({"t": "end", "id": rid})

    # -- the harness's model calls -------------------------------------------------

    def _forward(self, header: dict, body: bytes) -> None:
        part = self.tag()
        path = header.get("path")
        call = {"part": part, "path": path, "model": _model(body, path), "status": None, "at": time.time()}
        self.calls.append(call)
        try:
            if self.only_model and _is_gemini_listing(header):
                self._listing(header, part, call)
            else:
                self._relay(header, body, part, call)
        finally:
            call["ended"] = time.time()  # answered, refused or broken off: no longer in progress

    def _headers(self, header: dict, part: str) -> dict[str, str]:
        """The harness's headers, its placeholder credentials and its own `x-tuneloop-*` left out, on the mining key."""
        headers = {
            k: v
            for k, v in header.get("headers") or []
            if k.lower() not in HOP and k.lower() not in CREDENTIALS and not k.lower().startswith("x-tuneloop-")
        }
        return headers | {"x-tuneloop-key": self.key, "x-tuneloop-synthetic": SYNTHETIC, "x-tuneloop-replay-cell": part}

    def _listing(self, header: dict, part: str, call: dict) -> None:
        """The gateway's own entry for the candidate (`models.get`), as a listing of that one model; a refusal as the
        gateway gave it."""
        rid = header["id"]
        try:
            r = self._http.get(
                f"{self.gateway}/v1beta/models/{quote(self.only_model or '', safe='/')}",
                headers=self._headers(header, part),
                timeout=(30, 60),
            )
            data = json.dumps({"models": [r.json()]}).encode() if r.status_code == 200 else r.content
        except (requests.RequestException, ValueError) as e:
            call["status"] = 502
            self._send({"t": "error", "id": rid, "message": f"the gateway did not answer: {type(e).__name__}"})
            return
        call["status"] = r.status_code
        kind = r.headers.get("content-type") or "application/json"
        self._send({"t": "head", "id": rid, "status": r.status_code, "headers": [["content-type", kind]]})
        self._send({"t": "data", "id": rid}, data)
        self._send({"t": "end", "id": rid})

    def _relay(self, header: dict, body: bytes, part: str, call: dict) -> None:
        rid = header["id"]
        try:
            r = self._http.request(
                header.get("method") or "POST",
                self.gateway + (header.get("path") or "/"),
                data=body,
                headers=self._headers(header, part),
                stream=True,
                timeout=(30, self.timeout),
            )
        except requests.RequestException as e:
            call["status"] = 502
            self._send({"t": "error", "id": rid, "message": f"the gateway did not answer: {type(e).__name__}"})
            return
        call["status"] = r.status_code
        # what the reply asks for, for a study run's live call list (`tap.py`); a refusal is no model's reply
        reading = tap.Tap(r.headers.get("content-type")) if 200 <= r.status_code < 300 else None
        try:
            back = [[k, v] for k, v in r.headers.items() if k.lower() not in HOP_BACK]
            self._send({"t": "head", "id": rid, "status": r.status_code, "headers": back})
            while rid not in self._cancelled and not self._stop.is_set():
                data = r.raw.read1(READ, decode_content=True)
                if not data:
                    break
                self._send({"t": "data", "id": rid}, data)
                if reading:
                    reading.feed(data)  # once it has gone on: the harness never waits on the read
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
            if reading:
                call["reply"] = reading.reply()


def _is_gemini_listing(header: dict) -> bool:
    """Whether a harness's call asks for the gateway's Gemini model listing (agy's, before its first turn)."""
    bare = (header.get("path") or "").split("?", 1)[0]
    return (header.get("method") or "POST") == "GET" and bare == "/v1beta/models"


def _model(body: bytes, path: str | None = None) -> str | None:
    """The model a call asked for, for the cell's record of which models it used."""
    try:
        model = json.loads(body).get("model")
    except (ValueError, AttributeError):
        model = None
    if isinstance(model, str) and model:
        return model
    bare = (path or "").split("?", 1)[0]
    if bare.startswith("/v1beta/models/"):
        rest = bare[len("/v1beta/models/") :]
        for suffix in (":streamGenerateContent", ":generateContent", ":countTokens"):
            if rest.endswith(suffix):
                named = rest[: -len(suffix)]
                return named or None
    return None
