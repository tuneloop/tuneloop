"""A study's work in Postgres (docs/internal/studies.md): the gateway's `studies`,
`study_configs`, `study_sessions`, `session_prep` and `study_runs` (migration
049), and `session_titles` (052).

There is no queue. A `selecting` study is its picking's job, a kept session
its prep's and its title's, and its runs are the replay loop's. Each is claimed with a lease
and written with the claim presented, so a worker whose lease lapsed writes
nothing. A prep and a run count as sandboxes under the organization's
`max_sandboxes`, with everything else that holds one.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime

from .. import db as mining_db
from .. import recipe
from ..replay import db as replay_db

# The harnesses a session can run in: replay's.
HARNESSES = ["claude-code", "codex", "opencode", "pi", "antigravity"]
PICK_ATTEMPTS = mining_db.MAX_ATTEMPTS
PREP_ATTEMPTS = 3
TITLE_ATTEMPTS = 3
RUN_ATTEMPTS = replay_db.MAX_ATTEMPTS


# ---- picking ----


@dataclass
class Study:
    """A study claimed to pick its sessions. `claimed_at` is the lease."""

    org_id: str
    id: str
    # The base routing's draft, which a current-routing baseline runs; None with a one-model baseline.
    base_draft_id: str | None
    # The one-model baseline's model; None when the base routing is the baseline.
    baseline_model: str | None
    # Its candidate configs' drafts: what a turn is compared with the baseline on.
    candidates: list[str]
    # Its candidate configs of one model each (a rule with no entries): every turn goes to that model, so none
    # needs a draft to route it (docs/internal/local-session-import.md, piece 9).
    models: list[str]
    # How many to keep at random, besides the sessions it was given by hand (AL-258).
    sessions_wanted: int
    since: datetime | None
    until: datetime | None
    attempts: int
    claimed_at: datetime
    # Some candidate runs at another effort than the baseline (AL-270): its harness asks every turn otherwise,
    # whatever model the turn routes to, so every turn is touched.
    every_turn: bool = False
    # Non-admin creator scope (`{userId, teamId}`), restricting random session picks.
    scope: dict | None = None
    # Skip random picks with more than this many user messages on the main thread; None disables the cap.
    max_messages: int | None = None


_CLAIM_STUDY = """
update studies s set claimed_at = now(), attempts = s.attempts + 1
from (
    select org_id, id from studies
     where status = 'selecting'
       and (claimed_at is null or claimed_at < now() - make_interval(secs => %(lease)s))
       and attempts < %(cap)s
     order by created_at, id
     limit 1
     for update skip locked
) due
where s.org_id = due.org_id and s.id = due.id
returning s.org_id, s.id, s.base_draft_id, s.baseline_model, s.sessions_wanted, s.since, s.until, s.attempts,
          s.claimed_at, s.settings -> 'scope', s.max_messages
"""


def claim_study(conn, lease_s: float = mining_db.LEASE_STUDY_S, max_attempts: int = PICK_ATTEMPTS) -> Study | None:
    """The oldest study still picking sessions, claimed. A study whose last
    attempt stopped without saying how it ended has nothing left to claim it
    with, and is failed here."""
    conn.execute(
        "update studies set status = 'failed', claimed_at = null, finished_at = now(), "
        "error = 'the last of its ' || attempts || ' attempts to pick sessions stopped without finishing' "
        "where status = 'selecting' and claimed_at < now() - make_interval(secs => %(lease)s) "
        "and attempts >= %(cap)s",
        {"lease": lease_s, "cap": max_attempts},
    )
    row = conn.execute(_CLAIM_STUDY, {"lease": lease_s, "cap": max_attempts}).fetchone()
    if not row:
        return None
    org_id, id, base, model, wanted, since, until, attempts, claimed_at, scope, max_messages = row
    configs = conn.execute(
        "select draft_id, model from study_configs where org_id = %s and study_id = %s and role = 'candidate'",
        (org_id, id),
    ).fetchall()
    candidates = sorted({d for d, _ in configs if d is not None})
    models = sorted({m for d, m in configs if d is None and m is not None})
    (every_turn,) = conn.execute(
        "select coalesce(bool_or(c.effort is distinct from b.effort), false) from study_configs c "
        "join study_configs b on b.org_id = c.org_id and b.study_id = c.study_id and b.role = 'baseline' "
        "where c.org_id = %s and c.study_id = %s and c.role = 'candidate'",
        (org_id, id),
    ).fetchone()
    return Study(
        org_id,
        id,
        base,
        model,
        candidates,
        models,
        wanted,
        since,
        until,
        attempts,
        claimed_at,
        every_turn,
        scope if isinstance(scope, dict) else None,
        max_messages,
    )


def add_select_cost(conn, st: Study, spent_usd: float) -> None:
    """Add what labelling spent, as soon as it is known and whether or not the
    lease still holds: the classifier was paid either way, and a retry's labels
    come from the cache at no cost, so spend not kept now is lost."""
    conn.execute(
        "update studies set select_cost_usd = select_cost_usd + %s where org_id = %s and id = %s",
        (spent_usd, st.org_id, st.id),
    )


def renew_study(conn, st: Study) -> bool:
    """Move the lease on. False when the lease had lapsed: another worker may
    have the study, and this one stops."""
    row = conn.execute(
        "update studies set claimed_at = now() "
        "where org_id = %s and id = %s and claimed_at = %s and status = 'selecting' returning claimed_at",
        (st.org_id, st.id, st.claimed_at),
    ).fetchone()
    if row is None:
        return False
    st.claimed_at = row[0]
    return True


def _pick_sql(scope: dict | None) -> tuple[str, dict]:
    join = ""
    pred = ""
    extra: dict = {}
    if scope is not None:
        user_id = scope.get("userId") if isinstance(scope, dict) else None
        team_id = scope.get("teamId") if isinstance(scope, dict) else None
        if not isinstance(user_id, str) or not user_id.strip():
            pred = "and false "
        else:
            join = "left join api_keys k on k.org_id = s.org_id and k.id = s.key_id "
            extra["scope_user"] = user_id
            if isinstance(team_id, str) and team_id.strip():
                extra["scope_team"] = team_id
                pred = (
                    "and (coalesce(k.user_id = %(scope_user)s, false) or exists ("
                    "select 1 from team_memberships stm "
                    "where stm.org_id = k.org_id and stm.user_id = k.user_id and stm.team_id = %(scope_team)s "
                    "and (stm.valid_from is null or stm.valid_from <= s.started_at) "
                    "and (stm.valid_to is null or stm.valid_to > s.started_at))) "
                )
            else:
                pred = "and coalesce(k.user_id = %(scope_user)s, false) "
    sql = (
        "insert into study_sessions (org_id, study_id, session_id) "
        "select %(org)s, %(id)s, m.session_id "
        "from tr_mineable_sessions(%(org)s, %(since)s, %(until)s) m "
        "join sessions s on s.org_id = %(org)s and s.session_id = m.session_id "
        f"{join}"
        "where s.source = any(%(harnesses)s) "
        f"{pred}"
        "and not exists (select 1 from study_sessions x "
        "where x.org_id = %(org)s and x.study_id = %(id)s and x.session_id = m.session_id) "
        "order by random() limit %(limit)s returning session_id"
    )
    return sql, extra


@dataclass
class Picked:
    session_id: str
    # Given by hand when the study was made (AL-258), not picked at random.
    chosen: bool


def pick_sessions(conn, st: Study, limit: int, more: bool = True) -> list[Picked]:
    """Up to `limit` sessions to label next: those it was given by hand and
    has not labelled, first; then, while it wants `more` at random, those an
    earlier attempt picked and did not label, else new ones at random from its
    range (`tr_mineable_sessions`: rebuilt, not synthetic) in a harness replay
    runs. A session is never picked twice."""
    in_hand = conn.execute(
        "select session_id, chosen from study_sessions "
        "where org_id = %s and study_id = %s and labelled_at is null and (chosen or %s) "
        "order by chosen desc, picked_at, session_id limit %s",
        (st.org_id, st.id, more, limit),
    ).fetchall()
    if in_hand or not more:
        return [Picked(*r) for r in in_hand]
    sql, extra = _pick_sql(st.scope)
    rows = conn.execute(
        sql,
        {
            "org": st.org_id,
            "id": st.id,
            "since": st.since,
            "until": st.until,
            "harnesses": HARNESSES,
            "limit": limit,
            **extra,
        },
    ).fetchall()
    return [Picked(r[0], False) for r in rows]


_RECORD = """
with held as (
    select 1 from studies
     where org_id = %(org)s and id = %(id)s and claimed_at = %(claimed)s and status = 'selecting'
)
update study_sessions set kept = %(kept)s, dropped = %(dropped)s, dropped_detail = %(detail)s, turns = %(turns)s,
       touched = %(touched)s, repo = %(repo)s, labelled_at = now()
 where org_id = %(org)s and study_id = %(id)s and session_id = %(session)s and exists (select 1 from held)
