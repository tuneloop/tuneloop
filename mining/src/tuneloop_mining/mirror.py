"""The organization's repo mirrors (docs/session-analytics.md, E4).

A bare partial clone per repo the GitHub App reaches, at
`<root>/<org>/<owner>/<name>.git` (`git clone --mirror --filter=blob:none`):
every ref, GitHub's `refs/pull/*` included, and every commit and tree, but a
file's contents only when something reads them. Resolving a session's start
reads commits and trees alone; a snapshot fetches the contents its checkout
needs (`image.fill_mirror`).

Through the `git` command rather than a library: it is what developers'
machines ran to make the history being read. The installation token
(`github.py`) reaches git as configuration in the environment, per command,
so it is never written into a remote URL, a config file or a process's
arguments. A partial clone fetches the contents it lacks on later commands
too, which is why every command carries it.
"""

from __future__ import annotations

import base64
import os
import re
import subprocess
from pathlib import Path


def repo_of_remote(remote: str | None) -> str | None:
    """`owner/name` from a GitHub remote in any of its forms."""
    if not remote:
        return None
    m = re.match(
        r"^(?:git@github\.com:|ssh://git@github\.com/|https?://(?:[^@/]+@)?github\.com/)([\w.-]+)/([\w.-]+?)(?:\.git)?/?$",
        remote.strip(),
    )
    return f"{m.group(1)}/{m.group(2)}" if m else None


class Mirror:
    """One repo's mirror, or any git directory: what the planner and the
    session snapshot read history from."""

    def __init__(self, path: Path | str, name: str | None = None, token: str | None = None):
        self.path = Path(path)
        self.name = name
        self.token = token

    @property
    def dirs(self) -> list[Path]:
        return [self.path]

    def env(self) -> dict[str, str]:
        env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
        if self.token:
            basic = base64.b64encode(f"x-access-token:{self.token}".encode()).decode()
            env.update(
                GIT_CONFIG_COUNT="1",
                GIT_CONFIG_KEY_0="http.extraHeader",
                GIT_CONFIG_VALUE_0=f"Authorization: Basic {basic}",
            )
        return env

    def run(self, *args: str, input: str | bytes | None = None, text: bool = True) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["git", "-C", str(self.path), *args], input=input, capture_output=True, text=text, env=self.env()
        )

    def git(self, *args: str, cwd: Path | str | None = None) -> str:
        """Its standard output; empty when git says no."""
        r = subprocess.run(["git", "-C", str(cwd or self.path), *args], capture_output=True, text=True, env=self.env())
        return r.stdout if r.returncode == 0 else ""

    def full_sha(self, rev: str | None) -> str | None:
        if not rev:
            return None
        out = self.git("rev-parse", "--verify", "-q", f"{rev}^{{commit}}").strip()
        return out or None

    def default_branch(self) -> str | None:
        """The branch the repo's `HEAD` names."""
        return self.git("symbolic-ref", "--short", "HEAD").strip() or None

    def must(self, *args: str, what: str, cwd: Path | str | None = None) -> str:
        """Its standard output; an error naming what it was for, with git's
        own words, when git says no."""
        r = subprocess.run(["git", "-C", str(cwd or self.path), *args], capture_output=True, text=True, env=self.env())
        if r.returncode:
            raise MirrorError(f"git could not {what}: {r.stderr.strip()[-300:]}")
        return r.stdout


class MirrorError(Exception):
    """A git command a mirror needed failed."""


class Mirrors:
    """An organization's mirrors, laid out by `open`."""

    def __init__(self, root, org: str, token: str | None = None):
        self.root, self.org, self.token = Path(root), org, token

    def all(self) -> list[Mirror]:
        base = self.root / self.org
        return [
            Mirror(p, f"{p.parent.name}/{p.name.removesuffix('.git')}", self.token)
            for p in sorted(base.glob("*/*.git"))
            if p.is_dir()
        ]

    def named(self, full_name: str | None) -> Mirror | None:
        return next((m for m in self.all() if full_name and m.name.lower() == full_name.lower()), None)

    def holding(self, rev: str | None) -> tuple[Mirror, str] | None:
        """Which mirror holds the commit `rev` names, and its full hash."""
        for m in self.all():
            if sha := m.full_sha(rev):
                return m, sha
        return None

    def open(self, full_name: str, url: str) -> Mirror:
        """The repo's mirror, cloned if it is not here yet and fetched if it
        is. `full_name` is `owner/name`; `url` is what to clone."""
        mirror = Mirror(self.root / self.org / f"{full_name}.git", full_name, self.token)
        if (mirror.path / "HEAD").exists():
            # The URL again, in case the repo was renamed or moved since.
            mirror.must("remote", "set-url", "origin", url, what="point the mirror at its repo")
            mirror.must("fetch", "--prune", "--quiet", "origin", what="fetch the mirror")
        else:
            mirror.path.parent.mkdir(parents=True, exist_ok=True)
            mirror.must(
                "clone",
                "--mirror",
                "--filter=blob:none",
                "--quiet",
                url,
                str(mirror.path),
                what="clone the mirror",
                cwd=mirror.path.parent,
            )
        return mirror

    def sync(self, repos) -> list[tuple]:
        """Bring the mirrors up to date: each repo (`github.Repo`) cloned if it
        is new here, fetched if not, and its default branch taken from
        GitHub's listing, since a fetch moves branches but not which one is
        the default. One repo that will not clone does not stop the others:
        each comes back with its error, or None."""
        out = []
        for repo in repos:
            try:
                mirror = self.open(repo.full_name, repo.clone_url)
                if not repo.default_branch:
                    raise MirrorError("no default branch to point the mirror at")
                mirror.must("symbolic-ref", "HEAD", f"refs/heads/{repo.default_branch}", what="set the default branch")
                out.append((repo, None))
            except MirrorError as e:
                out.append((repo, e))
        return out

    def tip_at(self, mirror: Mirror, branch: str | None, at: float) -> str | None:
        """Where `branch` stood at `at`: its newest first-parent commit by then."""
        if not branch:
            return None
        return mirror.git("rev-list", "-1", "--first-parent", f"--before={int(at)}", branch).strip() or None
