"""The organization's repo mirrors (docs/internal/session-analytics.md, E4).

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

**Repos imported from a developer's machine** (docs/internal/local-session-import.md, piece 6) come as git bundles the client
cut from the developer's own clone (`Mirrors.intake`), into the same mirror the App fills, or one of their own where
there is no App. Each machine's refs go under `IMPORTED<machine>/`: its branches, its remote-tracking branches, and
the commits its reflogs named that no ref reaches (`kept/`). No fetch from GitHub prunes them, and no later bundle
does either, since an older session had a branch deleted since. A bundle carries every file its commits reach, so an
imported mirror lacks nothing; one the App joins later (`Mirrors.open`) takes GitHub's history as a partial clone's.
A mirror is named by its remote (`repo_of_remote`): `owner/name` on GitHub, as the App names it, `host/path`
elsewhere, and `local/<machine>/<folder>` for a repo with no remote, laid out as `<root>/<org>/<name>.git`.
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


# Under a mirror, each machine's imported refs (`Mirrors.intake`): IMPORTED<machine>/heads/*, /remotes/origin/*, /kept/*.
IMPORTED = "refs/imported/"
# Where a developer's ref goes under its machine's IMPORTED, by the namespace it had there.
_IMPORTED_AS = {"refs/heads/": "heads/", "refs/remotes/origin/": "remotes/origin/", "refs/tuneloop/kept/": "kept/"}
# In a mirror's git dir: the bundles it has taken (`Mirrors.intake`), by id.
TAKEN = "tuneloop-bundles.json"
# In a mirror's git dir: GitHub's immutable numeric repository id, so a renamed repo moves its mirror in place.
GITHUB_ID = "tuneloop-github-id"
# Under `<root>/<org>/`: `{old_lower: current_full_name}` recorded when a mirror is renamed.
ALIASES = "tuneloop-aliases.json"

# A remote as a URL (`https://`, `ssh://`, `git://`; a user and a port are no part of the name), or scp-like
# (`[user@]host:path`, as git also prints a push's `To github.com:owner/name.git`). A local path is no remote.
_URL_REMOTE = re.compile(
    r"^(?:ssh|git|https?|git\+ssh|ssh\+git)://(?:[^@/\s]+@)?(?P<host>[A-Za-z0-9_.-]+)(?::\d+)?/(?P<path>.+)$", re.I
)
_SCP_REMOTE = re.compile(r"^(?:[^@/\s]+@)?(?P<host>[A-Za-z0-9_.-]+):(?!/)(?P<path>.+)$")
# One segment of a mirror's name: no folder above it, and nothing `all` would take for a mirror or a clone of one.
_SEGMENT = re.compile(r"^[A-Za-z0-9_.-]+$")


def repo_of_remote(remote: str | None) -> str | None:
    """The name of the mirror a remote's repo is in: `owner/name` on GitHub, as the App names it, else `host/path`
    (the host lowercased). None for a local path, or a name that can't be a folder under the mirrors. The control
    plane names imported repos by the same rule (`repoOfRemote`): both test against
    mining/tests/fixtures/remote-names.json."""
    if not remote:
        return None
    r = remote.strip()
    m = _URL_REMOTE.match(r) or (None if "://" in r else _SCP_REMOTE.match(r))
    if not m:
        # Declared `x-tuneloop-repo` values arrive as bare `owner/name` (or `host/group/name`).
        if "://" not in r and ":" not in r and not r.startswith("/") and valid_name(r):
            return r
        return None
    path = re.sub(r"\.git$", "", m.group("path").strip("/")).strip("/")
    host = m.group("host").lower()
    name = path if host == "github.com" else f"{host}/{path}"
    return name if valid_name(name) else None


def valid_name(name: str) -> bool:
    """Whether `name` can be a mirror's: segments that stay below the mirrors' folder, none of them a git dir."""
    parts = name.split("/")
    return len(parts) >= 2 and all(
        _SEGMENT.match(p) and p not in (".", "..") and not p.endswith((".git", ".cloning")) for p in parts
    )


def remote_url(name: str) -> str | None:
    """Where a checkout's `origin` points for the mirror `name` (never reached: a sandbox has no network). None for a
    repo with no remote (`local/<machine>/<folder>`): its checkout has none either."""
    parts = name.split("/")
    if parts[0] == "local" and len(parts) == 3:
        return None
    if len(parts) == 2 and "." not in parts[0]:
        return f"https://github.com/{name}.git"
    return f"https://{name}.git"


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
        SEEN); each one a developer's machine sent (`IMPORTED`), its remote-tracking branch (what its checkout's
        `origin/<name>` was) before its own; and each one GitHub deleted before any sync saw it, at the head of the
        pull request that had it (`recovered`; of several, the one `pull_at` picks for the time `at`). Of one name, a
        branch GitHub has wins, then a sync's record, then an import's (of two machines, the first by id), then a
        pull request's. A name a checkout can't hold beside one already here (`fix` beside `fix/x`, or the reverse)
        is left out, as `remember_branches` drops such a record: of two recovered, the one whose pull request closed
        later stays."""
        out: dict[str, str] = {}
        tracked: dict[str, str] = {}
        own: dict[str, str] = {}
        refs = self.git("for-each-ref", "--format=%(refname)", "refs/heads", SEEN.rstrip("/"), IMPORTED.rstrip("/"))
        for ref in refs.split():
            if ref.startswith("refs/heads/"):
                out[ref.removeprefix("refs/heads/")] = ref
            elif ref.startswith(SEEN):
                out.setdefault(ref.removeprefix(SEEN), ref)
            else:
                _, _, kind = ref.removeprefix(IMPORTED).partition("/")
                if kind.startswith("remotes/origin/"):
                    tracked.setdefault(kind.removeprefix("remotes/origin/"), ref)
                elif kind.startswith("heads/"):
                    own.setdefault(kind.removeprefix("heads/"), ref)

        def clash(name: str) -> bool:
            return any(name == n or n.startswith(name + "/") or name.startswith(n + "/") for n in out)

        for name, ref in [*tracked.items(), *own.items()]:
            if name != "HEAD" and not clash(name):
                out[name] = ref
        last_closed = lambda pulls: max(math.inf if c is None else c for _, c in pulls)  # noqa: E731
        for name, pulls in sorted(self.recovered().items(), key=lambda kv: (-last_closed(kv[1]), kv[0])):
            if not clash(name):
                out[name] = f"refs/pull/{pull_at(pulls, at)}/head"
        return out

    def has_origin(self) -> bool:
        """Whether the App fills it: an imported repo's mirror has no remote until the App reaches the repo."""
        return "origin" in self.git("remote").split()

    def taken(self) -> list[str]:
        """The bundles it has taken (`Mirrors.intake`), by id, oldest first."""
        try:
            record = json.loads((self.path / TAKEN).read_text())
        except (OSError, ValueError):
            return []
        return [b for b in record if isinstance(b, str)] if isinstance(record, list) else []

    def github_id(self) -> int | None:
        """GitHub's numeric repository id recorded for this mirror, or None."""
        try:
            return int((self.path / GITHUB_ID).read_text().strip())
        except (OSError, ValueError):
            return None

    def set_github_id(self, repo_id: int | None) -> None:
        """Record GitHub's numeric repository id inside this mirror."""
        if repo_id is None or self.github_id() == repo_id:
            return
        partial = self.path / f"{GITHUB_ID}.writing"
        partial.write_text(f"{repo_id}\n")
        os.replace(partial, self.path / GITHUB_ID)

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


