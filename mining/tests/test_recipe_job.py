"""When the recipe agent runs, and what comes of a run (`recipe_job.py`, AL-283, AL-289), against a real Postgres:
TUNELOOP_TEST_DATABASE_URL, a throwaway schema per test with the gateway's migrations applied."""

import json
from types import SimpleNamespace

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_study_db import org
from tuneloop_mining import recipe, recipe_agent, recipe_job
from tuneloop_mining.sandbox import SandboxError, SandboxUnavailable

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def writes(c, provider="docker"):
    """The organization can run the agent: a mining model, and a provider that builds."""
    c.execute(
        "update org_sandbox set mining_model = 'bedrock/opus', base_image = 'base:1', mining_key = %s, provider = %s",
        (json.dumps({"sealed": True}), provider),
    )


def save(c, repo, **kw):
    return recipe.save(
        c, "o1", repo, **{
            "dockerfile": "ARG BASE\nFROM ${BASE}\nRUN true\n", "install": "npm ci\n", "read_at": "a" * 40,
            "written_by": "agent", "provider": "docker", "base_image": "base:1", **kw,
        },
    )  # fmt: skip


def test_a_study_asks_once_for_its_repos_that_have_no_recipe(conn):  # noqa: F811
    org(conn, "o1")
    writes(conn)
    save(conn, "acme/web")
    assert recipe_job.for_study(conn, "o1", ["acme/web", "acme/api", "acme/api", "acme/cli"], "default:1") == [
        "acme/api",
        "acme/cli",
    ]
    rows = conn.execute("select reason, repos, round, status from recipe_requests").fetchall()
    assert rows == [("study", ["acme/api", "acme/cli"], 1, "queued")], "one request for the study's repos together"
    assert recipe_job.for_study(conn, "o1", ["acme/api"], "default:1") == [], "a repo asked for once isn't again"
    assert conn.execute("select count(*) from recipe_requests").fetchone()[0] == 1


def test_a_setup_saved_with_another_base_image_has_its_repos_asked_for_again(conn):  # noqa: F811
    """A version is built for one provider and base image, and a request was made for the setup as it was then."""
    org(conn, "o1")
    writes(conn)
    save(conn, "acme/web")
    assert recipe_job.for_study(conn, "o1", ["acme/web", "acme/api"], "default:1") == ["acme/api"]
    conn.execute("update org_sandbox set base_image = 'ghcr.io/acme/dev:3', updated_at = now() + interval '1 second'")
    assert recipe_job.for_study(conn, "o1", ["acme/web", "acme/api"], "default:1") == ["acme/api", "acme/web"]
    conn.execute("update org_sandbox set base_image = null, updated_at = now() + interval '2 seconds'")
    assert recipe_job.for_study(conn, "o1", ["acme/web"], "default:1") == ["acme/web"], "the deployment's base"
    save(conn, "acme/web", base_image="default:1")
    assert recipe_job.for_study(conn, "o1", ["acme/web"], "default:1") == []


def test_an_organization_that_cant_run_the_agent_asks_nothing(conn):  # noqa: F811
    org(conn, "o1")  # no mining model
    assert recipe_job.for_study(conn, "o1", ["acme/web"], "default:1") == []
    writes(conn, provider="kubernetes")
    assert recipe_job.for_study(conn, "o1", ["acme/web"], "default:1") == [], "Kubernetes builds no image"
    assert conn.execute("select count(*) from recipe_requests").fetchone()[0] == 0


def test_one_request_runs_at_a_time_for_an_organization(conn):  # noqa: F811
    org(conn, "o1")
    recipe_job.request(conn, "o1", "study", ["acme/web"])
    recipe_job.request(conn, "o1", "study", ["acme/api"])
    first = recipe_job.claim(conn)
    assert (first.org_id, first.reason, first.repos, first.round) == ("o1", "study", ["acme/web"], 1)
    assert recipe_job.claim(conn) is None, "the organization's other waits"
    recipe_job.finish(conn, first, error=None)
    assert recipe_job.claim(conn).repos == ["acme/api"]


