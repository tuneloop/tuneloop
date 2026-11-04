"""The Modal provider, against a fake SDK.

The fake records every call, and one test binds each recorded call against
the installed SDK's own signatures, so a misnamed keyword (the snapshot's
`ttl`, the `client`) fails here rather than on Modal. Its sandboxes run
`bash -c` on this machine, against paths under a temp dir, so the
provider's file transfer really runs.
"""

import inspect
import io
import os
import subprocess
import tarfile
from types import SimpleNamespace

import pytest

from test_sandbox_fakes import tar_of
from tuneloop_mining.sandbox.base import Exec, Limits, SandboxError, Sidecar
from tuneloop_mining.sandbox.modal import ModalProvider


class FakeError(Exception):
    pass


class FakeAuthError(FakeError):
    pass


class FakeNotFoundError(FakeError):
    pass


class FakeSecret:
    def __init__(self, sdk, name):
        self.sdk, self.name = sdk, name

    def __eq__(self, other):
        return isinstance(other, FakeSecret) and other.name == self.name

    def hydrate(self, *args, **kw):
        self.sdk.record("Secret.hydrate", (self, *args), kw)
        if self.name in self.sdk.missing:
            raise FakeNotFoundError(f"Secret '{self.name}' not found in environment 'main'")
        return self


class FakeProcess:
    def __init__(self, out, err, code):
        self.stdout = SimpleNamespace(read=lambda: out)
        self.stderr = SimpleNamespace(read=lambda: err)
        self._code = code

    def wait(self):
        return self._code


class FakeStreamProcess:
    """A held-open exec: a local subprocess on pipes, as Modal's binary ContainerProcess reads."""

    def __init__(self, sdk, argv):
        self.sdk = sdk
        self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.stdin = SimpleNamespace(write=self._write, drain=self._drain, write_eof=self._eof)
        self.stdout = iter(lambda: self.proc.stdout.read1(65536), b"")

    def _write(self, data):
        self.sdk.record("StreamWriter.write", (None, data), {})
        self.proc.stdin.write(data)

    def _drain(self):
        self.sdk.record("StreamWriter.drain", (None,), {})
        if not self.proc.stdin.closed:  # Modal drains after write_eof, to send it
            self.proc.stdin.flush()

    def _eof(self):
        self.sdk.record("StreamWriter.write_eof", (None,), {})
        self.proc.stdin.close()


class FakeContainerExec:
    """What exec is on a sandbox and on a sidecar: bash on this machine, or a stream when asked for bytes."""

    def __init__(self, sdk, name):
        self.sdk, self.name = sdk, name

    def exec(self, *args, **kw):
        self.sdk.record(f"{self.name}.exec", (self, *args), kw)
        if kw.get("text") is False:
            return FakeStreamProcess(self.sdk, list(args))
        if self.sdk.timeout_next:
            self.sdk.timeout_next = False
            return FakeProcess("partial", "", -1)
        p = subprocess.run(list(args), capture_output=True, text=True, env={**os.environ, **(kw.get("env") or {})},
                           cwd=kw.get("workdir"))
        return FakeProcess(p.stdout, p.stderr, p.returncode)


class FakeSidecar(FakeContainerExec):
    def __init__(self, sdk):
        super().__init__(sdk, "SidecarContainer")
        self.filesystem = SimpleNamespace(write_bytes=self._write, read_bytes=lambda p: open(p, "rb").read())

    def _write(self, data, remote_path):
        self.sdk.record("SandboxFilesystem.write_bytes", (None, data, remote_path), {})
        os.makedirs(os.path.dirname(remote_path), exist_ok=True)
        with open(remote_path, "wb") as f:
            f.write(data)


