"""The replay worker: `python -m tuneloop_mining replay` (docs/task-replay.md §4).

A loop of its own, beside `snapshot`, with its own threads, so a cell that
holds a thread for an hour never stalls mining. Each pass claims a cell
(`db.claim_cell`), runs it (`cell.run`) and writes what came of it, with its
costs summed from the gateway's requests; and closes the runs whose cells
have all ended. A cell waiting on another worker's harness layer is handed
back without spending an attempt.
"""

from __future__ import annotations

import threading
import time

from .. import db as mining_db
from ..sealed import ConfigKey
from . import cell as cell_mod
from . import db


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
    written = db.finish_cell(ctx.conn, claimed, status=out.status, seconds=round(time.time() - t0, 1),
                             stopped_reason=out.stopped_reason, error=out.error, detail=out.detail, blobs=out.blobs,
                             costs=db.spend(ctx.conn, claimed.org_id, claimed.id), score=out.score,
                             verdict=out.verdict, checks=out.checks)
    graded = f", {out.verdict}" + (f" {out.score:.2f}" if out.score is not None else "") if out.verdict else ""
    return f"{name}: {out.status}{graded}" \
        + (f" ({out.stopped_reason or out.error})" if out.stopped_reason or out.error else "") \
        + ("" if written else ", but its lease lapsed first")


def close(conn) -> list[tuple[str, str]]:
    return db.close_runs(conn)


def context(conn, settings, blobs, key: ConfigKey | None) -> cell_mod.Context:
    """A cell's context in the worker: the organization's own provider and Mining key, opened per cell."""
    from ..worker import provider_for_setup

    def mining_key_of(setup: mining_db.Setup) -> str:
        if key is None:
            raise RuntimeError("TUNELOOP_CONFIG_KEY is not set, so the Mining key cannot be opened")
        return key.open(setup.mining_key, setup.org_id)

    return cell_mod.Context(conn=conn, blobs=blobs, gateway_url=settings.gateway_url,
                            provider_of=lambda setup: provider_for_setup(setup, key), mining_key_of=mining_key_of,
                            document_of=cell_mod.router_document_of(settings.router, settings.database_url))


def run(settings, blobs, key: ConfigKey | None, once: bool = False, parallel: int = 2, interval: float = 30.0) -> None:
    if not settings.gateway_url:
        raise SystemExit("TUNELOOP_GATEWAY_URL is not set: a replay's model calls go through the gateway")

    def worker() -> None:
        conn = mining_db.connect(settings.database_url)
        ctx = context(conn, settings, blobs, key)
        while True:
            claimed = db.claim_cell(conn)
            if claimed is not None:
                print(replay_one(ctx, claimed), flush=True)
            for org, run_id in close(conn):
                print(f"run {org} {run_id}: done", flush=True)
            if claimed is None:
                if once:
                    return
                time.sleep(interval)

    threads = [threading.Thread(target=worker, daemon=True) for _ in range(parallel)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
