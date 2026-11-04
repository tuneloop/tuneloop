"""Replay's Postgres (docs/task-replay.md §4, §10): the gateway's
`replay_runs`, `replay_cells`, `replay_images`, `replay_task_prep` and
`replay_env_cache` (migration 041), and what the gateway captured of a
cell's calls (`requests`).

There is no queue: a run's cells are its queue. A cell is claimed with a lease
as every mining job is, while its organization runs fewer sandboxes than its
cap (snapshots, verifications, harness layers and cells together) and its run
fewer cells than its parallel setting. A worker presents its claim's attempt
number with every write, so one whose lease lapsed and was taken over writes
nothing.
"""

from __future__ import annotations

import json
from dataclasses import dataclass

LEASE_S = 45 * 60  # renewed after every agent run and grader turn
LAYER_LEASE_S = 3600
MAX_ATTEMPTS = 2  # a cell whose worker died this often is an error
LAYER_ATTEMPTS = 3
SNAPSHOT_LEASE_S, VERIFY_LEASE_S = 4 * 3600, 2 * 3600  # mining's (`tuneloop_mining.db`)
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
       and x.claimed_at > now() - make_interval(secs => %(lease)s)))"""

_CLAIM = """
with next as (
    select c.org_id, c.id
    from replay_cells c
    join replay_runs r on r.org_id = c.org_id and r.id = c.run_id
    join org_sandbox o on o.org_id = c.org_id
    where r.status in ('queued', 'running')
      and (c.status = 'queued' or (c.status = 'running' and c.claimed_at <= now() - make_interval(secs => %(lease)s)))
      and c.attempts < %(cap)s
      and """ + _SANDBOXES + """ < o.max_sandboxes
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

_LEASES = {"lease": LEASE_S, "layer_lease": LAYER_LEASE_S, "snapshot_lease": SNAPSHOT_LEASE_S,
           "verify_lease": VERIFY_LEASE_S}


def claim_cell(conn, cap: int = MAX_ATTEMPTS) -> Cell | None:
    """The next cell to run, claimed, and its run marked running; None when there is none."""
    row = conn.execute(_CLAIM, {**_LEASES, "cap": cap}).fetchone()
    if not row:
        return None
    org_id, cell_id, run_id, task_id, model, harness, attempts = row
    settings, dataset_id = conn.execute(
        "update replay_runs set status = case when status = 'queued' then 'running' else status end, "
        "started_at = coalesce(started_at, now()) where org_id = %s and id = %s returning settings, dataset_id",
        (org_id, run_id)).fetchone()
    return Cell(org_id, cell_id, run_id, task_id, model, harness, attempts, settings, dataset_id)


def renew(conn, cell: Cell) -> str:
    """Hold the claim a while longer: `mine`; `cancelled` when its run was cancelled meanwhile; `lost` when its
    lease lapsed and another worker has it."""
    row = conn.execute(
        "update replay_cells c set claimed_at = now() where c.org_id = %s and c.id = %s and c.status = 'running' "
        "and c.attempts = %s returning (select status from replay_runs r where r.org_id = c.org_id and r.id = c.run_id)",
        (cell.org_id, cell.id, cell.attempts)).fetchone()
    if not row:
        return "lost"
    return "cancelled" if row[0] == "cancelled" else "mine"


def finish_cell(conn, cell: Cell, *, status: str, seconds: float, stopped_reason: str | None = None,
                error: str | None = None, detail: dict | None = None, blobs: dict | None = None,
                costs: dict | None = None, score: float | None = None, verdict: str | None = None,
                checks: list | None = None) -> bool:
    """What the cell came to; False when the claim is no longer this worker's."""
    costs = costs or {}
    row = conn.execute(
        "update replay_cells set status = %s, seconds = %s, stopped_reason = %s, error = %s, "
        "detail = coalesce(%s::jsonb, detail), blobs = coalesce(%s::jsonb, blobs), "
        "agent_cost_usd = %s, grade_cost_usd = %s, replay_cost_usd = %s, score = %s, verdict = %s, "
        "checks = %s::jsonb, finished_at = now(), claimed_at = null "
        "where org_id = %s and id = %s and status = 'running' and attempts = %s returning 1",
        (status, seconds, stopped_reason, error, _json(detail), _json(blobs), costs.get("agent"), costs.get("grade"),
         costs.get("replay"), score, verdict, json.dumps(checks or []), cell.org_id, cell.id, cell.attempts)).fetchone()
    return row is not None


def release_cell(conn, cell: Cell, why: str) -> None:
    """Hand a claim back without spending an attempt: the cell can't start yet."""
    conn.execute("update replay_cells set status = 'queued', claimed_at = null, attempts = greatest(attempts - 1, 0), "
                 "error = %s where org_id = %s and id = %s and attempts = %s",
                 (why, cell.org_id, cell.id, cell.attempts))


def close_runs(conn) -> list[tuple[str, str]]:
    """Runs whose cells have all ended, marked done: (org, run). A cell whose worker died on its last attempt has
    ended too, in an error."""
    conn.execute("update replay_cells set status = 'error', finished_at = now(), "
                 "error = 'its worker stopped answering, ' || attempts || ' times' "
                 "where status = 'running' and claimed_at <= now() - make_interval(secs => %s) and attempts >= %s",
                 (LEASE_S, MAX_ATTEMPTS))
    rows = conn.execute(
        "update replay_runs r set status = 'done', finished_at = now() "
        "where r.status in ('queued', 'running') and not exists (select 1 from replay_cells c "
        "where c.org_id = r.org_id and c.run_id = r.id and c.status in ('queued', 'running')) "
        "returning r.org_id, r.id").fetchall()
    return sorted((o, i) for o, i in rows)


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
        {"o": org_id, "k": snapshot_key, "b": bundle, "p": provider, "cap": LAYER_ATTEMPTS,
         "lease": LAYER_LEASE_S}).fetchone()
    if took:
        return "mine", None
    status, ref, error = conn.execute(
        "select status, ref, error from replay_images where org_id = %s and snapshot_key = %s and bundle = %s",
        (org_id, snapshot_key, bundle)).fetchone()
    if status == "ok":
        return "ok", ref
    return ("failed", error) if status == "failed" else ("wait", None)