returning 1
"""

# A run per config, in the session's own harness, unless the study isn't
# forced and some study made one of the session the same way (AL-245): the
# same identity, simulated user, environment agent and grader, graded by the same
# rubrics (its study's own grading, `grade.defaults` until edited; its judging
# doesn't matter, its judge re-judges what it reuses), at the prep and grade
# versions runs are made at now, `ok` and graded. Then the study reads
# the latest of those, `reused`, fixed from now on. Its id is its (study,
# session, config), hashed: a second keep of one session queues nothing new.
_QUEUE_RUNS = """
insert into study_runs (org_id, id, study_id, session_id, config_id, harness, status, reuses, finished_at)
select c.org_id, 'srun_' || substr(md5(c.study_id || '/' || %(session)s || '/' || c.id), 1, 24),
       c.study_id, %(session)s, c.id, s.source,
       case when u.id is null then 'queued' else 'reused' end, u.id, case when u.id is not null then now() end
  from study_configs c
  join studies st on st.org_id = c.org_id and st.id = c.study_id
  join sessions s on s.org_id = c.org_id and s.session_id = %(session)s
  left join lateral (
      select r.id
        from study_runs r
        join study_configs k on k.org_id = r.org_id and k.study_id = r.study_id and k.id = r.config_id
        join studies o on o.org_id = r.org_id and o.id = r.study_id
       where not st.force
         and r.org_id = c.org_id and r.session_id = %(session)s and r.harness = s.source
         and r.status = 'ok' and r.score is not null
         and r.prep_version = %(prep)s and r.grade_version = %(grade)s
         and k.identity = c.identity
         and o.settings ->> 'simulator' = st.settings ->> 'simulator'
         and o.settings ->> 'environment' = st.settings ->> 'environment'
         and o.settings ->> 'grader' = st.settings ->> 'grader'
         and o.settings -> 'rubrics' -> 'grading' is not distinct from st.settings -> 'rubrics' -> 'grading'
       order by r.finished_at desc nulls last, r.created_at desc, r.id
       limit 1
  ) u on true
 where c.org_id = %(org)s and c.study_id = %(id)s
on conflict do nothing
"""

# Its prep, waiting at this version: the row the control plane reads as the
# session's latest prep, and the claim takes. One already there is left alone.
_QUEUE_PREP = """
insert into session_prep (org_id, session_id, version, status) values (%s, %s, %s, 'queued')
on conflict do nothing
"""


def record_session(
    conn,
    st: Study,
    session_id: str,
    *,
    kept: bool,
    dropped: str | None,
    detail: str | None,
    turns: int,
    touched: int,
    version: int,
    grade_version: int,
    repo: str | None = None,
) -> bool:
    """What labelling a picked session found: kept, with a run queued per
    config and its prep queued at this version, or dropped and why; `repo`, the
    repo its start resolved in, which its prep waits on (`_CLAIM_PREP`). False
    when the lease had lapsed: nothing is written. A config some study already ran
    the session under the same way, at this prep version and `grade_version`,
    reuses that run instead (`_QUEUE_RUNS`).

    One transaction: a session kept without its runs would be counted as kept
    and never looked at again, and its study would end with none of them."""
    with conn.transaction():
        row = conn.execute(
            _RECORD,
            {
                "org": st.org_id,
                "id": st.id,
                "claimed": st.claimed_at,
                "session": session_id,
                "kept": kept,
                "dropped": dropped,
                "detail": detail,
                "turns": turns,
                "touched": touched,
                "repo": repo,
            },
        ).fetchone()
        if row is None:
            return False
        if kept:
            conn.execute(
                _QUEUE_RUNS,
                {"org": st.org_id, "id": st.id, "session": session_id, "prep": version, "grade": grade_version},
            )
            conn.execute(_QUEUE_PREP, (st.org_id, session_id, version))
    return True


_MISSING = """
select x.session_id
  from study_sessions x
 where x.org_id = %(org)s and x.study_id = %(id)s and x.kept
   and exists (select 1 from study_configs c
                where c.org_id = x.org_id and c.study_id = x.study_id
                  and not exists (select 1 from study_runs r
                                   where r.org_id = c.org_id and r.study_id = c.study_id
                                     and r.session_id = x.session_id and r.config_id = c.id))
 order by x.session_id
