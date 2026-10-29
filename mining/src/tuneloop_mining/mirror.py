"""The organization's repo mirrors, from Python.

`router mirror --org` keeps them (`crates/cli/src/mirror.rs`): a bare partial
clone per repo the GitHub App reaches, at `<root>/<org>/<owner>/<name>.git`,
with no file contents until something asks. Reading a file's contents fetches
it, so git runs here with an installation token, which `router github-token`
mints; it is passed the way Rust passes it, as an `Authorization` header in
the environment, and is never written down.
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
    m = re.match(r"^(?:git@github\.com:|ssh://git@github\.com/|https?://(?:[^@/]+@)?github\.com/)([\w.-]+)/([\w.-]+?)(?:\.git)?/?$",
                 remote.strip())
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
            env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="http.extraHeader",
                       GIT_CONFIG_VALUE_0=f"Authorization: Basic {basic}")
        return env

    def run(self, *args: str, input: str | bytes | None = None, text: bool = True) -> subprocess.CompletedProcess:
        return subprocess.run(["git", "-C", str(self.path), *args], input=input, capture_output=True, text=text,
                              env=self.env())

    def git(self, *args: str, cwd: Path | str | None = None) -> str:
        """Its standard output; empty when git says no."""
        r = subprocess.run(["git", "-C", str(cwd or self.path), *args], capture_output=True, text=True, env=self.env())
        return r.stdout if r.returncode == 0 else ""

    def full_sha(self, rev: str | None) -> str | None:
        if not rev:
            return None
        out = self.git("rev-parse", "--verify", "-q", f"{rev}^{{commit}}").strip()
        return out or None


class Mirrors:
    """An organization's mirrors, as `router mirror` lays them out."""

    def __init__(self, root, org: str, token: str | None = None):
        self.root, self.org, self.token = Path(root), org, token

    def all(self) -> list[Mirror]:
        base = self.root / self.org
        return [Mirror(p, f"{p.parent.name}/{p.name.removesuffix('.git')}", self.token)
                for p in sorted(base.glob("*/*.git")) if p.is_dir()]

    def named(self, full_name: str | None) -> Mirror | None:
        return next((m for m in self.all() if full_name and m.name.lower() == full_name.lower()), None)

    def holding(self, rev: str | None) -> tuple[Mirror, str] | None:
        """Which mirror holds the commit `rev` names, and its full hash."""
        for m in self.all():
            if sha := m.full_sha(rev):
                return m, sha
        return None

    def tip_at(self, mirror: Mirror, branch: str | None, at: float) -> str | None:
        """Where `branch` stood at `at`: its newest first-parent commit by then."""
        if not branch:
            return None
        return mirror.git("rev-list", "-1", "--first-parent", f"--before={int(at)}", branch).strip() or None
