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
import subprocess
import tarfile

import pytest
from kubernetes import client
from kubernetes.client import ApiException

from test_sandbox_fakes import FakeRegistry, docker_answers, layer_files, push_image, tar_of
from tuneloop_mining.sandbox.base import Exec, Limits, SandboxError
from tuneloop_mining.sandbox.kubernetes import CAPTURE, KubernetesProvider
from tuneloop_mining.sandbox.registry import Registry, Snapshots

FILES = {"etc": None, "etc/os-release": b"ID=debian\n"}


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


class FakeCluster:
    def __init__(self, scratch):
        self.scratch = scratch
        self.pods, self.deleted, self.execs, self.captures = {}, [], [], []
        self.phases = ["Pending", "Running"]
        self.waiting = None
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

    # The exec stream
    def connect(self, pod, argv, stdin):
        assert pod in self.pods
        self.execs.append(argv)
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
                    "resources": {
                        "requests": {"cpu": "1500m", "memory": "2048Mi"},
                        "limits": {"cpu": "1500m", "memory": "2048Mi"},
                    },
                }
            ],
        },
    }
    sb.close()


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
    provider.start(base)

    assert len(sleeps) == 2
    assert cluster.captures == [(cluster.scratch, "baseline")]
    assert cluster.execs[0][:4] == ["timeout", "-s", "KILL", cluster.execs[0][3]]
    assert cluster.execs[0][4:6] == ["bash", "-c"]


def test_a_pod_that_cannot_start_is_deleted(cluster, ours, base):
    cluster.phases, cluster.waiting = ["Pending"], "ImagePullBackOff"
    with pytest.raises(SandboxError, match="ImagePullBackOff: pull access denied"):
        make(cluster, ours).start(base)
    assert cluster.pods == {} and len(cluster.deleted) == 1


def test_a_pod_that_never_runs_times_out(cluster, ours, base):
    cluster.phases = ["Pending"]
    now = [0.0]

    def sleep(s):
        now[0] += s

    provider = KubernetesProvider(
        snapshots=Snapshots(f"{ours.host}/snaps", Registry()),
        api=cluster,
        connect=cluster.connect,
        scratch=cluster.scratch,
        sleep=sleep,
        clock=lambda: now[0],
        start_timeout=30,
    )
    with pytest.raises(SandboxError, match="not running after 30s"):
        provider.start(base)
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


def test_files_go_in_and_out_in_chunks(cluster, ours, base, tmp_path):
    sb = make(cluster, ours, chunk_size=1000).start(base)
    root = tmp_path / "root"
    data = bytes(range(256)) * 12

    before = len(cluster.execs)
    sb.put(f"{root}/a dir/b.bin", data, mode=0o600)
    assert (root / "a dir" / "b.bin").read_bytes() == data
    assert oct((root / "a dir" / "b.bin").stat().st_mode & 0o777) == oct(0o600)
    assert len(cluster.execs) - before >= 4  # three chunks, then unpack

    sb.put_tar(f"{root}/repo", tar_of({"sub": None, "sub/x.py": b"x = 1\n", "big": data}))
    assert (root / "repo" / "sub" / "x.py").read_bytes() == b"x = 1\n"

    with tarfile.open(fileobj=io.BytesIO(sb.get_tar(f"{root}/repo"))) as t:
        assert {"./sub/x.py", "./big"} <= set(t.getnames())
        assert t.extractfile("./big").read() == data
    # Nothing left behind in the scratch dir.
    assert os.listdir(cluster.scratch) == []


def test_snapshot_appends_what_the_capture_found(cluster, ours, base):
    sb = make(cluster, ours, chunk_size=1000).start(base)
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


def test_image_mounts_and_builds_are_refused_before_a_pod_starts(cluster, ours, base):
    """AL-284's harness image: neither is built for Kubernetes, which runs no replays yet (`stream`)."""
    provider = make(cluster, ours)
    with pytest.raises(SandboxError, match="not built for Kubernetes"):
        provider.start(base, mounts={"/opt/tuneloop": base})
    assert cluster.pods == {}, "no pod made for a sandbox that can't have its mount"
    with pytest.raises(SandboxError, match="not built for Kubernetes"):
        provider.build("FROM scratch\n", args={})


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
