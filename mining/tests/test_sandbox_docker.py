"""The Docker provider, against a fake Docker client; and, when a daemon
answers, a round trip against the real one (`-m docker`)."""

import io
import tarfile
from types import SimpleNamespace

import docker
import pytest

from test_sandbox_fakes import docker_answers, tar_of
from tuneloop_mining.sandbox.base import Exec, Limits, SandboxError
from tuneloop_mining.sandbox.docker import DockerProvider, demux


class FakeContainer:
    id = "c0ffee"

    def __init__(self, fake):
        self.fake = fake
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
        image_id = "sha256:5a9c0ffee0123456789"

        def tag(repository, tag=None):
            self.fake.tags.append((image_id, repository, tag))
            return True

        return SimpleNamespace(id=image_id, tag=tag)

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
        self.runs, self.timeouts, self.closed, self.tags = [], [], 0, []
        self.now, self.exec_takes = 100.0, 1.0
        self.exit_code, self.output = 0, (b"hi\n", None)
        self.archive, self.auto_removed, self.down = b"", False, False
        self.containers = SimpleNamespace(run=self._run, get=lambda cid: self.container)
        self.builds, self.build_error = [], None
        self.images = SimpleNamespace(build=self._build)
        # The SDK's own: every registry login the client's Docker config holds, asked of its credential helpers.
        self.api = SimpleNamespace(_set_auth_headers=lambda headers: headers.update({"X-Registry-Config": "logins"}))

    def _build(self, **kw):
        headers = {}
        self.api._set_auth_headers(headers)  # as `APIClient.build` does, before it posts
        self.builds.append({**kw, "fileobj": kw["fileobj"].read(), "auth": headers})
        if self.build_error:
            raise self.build_error
        image_id = "sha256:b17d0ffee0123456789"

        def tag(repository, tag=None):
            self.tags.append((image_id, repository, tag))
            return True

        return SimpleNamespace(id=image_id, tag=tag), iter([])

    def connect(self, timeout):
        if self.down:
            raise docker.errors.DockerException("Error while fetching server API version")
        self.timeouts.append(timeout)
        return self

    def _run(self, image, **kw):
        self.runs.append((image, kw))
        if image == "nope":
            raise docker.errors.ImageNotFound("pull access denied")
        return self.container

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
        "entrypoint": ["sleep"],
        "command": ["600"],
        "detach": True,
        "auto_remove": True,
        "network_mode": "none",
        "nano_cpus": 1_500_000_000,
        "mem_limit": "1024m",
        "labels": {"tuneloop.dev/org": "o"},
    }
    assert "network_mode" not in kw_net  # the default bridge


def test_an_image_mounts_read_only_at_its_path(provider, fake):
    """AL-284: the harness image, its own filesystem at /opt/tuneloop (Docker 28 and later)."""
    provider.start("debian:12", mounts={"/opt/tuneloop": "sha256:harness"})
    ((_, kw),) = fake.runs
    assert kw["mounts"] == [{"Type": "image", "Source": "sha256:harness", "Target": "/opt/tuneloop", "ReadOnly": True}]
    provider.start("debian:12")
    assert "mounts" not in fake.runs[-1][1]


def test_build_builds_the_dockerfile_alone_and_names_it(provider, fake):
    """A build reads nothing but its Dockerfile, and is tagged as a commit is (AL-275), so a prune leaves it."""
    labels = {"tuneloop.dev/org": "o", "tuneloop.dev/kind": "harness-image"}
    ref = provider.build("FROM scratch\n", args={"V": "1"}, labels=labels)
    assert ref == "sha256:b17d0ffee0123456789"
    (kw,) = fake.builds
    assert kw["fileobj"] == b"FROM scratch\n" and kw["buildargs"] == {"V": "1"} and kw["labels"] == labels
    assert kw["rm"] and kw["forcerm"], "no build container is left behind, whether it succeeds or not"
    assert fake.tags == [(ref, "tuneloop-harness-image", "b17d0ffee012")]
    assert fake.timeouts[-1] == 1800, "a build installs from the network: minutes, not the control calls' 60 s"


def test_a_build_sends_none_of_the_clients_registry_logins(provider, fake):
    """It pulls public images only. A host's own Docker config may hold credential helpers that ask a person to
    sign in (gcloud's), and the SDK asks every one of them before each build, failing it."""
    provider.build("FROM scratch\n", args={})
    assert fake.builds[0]["auth"] == {}


def test_a_failed_build_says_why(provider, fake):
    fake.build_error = docker.errors.BuildError(
        "npm error 404 Not Found", iter([{"stream": "Step 5/9 : RUN npm install -g pi\n"}, {"error": "npm 404"}])
    )
    with pytest.raises(SandboxError, match="npm error 404 Not Found.*RUN npm install -g pi"):
        provider.build("FROM scratch\n", args={})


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
    assert sb.snapshot() == "sha256:5a9c0ffee0123456789"
    # Not sleep: a snapshot run elsewhere starts as its base image would.
    assert fake.container.commits == [{"conf": {"Entrypoint": None, "Cmd": ["bash"]}}]
    assert fake.container.removes == 0


def test_a_snapshot_is_named_for_what_its_sandbox_makes(provider, fake):
    """AL-275: an untagged commit is dangling, and `docker image prune` deletes it under the row that names it.
    The tag is the image's own id, so it never moves to a later image and leaves this one dangling."""
    labels = {"tuneloop.dev/org": "o", "tuneloop.dev/kind": "harness-layer"}
    ref = provider.start("debian:12", labels=labels).snapshot()
    assert fake.tags == [(ref, "tuneloop-harness-layer", "5a9c0ffee012")]

    provider.start("debian:12").snapshot()
    assert fake.tags[-1][1:] == ("tuneloop-snapshot", "5a9c0ffee012"), "a sandbox that says nothing still gets a name"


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


@pytest.mark.docker
def test_a_snapshot_on_a_real_daemon_is_named_and_labelled_so_a_prune_leaves_it(real):
    labels = {"tuneloop.dev/org": "o-test", "tuneloop.dev/kind": "session-snapshot"}
    sb = real.start("debian:bookworm-slim", limits=Limits(cpu=1, memory_mb=512, timeout_s=300), labels=labels)
    try:
        image = sb.snapshot()
    finally:
        sb.close()
    client = docker.from_env()
    try:
        got = client.images.get(image)
        assert got.tags == [f"tuneloop-session-snapshot:{image.removeprefix('sha256:')[:12]}"]
        assert labels.items() <= (got.labels or {}).items(), "found by organization and kind"
        assert image not in {i.id for i in client.images.list(filters={"dangling": True})}
    finally:
        client.images.remove(image, force=True)


def test_dockers_multiplexed_output_comes_back_as_stdout_alone():
    def frame(kind, data):
        return bytes([kind, 0, 0, 0]) + len(data).to_bytes(4, "big") + data

    wire = frame(1, b"hello ") + frame(2, b"noise") + frame(1, b"world")
    for size in (1, 5, len(wire)):
        parts = [wire[i : i + size] for i in range(0, len(wire), size)]
        assert b"".join(demux(iter(parts))) == b"hello world"


@pytest.mark.docker
def test_a_stream_round_trips_in_a_sandbox_with_no_network(real):
    sb = real.start("debian:bookworm-slim", limits=Limits(cpu=1, memory_mb=512, timeout_s=300))
    try:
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
