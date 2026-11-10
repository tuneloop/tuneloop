"""A dataset's candidates: the first step, before any snapshot
(docs/session-analytics.md, E7).

A dataset is created in the control plane as a `queued` row. A worker claims
it (`db.claim_dataset`) and works through it a few sessions at a time:

1. pick sessions in the dataset's range (`db.pick_dataset_sessions`), those
   already cut with a candidate its filters take first;
2. label their turns with the organization's own classifier, so a task's
   slice is the one live routing would put it in;
3. segment each into candidate tasks (`segment.py`): the organization's
   mining model cuts each thread, asked on the dataset's account, and a
   session cut before under the same question keeps its cuts.

It mines only for the tasks the dataset still lacks: some may be reused,
frozen for another dataset. It stops once its sessions hold enough open
candidates that its filters take -- `oversample` times the shortfall -- or
there are no sessions left to pick, and the dataset is `ready`. Drafting and
verifying come later and drop candidates, which is why it mines more than it
was asked for. A dataset still short once its tasks have all ended is mined
again, a round at a time (`db.close_datasets`), and a later round oversamples
by what the earlier ones yielded (docs/dataset-builder.md).

**The classifier stays the gateway's.** Labelling is `router labels`: the
same question, prompt, turn reading and credential the gateway's routing uses,
which a second implementation here would drift from without anything failing.
It answers in JSON (`Answer`), and holds the organization's classifier for the
call, so two workers labelling one organization take turns rather than hand
back each other's rows in flight.

**No queue.** The dataset row is the job, claimed with a lease. The lease is
renewed after every session, and the writes that say how far mining got
present it, so a worker that lost the dataset stops at its next one.
"""

from __future__ import annotations

import json
import math
import os
import subprocess
from collections.abc import Callable
from dataclasses import dataclass, field

from . import db
from .llm import ModelError
from .segment import SEGMENTER_VERSION, TASK_TYPE, segment

BATCH = 5  # sessions picked at a time
OVERSAMPLE = 2.5  # candidates mined per task asked for: enterprise's oversampling
MAX_OVERSAMPLE = 10.0  # the most a later round asks for, however little the earlier ones yielded


class Refused(Exception):
    """The organization's setup can't mine: no retry would change it."""


@dataclass
class Answer:
    """What `router labels` says about an organization's sessions."""

    fingerprint: str  # the question the labels were answered under
    signals: dict[str, list[str]]  # each signal's declared values, in order; none for a header's
    spent_usd: float  # what labelling them cost
    sessions: dict[str, dict[str, dict | None]]  # each session's turns, by the request that opened them
    # Each signal's description and its values', which the mining model types tasks by.
    definitions: dict[str, dict] = field(default_factory=dict)
    # With drafts asked for (a study's, docs/studies.md): each session's turns, by request, with the models of the
    # list each draft's routing picks for it, by draft id.
    routes: dict[str, dict[str, dict[str, list[str]]]] = field(default_factory=dict)

    @classmethod
    def parse(cls, out: str) -> Answer:
        data = json.loads(out)
        if "refused" in data:
            raise Refused(data["refused"])
        return cls(
            data["fingerprint"],
            data["signals"],
            float(data.get("spent_usd") or 0.0),
            data.get("sessions") or {},
            data.get("definitions") or {},
            data.get("routes") or {},
        )


# (org, sessions, drafts) -> the answer; drafts left out for a dataset's labelling.
Label = Callable[..., Answer]

# The organization's mining model, made for one of its datasets: (org, dataset) -> a model.
ModelOf = Callable[[str, str], object]


class _Asked:
    """The mining model, made when the first thread needs cutting: a dataset
    whose sessions are one turn a thread never asks it. A setup that can't
    make one (no model chosen, no key) is no retry's to change."""

    def __init__(self, make: Callable[[], object]):
        self.make, self.model = make, None

    def structured(self, *args, **kwargs):
        if self.model is None:
            try:
                self.model = self.make()
            except ModelError as e:
                raise Refused(str(e)) from None
        return self.model.structured(*args, **kwargs)


