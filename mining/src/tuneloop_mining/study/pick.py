"""Picking a study's sessions (docs/studies.md, "Picking sessions").

A claimed study works a few sessions at a time:

  pick    the sessions it was given by hand first (AL-258), then at random
          from its range, in a harness replay runs (`db.pick_sessions`)
  label   their turns, with the organization's own classifier, and every turn
          routed by every candidate's draft, and by the base routing's when
          that is the baseline (`router labels --drafts`): the gateway's own
          reading of both, not a second copy
  keep    a session whose start resolves against the mirror, since a session
          with no start can't be run, and, when it was picked at random, some
          turn of which a candidate routes to other models than the baseline
          does; a session given by hand is kept touched or not; its runs are
          queued at once
  stop    once every session given by hand is labelled and it has the random
          ones it wants, handing back the rest of the batch, or when its range
          runs out

A session's touched turns over its turns is its exposure, kept on its row.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from .. import mine
from ..start import StartError
from . import db, grade, prep

BATCH = 5  # sessions labelled at a time

# (org, session) -> None, or StartError when its start can't be placed.
Resolve = Callable[[str, str], None]


@dataclass
class Touch:
    turns: int
    touched: int


def touch(
    routes: dict[str, dict[str, list[str]]],
    candidates: list[str],
    baseline: str | list[str],
    every_turn: bool = False,
) -> Touch:
    """A session's turns, and those some candidate routes to other models than
    the baseline does. `baseline` is the base routing's draft, whose list for
    each turn `routes` holds beside the candidates', or a one-model baseline's
    list, `[model]`, which takes every turn. With `every_turn`, some candidate
    runs at another effort than the baseline (AL-270), which asks every turn
    otherwise, whatever it routes to."""

    def of(lists: dict[str, list[str]]) -> list[str] | None:
        return baseline if isinstance(baseline, list) else lists.get(baseline)

    if every_turn:
        return Touch(len(routes), len(routes))
    hit = sum(1 for lists in routes.values() if any(lists.get(c) != of(lists) for c in candidates))
    return Touch(len(routes), hit)


def pick_one(conn, st: db.Study, label: mine.Label, resolve: Resolve) -> str:
    """Pick a claimed study's sessions until it has them or its range runs
    out. A log line.

    An organization that can't be labelled fails the study: no retry changes
    that. Any other failure (a labelling crash or timeout, GitHub down while a
    start is placed) is the study's, never the worker's: it is handed back for
    another attempt, as a dataset is, and failed with the reason once its
    attempts are spent. Sessions labelled before it stay as they were."""
    name = f"study {st.org_id} {st.id}"
    try:
        return _pick(conn, st, label, resolve, name)
    except mine.Refused as e:
        db.fail_study(conn, st, f"its sessions can't be labelled: {e}")
        return f"{name}: failed ({e})"
    except Exception as e:  # noqa: BLE001 - one study's failure, not the end of the worker's thread
        why = f"{type(e).__name__}: {e}"[:500]
        if st.attempts >= db.PICK_ATTEMPTS:
            db.fail_study(conn, st, f"picking its sessions failed: {why}")
            return f"{name}: failed ({why})"
        db.release_study(conn, st)
        return f"{name}: handed back for another attempt ({why})"


def _pick(conn, st: db.Study, label: mine.Label, resolve: Resolve, name: str) -> str:
    baseline: str | list[str]
    if st.baseline_model:
        baseline, drafts = [st.baseline_model], st.candidates
    else:
        baseline, drafts = st.base_draft_id, [st.base_draft_id, *st.candidates]
    kept = db.kept_count(conn, st, chosen=False)  # those picked at random
    while picked := db.pick_sessions(conn, st, BATCH, more=kept < st.sessions_wanted):
        answer = label(st.org_id, [p.session_id for p in picked], drafts)
        db.add_select_cost(conn, st, answer.spent_usd)
        if not db.renew_study(conn, st):
            return f"{name}: lost its lease"
        for p in picked:
            if not p.chosen and kept >= st.sessions_wanted:
                continue  # handed back below, never looked at
            t = touch(answer.routes.get(p.session_id) or {}, st.candidates, baseline, st.every_turn)
            dropped = detail = None
            if t.touched == 0 and not p.chosen:
                dropped = "untouched"
            else:
                try:
                    resolve(st.org_id, p.session_id)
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
            ):
                return f"{name}: lost its lease"
            kept += dropped is None and not p.chosen
    db.unpick(conn, st)
    if not db.finish_picking(conn, st):
        return f"{name}: lost its lease"
    given = db.kept_count(conn, st, chosen=True)
    return f"{name}: {given} sessions given and {kept} of {st.sessions_wanted} at random kept"
