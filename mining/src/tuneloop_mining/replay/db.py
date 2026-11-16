"""Replay's Postgres (docs/task-replay.md §4, §6, §10): the gateway's
`replay_runs`, `replay_cells`, `replay_comparisons`, `replay_ratings`,
`replay_routing`, `replay_images`, `replay_task_prep` and `replay_env_cache`
(migration 041), and what the gateway captured of a cell's or a comparison's
calls (`requests`).

There is no queue: a run's cells are its queue, and the comparisons queued when
they end are its judging's. A cell or a comparison is claimed with a lease as
every mining job is, while its organization runs fewer sandboxes than its cap
(snapshots, verifications, harness layers, cells and comparisons together) and
its run fewer at once than its parallel setting. A worker presents its claim's
attempt number with every write, so one whose lease lapsed and was taken over
writes nothing.
"""

from __future__ import annotations

import json
from dataclasses import dataclass

from .. import db as mining_db

# Renewed after every agent run and grader turn. As long as a cell's sandbox lives (`cell.SANDBOX_S`): its test stages
# run without a renewal (the baseline, every test command twice, before its first agent run; the verifier phase after
# its last), and a lease that long can't lapse under a live cell however many commands it has.
LEASE_S = 3 * 3600
# Renewed after the harness layer is ready and after starting the judge sandbox. Cover its whole bounded life,
# including bundle fetches and worktree preparation, with an hour for startup and writing the result.
JUDGE_SANDBOX_S = 2 * 3600
JUDGE_LEASE_S = JUDGE_SANDBOX_S + 3600
LAYER_LEASE_S = 3600
MAX_ATTEMPTS = 2  # a cell whose worker died this often is an error
LAYER_ATTEMPTS = 3
SNAPSHOT_LEASE_S, VERIFY_LEASE_S = 4 * 3600, 2 * 3600  # mining's (`tuneloop_mining.db`)
# A study's session run (docs/studies.md): renewed after every agent run, of at most `cell.SESSION_LIMITS`' two hours,
# and long enough for the test stages around them.
STUDY_RUN_LEASE_S = 4 * 3600
_PART = "record -> 'request_headers' ->> 'x-tuneloop-replay-cell'"


@dataclass
class Cell:
    org_id: str
    id: str
    run_id: str
    task_id: str
    model: str
    harness: str
    attempts: int
    settings: dict
    dataset_id: str


# What an organization has running: every kind of sandbox, while its lease holds.
_SANDBOXES = """(
    (select count(*) from tr_snapshots s where s.org_id = c.org_id and s.status = 'running'
       and s.claimed_at > now() - make_interval(secs => %(snapshot_lease)s))
  + (select count(*) from tr_verifications v where v.org_id = c.org_id and v.status = 'running'
       and v.claimed_at > now() - make_interval(secs => %(verify_lease)s))
  + (select count(*) from replay_images i where i.org_id = c.org_id and i.status = 'running'
       and i.claimed_at > now() - make_interval(secs => %(layer_lease)s))
  + (select count(*) from replay_cells x where x.org_id = c.org_id and x.status = 'running'
       and x.claimed_at > now() - make_interval(secs => %(lease)s))
  + (select count(*) from session_prep p where p.org_id = c.org_id and p.status = 'running'
       and p.claimed_at > now() - make_interval(secs => %(snapshot_lease)s))
  + (select count(*) from study_runs y where y.org_id = c.org_id and y.status = 'running'
       and y.claimed_at > now() - make_interval(secs => %(study_lease)s))
  + (select count(*) from replay_comparisons j where j.org_id = c.org_id and j.status = 'running'
       and j.claimed_at > now() - make_interval(secs => %(judge_lease)s))
  + (select count(*) from study_comparisons k where k.org_id = c.org_id and k.status = 'running'
       and k.claimed_at > now() - make_interval(secs => %(judge_lease)s)))"""

