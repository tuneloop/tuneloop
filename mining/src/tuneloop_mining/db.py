"""The mining service's Postgres: the gateway's, through the tables of
migrations 029 (datasets, candidates) and 033 (snapshots, `org_sandbox`).

There is no queue. A dataset is claimed with a lease (`claim_dataset`), and a
snapshot row is its own claim, taken the same way: `claim_task` inserts a
`running` row for the next candidate of a `ready` dataset that has none, or
takes over one whose lease lapsed or that failed, while its organization runs
fewer than its cap. A conflict on the row's key is how two workers never take
the same one.
"""

from __future__ import annotations

import gzip
import hashlib
import json
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime

import psycopg

from .segment import Kept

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


def snapshot_key(
    session_id: str,
    agent_id: str,
    first_request_id: str,
    last_request_id: str,
    task_type: str,
    provider: str,
    modal_token_id: str | None,
    version: int,
) -> str:
    body = "|".join(
        [
            session_id,
            agent_id,
            first_request_id,
            last_request_id,
            task_type,
            provider,
            modal_token_id or "",
            str(version),
        ]
    )
    return hashlib.sha256(body.encode()).hexdigest()[:24]


def task_key(session_id: str, agent_id: str, first_request_id: str, last_request_id: str, task_type: str) -> str:
    """A task, hashed from its span and type: the same for every snapshot,
    draft and verdict of it. `tr_mining_candidates.task_key` is the same in SQL."""
    return hashlib.sha256(
        "|".join([session_id, agent_id, first_request_id, last_request_id, task_type]).encode()
    ).hexdigest()[:24]


LEASE_VERIFY_S = 2 * 3600  # a verifier's turns; its sandbox lives longer (3h)
LEASE_DRAFT_S = 3600  # a draft's calls to the mining model, no sandbox
LEASE_FIX_S = 3600  # likewise a fix's
# A study's picking (docs/studies.md): renewed after every batch of sessions labelled.
LEASE_STUDY_S = 30 * 60
# A session's prep: its session snapshot, as a task snapshot's lease, then the mining model's calls.
LEASE_PREP_S = LEASE_S
# A session's title: one call to the mining model.
LEASE_TITLE_S = 10 * 60

# The sandboxes an organization has running: snapshots being made, tasks
# being verified, sessions being prepped for a study, and replay's harness
# layers, cells and study runs, while their leases hold (replay's leases are
# `replay.db`'s, written here to keep one cap).
_SANDBOXES = """(
    (select count(*) from tr_snapshots r where r.org_id = d.org_id and r.status = 'running'
       and r.claimed_at > now() - make_interval(secs => %(lease)s))
  + (select count(*) from tr_verifications v where v.org_id = d.org_id and v.status = 'running'
       and v.claimed_at > now() - make_interval(secs => %(verify_lease)s))
  + (select count(*) from session_prep p where p.org_id = d.org_id and p.status = 'running'
       and p.claimed_at > now() - make_interval(secs => %(lease)s))
  + (select count(*) from replay_images i where i.org_id = d.org_id and i.status = 'running'
       and i.claimed_at > now() - interval '1 hour')
  + (select count(*) from replay_cells x where x.org_id = d.org_id and x.status = 'running'
       and x.claimed_at > now() - interval '45 minutes')
  + (select count(*) from study_runs y where y.org_id = d.org_id and y.status = 'running'
       and y.claimed_at > now() - interval '4 hours')
  + (select count(*) from replay_comparisons j where j.org_id = d.org_id and j.status = 'running'
       and j.claimed_at > now() - interval '1 hour')
  + (select count(*) from study_comparisons k where k.org_id = d.org_id and k.status = 'running'
       and k.claimed_at > now() - interval '1 hour'))"""


@contextmanager
def claiming(conn: psycopg.Connection):
    """One claim at a time, across every worker of both loops, among the
    claims held to an organization's `max_sandboxes` (`_SANDBOXES` here and in
    `replay.db`), and to a run's parallel setting.

    Each such claim counts what is running, then takes a row it locks. Row
    locks alone let two claims at once each count the other's row as not
    running yet, and both start: past the cap, for as long as their sandboxes
    live. So each claim is a transaction that first takes this one advisory
    lock, released when it commits, and the next claim counts what the last
    one started. A claim takes milliseconds, so they queue for no time worth
    the name."""
    with conn.transaction():
        conn.execute("select pg_advisory_xact_lock(hashtextextended('tuneloop sandbox claims', 0))")
        yield


