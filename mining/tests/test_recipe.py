"""A repo's sandbox recipe (docs/internal/sandbox-images.md, AL-283, AL-289): a Dockerfile for the repo's image and the
script its session snapshots run, versioned per repo; each version built with the repo's files at the commit it was
written from. The build is its only test: no script is run until a session snapshot runs it. The versions' table
against a real Postgres: TUNELOOP_TEST_DATABASE_URL, a throwaway schema per test with the gateway's migrations
applied."""

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_image import DAY, git, mirror
from tuneloop_mining import recipe
from tuneloop_mining.sandbox.base import KIND, Built, SandboxError, SandboxUnavailable

db_only = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")

DOCKERFILE = (
    "ARG BASE\nFROM ${BASE}\n# acme/r: package-lock.json\nRUN --mount=type=bind,from=acme-r,target=/w cd /w && npm ci\n"
)


class Provider:
    """Builds on record (its Dockerfile, args, labels and the files of each named context); starts nothing."""

    name = "docker"

    def __init__(self, fail_build: str | None = None):
        self.fail_build = fail_build
        self.builds = []

    def build(self, dockerfile, *, args, labels=None, context=None, contexts=None, cache=True, timeout=3600):
        files = {name: sorted(p.name for p in path.iterdir()) for name, path in (contexts or {}).items()}
        self.builds.append(
            {"dockerfile": dockerfile, "args": args, "labels": labels, "contexts": files, "cache": cache}
        )
        if self.fail_build:
            raise SandboxError(self.fail_build)
        return Built("sha256:repo-image", "")

    def start(self, *a, **kw):
        raise AssertionError("a version's build runs no sandbox: nothing checks its script")


def version(c, **kw) -> recipe.Recipe:
    return recipe.Recipe(**{
        "org_id": "o1", "repo": "acme/r", "version": 1, "dockerfile": DOCKERFILE, "install": "npm ci\n",
        "read_at": c["m5"], "provider": "docker", "base_image": "base:1", "attempts": 1, **kw,
    })  # fmt: skip


def test_a_repos_version_is_built_with_its_files_at_the_commit_it_was_written_from(tmp_path):
    m, c = mirror(tmp_path)
    p = Provider()
    got = recipe.build(p, version(c), m)
    assert (got.image_ref, got.error) == ("sha256:repo-image", None)
    ((b),) = p.builds
    assert b["dockerfile"] == DOCKERFILE and b["args"] == {"BASE": "base:1"}
    assert b["labels"] == {"tuneloop.dev/org": "o1", KIND: "repo-image"}
    assert b["contexts"] == {"acme-r": ["m1.txt", "m5.txt", "package-lock.json"]}, (
        "the repo's files at the commit the recipe was written from, by its context's name; no .git"
    )
    assert b["cache"], "a version builds on the steps an earlier one of the repo's already built"


def test_a_repos_own_dockerignore_hides_nothing_from_its_recipe(tmp_path):
    """BuildKit applies the `.dockerignore` at the root of any context it reads, a named one's too. A repo's is written
    for the image its own Dockerfile builds, and hid the lockfiles a recipe installs from."""
    m, c = mirror(tmp_path)
    work = tmp_path / "work"
    git(work, "checkout", "-q", "main")
    (work / ".dockerignore").write_text("web\n")
    (work / "web").mkdir()
    (work / "web" / "pnpm-lock.yaml").write_text("")
    (work / "web" / ".dockerignore").write_text("dist\n")
    git(work, "add", "-A")
    git(work, "commit", "-qm", "web", when=DAY(7))
    git(work, "push", "-q", str(m.path), "main")
    p = Provider()
    recipe.build(p, version(c, read_at=git(work, "rev-parse", "HEAD")), m)
    assert p.builds[0]["contexts"] == {"acme-r": ["m1.txt", "m5.txt", "package-lock.json", "web"]}


def test_a_version_that_reads_no_context_is_sent_none(tmp_path):
    m, c = mirror(tmp_path)
    p = Provider()
    recipe.build(p, version(c, dockerfile="ARG BASE\nFROM ${BASE}\nRUN apt-get install -y protobuf-compiler\n"), m)
    assert p.builds[0]["contexts"] == {}


def test_a_version_that_wont_build_says_why(tmp_path):
    m, c = mirror(tmp_path)
    p = Provider(fail_build="docker could not build the image: E: Unable to locate package protobuf")
    got = recipe.build(p, version(c), m)
    assert got == recipe.Outcome(None, "docker could not build the image: E: Unable to locate package protobuf")


def test_a_build_the_provider_does_not_answer_is_no_failure_of_the_version(tmp_path):
    """Raised for the recipe thread to hand the version back (AL-291), never an outcome that fails it."""
    m, c = mirror(tmp_path)
    p = Provider()

    def busy(*a, **kw):
        raise SandboxUnavailable("docker did not answer the naming of the image it built within 600 s: Read timed out.")

    p.build = busy
    with pytest.raises(SandboxUnavailable):
        recipe.build(p, version(c), m)