class Engine:
    """A Docker engine, faked: the images it has, and each pull, which fails with `fail_pull`."""

    name = "docker"

    def __init__(self, has=("base:1",), fail_pull=None):
        self.images, self.pulls, self.fail_pull = set(has), [], fail_pull

    def has(self, ref):
        return ref in self.images

    def pull(self, ref, *, timeout=3600):
        self.pulls.append(ref)
        if self.fail_pull:
            raise SandboxError(self.fail_pull)
        self.images.add(ref)
        return f"sha256:{ref}"


def context(conn, tmp_path, provider=None, synced=None):  # noqa: F811
    synced = [] if synced is None else synced
    github = SimpleNamespace(sync=lambda o: synced.append(o), token=lambda o: None)
    return recipe_job.Context(
        conn=conn, mirror_dir=str(tmp_path), github=github, gateway_url="http://gw",
        provider_of=lambda setup: provider or Engine(),
        mining_key_of=lambda setup: "tl_sk_mining",
        listing_of=lambda url, key: {"bedrock/opus": {"id": "bedrock/opus"}}, base_image="default:1",
    )  # fmt: skip


def fake_agent(monkeypatch, written, during=None):
    """`during`: called as the agent runs, its answer kept as `asked["during"]`."""
    asked = {}

    def write(provider, base_image, harness_ref, repos, **kw):
        asked.update(base_image=base_image, harness_ref=harness_ref, repos=[r.name for r in repos], **kw)
        if during:
            asked["during"] = during()
        return written

    monkeypatch.setattr(recipe_agent, "write", write)
    monkeypatch.setattr(recipe_job.harness_image, "ensure", lambda conn, provider, org_id: ("ok", "sha256:harness"))
    return asked


def agent_run(conn, tmp_path, monkeypatch, written, req=None, provider=None, during=None):  # noqa: F811
    """A claimed request run with the agent faked by `written`; (its line, what the agent was asked)."""
    asked = fake_agent(monkeypatch, written, during)
    writes(conn)
    return recipe_job.run_one(context(conn, tmp_path, provider), req or recipe_job.claim(conn)), asked


def wrote(install, commit="b" * 40):
    return recipe_agent.Wrote("ARG BASE\nFROM ${BASE}\nRUN true\n", install, commit, {"status": "done", "note": "ok"})


