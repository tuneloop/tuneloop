"""An organization's sessions labelled by its own classifier, `router labels`
(crates/cli/src/labels.rs), with the same signals, prompt and model as live
routing, and each turn routed by a study's drafts: what picking a study's
sessions reads (`study/pick.py`).
"""

from __future__ import annotations

import json
import os
import subprocess
from collections.abc import Callable
from dataclasses import dataclass, field


class Refused(Exception):
    """The organization's setup can't label its sessions: no retry would change it."""


@dataclass
class Answer:
    """What `router labels` says about an organization's sessions."""

    spent_usd: float  # what labelling them cost
    # With drafts asked for (a study's, docs/internal/studies.md): each session's turns, by request, with the models of the
    # list each draft's routing picks for it, by draft id.
    routes: dict[str, dict[str, dict[str, list[str]]]] = field(default_factory=dict)

    @classmethod
    def parse(cls, out: str) -> Answer:
        data = json.loads(out)
        if "refused" in data:
            raise Refused(data["refused"])
        return cls(float(data.get("spent_usd") or 0.0), data.get("routes") or {})


# (org, sessions, drafts) -> the answer.
Label = Callable[..., Answer]


def router_labels(router: str, database_url: str) -> Label:
    """`router labels`, as a function: an organization's sessions labelled,
    and routed by the drafts named."""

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