_CLAIM = (
    """
with next as (
    select c.org_id, c.id
    from replay_cells c
    join replay_runs r on r.org_id = c.org_id and r.id = c.run_id
    join org_sandbox o on o.org_id = c.org_id
    where r.status in ('queued', 'running')
      and (c.status = 'queued' or (c.status = 'running' and c.claimed_at <= now() - make_interval(secs => %(lease)s)))
      and c.attempts < %(cap)s
      and """
    + _SANDBOXES
    + """ < o.max_sandboxes
      and (select count(*) from replay_cells x where x.org_id = c.org_id and x.run_id = c.run_id
             and x.status = 'running' and x.claimed_at > now() - make_interval(secs => %(lease)s))
          < coalesce((r.settings ->> 'parallel')::int, 1)
    order by r.created_at, c.created_at, c.id
    limit 1
    for update of c skip locked
)
update replay_cells c
   set status = 'running', claimed_at = now(), attempts = c.attempts + 1, started_at = coalesce(c.started_at, now()),
       error = null
  from next
 where c.org_id = next.org_id and c.id = next.id
returning c.org_id, c.id, c.run_id, c.task_id, c.model, c.harness, c.attempts
"""
)

_LEASES = {
    "lease": LEASE_S,
    "layer_lease": LAYER_LEASE_S,
    "snapshot_lease": SNAPSHOT_LEASE_S,
    "verify_lease": VERIFY_LEASE_S,
    "judge_lease": JUDGE_LEASE_S,
    "study_lease": STUDY_RUN_LEASE_S,
}


def claim_cell(conn, cap: int = MAX_ATTEMPTS) -> Cell | None:
    """The next cell to run, claimed, and its run marked running; None when there is none. One claim at a time
    among those held to the sandbox cap (`mining_db.claiming`)."""
    with mining_db.claiming(conn):
        row = conn.execute(_CLAIM, {**_LEASES, "cap": cap}).fetchone()
    if not row:
        return None
    org_id, cell_id, run_id, task_id, model, harness, attempts = row
    settings, dataset_id = conn.execute(
        "update replay_runs set status = case when status = 'queued' then 'running' else status end, "
        "started_at = coalesce(started_at, now()) where org_id = %s and id = %s returning settings, dataset_id",
        (org_id, run_id),
    ).fetchone()
    return Cell(org_id, cell_id, run_id, task_id, model, harness, attempts, settings, dataset_id)


def renew(conn, cell: Cell) -> str:
    """Hold the claim a while longer: `mine`; `cancelled` when its run was cancelled meanwhile; `lost` when its
    lease lapsed and another worker has it."""
    row = conn.execute(
        "update replay_cells c set claimed_at = now() where c.org_id = %s and c.id = %s and c.status = 'running' "
        "and c.attempts = %s returning (select status from replay_runs r where r.org_id = c.org_id and r.id = c.run_id)",
        (cell.org_id, cell.id, cell.attempts),
    ).fetchone()
    if not row:
        return "lost"
    return "cancelled" if row[0] == "cancelled" else "mine"


def finish_cell(
    conn,
    cell: Cell,
    *,
    status: str,
    seconds: float,
    stopped_reason: str | None = None,
    error: str | None = None,
    detail: dict | None = None,
    blobs: dict | None = None,
    costs: dict | None = None,
    score: float | None = None,
    verdict: str | None = None,
    checks: list | None = None,
) -> bool:
    """What the cell came to; False when the claim is no longer this worker's."""
    costs = costs or {}
    row = conn.execute(
        "update replay_cells set status = %s, seconds = %s, stopped_reason = %s, error = %s, "
        "detail = coalesce(%s::jsonb, detail), blobs = coalesce(%s::jsonb, blobs), "
        "agent_cost_usd = %s, grade_cost_usd = %s, replay_cost_usd = %s, score = %s, verdict = %s, "
        "checks = %s::jsonb, finished_at = now(), claimed_at = null "
        "where org_id = %s and id = %s and status = 'running' and attempts = %s returning 1",
        (
            status,
            seconds,
            stopped_reason,
            error,
            _json(detail),
            _json(blobs),
            costs.get("agent"),
            costs.get("grade"),
            costs.get("replay"),
            score,
            verdict,
            json.dumps(checks or []),
            cell.org_id,
            cell.id,
            cell.attempts,
        ),
    ).fetchone()
    return row is not None


def release_cell(conn, cell: Cell, why: str) -> None:
    """Hand a claim back without spending an attempt: the cell can't start yet."""
    conn.execute(
        "update replay_cells set status = 'queued', claimed_at = null, attempts = greatest(attempts - 1, 0), "
        "error = %s where org_id = %s and id = %s and attempts = %s",
        (why, cell.org_id, cell.id, cell.attempts),
    )


@dataclass
class Run:
    org_id: str
    id: str
    dataset_id: str
    settings: dict


