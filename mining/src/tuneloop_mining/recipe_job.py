"""When the recipe agent runs, and what comes of a run (docs/internal/sandbox-images.md, AL-283, AL-289): a study's first
step. Once a study's sessions are picked, the repos they start in that have no recipe yet are asked for together,
and their sessions' preps wait until each repo's version is built, or its rounds are spent (`recipe.BUSY`). Writing
and building both run on the mining worker's thread of its own (`keep_writing`), so neither holds a prep's thread.

  for_study    a study's repos that no request has asked for and no version covers, asked for in one request, when
               the organization has a mining model and a provider the agent runs on; else nothing waits
  request      a row of `recipe_requests`; one runs at a time per organization
  run_one      the agent over the request's repos (`recipe_agent.write`), from the base image, downloaded first onto
               a Docker engine that lacks it: what it wrote saved as a version per repo, queued to be built (a fix of a
               failed build starts from that version's files)
  steps        what the claim has done so far, for the study's page (AL-295): `base`, then `agent`, each from when it
               began, in the request's row
  build_one    a queued version built (`recipe.build`); an agent's that failed, asked for once more with the build's
               error, in the same transaction, while its ROUNDS last; then the study goes on without it
  work         a pass: a request run, then every version queued built
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

from . import db as mining_db
from . import recipe, recipe_agent
from .mirror import Mirrors
from .replay import harness, harness_image
from .replay.loop import WAIT_S, WAITING
from .sandbox import SandboxError, SandboxUnavailable

ROUNDS = 2  # an agent's version and, after a failed build, one more (the user's call, 2026-11-19)
LEASE_S = recipe.REQUEST_LEASE_S
ATTEMPTS = recipe.REQUEST_ATTEMPTS
EVERY_S = 30


@dataclass
class Request:
    org_id: str
    id: int
    reason: str  # study | failed | asked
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


# -- a study's repos ---------------------------------------------------------------------------------


def writes(conn, org_id: str) -> bool:
    """Whether the organization can run the agent: a mining model, and a provider that builds and mounts images."""
    setup = mining_db.setup(conn, org_id)
    return bool(setup and setup.mining_model and setup.mining_key and setup.provider in harness_image.BUILDS)


def _covered(conn, setup, base_image: str) -> set[str]:
    """The repos with a version for the setup's provider and base image, whatever came of it, or that a request made
    since the setup was last saved asked for: a version is built for one provider and base image, and a request was
    made for the setup as it was then."""
    rows = conn.execute(
        "select jsonb_array_elements_text(q.repos) from recipe_requests q join org_sandbox o on o.org_id = q.org_id "
        "where q.org_id = %(o)s and q.created_at >= o.updated_at "
        "union select repo from sandbox_recipes where org_id = %(o)s and provider = %(p)s and base_image = %(b)s",
        {"o": setup.org_id, "p": setup.provider, "b": base_image},
    ).fetchall()
    return {r for (r,) in rows}


def for_study(conn, org_id: str, repos: list[str], default_base: str) -> list[str]:
    """Ask for those of a study's repos that have no recipe, together; the repos asked for. A repo asked for before,
    whatever came of it, isn't asked for again until the setup is saved: a person writes it again from the Session
    Replay page. `default_base`: the deployment's base image, for an organization that names none."""
    if not repos or not writes(conn, org_id):
        return []
    setup = mining_db.setup(conn, org_id)
    missing = sorted(set(repos) - _covered(conn, setup, setup.base_image or default_base))
    if missing:
        request(conn, org_id, "study", missing)
    return missing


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
    (id,) = conn.execute(
        "insert into recipe_requests (org_id, reason, repos, round, after_version, failure) "
        "values (%s, %s, %s, %s, %s, %s) returning id",
        (org_id, reason, json.dumps(repos), round, after_version, failure),
    ).fetchone()
    return id


