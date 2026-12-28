"""Picking a study's sessions (docs/internal/studies.md, "Picking sessions").

A claimed study works a few sessions at a time:

  pick    the sessions it was given by hand first (AL-258), then at random
          from its range, in a harness replay runs (`db.pick_sessions`)
  label   their turns, with the organization's own classifier, and every turn
          routed by every candidate's draft, and by the base routing's when
          that is the baseline (`router labels --drafts`): the gateway's own
          reading of both, not a second copy. A study with no draft at all
          (models alone against a one-model baseline) labels nothing: every
          turn goes to each model, so its turns are counted from the document
  keep    a session whose start resolves against the mirror, since a session
          with no start can't be run, and, when it was picked at random, some
          turn of which a candidate routes to other models than the baseline
          does; a session given by hand is kept touched or not; its runs are
          queued at once
  stop    once every session given by hand is labelled and it has the random
          ones it wants, handing back the rest of the batch, or when its range
          runs out; then queue every run a kept session lacks, which a config
          added to the study since (AL-286) has none of
  image   the study's first step (AL-289): the repos its kept sessions start in,
          those not yet prepped, asked for together before the pick ends; their
          preps wait for the pick, then on that request (`db.claim_prep`)

A session's touched turns over its turns is its exposure, kept on its row.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from .. import labels
from ..start import StartError
from . import db, grade, prep

BATCH = 5  # sessions labelled at a time

# (org, session) -> the repo its start is in, or StartError when its start can't be placed.
Resolve = Callable[[str, str], str]
# (org, repos) -> those asked for: a study's repos with no recipe, for the recipe agent (`recipe_job.for_study`).
Ask = Callable[[str, list[str]], list[str]]
# (org, session) -> its main thread's turns, from its document: what a study that labels nothing reads.
Count = Callable[[str, str], int]


@dataclass
class Touch:
    turns: int
    touched: int


Side = str | list[str]  # a draft, whose list for each turn `routes` holds, or one model's list, for every turn


def touch(
    routes: dict[str, dict[str, list[str]]],
    candidates: list[Side],
    baseline: Side,
    every_turn: bool = False,
) -> Touch:
    """A session's turns, and those some candidate routes to other models than
    the baseline does. Each side is a draft, whose list for each turn `routes`
    holds (the base routing's, a candidate's), or one model's list, `[model]`,
    which takes every turn (a one-model baseline, a candidate of a rule with no
    entries). With `every_turn`, some candidate runs at another effort than the
    baseline (AL-270), which asks every turn otherwise, whatever it routes to."""

    def of(side: Side, lists: dict[str, list[str]]) -> list[str] | None:
        return side if isinstance(side, list) else lists.get(side)

    if every_turn:
        return Touch(len(routes), len(routes))
    hit = sum(1 for lists in routes.values() if any(of(c, lists) != of(baseline, lists) for c in candidates))
    return Touch(len(routes), hit)


def pick_one(conn, st: db.Study, label: labels.Label, resolve: Resolve, count: Count, ask: Ask) -> str:
    """Pick a claimed study's sessions until it has them or its range runs
    out. A log line.

    An organization that can't be labelled fails the study: no retry changes
    that. Any other failure (a labelling crash or timeout, GitHub down while a
    start is placed) is the study's, never the worker's: it is handed back for
    another attempt, and failed with the reason once its
    attempts are spent. Sessions labelled before it stay as they were."""
    name = f"study {st.org_id} {st.id}"
    try:
        return _pick(conn, st, label, resolve, count, ask, name)
    except labels.Refused as e:
        db.fail_study(conn, st, f"its sessions can't be labelled: {e}")
        return f"{name}: failed ({e})"
    except Exception as e:  # noqa: BLE001 - one study's failure, not the end of the worker's thread
        why = f"{type(e).__name__}: {e}"[:500]
        if st.attempts >= db.PICK_ATTEMPTS:
            db.fail_study(conn, st, f"picking its sessions failed: {why}")
            return f"{name}: failed ({why})"
        db.release_study(conn, st)
        return f"{name}: handed back for another attempt ({why})"


def _pick(conn, st: db.Study, label: labels.Label, resolve: Resolve, count: Count, ask: Ask, name: str) -> str:
    baseline: Side
    if st.baseline_model:
        baseline, drafts = [st.baseline_model], st.candidates
    else:
        baseline, drafts = st.base_draft_id, [st.base_draft_id, *st.candidates]
    sides: list[Side] = [*st.candidates, *([m] for m in st.models)]
    kept = db.kept_count(conn, st, chosen=False)  # those picked at random
    while picked := db.pick_sessions(conn, st, BATCH, more=kept < st.sessions_wanted):
        lengths = (
            {p.session_id: count(st.org_id, p.session_id) for p in picked if not p.chosen}
            if st.max_messages is not None
            else {}
        )
        to_label = [
            p.session_id
            for p in picked
            if p.chosen or st.max_messages is None or lengths[p.session_id] <= st.max_messages
        ]
        routes: dict[str, dict[str, dict[str, list[str]]]] = {}
        if drafts and to_label:
            answer = label(st.org_id, to_label, drafts)
            db.add_select_cost(conn, st, answer.spent_usd)
            routes = answer.routes
        if not db.renew_study(conn, st):
            return f"{name}: lost its lease"
        for p in picked:
            if not p.chosen and kept >= st.sessions_wanted:
                continue  # handed back below, never looked at
            if not p.chosen and st.max_messages is not None and lengths[p.session_id] > st.max_messages:
                t = Touch(lengths[p.session_id], 0)
                dropped, detail, repo = "too_long", None, None
            else:
                if drafts:
                    t = touch(routes.get(p.session_id) or {}, sides, baseline, st.every_turn)
                else:  # every turn goes to each side's one model, at the candidates' effort
                    turns = lengths[p.session_id] if p.session_id in lengths else count(st.org_id, p.session_id)
                    t = Touch(turns, turns if st.every_turn or any(side != baseline for side in sides) else 0)
                dropped = detail = repo = None
                if t.touched == 0 and not p.chosen:
                    dropped = "untouched"
                else:
                    try:
                        repo = resolve(st.org_id, p.session_id)
                    except StartError as e:
                        dropped, detail = "no_start", str(e)[:500]
            if not db.record_session(
                conn,
                st,
                p.session_id,
                kept=dropped is None,
                dropped=dropped,
                detail=detail,
                turns=t.turns,
                touched=t.touched,
                version=prep.VERSION,
                grade_version=grade.VERSION,
                repo=repo,
            ):
                return f"{name}: lost its lease"
            kept += dropped is None and not p.chosen
    db.unpick(conn, st)
    if not db.queue_missing(conn, st, prep.VERSION, grade.VERSION):
        return f"{name}: lost its lease"
    asked = ask(st.org_id, db.unprepped_repos(conn, st, prep.VERSION))
    if not db.finish_picking(conn, st):
        return f"{name}: lost its lease"
    given = db.kept_count(conn, st, chosen=True)
    line = f"{name}: {given} sessions given and {kept} of {st.sessions_wanted} at random kept"
    return line + (f"; the recipe agent is asked for {', '.join(asked)}" if asked else "")
