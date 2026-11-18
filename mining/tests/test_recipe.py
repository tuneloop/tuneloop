"""An organization's sandbox recipe (docs/sandbox-images.md, AL-283): a Dockerfile for its image and an install
script per repo, versioned; each version built with the repos it was written from, then each repo's script run on
that repo at that commit in a fresh sandbox of the image. The versions' table against a real Postgres:
TUNELOOP_TEST_DATABASE_URL, a throwaway schema per test with the gateway's migrations applied."""

import io
import tarfile

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_image import mirror
from tuneloop_mining import image, recipe
from tuneloop_mining.sandbox.base import KIND, Built, Exec, Recorded, SandboxError

db_only = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")

DOCKERFILE = (
    "ARG BASE\nFROM ${BASE}\n# acme/r: package-lock.json\nRUN --mount=type=bind,from=acme-r,target=/w cd /w && npm ci\n"
)


class Provider:
    """Builds on record (its Dockerfile, args, labels and the files of each named context) and starts sandboxes
    whose `bash` answers `script_says`."""

    name = "docker"

    def __init__(self, script_says: Exec | None = None, fail_build: str | None = None):
        self.script_says, self.fail_build = script_says or Exec(0, "added 1 package\n", ""), fail_build
        self.builds, self.started = [], []

    def build(self, dockerfile, *, args, labels=None, context=None, contexts=None, cache=True, timeout=3600):
        files = {name: sorted(p.name for p in path.iterdir()) for name, path in (contexts or {}).items()}
        self.builds.append(
            {"dockerfile": dockerfile, "args": args, "labels": labels, "contexts": files, "cache": cache}
        )
        if self.fail_build:
            raise SandboxError(self.fail_build)
        return Built("sha256:org-image", "")

    def start(self, image_ref, *, network=False, limits=None, labels=None, mounts=None):
        sb = Recorded(answers=[("bash /tmp/tuneloop-recipe-check/", self.script_says)])
        self.started.append((image_ref, network, labels, sb))
        return sb


def version(c, **kw) -> recipe.Recipe:
    return recipe.Recipe(**{
        "org_id": "o1", "version": 1, "dockerfile": DOCKERFILE, "installs": {"acme/r": "npm ci\n"},
        "read_at": {"acme/r": c["m5"]}, "provider": "docker", "base_image": "base:1", "attempts": 1, **kw,
    })  # fmt: skip


def test_a_version_is_built_with_the_repos_it_names_and_each_repos_script_checked(tmp_path):
    m, c = mirror(tmp_path)
    p = Provider()
    got = recipe.build_and_check(p, version(c), mirror_of=lambda repo: m)
    assert (got.image_ref, got.error) == ("sha256:org-image", None)
    assert got.checks == {"acme/r": {"ok": True, "log": "added 1 package\n"}}
    ((b),) = p.builds
    assert b["dockerfile"] == DOCKERFILE and b["args"] == {"BASE": "base:1"}
    assert b["labels"] == {"tuneloop.dev/org": "o1", KIND: "org-image"}
    assert b["contexts"] == {"acme-r": ["m1.txt", "m5.txt", "package-lock.json"]}, (
        "the repo's files at the commit the recipe was written from, by its context's name; no .git"
    )
    assert b["cache"], "a version that adds a repo builds on the steps before it"
    ((image_ref, network, labels, sb),) = p.started
    assert (image_ref, network) == ("sha256:org-image", True), "a fresh sandbox of the image, with the network"
    assert labels == {"tuneloop.dev/org": "o1", KIND: "recipe-check"}
    tar = sb.files["/tmp/tuneloop-recipe-check/acme-r/<tar>"]
    with tarfile.open(fileobj=io.BytesIO(tar)) as t:
        assert "./m5.txt" in t.getnames() or "m5.txt" in t.getnames(), "the repo checked out at its commit"
    assert sb.files["/tmp/tuneloop-recipe-check/acme-r.sh"] == b"npm ci\n"
    ran = next(cmd for cmd in sb.commands if "bash /tmp/tuneloop-recipe-check/acme-r.sh" in cmd)
    assert ran.startswith("cd /tmp/tuneloop-recipe-check/acme-r && ")
    assert sb.commands.index(image.GIT_SYSTEM) < sb.commands.index(ran), "the checkout trusted before its script"
    assert sb.closed


