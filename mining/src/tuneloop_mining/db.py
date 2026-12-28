"""The mining service's Postgres: the gateway's. What the worker reads of a
session (its document, its requests), the organization's sandbox setup
(`org_sandbox`), the session snapshots a study's prep makes once per session
(`tr_session_snapshots`), and what classify-calls found about a session's
calls. A study's own claims are `study/db.py`'s, a run's `replay/db.py`'s.

There is no queue. Each claim is a row taken with a lease, and those that
start a sandbox are held to the organization's cap (`claiming`).
"""

from __future__ import annotations

import gzip
import json
from contextlib import contextmanager
from dataclasses import dataclass

import psycopg

LEASE_S = 4 * 3600  # longer than a sandbox lives (3h)
MAX_ATTEMPTS = 3


def connect(url: str) -> psycopg.Connection:
    return psycopg.connect(url, autocommit=True)


# A study's picking (docs/internal/studies.md): renewed after every batch of sessions labelled.
LEASE_STUDY_S = 30 * 60
# A session's prep: its session snapshot, then the mining model's calls.
LEASE_PREP_S = LEASE_S
# A session's title: one call to the mining model.
LEASE_TITLE_S = 10 * 60
# A session's reference (`references.py`): its session snapshot, then its replay, renewed every
# `references.RENEW_S` as it goes. Short, since references run whenever a sandbox is spare: a deploy can't wait for
# none to be running, so `busy` leaves them out, and one a restart stopped holds its sandbox slot no longer than this.
LEASE_REFERENCE_S = 15 * 60

# The sandboxes an organization has running: sessions being prepped for a
# study, sessions' references, and replay's harness image builds, study runs and their comparisons, while
# their leases hold (replay's leases are `replay.db`'s, written here to keep
# one cap).
_SANDBOXES = f"""(
    (select count(*) from session_prep p where p.org_id = d.org_id and p.status = 'running'
       and p.claimed_at > now() - make_interval(secs => %(lease)s))
  + (select count(*) from session_references r where r.org_id = d.org_id and r.status = 'running'
       and r.claimed_at > now() - make_interval(secs => {LEASE_REFERENCE_S}))
  + (select count(*) from harness_images i where i.org_id = d.org_id and i.status = 'running'
       and i.claimed_at > now() - interval '3 hours')
  + (select count(*) from study_runs y where y.org_id = d.org_id and y.status = 'running'
       and y.claimed_at > now() - interval '4 hours')
  + (select count(*) from study_comparisons k where k.org_id = d.org_id and k.status = 'running'
       and k.claimed_at > now() - interval '3 hours'))"""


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
    judges: list[str] | None = None  # a study's judge panel (gateway model ids); none: the mining model alone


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


def release_session_snapshot(conn: psycopg.Connection, org_id: str, key: str, why: str) -> None:
    """Hand the making of a session snapshot back without spending an attempt: its provider didn't answer (AL-291).
    The next claim takes it as it takes a failed one with attempts left."""
    conn.execute(
        "update tr_session_snapshots set status = 'failed', attempts = attempts - 1, claimed_at = null, reasons = %s "
        "where org_id = %s and key = %s and status = 'running'",
        (json.dumps([why]), org_id, key),
    )


# How long after a setup is saved before its Mining key is used: a key the
# control plane minted reaches the gateway on its next reconcile pass, every 30s.
SETTLE_S = 60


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
    """Held while a session's calls are asked about, so two workers don't pay
    for the same question."""
    return _AdvisoryLock(conn, f"{org_id}/{session_id}")


class _AdvisoryLock:
    def __init__(self, conn, name: str):
        self.conn, self.name = conn, name

    def __enter__(self):
        self.conn.execute("select pg_advisory_lock(hashtextextended(%s, 0))", (self.name,))
        return self

    def __exit__(self, *exc):
        self.conn.execute("select pg_advisory_unlock(hashtextextended(%s, 0))", (self.name,))


# Each step's claims, by the lease its claim takes them with, and the status a
# claimed one has.
_IN_FLIGHT = [
    ("session snapshots", "tr_session_snapshots", LEASE_S, "running"),
    ("study picks", "studies", LEASE_STUDY_S, "selecting"),
    ("session preps", "session_prep", LEASE_PREP_S, "running"),
]  # not a session's reference: one runs whenever a sandbox is spare, and its lease is short (`LEASE_REFERENCE_S`)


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


# --- repos imported from developers' machines (docs/internal/local-session-import.md, piece 6) -----------------------------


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
