"""An organization's GitHub App, as mining calls it: an installation token,
and the repos the installation reaches (docs/internal/session-analytics.md, E4).

The App's private key is the only GitHub credential kept (`org_github`,
sealed by the control plane). Everything else is minted from it when needed:
a JWT the key signs, good for ten minutes, buys an installation token good
for an hour. Neither is stored. The control plane signs the same JWT
(`appJwt` in `control-plane/packages/store/src/github.ts`), and a fixture both
test against keeps the two writing the same token.
"""

from __future__ import annotations

import base64
import json
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime

import requests
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from .sealed import ConfigKey

API = "https://api.github.com"  # a setting, for GitHub Enterprise Server later
VERSION = "2026-03-10"  # the API version requests are written against
PER_PAGE = 100  # repos or pull requests per page: GitHub's maximum
MAX_PULL_PAGES = 10  # a listing of one repo's pull requests reads at most this many pages: 1,000
JWT_LIFETIME_S = 9 * 60  # GitHub refuses a JWT that expires more than ten minutes after it is issued
CLOCK_DRIFT_S = 60  # `iat` this far in the past, against clocks disagreeing, as GitHub's guide asks


class GitHubError(Exception):
    """The App can't be called as, or GitHub said no."""


@dataclass(frozen=True)
class Repo:
    full_name: str  # `owner/name`, as GitHub spells it
    default_branch: str
    clone_url: str
    archived: bool = False
    id: int | None = None  # GitHub's immutable numeric repository id; None when unlisted


@dataclass(frozen=True)
class Pull:
    """A pull request, as far as recovering its branch needs (`mirror.Mirror.remember_pulls`)."""

    number: int
    branch: str  # its head's branch name
    same_repo: bool  # its head is in the repo itself, not a fork (or one GitHub no longer names)
    updated_at: float  # seconds since the epoch
    closed_at: float | None  # None while it is open


def _when(stamp: str) -> float:
    return datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()


@dataclass(frozen=True)
class Token:
    token: str
    expires_at: float  # seconds since the epoch

    def fresh(self, margin_s: float) -> bool:
        """Whether it has this long left. A clone or fetch can take a while,
        so a token about to lapse is replaced rather than used."""
        return self.expires_at - time.time() > margin_s


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def app_jwt(client_id: str, pem: str, now: int) -> str:
    """The JWT the App authenticates as: RS256, issued by its client ID (which
    GitHub recommends over the numeric id), a minute in the past to allow for
    clock drift, and expiring inside GitHub's ten minutes. `pem` is the key
    GitHub handed over at registration (PKCS#1), or the same in PKCS#8."""
    try:
        key = serialization.load_pem_private_key(pem.encode(), password=None)
    except (ValueError, TypeError) as e:
        raise GitHubError(f"the App's private key is not a PEM RSA key ({e})") from None
    if not isinstance(key, rsa.RSAPrivateKey):
        raise GitHubError("the App's private key is not a PEM RSA key")
    iat = now - CLOCK_DRIFT_S
    # Written by hand so the claims keep the order the control plane writes
    # them in: the same key and time then sign the same token on both sides.
    claims = f'{{"iat":{iat},"exp":{iat + JWT_LIFETIME_S},"iss":{json.dumps(client_id)}}}'
    signed = f"{_b64(b'{"alg":"RS256","typ":"JWT"}')}.{_b64(claims.encode())}"
    signature = key.sign(signed.encode(), padding.PKCS1v15(), hashes.SHA256())
    return f"{signed}.{_b64(signature)}"


# How a request is sent: (method, url, headers) -> the JSON GitHub answered.
Http = Callable[[str, str, dict], dict | list]


def send(method: str, url: str, headers: dict) -> dict | list:
    r = requests.request(method, url, headers=headers, timeout=60)
    if not r.ok:
        raise GitHubError(f"{r.status_code}: {r.text.strip()[:300]}")
    return r.json()


def _headers(bearer: str) -> dict:
    return {
        "authorization": f"Bearer {bearer}",
        "accept": "application/vnd.github+json",
        "x-github-api-version": VERSION,
        "user-agent": "tuneloop-mining",
    }


