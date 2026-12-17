"""The Kubernetes provider, against a fake API server and exec stream.

The fake stream runs each exec's argv on this machine, so the provider's
own shell (chunked base64 in and out, tar in and out) really runs, against
paths under a temp dir. Only the capture script is answered by the fake: it
needs GNU find, and is run for real by the `-m docker` test at the end.
The registry is test_sandbox_fakes' HTTP fake.
"""

import io
import json
import os
import socket
import subprocess
import sys
import tarfile
import threading
import time

import pytest
import websocket
from kubernetes import client
from kubernetes.client import ApiException
from kubernetes.stream.ws_client import WSClient
from websocket import ABNF, WebSocketException

from test_sandbox_fakes import FakeRegistry, docker_answers, layer_files, push_image, tar_of
from tuneloop_mining.replay import relay
from tuneloop_mining.sandbox.base import KIND, Exec, Limits, SandboxError, SandboxUnavailable
from tuneloop_mining.sandbox.kubernetes import CAPTURE, KubernetesProvider
from tuneloop_mining.sandbox.registry import Registry, Snapshots

FILES = {"etc": None, "etc/os-release": b"ID=debian\n"}
MAKES_AN_IMAGE = {KIND: "task-snapshot"}


class FakeWS:
    """The surface of kubernetes.stream.ws_client.WSClient the provider uses."""

    def __init__(self, fake, argv, stdin):
        self.fake, self.argv, self.stdin_open = fake, argv, stdin
        self.stdin, self.frames, self.channels = [], None, {}
        self.open, self.code = True, None

    def write_stdin(self, data):
        assert self.stdin_open and self.frames is None
        self.stdin.append(data)

    def _run(self):
        argv, timeout = self.argv, None
        if argv[:3] == ["timeout", "-s", "KILL"]:
            timeout, argv = int(argv[3]), argv[4:]
        if CAPTURE in argv:
            out, err, self.code = "", "", self.fake.capture(*argv[-2:])
        else:
            try:
                p = subprocess.run(argv, input="".join(self.stdin).encode(), capture_output=True, timeout=timeout)
                out, err, self.code = p.stdout.decode(), p.stderr.decode(), p.returncode
            except subprocess.TimeoutExpired as e:
                out, err, self.code = (e.stdout or b"").decode(), (e.stderr or b"").decode(), 137
        # Small frames, so output arrives over many updates.
        self.frames = [(1, out[i : i + 4096]) for i in range(0, len(out), 4096)] + [(2, err)]

    def update(self, timeout=0):
        if self.fake.broken:
            raise ConnectionResetError("connection reset by peer")
        if self.frames is None:
            self._run()
        if self.frames:
            channel, data = self.frames.pop(0)
            self.channels[channel] = self.channels.get(channel, "") + data
        else:
            self.open = False

    def is_open(self):
        return self.open

    def read_stdout(self, timeout=None):
        return self.channels.pop(1, "")

    def read_stderr(self, timeout=None):
        return self.channels.pop(2, "")

    @property
    def returncode(self):
        return None if self.open else self.code

    def close(self):
        self.open = False


class FakeExecStream(WSClient):
    """The client's own WSClient in binary mode with stdin, over a socket pair, with a fake kubelet at the far end
    (`Kubelet`): what `stream` holds open. Every frame is a real websocket frame, written and read by
    websocket-client, so what the provider does with the client is what it does against a cluster. It keeps the
    client's copy of everything printed (`_all`, which `capture_all` turns off and `stream()` never passes), and
    notes the thread of every call on the websocket."""

    def __init__(self, argv):
        near, far = socket.socketpair()
        # Deep buffers, as a network path's are: frames wait for the reader rather than the reader for them.
        for end in (near, far):
            end.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4 << 20)
            end.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 << 20)
        self.threads: set[int] = set()
        self.sent: list[int] = []  # the size of each stdin frame that reached the command
        self.sock = NearEnd(near, self.threads)
        self.kept = io.BytesIO()
        self._all = self.kept
        self._connected, self._channels, self._closed_channels, self._returncode = True, {}, set(), None
        self.subprotocol, self.binary, self.newline = "v5.channel.k8s.io", True, b"\n"
        self.kubelet = Kubelet(argv, far, self.sent)

    def drop(self):
        """The connection lost, as a network loses it: no close frame."""
        self.kubelet.hang_up()


