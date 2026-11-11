"""Where a session started, resolved against the organization's mirrors.

The rebuild records what the agent declared (`git.start` in the document:
crates/core/src/session/git.rs): a client's own headers, Codex's header,
Claude Code's git status block, or only the working directory. That is
evidence, not resolution: Claude Code's commit is a short hash, and none of it
says which of the organization's repos it is or where the repo's root is. This
resolves it:

  repo     a header's remote, else the mirror that holds the commit, else the
           mirror whose name the working directory carries
  commit   the full hash; with a working directory alone, the default branch
           where it stood when the session started (`guessed`), which the
           planner's anchors then check against what the session read
  path     the checkout's root: the folder above the working directory where
           the session's files sit in the repo at that commit

A session can use other repos too: read one to port from it, run its scripts
or tests, change it. `others` finds each one the organization mirrors, as a
checkout of its own beside the start's (the start's repo stays the primary):
a folder below the home folder named like a mirrored repo that holds what the
session named in it, at its default branch where it stood when the session
started (`guessed`). Where the session ran git in a folder no mirror names,
the folder is a repo the organization doesn't mirror (`unmirrored`), whose
reads stay reads of files outside the checkouts.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field

from . import rules
from .mirror import Mirror, Mirrors, repo_of_remote
from .session import Document, command_of


class StartError(Exception):
    """The session's start can't be placed: a reason a person can act on."""


@dataclass
class Checkout:
    path: str  # the checkout's root, where the session had it
    cwd: str  # where the session ran, at or below `path`: relative paths resolve against it
    repo: str  # `owner/name`
    commit: str  # full
    branch: str | None
    home: str | None  # the developer's home folder, `/Users/<name>` or `/home/<name>`
    how: str  # what fixed the commit
    guessed: bool
    dirty: list[str] = field(default_factory=list)  # files the start had uncommitted, as the agent listed them
    mirror: Mirror | None = field(default=None, repr=False, compare=False)


def home_of(path: str) -> str | None:
    m = re.match(r"^(/Users/[^/]+|/home/[^/]+|/root)(?:/|$)", path)
    return m.group(1) if m else None


def resolve(doc: Document, mirrors: Mirrors, started: float) -> Checkout:
    start = doc.git.get("start") or {}
    if not start.get("source"):
        raise StartError("the session recorded no start (rebuilt before parse version 4?)")
    cwd = start.get("cwd") or doc.project.get("cwd")
    if not cwd:
        raise StartError("the session's start names no working directory")
    mirror, commit, how, guessed = _repo_and_commit(start, cwd, mirrors, started)
    return Checkout(
        path=_root(doc, cwd, mirror, commit),
        cwd=cwd,
        repo=mirror.name or "",
        commit=commit,
        branch=start.get("branch"),
        home=home_of(cwd),
        how=how,
        guessed=guessed,
        dirty=list(start.get("dirtyFiles") or []),
        mirror=mirror,
    )


def _repo_and_commit(start: dict, cwd: str, mirrors: Mirrors, started: float) -> tuple[Mirror, str, str, bool]:
    source, rev = start["source"], start.get("commit")
    mirror = mirrors.named(repo_of_remote(start.get("remote")))
    if mirror is None and rev:
        if held := mirrors.holding(rev):
            mirror = held[0]
    if mirror is None:
        # The working directory's folders, deepest first, against the mirrors' names.
        names = [p for p in reversed(cwd.strip("/").split("/")) if p]
        mirror = next(
            (m for name in names for m in mirrors.all() if m.name.split("/")[1].lower() == name.lower()), None
        )
    if mirror is None:
        raise StartError(
            f"no mirrored repo holds {cwd}{f' at {rev}' if rev else ''}: is it installed on the GitHub App?"
        )
    if rev:
        full = mirror.full_sha(rev)
        if not full:
            raise StartError(f"{mirror.name} has no commit {rev}: the mirror may be behind, or it was never pushed")
        return mirror, full, source, False
    branch = start.get("branch") or mirror.git("symbolic-ref", "--short", "HEAD").strip()
    tip = mirrors.tip_at(mirror, branch, started)
    if not tip:
        raise StartError(f"{mirror.name}'s {branch or 'default branch'} had no commit when the session started")
    return mirror, tip, f"{branch} when the session started", True


def _root(doc: Document, cwd: str, mirror: Mirror, commit: str) -> str:
    """The folder at or above `cwd` where most of the session's files exist in
    the repo at `commit`; `cwd` itself when its files say nothing."""
    paths = []
    for c in doc.calls:
        i = c.input if isinstance(c.input, dict) else {}
        p = i.get("file_path") or i.get("filePath") or i.get("path")
        if isinstance(p, str) and p.startswith("/"):
            paths.append(os.path.normpath(p))
    candidates, d = [], cwd.rstrip("/")
    while d and d.count("/") >= 2:  # not above /Users/<name>
        candidates.append(d)
        d = os.path.dirname(d)
    best, score = cwd.rstrip("/"), 0
    for root in candidates:
        rels = [p[len(root) + 1 :] for p in paths if p.startswith(root + "/")]
        if not rels:
            continue
        query = "".join(f"{commit}:{r}\n" for r in rels)
        out = mirror.run("cat-file", "--batch-check", input=query).stdout
        hits = sum(1 for line in out.splitlines() if not line.endswith("missing"))
        if hits > score:
            best, score = root, hits
    return best


# --- the session's other repos -----------------------------------------------------------

# A path below a home folder that a command names: `~/x`, `$HOME/x`, `/Users/<name>/x`, `/home/<name>/x`, `/root/x`.
_HOME_PATH = re.compile(
    r"(?<![\w.$}])((?:~|\$HOME|\$\{HOME\})/[^\s'\"`;|&)<>,*]*|/(?:(?:Users|home)/[^\s'\"`;|&)<>,*/]+|root)/[^\s'\"`;|&)<>,*]+)"
)


@dataclass
class Others:
    checkouts: list[Checkout]  # each other mirrored repo the session used, at the session's path for it
    unmirrored: list[str]  # folders below the home folder the session ran git in that no mirror holds


def others(doc: Document, start: Checkout, mirrors: Mirrors, started: float) -> Others:
    """The repos besides the start's that the session used: every path its calls name (a file tool's, a working
    directory, the paths in a command and in the scripts it runs inline, the folders its `cd`s and `git -C`s go to,
    relative ones from where the call ran), outside the start's checkout, below a
    folder named like a mirrored repo other than the start's that holds the folder or a file the session named in
    it. Each is checked out at its default branch where it stood when the session started."""
    named, gits = [], []
    for c in doc.calls:
        i = c.input if isinstance(c.input, dict) else {}
        named += [
            v for k in ("file_path", "filePath", "path", "notebook_path", "workdir") if isinstance(v := i.get(k), str)
        ]
        cmd = command_of(c)
        named += _HOME_PATH.findall(cmd)
        # where its `cd`s went and where its git ran, a relative folder from where the call ran
        here = i["workdir"] if isinstance(i.get("workdir"), str) else start.cwd
        went = rules.folders(cmd, here, start.home)
        named += [d for _, d in went]
        gits += [d for what, d in went if what.startswith("git")]
    paths = [p for p in dict.fromkeys(_absolute(p, start.home) for p in named) if p and not _under(p, start.path)]
    found: dict[str, list[Mirror]] = {}
    for p in paths:
        if (at := _repo_folder(p, start.home, mirrors)) and start.repo not in {m.name for m in at[1]}:
            found.setdefault(at[0], at[1])
    checkouts = []
    for folder, held in sorted(found.items()):
        rels = [p[len(folder) + 1 :] for p in paths if p.startswith(folder + "/")]
        best = None
        for mirror in held:
            branch = mirror.default_branch()
            if not (commit := mirrors.tip_at(mirror, branch, started)):
                continue
            hits = _held(mirror, commit, rels)
            if (hits or folder in paths) and (best is None or hits > best[0]):
                best = (hits, mirror, branch, commit)
        if best:
            _, mirror, branch, commit = best
            checkouts.append(
                Checkout(
                    path=folder,
                    cwd=folder,
                    repo=mirror.name,
                    commit=commit,
                    branch=branch,
                    home=start.home,
                    how=f"{branch} when the session started",
                    guessed=True,
                    mirror=mirror,
                )
            )
    homes = [start.path, *(c.path for c in checkouts)]
    unmirrored = sorted(
        {
            d
            for g in gits
            if (d := _absolute(g, start.home))
            and home_of(d) == start.home  # below the developer's home: not scratch space (/tmp)
            and not any(_under(d, h) for h in homes)
            and _repo_folder(d, start.home, mirrors) is None
        }
    )
    return Others(checkouts, unmirrored)


def _absolute(path: str, home: str | None) -> str | None:
    if home:
        path = re.sub(r"^(~|\$HOME|\$\{HOME\})(?=/|$)", home, path)
    return os.path.normpath(path).rstrip("/") if path.startswith("/") else None


def _under(path: str, root: str) -> bool:
    root = root.rstrip("/")
    return path == root or path.startswith(root + "/")


def _repo_folder(path: str, home: str | None, mirrors: Mirrors) -> tuple[str, list[Mirror]] | None:
    """The shallowest folder below the home folder on `path` named like a mirrored repo, and the mirrors so named."""
    top = home_of(path)
    if not top or (home and top != home):
        return None
    parts = path[len(top) :].strip("/").split("/")
    for n in range(1, len(parts) + 1):
        name = parts[n - 1].lower()
        if held := [m for m in mirrors.all() if m.name.split("/")[1].lower() == name]:
            return f"{top}/{'/'.join(parts[:n])}", held
    return None


def _held(mirror: Mirror, commit: str, rels: list[str]) -> int:
    """How many of `rels` (files and folders) the repo holds at `commit`."""
    rels = [r for r in rels if r]
    if not rels:
        return 0
    out = mirror.run("cat-file", "--batch-check", input="".join(f"{commit}:{r}\n" for r in rels)).stdout
    return sum(1 for line in out.splitlines() if not line.endswith("missing"))