def test_a_request_runs_the_agent_and_saves_a_version_per_repo_it_wrote(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    recipe_job.request(conn, "o1", "study", ["acme/web", "acme/api"])
    written = recipe_agent.Written({"acme/web": wrote("npm ci\n"), "acme/api": wrote("go mod download\n")})
    line, asked = agent_run(conn, tmp_path, monkeypatch, written)
    assert "acme/api v1" in line and "acme/web v1" in line, line
    assert (asked["base_image"], asked["harness_ref"]) == ("base:1", "sha256:harness"), "from the base image"
    assert sorted(asked["repos"]) == ["acme/api", "acme/web"]
    assert (asked["model_id"], asked["key"], asked["gateway_url"]) == ("bedrock/opus", "tl_sk_mining", "http://gw")
    assert asked["so_far"] is None and asked["failure"] is None
    rows = conn.execute(
        "select repo, version, written_by, round, install, read_at, note, status from sandbox_recipes order by repo"
    ).fetchall()
    assert rows == [
        ("acme/api", 1, "agent", 1, "go mod download\n", "b" * 40, {"status": "done", "note": "ok"}, "queued"),
        ("acme/web", 1, "agent", 1, "npm ci\n", "b" * 40, {"status": "done", "note": "ok"}, "queued"),
    ], "each queued to be built"
    assert conn.execute("select status, error from recipe_requests").fetchone() == ("done", None)


def timeline(c):
    """The request's step times, then when it ended, earliest first: `base:since`, `base:until`, `agent:since`,
    `finished`. Each statement has a time of its own (the fixture's connection autocommits)."""
    rows = c.execute(
        "select k || ':' || t, (v ->> t)::timestamptz from recipe_requests, jsonb_each(steps) as s(k, v), "
        "unnest(array['since', 'until']) as u(t) where v ? t "
        "union all select 'finished', finished_at from recipe_requests where finished_at is not null"
    ).fetchall()
    return [name for name, _ in sorted(rows, key=lambda r: r[1])]


def test_a_base_image_the_engine_lacks_is_downloaded_before_the_agent_runs(conn, tmp_path, monkeypatch):  # noqa: F811
    """A step of its own on the study's page (AL-295): downloaded inside the agent's sandbox start, it read as the
    agent working out the repo's tools, and waited on a control call's timeout."""
    org(conn, "o1")
    recipe_job.request(conn, "o1", "study", ["acme/web"])
    engine = Engine(has=())
    shown = lambda: conn.execute("select steps from recipe_requests").fetchone()[0]  # noqa: E731
    _, asked = agent_run(
        conn, tmp_path, monkeypatch, recipe_agent.Written({"acme/web": wrote("npm ci\n")}), provider=engine,
        during=shown,
    )  # fmt: skip
    assert engine.pulls == ["base:1"], "the organization's base image, once"
    assert asked["during"]["base"]["pulled"] is True and "until" in asked["during"]["base"]
    assert "since" in asked["during"]["agent"], "the agent's step is written as it starts"
    assert timeline(conn) == ["base:since", "base:until", "agent:since", "finished"]


def test_a_base_image_on_the_engine_already_is_not_downloaded_again(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    recipe_job.request(conn, "o1", "study", ["acme/web"])
    engine = Engine(has=("base:1",))
    agent_run(conn, tmp_path, monkeypatch, recipe_agent.Written({"acme/web": wrote("npm ci\n")}), provider=engine)
    assert engine.pulls == []
    assert conn.execute("select steps -> 'base' ->> 'pulled' from recipe_requests").fetchone() == ("false",)
    assert timeline(conn) == ["base:since", "base:until", "agent:since", "finished"]


def test_a_modal_organization_has_no_base_image_step(conn, tmp_path, monkeypatch):  # noqa: F811
    """Modal starts a sandbox from a registry image itself; there is no engine to download it onto."""
    org(conn, "o1")
    recipe_job.request(conn, "o1", "study", ["acme/web"])
    written = recipe_agent.Written({"acme/web": wrote("npm ci\n")})
    agent_run(conn, tmp_path, monkeypatch, written, provider=SimpleNamespace(name="modal"))
    assert timeline(conn) == ["agent:since", "finished"]


def test_a_base_image_that_wont_download_fails_the_request_before_the_agent_runs(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    recipe_job.request(conn, "o1", "study", ["acme/web"])
    engine = Engine(has=(), fail_pull="docker could not pull base:1: manifest unknown")
    line, asked = agent_run(conn, tmp_path, monkeypatch, recipe_agent.Written({}), provider=engine)
    assert asked == {}, "the agent never ran"
    assert "failed" in line
    assert conn.execute("select status, error from recipe_requests").fetchone() == (
        "failed", "its base image base:1 could not be downloaded: docker could not pull base:1: manifest unknown",
    )  # fmt: skip


def test_a_request_claimed_again_starts_its_steps_over(conn, tmp_path, monkeypatch):  # noqa: F811
    """A lapsed claim's steps are another worker's run: the page times this one."""
    org(conn, "o1")
    recipe_job.request(conn, "o1", "study", ["acme/web"])
    conn.execute("""update recipe_requests set steps = '{"agent": {"since": "2026-01-01T00:00:00Z"}}'""")
    recipe_job.claim(conn)
    assert conn.execute("select steps from recipe_requests").fetchone() == ({},)


def test_a_repo_the_agent_left_unwritten_is_said_on_its_request(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    recipe_job.request(conn, "o1", "study", ["acme/web", "acme/api"])
    written = recipe_agent.Written({"acme/web": wrote("npm ci\n")}, unwritten=["acme/api"])
    agent_run(conn, tmp_path, monkeypatch, written)
    assert conn.execute("select status, error from recipe_requests").fetchone() == (
        "done", "the recipe agent wrote nothing for acme/api",
    )  # fmt: skip


def test_a_request_whose_agent_wrote_nothing_fails_with_why(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    recipe_job.request(conn, "o1", "study", ["acme/web"])
    line, _ = agent_run(conn, tmp_path, monkeypatch, recipe_agent.Written({}, "the agent gave no answer"))
    assert "failed" in line
    assert conn.execute("select status, error from recipe_requests").fetchone() == (
        "failed",
        "the agent gave no answer",
    )
    assert conn.execute("select count(*) from sandbox_recipes").fetchone()[0] == 0


def test_a_person_asking_again_has_the_agent_write_the_repo_from_the_start(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    save(conn, "acme/web")
    recipe_job.request(conn, "o1", "asked", ["acme/web"])
    _, asked = agent_run(conn, tmp_path, monkeypatch, recipe_agent.Written({"acme/web": wrote("pnpm i\n")}))
    assert asked["so_far"] is None and asked["repos"] == ["acme/web"], "from the base, with nothing written"
    assert conn.execute("select version, install from sandbox_recipes where version = 2").fetchone() == (2, "pnpm i\n")


def test_a_failed_round_gives_the_agent_the_versions_files_and_the_builds_error(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    v = save(conn, "acme/web", dockerfile="ARG BASE\nFROM ${BASE}\nRUN false\n", round=1)
    recipe_job.request(conn, "o1", "failed", ["acme/web"], round=2, after_version=v, failure="RUN false: exit 1")
    _, asked = agent_run(conn, tmp_path, monkeypatch, recipe_agent.Written({"acme/web": wrote("npm ci\n")}))
    assert asked["so_far"] == {"acme/web": recipe_agent.SoFar("ARG BASE\nFROM ${BASE}\nRUN false\n", "npm ci\n")}
    assert asked["failure"] == "RUN false: exit 1"
    assert conn.execute("select round from sandbox_recipes where version = 2").fetchone() == (2,)


class Builds:
    """`recipe.build`, faked: the versions it was given, each coming to `outcome`."""

    def __init__(self, monkeypatch, outcome):
        self.built = []
        monkeypatch.setattr(recipe, "build", lambda p, r, m: self.built.append((p, r.repo, r.version, m)) or outcome)


def test_the_thread_builds_a_claimed_version_on_its_organizations_provider_and_mirrors(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    save(conn, "acme/web")
    b, synced = Builds(monkeypatch, recipe.Outcome("sha256:web-1")), []
    line = recipe_job.build_one(context(conn, tmp_path, provider="docker!", synced=synced), recipe.claim(conn))
    ((provider, repo, version, mirror),) = b.built
    assert (provider, repo, version, synced) == ("docker!", "acme/web", 1, ["o1"]), "its mirrors brought up to date"
    assert mirror.path == tmp_path / "o1" / "acme" / "web.git"
    assert "acme/web v1: ready" in line
    assert recipe.current(conn, "o1", "acme/web", "docker", "base:1") == recipe.Current(1, "sha256:web-1", "npm ci\n")


def test_a_version_for_a_provider_the_organization_no_longer_runs_fails_unbuilt(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")  # docker
    save(conn, "acme/web", provider="modal")
    b = Builds(monkeypatch, recipe.Outcome("sha256:x"))
    line = recipe_job.build_one(context(conn, tmp_path), recipe.claim(conn))
    assert "now runs docker" in line and b.built == []
    assert conn.execute("select status, error from sandbox_recipes").fetchone() == (
        "failed", "it was written for modal sandboxes, and the organization now runs docker",
    )  # fmt: skip


def test_an_agents_version_that_fails_its_build_goes_back_to_it_once(conn, tmp_path, monkeypatch):  # noqa: F811
    """The build is its test run: a failure comes back as one more run, with the version and what failed."""
    org(conn, "o1")
    assert recipe_job.ROUNDS == 2
    Builds(monkeypatch, recipe.Outcome(None, "docker could not build the image: RUN false"))
    v = save(conn, "acme/web", round=1)
    recipe_job.build_one(context(conn, tmp_path), recipe.claim(conn))
    req = recipe_job.claim(conn)
    assert (req.reason, req.repos, req.round, req.after_version) == ("failed", ["acme/web"], 2, v)
    assert req.failure == "docker could not build the image: RUN false"
    recipe_job.finish(conn, req, error=None)

    save(conn, "acme/web", round=2)
    recipe_job.build_one(context(conn, tmp_path), recipe.claim(conn))
    assert recipe_job.claim(conn) is None, "its rounds are spent: the study goes on without it"

    save(conn, "acme/web", written_by="u-1")
    recipe_job.build_one(context(conn, tmp_path), recipe.claim(conn))
    assert recipe_job.claim(conn) is None, "a person's version that fails is the person's to fix"


def test_a_build_the_daemon_does_not_answer_is_built_again_not_rewritten(conn, tmp_path, monkeypatch):  # noqa: F811
    """The provider's failure, not the recipe's (AL-291): the version is handed back to be built, its attempt not
    spent, and the pass ends there, for the thread to look again after WAIT_S rather than at once."""
    org(conn, "o1")
    save(conn, "acme/web", round=1)

    def busy(provider, r, mirror):
        raise SandboxUnavailable("docker did not answer which engine it is within 600 s: Read timed out.")

    monkeypatch.setattr(recipe, "build", busy)
    lines = recipe_job.work(context(conn, tmp_path))
    assert len(lines) == 1 and recipe_job.WAITING in lines[0], lines
    assert conn.execute("select status, attempts, error from sandbox_recipes").fetchall() == [("queued", 0, None)]
    assert recipe_job.claim(conn) is None, "nothing asked of the agent"

    Builds(monkeypatch, recipe.Outcome("sha256:web-1"))
    assert "acme/web v1: ready" in recipe_job.work(context(conn, tmp_path))[0]


def test_a_failed_build_and_its_next_round_are_written_together(conn, tmp_path, monkeypatch):  # noqa: F811
    """No moment where the version has failed and nothing is being written for its repo: a prep claimed then would
    go on without the image the next round makes (`recipe.BUSY`)."""
    org(conn, "o1")
    Builds(monkeypatch, recipe.Outcome(None, "it failed"))
    save(conn, "acme/web", round=1)
    monkeypatch.setattr(recipe_job, "request", lambda *a, **kw: 1 / 0)
    with pytest.raises(ZeroDivisionError):
        recipe_job.build_one(context(conn, tmp_path), recipe.claim(conn))
    assert conn.execute("select status from sandbox_recipes").fetchone() == ("running",), "the failure not written"


def test_a_pass_writes_then_builds_what_was_written(conn, tmp_path, monkeypatch):  # noqa: F811
    """The agent and the builds run on the recipe thread, one after the other: nothing builds in a prep's slot."""
    org(conn, "o1")
    recipe_job.request(conn, "o1", "study", ["acme/web"])
    fake_agent(monkeypatch, recipe_agent.Written({"acme/web": wrote("npm ci\n")}))
    writes(conn)
    b = Builds(monkeypatch, recipe.Outcome("sha256:web-1"))
    lines = recipe_job.work(context(conn, tmp_path))
    assert len(lines) == 2 and "wrote" in lines[0] and "ready" in lines[1], lines
    assert [(repo, version) for _, repo, version, _ in b.built] == [("acme/web", 1)]
    assert recipe_job.work(context(conn, tmp_path)) == [], "nothing left"
