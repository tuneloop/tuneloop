"""Content match's store (docs/internal/artifacts.md §6): which merged PRs are due, the claim on one, the candidate slice of
the sessions' reference lines, and the writes. Ported from enterprise's `packages/store/src/pr-attribution.ts`, with
`session_reference_lines` (the reference loop's, §5) in place of its `session_authored_lines`, the claim in place of
its queue, and without its churn reads, outcomes and user overrides, which have nothing here to read or write them.

The tables are migrations/071_artifacts.sql's. `users` is the control plane's ledger, in the same database: a
person's sign-in email and the identity they commit under (`commit_identity`) are read from it.

Line content never lands here: the job hashes each normalized line (`lines.py`), and only the hash is stored.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime

# A claim's lease: reading the mirror and writing the rows takes seconds, unless the mirror has a PR's contents to
# fetch. A failure keeps its claim until the lease lapses, so this is also how long until it is tried again.
LEASE_S = 15 * 60
# Tries at one PR's attribution before it is given up on. Waiting for the mirror to fetch a PR spends none.
ATTEMPTS = 4
PRODUCER = "pr-attribution"


@dataclass
class Job:
    """A merged PR's attribution, claimed."""

    org_id: str
    repo_owner: str
    repo_name: str
    number: int
    attempts: int
    claimed_at: datetime


@dataclass
class PullRequest:
    """A PR as the control plane's poll records it (`pull_requests`): owner and repo lowercased."""

    org_id: str
    repo_owner: str
    repo_name: str
    number: int
    artifact_id: str
    title: str | None
    state: str
    author_login: str | None = None
    html_url: str | None = None
    base_ref: str | None = None
    head_sha: str | None = None
    base_sha: str | None = None
    opened_at: datetime | None = None
    merged_at: datetime | None = None


@dataclass
class Commit:
    """One of a PR's commits (`pr_commits`): who authored it and who committed it, by login and email."""

    sha: str
    author_login: str | None
    author_email: str | None
    committer_login: str | None
    committer_email: str | None


@dataclass
class User:
    """A member, as their commits are matched to them: the identity they commit under (an email, or a GitHub
    username), else their sign-in email."""

    id: str
    email: str
    commit_identity: str | None = None

    @property
    def identity(self) -> str | None:
        """Their commit identity, lowercased; None when it is unset or blank."""
        return (self.commit_identity or "").strip().lower() or None


@dataclass
class Hit:
    """One reference line of a candidate session (enterprise's `AuthoredLineHit`)."""

    session_id: str
    user_id: str
    path: str
    line_hash: str
    side: str
    # The step's time, else the session's start: what the timeline gate compares with the merge. None when neither
    # is known, which the gate keeps.
    ts: datetime | None
    # The block of the step's call (`block_tool`); None when it maps to none.
    block_idx: int | None


@dataclass
class Line:
    """One attributable line of a merged PR, and the session it went to (enterprise's `AttributionLine`)."""

    path: str
    line_hash: str
    side: str
    session_id: str | None  # None: no session wrote it
    user_id: str | None
    edit_ts: datetime | None
    block_idx: int | None


@dataclass
class Share:
    """A session's exclusive share of a PR (enterprise's `SessionShare`)."""

    session_id: str
    user_id: str | None
    share: float  # its lines over the PR's attributable lines, both sides: the link's confidence
    inferred: bool  # no tool call linked it to the PR
    blocks: list[int] = field(default_factory=list)  # whose spend the PR is charged (`attribute_blocks`)


# The PR's committers as (login, email): each commit's author and committer, and the PR's author. A superset of what
# `pr_attribution.committers` pairs, which is all the claim's reading needs.
_COMMITTERS = """
select c.author_login as login, c.author_email as email from pr_commits c
 where c.org_id = pr.org_id and c.repo_owner = pr.repo_owner and c.repo_name = pr.repo_name and c.number = pr.number
union all
select c.committer_login, c.committer_email from pr_commits c
 where c.org_id = pr.org_id and c.repo_owner = pr.repo_owner and c.repo_name = pr.repo_name and c.number = pr.number
union all
select pr.author_login, null
"""

# Whether the user `u` commits as the identity `m`: `pr_attribution.resolve_git_user`'s ways, in SQL, without its
# order. That order only picks one user where two match, and either one's new reference is a reason to look again.
_COMMITS_AS = r"""(case
    when nullif(trim(u.commit_identity), '') is null then lower(m.email) = lower(u.email)
    when strpos(u.commit_identity, '@') > 0 then lower(m.email) = lower(trim(u.commit_identity))
    else lower(m.login) = lower(trim(u.commit_identity))
      or (regexp_match(lower(m.email), '^(?:[0-9]+\+)?([^@]+)@users\.noreply\.github\.com$'))[1]
         = lower(trim(u.commit_identity))
end)"""

