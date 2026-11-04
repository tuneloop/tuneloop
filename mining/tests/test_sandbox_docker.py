"""The Docker provider, against a fake Docker client; and, when a daemon
answers, a round trip against the real one (`-m docker`)."""

import io
import tarfile
from types import SimpleNamespace

import docker
import pytest

from test_sandbox_fakes import docker_answers, tar_of
from tuneloop_mining.sandbox.base import Exec, Limits, SandboxError, Sidecar
from tuneloop_mining.sandbox.docker import DockerProvider, demux


class FakeContainer:
    def __init__(self, fake, id="c0ffee"):
        self.fake, self.id = fake, id
        self.image = SimpleNamespace(attrs={"Config": {"Entrypoint": None, "Cmd": ["bash"]}})
        self.execs, self.archives, self.commits, self.removes = [], [], [], 0

    def exec_run(self, cmd, **kw):
        self.execs.append((cmd, kw))
        self.fake.now += self.fake.exec_takes
        return SimpleNamespace(exit_code=self.fake.exit_code, output=self.fake.output)

    def put_archive(self, path, data):
        self.archives.append((path, data))
        return True

    def get_archive(self, path):
        return iter([self.fake.archive[:100], self.fake.archive[100:]]), {"name": path.rsplit("/", 1)[-1]}

    def commit(self, **kw):
        self.commits.append(kw)
        return SimpleNamespace(id="sha256:5a9")

    def remove(self, force=False):
        assert force
        self.removes += 1
        if self.removes > 1 or self.fake.auto_removed:
            raise docker.errors.NotFound("no such container")


class FakeDocker:
    """One fake client; `connect(timeout)` hands it out and records the
    read timeout each caller asked for."""

    def __init__(self):
        self.container = FakeContainer(self)
        self.sidecar = FakeContainer(self, id="51dec4r")
        self.runs, self.timeouts, self.closed = [], [], 0
        self.now, self.exec_takes = 100.0, 1.0
        self.exit_code, self.output = 0, (b"hi\n", None)
        self.archive, self.auto_removed, self.down = b"", False, False
        self.containers = SimpleNamespace(
            run=self._run, get=lambda cid: self.sidecar if cid == self.sidecar.id else self.container)
        self.networks_made, self.networks_removed = [], []
        self.networks = SimpleNamespace(create=self._network)
        self.api = SimpleNamespace(create_endpoint_config=lambda **kw: {"endpoint": kw})

    def connect(self, timeout):
        if self.down:
            raise docker.errors.DockerException("Error while fetching server API version")
        self.timeouts.append(timeout)
        return self

    def _run(self, image, **kw):
        self.runs.append((image, kw))
        if image == "nope":
            raise docker.errors.ImageNotFound("pull access denied")
        return self.sidecar if image == "sidecar:1" else self.container

    def _network(self, name, **kw):
        self.networks_made.append((name, kw))
        return SimpleNamespace(name=name, remove=lambda: self.networks_removed.append(name))

    def ping(self):
        return True

    def close(self):
        self.closed += 1


@pytest.fixture
def fake():
    return FakeDocker()


@pytest.fixture
def provider(fake):
    return DockerProvider(connect=fake.connect, clock=lambda: fake.now)


def test_start_runs_an_idle_container(provider, fake):
    provider.start("debian:12", limits=Limits(cpu=1.5, memory_mb=1024, timeout_s=600), labels={"tuneloop.dev/org": "o"})
    provider.start("debian:12", network=True)

    (image, kw), (_, kw_net) = fake.runs
    assert image == "debian:12"
    assert kw == {
        # Its whole life is the limit's: when sleep ends, the container is removed.
        "entrypoint": ["sleep"], "command": ["600"], "detach": True, "auto_remove": True,
        "network_mode": "none", "nano_cpus": 1_500_000_000, "mem_limit": "1024m",
        "labels": {"tuneloop.dev/org": "o"},
    }
    assert "network_mode" not in kw_net  # the default bridge


def test_exec_runs_bash_under_a_deadline(provider, fake):
    sb = provider.start("debian:12")
    result = sb.exec("echo hi", timeout=30, env={"A": "1 2"})

    assert result == Exec(0, "hi\n", "")
    cmd, kw = fake.container.execs[-1]
    assert cmd == ["timeout", "-s", "KILL", "30", "env", "A=1 2", "bash", "-c", "echo hi"]
    assert kw == {"demux": True, "workdir": "/", "user": "0"}
    # exec_run has no timeout of its own and reads under the client's, so
    # the exec's client must outlast the command.
    assert fake.timeouts[-1] > 30


