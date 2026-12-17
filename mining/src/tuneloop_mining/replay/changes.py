#!/usr/bin/env python3
"""The candidate's own changes, for the verifier phase (docs/internal/task-replay.md §5.5). It runs in the cell's sandbox
on the image's python3 (standard library only), for the repo of the task's checkout and each other repo the session
used (AL-223, a study's run: `<other>`, each a checkout of its own repo):

  python3 changes.py record <home> [<other>...]    before the candidate's first run: each worktree's tree and
                                                   each branch's tip, as JSON on stdout (each other repo's under
                                                   `others`)
  python3 changes.py follow <home> <seen> [<other>...]
                                                   after each of its runs: each branch's tip (and where it was
                                                   made) into <seen>, so a branch it deletes later keeps its last
  python3 changes.py pick <home> <record> <out> [<seen>]
                                                   after its last: <out>/agent.patch, <out>/work_dir, a patch
                                                   per place in <out>/patches/ listed in <out>/patches.json, and
                                                   the tree agent.patch is from on stdout
  python3 changes.py changed <home> <record> [<seen>]
                                                   between its runs: how many places `pick` would keep, on
                                                   stdout (whether it has changed anything yet, AL-264)

`pick` reads places as mining's driver reads a session's reference (driver.py `write_patches`), so a run is
compared like with like: each branch, and each worktree with a detached HEAD. A branch ends at the tree of the
worktree that has it (its uncommitted work included), else at its tip. It is diffed from where the candidate's own
commits on it begin (`own_start`, as the driver's): the first commit past those no ref at the record reached, or a
later one, the commit the branch was made at (its own reflog's oldest entry, which a worktree removed and added
again keeps), as a branch made from another the candidate made is. `from` is `start` (its tip at the record),
`made` or `upstream`, and `base` that commit. What a worktree held uncommitted at the record (the session's own
work) is laid over its base, so it is no branch's work.

Each place with changes is kept as a patch of its own (`patch-<n>.patch`), labelled in patches.json as a session's
reference is: its checkout (null for a branch no worktree has), its branch, `from`, `base`, and its files. A whole
session often works in several places, and a run is graded on all of them. The most files changed come first, a
worktree over a branch and then the deeper worktree on a tie, as the driver orders them; that first one is also
agent.patch, where the tests run. So a worktree made from origin/main reads as the candidate's edits alone, and
neither a branch the session left in the sandbox nor a local `main` ahead of `start` is anyone's work. It stages the
worktree agent.patch is from: fail-on-base puts the candidate's tree back from a stash, which holds a new file only
once it is in the index. A branch the candidate deleted is a place still, at the last tip `follow` saw. When a
patch is from a tree no commit holds (its base with starting work laid over it, or with a merge beside it),
`rebuild` is a commit that holds it. The bases and rebuild commits the candidate's sandbox made go into
<out>/bases.bundle, under refs/tuneloop/bases/<n>, for the judge, whose sandbox lacks them.

Each other repo's places are patches too, ranked with the home repo's and numbered with them; each label names the
repo (`owner/name`, as its `origin` does). agent.patch is the home repo's first: the tests are its. An other repo's
bases go in a bundle of its own, `bases.<owner>.<name>.bundle`.

A worktree's tree is what git would commit there, read through a scratch index so the worktree's own is left alone,
without the worktrees inside it, which `git add -A` would take as embedded repositories.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile


def raw(cwd, *args, env=None):
    """What git printed, as it printed it ("" when it failed)."""
    r = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, env=env)
    return r.stdout if r.returncode == 0 else ""


def git(cwd, *args, env=None):
    return raw(cwd, *args, env=env).strip()


def is_repo(home):
    return bool(git(home, "rev-parse", "--git-dir"))


def repo_of(home):
    """The repo a checkout is of, `owner/name`, as its `origin` names it; None without one."""
    m = re.search(r"github\.com[:/]+([^/]+/[^/]+?)(?:\.git)?/?$", git(home, "remote", "get-url", "origin"))
    return m.group(1) if m else None


def common_dir(home):
    return os.path.realpath(os.path.join(home, git(home, "rev-parse", "--git-common-dir")))


def other_repos(home, others):
    """The folders of `others` that are repos of their own: not `home`'s repo, nor one listed before."""
    seen, out = {common_dir(home)} if is_repo(home) else set(), []
    for o in others:
        if is_repo(o) and (d := common_dir(o)) not in seen:
            seen.add(d)
            out.append(o)
    return out


