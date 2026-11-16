"""A run's judging, and what comes of it (docs/task-replay.md §6): enterprise's `pairwise.judge_runs` and `after_run`,
as claims rather than a thread pool.

  queue   when a run's cells have all ended: every two sides' latest graded cells on each task of its dataset,
          whichever run made them, not yet compared under this judge version (by any judge), each with its A and B
          and its judge drawn; the run is judging
  judge   a comparison, claimed like a cell: Claude Code on the judge's model in a sandbox started from the task's
          harness layer, with no network, its calls through the relay as `<comparison>/judge` (`pairwise.run`)
  rate    when a judging run has no comparison left: each dataset holding its tasks, and the organization's `all`
          pool, rated (`pairwise.rated`) and their routing evidence refreshed (`routing.evidence`); the run is done
"""

from __future__ import annotations

import time
from collections import defaultdict

from .. import db as mining_db
from ..sandbox import Limits, Provider, SandboxError
from . import cell as cell_mod
from . import db, harness, layer, pairwise, relay, routing
from . import task as task_mod

SHARE = 1.0  # the share of a run's pairs judged (`pairwise.in_share`): every pair
SANDBOX_S = db.JUDGE_SANDBOX_S


def panel_of(setup: mining_db.Setup | None) -> list[str]:
    """The organization's judge panel; the mining model alone when it has none."""
    if setup and setup.judges:
        return list(setup.judges)
    return [setup.mining_model] if setup and setup.mining_model else []


def queue(conn, run: db.Run) -> int:
    """Queue the comparisons a run's ending asks for; how many."""
    panel = panel_of(mining_db.setup(conn, run.org_id))
    cells = db.latest_cells(conn, run.org_id, run.dataset_id)
    by_task: dict[str, list[dict]] = defaultdict(list)
    for c in cells:
        by_task[c["task"]].append(c)
    if not panel or not by_task:
        return 0
    done = db.judged(conn, run.org_id, list(by_task))
    queued = 0
    for task_id, sides in sorted(by_task.items()):
        task = task_mod.load(conn, run.org_id, task_id)
        rubric = pairwise.pair_rubric(task.sandbox.get("task_type") or "", task.host.get("reference") or {})
        version = pairwise.judge_version(rubric)
        sides = sorted(sides, key=lambda c: c["model"])
        for i, x in enumerate(sides):
            for y in sides[i + 1 :]:
                if (frozenset((x["id"], y["id"])), version) in done:
                    continue
                if not pairwise.in_share(task_id, x["model"], y["model"], SHARE):
                    continue
                a_side, _ = pairwise.assign(task_id, x["model"], y["model"])
                a, b = (x, y) if a_side == x["model"] else (y, x)
                db.queue_comparison(
                    conn,
                    run,
                    task_id=task_id,
                    cell_a=a["id"],
                    cell_b=b["id"],
                    side_a=a["model"],
                    side_b=b["model"],
                    judge_model=pairwise.judge_of(task_id, x["model"], y["model"], panel),
                    judge_version=version,
                    rubric=rubric,
                )
                queued += 1
    return queued


def rate(conn, run: db.Run, boot: int = routing.BOOT) -> list[str]:
    """Rate each pool the run's cells are evidence for, and refresh its routing evidence; the pools."""
    panel = panel_of(mining_db.setup(conn, run.org_id))
    pools = [(f"dataset:{d}", d) for d in db.datasets_holding(conn, run.org_id, run.id)] + [("all", None)]
    for pool, dataset in pools:
        js, cells = db.judgments(conn, run.org_id, dataset), db.latest_cells(conn, run.org_id, dataset)
        db.save_ratings(conn, run.org_id, pool, pairwise.rated(js, cells, panel, boot=boot))
        db.save_routing(
            conn,
            run.org_id,
            pool,
            routing.evidence(js, cells, boot=boot),
            {
                "rating": "combined",
                "anchor": pairwise.ANCHOR,
                "bootstrap": boot,
                "min_tasks": routing.MIN_TASKS,
                "dimensions": list(routing.DIMENSIONS),
                "per_cell": "0.5 + (a - b) / 2",
                "judge_panel": panel,
            },
        )
    return [p for p, _ in pools]


def close(conn, boot: int = routing.BOOT) -> dict[str, list[tuple[str, str]]]:
    """Move runs along: those whose cells have all ended to judging (their comparisons queued), those judging with
    none left to done (their pools rated), and those cancelled while judging, once what they had running has come
    in, rated with what they judged. Each move is claimed by the update that makes it, so the worker's threads
    never queue or rate a run twice. {judging: [(org, run)], done: [(org, run)], rated: [(org, run)]}."""
    moved: dict[str, list[tuple[str, str]]] = {"judging": [], "done": [], "rated": []}
    for run in db.start_judging(conn):
        queue(conn, run)
        moved["judging"].append((run.org_id, run.id))
    for run in db.finish_judging(conn):  # done first, then rated: a worker that dies between leaves the last ratings
        db.reprice(conn, run)  # the costs it is rated on, whole once judging is over
        rate(conn, run, boot=boot)
        moved["done"].append((run.org_id, run.id))
    for run in db.rate_cancelled(conn):
        db.reprice(conn, run)
        rate(conn, run, boot=boot)
        moved["rated"].append((run.org_id, run.id))
    return moved


