"""When the recipe agent runs, and what comes of a run (docs/sandbox-images.md, AL-283). On the mining worker's
thread of its own (`keep_writing`), so a run that takes most of an hour holds no prep's thread, and off a study's
path: a prep never waits for the agent or a version's build, and uses whichever version is ready when it runs.

  due          the repos an organization's sessions started in (captured: `sessions.repo`, once its mirror has it;
               imported: each repo an import sent, once taken into its mirror) that no request has asked for and no
               version has a script for, once none of them has come for QUIET_S, or the first has waited CAP_S. An
               import sends its repos over a minute or so, and the first may be any of them, so the agent writes
               for the whole batch in one run (the user's call, 2026-11-18).
  request      a row of `recipe_requests`; one runs at a time per organization
  run_one      the agent over the request's repos (`recipe_agent.write`), adding to the current recipe on its image
               (a person's "write it again", `asked`: from the base, with nothing written); what it wrote saved as
               the agent's version, queued for the worker to build and check
  after_build  an agent's version that failed its build or check is asked for again, with that version and what
               failed, until its ROUNDS run out; then it waits for a person
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

from . import db as mining_db
from . import recipe, recipe_agent
from .mirror import Mirrors
from .replay import harness, harness_image
from .replay.loop import WAIT_S, WAITING

QUIET_S = 120
CAP_S = 3600
ROUNDS = 3
LEASE_S = recipe_agent.TIMEOUT_S + 3600  # its run, with the harness image and checkouts before it
ATTEMPTS = 2
EVERY_S = 30


@dataclass
class Request:
    org_id: str
    id: int
    reason: str  # repos | failed | asked
    repos: list[str]
    round: int
    after_version: int | None
    failure: str | None
    attempts: int


@dataclass
class Context:
    conn: object
    mirror_dir: str
    github: object  # worker.GitHub: sync(org), token(org)
    gateway_url: str
    provider_of: Callable  # (setup) -> Provider
    mining_key_of: Callable  # (setup) -> the Mining key, opened
    listing_of: Callable  # (gateway_url, key) -> {id: entry}
    base_image: str  # the deployment's, for an organization that names none


# -- when --------------------------------------------------------------------------------------------


def _wanted(conn, org_id: str, mirrors: Mirrors) -> dict[str, float]:
    """{repo: when it was first seen}: each repo the organization's sessions started in that its mirrors hold."""
    rows = conn.execute(
        "select repo, extract(epoch from min(received_at)) from repo_bundles "
        "where org_id = %(o)s and taken_at is not null group by repo "
        "union all select repo, extract(epoch from min(first_request_at)) from sessions "
        "where org_id = %(o)s and repo is not null group by repo",
        {"o": org_id},
    ).fetchall()
    out: dict[str, float] = {}
    for repo, at in rows:
        if mirrors.at(repo).path.exists():
            out[repo] = min(out.get(repo, float(at)), float(at))
    return out


def _covered(conn, org_id: str) -> set[str]:
    """The repos a request has asked for, or a version has a script for."""
    rows = conn.execute(
        "select jsonb_array_elements_text(repos) from recipe_requests where org_id = %(o)s "
        "union select jsonb_object_keys(installs) from sandbox_recipes where org_id = %(o)s",
        {"o": org_id},
    ).fetchall()
    return {r for (r,) in rows}


def due(conn, org_id: str, mirrors: Mirrors, now: float | None = None) -> list[str]:
    """The repos to ask the agent for now: none while the batch is still arriving."""
    now = now or time.time()
    missing = {r: at for r, at in _wanted(conn, org_id, mirrors).items() if r not in _covered(conn, org_id)}
    if not missing:
        return []
    if now - max(missing.values()) < QUIET_S and now - min(missing.values()) < CAP_S:
        return []
    return sorted(missing)


def start_due(conn, org_id: str, mirrors: Mirrors) -> list[str]:
    """Ask for the repos `due` names, if any; those repos."""
    repos = due(conn, org_id, mirrors)
    if repos:
        request(conn, org_id, "repos", repos)
    return repos


# -- requests ----------------------------------------------------------------------------------------


