"""An organization's sandbox recipe (docs/sandbox-images.md, AL-283): a Dockerfile for its sandbox image, built from
the organization's base image (`BASE`), and an install script per repo, which a session snapshot runs at the
session's commit in place of `toolchain.installs`. Versioned in `sandbox_recipes` (migration 064): the recipe agent
writes a version, or a person saves one, and the mining worker claims it, builds it and checks it.

  build   the Dockerfile with each repo it reads (`RUN --mount=type=bind,from=<context_name(repo)>`) as a named
          build context: the repo's files at `read_at`, the commit the recipe was written from, with no .git
  check   each repo's script, in a fresh sandbox of the image with the network, from the root of a checkout of the
          repo at `read_at` (built as a session's is, `image.build_checkout`): it passes when the script exits 0

The checks are the host's, not the agent's: what the agent installed while it explored and didn't write down still
works in its own sandbox. A version whose Dockerfile changes nothing in the base image (`ARG BASE`, `FROM ${BASE}`
and nothing else: the organization's own image already has what its repos need) is neither built nor checked; its
image is the base itself, and a session snapshot's installs, which record a failed step, are its backstop. The latest version that built and passed for an organization's provider and base image is
its current one (`current`).
"""

from __future__ import annotations

import json
import re
import shlex
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from .image import GIT_SYSTEM, INSTALL_TIMEOUT, _files_at, _tar, build_checkout
from .mirror import Mirror, fill_mirror
from .sandbox import Limits, Provider, SandboxError
from .sandbox.base import KIND
from .start import Checkout

CHECK_ROOT = "/tmp/tuneloop-recipe-check"
CHECK_LOG = 4000  # characters of a check's log kept, its end
BUILD_TIMEOUT = 2 * 3600
LEASE_S = BUILD_TIMEOUT + INSTALL_TIMEOUT  # a version's build, then its repos' checks (each within INSTALL_TIMEOUT)
ATTEMPTS = 3


@dataclass
class Recipe:
    org_id: str
    version: int
    dockerfile: str
    installs: dict[str, str]  # {repo: its install script}
    read_at: dict[str, str]  # {repo: the commit the recipe was written from}
    provider: str
    base_image: str
    attempts: int = 0


@dataclass
class Outcome:
    image_ref: str | None
    checks: dict[str, dict] = field(default_factory=dict)  # {repo: {ok, log}}
    error: str | None = None


@dataclass(frozen=True)
class Current:
    version: int
    image_ref: str
    installs: dict[str, str]


def context_name(repo: str) -> str:
    """A repo's build context's name: its mirror's name as BuildKit takes one (lowercase, no `/`)."""
    return re.sub(r"[^a-z0-9._-]+", "-", repo.lower()).strip("-")


_INSTRUCTION = re.compile(r"^\s*([A-Za-z]+)\b")


def changes_the_image(dockerfile: str) -> bool:
    """Whether a Dockerfile does more than name its base: any instruction but `ARG` and `FROM`."""
    for line in dockerfile.splitlines():
        if line.strip().startswith("#"):
            continue
        if (m := _INSTRUCTION.match(line)) and m.group(1).upper() not in ("ARG", "FROM"):
            return True
    return False


def build_and_check(
    provider: Provider, r: Recipe, mirror_of: Callable[[str], Mirror], started: float | None = None
) -> Outcome:
    """Build `r`, then check each repo's script on the image; the outcome, the reason it failed among it. One that
    changes nothing in the image is the base, unbuilt and unchecked."""
    if not changes_the_image(r.dockerfile):
        return Outcome(r.base_image, {}, None)
    labels = {"tuneloop.dev/org": r.org_id}
    with tempfile.TemporaryDirectory() as tmp:
        contexts = {}
        for repo, commit in sorted(r.read_at.items()):
            name = context_name(repo)
            if f"from={name}" not in r.dockerfile:
                continue  # a context the Dockerfile doesn't read is never sent
            m = mirror_of(repo)
            fill_mirror(m, [commit])
            contexts[name] = _files_at(m.path, commit, Path(tmp) / name)
        try:
            built = provider.build(
                r.dockerfile,
                args={"BASE": r.base_image},
                labels={**labels, KIND: "org-image"},
                contexts=contexts,
                cache=True,
                timeout=BUILD_TIMEOUT,
            )
        except SandboxError as e:
            return Outcome(None, {}, str(e)[:2000])
    checks = {repo: _check(provider, r, repo, mirror_of(repo), built.ref, started) for repo in sorted(r.installs)}
    failed = [repo for repo, c in checks.items() if not c["ok"]]
    error = f"{', '.join(failed)}'s install script failed its check" if failed else None
    return Outcome(built.ref, checks, error)