def worktrees(home):
    """{path: the branch it has checked out ("" when detached)} for each worktree of home's repo whose folder is
    there."""
    found, path = {}, None
    for line in git(home, "worktree", "list", "--porcelain").splitlines():
        if line.startswith("worktree "):
            path = line[len("worktree ") :]
            found[path] = ""
        elif line.startswith("branch ") and path:
            found[path] = line[len("branch ") :]
        elif line == "bare" and path:
            found.pop(path, None)
    return {p: b for p, b in found.items() if os.path.isdir(p)}


def branches(home):
    """{ref: its tip} for each local branch."""
    out = git(home, "for-each-ref", "--format=%(refname)%00%(objectname)", "refs/heads")
    return dict(line.split("\0", 1) for line in out.splitlines() if "\0" in line)


def exclusions(path, others):
    """Pathspecs that leave out the worktrees inside `path`."""
    inside = [o for o in others if o.startswith(path.rstrip("/") + "/")]
    return [f":(exclude,literal){os.path.relpath(o, path)}" for o in inside]


def add_all(path, others, env=None):
    git(path, "add", "-A", "--", ".", *exclusions(path, others), env=env)


def tree(path, others):
    """The worktree at `path` as git would commit it, through a scratch index."""
    with tempfile.TemporaryDirectory() as d:
        index = os.path.join(d, "index")
        own = os.path.join(path, git(path, "rev-parse", "--git-path", "index"))
        if os.path.isfile(own):
            # Its stat data, so only what changed is hashed again, and its date: an entry as new as the index is
            # "racy", a file git reads, since a change in that second can leave its stat as it was.
            shutil.copy2(own, index)
        env = {**os.environ, "GIT_INDEX_FILE": index}
        add_all(path, others, env)
        return git(path, "write-tree", env=env)


def made_at(cwd, ref):
    """The commit `ref` was made at: its oldest reflog entry, else where it is now."""
    logged = git(cwd, "log", "-g", "--format=%H", ref, "--").split()
    return logged[-1] if logged else git(cwd, "rev-parse", "-q", "--verify", f"{ref}^{{commit}}")


def tree_of(cwd, commit):
    return git(cwd, "rev-parse", "-q", "--verify", f"{commit}^{{tree}}") if commit else ""


def record(home):
    if not is_repo(home):
        return {"worktrees": {}, "branches": {}}
    held = worktrees(home)
    return {
        "worktrees": {p: tree(p, held) for p in held},
        "heads": {p: git(p, "rev-parse", "-q", "--verify", "HEAD") for p in held},
        "branches": branches(home),
        "refs": sorted(set(git(home, "for-each-ref", "--format=%(objectname)").split())),
    }


def short(ref):
    """A branch's name, from its ref; None when detached."""
    return (ref[len("refs/heads/") :] if ref.startswith("refs/heads/") else ref) or None


EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"


def follow(home, path, others=()):
    """Each branch's tip now, and where a new one was made, kept in `path` ({ref: {tip, made}}) over earlier calls:
    what `pick` reads of a branch the candidate deleted before its last run ended. Each other repo's are kept the
    same way, under `others` ({folder: {ref: {tip, made}}})."""
    try:
        with open(path) as f:
            seen = json.load(f)
    except (OSError, ValueError):
        seen = {}
    _follow(home, seen)
    for o in other_repos(home, others):
        _follow(o, seen.setdefault("others", {}).setdefault(o, {}))
    with open(path, "w") as f:
        json.dump(seen, f)


