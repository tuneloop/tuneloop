#!/usr/bin/env python3
"""The candidate's own changes, for the verifier phase (docs/task-replay.md §5.5). It runs in the cell's sandbox
on the image's python3 (standard library only), for the repo of the task's checkout:

  python3 changes.py record <home>                 before the candidate's first run: each worktree's tree and
                                                   each branch's tip, as JSON on stdout
  python3 changes.py pick <home> <record> <out>    after its last: <out>/agent.patch, <out>/work_dir, a patch
                                                   per place in <out>/patches/ listed in <out>/patches.json, and
                                                   the tree agent.patch is from on stdout

`pick` looks only at what is new or moved since the record, each from where it stood:

  a worktree there at the record   from its tree then (`start`, its HEAD then the base)
  a new worktree                   from the commit it was made at (its HEAD's oldest reflog entry), as mining's
                                   driver diffs a worktree the task made (`made`)
  a moved branch                   from its old tip (`start`)
  a new branch                     from the commit it was made at (`made`)
  (a branch a worktree has checked out is that worktree's)

Each place with changes is kept as a patch of its own (`patch-<n>.patch`), labelled in patches.json as a session's
reference is: its checkout (null for a branch no worktree has), its branch, what it was diffed from (`start` or
`made`) and the commit there (`base`), and its files. A whole session often works in several places, and a run is
graded on all of them. The most files changed come first, a worktree over a branch and then the deeper worktree on
a tie, as the driver picks the reference's checkout; that first one is also agent.patch, where the tests run. So a
worktree made from origin/main reads as the candidate's edits alone, and neither a branch the session left in the
sandbox nor a local `main` ahead of `start` is anyone's work. It stages the worktree agent.patch is from:
fail-on-base puts the candidate's tree back from a stash, which holds a new file only once it is in the index.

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
    }


def short(ref):
    """A branch's name, from its ref; None when detached."""
    return (ref[len("refs/heads/") :] if ref.startswith("refs/heads/") else ref) or None


def options(home, stood):
    """[{n: files changed, checkout (None: a branch no worktree has), branch, from, base, a, b}] for what is new or
    moved: each place, diffed from tree `a` (where it stood, `start`, or the commit it was made at, `made`; `base`
    the commit there) to tree `b`."""
    held = worktrees(home)
    found = []
    for path, ref in held.items():
        if stood["worktrees"].get(path):
            at, base, a = "start", (stood.get("heads") or {}).get(path) or None, stood["worktrees"][path]
        else:
            at, base = "made", made_at(path, "HEAD") or None
            a = tree_of(path, base)
        found.append({"checkout": path, "branch": short(ref), "from": at, "base": base, "a": a, "b": tree(path, held)})
    for ref, tip in branches(home).items():
        if ref in held.values():
            continue
        old = stood["branches"].get(ref)
        at, base = ("start", old) if old else ("made", made_at(home, ref) or None)
        found.append(
            {
                "checkout": None,
                "branch": short(ref),
                "from": at,
                "base": base,
                "a": tree_of(home, base),
                "b": tree_of(home, tip),
            }
        )
    return [{**o, "n": len(changed(home, o["a"], o["b"]))} for o in found if o["a"] and o["b"] and o["a"] != o["b"]]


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
