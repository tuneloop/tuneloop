"""When the recipe agent runs, and what comes of a run (`recipe_job.py`, AL-283), against a real Postgres:
TUNELOOP_TEST_DATABASE_URL, a throwaway schema per test with the gateway's migrations applied."""

import json
from types import SimpleNamespace

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_study_db import org
from tuneloop_mining import recipe, recipe_agent, recipe_job
from tuneloop_mining.mirror import Mirrors

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def bundle(c, repo, seconds_ago, taken=True):
    """An imported repo's bundle, received `seconds_ago`, taken into its mirror or not yet."""
    c.execute(
        "insert into repo_bundles (org_id, id, user_id, key_id, machine_id, repo, refs, received_at, taken_at) "
        "values ('o1', %s, 'u', 'k', 'm', %s, '{}', now() - make_interval(secs => %s), case when %s then now() end)",
        (f"b-{repo}-{seconds_ago}", repo, seconds_ago, taken),
    )


def mirrored(tmp_path, *repos):
    for r in repos:
        Mirrors(tmp_path, "o1").at(r).path.mkdir(parents=True)
    return Mirrors(tmp_path, "o1")


def test_an_imports_repos_are_written_for_together_once_its_batch_has_settled(conn, tmp_path):  # noqa: F811
    """The user's call (2026-11-18): an import sends its repos over a minute or so, and the first may be any repo,
    so the agent waits until no new one has come for QUIET_S, then writes for all of them in one run."""
    org(conn, "o1")
    m = mirrored(tmp_path, "acme/web", "acme/api")
    bundle(conn, "acme/web", 100)
    bundle(conn, "acme/api", 30)
    bundle(conn, "acme/lost", 10, taken=False)  # not in its mirror yet
    assert recipe_job.due(conn, "o1", m) == [], "the batch is still arriving"
    conn.execute("update repo_bundles set received_at = received_at - interval '5 minutes'")
    assert recipe_job.due(conn, "o1", m) == ["acme/api", "acme/web"]


def test_a_repo_a_captured_session_started_in_is_wanted_once_its_mirror_has_it(conn, tmp_path):  # noqa: F811
    org(conn, "o1")
    m = mirrored(tmp_path, "acme/app")
    for sid, repo in (("s1", "acme/app"), ("s2", "acme/app"), ("s3", "someone/else")):
        conn.execute(
            "insert into sessions (org_id, session_id, source, repo, first_request_at, last_request_at) "
            "values ('o1', %s, 'claude-code', %s, now() - interval '1 day', now() - interval '1 day')",
            (sid, repo),
        )
    assert recipe_job.due(conn, "o1", m) == ["acme/app"], "a repo with no mirror can't be read"


def test_a_steady_trickle_still_gets_a_run_after_an_hour(conn, tmp_path):  # noqa: F811
    org(conn, "o1")
    m = mirrored(tmp_path, "acme/a", "acme/b")
    bundle(conn, "acme/a", recipe_job.CAP_S + 60)
    bundle(conn, "acme/b", 5)
    assert recipe_job.due(conn, "o1", m) == ["acme/a", "acme/b"]


def test_a_repo_asked_for_once_is_not_asked_for_again(conn, tmp_path):  # noqa: F811
    org(conn, "o1")
    m = mirrored(tmp_path, "acme/web", "acme/api")
    bundle(conn, "acme/web", 600)
    assert recipe_job.start_due(conn, "o1", m) == ["acme/web"]
    assert recipe_job.due(conn, "o1", m) == []
    bundle(conn, "acme/api", 600)
    assert recipe_job.due(conn, "o1", m) == ["acme/api"], "only the new one"
    recipe.save(
        conn, "o1", dockerfile="ARG BASE\nFROM ${BASE}\n", installs={"acme/api": "make\n"}, read_at={},
        written_by="u-1", provider="docker", base_image="base:1",
    )  # fmt: skip
    assert recipe_job.due(conn, "o1", m) == [], "a person wrote its script"


