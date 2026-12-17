"""The harness image (docs/internal/sandbox-images.md, AL-284): the four harnesses at their pinned versions, built once per
organization, provider and bundle of versions from `replay/harness.Dockerfile`, and mounted read-only into every
sandbox that runs one. The claims against a real Postgres: TUNELOOP_TEST_DATABASE_URL, a throwaway schema per
test with the gateway's migrations applied."""

import hashlib
import re

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from tuneloop_mining.replay import db, harness, harness_image
from tuneloop_mining.sandbox.base import KIND, Built, Exec, Recorded, SandboxError

db_only = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


class Provider:
    """Pulls, builds and starts on record: each pull its reference; each build its Dockerfile, args and labels; each
    start its image, network and mounts, and the sandbox it handed out. Nothing is published unless `fail_pull` is
    None, so a pull fails and the image is built."""

    name = "docker"

    def __init__(
        self, fail_build: str | None = None, link: Exec | None = None, fail_pull: str | None = "manifest unknown"
    ):
        self.fail_build, self.link, self.fail_pull = fail_build, link or Exec(0, "", ""), fail_pull
        self.builds, self.started, self.pulls = [], [], []

    def pull(self, ref, *, timeout=3600):
        self.pulls.append(ref)
        if self.fail_pull:
            raise SandboxError(self.fail_pull)
        return f"sha256:pulled-{len(self.pulls)}"

    def build(self, dockerfile, *, args, labels=None, context=None, contexts=None, cache=True, timeout=3600):
        self.builds.append((dockerfile, args, labels))
        if self.fail_build:
            raise SandboxError(self.fail_build)
        return Built(f"sha256:harness-{len(self.builds)}", "")

    def start(self, image, *, network=False, limits=None, labels=None, mounts=None):
        sb = Recorded(answers=[("ln -sf", self.link)])
        self.started.append((image, network, mounts, sb))
        return sb


def test_every_arg_the_dockerfile_declares_is_given_from_the_code():
    declared = re.findall(r"^ARG (\w+)$", harness_image.DOCKERFILE.read_text(), re.M)
    assert sorted(declared) == sorted(harness_image.args()), "an ARG left unset builds the image without it"
    assert harness_image.args() == {
        "NODE_VERSION": harness_image.NODE_VERSION,
        "CLAUDE_CODE_VERSION": harness.CLAUDE_CODE_VERSION,
        "CODEX_VERSION": harness.CODEX_VERSION,
        "OPENCODE_VERSION": harness.OPENCODE_VERSION,
        "RIPGREP_VERSION": harness.RIPGREP_VERSION,
        "PI_VERSION": harness.PI_VERSION,
        "ANTIGRAVITY_RELEASE": harness.ANTIGRAVITY_RELEASE,
        "ANTIGRAVITY_AMD64_SHA512": harness.ANTIGRAVITY_AMD64_SHA512,
        "ANTIGRAVITY_ARM64_SHA512": harness.ANTIGRAVITY_ARM64_SHA512,
    }


def test_the_dockerfile_reads_nothing_from_a_build_context():
    """A provider builds it from the file alone (`Provider.build`): there is no context to copy from."""
    lines = harness_image.DOCKERFILE.read_text().splitlines()
    copies = [line for line in lines if line.startswith(("COPY", "ADD"))]
    assert copies and all("--from=" in line for line in copies), copies


def test_the_bundle_names_every_version_and_the_dockerfile_itself():
    """A new version, or a changed Dockerfile, is a new bundle, so a new image."""
    b = harness_image.bundle()
    for part in (
        f"antigravity={harness.ANTIGRAVITY_VERSION}",
        f"claude-code={harness.CLAUDE_CODE_VERSION}",
        f"codex={harness.CODEX_VERSION}",
        f"opencode={harness.OPENCODE_VERSION}",
        f"pi={harness.PI_VERSION}",
        f"ripgrep={harness.RIPGREP_VERSION}",
        f"node={harness_image.NODE_VERSION}",
    ):
        assert part in b.split(","), (part, b)
    assert re.search(r"(^|,)dockerfile=[0-9a-f]{12}(,|$)", b), b