class MissingHistory(MirrorError):
    """A bundle builds on commits the mirror lacks: an earlier bundle it never took, or a mirror lost since."""


class Mirrors:
    """An organization's mirrors, laid out by `open`."""

    def __init__(self, root, org: str, token: str | None = None):
        self.root, self.org, self.token = Path(root), org, token

    def all(self) -> list[Mirror]:
        """Every mirror here, by name: each `<name>.git` folder below the organization's, at any depth (`owner/name`,
        `host/group/sub/name`), and none being made (`.cloning`)."""
        base = self.root / self.org
        out = []
        for here, folders, _ in os.walk(base):
            folders.sort()
            for f in folders:
                if f.endswith(".git"):
                    path = Path(here) / f
                    out.append(Mirror(path, path.relative_to(base).as_posix().removesuffix(".git"), self.token))
            folders[:] = [f for f in folders if not f.endswith((".git", ".cloning", ".renaming"))]
        return sorted(out, key=lambda m: m.name)

    def aliases(self) -> dict[str, str]:
        """{old_lower: current_full_name} for mirrors moved across GitHub repository renames."""
        try:
            raw = json.loads((self.root / self.org / ALIASES).read_text())
        except (OSError, ValueError):
            return {}
        if not isinstance(raw, dict):
            return {}
        return {k.lower(): v for k, v in raw.items() if isinstance(k, str) and isinstance(v, str)}

    def record_alias(self, old_name: str, new_name: str) -> None:
        """Record that `old_name` moved to `new_name`, updating transitive aliases (`A -> B -> C` => `A -> C`)."""
        old_l, new_l = old_name.lower(), new_name.lower()
        if old_l == new_l:
            return
        mapping = {k: (new_name if v.lower() == old_l else v) for k, v in self.aliases().items() if k != new_l}
        mapping[old_l] = new_name
        base = self.root / self.org
        base.mkdir(parents=True, exist_ok=True)
        partial = base / f"{ALIASES}.writing"
        partial.write_text(json.dumps(mapping, sort_keys=True))
        os.replace(partial, base / ALIASES)

    def at(self, name: str) -> Mirror:
        """The mirror `name` has, or would have: where `open` and `intake` lay it out."""
        return Mirror(self.root / self.org / f"{name}.git", name, self.token)

    def named(self, full_name: str | None) -> Mirror | None:
        if not full_name:
            return None
        held = self.all()
        direct = next((m for m in held if m.name.lower() == full_name.lower()), None)
        if direct is not None:
            return direct
        if target := self.aliases().get(full_name.lower()):
            return next((m for m in held if m.name.lower() == target.lower()), None)
        return None

    def holding(self, rev: str | None) -> tuple[Mirror, str] | None:
        """Which mirror holds the commit `rev` names, and its full hash."""
        for m in self.all():
            if sha := m.full_sha(rev):
                return m, sha
        return None

    def _move_mirror(self, src_path: Path, old_name: str, new_name: str) -> None:
        """Move or merge an existing mirror directory `src_path` (`old_name`) into `<new_name>.git` and record an alias."""
        dst_path = self.root / self.org / f"{new_name}.git"
        if src_path.resolve() != dst_path.resolve():
            dst_path.parent.mkdir(parents=True, exist_ok=True)
            if (dst_path / "HEAD").exists():
                # Destination already exists (e.g. created by an import bundle or a post-rename clone before id was known):
                # carry over seen and imported refs so historical branch tips are never lost, then remove the old dir.
                dst = Mirror(dst_path, new_name, self.token)
                dst.must(
                    "fetch",
                    "--quiet",
                    "--no-tags",
                    str(src_path),
                    f"+{SEEN}*:{SEEN}*",
                    f"+{IMPORTED}*:{IMPORTED}*",
                    what="merge refs from the renamed mirror",
                )
                shutil.rmtree(src_path, ignore_errors=True)
            else:
                src_path.rename(dst_path)
            # Clean up an empty old owner directory if the repository also transferred owners.
            try:
                if src_path.parent != self.root / self.org and not any(src_path.parent.iterdir()):
                    src_path.parent.rmdir()
            except OSError:
                pass
        self.record_alias(old_name, new_name)

    def _reconcile_renames(self, repos) -> None:
        """Move mirrors whose GitHub numeric repository id arrived under a new `full_name`, ordering vacated paths first."""
        by_id: dict[int, Mirror] = {}
        by_slug: dict[str, Mirror] = {}
        for m in self.all():
            by_slug[m.name.lower()] = m
            if (gid := m.github_id()) is not None:
                by_id[gid] = m
        incoming_ids = {r.id for r in repos if getattr(r, "id", None) is not None}
        pending = {
            r.id: r
            for r in repos
            if getattr(r, "id", None) is not None and r.id in by_id and by_id[r.id].name.lower() != r.full_name.lower()
        }
        while pending:
            progressed = False
            for gid, r in list(pending.items()):
                target_slug = r.full_name.lower()
                occupant = by_slug.get(target_slug)
                occ_id = occupant.github_id() if occupant is not None else None
                # Wait if destination holds a *different* repo that is also in this installation (e.g. A->A-old, B->A).
                if occupant is not None and occ_id is not None and occ_id != gid and occ_id in incoming_ids:
                    continue
                if occupant is not None and occ_id is not None and occ_id != gid and occ_id not in incoming_ids:
                    # Old uninstalled repo occupied this name: park it out of the way rather than merging histories.
                    parked = f"{r.full_name}__uninstalled_{occ_id}"
                    self._move_mirror(occupant.path, occupant.name, parked)
                    by_slug.pop(target_slug, None)
                    by_id.pop(occ_id, None)
                prev = by_id[gid]
                self._move_mirror(prev.path, prev.name, r.full_name)
                by_slug.pop(prev.name.lower(), None)
                moved = Mirror(self.root / self.org / f"{r.full_name}.git", r.full_name, self.token)
                by_slug[target_slug] = moved
                by_id[gid] = moved
                del pending[gid]
                progressed = True
            if not progressed:
                # Break a pure rename cycle (A->B, B->A) by parking one mirror in a `.renaming` staging path.
                gid, _ = next(iter(pending.items()))
                prev = by_id[gid]
                staged_path = prev.path.with_name(f"{prev.path.stem}.{gid}.renaming")
                shutil.rmtree(staged_path, ignore_errors=True)
                prev.path.rename(staged_path)
                by_slug.pop(prev.name.lower(), None)
                by_id[gid] = Mirror(staged_path, prev.name, self.token)

    def open(self, full_name: str, url: str, repo_id: int | None = None) -> Mirror:
        """The repo's mirror, cloned if it is not here yet and fetched if it
        is. `full_name` is `owner/name`; `url` is what to clone."""
        mirror = Mirror(self.root / self.org / f"{full_name}.git", full_name, self.token)
        if not (mirror.path / "HEAD").exists() and repo_id is not None:
            if prev := next((m for m in self.all() if m.github_id() == repo_id), None):
                self._move_mirror(prev.path, prev.name, full_name)
        if (mirror.path / "HEAD").exists():
            if mirror.has_origin():
                # The URL again, in case the repo was renamed or moved since.
                mirror.must("remote", "set-url", "origin", url, what="point the mirror at its repo")
            else:
                _adopt(mirror, url)  # an import made it: GitHub's history comes as a partial clone's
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
            partial.set_github_id(repo_id)
            partial.path.rename(mirror.path)
        mirror.set_github_id(repo_id)
        return mirror

    def intake(
        self,
        name: str,
        bundle: Path | str | None,
        machine: str,
        refs: dict[str, str],
        shallow: list[str] = (),
        default_branch: str | None = None,
        bundle_id: str | None = None,
    ) -> Mirror:
        """Take what a developer's machine sent of a repo into the repo's mirror, made if it isn't here: a git bundle
        the client cut from the developer's clone (None: nothing was new), and its refs as the developer had them
        (`refs/heads/*`, `refs/remotes/origin/*`, `refs/tuneloop/kept/*`), which go under IMPORTED<machine>/ and
        are never pruned, since an older session had a branch deleted since. `shallow`: the shallow list of the
        clone it came from, without which git won't take a shallow clone's bundle; a mark goes once the mirror
        holds what lies behind it. A mirror with no remote takes the developer's default branch as its HEAD; the
        App's sets its own. `bundle_id` is recorded as taken (`Mirror.taken`).

        Raises MissingHistory when the bundle builds on commits the mirror lacks, and MirrorError for anything
        else; a mirror the bundle would have made is then not made."""
        if not valid_name(name):
            raise MirrorError(f"{name!r} can't name a mirror")
        if not re.fullmatch(r"[0-9a-f]{12,64}", machine or ""):
            raise MirrorError(f"{machine!r} can't name a machine")
        mirror = Mirror(self.root / self.org / f"{name}.git", name, self.token)
        fresh = not (mirror.path / "HEAD").exists()
        into = Mirror(mirror.path.with_name(mirror.path.name + ".cloning"), name, self.token) if fresh else mirror
        if fresh:
            # Made beside its place and moved in whole, as `open` clones one.
            shutil.rmtree(into.path, ignore_errors=True)
            into.path.parent.mkdir(parents=True, exist_ok=True)
            into.must("init", "-q", "--bare", str(into.path), what="make the mirror", cwd=into.path.parent)
        try:
            _take(into, bundle, f"{IMPORTED}{machine}/", refs, list(shallow))
            if default_branch and not into.has_origin() and _SEGMENT.match(default_branch.replace("/", "")):
                into.must("symbolic-ref", "HEAD", f"refs/heads/{default_branch}", what="set the default branch")
            if bundle_id:
                partial = into.path / f"{TAKEN}.writing"
                partial.write_text(json.dumps([*[b for b in into.taken() if b != bundle_id], bundle_id]))
                os.replace(partial, into.path / TAKEN)
        except BaseException:
            if fresh:
                shutil.rmtree(into.path, ignore_errors=True)
            raise
        if fresh:
            into.path.rename(mirror.path)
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
        self._reconcile_renames(repos)
        for repo in repos:
            try:
                mirror = self.open(repo.full_name, repo.clone_url, repo_id=getattr(repo, "id", None))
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