def test_a_script_that_fails_its_check_fails_the_version_with_its_log(tmp_path):
    m, c = mirror(tmp_path)
    got = recipe.build_and_check(Provider(Exec(1, "", "npm ERR! 404 left-pad\n")), version(c), mirror_of=lambda r: m)
    assert got.checks == {"acme/r": {"ok": False, "log": "npm ERR! 404 left-pad\n"}}
    assert got.error == "acme/r's install script failed its check"


def test_a_version_that_wont_build_says_why_and_checks_nothing(tmp_path):
    m, c = mirror(tmp_path)
    p = Provider(fail_build="docker could not build the image: E: Unable to locate package protobuf")
    got = recipe.build_and_check(p, version(c), mirror_of=lambda r: m)
    assert (got.image_ref, got.checks) == (None, {})
    assert got.error == "docker could not build the image: E: Unable to locate package protobuf"
    assert p.started == []


def test_a_repos_context_name_is_its_name_as_buildkit_takes_one():
    assert recipe.context_name("acme/Web.App") == "acme-web.app"
    assert recipe.context_name("github.com/acme/r") == "github.com-acme-r"
    assert recipe.context_name("local/0f3a9c2b1d4e/my repo") == "local-0f3a9c2b1d4e-my-repo"


@db_only
def test_versions_are_numbered_and_the_latest_ready_one_for_the_setup_is_current(conn):  # noqa: F811
    first = recipe.save(
        conn, "o1", dockerfile="ARG BASE\nFROM ${BASE}\n", installs={"acme/r": "npm ci\n"}, read_at={"acme/r": "a" * 40},
        written_by="agent", provider="docker", base_image="base:1",
    )  # fmt: skip
    second = recipe.save(
        conn, "o1", dockerfile="ARG BASE\nFROM ${BASE}\nRUN true\n", installs={"acme/r": "pnpm i\n"},
        read_at={"acme/r": "b" * 40}, written_by="u-1", provider="docker", base_image="base:1",
    )  # fmt: skip
    assert (first, second) == (1, 2)
    assert recipe.current(conn, "o1", "docker", "base:1") is None, "nothing built yet"

    claimed = recipe.claim(conn)
    assert (claimed.org_id, claimed.version, claimed.attempts) == ("o1", 1, 1), "oldest first"
    assert claimed.installs == {"acme/r": "npm ci\n"} and claimed.base_image == "base:1"
    recipe.finish(conn, claimed, recipe.Outcome("sha256:v1", {"acme/r": {"ok": True, "log": ""}}, None))
    assert recipe.current(conn, "o1", "docker", "base:1") == recipe.Current(1, "sha256:v1", {"acme/r": "npm ci\n"})

    claimed = recipe.claim(conn)
    recipe.finish(conn, claimed, recipe.Outcome("sha256:v2", {"acme/r": {"ok": False, "log": "x"}}, "it failed"))
    assert recipe.current(conn, "o1", "docker", "base:1").version == 1, "a version that failed is not current"
    assert recipe.current(conn, "o1", "modal", "base:1") is None, "another provider's image is not this one's"
    assert recipe.current(conn, "o1", "docker", "base:2") is None, "nor another base image's"
    row = conn.execute("select status, checks, error from sandbox_recipes where version = 2").fetchone()
    assert row == ("failed", {"acme/r": {"ok": False, "log": "x"}}, "it failed")
    assert recipe.claim(conn) is None


@db_only
def test_a_build_whose_worker_is_gone_is_claimed_again_until_its_attempts_run_out(conn):  # noqa: F811
    recipe.save(
        conn, "o1", dockerfile="ARG BASE\nFROM ${BASE}\n", installs={}, read_at={}, written_by="agent",
        provider="docker", base_image="base:1",
    )  # fmt: skip
    assert recipe.claim(conn).attempts == 1
    assert recipe.claim(conn) is None, "its worker holds it"
    conn.execute("update sandbox_recipes set claimed_at = now() - interval '1 day'")
    assert recipe.claim(conn).attempts == 2
    conn.execute("update sandbox_recipes set claimed_at = now() - interval '1 day'")
    assert recipe.claim(conn).attempts == 3
    conn.execute("update sandbox_recipes set claimed_at = now() - interval '1 day'")
    assert recipe.claim(conn) is None