def test_the_published_image_is_named_by_its_bundle(monkeypatch):
    """Published from CI for every bundle (.github/workflows/images.yml), so two installs on the same pins run the
    same bytes; a new version, or a changed Dockerfile, is a new tag."""
    monkeypatch.delenv("SANDBOX_HARNESS_IMAGE", raising=False)
    tag = hashlib.sha256(harness_image.bundle().encode()).hexdigest()[:12]
    assert harness_image.published() == f"ghcr.io/tuneloop/harness:{tag}"


def test_sandbox_harness_image_env_overrides_repository_or_full_ref(monkeypatch):
    tag = hashlib.sha256(harness_image.bundle().encode()).hexdigest()[:12]
    monkeypatch.setenv("SANDBOX_HARNESS_IMAGE", "  ")
    assert harness_image.published() == f"ghcr.io/tuneloop/harness:{tag}"
    monkeypatch.setenv("SANDBOX_HARNESS_IMAGE", "ghcr.io/acme/harness")
    assert harness_image.published() == f"ghcr.io/acme/harness:{tag}"
    monkeypatch.setenv("SANDBOX_HARNESS_IMAGE", "localhost:5000/acme/harness")
    assert harness_image.published() == f"localhost:5000/acme/harness:{tag}"
    monkeypatch.setenv("SANDBOX_HARNESS_IMAGE", "registry.internal/harness:custom")
    assert harness_image.published() == "registry.internal/harness:custom"
    monkeypatch.setenv("SANDBOX_HARNESS_IMAGE", "registry.internal/harness@sha256:deadbeef")
    assert harness_image.published() == "registry.internal/harness@sha256:deadbeef"


@db_only
def test_a_docker_organization_pulls_the_published_image_and_builds_none(conn):  # noqa: F811
    p = Provider(fail_pull=None)
    assert harness_image.ensure(conn, p, "o1") == ("ok", "sha256:pulled-1")
    assert p.pulls == [harness_image.published()] and p.builds == []
    assert harness_image.ensure(conn, p, "o1") == ("ok", "sha256:pulled-1"), "pulled once"
    assert len(p.pulls) == 1


@db_only
def test_an_image_that_wont_pull_is_built(conn, capsys):  # noqa: F811
    """Offline, or pins no one has published (a fork's, or a change not yet merged)."""
    p = Provider(fail_pull="manifest unknown")
    assert harness_image.ensure(conn, p, "o1") == ("ok", "sha256:harness-1")
    assert p.pulls == [harness_image.published()] and len(p.builds) == 1
    assert "manifest unknown" in capsys.readouterr().out, "says why it builds"


def made(c, org_id="o1", provider="docker"):
    """What its study's page reads of the image's row (AL-295): how it is made, and whether it says when."""
    return c.execute(
        "select status, how, started_at is not null, finished_at is not null from harness_images "
        "where org_id = %s and provider = %s",
        (org_id, provider),
    ).fetchone()


@db_only
def test_the_image_says_how_it_is_made_and_when(conn):  # noqa: F811
    """A Docker organization downloads it; one whose download fails, or a Modal one, builds it. While it is made,
    its row says how, so a study's page names the step right before it ends."""
    p = Provider(fail_pull=None)
    seen = []
    real_pull = p.pull

    def pull(ref, **kw):
        seen.append(made(conn))
        return real_pull(ref, **kw)

    p.pull = pull
    harness_image.ensure(conn, p, "o1")
    assert seen == [("running", "pull", True, False)], "downloading, since its claim"
    assert made(conn) == ("ok", "pull", True, True)

    p = Provider(fail_pull="manifest unknown")
    real_build = p.build

    def build(dockerfile, **kw):
        seen.append(made(conn, "o2"))
        return real_build(dockerfile, **kw)

    p.build = build
    harness_image.ensure(conn, p, "o2")
    assert seen[-1] == ("running", "build", True, False), "building, once the download failed"
    assert made(conn, "o2") == ("ok", "build", True, True)

    p = Provider(fail_pull=None, fail_build="npm install failed")
    p.name = "modal"
    harness_image.ensure(conn, p, "o3")
    assert made(conn, "o3", "modal") == ("failed", "build", True, True), "a failure ends it too"


