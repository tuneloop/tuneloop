"""A repo's sandbox recipe (docs/internal/sandbox-images.md, AL-283, AL-289): a Dockerfile for the repo's sandbox image,
built from the organization's base image (`BASE`), and the install script a session snapshot of the repo runs at the
session's commit in place of `toolchain.installs`. Versioned per repo in `sandbox_recipes` (migration 066): the
recipe agent writes a version, or a person saves one, and the recipe thread (`recipe_job`) claims it and builds it.

  build   the Dockerfile, with the repo's files at `read_at` (the commit the recipe was written from, with no .git)
          as the named build context `<context_name(repo)>` when a step reads it
          (`RUN --mount=type=bind,from=<context>`). On Modal no step reads it: its builder can't mount, and a COPY
          would leave `read_at`'s files, newer than the sessions' commits, in the image (AL-299, `recipe_agent`)

The build is a version's only test. A failed `RUN` leaves no image; an install script isn't run until a session
snapshot runs it, which goes on past a failed step and records it (`image.install_script`). A version whose
Dockerfile changes nothing in the base image (`ARG BASE`, `FROM ${BASE}` and nothing else: the organization's own
image already has what the repo needs) isn't built; its image is the base itself. The latest version of a repo that
built for an organization's provider and base image is its current one (`current`).
"""

from __future__ import annotations

import re
import tempfile
from dataclasses import dataclass
from pathlib import Path

from .image import _files_at
from .mirror import Mirror, fill_mirror
from .sandbox import Provider, SandboxError, SandboxUnavailable
from .sandbox.base import KIND

BUILD_TIMEOUT = 2 * 3600
LEASE_S = BUILD_TIMEOUT + 600  # a version's build, and naming the image
ATTEMPTS = 3
# A request to the recipe agent (`recipe_job`): its run (`recipe_agent.TIMEOUT_S`, 45 min) with the harness image and
# the checkouts before it. Here, not there, so a prep's claim can say what it waits on (`BUSY`).
REQUEST_LEASE_S = 45 * 60 + 3600
REQUEST_ATTEMPTS = 2


@dataclass
class Recipe:
    """A repo's version, claimed to be built."""

    org_id: str
    repo: str
    version: int
    dockerfile: str
    install: str
    read_at: str  # the commit it was written from
    provider: str
    base_image: str
    attempts: int = 0
    written_by: str = "agent"
    round: int | None = None


@dataclass
class Outcome:
    image_ref: str | None
    error: str | None = None


@dataclass(frozen=True)
class Current:
    version: int
    image_ref: str
    install: str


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


def build(provider: Provider, r: Recipe, mirror: Mirror) -> Outcome:
    """Build `r`; its image, or why it failed. One that changes nothing in the image is the base, unbuilt."""
    if not changes_the_image(r.dockerfile):
        return Outcome(r.base_image)
    name = context_name(r.repo)
    with tempfile.TemporaryDirectory() as tmp:
        contexts = {}
        if f"from={name}" in r.dockerfile:  # a context the Dockerfile doesn't read is never sent
            fill_mirror(mirror, [r.read_at])
            files = _files_at(mirror.path, r.read_at, Path(tmp) / name)
            # BuildKit applies it to a named context too, and it is for the repo's own image, not a sandbox's.
            (files / ".dockerignore").unlink(missing_ok=True)
            contexts[name] = files
        try:
            built = provider.build(
                r.dockerfile,
                args={"BASE": r.base_image},
                labels={"tuneloop.dev/org": r.org_id, KIND: "repo-image"},
                contexts=contexts,
                cache=True,
                timeout=BUILD_TIMEOUT,
            )
        except SandboxUnavailable:
            raise  # the provider's failure, not the version's (AL-291): the recipe thread hands it back
        except SandboxError as e:
            return Outcome(None, str(e)[:2000])
    return Outcome(built.ref)


# -- versions ---------------------------------------------------------------------------------------