class FakeSandbox:
    def __init__(self, sdk):
        self.sdk = sdk
        self.filesystem = SimpleNamespace(write_bytes=self._write, read_bytes=self._read)
        self.terminated = 0
        self.sidecars = []
        self._experimental_sidecars = SimpleNamespace(create=self._sidecar)

    def _sidecar(self, *args, **kw):
        self.sdk.record("SidecarManager.create", (None, *args), kw)
        self.sidecars.append(FakeSidecar(self.sdk))
        return self.sidecars[-1]

    def exec(self, *args, **kw):
        if kw.get("text") is False:
            self.sdk.record("Sandbox.exec", (self, *args), kw)
            return FakeStreamProcess(self.sdk, list(args))
        self.sdk.record("Sandbox.exec", (self, *args), kw)
        if self.sdk.timeout_next:
            self.sdk.timeout_next = False
            return FakeProcess("partial", "", -1)
        p = subprocess.run(list(args), capture_output=True, text=True, env={**os.environ, **(kw.get("env") or {})},
                           cwd=kw.get("workdir"))
        return FakeProcess(p.stdout, p.stderr, p.returncode)

    def _write(self, data, remote_path):
        self.sdk.record("SandboxFilesystem.write_bytes", (None, data, remote_path), {})
        os.makedirs(os.path.dirname(remote_path), exist_ok=True)
        with open(remote_path, "wb") as f:
            f.write(data)

    def _read(self, remote_path):
        self.sdk.record("SandboxFilesystem.read_bytes", (None, remote_path), {})
        with open(remote_path, "rb") as f:
            return f.read()

    def snapshot_filesystem(self, *args, **kw):
        self.sdk.record("Sandbox.snapshot_filesystem", (self, *args), kw)
        return SimpleNamespace(object_id="im-snap1")

    def terminate(self, *args, **kw):
        self.sdk.record("Sandbox.terminate", (self, *args), kw)
        self.terminated += 1


class FakeSDK:
    """Stands in for the `modal` module."""

    def __init__(self):
        self.calls = []
        self.client, self.app = SimpleNamespace(name="client"), SimpleNamespace(name="app")
        self.sandboxes = []
        self.timeout_next = False
        self.refuse = False
        self.missing = set()  # Secret names the workspace has none of
        self.exception = SimpleNamespace(Error=FakeError, AuthError=FakeAuthError, NotFoundError=FakeNotFoundError)
        sdk = self

        def hello(*args, **kw):
            sdk.record("Client.hello", (sdk.client, *args), kw)
            if sdk.refuse:
                raise FakeAuthError("Token ID is malformed")

        self.client.hello = hello
        self.Client = SimpleNamespace(from_credentials=self._from_credentials)
        self.App = SimpleNamespace(lookup=lambda *a, **kw: self.record("App.lookup", a, kw) or self.app)
        self.Image = SimpleNamespace(
            from_id=lambda *a, **kw: self.record("Image.from_id", (None, *a), kw) or SimpleNamespace(id=a[0]),
            from_registry=lambda *a, **kw: self.record("Image.from_registry", a, kw) or self._registry_image(a[0]))
        self.stream_type = SimpleNamespace(StreamType=SimpleNamespace(DEVNULL="devnull", PIPE="pipe"))
        self.Sandbox = SimpleNamespace(create=self._create)
        self.Secret = SimpleNamespace(
            from_name=lambda *a, **kw: self.record("Secret.from_name", a, kw) or FakeSecret(self, a[0]))

    def record(self, name, args, kw):
        self.calls.append((name, args, kw))

    def _registry_image(self, tag):
        image = SimpleNamespace(tag=tag)
        image.build = lambda *a, **kw: self.record("Image.build", (image, *a), kw) or SimpleNamespace(built=tag)
        return image

    def named(self, name):
        return [(a, kw) for n, a, kw in self.calls if n == name]

    def _from_credentials(self, *args, **kw):
        self.record("Client.from_credentials", (None, *args), kw)
        return self.client

    def _create(self, *args, **kw):
        self.record("Sandbox.create", args, kw)
        self.sandboxes.append(FakeSandbox(self))
        return self.sandboxes[-1]


@pytest.fixture
def sdk():
    return FakeSDK()


@pytest.fixture
def provider(sdk, tmp_path):
    return ModalProvider("ak-id", "as-secret", sdk=sdk, scratch=str(tmp_path / "scratch"))


def test_start_creates_a_sandbox_in_the_app(provider, sdk):
    provider.start("debian:12", limits=Limits(cpu=1.5, memory_mb=2048, timeout_s=900), labels={"org": "o"})
    provider.start("im-abc", network=True)

    assert sdk.named("Client.from_credentials") == [((None, "ak-id", "as-secret"), {})]
    assert sdk.named("App.lookup") == [(("tuneloop-snapshots",), {"create_if_missing": True, "client": sdk.client})]
    assert sdk.named("Image.from_registry") == [(("debian:12",), {"secret": None})]
    assert sdk.named("Image.from_id") == [((None, "im-abc"), {"client": sdk.client})]
    assert sdk.named("Secret.from_name") == []
    (args, kw), (_, kw_net) = sdk.named("Sandbox.create")
    assert args == ("sleep", "infinity")
    image = kw.pop("image")
    assert image.tag == "debian:12"
    assert kw == {"app": sdk.app, "block_network": True,
                  "cpu": 1.5, "memory": 2048, "timeout": 900, "tags": {"org": "o"}, "client": sdk.client}
    assert kw_net["block_network"] is False and kw_net["image"] == SimpleNamespace(id="im-abc")