class NearEnd(websocket.WebSocket):
    """The client's end of the socket pair, noting the thread of every call."""

    def __init__(self, sock, threads):
        super().__init__()
        self.sock, self.connected, self._threads = sock, True, threads

    def send(self, payload, opcode=ABNF.OPCODE_TEXT):
        self._threads.add(threading.get_ident())
        return super().send(payload, opcode)

    def recv_data_frame(self, control_frame=False):
        self._threads.add(threading.get_ident())
        return super().recv_data_frame(control_frame)

    def close(self, *args, **kwargs):
        self._threads.add(threading.get_ident())
        super().close(*args, **kwargs)


class Kubelet:
    """The far end of a FakeExecStream: runs argv on this machine. Its stdout and stderr go back in frames of
    32 KiB, the kubelet's, as fast as the socket takes them; then its exit status and a close frame. Stdin comes
    from the frames sent, through a buffer of its own, as the network's: a command blocked on its full stdout
    doesn't block the sender."""

    CHUNK = 32 << 10

    def __init__(self, argv, sock, sent):
        if argv[:3] == ["timeout", "-s", "KILL"]:
            argv = argv[4:]  # no GNU timeout on macOS; nothing here runs long
        self.raw = sock  # websocket-client lets go of its socket once the connection ends
        self.ws = websocket.WebSocket()
        self.ws.sock, self.ws.connected = sock, True
        self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.sent = sent
        self._wire: list = []
        self._wired = threading.Condition()
        outs = [
            threading.Thread(target=self._out, args=(c, f), daemon=True)
            for c, f in ((1, self.proc.stdout), (2, self.proc.stderr))
        ]
        for t in outs:
            t.start()
        threading.Thread(target=self._exit, args=(outs,), daemon=True).start()
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._feed, daemon=True).start()

    def _send(self, data: bytes) -> None:
        self.ws.send_frame(ABNF(1, 0, 0, 0, ABNF.OPCODE_BINARY, 0, data))  # unmasked, as a server's are

    def _out(self, channel, pipe):
        try:
            while data := os.read(pipe.fileno(), self.CHUNK):
                self._send(bytes([channel]) + data)
        except (OSError, WebSocketException):
            pass  # the connection went

    def _exit(self, outs):
        for t in outs:
            t.join()
        code = self.proc.wait()
        if code == 0:
            status = {"status": "Success"}
        else:
            status = {"status": "Failure", "details": {"causes": [{"reason": "ExitCode", "message": str(code)}]}}
        try:
            self._send(b"\x03" + json.dumps(status).encode())
            self.ws.send_close()
        except (OSError, WebSocketException):
            pass

    def _read(self):
        try:
            while True:
                op, frame = self.ws.recv_data_frame(True)  # answers the client's close frame with its own
                if op == ABNF.OPCODE_CLOSE:
                    break
                channel, data = frame.data[0], frame.data[1:]
                if channel == 0:
                    self.sent.append(len(data))
                    self._put(data)
                elif channel == 255 and data == b"\x00":  # the v5 protocol's CLOSE of stdin
                    self._put(None)
        except (OSError, WebSocketException):
            pass
        finally:
            self.hang_up()

    def _put(self, data):
        with self._wired:
            self._wire.append(data)
            self._wired.notify()

    def _feed(self):
        while True:
            with self._wired:
                while not self._wire:
                    self._wired.wait()
                data = self._wire.pop(0)
            try:
                if data is None:
                    self.proc.stdin.close()
                    return
                self.proc.stdin.write(data)
                self.proc.stdin.flush()
            except (BrokenPipeError, ValueError):
                return

    def hang_up(self):
        if self.proc.poll() is None:
            self.proc.kill()
        try:
            self.raw.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


