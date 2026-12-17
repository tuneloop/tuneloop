"""The replay worker: `python -m tuneloop_mining replay` (docs/internal/studies.md).

A loop of its own, beside `snapshot`, with its own threads, so a run that
holds a thread for hours never stalls a study's picking or prep. Each pass
claims a study's session run (`study/run.py`), once its session is prepped,
and runs it in the cell (`cell.run`), its costs summed from the gateway's
requests; with none waiting, a study's comparison (`study/judging.py`). Then
it moves studies along, from running to judging to done
(`study.judging.close`). As it starts, it writes the prep and grade versions
it makes runs at (`study_db.note_versions`), for the control plane to refuse
configs added to a study whose runs were made at others, and the grading and
judging a new study starts from (`study_db.note_defaults`). A run or comparison waiting on another worker's
harness image build is handed back without spending an attempt, and the pass, which
did nothing, pauses `WAIT_S` before the next: else it takes the same claim
again at once, as fast as the database answers.

A thread of its own builds the harness image of each organization whose study
has started (`harness_image.prebuild`), every `interval`, so a build that
takes half an hour holds no run's thread, and is done by the time the study's
sessions are prepped.
"""

from __future__ import annotations

import threading
import time

from .. import db as mining_db
from ..sealed import ConfigKey
from ..study import db as study_db
from ..study import grade as study_grade
from ..study import judge as study_judge
from ..study import judging as study_judging
from ..study import prep as study_prep
from ..study import run as study_run
from . import cell as cell_mod
from . import harness_image

# A pass whose claim was handed back to wait (each of the two writes `<name>: waiting (<why>)`, as do the mining
# worker's preps and recipe agent, whose loops pause the same) looks again after this, sooner than an idle pass's
# `interval`: what it waits on, a harness image or a session snapshot, is being built already.
WAITING = ": waiting ("
WAIT_S = 5.0


def context(conn, settings, blobs, key: ConfigKey | None) -> cell_mod.Context:
    """A run's context in the worker: the organization's own provider and Mining key, opened per run."""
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
    conn = mining_db.connect(settings.database_url)
    try:
        study_db.note_versions(conn, study_prep.VERSION, study_grade.VERSION)
        study_db.note_defaults(conn, {"grading": study_grade.defaults(), "judging": study_judge.defaults()})
    finally:
        conn.close()

    def worker() -> None:
        conn = mining_db.connect(settings.database_url)
        ctx = context(conn, settings, blobs, key)
        while True:
            line = None
            # A study's session runs (docs/internal/studies.md), once their session is prepped.
            claimed = study_db.claim_run(conn, study_prep.VERSION, study_grade.VERSION)
            if claimed is not None:
                line = study_run.run_one(ctx, claimed)
            else:
                claimed = study_db.claim_comparison(conn)
                if claimed is not None:
                    line = study_judging.judge_one(ctx, claimed)
            if line is not None:
                print(line, flush=True)
            for state, studies in study_judging.close(conn, study_prep.VERSION).items():
                for org, study_id in studies:
                    print(f"study {org} {study_id}: {state}", flush=True)
            waited = line is not None and WAITING in line
            if claimed is None or waited:
                if once:
                    return
                time.sleep(min(interval, WAIT_S) if waited else interval)

    def builder() -> None:
        conn = mining_db.connect(settings.database_url)
        ctx = context(conn, settings, blobs, key)
        while True:
            try:
                for line in harness_image.prebuild(conn, ctx.provider_of):
                    print(line, flush=True)
            except Exception as e:  # the database down, or one build's failure: the next pass tries again
                print(f"harness images not built: {type(e).__name__}: {e}"[:500], flush=True)
            if once:
                return
            threading.Event().wait(interval)

    images = threading.Thread(target=builder, name="harness-images", daemon=True)
    images.start()
    threads = [threading.Thread(target=worker, daemon=True) for _ in range(parallel)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    if once:
        images.join()
