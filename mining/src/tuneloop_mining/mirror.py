"""The organization's repo mirrors (docs/session-analytics.md, E4).

A bare partial clone per repo the GitHub App reaches, at
`<root>/<org>/<owner>/<name>.git` (`git clone --mirror --filter=blob:none`):
every ref, GitHub's `refs/pull/*` included, and every commit and tree, but a
file's contents only when something reads them. Resolving a session's start
reads commits and trees alone. Each sync fetches the contents of its new
commits (`Mirror.fill_recent`; the first, of the last FILL_S), since a read
that can't fetch what it lacks fails: older history stays on the server, and a
snapshot fetches what its checkout needs of it (`fill_mirror`).

A branch GitHub deletes (the user's cleanup once its pull request merges)
goes from the mirror at the next fetch, which prunes. A session from before
had it, so each sync first records every branch's tip under `SEEN`, which
the fetch's refspecs leave alone: `tips_at` and a start's branch read a
deleted branch there, and the ref keeps its commits from gc. A branch
deleted before any sync saw it (made and deleted between two syncs, or
before the mirror's volume kept what it saw) is recovered from the pull
request that had it: GitHub keeps each one's head under `refs/pull/<N>/head`,
and its listing names the branch (`Mirror.remember_pulls`, in `PULLS`).

Through the `git` command rather than a library: it is what developers'
machines ran to make the history being read. The installation token
(`github.py`) reaches git as configuration in the environment, per command,
so it is never written into a remote URL, a config file or a process's
arguments. A partial clone fetches the contents it lacks on later commands
too, which is why every command carries it.
"""

from __future__ import annotations

import base64
import json
import math
import os
import re
import shutil
import subprocess
import time
from collections.abc import Callable
from pathlib import Path

from .github import GitHubError, Pull

