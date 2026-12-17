"""A reference for every session (docs/internal/artifacts.md §5): what a session changed, rebuilt by replaying its calls, with
the step that last wrote each changed line, which content match reads to link a session to the pull requests that
hold its lines (§6). The gateway's `session_references` and `session_reference_lines` (migration 071).

The reference is the one a study's prep makes (`study/prep.py`'s `reference`), and nothing else of the prep: no
calls are classified, no draft or decision list is made, so no mining model is asked. The orchestration is
`worker.reference_one`, beside `prep_one`, since it needs the worker's mirrors and sandbox provider.

Made only for an organization with its GitHub App installed: content match, which reads them, needs the App's pull
requests, and without it a reference would spend a sandbox (in local onboarding, often the laptop's only one) for
nothing but a study's prep, which makes its own.

Claimed with a lease, as every sandbox's work is, but only on capacity a study isn't waiting for: while the
organization runs fewer sandboxes than its cap (`db._SANDBOXES`, which counts running references too) and none of its
studies has a prep, a run or a comparison waiting for one (`study.db.WAITING`). Newest session first. The lease is
short and renewed as the work goes (`renew`), since references run whenever a sandbox is spare: a deploy doesn't wait
for them (`db.in_flight` leaves them out), and one a restart stopped holds its slot only until its lease lapses.

A session is due when it has no reference, when its document changed since (`sessions.content_hash`), or under an
older `REFERENCE_VERSION`. One that can't have one (its start places in no mirrored repo, its organization has no
sandbox setup, none of its calls can change a file) is `skipped`, saying why, and tried again when its document
changes, or once its organization can reach more than it could: its sandbox setup saved, its GitHub App installed (a
connection reaches back `DAYS`), or a repo import taken, after the skip.
"""

from __future__ import annotations

import json
from dataclasses import dataclass

from . import db
from .session import Document, command_of
from .study import db as study_db

# 1: the first.
REFERENCE_VERSION = 1
ATTEMPTS = 3
RENEW_S = 60.0  # how often a running reference's claim is renewed, well inside its lease (`db.LEASE_REFERENCE_S`)

# A study's repo image being worked out (its recipe) or built, queued or under way within the hour: on Docker it shares
# the one machine with the sandboxes, often a laptop, outside their cap (AL-292), so no reference starts beside it.
# Elsewhere it runs on Modal or the cluster. A row left an hour behind (a worker that died) holds nothing up.
_BUILDING_ON_DOCKER = """(o.provider = 'docker' and (
    exists (select 1 from sandbox_recipes b
             where b.org_id = o.org_id
               and ((b.status = 'queued' and b.created_at > now() - interval '1 hour')
                    or (b.status = 'running' and b.claimed_at > now() - interval '1 hour')))
 or exists (select 1 from recipe_requests q
             where q.org_id = o.org_id
               and ((q.status = 'queued' and q.created_at > now() - interval '1 hour')
                    or (q.status = 'running' and q.claimed_at > now() - interval '1 hour')))))"""
# How far back a session's start is for it to get a reference (docs/internal/artifacts.md §2), unless it opened a PR merged after
# it started: content match credits a PR's lines only to a session whose own steps wrote them, so its opener's is
# wanted at any age. One that started after the merge (a replay echoing an old `gh pr create`) can claim none of them.
DAYS = 30


@dataclass
class Job:
    """A session's reference, claimed. `content_hash` is the document's it is made from."""

    org_id: str
    session_id: str
    content_hash: str
    attempts: int