def _adopt(mirror: Mirror, url: str) -> None:
    """An imported repo's mirror, taking the App now that it reaches the repo: `origin` at GitHub, as a partial
    clone's (`clone --filter=blob:none` sets the same), so GitHub's history comes as commits and trees alone."""
    for key, value in [
        ("core.repositoryformatversion", "1"),
        ("remote.origin.url", url),
        ("remote.origin.promisor", "true"),
        ("remote.origin.partialclonefilter", "blob:none"),
        ("extensions.partialClone", "origin"),
    ]:
        mirror.must("config", key, value, what="point the mirror at its repo")


def _take(mirror: Mirror, bundle: Path | str | None, under: str, refs: dict[str, str], shallow: list[str]) -> None:
    if shallow:
        held = (mirror.path / "shallow").read_text().split() if (mirror.path / "shallow").exists() else []
        wanted = sorted({*held, *(s for s in shallow if re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", s))})
        (mirror.path / "shallow").write_text("".join(f"{s}\n" for s in wanted))
    if bundle is not None:
        verified = mirror.run("bundle", "verify", str(bundle))  # `-q` drops the reason too
        if verified.returncode:
            if "lacks these prerequisite" in verified.stderr:
                raise MissingHistory(f"the bundle builds on commits the mirror lacks: {verified.stderr.strip()[-300:]}")
            raise MirrorError(f"git could not read the bundle: {verified.stderr.strip()[-300:]}")
        specs = [f"+{ns}*:{under}{as_}*" for ns, as_ in _IMPORTED_AS.items()]
        # The maintenance a fetch starts runs before it returns, not detached (git 2.47 on detaches it by default): a
        # mirror being made is moved into place next, and nothing may still be writing it then.
        mirror.must(
            *("-c", "maintenance.autoDetach=false", "-c", "gc.autoDetach=false"),
            *("fetch", "-q", "--no-tags", "--no-write-fetch-head", str(bundle), *specs),
            what="fetch the bundle",
        )
    # The refs as the developer had them: a bundle leaves out a ref at a commit the mirror already held, and with
    # nothing new there is no bundle at all.
    moves = []
    for ref, sha in sorted(refs.items()):
        ns = next((ns for ns in _IMPORTED_AS if ref.startswith(ns)), None)
        rest = ref[len(ns) :] if ns else ""
        if not ns or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", sha or "") or not _ref_name(rest):
            continue
        moves.append((f"{under}{_IMPORTED_AS[ns]}{rest}", sha))
    if moves:
        held = mirror.run("cat-file", "--batch-check", input="".join(f"{sha}^{{commit}}\n" for _, sha in moves))
        present = [not line.endswith("missing") for line in held.stdout.splitlines()]
        script = "".join(f"update {ref} {sha}\n" for (ref, sha), ok in zip(moves, present) if ok)
        if script:
            mirror.must("update-ref", "--stdin", input=script, what="move the imported branches")
    _unshallow_what_is_held(mirror)


def _ref_name(rest: str) -> bool:
    """A branch's name as `update-ref` takes one, conservatively: a fetch took any other from the bundle itself."""
    return bool(
        re.fullmatch(r"[A-Za-z0-9._@+-]+(?:/[A-Za-z0-9._@+-]+)*", rest)
        and ".." not in rest
        and "@{" not in rest
        and not rest.endswith((".lock", "."))
        and not any(p.startswith(".") for p in rest.split("/"))
    )


def _unshallow_what_is_held(mirror: Mirror) -> None:
    """Each shallow mark whose commit's parents the mirror now holds (another machine's full clone sent them, or
    GitHub's) goes, so the mirror's history reaches as far as anyone's does."""
    path = mirror.path / "shallow"
    if not path.exists():
        return
    marks = path.read_text().split()
    keep = []
    for sha in marks:
        raw = mirror.run("cat-file", "commit", sha).stdout
        parents = [line.split()[1] for line in raw.split("\n\n", 1)[0].splitlines() if line.startswith("parent ")]
        listed = mirror.run("cat-file", "--batch-check", input="".join(f"{p}\n" for p in parents)).stdout
        if not parents or any(line.endswith("missing") for line in listed.splitlines()):
            keep.append(sha)
    if keep != marks:
        if keep:
            path.write_text("".join(f"{s}\n" for s in keep))
        else:
            path.unlink()
