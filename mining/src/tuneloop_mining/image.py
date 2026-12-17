"""A session's snapshot: its repo at the commit it started from, with the
repo's history as it stood then and its dependencies installed. Every task of
the session starts from it (docs/internal/session-analytics.md, E5).

The checkout is built here, from the organization's mirror, and goes into the
sandbox as a tar, so no GitHub token ever enters a sandbox. Its history holds
the start commit and every branch where it stood when the session started, as
`origin/<branch>`, and nothing later: a task must not find its own future in
`git log`. Commits a replay needs from after that (a pull the session made, a
commit its reads show it moved to) go in for each task as a pack
(`needs_pack`), never later than the task.

Then the repo's own install commands run (`toolchain.py`), the one step with
network, and the tree they leave is tagged `start` over `base` (the commit),
as enterprise's recipe tags it.

On a provider that builds its snapshots (`snapshots_by_build`: Docker's
BuildKit, AL-285) the same steps are one Dockerfile, from the base image, whose
context holds each checkout's tar and each install script; elsewhere they run
in a sandbox, which is then snapshotted.
"""

from __future__ import annotations

import io
import os
import re
import shlex
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path

from . import toolchain
from .mirror import Mirror, fill_mirror, remote_url
from .sandbox.base import KIND, Limits, Provider
from .start import Checkout

# 3: the checkout has `origin` as a remote, its HEAD, and the default branch locally; origin's branches include
# those GitHub deleted since, where the mirror last saw them
RECIPE_VERSION = 3
INSTALL_TIMEOUT = 3600
BUILD_EXTRA_S = 1800  # a build's, beyond its installs' own limits: laying the checkouts in, the worktrees, the save
SNAPSHOT_MOUNT = "/tmp/tuneloop-snapshot"  # where a build's RUN steps find its context's files
# In BuildKit's plain progress: a RUN step that runs an install script, and a line of a step's output.
_INSTALL_STEP = re.compile(r"^#(\d+) \[[^\]]*\] RUN .*?source=(install-\d+\.sh)")
_FAILED_STEP = re.compile(r"^#(\d+) \d+(?:\.\d+)? (\[install\] step \d+ failed: .*)$")

# Written first, into the session's snapshot, so every sandbox made from it has
# it whatever the base image: an identity for the commits a replay makes (the
# session's own, `start`), and every checkout trusted, since a tar unpacked as
# root keeps its files' owners.
GIT_SYSTEM = (
    "git config --system user.name replay && git config --system user.email replay@tuneloop "
    "&& git config --system advice.detachedHead false && git config --system --add safe.directory '*'"
)


def _git(repo: Path, *args: str, env: dict | None = None, check: bool = True) -> str:
    r = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, env=env)
    if check and r.returncode:
        raise RuntimeError(f"git {args[0]} failed: {r.stderr.strip()[:300]}")
    return r.stdout.strip()


def tips_at(mirror: Mirror, started: float) -> dict[str, str]:
    """Each branch where it stood when the session started, one GitHub
    deleted since included (`Mirror.branches`, which picks a reused name's
    pull request by the start); a branch made later is left out."""
    out = {}
    for branch, ref in mirror.branches(started).items():
        tip = mirror.git("rev-list", "-1", "--first-parent", f"--before={int(started)}", ref).strip()
        if tip:
            out[branch] = tip
    return out