def _follow(home, seen):
    if is_repo(home):
        for ref, tip in branches(home).items():
            seen.setdefault(ref, {"made": made_at(home, ref) or None})["tip"] = tip


def options(home, stood, seen=None):
    """[{n: files changed, checkout (None: a branch no worktree has), branch, from, base, rebuild, a, b}] for what
    is new or moved: each branch (one deleted since `follow` saw it, at the tip it saw) and each detached worktree,
    diffed from tree `a` (its `base`, with what it merged beside it and what its worktree held uncommitted at the
    record laid over it; `rebuild`, a commit holding `a` when `base` doesn't) to tree `b`."""
    held = worktrees(home)
    outside = set(stood.get("refs") or [*stood["branches"].values(), *(stood.get("heads") or {}).values()])
    places = []  # (git dir to run in, checkout, branch, tip, made, stood)
    now = branches(home)
    for ref, tip in now.items():
        holder = next((p for p, r in held.items() if r == ref), None)
        old = stood["branches"].get(ref)
        places.append((holder or home, holder, ref, tip, None if old else made_at(home, ref) or None, old))
    for ref, s in (seen or {}).items():
        if ref not in now and s.get("tip"):  # deleted: its last tip, and where it was made, as `follow` saw them
            old = stood["branches"].get(ref)
            places.append((home, None, ref, s["tip"], None if old else s.get("made"), old))
    for path, ref in held.items():
        if not ref and (head := git(path, "rev-parse", "-q", "--verify", "HEAD")):
            new = not stood["worktrees"].get(path)
            made = made_at(path, "HEAD") or None if new else None
            places.append((path, path, "", head, made, None if new else (stood.get("heads") or {}).get(path)))
    found = []
    for at, holder, ref, tip, made, old in places:
        base, at_from, beside = own_start(at, tip, made, old, outside)
        plain = tree_of(at, base) if base else EMPTY_TREE
        a = (merged(at, base, beside) or plain) if beside else plain
        then, head = stood["worktrees"].get(holder or ""), (stood.get("heads") or {}).get(holder or "")
        if holder and then and head:
            a = overlay(at, a, then, head)
        rebuild = commit_of(at, a, base) if a and a != plain else None
        b = tree(holder, held) if holder else tree_of(home, tip)
        found.append(
            {
                "checkout": holder,
                "branch": short(ref),
                "from": at_from,
                "base": base,
                "rebuild": rebuild,
                "a": a,
                "b": b,
            }
        )
    return [{**o, "n": len(changed(home, o["a"], o["b"]))} for o in found if o["a"] and o["b"] and o["a"] != o["b"]]


def is_ancestor(cwd, a, b):
    return subprocess.run(["git", "-C", cwd, "merge-base", "--is-ancestor", a, b], capture_output=True).returncode == 0


def own_start(cwd, tip, made, stood, outside):
    """Where the candidate's own commits on `tip` begin, as the driver's `own_start` finds where a run's begin (keep
    the two alike): (that commit, None when every commit is the candidate's; `start`, `made` or `upstream`; the
    commits merged in beside it, on another line, which the base holds merged). Its own
    are those on tip's first-parent line no ref at the record reached (`outside`); the first commit past them is
    where they begin, unless a later one is: the commit the branch was made at (`made`), or a commit from before the
    record a merge of the candidate's took in."""
    nots = "".join(f"^{c}\n" for c in sorted(outside))

    def listed(stdin, *args):
        r = subprocess.run(
            ["git", "-C", cwd, "rev-list", *args, "--ignore-missing", "--stdin"],
            input=stdin,
            capture_output=True,
            text=True,
        )
        return [line for line in r.stdout.splitlines() if line] if r.returncode == 0 else []

    ours = [line.split() for line in listed(f"{tip}\n{nots}", "--first-parent", "--parents")]
    first = (ours[-1][1] if len(ours[-1]) > 1 else None) if ours else tip
    later = [made] if made and made != first else []
    later += [p for c in ours for p in c[2:] if not listed(f"{p}\n{nots}", "-n1")]
    best = first
    for c in later:
        if is_ancestor(cwd, c, tip) and (best is None or is_ancestor(cwd, best, c)):
            best = c
    beside = [c for c in later if best and is_ancestor(cwd, c, tip) and not is_ancestor(cwd, c, best)]
    if best is None or (made and best == made):
        return best, "made", beside
    return best, "start" if best == stood else "upstream", beside


