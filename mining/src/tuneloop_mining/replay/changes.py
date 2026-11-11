#!/usr/bin/env python3
"""The candidate's own changes, for the verifier phase (docs/task-replay.md §5.5). It runs in the cell's sandbox
on the image's python3 (standard library only), for the repo of the task's checkout:

  python3 changes.py record <home>                 before the candidate's first run: each worktree's tree and
                                                   each branch's tip, as JSON on stdout
  python3 changes.py pick <home> <record> <out>    after its last: <out>/agent.patch, <out>/work_dir, a patch
                                                   per place in <out>/patches/ listed in <out>/patches.json, and
                                                   the tree agent.patch is from on stdout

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
once it is in the index. The bases the candidate made (a stacked branch's) go into <out>/bases.bundle, under
refs/tuneloop/bases/<n>, for the judge, whose sandbox lacks the candidate's commits.

A worktree's tree is what git would commit there, read through a scratch index so the worktree's own is left alone,
without the worktrees inside it, which `git add -A` would take as embedded repositories.
"""

from __future__ import annotations

import json
import os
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
            shutil.copyfile(own, index)  # its stat data: only what changed is hashed again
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


def options(home, stood):
    """[{n: files changed, checkout (None: a branch no worktree has), branch, from, base, a, b}] for what is new or
    moved: each branch and each detached worktree, diffed from tree `a` (its `base` with what its worktree held
    uncommitted at the record laid over it) to tree `b`."""
    held = worktrees(home)
    outside = set(stood.get("refs") or [*stood["branches"].values(), *(stood.get("heads") or {}).values()])
    places = []  # (git dir to run in, checkout, branch, tip, made, stood)
    for ref, tip in branches(home).items():
        holder = next((p for p, r in held.items() if r == ref), None)
        old = stood["branches"].get(ref)
        places.append((holder or home, holder, ref, tip, None if old else made_at(home, ref) or None, old))
    for path, ref in held.items():
        if not ref and (head := git(path, "rev-parse", "-q", "--verify", "HEAD")):
            new = not stood["worktrees"].get(path)
            made = made_at(path, "HEAD") or None if new else None
            places.append((path, path, "", head, made, None if new else (stood.get("heads") or {}).get(path)))
    found = []
    for at, holder, ref, tip, made, old in places:
        base, at_from = own_start(at, tip, made, old, outside)
        a = tree_of(at, base) if base else EMPTY_TREE
        then, head = stood["worktrees"].get(holder or ""), (stood.get("heads") or {}).get(holder or "")
        if holder and then and head:
            a = overlay(at, a, then, head)
        b = tree(holder, held) if holder else tree_of(home, tip)
        found.append({"checkout": holder, "branch": short(ref), "from": at_from, "base": base, "a": a, "b": b})
    return [{**o, "n": len(changed(home, o["a"], o["b"]))} for o in found if o["a"] and o["b"] and o["a"] != o["b"]]


def is_ancestor(cwd, a, b):
    return subprocess.run(["git", "-C", cwd, "merge-base", "--is-ancestor", a, b], capture_output=True).returncode == 0


def own_start(cwd, tip, made, stood, outside):
    """Where the candidate's own commits on `tip` begin, as the driver's `own_start` finds where a run's begin (keep
    the two alike): (that commit, None when every commit is the candidate's; `start`, `made` or `upstream`). Its own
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
    if best is None or (made and best == made):
        return best, "made"
    return best, "start" if best == stood else "upstream"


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


def pick(home, stood, out):
    """Writes the candidate's patches, the first of them again as agent.patch, and where that one's work is; returns
    the tree agent.patch is from ("" for none)."""
    found = sorted((o for o in options(home, stood) if o["n"]), key=rank) if is_repo(home) else []
    os.makedirs(os.path.join(out, "patches"), exist_ok=True)
    kept = []
    for i, o in enumerate(found):
        name = f"patch-{i}.patch"
        # the developer's config is in effect
        o["patch"] = raw(home, "diff", "--no-color", "--no-ext-diff", o["a"], o["b"])
        with open(os.path.join(out, "patches", name), "w") as f:
            f.write(o["patch"])
        kept.append(
            {k: o[k] for k in ("checkout", "branch", "from", "base")}
            | {
                "files": changed(home, o["a"], o["b"]),
                "file": name,
            }
        )
    with open(os.path.join(out, "patches.json"), "w") as f:
        json.dump(kept, f)
    bundle(home, [o["base"] for o in found if o["base"]], stood, os.path.join(out, "bases.bundle"))
    patch, where, base = "", home, ""
    if found:
        best = found[0]
        patch, where, base = best["patch"], best["checkout"] or home, best["a"]
        add_all(where, worktrees(home))
    with open(os.path.join(out, "agent.patch"), "w") as f:
        f.write(patch)
    with open(os.path.join(out, "work_dir"), "w") as f:
        f.write(where + "\n")
    return base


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


def main(argv):
    if len(argv) == 3 and argv[1] == "record":
        json.dump(record(argv[2]), sys.stdout)
        return 0
    if len(argv) == 5 and argv[1] == "pick":
        with open(argv[3]) as f:
            stood = json.load(f)
        print(pick(argv[2], stood, argv[4]))
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