def run_of(conn, org_id: str, run_id: str) -> Run:
    row = conn.execute(
        "select org_id, id, dataset_id, settings from replay_runs where org_id = %s and id = %s", (org_id, run_id)
    ).fetchone()
    return Run(*row)


def start_judging(conn) -> list[Run]:
    """Runs whose cells have all ended, moved to judging: the update is the claim, so one worker queues each run's
    comparisons. A cell whose worker died on its last attempt has ended too, in an error."""
    conn.execute(
        "update replay_cells set status = 'error', finished_at = now(), "
        "error = 'its worker stopped answering, ' || attempts || ' times' "
        "where status = 'running' and claimed_at <= now() - make_interval(secs => %s) and attempts >= %s",
        (LEASE_S, MAX_ATTEMPTS),
    )
    rows = conn.execute(
        "update replay_runs r set status = 'judging' "
        "where r.status in ('queued', 'running') and not exists (select 1 from replay_cells c "
        "where c.org_id = r.org_id and c.run_id = r.id and c.status in ('queued', 'running')) "
        "returning r.org_id, r.id, r.dataset_id, r.settings"
    ).fetchall()
    return sorted((Run(*r) for r in rows), key=lambda r: (r.org_id, r.id))


def finish_judging(conn) -> list[Run]:
    """Runs judging with no comparison left, marked done: the update is the claim, so one worker rates each run's
    pools. A comparison whose worker died on its last attempt has ended too, in an error."""
    conn.execute(
        "update replay_comparisons set status = 'error', finished_at = now(), "
        "error = 'its worker stopped answering, ' || attempts || ' times' "
        "where status = 'running' and claimed_at <= now() - make_interval(secs => %s) and attempts >= %s",
        (JUDGE_LEASE_S, MAX_ATTEMPTS),
    )
    rows = conn.execute(
        "update replay_runs r set status = 'done', finished_at = now(), rated_at = now() "
        "where r.status = 'judging' and not exists (select 1 from replay_comparisons j "
        "where j.org_id = r.org_id and j.run_id = r.id and j.status in ('queued', 'running')) "
        "returning r.org_id, r.id, r.dataset_id, r.settings"
    ).fetchall()
    return sorted((Run(*r) for r in rows), key=lambda r: (r.org_id, r.id))


def rate_cancelled(conn) -> list[Run]:
    """Runs cancelled while judging, to be rated with what they judged: once their running comparisons have come
    in, and once. The update is the claim. Cancelling ends a run's queued comparisons and leaves its running ones to
    finish; one whose worker stopped answering ends too, as nothing claims a cancelled run's comparisons again."""
    conn.execute(
        "update replay_comparisons j set status = 'cancelled', finished_at = now(), claimed_at = null "
        "from replay_runs r where r.org_id = j.org_id and r.id = j.run_id and r.status = 'cancelled' "
        "and j.status = 'running' and j.claimed_at <= now() - make_interval(secs => %s)",
        (JUDGE_LEASE_S,),
    )
    rows = conn.execute(
        "update replay_runs r set rated_at = now() "
        "where r.status = 'cancelled' and r.rated_at is null "
        "and exists (select 1 from replay_comparisons j where j.org_id = r.org_id and j.run_id = r.id "
        "and j.status = 'ok') "
        "and not exists (select 1 from replay_comparisons j where j.org_id = r.org_id and j.run_id = r.id "
        "and j.status in ('queued', 'running')) "
        "returning r.org_id, r.id, r.dataset_id, r.settings"
    ).fetchall()
    return sorted((Run(*r) for r in rows), key=lambda r: (r.org_id, r.id))


def datasets_holding(conn, org_id: str, run_id: str) -> list[str]:
    """The datasets holding any of a run's tasks: each reads their latest cells, whichever run made them."""
    rows = conn.execute(
        "select distinct x.dataset_id from dataset_tasks x where x.org_id = %s and x.task_id in "
        "(select task_id from replay_cells where org_id = %s and run_id = %s) order by 1",
        (org_id, org_id, run_id),
    ).fetchall()
    return [r[0] for r in rows]


# -- the latest cells, and their comparisons ------------------------------------------