def _check(provider: Provider, r: Recipe, repo: str, m: Mirror, image_ref: str, started: float | None) -> dict:
    name = context_name(repo)
    path = f"{CHECK_ROOT}/{name}"
    commit = r.read_at.get(repo)
    if commit is None:
        return {"ok": False, "log": "the recipe says no commit it was written from for this repo"}
    with tempfile.TemporaryDirectory() as tmp:
        checkout = Checkout(
            path=path, cwd=path, repo=repo, commit=commit, branch=m.default_branch(), home=None,
            how="the recipe's check", guessed=False, mirror=m,
        )  # fmt: skip
        build_checkout(checkout, started or time.time(), Path(tmp) / "repo")
        tar = _tar(Path(tmp) / "repo")
    sb = provider.start(
        image_ref, network=True, limits=Limits(timeout_s=INSTALL_TIMEOUT + 600),
        labels={"tuneloop.dev/org": r.org_id, KIND: "recipe-check"},
    )  # fmt: skip
    try:
        sb.put_tar(path, tar)
        sb.put(f"{CHECK_ROOT}/{name}.sh", r.installs[repo].encode())
        sb.exec(GIT_SYSTEM, timeout=60)
        ran = sb.exec(f"cd {shlex.quote(path)} && bash {CHECK_ROOT}/{name}.sh", timeout=INSTALL_TIMEOUT)
    finally:
        sb.close()
    log = (ran.stdout + ran.stderr)[-CHECK_LOG:]
    if ran.code is None:
        return {"ok": False, "log": f"it ran past {INSTALL_TIMEOUT} s\n{log}"}
    return {"ok": ran.code == 0, "log": log}


# -- versions ---------------------------------------------------------------------------------------


def save(
    conn,
    org_id: str,
    *,
    dockerfile: str,
    installs: dict[str, str],
    read_at: dict[str, str],
    written_by: str,
    provider: str,
    base_image: str,
    notes: dict | None = None,
    round: int | None = None,
) -> int:
    """A new version, queued to be built: its number. `round`: an agent's try (`recipe_job.ROUNDS`)."""
    (version,) = conn.execute(
        "insert into sandbox_recipes (org_id, version, dockerfile, installs, read_at, written_by, notes, provider, "
        "base_image, round) select %(o)s, coalesce(max(version), 0) + 1, %(df)s, %(i)s, %(r)s, %(w)s, %(n)s, %(p)s, "
        "%(b)s, %(round)s from sandbox_recipes where org_id = %(o)s returning version",
        {
            "o": org_id, "df": dockerfile, "i": json.dumps(installs), "r": json.dumps(read_at), "w": written_by,
            "n": json.dumps(notes) if notes is not None else None, "p": provider, "b": base_image, "round": round,
        },
    ).fetchone()  # fmt: skip
    return version


def claim(conn, lease_s: float = LEASE_S, cap: int = ATTEMPTS) -> Recipe | None:
    """The oldest version queued, or whose worker's lease lapsed with attempts left, claimed."""
    row = conn.execute(
        "update sandbox_recipes s set status = 'running', claimed_at = now(), attempts = s.attempts + 1 "
        "where (s.org_id, s.version) = (select org_id, version from sandbox_recipes "
        "where attempts < %(cap)s and (status = 'queued' or (status = 'running' "
        "and claimed_at <= now() - make_interval(secs => %(lease)s))) "
        "order by created_at, version limit 1 for update skip locked) "
        "returning org_id, version, dockerfile, installs, read_at, provider, base_image, attempts",
        {"cap": cap, "lease": lease_s},
    ).fetchone()
    return Recipe(*row) if row else None


def finish(conn, r: Recipe, outcome: Outcome) -> bool:
    """What the version came to; False when the claim is no longer this worker's."""
    row = conn.execute(
        "update sandbox_recipes set status = %s, image_ref = %s, checks = %s, error = %s, claimed_at = null, "
        "finished_at = now() where org_id = %s and version = %s and attempts = %s returning 1",
        (
            "failed" if outcome.error else "ready",
            outcome.image_ref,
            json.dumps(outcome.checks),
            outcome.error,
            r.org_id,
            r.version,
            r.attempts,
        ),
    ).fetchone()
    return row is not None


def current(conn, org_id: str, provider: str, base_image: str) -> Current | None:
    """The latest version that built and passed its checks for this provider and base image."""
    row = conn.execute(
        "select version, image_ref, installs from sandbox_recipes where org_id = %s and provider = %s "
        "and base_image = %s and status = 'ready' order by version desc limit 1",
        (org_id, provider, base_image),
    ).fetchone()
    return Current(*row) if row else None


def building(conn, org_id: str, provider: str, base_image: str, repo: str, after: int) -> bool:
    """Whether a version later than `after` with a script for `repo` is queued or being built and checked for this
    provider and base image: a session snapshot of that repo waits for it, rather than be made without it."""
    row = conn.execute(
        "select 1 from sandbox_recipes where org_id = %s and provider = %s and base_image = %s and version > %s "
        "and status in ('queued', 'running') and attempts < %s and installs ? %s limit 1",
        (org_id, provider, base_image, after, ATTEMPTS, repo),
    ).fetchone()
    return row is not None


def run_one(conn, r: Recipe, provider: Provider, mirror_of: Callable[[str], Mirror]) -> str:
    """A claimed version built and checked, and what it came to written: a log line."""
    t0 = time.time()
    try:
        outcome = build_and_check(provider, r, mirror_of)
    except Exception as e:  # a mirror that won't give the commit, the provider down: the version fails, said
        outcome = Outcome(None, {}, f"{type(e).__name__}: {e}"[:2000])
    finish(conn, r, outcome)
    state = f"failed: {outcome.error}"[:500] if outcome.error else f"ready, {outcome.image_ref}"
    return f"sandbox recipe {r.org_id} v{r.version}: {state} in {round(time.time() - t0)} s"