"""


def queue_missing(conn, st: Study, version: int, grade_version: int) -> bool:
    """Queue every run a kept session lacks: a config added to the study since
    the session was kept (AL-286) has none. Each as a keep queues them
    (`_QUEUE_RUNS`), so a run some study made the same way is reused, and with
    the session's prep queued at this version. False when the lease had
    lapsed: nothing is written."""
    with conn.transaction():
        held = conn.execute(
            "select 1 from studies where org_id = %s and id = %s and claimed_at = %s and status = 'selecting' "
            "for update",
            (st.org_id, st.id, st.claimed_at),
        ).fetchone()
        if held is None:
            return False
        for (session_id,) in conn.execute(_MISSING, {"org": st.org_id, "id": st.id}).fetchall():
            conn.execute(
                _QUEUE_RUNS,
                {"org": st.org_id, "id": st.id, "session": session_id, "prep": version, "grade": grade_version},
            )
            conn.execute(_QUEUE_PREP, (st.org_id, session_id, version))
    return True


def kept_count(conn, st: Study, chosen: bool | None = None) -> int:
    """Its kept sessions: all of them, or only those given by hand
    (`chosen=True`) or picked at random (`chosen=False`)."""
    return conn.execute(
        "select count(*) from study_sessions where org_id = %s and study_id = %s and kept "
        "and (%s::boolean is null or chosen = %s::boolean)",
        (st.org_id, st.id, chosen, chosen),
    ).fetchone()[0]


def unprepped_repos(conn, st: Study, version: int) -> list[str]:
    """The repos the study's kept sessions start in whose prep at this version isn't made: what its first step asks
    the recipe agent for (AL-289)."""
    rows = conn.execute(
        "select distinct x.repo from study_sessions x where x.org_id = %s and x.study_id = %s and x.kept "
        "and x.repo is not null and not exists (select 1 from session_prep p where p.org_id = x.org_id "
        "and p.session_id = x.session_id and p.version = %s and p.status = 'ok') order by x.repo",
        (st.org_id, st.id, version),
    ).fetchall()
    return [r for (r,) in rows]


def unpick(conn, st: Study) -> None:
    """Hand back what was picked at random and never labelled: the study had
    its sessions before it got to them, and they were never looked at."""
    conn.execute(
        "delete from study_sessions where org_id = %s and study_id = %s and labelled_at is null and not chosen",
        (st.org_id, st.id),
    )


def finish_picking(conn, st: Study) -> bool:
    """The study has its sessions, or its range ran out: `running`, saying
    how short of its random ones it came when it did, or `failed` with none
    kept. False when the lease had lapsed."""
    n = kept_count(conn, st)
    given = conn.execute(
        "select count(*) from study_sessions where org_id = %s and study_id = %s and chosen",
        (st.org_id, st.id),
    ).fetchone()[0]
    too_long = conn.execute(
        "select count(*) from study_sessions where org_id = %s and study_id = %s and dropped = 'too_long'",
        (st.org_id, st.id),
    ).fetchone()[0]
    skipped = f" ({too_long} skipped for length)" if too_long else ""
    if n == 0:
        status, short = "failed", None
        if too_long:
            error = (
                f"no session in its range could be run{skipped}"
                if not given
                else "none of the sessions it was given could be run"
                if not st.sessions_wanted
                else f"none of the sessions it was given could be run, and no session in its range could be kept{skipped}"
            )
        else:
            error = (
                "no session in its range is touched by its rule and could be run"
                if not given
                else "none of the sessions it was given could be run"
                if not st.sessions_wanted
                else "none of the sessions it was given could be run, and no session in its range is touched by its rule"
            )
    else:
        status, error = "running", None
        random = kept_count(conn, st, chosen=False)
        why = (
            "its range has no more eligible sessions" if too_long else "its range has no more sessions its rule touches"
        )
        short = (
            f"{random} of {st.sessions_wanted}{' at random' if given else ''}: {why}{skipped}"
            if random < st.sessions_wanted
            else None
        )
    row = conn.execute(
        "update studies set status = %s, short_reason = %s, error = %s, claimed_at = null, "
        "finished_at = case when %s = 'failed' then now() end "
        "where org_id = %s and id = %s and claimed_at = %s and status = 'selecting' returning 1",
        (status, short, error, status, st.org_id, st.id, st.claimed_at),
    ).fetchone()
    return row is not None


def release_study(conn, st: Study) -> bool:
    """Hand a study back after a failure another attempt may not meet (a
    labelling crash, GitHub down): claimed again on a later pass, the attempt
    it spent counted. False when the lease had lapsed."""
    row = conn.execute(
        "update studies set claimed_at = null where org_id = %s and id = %s and claimed_at = %s "
        "and status = 'selecting' returning 1",
        (st.org_id, st.id, st.claimed_at),
    ).fetchone()
    return row is not None


def fail_study(conn, st: Study, error: str) -> bool:
    """A study that can't pick: no retry would change it (its organization
    can't be labelled, or a draft won't load)."""
    row = conn.execute(
        "update studies set status = 'failed', error = %s, claimed_at = null, finished_at = now() "
        "where org_id = %s and id = %s and claimed_at = %s and status = 'selecting' returning 1",
        (error[:500], st.org_id, st.id, st.claimed_at),
    ).fetchone()
    return row is not None


# ---- prep ----


@dataclass
class PrepJob:
    """A session's prep at one version, claimed."""

    org_id: str
    session_id: str
    version: int
    attempts: int


# A kept session whose prep its claim takes, but for the sandbox cap (`x` its study_sessions row, `s` its study):
# `_CLAIM_PREP`'s, and what a session's reference waits behind (`WAITING`).
_PREP_DUE = (
    """x.kept and s.status in ('selecting', 'running')
       and (x.repo is null or (s.status = 'running' and not """
    + recipe.BUSY
    + """))
       and not exists (select 1 from session_prep p
                        where p.org_id = x.org_id and p.session_id = x.session_id and p.version = %(prep_version)s
                          and (p.status = 'ok' or p.attempts >= %(prep_cap)s
                               or (p.status = 'running'
                                   and p.claimed_at > now() - make_interval(secs => %(prep_lease)s))))"""
)

_CLAIM_PREP = (
    """
with next as (
    select x.org_id, x.session_id
      from study_sessions x
      join studies s on s.org_id = x.org_id and s.id = x.study_id
      join org_sandbox o on o.org_id = x.org_id
      cross join lateral (select x.org_id) as d(org_id)
     where """
    + _PREP_DUE
    + """
       and """
    + mining_db._SANDBOXES
    + """ < o.max_sandboxes
     group by x.org_id, x.session_id
     order by min(s.created_at), x.session_id
     limit 1
)
insert into session_prep (org_id, session_id, version, status, claimed_at, started_at, attempts)
select org_id, session_id, %(version)s, 'running', now(), now(), 1 from next
on conflict (org_id, session_id, version) do update
    set status = 'running', claimed_at = now(), started_at = now(), attempts = session_prep.attempts + 1, error = null
    where session_prep.attempts < %(cap)s
      and (session_prep.status in ('queued', 'failed')
           or (session_prep.status = 'running' and session_prep.claimed_at <= now() - make_interval(secs => %(lease)s)))
returning org_id, session_id, version, attempts
"""
)


def _prep_due(version: int, lease_s: float = mining_db.LEASE_PREP_S, cap: int = PREP_ATTEMPTS) -> dict:
    return {"prep_version": version, "prep_lease": lease_s, "prep_cap": cap}


def claim_prep(conn, version: int, lease_s: float = mining_db.LEASE_PREP_S, cap: int = PREP_ATTEMPTS) -> PrepJob | None:
    """A kept session of a live study whose prep at this version is queued,
    or has no row (kept before 053), claimed: one prep for every study that
    runs the session. One claim at a time among those held to the sandbox cap
    (`mining_db.claiming`). A session kept with its repo (066) waits for its
    study's pick to end, which asks for the study's repos (`recipe_job.for_study`),
    then while its repo's recipe is being written or built (`recipe.BUSY`), so
    its snapshot is made on the repo's image (AL-289)."""
    with mining_db.claiming(conn):
        row = conn.execute(
            _CLAIM_PREP,
            {"version": version, "lease": lease_s, "cap": cap, **_prep_due(version, lease_s, cap)},
        ).fetchone()
    return PrepJob(*row) if row else None


