"""A task spec: the one shape drafting's stages read and write
(docs/session-analytics.md, E7). Enterprise's `mine/spec.py`, ported.

A draft is a spec version in `tr_task_drafts`. Each stage reads a task's
latest version and writes the next: `draft` (rules: input, prefix, replay
script, captured calls, the reference's material), `curated` (a text
reference, written by the organization's mining model) and `fixed` (what the
verifier asked to change, `fix.py`). Verify judges a version by its content
hash, and freeze takes only one that passed.

Enterprise's workspace is not here: a task starts from its snapshot
(`tr_snapshots`, `source.snapshot`), which holds its checkout, its starting
state and a code task's reference.

`load_spec` rebuilds a spec from JSON and fails on a missing or unknown field,
so a stage that drifts from the shape fails where it reads, not three stages
later.
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
import types
import typing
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


def load(cls, data):
    """A dataclass tree from JSON, failing on a missing or unknown field."""
    if dataclasses.is_dataclass(cls):
        hints = typing.get_type_hints(cls)
        names = {f.name for f in dataclasses.fields(cls)}
        unknown = set(data) - names
        if unknown:
            raise ValueError(f"{cls.__name__}: unknown fields {sorted(unknown)}")
        kwargs = {}
        for f in dataclasses.fields(cls):
            if f.name in data:
                kwargs[f.name] = load(hints[f.name], data[f.name])
            elif f.default is dataclasses.MISSING and f.default_factory is dataclasses.MISSING:
                raise ValueError(f"{cls.__name__}: missing field {f.name}")
        return cls(**kwargs)
    origin, args = typing.get_origin(cls), typing.get_args(cls)
    if origin is list:
        return [load(args[0], x) for x in data]
    if origin in (typing.Union, types.UnionType):
        if data is None:
            return None
        inner = [a for a in args if a is not type(None)]
        return load(inner[0], data) if len(inner) == 1 else data
    return data


def load_spec(data: dict) -> TaskSpec:
    if data.get("spec_version") != SPEC_VERSION:
        raise ValueError(f"spec_version {data.get('spec_version')} is not {SPEC_VERSION}")
    return load(TaskSpec, data)