def test_a_killed_command_is_a_timeout_only_once_its_time_is_up(provider, fake):
    sb = provider.start("debian:12")
    fake.exit_code, fake.output = 137, (None, b"Killed")

    fake.exec_takes = 31
    assert sb.exec("sleep 99", timeout=30) == Exec(None, "", "Killed")
    fake.exec_takes = 2  # killed early: the OOM killer, not the deadline
    assert sb.exec("grow", timeout=30) == Exec(137, "", "Killed")


def test_put_makes_folders_and_writes_one_file(provider, fake):
    sb = provider.start("debian:12")
    sb.put("/srv/a/b.txt", b"data", mode=0o755)

    assert fake.container.execs[-1][0][-1] == "mkdir -p /srv/a"
    path, data = fake.container.archives[-1]
    assert path == "/srv/a"
    with tarfile.open(fileobj=io.BytesIO(data)) as t:
        (m,) = t.getmembers()
        assert (m.name, m.mode, m.uid, m.gid, t.extractfile(m).read()) == ("b.txt", 0o755, 0, 0, b"data")


def test_put_tar_unpacks_into_the_directory(provider, fake):
    sb = provider.start("debian:12")
    tar = tar_of({"a.py": b"1"})
    sb.put_tar("/srv/my repo", tar)

    assert fake.container.execs[-1][0][-1] == "mkdir -p '/srv/my repo'"
    assert fake.container.archives[-1] == ("/srv/my repo", tar)


def test_get_tar_is_relative_to_the_directory(provider, fake):
    # Docker's archive is rooted at the directory's own name.
    fake.archive = tar_of({"repo": None, "repo/a.py": b"1", "repo/sub": None, "repo/sub/b": b"2"})
    sb = provider.start("debian:12")

    with tarfile.open(fileobj=io.BytesIO(sb.get_tar("/srv/repo/"))) as t:
        assert t.getnames() == [".", "./a.py", "./sub", "./sub/b"]
        assert t.extractfile("./sub/b").read() == b"2"


def test_snapshot_commits_with_the_image_own_command(provider, fake):
    sb = provider.start("debian:12")
    assert sb.snapshot() == "sha256:5a9"
    # Not sleep: a snapshot run elsewhere starts as its base image would.
    assert fake.container.commits == [{"conf": {"Entrypoint": None, "Cmd": ["bash"]}}]
    assert fake.container.removes == 0


def test_close_is_safe_twice_and_after_auto_removal(provider, fake):
    sb = provider.start("debian:12")
    sb.close()
    sb.close()
    assert fake.container.removes == 1

    fake.auto_removed = True
    provider.start("debian:12").close()


def test_failures_are_sandbox_errors(provider, fake):
    with pytest.raises(SandboxError, match="pull access denied"):
        provider.start("nope")
    fake.down = True
    with pytest.raises(SandboxError, match="Docker"):
        provider.check()


def test_check_does_not_wait_long(provider, fake):
    provider.check()
    assert fake.timeouts == [5]


# Against a real daemon.


@pytest.fixture(scope="module")
def real():
    if not docker_answers():
        pytest.skip("`docker version` did not answer within 5 seconds")
    return DockerProvider()


@pytest.mark.docker
def test_round_trip_on_a_real_daemon(real):
    sb = real.start("debian:bookworm-slim", limits=Limits(cpu=1, memory_mb=512, timeout_s=300))
    again = None
    try:
        assert sb.exec("echo $A; echo err >&2; exit 3", timeout=10, env={"A": "a"}) == Exec(3, "a\n", "err\n")
        assert sb.exec("sleep 5", timeout=1).code is None
        assert sb.exec("curl -s https://example.com || getent hosts example.com", timeout=10).code != 0
        sb.put("/srv/repo/a.txt", b"hello\n", mode=0o600)
        sb.put_tar("/srv/repo", tar_of({"sub": None, "sub/b.txt": b"b\n"}))
        assert sb.exec("stat -c %a /srv/repo/a.txt; cat /srv/repo/sub/b.txt", timeout=10).stdout == "600\nb\n"
        with tarfile.open(fileobj=io.BytesIO(sb.get_tar("/srv/repo"))) as t:
            assert {"./a.txt", "./sub/b.txt"} <= set(t.getnames())

        image = sb.snapshot()
        again = real.start(image)
        assert again.exec("cat /srv/repo/a.txt", timeout=10).stdout == "hello\n"
    finally:
        sb.close()
        if again:
            again.close()
            docker.from_env().images.remove(image, force=True)