_CLAIM = (
    """
with next as (
    select c.org_id, c.session_id, c.agent_id, c.first_request_id, c.last_request_id, c.task_type, o.provider,
           """
    + _SNAPSHOT_KEY.format(version="version")
    + """ as key
    -- The dataset's candidates that its filters take (`tr_dataset_candidates`).
    from tr_dataset_candidates c
    join datasets d on d.org_id = c.org_id and d.id = c.dataset_id
    join org_sandbox o on o.org_id = d.org_id
    where d.status = 'ready'
      and """
    + _SANDBOXES
    + """ < o.max_sandboxes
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
)


def claim_task(
    conn: psycopg.Connection, version: int, lease_s: int = LEASE_S, cap_attempts: int = MAX_ATTEMPTS
) -> Task | None:
    """The next task to snapshot, claimed; None when there is none."""
    with claiming(conn):
        row = conn.execute(
            _CLAIM, {"version": version, "lease": lease_s, "cap": cap_attempts, "verify_lease": LEASE_VERIFY_S}
        ).fetchone()
    return Task(*row) if row else None


def finish_task(
    conn: psycopg.Connection,
    task: Task,
    *,
    status: str,
    ref: str | None,
    reasons: list[str],
    state: dict | None,
    reference: dict | None,
    summary: dict | None,
    seconds: float,
    session_key: str | None,
    ended: dict | None = None,
) -> None:
    """What the run came to. A failure's lease is let go, so it is tried again
    at once, up to its cap."""
    conn.execute(
        "update tr_snapshots set status = %s, ref = %s, reasons = %s, state = %s, reference = %s, ended = %s, "
        "summary = %s, seconds = %s, session_key = %s, claimed_at = case when %s = 'failed' then null else claimed_at end "
        "where org_id = %s and key = %s",
        (
            status,
            ref,
            json.dumps(reasons),
            _json(state),
            _json(reference),
            _json(ended),
            _json(summary),
            seconds,
            session_key,
            status,
            task.org_id,
            task.key,
        ),
    )


def release_task(conn: psycopg.Connection, task: Task, why: str) -> None:
    """Hand a claim back without spending an attempt: the task can't start
    yet (its session's snapshot is another worker's to make)."""
    conn.execute(
        "update tr_snapshots set status = 'failed', attempts = greatest(attempts - 1, 0), claimed_at = null, "
        "reasons = %s where org_id = %s and key = %s",
        (json.dumps([why]), task.org_id, task.key),
    )


def _json(value) -> str | None:
    return json.dumps(value) if value is not None else None


def document(conn: psycopg.Connection, org_id: str, session_id: str) -> dict | None:
    """A session's stored document (`session_blobs`, gzipped JSON)."""
    row = conn.execute(
        "select gz from session_blobs where org_id = %s and session_id = %s", (org_id, session_id)
    ).fetchone()
    return json.loads(gzip.decompress(row[0])) if row else None


def request_body(conn: psycopg.Connection, org_id: str, request_id: str, blobs) -> dict | None:
    """A captured request's body as its client sent it (`requests.request_blob`, in the blob store); None for a
    request with none kept."""
    row = conn.execute(
        "select request_blob from requests where org_id = %s and id = %s", (org_id, request_id)
    ).fetchone()
    return json.loads(blobs.get(row[0])) if row and row[0] else None


def openings(conn: psycopg.Connection, org_id: str, request_ids: list[str]) -> set[str]:
    """Which of these requests open a turn: `user` and `subagent` ones."""
    rows = conn.execute(
        "select id from requests where org_id = %s and id = any(%s) and turn_kind in ('user', 'subagent')",
        (org_id, request_ids),
    ).fetchall()
    return {r[0] for r in rows}


# ---- a dataset's candidates (migration 029) ----

# Renewed after every session labelled and segmented, which one classifier
# call per turn bounds.
LEASE_DATASET_S = 30 * 60


@dataclass
class Dataset:
    """A dataset claimed to mine its candidates. `claimed_at` is the lease:
    the writes that say how far mining got present it, and a worker whose
    lease lapsed has no say."""

    org_id: str
    id: str
    size: int
    since: datetime | None
    until: datetime | None
    owners: list[str] | None
    attempts: int
    claimed_at: datetime
    round: int = 1  # mined again while short (`close_datasets`), one round at a time


_CLAIM_DATASET = """
update datasets d set status = 'running', claimed_at = now(), attempts = attempts + 1
from (
    select org_id, id from datasets
    where (status = 'queued'
           or (status = 'running' and claimed_at < now() - make_interval(secs => %(lease)s)))
      and attempts < %(cap)s
    order by created_at
    limit 1
    for update skip locked
) due
where d.org_id = due.org_id and d.id = due.id
returning d.org_id, d.id, d.size, d.since, d.until, d.owners, d.attempts, d.claimed_at, d.round
"""


def claim_dataset(
    conn: psycopg.Connection, lease_s: float = LEASE_DATASET_S, max_attempts: int = MAX_ATTEMPTS
) -> Dataset | None:
    """The oldest dataset waiting to be mined, claimed: one queued, or one
    whose worker's lease lapsed, tried fewer than `max_attempts` times.

    An attempt is counted when it is claimed, not when it fails, so that a
    dataset that kills its worker every time cannot do so forever. A last
    attempt that never said how it ended has then left nothing to claim the
    dataset with, so a lapsed lease with no tries left is a failure, recorded
    here."""
    conn.execute(
        "update datasets set status = 'failed', claimed_at = null, finished_at = now(), "
        "error = 'the last of its ' || attempts || ' attempts stopped without finishing' "
        "where status = 'running' and claimed_at < now() - make_interval(secs => %(lease)s) "
        "and attempts >= %(cap)s",
        {"lease": lease_s, "cap": max_attempts},
    )
    row = conn.execute(_CLAIM_DATASET, {"lease": lease_s, "cap": max_attempts}).fetchone()
    return Dataset(*row) if row else None


def renew_dataset(conn: psycopg.Connection, ds: Dataset, spent_usd: float) -> bool:
    """Move the lease on, and add what was spent since the last renewal.
    False when the lease had lapsed: another worker may have the dataset, and
    this one stops."""
    row = conn.execute(
        "update datasets set claimed_at = now(), spent_usd = spent_usd + %s "
        "where org_id = %s and id = %s and claimed_at = %s returning claimed_at",
        (spent_usd, ds.org_id, ds.id, ds.claimed_at),
    ).fetchone()
    if row is None:
        return False
    ds.claimed_at = row[0]
    return True


_DATASET_QUESTION = """
-- One snapshot: `before` reads the pair as it was, while the update writes the new one.
with before as (
    select fingerprint, segmenter_version from datasets
     where org_id = %(org)s and id = %(id)s and claimed_at = %(claimed)s
),
recorded as (
    update datasets set fingerprint = %(fingerprint)s, segmenter_version = %(version)s
     where org_id = %(org)s and id = %(id)s and claimed_at = %(claimed)s
    returning 1
),
reopened as (
    update dataset_sessions set segmented_at = null
     where org_id = %(org)s and dataset_id = %(id)s
       and exists (select 1 from before
                    where fingerprint is distinct from %(fingerprint)s
                       or segmenter_version is distinct from %(version)s)
    returning 1
)
select count(*) from recorded
"""


def dataset_question(conn: psycopg.Connection, ds: Dataset, fingerprint: str, segmenter_version: int) -> bool:
    """Record the question and segmenter the dataset is mined under. Its
    candidates are the ones both name. False when the lease had lapsed.

    When either differs from what an earlier attempt recorded -- the
    organization republished its signals, a deploy brought a new segmenter --
    what that attempt cut no longer counts, so the sessions it finished are
    done again: labelled under this question (no calls where the question is
    the same) and segmented again. The sample is kept."""
    row = conn.execute(
        _DATASET_QUESTION,
        {
            "org": ds.org_id,
            "id": ds.id,
            "claimed": ds.claimed_at,
            "fingerprint": fingerprint,
            "version": segmenter_version,
        },
    ).fetchone()
    return row[0] > 0


# The sessions dataset `d` may pick, as `s`: the mineable ones in its range
# (`tr_mineable_sessions`, which the control plane counts by too), on its
# owners' keys when it names any, that it has not picked before. Owner is the
# person whose key opened the session, as the Sessions tab has it. Shared by
# the picks and by `close_datasets`, which mines a short dataset again only
# while one is left, so the two cannot disagree.
_PICKABLE = """
  from datasets d
  cross join lateral tr_mineable_sessions(d.org_id, d.since, d.until) s
 where (d.owners is null
        or exists (select 1 from api_keys k where k.id = s.key_id and k.org_id = d.org_id
                    and k.user_id = any(d.owners)))
   and not exists (select 1 from dataset_sessions x
                    where x.org_id = d.org_id and x.dataset_id = d.id and x.session_id = s.session_id)"""

# Sessions already cut under the dataset's question and segmenter with a
# candidate its filters take that has not frozen (under the worker's versions:
# migration 046) or been dropped at any stage: no labelling to pay for, and
# known to match.
_OPEN_MATCH = """
    exists (select 1 from tr_mining_candidates c
             where c.org_id = d.org_id and c.session_id = s.session_id
               and c.fingerprint = d.fingerprint and c.segmenter_version = d.segmenter_version
               and tr_labels_match(c.labels, d.filters)
               and not exists (select 1 from tr_tasks t where t.org_id = c.org_id and t.task_key = c.task_key
                                  and tr_freezing_current(t.snapshot_version, t.verify_version))
               and not exists (select 1 from tr_snapshots r
                                where r.org_id = c.org_id and r.session_id = c.session_id
                                  and r.agent_id = c.agent_id and r.first_request_id = c.first_request_id
                                  and r.last_request_id = c.last_request_id and r.task_type = c.task_type
                                  and r.status = 'dropped')
               and not exists (select 1 from tr_draft_jobs j
                                where j.org_id = c.org_id and j.task_key = c.task_key and j.status = 'dropped')
               and not exists (select 1 from tr_verifications v
                                where v.org_id = c.org_id and v.task_key = c.task_key and v.verdict = 'drop'))"""

_PICK_SESSIONS = (
    """
insert into dataset_sessions (org_id, dataset_id, session_id)
select d.org_id, d.id, s.session_id"""
    + _PICKABLE
    + """
   and d.org_id = %(org)s and d.id = %(id)s
   and {which}
 order by random()
 limit %(limit)s
returning session_id
"""
)


def pick_dataset_sessions(conn: psycopg.Connection, ds: Dataset, limit: int) -> list[str]:
    """Up to `limit` sessions for the dataset to label and segment next.

    Sessions an earlier attempt picked and did not finish come first. Then new
    ones it may pick (`_PICKABLE`): first those already cut under its question
    with an open candidate its filters take (`_OPEN_MATCH`), then any, at
    random."""
    in_hand = conn.execute(
        "select session_id from dataset_sessions where org_id = %s and dataset_id = %s "
        "and segmented_at is null order by picked_at, session_id limit %s",
        (ds.org_id, ds.id, limit),
    ).fetchall()
    if in_hand:
        return [r[0] for r in in_hand]
    picked: list[str] = []
    for which in (_OPEN_MATCH, "true"):
        if len(picked) < limit:
            rows = conn.execute(
                _PICK_SESSIONS.format(which=which), {"org": ds.org_id, "id": ds.id, "limit": limit - len(picked)}
            ).fetchall()
            picked += [r[0] for r in rows]
    return picked


_REPLACE_CANDIDATES = """
with fresh as (
    select * from jsonb_to_recordset(%(rows)s::jsonb)
        as f(agent_id text, first_request_id text, last_request_id text, turns int, task_type text, labels jsonb,
             first_prompt text, type_reached_at int)
),
gone as (
    delete from tr_candidates c
     where c.org_id = %(org)s and c.session_id = %(session)s
       and c.fingerprint = %(fingerprint)s and c.segmenter_version = %(version)s
       and not exists (select 1 from fresh f where f.agent_id = c.agent_id and f.first_request_id = c.first_request_id)
)
insert into tr_candidates (org_id, session_id, agent_id, first_request_id, last_request_id, turns, task_type, labels,
                           first_prompt, fingerprint, segmenter_version, type_reached_at)
select %(org)s, %(session)s, agent_id, first_request_id, last_request_id, turns, task_type, labels, first_prompt,
       %(fingerprint)s, %(version)s, type_reached_at
  from fresh
on conflict (org_id, session_id, fingerprint, segmenter_version, agent_id, first_request_id)
do update set last_request_id = excluded.last_request_id, turns = excluded.turns, task_type = excluded.task_type,
              labels = excluded.labels, first_prompt = excluded.first_prompt,
              type_reached_at = excluded.type_reached_at, created_at = now()
"""


def kept_cuts(
    conn: psycopg.Connection, org_id: str, session_id: str, fingerprint: str, segmenter_version: int
) -> dict[str, list[Kept]]:
    """The tasks a session was cut into before under one question and
    segmenter, by thread: what cutting it again keeps while its threads'
    turns are the same. The segmenter's own, not the spans fixes made."""
    rows = conn.execute(
        "select agent_id, first_request_id, last_request_id, turns, task_type from tr_candidates "
        "where org_id = %s and session_id = %s and fingerprint = %s and segmenter_version = %s",
        (org_id, session_id, fingerprint, segmenter_version),
    ).fetchall()
    kept: dict[str, list[Kept]] = {}
    for agent, *task in rows:
        kept.setdefault(agent, []).append(Kept(*task))
    return kept


def replace_candidates(
    conn: psycopg.Connection, org_id: str, session_id: str, fingerprint: str, segmenter_version: int, candidates: list
) -> None:
    """Replace a session's candidates under one question and segmenter, in
    one statement: the rows it no longer has go, and the rest are written
    over, two sets that do not meet. No lease: candidates belong to the
    session, and are the same whichever worker cuts them."""
    rows = [
        {
            "agent_id": c.agent_id,
            "first_request_id": c.first_request_id,
            "last_request_id": c.last_request_id,
            "turns": c.turns,
            "task_type": c.task_type,
            "labels": c.labels,
            "first_prompt": c.first_prompt,
            "type_reached_at": c.type_reached_at,
        }
        for c in candidates
    ]
    conn.execute(
        _REPLACE_CANDIDATES,
        {
            "rows": json.dumps(rows),
            "org": org_id,
            "session": session_id,
            "fingerprint": fingerprint,
            "version": segmenter_version,
        },
    )


def session_segmented(conn: psycopg.Connection, ds: Dataset, session_id: str) -> bool:
    """The dataset is done with this session. False when the lease had
    lapsed: the session is the worker's that took the dataset over."""
    n = conn.execute(
        "update dataset_sessions s set segmented_at = now() from datasets d "
        "where s.org_id = %s and s.dataset_id = %s and s.session_id = %s "
        "and d.org_id = s.org_id and d.id = s.dataset_id and d.claimed_at = %s",
        (ds.org_id, ds.id, session_id, ds.claimed_at),
    ).rowcount
    return n > 0


def open_candidates(conn: psycopg.Connection, ds: Dataset) -> int:
    """How many candidates the dataset's sessions hold, under its question and
    segmenter, that its filters take and that have not come to an end: what
    this round of mining can still make tasks of. Only candidates the
    segmenter cut count, not the spans fixes made of them."""
    return conn.execute(
        "select count(*) from tr_task_progress where org_id = %s and dataset_id = %s "
        "and not reused and origin = 'labels' and not ended",
        (ds.org_id, ds.id),
    ).fetchone()[0]


def held(conn: psycopg.Connection, ds: Dataset) -> int:
    """How many tasks the dataset holds, reused or mined."""
    return conn.execute(
        "select count(*) from dataset_tasks where org_id = %s and dataset_id = %s", (ds.org_id, ds.id)
    ).fetchone()[0]


def mined_yield(conn: psycopg.Connection, ds: Dataset) -> tuple[int, int]:
    """What the dataset's own mining came to so far: (tasks frozen into it,
    tasks that came to an end), over its candidates rather than what it
    reused."""
    return conn.execute(
        "select count(*) filter (where status = 'frozen'), count(*) filter (where ended) "
        "from tr_task_progress where org_id = %s and dataset_id = %s and not reused",
        (ds.org_id, ds.id),
    ).fetchone()


def finish_dataset(
    conn: psycopg.Connection, ds: Dataset, outcome: str, reason: str | None, max_attempts: int = MAX_ATTEMPTS
) -> bool:
    """Record what mining the dataset came to, while the lease is still this
    worker's: `ready`; `refused`, which no retry would change; or `failed`,
    queued again until its attempts run out. False when the lease had lapsed."""
    status = {"ready": "ready", "refused": "failed"}.get(outcome) or (
        "failed" if ds.attempts >= max_attempts else "queued"
    )
    return (
        conn.execute(
            "update datasets set status = %(status)s, error = %(error)s, claimed_at = null, "
            "finished_at = case when %(status)s = 'queued' then null else now() end "
            "where org_id = %(org)s and id = %(id)s and claimed_at = %(claimed)s",
            {
                "status": status,
                "error": None if outcome == "ready" else reason,
                "org": ds.org_id,
                "id": ds.id,
                "claimed": ds.claimed_at,
            },
        ).rowcount
        > 0
    )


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
    modal_registry_secret: str | None = None  # a Secret's name in the organization's Modal workspace
    judges: list[str] | None = None  # task replay's judge panel (gateway model ids); none: the mining model alone


_SETUP = (
    "select org_id, provider, modal_token_id, modal_token_secret, base_image, max_sandboxes, mining_model, "
    "mining_key, modal_registry_secret, judges from org_sandbox"
)


def setup(conn: psycopg.Connection, org_id: str) -> Setup | None:
    row = conn.execute(f"{_SETUP} where org_id = %s", (org_id,)).fetchone()
    return Setup(*row) if row else None


def unchecked(conn: psycopg.Connection, settle_s: int = 0) -> list[Setup]:
    """Setups saved since the service last checked them, at least `settle_s`
    ago: a key minted with the setup reaches the gateway on its next reconcile
    pass, every 30s."""
    rows = conn.execute(
        f"{_SETUP} where checked_at is null and updated_at <= now() - make_interval(secs => %s)", (settle_s,)
    ).fetchall()
    return [Setup(*r) for r in rows]


def checked(conn: psycopg.Connection, org_id: str, error: str | None) -> None:
    conn.execute("update org_sandbox set checked_at = now(), check_error = %s where org_id = %s", (error, org_id))


def session_snapshot(conn: psycopg.Connection, org_id: str, key: str) -> tuple[str, str | None, list[str]] | None:
    """(status, ref, reasons) of a session snapshot, if one was started."""
    row = conn.execute(
        "select status, ref, reasons from tr_session_snapshots where org_id = %s and key = %s", (org_id, key)
    ).fetchone()
    return (row[0], row[1], row[2] or []) if row else None


def claim_session_snapshot(
    conn: psycopg.Connection,
    org_id: str,
    key: str,
    session_id: str,
    provider: str,
    checkouts: list[dict],
    lease_s: int = LEASE_S,
) -> bool:
    """Take the making of a session snapshot: True when this worker should."""
    row = conn.execute(
        "insert into tr_session_snapshots (org_id, key, session_id, provider, status, checkouts, claimed_at, attempts) "
        "values (%s, %s, %s, %s, 'running', %s, now(), 1) "
        "on conflict (org_id, key) do update set status = 'running', claimed_at = now(), "
        "attempts = tr_session_snapshots.attempts + 1 "
        "where tr_session_snapshots.status = 'failed' and tr_session_snapshots.attempts < %s "
        "or (tr_session_snapshots.status = 'running' and tr_session_snapshots.claimed_at <= now() - make_interval(secs => %s)) "
        "returning key",
        (org_id, key, session_id, provider, json.dumps(checkouts), MAX_ATTEMPTS, lease_s),
    ).fetchone()
    return row is not None


def finish_session_snapshot(
    conn: psycopg.Connection, org_id: str, key: str, *, status: str, ref: str | None, reasons: list[str], seconds: float
) -> None:
    conn.execute(
        "update tr_session_snapshots set status = %s, ref = %s, reasons = %s, seconds = %s, "
        "claimed_at = case when %s = 'failed' then null else claimed_at end where org_id = %s and key = %s",
        (status, ref, json.dumps(reasons), seconds, status, org_id, key),
    )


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


_CLAIM_DRAFT = (
    """
with next as (
    select c.org_id, c.session_id, c.agent_id, c.first_request_id, c.last_request_id, s.key as snapshot_key,
           d.id as dataset_id, c.task_key
    -- The dataset's candidates that its filters take (`tr_dataset_candidates`).
    from tr_dataset_candidates c
    join datasets d on d.org_id = c.org_id and d.id = c.dataset_id
    join org_sandbox o on o.org_id = d.org_id and o.mining_model is not null and o.mining_key is not null
                      and o.updated_at <= now() - make_interval(secs => %(settle)s)
    -- The snapshot the snapshot claim makes for it now: with this provider, at this version.
    join tr_snapshots s on s.org_id = c.org_id and s.key = """
    + _SNAPSHOT_KEY.format(version="snapshots")
    + """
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
      and ((j.snapshot_key = n.snapshot_key and (j.status in ('ok', 'dropped') or j.attempts >= %(cap)s))
           or (j.status = 'running' and j.claimed_at > now() - make_interval(secs => %(lease)s))))
limit 1
-- Drafted on another snapshot (the task snapshotted again): a draft takes its reference and its calls' state from
-- its snapshot, so it is drafted again from the start. Tokens add up: each was paid for. Every expression reads the
-- row as it was.
on conflict (org_id, task_key, draft_version) do update
    set status = 'running', claimed_at = now(), dataset_id = excluded.dataset_id,
        attempts = case when tr_draft_jobs.snapshot_key = excluded.snapshot_key
                        then tr_draft_jobs.attempts + 1 else 1 end,
        reasons = case when tr_draft_jobs.snapshot_key = excluded.snapshot_key then tr_draft_jobs.reasons else '[]' end,
        snapshot_key = excluded.snapshot_key
    where not (tr_draft_jobs.status = 'running'
               and tr_draft_jobs.claimed_at > now() - make_interval(secs => %(lease)s))
      and (tr_draft_jobs.snapshot_key is distinct from excluded.snapshot_key
           or (tr_draft_jobs.attempts < %(cap)s
               and (tr_draft_jobs.status = 'failed' or tr_draft_jobs.status = 'running')))
returning org_id, task_key, draft_version, session_id, agent_id, first_request_id, last_request_id, snapshot_key,
          dataset_id
"""
)


def claim_draft(
    conn: psycopg.Connection,
    draft_version: int,
    snapshot_version: int,
    lease_s: int = LEASE_DRAFT_S,
    cap_attempts: int = MAX_ATTEMPTS,
    per_org: int = MAX_DRAFTS,
    settle_s: int = SETTLE_S,
) -> DraftJob | None:
    """The next task to draft, claimed: one of a ready dataset whose snapshot
    is ok, in an organization that has chosen its mining model, saved long
    enough ago for its key to work."""
    row = conn.execute(
        _CLAIM_DRAFT,
        {
            "version": draft_version,
            "snapshots": snapshot_version,
            "lease": lease_s,
            "cap": cap_attempts,
            "per_org": per_org,
            "settle": settle_s,
        },
    ).fetchone()
    if not row:
        return None
    job = DraftJob(*row)
    # The task under the dataset's question: an older question's for the same span is another task.
    cand = conn.execute(
        "select c.task_type, c.turns, c.labels from tr_mining_candidates c "
        "join datasets d on d.org_id = c.org_id and d.id = %s "
        "and c.fingerprint = d.fingerprint and c.segmenter_version = d.segmenter_version "
        "where c.org_id = %s and c.task_key = %s limit 1",
        (job.dataset_id, job.org_id, job.task_key),
    ).fetchone()
    if cand:
        job.task_type, job.turns, job.labels = cand
    return job


def finish_draft(
    conn: psycopg.Connection,
    job: DraftJob,
    *,
    status: str,
    reasons: list[str],
    input_tokens: int,
    output_tokens: int,
    seconds: float,
) -> None:
    """What the run came to. A failure's lease is let go, so it is tried again
    at once, up to its cap. Tokens add up across tries: each was paid for."""
    conn.execute(
        "update tr_draft_jobs set status = %s, reasons = %s, input_tokens = input_tokens + %s, "
        "output_tokens = output_tokens + %s, seconds = %s, "
        "claimed_at = case when %s = 'failed' then null else claimed_at end "
        "where org_id = %s and task_key = %s and draft_version = %s",
        (
            status,
            json.dumps(reasons),
            input_tokens,
            output_tokens,
            seconds,
            status,
            job.org_id,
            job.task_key,
            job.draft_version,
        ),
    )


def snapshot_row(conn: psycopg.Connection, org_id: str, key: str) -> dict | None:
    row = conn.execute(
        "select state, reference, ended, summary, ref, status, provider from tr_snapshots "
        "where org_id = %s and key = %s",
        (org_id, key),
    ).fetchone()
    return dict(zip(("state", "reference", "ended", "summary", "ref", "status", "provider"), row)) if row else None


@dataclass
class Draft:
    version: int
    parent_version: int | None
    stage: str
    spec: dict
    spec_hash: str


def latest_draft(conn: psycopg.Connection, org_id: str, task_key: str, stage: str | None = None) -> Draft | None:
    row = conn.execute(
        "select version, parent_version, stage, spec, spec_hash from tr_task_drafts "
        "where org_id = %s and task_key = %s and (%s::text is null or stage = %s) "
        "order by version desc limit 1",
        (org_id, task_key, stage, stage),
    ).fetchone()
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
        (
            org_id,
            task_key,
            parent,
            stage,
            json.dumps(spec.to_dict()),
            digest,
            spec.provenance.produced_by,
            spec.provenance.model,
            org_id,
            task_key,
        ),
    ).fetchone()
    return row[0]


