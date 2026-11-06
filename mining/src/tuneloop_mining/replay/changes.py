#!/usr/bin/env python3
"""The candidate's own changes, for the verifier phase (docs/task-replay.md §5.5). It runs in the cell's sandbox
on the image's python3 (standard library only), for the repo of the task's checkout:

  python3 changes.py record <home>                 before the candidate's first run: each worktree's tree and
                                                   each branch's tip, as JSON on stdout
  python3 changes.py pick <home> <record> <out>    after its last: <out>/agent.patch and <out>/work_dir, and the
                                                   tree the patch is from on stdout

`pick` looks only at what is new or moved since the record, each from where it stood:

  a worktree there at the record   from its tree then
  a new worktree                   from the commit it was made at (its HEAD's oldest reflog entry), as mining's
                                   driver diffs a worktree the task made
  a moved branch                   from its old tip
  a new branch                     from the commit it was made at
  (a branch a worktree has checked out is that worktree's)

Of those it keeps the one with the most files changed, a worktree over a branch and then the deeper worktree on a
tie, as the driver picks the reference's checkout. So a worktree made from origin/main reads as the candidate's
edits alone, and neither a branch the session left in the sandbox nor a local `main` ahead of `start` is anyone's
work. It stages the worktree it keeps: fail-on-base puts the candidate's tree back from a stash, which holds a new
file only once it is in the index.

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
    return {"worktrees": {p: tree(p, held) for p in held}, "branches": branches(home)}


def options(home, stood):
    """[(files changed, where (None: a branch no worktree has), from, to)] for what is new or moved."""
    held = worktrees(home)
    found = []
    for path in held:
        found.append((path, stood["worktrees"].get(path) or tree_of(path, made_at(path, "HEAD")), tree(path, held)))
    for ref, tip in branches(home).items():
        if ref in held.values():
            continue
        found.append((None, tree_of(home, stood["branches"].get(ref) or made_at(home, ref)), tree_of(home, tip)))
    return [(len(changed(home, a, b)), where, a, b) for where, a, b in found if a and b and a != b]


def changed(home, a, b):
    """The paths that differ between two trees, NUL-separated: git's line listing quotes a name beyond ASCII."""
    return [n for n in raw(home, "diff", "--name-only", "-z", "--no-renames", a, b).split("\0") if n]


def pick(home, stood, out):
    """Writes the candidate's patch and where its work is; returns the tree the patch is from ("" for none)."""
    found = options(home, stood) if is_repo(home) else []
    best = max(found, key=lambda o: (o[0], o[1] is not None, len(o[1] or "")), default=None)
    patch, where, base = "", home, ""
    if best and best[0]:
        _, held, base, now = best
        patch = raw(home, "diff", "--no-color", "--no-ext-diff", base, now)  # the developer's config is in effect
        where = held or home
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