class FakeCluster:
    def __init__(self, scratch):
        self.scratch = scratch
        self.pods, self.deleted, self.execs, self.captures, self.streams = {}, [], [], [], []
        self.phases = ["Pending", "Running"]
        self.waiting = None
        self.unschedulable = None  # the scheduler's message, for a pod no node has room for
        self.forbidden = False
        self.broken = False
        self.layer_tar, self.gone = tar_of({}), b""

    # CoreV1Api
    def create_namespaced_pod(self, namespace, body):
        assert isinstance(body, client.V1Pod)
        self.pods[body.metadata.name] = (namespace, body)

    def read_namespaced_pod(self, name, namespace):
        phase = self.phases.pop(0) if len(self.phases) > 1 else self.phases[0]
        status = {"phase": phase}
        if self.waiting:
            status["containerStatuses"] = [
                {
                    "name": "sandbox",
                    "image": "x",
                    "imageID": "",
                    "ready": False,
                    "restartCount": 0,
                    "state": {"waiting": {"reason": self.waiting, "message": "pull access denied"}},
                }
            ]
        if self.unschedulable:
            status["conditions"] = [
                {"type": "PodScheduled", "status": "False", "reason": "Unschedulable", "message": self.unschedulable}
            ]
        return client.V1Pod.model_validate({"metadata": {"name": name}, "status": status})

    def delete_namespaced_pod(self, name, namespace, grace_period_seconds=None):
        if name not in self.pods:
            raise ApiException(status=404, reason="Not Found")
        del self.pods[name]
        self.deleted.append((name, grace_period_seconds))

    def list_namespaced_pod(self, namespace, limit=None):
        if self.forbidden:
            raise ApiException(status=403, reason="Forbidden")
        return client.V1PodList(items=[])

    # The exec stream: one-shot commands as text, a held-open one in binary.
    def connect(self, pod, argv, stdin, binary=False):
        assert pod in self.pods
        self.execs.append(argv)
        if binary:
            assert stdin
            self.streams.append(FakeExecStream(argv))
            return self.streams[-1]
        return FakeWS(self, argv, stdin)

    def capture(self, scratch, mode):
        self.captures.append((scratch, mode))
        if mode == "diff":
            with open(f"{scratch}/layer.tar", "wb") as f:
                f.write(self.layer_tar)
            with open(f"{scratch}/gone", "wb") as f:
                f.write(self.gone)
        return 0


@pytest.fixture
def ours():
    reg = FakeRegistry()
    yield reg
    reg.close()


@pytest.fixture
def base(ours):
    return f"{ours.host}/snaps@{push_image(ours, 'snaps', 'base', FILES)}"


@pytest.fixture
def cluster(tmp_path):
    os.makedirs(tmp_path / "scratch")
    return FakeCluster(str(tmp_path / "scratch"))


def make(cluster, ours, **kw):
    return KubernetesProvider(
        snapshots=Snapshots(f"{ours.host}/snaps", Registry()),
        api=cluster,
        connect=cluster.connect,
        scratch=cluster.scratch,
        sleep=lambda s: None,
        **kw,
    )


def pod_dict(cluster):
    ((namespace, body),) = cluster.pods.values()
    return namespace, client.ApiClient().sanitize_for_serialization(body)


def test_pod_is_isolated_and_limited(cluster, ours, base):
    provider = make(cluster, ours, namespace="sbx", runtime_class="gvisor", node_selector={"pool": "gvisor"})
    sb = provider.start(base, limits=Limits(cpu=1.5, memory_mb=2048, timeout_s=900), labels={"tuneloop.dev/org": "o"})

    namespace, pod = pod_dict(cluster)
    assert namespace == "sbx"
    name = pod["metadata"]["name"]
    assert pod == {
        "apiVersion": "v1",
        "kind": "Pod",
        "metadata": {
            "name": name,
            "namespace": "sbx",
            "labels": {
                "tuneloop.dev/org": "o",
                "tuneloop.dev/sandbox-network": "none",
                "app.kubernetes.io/managed-by": "tuneloop-mining",
            },
            # A node running a sandbox is not the cluster autoscaler's to take away.
            "annotations": {"cluster-autoscaler.kubernetes.io/safe-to-evict": "false"},
        },
        "spec": {
            "runtimeClassName": "gvisor",
            "nodeSelector": {"pool": "gvisor"},
            "automountServiceAccountToken": False,
            "enableServiceLinks": False,
            "restartPolicy": "Never",
            "activeDeadlineSeconds": 900,
            "terminationGracePeriodSeconds": 0,
            "containers": [
                {
                    "name": "sandbox",
                    "image": base,
                    "imagePullPolicy": "IfNotPresent",
                    "command": ["sleep", "infinity"],
                    "workingDir": "/",
                    "securityContext": {"runAsUser": 0, "runAsGroup": 0},
                    # CPU may burst to twice the request on a node's idle cores; memory is held to its request.
                    "resources": {
                        "requests": {"cpu": "1500m", "memory": "2048Mi"},
                        "limits": {"cpu": "3000m", "memory": "2048Mi"},
                    },
                }
            ],
        },
    }
    sb.close()