@dataclass
class Findings:
    classes: dict[str, dict]  # tool id -> {outside, kind, write, what, programs}: the calls found outside
    writes: dict[str, bool]  # tool id -> whether it wrote
    classified: set[str]  # every call asked about, outside or not
    judged: set[str]


def findings(conn: psycopg.Connection, org_id: str, session_id: str) -> Findings:
    """What classify-calls found about a session's calls, at this version."""
    from .outside import VERSION, WRITE_VERSION

    classes = conn.execute(
        "select tool_id, outside, kind, write, what, programs from tr_call_classes "
        "where org_id = %s and session_id = %s and version = %s",
        (org_id, session_id, VERSION),
    ).fetchall()
    writes = conn.execute(
        "select tool_id, write from tr_call_writes where org_id = %s and session_id = %s and version = %s",
        (org_id, session_id, WRITE_VERSION),
    ).fetchall()
    return Findings(
        {
            t: {"outside": o, "kind": k, "write": w, "what": what, "programs": list(p or [])}
            for t, o, k, w, what, p in classes
            if o
        },
        dict(writes),
        {r[0] for r in classes},
        {r[0] for r in writes},
    )


def org_programs(conn: psycopg.Connection, org_id: str) -> dict[str, str]:
    """{program: kind}: the programs classify-calls named, at this version, across the organization's sessions
    (AL-236), each as the kind its calls were found most often. The rules know them beside their own seed."""
    from .outside import VERSION

    rows = conn.execute(
        "select p, kind, count(*) from tr_call_classes, unnest(programs) p "
        "where org_id = %s and version = %s group by p, kind order by p, count(*) desc, kind",
        (org_id, VERSION),
    ).fetchall()
    out: dict[str, str] = {}
    for program, kind, _ in rows:
        out.setdefault(program, kind)
    return out


