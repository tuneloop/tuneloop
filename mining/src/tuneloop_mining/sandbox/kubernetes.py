"""The Kubernetes provider: a Pod per sandbox, on EKS under gVisor
(docs/session-analytics.md, E5; setup in deploy/k8s/SANDBOXES.md).

A sandbox is a Pod idling in `sleep infinity`, in the sandbox namespace:

  - `runtimeClassName` gVisor, and the node selector if one is set;
  - no service-account token, no service links, `restartPolicy: Never`, and
    `activeDeadlineSeconds` from the limits, so it is gone after its time
    even if nobody deletes it;
  - requests and limits both from `Limits`;
  - labelled `tuneloop.dev/sandbox-network: none|egress`, which is what the
    namespace's NetworkPolicies select on. The label is the network.

Commands go over the exec stream, under `timeout` (deadline.py). Files go in
and out as base64 text, since binary frames are unreliable in the Python
client, and in pieces: each exec moves at most `chunk_size` bytes through a
file in the pod's scratch dir. One exec per piece bounds memory too, as the
client keeps everything an exec prints.

A snapshot is an OCI image, built with no image builder:

  1. At start, once the pod runs, capture.sh records a baseline: a marker
     file, then every path on the root filesystem.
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

import base64
import io
import os
import posixpath
import secrets
import tarfile
import tempfile
import time
from collections.abc import Callable
from importlib import resources
from typing import Any, BinaryIO

from . import deadline
from .base import Exec, Limits, SandboxError
from .layer import build_layer, parse_listing
from .registry import Snapshots

CAPTURE = (resources.files(__package__) / "capture.sh").read_text()

NETWORK_LABEL = "tuneloop.dev/sandbox-network"
SCRATCH = "/.tuneloop"  # the provider's own files in the pod; capture.sh leaves it out
FRAME = 256 << 10  # characters per stdin frame
TRANSFER_TIMEOUT = 600  # one piece of a file, in or out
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
        connect: Callable[[str, list[str], bool], Any] | None = None,
        scratch: str = SCRATCH,
        chunk_size: int = 8 << 20,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        start_timeout: int = 900,
    ):
        self.snapshots = snapshots
        self.namespace, self.runtime_class, self.node_selector = namespace, runtime_class, node_selector or {}
        self.scratch, self.chunk_size, self.start_timeout = scratch, chunk_size, start_timeout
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

    def _stream(self, pod: str, argv: list[str], stdin: bool):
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
        )

    def pod_manifest(self, name: str, image: str, network: bool, limits: Limits, labels: dict[str, str] | None) -> dict:
        resources_ = {"cpu": f"{round(limits.cpu * 1000)}m", "memory": f"{limits.memory_mb}Mi"}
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
                    "resources": {"requests": dict(resources_), "limits": dict(resources_)},
                }
            ],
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
        if mounts:
            # Image volumes, or an init container that copies one in: not built while Kubernetes runs no replays
            # (`stream`), the only sandboxes that mount one.
            raise SandboxError("image mounts are not built for Kubernetes sandboxes yet: use Modal or Docker")
        from kubernetes import client

        pinned = self.snapshots.ensure(image)
        name = f"sandbox-{secrets.token_hex(6)}"
        body = client.V1Pod.model_validate(self.pod_manifest(name, pinned, network, limits, labels))
        try:
            self.api().create_namespaced_pod(self.namespace, body)
        except client.ApiException as e:
            raise SandboxError(f"kubernetes refused the pod: {e.status} {e.reason} {e.body or ''}".strip()) from e
        sandbox = KubernetesSandbox(self, name, pinned)
        try:
            self._wait_running(name)
            sandbox._sh(CAPTURE, self.scratch, "baseline", timeout=CAPTURE_TIMEOUT, script_name="capture")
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
                why = "; ".join(f"{c.reason}: {c.message}" for c in status.conditions or [] if c.status != "True")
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

    def build(self, dockerfile: str, *, args: dict[str, str], labels=None, context=None, cache=True, timeout=3600):
        raise SandboxError("image builds are not built for Kubernetes sandboxes yet: use Modal or Docker")


class KubernetesSandbox:
    def __init__(self, provider: KubernetesProvider, pod: str, image: str):
        self._provider, self.pod, self.image = provider, pod, image
        self._closed = False

    def exec(self, command: str, *, timeout: int, env: dict[str, str] | None = None) -> Exec:
        return self._run(deadline.argv(command, timeout, env), timeout)

    def stream(self, argv: list[str]):
        # The exec websocket `_run` already uses, held open with stdin: not built while the Kubernetes path is
        # shelved (docs/task-replay.md §5.1).
        raise SandboxError("task replay's streams are not built for Kubernetes sandboxes yet: use Modal or Docker")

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
        """`data` into the file at `path`, a piece per exec, then its size
        checked: a short write must not pass for a whole one."""
        self._sh('mkdir -p "$(dirname "$1")" && : > "$1"', path)
        step = self._provider.chunk_size
        for i in range(0, len(data), step):
            text = base64.b64encode(data[i : i + step]).decode()
            # head -c, not EOF: the v4 exec protocol can't close stdin.
            self._sh('head -c "$1" | base64 -d >> "$2"', str(len(text)), path, stdin=text)
        size = self._sh('wc -c < "$1"', path).strip()
        if size != str(len(data)):
            raise SandboxError(f"wrote {len(data)} bytes to {path} in pod {self.pod}, it has {size}")

    def _download(self, path: str, out: BinaryIO) -> None:
        size = int(self._sh('wc -c < "$1"', path).strip())
        step = self._provider.chunk_size
        for offset in range(0, size, step):
            n = min(step, size - offset)
            text = self._sh('tail -c +"$1" "$3" | head -c "$2" | base64 | tr -d "\\n"', str(offset + 1), str(n), path)
            data = base64.b64decode(text)
            if len(data) != n:
                raise SandboxError(f"read {len(data)} of {n} bytes at {offset} of {path} in pod {self.pod}")
            out.write(data)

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