def test_a_sidecar_shares_an_internal_network_with_main_and_nothing_else(provider, fake):
    sb = provider.start("task:1", sidecar=Sidecar("sidecar:1"), limits=Limits(timeout_s=600))
    (net, net_kw), = fake.networks_made
    assert net.startswith("tuneloop-cell-")
    assert net_kw == {"driver": "bridge", "internal": True}, "an internal network has no route out"
    (_, main), (image, side) = fake.runs
    assert main["network"] == net and "network_mode" not in main
    assert image == "sidecar:1"
    assert side["network"] == net
    assert side["networking_config"] == {net: {"endpoint": {"aliases": ["env"]}}}
    assert (side["entrypoint"], side["command"]) == (["sleep"], ["infinity"])
    assert side["auto_remove"] and side["detach"]
    assert sb.sidecar_host == "env"


def test_calls_reach_the_container_asked_for(provider, fake):
    sb = provider.start("task:1", sidecar=Sidecar("sidecar:1"))
    sb.exec("echo main", timeout=10)
    sb.exec("echo side", timeout=10, container="sidecar")
    sb.put("/tr/env/task.json", b"{}", container="sidecar")
    assert [c[0][-1] for c in fake.container.execs] == ["echo main"]
    assert "echo side" in fake.sidecar.execs[0][0][-1]
    assert fake.sidecar.archives[0][0] == "/tr/env"


def test_closing_a_sandbox_with_a_sidecar_removes_both_and_their_network(provider, fake):
    sb = provider.start("task:1", sidecar=Sidecar("sidecar:1"))
    sb.close()
    sb.close()
    assert fake.container.removes == 1 and fake.sidecar.removes == 1
    assert fake.networks_removed == [fake.networks_made[0][0]]


def test_a_sandbox_without_a_sidecar_has_none(provider, fake):
    sb = provider.start("task:1")
    assert sb.sidecar_host is None
    with pytest.raises(SandboxError):
        sb.exec("true", timeout=1, container="sidecar")


def test_a_sidecar_with_a_network_of_its_own_is_refused(provider, fake):
    with pytest.raises(SandboxError, match="network"):
        provider.start("task:1", network=True, sidecar=Sidecar("sidecar:1"))
    assert not fake.runs


def test_a_failed_sidecar_takes_main_and_the_network_down_with_it(provider, fake):
    with pytest.raises(SandboxError):
        provider.start("task:1", sidecar=Sidecar("nope"))
    assert fake.container.removes == 1
    assert fake.networks_removed == [fake.networks_made[0][0]]


def test_dockers_multiplexed_output_comes_back_as_stdout_alone():
    def frame(kind, data):
        return bytes([kind, 0, 0, 0]) + len(data).to_bytes(4, "big") + data

    wire = frame(1, b"hello ") + frame(2, b"noise") + frame(1, b"world")
    for size in (1, 5, len(wire)):
        parts = [wire[i:i + size] for i in range(0, len(wire), size)]
        assert b"".join(demux(iter(parts))) == b"hello world"


@pytest.mark.docker
def test_main_reaches_its_sidecar_and_nothing_else_and_a_stream_round_trips(real):
    sb = real.start("debian:bookworm-slim", sidecar=Sidecar("debian:bookworm-slim"),
                    limits=Limits(cpu=1, memory_mb=512, timeout_s=300))
    try:
        assert sb.exec("getent hosts env", timeout=10).code == 0, "main resolves its sidecar"
        assert sb.exec("getent hosts example.com", timeout=10).code != 0, "and nothing outside"
        assert sb.exec("getent hosts example.com", timeout=10, container="sidecar").code != 0
        sb.put("/srv/side.txt", b"side\n", container="sidecar")
        assert sb.exec("cat /srv/side.txt", timeout=10, container="sidecar").stdout == "side\n"
        assert sb.exec("test -e /srv/side.txt", timeout=10).code != 0, "the sidecar's files are its own"

        s = sb.stream(["cat"])
        s.send(b"ping\n")
        got = b""
        chunks = s.chunks()
        while got != b"ping\n":
            got += next(chunks)
        s.close()
        assert b"".join(chunks) == b"", "closing its stdin ends it"
    finally:
        sb.close()