# A merged PR is due: never attributed (or only tried), attributed at an older version, with a reference made since by
# a candidate (a committer's session with lines in its repo, started before the merge: one started after has no line
# the timeline gate lets through, and one started before may get its reference late, however old the merge) or by a
# session it credits, whose lines may have gone, or with a session it credits analysed again since: the control
# plane's analysis writes the blocks a line's call is in, and can move them without a new reference. Newest merge
# first. A row with a lease that holds, or with its attempts spent, is left alone.
_CLAIM = (
    """
with due as (
    select pr.org_id, pr.repo_owner, pr.repo_name, pr.number
      from pull_requests pr
      left join pr_attributions a
        on a.org_id = pr.org_id and a.repo_owner = pr.repo_owner and a.repo_name = pr.repo_name
       and a.number = pr.number
     where pr.state = 'merged'
       -- Its committers come from its commits: matched before the poll reads them, nobody would resolve.
       and pr.commits_read_at is not null
       and (a.org_id is null or (
            (a.attempts < %(cap)s or a.version < %(version)s)
        and (a.claimed_at is null or a.claimed_at <= now() - make_interval(secs => %(lease)s))
        and (a.computed_at is null or a.version < %(version)s
             or exists (
                     select 1
                       from session_references r
                       join sessions s on s.org_id = r.org_id and s.session_id = r.session_id
                                      and s.synthetic is null and s.started_at < pr.merged_at
                       join api_keys k on k.org_id = s.org_id and k.id = s.key_id
                       join users u on u.org_id = s.org_id and u.id = k.user_id
                      where r.org_id = pr.org_id and r.status = 'ok' and r.finished_at > a.computed_at
                        and exists (select 1 from session_reference_lines l
                                     where l.org_id = r.org_id and l.session_id = r.session_id
                                       and l.repo_owner = pr.repo_owner and l.repo_name = pr.repo_name)
                        and exists (select 1 from ("""
    + _COMMITTERS
    + """) m where """
    + _COMMITS_AS
    + """))
             or exists (
                     select 1
                       from session_references r
                      where r.org_id = pr.org_id and r.finished_at > a.computed_at
                        and exists (select 1 from pr_attribution_lines p
                                     where p.org_id = pr.org_id and p.repo_owner = pr.repo_owner
                                       and p.repo_name = pr.repo_name and p.number = pr.number
                                       and p.session_id = r.session_id))
             -- Its commits read again since (new pushes), or a person's commit identity set since who now
             -- resolves to one of its committers, or whom it credited before.
             or pr.commits_read_at > a.computed_at
             or exists (
                     select 1
                       from users u
                      where u.org_id = pr.org_id and u.commit_identity_at > a.computed_at
                        and (exists (select 1 from ("""
    + _COMMITTERS
    + """) m where """
    + _COMMITS_AS
    + """)
                             or exists (select 1 from pr_attribution_lines p
                                         where p.org_id = pr.org_id and p.repo_owner = pr.repo_owner
                                           and p.repo_name = pr.repo_name and p.number = pr.number
                                           and p.user_id = u.id)))
             or exists (
                     select 1
                       from session_analysis sa
                      where sa.org_id = pr.org_id and sa.analyzed_at > a.computed_at
                        and exists (select 1 from pr_attribution_lines p
                                     where p.org_id = pr.org_id and p.repo_owner = pr.repo_owner
                                       and p.repo_name = pr.repo_name and p.number = pr.number
                                       and p.session_id = sa.session_id)))))
     order by pr.merged_at desc nulls last, pr.org_id, pr.repo_owner, pr.repo_name, pr.number
     limit 1
)
insert into pr_attributions (org_id, repo_owner, repo_name, number, version, claimed_at, attempts)
select org_id, repo_owner, repo_name, number, 0, now(), 1 from due
on conflict (org_id, repo_owner, repo_name, number) do update
    set claimed_at = now(),
        attempts = case when pr_attributions.attempts >= %(cap)s then 1 else pr_attributions.attempts + 1 end
    where (pr_attributions.attempts < %(cap)s or pr_attributions.version < %(version)s)
      and (pr_attributions.claimed_at is null
           or pr_attributions.claimed_at <= now() - make_interval(secs => %(lease)s))
returning org_id, repo_owner, repo_name, number, attempts, claimed_at
"""
)


def claim(conn, version: int, lease_s: float = LEASE_S, cap: int = ATTEMPTS) -> Job | None:
    """A due merged PR's attribution, claimed. A PR never claimed gets its row now, at version 0 with no
    `computed_at`: a reader takes a PR's AI% only from a row that has one."""
    row = conn.execute(_CLAIM, {"version": version, "lease": lease_s, "cap": cap}).fetchone()
    return Job(*row) if row else None


