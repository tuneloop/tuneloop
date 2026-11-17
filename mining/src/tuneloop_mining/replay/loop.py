"""The replay worker: `python -m tuneloop_mining replay` (docs/task-replay.md §4).

A loop of its own, beside `snapshot`, with its own threads, so a cell that
holds a thread for an hour never stalls mining. Each pass claims a cell
(`db.claim_cell`), runs it (`cell.run`) and writes what came of it, with its
costs summed from the gateway's requests; with no cell waiting, it claims a
comparison and judges it (`judging.judge_one`); with neither, a study's
session run (`study/run.py`), then a study's comparison (`study/judging.py`).
Then it moves runs along: those whose cells have all ended to judging, and
those with nothing left to judge to done, their pools rated (`judging.close`);
and studies the same way, from running to judging to done
(`study.judging.close`). A cell, comparison or session run waiting on another
worker's harness layer is handed back without spending an attempt, and the
pass, which did nothing, pauses `WAIT_S` before the next: else it takes the
same claim again at once, as fast as the database answers.
"""

from __future__ import annotations

import threading
import time

from .. import db as mining_db
from ..sealed import ConfigKey
from ..study import db as study_db
from ..study import grade as study_grade
from ..study import judging as study_judging
from ..study import prep as study_prep
from ..study import run as study_run
from . import cell as cell_mod
from . import db, judging, routing

# A pass whose claim was handed back to wait (each of the four writes `<name>: waiting (<why>)`) looks again after
# this, sooner than an idle pass's `interval`: what it waits on, a harness layer, is being made already.
WAITING = ": waiting ("
WAIT_S = 5.0


def replay_one(ctx: cell_mod.Context, claimed: db.Cell, runner=cell_mod.run) -> str:
    """Run one claimed cell and write its outcome. A log line."""
    name = f"cell {claimed.org_id} {claimed.id}"
    t0 = time.time()
    try:
        out = runner(ctx, claimed)
    except Exception as e:  # its own error, not the worker's: written, and the loop goes on
        out = cell_mod.Outcome("error", error=f"{type(e).__name__}: {e}"[:500])
    if out.status == "waiting":
        db.release_cell(ctx.conn, claimed, out.error or "waiting")
        return f"{name}: waiting ({out.error})"
    if out.status == "lost":
        return f"{name}: lost its lease"
    written = db.finish_cell(
        ctx.conn,
        claimed,
        status=out.status,
        seconds=round(time.time() - t0, 1),
        stopped_reason=out.stopped_reason,
        error=out.error,
        detail=out.detail,
        blobs=out.blobs,
        costs=db.spend(ctx.conn, claimed.org_id, claimed.id),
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


def close(conn, boot: int = routing.BOOT) -> dict[str, list[tuple[str, str]]]:
    return judging.close(conn, boot=boot)


def context(conn, settings, blobs, key: ConfigKey | None) -> cell_mod.Context:
    """A cell's context in the worker: the organization's own provider and Mining key, opened per cell."""
    from ..worker import provider_for_setup

    def mining_key_of(setup: mining_db.Setup) -> str:
        if key is None:
            raise RuntimeError("TUNELOOP_CONFIG_KEY is not set, so the Mining key cannot be opened")
        return key.open(setup.mining_key, setup.org_id)

    return cell_mod.Context(
        conn=conn,
        blobs=blobs,
        gateway_url=settings.gateway_url,
        provider_of=lambda setup: provider_for_setup(setup, key),
        mining_key_of=mining_key_of,
        document_of=cell_mod.router_document_of(settings.router, settings.database_url),
    )


def run(settings, blobs, key: ConfigKey | None, once: bool = False, parallel: int = 2, interval: float = 30.0) -> None:
    if not settings.gateway_url:
        raise SystemExit("TUNELOOP_GATEWAY_URL is not set: a replay's model calls go through the gateway")

    def worker() -> None:
        conn = mining_db.connect(settings.database_url)
        ctx = context(conn, settings, blobs, key)
        while True:
            line = None
            claimed = db.claim_cell(conn)
            if claimed is not None:
                line = replay_one(ctx, claimed)
            else:
                claimed = db.claim_comparison(conn)
                if claimed is not None:
                    line = judging.judge_one(ctx, claimed)
                else:
                    # A study's session runs (docs/studies.md), once their session is prepped.
                    claimed = study_db.claim_run(conn, study_prep.VERSION, study_grade.VERSION)
                    if claimed is not None:
                        line = study_run.run_one(ctx, claimed)
                    else:
                        claimed = study_db.claim_comparison(conn)
                        if claimed is not None:
                            line = study_judging.judge_one(ctx, claimed)
            if line is not None:
                print(line, flush=True)
            for state, runs in close(conn).items():
                for org, run_id in runs:
                    print(f"run {org} {run_id}: {state}", flush=True)
            for state, studies in study_judging.close(conn, study_prep.VERSION).items():
                for org, study_id in studies:
                    print(f"study {org} {study_id}: {state}", flush=True)
            waited = line is not None and WAITING in line
            if claimed is None or waited:
                if once:
                    return
                time.sleep(min(interval, WAIT_S) if waited else interval)

    threads = [threading.Thread(target=worker, daemon=True) for _ in range(parallel)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
