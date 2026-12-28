"""A study's judging, and what comes of it (docs/internal/session-grading.md, "The pairwise judge"), with a study's configs
as the sides and its sessions as the tasks.

  queue   as each session's own runs end (while the study still runs, and again when all its runs have ended and the
          study moves to `judging`): every two configs' graded runs of the session, the baseline's included, not yet
          compared under this judge version, each with its A and B and its judge drawn per pair (`pairwise.assign`,
          `pairwise.judge_of`)
  judge   a comparison, claimed with a lease once no prep or run is waiting for a sandbox: Claude Code on the judge's
          model in a sandbox started from the session's snapshot with the harness image mounted, as its runs were, with
          no network, its calls through the relay as `<comparison>/judge` (`judge.run`)
  rate    when a judging study has no comparison left: one pool, `study:<id>`, overall only (a session has no
          single task type to slice by), its baseline rated 1000 (`pairwise.rated`); the study is done
"""

from __future__ import annotations

import time
from collections import defaultdict

from .. import db as mining_db
from ..replay import cell as cell_mod
from ..replay import db as replay_db
from ..replay import harness, harness_image, pairwise, relay
from ..replay.task import ReplayTask
from ..sandbox import Limits, Provider, SandboxError
from . import db, judge, prep

SANDBOX_S = replay_db.JUDGE_SANDBOX_S
BOOT = 1000  # bootstrap resamples behind each rating's interval (`pairwise.rated`)


def panel_of(setup: mining_db.Setup | None) -> list[str]:
    """The organization's judge panel; the mining model alone when it has none."""
    if setup and setup.judges:
        return list(setup.judges)
    return [setup.mining_model] if setup and setup.mining_model else []


def pool(study_id: str) -> str:
    """A study's ratings pool in `replay_ratings`."""
    return f"study:{study_id}"


def _task(conn, org_id: str, session_id: str, judging: dict | None) -> ReplayTask | None:
    """A session's prep as the judge reads it: its halves, with its reference and decisions on the host, and the
    study's judging (None: the defaults)."""
    made = db.prep_of(conn, org_id, session_id, prep.VERSION)
    if made is None:
        return None
    sandbox, host, reference, decisions = made
    study = {"reference": reference, "decisions": decisions, "judging": judging}
    return ReplayTask(prep.task_id(session_id), sandbox, {**host, "study": study})


def queue(conn, st: db.Judged, version: int = prep.VERSION) -> int:
    """Queue the comparisons a study's ended sessions ask for; how many."""
    panel = panel_of(mining_db.setup(conn, st.org_id))
    if not panel:
        return 0
    ended = db.ended_sessions(conn, st.org_id, st.id)
    if not ended:
        return 0
    by_session: dict[str, list[dict]] = defaultdict(list)
    for r in db.graded_runs(conn, st.org_id, st.id):
        if r["task"] in ended:
            by_session[r["task"]].append(r)
    sessions = [s for s, sides in sorted(by_session.items()) if len(sides) >= 2]
    if not sessions:
        return 0
    rubrics = db.prep_rubrics(conn, st.org_id, sessions, version)
    done = db.judged(conn, st.org_id, st.id)
    judging_doc = st.judging or judge.defaults()
    versions = {name: judge.version(name, judging_doc) for name in judge.CRITERIA}
    queued = 0
    for session_id in sessions:
        rubric = rubrics.get(session_id)
        if rubric is None:
            continue
        ver = versions[rubric]
        task_id = prep.task_id(session_id)
        sides = sorted(by_session[session_id], key=lambda r: r["model"])
        for i, x in enumerate(sides):
            for y in sides[i + 1 :]:
                if (frozenset((x["id"], y["id"])), ver) in done:
                    continue
                a_side, _ = pairwise.assign(task_id, x["model"], y["model"])
                a, b = (x, y) if a_side == x["model"] else (y, x)
                db.queue_comparison(
                    conn,
                    st,
                    session_id=session_id,
                    run_a=a["id"],
                    run_b=b["id"],
                    side_a=a["model"],
                    side_b=b["model"],
                    judge_model=pairwise.judge_of(task_id, x["model"], y["model"], panel),
                    judge_version=ver,
                    rubric=rubric,
                )
                queued += 1
    return queued


def rate(conn, st: db.Judged, boot: int = BOOT) -> None:
    """The study's ratings: its comparisons and its runs' own grades, one pool, the baseline at 1000. Only the
    comparisons judged under its own judging count: a pair another study judged under other criteria, which this
    one judged again under its own (`queue`), would count twice, once under criteria it doesn't use."""
    panel = panel_of(mining_db.setup(conn, st.org_id))
    mine = {rubric: judge.version(rubric, st.judging or judge.defaults()) for rubric in judge.CRITERIA}
    js = [j for j in db.judgments(conn, st.org_id, st.id) if j["judge_version"] == mine.get(j["rubric"])]
    runs = db.graded_runs(conn, st.org_id, st.id)
    rows = pairwise.rated(js, runs, panel, boot=boot, anchor=st.baseline or pairwise.ANCHOR, scoped=False)
    replay_db.save_ratings(conn, st.org_id, pool(st.id), rows)