ECR_IMAGE = "123456789012.dkr.ecr.us-east-1.amazonaws.com/acme/base:1"


def test_a_registry_image_is_pulled_with_the_secret_the_organization_named(sdk, tmp_path):
    provider = ModalProvider("ak-id", "as-secret", registry_secret="ecr-pull", sdk=sdk, scratch=str(tmp_path))
    provider.start(ECR_IMAGE)
    provider.start("im-abc")  # a snapshot of ours: Modal's own image, no registry

    assert sdk.named("Secret.from_name") == [(("ecr-pull",), {"client": sdk.client})]
    assert sdk.named("Image.from_registry") == [((ECR_IMAGE,), {"secret": FakeSecret(sdk, "ecr-pull")})]
    assert sdk.named("Image.from_id") == [((None, "im-abc"), {"client": sdk.client})]


def test_check_finds_the_named_registry_secret(sdk, tmp_path):
    provider = ModalProvider("ak-id", "as-secret", registry_secret="ecr-pull", sdk=sdk, scratch=str(tmp_path))
    provider.check()
    assert sdk.named("Secret.hydrate") == [((FakeSecret(sdk, "ecr-pull"),), {"client": sdk.client})]
    sdk.missing = {"ecr-pull"}
    with pytest.raises(SandboxError, match="no Secret named 'ecr-pull'"):
        provider.check()


def test_exec_runs_bash(provider, sdk):
    sb = provider.start("debian:12")
    assert sb.exec('echo "$A"; echo e >&2; exit 4', timeout=30, env={"A": "a b"}) == Exec(4, "a b\n", "e\n")
    (args, kw), = sdk.named("Sandbox.exec")
    assert args[1:] == ("bash", "-c", 'echo "$A"; echo e >&2; exit 4')
    assert kw == {"timeout": 30, "env": {"A": "a b"}, "workdir": "/"}


def test_an_exec_past_its_timeout_is_code_none(provider, sdk):
    sb = provider.start("debian:12")
    sdk.timeout_next = True  # Modal's ContainerProcess.wait() answers -1 at its deadline
    assert sb.exec("sleep 99", timeout=1) == Exec(None, "partial", "")


def test_files_round_trip(provider, sdk, tmp_path):
    sb = provider.start("debian:12")
    root = tmp_path / "root"

    sb.put(f"{root}/a/b.txt", b"hello", mode=0o600)
    assert (root / "a" / "b.txt").read_bytes() == b"hello"
    assert (root / "a" / "b.txt").stat().st_mode & 0o777 == 0o600

    sb.put_tar(f"{root}/repo", tar_of({"sub": None, "sub/x.py": b"x = 1\n"}))
    assert (root / "repo" / "sub" / "x.py").read_bytes() == b"x = 1\n"
    with tarfile.open(fileobj=io.BytesIO(sb.get_tar(f"{root}/repo"))) as t:
        assert "./sub/x.py" in t.getnames()
    assert os.listdir(tmp_path / "scratch") == []


def test_snapshot_keeps_the_image_with_no_expiry(provider, sdk):
    sb = provider.start("debian:12")
    assert sb.snapshot() == "im-snap1"
    (_, kw), = sdk.named("Sandbox.snapshot_filesystem")
    assert kw["ttl"] is None and kw["timeout"] >= 600
    assert sdk.sandboxes[0].terminated == 0


def test_close_terminates_once(provider, sdk):
    sb = provider.start("debian:12")
    sb.close()
    sb.close()
    assert sdk.sandboxes[0].terminated == 1


def test_check_makes_an_authenticated_call(provider, sdk):
    provider.check()
    assert sdk.named("Client.hello")
    sdk.refuse = True
    with pytest.raises(SandboxError, match="Modal.*malformed"):
        provider.check()