@db_only
def test_a_kubernetes_organization_pulls_the_published_image(conn):  # noqa: F811
    """Into its snapshot repository, by digest (`KubernetesProvider.pull`): there's no image builder in the
    cluster, so this is how it has one."""
    p = Provider(fail_pull=None)
    p.name = "kubernetes"
    assert harness_image.ensure(conn, p, "o1") == ("ok", "sha256:pulled-1")
    assert p.pulls == [harness_image.published()] and p.builds == []


@db_only
def test_a_modal_organization_builds_without_a_pull(conn):  # noqa: F811
    """Whether Modal mounts an image from a registry is unchecked (AL-288)."""
    p = Provider(fail_pull=None)
    p.name = "modal"
    assert harness_image.ensure(conn, p, "o1") == ("ok", "sha256:harness-1")
    assert p.pulls == []


@db_only
def test_the_image_is_built_once_and_waited_for_meanwhile(conn):  # noqa: F811
    p = Provider()
    assert harness_image.ensure(conn, p, "o1") == ("ok", "sha256:harness-1")
    (dockerfile, args, labels) = p.builds[0]
    assert dockerfile == harness_image.DOCKERFILE.read_text() and args == harness_image.args()
    assert labels == {"tuneloop.dev/org": "o1", KIND: "harness-image"}
    assert harness_image.ensure(conn, p, "o1") == ("ok", "sha256:harness-1"), "made once"
    assert len(p.builds) == 1
    assert harness_image.ensure(conn, p, "o2") == ("ok", "sha256:harness-2"), "each organization its own"

    conn.execute("update harness_images set status = 'running', ref = null, claimed_at = now() where org_id = 'o1'")
    assert harness_image.ensure(conn, p, "o1") == ("wait", None), "another worker is building it"
    assert len(p.builds) == 2


@db_only
def test_a_build_that_fails_says_why_and_is_tried_again(conn):  # noqa: F811
    p = Provider(fail_build="npm install failed")
    assert harness_image.ensure(conn, p, "o1") == ("failed", "npm install failed")
    p.fail_build = None
    assert harness_image.ensure(conn, p, "o1") == ("ok", "sha256:harness-2")


@db_only
def test_each_provider_has_its_own_image(conn):  # noqa: F811
    docker, modal = Provider(), Provider()
    modal.name = "modal"
    assert harness_image.ensure(conn, docker, "o1") == ("ok", "sha256:harness-1")
    assert harness_image.ensure(conn, modal, "o1") == ("ok", "sha256:harness-1")
    assert len(modal.builds) == 1, "an organization that moves to Modal builds it there"


@db_only
def test_a_study_that_starts_has_its_harness_image_built_before_any_run_needs_it(conn):  # noqa: F811
    """Built while its sessions are picked and prepped, so its first run doesn't wait on it."""
    from test_study_db import org, study

    org(conn, "o1")
    study(conn, "o1")  # selecting
    org(conn, "o2")  # no study
    org(conn, "o3")
    study(conn, "o3")
    conn.execute("update studies set status = 'done' where org_id = 'o3'")
    org(conn, "o4")
    study(conn, "o4")
    conn.execute("update studies set status = 'running' where org_id = 'o4'")
    org(conn, "o5")
    study(conn, "o5")
    conn.execute("update org_sandbox set provider = 'kubernetes' where org_id = 'o5'")  # pulls it, as Docker does
    p, k = Provider(), Provider(fail_pull=None)
    k.name = "kubernetes"
    seen = []

    def provider_of(setup):
        seen.append(setup.org_id)
        return k if setup.provider == "kubernetes" else p

    assert harness_image.prebuild(conn, provider_of) == [
        "harness image o1 docker: ok",
        "harness image o4 docker: ok",
        "harness image o5 kubernetes: ok",
    ]
    assert seen == ["o1", "o4", "o5"] and [labels["tuneloop.dev/org"] for _, _, labels in p.builds] == ["o1", "o4"]
    assert k.pulls == [harness_image.published()] and k.builds == []
    assert harness_image.prebuild(conn, provider_of) == [], "built once"