def request(
    conn,
    org_id: str,
    reason: str,
    repos: list[str],
    round: int = 1,
    after_version: int | None = None,
    failure: str | None = None,
) -> int:
    import json

    (id,) = conn.execute(
        "insert into recipe_requests (org_id, reason, repos, round, after_version, failure) "
        "values (%s, %s, %s, %s, %s, %s) returning id",
        (org_id, reason, json.dumps(repos), round, after_version, failure),
    ).fetchone()
    return id


def claim(conn, lease_s: float = LEASE_S, cap: int = ATTEMPTS) -> Request | None:
    """The oldest request queued, or whose worker's lease lapsed, of an organization with none running."""
    row = conn.execute(
        "update recipe_requests q set status = 'running', claimed_at = now(), attempts = q.attempts + 1 "
        "where (q.org_id, q.id) = (select r.org_id, r.id from recipe_requests r "
        "where r.attempts < %(cap)s and (r.status = 'queued' or (r.status = 'running' "
        "and r.claimed_at <= now() - make_interval(secs => %(lease)s))) "
        "and not exists (select 1 from recipe_requests o where o.org_id = r.org_id and o.id <> r.id "
        "and o.status = 'running' and o.claimed_at > now() - make_interval(secs => %(lease)s)) "
        "order by r.created_at, r.id limit 1 for update skip locked) "
        "returning org_id, id, reason, repos, round, after_version, failure, attempts",
        {"cap": cap, "lease": lease_s},
    ).fetchone()
    return Request(*row) if row else None


def finish(conn, req: Request, *, version: int | None, error: str | None) -> None:
    conn.execute(
        "update recipe_requests set status = %s, version = %s, error = %s, claimed_at = null, finished_at = now() "
        "where org_id = %s and id = %s and attempts = %s",
        ("failed" if error else "done", version, error, req.org_id, req.id, req.attempts),
    )


def release(conn, req: Request) -> None:
    """Hand it back without spending an attempt: what it needs (the harness image) is being made."""
    conn.execute(
        "update recipe_requests set status = 'queued', claimed_at = null, attempts = greatest(attempts - 1, 0) "
        "where org_id = %s and id = %s and attempts = %s",
        (req.org_id, req.id, req.attempts),
    )


def _version(conn, org_id: str, version: int) -> recipe_agent.SoFar | None:
    row = conn.execute(
        "select dockerfile, installs, read_at from sandbox_recipes where org_id = %s and version = %s",
        (org_id, version),
    ).fetchone()
    return recipe_agent.SoFar(*row) if row else None


# -- a run -------------------------------------------------------------------------------------------


def run_one(ctx: Context, req: Request) -> str:
    """The agent over the request's repos, and what it wrote saved as a version: a log line."""
    conn, name = ctx.conn, f"recipe agent {req.org_id} #{req.id}"

    def fail(why: str) -> str:
        finish(conn, req, version=None, error=why[:2000])
        return f"{name}: failed: {why}"[:500]

    setup = mining_db.setup(conn, req.org_id)
    if setup is None or not setup.mining_model or not setup.mining_key:
        return fail("no sandbox setup, or no mining model chosen")
    provider = ctx.provider_of(setup)
    state, harness_ref = harness_image.ensure(conn, provider, req.org_id)
    if state == "wait":
        release(conn, req)
        return f"{name}: waiting (another worker is building its harness image)"
    if state != "ok":
        return fail(f"its harness image could not be built: {harness_ref}")
    key = ctx.mining_key_of(setup)
    model_id = harness.CLAUDE_CODE.model_id(setup.mining_model, ctx.listing_of(ctx.gateway_url, key))
    base = setup.base_image or ctx.base_image
    current = recipe.current(conn, req.org_id, provider.name, base)
    start_image = current.image_ref if current else None
    if req.reason == "failed" and req.after_version is not None:
        so_far, failure = _version(conn, req.org_id, req.after_version), req.failure
        repos = sorted(so_far.read_at) if so_far else req.repos
    elif req.reason == "asked":  # a person asked for it again: from the base, with nothing written
        so_far, failure, repos, start_image = None, None, req.repos, None
    else:
        so_far, failure, repos = (_version(conn, req.org_id, current.version) if current else None), None, req.repos
    ctx.github.sync(req.org_id)
    mirrors = Mirrors(ctx.mirror_dir, req.org_id, ctx.github.token(req.org_id))
    written = recipe_agent.write(
        provider, base, harness_ref, [recipe_agent.Repo(r, mirrors.at(r)) for r in repos],
        model_id=model_id, gateway_url=ctx.gateway_url, key=key, tag=f"recipe:{req.org_id}/{req.id}",
        labels={"tuneloop.dev/org": req.org_id}, current_image=start_image,
        so_far=so_far, failure=failure,
    )  # fmt: skip
    if written.error:
        return fail(written.error)
    args = written.version_args(provider=provider.name, base_image=base)
    args["installs"] = {**(so_far.installs if so_far else {}), **written.installs}
    version = recipe.save(conn, req.org_id, **args, round=req.round)
    finish(conn, req, version=version, error=None)
    return f"{name}: wrote v{version} for {', '.join(repos)}"