def finish_prep(
    conn,
    job: PrepJob,
    *,
    status: str,
    snapshot_key: str | None,
    sandbox: dict | None,
    host: dict | None,
    error: str | None,
    reference: dict | None = None,
    decisions: list[dict] | None = None,
) -> bool:
    """What the prep came to; False when the claim is no longer this worker's.
    `reference` is the session's (`prep.reference`), with its flags, and
    `decisions` its decision list (`decisions.extract`)."""
    row = conn.execute(
        "update session_prep set status = %s, snapshot_key = %s, sandbox = %s, host = %s, error = %s, "
        "reference = %s, decisions = %s, claimed_at = null, finished_at = now() "
        "where org_id = %s and session_id = %s and version = %s and status = 'running' and attempts = %s returning 1",
        (
            status,
            snapshot_key,
            _json(sandbox),
            _json(host),
            error,
            _json(reference),
            _json(decisions),
            job.org_id,
            job.session_id,
            job.version,
            job.attempts,
        ),
    ).fetchone()
    return row is not None


def note_prep_progress(conn, job: PrepJob, progress: dict) -> None:
    """The step the prep is on, for its study's page (`prep.Steps`; AL-274), and when it was written. Nothing once
    the claim is no longer this worker's: its prep ended, or it lapsed and another worker holds it."""
    conn.execute(
        "update session_prep set progress = %s, progress_at = now() "
        "where org_id = %s and session_id = %s and version = %s and status = 'running' and attempts = %s",
        (json.dumps(progress), job.org_id, job.session_id, job.version, job.attempts),
    )


def release_prep(conn, job: PrepJob, why: str) -> None:
    """Hand a claim back without spending an attempt: the prep can't go on yet
    (another worker is making its session snapshot). A first attempt goes back
    to `queued`, still waiting; a later one to the failure before it."""
    where = "org_id = %s and session_id = %s and version = %s and status = 'running' and attempts = %s"
    key = (job.org_id, job.session_id, job.version, job.attempts)
    if job.attempts <= 1:
        conn.execute(f"update session_prep set status = 'queued', attempts = 0, claimed_at = null where {where}", key)
    else:
        conn.execute(
            f"update session_prep set status = 'failed', attempts = attempts - 1, claimed_at = null, error = %s "
            f"where {where}",
            (why, *key),
        )


def prep_of(conn, org_id: str, session_id: str, version: int) -> tuple[dict, dict, dict | None, list[dict]] | None:
    """A session's prep at this version, as `(sandbox, host, reference, decisions)`; None until it is made."""
    row = conn.execute(
        "select sandbox, host, reference, decisions from session_prep where org_id = %s and session_id = %s "
        "and version = %s and status = 'ok'",
        (org_id, session_id, version),
    ).fetchone()
    return (row[0], row[1], row[2], row[3] or []) if row else None


# ---- titles ----


@dataclass
class TitleJob:
    """A kept session's title, claimed."""

    org_id: str
    session_id: str
    attempts: int


# Newest study first, so a study's sessions are titled before older ones still waiting.
_CLAIM_TITLE = """
with next as (
    select x.org_id, x.session_id
      from study_sessions x
      join studies s on s.org_id = x.org_id and s.id = x.study_id
      join org_sandbox o on o.org_id = x.org_id
     where x.kept and o.mining_model is not null and o.mining_key is not null
       and not exists (select 1 from session_titles t
                        where t.org_id = x.org_id and t.session_id = x.session_id
                          and (t.title is not null or t.attempts >= %(cap)s
                               or t.claimed_at > now() - make_interval(secs => %(lease)s)))
     group by x.org_id, x.session_id
     order by max(s.created_at) desc, x.session_id
     limit 1
)
insert into session_titles (org_id, session_id, claimed_at, attempts)
select org_id, session_id, now(), 1 from next
on conflict (org_id, session_id) do update
    set claimed_at = now(), attempts = session_titles.attempts + 1
    where session_titles.title is null and session_titles.attempts < %(cap)s
      and (session_titles.claimed_at is null
           or session_titles.claimed_at <= now() - make_interval(secs => %(lease)s))
returning org_id, session_id, attempts
"""


def claim_title(conn, lease_s: float = mining_db.LEASE_TITLE_S, cap: int = TITLE_ATTEMPTS) -> TitleJob | None:
    """A session some study kept, whatever the study came to, with no title
    yet, claimed: one title for every study that keeps it. Only for an
    organization with a mining model to write it. A try that failed leaves
    its claim to lapse, and the session is tried again after it."""
    row = conn.execute(_CLAIM_TITLE, {"lease": lease_s, "cap": cap}).fetchone()
    return TitleJob(*row) if row else None


def finish_title(
    conn, job: TitleJob, title: str, produced_by: str, model: str | None, input_tokens: int, output_tokens: int
) -> bool:
    """The session's title, kept; False when the claim is no longer this worker's."""
    row = conn.execute(
        "update session_titles set title = %s, produced_by = %s, model = %s, input_tokens = %s, output_tokens = %s, "
        "claimed_at = null, created_at = now() "
        "where org_id = %s and session_id = %s and attempts = %s and title is null returning 1",
        (title, produced_by, model, input_tokens, output_tokens, job.org_id, job.session_id, job.attempts),
    ).fetchone()
    return row is not None


# ---- runs ----


@dataclass
class Run:
    """A session run claimed by the replay loop: what `cell.run` needs of it."""

    org_id: str
    id: str
    study_id: str
    session_id: str
    config_id: str
    harness: str
    attempts: int
    # The model id its calls name: its config's draft's served id, or the one-model baseline's model.
    model: str
    settings: dict
    # When its config's draft was made; None for the one-model baseline. The gateway loads a new draft on its
    # next reconcile, so a run of a new draft may find it not served yet (`run.DRAFT_LOAD_WAIT_S`).
    draft_created_at: datetime | None = None
    # The effort its config starts the harness with (AL-270); None is the harness's own.
    effort: str | None = None


# A run its claim takes, but for the sandbox cap (`c` its study_runs row, `s` its study): `_CLAIM_RUN`'s, and what a
# session's reference waits behind (`WAITING`). One its study's parallel setting holds back waits on the study, not
# on a sandbox.
_RUN_DUE = """s.status in ('selecting', 'running')
       and (c.status = 'queued'
            or (c.status = 'running' and c.claimed_at <= now() - make_interval(secs => %(study_lease)s)))
       and c.attempts < %(run_cap)s
       and exists (select 1 from session_prep p where p.org_id = c.org_id and p.session_id = c.session_id
                     and p.version = %(prep_version)s and p.status = 'ok')
       and (select count(*) from study_runs x where x.org_id = c.org_id and x.study_id = c.study_id
              and x.status = 'running' and x.claimed_at > now() - make_interval(secs => %(study_lease)s))
           < coalesce((s.settings ->> 'parallel')::int, 1)"""