@db_only
def test_the_worker_builds_a_claimed_version_on_its_organizations_provider_and_mirrors(conn, tmp_path, monkeypatch):  # noqa: F811
    from test_study_db import org
    from tuneloop_mining import worker

    org(conn, "o1")
    recipe.save(
        conn, "o1", dockerfile="ARG BASE\nFROM ${BASE}\n", installs={}, read_at={}, written_by="agent",
        provider="docker", base_image="base:1",
    )  # fmt: skip
    ran = []
    monkeypatch.setattr(
        recipe, "run_one", lambda c, r, provider, mirror_of: ran.append((r.version, provider, mirror_of)) or "built"
    )
    synced = []
    github = type("GitHub", (), {"sync": lambda self, o: synced.append(o), "token": lambda self, o: None})()
    settings = worker.Settings(database_url="", mirror_dir=str(tmp_path))
    assert (
        worker.build_recipe(conn, recipe.claim(conn), settings, github, None, provider_of=lambda s, k: "docker!")
        == "built"
    )
    ((version, provider, mirror_of),) = ran
    assert (version, provider, synced) == (1, "docker!", ["o1"]), "its mirrors brought up to date first"
    assert mirror_of("acme/r").path == tmp_path / "o1" / "acme" / "r.git"


@db_only
def test_a_version_for_a_provider_the_organization_no_longer_runs_fails_unbuilt(conn, tmp_path):  # noqa: F811
    from test_study_db import org
    from tuneloop_mining import worker

    org(conn, "o1")  # docker
    recipe.save(
        conn, "o1", dockerfile="ARG BASE\nFROM ${BASE}\n", installs={}, read_at={}, written_by="agent",
        provider="modal", base_image="base:1",
    )  # fmt: skip
    settings = worker.Settings(database_url="", mirror_dir=str(tmp_path))
    line = worker.build_recipe(conn, recipe.claim(conn), settings, None, None, provider_of=lambda s, k: 1 / 0)
    assert "now runs docker" in line
    assert conn.execute("select status, error from sandbox_recipes").fetchone() == (
        "failed", "it was written for modal sandboxes, and the organization now runs docker",
    )  # fmt: skip


def test_a_version_that_changes_nothing_in_the_image_is_ready_on_the_base_unbuilt_and_unchecked(tmp_path):
    """The organization's own image already has what its repos need: no build, no checks; a session snapshot's
    installs are the backstop, as they record a failed step."""
    m, c = mirror(tmp_path)
    p = Provider()
    unchanged = "# syntax=docker/dockerfile:1\n# every repo's toolchain is in the base\nARG BASE\nFROM ${BASE}\n\n"
    got = recipe.build_and_check(p, version(c, dockerfile=unchanged), mirror_of=lambda r: m)
    assert (got.image_ref, got.checks, got.error) == ("base:1", {}, None)
    assert p.builds == [] and p.started == []
    assert recipe.changes_the_image("ARG BASE\nFROM ${BASE}\nENV PATH=/opt/go/bin:$PATH\n")
    assert not recipe.changes_the_image("ARG BASE\nFROM ${BASE}\n")


@db_only
def test_an_agents_version_the_worker_builds_and_fails_goes_back_to_the_agent(conn, tmp_path, monkeypatch):  # noqa: F811
    from test_study_db import org
    from tuneloop_mining import worker

    org(conn, "o1")
    recipe.save(
        conn, "o1", dockerfile="ARG BASE\nFROM ${BASE}\nRUN false\n", installs={"acme/r": "x\n"}, read_at={"acme/r": "a" * 40},
        written_by="agent", provider="docker", base_image="base:1", round=1,
    )  # fmt: skip

    def run_one(c, r, provider, mirror_of):
        recipe.finish(c, r, recipe.Outcome(None, {}, "docker could not build the image: RUN false"))
        return "failed"

    monkeypatch.setattr(recipe, "run_one", run_one)
    github = type("GitHub", (), {"sync": lambda self, o: None, "token": lambda self, o: None})()
    settings = worker.Settings(database_url="", mirror_dir=str(tmp_path))
    worker.build_recipe(conn, recipe.claim(conn), settings, github, None, provider_of=lambda s, k: None)
    assert conn.execute("select reason, round, after_version from recipe_requests").fetchone() == ("failed", 2, 1)
