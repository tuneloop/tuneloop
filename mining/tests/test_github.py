"""An organization's GitHub App, as mining calls it: the JWT its key signs,
an installation token, and the repos the installation reaches."""

import base64
import json
import time
from datetime import UTC, datetime
from pathlib import Path

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding

from tuneloop_mining import github

FIXTURES = Path(__file__).parent / "fixtures"
# A key made for these tests alone (`openssl genrsa -traditional 2048`), in the
# PKCS#1 form GitHub hands over, and the same key in PKCS#8.
TEST_KEY = (FIXTURES / "github-app-test-key.pem").read_text()
TEST_KEY_PKCS8 = (FIXTURES / "github-app-test-key.pkcs8.pem").read_text()


def b64(part):
    return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))


def test_the_apps_jwt_is_rs256_from_its_client_id_and_inside_githubs_ten_minutes():
    now = 1_793_000_000
    jwt = github.app_jwt("Iv23liTest", TEST_KEY, now)
    header, claims, signature = jwt.split(".")
    assert json.loads(b64(header)) == {"alg": "RS256", "typ": "JWT"}
    claims_ = json.loads(b64(claims))
    assert claims_["iss"] == "Iv23liTest"
    assert claims_["iat"] == now - 60, "a minute early, for clock drift"
    assert claims_["exp"] > now and claims_["exp"] - claims_["iat"] <= 600, "GitHub refuses more than ten minutes"
    public = serialization.load_pem_private_key(TEST_KEY.encode(), None).public_key()
    public.verify(b64(signature), f"{header}.{claims}".encode(), padding.PKCS1v15(), hashes.SHA256())


def test_the_control_plane_signs_the_same_jwt():
    """The control plane signs the App's JWT too (`appJwt` in
    `control-plane/packages/store/src/github.ts`). RS256 is deterministic, so
    for the same key, client id and time the two must write the same token,
    byte for byte. Regenerate the fixture with `npx tsx -e
    "…appJwt('Iv23liTest', pem, 1793000000)"` from `control-plane/` if either
    side's claims change on purpose."""
    assert (
        github.app_jwt("Iv23liTest", TEST_KEY, 1_793_000_000)
        == (FIXTURES / "github-app-test-jwt.txt").read_text().strip()
    )


def test_a_pkcs8_key_signs_the_same_and_anything_else_is_refused():
    assert github.app_jwt("Iv23liTest", TEST_KEY_PKCS8, 1_793_000_000) == github.app_jwt(
        "Iv23liTest", TEST_KEY, 1_793_000_000
    )
    with pytest.raises(github.GitHubError, match="not a PEM RSA key"):
        github.app_jwt("Iv23liTest", "not a key", 1_793_000_000)
    with pytest.raises(github.GitHubError):
        github.app_jwt("Iv23liTest", TEST_KEY.replace("MII", "AAA"), 1_793_000_000)


class Answers:
    """GitHub, played: each request recorded, each answer taken in turn."""

    def __init__(self, *answers):
        self.answers, self.asked = list(answers), []

    def __call__(self, method, url, headers):
        self.asked.append((method, url, headers))
        return self.answers.pop(0)


def app(http):
    return github.App("Iv23liTest", 456, TEST_KEY, http=http)


def test_a_token_is_asked_for_the_installation_as_the_app_and_read_with_its_expiry():
    http = Answers({"token": "ghs_abc", "expires_at": "2026-10-28T20:00:00Z", "permissions": {"contents": "read"}})
    token = app(http).token()
    assert (token.token, token.expires_at) == ("ghs_abc", 1_793_217_600)
    method, url, headers = http.asked[0]
    assert (method, url) == ("POST", "https://api.github.com/app/installations/456/access_tokens")
    assert headers["authorization"].startswith("Bearer ey"), "the App's JWT"
    assert headers["user-agent"], "GitHub refuses a request with no user agent"
    with pytest.raises(github.GitHubError, match="no token"):
        app(Answers({"message": "Bad credentials"})).token()