def build_checkout(start: Checkout, started: float, into: Path, extra: list[str] = ()) -> dict[str, str]:
    """The checkout at `into`: the start commit checked out on its branch,
    `base` tagged there, the other branches as they stood, and the objects
    of `extra` (its worktrees' commits, which no branch may reach yet).
    Returns the tips.

    It is a clone as a developer's is: `origin` a remote (where the repo's
    mirror says, `mirror.remote_url`; never reached: the sandbox has no
    network) with its HEAD on the default branch, and that branch a local
    one too. Without the remote, git won't make a local branch from
    origin's (`git worktree add <path> <branch>`, `git checkout <branch>`);
    without the local default branch, `git log main` exits 128 and whatever
    was chained after it never runs. A repo that had no remote (an
    import's) has none here either, and its branches are local ones."""
    mirror = start.mirror
    tips = tips_at(mirror, started)
    default = mirror.default_branch() or "main"
    branch = start.branch or default
    url = remote_url(start.repo)
    into.mkdir(parents=True, exist_ok=True)
    _git(into, "init", "-q", "-b", branch)
    wanted = list(dict.fromkeys([start.commit, *sorted(set(tips.values())), *extra]))
    fill_mirror(mirror, wanted)
    # Any commit by hash, from a mirror that only advertises its branches.
    upload = "git -c uploadpack.allowAnySHA1InWant=true upload-pack"
    _git(into, "fetch", "-q", "--no-tags", f"--upload-pack={upload}", str(mirror.path), *wanted, env=mirror.env())
    if url:
        for name, tip in tips.items():
            _git(into, "update-ref", f"refs/remotes/origin/{name}", tip)
        _git(into, "remote", "add", "origin", url)
        if default in tips:
            _git(into, "symbolic-ref", "refs/remotes/origin/HEAD", f"refs/remotes/origin/{default}")
    _git(into, "checkout", "-q", "-B", branch, start.commit)
    if url and default in tips and default != branch:
        _git(into, "branch", "-q", "--track", default, f"origin/{default}")
    if not url:
        # A repo with no remote (an import's `local/…`): its branches are the developer's own, as they had them.
        for name, tip in tips.items():
            if name != branch:
                _git(into, "update-ref", f"refs/heads/{name}", tip)
    _git(into, "tag", "-f", "base", start.commit)
    return tips


def _tar(directory: Path) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for path in sorted(directory.iterdir()):
            tar.add(path, arcname=path.name)
    return buf.getvalue()


def checkout_tar(start: Checkout, started: float) -> bytes:
    with tempfile.TemporaryDirectory() as tmp:
        build_checkout(start, started, Path(tmp) / "repo")
        return _tar(Path(tmp) / "repo")


def needs_pack(mirror: Mirror, needs: list[str], have: list[str]) -> bytes:
    """The objects of `needs` that `have` doesn't reach, as a pack for the
    sandbox's `git index-pack`. Empty when there are none."""
    objects = subprocess.run(
        ["git", "-C", str(mirror.path), "rev-list", "--objects", *needs, "--not", *have],
        capture_output=True,
        text=True,
        env=mirror.env(),
    )
    if objects.returncode or not objects.stdout.strip():
        return b""
    pack = subprocess.run(
        ["git", "-C", str(mirror.path), "pack-objects", "--stdout", "-q"],
        input=objects.stdout.encode(),
        capture_output=True,
        env=mirror.env(),
    )
    if pack.returncode:
        raise RuntimeError(f"git pack-objects failed: {pack.stderr.decode(errors='replace')[:300]}")
    return pack.stdout


def install_script(path: str, steps: list[str], started: float, tag: bool = True, inside: list[str] = ()) -> str:
    """The installs, each allowed to fail on its own, then `start` tagged at
    the tree they leave (a lockfile an install rewrote is part of the start,
    not of a task's work), the index put back at `base`. Not with `tag`
    false (a worktree of the start's: its repo's tags are the start's). The
    checkouts `inside` its folder that git doesn't ignore are left out of the
    tag: `git add -A` would take each for an embedded repository. An ignored
    one isn't added anyway, and excluding it makes `git add` exit 1 (its
    "paths are ignored" advice), so the script asks git which are ignored."""
    q = shlex.quote
    lines = [f"{GIT_SYSTEM} || exit 96", f"cd {q(path)} || exit 97"]
    for i, step in enumerate(steps):
        lines.append(
            f"( {step} ) > /tmp/install-{i}.log 2>&1 "
            f"|| echo \"[install] step {i} failed: $(tail -c 400 /tmp/install-{i}.log | tr '\\n' ' ')\""
        )
    when = int(started)
    add = "git add -A"
    if inside:
        rels = [os.path.relpath(p, path) for p in inside]
        add = (
            "set --"
            + "".join(
                f' && {{ git check-ignore -q -- {q(r)} || set -- "$@" {q(f":(exclude,literal){r}")}; }}' for r in rels
            )
            + ' && git add -A -- . "$@"'
        )
    if tag:
        lines.append(
            f"cd {q(path)} && {add} && GIT_AUTHOR_DATE='{when} +0000' GIT_COMMITTER_DATE='{when} +0000' "
            "git commit -qm start --allow-empty --no-verify && git tag -f start && git reset -q base"
        )
    return "\n".join(lines)


