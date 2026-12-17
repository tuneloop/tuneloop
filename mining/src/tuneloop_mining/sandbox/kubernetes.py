"""The Kubernetes provider: a Pod per sandbox, on EKS under gVisor
(docs/internal/session-analytics.md, E5; setup in deploy/k8s/SANDBOXES.md).

A sandbox is a Pod idling in `sleep infinity`, in the sandbox namespace:

  - `runtimeClassName` gVisor, and the node selector if one is set;
  - no service-account token, no service links, `restartPolicy: Never`, and
    `activeDeadlineSeconds` from the limits, so it is gone after its time
    even if nobody deletes it;
  - requests from `Limits`, and its limits too but for CPU's, which is
    `cpu_burst` times the request: a busy sandbox goes on into the cores
    its node has idle, and still gets its request's worth when every
    sandbox there is busy, while how many fit on a node is unchanged.
    Memory has no such give (a sandbox over its limit is killed), so its
    limit is its request;
  - labelled `tuneloop.dev/sandbox-network: none|egress`, which is what the
    namespace's NetworkPolicies select on. The label is the network;
  - annotated `safe-to-evict: "false"`: a cluster autoscaler never takes
    away a node a sandbox runs on. A pod no controller owns holds its node
    anyway; the annotation says so outright.

Commands go over the exec stream, under `timeout` (deadline.py). Files go in
and out whole, over one exec each held open in binary mode (`head -c` in,
`cat` out), through a file in the pod's scratch dir, and their size is
checked after. Base64 in pieces, an exec each, took 34 s for 512 MiB out of
a sandbox; this takes 2.2 s (2026-11-21).

A command held open (`stream`, the replay relay's) is the same exec in binary
mode, with stdin, driven by one thread of its own (`KubernetesStream`).

An image mounted into the sandbox (`mounts`, the harness image) is an image
volume, read-only at its path: Kubernetes's own, on in EKS 1.37 (checked
2026-11-20; older versions not checked).

A snapshot is an OCI image, built with no image builder:

  1. At start, once the pod runs, capture.sh records a baseline: a marker
     file, then every path on the root filesystem. Only for a sandbox labelled
     with the image it makes (`KIND`): the walk takes a while under gVisor,
     and a run's or a judgment's sandbox never snapshots.
  2. `snapshot()` runs it again: a tar of every path whose ctime is newer
     than the marker, and the baseline paths that are gone.
  3. Host side, layer.py turns those into one gzipped layer with whiteouts,
     and registry.py appends it to the image the pod started from and pushes
     it to the snapshot registry.

Every snapshot is relative to the image the pod started from, so a second
one from the same pod holds everything since the start, not since the first.
Before the pod is made, its image is copied into the snapshot registry if it
lives elsewhere (registry.Snapshots.ensure), so there is always a manifest
of ours to append to, pinned by digest.

The exec stream swaps out the ApiClient's request function while it runs,
so each exec gets an ApiClient of its own; the control calls share one.
"""

from __future__ import annotations

import io
import os
import posixpath
import queue
import secrets
import select
import ssl
import tarfile
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from importlib import resources
from typing import Any, BinaryIO

from . import deadline
from .base import KIND, Exec, Limits, SandboxError, SandboxUnavailable
from .layer import build_layer, parse_listing
from .registry import Snapshots

CAPTURE = (resources.files(__package__) / "capture.sh").read_text()

NETWORK_LABEL = "tuneloop.dev/sandbox-network"
SCRATCH = "/.tuneloop"  # the provider's own files in the pod; capture.sh leaves it out
FRAME = 256 << 10  # characters per stdin frame; bytes, for a held-open stream
PUMP_WAIT = 0.02  # how long a stream's pump waits for output before it looks for more to send
READ_FRAMES = 64  # frames a stream's pump reads before it looks again: 2 MiB, at the kubelet's 32 KiB a frame
QUEUED = 512  # frames read and not yet taken; the pump waits for the reader past it: 16 MiB at 32 KiB
TRANSFER_TIMEOUT = 600  # one file, in or out
PIECE = 1 << 20  # bytes of an upload per send
BACKLOG = 8 << 20  # an upload's bytes sent and not yet written, at most: the rest wait in the caller's
CAPTURE_TIMEOUT = 3600  # listing and tarring a whole root filesystem
GRACE = 60  # beyond a command's own deadline, for the stream to close
WAITING_FAILED = {
    "ImagePullBackOff",
    "InvalidImageName",
    "ErrImageNeverPull",
    "CreateContainerConfigError",
    "CreateContainerError",
    "RunContainerError",
}