def judge_one(ctx: cell_mod.Context, cmp: db.Comparison) -> str:
    """Judge one claimed comparison and write what came of it. A log line."""
    name = f"comparison {cmp.org_id} {cmp.id}"
    t0 = time.time()
    try:
        out = _judge(ctx, cmp)
    except Exception as e:  # its own error, not the worker's: written, and the loop goes on
        out = {"status": "error", "error": f"{type(e).__name__}: {e}"[:500]}
    if out["status"] == "waiting":
        db.release_comparison(ctx.conn, cmp, out["error"])
        return f"{name}: waiting ({out['error']})"
    if out["status"] == "lost":
        return f"{name}: lost its lease"
    written = db.finish_comparison(
        ctx.conn,
        cmp,
        status=out["status"],
        preference=out.get("preference"),
        criteria=out.get("criteria"),
        analysis=out.get("analysis"),
        error=out.get("error"),
        turns=out.get("turns"),
        rubric=out.get("rubric"),
        blobs=out.get("blobs"),
        cost=db.part_spend(ctx.conn, cmp.org_id, f"{cmp.id}/judge"),
    )
    return (
        f"{name}: {out['status']}"
        + (f" {out['preference']}" if out.get("preference") else "")
        + (f" ({out['error']})" if out.get("error") else "")
        + f" in {round(time.time() - t0)}s"
        + ("" if written else ", but its lease lapsed first")
    )


def _judge(ctx: cell_mod.Context, cmp: db.Comparison) -> dict:
    conn = ctx.conn
    setup = mining_db.setup(conn, cmp.org_id)
    if setup is None or not setup.mining_key:
        return {"status": "error", "error": "no sandbox setup, or no mining model chosen"}
    task = task_mod.load(conn, cmp.org_id, cmp.task_id)
    snapshot = task.sandbox.get("snapshot") or {}
    if snapshot.get("provider") != setup.provider:
        return {
            "status": "error",
            "error": f"the task was frozen on {snapshot.get('provider')} sandboxes, and the "
            f"organization now runs {setup.provider}",
        }
    key = ctx.mining_key_of(setup)
    listed = ctx.listing_of(ctx.gateway_url, key)
    if cell_mod.window_of(cmp.judge_model, listed) is None:
        return {
            "status": "error",
            "error": f"the gateway does not serve the judge's model, {cmp.judge_model}, to this organization",
        }
    cells = db.cells_of(conn, cmp.org_id, [cmp.cell_a, cmp.cell_b])
    if len(cells) < 2:
        return {"status": "error", "error": "a cell it compares is gone"}
    provider: Provider = ctx.provider_of(setup)
    state, ref = layer.ensure(conn, provider, cmp.org_id, snapshot)
    if state == "wait":
        return {"status": "waiting", "error": "its harness layer is being made"}
    if state != "ok":
        return {"status": "error", "error": f"its harness layer could not be made: {ref}"}
    if not db.renew_comparison(conn, cmp):
        return {"status": "lost"}
    sb = provider.start(
        ref,
        network=False,
        limits=Limits(cpu=2, memory_mb=8192, timeout_s=SANDBOX_S),
        labels={"tuneloop.dev/org": cmp.org_id, "tuneloop.dev/kind": "replay-judge"},
    )
    try:
        if not db.renew_comparison(conn, cmp):
            return {"status": "lost"}
        link = ctx.open_relay(sb, ctx.gateway_url, key, lambda: f"{cmp.id}/judge", None)
        try:
            got = pairwise.run(
                sb,
                ctx.blobs.get,
                task,
                harness.CLAUDE_CODE.model_id(cmp.judge_model, listed),
                cells[cmp.cell_a],
                cells[cmp.cell_b],
            )
        finally:
            link.close()
    except (SandboxError, relay.RelayError, OSError) as e:
        return {"status": "error", "error": f"{type(e).__name__}: {e}"[:500]}
    finally:
        sb.close()
    answer = got["answer"]
    criteria = (
        {
            k: {"preference": v.get("preference"), "evidence": v.get("evidence")}
            for k, v in (answer or {}).get("criteria", {}).items()
        }
        if answer
        else None
    )
    kept = {"session": ctx.blobs.put(got["stream"].encode()), "judge": ctx.blobs.put(got["judge_md"].encode())}
    return {
        "status": "ok" if answer else "error",
        "rubric": got["rubric"],
        "turns": got["turns"],
        "blobs": kept,
        "preference": (answer or {}).get("overall", {}).get("preference") if answer else None,
        "criteria": criteria,
        "analysis": (answer or {}).get("analysis") if answer else None,
        "error": got["error"],
    }