def after_build(conn, r: recipe.Recipe) -> bool:
    """Ask the agent again for an agent's version that failed its build or check, with what failed, while it has
    rounds left: whether it was asked."""
    row = conn.execute(
        "select written_by, round, status, error, checks, read_at from sandbox_recipes where org_id = %s and version = %s",
        (r.org_id, r.version),
    ).fetchone()
    if row is None:
        return False
    written_by, round, status, error, checks, read_at = row
    if status != "failed" or written_by != "agent" or (round or 1) >= ROUNDS:
        return False
    logs = [f"{repo}'s check:\n{c.get('log', '')}" for repo, c in sorted((checks or {}).items()) if not c.get("ok")]
    failure = "\n\n".join([error or "it failed", *logs])
    request(
        conn,
        r.org_id,
        "failed",
        sorted(read_at or {}),
        round=(round or 1) + 1,
        after_version=r.version,
        failure=failure,
    )
    return True


def keep_writing(settings, github, key, sleep=time.sleep) -> None:
    """Every EVERY_S: ask the agent for each organization's due repos, then run one request, and the next at once. A
    request handed back to wait for its harness image is looked at again after WAIT_S: at once, the pass would take
    it again as fast as the database answers until the build ends. On a thread of its own; one organization's
    failure, or the database's, is said, and the next pass tries again."""
    from .replay.cell import gateway_listing
    from .worker import provider_for_setup

    conn = mining_db.connect(settings.database_url)

    def mining_key_of(setup):
        if key is None:
            raise RuntimeError("TUNELOOP_CONFIG_KEY is not set, so the Mining key cannot be opened")
        return key.open(setup.mining_key, setup.org_id)

    ctx = Context(
        conn=conn, mirror_dir=settings.mirror_dir, github=github, gateway_url=settings.gateway_url,
        provider_of=lambda setup: provider_for_setup(setup, key), mining_key_of=mining_key_of,
        listing_of=gateway_listing, base_image=settings.base_image,
    )  # fmt: skip
    while True:
        pause = EVERY_S
        try:
            orgs = conn.execute(
                "select org_id from org_sandbox where mining_model is not null and provider = any(%s)",
                (list(harness_image.BUILDS),),
            ).fetchall()
            for (org_id,) in orgs:
                if asked := start_due(conn, org_id, Mirrors(settings.mirror_dir, org_id)):
                    print(f"recipe agent {org_id}: asked for {', '.join(asked)}", flush=True)
            req = claim(conn)
            if req is not None:
                line = run_one(ctx, req)
                print(line, flush=True)
                if WAITING not in line:
                    continue
                pause = WAIT_S
        except Exception as e:  # the database down, a provider's failure: the next pass tries again
            print(f"recipe agent: {type(e).__name__}: {e}"[:500], flush=True)
        sleep(pause)


def thread(settings, github, key) -> threading.Thread:
    return threading.Thread(target=keep_writing, args=(settings, github, key), daemon=True, name="recipe-agent")