def worktree_add(start: Checkout, worktree: Checkout) -> str:
    """The command that makes a worktree of the start's checkout (`Checkout.worktree`): on its branch at its commit,
    or detached when it had none, or had the start's own (which git checks out in one worktree only)."""
    q = shlex.quote
    on = f"-B {q(worktree.branch)}" if worktree.branch and worktree.branch != start.branch else "--detach"
    return f"git -C {q(start.path)} worktree add -q {on} {q(worktree.path)} {worktree.commit}"


def _files_at(repo: Path, commit: str, into: Path) -> Path:
    """The files of `repo` at `commit`, laid out at `into`, for what installs they need (`toolchain.installs`)."""
    data = subprocess.run(["git", "-C", str(repo), "archive", commit], capture_output=True, check=True).stdout
    into.mkdir(parents=True)
    tarfile.open(fileobj=io.BytesIO(data)).extractall(into, filter="tar")
    return into


def session_snapshot(
    provider: Provider,
    base_image: str,
    start: Checkout,
    started: float,
    labels: dict[str, str] | None = None,
    others: list[Checkout] = (),
    scripts: dict[str, str] | None = None,
) -> tuple[str, dict]:
    """Make the session's snapshot; (its reference, what was installed). `others` are the other repos the session
    used (`start.others`), each a checkout at its own path, made as the start's is, and the worktrees of the start's
    repo it used (`Checkout.worktree`), each made from the start's checkout once that is in. Their installs run
    first, so the start's toolchain (a node or rust version set for the whole image) is the one left. A repo with a
    script in the organization's sandbox recipe (`scripts`, AL-283) runs it, as one step; the others install by
    `toolchain.installs`. Built, on a provider that builds its snapshots (`snapshots_by_build`); else in a sandbox,
    snapshotted."""

    def installs(c: Checkout, files: Path) -> list[str]:
        return [scripts[c.repo]] if scripts and c.repo in scripts else toolchain.installs(files)

    t0 = time.time()
    clones, worktrees = [c for c in others if not c.worktree], [c for c in others if c.worktree]
    labels = {**(labels or {}), KIND: "session-snapshot"}
    built = []  # (checkout, its installs, its tar; None for a worktree)
    with tempfile.TemporaryDirectory() as tmp:
        for i, c in enumerate(clones):
            repo = Path(tmp) / f"repo-{i}"
            build_checkout(c, started, repo)
            built.append((c, installs(c, repo), _tar(repo)))
        repo = Path(tmp) / "start"
        build_checkout(start, started, repo, extra=[w.commit for w in worktrees])
        own = (start, installs(start, repo), _tar(repo))
        for i, w in enumerate(worktrees):
            built.append((w, installs(w, _files_at(repo, w.commit, Path(tmp) / f"worktree-{i}")), None))
        built.append(own)
        if getattr(provider, "snapshots_by_build", False):
            ref, failed = _built(provider, base_image, start, started, built, worktrees, labels, Path(tmp) / "context")
    if not getattr(provider, "snapshots_by_build", False):
        ref, failed = _in_a_sandbox(provider, base_image, start, started, built, worktrees, labels)
    return ref, {
        "installs": built[-1][1],
        "failed": failed,
        "seconds": round(time.time() - t0, 1),
        "recipe": RECIPE_VERSION,
        "checkouts": [{"path": c.path, "repo": c.repo, "commit": c.commit} for c in [start, *others]],
    }


def _inside(c: Checkout, built: list) -> list[str]:
    """The other checkouts inside `c`'s folder, which its `start` tag leaves out (`install_script`)."""
    return [o.path for o, _, _ in built if o.path != c.path and o.path.startswith(c.path.rstrip("/") + "/")]