def test_one_request_runs_at_a_time_for_an_organization(conn):  # noqa: F811
    org(conn, "o1")
    recipe_job.request(conn, "o1", "repos", ["acme/web"])
    recipe_job.request(conn, "o1", "repos", ["acme/api"])
    first = recipe_job.claim(conn)
    assert (first.org_id, first.reason, first.repos, first.round) == ("o1", "repos", ["acme/web"], 1)
    assert recipe_job.claim(conn) is None, "the organization's other waits"
    recipe_job.finish(conn, first, version=1, error=None)
    assert recipe_job.claim(conn).repos == ["acme/api"]


class Setup(SimpleNamespace):
    pass


def agent_run(conn, tmp_path, monkeypatch, written, req=None):  # noqa: F811
    """A claimed request run with the agent faked by `written`; (its line, what the agent was asked)."""
    asked = {}

    def write(provider, base_image, harness_ref, repos, **kw):
        asked.update(base_image=base_image, harness_ref=harness_ref, repos=[r.name for r in repos], **kw)
        return written

    monkeypatch.setattr(recipe_agent, "write", write)
    monkeypatch.setattr(recipe_job.harness_image, "ensure", lambda conn, provider, org_id: ("ok", "sha256:harness"))
    conn.execute(
        "update org_sandbox set mining_model = 'bedrock/opus', base_image = 'base:1', mining_key = %s",
        (json.dumps({"sealed": True}),),
    )
    github = SimpleNamespace(sync=lambda o: None, token=lambda o: None)
    ctx = recipe_job.Context(
        conn=conn, mirror_dir=str(tmp_path), github=github, gateway_url="http://gw",
        provider_of=lambda setup: SimpleNamespace(name="docker"), mining_key_of=lambda setup: "tl_sk_mining",
        listing_of=lambda url, key: {"bedrock/opus": {"id": "bedrock/opus"}}, base_image="default:1",
    )  # fmt: skip
    return recipe_job.run_one(ctx, req or recipe_job.claim(conn)), asked


