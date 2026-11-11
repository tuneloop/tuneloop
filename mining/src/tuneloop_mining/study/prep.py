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
  and a run guesses its test command from the checkout (`replay/prep.py`);
- its reference (`reference`): the whole main thread replayed by the driver
  from the session snapshot, as a task's own calls are (`snapshot.py`), with
  nothing before it. What its calls changed is what a run is graded against.
  The gates that drop a task are flags here: the session is kept whatever
  they say, so we learn how often each happens;
- its decision list (`decisions.py`): the developer's choices, extracted by
  the mining model from the session's conversation, which every run is graded
  against too.

There is no task snapshot: a run starts where the session did, and its
candidate makes its own worktrees, branches and commits.

The orchestration is `worker.prep_one`, beside the task stages, since it needs
the worker's mirrors, sandbox provider and mining model.
"""

from __future__ import annotations

from .. import image, snapshot
from ..blobs import Blobs
from ..draft import DRAFT_VERSION, Candidate, Snapshot
from ..freeze import halves as frozen_halves
from ..plan import build_plan, unix_of
from ..session import Document, SpanError
from ..spec import TaskSpec
from ..start import Checkout

# 2: the session's reference, replayed, with its gates as flags; 3: the decision list; 4: a background task's event
# opens no turn; 5: branches GitHub deleted before a sync saw them, from their pull requests, in the snapshot, and
# refs it still lacks flagged (`missing_ref`); 6: a patch per branch, from where the session's own commits on it
# begin, each fetch at its own call's time, and how much of its branches on GitHub it holds (`uncovered`).
VERSION = 6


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


def reference(
    doc: Document,
    cand: Candidate,
    openings: set[str],
    start: Checkout,
    provider,
    session_ref: str,
    have: list[str],
    blobs: Blobs,
    labels: dict[str, str] | None = None,
) -> dict:
    """The session's reference, as its prep keeps it: every call of its main
    thread replayed in order from the session snapshot (`build_plan` with
    `skip`, so a call the replay can't take is left out and flagged, and
    `reference`, so each fetch finds origin as it stood then), and
    `snapshot.verdict` of what came out, whatever the session's labels: a
    patch per branch its calls moved, each into the blob store and kept
    with its label (checkout, branch, what it was diffed from), files and
    landing evidence, and how much of what its branches on GitHub changed
    it holds (`snapshot.coverage`, flagged `uncovered` when too little).
    `have` are the commits the snapshot holds. Raises
    `snapshot.RunError` when the run doesn't finish."""
    span = doc.span("main", cand.first_request_id, cand.last_request_id, openings)
    plan = build_plan(doc, span, start, skip=True, reference=True)
    if plan.get("drop"):
        raise SpanError(plan["drop"])
    pack = image.needs_pack(start.mirror, plan["needs"], have=have)
    ran = snapshot.run(provider, session_ref, plan, pack, labels=labels, task_image=False)
    ended = max((t for st in plan["task"] if (t := unix_of(st.get("time")))), default=None)
    v = snapshot.verdict(
        plan,
        ran,
        None,
        evidence_of=lambda files: snapshot.evidence(start.mirror, files, plan["started"]),
        coverage_of=lambda patches: snapshot.coverage(start.mirror, patches, plan["started"], ended),
    )
    r = v["reference"]
    return {
        "patches": [
            {**{k: p[k] for k in p if k != "patch"}, "patch_blob": blobs.put(p["patch"].encode())} for p in r["patches"]
        ],
        "empty": r["empty"],
        "flags": v["flags"],
        "summary": {**v["summary"], "seconds": ran["seconds"]},
    }