def save_findings(conn: psycopg.Connection, org_id: str, session_id: str, model: str, found) -> None:
    from .outside import VERSION, WRITE_VERSION

    with conn.cursor() as cur:
        cur.executemany(
            "insert into tr_call_classes "
            "(org_id, session_id, tool_id, version, outside, kind, write, what, why, model, programs) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) on conflict do nothing",
            [
                (
                    org_id,
                    session_id,
                    f["tool_id"],
                    VERSION,
                    f["outside"],
                    f["kind"],
                    f["write"],
                    f["what"],
                    f["why"],
                    model,
                    list(f.get("programs") or []),
                )
                for f in found.classes
            ],
        )
        cur.executemany(
            "insert into tr_call_writes (org_id, session_id, tool_id, version, write, why, model) "
            "values (%s, %s, %s, %s, %s, %s, %s) on conflict do nothing",
            [(org_id, session_id, w["tool_id"], WRITE_VERSION, w["write"], w["why"], model) for w in found.writes],
        )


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


# --- verify, fix and freeze (migration 035) --------------------------------------------


@dataclass
class FixSpan:
    """A span the verifier asked for, as a task of its own (`tr_fix_spans`)."""

    org_id: str
    session_id: str
    agent_id: str
    first_request_id: str
    last_request_id: str
    turns: int
    task_type: str
    labels: dict
    fingerprint: str
    segmenter_version: int
    derived_from: str  # the task whose verdict it came from
    fix_version: int  # that verdict's spec version
    fix_root: str
    supersedes: list[str]
    reference: dict | None = None  # a text reference carried over

    @property
    def task_key(self) -> str:
        return task_key(self.session_id, self.agent_id, self.first_request_id, self.last_request_id, self.task_type)