def test_cpu_burst_sets_the_cpu_limit(cluster, ours, base):
    make(cluster, ours, cpu_burst=1.0).start(base, limits=Limits(cpu=2, memory_mb=8192, timeout_s=900))
    _, pod = pod_dict(cluster)
    resources = pod["spec"]["containers"][0]["resources"]
    assert resources["requests"] == resources["limits"] == {"cpu": "2000m", "memory": "8192Mi"}


def test_network_and_optional_scheduling(cluster, ours, base):
    make(cluster, ours, runtime_class="", node_selector=None).start(base, network=True)
    _, pod = pod_dict(cluster)
    assert pod["metadata"]["labels"]["tuneloop.dev/sandbox-network"] == "egress"
    assert "runtimeClassName" not in pod["spec"] and "nodeSelector" not in pod["spec"]


def test_start_waits_for_running_then_records_a_baseline(cluster, ours, base):
    cluster.phases = ["Pending", "Pending", "Running"]
    sleeps = []
    provider = KubernetesProvider(
        snapshots=Snapshots(f"{ours.host}/snaps", Registry()),
        api=cluster,
        connect=cluster.connect,
        scratch=cluster.scratch,
        sleep=sleeps.append,
    )
    provider.start(base, labels=MAKES_AN_IMAGE)

    assert len(sleeps) == 2
    assert cluster.captures == [(cluster.scratch, "baseline")]
    assert cluster.execs[0][:4] == ["timeout", "-s", "KILL", cluster.execs[0][3]]
    assert cluster.execs[0][4:6] == ["bash", "-c"]


def test_only_a_sandbox_that_makes_an_image_records_a_baseline(cluster, ours, base):
    """The baseline lists every path on the root filesystem, which under gVisor takes a while; a run's or a
    judgment's sandbox never snapshots, so it starts without one. One that does is labelled with what it makes."""
    sb = make(cluster, ours).start(base, labels={"tuneloop.dev/org": "o"})
    assert cluster.captures == []
    with pytest.raises(SandboxError, match="baseline"):
        sb.snapshot()
    make(cluster, ours).start(base, labels=MAKES_AN_IMAGE)
    assert cluster.captures == [(cluster.scratch, "baseline")]


def test_a_pod_that_cannot_start_is_deleted(cluster, ours, base):
    cluster.phases, cluster.waiting = ["Pending"], "ImagePullBackOff"
    with pytest.raises(SandboxError, match="ImagePullBackOff: pull access denied"):
        make(cluster, ours).start(base)
    assert cluster.pods == {} and len(cluster.deleted) == 1


def timed(cluster, ours, start_timeout):
    """A provider on a clock its sleeps move."""
    now = [0.0]

    def sleep(s):
        now[0] += s

    return KubernetesProvider(
        snapshots=Snapshots(f"{ours.host}/snaps", Registry()),
        api=cluster,
        connect=cluster.connect,
        scratch=cluster.scratch,
        sleep=sleep,
        clock=lambda: now[0],
        start_timeout=start_timeout,
    )


def test_a_pod_that_never_runs_times_out(cluster, ours, base):
    cluster.phases = ["Pending"]
    with pytest.raises(SandboxError, match="not running after 30s") as e:
        timed(cluster, ours, 30).start(base)
    assert not isinstance(e.value, SandboxUnavailable)
    assert cluster.pods == {}