def finish_layer(conn, org_id: str, snapshot_key: str, bundle: str, *, ref: str | None, error: str | None) -> None:
    conn.execute("update replay_images set status = %s, ref = %s, error = %s, claimed_at = null "
                 "where org_id = %s and snapshot_key = %s and bundle = %s",
                 ("ok" if ref else "failed", ref, error, org_id, snapshot_key, bundle))


# -- what a task's cells share ---------------------------------------------------------

def prep(conn, org_id: str, task_id: str, version: int) -> tuple[str | None, dict | None] | None:
    row = conn.execute("select test_cmd, baseline from replay_task_prep where org_id = %s and task_id = %s "
                       "and version = %s", (org_id, task_id, version)).fetchone()
    return (row[0], row[1]) if row else None


def keep_prep(conn, org_id: str, task_id: str, version: int, *, test_cmd: str | None, baseline: dict | None) -> None:
    conn.execute("insert into replay_task_prep (org_id, task_id, version, test_cmd, baseline) values (%s, %s, %s, %s, %s) "
                 "on conflict do nothing", (org_id, task_id, version, test_cmd, _json(baseline)))


def decisions(conn, org_id: str, task_id: str) -> dict[str, dict]:
    rows = conn.execute("select key, decision from replay_env_cache where org_id = %s and task_id = %s",
                        (org_id, task_id)).fetchall()
    return {k: d for k, d in rows}


def keep_decisions(conn, org_id: str, task_id: str, made: dict[str, dict]) -> None:
    """The environment agent's decisions, the first of each standing: every model gets the same answer."""
    for key, decision in made.items():
        conn.execute("insert into replay_env_cache (org_id, task_id, key, decision) values (%s, %s, %s, %s) "
                     "on conflict do nothing", (org_id, task_id, key, json.dumps(decision)))


# -- what the gateway captured of a cell ---------------------------------------------

def spend(conn, org_id: str, cell_id: str) -> dict[str, float]:
    """What a cell's calls cost, as the gateway priced them: the candidate's (`agent`), the grader's (`grade`), and
    the simulated user's and environment agent's together (`replay`)."""
    rows = conn.execute(
        f"select split_part({_PART}, '/', 2), coalesce(sum(cost_usd), 0) from requests "
        f"where org_id = %s and {_PART} like %s group by 1", (org_id, f"{cell_id}/%")).fetchall()
    out = {"agent": 0.0, "grade": 0.0, "replay": 0.0}
    for part, cost in rows:
        kind = "agent" if part.startswith("agent-") else "grade" if part == "grader" else "replay"
        out[kind] += float(cost)
    return out


def candidate_sessions(conn, org_id: str, cell_id: str) -> list[str]:
    """The sessions the candidate's calls opened, first first: what its transcript is rebuilt from."""
    rows = conn.execute(
        f"select session_id from requests where org_id = %s and {_PART} like %s and session_id is not null "
        "group by session_id order by min(received_at)", (org_id, f"{cell_id}/agent-%")).fetchall()
    return [r[0] for r in rows]


def calls_captured(conn, org_id: str, cell_id: str, part: str) -> int:
    return conn.execute(f"select count(*) from requests where org_id = %s and {_PART} = %s",
                        (org_id, f"{cell_id}/{part}")).fetchone()[0]


def _json(value) -> str | None:
    return None if value is None else json.dumps(value)