def save_fix_span(conn: psycopg.Connection, span: FixSpan) -> str:
    """Keep a span; its task key. Kept once: the same span made again changes nothing."""
    conn.execute(
        "insert into tr_fix_spans (org_id, task_key, session_id, agent_id, first_request_id, last_request_id, turns, "
        "task_type, labels, fingerprint, segmenter_version, derived_from, fix_version, fix_root, supersedes, reference) "
        "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) on conflict do nothing",
        (
            span.org_id,
            span.task_key,
            span.session_id,
            span.agent_id,
            span.first_request_id,
            span.last_request_id,
            span.turns,
            span.task_type,
            json.dumps(span.labels),
            span.fingerprint,
            span.segmenter_version,
            span.derived_from,
            span.fix_version,
            span.fix_root,
            span.supersedes,
            _json(span.reference),
        ),
    )
    return span.task_key


@dataclass
class VerifyJob:
    org_id: str
    task_key: str
    version: int  # the spec version judged
    spec_hash: str
    snapshot_key: str
    dataset_id: str
    verdict: str | None  # one an earlier try reached: a pass only its freeze is left for
    verify_version: int = 0


_CLAIM_VERIFY = (
    """
with next as (
    select c.org_id, c.task_key, ld.version, ld.spec_hash, s.key as snapshot_key, d.id as dataset_id
    -- The dataset's candidates that its filters take (`tr_dataset_candidates`).
    from tr_dataset_candidates c
    join datasets d on d.org_id = c.org_id and d.id = c.dataset_id
    join org_sandbox o on o.org_id = d.org_id and o.mining_model is not null and o.mining_key is not null
    join tr_snapshots s on s.org_id = c.org_id and s.key = """
    + _SNAPSHOT_KEY.format(version="snapshots")
    + """
                       and s.status = 'ok'
    -- Drafted, and curated where it is curated, at this drafting version on this snapshot: its latest spec stands.
    join tr_draft_jobs j on j.org_id = c.org_id and j.task_key = c.task_key and j.draft_version = %(drafts)s
                        and j.status = 'ok' and j.snapshot_key = s.key
    join tr_latest_drafts ld on ld.org_id = c.org_id and ld.task_key = c.task_key
    where d.status = 'ready'
      and """
    + _SANDBOXES
    + """ < o.max_sandboxes
    order by d.created_at, c.session_id, c.first_request_id, c.agent_id
)
insert into tr_verifications (org_id, task_key, version, spec_hash, verify_version, snapshot_key, dataset_id, status,
                              claimed_at, attempts)
select n.org_id, n.task_key, n.version, n.spec_hash, %(version)s, n.snapshot_key, n.dataset_id, 'running', now(), 1
from next n
where not exists (
    select 1 from tr_verifications v
    where v.org_id = n.org_id and v.task_key = n.task_key and v.version = n.version and v.verify_version = %(version)s
      and ((v.snapshot_key = n.snapshot_key and (v.status = 'ok' or v.attempts >= %(cap)s))
           or (v.status = 'running' and v.claimed_at > now() - make_interval(secs => %(verify_lease)s))))
limit 1
-- Judged on another snapshot (the task snapshotted again): judged again from the start, nothing of what was found
-- in the old sandbox carried. Every expression reads the row as it was.
on conflict (org_id, task_key, version, verify_version) do update
    set status = 'running', claimed_at = now(), dataset_id = excluded.dataset_id,
        attempts = case when tr_verifications.snapshot_key = excluded.snapshot_key
                        then tr_verifications.attempts + 1 else 1 end,
        verdict = case when tr_verifications.snapshot_key = excluded.snapshot_key then tr_verifications.verdict end,
        checks = case when tr_verifications.snapshot_key = excluded.snapshot_key
                      then tr_verifications.checks else '[]' end,
        findings = case when tr_verifications.snapshot_key = excluded.snapshot_key
                        then tr_verifications.findings else '{}' end,
        model = case when tr_verifications.snapshot_key = excluded.snapshot_key then tr_verifications.model end,
        session = case when tr_verifications.snapshot_key = excluded.snapshot_key then tr_verifications.session end,
        reasons = case when tr_verifications.snapshot_key = excluded.snapshot_key
                       then tr_verifications.reasons else '[]' end,
        snapshot_key = excluded.snapshot_key
    where not (tr_verifications.status = 'running'
               and tr_verifications.claimed_at > now() - make_interval(secs => %(verify_lease)s))
      and (tr_verifications.snapshot_key is distinct from excluded.snapshot_key
           or (tr_verifications.attempts < %(cap)s
               and (tr_verifications.status = 'failed' or tr_verifications.status = 'running')))
returning org_id, task_key, version, spec_hash, snapshot_key, dataset_id, verdict, verify_version
"""
)


