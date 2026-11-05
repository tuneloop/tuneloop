"""Curate: a text task's reference, written by the organization's mining
model from the whole session (docs/session-analytics.md, E7), as the task's
next spec version, stage `curated`. Enterprise's `mine/curate.py`, ported.

The model reads the whole session, rendered once and cached, so a session's
tasks share it. Turns after the task show what the developer did with the
result (kept it, built on it, corrected it, threw it away), which is what the
reference should hold, not just the agent's last message. Per task it also
gets the task's span and type and the files the task changed as they ended
(the snapshot's `ended`, and what it wrote outside its checkout).

  explore, debug -> claims with citations, the central ones marked, and a short answer
  review         -> the findings the developer acted on or accepted, and a write-up
  other          -> a clean document of the accepted deliverable

It also records problems that make a task unfit (rejected, superseded, needs
what the replay can't provide, underspecified, not a task) for the verifier;
it doesn't fix them. A code task's reference is its snapshot's patch, and is
never curated.
"""

from __future__ import annotations

import json

from . import rules
from .draft import Snapshot, answers, outside_files
from .llm import Usage
from .session import Call, Document, Run, Turn, command_of
from .spec import Reference, TaskSpec

CURATE_VERSION = 2  # 2: debug is curated into claims
USER_CLIP, AGENT_CLIP, TOOL_LINES, FILE_CLIP = 6000, 5000, 25, 40000
SMALL = (2000, 1500, 8)  # for sessions whose full rendering is too long to send
MAX_RENDER = 500_000

SYSTEM = """You write the reference answer for a task mined from a recorded coding-agent session. A benchmark replays the task on other models and grades their work against your reference.

The task is a span of the session. Its first user message is what the replaying agent receives, with the session before it loaded as history; a simulated user replays the user's later messages in the span. Your reference is what a strong answer delivers, judged by what the user in the original session accepted.

Read the whole session. The turns after the span matter: they show what the user did with the result. They kept it, built on it, corrected it, rejected it, or replaced it.

Rules:
- Write what was accepted, not everything the agent said. Leave out tool chatter, progress notes, options the user turned down, positions the agent later reversed, and output the user rejected or replaced.
- Keep the substance the user relied on: decisions, facts, recommendations, the final wording of a message or document.
- When the deliverable is a file the task wrote, the reference is that file as it stood at the end of the task (given to you). When it is an answer, write the answer as a clean document.
- The document is the deliverable only. For a message, it is the message as it would be sent; leave out notes on how it was written or what changed from a draft.
- Add nothing that is not in the session.
- If nothing was accepted, write no claims or findings, and say why in `problems`.
- Record anything that makes the task unfit for the benchmark in `problems`, with the turn that shows it. Do not try to fix it.
- The replaying agent works in the sandbox described with the task: the checkout at the commit the session started from, with the session's own changes up to the task, and recorded outputs for the outside calls the session made. Whether the session showed a file's contents does not matter; whether the sandbox has it does."""

_PROBLEMS = {
    "type": "array",
    "items": {
        "type": "object",
        "properties": {
            "kind": {
                "type": "string",
                "enum": ["rejected", "superseded", "needs_unavailable", "underspecified", "not_a_task", "other"],
            },
            "detail": {"type": "string"},
            "turn": {"type": ["integer", "null"]},
        },
        "required": ["kind", "detail", "turn"],
        "additionalProperties": False,
    },
    "description": "rejected: the user rejected or discarded the result. superseded: a later turn replaced it. "
    "needs_unavailable: doing it needs something the sandbox does not have: a file or folder outside "
    "the checkout, the web beyond the recorded calls, a GUI, a person. underspecified: the first "
    "message and the replayed messages cannot pin down what to deliver. not_a_task: no deliverable.",
}
_ACCEPTED = {"type": "string", "description": "How the session shows the user accepted this, citing turns."}
_DOCUMENT = {"type": "string", "description": "The reference as a clean markdown document."}