class KubernetesProvider:
    name = "kubernetes"

    def __init__(
        self,
        *,
        snapshots: Snapshots,
        namespace: str = "tuneloop-sandboxes",
        runtime_class: str = "gvisor",
        node_selector: dict[str, str] | None = None,
        api: Any = None,
        connect: Callable[..., Any] | None = None,  # (pod, argv, stdin, binary=False) -> a WSClient
        scratch: str = SCRATCH,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        start_timeout: int = 900,
        cpu_burst: float = 2.0,
    ):
        self.snapshots = snapshots
        self.cpu_burst = cpu_burst
        self.namespace, self.runtime_class, self.node_selector = namespace, runtime_class, node_selector or {}
        self.scratch, self.start_timeout = scratch, start_timeout
        self._api, self._connect = api, connect or self._stream
        self._clock, self._sleep = clock, sleep

    def api(self):
        """CoreV1Api, configured in-cluster or from the kubeconfig on first use."""
        if self._api is None:
            from kubernetes import client, config

            try:
                if os.environ.get("KUBERNETES_SERVICE_HOST"):
                    config.load_incluster_config()
                else:
                    config.load_kube_config()
            except Exception as e:  # no service account, no kubeconfig
                raise SandboxError(f"no Kubernetes configuration: {e}") from e
            self._api = client.CoreV1Api()
        return self._api

    def _stream(self, pod: str, argv: list[str], stdin: bool, binary: bool = False):
        from kubernetes import client
        from kubernetes.stream import stream

        self.api()
        own = client.CoreV1Api(client.ApiClient())
        return stream(
            own.connect_get_namespaced_pod_exec,
            pod,
            self.namespace,
            command=argv,
            stdin=stdin,
            stdout=True,
            stderr=True,
            tty=False,
            _preload_content=False,
            binary=binary,
        )

    def pod_manifest(
        self,
        name: str,
        image: str,
        network: bool,
        limits: Limits,
        labels: dict[str, str] | None,
        mounts: dict[str, str] | None = None,
    ) -> dict:
        requests = {"cpu": f"{round(limits.cpu * 1000)}m", "memory": f"{limits.memory_mb}Mi"}
        limits_ = {"cpu": f"{round(limits.cpu * self.cpu_burst * 1000)}m", "memory": f"{limits.memory_mb}Mi"}
        volumes = [
            {"name": f"mount-{i}", "image": {"reference": ref, "pullPolicy": "IfNotPresent"}}
            for i, ref in enumerate((mounts or {}).values())
        ]
        volume_mounts = [
            {"name": f"mount-{i}", "mountPath": path, "readOnly": True} for i, path in enumerate(mounts or {})
        ]
        spec: dict[str, Any] = {}
        if self.runtime_class:
            spec["runtimeClassName"] = self.runtime_class
        if self.node_selector:
            spec["nodeSelector"] = dict(self.node_selector)
        spec |= {
            "automountServiceAccountToken": False,
            "enableServiceLinks": False,
            "restartPolicy": "Never",
            "activeDeadlineSeconds": limits.timeout_s,
            "terminationGracePeriodSeconds": 0,
            "containers": [
                {
                    "name": "sandbox",
                    "image": image,
                    "imagePullPolicy": "IfNotPresent",
                    # A command and no args: the image's entrypoint and cmd both give way.
                    "command": ["sleep", "infinity"],
                    "workingDir": "/",
                    "securityContext": {"runAsUser": 0, "runAsGroup": 0},
                    "resources": {"requests": requests, "limits": limits_},
                    **({"volumeMounts": volume_mounts} if volume_mounts else {}),
                }
            ],
            **({"volumes": volumes} if volumes else {}),
        }
        return {
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {
                "name": name,
                "namespace": self.namespace,
                "labels": {
                    **(labels or {}),
                    NETWORK_LABEL: "egress" if network else "none",
                    "app.kubernetes.io/managed-by": "tuneloop-mining",
                },
                "annotations": {"cluster-autoscaler.kubernetes.io/safe-to-evict": "false"},
            },
            "spec": spec,
        }

    def start(
        self,
        image: str,
        *,
        network: bool = False,
        limits: Limits = Limits(),
        labels: dict[str, str] | None = None,
        mounts: dict[str, str] | None = None,
    ) -> KubernetesSandbox:
        from kubernetes import client

        pinned = self.snapshots.ensure(image)
        mounted = {path: self.snapshots.ensure(ref) for path, ref in (mounts or {}).items()}
        name = f"sandbox-{secrets.token_hex(6)}"
        body = client.V1Pod.model_validate(self.pod_manifest(name, pinned, network, limits, labels, mounted))
        try:
            self.api().create_namespaced_pod(self.namespace, body)
        except client.ApiException as e:
            raise SandboxError(f"kubernetes refused the pod: {e.status} {e.reason} {e.body or ''}".strip()) from e
        sandbox = KubernetesSandbox(self, name, pinned)
        try:
            self._wait_running(name)
            if (labels or {}).get(KIND):
                sandbox._sh(CAPTURE, self.scratch, "baseline", timeout=CAPTURE_TIMEOUT, script_name="capture")
                sandbox._baseline = True
        except BaseException:
            sandbox.close()
            raise
        return sandbox

    def _wait_running(self, name: str) -> None:
        from kubernetes import client

        give_up = self._clock() + self.start_timeout
        while True:
            try:
                pod = self.api().read_namespaced_pod(name, self.namespace)
            except client.ApiException as e:
                raise SandboxError(f"reading pod {name}: {e.status} {e.reason}") from e
            status = pod.status
            if status.phase == "Running":
                return
            if status.phase in ("Failed", "Succeeded"):
                raise SandboxError(f"pod {name} {status.phase}: {status.reason or ''} {status.message or ''}".strip())
            for c in status.container_statuses or []:
                waiting = c.state and c.state.waiting
                if waiting and waiting.reason in WAITING_FAILED:
                    raise SandboxError(f"pod {name}: {waiting.reason}: {waiting.message}")
            if self._clock() >= give_up:
                conditions = status.conditions or []
                for c in conditions:
                    if c.type == "PodScheduled" and c.status == "False" and c.reason == "Unschedulable":
                        # The cluster is full (or has no node for sandboxes): nothing the work did. It is handed back
                        # without spending an attempt, to try again once a sandbox ends or a node is added.
                        raise SandboxUnavailable(
                            f"pod {name}: no node had room for it within {self.start_timeout}s: {c.message}"
                        )
                why = "; ".join(f"{c.reason}: {c.message}" for c in conditions if c.status != "True")
                raise SandboxError(f"pod {name} not running after {self.start_timeout}s ({status.phase}) {why}".strip())
            self._sleep(1)

    def check(self) -> None:
        from kubernetes import client

        try:
            self.api().list_namespaced_pod(self.namespace, limit=1)
        except client.ApiException as e:
            raise SandboxError(f"kubernetes: listing pods in {self.namespace}: {e.status} {e.reason}") from e
        except SandboxError:
            raise
        except Exception as e:  # unreachable, TLS, DNS
            raise SandboxError(f"kubernetes unreachable: {e}") from e
        self.snapshots.check()

    def pull(self, ref: str) -> str:
        """Registry image `ref` as this deployment's: copied into the snapshot repository, pinned by digest. How a
        published image (the harness image) becomes one a sandbox mounts."""
        return self.snapshots.ensure(ref)

    def build(self, dockerfile, *, args, labels=None, context=None, contexts=None, cache=True, timeout=3600):
        raise SandboxError("image builds are not built for Kubernetes sandboxes yet: use Modal or Docker")