_CLAIM_RUN = (
    """
with next as (
    select c.org_id, c.id
      from study_runs c
      join studies s on s.org_id = c.org_id and s.id = c.study_id
      join org_sandbox o on o.org_id = c.org_id
     where """
    + _RUN_DUE
    + """
       and """
    + replay_db._SANDBOXES
    + """ < o.max_sandboxes
     order by s.created_at, c.created_at, c.id
     limit 1
     for update of c skip locked
)
update study_runs c
   set status = 'running', claimed_at = now(), attempts = c.attempts + 1, started_at = coalesce(c.started_at, now()),
       error = null, prep_version = %(version)s, grade_version = %(grade)s, recent_calls = null
  from next
 where c.org_id = next.org_id and c.id = next.id
returning c.org_id, c.id, c.study_id, c.session_id, c.config_id, c.harness, c.attempts
"""
)


def claim_run(conn, version: int, grade_version: int, cap: int = RUN_ATTEMPTS) -> Run | None:
    """The next session run, claimed: of a live study, once its session is
    prepped at this version, while the organization runs fewer sandboxes than
    its cap and the study fewer runs than its parallel setting. One claim at a
    time among those held to the sandbox cap (`mining_db.claiming`). It is
    made under this prep version and `grade_version`, which another study's
    keep must match to reuse it."""
    with mining_db.claiming(conn):
        row = conn.execute(
            _CLAIM_RUN,
            {**replay_db._LEASES, "version": version, "grade": grade_version, "prep_version": version, "run_cap": cap},
        ).fetchone()
    if not row:
        return None
    org_id, id, study_id, session_id, config_id, harness, attempts = row
    model, settings, draft_created_at, effort = conn.execute(
        "select coalesce(k.model, d.routing ->> 'model_id'), s.settings, d.created_at, k.effort from study_configs k "
        "join studies s on s.org_id = k.org_id and s.id = k.study_id "
        "left join routing_drafts d on d.org_id = k.org_id and d.id = k.draft_id "
        "where k.org_id = %s and k.study_id = %s and k.id = %s",
        (org_id, study_id, config_id),
    ).fetchone()
    return Run(
        org_id, id, study_id, session_id, config_id, harness, attempts, model, settings, draft_created_at, effort
    )


def renew_run(conn, run: Run) -> str:
    """Hold the claim a while longer: `mine`; `cancelled` when its study was
    cancelled meanwhile; `lost` when its lease lapsed and another worker has it."""
    row = conn.execute(
        "update study_runs c set claimed_at = now() where c.org_id = %s and c.id = %s and c.status = 'running' "
        "and c.attempts = %s returning (select status from studies s where s.org_id = c.org_id and s.id = c.study_id)",
        (run.org_id, run.id, run.attempts),
    ).fetchone()
    if not row:
        return "lost"
    return "cancelled" if row[0] == "cancelled" else "mine"


def finish_run(
    conn,
    run: Run,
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
    """What the run came to, and its grade; False when the claim is no longer this worker's."""
    costs = costs or {}
    row = conn.execute(
        "update study_runs set status = %s, seconds = %s, stopped_reason = %s, error = %s, "
        "detail = coalesce(%s::jsonb, detail), blobs = coalesce(%s::jsonb, blobs), "
        "agent_cost_usd = %s, grade_cost_usd = %s, replay_cost_usd = %s, score = %s, verdict = %s, "
        "checks = %s, finished_at = now(), claimed_at = null, recent_calls = null "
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
            run.org_id,
            run.id,
            run.attempts,
        ),
    ).fetchone()
    return row is not None


def note_progress(conn, run: Run, progress: dict) -> None:
    """What the run is doing, for its pages (`cell.Progress`; AL-268), and when it was written. Its latest calls
    (AL-297) go to a column of their own, which only the run's own page reads. Nothing once the claim is no longer
    this worker's: its run ended, or it lapsed and another worker holds it."""
    progress = dict(progress)
    recent = progress.pop("recent_calls", None)
    conn.execute(
        "update study_runs set progress = %s, recent_calls = %s, progress_at = now() "
        "where org_id = %s and id = %s and status = 'running' and attempts = %s",
        (json.dumps(progress), _json(recent), run.org_id, run.id, run.attempts),
    )


def release_run(conn, run: Run, why: str) -> None:
    """Hand a claim back without spending an attempt: the run can't start yet."""
    conn.execute(
        "update study_runs set status = 'queued', claimed_at = null, attempts = greatest(attempts - 1, 0), "
        "error = %s where org_id = %s and id = %s and attempts = %s",
        (why, run.org_id, run.id, run.attempts),
    )


# ---- closing ----


def close_studies(
    conn, version: int, prep_attempts: int = PREP_ATTEMPTS, run_attempts: int = RUN_ATTEMPTS
) -> list[tuple[str, str, str]]:
    """Move studies along: a live study's kept session with no prep at this
    version has one queued, as a keep queues it (a newer version deployed
    while the study runs), when it has runs still to make or no comparison
    judged yet: one whose runs all ended and were judged needs none, as in a
    study sessions were added to since (AL-286); a queued prep no live study keeps is dropped, since
    no claim takes it and it would stand in for the prep an ended study's runs
    read; a prep whose last attempt stopped without saying how it ended is
    failed, since no claim takes it again; a run whose session's prep failed
    for good, or whose last attempt stopped without saying how it ended, is an
    error; a study done picking with no run left to go is `judging`, its
    comparisons next (`judging.py`). The studies that moved, as (org, id,
    status)."""
    conn.execute(
        "insert into session_prep (org_id, session_id, version, status) "
        "select distinct x.org_id, x.session_id, %s, 'queued' from study_sessions x "
        "join studies s on s.org_id = x.org_id and s.id = x.study_id "
        "where x.kept and s.status in ('selecting', 'running') "
        "and (exists (select 1 from study_runs r where r.org_id = x.org_id and r.study_id = x.study_id "
        "             and r.session_id = x.session_id and r.status in ('queued', 'running')) "
        "     or not exists (select 1 from study_comparisons j where j.org_id = x.org_id "
        "                    and j.study_id = x.study_id and j.session_id = x.session_id and j.status = 'ok')) "
        "on conflict do nothing",
        (version,),
    )
    conn.execute(
        "delete from session_prep p where p.status = 'queued' and not exists (select 1 from study_sessions x "
        "join studies s on s.org_id = x.org_id and s.id = x.study_id "
        "where x.org_id = p.org_id and x.session_id = p.session_id and x.kept and s.status in ('selecting', 'running'))"
    )
    conn.execute(
        "update session_prep set status = 'failed', claimed_at = null, finished_at = now(), "
        "error = 'the last of its ' || attempts || ' attempts stopped without finishing' "
        "where version = %s and status = 'running' and claimed_at < now() - make_interval(secs => %s) "
        "and attempts >= %s",
        (version, mining_db.LEASE_PREP_S, prep_attempts),
    )
    conn.execute(
        "update study_runs r set status = 'error', finished_at = now(), "
        "error = 'its session could not be prepped: ' || coalesce(p.error, 'it failed') "
        "from session_prep p "
        "where p.org_id = r.org_id and p.session_id = r.session_id and p.version = %s "
        "and p.status = 'failed' and p.attempts >= %s and r.status = 'queued'",
        (version, prep_attempts),
    )
    conn.execute(
        "update study_runs set status = 'error', finished_at = now(), claimed_at = null, recent_calls = null, "
        "error = 'the last of its ' || attempts || ' attempts stopped without finishing' "
        "where status = 'running' and claimed_at < now() - make_interval(secs => %s) and attempts >= %s",
        (replay_db.STUDY_RUN_LEASE_S, run_attempts),
    )
    rows = conn.execute(
        "with due as ("
        "    select s.org_id, s.id from studies s "
        "     where s.status = 'running' and not exists (select 1 from study_runs r where r.org_id = s.org_id "
        "       and r.study_id = s.id and r.status in ('queued', 'running')) "
        "     order by s.org_id, s.id for update"
        ") "
        "update studies s set status = 'judging' "
        "  from due where s.org_id = due.org_id and s.id = due.id "
        "returning s.org_id, s.id, s.status"
    ).fetchall()
    return sorted(tuple(r) for r in rows)