def close(conn, version: int = prep.VERSION, boot: int = BOOT) -> dict[str, list[tuple[str, str]]]:
    """Move studies along: queue comparisons for sessions whose own runs have ended while their study still runs; move
    studies whose runs have all ended to judging, their remaining comparisons queued; move those judging with none left
    to done, rated. Each move is claimed by the update or row lock that makes it, so the worker's threads never queue
    or rate a study twice. {judging: [(org, study)], done: [(org, study)]}.

    Each move commits with its work: another thread never sees a study judging before its comparisons are queued
    (it would find none left and mark it done unjudged), and a study is never done without its ratings (a rating
    that fails leaves it judging, to be rated on a later pass)."""
    moved: dict[str, list[tuple[str, str]]] = {"judging": [], "done": []}
    kw = {} if version == prep.VERSION else {"version": version}
    with conn.transaction():
        for org_id, study_id, _ in db.close_studies(conn, version):
            queue(conn, db.judging_study(conn, org_id, study_id), **kw)
            moved["judging"].append((org_id, study_id))
        for st in db.running_studies(conn):
            queue(conn, st, **kw)
    with conn.transaction():
        for st in db.finish_judging(conn):
            db.reprice(conn, st)  # the costs it is rated on, whole once judging is over
            rate(conn, st, boot=boot)
            moved["done"].append((st.org_id, st.id))
    return moved


def judge_one(ctx: cell_mod.Context, cmp: db.Comparison) -> str:
    """Judge one claimed comparison and write what came of it. A log line."""
    name = f"study comparison {cmp.org_id} {cmp.id}"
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
        detail=out.get("detail"),
        cost=replay_db.part_spend(ctx.conn, cmp.org_id, f"{cmp.id}/judge"),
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
    task = _task(conn, cmp.org_id, cmp.session_id, cmp.judging)
    if task is None:
        return {"status": "error", "error": "its session's prep is gone"}
    snapshot = task.sandbox.get("snapshot") or {}
    if snapshot.get("provider") != setup.provider:
        return {
            "status": "error",
            "error": f"the session was prepped on {snapshot.get('provider')} sandboxes, and the "
            f"organization now runs {setup.provider}",
        }
    key = ctx.mining_key_of(setup)
    listed = ctx.listing_of(ctx.gateway_url, key)
    if cell_mod.window_of(cmp.judge_model, listed) is None:
        return {
            "status": "error",
            "error": f"the gateway does not serve the judge's model, {cmp.judge_model}, to this organization",
        }
    runs = db.runs_of(conn, cmp.org_id, [cmp.run_a, cmp.run_b])
    if len(runs) < 2:
        return {"status": "error", "error": "a run it compares is gone"}
    provider: Provider = ctx.provider_of(setup)
    state, ref = harness_image.ensure(conn, provider, cmp.org_id)
    if state == "wait":
        return {"status": "waiting", "error": "its harness image is being built"}
    if state != "ok":
        return {"status": "error", "error": f"its harness image could not be built: {ref}"}
    if not db.renew_comparison(conn, cmp):
        return {"status": "lost"}
    sb = harness_image.start(
        provider,
        snapshot["ref"],
        ref,
        limits=Limits(cpu=2, memory_mb=8192, timeout_s=SANDBOX_S),
        labels={"tuneloop.dev/org": cmp.org_id, "tuneloop.dev/kind": "study-judge"},
    )
    try:
        if not db.renew_comparison(conn, cmp):
            return {"status": "lost"}
        link = ctx.open_relay(sb, ctx.gateway_url, key, lambda: f"{cmp.id}/judge", None)
        try:
            got = judge.run(
                sb,
                ctx.blobs.get,
                task,
                harness.CLAUDE_CODE.model_id(cmp.judge_model, listed),
                runs[cmp.run_a],
                runs[cmp.run_b],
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
    return {
        "status": "ok" if answer else "error",
        "rubric": got["rubric"],
        "turns": got["turns"],
        "blobs": {"session": ctx.blobs.put(got["stream"].encode()), "judge": ctx.blobs.put(got["judge_md"].encode())},
        "detail": {"patch_notes": got["patch_notes"], "budget_usd": got["budget_usd"]},
        "preference": (answer or {}).get("overall", {}).get("preference") if answer else None,
        "criteria": criteria,
        "analysis": (answer or {}).get("analysis") if answer else None,
        "error": got["error"],
    }
