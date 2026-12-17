"""A task spec: the one shape `draft.draft` writes (docs/internal/session-analytics.md,
E7), which a study's prep builds its session's halves from (`freeze.halves`).
Enterprise's `mine/spec.py`, ported.

Enterprise's workspace is not here: a session starts from its snapshot
(`source.snapshot`), which holds its checkout and its starting state.
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
from dataclasses import dataclass

SPEC_VERSION = 1


@dataclass
class Source:
    """Where the task came from: a candidate (`tr_candidates`)."""

    session_id: str
    agent_id: str  # 'main', or the subagent whose run it is
    first_request_id: str
    last_request_id: str
    turns: int
    labels: dict  # every signal's value for the task, `task_type` included
    snapshot: str  # the `tr_snapshots` key it was drafted on


@dataclass
class Issue:
    kind: str  # image | outside_path | session_id | url | github | missing_mention
    detail: str


@dataclass
class Input:
    text: str  # the task's first message, verbatim, reminders taken out
    issues: list[Issue]  # what in it the sandbox can't resolve


@dataclass
class Prefix:
    """The session before the task, loaded as history: the main thread's turns
    before `before_request_id`. A subagent's task has none: it starts from its
    brief. Rendered as plain text where an agent reads it, cut to that agent's
    budget."""

    session_id: str
    agent_id: str
    before_request_id: str | None
    turns: int
    chars: int  # the turns' messages, before tool outputs


@dataclass
class ReplayMessage:
    """A later message of the task, for the user simulator."""

    request_id: str
    user: str
    replying_to: str  # the agent's last words before it, clipped
    answers: list[dict]  # AskUserQuestion's {question, answer} in the turn before


@dataclass
class CapturedCall:
    """A call to a system the sandbox lacks, up to the task's end: material for
    the environment agent. Its output stays in the session's document, found
    by `tool_id`."""

    tool_id: str
    turn: int | None
    in_task: bool
    kind: str  # db | infra | http | github | jira | web | registry | mcp:<server> | local-db-read | local-db-write | local | outside-files
    detail: str
    write: bool
    state_dependent: bool  # read after the task's own write to its system
    error: bool
    call: str  # the call, clipped and redacted, for review
    result_chars: int
    withheld: str  # why its output is never played back, or ""
    # the outside programs it ran (kubectl, psql, …): each gets a stand-in on the replay's PATH (AL-236)
    programs: list[str] = dataclasses.field(default_factory=list)


@dataclass
class Reference:
    """What the grader compares against. `data` by kind:
    code    the snapshot's: {patch_blob, files, evidence, files_without_evidence}
    text    before curation {final_answer, final_answer_chars, files}; after, {document, source, accepted, problems, raw}
    claims  {claims: [{claim, citations, central}], document, accepted, problems, raw}  (explore, curated)
    review  {findings: [...], document, accepted, problems, raw}  (review, curated)"""

    kind: str  # code | text | claims | review
    status: str  # code: snapshot; else raw | curated
    data: dict


@dataclass
class Provenance:
    stage: str  # draft | curated | fixed
    produced_by: str  # 'draft v1', 'curate v1', 'fix v1'
    model: str | None = None  # the gateway model id, where one wrote it
    notes: str = ""  # what a fix changed, or which of its edits a re-draft left out as stale


@dataclass
class TaskSpec:
    spec_version: int
    task_type: str
    repo: str  # owner/name of the task's checkout
    source: Source
    input: Input
    prefix: Prefix
    replay: list[ReplayMessage]
    captured_calls: list[CapturedCall]
    reference: Reference
    provenance: Provenance

    def to_dict(self) -> dict:
        return dataclasses.asdict(self)

    def content_hash(self) -> str:
        """The content's identity, provenance aside: an unchanged run is not a new version."""
        d = self.to_dict()
        d.pop("provenance")
        return hashlib.sha256(json.dumps(d, sort_keys=True).encode()).hexdigest()