IDENTITY = {
    "GIT_AUTHOR_NAME": "replay",
    "GIT_AUTHOR_EMAIL": "replay@tuneloop",
    "GIT_COMMITTER_NAME": "replay",
    "GIT_COMMITTER_EMAIL": "replay@tuneloop",
}


def commit_of(cwd, tree_, parent):
    """A commit holding `tree_`, on `parent`: what the judge builds a place on when no commit of the candidate's
    holds the tree its patch is from."""
    return git(
        cwd, "commit-tree", tree_, *(["-p", parent] if parent else []), "-m", "rebuild", env={**os.environ, **IDENTITY}
    )


def merged(cwd, base, beside):
    """The tree of commit `base` with each of `beside` merged into it (`git merge-tree`), as the driver's `merged`;
    None when one won't merge cleanly."""
    head, tree_ = base, None
    for c in beside:
        r = subprocess.run(["git", "-C", cwd, "merge-tree", "--write-tree", head, c], capture_output=True, text=True)
        if r.returncode:
            return None
        tree_ = r.stdout.split()[0]
        head = git(cwd, "commit-tree", tree_, "-p", head, "-p", c, "-m", "beside", env={**os.environ, **IDENTITY})
    return tree_


def overlay(cwd, a, then, head):
    """Tree `a` with what a worktree held uncommitted at the record (its tree then against its HEAD then) laid over
    it: each such path as it stood then."""
    left = changed(cwd, f"{head}^{{tree}}", then)
    if not left:
        return a
    with tempfile.TemporaryDirectory() as d:
        env = {**os.environ, "GIT_INDEX_FILE": os.path.join(d, "index")}
        git(cwd, "read-tree", a, env=env)
        was = {}
        for entry in raw(cwd, "--literal-pathspecs", "ls-tree", "-r", "-z", then, "--", *left).split("\0"):
            if entry:
                meta, _, path = entry.partition("\t")
                was[path] = (meta.split(" ")[0], meta.split(" ")[-1])
        info = "".join(f"{was[p][0]} {was[p][1]}\t{p}\0" if p in was else f"0 {'0' * 40}\t{p}\0" for p in left)
        subprocess.run(["git", "-C", cwd, "update-index", "-z", "--index-info"], input=info, text=True, env=env)
        return git(cwd, "write-tree", env=env)


def rank(o):
    """The most files changed first, then a worktree over a branch, then the deeper worktree."""
    return (-o["n"], o["checkout"] is None, -len(o["checkout"] or ""), o["checkout"] or "", o["branch"] or "")


def changed(home, a, b):
    """The paths that differ between two trees, NUL-separated: git's line listing quotes a name beyond ASCII."""
    return [n for n in raw(home, "diff", "--name-only", "-z", "--no-renames", a, b).split("\0") if n]


def repos_of(home, stood, seen=None):
    """[(folder, its record, what `follow` kept of it)]: the home repo, then each other repo `stood["others"]`
    records."""
    seen = seen or {}
    repos = [(home, stood, {k: v for k, v in seen.items() if k != "others"})]
    return repos + [(o, r, (seen.get("others") or {}).get(o)) for o, r in (stood.get("others") or {}).items()]


def places(repos):
    """Each place the candidate changed in `repos` (`repos_of`), as `options` finds it, with its repo, ranked."""
    found = []
    for at, its, its_seen in repos:
        if is_repo(at):
            repo = repo_of(at)
            found += [{**o, "home": at, "repo": repo} for o in options(at, its, its_seen) if o["n"]]
    return sorted(found, key=rank)


