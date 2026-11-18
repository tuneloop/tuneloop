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
from pathlib import Path
from types import SimpleNamespace

import pytest

from test_sandbox_fakes import tar_of
from tuneloop_mining.sandbox.base import Exec, Limits, SandboxError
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


class FakeSandbox:
    def __init__(self, sdk):
        self.sdk = sdk
        self.filesystem = SimpleNamespace(write_bytes=self._write, read_bytes=self._read)
        self.terminated = 0

    def exec(self, *args, **kw):
        self.sdk.record("Sandbox.exec", (self, *args), kw)
        if kw.get("text") is False:
            return FakeStreamProcess(self.sdk, list(args))
        if self.sdk.timeout_next:
            self.sdk.timeout_next = False
            return FakeProcess("partial", "", -1)
        p = subprocess.run(
            list(args),
            capture_output=True,
            text=True,
            env={**os.environ, **(kw.get("env") or {})},
            cwd=kw.get("workdir"),
        )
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

    def mount_image(self, *args, **kw):
        self.sdk.record("Sandbox.mount_image", (self, *args), kw)
        if self.sdk.refuse_mount:
            raise FakeError("image mounts are not enabled for this workspace")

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
        self.refuse_mount = False
        self.built = []  # each build's Dockerfile, as Modal read it from its path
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
            from_registry=lambda *a, **kw: self.record("Image.from_registry", a, kw) or SimpleNamespace(tag=a[0]),
            from_dockerfile=self._from_dockerfile,
        )
        self.Sandbox = SimpleNamespace(create=self._create)
        self.stream_type = SimpleNamespace(StreamType=SimpleNamespace(DEVNULL="devnull", PIPE="pipe"))
        self.Secret = SimpleNamespace(
            from_name=lambda *a, **kw: self.record("Secret.from_name", a, kw) or FakeSecret(self, a[0])
        )

    def record(self, name, args, kw):
        self.calls.append((name, args, kw))

    def named(self, name):
        return [(a, kw) for n, a, kw in self.calls if n == name]

    def _from_credentials(self, *args, **kw):
        self.record("Client.from_credentials", (None, *args), kw)
        return self.client

    def _from_dockerfile(self, *args, **kw):
        self.record("Image.from_dockerfile", args, kw)
        with open(args[0]) as f:
            self.built.append(f.read())
        sdk = self

        def build(*a, **k):
            sdk.record("Image.build", (None, *a), k)
            return SimpleNamespace(object_id="im-built1")

        return SimpleNamespace(build=build)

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
    assert kw == {
        "app": sdk.app,
        "image": SimpleNamespace(tag="debian:12"),
        "block_network": True,
        "cpu": 1.5,
        "memory": 2048,
        "timeout": 900,
        "tags": {"org": "o"},
        "client": sdk.client,
    }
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
    ((args, kw),) = sdk.named("Sandbox.exec")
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


def test_an_image_mounts_at_its_path_once_the_sandbox_is_up(provider, sdk):
    """AL-284: Modal mounts an image into a running sandbox (`Sandbox.mount_image`), by its id."""
    provider.start("im-session", mounts={"/opt/tuneloop": "im-harness"})
    assert sdk.named("Image.from_id")[-1] == ((None, "im-harness"), {"client": sdk.client})
    ((args, kw),) = sdk.named("Sandbox.mount_image")
    assert args == (sdk.sandboxes[0], "/opt/tuneloop", SimpleNamespace(id="im-harness")) and kw == {}


def test_a_sandbox_whose_image_wont_mount_is_ended(provider, sdk):
    sdk.refuse_mount = True
    with pytest.raises(SandboxError, match="not enabled"):
        provider.start("im-session", mounts={"/opt/tuneloop": "im-harness"})
    assert sdk.sandboxes[0].terminated == 1, "not left running until its timeout"


