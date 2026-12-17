"""The Docker provider, against a fake Docker client; and, when a daemon
answers, a round trip against the real one (`-m docker`)."""

import io
import os
import subprocess
import tarfile
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import docker
import pytest
import requests

from test_sandbox_fakes import docker_answers, tar_of
from tuneloop_mining.sandbox import docker as docker_mod
from tuneloop_mining.sandbox.base import Built, Exec, Limits, SandboxError, SandboxUnavailable
from tuneloop_mining.sandbox.docker import DockerProvider, demux


def busy(call):
    """What the Docker SDK raises when the daemon doesn't answer a call in the client's read timeout (AL-291)."""
    return requests.exceptions.ReadTimeout(
        f"UnixHTTPConnectionPool(host='localhost', port=None): Read timed out. (read timeout=60) [{call}]"
    )


class FakeContainer:
    id = "c0ffee"

    def __init__(self, fake):
        self.fake = fake
        self.image = SimpleNamespace(attrs={"Config": {"Entrypoint": None, "Cmd": ["bash"]}})
        self.execs, self.archives, self.commits, self.removes = [], [], [], 0

    def exec_run(self, cmd, **kw):
        self.fake.answer("exec_run")
        self.execs.append((cmd, kw))
        self.fake.now += self.fake.exec_takes
        return SimpleNamespace(exit_code=self.fake.exit_code, output=self.fake.output)

    def put_archive(self, path, data):
        self.fake.answer("put_archive")
        self.archives.append((path, data))
        return True

    def get_archive(self, path):
        self.fake.answer("get_archive")
        return iter([self.fake.archive[:100], self.fake.archive[100:]]), {"name": path.rsplit("/", 1)[-1]}

    on_commit = None

    def commit(self, **kw):
        self.fake.answer("commit")
        if self.on_commit:
            self.on_commit()
        self.commits.append(kw)
        image_id = "sha256:5a9c0ffee0123456789"

        def tag(repository, tag=None):
            self.fake.tags.append((image_id, repository, tag))
            return True

        return SimpleNamespace(id=image_id, tag=tag)

    def remove(self, force=False):
        assert force
        self.fake.answer("remove")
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
        self.removed, self.locked_at_commit = [], []
        self.images = SimpleNamespace(
            get=self._image, remove=lambda ref, **kw: self.removed.append(ref), pull=self._pull
        )
        self.pulled, self.pull_error, self.missing = [], None, set()
        self.slow = set()  # the calls the daemon doesn't answer in time
        self.api = SimpleNamespace(exec_create=lambda *a, **kw: self.answer("exec_create") or {"Id": "e1"})

    def answer(self, call):
        if call in self.slow:
            raise busy(call)

    def _pull(self, ref):
        self.pulled.append(ref)
        if self.pull_error:
            raise self.pull_error
        return SimpleNamespace(id="sha256:9a11ed0123456789")

    def _image(self, image_id):
        self.answer("image")
        if image_id in self.missing:
            raise docker.errors.ImageNotFound(f"No such image: {image_id}")

        def tag(repository, tag=None):
            self.answer("tag")
            self.tags.append((image_id, repository, tag))
            return True

        return SimpleNamespace(id=image_id, tag=tag)

    def info(self):
        self.answer("info")
        return {"ID": "engine-1"}

    def connect(self, timeout):
        if self.down:
            raise docker.errors.DockerException("Error while fetching server API version")
        if "version" in self.slow:  # how the SDK says a client it opens got no answer to its version check
            try:
                raise busy("version")
            except requests.exceptions.ReadTimeout as e:
                raise docker.errors.DockerException(f"Error while fetching server API version: {e}") from e
        self.timeouts.append(timeout)
        return self

    def _run(self, image, **kw):
        self.answer("run")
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


class Buildx:
    """`docker buildx build` on record (the provider's `run`): each command line, the Dockerfile it was given, and
    whether the engine's lock was held while it ran. Writes the image id where `--iidfile` asks, or fails."""

    def __init__(self, fake, held):
        self.fake, self.held = fake, held
        self.calls, self.code, self.log, self.slow = [], 0, "#1 [1/1] FROM base\n#1 DONE 0.1s\n", False

    def __call__(self, cmd, *, capture_output, text, timeout):
        dockerfile = Path(cmd[cmd.index("-f") + 1]).read_text()
        context = sorted(p.name for p in Path(cmd[-1]).iterdir())
        self.calls.append(
            {"cmd": cmd, "dockerfile": dockerfile, "context": context, "locked": list(self.held), "timeout": timeout}
        )
        if self.slow:
            raise subprocess.TimeoutExpired(cmd, timeout)
        if self.code == 0:
            Path(cmd[cmd.index("--iidfile") + 1]).write_text("sha256:b17d0ffee0123456789")
        return SimpleNamespace(returncode=self.code, stdout="", stderr=self.log)