def test_repos_are_read_a_page_at_a_time_until_the_last():
    repo = lambda n: {
        "id": 1000 + n,
        "full_name": f"acme/r{n}",
        "default_branch": "main",
        "clone_url": f"https://github.com/acme/r{n}.git",
        "archived": n == 0,
    }
    http = Answers(
        {"total_count": 101, "repositories": [repo(n) for n in range(100)]},
        {"total_count": 101, "repositories": [repo(100)]},
    )
    repos = app(http).repos(github.Token("ghs_abc", time.time() + 3600))
    assert len(repos) == 101
    assert repos[0] == github.Repo("acme/r0", "main", "https://github.com/acme/r0.git", archived=True, id=1000)
    assert [u for _, u, _ in http.asked] == [
        "https://api.github.com/installation/repositories?per_page=100&page=1",
        "https://api.github.com/installation/repositories?per_page=100&page=2",
    ]
    assert http.asked[0][2]["authorization"] == "Bearer ghs_abc", "as the installation"
    with pytest.raises(github.GitHubError, match="no repositories"):
        app(Answers({"message": "Not Found"})).repos(github.Token("t", time.time() + 3600))


def pull(n, updated, *, branch=None, closed=None, fork=False):
    """A pull request as GitHub lists one: its head in the repo itself or in a fork."""
    head_repo = {"id": 99 if fork else 7, "full_name": "someone/app" if fork else "acme/app"}
    return {
        "number": n,
        "updated_at": updated,
        "closed_at": closed,
        "head": {"ref": branch or f"b{n}", "repo": head_repo},
        "base": {"ref": "main", "repo": {"id": 7, "full_name": "acme/app"}},
    }


def test_pull_requests_are_read_newest_update_first_until_one_older_than_asked():
    since = datetime(2026, 11, 1, tzinfo=UTC).timestamp()
    page1 = [pull(200 - n, f"2026-11-0{9 - n // 25}T12:00:00Z") for n in range(100)]
    page1[0] = pull(200, "2026-11-09T12:00:00Z", branch="classifier-not-enough-data", closed="2026-11-09T13:00:00Z")
    page1[1] = pull(199, "2026-11-09T11:00:00Z", fork=True)
    page1[2]["head"]["repo"] = None  # a fork deleted since: GitHub names no repo
    page2 = [pull(100, "2026-11-01T00:00:00Z"), pull(99, "2026-10-31T23:59:59Z"), pull(98, "2026-10-30T00:00:00Z")]
    http = Answers(page1, page2)
    pulls = app(http).pulls(github.Token("ghs_abc", time.time() + 3600), "acme/app", since)
    assert [u for _, u, _ in http.asked] == [
        f"https://api.github.com/repos/acme/app/pulls?state=all&sort=updated&direction=desc&per_page=100&page={n}"
        for n in (1, 2)
    ]
    assert http.asked[0][2]["authorization"] == "Bearer ghs_abc", "as the installation"
    assert [p.number for p in pulls][-2:] == [101, 100], "up to the last updated at or after `since`"
    assert len(pulls) == 101
    assert pulls[0] == github.Pull(
        200,
        "classifier-not-enough-data",
        True,
        datetime(2026, 11, 9, 12, tzinfo=UTC).timestamp(),
        datetime(2026, 11, 9, 13, tzinfo=UTC).timestamp(),
    )
    assert (pulls[1].same_repo, pulls[2].same_repo) == (False, False), "a fork's head, or one GitHub no longer names"
    assert pulls[3].closed_at is None, "still open"


def test_a_listing_of_pull_requests_stops_at_its_page_cap_or_its_last_page():
    full = [pull(n, "2026-11-09T12:00:00Z") for n in range(100)]
    http = Answers(*[full] * (github.MAX_PULL_PAGES + 1))
    pulls = app(http).pulls(github.Token("t", time.time() + 3600), "acme/app", 0)
    assert len(http.asked) == github.MAX_PULL_PAGES and len(pulls) == 100 * github.MAX_PULL_PAGES
    http = Answers(full[:3])
    assert len(app(http).pulls(github.Token("t", time.time() + 3600), "acme/app", 0)) == 3
    assert len(http.asked) == 1, "a page short of full is the last"
    with pytest.raises(github.GitHubError, match="no pull requests"):
        app(Answers({"message": "Not Found"})).pulls(github.Token("t", time.time() + 3600), "acme/app", 0)


def test_a_token_about_to_lapse_is_not_fresh():
    assert github.Token("t", time.time() + 3600).fresh(600)
    assert not github.Token("t", time.time() + 300).fresh(600)