# The newest session whose reference is due (`r` its row, if it has one), of those started within DAYS or that opened
# a PR merged since: none yet, its document changed since, an older version, a failure with attempts left, a claim whose
# worker is gone, or a skip from before the organization saved its sandbox setup (`o`), installed its GitHub App or had
# a repo import taken. Never one whose claim holds. Of an organization with a sandbox setup, only while it
# has a sandbox to spare that none of its studies waits for (`spare`, once per organization). The claims are taken one
# at a time (`db.claiming`), so the insert's own guard is only against a reference a study's prep kept meanwhile
# (`keep`).
_CLAIM = (
    """
with spare as (
    select o.org_id
      from org_sandbox o
      cross join lateral (select o.org_id) as d(org_id)
     where """
    + db._SANDBOXES
    + """ < o.max_sandboxes and not """
    + study_db.WAITING
    + """ and not """
    + _BUILDING_ON_DOCKER
    + """
),
next as (
    select s.org_id, s.session_id, s.content_hash
      from sessions s
      left join org_sandbox o on o.org_id = s.org_id
      left join session_references r on r.org_id = s.org_id and r.session_id = s.session_id
     where s.synthetic is null
       and s.content_hash is not null
       and (s.started_at > now() - make_interval(days => %(days)s)
            or exists (select 1 from session_artifacts a
                         join pull_requests p on p.org_id = a.org_id and p.artifact_id = a.artifact_id
                                             and p.state = 'merged' and p.merged_at > s.started_at
                        where a.org_id = s.org_id and a.session_id = s.session_id and a.role = 'created'
                          and a.producer = 'outcomes-git'))
       and coalesce(s.n_tool_calls, 0) > 0
       -- Content match is what reads a reference, and it needs the App's pull requests: an organization without
       -- it installed gets none. Its sessions are made once it is (they have no row, so they are due).
       and exists (select 1 from org_github g where g.org_id = s.org_id and g.installation_id is not null)
       and (r.session_id is null
            or r.content_hash is distinct from s.content_hash
            or r.version < %(version)s
            or (r.status in ('failed', 'running') and r.attempts < %(cap)s)
            or (r.status = 'skipped'
                and (o.updated_at > r.finished_at
                     or exists (select 1 from org_github g where g.org_id = s.org_id and g.installed_at > r.finished_at)
                     or exists (select 1 from repo_bundles b where b.org_id = s.org_id and b.taken_at > r.finished_at))))
       and not coalesce(r.status = 'running' and r.claimed_at > now() - make_interval(secs => %(reference_lease)s),
                        false)
       and (o.org_id is null or s.org_id in (select org_id from spare))
     order by s.started_at desc, s.session_id
     limit 1
)
insert into session_references (org_id, session_id, version, content_hash, status, claimed_at, attempts)
select org_id, session_id, %(version)s, content_hash, 'running', now(), 1 from next
on conflict (org_id, session_id) do update
   set version = excluded.version, content_hash = excluded.content_hash, status = 'running', claimed_at = now(),
       attempts = case when session_references.content_hash is distinct from excluded.content_hash
                         or session_references.version < excluded.version
                         or session_references.status = 'skipped' then 1
                       else session_references.attempts + 1 end,
       why = null, error = null
   where (session_references.status <> 'ok'
          or session_references.content_hash is distinct from excluded.content_hash
          or session_references.version < excluded.version)
     and not (session_references.status = 'running'
              and session_references.claimed_at > now() - make_interval(secs => %(reference_lease)s))
returning org_id, session_id, content_hash, attempts
"""
)


def claim(conn, prep_version: int, version: int = REFERENCE_VERSION, cap: int = ATTEMPTS) -> Job | None:
    """The newest session whose reference is due, claimed: one claim at a time among those held to the sandbox cap
    (`db.claiming`). Only while its organization has a sandbox to spare that no study of its waits for, where it has
    a setup at all: a session of one with none is claimed to be skipped. `prep_version` is the version a study's
    preps and runs are claimed at, which says what waits."""
    params = {
        **study_db.waiting_params(prep_version),
        "version": version,
        "cap": cap,
        "days": DAYS,
        "lease": db.LEASE_PREP_S,  # `db._SANDBOXES`' for a study's prep
        "reference_lease": db.LEASE_REFERENCE_S,
    }
    with db.claiming(conn):
        row = conn.execute(_CLAIM, params).fetchone()
    return Job(*row) if row else None