@db_only
def test_an_image_being_built_or_out_of_attempts_is_not_built_again_beside_runs(conn):  # noqa: F811
    from test_study_db import org, study

    for o in ("o1", "o2"):
        org(conn, o)
        study(conn, o)
    b = harness_image.bundle()
    conn.execute(
        "insert into harness_images (org_id, provider, bundle, status, claimed_at, attempts) values "
        "('o1', 'docker', %(b)s, 'running', now(), 1), ('o2', 'docker', %(b)s, 'failed', null, %(cap)s)",
        {"b": b, "cap": db.IMAGE_ATTEMPTS},
    )
    p = Provider()
    assert harness_image.prebuild(conn, lambda setup: p) == []
    assert p.builds == []
    conn.execute("update harness_images set claimed_at = now() - interval '4 hours' where org_id = 'o1'")
    assert harness_image.prebuild(conn, lambda setup: p) == ["harness image o1 docker: ok"], "its worker is gone"


@db_only
def test_an_organization_whose_provider_wont_open_is_said_and_the_rest_built(conn):  # noqa: F811
    from test_study_db import org, study

    for o in ("o1", "o2"):
        org(conn, o)
        study(conn, o)
    p = Provider()

    def provider_of(setup):
        if setup.org_id == "o1":
            raise SandboxError("Modal refused the organization's credentials")
        return p

    lines = harness_image.prebuild(conn, provider_of)
    assert lines == ["harness image o1: no provider: Modal refused the organization's credentials",
                     "harness image o2 docker: ok"]  # fmt: skip


def test_a_sandbox_starts_from_its_image_with_the_harnesses_mounted_and_on_its_path():
    p = Provider()
    sb = harness_image.start(p, "img-session", "sha256:harness-1", limits=None, labels={"a": "b"})
    (image, network, mounts, started) = p.started[0]
    assert (image, network) == ("img-session", False), "the session's own snapshot, with no network"
    assert mounts == {"/opt/tuneloop": "sha256:harness-1"}
    assert started is sb
    assert sb.commands == [harness_image.LINK]
    assert "/opt/tuneloop/bin/*" in harness_image.LINK and "/usr/local/bin" in harness_image.LINK


def test_a_sandbox_whose_harnesses_wont_link_is_closed():
    p = Provider(link=Exec(1, "", "read-only file system"))
    with pytest.raises(SandboxError, match="read-only file system"):
        harness_image.start(p, "img-session", "sha256:harness-1", limits=None, labels=None)
    assert p.started[0][3].closed


@pytest.mark.docker
@pytest.mark.slow
def test_the_image_builds_and_each_harness_runs_from_its_mount_on_a_real_daemon():
    """The Dockerfile itself, on the provider under test (`sandbox_under_test`): every harness at its pinned
    version, run by the name the adapters use, from a sandbox of the base image with the image mounted, while that
    sandbox's own `node` stays the base image's. Slow: it installs every harness from npm."""
    import sandbox_under_test as sut
    from tuneloop_mining.sandbox.base import Limits

    provider = sut.provider()
    ref = provider.build(
        harness_image.DOCKERFILE.read_text(), args=harness_image.args(), labels={KIND: "harness-image"}
    ).ref
    try:
        sb = harness_image.start(
            provider, sut.IMAGE, ref, limits=Limits(cpu=1, memory_mb=2048, timeout_s=900), labels=None
        )
        try:
            for command, version in (
                ("claude", harness.CLAUDE_CODE_VERSION),
                ("codex", harness.CODEX_VERSION),
                ("opencode", harness.OPENCODE_VERSION),
                ("pi", harness.PI_VERSION),
                ("agy", harness.ANTIGRAVITY_VERSION),
                ("rg", None),
            ):
                got = sb.exec(f"{command} --version", timeout=120)
                assert got.code == 0, (command, got.stdout, got.stderr)
                assert version is None or version in got.stdout + got.stderr, (command, got.stdout, got.stderr)
            node = sb.exec("command -v node", timeout=30)
            assert node.code != 0 or not node.stdout.startswith(harness_image.MOUNT), "the sandbox's node is its own"
            assert sb.exec(f"touch {harness_image.MOUNT}/x", timeout=30).code != 0, "mounted read-only"
        finally:
            sb.close()
    finally:
        sut.remove([ref])