@pytest.fixture
def held():
    return []


@pytest.fixture
def buildx(fake, held):
    return Buildx(fake, held)


@pytest.fixture
def builder(fake, buildx, held):
    @contextmanager
    def lock(key):
        held.append(key)
        try:
            yield
        finally:
            held.remove(key)

    return DockerProvider(connect=fake.connect, clock=lambda: fake.now, run=buildx, lock=lock)


def test_build_runs_buildx_with_its_args_labels_and_context_and_names_the_image(builder, fake, buildx, tmp_path):
    """BuildKit, not the daemon's classic builder (which docker-py drives): on the containerd image store a
    build's step is already the image's snapshot, where a commit compresses it and unpacks it again (AL-285)."""
    labels = {"tuneloop.dev/org": "o", "tuneloop.dev/kind": "session-snapshot"}
    got = builder.build("FROM base\n", args={"V": "1"}, labels=labels, context=tmp_path, cache=False, timeout=600)
    assert got == Built("tuneloop-session-snapshot:b17d0ffee012", buildx.log), (
        "its reference, its name: a build reads `FROM sha256:<id>` as an image on Docker Hub (AL-294)"
    )
    ((call),) = buildx.calls
    cmd = call["cmd"]
    assert cmd[:3] == ["docker", "buildx", "build"] and "--load" in cmd and "--no-cache" in cmd
    assert "--progress=plain" in cmd, "the log the snapshot reads its failed install steps from"
    assert cmd[cmd.index("--build-arg") + 1] == "V=1"
    assert [cmd[i + 1] for i, a in enumerate(cmd) if a == "--label"] == [
        "tuneloop.dev/org=o",
        "tuneloop.dev/kind=session-snapshot",
    ]
    assert cmd[-1] == str(tmp_path) and call["dockerfile"] == "FROM base\n" and call["timeout"] == 600
    pending = cmd[cmd.index("-t") + 1]
    assert pending.startswith("tuneloop-session-snapshot:pending-")
    assert fake.tags == [("sha256:b17d0ffee0123456789", "tuneloop-session-snapshot", "b17d0ffee012")], (
        "named by its own id, as a commit is (AL-275)"
    )
    assert fake.removed == [pending], "the build's own name goes once it has its id's"


def test_a_build_with_nothing_to_read_sends_an_empty_context(builder, buildx):
    builder.build("FROM scratch\n", args={})
    cmd = buildx.calls[0]["cmd"]
    assert "--no-cache" not in cmd, "the build cache, kept: a new harness version installs that one again"
    assert buildx.calls[0]["context"] == []


def test_builds_and_commits_hold_the_engines_lock_while_they_save(builder, fake, buildx, held):
    """One image saved at a time on an engine, by every worker that saves there: several at once took longer than
    the same saves one after another (AL-285)."""
    builder.build("FROM scratch\n", args={})
    assert buildx.calls[0]["locked"] == ["tuneloop-docker-save:engine-1"]
    sb = builder.start("debian:12")
    fake.container.on_commit = lambda: fake.locked_at_commit.append(list(held))
    sb.snapshot()
    assert fake.locked_at_commit == [["tuneloop-docker-save:engine-1"]]
    assert held == [], "let go after"


def test_a_failed_build_says_why_with_the_end_of_its_log(builder, buildx):
    buildx.code, buildx.log = (
        1,
        "#5 [2/2] RUN npm install -g pi\n#5 0.3 npm error 404 Not Found\nERROR: failed to build",
    )
    with pytest.raises(SandboxError, match="ERROR: failed to build.*npm error 404 Not Found"):
        builder.build("FROM scratch\n", args={})