_MINE = (
    "org_id = %s and session_id = %s and status = 'running' and attempts = %s and content_hash is not distinct from %s"
)


_GIVES_WAY = (
    """select """
    + db._SANDBOXES
    + """ >= o.max_sandboxes and """
    + study_db.WAITING
    + """
  from org_sandbox o cross join lateral (select o.org_id) as d(org_id)
 where o.org_id = %(org_id)s"""
)


def gives_way(conn, org_id: str, prep_version: int) -> bool:
    """Whether a running reference of the organization's should stop, to be made later: one of its studies has a
    prep, a run or a comparison waiting for a sandbox (`study.db.WAITING`), and none is spare, since references,
    this one among them, hold them all (`db._SANDBOXES`). Asked as the reference renews its claim, so a study waits
    at most a renewal (`RENEW_S`) for a sandbox a reference holds. Below the cap the study takes a spare one."""
    row = conn.execute(
        _GIVES_WAY,
        {
            **study_db.waiting_params(prep_version),
            "org_id": org_id,
            "lease": db.LEASE_PREP_S,
            "reference_lease": db.LEASE_REFERENCE_S,
        },
    ).fetchone()
    return bool(row and row[0])


def _mine(job: Job) -> tuple:
    return (job.org_id, job.session_id, job.attempts, job.content_hash)


def _prep_version() -> int:
    """The study prep's version a reference is made under now (imported here: the prep's module is the worker's)."""
    from .study import prep as study_prep

    return study_prep.VERSION


def finish(conn, job: Job, reference: dict, steps_blob: str | None, lines: list[dict]) -> bool:
    """The reference made: `reference` as `session_prep.reference` keeps it (patches, empty, flags, summary), the
    step log's blob, and its lines (`snapshot.reference_lines`) in place of the last ones. False when the claim is no
    longer this worker's."""
    with conn.transaction():
        row = conn.execute(
            f"update session_references set status = 'ok', reference = %s, steps_blob = %s, prep_version = %s, "
            f"why = null, error = null, claimed_at = null, finished_at = now() where {_MINE} returning 1",
            (json.dumps(reference), steps_blob, _prep_version(), *_mine(job)),
        ).fetchone()
        if row is None:
            return False
        _replace_lines(conn, job.org_id, job.session_id, lines)
    return True


def skip(conn, job: Job, why: str) -> bool:
    """A session that can't have a reference, and why: its lines, if an earlier document had any, go."""
    return _end(conn, job, "skipped", why=why[:500])


def fail(conn, job: Job, error: str) -> bool:
    """A reference that didn't come out (its snapshot, its replay), to be tried again while attempts are left."""
    return _end(conn, job, "failed", error=error[:500])


def _end(conn, job: Job, status: str, why: str | None = None, error: str | None = None) -> bool:
    with conn.transaction():
        row = conn.execute(
            f"update session_references set status = %s, why = %s, error = %s, reference = null, steps_blob = null, "
            f"claimed_at = null, finished_at = now() where {_MINE} returning 1",
            (status, why, error, *_mine(job)),
        ).fetchone()
        if row is None:
            return False
        if status == "skipped":
            _replace_lines(conn, job.org_id, job.session_id, [])
    return True


def renew(conn, job: Job) -> bool:
    """Hold the claim a while longer (`RENEW_S`); False when it is no longer this worker's."""
    row = conn.execute(f"update session_references set claimed_at = now() where {_MINE} returning 1", _mine(job))
    return row.fetchone() is not None


def release(conn, job: Job, why: str) -> None:
    """Hand the claim back without spending an attempt: the provider didn't answer (AL-291), or another worker is
    making the session's snapshot."""
    conn.execute(
        f"update session_references set status = 'failed', attempts = attempts - 1, claimed_at = null, error = %s "
        f"where {_MINE}",
        (why[:500], *_mine(job)),
    )