def test_every_call_fits_the_installed_sdk(sdk, tmp_path):
    import modal
    from modal.sandbox.sandbox import SandboxFilesystem

    provider = ModalProvider("ak-id", "as-secret", registry_secret="ecr-pull", sdk=sdk, scratch=str(tmp_path / "scratch"))
    sb = provider.start("debian:12", labels={"a": "b"})
    provider.start("im-abc")
    sb.exec("true", timeout=5, env={"A": "1"})
    sb.put(f"{tmp_path}/r/f", b"x")
    sb.put_tar(f"{tmp_path}/r", tar_of({"g": b"y"}))
    sb.get_tar(f"{tmp_path}/r")
    sb.snapshot()
    sb.close()
    provider.check()
    side = provider.start("debian:12", sidecar=Sidecar("python:3.12-slim"))
    side.exec("true", timeout=5, container="sidecar")
    side.put(f"{tmp_path}/s/f", b"x", container="sidecar")
    stream = side.stream(["cat"])
    stream.send(b"x")
    stream.close()
    list(stream.chunks())
    side.close()

    from modal.io_streams import StreamWriter
    from modal.sandbox.sandbox import SidecarContainer, SidecarManager

    real = {
        "Client.from_credentials": modal.Client.from_credentials, "Client.hello": modal.Client.hello,
        "App.lookup": modal.App.lookup, "Image.from_id": modal.Image.from_id,
        "Image.from_registry": modal.Image.from_registry, "Sandbox.create": modal.Sandbox.create,
        "Sandbox.exec": modal.Sandbox.exec, "Sandbox.snapshot_filesystem": modal.Sandbox.snapshot_filesystem,
        "Sandbox.terminate": modal.Sandbox.terminate,
        "SandboxFilesystem.write_bytes": SandboxFilesystem.write_bytes,
        "SandboxFilesystem.read_bytes": SandboxFilesystem.read_bytes,
        "Secret.from_name": modal.Secret.from_name, "Secret.hydrate": modal.Secret.hydrate,
        "Image.build": modal.Image.build, "SidecarManager.create": SidecarManager.create,
        "SidecarContainer.exec": SidecarContainer.exec, "StreamWriter.write": StreamWriter.write,
        "StreamWriter.drain": StreamWriter.drain, "StreamWriter.write_eof": StreamWriter.write_eof,
    }
    assert {name for name, _, _ in sdk.calls} == set(real)
    for name, args, kw in sdk.calls:
        inspect.signature(real[name]).bind(*args, **kw)  # TypeError on a name the SDK doesn't take


def test_a_sidecar_runs_beside_main_and_neither_reaches_anything_else(provider, sdk):
    sb = provider.start("im-task", sidecar=Sidecar("python:3.12-slim"), limits=Limits(timeout_s=600))
    (_, kw), = sdk.named("Sandbox.create")
    # Not `block_network`: a container with it has no address, and main could not reach its sidecar.
    assert kw["block_network"] is False and kw["outbound_cidr_allowlist"] == []
    (args, side_kw), = sdk.named("SidecarManager.create")
    assert args[1:] == ("sleep", "infinity")
    assert side_kw == {"name": "env", "image": SimpleNamespace(built="python:3.12-slim"), "outbound_cidr_allowlist": []}
    assert sdk.named("Image.build")[0][0][1] is sdk.app, "a sidecar's image is built first, as Modal requires"
    assert sb.sidecar_host == "env"


def test_a_sidecar_image_is_built_once(provider, sdk):
    provider.start("im-a", sidecar=Sidecar("python:3.12-slim"))
    provider.start("im-b", sidecar=Sidecar("python:3.12-slim"))
    assert len(sdk.named("Image.build")) == 1


def test_calls_go_to_the_container_asked_for(provider, sdk, tmp_path):
    sb = provider.start("im-task", sidecar=Sidecar("python:3.12-slim"))
    assert sb.exec("echo side", timeout=5, container="sidecar").stdout == "side\n"
    sb.put(f"{tmp_path}/side/f.json", b"{}", container="sidecar")
    assert [a[1:] for a, _ in sdk.named("SidecarContainer.exec")][0][:2] == ("bash", "-c")
    assert sdk.named("Sandbox.exec") == []
    with pytest.raises(SandboxError):
        provider.start("im-other").exec("true", timeout=5, container="sidecar")


def test_a_stream_is_a_binary_exec_held_open_whose_stdin_closes_it(provider, sdk):
    sb = provider.start("im-task", sidecar=Sidecar("python:3.12-slim"))
    s = sb.stream(["cat"])
    (_, kw), = sdk.named("SidecarContainer.exec")
    assert kw["text"] is False and kw["stderr"] == "devnull"
    s.send(b"hello ")
    s.send(b"world")
    s.close()
    assert b"".join(s.chunks()) == b"hello world"


def test_a_sidecar_with_a_network_of_its_own_is_refused(provider, sdk):
    with pytest.raises(SandboxError, match="network"):
        provider.start("im-task", network=True, sidecar=Sidecar("python:3.12-slim"))