def _latest(dataset: bool) -> str:
    """Each (task, model, harness)'s latest graded cell, on a dataset's tasks (`%(dataset)s`) or on every task of the
    organization: a cell a later run redid is replaced by it, in what is judged and in the ratings."""
    return (
        "select distinct on (c.task_id, c.model, c.harness) c.id, c.task_id, c.model, c.harness, c.score, "
        "c.agent_cost_usd from replay_cells c where c.org_id = %(org)s and c.status = 'ok' and c.score is not null"
        + (
            " and c.task_id in (select task_id from dataset_tasks where org_id = %(org)s and dataset_id = %(dataset)s)"
            if dataset
            else ""
        )
        + " order by c.task_id, c.model, c.harness, c.finished_at desc nulls last, c.created_at desc, c.id"
    )


def latest_cells(conn, org_id: str, dataset_id: str | None) -> list[dict]:
    """The pool's cells as `pairwise.score_matches` and `routing.evidence` read them, the side as their model:
    {id, task, task_type, complexity, repo, model, score, cost}."""
    rows = conn.execute(
        f"select l.id, l.task_id, t.task_type, coalesce(t.labels ->> 'complexity', ''), t.repo, l.model, l.harness, "
        f"l.score, l.agent_cost_usd from ({_latest(dataset_id is not None)}) l "
        "join tr_tasks t on t.org_id = %(org)s and t.id = l.task_id order by l.task_id, l.model, l.harness",
        {"org": org_id, "dataset": dataset_id},
    ).fetchall()
    return [
        {
            "id": i,
            "task": t,
            "task_type": tt or "",
            "complexity": cx,
            "repo": repo or "",
            "model": f"{harness}/{model}",
            "score": float(score),
            "cost": float(cost) if cost is not None else None,
        }
        for i, t, tt, cx, repo, model, harness, score, cost in rows
    ]


def judgments(conn, org_id: str, dataset_id: str | None) -> list[dict]:
    """The pool's ok comparisons between two of its latest cells, as `pairwise.ratings` reads them: {ok, task,
    task_type, complexity, A: {model}, B: {model}, answer: {overall: {preference}}, judge_version, judge}."""
    latest = _latest(dataset_id is not None)
    rows = conn.execute(
        f"select j.task_id, t.task_type, coalesce(t.labels ->> 'complexity', ''), j.side_a, j.side_b, j.preference, "
        f"j.judge_version, j.judge_model from replay_comparisons j join tr_tasks t on t.org_id = j.org_id "
        f"and t.id = j.task_id where j.org_id = %(org)s and j.status = 'ok' "
        f"and j.cell_a in (select id from ({latest}) a) and j.cell_b in (select id from ({latest}) b) "
        "order by j.task_id, j.id",
        {"org": org_id, "dataset": dataset_id},
    ).fetchall()
    return [
        {
            "ok": True,
            "task": t,
            "task_type": tt or "",
            "complexity": cx,
            "A": {"model": a},
            "B": {"model": b},
            "answer": {"overall": {"preference": p}},
            "judge_version": v,
            "judge": who,
        }
        for t, tt, cx, a, b, p, v, who in rows
    ]


def judged(conn, org_id: str, task_ids: list[str]) -> set[tuple[frozenset, str]]:
    """(the two cells, judge version) of every comparison on these tasks that is done or on its way, by any judge:
    a verdict an earlier judge gave stands."""
    rows = conn.execute(
        "select cell_a, cell_b, judge_version from replay_comparisons where org_id = %s "
        "and task_id = any(%s) and status in ('ok', 'queued', 'running')",
        (org_id, task_ids),
    ).fetchall()
    return {(frozenset((a, b)), v) for a, b, v in rows}


def queue_comparison(
    conn,
    run: Run,
    *,
    task_id: str,
    cell_a: str,
    cell_b: str,
    side_a: str,
    side_b: str,
    judge_model: str,
    judge_version: str,
    rubric: str,
) -> None:
    """Queue a comparison for the run's judging; one that failed before under the same judge is queued again."""
    conn.execute(
        "insert into replay_comparisons (org_id, id, run_id, task_id, cell_a, cell_b, side_a, side_b, judge_model, "
        "judge_version, rubric) values (%s, 'cmp_' || substr(md5(random()::text || clock_timestamp()::text), 1, 16), "
        "%s, %s, %s, %s, %s, %s, %s, %s, %s) on conflict (org_id, cell_a, cell_b, judge_model, judge_version) do update "
        "set status = 'queued', run_id = excluded.run_id, attempts = 0, error = null, claimed_at = null "
        "where replay_comparisons.status in ('error', 'cancelled')",
        (run.org_id, run.id, task_id, cell_a, cell_b, side_a, side_b, judge_model, judge_version, rubric),
    )