class KubernetesSandbox:
    def __init__(self, provider: KubernetesProvider, pod: str, image: str):
        self._provider, self.pod, self.image = provider, pod, image
        self._closed = False
        self._streams: list[KubernetesStream] = []
        self._baseline = False  # what a snapshot is taken against, recorded at start for a KIND-labelled sandbox

    def exec(self, command: str, *, timeout: int, env: dict[str, str] | None = None) -> Exec:
        return self._run(deadline.argv(command, timeout, env), timeout)

    def stream(self, argv: list[str]) -> KubernetesStream:
        """`argv` held open over the exec websocket, in binary mode, with stdin (docs/internal/task-replay.md §5.1)."""
        try:
            ws = self._provider._connect(self.pod, argv, True, binary=True)
        except Exception as e:  # ApiException(status=0) for a failed websocket handshake
            raise SandboxError(f"exec in pod {self.pod} could not hold {argv[0]!r} open: {e}") from e
        held = KubernetesStream(ws, f"{argv[0]!r} in pod {self.pod}")
        self._streams.append(held)
        return held

    def put(self, path: str, data: bytes, mode: int = 0o644) -> None:
        directory, name = posixpath.split(path)
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as t:
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(data), mode, int(time.time())
            t.addfile(info, io.BytesIO(data))
        self.put_tar(directory, buf.getvalue())

    def put_tar(self, directory: str, tar: bytes) -> None:
        part = self._scratch_file("in")
        self._upload(part, tar)
        self._sh('mkdir -p "$1" && tar -x -f "$2" -C "$1"; s=$?; rm -f "$2"; exit $s', directory, part)

    def get_tar(self, directory: str) -> bytes:
        part = self._scratch_file("out")
        try:
            self._sh('mkdir -p "$(dirname "$2")" && tar -c -f "$2" -C "$1" .', directory, part)
            buf = io.BytesIO()
            self._download(part, buf)
            return buf.getvalue()
        finally:
            self._sh('rm -f "$1"', part)

    def snapshot(self) -> str:
        if not self._baseline:
            raise SandboxError(
                f"pod {self.pod} has no baseline to snapshot against: a sandbox that makes an image is started "
                f"with the {KIND} label"
            )
        scratch = self._provider.scratch
        self._sh(CAPTURE, scratch, "diff", timeout=CAPTURE_TIMEOUT, script_name="capture")
        try:
            with tempfile.TemporaryDirectory(prefix="tuneloop-snapshot-") as tmp:
                gone = io.BytesIO()
                self._download(f"{scratch}/gone", gone)
                with open(f"{tmp}/capture.tar", "wb") as f:
                    self._download(f"{scratch}/layer.tar", f)
                layer = build_layer(f"{tmp}/capture.tar", parse_listing(gone.getvalue()), f"{tmp}/layer.tar.gz")
                return self._provider.snapshots.append(self.image, layer, comment=f"tuneloop sandbox {self.pod}")
        finally:
            self._sh('cd "$1" && rm -f layer.tar gone now changed', scratch)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for held in self._streams:
            held.abort()  # its command dies with the pod; on the v4 protocol, its stdin couldn't be closed
        from kubernetes import client

        try:
            self._provider.api().delete_namespaced_pod(self.pod, self._provider.namespace, grace_period_seconds=0)
        except client.ApiException as e:
            if e.status != 404:
                raise SandboxError(f"deleting pod {self.pod}: {e.status} {e.reason}") from e

    # Moving bytes.

    def _scratch_file(self, kind: str) -> str:
        return f"{self._provider.scratch}/{kind}-{secrets.token_hex(8)}"

    def _upload(self, path: str, data: bytes) -> None:
        """`data` into the file at `path`, then its size checked: a short write must not pass for a whole one.
        `head -c`, not EOF: the v4 exec protocol can't close stdin."""
        held = self._pipe('mkdir -p "$(dirname "$1")" && head -c "$2" > "$1"', path, str(len(data)))
        view = memoryview(data)
        try:
            for i in range(0, len(data), PIECE):
                held.drain(BACKLOG)
                held.send(view[i : i + PIECE])
            for _ in held.chunks(timeout=TRANSFER_TIMEOUT + GRACE):
                pass  # until head has read it all and exited
        except OSError as e:
            raise SandboxError(f"writing {path} in pod {self.pod}: {e}") from e
        size = self._sh('wc -c < "$1"', path).strip()
        if size != str(len(data)):
            raise SandboxError(f"wrote {len(data)} bytes to {path} in pod {self.pod}, it has {size}")

    def _download(self, path: str, out: BinaryIO) -> None:
        size = int(self._sh('wc -c < "$1"', path).strip())
        got = 0
        try:
            for chunk in self._pipe('cat "$1"', path).chunks(timeout=TRANSFER_TIMEOUT + GRACE):
                out.write(chunk)
                got += len(chunk)
        except OSError as e:
            raise SandboxError(f"reading {path} in pod {self.pod}: {e}") from e
        if got != size:
            raise SandboxError(f"read {got} of {size} bytes of {path} in pod {self.pod}")

    def _pipe(self, script: str, *args: str) -> KubernetesStream:
        """One of the provider's own commands, its arguments passed as $1…, held open in binary mode for a file's
        bytes. Not one `close` ends: its caller is waiting on it."""
        argv = [*deadline.argv(script, TRANSFER_TIMEOUT), "tuneloop", *args]
        try:
            ws = self._provider._connect(self.pod, argv, True, binary=True)
        except Exception as e:  # ApiException(status=0) for a failed websocket handshake
            raise SandboxError(f"exec in pod {self.pod}: {e}") from e
        return KubernetesStream(ws, f"{script.split()[0]!r} in pod {self.pod}")

    def _sh(
        self,
        script: str,
        *args: str,
        timeout: int = TRANSFER_TIMEOUT,
        stdin: str | None = None,
        script_name: str = "tuneloop",
    ) -> str:
        """One of the provider's own commands, its arguments passed as $1…
        rather than quoted into it. Its stdout, or SandboxError."""
        argv = deadline.argv(script, timeout)
        result = self._run([*argv, script_name, *args], timeout, stdin=stdin)
        if result.code != 0:
            what = script.strip().splitlines()[0][:80] if script_name == "tuneloop" else script_name
            raise SandboxError(f"{what!r} in pod {self.pod}: exit {result.code}: {result.stderr.strip()[:500]}")
        return result.stdout

    def _run(self, argv: list[str], timeout: int, *, stdin: str | None = None) -> Exec:
        started = self._provider._clock()
        try:
            ws = self._provider._connect(self.pod, argv, stdin is not None)
        except Exception as e:  # ApiException(status=0) for a failed websocket handshake
            raise SandboxError(f"exec in pod {self.pod}: {e}") from e
        from websocket import WebSocketException

        out, err = [], []
        try:
            for i in range(0, len(stdin or ""), FRAME):
                ws.write_stdin(stdin[i : i + FRAME])
            give_up = started + timeout + GRACE
            while ws.is_open():
                if self._provider._clock() > give_up:
                    return Exec(None, "".join(out), "".join(err))
                ws.update(timeout=1)
                out.append(ws.read_stdout(timeout=0))
                err.append(ws.read_stderr(timeout=0))
            out.append(ws.read_stdout(timeout=0))
            err.append(ws.read_stderr(timeout=0))
            try:
                code = ws.returncode
            except Exception as e:  # the stream closed with no status on its error channel
                raise SandboxError(f"exec in pod {self.pod} ended without an exit status: {e}") from e
        except (OSError, WebSocketException) as e:
            raise SandboxError(f"exec in pod {self.pod}: the stream broke: {e}") from e
        finally:
            ws.close()
        if deadline.timed_out(code, self._provider._clock() - started, timeout):
            code = None
        return Exec(code, "".join(out), "".join(err))