# BuildKit's plain progress for a session snapshot's build whose FROM it could not resolve (Docker Desktop 29).
UNRESOLVED = """\
#0 building with "desktop-linux" instance using docker driver

#1 [internal] load build definition from Dockerfile
#1 transferring dockerfile: 525B done
#1 DONE 0.0s

#2 [internal] load metadata for docker.io/library/sha256:3950ad7c3148ca2175ef1b6c36c9efbf78957ae8fbe8b3a5d7c35af50500382f
#2 ...

#3 [auth] library/sha256:pull token for registry-1.docker.io
#3 DONE 0.0s

#2 [internal] load metadata for docker.io/library/sha256:3950ad7c3148ca2175ef1b6c36c9efbf78957ae8fbe8b3a5d7c35af50500382f
#2 ERROR: pull access denied, repository does not exist or may require authorization: server message: insufficient_scope: authorization failed
------
 > [internal] load metadata for docker.io/library/sha256:3950ad7c3148ca2175ef1b6c36c9efbf78957ae8fbe8b3a5d7c35af50500382f:
------
Dockerfile:1
--------------------
   1 | >>> FROM sha256:3950ad7c3148ca2175ef1b6c36c9efbf78957ae8fbe8b3a5d7c35af50500382f
   2 |     RUN mkdir -p /Users/dev
   3 |     RUN --mount=type=bind,source=checkout-0.tar,target=/tmp/tuneloop-snapshot/checkout-0.tar mkdir -p /Users/dev/projects/tuneloop-router && tar -xf /tmp/tuneloop-snapshot/checkout-0.tar -C /Users/dev/projects/tuneloop-router
--------------------
ERROR: failed to build: failed to solve: sha256:3950ad7c3148ca2175ef1b6c36c9efbf78957ae8fbe8b3a5d7c35af50500382f: failed to resolve source metadata for docker.io/library/sha256:3950ad7c3148ca2175ef1b6c36c9efbf78957ae8fbe8b3a5d7c35af50500382f: pull access denied, repository does not exist or may require authorization: server message: insufficient_scope: authorization failed

View build details: docker-desktop://dashboard/build/desktop-linux/desktop-linux/nnlbb75ickx1wun7owfso6dls
"""


def test_a_failed_build_says_its_error_first(builder, buildx):
    """BuildKit says its error after an excerpt of the Dockerfile, whose RUN lines filled the 500 characters a prep
    keeps of the error before the cause (AL-294)."""
    buildx.code, buildx.log = 1, UNRESOLVED
    with pytest.raises(SandboxError) as e:
        builder.build("FROM scratch\n", args={})
    assert str(e.value).startswith("docker could not build the image: ERROR: failed to build: failed to solve: ")
    assert "pull access denied" in str(e.value)[:500]
    assert ">>> FROM sha256:3950ad7c3148" in str(e.value), "and the end of the log after it"
    assert str(e.value).count("ERROR: failed to build") == 1


# The end of BuildKit's plain progress for a RUN that failed (Docker Desktop 29), its Dockerfile's excerpt longer than
# the lines an error keeps of the log's end.
STEP = " ".join(f"&& pnpm --dir /tmp/{n} fetch --store-dir /usr/local/share/pnpm/store" for n in range(40))
FAILED_STEP = f"""\
#12 [stage-0 7/8] RUN cargo fetch --locked
#12 CACHED

#13 [stage-0 8/8] RUN cd /w && cp control-plane/pnpm-lock.yaml /tmp {STEP}
#13 0.108 cp: cannot stat 'control-plane/pnpm-lock.yaml': No such file or directory
#13 ERROR: process "/bin/sh -c cd /w && cp control-plane/pnpm-lock.yaml /tmp {STEP}" did not complete successfully: exit code: 1
------
 > [stage-0 8/8] RUN cd /w && cp control-plane/pnpm-lock.yaml /tmp {STEP}:
0.108 cp: cannot stat 'control-plane/pnpm-lock.yaml': No such file or directory
------
Dockerfile:39
--------------------
  38 |     # control-plane/pnpm-lock.yaml: warm the pnpm store
  39 | >>> RUN cd /w \\
  40 | >>>     && cp control-plane/pnpm-lock.yaml /tmp \\
  41 | >>>     && pnpm --dir /tmp/0 fetch --store-dir /usr/local/share/pnpm/store \\
  42 | >>>     && pnpm --dir /tmp/1 fetch --store-dir /usr/local/share/pnpm/store \\
  43 | >>>     && pnpm --dir /tmp/2 fetch --store-dir /usr/local/share/pnpm/store \\
  44 | >>>     && pnpm --dir /tmp/3 fetch --store-dir /usr/local/share/pnpm/store
  45 |
--------------------
ERROR: failed to build: failed to solve: process "/bin/sh -c cd /w && cp control-plane/pnpm-lock.yaml /tmp {STEP}" did not complete successfully: exit code: 1

View build details: docker-desktop://dashboard/build/desktop-linux/desktop-linux/zcgrnrjmk7vu638uxmjle515o
"""


