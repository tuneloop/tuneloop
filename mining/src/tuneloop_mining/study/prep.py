"""A kept session's prep (docs/studies.md, "From a kept session to its runs"):
what its runs read, made once per prep version for every study that runs it.

It is a frozen task's two halves (`replay/task.py`), built from what already
exists rather than a pipeline of its own:

- the session snapshot, made as task mining makes one (`image.session_snapshot`,
  shared through `tr_session_snapshots`): the repo at the session's start;
- `draft.draft` over the whole main thread, from its first turn to its last,
  against that snapshot: the first message, the simulated user's script of every
  later message, and the environment agent's captured calls. The session's calls
  are classified first, and kept per session (`db.findings`);
- `freeze.halves` over that spec, with no verification: there is no verifier,
  and a run guesses its test command from the checkout (`replay/prep.py`).

There is no task snapshot, driver, start gate or pack: a run starts where the
session did, and its candidate makes its own worktrees, branches and commits.

The orchestration is `worker.prep_one`, beside the task stages, since it needs
the worker's mirrors, sandbox provider and mining model.
"""

from __future__ import annotations

from ..draft import DRAFT_VERSION, Candidate, Snapshot
from ..freeze import halves as frozen_halves
from ..session import Document, SpanError
from ..spec import TaskSpec

VERSION = 1


def task_id(session_id: str) -> str:
    """The id a session's runs read their prep under: as a frozen task's, so the
    cell's per-task tables (its tests and baseline, the environment agent's
    decisions) serve every run of the session unchanged."""
    return f"ses:{session_id}"


def candidate(doc: Document, openings: set[str], session_id: str) -> Candidate:
    """The whole main thread, as one span for `draft.draft`."""
    turns = doc.turns(openings)
    if not turns:
        raise SpanError("the session's main thread has no turns")
    return Candidate(session_id, "main", turns[0].request_id, turns[-1].request_id, "", len(turns), {})


def snapshot_of(doc: Document, key: str, repo: str, root: str) -> Snapshot:
    """The session snapshot as drafting reads it: the start's checkout and
    nothing else, since nothing ran before the session's first turn."""
    cwd = (doc.git.get("start") or {}).get("cwd") or doc.project.get("cwd") or root
    return Snapshot(key, repo, root, cwd, {}, None, None)


def halves(
    spec: TaskSpec,
    raw: dict,
    openings: set[str],
    *,
    provider: str,
    ref: str,
    start: dict,
    started: float | None,
    blobs,
) -> tuple[dict, dict]:
    """(sandbox, host): a frozen task's halves for the whole session, with no
    verification. `start` is `{path, repo, commit}`."""
    row = {"provider": provider, "ref": ref, "state": {}, "summary": {"start": start, "started": started}}
    sandbox, host = frozen_halves(spec, DRAFT_VERSION, raw, openings, row, {}, blobs)
    host.pop("frozen_by", None)
    host["prepared_by"] = f"session prep v{VERSION}"
    return sandbox, host