def note_versions(conn, prep_version: int, grade_version: int) -> None:
    """The versions this service makes study runs at, for the control plane
    (`mining_versions`, migration 063), which refuses configs for a study whose
    runs were made at others (AL-286)."""
    for name, version in (("study_prep", prep_version), ("study_grade", grade_version)):
        conn.execute(
            "insert into mining_versions (name, version) values (%s, %s) "
            "on conflict (name) do update set version = excluded.version, written_at = now()",
            (name, version),
        )


def note_defaults(conn, rubrics: dict) -> None:
    """What a new study's settings start from, for the control plane (`mining_defaults`, migration 070):
    `study_rubrics`, its grading and judging ({grading: `grade.defaults()`, judging: `judge.defaults()`}). A study
    made before a study kept its own is given these, once: its runs were graded and judged by them."""
    conn.execute(
        "insert into mining_defaults (name, value) values ('study_rubrics', %s::jsonb) "
        "on conflict (name) do update set value = excluded.value, written_at = now()",
        (json.dumps(rubrics),),
    )
    conn.execute(
        "update studies set settings = settings || jsonb_build_object('rubrics', %s::jsonb) "
        "where settings -> 'rubrics' is null",
        (json.dumps(rubrics),),
    )


# ---- judging ----
#
# Each kept session whose own runs have all ended has every two configs' graded runs queued (`judging.py`) while the
# study is still `running`, and any remaining pairs when it moves to `judging`. Comparisons share the organization's
# `max_sandboxes` and the study's `parallel` cap with runs and preps, and only claim a sandbox when no run or prep is
# waiting for one (AL-368). Once a `judging` study has no comparison left, it is rated and `done`.


@dataclass
class Judged:
    """A study having its sessions' comparisons queued, or done judging, as its queue and its ratings read it."""

    org_id: str
    id: str
    # Its baseline config: rated 1000, the others against it.
    baseline: str
    # Its own judging (`judge.defaults` until edited), which its comparisons are queued under; None: the defaults.
    judging: dict | None = None


def _judged(conn, rows) -> list[Judged]:
    out = []
    for org_id, id in rows:
        (baseline,) = conn.execute(
            "select id from study_configs where org_id = %s and study_id = %s and role = 'baseline' "
            "order by position limit 1",
            (org_id, id),
        ).fetchone() or (None,)
        (judging,) = conn.execute(
            "select settings -> 'rubrics' -> 'judging' from studies where org_id = %s and id = %s", (org_id, id)
        ).fetchone()
        out.append(Judged(org_id, id, baseline, judging))
    return sorted(out, key=lambda j: (j.org_id, j.id))


def judging_study(conn, org_id: str, id: str) -> Judged:
    return _judged(conn, [(org_id, id)])[0]


# A kept session `x` (`study_sessions`) whose own runs in the study have all ended, one per config: ready to have its
# comparisons queued even while other sessions of the study still run (AL-368). Requiring every config to have a run
# row keeps a study whose new config was just added (`addStudyConfigs`, before `queue_missing` runs) from queuing early.
_SESSION_RUNS_ENDED = """x.kept
   and not exists (select 1 from study_configs c
                    where c.org_id = x.org_id and c.study_id = x.study_id
                      and not exists (select 1 from study_runs r
                                       where r.org_id = c.org_id and r.study_id = c.study_id
                                         and r.session_id = x.session_id and r.config_id = c.id))
   and not exists (select 1 from study_runs r
                    where r.org_id = x.org_id and r.study_id = x.study_id
                      and r.session_id = x.session_id and r.status in ('queued', 'running'))"""


def running_studies(conn) -> list[Judged]:
    """Running studies that have at least one kept session whose own runs have all ended, locked with `skip locked` so
    a worker never waits on a study another thread is already queuing or closing."""
    rows = conn.execute(
        "select s.org_id, s.id from studies s "
        f"where s.status = 'running' and exists (select 1 from study_sessions x "
        f"where x.org_id = s.org_id and x.study_id = s.id and {_SESSION_RUNS_ENDED}) "
        "order by s.org_id, s.id for update skip locked"
    ).fetchall()
    return _judged(conn, rows)


def ended_sessions(conn, org_id: str, study_id: str) -> set[str]:
    """The kept sessions of the study whose own runs have all ended, one per config."""
    rows = conn.execute(
        f"select x.session_id from study_sessions x where x.org_id = %s and x.study_id = %s and {_SESSION_RUNS_ENDED}",
        (org_id, study_id),
    ).fetchall()
    return {s for (s,) in rows}


def prep_rubrics(conn, org_id: str, session_ids: list[str], version: int) -> dict[str, str]:
    """Each session's rubric (`grade.rubric_of`), from its prep's reference at this version without reading the
    halves; sessions with no `ok` prep at this version are left out."""
    from . import grade

    if not session_ids:
        return {}
    rows = conn.execute(
        "select session_id, reference -> 'patches' from session_prep "
        "where org_id = %s and session_id = any(%s) and version = %s and status = 'ok'",
        (org_id, session_ids, version),
    ).fetchall()
    return {sid: grade.rubric_of({"patches": patches}) for sid, patches in rows}


# The graded run each of a study's (session, config) reads, its own or the one it reuses (AL-245): `x` the study's
# row, `u` the run. A reused run is the study's under its own config, whichever study made it.
_GRADED_READS = """
select u.id, x.session_id, x.config_id, u.score, u.agent_cost_usd, u.seconds
  from study_runs x
  join study_runs u on u.org_id = x.org_id and u.id = coalesce(x.reuses, x.id)
 where x.org_id = %(org)s and x.study_id = %(id)s and u.status = 'ok' and u.score is not null
"""