def claim(conn, lease_s: float = LEASE_S, cap: int = ATTEMPTS) -> Request | None:
    """The oldest request queued, or whose worker's lease lapsed, of an organization with none running."""
    row = conn.execute(
        "update recipe_requests q set status = 'running', claimed_at = now(), attempts = q.attempts + 1, steps = '{}' "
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


def finish(conn, req: Request, *, error: str | None, failed: bool | None = None) -> None:
    """What the request came to: `failed` when nothing was written (by default, when there is an `error`); `error` on
    a done one says which repos it wrote nothing for."""
    failed = bool(error) if failed is None else failed
    conn.execute(
        "update recipe_requests set status = %s, error = %s, claimed_at = null, finished_at = now() "
        "where org_id = %s and id = %s and attempts = %s",
        ("failed" if failed else "done", error, req.org_id, req.id, req.attempts),
    )


def release(conn, req: Request) -> None:
    """Hand it back without spending an attempt: what it needs (the harness image) is being made."""
    conn.execute(
        "update recipe_requests set status = 'queued', claimed_at = null, attempts = greatest(attempts - 1, 0) "
        "where org_id = %s and id = %s and attempts = %s",
        (req.org_id, req.id, req.attempts),
    )


def _began(conn, req: Request, step: str) -> None:
    """A step of this claim begun now, over whatever an earlier one of that name left."""
    conn.execute(
        "update recipe_requests set steps = steps || jsonb_build_object(%s::text, jsonb_build_object('since', now())) "
        "where org_id = %s and id = %s and attempts = %s",
        (step, req.org_id, req.id, req.attempts),
    )


def _ended(conn, req: Request, step: str, **fields) -> None:
    """A step of this claim ended now, with what came of it."""
    conn.execute(
        "update recipe_requests set steps = jsonb_set(steps, array[%s::text], "
        "(steps -> %s::text) || jsonb_build_object('until', now()) || %s::jsonb) "
        "where org_id = %s and id = %s and attempts = %s and steps ? %s::text",
        (step, step, json.dumps(fields), req.org_id, req.id, req.attempts, step),
    )


def _version(conn, org_id: str, repo: str, version: int) -> recipe_agent.SoFar | None:
    row = conn.execute(
        "select dockerfile, install from sandbox_recipes where org_id = %s and repo = %s and version = %s",
        (org_id, repo, version),
    ).fetchone()
    return recipe_agent.SoFar(*row) if row else None


# -- a run -------------------------------------------------------------------------------------------


def run_one(ctx: Context, req: Request) -> str:
    """The agent over the request's repos, and what it wrote saved as a version per repo: a log line."""
    conn, name = ctx.conn, f"recipe agent {req.org_id} #{req.id}"

    def fail(why: str) -> str:
        finish(conn, req, error=why[:2000])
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
    if provider.name in harness_image.PULLS:
        # Downloaded here, a step its study shows, rather than inside the sandbox's start, under a control call's
        # timeout. An image of the organization's own that no registry has is on the engine already.
        _began(conn, req, "base")
        try:
            pulled = not provider.has(base)
            if pulled:
                provider.pull(base)
        except SandboxError as e:
            return fail(f"its base image {base} could not be downloaded: {e}")
        _ended(conn, req, "base", pulled=pulled)
    _began(conn, req, "agent")
    so_far = None
    if req.reason == "failed" and req.after_version is not None:
        so_far = {r: v for r in req.repos if (v := _version(conn, req.org_id, r, req.after_version))}
    ctx.github.sync(req.org_id)
    mirrors = Mirrors(ctx.mirror_dir, req.org_id, ctx.github.token(req.org_id))
    written = recipe_agent.write(
        provider, base, harness_ref, [recipe_agent.Repo(r, mirrors.at(r)) for r in req.repos],
        model_id=model_id, gateway_url=ctx.gateway_url, key=key, tag=f"recipe:{req.org_id}/{req.id}",
        labels={"tuneloop.dev/org": req.org_id}, so_far=so_far, failure=req.failure,
    )  # fmt: skip
    if written.error:
        return fail(written.error)
    saved = []
    with conn.transaction():
        for repo, w in sorted(written.repos.items()):
            v = recipe.save(
                conn, req.org_id, repo, **w.version_args(provider=provider.name, base_image=base), round=req.round
            )
            saved.append(f"{repo} v{v}")
        unwritten = sorted(written.unwritten)
        finish(conn, req, error=f"the recipe agent wrote nothing for {', '.join(unwritten)}" if unwritten else None,
               failed=False)  # fmt: skip
    return f"{name}: wrote {', '.join(saved)}"


def build_one(ctx: Context, r: recipe.Recipe) -> str:
    """A claimed version built on its organization's provider, with the repo from its mirror, synced first: a log
    line. One written for another provider than the organization's fails unbuilt: its image could not be started.
    An agent's that failed is asked for once more, with what failed, in the same transaction as its failure."""
    conn, name = ctx.conn, f"sandbox recipe {r.org_id} {r.repo} v{r.version}"
    setup, took = mining_db.setup(conn, r.org_id), ""
    if setup is None or setup.provider != r.provider:
        now = setup.provider if setup else "no sandboxes"
        outcome = recipe.Outcome(
            None, f"it was written for {r.provider} sandboxes, and the organization now runs {now}"
        )
    else:
        t0 = time.time()
        try:
            ctx.github.sync(r.org_id)
            mirrors = Mirrors(ctx.mirror_dir, r.org_id, ctx.github.token(r.org_id))
            outcome = recipe.build(ctx.provider_of(setup), r, mirrors.at(r.repo))
        except SandboxUnavailable as e:  # the provider's failure, not the recipe's (AL-291): built again, not rewritten
            recipe.release(conn, r)
            return f"{name}: waiting ({type(e).__name__}: {e})"[:500]
        except Exception as e:  # a mirror that won't give the commit, the provider down: the version fails, said
            outcome = recipe.Outcome(None, f"{type(e).__name__}: {e}"[:2000])
        took = f" in {round(time.time() - t0)} s"
    with conn.transaction():
        if not recipe.finish(conn, r, outcome):
            return f"{name}: lost its claim"
        again = outcome.error is not None and r.written_by == "agent" and (r.round or 1) < ROUNDS
        if again:
            request(conn, r.org_id, "failed", [r.repo], (r.round or 1) + 1, r.version, outcome.error)
    if outcome.error is None:
        return f"{name}: ready, {outcome.image_ref}{took}"
    return f"{name}: failed{took}: {outcome.error}"[:500] + ("; the recipe agent is asked again" if again else "")


def work(ctx: Context) -> list[str]:
    """One pass: a request run, if one is waiting, then every version queued built. Its log lines."""
    lines = []
    if (req := claim(ctx.conn)) is not None:
        lines.append(run_one(ctx, req))
    while (r := recipe.claim(ctx.conn)) is not None:
        lines.append(build_one(ctx, r))
        if WAITING in lines[-1]:
            break  # handed back: claimed again at once, it would meet the same busy provider
    return lines


def keep_writing(settings, github, key, sleep=time.sleep) -> None:
    """Every EVERY_S: a pass (`work`), and the next at once while it found something. A request handed back to wait
    for its harness image, or a version whose provider didn't answer, is looked at again after WAIT_S: at once, the
    pass would take it again as fast as the database answers. On a thread of its own; the database's failure, or a
    provider's, is said, and the next pass tries again."""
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
            lines = work(ctx)
            for line in lines:
                print(line, flush=True)
            if lines and not any(WAITING in line for line in lines):
                continue
            if lines:
                pause = WAIT_S
        except Exception as e:  # the database down, a provider's failure: the next pass tries again
            print(f"recipe agent: {type(e).__name__}: {e}"[:500], flush=True)
        sleep(pause)


def thread(settings, github, key) -> threading.Thread:
    return threading.Thread(target=keep_writing, args=(settings, github, key), daemon=True, name="recipe-agent")
