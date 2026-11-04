"""The worker's GitHub: an organization's installation token and mirrors,
from its App as the control plane stored it (`org_github`), against a real
Postgres (TUNELOOP_TEST_DATABASE_URL) with GitHub's API played."""

import json

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_github import TEST_KEY, Answers
from test_mirror import Upstream
from test_worker import KEY_HEX, sealed
from tuneloop_mining import worker
from tuneloop_mining.github import GitHubError
from tuneloop_mining.sealed import ConfigKey

pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")


def connected(c, org="org_alpha", installation_id=456):
    c.execute(
        "insert into org_github (org_id, app_id, app_slug, client_id, owner_login, owner_type, private_key, "
        "client_secret, installation_id, created_by) values (%s, 123, 'tuneloop-acme', 'Iv23liTest', 'acme', "
        "'Organization', %s, %s, %s, 'u_owner')",
        (org, json.dumps(sealed(TEST_KEY, org)), json.dumps(sealed("client-secret", org)), installation_id),
    )


def github_for(c, tmp_path, http):
    schema = c.execute("show search_path").fetchone()[0]
    url = f"{URL}{'&' if '?' in URL else '?'}options=-csearch_path%3D{schema}"
    settings = worker.Settings(database_url=url, mirror_dir=str(tmp_path / "mirrors"))
    return worker.GitHub(settings, ConfigKey.from_hex(KEY_HEX), http=http)


TOKEN = {"token": "ghs_abc", "expires_at": "2099-01-01T00:00:00Z"}


def test_an_installation_token_is_minted_from_the_organizations_app_and_kept_while_fresh(conn, tmp_path):  # noqa: F811
    connected(conn)
    http = Answers(TOKEN)
    gh = github_for(conn, tmp_path, http)
    assert gh.token("org_alpha") == "ghs_abc"
    assert gh.token("org_alpha") == "ghs_abc"
    assert len(http.asked) == 1, "kept, not minted again"
    assert http.asked[0][1].endswith("/app/installations/456/access_tokens")


def test_syncing_mirrors_the_repos_the_installation_reaches(conn, tmp_path, capsys):  # noqa: F811
    connected(conn)
    up = Upstream(tmp_path, "router")
    tip = up.commit("src/a.rs", 1_790_000_000)
    repos = {
        "total_count": 2,
        "repositories": [
            {"full_name": "acme/router", "default_branch": "main", "clone_url": up.url},
            {"full_name": "acme/gone", "default_branch": "main", "clone_url": f"file://{tmp_path}/nowhere"},
        ],
    }
    gh = github_for(conn, tmp_path, Answers(TOKEN, repos))

    gh.sync("org_alpha")
    gh.sync("org_alpha")  # not due again yet: nothing more asked of GitHub
    mirrors = worker.Mirrors(tmp_path / "mirrors", "org_alpha")
    assert [m.name for m in mirrors.all()] == ["acme/router"]
    assert mirrors.named("acme/router").full_sha("main") == tip
    assert "acme/gone: not mirrored" in capsys.readouterr().out


def test_an_organization_without_an_installed_app_is_refused(conn, tmp_path):  # noqa: F811
    gh = github_for(conn, tmp_path, Answers())
    with pytest.raises(GitHubError, match="has not connected GitHub"):
        gh.token("org_alpha")
    connected(conn, installation_id=None)
    with pytest.raises(GitHubError, match="registered but not installed"):
        gh.sync("org_alpha")


def test_mirror_by_hand_syncs_now_and_says_what_each_repo_holds(conn, tmp_path):  # noqa: F811
    from tuneloop_mining.__main__ import mirror

    connected(conn)
    up = Upstream(tmp_path, "router")
    tip = up.commit("src/a.rs", 1_790_000_000)
    repos = {
        "total_count": 1,
        "repositories": [{"full_name": "acme/router", "default_branch": "main", "clone_url": up.url}],
    }
    gh = github_for(conn, tmp_path, None)
    lines = mirror(gh.settings, gh.key, "org_alpha", tip[:7], http=Answers(TOKEN, repos))
    assert lines[0] == "org_alpha: the GitHub App reaches 1 repo(s)"
    assert lines[1].startswith(f"  acme/router  main at {tip}")
    assert lines[2] == f"{tip[:7]} is {tip}, in acme/router"