_CLOSE, _ABORT = object(), object()


class KubernetesStream:
    """A command held open over its exec websocket (`Sandbox.stream`). One thread, the pump, makes every call on the
    websocket: the client is built to be driven from one thread, and a TLS connection read in one thread while
    another writes it isn't safe. The relay sends from several threads and reads in another, so `send` queues what
    the pump writes, and `chunks` yields what it read. The pump writes what is queued, then waits up to PUMP_WAIT
    for output: a write waits at most that long, unless the reader is behind.

    The pump reads the websocket's frames itself, at most READ_FRAMES at a time, not through the client's
    `update()`: that reads for as long as frames keep coming, adding each to one bytes buffer that it copies whole
    every time, so a long, fast output held the pump for minutes (512 MiB out of a sandbox, 2026-11-21) while
    everything sent waited behind it.

    What it read waits for `chunks` in a queue of QUEUED frames; when that is full, the pump waits too, and the
    command's output waits in the sandbox, not in this process's memory.

    stdout comes back; stderr is read and dropped. `close` ends stdin once what was sent before it is written (the
    v5 protocol's CLOSE; on v4 stdin stays open until the pod goes). A connection that breaks ends `chunks`, and
    every `send` after it, with an OSError, which the relay counts as its stream breaking."""

    def __init__(self, ws, what: str):
        self._ws, self._what = ws, what
        self._out: queue.SimpleQueue = queue.SimpleQueue()
        self._in: queue.Queue = queue.Queue(QUEUED)
        self._error: BaseException | None = None
        self._done, self._aborted = threading.Event(), threading.Event()
        self._ended = threading.Event()  # the pump is gone, its websocket closed
        self._backlog, self._written = 0, threading.Condition()  # bytes sent and not yet written
        threading.Thread(target=self._pump, name=f"stream {what}", daemon=True).start()

    def send(self, data: bytes) -> None:
        if self._done.is_set():
            raise OSError(f"{self._what}: the stream has ended" + (f": {self._error}" if self._error else ""))
        with self._written:
            self._backlog += len(data)
        self._out.put(bytes(data))

    def drain(self, below: int) -> None:
        """Until fewer than `below` bytes sent are still to be written, or the stream has ended: a sender of
        gigabytes holds only that much of them here."""
        with self._written:
            self._written.wait_for(lambda: self._backlog < below or self._done.is_set())

    def chunks(self, timeout: float | None = None) -> Iterator[bytes]:
        """What comes back, until the command's output ends. With `timeout`, a stream still going that long after
        is hung up, and ends with an OSError."""
        give_up = None if timeout is None else time.monotonic() + timeout
        while True:
            if give_up is not None and time.monotonic() > give_up:
                self.abort()
                raise OSError(f"{self._what}: still going after {timeout}s")
            try:
                chunk = self._in.get(timeout=1)
            except queue.Empty:
                if self._ended.is_set() and self._in.empty():
                    break  # aborted with nobody reading: the end went unsaid
                continue
            if chunk is None:
                break
            yield chunk
        if self._error is not None:
            raise OSError(f"{self._what}: the stream broke: {self._error}") from self._error

    def close(self) -> None:
        self._out.put(_CLOSE)

    def abort(self) -> None:
        """Hang up, whatever is left to send or read."""
        self._aborted.set()
        self._out.put(_ABORT)

    def _deliver(self, item) -> None:
        """`item` to `chunks`, once the queue has room: or not at all once aborted, as nobody may be reading."""
        while True:
            try:
                self._in.put(item, timeout=0.1)
                return
            except queue.Full:
                if self._aborted.is_set():
                    return

    def _read(self, wait: float) -> bool:
        """What has come back, up to READ_FRAMES frames, waiting up to `wait` for the first. False once the server
        has closed the connection."""
        from websocket import ABNF

        sock = self._ws.sock
        for n in range(READ_FRAMES):
            if not _readable(sock.sock, wait if n == 0 else 0):
                break
            op, frame = sock.recv_data_frame(True)
            if op == ABNF.OPCODE_CLOSE:
                return False
            # stdout is channel 1. stderr (2), the exit status (3) and the v5 CLOSE of a channel (255) are dropped.
            if op in (ABNF.OPCODE_BINARY, ABNF.OPCODE_TEXT) and frame.data[:1] == b"\x01" and len(frame.data) > 1:
                self._deliver(frame.data[1:])
        return True

    def _pump(self) -> None:
        ws = self._ws
        try:
            while not self._aborted.is_set():
                while True:
                    try:
                        item = self._out.get_nowait()
                    except queue.Empty:
                        break
                    if item is _ABORT:
                        return
                    if item is _CLOSE:
                        ws.close_channel(0)
                        continue
                    for i in range(0, len(item), FRAME):
                        ws.write_stdin(item[i : i + FRAME])
                        if not self._read(0):  # between frames, so a large send never stops what comes back
                            return
                    with self._written:
                        self._backlog -= len(item)
                        self._written.notify_all()
                if not self._read(PUMP_WAIT):
                    return
        except Exception as e:  # OSError, WebSocketException: the connection broke under it
            self._error = e
        finally:
            self._done.set()
            with self._written:
                self._written.notify_all()
            try:
                ws.close()
            except Exception:
                pass
            self._deliver(None)
            self._ended.set()


def _readable(sock, wait: float) -> bool:
    """Whether a frame is there to read within `wait`: on the socket, or decrypted already, where poll can't see it
    (TLS decrypts a whole record at a time, and one record can hold the start of the next frame)."""
    if isinstance(sock, ssl.SSLSocket) and sock.pending():
        return True
    poll = select.poll()  # not select(): a worker with many sandboxes can hold descriptors past 1024
    poll.register(sock, select.POLLIN)
    return bool(poll.poll(wait * 1000))