# A repo whose recipe is being written or built, from the alias `x`'s `org_id` and `repo`: a request that names it,
# or a version of it, queued, or running under a live claim or with attempts left for another. What a prep waits on
# (`study.db.claim_prep`). A row whose attempts are spent and whose worker is gone holds nothing up: no one finishes it.
BUSY = f"""(exists (select 1 from recipe_requests q where q.org_id = x.org_id and q.repos ? x.repo
                     and q.status in ('queued', 'running')
                     and (q.attempts < {REQUEST_ATTEMPTS}
                          or q.claimed_at > now() - make_interval(secs => {REQUEST_LEASE_S})))
         or exists (select 1 from sandbox_recipes v where v.org_id = x.org_id and v.repo = x.repo
                     and v.status in ('queued', 'running')
                     and (v.attempts < {ATTEMPTS} or v.claimed_at > now() - make_interval(secs => {LEASE_S}))))"""


def save(
    conn,
    org_id: str,
    repo: str,
    *,
    dockerfile: str,
    install: str,
    read_at: str,
    written_by: str,
    provider: str,
    base_image: str,
    note: dict | None = None,
    round: int | None = None,
) -> int:
    """A new version of the repo's recipe, queued to be built: its number. `round`: an agent's try."""
    import json

    (version,) = conn.execute(
        "insert into sandbox_recipes (org_id, repo, version, dockerfile, install, read_at, written_by, note, provider, "
        "base_image, round) select %(o)s, %(repo)s, coalesce(max(version), 0) + 1, %(df)s, %(i)s, %(r)s, %(w)s, %(n)s, "
        "%(p)s, %(b)s, %(round)s from sandbox_recipes where org_id = %(o)s and repo = %(repo)s returning version",
        {
            "o": org_id, "repo": repo, "df": dockerfile, "i": install, "r": read_at, "w": written_by,
            "n": json.dumps(note) if note is not None else None, "p": provider, "b": base_image, "round": round,
        },
    ).fetchone()  # fmt: skip
    return version


def claim(conn, lease_s: float = LEASE_S, cap: int = ATTEMPTS) -> Recipe | None:
    """The oldest version queued, or whose worker's lease lapsed with attempts left, claimed."""
    row = conn.execute(
        "update sandbox_recipes s set status = 'running', claimed_at = now(), started_at = now(), "
        "attempts = s.attempts + 1 "
        "where (s.org_id, s.repo, s.version) = (select org_id, repo, version from sandbox_recipes "
        "where attempts < %(cap)s and (status = 'queued' or (status = 'running' "
        "and claimed_at <= now() - make_interval(secs => %(lease)s))) "
        "order by created_at, version limit 1 for update skip locked) "
        "returning org_id, repo, version, dockerfile, install, read_at, provider, base_image, attempts, written_by, "
        "round",
        {"cap": cap, "lease": lease_s},
    ).fetchone()
    return Recipe(*row) if row else None


def finish(conn, r: Recipe, outcome: Outcome) -> bool:
    """What the version came to; False when the claim is no longer this worker's."""
    row = conn.execute(
        "update sandbox_recipes set status = %s, image_ref = %s, error = %s, claimed_at = null, finished_at = now() "
        "where org_id = %s and repo = %s and version = %s and attempts = %s returning 1",
        (
            "failed" if outcome.error else "ready",
            outcome.image_ref,
            outcome.error,
            r.org_id,
            r.repo,
            r.version,
            r.attempts,
        ),
    ).fetchone()
    return row is not None


def release(conn, r: Recipe) -> None:
    """Hand a claimed version back to be built, without spending an attempt: its provider didn't answer (AL-291)."""
    conn.execute(
        "update sandbox_recipes set status = 'queued', claimed_at = null, attempts = greatest(attempts - 1, 0) "
        "where org_id = %s and repo = %s and version = %s and attempts = %s and status = 'running'",
        (r.org_id, r.repo, r.version, r.attempts),
    )


def current(conn, org_id: str, repo: str, provider: str, base_image: str) -> Current | None:
    """The latest version of the repo that built for this provider and base image."""
    row = conn.execute(
        "select version, image_ref, install from sandbox_recipes where org_id = %s and repo = %s and provider = %s "
        "and base_image = %s and status = 'ready' order by version desc limit 1",
        (org_id, repo, provider, base_image),
    ).fetchone()
    return Current(*row) if row else None