def test_a_failed_step_says_what_it_printed_however_long_its_command(builder, buildx):
    """What the recipe agent is given to fix its recipe by. The log's last lines are the Dockerfile's, and the step's
    command is in BuildKit's error whole: between them they left out, or pushed past what is kept, why it failed."""
    buildx.code, buildx.log = 1, FAILED_STEP
    with pytest.raises(SandboxError) as e:
        builder.build("FROM scratch\n", args={})
    kept = str(e.value)[:500]
    assert kept.startswith(
        'docker could not build the image: ERROR: failed to build: failed to solve: process "/bin/sh'
    )
    assert "did not complete successfully: exit code: 1" in kept
    assert "cp: cannot stat 'control-plane/pnpm-lock.yaml': No such file or directory" in kept


def test_a_build_past_its_time_is_a_sandbox_error(builder, buildx):
    buildx.slow = True
    with pytest.raises(SandboxError, match="ran past 60 s"):
        builder.build("FROM scratch\n", args={}, timeout=60)


def test_a_provider_whose_engine_is_on_no_database_saves_unlocked(fake, buildx):
    """A test's, or a single worker's: there is no other worker to wait for."""
    DockerProvider(connect=fake.connect, run=buildx).build("FROM scratch\n", args={})
    assert buildx.calls[0]["locked"] == []


def test_docker_makes_its_session_snapshots_by_building_them(provider):
    assert provider.snapshots_by_build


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


def test_pull_fetches_a_registry_image_and_answers_its_id(provider, fake):
    assert provider.pull("ghcr.io/tuneloop/harness:abc", timeout=900) == "sha256:9a11ed0123456789"
    assert fake.pulled == ["ghcr.io/tuneloop/harness:abc"]
    assert fake.timeouts[-1] >= 900, "a pull reads for as long as it downloads, not a control call's minute"


def test_the_engine_says_whether_it_has_an_image_already(provider, fake):
    """So the recipe agent's base image is downloaded as a step of its own, only when it is missing (AL-295)."""
    fake.missing = {"ghcr.io/tuneloop/sandbox:2"}
    assert provider.has("ghcr.io/tuneloop/sandbox:2") is False
    assert provider.has("ghcr.io/acme/dev:3") is True
    assert fake.pulled == [], "asking downloads nothing"
    fake.slow.add("image")
    with pytest.raises(SandboxUnavailable, match="whether it has"):
        provider.has("ghcr.io/acme/dev:3")


def test_a_pull_that_fails_says_why(provider, fake):
    fake.pull_error = docker.errors.NotFound("manifest unknown")
    with pytest.raises(SandboxError, match="manifest unknown"):
        provider.pull("ghcr.io/tuneloop/harness:abc")
    fake.down = True
    with pytest.raises(SandboxError, match="could not pull"):
        provider.pull("ghcr.io/tuneloop/harness:abc")


def test_check_does_not_wait_long(provider, fake):
    provider.check()
    assert fake.timeouts == [5]


def test_a_control_call_waits_out_a_busy_daemon(provider, fake):
    """A daemon busy saving an image answered a minute late, and a run, a prep or a recipe build failed on it
    (AL-291). A slow call is still running in the daemon, and resending one could start a second container."""
    provider.start("debian:12")
    assert fake.timeouts == [docker_mod.CONTROL_TIMEOUT]
    assert docker_mod.CONTROL_TIMEOUT >= 600


@pytest.mark.parametrize(
    "call, do",
    [
        ("version", lambda p: p.start("debian:12")),
        ("run", lambda p: p.start("debian:12")),
        ("info", lambda p: p.saving()),
        ("put_archive", lambda p: p.start("debian:12").put("/w/a.txt", b"a")),
        ("get_archive", lambda p: p.start("debian:12").get_tar("/w")),
        ("exec_create", lambda p: p.start("debian:12").stream(["cat"])),
        ("tag", lambda p: p.build("FROM scratch\nRUN true\n", args={})),
    ],
)
def test_a_control_call_the_daemon_does_not_answer_is_the_providers_failure(builder, fake, call, do):
    """Not the work's: the work is handed back to be tried again, its attempt not spent."""
    fake.slow.add(call)
    with pytest.raises(SandboxUnavailable, match="did not answer"):
        do(builder)