TOOLS = {
    "text": {
        "name": "write_reference",
        "description": "Record the reference answer for the task.",
        "input_schema": {
            "type": "object",
            "properties": {
                "document": _DOCUMENT,
                "source": {"type": "string", "enum": ["answer", "file", "combined"]},
                "accepted": _ACCEPTED,
                "problems": _PROBLEMS,
            },
            "required": ["document", "source", "accepted", "problems"],
            "additionalProperties": False,
        },
    },
    "claims": {
        "name": "write_reference",
        "description": "Record the reference answer for an exploration or diagnosis task as checkable claims.",
        "input_schema": {
            "type": "object",
            "properties": {
                "claims": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "claim": {
                                "type": "string",
                                "description": "One checkable statement about how the code or system works.",
                            },
                            "citations": {
                                "type": "array",
                                "items": {"type": "string"},
                                "description": "Where the session's evidence for it is: file paths, optionally "
                                "with a symbol or line range (src/a.ts:fn, src/a.ts:10-20), or "
                                "turns as 'turn N'. Nothing else.",
                            },
                            "central": {
                                "type": "boolean",
                                "description": "Any correct answer must contain it. A specific "
                                "command, step or wording that other approaches could equally replace is not central.",
                            },
                        },
                        "required": ["claim", "citations", "central"],
                        "additionalProperties": False,
                    },
                },
                "document": _DOCUMENT,
                "accepted": _ACCEPTED,
                "problems": _PROBLEMS,
            },
            "required": ["claims", "document", "accepted", "problems"],
            "additionalProperties": False,
        },
    },
    "review": {
        "name": "write_reference",
        "description": "Record the reference answer for a review task as the findings that mattered.",
        "input_schema": {
            "type": "object",
            "properties": {
                "findings": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "finding": {"type": "string"},
                            "location": {
                                "type": ["string", "null"],
                                "description": "File and line or symbol, when there is one.",
                            },
                            "severity": {"type": "string", "enum": ["blocker", "major", "minor", "nit"]},
                            "acted_on": {
                                "type": "string",
                                "description": "How the session shows it was fixed or accepted, citing turns.",
                            },
                        },
                        "required": ["finding", "location", "severity", "acted_on"],
                        "additionalProperties": False,
                    },
                },
                "document": _DOCUMENT,
                "accepted": _ACCEPTED,
                "problems": _PROBLEMS,
            },
            "required": ["findings", "document", "accepted", "problems"],
            "additionalProperties": False,
        },
    },
}
_ASK = {
    "claims": "Express the reference as claims: one checkable statement each about how the code or system works, "
    "with the citations the session's evidence supports. Mark as central only the facts any correct answer "
    "must contain, stated at the level of what is true or what must happen; specific commands or steps "
    "that another approach could replace are not central. A diagnosis's central claims are the cause and what "
    "fixing it takes. Also write the answer as a short document.",
    "review": "Express the reference as findings: the review comments the user acted on (fixed in later edits or "
    "commits) or accepted, each with its location and severity. Leave out findings the user dismissed. "
    "Also write the review as a short document.",
    "text": "Write the reference as a clean document of the deliverable the user accepted.",
}


def reference_kind(task_type: str) -> str:
    return {"coding:explore": "claims", "coding:debug": "claims", "coding:review": "review"}.get(task_type, "text")


def tool_line(call: Call) -> str | None:
    i = call.input if isinstance(call.input, dict) else {}
    path = i.get("file_path") or i.get("filePath") or i.get("path")
    err = " [error]" if call.is_error else ""
    if call.action == "file_read":
        return f"read {path or call.name}{err}"
    if call.action == "file_write":
        return f"edit {path or 'files'}{err}"
    if call.action == "shell":
        cmd = command_of(call)
        return f"$ {cmd.splitlines()[0][:160] if cmd.strip() else call.name}{err}"
    if call.action == "todo":
        return None
    if call.name == "AskUserQuestion":
        return (
            "; ".join(f'asked "{a["question"][:160]}" -> {a["answer"]!r}' for a in answers([call])) or "asked the user"
        )
    if call.action == "task_spawn":
        return f"subagent: {(i.get('description') or i.get('prompt') or '')[:160]}"
    return f"{call.name} {json.dumps(i)[:120]}{err}"


def _clip(text: str, n: int) -> str:
    return text if len(text) <= n else f"{text[: n * 2 // 3]}\n[... {len(text) - n} chars ...]\n{text[-n // 3 :]}"