def claim_verify(
    conn: psycopg.Connection,
    verify_version: int,
    draft_version: int,
    snapshot_version: int,
    lease_s: int = LEASE_S,
    cap_attempts: int = MAX_ATTEMPTS,
) -> VerifyJob | None:
    """The next task to judge: the latest spec of a drafted task of a ready
    dataset, not yet judged at this version on its snapshot (one judged on an
    earlier snapshot is judged again from the start), while its organization
    has a sandbox to spare."""
    with claiming(conn):
        row = conn.execute(
            _CLAIM_VERIFY,
            {
                "version": verify_version,
                "drafts": draft_version,
                "snapshots": snapshot_version,
                "lease": lease_s,
                "verify_lease": LEASE_VERIFY_S,
                "cap": cap_attempts,
            },
        ).fetchone()
    return VerifyJob(*row) if row else None


def finish_verify(
    conn: psycopg.Connection,
    job: VerifyJob,
    *,
    status: str,
    verdict: str | None,
    checks: list[dict] | None,
    findings: dict | None,
    model: str | None,
    session: dict | None,
    reasons: list[str],
    input_tokens: int,
    output_tokens: int,
    seconds: float,
    snapshot_ref: str | None,
) -> None:
    """What the judgement came to. A failure's lease is let go, so it is tried
    again at once, up to its cap; its verdict, if it reached one, is kept for
    the next try, and so is what an earlier try found (None leaves it). Tokens
    add up across tries."""
    conn.execute(
        "update tr_verifications set status = %s, verdict = %s, checks = coalesce(%s, checks), "
        "findings = coalesce(%s, findings), model = coalesce(%s, model), session = coalesce(%s, session), "
        "reasons = %s, input_tokens = input_tokens + %s, output_tokens = output_tokens + %s, seconds = %s, "
        "snapshot_ref = %s, claimed_at = case when %s = 'failed' then null else claimed_at end "
        "where org_id = %s and task_key = %s and version = %s and verify_version = %s",
        (
            status,
            verdict,
            _json(checks),
            _json(findings),
            model,
            _json(session),
            json.dumps(reasons),
            input_tokens,
            output_tokens,
            seconds,
            snapshot_ref,
            status,
            job.org_id,
            job.task_key,
            job.version,
            job.verify_version,
        ),
    )


def draft_version(conn: psycopg.Connection, org_id: str, task_key: str, version: int) -> Draft | None:
    row = conn.execute(
        "select version, parent_version, stage, spec, spec_hash from tr_task_drafts "
        "where org_id = %s and task_key = %s and version = %s",
        (org_id, task_key, version),
    ).fetchone()
    return Draft(*row) if row else None


@dataclass
class Frozen:
    """A frozen task (`tr_tasks`)."""

    org_id: str
    id: str
    task_key: str
    draft_version: int
    spec_hash: str
    session_id: str
    task_type: str
    labels: dict
    repo: str
    spec_version: int
    sandbox: dict
    host: dict
    frozen_by: str
    # What it was made under (migration 046): a freezing under older versions than the worker's is never reused.
    snapshot_version: int | None = None
    verify_version: int | None = None


def save_task(conn: psycopg.Connection, t: Frozen) -> bool:
    """Freeze a task; False when it already was."""
    row = conn.execute(
        "insert into tr_tasks (org_id, id, task_key, draft_version, spec_hash, session_id, task_type, labels, repo, "
        "spec_version, sandbox, host, frozen_by, snapshot_version, verify_version) "
        "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) on conflict do nothing returning id",
        (
            t.org_id,
            t.id,
            t.task_key,
            t.draft_version,
            t.spec_hash,
            t.session_id,
            t.task_type,
            json.dumps(t.labels),
            t.repo,
            t.spec_version,
            json.dumps(t.sandbox),
            json.dumps(t.host),
            t.frozen_by,
            t.snapshot_version,
            t.verify_version,
        ),
    ).fetchone()
    return row is not None


def add_to_datasets(conn: psycopg.Connection, org_id: str, task_id: str, key: str) -> list[str]:
    """Put a frozen task in each ready dataset that may hold it
    (`tr_dataset_pool`: one of its own candidates, or a task its filters and
    range take, reused), while it has room and holds no other freezing of the
    same task; the datasets that became done."""
    takers = conn.execute(
        "select distinct p.dataset_id from tr_dataset_pool p "
        "join datasets d on d.org_id = p.org_id and d.id = p.dataset_id "
        "where p.org_id = %s and p.task_id = %s and d.status = 'ready' order by p.dataset_id",
        (org_id, task_id),
    ).fetchall()
    done = []
    for (dataset,) in takers:
        with conn.transaction():
            size = conn.execute(
                "select size from datasets where org_id = %s and id = %s and status = 'ready' for update",
                (org_id, dataset),
            ).fetchone()
            if size is None:
                continue
            have = conn.execute(
                "select count(*), count(*) filter (where t.task_key = %s) from dataset_tasks x "
                "join tr_tasks t on t.org_id = x.org_id and t.id = x.task_id "
                "where x.org_id = %s and x.dataset_id = %s",
                (key, org_id, dataset),
            ).fetchone()
            if have[1] or have[0] >= size[0]:
                continue
            conn.execute(
                "insert into dataset_tasks (org_id, dataset_id, task_id) values (%s, %s, %s)",
                (org_id, dataset, task_id),
            )
            if have[0] + 1 >= size[0]:
                conn.execute(
                    "update datasets set status = 'done', done_at = now() where org_id = %s and id = %s",
                    (org_id, dataset),
                )
                done.append(dataset)
    return done


def verification(conn: psycopg.Connection, job: VerifyJob) -> dict:
    row = conn.execute(
        "select verdict, checks, findings, model from tr_verifications "
        "where org_id = %s and task_key = %s and version = %s and verify_version = %s",
        (job.org_id, job.task_key, job.version, job.verify_version),
    ).fetchone()
    return dict(zip(("verdict", "checks", "findings", "model"), row)) if row else {}


def mining_candidate(conn: psycopg.Connection, org_id: str, key: str) -> dict | None:
    """A task as the claims see it (`tr_mining_candidates`): its span, labels,
    question, and where it came from. None once a span fix replaced it."""
    row = conn.execute(
        "select session_id, agent_id, first_request_id, last_request_id, turns, task_type, labels, "
        "fingerprint, segmenter_version, task_key, origin, derived_from, fix_root "
        "from tr_mining_candidates where org_id = %s and task_key = %s limit 1",
        (org_id, key),
    ).fetchone()
    names = (
        "session_id",
        "agent_id",
        "first_request_id",
        "last_request_id",
        "turns",
        "task_type",
        "labels",
        "fingerprint",
        "segmenter_version",
        "task_key",
        "origin",
        "derived_from",
        "fix_root",
    )
    return dict(zip(names, row)) if row else None


def root_of(conn: psycopg.Connection, org_id: str, key: str) -> str:
    """The task a line of fixes started from."""
    row = conn.execute(
        "select fix_root from tr_fix_spans where org_id = %s and task_key = %s limit 1", (org_id, key)
    ).fetchone()
    return row[0] if row else key


def fix_history(conn: psycopg.Connection, org_id: str, root: str) -> list[str]:
    """The fixes a line has had, for the verifier: what was asked, what was done."""
    out = []
    for rnd, key, actions, result in conn.execute(
        "select round, task_key, actions, result from tr_llm_fixes where org_id = %s and fix_root = %s "
        "and status = 'ok' order by created_at",
        (org_id, root),
    ):
        done = "; ".join(
            filter(
                None,
                [
                    f"made the task {result['derived']}" if result.get("derived") else "",
                    ("changed " + ", ".join(result["edits"])) if result.get("edits") else "",
                ],
            )
        )
        asked = " | ".join(f"{a['action']}: {a['detail']}" for a in actions)
        out.append(f"Round {rnd} (on {key}): {done or 'nothing applied'}. Fixes asked for: {asked}")
    return out