def test_a_version_that_changes_nothing_in_the_image_is_ready_on_the_base_unbuilt(tmp_path):
    """The organization's own image already has what the repo needs: no build; a session snapshot's installs record
    a failed step."""
    m, c = mirror(tmp_path)
    p = Provider()
    unchanged = "# syntax=docker/dockerfile:1\n# the repo's toolchain is in the base\nARG BASE\nFROM ${BASE}\n\n"
    assert recipe.build(p, version(c, dockerfile=unchanged), m) == recipe.Outcome("base:1", None)
    assert p.builds == []
    assert recipe.changes_the_image("ARG BASE\nFROM ${BASE}\nENV PATH=/opt/go/bin:$PATH\n")
    assert not recipe.changes_the_image("ARG BASE\nFROM ${BASE}\n")


def test_a_repos_context_name_is_its_name_as_buildkit_takes_one():
    assert recipe.context_name("acme/Web.App") == "acme-web.app"
    assert recipe.context_name("github.com/acme/r") == "github.com-acme-r"
    assert recipe.context_name("local/0f3a9c2b1d4e/my repo") == "local-0f3a9c2b1d4e-my-repo"


def save(conn, repo="acme/r", **kw):  # noqa: F811
    return recipe.save(
        conn, "o1", repo, **{
            "dockerfile": "ARG BASE\nFROM ${BASE}\n", "install": "npm ci\n", "read_at": "a" * 40,
            "written_by": "agent", "provider": "docker", "base_image": "base:1", **kw,
        },
    )  # fmt: skip


@db_only
def test_versions_are_numbered_per_repo_and_the_latest_ready_one_for_the_setup_is_current(conn):  # noqa: F811
    assert (save(conn), save(conn, install="pnpm i\n", written_by="u-1"), save(conn, "acme/api")) == (1, 2, 1)
    assert recipe.current(conn, "o1", "acme/r", "docker", "base:1") is None, "nothing built yet"

    claimed = recipe.claim(conn)
    assert (claimed.org_id, claimed.repo, claimed.version, claimed.attempts) == ("o1", "acme/r", 1, 1), "oldest first"
    assert (claimed.install, claimed.read_at, claimed.base_image) == ("npm ci\n", "a" * 40, "base:1")
    assert (claimed.written_by, claimed.round) == ("agent", None)
    recipe.finish(conn, claimed, recipe.Outcome("sha256:v1", None))
    assert recipe.current(conn, "o1", "acme/r", "docker", "base:1") == recipe.Current(1, "sha256:v1", "npm ci\n")
    assert recipe.current(conn, "o1", "acme/api", "docker", "base:1") is None, "another repo's is its own"

    claimed = recipe.claim(conn)
    recipe.finish(conn, claimed, recipe.Outcome(None, "it failed"))
    assert recipe.current(conn, "o1", "acme/r", "docker", "base:1").version == 1, "a failed version is not current"
    assert recipe.current(conn, "o1", "acme/r", "modal", "base:1") is None, "another provider's image is not this one's"
    assert recipe.current(conn, "o1", "acme/r", "docker", "base:2") is None, "nor another base image's"
    row = conn.execute("select status, error from sandbox_recipes where repo = 'acme/r' and version = 2").fetchone()
    assert row == ("failed", "it failed")
    assert recipe.claim(conn).repo == "acme/api"
    assert recipe.claim(conn) is None


@db_only
def test_a_build_whose_worker_is_gone_is_claimed_again_until_its_attempts_run_out(conn):  # noqa: F811
    save(conn)
    assert recipe.claim(conn).attempts == 1
    assert recipe.claim(conn) is None, "its worker holds it"
    for n in range(2, recipe.ATTEMPTS + 1):
        conn.execute("update sandbox_recipes set claimed_at = now() - interval '1 day'")
        assert recipe.claim(conn).attempts == n
    conn.execute("update sandbox_recipes set claimed_at = now() - interval '1 day'")
    assert recipe.claim(conn) is None


@db_only
def test_a_finish_after_the_claim_moved_on_writes_nothing(conn):  # noqa: F811
    save(conn)
    first = recipe.claim(conn)
    conn.execute("update sandbox_recipes set claimed_at = now() - interval '1 day'")
    recipe.claim(conn)
    assert not recipe.finish(conn, first, recipe.Outcome("sha256:late", None))
    assert conn.execute("select status, image_ref from sandbox_recipes").fetchone() == ("running", None)


@db_only
def test_a_builds_claim_says_when_it_started_and_keeps_it_once_ended(conn):  # noqa: F811
    """Its study's page times the build from it (AL-295): a version is saved, queued, before a worker takes it up."""
    save(conn)
    conn.execute("update sandbox_recipes set created_at = now() - interval '1 hour'")
    claimed = recipe.claim(conn)
    started = lambda: conn.execute("select started_at > now() - interval '1 minute' from sandbox_recipes").fetchone()[0]  # noqa: E731
    assert started() is True, "when its claim was taken, not when it was saved"
    recipe.finish(conn, claimed, recipe.Outcome("sha256:v1", None))
    assert started() is True, "kept once it has ended"