def router_labels(router: str, database_url: str) -> Label:
    """`router labels`, as a function: an organization's sessions labelled,
    or with none, only its question."""

    def label(org_id: str, sessions: list[str], drafts: list[str] = ()) -> Answer:
        args = [router, "labels", "--org", org_id] + (["--sessions", ",".join(sessions)] if sessions else [])
        if drafts:
            args += ["--drafts", ",".join(drafts)]
        r = subprocess.run(
            args, capture_output=True, text=True, env={**os.environ, "DATABASE_URL": database_url}, timeout=3600
        )
        if r.returncode:
            raise RuntimeError(f"router labels failed: {r.stderr.strip()[-300:]}")
        return Answer.parse(r.stdout)

    return label


def oversample(round: int, frozen: int, ended: int) -> float:
    """Candidates to mine per task still wanted. The first round takes
    enterprise's `OVERSAMPLE`. A later one takes what the dataset's own mining
    yielded: one over the share of its ended candidates that froze, held
    between `OVERSAMPLE` and `MAX_OVERSAMPLE`, and the most when none froze."""
    if round <= 1 or ended == 0:
        return OVERSAMPLE
    if frozen == 0:
        return MAX_OVERSAMPLE
    return min(MAX_OVERSAMPLE, max(OVERSAMPLE, ended / frozen))


def mine_one(conn, ds: db.Dataset, label: Label, model_of: ModelOf) -> str:
    """Mine one claimed dataset's candidates. A log line."""
    name = f"dataset {ds.org_id} {ds.id}"
    try:
        outcome, reason = _mine(conn, ds, label, _Asked(lambda: model_of(ds.org_id, ds.id)))
    except Refused as e:
        outcome, reason = "refused", str(e)
    except Exception as e:  # tried again, up to its attempts
        outcome, reason = "failed", f"{type(e).__name__}: {e}"[:500]
    if outcome == "lost":
        return f"{name}: lost its lease"
    if not db.finish_dataset(conn, ds, outcome, reason):
        return f"{name}: lost its lease before finishing"
    return f"{name}: {outcome}" + (f" ({reason})" if reason else "")


def _mine(conn, ds: db.Dataset, label: Label, model: _Asked) -> tuple[str, str | None]:
    question = label(ds.org_id, [])
    if TASK_TYPE not in question.signals:
        raise Refused(f"its signals have no `{TASK_TYPE}` to split tasks on")
    if not db.dataset_question(conn, ds, question.fingerprint, SEGMENTER_VERSION):
        return "lost", None
    need = ds.size - db.held(conn, ds)
    if need <= 0:
        return "ready", None
    enough = math.ceil(need * oversample(ds.round, *db.mined_yield(conn, ds)))
    while db.open_candidates(conn, ds) < enough:
        batch = db.pick_dataset_sessions(conn, ds, BATCH)
        if not batch:
            break
        for session in batch:
            answer = label(ds.org_id, [session])
            if answer.fingerprint != question.fingerprint:
                raise RuntimeError("the organization republished its question while the dataset was mined")
            # A session picked had a document, and documents are replaced rather
            # than removed, so one that's gone is a session deleted since.
            if (raw := db.document(conn, ds.org_id, session)) is not None:
                kept = db.kept_cuts(conn, ds.org_id, session, question.fingerprint, SEGMENTER_VERSION)
                openings = answer.sessions.get(session) or {}
                cut = segment(raw, openings, answer.signals, answer.definitions, model, kept)
                db.replace_candidates(conn, ds.org_id, session, question.fingerprint, SEGMENTER_VERSION, cut)
            if not db.renew_dataset(conn, ds, answer.spent_usd) or not db.session_segmented(conn, ds, session):
                return "lost", None
    return "ready", None