def test_a_pod_no_node_has_room_for_is_unavailable(cluster, ours, base):
    """A full cluster is no failure of the work's: it is handed back to wait for room, its attempt not spent."""
    cluster.phases = ["Pending"]
    cluster.unschedulable = "0/4 nodes are available: 1 Insufficient cpu, 1 Insufficient memory."
    with pytest.raises(
        SandboxUnavailable, match="no node had room for it within 30s: 0/4 nodes are available: 1 Insuf"
    ):
        timed(cluster, ours, 30).start(base)
    assert cluster.pods == {}


def test_start_copies_a_foreign_image_first(cluster, ours):
    public = FakeRegistry()
    try:
        digest = push_image(public, "library/debian", "12", FILES)
        ours.repos.add("snaps")
        make(cluster, ours).start(f"{public.host}/library/debian:12")
        _, pod = pod_dict(cluster)
        assert pod["spec"]["containers"][0]["image"] == f"{ours.host}/snaps@{digest}"
        assert ("snaps", digest) in ours.manifests
    finally:
        public.close()


def test_exec_collects_every_frame(cluster, ours, base):
    sb = make(cluster, ours).start(base)
    result = sb.exec(
        "for i in $(seq 3000); do printf 'line %s\\n' $i; done; echo \"$A\" >&2; exit 3", timeout=20, env={"A": "a b"}
    )

    assert result.code == 3
    assert result.stdout.splitlines() == [f"line {i}" for i in range(1, 3001)]
    assert result.stderr == "a b\n"
    assert cluster.execs[-1][:6] == ["timeout", "-s", "KILL", "20", "env", "A=a b"]


def test_exec_timeout_is_code_none(cluster, ours, base):
    sb = make(cluster, ours).start(base)
    assert sb.exec("sleep 5", timeout=1) == Exec(None, "", "")


def test_a_broken_stream_is_a_sandbox_error(cluster, ours, base):
    sb = make(cluster, ours).start(base)
    cluster.broken = True
    with pytest.raises(SandboxError, match="stream broke.*reset"):
        sb.exec("true", timeout=5)


def test_files_go_in_and_out(cluster, ours, base, tmp_path):
    sb = make(cluster, ours).start(base)
    root = tmp_path / "root"
    data = bytes(range(256)) * 12

    sb.put(f"{root}/a dir/b.bin", data, mode=0o600)
    assert (root / "a dir" / "b.bin").read_bytes() == data
    assert oct((root / "a dir" / "b.bin").stat().st_mode & 0o777) == oct(0o600)

    sb.put_tar(f"{root}/repo", tar_of({"sub": None, "sub/x.py": b"x = 1\n", "big": data}))
    assert (root / "repo" / "sub" / "x.py").read_bytes() == b"x = 1\n"

    with tarfile.open(fileobj=io.BytesIO(sb.get_tar(f"{root}/repo"))) as t:
        assert {"./sub/x.py", "./big"} <= set(t.getnames())
        assert t.extractfile("./big").read() == data
    # Nothing left behind in the scratch dir.
    assert os.listdir(cluster.scratch) == []


def test_a_file_moves_over_one_exec_whatever_its_size(cluster, ours, base, tmp_path):
    """A repo's checkout or a snapshot's tar can be gigabytes. In base64 pieces, an exec each, 512 MiB took 34 s
    out of a sandbox; over one binary exec, 2.2 s (2026-11-21)."""
    sb = make(cluster, ours).start(base)
    root = tmp_path / "root"
    large = os.urandom(20 << 20)

    def execs(move):
        before = len(cluster.execs)
        got = move()
        return len(cluster.execs) - before, got

    assert execs(lambda: sb.put(f"{root}/small/f", b"x"))[0] == execs(lambda: sb.put(f"{root}/large/f", large))[0]
    assert (root / "large" / "f").read_bytes() == large

    (small_n, _), (large_n, tar) = (
        execs(lambda: sb.get_tar(f"{root}/small")),
        execs(lambda: sb.get_tar(f"{root}/large")),
    )
    assert small_n == large_n
    with tarfile.open(fileobj=io.BytesIO(tar)) as t:
        assert t.extractfile("./f").read() == large