def has_title(conn: psycopg.Connection, org_id: str, task_id: str) -> bool:
    return (
        conn.execute("select 1 from tr_task_titles where org_id = %s and task_id = %s", (org_id, task_id)).fetchone()
        is not None
    )


def save_title(
    conn: psycopg.Connection,
    org_id: str,
    task_id: str,
    title: str,
    produced_by: str,
    model: str | None,
    input_tokens: int,
    output_tokens: int,
) -> None:
    conn.execute(
        "insert into tr_task_titles (org_id, task_id, title, produced_by, model, input_tokens, output_tokens) "
        "values (%s, %s, %s, %s, %s, %s, %s) on conflict (org_id, task_id) do update set title = excluded.title, "
        "produced_by = excluded.produced_by, model = excluded.model, input_tokens = excluded.input_tokens, "
        "output_tokens = excluded.output_tokens, created_at = now()",
        (org_id, task_id, title, produced_by, model, input_tokens, output_tokens),
    )


MAX_FIXES = 4  # fixes at once per organization: each asks its model, and none needs a sandbox


@dataclass
class FixJob:
    org_id: str
    task_key: str
    version: int  # the spec version whose verdict it acts on
    spec_hash: str
    fix_root: str
    round: int
    dataset_id: str


# A line's spent rounds: the fixes that ran to the end, on any task of it.
_ROUNDS = """(select count(*) from tr_llm_fixes f where f.org_id = c.org_id
                and f.fix_root = coalesce(c.fix_root, c.task_key) and f.status = 'ok')"""

_CLAIM_FIX = (
    """
with next as (
    select c.org_id, c.task_key, v.version, v.spec_hash, coalesce(c.fix_root, c.task_key) as fix_root,
           """
    + _ROUNDS
    + """ + 1 as round, d.id as dataset_id
    -- The dataset's candidates that its filters take (`tr_dataset_candidates`).
    from tr_dataset_candidates c
    join datasets d on d.org_id = c.org_id and d.id = c.dataset_id
    join org_sandbox o on o.org_id = d.org_id and o.mining_model is not null and o.mining_key is not null
    join tr_latest_drafts ld on ld.org_id = c.org_id and ld.task_key = c.task_key
    -- Judged fix on the task's snapshot at this version: what was asked of an earlier one's sandbox doesn't stand.
    join tr_verifications v on v.org_id = c.org_id and v.task_key = c.task_key and v.version = ld.version
                           and v.verify_version = %(verify)s
                           and v.status = 'ok' and v.verdict = 'fix'
                           and v.snapshot_key = """
    + _SNAPSHOT_KEY.format(version="snapshots")
    + """
    where d.status = 'ready'
      and """
    + _ROUNDS
    + """ < %(rounds)s
      and (select count(*) from tr_llm_fixes f where f.org_id = d.org_id and f.status = 'running'
             and f.claimed_at > now() - make_interval(secs => %(lease)s)) < %(per_org)s
    order by d.created_at, c.session_id, c.first_request_id, c.agent_id
)
insert into tr_llm_fixes (org_id, task_key, version, spec_hash, fix_root, round, dataset_id, status, claimed_at,
                          attempts)
select n.org_id, n.task_key, n.version, n.spec_hash, n.fix_root, n.round, n.dataset_id, 'running', now(), 1
from next n
where not exists (
    select 1 from tr_llm_fixes f where f.org_id = n.org_id and f.task_key = n.task_key and f.version = n.version
      and (f.status = 'ok' or f.attempts >= %(cap)s
           or (f.status = 'running' and f.claimed_at > now() - make_interval(secs => %(lease)s))))
limit 1
on conflict (org_id, task_key, version) do update
    set status = 'running', claimed_at = now(), attempts = tr_llm_fixes.attempts + 1,
        round = excluded.round, dataset_id = excluded.dataset_id
    where tr_llm_fixes.attempts < %(cap)s
      and (tr_llm_fixes.status = 'failed'
           or (tr_llm_fixes.status = 'running' and tr_llm_fixes.claimed_at <= now() - make_interval(secs => %(lease)s)))
returning org_id, task_key, version, spec_hash, fix_root, round, dataset_id
"""
)


def claim_fix(
    conn: psycopg.Connection,
    verify_version: int,
    max_rounds: int,
    snapshot_version: int,
    lease_s: int = LEASE_FIX_S,
    cap_attempts: int = MAX_ATTEMPTS,
    per_org: int = MAX_FIXES,
) -> FixJob | None:
    """The next task to fix: one whose latest spec was judged fix, in a line
    of fixes with rounds left."""
    row = conn.execute(
        _CLAIM_FIX,
        {
            "verify": verify_version,
            "rounds": max_rounds,
            "snapshots": snapshot_version,
            "lease": lease_s,
            "cap": cap_attempts,
            "per_org": per_org,
        },
    ).fetchone()
    return FixJob(*row) if row else None


def finish_fix(
    conn: psycopg.Connection,
    job: FixJob,
    *,
    status: str,
    actions: list[dict],
    result: dict,
    model: str | None,
    reasons: list[str],
    input_tokens: int,
    output_tokens: int,
    seconds: float,
) -> None:
    conn.execute(
        "update tr_llm_fixes set status = %s, actions = %s, result = %s, model = %s, reasons = %s, "
        "input_tokens = input_tokens + %s, output_tokens = output_tokens + %s, seconds = %s, "
        "claimed_at = case when %s = 'failed' then null else claimed_at end "
        "where org_id = %s and task_key = %s and version = %s",
        (
            status,
            json.dumps(actions),
            json.dumps(result),
            model,
            json.dumps(reasons),
            input_tokens,
            output_tokens,
            seconds,
            status,
            job.org_id,
            job.task_key,
            job.version,
        ),
    )


def save_edits(conn: psycopg.Connection, org_id: str, edits: list, fix_key: str, fix_version: int) -> None:
    """Keep a fix's edits (`fix.Edit`), each over any earlier one to its field."""
    for e in edits:
        conn.execute(
            "insert into tr_task_edits (org_id, task_key, field, original_sha, value, fix_key, fix_version) "
            "values (%s, %s, %s, %s, %s, %s, %s) on conflict (org_id, task_key, field) do update set "
            "original_sha = excluded.original_sha, value = excluded.value, fix_key = excluded.fix_key, "
            "fix_version = excluded.fix_version, created_at = now()",
            (org_id, e.task_key, e.field, e.original_sha, json.dumps(e.value), fix_key, fix_version),
        )


def edits(conn: psycopg.Connection, org_id: str, key: str) -> list:
    from .fix import Edit

    rows = conn.execute(
        "select task_key, field, original_sha, value from tr_task_edits where org_id = %s and task_key = %s",
        (org_id, key),
    ).fetchall()
    return [Edit(*r) for r in rows]


def session_tasks(
    conn: psycopg.Connection, org_id: str, session_id: str, fingerprint: str, segmenter_version: int
) -> list[dict]:
    """A session's tasks under one question, as the claims see them."""
    names = ("task_key", "agent_id", "first_request_id", "last_request_id")
    rows = conn.execute(
        "select task_key, agent_id, first_request_id, last_request_id from tr_mining_candidates "
        "where org_id = %s and session_id = %s and fingerprint = %s and segmenter_version = %s",
        (org_id, session_id, fingerprint, segmenter_version),
    ).fetchall()
    return [dict(zip(names, r)) for r in rows]


def frozen_keys(conn: psycopg.Connection, org_id: str, keys: list[str]) -> set[str]:
    rows = conn.execute(
        "select distinct task_key from tr_tasks where org_id = %s and task_key = any(%s)", (org_id, keys)
    ).fetchall()
    return {r[0] for r in rows}


def carried_reference(conn: psycopg.Connection, org_id: str, key: str) -> tuple[dict, str] | None:
    """(reference, the task it was kept from) for a span that carries one."""
    row = conn.execute(
        "select reference, derived_from from tr_fix_spans where org_id = %s and task_key = %s "
        "and reference is not null limit 1",
        (org_id, key),
    ).fetchone()
    return (row[0], row[1]) if row else None