@pytest.mark.parametrize(
    "call, do",
    [
        ("exec_run", lambda p: p.start("debian:12").exec("make", timeout=30)),
        ("commit", lambda p: p.start("debian:12").snapshot()),
    ],
)
def test_an_exec_or_a_commit_past_its_time_stays_the_works_failure(provider, fake, call, do):
    """Their time is the work's: a command's child holding its output open, a container too large to save. Handed
    back, the work would run into the same wall every time."""
    fake.slow.add(call)
    with pytest.raises(Exception) as e:
        do(provider)
    assert not isinstance(e.value, SandboxUnavailable)


def test_a_sandbox_the_daemon_does_not_remove_in_time_is_left_to_its_own_sleep(provider, fake):
    """`close` runs once the work is done or failed: a remove that times out changes neither, and the container
    ends with its sleep (`auto_remove`)."""
    sb = provider.start("debian:12")
    fake.slow.add("remove")
    sb.close()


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
def test_a_pulled_image_mounts_by_the_reference_its_pull_answers_on_a_real_daemon(real):
    """As the published harness image is (`harness_image.ensure`)."""
    ref = real.pull("debian:bookworm-slim")
    sb = real.start(
        "debian:bookworm-slim", limits=Limits(cpu=1, memory_mb=512, timeout_s=300), mounts={"/opt/pulled": ref}
    )
    try:
        assert sb.exec("test -s /opt/pulled/etc/debian_version", timeout=10).code == 0
    finally:
        sb.close()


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


@pytest.mark.docker
def test_a_build_on_a_real_daemon_can_be_built_on(real, tmp_path):
    """As a session's snapshot is, on its repo's sandbox image (AL-289): BuildKit resolves `FROM` by name, and reads
    `FROM sha256:<id>` as `docker.io/library/sha256` (AL-294). From scratch, so nothing is pulled."""
    (tmp_path / "a").write_text("a\n")
    (tmp_path / "b").write_text("b\n")
    labels = {"tuneloop.dev/org": "o-test", "tuneloop.dev/kind": "repo-image"}
    client, made = docker.from_env(), []
    try:
        first = real.build("FROM scratch\nCOPY a /a\n", args={}, labels=labels, context=tmp_path)
        made.append(client.images.get(first.ref).id)
        second = real.build(f"FROM {first.ref}\nCOPY b /b\n", args={}, labels=labels, context=tmp_path)
        made.append(client.images.get(second.ref).id)
        layers = lambda ref: client.images.get(ref).attrs["RootFS"]["Layers"]  # noqa: E731
        assert layers(second.ref)[: len(layers(first.ref))] == layers(first.ref), "built on the first"
    finally:
        for image_id in reversed(made):
            client.images.remove(image_id, force=True)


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


@pytest.mark.skipif(not os.environ.get("TUNELOOP_TEST_DATABASE_URL"), reason="TUNELOOP_TEST_DATABASE_URL is not set")
def test_the_engines_lock_lets_one_saver_through_at_a_time_across_connections():
    """A Postgres advisory lock, on a connection of its own: the mining and replay workers are other processes, and
    a worker that dies lets go with its connection."""
    import threading
    import time
    import uuid

    from tuneloop_mining.sandbox.docker import engine_lock

    lock, key, order = engine_lock(os.environ["TUNELOOP_TEST_DATABASE_URL"]), f"test-{uuid.uuid4().hex}", []

    def second():
        with lock(key):
            order.append("second")

    with lock(key):
        t = threading.Thread(target=second)
        t.start()
        time.sleep(0.5)
        order.append("first, done")
    t.join(10)
    assert order == ["first, done", "second"]
    with lock(f"{key}-other"), lock(key):
        pass  # another engine's lock is another lock


def test_a_build_reads_each_named_context(builder, buildx, tmp_path):
    """A recipe's repos (AL-283): `RUN --mount=type=bind,from=<name>` reads one without copying it into a layer."""
    (tmp_path / "r").mkdir()
    builder.build("FROM scratch\n", args={}, contexts={"acme-r": tmp_path / "r"})
    cmd = buildx.calls[0]["cmd"]
    assert cmd[cmd.index("--build-context") + 1] == f"acme-r={tmp_path / 'r'}"