def graded_runs(conn, org_id: str, study_id: str) -> list[dict]:
    """The graded runs the study reads, as `pairwise.score_matches` reads cells, a session as the task and the
    study's config as the side: {id, task, task_type, complexity, model, score, cost, seconds}."""
    rows = conn.execute(
        f"{_GRADED_READS} order by x.session_id, x.config_id", {"org": org_id, "id": study_id}
    ).fetchall()
    return [
        {
            "id": i,
            "task": session,
            "task_type": "session",
            "complexity": "",
            "model": config,
            "score": float(score),
            "cost": float(cost) if cost is not None else None,
            "seconds": float(seconds) if seconds is not None else None,
        }
        for i, session, config, score, cost, seconds in rows
    ]


# A comparison `j` still to be judged: queued or running, of a live study (selecting after a reopen, running, or
# judging), which is all a claim takes; a cancelled or failed study's will never be claimed again.
_ON_ITS_WAY = (
    "(j.status in ('queued', 'running') and exists (select 1 from studies js where js.org_id = j.org_id "
    "and js.id = j.study_id and js.status in ('selecting', 'running', 'judging')))"
)


def judged(conn, org_id: str, study_id: str) -> set[tuple[frozenset, str]]:
    """(the two runs, judge version) of every comparison between two runs the study reads that is done, on its way
    in any live study, or already failed for this study itself: a pair is judged once across studies, and a failure of
    this study's own is not queued again on later passes while the study runs."""
    rows = conn.execute(
        f"with mine as ({_GRADED_READS}) select j.run_a, j.run_b, j.judge_version from study_comparisons j "
        f"where j.org_id = %(org)s and (j.status = 'ok' or (j.study_id = %(id)s and j.status = 'error') "
        f"or {_ON_ITS_WAY}) "
        "and j.run_a in (select id from mine) and j.run_b in (select id from mine)",
        {"org": org_id, "id": study_id},
    ).fetchall()
    return {(frozenset((a, b)), v) for a, b, v in rows}


def queue_comparison(
    conn,
    st: Judged,
    *,
    session_id: str,
    run_a: str,
    run_b: str,
    side_a: str,
    side_b: str,
    judge_model: str,
    judge_version: str,
    rubric: str,
) -> None:
    """Queue a comparison of two runs; one that failed before under the same judge is queued again."""
    conn.execute(
        "insert into study_comparisons (org_id, id, study_id, session_id, run_a, run_b, side_a, side_b, judge_model, "
        "judge_version, rubric) values (%s, 'scmp_' || substr(md5(random()::text || clock_timestamp()::text), 1, 16), "
        "%s, %s, %s, %s, %s, %s, %s, %s, %s) on conflict (org_id, run_a, run_b, judge_model, judge_version) do update "
        "set study_id = excluded.study_id, session_id = excluded.session_id, side_a = excluded.side_a, "
        "side_b = excluded.side_b, rubric = excluded.rubric, status = 'queued', attempts = 0, error = null, "
        "claimed_at = null, started_at = null, finished_at = null "
        "where study_comparisons.status in ('error', 'cancelled')",
        (st.org_id, st.id, session_id, run_a, run_b, side_a, side_b, judge_model, judge_version, rubric),
    )


@dataclass
class Comparison:
    org_id: str
    id: str
    study_id: str
    session_id: str
    run_a: str
    run_b: str
    side_a: str
    side_b: str
    judge_model: str
    attempts: int
    # The judging of the study that queued it, which its judge version hashes (`judge.version`); None: the defaults.
    judging: dict | None = None


# A study's repo image being worked out or built on local Docker within its lease (`references._BUILDING_ON_DOCKER`,
# AL-292): outside `_SANDBOXES`, on the same laptop engine, so no comparison starts beside it there either.
_DOCKER_RECIPE_BUSY = f"""(o.provider = 'docker' and (
    exists (select 1 from sandbox_recipes b
             where b.org_id = o.org_id
               and ((b.status = 'queued' and b.created_at > now() - make_interval(secs => {recipe.LEASE_S}))
                    or (b.status = 'running' and b.claimed_at > now() - make_interval(secs => {recipe.LEASE_S}))))
 or exists (select 1 from recipe_requests q
             where q.org_id = o.org_id
               and ((q.status = 'queued' and q.created_at > now() - make_interval(secs => {recipe.REQUEST_LEASE_S}))
                    or (q.status = 'running' and q.claimed_at > now() - make_interval(secs => {recipe.REQUEST_LEASE_S}))))))"""

# A comparison its claim takes, once its organization has spare sandbox capacity with no run or prep waiting (`c` its
# study_comparisons row, `s` its study): while `running` or `judging`, sharing the study's `parallel` cap with any
# still-running session runs of the study.
_COMPARISON_DUE = """s.status in ('running', 'judging')
       and (c.status = 'queued'
            or (c.status = 'running' and c.claimed_at <= now() - make_interval(secs => %(judge_lease)s)))
       and c.attempts < %(run_cap)s
       and (
           (select count(*) from study_runs y where y.org_id = c.org_id and y.study_id = c.study_id
              and y.status = 'running' and y.claimed_at > now() - make_interval(secs => %(study_lease)s))
         + (select count(*) from study_comparisons x where x.org_id = c.org_id and x.study_id = c.study_id
              and x.status = 'running' and x.claimed_at > now() - make_interval(secs => %(judge_lease)s))
       ) < coalesce((s.settings ->> 'parallel')::int, 1)"""

_CLAIM_COMPARISON = (
    """
with ready_orgs as (
    select o.org_id
      from org_sandbox o
      cross join lateral (select o.org_id) as c(org_id)
     where """
    + replay_db._SANDBOXES
    + """ < o.max_sandboxes
       and not exists (select 1 from study_sessions x join studies s on s.org_id = x.org_id and s.id = x.study_id
                        where x.org_id = o.org_id and """
    + _PREP_DUE
    + """)
       and not exists (select 1 from study_runs c join studies s on s.org_id = c.org_id and s.id = c.study_id
                        where c.org_id = o.org_id and """
    + _RUN_DUE
    + """)
       and not """
    + _DOCKER_RECIPE_BUSY
    + """
),
next as (
    select c.org_id, c.id
      from study_comparisons c
      join studies s on s.org_id = c.org_id and s.id = c.study_id
      join ready_orgs o on o.org_id = c.org_id
     where """
    + _COMPARISON_DUE
    + """
     order by s.created_at, c.created_at, c.id
     limit 1
     for update of c skip locked
)
update study_comparisons c
   set status = 'running', claimed_at = now(), attempts = c.attempts + 1, started_at = coalesce(c.started_at, now()),
       error = null
  from next
 where c.org_id = next.org_id and c.id = next.id
returning c.org_id, c.id, c.study_id, c.session_id, c.run_a, c.run_b, c.side_a, c.side_b, c.judge_model, c.attempts,
          (select s.settings -> 'rubrics' -> 'judging' from studies s where s.org_id = c.org_id and s.id = c.study_id)
"""
)