def test_snapshot_appends_what_the_capture_found(cluster, ours, base):
    sb = make(cluster, ours).start(base, labels=MAKES_AN_IMAGE)
    cluster.layer_tar = tar_of({"srv/repo": None, "srv/repo/a.py": b"print(1)\n" * 300})
    cluster.gone = b"etc/os-release\0"

    ref = sb.snapshot()

    host_repo, digest = ref.split("@")
    assert host_repo == f"{ours.host}/snaps"
    _, manifest = ours.manifest("snaps", digest)
    _, base_manifest = ours.manifest("snaps", base.split("@")[1])
    assert manifest["layers"][:-1] == base_manifest["layers"]
    files = layer_files(ours.blob("snaps", manifest["layers"][-1]["digest"]))
    assert files["srv/repo/a.py"] == b"print(1)\n" * 300
    assert "etc/.wh.os-release" in files
    config = json.loads(ours.blob("snaps", manifest["config"]["digest"]))
    assert len(config["rootfs"]["diff_ids"]) == 2
    assert cluster.captures[-1] == (cluster.scratch, "diff")
    assert set(os.listdir(cluster.scratch)) == set()  # the fake writes no marker; ours are cleaned
    assert len(cluster.pods) == 1  # still running

    # A second snapshot is again relative to the image the pod started from.
    second = sb.snapshot()
    _, again = ours.manifest("snaps", second.split("@")[1])
    assert len(again["layers"]) == len(base_manifest["layers"]) + 1


def test_a_mount_is_an_image_volume_read_only_at_its_path(cluster, ours, base):
    """AL-284's harness image, as Kubernetes mounts an image: an image volume (on in EKS 1.37, checked
    2026-11-20), its files at the path and nothing written there."""
    harness = f"{ours.host}/snaps@{push_image(ours, 'snaps', 'harness', {'bin': None, 'bin/claude': b'#!/bin/sh'})}"
    make(cluster, ours).start(base, mounts={"/opt/tuneloop": harness})
    _, pod = pod_dict(cluster)
    (volume,) = pod["spec"]["volumes"]
    assert volume["image"] == {"reference": harness, "pullPolicy": "IfNotPresent"}
    (container,) = pod["spec"]["containers"]
    assert container["volumeMounts"] == [{"name": volume["name"], "mountPath": "/opt/tuneloop", "readOnly": True}]


def test_a_mounts_image_from_elsewhere_is_copied_in_first(cluster, ours, base):
    """As the pod's own image: every image a sandbox runs is the deployment's registry's, by digest."""
    public = FakeRegistry()
    try:
        digest = push_image(public, "tuneloop/harness", "abc", {"bin": None})
        make(cluster, ours).start(base, mounts={"/opt/tuneloop": f"{public.host}/tuneloop/harness:abc"})
        _, pod = pod_dict(cluster)
        assert pod["spec"]["volumes"][0]["image"]["reference"] == f"{ours.host}/snaps@{digest}"
    finally:
        public.close()


def test_pull_copies_a_published_image_in_and_pins_it(cluster, ours):
    """How the published harness image becomes the organization's (`harness_image.ensure`)."""
    public = FakeRegistry()
    try:
        digest = push_image(public, "tuneloop/harness", "abc", {"bin": None})
        ours.repos.add("snaps")
        assert make(cluster, ours).pull(f"{public.host}/tuneloop/harness:abc") == f"{ours.host}/snaps@{digest}"
        assert cluster.pods == {}, "a pull starts no pod"
    finally:
        public.close()


def test_builds_are_refused(cluster, ours):
    """No image builder in the cluster (docs/internal/sandbox-images.md): a harness image is pulled, and an organization
    on Kubernetes has no repo images written for it (`recipe_job.writes`)."""
    with pytest.raises(SandboxError, match="not built for Kubernetes"):
        make(cluster, ours).build("FROM scratch\n", args={})


def read_until(stream, want: bytes, within: float = 10) -> bytes:
    got, give_up = b"", time.monotonic() + within
    for chunk in stream.chunks():
        got += chunk
        if want in got or time.monotonic() > give_up:
            break
    return got