class App:
    """An organization's App, ready to make calls as."""

    def __init__(self, client_id: str, installation_id: int, pem: str, api: str = API, http: Http = send):
        self.client_id, self.installation_id, self.pem, self.api, self.http = client_id, installation_id, pem, api, http

    def token(self) -> Token:
        """An installation token, good for an hour: all the installation's
        repos, with all the App's (read-only) permissions."""
        jwt = app_jwt(self.client_id, self.pem, int(time.time()))
        answer = self.http("POST", f"{self.api}/app/installations/{self.installation_id}/access_tokens", _headers(jwt))
        if not isinstance(answer.get("token"), str) or not isinstance(answer.get("expires_at"), str):
            raise GitHubError(f"GitHub answered with no token: {json.dumps(answer)[:300]}")
        return Token(answer["token"], _when(answer["expires_at"]))

    def repos(self, token: Token) -> list[Repo]:
        """Every repo the installation reaches, archived ones included."""
        repos, page = [], 1
        while True:
            answer = self.http(
                "GET", f"{self.api}/installation/repositories?per_page={PER_PAGE}&page={page}", _headers(token.token)
            )
            listed = answer.get("repositories")
            if not isinstance(listed, list):
                raise GitHubError(f"GitHub answered with no repositories: {json.dumps(answer)[:300]}")
            for r in listed:
                try:
                    rid = r.get("id")
                    repo_id = rid if isinstance(rid, int) and not isinstance(rid, bool) else None
                    repos.append(
                        Repo(r["full_name"], r["default_branch"], r["clone_url"], bool(r.get("archived")), id=repo_id)
                    )
                except KeyError as e:
                    raise GitHubError(f"a repository with no `{e.args[0]}`") from None
            if page * PER_PAGE >= int(answer.get("total_count") or 0):
                return repos
            page += 1

    def pulls(self, token: Token, full_name: str, since: float) -> list[Pull]:
        """The repo's pull requests in every state updated at or after `since`, newest update first: a page at a
        time until one updated before it, a page short of full, or MAX_PULL_PAGES pages."""
        out = []
        for page in range(1, MAX_PULL_PAGES + 1):
            answer = self.http(
                "GET",
                f"{self.api}/repos/{full_name}/pulls?state=all&sort=updated&direction=desc&per_page={PER_PAGE}"
                f"&page={page}",
                _headers(token.token),
            )
            if not isinstance(answer, list):
                raise GitHubError(f"GitHub answered with no pull requests: {json.dumps(answer)[:300]}")
            for p in answer:
                try:
                    pull = Pull(
                        p["number"],
                        p["head"]["ref"],
                        bool(p["head"].get("repo")) and p["head"]["repo"].get("id") == p["base"]["repo"].get("id"),
                        _when(p["updated_at"]),
                        _when(p["closed_at"]) if p.get("closed_at") else None,
                    )
                except (KeyError, TypeError) as e:
                    raise GitHubError(f"a pull request with no `{e.args[0]}`") from None
                if pull.updated_at < since:
                    return out
                out.append(pull)
            if len(answer) < PER_PAGE:
                return out
        return out


def installed(conn) -> list[str]:
    """The organizations whose App is installed: each one's repos can be mirrored."""
    rows = conn.execute("select org_id from org_github where installation_id is not null order by org_id").fetchall()
    return [org for (org,) in rows]


def installed_for(conn, org_id: str) -> bool:
    """Whether the organization's App is installed. One that has none, or one not installed yet, reaches nothing on
    GitHub, and its mirrors are its imports alone (docs/internal/local-session-import.md, piece 6)."""
    row = conn.execute("select 1 from org_github where org_id = %s and installation_id is not null", (org_id,))
    return row.fetchone() is not None


def app_for(conn, key: ConfigKey | None, org_id: str, http: Http = send) -> App:
    """The organization's App (`org_github`), its key opened. Refused while
    it has none, or one not installed: there is nothing it can reach yet."""
    row = conn.execute(
        "select app_slug, client_id, installation_id, private_key from org_github where org_id = %s", (org_id,)
    ).fetchone()
    if row is None:
        raise GitHubError(f"{org_id} has not connected GitHub (Settings → GitHub)")
    slug, client_id, installation_id, sealed = row
    if installation_id is None:
        raise GitHubError(f"the GitHub App `{slug}` is registered but not installed")
    if key is None:
        raise GitHubError("TUNELOOP_CONFIG_KEY is not set, so the GitHub App's key cannot be opened")
    return App(client_id, installation_id, key.open(sealed, org_id), http=http)