def pick(home, stood, out, seen=None):
    """Writes the candidate's patches, the first of the home repo's again as agent.patch, and where that one's work
    is; returns the tree agent.patch is from ("" for none). `seen`: what `follow` kept. `stood["others"]`: each
    other repo's record, whose places are patches too."""
    repos = repos_of(home, stood, seen)
    found = places(repos)
    os.makedirs(os.path.join(out, "patches"), exist_ok=True)
    kept = []
    for i, o in enumerate(found):
        name = f"patch-{i}.patch"
        # the developer's config is in effect
        o["patch"] = raw(o["home"], "diff", "--no-color", "--no-ext-diff", o["a"], o["b"])
        with open(os.path.join(out, "patches", name), "w") as f:
            f.write(o["patch"])
        kept.append(
            {k: o[k] for k in ("repo", "checkout", "branch", "from", "base", "rebuild")}
            | {
                "files": changed(o["home"], o["a"], o["b"]),
                "file": name,
            }
        )
    with open(os.path.join(out, "patches.json"), "w") as f:
        json.dump(kept, f)
    for n, (at, its, _) in enumerate(repos):
        commits = [c for o in found if o["home"] == at for c in (o["base"], o["rebuild"]) if c]
        bundle(at, commits, its, os.path.join(out, "bases.bundle" if n == 0 else bundle_name(repo_of(at) or str(n))))
    patch, where, base = "", home, ""
    if mine := [o for o in found if o["home"] == home]:
        best = mine[0]
        patch, where, base = best["patch"], best["checkout"] or home, best["a"]
        add_all(where, worktrees(home))
    with open(os.path.join(out, "agent.patch"), "w") as f:
        f.write(patch)
    with open(os.path.join(out, "work_dir"), "w") as f:
        f.write(where + "\n")
    return base


def bundle_name(repo):
    """The file an other repo's bases go in, by its `owner/name`."""
    return f"bases.{repo.replace('/', '.')}.bundle"


def bundle(home, bases, stood, path):
    """The bases the candidate made (no ref at the record reached them), with what they need beyond the record, as a
    bundle at `path` under refs/tuneloop/bases/<n>; none when every base was there before."""
    outside = sorted(set(stood.get("refs") or stood["branches"].values()))
    nots = "".join(f"^{c}\n" for c in outside)
    made = []
    for b in dict.fromkeys(bases):
        r = subprocess.run(
            ["git", "-C", home, "rev-list", "-n1", "--ignore-missing", "--stdin"],
            input=f"{b}\n{nots}", capture_output=True, text=True,
        )  # fmt: skip
        if r.stdout.strip():
            made.append(b)
    if not made:
        return
    refs = [f"refs/tuneloop/bases/{i}" for i in range(len(made))]
    for ref, b in zip(refs, made, strict=True):
        git(home, "update-ref", ref, b)
    try:
        subprocess.run(
            ["git", "-C", home, "bundle", "create", path, "--stdin"],
            input="".join(f"{r}\n" for r in refs) + nots, capture_output=True, text=True,
        )  # fmt: skip
    finally:
        for ref in refs:
            git(home, "update-ref", "-d", ref)


def _seen(path):
    """What `follow` kept at `path`; None when it never ran (no run ended, or the candidate's harness made none)."""
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def main(argv):
    if len(argv) >= 3 and argv[1] == "record":
        got = record(argv[2])
        if others := other_repos(argv[2], argv[3:]):
            got["others"] = {o: record(o) for o in others}
        json.dump(got, sys.stdout)
        return 0
    if len(argv) >= 4 and argv[1] == "follow":
        follow(argv[2], argv[3], argv[4:])
        return 0
    if len(argv) in (5, 6) and argv[1] == "pick":
        with open(argv[3]) as f:
            stood = json.load(f)
        print(pick(argv[2], stood, argv[4], _seen(argv[5]) if len(argv) == 6 else None))
        return 0
    if len(argv) in (4, 5) and argv[1] == "changed":
        with open(argv[3]) as f:
            stood = json.load(f)
        print(len(places(repos_of(argv[2], stood, _seen(argv[4]) if len(argv) == 5 else None))))
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