def render_session(doc: Document, turns: list[Turn], sizes=(USER_CLIP, AGENT_CLIP, TOOL_LINES)) -> str:
    """The whole main thread: every turn's message, a line per call, the
    agent's last words. Redacted."""
    user_n, agent_n, tool_n = sizes
    out = [
        f"SESSION {doc.session_id}: repo {doc.project.get('repo')}, branch {doc.project.get('branch')}, "
        f"harness {doc.source}, started {doc.doc.get('startedAt')}"
    ]
    for t in turns:
        lines = [x for x in (tool_line(c) for c in t.calls) if x]
        if len(lines) > tool_n:
            lines = lines[: tool_n // 3] + [f"... {len(lines) - tool_n} more ..."] + lines[-(tool_n - tool_n // 3) :]
        out.append(f"\n=== turn {t.idx} ===\nUSER: {_clip(t.user, user_n)}")
        if lines:
            out.append("AGENT DID:\n  " + "\n  ".join(lines))
        out.append(f"AGENT: {_clip(t.agent, agent_n) if t.agent.strip() else '(no message)'}")
    text = "\n".join(out)
    if len(text) > MAX_RENDER and sizes != SMALL:
        return render_session(doc, turns, SMALL)
    return rules.redact(text)


def render_subagent(run: Run, spawn_turn: int | None) -> str:
    lines = [x for x in (tool_line(c) for c in run.calls) if x]
    return rules.redact(
        f"SUBAGENT {run.agent_id} (spawned at turn {spawn_turn})\nBRIEF: {_clip(run.brief, USER_CLIP)}\n"
        f"DID:\n  " + "\n  ".join(lines[:60]) + f"\nREPORT (in full):\n{run.report}"
    )


def written_files(snap: Snapshot, task_calls: list[Call], blobs) -> dict[str, str]:
    """The files the task wrote, as they ended: in the checkout it worked in,
    the snapshot's (relative to it); outside every checkout (a plan in a temp
    folder), rebuilt by `draft.outside_files` (absolute). A file named like a
    credential is never read: the model is sent none."""
    out = (
        {
            rel: blobs.get(blob).decode("utf-8", "replace")
            for rel, blob in (snap.ended or {}).items()
            if not rules.SECRET_NAME.search(rel)
        }
        if blobs
        else {}
    )
    out.update({p: text for p, text in outside_files(snap, task_calls, blobs).items() if text is not None})
    return out


def sandbox(spec: TaskSpec, snap: Snapshot) -> str:
    """What the replaying agent will have."""
    lines = ["The sandbox the replaying agent works in:"]
    for root, checkout in sorted(snap.checkouts.items()):
        base, n = checkout.get("base") or "", len(checkout.get("files") or {})
        edits = f", plus {n} file{'s' * (n != 1)} as the session had changed them by then" if n else ""
        lines.append(
            f"- {root}: {spec.repo} at {base[:9] or 'the session start'} with its history up to the task's "
            f"start{edits}{' (where the session started)' if root == snap.root else ' (a worktree)'}"
        )
    for path in sorted(snap.state.get("outside") or {}):
        lines.append(f"- {path}: a file the session wrote before the task")
    if spec.captured_calls:
        lines.append(
            f"- Recorded outputs for {len(spec.captured_calls)} outside calls the session made (databases, "
            "GitHub, web, MCP tools): a call asking for what a recording holds gets it, however the call is "
            "written; anything else gets no access. Writes are refused, and reads made after the task's own "
            "write to a system are not played back."
        )
    issues = [f"{i.kind}: {i.detail}" for i in spec.input.issues]
    if issues:
        lines.append("What the first message names that the sandbox can't resolve: " + "; ".join(issues))
    return "\n".join(lines)


def task_prompt(
    spec: TaskSpec, snap: Snapshot, turns: list[Turn], files: dict[str, str], spawn_turn: int | None
) -> str:
    s, kind = spec.source, reference_kind(spec.task_type)
    if s.agent_id == "main":
        by_id = {t.request_id: t.idx for t in turns}
        lo, hi = by_id[s.first_request_id], by_id[s.last_request_id]
        where = f"The task is turns {lo}-{hi} of the session."
        full = {t.idx: t.agent for t in turns[lo : hi + 1] if len(t.agent) > AGENT_CLIP}
    else:
        where = (
            f"The task is the subagent run {s.agent_id} below, spawned at turn {spawn_turn}: its brief is the "
            "task's first message."
        )
        full = {}
    complexity = s.labels.get("complexity")
    parts = [
        f"{where} Type: {spec.task_type}.{f' Complexity: {complexity}.' if complexity else ''}",
        f"Its first message:\n<<<\n{spec.input.text}\n>>>",
        sandbox(spec, snap),
        _ASK[kind],
    ]
    for turn, text in sorted(full.items()):
        parts.append(
            f"The agent's message in turn {turn}, in full (the session above shows it clipped):\n<<<\n{text}\n>>>"
        )
    for path, content in files.items():
        parts.append(
            f"File the task wrote, as it stood at the task's end: {path}\n<<<\n{_clip(content or '', FILE_CLIP)}\n>>>"
        )
    parts.append("Call write_reference.")
    return rules.redact("\n\n".join(parts))


def curate(model, spec: TaskSpec, doc: Document, turns: list[Turn], snap: Snapshot, blobs) -> tuple[Reference, Usage]:
    """The task's reference, written by the model, and what it cost in tokens."""
    span = doc.span(
        spec.source.agent_id, spec.source.first_request_id, spec.source.last_request_id, {t.request_id for t in turns}
    )
    context = [render_session(doc, turns)]
    spawn_turn = None
    if spec.source.agent_id != "main":
        run = doc.run(spec.source.agent_id)
        at = run.spawn.ts if run.spawn else None
        spawn_turn = max((t.idx for t in turns if t.ts is not None and at is not None and t.ts <= at), default=None)
        context.append(render_subagent(run, spawn_turn))
    files = written_files(snap, span.task, blobs)
    kind = reference_kind(spec.task_type)
    answer = model.structured(
        SYSTEM, context, task_prompt(spec, snap, turns, files, spawn_turn), TOOLS[kind], effort="medium"
    )
    return Reference(kind, "curated", {**answer.data, "raw": spec.reference.data}), answer.usage
