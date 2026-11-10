"""A session's snapshot: its repo at the commit it started from, with the
repo's history as it stood then and its dependencies installed. Every task of
the session starts from it (docs/session-analytics.md, E5).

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
"""

from __future__ import annotations

import io
import shlex
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path

from . import toolchain
from .mirror import Mirror
from .sandbox.base import Limits, Provider
from .start import Checkout

# 3: the checkout has `origin` as a remote, its HEAD, and the default branch locally; origin's branches include
# those GitHub deleted since, where the mirror last saw them
RECIPE_VERSION = 3
INSTALL_TIMEOUT = 3600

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


def build_checkout(start: Checkout, started: float, into: Path) -> dict[str, str]:
    """The checkout at `into`: the start commit checked out on its branch,
    `base` tagged there, the other branches as they stood. Returns the tips.

    It is a clone as a developer's is: `origin` a remote (at GitHub, never
    reached: the sandbox has no network) with its HEAD on the default
    branch, and that branch a local one too. Without the remote, git won't
    make a local branch from origin's (`git worktree add <path> <branch>`,
    `git checkout <branch>`); without the local default branch, `git log
    main` exits 128 and whatever was chained after it never runs."""
    mirror = start.mirror
    tips = tips_at(mirror, started)
    default = mirror.default_branch() or "main"
    branch = start.branch or default
    into.mkdir(parents=True, exist_ok=True)
    _git(into, "init", "-q", "-b", branch)
    fill_mirror(mirror, [start.commit, *sorted(set(tips.values()))])
    # Any commit by hash, from a mirror that only advertises its branches.
    upload = "git -c uploadpack.allowAnySHA1InWant=true upload-pack"
    _git(
        into,
        "fetch",
        "-q",
        "--no-tags",
        f"--upload-pack={upload}",
        str(mirror.path),
        start.commit,
        *sorted(set(tips.values())),
        env=mirror.env(),
    )
    for name, tip in tips.items():
        _git(into, "update-ref", f"refs/remotes/origin/{name}", tip)
    _git(into, "remote", "add", "origin", f"https://github.com/{start.repo}.git")
    if default in tips:
        _git(into, "symbolic-ref", "refs/remotes/origin/HEAD", f"refs/remotes/origin/{default}")
    _git(into, "checkout", "-q", "-B", branch, start.commit)
    if default in tips and default != branch:
        _git(into, "branch", "-q", "--track", default, f"origin/{default}")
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


def install_script(path: str, steps: list[str], started: float) -> str:
    """The installs, each allowed to fail on its own, then `start` tagged at
    the tree they leave (a lockfile an install rewrote is part of the start,
    not of a task's work), the index put back at `base`."""
    q = shlex.quote
    lines = [f"{GIT_SYSTEM} || exit 96", f"cd {q(path)} || exit 97"]
    for i, step in enumerate(steps):
        lines.append(
            f'( {step} ) > /tmp/install-{i}.log 2>&1 || echo "[install] step {i} failed: $(tail -c 400 /tmp/install-{i}.log)"'
        )
    when = int(started)
    lines.append(
        f"cd {q(path)} && git add -A && GIT_AUTHOR_DATE='{when} +0000' GIT_COMMITTER_DATE='{when} +0000' "
        "git commit -qm start --allow-empty --no-verify && git tag -f start && git reset -q base"
    )
    return "\n".join(lines)


def session_snapshot(
    provider: Provider, base_image: str, start: Checkout, started: float, labels: dict[str, str] | None = None
) -> tuple[str, dict]:
    """Make the session's snapshot; (its reference, what was installed)."""
    t0 = time.time()
    with tempfile.TemporaryDirectory() as tmp:
        repo = Path(tmp) / "repo"
        build_checkout(start, started, repo)
        steps = toolchain.installs(repo)
        data = _tar(repo)
    box = provider.start(base_image, network=True, limits=Limits(), labels=labels)
    try:
        if start.home:
            box.exec(f"mkdir -p {shlex.quote(start.home)}", timeout=60)
        box.put_tar(start.path, data)
        env = {"HOME": start.home} if start.home else None
        ran = box.exec(install_script(start.path, steps, started), timeout=INSTALL_TIMEOUT, env=env)
        if ran.code != 0:
            raise RuntimeError(f"the session snapshot's setup failed: {(ran.stderr or ran.stdout)[-400:]}")
        ref = box.snapshot()
    finally:
        box.close()
    failed = [line for line in ran.stdout.splitlines() if line.startswith("[install] step")]
    return ref, {"installs": steps, "failed": failed, "seconds": round(time.time() - t0, 1), "recipe": RECIPE_VERSION}