def findings_at(conn: psycopg.Connection, org_id: str, key: str, version: int, verify_version: int) -> dict:
    """What the verifier found about one spec version."""
    row = conn.execute(
        "select findings from tr_verifications where org_id = %s and task_key = %s and version = %s "
        "and verify_version = %s",
        (org_id, key, version, verify_version),
    ).fetchone()
    return row[0] if row else {}


def record_versions(
    conn: psycopg.Connection,
    snapshot_version: int,
    draft_version: int,
    verify_version: int,
    max_rounds: int,
    max_attempts: int = MAX_ATTEMPTS,
) -> None:
    """The versions this worker's claims take, and its limits, for
    `tr_task_progress` (migration 039) to read each task's rows at: what
    closing a dataset and the Benchmarks tab both go by. Written as the
    worker starts."""
    conn.execute(
        "insert into tr_mining_versions (one, snapshot_version, draft_version, verify_version, max_rounds, max_attempts) "
        "values (true, %s, %s, %s, %s, %s) on conflict (one) do update set "
        "snapshot_version = excluded.snapshot_version, draft_version = excluded.draft_version, "
        "verify_version = excluded.verify_version, max_rounds = excluded.max_rounds, "
        "max_attempts = excluded.max_attempts, updated_at = now()",
        (snapshot_version, draft_version, verify_version, max_rounds, max_attempts),
    )


_LEFT_TO_PICK = (
    """
select exists (select 1"""
    + _PICKABLE
    + """
                 and d.org_id = %s and d.id = %s)
"""
)


def close_datasets(conn: psycopg.Connection) -> list[str]:
    """Attach to the ready datasets the frozen tasks they may hold but lack
    (`attach_frozen`), which may fill some. Then settle each ready dataset
    every one of whose tasks has come to an end (`tr_task_progress`):

    - full: done;
    - short, with no session left in its range to pick: done short;
    - short, and this round added no task: done short. Whatever stopped it,
      every snapshot failing say, would stop the rest of the range the same
      way;
    - otherwise short: mined again for the rest, as its next round.

    A frozen task is an end only for a dataset that holds it, so one that
    turned ready after the attaching is left for the next pass. The datasets
    that became done."""
    done = attach_frozen(conn)
    ready = conn.execute(
        "select org_id, id, size, round, round_started_with from datasets where status = 'ready'"
    ).fetchall()
    for org, dataset, size, round_, started_with in ready:
        (every,) = conn.execute(
            "select coalesce(bool_and(ended), true) from tr_task_progress where org_id = %s and dataset_id = %s",
            (org, dataset),
        ).fetchone()
        if not every:
            continue
        (holds,) = conn.execute(
            "select count(*) from dataset_tasks where org_id = %s and dataset_id = %s", (org, dataset)
        ).fetchone()
        (left,) = conn.execute(_LEFT_TO_PICK, (org, dataset)).fetchone()
        if holds >= size:
            short = None
        elif not left:
            short = "no sessions left in its range"
        elif holds <= started_with:
            short = f"round {round_} added no tasks"
        else:
            conn.execute(
                "update datasets set status = 'queued', round = round + 1, round_started_with = %s, "
                "attempts = 0, claimed_at = null, error = null, finished_at = null "
                "where org_id = %s and id = %s and status = 'ready'",
                (holds, org, dataset),
            )
            continue
        conn.execute(
            "update datasets set status = 'done', done_at = now(), short_reason = %s "
            "where org_id = %s and id = %s and status = 'ready'",
            (short, org, dataset),
        )
        done.append(dataset)
    return done


_FROZEN_UNHELD = """
select distinct p.org_id, p.task_id, p.task_key, p.frozen_at
from tr_dataset_pool p
join datasets d on d.org_id = p.org_id and d.id = p.dataset_id
where d.status = 'ready'
  and not exists (select 1 from dataset_tasks x join tr_tasks u on u.org_id = x.org_id and u.id = x.task_id
                  where x.org_id = d.org_id and x.dataset_id = d.id and u.task_key = p.task_key)
"""


def attach_frozen(conn: psycopg.Connection) -> list[str]:
    """Put tasks already frozen into the ready datasets that may hold them
    (`tr_dataset_pool`) but lack them: one that picked a session after another
    froze its tasks, whose claims then find nothing left to judge, and one
    whose filters and range take a task frozen for another, or before it was
    made. Each task's latest freezing, oldest first; the datasets that became
    done."""
    rows = sorted(conn.execute(_FROZEN_UNHELD).fetchall(), key=lambda r: r[3])
    return [d for org, task_id, key, _ in rows for d in add_to_datasets(conn, org, task_id, key)]


# Each step's claims, by the lease its claim takes them with, and the status a
# claimed one has.
_IN_FLIGHT = [
    ("datasets", "datasets", LEASE_DATASET_S, "running"),
    ("snapshots", "tr_snapshots", LEASE_S, "running"),
    ("session snapshots", "tr_session_snapshots", LEASE_S, "running"),
    ("drafts", "tr_draft_jobs", LEASE_DRAFT_S, "running"),
    ("verifications", "tr_verifications", LEASE_VERIFY_S, "running"),
    ("fixes", "tr_llm_fixes", LEASE_FIX_S, "running"),
    ("study picks", "studies", LEASE_STUDY_S, "selecting"),
    ("session preps", "session_prep", LEASE_PREP_S, "running"),
]


def in_flight(conn: psycopg.Connection) -> dict[str, int]:
    """The claims whose leases hold, by step, leaving out steps with none:
    what a worker is in the middle of. A worker that stops holding one leaves
    it to wait out its lease before another takes it over."""
    held = {}
    for step, table, lease_s, status in _IN_FLIGHT:
        n = conn.execute(
            f"select count(*) from {table} where status = %s and claimed_at > now() - make_interval(secs => %s)",
            (status, lease_s),
        ).fetchone()[0]
        if n:
            held[step] = n
    return held


# --- repos imported from developers' machines (docs/local-session-import.md, piece 6) -----------------------------


@dataclass
class RepoBundle:
    """One upload of a repo (`repo_bundles`): what `mirror.Mirrors.intake` takes."""

    org_id: str
    id: str
    repo: str
    machine_id: str
    refs: dict[str, str]
    shallow: list[str]
    default_branch: str | None
    blob: str | None
    attempts: int


def repo_bundles(conn, org_id: str, max_attempts: int) -> list[RepoBundle]:
    """The organization's imported bundles not given up on, each repo's oldest first: each builds on those before."""
    rows = conn.execute(
        "select org_id, id, repo, machine_id, refs, shallow, default_branch, blob, attempts from repo_bundles "
        "where org_id = %s and attempts < %s order by repo, received_at, id",
        (org_id, max_attempts),
    ).fetchall()
    return [RepoBundle(*r[:4], dict(r[4] or {}), list(r[5] or []), *r[6:]) for r in rows]


def bundle_taken(conn, org_id: str, bundle_id: str) -> None:
    """A mirror took it: from now on its refs' commits are the server's, which the next import leaves out."""
    conn.execute(
        "update repo_bundles set taken_at = coalesce(taken_at, now()), error = null where org_id = %s and id = %s",
        (org_id, bundle_id),
    )


def bundle_failed(conn, org_id: str, bundle_id: str, error: str) -> None:
    conn.execute(
        "update repo_bundles set attempts = attempts + 1, error = %s where org_id = %s and id = %s",
        (error[:1000], org_id, bundle_id),
    )


def importing_orgs(conn) -> list[str]:
    """The organizations with a repo imported: their mirrors are synced whether or not they have an App."""
    return [org for (org,) in conn.execute("select distinct org_id from repo_bundles order by org_id").fetchall()]
