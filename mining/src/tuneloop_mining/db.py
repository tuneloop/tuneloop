"""The mining service's Postgres: the gateway's, through the tables of
migrations 029 (datasets, candidates) and 033 (snapshots, `org_sandbox`).

There is no queue. A snapshot row is its own claim, taken with a lease as
`router mine` takes a dataset: `claim_task` inserts a `running` row for the
next candidate of a `ready` dataset that has none, or takes over one whose
lease lapsed or that failed, while its organization runs fewer than its cap.
A conflict on the row's key is how two workers never take the same one.
"""

from __future__ import annotations

import gzip
import json
from dataclasses import dataclass

import psycopg

LEASE_S = 4 * 3600  # longer than a sandbox lives (3h)
MAX_ATTEMPTS = 3


@dataclass
class Task:
    org_id: str
    key: str
    session_id: str
    agent_id: str
    first_request_id: str
    last_request_id: str
    task_type: str
    provider: str


def connect(url: str) -> psycopg.Connection:
    return psycopg.connect(url, autocommit=True)


_CLAIM = """
with next as (
    select c.org_id, c.session_id, c.agent_id, c.first_request_id, c.last_request_id, c.task_type, o.provider,
           left(encode(sha256(convert_to(concat_ws('|', c.session_id, c.agent_id, c.first_request_id,
                                                   c.last_request_id, c.task_type, o.provider,
                                                   coalesce(o.modal_token_id, ''), %(version)s::text), 'UTF8')),
                       'hex'), 24) as key
    from datasets d
    join dataset_sessions ds on ds.org_id = d.org_id and ds.dataset_id = d.id
    join tr_candidates c on c.org_id = d.org_id and c.session_id = ds.session_id
                        and c.fingerprint = d.fingerprint and c.segmenter_version = d.segmenter_version
    join org_sandbox o on o.org_id = d.org_id
    where d.status = 'ready'
      and (select count(*) from tr_snapshots r where r.org_id = d.org_id and r.status = 'running'
             and r.claimed_at > now() - make_interval(secs => %(lease)s)) < o.max_sandboxes
      -- A session whose snapshot is being made: its tasks wait for it.
      and not exists (select 1 from tr_session_snapshots ss where ss.org_id = c.org_id and ss.session_id = c.session_id
                        and ss.status = 'running' and ss.claimed_at > now() - make_interval(secs => %(lease)s))
    order by d.created_at, c.session_id, c.first_request_id, c.agent_id
)
insert into tr_snapshots (org_id, key, session_id, agent_id, first_request_id, last_request_id, task_type, provider,
                          status, version, claimed_at, attempts)
select n.org_id, n.key, n.session_id, n.agent_id, n.first_request_id, n.last_request_id, n.task_type, n.provider,
       'running', %(version)s, now(), 1
from next n
where not exists (
    select 1 from tr_snapshots s where s.org_id = n.org_id and s.key = n.key
      and (s.status in ('ok', 'dropped') or s.attempts >= %(cap)s
           or (s.status = 'running' and s.claimed_at > now() - make_interval(secs => %(lease)s))))
limit 1
on conflict (org_id, key) do update
    set status = 'running', claimed_at = now(), attempts = tr_snapshots.attempts + 1
    where tr_snapshots.attempts < %(cap)s
      and (tr_snapshots.status = 'failed'
           or (tr_snapshots.status = 'running' and tr_snapshots.claimed_at <= now() - make_interval(secs => %(lease)s)))
returning org_id, key, session_id, agent_id, first_request_id, last_request_id, task_type, provider
"""


def claim_task(conn: psycopg.Connection, version: int, lease_s: int = LEASE_S,
               cap_attempts: int = MAX_ATTEMPTS) -> Task | None:
    """The next task to snapshot, claimed; None when there is none."""
    row = conn.execute(_CLAIM, {"version": version, "lease": lease_s, "cap": cap_attempts}).fetchone()
    return Task(*row) if row else None


def finish_task(conn: psycopg.Connection, task: Task, *, status: str, ref: str | None, reasons: list[str],
                state: dict | None, reference: dict | None, summary: dict | None, seconds: float,
                session_key: str | None) -> None:
    """What the run came to. A failure's lease is let go, so it is tried again
    at once, up to its cap."""
    conn.execute(
        "update tr_snapshots set status = %s, ref = %s, reasons = %s, state = %s, reference = %s, summary = %s, "
        "seconds = %s, session_key = %s, claimed_at = case when %s = 'failed' then null else claimed_at end "
        "where org_id = %s and key = %s",
        (status, ref, json.dumps(reasons), _json(state), _json(reference), _json(summary), seconds, session_key, status,
         task.org_id, task.key))