def _claimed(job: Job) -> tuple:
    return (job.org_id, job.repo_owner, job.repo_name, job.number, job.attempts, job.claimed_at)


_MINE = "org_id = %s and repo_owner = %s and repo_name = %s and number = %s and attempts = %s and claimed_at = %s"


def fail(conn, job: Job, error: str, *, version: int, spend: bool = True, cap: int = ATTEMPTS) -> None:
    """What went wrong, kept. The claim is left to lapse, and the PR is tried again after it; `spend=False` gives the
    attempt back (the mirror hasn't fetched the PR yet, which a later sync does). What an earlier run wrote stands.
    The last attempt records `version` as the one that gave up, as the analysis loop's giving up does: a later
    version then tries the PR again, with its attempts afresh."""
    conn.execute(
        "update pr_attributions set error = %s, attempts = attempts - %s, "
        "version = case when attempts - %s >= %s then %s::integer else version end "
        f"where {_MINE}",
        (error[:1000], 0 if spend else 1, 0 if spend else 1, cap, version, *_claimed(job)),
    )


def pull_request(conn, job: Job) -> PullRequest | None:
    row = conn.execute(
        "select org_id, repo_owner, repo_name, number, artifact_id, title, state, author_login, html_url, base_ref, "
        "head_sha, base_sha, opened_at, merged_at from pull_requests "
        "where org_id = %s and repo_owner = %s and repo_name = %s and number = %s",
        (job.org_id, job.repo_owner, job.repo_name, job.number),
    ).fetchone()
    return PullRequest(*row) if row else None


def commits(conn, job: Job) -> list[Commit]:
    """The PR's commits, oldest first, as GitHub lists them."""
    rows = conn.execute(
        "select sha, author_login, author_email, committer_login, committer_email from pr_commits "
        "where org_id = %s and repo_owner = %s and repo_name = %s and number = %s "
        "order by authored_at nulls last, sha",
        (job.org_id, job.repo_owner, job.repo_name, job.number),
    ).fetchall()
    return [Commit(*r) for r in rows]


def users(conn, org_id: str) -> list[User]:
    """The organization's members, by id."""
    rows = conn.execute(
        "select id, email, commit_identity from users where org_id = %s order by id", (org_id,)
    ).fetchall()
    return [User(*r) for r in rows]


# Path batches, so a sprawling PR can't make one statement too large (enterprise's INSERT_CHUNK).
_CHUNK = 400


def reference_lines(conn, org_id: str, owner: str, name: str, user_ids: list[str], paths: list[str]) -> list[Hit]:
    """The candidate slice of the references (enterprise's `lookupAuthoredLines`): the lines of these users' sessions
    in this repo, restricted to the paths the PR touched. Only a session's current reference counts (`ok`), and no
    synthetic session's. Only a line one of the session's own steps wrote: one git brought in (a pull, a merge, a
    checkout) has no step, and the session's start would beat its real author's edit. A line's time is its step's,
    else the session's start."""
    if not user_ids or not paths:
        return []
    out = []
    for i in range(0, len(paths), _CHUNK):
        rows = conn.execute(
            "select l.session_id, k.user_id, l.path, l.line_hash, l.side, coalesce(l.ts, s.started_at), b.block_idx "
            "  from session_reference_lines l "
            "  join session_references r on r.org_id = l.org_id and r.session_id = l.session_id and r.status = 'ok' "
            "  join sessions s on s.org_id = l.org_id and s.session_id = l.session_id and s.synthetic is null "
            "  join api_keys k on k.org_id = s.org_id and k.id = s.key_id "
            "  left join block_tool b on b.org_id = l.org_id and b.session_id = l.session_id and b.call_id = l.call_id "
            " where l.org_id = %s and l.repo_owner = %s and l.repo_name = %s and l.step is not null "
            "   and k.user_id = any(%s) and l.path = any(%s) "
            " order by l.session_id, l.path, l.side, l.line_hash, l.nth",
            (org_id, owner, name, list(user_ids), paths[i : i + _CHUNK]),
        ).fetchall()
        out.extend(Hit(*r) for r in rows)
    return out


def explicit(conn, org_id: str, artifact_id: str) -> set[str]:
    """The sessions a tool call linked to the PR (`outcomes-git`: one that created or merged it, or reviewed it):
    each keeps any share, where an inferred link needs CONF_THRESHOLD."""
    rows = conn.execute(
        "select distinct session_id from session_artifacts where org_id = %s and artifact_id = %s "
        "and producer = 'outcomes-git' and role in ('created', 'reviewed')",
        (org_id, artifact_id),
    ).fetchall()
    return {r[0] for r in rows}


