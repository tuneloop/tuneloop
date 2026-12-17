"""Where a session started, resolved against the organization's mirrors.

The rebuild records what the agent declared (`git.start` in the document:
crates/core/src/session/git.rs): a client's own headers, Codex's header,
Claude Code's git status block, or only the working directory. That is
evidence, not resolution: Claude Code's commit is a short hash, and none of it
says which of the organization's repos it is or where the repo's root is. This
resolves it:

  repo     a header's remote, else the mirror that holds the commit, else the
           mirror whose name the working directory carries; a mirror is the
           GitHub App's or an import's (`mirror.py`)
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

Unless it is a worktree of the start's own repo, made before the session (a
sibling such as `../repo-x`, which a developer works in from the main
checkout, or one inside it such as Claude Code's `.claude/worktrees/<name>`):
one a `git worktree list` of the start's checkout names, or one outside it
whose `git push` or `git fetch` printed the start repo's remote. A folder's
files are no evidence: any repo can hold a `README.md`. It is a checkout too
(`worktree`), made from the start's in the snapshot, on the branch git's own
output showed it had (the listing, a `git status` there), where that branch
stood when the session started. A folder the session's own `git worktree add`
or EnterWorktree made is neither: the replay makes it as the session did.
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
    # A worktree of the start's checkout (AL-230), made from it in the snapshot; `branch` None: a detached HEAD.
    worktree: bool = False


def home_of(path: str | None) -> str | None:
    """The developer's home folder, from a path in their session: `~` means what it meant there."""
    m = re.match(r"^(/Users/[^/]+|/home/[^/]+|/root)(?:/|$)", path or "")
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
    if mirror is not None and rev and not mirror.full_sha(rev):
        # A renamed repo whose old mirror stopped syncing while the developer's checkout kept the old remote URL.
        if held := mirrors.holding(rev):
            mirror = held[0]
    if mirror is None and rev:
        if held := mirrors.holding(rev):
            mirror = held[0]
    if mirror is None:
        # The working directory's folders, deepest first, against the mirrors' names (and any recorded old names).
        names = [p for p in reversed(cwd.strip("/").split("/")) if p]
        held = mirrors.all()
        by_lower = {m.name.lower(): m for m in held}
        aliased = [(old, by_lower[new.lower()]) for old, new in mirrors.aliases().items() if new.lower() in by_lower]
        mirror = next(
            (
                m
                for name in names
                for m in [
                    *(m for m in held if _last(m.name) == name.lower()),
                    *(m for old, m in aliased if _last(old) == name.lower()),
                ]
            ),
            None,
        )
    if mirror is None:
        raise StartError(
            f"no mirrored repo holds {cwd}{f' at {rev}' if rev else ''}: "
            "import it from the Import tab, or install the GitHub App on it"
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
    # each other mirrored repo the session used, at the session's path for it, then each worktree of the start's
    # (`worktree`)
    checkouts: list[Checkout]
    unmirrored: list[str]  # folders below the home folder the session ran git in that no mirror holds
    # the folders the session's own `git worktree add`s and EnterWorktrees made: nothing in them was there at its start
    made: list[str] = field(default_factory=list)


def others(doc: Document, start: Checkout, mirrors: Mirrors, started: float) -> Others:
    """The repos besides the start's that the session used: every path its calls name (a file tool's, a working
    directory, the paths in a command and in the scripts it runs inline, the folders its `cd`s and `git -C`s go to,
    relative ones from where the call's shell stood: `_shells`), outside the start's checkout, below a
    folder named like a mirrored repo other than the start's that holds the folder or a file the session named in
    it. Each is checked out at its default branch where it stood when the session started. Then the worktrees of
    the start's repo the session used that were there when it began (`_worktrees`)."""
    named, gits, adds = [], [], {}  # (call, path), (call, folder git ran in), {folder: the call that first added it}
    for k, (c, here) in enumerate(zip(doc.calls, _shells(doc, start))):
        i = c.input if isinstance(c.input, dict) else {}
        named += [
            (k, v)
            for key in (
                "file_path",
                "filePath",
                "path",
                "notebook_path",
                "workdir",
                "Path",
                "TargetFile",
                "AbsolutePath",
                "SearchPath",
                "SearchDirectory",
                "DirectoryPath",
                "File",
            )
            if isinstance(v := i.get(key), str)
        ]
        cmd = command_of(c)
        named += [(k, p) for p in _HOME_PATH.findall(cmd)]
        # where its `cd`s went and where its git ran, a relative folder from where its shell stood; none its line
        # doesn't say (`git -C $w`), nor a relative one from a shell whose folder isn't known
        went = [(what, d) for what, d in rules.folders(cmd, here, start.home) if d]
        named += [(k, d) for _, d in went]
        gits += [(k, d) for what, d in went if what.startswith("git")]
        for d in rules.worktree_adds(cmd, here, start.home):
            adds.setdefault(d, k)
        if c.name == "EnterWorktree" and not c.is_error and (m := rules.WORKTREE_CREATED.search(c.result or "")):
            if made := _absolute(m.group(1), start.home):
                adds.setdefault(made, k)
    named = [(k, a) for k, p in named if (a := _absolute(p, start.home))]
    gits = [(k, a) for k, d in gits if (a := _absolute(d, start.home))]
    paths = [p for p in dict.fromkeys(p for _, p in named) if not _under(p, start.path)]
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
    worktrees, made = _worktrees(doc, start, mirrors, started, named, gits, adds, homes)
    homes += [w.path for w in worktrees] + made
    unmirrored = sorted(
        {
            d
            for _, d in gits
            if home_of(d) == start.home  # below the developer's home: not scratch space (/tmp)
            and not any(_under(d, h) for h in homes)
            and _repo_folder(d, start.home, mirrors) is None
        }
    )
    return Others([*checkouts, *worktrees], unmirrored, made)


def _shells(doc: Document, start: Checkout) -> list[str | None]:
    """Where each call ran, in `doc.calls`' order: its own `workdir`, else where its shell stood, None where that isn't
    known. Claude Code keeps the session's shell from one call to the next, and only the main thread moves it: a line
    leaves it where its last `cd` went (`rules.folders`), but one that failed where it was (Claude Code reads the
    folder back only after a line that exits 0; one ending in a grep may have exited 1 unseen, and still moves it),
    the harness puts it back where a result says so ("Shell cwd was reset to …"), EnterWorktree moves it into the
    worktree and ExitWorktree back to where the session started. A line left running in the background moves it not
    at all. A subagent's line runs where it stands and its `cd`s are
    thrown away ("Agent threads always have their cwd reset between bash calls"), but for a subagent's in a worktree
    of its own (`isolation: worktree`), which the wire never names. A harness that starts each command afresh
    (`rules.FRESH_SHELL`: Codex, opencode, pi) starts it where the session started."""
    spawns = {c.id: c for c in doc.calls}
    isolated = {
        s["agentId"]
        for s in doc.subagents
        if s.get("agentId")
        and (spawn := spawns.get(s.get("toolUseId"))) is not None
        and isinstance(spawn.input, dict)
        and spawn.input.get("isolation") == "worktree"
    }
    out, shell = [], start.cwd
    keeps = doc.source not in rules.FRESH_SHELL
    for c in doc.calls:
        i = c.input if isinstance(c.input, dict) else {}
        workdir = i["workdir"] if isinstance(i.get("workdir"), str) and i["workdir"] else None
        here = workdir or (start.cwd if not keeps else None if c.agent in isolated else shell)
        out.append(here)
        if not keeps or c.agent is not None or workdir:
            continue
        if c.action == "shell" and not i.get("run_in_background"):
            if doc.source == "claude-code" and c.is_error:
                continue  # Claude Code reads its folder back only after a line that exits 0 (AL-273)
            for what, d in rules.folders(command_of(c), here, start.home):
                if what == "cd":
                    shell = d
            shell = rules.cwd_reset(c.result) or shell
        elif c.name == "EnterWorktree" and not c.is_error:
            entered = i.get("path")
            if isinstance(entered, str) and entered:  # one that exists, a relative path from where the shell stood
                shell = _absolute(entered, start.home) or (
                    os.path.normpath(os.path.join(here, entered)) if here else None
                )
            elif m := rules.WORKTREE_CREATED.search(c.result or ""):
                shell = _absolute(m.group(1), start.home)
        elif c.name == "ExitWorktree" and not c.is_error and (c.result or "").startswith("Exited"):
            shell = start.cwd
    return out


# A `git worktree list` line: the worktree's path, its HEAD, and its branch (none: a detached HEAD).
_LISTED = re.compile(r"^(/.*?)\s+([0-9a-f]{7,40}) (?:\[([^\]\n]+)\]|\(detached HEAD\))", re.M)
# The branch a `git status` names: its long form's first line, or its short form's (`-b`) `## <branch>...<upstream>`.
_ON_BRANCH = re.compile(r"^On branch (\S+)$", re.M)
_SHORT_BRANCH = re.compile(r"^## (\S+?)(?:\.\.\.\S+)?(?: \[[^\]\n]*\])?$", re.M)
_STATUS_SHOWS_BRANCH = re.compile(r"\bgit\b[^;&|\n]*\sstatus\b[^;&|\n]*\s(?:-[a-z]*b[a-z]*|--branch)\b")
# The remote a `git push` sent to (`To <remote>`), or a `git fetch` or `git pull` read from (`From <remote>`).
_REMOTE_LINE = re.compile(r"^(?:To|From) (\S+)$", re.M)
_TALKS_TO_A_REMOTE = {"git push", "git fetch", "git pull"}


def _worktrees(
    doc: Document, start: Checkout, mirrors: Mirrors, started: float, named, gits, adds, homes
) -> tuple[list[Checkout], list[str]]:
    """(the worktrees of the start's repo that were there when the session began and that it used, the folders its
    own `git worktree add`s and EnterWorktrees made). A folder is such a worktree when a `git worktree list` of the
    start's checkout names it, a sibling or one inside the start's checkout (Claude Code's `.claude/worktrees/<name>`),
    or when a push or fetch there printed the start repo's remote (`_remoted`), outside the start's checkout only:
    every folder inside it prints that remote. One the session made is its own, unless the session used it before
    (removed and made again). Each is on
    the branch git's own output first showed it had (`_shown`), where that branch stood when the session started, else
    at the commit the listing showed; one git showed nothing of, or at a commit no mirror holds, is none."""
    used = [*named, *gits]

    def first_use(folder: str) -> int | None:
        return min((k for k, p in used if _under(p, folder)), default=None)

    made = sorted(d for d, k in adds.items() if (u := first_use(d)) is None or u >= k)
    taken = [*homes, *made]

    def free(d: str, inside_start: bool = False) -> bool:
        """Neither in nor around a checkout or a folder the session made, though in the start's with `inside_start`."""
        return not any(_under(h, d) or (_under(d, h) and not (inside_start and h == start.path)) for h in taken)

    roots = [p for p in _listed(doc, start) if free(p, inside_start=True) and first_use(p) is not None]
    for d in sorted(_remoted(doc, start, mirrors)):  # a folder before those below it
        if (
            start.home
            and home_of(d) == start.home
            and free(d)
            and not any(_under(d, r) for r in roots)
            and _repo_folder(d, start.home, mirrors) is None
        ):
            roots.append(d)
    shown = _shown(doc, start, roots)
    out = []
    for root in sorted(roots):
        if root not in shown:
            continue
        sha, branch = shown[root]
        tip = mirrors.tip_at(start.mirror, branch, started) if branch else None
        commit = tip or (start.mirror.full_sha(sha) if sha else None)
        if not commit:
            continue
        out.append(
            Checkout(
                path=root,
                cwd=root,
                repo=start.repo,
                commit=commit,
                branch=branch,
                home=start.home,
                how=f"{branch} when the session started" if tip else "where its `git worktree list` showed it",
                guessed=True,
                mirror=start.mirror,
                worktree=True,
            )
        )
    return out, made


def _listing(call, start: Checkout) -> dict[str, tuple[str, str | None]]:
    """{path: (HEAD, branch)} of a `git worktree list` of the start's checkout (the listing names it) that the call
    ran; {} for any other call."""
    cmd = command_of(call)
    if "worktree list" not in cmd or "--porcelain" in cmd:
        return {}
    lines = {os.path.normpath(p): (sha, branch or None) for p, sha, branch in _LISTED.findall(call.result or "")}
    return lines if start.path in lines else {}


def _listed(doc: Document, start: Checkout) -> list[str]:
    """Every folder a `git worktree list` of the start's checkout named, besides the start's."""
    return list(dict.fromkeys(p for c in doc.calls for p in _listing(c, start) if p != start.path))


def _canonical_repo(remote: str, mirrors: Mirrors) -> str | None:
    name = repo_of_remote(remote)
    if not name:
        return None
    m = mirrors.named(name)
    return m.name if m and m.name else name


def _remoted(doc: Document, start: Checkout, mirrors: Mirrors) -> list[str]:
    """The folders where a `git push`, `git fetch` or `git pull` printed the start repo's remote and no other, each
    from a call that ran them in that folder alone: a push with nothing to send prints no remote, so a line from a
    call that pushed from two folders, or from one it doesn't say (`git -C $w push`), could be either's."""
    out = []
    for c, here in zip(doc.calls, _shells(doc, start)):
        ran = {d for what, d in rules.folders(command_of(c), here, start.home) if what in _TALKS_TO_A_REMOTE}
        if (
            len(ran) == 1
            and None not in ran
            and {_canonical_repo(r, mirrors) for r in _REMOTE_LINE.findall(c.result or "")} == {start.repo}
        ):
            out += ran
    return list(dict.fromkeys(out))


def _shown(doc: Document, start: Checkout, roots: list[str]) -> dict[str, tuple[str | None, str | None]]:
    """{root: (HEAD, branch)}: what git's own output first showed of each worktree, in the session's order: a `git
    worktree list` of the start's checkout (its HEAD, and its branch or none for a detached one), or a `git status`
    run there, and nowhere else on its line (nor where the line doesn't say: `git -C $w status`), that names one
    branch."""
    out: dict[str, tuple[str | None, str | None]] = {}
    for c, here in zip(doc.calls, _shells(doc, start)):
        for root, seen in _listing(c, start).items():
            if root in roots:
                out.setdefault(root, seen)
        if not c.result or "status" not in (cmd := command_of(c)):
            continue
        ran = [d for what, d in rules.folders(cmd, here, start.home) if what == "git status"]
        names = set(_ON_BRANCH.findall(c.result))
        if _STATUS_SHOWS_BRANCH.search(cmd):
            names |= set(_SHORT_BRANCH.findall(c.result))
        for root in roots:
            if ran and len(names) == 1 and all(d and _under(d, root) for d in ran):
                out.setdefault(root, (None, next(iter(names))))
    return out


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
    all_mirrors = mirrors.all()
    by_lower = {m.name.lower(): m for m in all_mirrors}
    aliased = [(old, by_lower[new.lower()]) for old, new in mirrors.aliases().items() if new.lower() in by_lower]
    parts = path[len(top) :].strip("/").split("/")
    for n in range(1, len(parts) + 1):
        name = parts[n - 1].lower()
        direct = [m for m in all_mirrors if _last(m.name) == name]
        via_alias = [m for old, m in aliased if _last(old) == name and m not in direct]
        if held := [*direct, *via_alias]:
            return f"{top}/{'/'.join(parts[:n])}", held
    return None


def _last(name: str) -> str:
    """A mirror's repo as a folder would be named for it: its name's last part (`router` of `acme/router`, of
    `gitlab.com/group/router`, of `local/<machine>/router`), lowercased."""
    return name.rsplit("/", 1)[-1].lower()


def _held(mirror: Mirror, commit: str, rels: list[str]) -> int:
    """How many of `rels` (files and folders) the repo holds at `commit`."""
    rels = [r for r in rels if r]
    if not rels:
        return 0
    out = mirror.run("cat-file", "--batch-check", input="".join(f"{commit}:{r}\n" for r in rels)).stdout
    return sum(1 for line in out.splitlines() if not line.endswith("missing"))