# Each branch's tip when a sync last saw it, kept after GitHub deletes the branch.
SEEN = "refs/tuneloop/seen/"
# What a sync fetches: what GitHub serves. A `clone --mirror`'s own refspec, `+refs/*:refs/*`, has its `--prune`
# remove every ref GitHub lacks, SEEN's included.
REFSPECS = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*", "+refs/pull/*:refs/pull/*"]
# In a mirror's git dir: the branches recovered from pull requests, and how far its last listing of them read.
PULLS = "tuneloop-pulls.json"
# A mirror's first listing of its pull requests (the backfill) goes back this far.
BACKFILL_S = 90 * 86400
# A sync fills the contents of the commits this recent: what starts, a replay's needs and the landing evidence read.
FILL_S = 90 * 86400
# In a mirror's git dir: the commits whose contents its last fill reached.
FILLED = "tuneloop-filled.json"


def repo_of_remote(remote: str | None) -> str | None:
    """`owner/name` from a GitHub remote in any of its forms (an ssh one also as `git push` prints it, no `git@`)."""
    if not remote:
        return None
    m = re.match(
        r"^(?:(?:git@)?github\.com:|ssh://git@github\.com/|https?://(?:[^@/]+@)?github\.com/)([\w.-]+)/([\w.-]+?)(?:\.git)?/?$",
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

    def branches(self, at: float | None = None) -> dict[str, str]:
        """{branch: its ref}: each branch GitHub has; each one a sync saw that GitHub has deleted since (under
        SEEN); and each one GitHub deleted before any sync saw it, at the head of the pull request that had it
        (`recovered`; of several, the one `pull_at` picks for the time `at`). Of one name, a branch GitHub has wins,
        then a sync's record, then a pull request's. A recovered name a checkout can't hold beside one already here
        (`fix` beside `fix/x`, or the reverse) is left out, as `remember_branches` drops such a record: of two
        recovered, the one whose pull request closed later stays."""
        out: dict[str, str] = {}
        for ref in self.git("for-each-ref", "--format=%(refname)", "refs/heads", SEEN.rstrip("/")).split():
            if ref.startswith("refs/heads/"):
                out[ref.removeprefix("refs/heads/")] = ref
            else:
                out.setdefault(ref.removeprefix(SEEN), ref)
        last_closed = lambda pulls: max(math.inf if c is None else c for _, c in pulls)  # noqa: E731
        for name, pulls in sorted(self.recovered().items(), key=lambda kv: (-last_closed(kv[1]), kv[0])):
            if not any(name == n or n.startswith(name + "/") or name.startswith(n + "/") for n in out):
                out[name] = f"refs/pull/{pull_at(pulls, at)}/head"
        return out

    def branch_ref(self, branch: str, at: float | None = None) -> str:
        """The ref to read `branch` at (as `branches` picks it for `at`), else the name as given."""
        return self.branches(at).get(branch) or branch

    def _pulls(self) -> dict:
        """PULLS: {"through": the newest update its last listing read, "branches": `recovered`}; empty when it has
        none, or one that won't read, which the next listing writes afresh from the backfill."""
        try:
            record = json.loads((self.path / PULLS).read_text())
        except (OSError, ValueError):
            return {}
        return record if isinstance(record, dict) else {}

    def recovered(self) -> dict[str, list[list]]:
        """{branch: [[pull request number, when it closed (None while open)], ...]}: each branch GitHub deleted
        before a sync saw it, from the pull requests that had it (`remember_pulls`)."""
        return self._pulls().get("branches") or {}

    def pulls_since(self, now: float) -> float:
        """Where its next listing of pull requests starts: the newest update the last one read, else BACKFILL_S
        before `now`."""
        through = self._pulls().get("through")
        return through if isinstance(through, (int, float)) else now - BACKFILL_S

    def remember_pulls(self, pulls: list[Pull]) -> None:
        """Each listed pull request's branch, where GitHub no longer has it and no sync recorded it under SEEN: a
        pull request from the repo itself (a fork's branch is another repo's), whose head the mirror holds. And the
        newest update listed, where the next listing starts."""
        record = self._pulls()
        branches = record.get("branches") or {}
        heads, seen, held = self._tips("refs/heads"), self._tips(SEEN), self._tips("refs/pull")
        for p in pulls:
            if not p.same_repo or p.branch in heads or p.branch in seen or f"{p.number}/head" not in held:
                continue
            kept = [e for e in branches.get(p.branch, []) if e[0] != p.number]  # a pull request listed again
            branches[p.branch] = sorted([*kept, [p.number, p.closed_at]])
        through = max(
            [t for t in [record.get("through"), *(p.updated_at for p in pulls)] if t is not None], default=None
        )
        partial = self.path / f"{PULLS}.writing"
        partial.write_text(json.dumps({"through": through, "branches": branches}, sort_keys=True))
        os.replace(partial, self.path / PULLS)

    def remember_branches(self) -> None:
        """Every branch's tip under SEEN, before a fetch prunes the ones GitHub deleted. A record git can't keep
        beside a branch GitHub has (seen/fix once `fix/x` exists, or the reverse) gives way to it."""
        heads, seen = self._tips("refs/heads"), self._tips(SEEN)
        clash = lambda n: any(h.startswith(n + "/") or n.startswith(h + "/") for h in heads)
        stale = [n for n in seen if n not in heads and clash(n)]
        if stale:
            self.must("update-ref", "--stdin", input="".join(f"delete {SEEN}{n}\n" for n in stale), what="drop them")
        moved = "".join(f"update {SEEN}{n} {sha}\n" for n, sha in heads.items() if seen.get(n) != sha)
        if moved:
            self.must("update-ref", "--stdin", input=moved, what="remember the mirror's branches")

    def fill_recent(self, now: float) -> int:
        """Fetch the contents of what is new: every commit a ref reaches beyond the commits the last fill reached
        (FILLED), else, the first time, the commits of the last FILL_S. Older history stays on the server, as a
        partial clone keeps it. Returns how many it fetched; raises RuntimeError when they won't come, and the next
        fill tries again from the same place."""
        tips = sorted(set(self._tips("refs").values()))
        if not tips:
            return 0
        try:
            done = json.loads((self.path / FILLED).read_text())
        except (OSError, ValueError):
            done = None
        since = ["--not", *done] if isinstance(done, list) and done else [f"--since={int(now - FILL_S)}"]
        n = fill_mirror(self, ["--ignore-missing", *tips, *since])
        partial = self.path / f"{FILLED}.writing"
        partial.write_text(json.dumps(tips))
        os.replace(partial, self.path / FILLED)
        return n

    def _tips(self, prefix: str) -> dict[str, str]:
        """{name below `prefix`: commit} for the refs under it."""
        out = {}
        for line in self.git("for-each-ref", "--format=%(objectname) %(refname)", prefix.rstrip("/")).splitlines():
            sha, _, ref = line.partition(" ")
            out[ref.removeprefix(prefix.rstrip("/") + "/")] = sha
        return out

    def must(self, *args: str, what: str, cwd: Path | str | None = None, input: str | None = None) -> str:
        """Its standard output; an error naming what it was for, with git's
        own words, when git says no."""
        r = subprocess.run(
            ["git", "-C", str(cwd or self.path), *args], input=input, capture_output=True, text=True, env=self.env()
        )
        if r.returncode:
            raise MirrorError(f"git could not {what}: {r.stderr.strip()[-300:]}")
        return r.stdout


def fill_mirror(mirror: Mirror, revs: list[str]) -> int:
    """Fetch into the mirror the file contents `revs` reach and it lacks, in
    one batch. Returns how many it fetched.

    A mirror is a partial clone, and a checkout fetched from it wants every
    object its commits reach. Its upload-pack can't fetch what's missing as
    it goes: git (2.39.4 on) refuses lazy fetches there, and the token, which
    is configuration in the environment, doesn't reach a local upload-pack
    (git drops `GIT_CONFIG_COUNT` for it). So the mirror fetches them itself
    first, as the lazy fetch would (promisor-remote.c), with the token."""
    listed = mirror.run("rev-list", "--objects", "--missing=print", *revs, "--")
    if listed.returncode:
        raise RuntimeError(f"git rev-list failed: {listed.stderr.strip()[:300]}")
    missing = [line[1:] for line in listed.stdout.splitlines() if line.startswith("?")]
    if missing:
        fetched = mirror.run(
            "-c",
            "fetch.negotiationAlgorithm=noop",
            "fetch",
            "-q",
            "origin",
            "--no-tags",
            "--no-write-fetch-head",
            "--recurse-submodules=no",
            "--filter=blob:none",
            "--stdin",
            input="\n".join(missing) + "\n",
        )
        if fetched.returncode:
            raise RuntimeError(f"git fetch into the mirror failed: {fetched.stderr.strip()[:300]}")
    return len(missing)


def pull_at(pulls: list[list], at: float | None) -> int:
    """Which of the pull requests that had one branch name (`Mirror.recovered`) the branch was at `at`: the first to
    close at or after it (one still open closes last). A branch lives from before its pull request opens (pushed,
    then proposed) until it closes, so that is the one open at `at` when one was, and else the one whose branch had
    been pushed for it. Else, or with no `at`, the last to close."""
    order = sorted(pulls, key=lambda p: (p[1] is None, p[1] or 0, p[0]))
    if at is not None:
        for number, closed in order:
            if closed is None or closed >= at:
                return number
    return order[-1][0]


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
            _fetch_what_github_serves(mirror)  # a mirror cloned before SEEN fetched `+refs/*:refs/*`
            mirror.remember_branches()
            mirror.must("fetch", "--prune", "--quiet", "origin", what="fetch the mirror")
        else:
            # Cloned beside its place, which `all` doesn't list, and moved in whole: git makes the folder before it
            # fetches, and neither a clone in progress nor one a killed pod left on the volume is a mirror yet.
            partial = Mirror(mirror.path.with_name(mirror.path.name + ".cloning"), full_name, self.token)
            shutil.rmtree(partial.path, ignore_errors=True)
            partial.path.parent.mkdir(parents=True, exist_ok=True)
            partial.must(
                "clone",
                "--mirror",
                "--filter=blob:none",
                "--quiet",
                url,
                str(partial.path),
                what="clone the mirror",
                cwd=partial.path.parent,
            )
            _fetch_what_github_serves(partial)
            partial.path.rename(mirror.path)
        return mirror

    def sync(self, repos, pulls: Callable[[str, float], list[Pull]] | None = None) -> list[tuple]:
        """Bring the mirrors up to date: each repo (`github.Repo`) cloned if it
        is new here, fetched if not, and its default branch taken from
        GitHub's listing, since a fetch moves branches but not which one is
        the default. With `pulls` (`github.App.pulls`: a repo's pull requests
        updated since a time), each repo's pull requests since its last listing
        are read, and the branches GitHub deleted before a sync saw them are
        recovered from them (`Mirror.remember_pulls`). Then the contents of
        its new commits are fetched (`Mirror.fill_recent`), so what reads them
        later (a start, a replay's needs, the landing evidence) never meets a
        file the mirror lacks. One repo that will not clone does not stop the
        others: each comes back with its error, or None. One whose pull
        requests GitHub won't list, or whose contents won't come, is synced
        still, and comes back with that error."""
        out = []
        for repo in repos:
            try:
                mirror = self.open(repo.full_name, repo.clone_url)
                if not repo.default_branch:
                    raise MirrorError("no default branch to point the mirror at")
                mirror.must("symbolic-ref", "HEAD", f"refs/heads/{repo.default_branch}", what="set the default branch")
            except MirrorError as e:
                out.append((repo, MirrorError(f"not mirrored: {e}")))
                continue
            problems = []
            try:
                if pulls is not None:
                    mirror.remember_pulls(pulls(repo.full_name, mirror.pulls_since(time.time())))
            except GitHubError as e:
                problems.append(f"its pull requests could not be listed, so no branch is recovered from them: {e}")
            try:
                mirror.fill_recent(time.time())
            except RuntimeError as e:
                problems.append(f"the contents of its new commits could not be fetched: {e}")
            out.append((repo, MirrorError("mirrored, but " + "; and ".join(problems)) if problems else None))
        return out

    def tip_at(self, mirror: Mirror, branch: str | None, at: float) -> str | None:
        """Where `branch` stood at `at`: its newest first-parent commit by then (one GitHub deleted since, from
        where a sync last saw it)."""
        if not branch:
            return None
        ref = mirror.branch_ref(branch, at)
        return mirror.git("rev-list", "-1", "--first-parent", f"--before={int(at)}", ref).strip() or None


def _fetch_what_github_serves(mirror: Mirror) -> None:
    if mirror.git("config", "--get-all", "remote.origin.fetch").split() == REFSPECS:
        return
    mirror.must("config", "--replace-all", "remote.origin.fetch", REFSPECS[0], what="narrow the mirror's fetch")
    for spec in REFSPECS[1:]:
        mirror.must("config", "--add", "remote.origin.fetch", spec, what="narrow the mirror's fetch")