def release_task(conn: psycopg.Connection, task: Task, why: str) -> None:
    """Hand a claim back without spending an attempt: the task can't start
    yet (its session's snapshot is another worker's to make)."""
    conn.execute("update tr_snapshots set status = 'failed', attempts = greatest(attempts - 1, 0), claimed_at = null, "
                 "reasons = %s where org_id = %s and key = %s", (json.dumps([why]), task.org_id, task.key))


def _json(value) -> str | None:
    return json.dumps(value) if value is not None else None


def document(conn: psycopg.Connection, org_id: str, session_id: str) -> dict | None:
    """A session's stored document (`session_blobs`, gzipped JSON)."""
    row = conn.execute("select gz from session_blobs where org_id = %s and session_id = %s", (org_id, session_id)).fetchone()
    return json.loads(gzip.decompress(row[0])) if row else None


def openings(conn: psycopg.Connection, org_id: str, request_ids: list[str]) -> set[str]:
    """Which of these requests open a turn: `user` and `subagent` ones."""
    rows = conn.execute("select id from requests where org_id = %s and id = any(%s) and turn_kind in ('user', 'subagent')",
                        (org_id, request_ids)).fetchall()
    return {r[0] for r in rows}


@dataclass
class Setup:
    org_id: str
    provider: str
    modal_token_id: str | None
    modal_token_secret: dict | None  # sealed
    base_image: str | None
    max_sandboxes: int


def setup(conn: psycopg.Connection, org_id: str) -> Setup | None:
    row = conn.execute("select org_id, provider, modal_token_id, modal_token_secret, base_image, max_sandboxes "
                       "from org_sandbox where org_id = %s", (org_id,)).fetchone()
    return Setup(*row) if row else None


def unchecked(conn: psycopg.Connection) -> list[Setup]:
    """Setups saved since the service last checked them."""
    rows = conn.execute("select org_id, provider, modal_token_id, modal_token_secret, base_image, max_sandboxes "
                        "from org_sandbox where checked_at is null").fetchall()
    return [Setup(*r) for r in rows]


def checked(conn: psycopg.Connection, org_id: str, error: str | None) -> None:
    conn.execute("update org_sandbox set checked_at = now(), check_error = %s where org_id = %s", (error, org_id))


def session_snapshot(conn: psycopg.Connection, org_id: str, key: str) -> tuple[str, str | None, list[str]] | None:
    """(status, ref, reasons) of a session snapshot, if one was started."""
    row = conn.execute("select status, ref, reasons from tr_session_snapshots where org_id = %s and key = %s",
                       (org_id, key)).fetchone()
    return (row[0], row[1], row[2] or []) if row else None


def claim_session_snapshot(conn: psycopg.Connection, org_id: str, key: str, session_id: str, provider: str,
                           checkouts: list[dict], lease_s: int = LEASE_S) -> bool:
    """Take the making of a session snapshot: True when this worker should."""
    row = conn.execute(
        "insert into tr_session_snapshots (org_id, key, session_id, provider, status, checkouts, claimed_at, attempts) "
        "values (%s, %s, %s, %s, 'running', %s, now(), 1) "
        "on conflict (org_id, key) do update set status = 'running', claimed_at = now(), "
        "attempts = tr_session_snapshots.attempts + 1 "
        "where tr_session_snapshots.status = 'failed' and tr_session_snapshots.attempts < %s "
        "or (tr_session_snapshots.status = 'running' and tr_session_snapshots.claimed_at <= now() - make_interval(secs => %s)) "
        "returning key", (org_id, key, session_id, provider, json.dumps(checkouts), MAX_ATTEMPTS, lease_s)).fetchone()
    return row is not None


def finish_session_snapshot(conn: psycopg.Connection, org_id: str, key: str, *, status: str, ref: str | None,
                            reasons: list[str], seconds: float) -> None:
    conn.execute("update tr_session_snapshots set status = %s, ref = %s, reasons = %s, seconds = %s, "
                 "claimed_at = case when %s = 'failed' then null else claimed_at end where org_id = %s and key = %s",
                 (status, ref, json.dumps(reasons), seconds, status, org_id, key))