@dataclass
class Comparison:
    org_id: str
    id: str
    run_id: str
    task_id: str
    cell_a: str
    cell_b: str
    side_a: str
    side_b: str
    judge_model: str
    attempts: int


_CLAIM_COMPARISON = (
    """
with next as (
    select c.org_id, c.id
    from replay_comparisons c
    join replay_runs r on r.org_id = c.org_id and r.id = c.run_id
    join org_sandbox o on o.org_id = c.org_id
    where r.status = 'judging'
      and (c.status = 'queued' or (c.status = 'running' and c.claimed_at <= now() - make_interval(secs => %(judge_lease)s)))
      and c.attempts < %(cap)s
      and """
    + _SANDBOXES
    + """ < o.max_sandboxes
      and (select count(*) from replay_comparisons x where x.org_id = c.org_id and x.run_id = c.run_id
             and x.status = 'running' and x.claimed_at > now() - make_interval(secs => %(judge_lease)s))
          < coalesce((r.settings ->> 'parallel')::int, 1)
    order by r.created_at, c.created_at, c.id
    limit 1
    for update of c skip locked
)
update replay_comparisons c
   set status = 'running', claimed_at = now(), attempts = c.attempts + 1, error = null
  from next
 where c.org_id = next.org_id and c.id = next.id
returning c.org_id, c.id, c.run_id, c.task_id, c.cell_a, c.cell_b, c.side_a, c.side_b, c.judge_model, c.attempts
"""
)


def claim_comparison(conn, cap: int = MAX_ATTEMPTS) -> Comparison | None:
    """The next comparison to judge, claimed; None when there is none."""
    with mining_db.claiming(conn):
        row = conn.execute(_CLAIM_COMPARISON, {**_LEASES, "cap": cap}).fetchone()
    return Comparison(*row) if row else None


def renew_comparison(conn, cmp: Comparison) -> bool:
    """Refresh this attempt's claim; False if another worker has taken it or the comparison ended."""
    row = conn.execute(
        "update replay_comparisons set claimed_at = now() "
        "where org_id = %s and id = %s and status = 'running' and attempts = %s returning 1",
        (cmp.org_id, cmp.id, cmp.attempts),
    ).fetchone()
    return row is not None


def finish_comparison(
    conn,
    cmp: Comparison,
    *,
    status: str,
    preference: str | None = None,
    criteria: dict | None = None,
    analysis: str | None = None,
    error: str | None = None,
    cost: float | None = None,
    turns: int | None = None,
    rubric: str | None = None,
    blobs: dict | None = None,
) -> bool:
    """What the judge said; False when the claim is no longer this worker's."""
    row = conn.execute(
        "update replay_comparisons set status = %s, preference = %s, criteria = %s, analysis = %s, error = %s, "
        "cost_usd = %s, turns = %s, rubric = coalesce(%s, rubric), blobs = coalesce(%s::jsonb, blobs), "
        "finished_at = now(), claimed_at = null "
        "where org_id = %s and id = %s and status = 'running' and attempts = %s returning 1",
        (
            status,
            preference,
            _json(criteria),
            analysis,
            error,
            cost,
            turns,
            rubric,
            _json(blobs),
            cmp.org_id,
            cmp.id,
            cmp.attempts,
        ),
    ).fetchone()
    return row is not None


def release_comparison(conn, cmp: Comparison, why: str) -> None:
    """Hand a claim back without spending an attempt: its task's harness layer is being made."""
    conn.execute(
        "update replay_comparisons set status = 'queued', claimed_at = null, "
        "attempts = greatest(attempts - 1, 0), error = %s where org_id = %s and id = %s and attempts = %s",
        (why, cmp.org_id, cmp.id, cmp.attempts),
    )


def cells_of(conn, org_id: str, ids: list[str]) -> dict[str, dict]:
    """Cells as the judge reads them: {id: {detail, blobs}}."""
    rows = conn.execute(
        "select id, detail, blobs from replay_cells where org_id = %s and id = any(%s)", (org_id, ids)
    ).fetchall()
    return {i: {"detail": d, "blobs": b} for i, d, b in rows}


# -- ratings and routing evidence -----------------------------------------------------