def test_a_request_runs_the_agent_and_saves_what_it_wrote_as_a_version(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    recipe_job.request(conn, "o1", "repos", ["acme/web"])
    written = recipe_agent.Written("ARG BASE\nFROM ${BASE}\n", {"acme/web": "npm ci\n"}, {"acme/web": "a" * 40}, {})
    line, asked = agent_run(conn, tmp_path, monkeypatch, written)
    assert "v1" in line, line
    assert (asked["base_image"], asked["harness_ref"], asked["repos"]) == ("base:1", "sha256:harness", ["acme/web"])
    assert (asked["model_id"], asked["key"], asked["gateway_url"]) == ("bedrock/opus", "tl_sk_mining", "http://gw")
    assert asked["current_image"] is None and asked["so_far"] is None and asked["failure"] is None
    row = conn.execute(
        "select written_by, round, installs, provider, base_image, status from sandbox_recipes"
    ).fetchone()
    assert row == ("agent", 1, {"acme/web": "npm ci\n"}, "docker", "base:1", "queued"), "for the worker to build"
    assert conn.execute("select status, version from recipe_requests").fetchone() == ("done", 1)


def test_a_request_adds_to_the_current_recipe_on_its_image(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    v = recipe.save(
        conn, "o1", dockerfile="ARG BASE\nFROM ${BASE}\nRUN true\n", installs={"acme/web": "npm ci\n"},
        read_at={"acme/web": "a" * 40}, written_by="agent", provider="docker", base_image="base:1",
    )  # fmt: skip
    conn.execute("update sandbox_recipes set status = 'ready', image_ref = 'sha256:v1' where version = %s", (v,))
    recipe_job.request(conn, "o1", "repos", ["acme/api"])
    written = recipe_agent.Written("ARG BASE\nFROM ${BASE}\nRUN true\n", {"acme/api": "go mod download\n"}, {}, {})
    _, asked = agent_run(conn, tmp_path, monkeypatch, written)
    assert asked["current_image"] == "sha256:v1"
    assert asked["so_far"] == recipe_agent.SoFar(
        "ARG BASE\nFROM ${BASE}\nRUN true\n", {"acme/web": "npm ci\n"}, {"acme/web": "a" * 40}
    )
    installs = conn.execute("select installs from sandbox_recipes where version = 2").fetchone()[0]
    assert installs == {"acme/web": "npm ci\n", "acme/api": "go mod download\n"}, "the repos it was asked for, added"


def test_a_request_whose_agent_wrote_nothing_fails_with_why(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    recipe_job.request(conn, "o1", "repos", ["acme/web"])
    line, _ = agent_run(conn, tmp_path, monkeypatch, recipe_agent.Written(None, {}, {}, {}, "the agent gave no answer"))
    assert "failed" in line
    assert conn.execute("select status, error from recipe_requests").fetchone() == (
        "failed",
        "the agent gave no answer",
    )
    assert conn.execute("select count(*) from sandbox_recipes").fetchone()[0] == 0


def test_an_agents_version_that_fails_its_build_goes_back_to_it_until_its_rounds_run_out(conn, tmp_path, monkeypatch):  # noqa: F811
    """The host's checks are its test runs: a failure comes back as a new run, with the recipe and what failed."""
    org(conn, "o1")
    for n in range(1, recipe_job.ROUNDS + 1):
        v = recipe.save(
            conn, "o1", dockerfile="ARG BASE\nFROM ${BASE}\nRUN false\n", installs={"acme/web": "npm ci\n"},
            read_at={"acme/web": "a" * 40}, written_by="agent", provider="docker", base_image="base:1", round=n,
        )  # fmt: skip
        r = recipe.claim(conn)
        recipe.finish(
            conn, r, recipe.Outcome("sha256:x", {"acme/web": {"ok": False, "log": "npm ERR! 404"}}, "it failed")
        )
        asked_again = recipe_job.after_build(conn, r)
        if n < recipe_job.ROUNDS:
            assert asked_again
            req = recipe_job.claim(conn)
            assert (req.reason, req.round, req.after_version) == ("failed", n + 1, v)
            assert "it failed" in req.failure and "npm ERR! 404" in req.failure
            recipe_job.finish(conn, req, version=None, error="faked")
        else:
            assert not asked_again, "then it waits for a person"
    person = recipe.save(
        conn, "o1", dockerfile="ARG BASE\nFROM ${BASE}\nRUN false\n", installs={}, read_at={}, written_by="u-1",
        provider="docker", base_image="base:1",
    )  # fmt: skip
    r = recipe.claim(conn)
    assert r.version == person
    recipe.finish(conn, r, recipe.Outcome(None, {}, "it failed"))
    assert not recipe_job.after_build(conn, r), "a person's version that fails is the person's to fix"


def test_a_person_asking_again_has_the_agent_write_it_from_the_start(conn, tmp_path, monkeypatch):  # noqa: F811
    org(conn, "o1")
    v = recipe.save(
        conn, "o1", dockerfile="ARG BASE\nFROM ${BASE}\nRUN true\n", installs={"acme/web": "npm ci\n"},
        read_at={"acme/web": "a" * 40}, written_by="agent", provider="docker", base_image="base:1",
    )  # fmt: skip
    conn.execute("update sandbox_recipes set status = 'ready', image_ref = 'sha256:v1' where version = %s", (v,))
    recipe_job.request(conn, "o1", "asked", ["acme/web"])
    written = recipe_agent.Written("ARG BASE\nFROM ${BASE}\n", {"acme/web": "pnpm i\n"}, {"acme/web": "b" * 40}, {})
    _, asked = agent_run(conn, tmp_path, monkeypatch, written)
    assert asked["current_image"] is None and asked["so_far"] is None, "from the base, with nothing written"
    assert asked["repos"] == ["acme/web"]
    installs = conn.execute("select installs from sandbox_recipes where version = 2").fetchone()[0]
    assert installs == {"acme/web": "pnpm i\n"}
