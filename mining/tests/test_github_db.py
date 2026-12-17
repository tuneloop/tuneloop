"""The worker's GitHub: an organization's installation token and mirrors,
from its App as the control plane stored it (`org_github`), against a real
Postgres (TUNELOOP_TEST_DATABASE_URL) with GitHub's API played."""

import json

import pytest

from test_db import URL, conn  # noqa: F401  (the schema fixture)
from test_github import TEST_KEY, Answers, pull
from test_mirror import Upstream, git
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
    git(up.dir, "update-ref", "refs/pull/3/head", tip)  # its branch, `old`, deleted before any sync saw it
    repos = {
        "total_count": 2,
        "repositories": [
            {"full_name": "acme/router", "default_branch": "main", "clone_url": up.url},
            {"full_name": "acme/gone", "default_branch": "main", "clone_url": f"file://{tmp_path}/nowhere"},
        ],
    }
    pulls = [pull(3, "2026-11-02T22:09:15Z", branch="old", closed="2026-11-02T22:09:15Z")]
    http = Answers(TOKEN, repos, pulls)
    gh = github_for(conn, tmp_path, http)

    gh.sync("org_alpha")
    gh.sync("org_alpha")  # not due again yet: nothing more asked of GitHub
    mirrors = worker.Mirrors(tmp_path / "mirrors", "org_alpha")
    assert [m.name for m in mirrors.all()] == ["acme/router"]
    assert mirrors.named("acme/router").full_sha("main") == tip
    assert "acme/gone: not mirrored" in capsys.readouterr().out
    method, url, headers = http.asked[2]
    assert url.startswith("https://api.github.com/repos/acme/router/pulls?state=all")
    assert headers["authorization"] == "Bearer ghs_abc", "as the installation"
    assert mirrors.named("acme/router").branches()["old"] == "refs/pull/3/head"


class Stop(Exception):
    pass


def test_mirrors_sync_in_the_background_so_a_branch_deleted_before_any_snapshot_is_kept(conn, tmp_path, capsys):  # noqa: F811
    """Synced only while a snapshot was made, the mirror rarely saw a short-lived branch before GitHub deleted it
    after its merge, and the record of it (`mirror.SEEN`) never formed. Every organization whose App is installed is
    synced every `mirror_every_s`, snapshots or not; one whose sync fails is said and the rest still synced."""
    connected(conn, org="org_acme", installation_id=999)  # its key revoked: GitHub refuses it a token
    connected(conn)  # org_alpha
    connected(conn, org="org_beta", installation_id=None)  # registered, not installed: nothing to reach
    up = Upstream(tmp_path, "router")
    up.commit("src/a.rs", 1_790_000_000)
    git(up.dir, "checkout", "-q", "-b", "feature")
    tip = up.commit("src/b.rs", 1_790_001_000)
    git(up.dir, "checkout", "-q", "main")
    listing = {
        "total_count": 1,
        "repositories": [{"full_name": "acme/router", "default_branch": "main", "clone_url": up.url}],
    }

    def http(method, url, headers):
        if url.endswith("/app/installations/999/access_tokens"):
            raise GitHubError("401: Bad credentials")
        if "/pulls?" in url:
            return []
        return TOKEN if url.endswith("/access_tokens") else listing

    gh = github_for(conn, tmp_path, http)
    gh.settings.mirror_every_s = 0
    slept = []

    def sleep(seconds):
        slept.append(seconds)
        if len(slept) == 1:
            git(up.dir, "branch", "-q", "-D", "feature")  # merged and deleted before the next round
        else:
            raise Stop

    with pytest.raises(Stop):
        gh.keep_synced(sleep=sleep)
    mirror = worker.Mirrors(tmp_path / "mirrors", "org_alpha").named("acme/router")
    assert mirror.full_sha("refs/heads/feature") is None, "pruned: GitHub has it no more"
    assert mirror.full_sha("refs/tuneloop/seen/feature") == tip
    out = capsys.readouterr().out
    assert "org_acme: mirrors not synced: GitHubError: 401: Bad credentials" in out
    assert "org_beta" not in out, "an App not installed yet isn't tried"


def test_an_organization_without_an_installed_app_has_no_token_and_asks_nothing_of_github(conn, tmp_path):  # noqa: F811
    """Its repos may come from imports instead (docs/internal/local-session-import.md, piece 6), so none is no error."""
    gh = github_for(conn, tmp_path, Answers())  # asked anything, it fails
    assert gh.token("org_alpha") is None
    gh.sync("org_alpha")
    connected(conn, installation_id=None)  # registered, not installed: nothing to reach yet
    gh.settings.mirror_every_s = 0
    gh.sync("org_alpha")
    assert gh.token("org_alpha") is None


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
    lines = mirror(gh.settings, gh.key, "org_alpha", tip[:7], http=Answers(TOKEN, repos, []))
    assert lines[0] == "org_alpha: the GitHub App reaches 1 repo(s)"
    assert lines[1].startswith(f"  acme/router  main at {tip}")
    assert lines[1].endswith("0 deleted branch(es) recovered from pull requests")
    assert lines[2] == f"{tip[:7]} is {tip}, in acme/router"