def save_ratings(conn, org_id: str, pool: str, rows: list[dict]) -> None:
    """A pool's ratings, appended: readers take the latest per (pool, metric, scope)."""
    for r in rows:
        conn.execute(
            "insert into replay_ratings (org_id, pool, metric, scope, ratings, comparisons, tasks, method) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s)",
            (
                org_id,
                pool,
                r["metric"],
                r["scope"],
                json.dumps(r["ratings"]),
                r["comparisons"],
                r["tasks"],
                json.dumps(r["method"]),
            ),
        )


def save_routing(conn, org_id: str, pool: str, rows: list[dict], method: dict) -> None:
    """A pool's routing evidence, in place of what it held."""
    with conn.transaction():
        conn.execute("delete from replay_routing where org_id = %s and pool = %s", (org_id, pool))
        for r in rows:
            conn.execute(
                "insert into replay_routing (org_id, pool, slice, baseline, candidate, tasks, gap, quantiles, "
                "parts, cost, method) values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    org_id,
                    pool,
                    json.dumps(r["slice"]),
                    r["baseline"],
                    r["candidate"],
                    r["tasks"],
                    r["gap"],
                    json.dumps(r["quantiles"]),
                    json.dumps(r["parts"]),
                    json.dumps(r["cost"]),
                    json.dumps(method),
                ),
            )


# -- a task's harness layer ----------------------------------------------------------


def claim_layer(conn, org_id: str, snapshot_key: str, bundle: str, provider: str) -> tuple[str, str | None]:
    """(`mine`, None): this worker makes it; (`wait`, None): another is; (`ok`, ref); (`failed`, why), once it has
    failed as often as it may."""
    took = conn.execute(
        "insert into replay_images (org_id, snapshot_key, bundle, provider, status, claimed_at, attempts) "
        "values (%(o)s, %(k)s, %(b)s, %(p)s, 'running', now(), 1) "
        "on conflict (org_id, snapshot_key, bundle) do update set status = 'running', claimed_at = now(), "
        "attempts = replay_images.attempts + 1, error = null "
        "where replay_images.attempts < %(cap)s and (replay_images.status = 'failed' or (replay_images.status = "
        "'running' and replay_images.claimed_at <= now() - make_interval(secs => %(lease)s))) returning 1",
        {"o": org_id, "k": snapshot_key, "b": bundle, "p": provider, "cap": LAYER_ATTEMPTS, "lease": LAYER_LEASE_S},
    ).fetchone()
    if took:
        return "mine", None
    status, ref, error = conn.execute(
        "select status, ref, error from replay_images where org_id = %s and snapshot_key = %s and bundle = %s",
        (org_id, snapshot_key, bundle),
    ).fetchone()
    if status == "ok":
        return "ok", ref
    return ("failed", error) if status == "failed" else ("wait", None)


def finish_layer(conn, org_id: str, snapshot_key: str, bundle: str, *, ref: str | None, error: str | None) -> None:
    conn.execute(
        "update replay_images set status = %s, ref = %s, error = %s, claimed_at = null "
        "where org_id = %s and snapshot_key = %s and bundle = %s",
        ("ok" if ref else "failed", ref, error, org_id, snapshot_key, bundle),
    )


# -- what a task's cells share ---------------------------------------------------------


def prep(conn, org_id: str, task_id: str, version: int) -> tuple[list[dict], dict | None] | None:
    """(test commands, their baseline) a task's first cell made, or None when none has."""
    row = conn.execute(
        "select tests, baseline from replay_task_prep where org_id = %s and task_id = %s and version = %s",
        (org_id, task_id, version),
    ).fetchone()
    return (row[0] or [], row[1]) if row else None


def keep_prep(conn, org_id: str, task_id: str, version: int, *, tests: list[dict], baseline: dict | None) -> None:
    conn.execute(
        "insert into replay_task_prep (org_id, task_id, version, tests, baseline) values (%s, %s, %s, %s, %s) "
        "on conflict do nothing",
        (org_id, task_id, version, _json(tests), _json(baseline)),
    )


def decisions(conn, org_id: str, task_id: str) -> dict[str, dict]:
    rows = conn.execute(
        "select key, decision from replay_env_cache where org_id = %s and task_id = %s", (org_id, task_id)
    ).fetchall()
    return {k: d for k, d in rows}


def keep_decisions(conn, org_id: str, task_id: str, made: dict[str, dict]) -> None:
    """The environment agent's decisions, the first of each standing: every model gets the same answer."""
    for key, decision in made.items():
        conn.execute(
            "insert into replay_env_cache (org_id, task_id, key, decision) values (%s, %s, %s, %s) "
            "on conflict do nothing",
            (org_id, task_id, key, json.dumps(decision)),
        )