def test_build_builds_the_dockerfile_in_the_organizations_workspace(provider, sdk):
    got = provider.build("FROM scratch\n", args={"V": "1"}, labels={"tuneloop.dev/kind": "harness-image"})
    assert got.ref == "im-built1" and got.log == ""
    assert sdk.built == ["FROM scratch\n"]
    ((args, kw),) = sdk.named("Image.from_dockerfile")
    assert kw["build_args"] == {"V": "1"} and kw["force_build"] is False
    assert kw["context_dir"] == str(Path(args[0]).parent), "a folder holding the Dockerfile alone: nothing to send"
    assert sdk.named("Image.build") == [((None, sdk.app), {})]


def test_a_build_with_named_contexts_is_refused(provider, sdk, tmp_path):
    """Modal's Dockerfile builder takes one context folder, no named ones."""
    with pytest.raises(SandboxError, match="named build contexts"):
        provider.build("FROM scratch\n", args={}, contexts={"acme-r": tmp_path})
    assert sdk.named("Image.from_dockerfile") == []


def test_snapshot_keeps_the_image_with_no_expiry(provider, sdk):
    sb = provider.start("debian:12")
    assert sb.snapshot() == "im-snap1"
    ((_, kw),) = sdk.named("Sandbox.snapshot_filesystem")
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

    provider = ModalProvider(
        "ak-id", "as-secret", registry_secret="ecr-pull", sdk=sdk, scratch=str(tmp_path / "scratch")
    )
    sb = provider.start("debian:12", labels={"a": "b"})
    provider.start("im-abc")
    sb.exec("true", timeout=5, env={"A": "1"})
    sb.put(f"{tmp_path}/r/f", b"x")
    sb.put_tar(f"{tmp_path}/r", tar_of({"g": b"y"}))
    sb.get_tar(f"{tmp_path}/r")
    stream = sb.stream(["cat"])
    stream.send(b"x")
    stream.close()
    list(stream.chunks())
    sb.snapshot()
    sb.close()
    provider.check()
    provider.start("im-session", mounts={"/opt/tuneloop": "im-harness"})
    provider.build("FROM scratch\n", args={"V": "1"})

    from modal.io_streams import StreamWriter

    real = {
        "Client.from_credentials": modal.Client.from_credentials,
        "Client.hello": modal.Client.hello,
        "App.lookup": modal.App.lookup,
        "Image.from_id": modal.Image.from_id,
        "Image.from_registry": modal.Image.from_registry,
        "Image.from_dockerfile": modal.Image.from_dockerfile,
        "Image.build": modal.Image.build,
        "Sandbox.create": modal.Sandbox.create,
        "Sandbox.exec": modal.Sandbox.exec,
        "Sandbox.snapshot_filesystem": modal.Sandbox.snapshot_filesystem,
        "Sandbox.mount_image": modal.Sandbox.mount_image,
        "Sandbox.terminate": modal.Sandbox.terminate,
        "SandboxFilesystem.write_bytes": SandboxFilesystem.write_bytes,
        "SandboxFilesystem.read_bytes": SandboxFilesystem.read_bytes,
        "Secret.from_name": modal.Secret.from_name,
        "Secret.hydrate": modal.Secret.hydrate,
        "StreamWriter.write": StreamWriter.write,
        "StreamWriter.drain": StreamWriter.drain,
        "StreamWriter.write_eof": StreamWriter.write_eof,
    }
    assert {name for name, _, _ in sdk.calls} == set(real)
    for name, args, kw in sdk.calls:
        inspect.signature(real[name]).bind(*args, **kw)  # TypeError on a name the SDK doesn't take


def test_a_stream_is_a_binary_exec_held_open_whose_stdin_closes_it(provider, sdk):
    sb = provider.start("im-task")
    s = sb.stream(["cat"])
    ((_, kw),) = sdk.named("Sandbox.exec")
    assert kw["text"] is False and kw["stderr"] == "devnull"
    s.send(b"hello ")
    s.send(b"world")
    s.close()
    assert b"".join(s.chunks()) == b"hello world"