def test_a_stream_carries_bytes_both_ways_and_ends_when_its_stdin_does(cluster, ours, base):
    """The relay's frames are binary, so the exec is held open in binary mode, and what is sent arrives byte for
    byte; closing the stream ends the command's stdin, and its output then ends."""
    sb = make(cluster, ours).start(base)
    s = sb.stream(["cat"])
    payload = bytes(range(256)) * 4
    s.send(payload)
    assert read_until(s, payload) == payload
    s.close()
    assert b"".join(s.chunks()) == b""  # cat saw its stdin end and exited; nothing more, and no error


def test_a_large_send_goes_in_frames_of_a_bounded_size(cluster, ours, base):
    """A late request in a long session is about a megabyte; a websocket frame that size is the API server's to
    refuse, so it goes as several."""
    sb = make(cluster, ours).start(base)
    s = sb.stream(["cat"])
    payload = os.urandom(1 << 20)
    s.send(payload)
    assert read_until(s, payload[-64:], within=20) == payload
    assert max(cluster.streams[0].sent) <= 256 << 10 and len(cluster.streams[0].sent) >= 4
    s.close()


def test_a_long_fast_output_comes_through_as_fast_as_it_is_read(cluster, ours, base):
    """A snapshot's tar is gigabytes, sent as fast as the kubelet's 32 KiB frames go. Reading them must cost the
    same per frame however many came before: 512 MiB out of a sandbox once held the pump for minutes."""
    sb = make(cluster, ours).start(base)
    s = sb.stream(["head", "-c", str(128 << 20), "/dev/zero"])
    got = []

    def read():
        got.append(sum(len(c) for c in s.chunks()))

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    reader.join(30)
    assert got == [128 << 20]


def test_a_reader_that_falls_behind_holds_the_command_back(cluster, ours, base, tmp_path):
    """A replay worker holds a few GiB at most: a snapshot's tar waits in the sandbox for a reader that is behind,
    not in the worker's memory."""
    sb = make(cluster, ours).start(base)
    wrote = tmp_path / "wrote"
    s = sb.stream(["sh", "-c", f"head -c {64 << 20} /dev/zero && touch {wrote}"])
    time.sleep(2)
    assert not wrote.exists(), "the command could write all of it with nobody reading"
    assert sum(len(c) for c in s.chunks()) == 64 << 20
    assert wrote.exists()


def test_a_stream_drops_its_stderr_and_keeps_no_copy_of_what_it_carried(cluster, ours, base):
    """Hours of a relay's traffic, hundreds of MB, would otherwise sit in the client's buffers: its stderr unread,
    and its copy of everything."""
    sb = make(cluster, ours).start(base)
    s = sb.stream(["sh", "-c", "echo noise >&2; cat"])
    s.send(b"signal")
    assert read_until(s, b"signal") == b"signal"
    s.close()
    list(s.chunks())
    ws = cluster.streams[0]
    assert ws.kept.getvalue() == b"", "the client's copy of everything is turned off"
    assert 2 not in ws._channels, "stderr is read away, not kept"


def test_one_thread_drives_the_websocket_whoever_sends(cluster, ours, base):
    """The relay sends from several threads and reads in another; a TLS connection read and written from two
    threads at once isn't safe, so one thread of the stream's own makes every call on it."""
    sb = make(cluster, ours).start(base)
    s = sb.stream(["cat"])
    senders = [threading.Thread(target=s.send, args=(b"x" * 100,)) for _ in range(8)]
    for t in senders:
        t.start()
    for t in senders:
        t.join()
    assert read_until(s, b"x" * 800) == b"x" * 800
    s.close()
    list(s.chunks())
    ws = cluster.streams[0]
    assert len(ws.threads) == 1 and threading.get_ident() not in ws.threads


def test_a_broken_stream_is_an_os_error_to_its_reader_and_its_senders(cluster, ours, base):
    """What the relay counts as its stream breaking (`Relay._read`, `_beat`), so the cell says why it ended."""
    sb = make(cluster, ours).start(base)
    s = sb.stream(["cat"])
    cluster.streams[0].drop()
    with pytest.raises(OSError, match="lost"):
        list(s.chunks())
    with pytest.raises(OSError):
        s.send(b"more")


