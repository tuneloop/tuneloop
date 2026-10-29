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
import hashlib
import json
from dataclasses import dataclass, field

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


# A task snapshot's key: the candidate's span and type (`c`), the provider and
# Modal token it is made with (`o`), and the planner's version. `snapshot_key`
# is the same in Python.
_SNAPSHOT_KEY = """left(encode(sha256(convert_to(concat_ws('|', c.session_id, c.agent_id, c.first_request_id,
                                                   c.last_request_id, c.task_type, o.provider,
                                                   coalesce(o.modal_token_id, ''), %({version})s::text), 'UTF8')),
                       'hex'), 24)"""


def snapshot_key(session_id: str, agent_id: str, first_request_id: str, last_request_id: str, task_type: str,
                 provider: str, modal_token_id: str | None, version: int) -> str:
    body = "|".join([session_id, agent_id, first_request_id, last_request_id, task_type, provider, modal_token_id or "",
                     str(version)])
    return hashlib.sha256(body.encode()).hexdigest()[:24]


_CLAIM = """
with next as (
    select c.org_id, c.session_id, c.agent_id, c.first_request_id, c.last_request_id, c.task_type, o.provider,
           """ + _SNAPSHOT_KEY.format(version="version") + """ as key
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
                session_key: str | None, ended: dict | None = None) -> None:
    """What the run came to. A failure's lease is let go, so it is tried again
    at once, up to its cap."""
    conn.execute(
        "update tr_snapshots set status = %s, ref = %s, reasons = %s, state = %s, reference = %s, ended = %s, "
        "summary = %s, seconds = %s, session_key = %s, claimed_at = case when %s = 'failed' then null else claimed_at end "
        "where org_id = %s and key = %s",
        (status, ref, json.dumps(reasons), _json(state), _json(reference), _json(ended), _json(summary), seconds,
         session_key, status, task.org_id, task.key))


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
    mining_model: str | None = None  # a gateway model id
    mining_key: dict | None = None  # the gateway key it is asked on, sealed


_SETUP = ("select org_id, provider, modal_token_id, modal_token_secret, base_image, max_sandboxes, mining_model, "
          "mining_key from org_sandbox")


def setup(conn: psycopg.Connection, org_id: str) -> Setup | None:
    row = conn.execute(f"{_SETUP} where org_id = %s", (org_id,)).fetchone()
    return Setup(*row) if row else None


def unchecked(conn: psycopg.Connection, settle_s: int = 0) -> list[Setup]:
    """Setups saved since the service last checked them, at least `settle_s`
    ago: a key minted with the setup reaches the gateway on its next reconcile
    pass, every 30s."""
    rows = conn.execute(f"{_SETUP} where checked_at is null and updated_at <= now() - make_interval(secs => %s)",
                        (settle_s,)).fetchall()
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


# --- drafts (migration 034) ----------------------------------------------------------

MAX_DRAFTS = 4  # draft runs at once per organization: each asks its model, and none needs a sandbox
# How long after a setup is saved before its Mining key is used: a key the
# control plane minted reaches the gateway on its next reconcile pass, every 30s.
SETTLE_S = 60


@dataclass
class DraftJob:
    org_id: str
    task_key: str
    draft_version: int
    session_id: str
    agent_id: str
    first_request_id: str
    last_request_id: str
    snapshot_key: str
    dataset_id: str
    task_type: str = ""
    turns: int = 0
    labels: dict = field(default_factory=dict)


_CLAIM_DRAFT = """
with next as (
    select c.org_id, c.session_id, c.agent_id, c.first_request_id, c.last_request_id, s.key as snapshot_key,
           d.id as dataset_id,
           left(encode(sha256(convert_to(concat_ws('|', c.session_id, c.agent_id, c.first_request_id,
                                                   c.last_request_id, c.task_type), 'UTF8')), 'hex'), 24) as task_key
    from datasets d
    join dataset_sessions ds on ds.org_id = d.org_id and ds.dataset_id = d.id
    join tr_candidates c on c.org_id = d.org_id and c.session_id = ds.session_id
                        and c.fingerprint = d.fingerprint and c.segmenter_version = d.segmenter_version
    join org_sandbox o on o.org_id = d.org_id and o.mining_model is not null and o.mining_key is not null
                      and o.updated_at <= now() - make_interval(secs => %(settle)s)
    -- The snapshot the snapshot claim makes for it now: with this provider, at this version.
    join tr_snapshots s on s.org_id = c.org_id and s.key = """ + _SNAPSHOT_KEY.format(version="snapshots") + """
                       and s.status = 'ok'
    where d.status = 'ready'
      and (select count(*) from tr_draft_jobs j where j.org_id = d.org_id and j.status = 'running'
             and j.claimed_at > now() - make_interval(secs => %(lease)s)) < %(per_org)s
    order by d.created_at, c.session_id, c.first_request_id, c.agent_id
)
insert into tr_draft_jobs (org_id, task_key, draft_version, session_id, agent_id, first_request_id, last_request_id,
                           snapshot_key, dataset_id, status, claimed_at, attempts)