# -- what the gateway captured of a cell ---------------------------------------------


def _kind(part: str) -> str:
    return "agent" if part.startswith("agent-") else {"grader": "grade", "judge": "judge"}.get(part, "replay")


def spend(conn, org_id: str, cell_id: str) -> dict[str, float]:
    """What a cell's calls cost so far, as the gateway priced them: the candidate's (`agent`), the grader's
    (`grade`), and the simulated user's and environment agent's together (`replay`). Read as capture holds them,
    which writes behind the calls, so the last of them can be missing until `reprice`."""
    rows = conn.execute(
        f"select split_part({_PART}, '/', 2), coalesce(sum(cost_usd), 0) from requests "
        f"where org_id = %s and {_PART} like %s group by 1",
        (org_id, f"{cell_id}/%"),
    ).fetchall()
    out = {"agent": 0.0, "grade": 0.0, "replay": 0.0}
    for part, cost in rows:
        out[_kind(part)] += float(cost)
    return out


def part_spend(conn, org_id: str, part: str) -> float:
    """What the calls tagged with one part cost (`<comparison>/judge`)."""
    return float(
        conn.execute(
            f"select coalesce(sum(cost_usd), 0) from requests where org_id = %s and {_PART} = %s", (org_id, part)
        ).fetchone()[0]
    )


def costs_of(conn, org_id: str, ids: list[str]) -> dict[str, dict[str, float]]:
    """What the gateway priced each of `ids`' calls at (cells', a study's session runs', comparisons'), by
    `spend`'s kinds and `judge`: one read of capture for all of them. One capture holds no call of is left out."""
    if not ids:
        return {}
    rows = conn.execute(
        "select split_part(part, '/', 1), split_part(part, '/', 2), coalesce(sum(cost_usd), 0) "
        f"from (select {_PART} as part, cost_usd from requests where org_id = %s) r "
        "where split_part(part, '/', 1) = any(%s) group by 1, 2",
        (org_id, ids),
    ).fetchall()
    out: dict[str, dict[str, float]] = {}
    for owner, part, cost in rows:
        kinds = out.setdefault(owner, {"agent": 0.0, "grade": 0.0, "replay": 0.0, "judge": 0.0})
        kinds[_kind(part)] += float(cost)
    return out


def reprice(conn, run: Run) -> None:
    """The run's cells and comparisons costed again from capture, once it is done or rated cancelled: each wrote
    its cost as it finished, while capture could still be writing its last calls (docs/task-replay.md §7). One
    capture holds no call of keeps what it wrote."""
    key = (run.org_id, run.id)
    cells = [r[0] for r in conn.execute("select id from replay_cells where org_id = %s and run_id = %s", key)]
    cmps = [r[0] for r in conn.execute("select id from replay_comparisons where org_id = %s and run_id = %s", key)]
    costs = costs_of(conn, run.org_id, cells + cmps)
    for i in cells:
        if c := costs.get(i):
            conn.execute(
                "update replay_cells set agent_cost_usd = %s, grade_cost_usd = %s, replay_cost_usd = %s "
                "where org_id = %s and id = %s",
                (c["agent"], c["grade"], c["replay"], run.org_id, i),
            )
    for i in cmps:
        if c := costs.get(i):
            conn.execute(
                "update replay_comparisons set cost_usd = %s where org_id = %s and id = %s", (c["judge"], run.org_id, i)
            )


def _json(value) -> str | None:
    return None if value is None else json.dumps(value)


_IN_FLIGHT = [
    ("cells", "replay_cells", LEASE_S),
    ("comparisons", "replay_comparisons", JUDGE_LEASE_S),
    ("harness layers", "replay_images", LAYER_LEASE_S),
    ("study runs", "study_runs", STUDY_RUN_LEASE_S),
    ("study comparisons", "study_comparisons", JUDGE_LEASE_S),
]


def in_flight(conn) -> dict[str, int]:
    """The replay worker's claims whose leases hold, by kind, leaving out kinds with none: what a restart would
    strand until each lease lapses (`busy --replay`)."""
    held = {}
    for kind, table, lease_s in _IN_FLIGHT:
        n = conn.execute(
            f"select count(*) from {table} where status = 'running' and claimed_at > now() - make_interval(secs => %s)",
            (lease_s,),
        ).fetchone()[0]
        if n:
            held[kind] = n
    return held