def _built(provider, base_image, start, started, built, worktrees, labels, context: Path) -> tuple[str, list[str]]:
    """The snapshot as one build from the base image: the checkouts' tars and the install scripts in its context,
    each read through a bind mount, so none of them is in the image. The installs run every time (no build cache):
    their network answers now. A failed install step, which the script lets fail, is read from the build's log."""
    q = shlex.quote
    context.mkdir()
    lines = [f"FROM {base_image}"]
    if start.home:
        lines.append(f"RUN mkdir -p {q(start.home)}")
    laid = sorted((b for b in built if b[2] is not None), key=lambda b: len(b[0].path))  # a repo inside another's after
    for i, (c, _, data) in enumerate(laid):
        name = f"checkout-{i}.tar"
        (context / name).write_bytes(data)
        lines.append(
            f"RUN --mount=type=bind,source={name},target={SNAPSHOT_MOUNT}/{name} "
            f"mkdir -p {q(c.path)} && tar -xf {SNAPSHOT_MOUNT}/{name} -C {q(c.path)}"
        )
    if worktrees:
        lines.append(f"RUN {GIT_SYSTEM}")  # the start's checkout trusted, as the tar keeps its files' owners
        lines += [f"RUN {worktree_add(start, w)}" for w in worktrees]
    home = f"HOME={q(start.home)} " if start.home else ""
    whose = {}  # each install script's checkout, as its failed steps are said
    for i, (c, steps, data) in enumerate(built):
        name = f"install-{i}.sh"
        (context / name).write_text(
            install_script(c.path, steps, started, tag=data is not None, inside=_inside(c, built))
        )
        whose[name] = "" if c is start else f"{c.path}: "
        lines.append(
            f"RUN --mount=type=bind,source={name},target={SNAPSHOT_MOUNT}/{name} "
            f"{home}timeout -s KILL {INSTALL_TIMEOUT} bash {SNAPSHOT_MOUNT}/{name}"
        )
    got = provider.build(
        "\n".join(lines) + "\n",
        args={},
        labels=labels,
        context=context,
        cache=False,
        timeout=INSTALL_TIMEOUT * len(built) + BUILD_EXTRA_S,
    )
    return got.ref, failed_steps(got.log, whose)


def failed_steps(log: str, whose: dict[str, str]) -> list[str]:
    """The install steps that failed, from a build's plain progress: each RUN step by the install script it runs,
    each `[install] step N failed` line of its output said with that script's checkout (`whose`)."""
    steps, out = {}, []
    for line in log.splitlines():
        if m := _INSTALL_STEP.match(line):
            steps[m.group(1)] = m.group(2)
        elif (m := _FAILED_STEP.match(line)) and m.group(1) in steps:
            out.append(whose.get(steps[m.group(1)], "") + m.group(2))
    return out


def _in_a_sandbox(provider, base_image, start, started, built, worktrees, labels) -> tuple[str, list[str]]:
    box = provider.start(base_image, network=True, limits=Limits(), labels=labels)
    failed = []
    try:
        if start.home:
            box.exec(f"mkdir -p {shlex.quote(start.home)}", timeout=60)
        laid = [b for b in built if b[2] is not None]
        for c, _, data in sorted(laid, key=lambda b: len(b[0].path)):  # a repo inside another's folder goes in after
            box.put_tar(c.path, data)
        if worktrees:
            box.exec(GIT_SYSTEM, timeout=60)  # the start's checkout trusted, as the tar keeps its files' owners
        for w in worktrees:
            ran = box.exec(worktree_add(start, w), timeout=600)
            if ran.code != 0:
                raise RuntimeError(f"the session snapshot's worktree {w.path} could not be made: {ran.stderr[-400:]}")
        env = {"HOME": start.home} if start.home else None
        for c, steps, data in built:
            script = install_script(c.path, steps, started, tag=data is not None, inside=_inside(c, built))
            ran = box.exec(script, timeout=INSTALL_TIMEOUT, env=env)
            if ran.code != 0:
                raise RuntimeError(
                    f"the session snapshot's setup failed in {c.path}: {(ran.stderr or ran.stdout)[-400:]}"
                )
            lines = [line for line in ran.stdout.splitlines() if line.startswith("[install] step")]
            failed += lines if c is start else [f"{c.path}: {line}" for line in lines]
        ref = box.snapshot()
    finally:
        box.close()
    return ref, failed