select n.org_id, n.task_key, %(version)s, n.session_id, n.agent_id, n.first_request_id, n.last_request_id,
       n.snapshot_key, n.dataset_id, 'running', now(), 1
from next n
where not exists (
    select 1 from tr_draft_jobs j where j.org_id = n.org_id and j.task_key = n.task_key and j.draft_version = %(version)s
      and (j.status in ('ok', 'dropped') or j.attempts >= %(cap)s
           or (j.status = 'running' and j.claimed_at > now() - make_interval(secs => %(lease)s))))
limit 1
on conflict (org_id, task_key, draft_version) do update
    set status = 'running', claimed_at = now(), attempts = tr_draft_jobs.attempts + 1,
        snapshot_key = excluded.snapshot_key, dataset_id = excluded.dataset_id
    where tr_draft_jobs.attempts < %(cap)s
      and (tr_draft_jobs.status = 'failed'
           or (tr_draft_jobs.status = 'running' and tr_draft_jobs.claimed_at <= now() - make_interval(secs => %(lease)s)))
returning org_id, task_key, draft_version, session_id, agent_id, first_request_id, last_request_id, snapshot_key,
          dataset_id
"""


def claim_draft(conn: psycopg.Connection, draft_version: int, snapshot_version: int, lease_s: int = 3600,
                cap_attempts: int = MAX_ATTEMPTS, per_org: int = MAX_DRAFTS,
                settle_s: int = SETTLE_S) -> DraftJob | None:
    """The next task to draft, claimed: one of a ready dataset whose snapshot
    is ok, in an organization that has chosen its mining model, saved long
    enough ago for its key to work."""
    row = conn.execute(_CLAIM_DRAFT, {"version": draft_version, "snapshots": snapshot_version, "lease": lease_s,
                                      "cap": cap_attempts, "per_org": per_org, "settle": settle_s}).fetchone()
    if not row:
        return None
    job = DraftJob(*row)
    # The candidate under the dataset's question: an older question's for the same span is another task.
    cand = conn.execute(
        "select c.task_type, c.turns, c.labels from tr_candidates c "
        "join datasets d on d.org_id = c.org_id and d.id = %s "
        "and c.fingerprint = d.fingerprint and c.segmenter_version = d.segmenter_version "
        "where c.org_id = %s and c.session_id = %s and c.agent_id = %s and c.first_request_id = %s "
        "and c.last_request_id = %s",
        (job.dataset_id, job.org_id, job.session_id, job.agent_id, job.first_request_id, job.last_request_id)).fetchone()
    if cand:
        job.task_type, job.turns, job.labels = cand
    return job


def finish_draft(conn: psycopg.Connection, job: DraftJob, *, status: str, reasons: list[str], input_tokens: int,
                 output_tokens: int, seconds: float) -> None:
    """What the run came to. A failure's lease is let go, so it is tried again
    at once, up to its cap. Tokens add up across tries: each was paid for."""
    conn.execute(
        "update tr_draft_jobs set status = %s, reasons = %s, input_tokens = input_tokens + %s, "
        "output_tokens = output_tokens + %s, seconds = %s, "
        "claimed_at = case when %s = 'failed' then null else claimed_at end "
        "where org_id = %s and task_key = %s and draft_version = %s",
        (status, json.dumps(reasons), input_tokens, output_tokens, seconds, status, job.org_id, job.task_key,
         job.draft_version))


def snapshot_row(conn: psycopg.Connection, org_id: str, key: str) -> dict | None:
    row = conn.execute("select state, reference, ended, summary from tr_snapshots where org_id = %s and key = %s",
                       (org_id, key)).fetchone()
    return dict(zip(("state", "reference", "ended", "summary"), row)) if row else None


@dataclass
class Draft:
    version: int
    parent_version: int | None
    stage: str
    spec: dict
    spec_hash: str


def latest_draft(conn: psycopg.Connection, org_id: str, task_key: str, stage: str | None = None) -> Draft | None:
    row = conn.execute("select version, parent_version, stage, spec, spec_hash from tr_task_drafts "
                       "where org_id = %s and task_key = %s and (%s::text is null or stage = %s) "
                       "order by version desc limit 1", (org_id, task_key, stage, stage)).fetchone()
    return Draft(*row) if row else None


def save_draft(conn: psycopg.Connection, org_id: str, task_key: str, spec, parent: int | None = None) -> int | None:
    """Keep a spec as the task's next version; None when a draft is the same
    as the last draft (its curation, if any, stands)."""
    digest = spec.content_hash()
    stage = spec.provenance.stage
    if stage == "draft":
        last = latest_draft(conn, org_id, task_key, stage="draft")
        if last and last.spec_hash == digest:
            return None
    row = conn.execute(
        "insert into tr_task_drafts (org_id, task_key, version, parent_version, stage, spec, spec_hash, produced_by, model) "
        "select %s, %s, coalesce(max(version), 0) + 1, %s, %s, %s, %s, %s, %s from tr_task_drafts "
        "where org_id = %s and task_key = %s returning version",
        (org_id, task_key, parent, stage, json.dumps(spec.to_dict()), digest, spec.provenance.produced_by,
         spec.provenance.model, org_id, task_key)).fetchone()
    return row[0]


@dataclass
class Findings:
    classes: dict[str, dict]  # tool id -> {outside, kind, write, what}: the calls found outside
    writes: dict[str, bool]  # tool id -> whether it wrote
    classified: set[str]  # every call asked about, outside or not
    judged: set[str]


def findings(conn: psycopg.Connection, org_id: str, session_id: str) -> Findings:
    """What classify-calls found about a session's calls, at this version."""
    from .outside import VERSION, WRITE_VERSION
    classes = conn.execute("select tool_id, outside, kind, write, what from tr_call_classes "
                           "where org_id = %s and session_id = %s and version = %s",
                           (org_id, session_id, VERSION)).fetchall()
    writes = conn.execute("select tool_id, write from tr_call_writes where org_id = %s and session_id = %s and version = %s",
                          (org_id, session_id, WRITE_VERSION)).fetchall()
    return Findings({t: {"outside": o, "kind": k, "write": w, "what": what} for t, o, k, w, what in classes if o},
                    dict(writes), {r[0] for r in classes}, {r[0] for r in writes})