def claim_comparison(conn, version: int | None = None, cap: int = RUN_ATTEMPTS) -> Comparison | None:
    """The next comparison to judge, of a running or judging study, claimed only when no prep or run of its
    organization is waiting for a sandbox, while the organization runs fewer sandboxes than its cap and the study
    fewer runs and comparisons together than its parallel setting; None when there is none."""
    if version is None:
        from . import prep

        version = prep.VERSION
    with mining_db.claiming(conn):
        row = conn.execute(_CLAIM_COMPARISON, {**replay_db._LEASES, **_prep_due(version), "run_cap": cap}).fetchone()
    return Comparison(*row) if row else None


# Whether a study of the organization `d` has a sandbox's work waiting: a prep, a run or a comparison its claim would
# take but for the sandbox cap. A session's reference (`references.claim`) takes only capacity nothing here waits
# for, so a study never waits behind one. Its parameters: `waiting_params`.
WAITING = (
    """(exists (select 1 from study_sessions x join studies s on s.org_id = x.org_id and s.id = x.study_id
                 where x.org_id = d.org_id and """
    + _PREP_DUE
    + """)
   or exists (select 1 from study_runs c join studies s on s.org_id = c.org_id and s.id = c.study_id
               where c.org_id = d.org_id and """
    + _RUN_DUE
    + """)
   or exists (select 1 from study_comparisons c join studies s on s.org_id = c.org_id and s.id = c.study_id
               where c.org_id = d.org_id and """
    + _COMPARISON_DUE
    + """))"""
)


def waiting_params(prep_version: int) -> dict:
    """What `WAITING` reads, at the prep version the claims take preps and runs at."""
    return {**replay_db._LEASES, **_prep_due(prep_version), "run_cap": RUN_ATTEMPTS}


def renew_comparison(conn, cmp: Comparison) -> bool:
    """Refresh this attempt's claim; False if another worker has taken it or the comparison ended."""
    row = conn.execute(
        "update study_comparisons set claimed_at = now() "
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
    detail: dict | None = None,
) -> bool:
    """What the judge said; False when the claim is no longer this worker's."""
    row = conn.execute(
        "update study_comparisons set status = %s, preference = %s, criteria = %s, analysis = %s, error = %s, "
        "cost_usd = %s, turns = %s, rubric = coalesce(%s, rubric), blobs = coalesce(%s::jsonb, blobs), "
        "detail = coalesce(%s::jsonb, detail), finished_at = now(), claimed_at = null "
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
            _json(detail),
            cmp.org_id,
            cmp.id,
            cmp.attempts,
        ),
    ).fetchone()
    return row is not None


def release_comparison(conn, cmp: Comparison, why: str) -> None:
    """Hand a claim back without spending an attempt: its organization's harness image is being built."""
    conn.execute(
        "update study_comparisons set status = 'queued', claimed_at = null, attempts = greatest(attempts - 1, 0), "
        "error = %s where org_id = %s and id = %s and attempts = %s",
        (why, cmp.org_id, cmp.id, cmp.attempts),
    )


def judgments(conn, org_id: str, study_id: str) -> list[dict]:
    """The ok comparisons between two graded runs the study reads, whichever study queued them and under whatever
    judging, each side the study's own config, as `pairwise.ratings` reads them, with the rubric each was judged
    by: `judging.rate` keeps those under the study's own judging."""
    rows = conn.execute(
        f"with mine as ({_GRADED_READS}) "
        "select j.session_id, a.config_id, b.config_id, j.preference, j.judge_version, j.judge_model, j.rubric "
        "from study_comparisons j join mine a on a.id = j.run_a join mine b on b.id = j.run_b "
        "where j.org_id = %(org)s and j.status = 'ok' order by j.session_id, j.id",
        {"org": org_id, "id": study_id},
    ).fetchall()
    return [
        {
            "ok": True,
            "task": session,
            "task_type": "session",
            "complexity": "",
            "A": {"model": a},
            "B": {"model": b},
            "answer": {"overall": {"preference": p}},
            "judge_version": v,
            "judge": who,
            "rubric": rubric,
        }
        for session, a, b, p, v, who, rubric in rows
    ]


def runs_of(conn, org_id: str, ids: list[str]) -> dict[str, dict]:
    """Runs as the judge reads them: {id: {detail, blobs}}."""
    rows = conn.execute(
        "select id, detail, blobs from study_runs where org_id = %s and id = any(%s)", (org_id, ids)
    ).fetchall()
    return {i: {"detail": d, "blobs": b} for i, d, b in rows}


def reprice(conn, st: Judged) -> None:
    """The study's own session runs and comparisons costed again from capture once it is done, as a replay run's
    are (`replay_db.reprice`). A run it reuses is the study's that made it, costed when that study was done."""
    key = (st.org_id, st.id)
    runs = [
        r[0]
        for r in conn.execute(
            "select id from study_runs where org_id = %s and study_id = %s and reuses is null", key
        ).fetchall()
    ]
    cmps = [r[0] for r in conn.execute("select id from study_comparisons where org_id = %s and study_id = %s", key)]
    costs = replay_db.costs_of(conn, st.org_id, runs + cmps)
    for i in runs:
        if c := costs.get(i):
            conn.execute(
                "update study_runs set agent_cost_usd = %s, grade_cost_usd = %s, replay_cost_usd = %s "
                "where org_id = %s and id = %s",
                (c["agent"], c["grade"], c["replay"], st.org_id, i),
            )
    for i in cmps:
        if c := costs.get(i):
            conn.execute(
                "update study_comparisons set cost_usd = %s where org_id = %s and id = %s", (c["judge"], st.org_id, i)
            )


def finish_judging(conn) -> list[Judged]:
    """Judging studies with no comparison left, marked done: the update is the claim, so one worker rates each.
    Left means its own, or a judging study's between two runs it reads, which it did not queue again (`judged`).
    A comparison whose worker died on its last attempt has ended too, in an error."""
    conn.execute(
        "update study_comparisons set status = 'error', finished_at = now(), "
        "error = 'its worker stopped answering, ' || attempts || ' times' "
        "where status = 'running' and claimed_at <= now() - make_interval(secs => %s) and attempts >= %s",
        (replay_db.JUDGE_LEASE_S, RUN_ATTEMPTS),
    )
    rows = conn.execute(
        "update studies s set status = 'done', finished_at = now(), rated_at = now() "
        "where s.status = 'judging' and not exists (select 1 from study_comparisons j "
        "where j.org_id = s.org_id and j.study_id = s.id and j.status in ('queued', 'running')) "
        "and not exists (select 1 from study_comparisons j "
        "join study_runs a on a.org_id = j.org_id and a.study_id = s.id and coalesce(a.reuses, a.id) = j.run_a "
        "join study_runs b on b.org_id = j.org_id and b.study_id = s.id and coalesce(b.reuses, b.id) = j.run_b "
        f"where j.org_id = s.org_id and {_ON_ITS_WAY}) "
        "returning s.org_id, s.id"
    ).fetchall()
    return _judged(conn, rows)


def _json(value) -> str | None:
    return None if value is None else json.dumps(value)
