"""Replay's Postgres (docs/internal/studies.md): the gateway's `replay_ratings`,
`replay_task_prep` and `replay_env_cache` (migration 041) and `harness_images`
(064), which a study's runs and judging share, and what the gateway captured
of a run's or a comparison's calls (`requests`).

A study's runs and comparisons are claimed in `study/db.py` with a lease, as
every mining job is, while their organization runs fewer sandboxes than its
cap (`_SANDBOXES`: preps, sessions' references, harness image builds, runs and comparisons
together). A
worker presents its claim's attempt number with every write, so one whose
lease lapsed and was taken over writes nothing.
"""

from __future__ import annotations

import json
from dataclasses import dataclass

# Renewed after the harness image is ready and after starting the judge sandbox. Cover its whole bounded life,
# including bundle fetches and worktree preparation, with an hour for startup and writing the result.
JUDGE_SANDBOX_S = 2 * 3600
JUDGE_LEASE_S = JUDGE_SANDBOX_S + 3600
# A harness image's build, with its wait for the Docker engine's other saves (a session snapshot's build) first.
IMAGE_LEASE_S = 3 * 3600
MAX_ATTEMPTS = 2  # a run whose worker died this often is an error
IMAGE_ATTEMPTS = 3
PREP_LEASE_S = 4 * 3600  # a session's prep, mining's (`tuneloop_mining.db.LEASE_PREP_S`)
REFERENCE_LEASE_S = (
    15 * 60
)  # a session's reference, renewed as it goes: mining's (`tuneloop_mining.db.LEASE_REFERENCE_S`)
# A study's session run (docs/internal/studies.md): renewed after every agent run, of at most `cell.SESSION_LIMITS`' two hours,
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


# What an organization has running: every kind of sandbox, while its lease holds.
_SANDBOXES = """(
    (select count(*) from harness_images i where i.org_id = c.org_id and i.status = 'running'
       and i.claimed_at > now() - make_interval(secs => %(image_lease)s))
  + (select count(*) from session_prep p where p.org_id = c.org_id and p.status = 'running'
       and p.claimed_at > now() - make_interval(secs => %(prep_lease)s))
  + (select count(*) from session_references r where r.org_id = c.org_id and r.status = 'running'
       and r.claimed_at > now() - make_interval(secs => %(reference_lease)s))
  + (select count(*) from study_runs y where y.org_id = c.org_id and y.status = 'running'
       and y.claimed_at > now() - make_interval(secs => %(study_lease)s))
  + (select count(*) from study_comparisons k where k.org_id = c.org_id and k.status = 'running'
       and k.claimed_at > now() - make_interval(secs => %(judge_lease)s)))"""

_LEASES = {
    "image_lease": IMAGE_LEASE_S,
    "prep_lease": PREP_LEASE_S,
    "reference_lease": REFERENCE_LEASE_S,
    "judge_lease": JUDGE_LEASE_S,
    "study_lease": STUDY_RUN_LEASE_S,
}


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


# -- an organization's harness image ----------------------------------------------------


def claim_image(conn, org_id: str, provider: str, bundle: str, how: str = "build") -> tuple[str, str | None]:
    """(`mine`, None): this worker makes it, `how` (`pull` or `build`), from now; (`wait`, None): another is;
    (`ok`, ref); (`failed`, why), once it has failed as often as it may."""
    took = conn.execute(
        "insert into harness_images (org_id, provider, bundle, status, claimed_at, started_at, how, attempts) "
        "values (%(o)s, %(p)s, %(b)s, 'running', now(), now(), %(how)s, 1) "
        "on conflict (org_id, provider, bundle) do update set status = 'running', claimed_at = now(), "
        "started_at = now(), finished_at = null, how = %(how)s, attempts = harness_images.attempts + 1, error = null "
        "where harness_images.attempts < %(cap)s and (harness_images.status = 'failed' or (harness_images.status = "
        "'running' and harness_images.claimed_at <= now() - make_interval(secs => %(lease)s))) returning 1",
        {"o": org_id, "p": provider, "b": bundle, "how": how, "cap": IMAGE_ATTEMPTS, "lease": IMAGE_LEASE_S},
    ).fetchone()
    if took:
        return "mine", None
    status, ref, error = conn.execute(
        "select status, ref, error from harness_images where org_id = %s and provider = %s and bundle = %s",
        (org_id, provider, bundle),
    ).fetchone()
    if status == "ok":
        return "ok", ref
    return ("failed", error) if status == "failed" else ("wait", None)


def images_wanted(conn, bundle: str, providers: tuple[str, ...]) -> list[str]:
    """The organizations with a study under way (picking its sessions, or prepping and running them) on one of
    `providers` whose harness image of `bundle` `claim_image` would let a worker build: none yet, or one that
    failed with attempts left, or one whose worker's lease lapsed."""
    rows = conn.execute(
        "select distinct s.org_id from studies s join org_sandbox o on o.org_id = s.org_id "
        "where s.status in ('selecting', 'running') and o.provider = any(%(providers)s) "
        "and not exists (select 1 from harness_images i where i.org_id = s.org_id and i.provider = o.provider "
        "and i.bundle = %(b)s and (i.status = 'ok' or i.attempts >= %(cap)s or (i.status = 'running' "
        "and i.claimed_at > now() - make_interval(secs => %(lease)s)))) order by 1",
        {"providers": list(providers), "b": bundle, "cap": IMAGE_ATTEMPTS, "lease": IMAGE_LEASE_S},
    ).fetchall()
    return [org_id for (org_id,) in rows]


def image_built(conn, org_id: str, provider: str, bundle: str) -> None:
    """The image this worker claimed to pull is built instead: the pull failed."""
    conn.execute(
        "update harness_images set how = 'build' where org_id = %s and provider = %s and bundle = %s",
        (org_id, provider, bundle),
    )


def finish_image(conn, org_id: str, provider: str, bundle: str, *, ref: str | None, error: str | None) -> None:
    conn.execute(
        "update harness_images set status = %s, ref = %s, error = %s, claimed_at = null, finished_at = now() "
        "where org_id = %s and provider = %s and bundle = %s",
        ("ok" if ref else "failed", ref, error, org_id, provider, bundle),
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


def _json(value) -> str | None:
    return None if value is None else json.dumps(value)


_IN_FLIGHT = [
    ("harness images", "harness_images", IMAGE_LEASE_S),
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