def save_findings(conn: psycopg.Connection, org_id: str, session_id: str, model: str, found) -> None:
    from .outside import VERSION, WRITE_VERSION
    with conn.cursor() as cur:
        cur.executemany(
            "insert into tr_call_classes (org_id, session_id, tool_id, version, outside, kind, write, what, why, model) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s) on conflict do nothing",
            [(org_id, session_id, f["tool_id"], VERSION, f["outside"], f["kind"], f["write"], f["what"], f["why"], model)
             for f in found.classes])
        cur.executemany(
            "insert into tr_call_writes (org_id, session_id, tool_id, version, write, why, model) "
            "values (%s, %s, %s, %s, %s, %s, %s) on conflict do nothing",
            [(org_id, session_id, w["tool_id"], WRITE_VERSION, w["write"], w["why"], model) for w in found.writes])


def session_lock(conn: psycopg.Connection, org_id: str, session_id: str):
    """Held while a session's calls are asked about, so two of its tasks don't
    pay for the same question."""
    return _AdvisoryLock(conn, f"{org_id}/{session_id}")


class _AdvisoryLock:
    def __init__(self, conn, name: str):
        self.conn, self.name = conn, name

    def __enter__(self):
        self.conn.execute("select pg_advisory_lock(hashtextextended(%s, 0))", (self.name,))
        return self

    def __exit__(self, *exc):
        self.conn.execute("select pg_advisory_unlock(hashtextextended(%s, 0))", (self.name,))