def block_counts(conn, org_id: str, session_ids) -> dict[str, int]:
    """Each session's number of blocks (enterprise's `sessionBlockCounts`): the cluster rule's gap scales to it. A
    session with none isn't in it."""
    rows = conn.execute(
        "select session_id, count(*) from blocks where org_id = %s and session_id = any(%s) group by session_id",
        (org_id, list(session_ids)),
    ).fetchall()
    return {sid: n for sid, n in rows}


def save(conn, job: Job, pr: PullRequest, version: int, lines: list[Line], degraded: bool, shares: list[Share]) -> bool:
    """One run's result, in one transaction, replacing the PR's previous one (enterprise's `replacePrAttribution`
    and `persistAttributionLinks`): its ledger and rollup, its sessions' `edited` links, and their blocks' rows.
    Other producers' rows are never touched. The PR's artifact is made from its record when a session is credited
    and it has none, as enterprise's was. `computed_at` is when the claim was taken, so a reference finished while
    this ran makes the PR due again. False, with nothing written, when the claim is no longer this run's."""
    pr_key = (job.org_id, job.repo_owner, job.repo_name, job.number)
    count = lambda side, ai: sum(1 for x in lines if x.side == side and (not ai or x.session_id))
    with conn.transaction():
        mine = conn.execute(
            "update pr_attributions set version = %s, computed_at = %s, added_total = %s, added_ai = %s, "
            "removed_total = %s, removed_ai = %s, degraded = %s, claimed_at = null, attempts = 0, error = null "
            f"where {_MINE} returning 1",
            (
                version,
                job.claimed_at,
                count("added", False),
                count("added", True),
                count("removed", False),
                count("removed", True),
                degraded,
                *_claimed(job),
            ),
        ).fetchone()
        if mine is None:
            return False
        where = "org_id = %s and repo_owner = %s and repo_name = %s and number = %s"
        conn.execute(f"delete from pr_attribution_lines where {where}", pr_key)
        with conn.cursor() as cur:
            cur.executemany(
                "insert into pr_attribution_lines (org_id, repo_owner, repo_name, number, path, line_hash, side, "
                "session_id, user_id, edit_ts, block_idx) values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) "
                "on conflict do nothing",
                [
                    (*pr_key, x.path, x.line_hash, x.side, x.session_id, x.user_id, x.edit_ts, x.block_idx)
                    for x in lines
                ],
            )
        mine_of = (job.org_id, pr.artifact_id, PRODUCER)
        conn.execute("delete from session_artifacts where org_id = %s and artifact_id = %s and producer = %s", mine_of)
        conn.execute("delete from block_artifacts where org_id = %s and artifact_id = %s and producer = %s", mine_of)
        if not shares:
            return True
        conn.execute(
            "insert into artifacts (org_id, id, kind, repo, ident, external_id, source, title, owner, status, "
            "created_at, completed_at, producer) "
            "values (%s, %s, 'pr', %s, %s, %s, 'github', %s, %s, %s, %s, %s, %s) "
            "on conflict (org_id, id) do update set "
            "repo = coalesce(artifacts.repo, excluded.repo), ident = coalesce(artifacts.ident, excluded.ident), "
            "external_id = coalesce(artifacts.external_id, excluded.external_id), "
            "title = coalesce(artifacts.title, excluded.title), owner = coalesce(artifacts.owner, excluded.owner), "
            "status = coalesce(excluded.status, artifacts.status), "
            "created_at = coalesce(artifacts.created_at, excluded.created_at), "
            "completed_at = coalesce(artifacts.completed_at, excluded.completed_at), updated_at = now()",
            (
                job.org_id,
                pr.artifact_id,
                f"{pr.repo_owner}/{pr.repo_name}",
                str(pr.number),
                pr.html_url,
                pr.title,
                pr.author_login,
                pr.state,
                pr.opened_at,
                pr.merged_at,
                PRODUCER,
            ),
        )
        with conn.cursor() as cur:
            cur.executemany(
                "insert into session_artifacts (org_id, session_id, artifact_id, role, source, confidence, producer) "
                "values (%s, %s, %s, 'edited', 'derived', %s, %s)",
                [(job.org_id, s.session_id, pr.artifact_id, s.share, PRODUCER) for s in shares],
            )
            # One row per block whose spend the PR is charged; the confidence is on the link.
            cur.executemany(
                "insert into block_artifacts (org_id, session_id, block_idx, artifact_id, role, source, confidence, "
                "producer) values (%s, %s, %s, %s, 'contributed', 'derived', null, %s)",
                [(job.org_id, s.session_id, b, pr.artifact_id, PRODUCER) for s in shares for b in s.blocks],
            )
    return True