def current(
    conn, org_id: str, session_id: str, version: int = REFERENCE_VERSION, prep_version: int | None = None
) -> dict | None:
    """The session's reference as `session_prep.reference` keeps it (with its `steps_blob`), if one was made at this
    version, under this study prep's version (the current one unless given), from the document the session has now;
    None otherwise. What a study's prep uses instead of a replay of its own."""
    row = conn.execute(
        "select r.reference, r.steps_blob from session_references r join sessions s "
        "on s.org_id = r.org_id and s.session_id = r.session_id "
        "where r.org_id = %s and r.session_id = %s and r.status = 'ok' and r.version = %s "
        "and r.prep_version = %s and r.content_hash = s.content_hash",
        (org_id, session_id, version, _prep_version() if prep_version is None else prep_version),
    ).fetchone()
    return {**row[0], "steps_blob": row[1]} if row and row[0] is not None else None


def keep(
    conn,
    org_id: str,
    session_id: str,
    content_hash: str | None,
    reference: dict,
    steps_blob: str | None,
    lines: list[dict],
    version: int = REFERENCE_VERSION,
) -> bool:
    """A reference a study's prep made, kept as the session's, so it isn't replayed again for its own: unless a
    claim holds the row, or the session has no rebuilt document to say what it was made from."""
    if content_hash is None:
        return False
    with conn.transaction():
        row = conn.execute(
            "insert into session_references (org_id, session_id, version, prep_version, content_hash, status, "
            "reference, steps_blob, finished_at) values (%s, %s, %s, %s, %s, 'ok', %s, %s, now()) "
            "on conflict (org_id, session_id) do update set version = excluded.version, "
            "prep_version = excluded.prep_version, "
            "content_hash = excluded.content_hash, status = 'ok', reference = excluded.reference, "
            "steps_blob = excluded.steps_blob, why = null, error = null, attempts = 0, claimed_at = null, "
            "finished_at = now() "
            "where session_references.status <> 'running' "
            "or session_references.claimed_at <= now() - make_interval(secs => %s) "
            "returning 1",
            (
                org_id,
                session_id,
                version,
                _prep_version(),
                content_hash,
                json.dumps(reference),
                steps_blob,
                db.LEASE_REFERENCE_S,
            ),
        ).fetchone()
        if row is None:
            return False
        _replace_lines(conn, org_id, session_id, lines)
    return True


def _replace_lines(conn, org_id: str, session_id: str, lines: list[dict]) -> None:
    """The session's reference lines, in place of the last ones: one row per copy of a changed line, its repo's owner
    and name lowercased as content match compares them. A line of a repo with no `owner/name` is left out: no pull
    request can hold it."""
    conn.execute("delete from session_reference_lines where org_id = %s and session_id = %s", (org_id, session_id))
    rows = []
    for r in lines:
        owner, _, name = (r.get("repo") or "").lower().partition("/")
        if owner and name:
            rows.append(
                (org_id, session_id, owner, name, r["path"], r["side"], r["line_hash"], r["nth"], r.get("branch"),
                 r.get("step"), r.get("call_id"), r.get("ts"))
            )  # fmt: skip
    with conn.cursor() as cur:
        cur.executemany(
            "insert into session_reference_lines (org_id, session_id, repo_owner, repo_name, path, side, line_hash, "
            "nth, branch, step, call_id, ts) values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
            rows,
        )


def content_hash(conn, org_id: str, session_id: str) -> str | None:
    """The session's document's hash as its last rebuild wrote it: what a reference is made from."""
    row = conn.execute(
        "select content_hash from sessions where org_id = %s and session_id = %s", (org_id, session_id)
    ).fetchone()
    return row[0] if row else None


def changes_files(doc: Document) -> bool:
    """Whether any of the session's calls can change a file: a command (a Codex skill's too), a Codex program, a file
    edit. One with none gets no reference, since it can't have changed anything."""
    return bool(doc.programs) or any(
        c.action in ("shell", "file_write") or (c.action == "skill" and command_of(c)) for c in doc.calls
    )
