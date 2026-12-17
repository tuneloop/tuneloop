"""A study's session run, in the replay loop (docs/internal/studies.md, "From a kept
session to its runs").

It is the cell (`replay/cell.py`), given the session's prep in place of a
frozen task: the session snapshot with the harness image mounted, then the whole session
from its first message, in the session's own harness, driven by the simulated
user, with every call naming the config's model (a draft's served id, so the
gateway routes it by the draft) and tagged with the run's id, so its costs sum
from `requests` as a cell's do. Its limits are `cell.SESSION_LIMITS`: an agent
run per user turn, long time limits, the verifier phase, and the session grader
(`grade.py`) in place of the task grader: against the session's reference and
decision list, which the run hands it on its task's host.
"""

from __future__ import annotations

import time
from datetime import UTC, datetime, timedelta

from ..replay import cell as cell_mod
from ..replay import db as replay_db
from ..replay.task import ReplayTask
from . import db, grade, prep

# How long a run waits for its draft to be served. The gateway loads a new draft on its next reconcile, every 30
# seconds; past this, a draft it still doesn't serve is one it won't load, and the run is an error saying so.
DRAFT_LOAD_WAIT_S = 10 * 60


def draft_is_new(run: db.Run, now: datetime | None = None) -> bool:
    """Whether the run's draft is recent enough that the gateway may not have loaded it yet."""
    if run.draft_created_at is None:
        return False
    return (now or datetime.now(UTC)) - run.draft_created_at < timedelta(seconds=DRAFT_LOAD_WAIT_S)


def as_cell(run: db.Run) -> replay_db.Cell:
    """The run as the cell reads one: its id tags every call, its task id names its session's prep, and its
    settings are its study's with its config's effort (AL-270), which the cell starts every agent run with."""
    return replay_db.Cell(
        run.org_id, run.id, run.study_id, prep.task_id(run.session_id), run.model, run.harness, run.attempts,
        {**run.settings, "effort": run.effort},
    )  # fmt: skip


def run_one(ctx: cell_mod.Context, run: db.Run, runner=cell_mod.run) -> str:
    """Run one claimed session run and write its outcome. A log line."""
    name = f"study run {run.org_id} {run.id}"
    t0 = time.time()
    made = db.prep_of(ctx.conn, run.org_id, run.session_id, prep.VERSION)
    if made is None:
        out = cell_mod.Outcome("error", error="its session's prep is gone")
    else:
        sandbox, host, reference, decisions = made
        # what the session grader reads of the session beside the halves, and the study's grading (`grade.phase`)
        grading = (run.settings.get("rubrics") or {}).get("grading")
        host = {**host, "study": {"reference": reference, "decisions": decisions, "grading": grading}}
        task = ReplayTask(prep.task_id(run.session_id), sandbox, host)
        # what its pages show while it runs, written at each phase and on a timer (AL-268)
        progress = cell_mod.Progress(lambda p: db.note_progress(ctx.conn, run, p), ctx.clock)
        try:
            with progress.ticking():
                out = runner(
                    ctx,
                    as_cell(run),
                    task=task,
                    limits=cell_mod.SESSION_LIMITS,
                    renew=lambda: db.renew_run(ctx.conn, run),
                    wait_unserved=draft_is_new(run),
                    grade=grade.phase,
                    progress=progress,
                )
        except Exception as e:  # its own error, not the worker's: written, and the loop goes on
            out = cell_mod.Outcome("error", error=f"{type(e).__name__}: {e}"[:500])
    if out.status == "waiting":
        db.release_run(ctx.conn, run, out.error or "waiting")
        return f"{name}: waiting ({out.error})"
    if out.status == "lost":
        return f"{name}: lost its lease"
    written = db.finish_run(
        ctx.conn,
        run,
        status=out.status,
        seconds=round(time.time() - t0, 1),
        stopped_reason=out.stopped_reason,
        error=out.error,
        detail=out.detail,
        blobs=out.blobs,
        costs=replay_db.spend(ctx.conn, run.org_id, run.id),
        score=out.score,
        verdict=out.verdict,
        checks=out.checks,
    )
    graded = f", {out.verdict}" + (f" {out.score:.2f}" if out.score is not None else "") if out.verdict else ""
    return (
        f"{name}: {out.status}{graded}"
        + (f" ({out.stopped_reason or out.error})" if out.stopped_reason or out.error else "")
        + ("" if written else ", but its lease lapsed first")
    )