def test_closing_the_sandbox_ends_its_streams(cluster, ours, base):
    """On the v4 protocol stdin can't be closed, so a stream's command would run until its pod went."""
    sb = make(cluster, ours).start(base)
    s = sb.stream(["cat"])
    sb.close()
    assert b"".join(s.chunks()) == b""
    assert not cluster.streams[0].is_open()


def test_the_relay_works_over_a_kubernetes_stream(cluster, ours, base):
    """The sandbox's half of the relay, run here as the provider would run it, answers the worker's half."""
    sb = make(cluster, ours).start(base)
    env_port, port = (relay_port() for _ in range(2))
    s = sb.stream(
        [sys.executable, "-m", "tuneloop_mining.replay.relay_server", "--port", str(port), "--env-port", str(env_port)]
    )
    asked = []

    def environment(method, path, body):
        asked.append((method, path, body))
        return 200, {"output": "recorded"}

    link = relay.Relay(
        s, "http://127.0.0.1:1", "tl_sk_mining", tag=lambda: "c/agent-1", environment=environment
    ).start()
    try:
        import requests

        r = requests.post(f"http://127.0.0.1:{env_port}/decide", data=b'{"command": "ls"}', timeout=10)
        assert r.status_code == 200 and r.json() == {"output": "recorded"}
        assert asked == [("POST", "/decide", b'{"command": "ls"}')]
    finally:
        link.close()


def relay_port() -> int:
    import socket

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def test_close_deletes_the_pod_once(cluster, ours, base):
    sb = make(cluster, ours).start(base)
    sb.close()
    sb.close()
    assert len(cluster.deleted) == 1 and cluster.deleted[0][1] == 0


def test_check_says_what_is_wrong(cluster, ours):
    provider = make(cluster, ours, namespace="sbx")
    with pytest.raises(SandboxError, match="snaps"):
        provider.check()  # no repository yet
    ours.repos.add("snaps")
    provider.check()
    cluster.forbidden = True
    with pytest.raises(SandboxError, match="403.*sbx|sbx.*403"):
        provider.check()


# The capture script itself, in a real Linux container.


@pytest.mark.docker
def test_capture_script_in_a_real_container(tmp_path):
    if not docker_answers():
        pytest.skip("`docker version` did not answer within 5 seconds")
    from tuneloop_mining.sandbox.docker import DockerProvider
    from tuneloop_mining.sandbox.layer import build_layer, parse_listing

    sb = DockerProvider().start("debian:bookworm-slim", limits=Limits(cpu=1, memory_mb=512, timeout_s=300))
    try:
        sb.put("/tmp/capture.sh", CAPTURE.encode())
        assert sb.exec("bash /tmp/capture.sh /.tuneloop baseline", timeout=120).code == 0
        sb.put_tar("/srv/repo", tar_of({"a.py": b"1\n"}))  # old mtimes: only ctime says it is new
        change = (
            "rm /etc/issue && rm -rf /usr/share/doc/apt && rm -rf /var/lib/apt/lists && ln -s /x /var/lib/apt/lists"
        )
        assert sb.exec(change, timeout=30).code == 0
        assert sb.exec("bash /tmp/capture.sh /.tuneloop diff", timeout=300).code == 0

        with tarfile.open(fileobj=io.BytesIO(sb.get_tar("/.tuneloop"))) as t:
            (tmp_path / "layer.tar").write_bytes(t.extractfile("./layer.tar").read())
            gone = parse_listing(t.extractfile("./gone").read())
        build_layer(str(tmp_path / "layer.tar"), gone, str(tmp_path / "layer.gz"))
        import gzip

        with tarfile.open(fileobj=io.BytesIO(gzip.decompress((tmp_path / "layer.gz").read_bytes()))) as t:
            names = set(t.getnames())
        assert {"srv/repo/a.py", "etc/.wh.issue", "usr/share/doc/.wh.apt", "var/lib/apt/lists"} <= names
        assert not any(n.startswith(("usr/share/doc/apt/", "var/lib/apt/lists/", "tmp/", ".tuneloop")) for n in names)
    finally:
        sb.close()
